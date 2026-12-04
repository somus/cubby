import { durableObjectDb } from "@cubby/sql/durable-object";
import { AccountStore, verifyInvariants } from "@cubby/store";
/// <reference types="@cloudflare/vitest-plugin/types" />
/* oxlint-disable no-await-in-loop, unicorn/no-await-expression-member -- a restore is one ordered conversation with the Worker */
// Restoring an Account through the real Worker and Durable Objects (docs/ops/account-restore.md): a
// dump is replayed into a new generation the way a move copies one, the Epoch rises so clients
// resynchronize, newer mail in R2 is reported (and put back on request), an undo returns to the
// replaced object, and point-in-time recovery of an Account and of the Directory run their steps
// around a fake of the platform's bookmarks, which local workerd does not implement.
import {
  createExecutionContext,
  env,
  evictDurableObject,
  runInDurableObject,
  waitOnExecutionContext,
} from "cloudflare:test";
import { describe, expect, test, vi } from "vitest";

import { internalContext } from "../../src/contracts";
import type {
  AccountRpc,
  DeliveryRetryMessage,
  PushDirectoryRpc,
} from "../../src/contracts";
import type { Env } from "../../src/env";
import { accountObjectName } from "../../src/http/rpc";
import worker from "../../src/index";
import { R2_CALL_TIMEOUT_MS } from "../../src/r2-deadline";
import { runAccountAlarm, runDirectoryAlarm, runTargetAlarm } from "./alarms";

const bindings = env as unknown as Env;
bindings.INTERNAL_MARKER = "restore-marker";
bindings.BOOTSTRAP_TOKEN = "restore-bootstrap";
// Small frames and one group per alarm run, so a replay takes several runs (dev only).
bindings.BACKUP_FRAME_BYTES = "1024";
bindings.MOVE_PAGE_ROWS = "3";
bindings.MOVE_SLICE_PAGES = "2";
bindings.PITR_FAKE = "1";
bindings.BACKUP_KEY = btoa(String.fromCodePoint(...new Uint8Array(32).fill(9)));

const ORIGIN = "https://localhost:8787";
const USING = [
  "urn:ietf:params:jmap:core",
  "urn:ietf:params:jmap:mail",
  "urn:ietf:params:jmap:submission",
  "urn:ietf:params:jmap:sieve",
];
const ctx = internalContext("restore-marker", "restore-test");
const today = (): string => new Date().toISOString().slice(0, 10);

const fetchWorker = async (
  path: string,
  init: RequestInit = {},
  workerEnv: Env = bindings
): Promise<Response> => {
  const execution = createExecutionContext();
  const response = await worker.fetch(
    new Request(`${ORIGIN}${path}`, init) as Parameters<typeof worker.fetch>[0],
    workerEnv,
    execution
  );
  await waitOnExecutionContext(execution);
  return response;
};

let operator = "";

const admin = async (method: string, path: string, body?: unknown) => {
  const response = await fetchWorker(path, {
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    headers: {
      authorization: `Bearer ${operator}`,
      "content-type": "application/json",
    },
    method,
  });
  const text = await response.text();
  return {
    body: (text.startsWith("{") ? JSON.parse(text) : { text }) as Record<
      string,
      unknown
    >,
    status: response.status,
  };
};

interface Owner {
  accountId: string;
  address: string;
  auth: string;
}

const seed = async () => {
  const seeded = await fetchWorker("/admin/dev/seed", {
    body: JSON.stringify({
      setup: {
        accessAudience: "local-dev",
        accessCertsUrl:
          "https://example.cloudflareaccess.com/cdn-cgi/access/certs",
        address: "operator@example.test",
        canonicalHost: "localhost:8787",
        domain: "example.test",
      },
    }),
    headers: {
      authorization: `Bearer ${bindings.BOOTSTRAP_TOKEN}`,
      "content-type": "application/json",
    },
    method: "POST",
  });
  expect(seeded.status).toBe(200);
  operator = ((await seeded.json()) as { appPassword: string }).appPassword;
};

const newOwner = async (local: string): Promise<Owner> => {
  if (operator === "") {
    await seed();
  }
  const created = await admin("POST", "/admin/users", {
    address: `${local}@example.test`,
  });
  expect(created.status).toBe(201);
  const { account: row, user } = created.body as {
    account: { id: string };
    user: { id: string };
  };
  const password = await admin("POST", "/admin/app-passwords", {
    label: "restore",
    userId: user.id,
  });
  return {
    accountId: row.id,
    address: `${local}@example.test`,
    auth: `Bearer ${(password.body as { secret: string }).secret}`,
  };
};

type Invocation = [string, Record<string, unknown>, string];

const jmap = async (owner: Owner, methodCalls: Invocation[]) => {
  const response = await fetchWorker("/jmap/api", {
    body: JSON.stringify({ methodCalls, using: USING }),
    headers: { authorization: owner.auth, "content-type": "application/json" },
    method: "POST",
  });
  return {
    body: (await response.json()) as { methodResponses: Invocation[] },
    retryAfter: response.headers.get("retry-after"),
    status: response.status,
  };
};

const first = (answer: Awaited<ReturnType<typeof jmap>>) =>
  answer.body.methodResponses[0]?.[1] ?? {};

const receive = async (
  owner: Owner,
  subject: string,
  workerEnv: Env = bindings
): Promise<string[]> => {
  const raw = new TextEncoder().encode(
    [
      "From: Sender <sender@example.net>",
      `To: ${owner.address}`,
      `Subject: ${subject}`,
      `Message-ID: <${subject.replaceAll(" ", "-")}@example.net>`,
      "",
      `Body of ${subject}.`,
      "",
    ].join("\r\n")
  );
  const rejects: string[] = [];
  const execution = createExecutionContext();
  await worker.email(
    {
      from: "sender@example.net",
      headers: new Headers(),
      raw: new Blob([raw]).stream(),
      rawSize: raw.byteLength,
      setReject: (reason: string) => rejects.push(reason),
      to: owner.address,
    } as unknown as ForwardableEmailMessage,
    workerEnv,
    execution
  );
  await waitOnExecutionContext(execution);
  return rejects;
};

/** Every state string a response carries, put aside: an Epoch change moves them all. */
const withoutStates = (value: unknown): unknown => {
  if (Array.isArray(value)) {
    return value.map(withoutStates);
  }
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value)
        .filter(([key]) => !/state$/iu.test(key))
        .map(([key, inner]) => [key, withoutStates(inner)])
    );
  }
  return value;
};

/** What the owner sees: Emails, Mailboxes, search, Identities, Sieve scripts, Submissions. */
const snapshot = async (owner: Owner) => {
  const { accountId } = owner;
  const { body } = await jmap(owner, [
    ["Email/query", { accountId, sort: [{ property: "subject" }] }, "q"],
    [
      "Email/get",
      {
        "#ids": { name: "Email/query", path: "/ids", resultOf: "q" },
        accountId,
        properties: ["subject", "keywords", "mailboxIds"],
      },
      "g",
    ],
    [
      "Mailbox/get",
      { accountId, properties: ["name", "role", "parentId", "totalEmails"] },
      "m",
    ],
    [
      "Email/query",
      { accountId, filter: { text: "Body" }, sort: [{ property: "subject" }] },
      "s",
    ],
    ["Identity/get", { accountId }, "i"],
    ["SieveScript/get", { accountId }, "v"],
    [
      "EmailSubmission/get",
      { accountId, properties: ["emailId", "undoStatus"] },
      "e",
    ],
  ]);
  return body.methodResponses.map(([name, args]) => [name, args]);
};

const directoryStub = () =>
  bindings.DIRECTORY.get(bindings.DIRECTORY.idFromName("directory"));
const objectStub = (owner: Owner, generation: number) =>
  bindings.ACCOUNT.get(
    bindings.ACCOUNT.idFromName(accountObjectName(owner.accountId, generation))
  );

interface RestoreView {
  phase: string;
  kind: string;
  toGeneration: number;
  fromGeneration: number;
  error: string | null;
  options: { pitr?: { undoBookmark?: string } };
  progress: {
    stage?: string;
    rows: number;
    slices: number;
    report?: {
      unreferenced: number;
      newer: number;
      newerInbound: number;
      recovered: number;
    };
  } | null;
}

const restoreOf = async (owner: Owner) =>
  (await admin("GET", `/admin/accounts/${owner.accountId}/restore`)).body as {
    account: { generation: number };
    restore: RestoreView | null;
  };

/**
 * Runs the Directory's job and the target's alarm until the restore reaches `phase` (or ends),
 * evicting every object involved after each round when `crash` is set.
 */
const drive = async (owner: Owner, until: string, crash = false) => {
  const rpc = directoryStub() as unknown as PushDirectoryRpc;
  const start = Date.now();
  let last = "";
  // Bounded by progress: ten rounds in a row that move neither the phase nor the build fail it.
  for (let round = 0, still = 0; still < 10; round += 1) {
    const { restore } = await restoreOf(owner);
    if (restore === null || restore.phase === until) {
      return restore;
    }
    const seen = JSON.stringify([
      restore.phase,
      restore.progress,
      restore.error,
    ]);
    still = seen === last ? still + 1 : 0;
    last = seen;
    await rpc.runScheduled(ctx, start + (round + 1) * 5000);
    if (restore.kind === "restore") {
      await runTargetAlarm(objectStub(owner, restore.toGeneration));
    }
    if (crash) {
      for (const stub of [
        directoryStub(),
        objectStub(owner, restore.fromGeneration),
        objectStub(owner, restore.toGeneration),
      ]) {
        // An object not running has nothing to lose.
        await evictDurableObject(stub).catch(() => null);
      }
    }
  }
  throw new Error(`the restore did not reach ${until}`);
};

/** The jobs of an object, as a fingerprint of how far they are. */
const jobsOf = (stub: DurableObjectStub, kind: string) =>
  runInDurableObject(stub, (_o, state) =>
    JSON.stringify(
      state.storage.sql
        .exec(
          "SELECT id, dueAt, payloadJson, attempts FROM jobs WHERE kind = ?",
          kind
        )
        .toArray()
    )
  );

/**
 * Runs an Account's alarm (joining any run the platform makes) until `done`, bounded by progress:
 * it gives up only after three runs in a row leave the `kind` jobs as they were.
 */
const runJobsUntil = async (
  stub: DurableObjectStub,
  kind: string,
  done: () => Promise<boolean>
) => {
  let last = "";
  for (let still = 0; still < 3;) {
    if (await done()) {
      return;
    }
    await runAccountAlarm(stub);
    const now = await jobsOf(stub, kind);
    still = now === last ? still + 1 : 0;
    last = now;
  }
  if (!(await done())) {
    throw new Error(`the ${kind} job made no progress`);
  }
};

/** Runs the Account's alarm until its backup of today is in R2. */
const backup = async (owner: Owner, generation = 0) => {
  const asked = await admin(
    "POST",
    `/admin/accounts/${owner.accountId}/backup`
  );
  expect(asked.status).toBe(202);
  const before = Date.now();
  await runJobsUntil(objectStub(owner, generation), "backup", async () => {
    const { backups } = (
      await admin("GET", `/admin/accounts/${owner.accountId}/backups`)
    ).body as { backups: { date: string; uploaded: string }[] };
    return backups.some(
      (row) => row.date === today() && Date.parse(row.uploaded) >= before - 1000
    );
  });
};

/** Rows of every table but the volatile ones, as a restore must bring them back. */
const tablesOf = (stub: DurableObjectStub) =>
  runInDurableObject(stub, (_o, state) => {
    const { sql } = state.storage;
    const names = sql
      .exec<{ name: string }>(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%' AND (name = 'fts_docs' OR name NOT LIKE 'fts%') AND name NOT IN ('jobs', 'stale_fts', 'do_subscribers', 'do_dqs_cache', 'do_delivery_receipts') ORDER BY name"
      )
      .toArray()
      .map((row) => row.name);
    return Object.fromEntries(
      names.map((name) => [
        name,
        sql
          .exec(
            name === "meta"
              ? "SELECT * FROM meta WHERE key NOT LIKE 'do_%' AND key NOT IN ('epoch', 'migration_wakes', 'contact_domains_fingerprint', 'next_email_id', 'next_thread_id', 'change_counter') ORDER BY key"
              : `SELECT * FROM "${name}" ORDER BY 1, 2`
          )
          .toArray(),
      ])
    );
  });

/** Mailbox rows without the IMAP state a Restore resets (ADR 0035), and their UIDVALIDITYs. */
const withoutImapState = (rows: Record<string, SqlStorageValue>[]) => ({
  rows: rows.map((row) => {
    const rest = { ...row };
    delete rest.uidValidity;
    delete rest.highestModseq;
    delete rest.totalSize;
    return rest;
  }),
  validities: rows.map((row) => Number(row.uidValidity)),
});

const metaOf = (stub: DurableObjectStub, key: string) =>
  runInDurableObject(
    stub,
    (_o, state) =>
      state.storage.sql
        .exec<{ value: string | number }>(
          "SELECT value FROM meta WHERE key = ?",
          key
        )
        .toArray()[0]?.value ?? null
  );

/** The guard invariants an object's store violates. */
const invariantsOf = (stub: DurableObjectStub) =>
  runInDurableObject(stub, (_o, state) =>
    verifyInvariants(durableObjectDb(state.storage))
  );

const sequencesOf = (stub: DurableObjectStub) =>
  runInDurableObject(stub, (_o, state) =>
    Object.fromEntries(
      state.storage.sql
        .exec<{ name: string; seq: number }>(
          "SELECT name, seq FROM sqlite_sequence"
        )
        .toArray()
        .map((row) => [row.name, row.seq])
    )
  );

const createMailboxes = async (
  owner: Owner,
  create: Record<string, { name: string; parentId?: string }>
): Promise<Record<string, string>> => {
  const created = first(
    await jmap(owner, [
      ["Mailbox/set", { accountId: owner.accountId, create }, "c"],
    ])
  ).created as Record<string, { id: string }>;
  return Object.fromEntries(
    Object.entries(created).map(([key, { id }]) => [key, id])
  );
};

/** Uploads a blob through the JMAP upload endpoint. */
const upload = async (owner: Owner, content: string): Promise<string> => {
  const uploaded = await fetchWorker(`/jmap/upload/${owner.accountId}`, {
    body: content,
    headers: {
      authorization: owner.auth,
      "content-length": String(new TextEncoder().encode(content).length),
      "content-type": "text/plain",
    },
    method: "POST",
  });
  expect(uploaded.status).toBe(200);
  return ((await uploaded.json()) as { blobId: string }).blobId;
};

/** Three messages, the first flagged, and a folder nested under a newer one. */
const seedMail = async (owner: Owner) => {
  for (const subject of ["Alpha one", "Beta two", "Gamma three"]) {
    expect(await receive(owner, subject)).toEqual([]);
  }
  const [flagged = ""] = first(
    await jmap(owner, [["Email/query", { accountId: owner.accountId }, "q"]])
  ).ids as string[];
  const { kept = "" } = await createMailboxes(owner, {
    kept: { name: "Kept" },
  });
  const { old = "" } = await createMailboxes(owner, { old: { name: "Old" } });
  await jmap(owner, [
    [
      "Mailbox/set",
      { accountId: owner.accountId, update: { [kept]: { parentId: old } } },
      "u",
    ],
    [
      "Email/set",
      {
        accountId: owner.accountId,
        update: { [flagged]: { "keywords/$flagged": true } },
      },
      "f",
    ],
  ]);
};

/** The id of the Mailbox with `role`. */
const roleMailbox = async (owner: Owner, role: string): Promise<string> => {
  const list = first(
    await jmap(owner, [
      ["Mailbox/get", { accountId: owner.accountId, ids: null }, "m"],
    ])
  ).list as { id: string; role: string | null }[];
  return String(list.find((mailbox) => mailbox.role === role)?.id);
};

/** An active Sieve script, an Identity, and a draft submitted from it. */
const seedObjects = async (owner: Owner) => {
  const script = await upload(
    owner,
    'require "fileinto";\nif header :contains "subject" "Kept" { fileinto "Old/Kept"; }\n'
  );
  const drafts = await roleMailbox(owner, "drafts");
  const { accountId } = owner;
  const made = await jmap(owner, [
    [
      "SieveScript/set",
      {
        accountId,
        create: { s: { blobId: script, name: "main" } },
        onSuccessActivateScript: "#s",
      },
      "v",
    ],
    [
      "Identity/set",
      { accountId, create: { me: { email: owner.address } } },
      "i",
    ],
    [
      "Email/set",
      {
        accountId,
        create: {
          draft: {
            bodyValues: { body: { value: "Hi there" } },
            from: [{ email: owner.address }],
            keywords: { $draft: true, $seen: true },
            mailboxIds: { [drafts]: true },
            subject: "Outbound",
            textBody: [{ partId: "body", type: "text/plain" }],
            to: [{ email: "friend@example.test" }],
          },
        },
      },
      "d",
    ],
    [
      "EmailSubmission/set",
      { accountId, create: { send: { emailId: "#draft", identityId: "#me" } } },
      "e",
    ],
  ]);
  for (const [name, args] of made.body.methodResponses) {
    expect(name, JSON.stringify(args)).not.toBe("error");
    expect(args.notCreated, name).toBeFalsy();
  }
};

/** The Submission's undo status. */
const submissionStatus = async (owner: Owner): Promise<string> => {
  const list = first(
    await jmap(owner, [
      [
        "EmailSubmission/get",
        { accountId: owner.accountId, properties: ["undoStatus"] },
        "e",
      ],
    ])
  ).list as { undoStatus: string }[];
  return String(list[0]?.undoStatus);
};

/** Runs the send job on the Account's alarm, with a SEND that accepts everything. */
const sendSubmission = async (owner: Owner) => {
  await runInDurableObject(objectStub(owner, 0), (object) => {
    const wrapped = object as unknown as { env: Env };
    wrapped.env = {
      ...wrapped.env,
      SEND: {
        send: () => Promise.resolve({ messageId: "provider-restore-1" }),
      } as unknown as SendEmail,
    };
  });
  await runJobsUntil(
    objectStub(owner, 0),
    "send",
    async () => (await submissionStatus(owner)) === "final"
  );
};

/**
 * The owner's Account: three messages, one flagged, a folder nested under a newer one, an
 * Identity, an active Sieve script and a sent Submission (whose accepted recipient is a contact).
 */
const populate = async (owner: Owner) => {
  await seedMail(owner);
  await seedObjects(owner);
  await sendSubmission(owner);
};

/** The `state` an Email/get answers now. */
const emailStateOf = async (owner: Owner): Promise<string> =>
  String(
    first(
      await jmap(owner, [
        ["Email/get", { accountId: owner.accountId, ids: [] }, "g"],
      ])
    ).state
  );

/** The Epoch a snapshot's first Email/query state carries. */
const epochOfSnapshot = (taken: unknown[][]): string =>
  String(
    (taken[0]?.[1] as { queryState?: string } | undefined)?.queryState
  ).split(".")[0] ?? "";

/** Whether `sinceState` is answered `cannotCalculateChanges`. */
const changesRefused = async (owner: Owner, sinceState: string) => {
  const changes = await jmap(owner, [
    ["Email/changes", { accountId: owner.accountId, sinceState }, "c"],
  ]);
  const [name, args] = changes.body.methodResponses[0] ?? [];
  return name === "error" && args?.type === "cannotCalculateChanges";
};

/** What a call to a former object answers: its referral, as an error message. */
const refusalOf = async (former: AccountRpc): Promise<string> => {
  try {
    await former.currentState(ctx);
    return "answered";
  } catch (error) {
    return String(error);
  }
};

/** During the hold: a write is refused as retryable, and inbound mail goes to the retry queue. */
const expectHeld = async (owner: Owner) => {
  const write = await jmap(owner, [
    [
      "Mailbox/set",
      { accountId: owner.accountId, create: { x: { name: "Refused" } } },
      "c",
    ],
  ]);
  expect(write.status).toBe(503);
  expect(write.retryAfter).not.toBeNull();
  const queued: DeliveryRetryMessage[] = [];
  const capturing = {
    ...bindings,
    DELIVERY_RETRY: {
      send: (message: DeliveryRetryMessage) => {
        queued.push(message);
        return Promise.resolve();
      },
    },
  } as unknown as Env;
  expect(await receive(owner, "Epsilon during hold", capturing)).toEqual([]);
  expect(queued.map((message) => message.accountId)).toEqual([owner.accountId]);
};

/** The id marks of `restored` are at least `live`'s. */
const expectMarksKept = async (
  restored: DurableObjectStub,
  live: Record<string, number>
) => {
  const marks = await sequencesOf(restored);
  for (const [name, seq] of Object.entries(live)) {
    expect(marks[name] ?? 0, name).toBeGreaterThanOrEqual(seq);
  }
};

/**
 * Holds the first put of the Account's pending recovery facts, as an R2 put that answers only long
 * after its deadline; `land` makes it then. Later puts go through.
 */
const holdFirstPendingPut = async (
  stub: DurableObjectStub,
  owner: Owner
): Promise<{ held: () => boolean; land: () => Promise<void> }> => {
  const prefix = `acct/${owner.accountId}/pitr/pending`;
  let landing: (() => Promise<void>) | null = null;
  let taken = false;
  await runInDurableObject(stub, (instance) => {
    const wrapped = instance as unknown as { env: Env };
    wrapped.env = {
      ...wrapped.env,
      MAIL: new Proxy(bindings.MAIL, {
        get: (target, property) => {
          const value = Reflect.get(target, property) as (
            ...args: unknown[]
          ) => unknown;
          if (property !== "put") {
            return value.bind(target);
          }
          return (asked: string, ...rest: unknown[]) => {
            if (!asked.startsWith(prefix) || taken) {
              return value.apply(target, [asked, ...rest]);
            }
            taken = true;
            // oxlint-disable-next-line promise/avoid-new -- settled by `land`, late
            return new Promise((resolve) => {
              landing = async () => {
                resolve(await value.apply(target, [asked, ...rest]));
              };
            });
          };
        },
      }),
    };
  });
  return {
    held: () => landing !== null,
    land: async () => {
      await landing?.();
    },
  };
};

/** A mark whose put of the facts is held, answered once its deadline passes: the call's error. */
const markPastDeadline = async (
  stub: DurableObjectStub,
  id: string,
  hold: { held: () => boolean }
): Promise<string> => {
  await runInDurableObject(stub, () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  });
  try {
    const marking = (async () => {
      try {
        await (stub as unknown as AccountRpc).move(ctx, {
          id,
          since: Date.now() - 1000,
          step: "pitrMark",
          to: 0,
        });
        return "marked";
      } catch (error) {
        return String(error);
      }
    })();
    await vi.waitFor(() => {
      expect(hold.held()).toBe(true);
    });
    await runInDurableObject(stub, async () => {
      await vi.advanceTimersByTimeAsync(R2_CALL_TIMEOUT_MS + 1000);
    });
    return await marking;
  } finally {
    await runInDurableObject(stub, () => {
      vi.useRealTimers();
    });
  }
};

/** Queues a send of the live object, after the mark: a recovery's facts would drop it. */
const queueSend = (stub: DurableObjectStub) =>
  runInDurableObject(stub, (_o, state) => {
    state.storage.sql.exec(
      "INSERT INTO jobs (kind, dueAt, payloadJson) VALUES ('send', ?, '{}')",
      Date.now() + 86_400_000
    );
  });

const quiet = () => {
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
};

describe("restoring an Account from a backup", () => {
  test("a dump becomes a new generation equal to it, with a new Epoch and no id given twice", async () => {
    quiet();
    const owner = await newOwner("restorer");
    await populate(owner);
    // A Correspondent whose key was written under other skeleton data: the restore rewrites it, as
    // the keys' fingerprint is not replayed.
    const staled = await runInDurableObject(
      objectStub(owner, 0),
      (_o, state) => {
        new AccountStore(durableObjectDb(state.storage)).recordContact(
          "friend@stale.example"
        );
        const cursor = state.storage.sql.exec(
          "INSERT INTO do_contact_domain_skeletons (skeleton, registrable, domain) VALUES ('obsolete', 'obsolete', 'stale.example')"
        );
        cursor.toArray();
        return cursor.rowsWritten;
      }
    );
    expect(staled).toBeGreaterThan(0);
    await backup(owner);
    const atBackup = await snapshot(owner);
    const tables = await tablesOf(objectStub(owner, 0));
    expect(tables.contacts).not.toHaveLength(0);
    expect(tables.submissions).toHaveLength(1);
    const emailState = await emailStateOf(owner);

    // After the backup: one more message, one more Mailbox.
    expect(await receive(owner, "Delta newer")).toEqual([]);
    const { after = "" } = await createMailboxes(owner, {
      after: { name: "After" },
    });
    const liveEpoch = Number(await metaOf(objectStub(owner, 0), "epoch"));
    const liveMarks = await sequencesOf(objectStub(owner, 0));
    const liveNextEmail = Number(
      await metaOf(objectStub(owner, 0), "next_email_id")
    );

    // A recovery's facts a failed delete left in R2 after generation 0 settled them: not the
    // restored generation's, which does not carry the done mark.
    await runInDurableObject(objectStub(owner, 0), (_o, state) => {
      state.storage.sql.exec(
        "INSERT OR REPLACE INTO meta (key, value) VALUES ('do_pitr_done', 'stale')"
      );
    });
    const stale = `acct/${owner.accountId}/pitr/pending/stale.json`;
    await bindings.MAIL.put(
      stale,
      JSON.stringify({ id: "stale", live: null, to: 0 })
    );

    const route = `/admin/accounts/${owner.accountId}/restore`;
    expect(await admin("POST", route, { from: today() })).toMatchObject({
      body: {
        restore: { fromGeneration: 0, kind: "restore", phase: "holding" },
      },
      status: 202,
    });
    // A second restore or a move meanwhile is refused.
    expect((await admin("POST", route, { from: today() })).body.code).toBe(
      "moveInProgress"
    );
    expect(
      (
        await admin("POST", `/admin/accounts/${owner.accountId}/move`, {
          region: "weur",
        })
      ).status
    ).toBe(409);
    await runDirectoryAlarm(directoryStub());
    await expectHeld(owner);

    const graced = await drive(owner, "grace");
    expect(graced).toMatchObject({
      kind: "restore",
      phase: "grace",
      // The replay took several alarm runs, and the scan found what came after the backup.
      progress: {
        report: { newer: 2, newerInbound: 2, recovered: 0 },
        slices: expect.toSatisfy((slices: number) => slices > 3),
      },
    });
    expect((await restoreOf(owner)).account.generation).toBe(1);
    const placed = await admin("GET", `/admin/accounts/${owner.accountId}`);
    expect(placed.body.placement).toMatchObject({ via: "restore" });

    // The data is the dump's, consistent; every state string has the new Epoch.
    const restored = await snapshot(owner);
    expect(withoutStates(restored)).toEqual(withoutStates(atBackup));
    // Every Mailbox takes a UIDVALIDITY above its old one, and its IMAP state is recounted at the
    // first IMAP read (ADR 0035); the contact domain keys are rewritten by a job the finish queues
    // (ADR 0052); the rest is the dump's.
    const { do_contact_domain_skeletons: restoredKeys, ...restoredTables } =
      await tablesOf(objectStub(owner, 1));
    const { do_contact_domain_skeletons: _keys, ...dumpedTables } = tables;
    const dumped = withoutImapState(tables.mailboxes ?? []);
    const replayed = withoutImapState(restoredTables.mailboxes ?? []);
    expect({ ...restoredTables, mailboxes: replayed.rows }).toEqual({
      ...dumpedTables,
      mailboxes: dumped.rows,
    });
    expect(restoredKeys).not.toHaveLength(0);
    expect(Math.min(...replayed.validities)).toBeGreaterThan(
      Math.max(...dumped.validities)
    );
    expect(await invariantsOf(objectStub(owner, 1))).toEqual([]);
    const epoch = Number(await metaOf(objectStub(owner, 1), "epoch"));
    expect(epoch).toBe(liveEpoch + 1);
    expect(epochOfSnapshot(restored)).toBe(String(epoch));
    expect(epochOfSnapshot(atBackup)).toBe(String(liveEpoch));
    // A client's state from before the restore is answered cannotCalculateChanges.
    expect(await changesRefused(owner, emailState)).toBe(true);
    // The id marks are the live object's: the Mailbox made after the backup keeps its id used.
    await expectMarksKept(objectStub(owner, 1), liveMarks);
    // Email ids come from a meta counter: the one handed out after the backup stays used.
    expect(
      Number(await metaOf(objectStub(owner, 1), "next_email_id"))
    ).toBeGreaterThanOrEqual(liveNextEmail);
    const { again = "" } = await createMailboxes(owner, {
      again: { name: "Again" },
    });
    expect(Number(again)).toBeGreaterThan(Number(after));
    // The leftover facts were not taken.
    expect(await metaOf(objectStub(owner, 1), "do_pitr_done")).toBeNull();
    await bindings.MAIL.delete(stale);
    // The finish queued the rewrite of the restored contacts' domain keys, which the alarms run.
    const obsolete = () =>
      runInDurableObject(
        objectStub(owner, 1),
        (_o, state) =>
          state.storage.sql
            .exec(
              "SELECT 1 FROM do_contact_domain_skeletons WHERE registrable = 'obsolete'"
            )
            .toArray().length
      );
    await runJobsUntil(
      objectStub(owner, 1),
      "contact domains",
      async () =>
        (await jobsOf(objectStub(owner, 1), "contact domains")) === "[]"
    );
    expect(await obsolete()).toBe(0);
    expect(
      await metaOf(objectStub(owner, 1), "contact_domains_fingerprint")
    ).not.toBeNull();
    // The former object refers.
    expect(
      await refusalOf(objectStub(owner, 0) as unknown as AccountRpc)
    ).toContain("accountMoved:1");
  });

  test("with recoverNewer, mail newer than the backup is put back; a crash after every step resumes", async () => {
    quiet();
    const owner = await newOwner("recoverer");
    for (const subject of ["Alpha one", "Beta two"]) {
      expect(await receive(owner, subject)).toEqual([]);
    }
    await backup(owner);
    expect(await receive(owner, "Gamma newer")).toEqual([]);
    // Mail deleted since stays in R2 for its grace; the restore must not bring it back.
    expect(await receive(owner, "Delta deleted")).toEqual([]);
    const ids = first(
      await jmap(owner, [
        [
          "Email/query",
          {
            accountId: owner.accountId,
            filter: { subject: "Delta deleted" },
          },
          "q",
        ],
      ])
    ).ids as string[];
    await jmap(owner, [
      ["Email/set", { accountId: owner.accountId, destroy: ids }, "d"],
    ]);
    expect(
      (
        await admin("POST", `/admin/accounts/${owner.accountId}/restore`, {
          from: today(),
          recoverNewer: true,
        })
      ).status
    ).toBe(202);
    const graced = await drive(owner, "grace", true);
    expect(graced?.progress?.report).toMatchObject({
      newer: 2,
      newerInbound: 2,
      recovered: 1,
    });
    const listed = first(
      await jmap(owner, [
        [
          "Email/query",
          { accountId: owner.accountId, sort: [{ property: "subject" }] },
          "q",
        ],
        [
          "Email/get",
          {
            "#ids": { name: "Email/query", path: "/ids", resultOf: "q" },
            accountId: owner.accountId,
            properties: ["subject"],
          },
          "g",
        ],
      ])
    );
    expect(listed.ids).toHaveLength(3);
  });

  test("a restore is canceled before its commit, and refused under hold, during a move and for an unused Account", async () => {
    quiet();
    const owner = await newOwner("canceler");
    expect(
      await admin("POST", `/admin/accounts/${owner.accountId}/restore`, {
        from: today(),
      })
    ).toMatchObject({ body: { code: "accountUnplaced" }, status: 409 });
    expect(await receive(owner, "Alpha one")).toEqual([]);
    expect(
      await admin("POST", `/admin/accounts/${owner.accountId}/restore`, {
        from: "2020-01-01",
      })
    ).toMatchObject({ body: { code: "backupNotFound" }, status: 404 });
    await backup(owner);
    const route = `/admin/accounts/${owner.accountId}/restore`;

    expect(
      (await admin("POST", `/admin/accounts/${owner.accountId}/hold`)).status
    ).toBeLessThan(300);
    expect(await admin("POST", route, { from: today() })).toMatchObject({
      body: { code: "accountHeld" },
      status: 409,
    });
    expect(
      (await admin("POST", `/admin/accounts/${owner.accountId}/unhold`)).status
    ).toBeLessThan(300);

    expect(
      (
        await admin("POST", `/admin/accounts/${owner.accountId}/move`, {
          region: "weur",
        })
      ).status
    ).toBe(202);
    expect(await admin("POST", route, { from: today() })).toMatchObject({
      body: { code: "moveInProgress" },
      status: 409,
    });
    expect(
      (await admin("DELETE", `/admin/accounts/${owner.accountId}/move`)).status
    ).toBe(202);
    // The canceled move ends before the restore starts.
    const rpc = directoryStub() as unknown as PushDirectoryRpc;
    for (let round = 0; round < 10; round += 1) {
      await rpc.runScheduled(ctx, Date.now() + round * 5000);
    }

    const started = await admin("POST", route, { from: today() });
    expect(started.status).toBe(202);
    const target = (started.body.restore as RestoreView).toGeneration;
    await runDirectoryAlarm(directoryStub());
    await runTargetAlarm(objectStub(owner, target));
    expect(await admin("DELETE", route)).toMatchObject({
      body: { restore: { error: "canceled", phase: "aborting" } },
      status: 202,
    });
    expect((await drive(owner, "failed"))?.error).toBe("canceled");
    expect((await restoreOf(owner)).account.generation).toBe(0);
    // The Account serves and takes writes again.
    expect(
      (await createMailboxes(owner, { x: { name: "Free" } })).x
    ).toBeDefined();
    expect((await admin("DELETE", route)).status).toBe(409);
  });

  test("a backup asked for is written though nothing changed since the last one", async () => {
    quiet();
    const owner = await newOwner("asker");
    expect(await receive(owner, "Alpha one")).toEqual([]);
    await backup(owner);
    const key = `acct/${owner.accountId}/backup/${today()}.jsonl.gz`;
    await bindings.MAIL.delete(key);
    expect(await bindings.MAIL.head(key)).toBeNull();
    await backup(owner);
    expect(await bindings.MAIL.head(key)).not.toBeNull();
  });

  test("a restore whose build stops moving is given up, however long a large one may take", async () => {
    quiet();
    const owner = await newOwner("staller");
    expect(await receive(owner, "Alpha one")).toEqual([]);
    await backup(owner);
    const route = `/admin/accounts/${owner.accountId}/restore`;
    expect((await admin("POST", route, { from: today() })).status).toBe(202);
    const rpc = directoryStub() as unknown as PushDirectoryRpc;
    const now = Date.now();
    // Holding, then the build's first answers: its progress is stamped with when it moved.
    await rpc.runScheduled(ctx, now);
    await rpc.runScheduled(ctx, now + 5000);
    expect((await restoreOf(owner)).restore?.phase).toBe("copying");
    // Past a move's two hours the build may go on while it moves; 31 minutes still is too long.
    await rpc.runScheduled(ctx, now + 31 * 60_000);
    await rpc.runScheduled(ctx, now + 32 * 60_000);
    expect((await restoreOf(owner)).restore).toMatchObject({
      error: "stalled",
      phase: "failed",
    });
    expect(
      (await createMailboxes(owner, { x: { name: "Free" } })).x
    ).toBeDefined();
  });

  test("an undo during the grace returns to the replaced object, with another new Epoch", async () => {
    quiet();
    const owner = await newOwner("undoer");
    expect(await receive(owner, "Alpha one")).toEqual([]);
    await backup(owner);
    expect(await receive(owner, "Beta newer")).toEqual([]);
    const live = await snapshot(owner);
    const route = `/admin/accounts/${owner.accountId}/restore`;
    expect((await admin("POST", route, { undo: true })).body.code).toBe(
      "noRestoreToUndo"
    );
    expect((await admin("POST", route, { from: today() })).status).toBe(202);
    expect((await drive(owner, "grace"))?.toGeneration).toBe(1);
    const restoredEpoch = Number(await metaOf(objectStub(owner, 1), "epoch"));
    // Mail that reaches the restored object is not in the former one; the undo puts it back.
    expect(await receive(owner, "Gamma during grace")).toEqual([]);

    const undo = await admin("POST", route, { recoverNewer: true, undo: true });
    expect(undo).toMatchObject({
      body: { restore: { fromGeneration: 1, toGeneration: 2 } },
      status: 202,
    });
    const undone = await drive(owner, "grace");
    expect(undone).toMatchObject({
      progress: { report: { newerInbound: 1, recovered: 1 } },
      toGeneration: 2,
    });
    const after = await snapshot(owner);
    const [, [, got] = []] = after;
    const subjects = (got as { list: { subject: string }[] }).list.map(
      (email) => email.subject
    );
    expect(subjects).toEqual(["Alpha one", "Beta newer", "Gamma during grace"]);
    // Identities, Sieve scripts and Submissions are the former object's.
    expect(withoutStates(after.slice(4))).toEqual(withoutStates(live.slice(4)));
    expect(Number(await metaOf(objectStub(owner, 2), "epoch"))).toBe(
      restoredEpoch + 1
    );
    // Both former objects are wiped at the undo's grace end.
    const { restore } = await restoreOf(owner);
    const { wipeAt } = restore as unknown as { wipeAt: number };
    const rpc = directoryStub() as unknown as PushDirectoryRpc;
    await rpc.runScheduled(ctx, wipeAt + 1000);
    for (const generation of [0, 1]) {
      const left = await runInDurableObject(
        objectStub(owner, generation),
        (_o, state) =>
          state.storage.sql
            .exec<{ n: number }>("SELECT count(*) AS n FROM emails")
            .one().n
      );
      expect(left, `generation ${generation}`).toBe(0);
    }
  });
});

describe("point-in-time recovery", () => {
  test("an Account's recovery restarts its object, raises the Epoch and records an undo bookmark", async () => {
    quiet();
    const owner = await newOwner("pitr");
    expect(await receive(owner, "Alpha one")).toEqual([]);
    const before = await snapshot(owner);
    const emailState = String(
      (
        first(
          await jmap(owner, [
            ["Email/get", { accountId: owner.accountId, ids: [] }, "g"],
          ])
        ) as { state: string }
      ).state
    );
    const route = `/admin/accounts/${owner.accountId}/restore`;
    expect(
      await admin("POST", route, {
        at: new Date(Date.now() - 40 * 86_400_000).toISOString(),
      })
    ).toMatchObject({ status: 400 });
    expect(
      await admin("POST", route, { at: "2020-01-01T00:00:00Z" })
    ).toMatchObject({ status: 400 });
    const epoch = Number(await metaOf(objectStub(owner, 0), "epoch"));
    // A time after the Account's first use, which its object's history starts at.
    const placedAt = (
      (await admin("GET", `/admin/accounts/${owner.accountId}`)).body
        .placement as { at: number }
    ).at;
    await scheduler.wait(5);
    const started = await admin("POST", route, {
      at: new Date(placedAt + 1).toISOString(),
    });
    expect(started).toMatchObject({
      body: { restore: { kind: "pitr", phase: "marking" } },
      status: 202,
    });
    const done = await drive(owner, "restored");
    expect(done).toMatchObject({ kind: "pitr", phase: "restored" });
    const undo = done?.options.pitr?.undoBookmark;
    expect(undo).toMatch(/^fake:/u);
    expect((await restoreOf(owner)).account.generation).toBe(0);
    expect(Number(await metaOf(objectStub(owner, 0), "epoch"))).toBe(epoch + 1);
    expect(await metaOf(objectStub(owner, 0), "do_pitr_marker")).toBeNull();
    expect(await invariantsOf(objectStub(owner, 0))).toEqual([]);
    // No mark is left to pause the recovered object (an undo bookmark's storage holds one).
    expect(await metaOf(objectStub(owner, 0), "do_pitr_marked_at")).toBeNull();
    // The fake recovers no data; the states moved to the new Epoch.
    expect(withoutStates(await snapshot(owner))).toEqual(withoutStates(before));
    const changes = await jmap(owner, [
      [
        "Email/changes",
        { accountId: owner.accountId, sinceState: emailState },
        "c",
      ],
    ]);
    expect(changes.body.methodResponses[0]?.[0]).toBe("error");
    const audited = await admin(
      "GET",
      `/admin/audit?action=${encodeURIComponent("restore/pitr")}`
    );
    expect(JSON.stringify(audited.body)).toContain(String(undo));
    // The undo is another recovery, to the recorded bookmark.
    expect((await admin("POST", route, { bookmark: undo })).status).toBe(202);
    expect((await drive(owner, "restored"))?.phase).toBe("restored");
    expect(Number(await metaOf(objectStub(owner, 0), "epoch"))).toBe(epoch + 2);
    // A bookmark the platform refuses fails the recovery and leaves the Account writable.
    expect(
      (await admin("POST", route, { bookmark: "not-a-bookmark" })).status
    ).toBe(202);
    expect((await drive(owner, "failed"))?.error).toMatch(/pitrBookmark/u);
    expect(
      (await createMailboxes(owner, { x: { name: "Free" } })).x
    ).toBeDefined();
  });

  test("a recovery's mark keeps writes out on a restarted instance, until a refused bookmark lifts it", async () => {
    quiet();
    const owner = await newOwner("pitr-pause");
    expect(await receive(owner, "Alpha one")).toEqual([]);
    const object = objectStub(owner, 0) as unknown as AccountRpc;
    await object.move(ctx, {
      id: "manual",
      since: Date.now() - 1000,
      step: "pitrMark",
      to: 0,
    });
    await evictDurableObject(objectStub(owner, 0));
    const paused = await jmap(owner, [
      [
        "Mailbox/set",
        { accountId: owner.accountId, create: { y: { name: "Paused" } } },
        "c",
      ],
    ]);
    expect(paused.status).toBe(503);
    let refused = "";
    try {
      await (objectStub(owner, 0) as unknown as AccountRpc).move(ctx, {
        bookmark: "not-a-bookmark",
        id: "manual",
        step: "pitrRestore",
        to: 0,
      });
    } catch (error) {
      refused = String(error);
    }
    expect(refused).toContain("pitrBookmark");
    expect(
      (await createMailboxes(owner, { y: { name: "Unpaused" } })).y
    ).toBeDefined();
  });

  test("a recovered object's fresh instance takes its pending facts before its first write, if the Directory has not finished", async () => {
    quiet();
    const owner = await newOwner("pitr-early");
    expect(await receive(owner, "Alpha one")).toEqual([]);
    const epoch = Number(await metaOf(objectStub(owner, 0), "epoch"));
    const object = () => objectStub(owner, 0) as unknown as AccountRpc;
    await object().move(ctx, {
      id: "early",
      since: Date.now() - 1000,
      step: "pitrMark",
      to: 0,
    });
    const pending = `acct/${owner.accountId}/pitr/pending/early.json`;
    expect(await bindings.MAIL.head(pending)).not.toBeNull();
    // The recovery is armed and the object restarts; nobody calls pitrFinish.
    let restarted = "";
    try {
      await object().move(ctx, {
        at: Date.now() - 500,
        id: "early",
        step: "pitrRestore",
        to: 0,
      });
    } catch (error) {
      restarted = String(error);
    }
    expect(restarted).not.toBe("");
    // A client's write reaches the recovered object first: the facts are applied before it.
    expect(
      (await createMailboxes(owner, { z: { name: "First write" } })).z
    ).toBeDefined();
    expect(Number(await metaOf(objectStub(owner, 0), "epoch"))).toBe(epoch + 1);
    expect(await metaOf(objectStub(owner, 0), "do_pitr_done")).toBe("early");
    expect(await invariantsOf(objectStub(owner, 0))).toEqual([]);
    expect(await bindings.MAIL.head(pending)).toBeNull();
    // The Directory's finish, when it comes, answers restored, with what the settle applied.
    expect(
      await object().move(ctx, { id: "early", step: "pitrFinish", to: 0 })
    ).toMatchObject({
      applied: { emailsDropped: 0, sendsDropped: 0 },
      state: "restored",
    });
  });

  test("a job run or write that cannot check for a pending recovery does nothing and asks again later", async () => {
    quiet();
    const owner = await newOwner("pitr-closed");
    expect(await receive(owner, "Alpha one")).toEqual([]);
    const stub = objectStub(owner, 0);
    // A fresh instance whose R2 reads fail, with its backup job due.
    await evictDurableObject(stub).catch(() => null);
    const points: AnalyticsEngineDataPoint[] = [];
    await runInDurableObject(stub, (object, state) => {
      const wrapped = object as unknown as { env: Env };
      wrapped.env = {
        ...wrapped.env,
        MAIL: {
          ...wrapped.env.MAIL,
          list: () => Promise.reject(new Error("R2 unavailable")),
        } as unknown as R2Bucket,
        METRICS: {
          writeDataPoint: (point) => {
            points.push(point ?? {});
          },
        },
      };
      state.storage.sql.exec(
        "UPDATE jobs SET dueAt = ? WHERE kind = 'backup'",
        Date.now() - 1
      );
    });
    // A write is refused, retryably.
    const refused = await jmap(owner, [
      [
        "Mailbox/set",
        { accountId: owner.accountId, create: { y: { name: "Unchecked" } } },
        "c",
      ],
    ]);
    expect(refused.status).toBe(503);
    const before = await jobsOf(stub, "backup");
    await runAccountAlarm(stub);
    // The due backup did not run, and the alarm comes back in about 30 s.
    expect(await jobsOf(stub, "backup")).toBe(before);
    const alarm = await runInDurableObject(stub, (_o, state) =>
      state.storage.getAlarm()
    );
    expect((alarm ?? 0) - Date.now()).toBeGreaterThan(20_000);
    // Ten failed checks in a row (the write, the job run, eight more writes) count the alert.
    const stuck = () =>
      points.filter((point) => point.indexes?.[0] === "pitrChecks");
    for (let write = 0; write < 8; write += 1) {
      expect(stuck()).toEqual([]);
      const again = await jmap(owner, [
        [
          "Mailbox/set",
          { accountId: owner.accountId, create: { y: { name: "Unchecked" } } },
          "c",
        ],
      ]);
      expect(again.status).toBe(503);
    }
    expect(stuck().map((point) => point.blobs?.[2])).toEqual(["stuck"]);
    // R2 answers again: the next run checks, finds nothing pending, and runs the jobs.
    await runInDurableObject(stub, (object) => {
      (object as unknown as { env: Env }).env = bindings;
    });
    await backup(owner);
  });

  test("a recovery check whose R2 read never settles fails closed within its deadline and frees the queue", async () => {
    quiet();
    const owner = await newOwner("pitr-stalled");
    expect(await receive(owner, "Alpha one")).toEqual([]);
    const stub = objectStub(owner, 0);
    // A fresh instance whose R2 reads never answer, with its backup job due.
    await evictDurableObject(stub).catch(() => null);
    let reads = 0;
    await runInDurableObject(stub, (object, state) => {
      const wrapped = object as unknown as { env: Env };
      wrapped.env = {
        ...wrapped.env,
        MAIL: {
          ...wrapped.env.MAIL,
          list: () => {
            reads += 1;
            // oxlint-disable-next-line promise/avoid-new -- never settles, like the stalled read
            return new Promise<never>(() => {});
          },
        } as unknown as R2Bucket,
      };
      state.storage.sql.exec(
        "UPDATE jobs SET dueAt = ? WHERE kind = 'backup'",
        Date.now() - 1
      );
    });
    // The write is refused, retryably, once the check's deadline passes.
    const started = Date.now();
    const refused = await jmap(owner, [
      [
        "Mailbox/set",
        { accountId: owner.accountId, create: { y: { name: "Stalled" } } },
        "c",
      ],
    ]);
    expect(refused.status).toBe(503);
    expect(JSON.stringify(refused.body)).toContain("pitrCheckFailed");
    expect(Date.now() - started).toBeLessThan(10_000);
    // The job run behind it is not blocked: it checks again, fails closed and runs no job.
    const before = await jobsOf(stub, "backup");
    await runAccountAlarm(stub);
    expect(await jobsOf(stub, "backup")).toBe(before);
    expect(reads).toBe(2);
    // R2 answers again: the next write checks again and goes ahead, while the stalled reads
    // never settle and so apply nothing.
    await runInDurableObject(stub, (object) => {
      (object as unknown as { env: Env }).env = bindings;
    });
    expect(
      (await createMailboxes(owner, { z: { name: "Checked" } })).z
    ).toBeDefined();
    expect(reads).toBe(2);
    await backup(owner);
  });

  test("facts that fail to apply are asked for again: no job of the recovered time runs before them", async () => {
    quiet();
    const owner = await newOwner("pitr-retry");
    expect(await receive(owner, "Alpha one")).toEqual([]);
    // A fresh stub for each call: the restart breaks the one that saw it.
    const stub = () => objectStub(owner, 0);
    const object = () => stub() as unknown as AccountRpc;
    await object().move(ctx, {
      id: "retry",
      since: Date.now() - 1000,
      step: "pitrMark",
      to: 0,
    });
    const pending = `acct/${owner.accountId}/pitr/pending/retry.json`;
    const facts = await (await bindings.MAIL.get(pending))?.text();
    // A send of the recovered time the live object no longer had, due now.
    await runInDurableObject(stub(), (_o, state) => {
      state.storage.sql.exec(
        "INSERT INTO jobs (kind, dueAt, payloadJson) VALUES ('send', ?, '{}')",
        Date.now() - 1
      );
    });
    const stale = await jobsOf(stub(), "send");
    // Facts that do not apply (the settle throws), and the recovery runs.
    await bindings.MAIL.put(
      pending,
      JSON.stringify({ id: "retry", live: null, to: 0 })
    );
    try {
      await object().move(ctx, {
        at: Date.now() - 500,
        id: "retry",
        step: "pitrRestore",
        to: 0,
      });
    } catch {
      // The restart.
    }
    for (let run = 0; run < 2; run += 1) {
      await runAccountAlarm(stub());
      // Each run fails to settle and runs no job: the stale send is still there, untried.
      expect(await jobsOf(stub(), "send")).toBe(stale);
      expect(await metaOf(stub(), "do_pitr_done")).toBeNull();
    }
    // The facts apply at the next run, which drops the stale send.
    await bindings.MAIL.put(pending, facts ?? "");
    await runAccountAlarm(stub());
    expect(await metaOf(stub(), "do_pitr_done")).toBe("retry");
    expect(await jobsOf(stub(), "send")).toBe("[]");
    expect(await invariantsOf(stub())).toEqual([]);
  });

  test("a mark repeated on storage the recovery already replaced keeps the live facts", async () => {
    quiet();
    const owner = await newOwner("pitr-remark");
    expect(await receive(owner, "Alpha one")).toEqual([]);
    const object = () => objectStub(owner, 0) as unknown as AccountRpc;
    await object().move(ctx, {
      id: "remark",
      since: Date.now() - 1000,
      step: "pitrMark",
      to: 0,
    });
    const pending = `acct/${owner.accountId}/pitr/pending/remark.json`;
    const facts = await (await bindings.MAIL.get(pending))?.text();
    try {
      await object().move(ctx, {
        at: Date.now() - 500,
        id: "remark",
        step: "pitrRestore",
        to: 0,
      });
    } catch {
      // The restart onto storage without the mark.
    }
    // The Directory, told the mark lapsed, marks again: the recovered storage keeps the facts.
    expect(
      await object().move(ctx, {
        id: "remark",
        since: Date.now() - 1000,
        step: "pitrMark",
        to: 0,
      })
    ).toMatchObject({ state: "restored" });
    expect(await (await bindings.MAIL.get(pending))?.text()).toBe(facts);
    expect(await metaOf(objectStub(owner, 0), "do_pitr_marker")).toBeNull();
    expect(
      await object().move(ctx, { id: "remark", step: "pitrRestore", to: 0 })
    ).toMatchObject({ state: "restored" });
    expect(await metaOf(objectStub(owner, 0), "do_pitr_done")).toBe("remark");
  });

  test("a restore whose dump header read stalls fails retryably, not for good", async () => {
    quiet();
    const owner = await newOwner("restore-header-stall");
    const target = objectStub(owner, 1);
    const key = `acct/${owner.accountId}/backup/stalled.cby1`;
    let stalled = 0;
    await runInDurableObject(target, (instance) => {
      const wrapped = instance as unknown as { env: Env };
      wrapped.env = {
        ...wrapped.env,
        MAIL: new Proxy(bindings.MAIL, {
          get: (bucket, property) => {
            const value = Reflect.get(bucket, property) as (
              ...args: unknown[]
            ) => unknown;
            if (property !== "head") {
              return value.bind(bucket);
            }
            return (asked: string) => {
              if (asked === key && stalled === 0) {
                stalled += 1;
                // oxlint-disable-next-line promise/avoid-new -- an R2 head that never settles
                return new Promise(() => {});
              }
              return value.call(bucket, asked);
            };
          },
        }),
      };
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    });
    const restore = async (): Promise<string> => {
      try {
        return JSON.stringify(
          await (target as unknown as AccountRpc).move(ctx, {
            dump: { date: today(), key },
            live: accountObjectName(owner.accountId, 0),
            step: "restore",
            to: 1,
          })
        );
      } catch (error) {
        return `threw ${String(error)}`;
      }
    };
    try {
      const stalledRestore = restore();
      await vi.waitFor(() => {
        expect(stalled).toBe(1);
      });
      await runInDurableObject(target, async () => {
        await vi.advanceTimersByTimeAsync(R2_CALL_TIMEOUT_MS);
      });
      // Thrown, so the Directory asks again; not an answer that the restore failed.
      expect(await stalledRestore).toMatch(/^threw .*r2Stalled/u);
    } finally {
      await runInDurableObject(target, () => {
        vi.useRealTimers();
      });
    }
    // Asked again, R2 answers: the dump is missing, which fails the restore for good.
    expect(await restore()).toContain("backupUnreadable:missing");
  });

  test("a recovery given up whose put lands late leaves the next recovery's facts alone", async () => {
    quiet();
    const owner = await newOwner("pitr-late-other");
    expect(await receive(owner, "Alpha one")).toEqual([]);
    const stub = () => objectStub(owner, 0);
    const object = () => stub() as unknown as AccountRpc;
    const hold = await holdFirstPendingPut(stub(), owner);
    expect(await markPastDeadline(stub(), "first", hold)).toContain(
      "r2Stalled"
    );
    await object().move(ctx, { id: "first", step: "pitrUnmark", to: 0 });
    await object().move(ctx, {
      id: "second",
      since: Date.now() - 1000,
      step: "pitrMark",
      to: 0,
    });
    // The first recovery's put lands after the second marked.
    await hold.land();
    try {
      await object().move(ctx, {
        at: Date.now() - 500,
        id: "second",
        step: "pitrRestore",
        to: 0,
      });
    } catch {
      // The restart onto storage without the mark.
    }
    // The recovered storage takes the second recovery's own facts.
    expect(
      await object().move(ctx, { id: "second", step: "pitrRestore", to: 0 })
    ).toMatchObject({ state: "restored" });
    expect(await metaOf(stub(), "do_pitr_done")).toBe("second");
  });

  test("two recoveries given up in a row: the first one's facts landing late apply nothing", async () => {
    quiet();
    const owner = await newOwner("pitr-unmark-twice");
    expect(await receive(owner, "Alpha one")).toEqual([]);
    const stub = objectStub(owner, 0);
    const object = stub as unknown as AccountRpc;
    const epoch = Number(await metaOf(stub, "epoch"));
    const hold = await holdFirstPendingPut(stub, owner);
    expect(await markPastDeadline(stub, "first", hold)).toContain("r2Stalled");
    await object.move(ctx, { id: "first", step: "pitrUnmark", to: 0 });
    await object.move(ctx, {
      id: "second",
      since: Date.now() - 1000,
      step: "pitrMark",
      to: 0,
    });
    await object.move(ctx, { id: "second", step: "pitrUnmark", to: 0 });
    await queueSend(stub);
    const sends = await jobsOf(stub, "send");
    // The first recovery's put lands only now.
    await hold.land();
    await evictDurableObject(stub).catch(() => null);
    expect(
      (await createMailboxes(owner, { y: { name: "After" } })).y
    ).toBeDefined();
    expect(await jobsOf(stub, "send")).toBe(sends);
    expect(Number(await metaOf(stub, "epoch"))).toBe(epoch);
    expect(await metaOf(stub, "do_pitr_done")).toBeNull();
  });

  test("a mark whose put stalls is given up at once; its facts landing later are a leftover, never applied", async () => {
    quiet();
    const owner = await newOwner("pitr-unmark-stalled");
    expect(await receive(owner, "Alpha one")).toEqual([]);
    const stub = objectStub(owner, 0);
    const object = stub as unknown as AccountRpc;
    const epoch = Number(await metaOf(stub, "epoch"));
    const hold = await holdFirstPendingPut(stub, owner);
    expect(await markPastDeadline(stub, "stalled", hold)).toContain(
      "r2Stalled"
    );
    expect(await metaOf(stub, "do_pitr_marker")).toBe("stalled");
    // The unmark does not wait for the put.
    expect(
      await object.move(ctx, { id: "stalled", step: "pitrUnmark", to: 0 })
    ).toEqual({ state: "released" });
    expect(await metaOf(stub, "do_pitr_marker")).toBeNull();
    await hold.land();
    const pending = `acct/${owner.accountId}/pitr/pending/stalled.json`;
    expect(await bindings.MAIL.head(pending)).not.toBeNull();
    await queueSend(stub);
    const sends = await jobsOf(stub, "send");
    // A fresh instance checks for facts, finds the leftover and drops it.
    await evictDurableObject(stub).catch(() => null);
    expect(
      (await createMailboxes(owner, { y: { name: "After" } })).y
    ).toBeDefined();
    expect(await jobsOf(stub, "send")).toBe(sends);
    expect(Number(await metaOf(stub, "epoch"))).toBe(epoch);
    expect(await metaOf(stub, "do_pitr_done")).toBeNull();
    expect(await bindings.MAIL.head(pending)).toBeNull();
  });

  for (const restart of [false, true]) {
    test(`a mark marked again and given up, whose first put lands after the unmark, applies nothing${restart ? " after a restart" : ""}`, async () => {
      quiet();
      const owner = await newOwner(`pitr-remark-${restart}`);
      expect(await receive(owner, "Alpha one")).toEqual([]);
      const stub = objectStub(owner, 0);
      const object = stub as unknown as AccountRpc;
      const epoch = Number(await metaOf(stub, "epoch"));
      // An instance that has not checked for recovery facts yet.
      await evictDurableObject(stub).catch(() => null);
      const hold = await holdFirstPendingPut(stub, owner);
      expect(await markPastDeadline(stub, "again", hold)).toContain(
        "r2Stalled"
      );
      await object.move(ctx, {
        id: "again",
        since: Date.now() - 1000,
        step: "pitrMark",
        to: 0,
      });
      expect(
        await object.move(ctx, { id: "again", step: "pitrUnmark", to: 0 })
      ).toEqual({ state: "released" });
      await queueSend(stub);
      const sends = await jobsOf(stub, "send");
      // The first mark's put lands now, after the unmark deleted the second's facts.
      await hold.land();
      if (restart) {
        await evictDurableObject(stub).catch(() => null);
      }
      expect(
        (await createMailboxes(owner, { y: { name: "After" } })).y
      ).toBeDefined();
      expect(await jobsOf(stub, "send")).toBe(sends);
      expect(Number(await metaOf(stub, "epoch"))).toBe(epoch);
      expect(await metaOf(stub, "do_pitr_done")).toBeNull();
    });
  }

  test("a refused bookmark while the mark's put is unsettled gives the recovery up; the late facts apply nothing", async () => {
    quiet();
    const owner = await newOwner("pitr-unmark");
    expect(await receive(owner, "Alpha one")).toEqual([]);
    const stub = objectStub(owner, 0);
    const object = stub as unknown as AccountRpc;
    const epoch = Number(await metaOf(stub, "epoch"));
    const hold = await holdFirstPendingPut(stub, owner);
    expect(await markPastDeadline(stub, "unmark", hold)).toContain("r2Stalled");
    let refused = "answered";
    try {
      await object.move(ctx, {
        bookmark: "not-a-bookmark",
        id: "unmark",
        step: "pitrRestore",
        to: 0,
      });
    } catch (error) {
      refused = String(error);
    }
    expect(refused).toContain("pitrBookmark");
    expect(await metaOf(stub, "do_pitr_marker")).toBeNull();
    await queueSend(stub);
    const sends = await jobsOf(stub, "send");
    await hold.land();
    await evictDurableObject(stub).catch(() => null);
    expect(
      (await createMailboxes(owner, { y: { name: "Unmarked" } })).y
    ).toBeDefined();
    expect(await jobsOf(stub, "send")).toBe(sends);
    expect(Number(await metaOf(stub, "epoch"))).toBe(epoch);
    expect(await metaOf(stub, "do_pitr_done")).toBeNull();
  });

  test("a recovery that may be armed is never given up: the job keeps asking and raises an alert", async () => {
    quiet();
    const owner = await newOwner("pitr-stall");
    expect(await receive(owner, "Alpha one")).toEqual([]);
    const placedAt = (
      (await admin("GET", `/admin/accounts/${owner.accountId}`)).body
        .placement as { at: number }
    ).at;
    await scheduler.wait(5);
    // Every pitrRestore call fails as a lost connection would, from before the recovery starts:
    // the POST arms the Directory's alarm a second ahead, and workerd runs it itself.
    let failing = true;
    await runInDurableObject(directoryStub(), (instance) => {
      const wrapped = instance as unknown as { env: Env };
      const real = wrapped.env.ACCOUNT;
      wrapped.env = {
        ...wrapped.env,
        ACCOUNT: {
          get: (
            id: DurableObjectId,
            options?: DurableObjectNamespaceGetDurableObjectOptions
          ) => {
            const stub = real.get(id, options) as unknown as AccountRpc;
            return {
              applySettings: (c: never, settings: never) =>
                stub.applySettings(c, settings),
              move: (c: never, command: { step: string }) =>
                failing && command.step === "pitrRestore"
                  ? Promise.reject(new Error("Network connection lost."))
                  : stub.move(c, command as never),
            };
          },
          idFromName: (name: string) => real.idFromName(name),
        } as unknown as DurableObjectNamespace,
      };
    });
    const route = `/admin/accounts/${owner.accountId}/restore`;
    expect(
      (await admin("POST", route, { at: new Date(placedAt + 1).toISOString() }))
        .status
    ).toBe(202);
    const rpc = directoryStub() as unknown as PushDirectoryRpc;
    let now = Date.now();
    for (let round = 0; round < 14; round += 1) {
      now += 70_000;
      await rpc.runScheduled(ctx, now);
    }
    const stalled = (await restoreOf(owner)).restore as unknown as {
      phase: string;
    };
    expect(stalled.phase).toBe("restoring");
    const alerts = await admin("GET", "/admin/metrics?view=alerts");
    expect(JSON.stringify(alerts.body)).toContain(
      `pitrRecoveryStalled:${owner.accountId}`
    );
    // The object answers again: the recovery runs and finishes.
    failing = false;
    for (let round = 0; round < 6; round += 1) {
      now += 70_000;
      await rpc.runScheduled(ctx, now);
    }
    expect((await restoreOf(owner)).restore?.phase).toBe("restored");
    await runInDurableObject(directoryStub(), (instance) => {
      (instance as unknown as { env: Env }).env = bindings;
    });
  });
});
