/// <reference types="@cloudflare/vitest-plugin/types" />
// The pull import through the Account Durable Object: Import/set seals the password and schedules
// the job, the alarm enqueues a turn, and the import queue's consumer runs it, each step an RPC to
// the Account under the consumer's lease (ADR 0051). A live IMAP server is the Dovecot test's
// (`bun run test:import-dovecot`); here the turn reaches a host that does not resolve.
import { durableObjectDb } from "@cubby/sql/durable-object";
import { AccountStore } from "@cubby/store";
import {
  env,
  runDurableObjectAlarm,
  runInDurableObject,
} from "cloudflare:test";
import { expect, test, vi } from "vitest";

import type { Account } from "../../src/account/account-do";
import {
  accountImportHooks,
  directImportAccount,
  IMPORT_LEASE_MS,
  ImportLeaseLostError,
  localImportAccount,
  rpcImportAccount,
} from "../../src/account/import/account";
import { runImportTurn, turnDeps } from "../../src/account/import/runner";
import type { ImportMessage } from "../../src/account/import/runner";
import { runImportSlice } from "../../src/account/import/slice";
import { CHUNK_BYTES, MAX_GROUPED } from "../../src/account/import/source";
import type { ImportSource } from "../../src/account/import/source";
import { internalContext } from "../../src/contracts";
import type {
  AccountRpc,
  AccountSettings,
  DirectoryRpc,
} from "../../src/contracts";
import type { Env } from "../../src/env";
import { R2_CALL_TIMEOUT_MS, transferDeadline } from "../../src/r2-deadline";

const bindings = env as unknown as Env;
const marker = "import-test-marker";
const ctx = internalContext(marker, "import-request", "user", "admin");
const settings: AccountSettings = {
  addresses: ["owner@example.org"],
  burstPerMinute: 20,
  disabled: false,
  hold: false,
  junkRetentionDays: 30,
  outboundBudgetPerDay: 500,
  quotaHardBytes: 10_000_000,
  quotaSoftBytes: 9_000_000,
  sendingDomains: ["example.org"],
  sendingSuspended: false,
  shareLimit: 100,
  spamThresholds: { spam: 6, suspicious: 3.5 },
  traceUntil: null,
  trashRetentionDays: 30,
  undoWindowSeconds: 0,
};

const BACKUP_KEY = btoa(String.fromCodePoint(...new Uint8Array(32).fill(3)));
/** The Worker's env as the import queue's consumer has it, with the Accounts' marker and key. */
const consumerEnv: Env = { ...bindings, BACKUP_KEY, INTERNAL_MARKER: marker };

const instance = async (name: string) => {
  const stub = bindings.ACCOUNT.get(
    bindings.ACCOUNT.idFromName(name)
  ) as DurableObjectStub<Account>;
  // What the Account enqueued for the import queue's consumer.
  const enqueued: ImportMessage[] = [];
  await runInDurableObject(stub, (object: Account) => {
    const wrapped = object as unknown as { env: Env };
    wrapped.env = {
      ...wrapped.env,
      BACKUP_KEY,
      DIRECTORY: {
        get: () =>
          ({
            updateUsage: () => Promise.resolve(),
          }) satisfies Partial<DirectoryRpc>,
        idFromName: () => ({}),
      } as unknown as DurableObjectNamespace,
      IMPORT_QUEUE: {
        send: (body: ImportMessage) => {
          enqueued.push(body);
          return Promise.resolve();
        },
      } as unknown as Queue,
      INTERNAL_MARKER: marker,
    };
  });
  const rpc = stub as unknown as AccountRpc;
  await rpc.applySettings(ctx, settings);
  return { enqueued, rpc, stub };
};

const call = async (
  rpc: AccountRpc,
  name: string,
  method: string,
  args: Record<string, unknown>
) => {
  const response = (await rpc.jmap(ctx, {
    methodCalls: [[method, { accountId: name, ...args }, "0"]],
    using: ["urn:ietf:params:jmap:core", "urn:cubby:ext"],
  })) as { methodResponses: [string, Record<string, unknown>, string][] };
  return response.methodResponses[0]?.[1] ?? {};
};

test("Import/set seals the password, schedules the job and never returns the password", async () => {
  const name = "import-create";
  const { rpc, stub } = await instance(name);
  const refused = await call(rpc, name, "Import/set", {
    create: {
      local: { host: "127.0.0.1", password: "secret-1", username: "me" },
    },
  });
  expect(refused.notCreated).toMatchObject({
    local: { properties: ["host"], type: "invalidProperties" },
  });
  const created = await call(rpc, name, "Import/set", {
    create: {
      remote: {
        host: "imap.example.invalid",
        password: "secret-1",
        username: "me@example.invalid",
      },
    },
  });
  const id = (created.created as Record<string, { id: string }>).remote?.id;
  expect(id).toBeTypeOf("string");
  const listed = await call(rpc, name, "Import/get", {});
  expect(JSON.stringify(listed)).not.toContain("secret-1");
  await runInDurableObject(stub, (_object, state) => {
    const db = durableObjectDb(state.storage);
    const [row] = db.exec<{ encryptedPassword: string }>(
      "SELECT encryptedPassword FROM imports"
    );
    expect(row?.encryptedPassword.startsWith("v1.")).toBe(true);
    expect(row?.encryptedPassword).not.toContain("secret-1");
    expect(
      db.exec(
        "SELECT 1 FROM jobs WHERE kind = 'import' AND dueAt <= ?",
        Date.now()
      )
    ).toHaveLength(1);
  });
  const canceled = await call(rpc, name, "Import/set", {
    update: { [id as string]: { status: "canceled" } },
  });
  expect(canceled.updated).toEqual({ [id as string]: null });
  await runInDurableObject(stub, (_object, state) => {
    const db = durableObjectDb(state.storage);
    expect(db.exec("SELECT encryptedPassword FROM imports")[0]).toEqual({
      encryptedPassword: null,
    });
  });
});

test("the alarm enqueues a turn: a host the consumer cannot reach backs off and keeps the credential", async () => {
  const name = "import-alarm";
  const { enqueued, rpc, stub } = await instance(name);
  await call(rpc, name, "Import/set", {
    create: {
      remote: {
        host: "imap.example.invalid",
        password: "secret-2",
        username: "me@example.invalid",
      },
    },
  });
  await runInDurableObject(stub, (_object, state) => {
    durableObjectDb(state.storage).run(
      "UPDATE jobs SET dueAt = 0 WHERE kind = 'import'"
    );
  });
  expect(await runDurableObjectAlarm(stub)).toBe(true);
  const [message] = enqueued;
  expect(message).toMatchObject({ accountId: name, generation: 0 });
  await runImportTurn(consumerEnv, message as ImportMessage, "turn-1");
  const listed = await call(rpc, name, "Import/get", {});
  const [view] = listed.list as Record<string, unknown>[];
  expect(view).toMatchObject({
    error: { type: "connectionFailed" },
    status: "running",
  });
  expect(view?.credentialExpiresAt).not.toBeNull();
  await runInDurableObject(stub, (_object, state) => {
    const [job] = durableObjectDb(state.storage).exec<{ dueAt: number }>(
      "SELECT dueAt FROM jobs WHERE kind = 'import'"
    );
    // Backed off one minute, not the job's lease.
    expect(job?.dueAt).toBeGreaterThan(Date.now() + 30_000);
    expect(job?.dueAt).toBeLessThan(Date.now() + 2 * 60_000);
  });
  // The lease went with the backoff: the turn the job enqueues next is not turned away.
  const next = rpcImportAccount(
    rpc,
    internalContext(marker, "turn-2"),
    (message as ImportMessage).importId
  );
  expect(await next.begin()).toMatchObject({ failed: false });
});

/** A source's grouped FETCH that is never asked for anything. */
// oxlint-disable-next-line require-yield -- the one message streams; no group is fetched
const noBodies = async function* noBodies() {
  // No grouped FETCH.
};

/** One message just over `MAX_GROUPED`, so it streams in two partial FETCHes. */
const streamed = new Uint8Array(MAX_GROUPED + 1);

const streamedSource: ImportSource = {
  abort: () => null,
  bodies: noBodies,
  chunk: (_uid, start, length) =>
    Promise.resolve(streamed.subarray(start, start + length)),
  close: () => Promise.resolve(),
  describe: () =>
    Promise.resolve([
      {
        flags: [],
        internalDate: "2024-01-01T10:00:00.000Z",
        messageId: "stalled@example.net",
        sentAt: null,
        size: streamed.length,
        subject: "stalled",
        uid: 1,
      },
    ]),
  folders: () => Promise.resolve([]),
  open: () => Promise.resolve({ exists: 1, uidValidity: 1 }),
  uids: () => Promise.resolve([1]),
};

/** An R2 call that never settles. */
// oxlint-disable-next-line promise/avoid-new -- an R2 call that never settles
const never = (): Promise<never> => new Promise(() => {});

/** `target` with the members in `replaced` swapped for theirs. */
const replacing = <T extends object>(
  target: T,
  replaced: Record<string, unknown>
): T =>
  new Proxy(target, {
    get: (object, property) => {
      if (typeof property === "string" && property in replaced) {
        return replaced[property];
      }
      const value: unknown = Reflect.get(object, property);
      return typeof value === "function" ? value.bind(object) : value;
    },
  });

/**
 * Runs one slice of the Import `name`, of the one `streamed` message, with the Account's `MAIL` as
 * `bucket` makes it. Once `reached` holds, the slice's timers advance by `ms`. The slice's result
 * and its Import as Import/get shows it.
 */
const stalledSlice = async (
  name: string,
  bucket: (mail: R2Bucket) => R2Bucket,
  reached: () => boolean,
  ms: number
) => {
  const { rpc, stub } = await instance(name);
  await rpc.applySettings(ctx, {
    ...settings,
    maxSizeUpload: 100_000_000,
    quotaHardBytes: 200_000_000,
    quotaSoftBytes: 100_000_000,
  });
  const result = await runInDurableObject(
    stub,
    async (object: Account, state) => {
      const db = durableObjectDb(state.storage);
      const store = new AccountStore(db);
      store
        .createImport({
          credentialExpiresAt: Date.now() + 86_400_000,
          encryptedPassword: "sealed",
          folderMap: null,
          host: "imap.example.net",
          id: "stall",
          port: 993,
          username: "me@example.net",
        })
        .unwrap();
      store
        .updateImport("stall", {
          progress: [
            {
              done: false,
              duplicates: 0,
              folder: "INBOX",
              imported: 0,
              junk: false,
              lastUid: 0,
              mailboxId: store.mailboxIdByRole("inbox"),
              skipped: 0,
              total: 1,
              uidValidity: 1,
              view: false,
            },
          ],
          status: "running",
        })
        .unwrap();
      const own = (object as unknown as { env: Env }).env;
      const steps = directImportAccount(
        localImportAccount(store, "stall", accountImportHooks(db, Date.now()))
      );
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      try {
        const slice = runImportSlice(
          turnDeps(
            { ...own, MAIL: bucket(own.MAIL) },
            {
              accountId: name,
              generation: 0,
              importId: "stall",
              maxSize: 100_000_000,
            },
            steps,
            () => Promise.resolve(streamedSource),
            [Date.now(), name]
          )
        );
        await vi.waitFor(() => {
          expect(reached()).toBe(true);
        });
        await vi.advanceTimersByTimeAsync(ms);
        return await slice;
      } finally {
        vi.useRealTimers();
      }
    }
  );
  const listed = await call(rpc, name, "Import/get", {});
  const [view] = listed.list as Record<string, unknown>[];
  return { result, view };
};

test("a streamed message whose R2 multipart create never answers fails the slice at its deadline, to retry", async () => {
  let creates = 0;
  const { result, view } = await stalledSlice(
    "import-r2-stall",
    (mail) =>
      replacing(mail, {
        createMultipartUpload: () => {
          creates += 1;
          return never();
        },
      }),
    () => creates === 1,
    R2_CALL_TIMEOUT_MS
  );
  // Backed off as a failure a retry can get past; the Import keeps running.
  expect(result).toMatchObject({ imported: 0, outcome: "retry" });
  expect(view).toMatchObject({
    error: {
      description: expect.stringMatching(/r2Stalled.*createMultipartUpload/u),
    },
    status: "running",
  });
});

test("a part that never answers fails the slice with its own error, though the abort after it stalls too", async () => {
  let parts = 0;
  const logged = vi.spyOn(console, "error");
  const { result, view } = await stalledSlice(
    "import-r2-part-stall",
    (mail) =>
      replacing(mail, {
        createMultipartUpload: async (
          key: string,
          options?: R2MultipartOptions
        ) =>
          replacing(await mail.createMultipartUpload(key, options), {
            abort: never,
            uploadPart: () => {
              parts += 1;
              return never();
            },
          }),
      }),
    () => parts === 2,
    transferDeadline(CHUNK_BYTES) + R2_CALL_TIMEOUT_MS
  );
  // Failed at the part's deadline, not skipped at the transfer's end: the retry fetches it again.
  expect(result).toMatchObject({ imported: 0, outcome: "retry", skipped: 0 });
  expect(view).toMatchObject({
    error: { description: expect.stringMatching(/r2Stalled.*uploadPart/u) },
    status: "running",
  });
  expect(logged).toHaveBeenCalledWith(
    expect.stringContaining('"outcome":"importUploadAbortFailed"')
  );
  logged.mockRestore();
});

/** Starts the Import `id` of `name`'s Account, running, its INBOX planned. */
const runningImport = (stub: DurableObjectStub<Account>, id: string) =>
  runInDurableObject(stub, (_object, state) => {
    const store = new AccountStore(durableObjectDb(state.storage));
    store
      .createImport({
        credentialExpiresAt: Date.now() + 86_400_000,
        encryptedPassword: "sealed",
        folderMap: null,
        host: "imap.example.net",
        id,
        port: 993,
        username: "me@example.net",
      })
      .unwrap();
    store
      .updateImport(id, {
        progress: [
          {
            done: false,
            duplicates: 0,
            folder: "INBOX",
            imported: 0,
            junk: false,
            lastUid: 0,
            mailboxId: store.mailboxIdByRole("inbox"),
            skipped: 0,
            total: 0,
            uidValidity: 1,
            view: false,
          },
        ],
        status: "running",
      })
      .unwrap();
  });

test("a live lease turns a second runner away, and one whose lease was taken over is refused", async () => {
  const name = "import-lease";
  const { stub } = await instance(name);
  await runningImport(stub, "lease");
  const internal = internalContext(marker, "lease-test");
  const rpc = stub as unknown as AccountRpc;
  const first = rpcImportAccount(rpc, internal, "lease");
  const second = rpcImportAccount(rpc, internal, "lease");
  expect(await first.begin()).toMatchObject({ failed: false });
  expect(await second.begin()).toBe("leased");
  // Nothing heard from the first for longer than a lease: the second takes it over.
  const later = Date.now() + IMPORT_LEASE_MS + 1;
  const clock = vi.spyOn(Date, "now").mockReturnValue(later);
  try {
    expect(await second.begin()).toMatchObject({ failed: false });
    await expect(
      first.commit(0, [], { slow: false, written: [] })
    ).rejects.toBeInstanceOf(ImportLeaseLostError);
    await expect(first.release(null)).rejects.toBeInstanceOf(
      ImportLeaseLostError
    );
    expect(await second.patchFolder(0, { total: 3 })).toBe("running");
    await second.release(null);
    // Released: a new runner begins at once.
    expect(await first.begin()).toMatchObject({ failed: false });
  } finally {
    clock.mockRestore();
  }
});

/** A small message of its own for `uid`. */
const small = (uid: number) =>
  new TextEncoder().encode(
    `From: a@example.net\r\nTo: owner@example.org\r\nSubject: m${uid}\r\nMessage-ID: <m${uid}@example.net>\r\nDate: Mon, 01 Jan 2024 10:00:00 +0000\r\n\r\nBody ${uid}\r\n`
  );

/** `count` small messages in one folder, served as an IMAP server would. */
const folderOf = (count: number): ImportSource => {
  const raw = small;
  return {
    abort: () => null,
    bodies: async function* bodies(uids) {
      for (const uid of uids) {
        yield { source: raw(uid), uid };
      }
    },
    chunk: () => Promise.resolve(null),
    close: () => Promise.resolve(),
    describe: (uids) =>
      Promise.resolve(
        uids.map((uid) => ({
          flags: [],
          internalDate: "2024-01-01T10:00:00.000Z",
          messageId: `m${uid}@example.net`,
          sentAt: "2024-01-01T10:00:00.000Z",
          size: raw(uid).length,
          subject: `m${uid}`,
          uid,
        }))
      ),
    folders: () => Promise.resolve([]),
    open: () => Promise.resolve({ exists: count, uidValidity: 1 }),
    uids: (low, high, lastUid) =>
      Promise.resolve(
        Array.from({ length: high - low + 1 }, (_, at) => low + at).filter(
          (uid) => uid > lastUid
        )
      ),
  };
};

/** A login to a folder of 120 small messages. */
const oneTwenty = () => Promise.resolve(folderOf(120));

test("a turn whose invocation ended mid-way is resumed by the next once its lease passes", async () => {
  const name = "import-crash";
  const { rpc, stub } = await instance(name);
  await runningImport(stub, "crash");
  const message: ImportMessage = {
    accountId: name,
    generation: 0,
    importId: "crash",
    maxSize: 100_000_000,
  };
  const internal = internalContext(marker, "crash-test");
  // The first invocation commits one group of 50, then ends with its isolate: no finish, no release.
  const first = rpcImportAccount(rpc, internal, "crash");
  const crashed = await runImportSlice({
    ...turnDeps(
      consumerEnv,
      message,
      { ...first, finish: () => Promise.resolve() },
      oneTwenty,
      [Date.now(), "crash-1"]
    ),
    maxGroups: 1,
  });
  expect(crashed).toMatchObject({ imported: 50 });
  // Redelivered while the lease lasts: turned away, nothing done.
  const early = rpcImportAccount(rpc, internal, "crash");
  expect(await early.begin()).toBe("leased");
  const clock = vi
    .spyOn(Date, "now")
    .mockReturnValue(Date.now() + IMPORT_LEASE_MS + 1);
  try {
    const next = rpcImportAccount(rpc, internal, "crash");
    let outcome = "more";
    for (let slices = 0; outcome === "more" && slices < 10; slices += 1) {
      // oxlint-disable-next-line no-await-in-loop -- the redelivered turn's slices, in order
      ({ outcome } = await runImportSlice(
        turnDeps(consumerEnv, message, next, oneTwenty, [Date.now(), "crash-2"])
      ));
    }
    expect(outcome).toBe("finished");
    await next.release(null);
  } finally {
    clock.mockRestore();
  }
  const listed = await call(rpc, name, "Import/get", {});
  const [view] = listed.list as Record<string, unknown>[];
  expect(view).toMatchObject({
    progress: [{ imported: 120, lastUid: 120 }],
    status: "completed",
  });
});
