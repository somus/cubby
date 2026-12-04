// The pull import's runner (ADR 0051): the hooks Import/set uses in the Account, and the queue
// consumer that runs an Import outside it. One consumer invocation holds one IMAP login, writes the
// bodies to R2 and parses them itself, and asks the Account for each read and write of the Import
// (`ImportAccount`), each an Account request of its own, under the lease its first `begin` takes.
import { randomId } from "@cubby/directory";
import { parseAllowance } from "@cubby/jmap";
import type { ImportHooks } from "@cubby/jmap";
import type { Db } from "@cubby/store";
import { connect } from "cloudflare:sockets";
import type { SocketsConnect } from "imapflow";

import { internalContext } from "../../contracts";
import type { Env } from "../../env";
import { account } from "../../http/rpc";
import { boundedBucket } from "../../r2-deadline";
import { blobAccess } from "../blobs";
import { DAY, meta, putMeta } from "../persistence";
import { rpcImportAccount } from "./account";
import type { ImportAccount } from "./account";
import { openPassword, sealPassword } from "./credential";
import { importPrivateHostsAllowed, refuseImportHost } from "./host";
import { wakeImportJob } from "./job";
import { runImportSlice, SLICE_ABORT, SLICE_BUDGET } from "./slice";
import type { SliceDeps } from "./slice";
import { ImportFatalError, imapSource } from "./source";
import type { ImportSource } from "./source";

/** When the job runs again after a turn that threw. */
const THROWN_BACKOFF = 60_000;

/** Imports one Account may start in 24 hours: each is a login from Cloudflare to any host. */
const IMPORT_CREATES_PER_DAY = 10;

/** What the import queue carries: the Import, where its Account runs, and its import limit. */
export interface ImportMessage {
  accountId: string;
  generation: number;
  importId: string;
  /** The largest message imported: `maxSizeUpload` up to 25 MiB (ADR 0047). */
  maxSize: number;
}

/**
 * Admits an Import create: at most `IMPORT_CREATES_PER_DAY` per Account (counted in the Account's
 * own storage), and per User what the `IMPORT_LIMIT` rate limiter allows. Returns why not, or null.
 */
const admit = async (
  db: Db,
  env: Env,
  userId: string | null,
  now: number
): Promise<string | null> => {
  const recent = (
    JSON.parse(String(meta(db, "import_creates") ?? "[]")) as number[]
  ).filter((at) => at > now - DAY);
  if (recent.length >= IMPORT_CREATES_PER_DAY) {
    return `at most ${IMPORT_CREATES_PER_DAY} Imports may be started per Account in 24 hours`;
  }
  if (userId !== null && env.IMPORT_LIMIT) {
    const { success } = await env.IMPORT_LIMIT.limit({
      key: `import:${userId}`,
    });
    if (!success) {
      return "too many Imports started; try again in a minute";
    }
  }
  putMeta(db, "import_creates", JSON.stringify([...recent, now]));
  return null;
};

/** The `AccountBinding.imports` hooks Import/set uses. */
export const importHooks = (
  host: { accountId: string; env: Env; db: Db },
  userId: string | null
): ImportHooks => ({
  admit: () => admit(host.db, host.env, userId, Date.now()),
  refuseHost: (name) =>
    refuseImportHost(name, importPrivateHostsAllowed(host.env)),
  seal: (importId, password) =>
    sealPassword(host.env.BACKUP_KEY, host.accountId, importId, password),
  wake: () => wakeImportJob(host.db, Date.now()),
});

/**
 * Test only: the most groups a slice commits, from `IMPORT_SLICE_GROUPS` in the dev environment, so
 * the Dovecot test can make an Import take several slices. Unset elsewhere.
 */
const groupsKnob = (env: Env): { maxGroups?: number } => {
  const asked = Number(env.IMPORT_SLICE_GROUPS);
  return env.ENVIRONMENT === "dev" && Number.isInteger(asked) && asked > 0
    ? { maxGroups: asked }
    : {};
};

/**
 * Logs in with the Import's credential, read from its Account and opened here, after checking its
 * host again. The password is never logged.
 */
const connectFor =
  (env: Env, accountId: string, steps: ImportAccount): SliceDeps["connect"] =>
  async (view, signal) => {
    const refused = refuseImportHost(view.host, importPrivateHostsAllowed(env));
    if (refused !== null) {
      throw new ImportFatalError("hostRefused", refused);
    }
    const sealed = await steps.credential();
    if (sealed === null) {
      throw new ImportFatalError(
        "credentialExpired",
        "the stored password is gone"
      );
    }
    let password: string;
    try {
      password = await openPassword(env.BACKUP_KEY, accountId, view.id, sealed);
    } catch {
      throw new ImportFatalError(
        "credentialUnreadable",
        "the stored password cannot be read with this server's BACKUP_KEY; start a new Import"
      );
    }
    return imapSource(
      {
        host: view.host,
        password,
        port: view.port,
        username: view.username,
      },
      // workers-types requires `allowHalfOpen` and a defined `secureTransport`; imapflow omits the
      // one and types the other optional, though it always passes "on" or "starttls".
      { connect: connect as SocketsConnect, signal }
    );
  };

/**
 * One login shared by the slices of an invocation: a slice's LOGOUT is put off to the invocation's
 * end, and a session that was aborted (a broken bound, a slice cut short) logs in again.
 */
const sharedSession = (
  login: SliceDeps["connect"]
): { connect: SliceDeps["connect"]; close: () => Promise<void> } => {
  let live: { source: ImportSource; shared: ImportSource } | null = null;
  return {
    close: async () => {
      await live?.source.close().catch(() => null);
      live = null;
    },
    connect: async (view, signal) => {
      if (live === null) {
        const source = await login(view, signal);
        const current = {
          shared: {
            ...source,
            abort: () => {
              if (live === current) {
                live = null;
              }
              source.abort();
            },
            close: () => Promise.resolve(),
          },
          source,
        };
        live = current;
      }
      return live.shared;
    },
  };
};

/** What one slice of the turn uses: its Account's steps, R2, and the turn's login and budgets. */
export const turnDeps = (
  env: Env,
  message: ImportMessage,
  steps: ImportAccount,
  connectShared: SliceDeps["connect"],
  [started, requestId]: [number, string]
): SliceDeps => {
  const { accountId, importId } = message;
  const blobs = blobAccess(env.MAIL, accountId);
  const { streamUpload } = blobs;
  if (!streamUpload) {
    throw new Error("the Account's blob access does not stream");
  }
  return {
    account: steps,
    connect: connectShared,
    // A temporary Upload: an R2 multipart upload under `up/<id>`, its row written by the Account.
    createUpload: async () => {
      const id = randomId();
      const upload = await boundedBucket(env.MAIL).createMultipartUpload(
        `acct/${accountId}/up/${id}`,
        {
          customMetadata: {
            accountId,
            kind: "upload",
            receivedAt: new Date().toISOString(),
          },
        }
      );
      return { blobId: `u${id}`, upload };
    },
    deadline: started + SLICE_BUDGET,
    hardDeadline: started + SLICE_ABORT,
    importId,
    log: (fields) =>
      console.error(
        JSON.stringify({ accountId, importId, requestId, ...fields })
      ),
    ...groupsKnob(env),
    maxSize: message.maxSize,
    now: Date.now,
    // One allowance a slice, so each commit asks the Account for one allowance's work at most
    // (ADR 0047, ADR 0050).
    parses: parseAllowance(),
    // Content-addressed, so always written: whether an Email holds it is the Account's to say, and
    // the commit gives every object written its cleanup row.
    storeMessage: async (raw, listed) => ({
      ...(await blobs.storeMessage(raw, {
        stored: (hash) => {
          listed(hash);
          return false;
        },
      })),
      put: true,
    }),
    streamUpload: (upload, written, receivedAt) =>
      streamUpload(upload, written, { receivedAt, store: true }),
  };
};

/**
 * One turn of an Import in a queue consumer's invocation: slices on one login until the Import ends
 * or stops, or the invocation's budget (`SLICE_BUDGET`) is spent; then its lease goes and its job
 * runs again when the last slice said, enqueueing the next turn. A turn whose `begin` finds another
 * runner's live lease does nothing. Every failure is logged; the job's lease enqueues the Import
 * again if this one ends without a word.
 */
export const runImportTurn = async (
  env: Env,
  message: ImportMessage,
  requestId: string
): Promise<void> => {
  const steps = rpcImportAccount(
    account(env, message.accountId, { generation: message.generation }),
    internalContext(env.INTERNAL_MARKER, requestId),
    message.importId
  );
  const started = Date.now();
  const login = sharedSession(connectFor(env, message.accountId, steps));
  let next: number | null = null;
  let leased = false;
  // Every slice after the first follows one that made progress.
  let followsProgress = false;
  try {
    for (;;) {
      // oxlint-disable-next-line no-await-in-loop -- slices run in turn on the one login
      const result = await runImportSlice({
        ...turnDeps(env, message, steps, login.connect, [started, requestId]),
        followsProgress,
      });
      console.log(
        JSON.stringify({
          ...result,
          accountId: message.accountId,
          importId: message.importId,
          ms: Date.now() - started,
          outcome: "importSlice",
          requestId,
          result: result.outcome,
        })
      );
      leased = result.outcome === "leased";
      ({ next } = result);
      // A slice that handed over without progress of its own (out of time, or a message that
      // needs a slice to itself) ends the turn: the next turn starts it afresh.
      if (
        result.outcome !== "more" ||
        !result.progressed ||
        Date.now() >= started + SLICE_BUDGET
      ) {
        break;
      }
      followsProgress = true;
    }
  } catch (error) {
    // Not a second later: a step refused (a held Account) or an Account out of reach is retried
    // after a pause.
    next = THROWN_BACKOFF;
    console.error(
      JSON.stringify({
        accountId: message.accountId,
        error: error instanceof Error ? error.name : undefined,
        importId: message.importId,
        outcome: "importSliceFailed",
        requestId,
      })
    );
  } finally {
    await login.close();
  }
  if (!leased) {
    await steps.release(next).catch(() => {
      console.error(
        JSON.stringify({
          accountId: message.accountId,
          importId: message.importId,
          outcome: "importReleaseFailed",
          requestId,
        })
      );
    });
  }
};

/** The import queue's consumer: one turn a message, each acknowledged once it ends. */
export const consumeImports = async (
  batch: MessageBatch<unknown>,
  env: Env
): Promise<void> => {
  for (const message of batch.messages) {
    // oxlint-disable-next-line no-await-in-loop -- one Import's turn at a time
    await runImportTurn(env, message.body as ImportMessage, message.id);
    message.ack();
  }
};
