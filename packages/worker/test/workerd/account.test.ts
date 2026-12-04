/// <reference types="@cloudflare/vitest-plugin/types" />
/* oxlint-disable no-await-in-loop -- exercise RPCs and reloads in sequence */
import { base32 } from "@cubby/directory";
import { DEFAULT_LIMITS } from "@cubby/jmap";
import { parseDelivery } from "@cubby/mime";
import { compile, serialize } from "@cubby/sieve";
import { durableObjectDb } from "@cubby/sql/durable-object";
import { AccountStore, LATEST_SCHEMA_VERSION } from "@cubby/store";
import { env, evictDurableObject, runInDurableObject } from "cloudflare:test";
import { describe, expect, test, vi } from "vitest";

import type { Account } from "../../src/account/account-do";
import { blobAccess } from "../../src/account/blobs";
import { LEASE_WAIT } from "../../src/account/import/admission";
import {
  planImports,
  PREPARE_DEADLINE,
  prepareImports,
} from "../../src/account/import/prepare";
import {
  ACCOUNT_DO_SCHEMA_VERSION,
  enqueue,
  meta,
  putMeta,
} from "../../src/account/persistence";
import { reconcileSlice } from "../../src/account/reconcile";
import { internalContext } from "../../src/contracts";
import type {
  AccountRpc,
  AccountSettings,
  AccountStateChange,
  DirectoryRpc,
  InternalContext,
  PushHubRpc,
} from "../../src/contracts";
import type { Env } from "../../src/env";
import { TOTAL_DEADLINE_MS, WRITE_DEADLINE_MS } from "../../src/http/rpc-call";
import { R2_CALL_TIMEOUT_MS } from "../../src/r2-deadline";
import { SCHEMA_VERSIONS } from "../../src/schema-versions";
import { IO_WAIT } from "../support/io-wait";
import { measure, meterObject } from "./perf-meter";

const bindings = env as unknown as Env;
const marker = "account-test-marker";
const ctx = internalContext(marker, "account-request", "user", "admin");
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
const envelope = {
  mailFrom: "sender@example.net",
  rcptTo: "owner+tag@example.org",
  retry: false,
};
const record = () =>
  parseDelivery(
    new TextEncoder().encode(
      "From: sender@example.net\r\nTo: owner@example.org\r\nSubject: private subject\r\nMessage-ID: <one@example.net>\r\nDate: Tue, 13 Oct 2026 12:00:00 +0000\r\n\r\nprivate body"
    ),
    { from: envelope.mailFrom, to: envelope.rcptTo },
    "abc123",
    new Date().toISOString()
  );

/** A hub stub, or one per hub id (the User id it was registered under). */
type HubStub = Partial<PushHubRpc> | ((hubId: string) => Partial<PushHubRpc>);

const instance = async (name: string, hub?: HubStub) => {
  const stub = bindings.ACCOUNT.get(
    bindings.ACCOUNT.idFromName(name)
  ) as DurableObjectStub<Account>;
  await runInDurableObject(stub, (object: Account) => {
    const wrapped = object as unknown as { env: Env };
    wrapped.env = {
      ...wrapped.env,
      DIRECTORY: {
        get: () =>
          ({
            deleteShareToken: () => Promise.resolve(),
            putShareToken: () => Promise.resolve(),
            updateUsage: () => Promise.resolve(),
          }) satisfies Partial<DirectoryRpc>,
        idFromName: () => ({}),
      } as unknown as DurableObjectNamespace,
      INTERNAL_MARKER: marker,
      ...(hub
        ? {
            PUSH_HUB: {
              get: (hubId: string) =>
                typeof hub === "function" ? hub(hubId) : hub,
              idFromName: (hubId: string) => hubId,
            } as unknown as DurableObjectNamespace,
          }
        : {}),
    };
  });
  return { rpc: stub as unknown as AccountRpc, stub };
};

/** An Account registered to one hub, recording its posts to the hub and the Directory. */
const recordingPosts = async (name: string) => {
  const calls: string[] = [];
  const { rpc, stub } = await instance(name, {
    stateChange: () => {
      calls.push("PUSH_HUB.stateChange");
      return Promise.resolve();
    },
  });
  await rpc.applySettings(ctx, settings);
  await rpc.registerHub(ctx, "hub");
  await runInDurableObject(stub, (object: Account) => {
    const wrapped = object as unknown as { env: Env };
    wrapped.env = {
      ...wrapped.env,
      DIRECTORY: {
        get: () => ({
          updateUsage: () => {
            calls.push("DIRECTORY.updateUsage");
            return Promise.resolve();
          },
        }),
        idFromName: () => ({}),
      } as unknown as DurableObjectNamespace,
    };
  });
  return { calls, rpc, stub };
};

/**
 * Runs `calls` on the object with its alarms recorded, not set: workerd would run the alarm at
 * once, before the posts could be told apart. Returns the alarms asked for.
 */
const withAlarmsRecorded = async (
  stub: DurableObjectStub<Account>,
  calls: (object: Account) => Promise<unknown>
): Promise<number[]> => {
  const alarms: number[] = [];
  await runInDurableObject(stub, async (object: Account, state) => {
    const { storage } = state;
    const setAlarm = storage.setAlarm.bind(storage);
    storage.setAlarm = (at: number | Date) => {
      alarms.push(Number(at));
      return Promise.resolve();
    };
    try {
      await calls(object);
    } finally {
      storage.setAlarm = setAlarm;
    }
  });
  await runInDurableObject(stub, () => {
    // Drain waitUntil.
  });
  return alarms;
};

const directoryLoop = { ...ctx, deferPosts: true as const };
const deferredUpload = (object: Account, id: string) =>
  object.recordUpload(directoryLoop, { blobId: id, sha256: id, size: 1 });

const mailRequest = (
  name: string,
  method: string,
  args: Record<string, unknown> = {}
) => ({
  methodCalls: [[method, { accountId: name, ...args }, "call"]],
  using: ["urn:ietf:params:jmap:core", "urn:ietf:params:jmap:mail"],
});

/** A small message whose Subject and Message-ID carry `tag`. */
const plainMessage = (tag: string) =>
  `From: sender@example.net\r\nSubject: ${tag}\r\nMessage-ID: <${tag}@example.net>\r\n\r\nbody ${tag}`;

/** Stores one message in an Account through `deliver`, with its bytes in R2; returns the Email id. */
const storeMessage = async (
  rpc: AccountRpc,
  accountId: string,
  tag: string
): Promise<string> => {
  const bytes = new TextEncoder().encode(
    `From: sender@example.net\r\nTo: owner@example.org\r\nSubject: ${tag}\r\nMessage-ID: <${tag}@example.net>\r\nDate: Tue, 13 Oct 2026 12:00:00 +0000\r\n\r\nbody ${tag}`
  );
  const hash = `hash${tag.replaceAll("-", "")}`;
  await bindings.MAIL.put(`acct/${accountId}/${hash}`, bytes);
  const stored = await rpc.deliver(
    ctx,
    parseDelivery(
      bytes,
      { from: envelope.mailFrom, to: envelope.rcptTo },
      hash,
      new Date().toISOString()
    ),
    envelope
  );
  if (stored.outcome !== "stored") {
    throw new Error("expected a stored Email");
  }
  return stored.emailId;
};

const inboxOf = (stub: DurableObjectStub<Account>): Promise<string> =>
  runInDurableObject(stub, (_object, state) =>
    String(
      state.storage.sql
        .exec<{ id: number }>("SELECT id FROM mailboxes WHERE role = 'inbox'")
        .one().id
    )
  );

const unopened = (): void => {
  throw new Error("the gate opened before it was set");
};

/** A promise the test settles itself. */
const deferred = <T>() => {
  let settle: (value: T) => void = unopened;
  // oxlint-disable-next-line promise/avoid-new -- the test holds a call in flight explicitly
  const promise = new Promise<T>((resolve) => {
    settle = resolve;
  });
  return { promise, settle: (value: T) => settle(value) };
};

test("posts its usage with the time it took the figure, to a Directory created with its hint", async () => {
  const name = "account-usage-post";
  const { rpc, stub } = await instance(name);
  await rpc.applySettings(ctx, settings);
  const hints: unknown[] = [];
  const posts: unknown[][] = [];
  await runInDurableObject(stub, (object: Account) => {
    const wrapped = object as unknown as { env: Env };
    wrapped.env = {
      ...wrapped.env,
      DIRECTORY: {
        get: (_id: unknown, options: unknown) => {
          hints.push(options);
          return {
            updateUsage: (...args: unknown[]) => {
              posts.push(args);
              return Promise.resolve();
            },
          };
        },
        idFromName: () => ({}),
      } as unknown as DurableObjectNamespace,
      DIRECTORY_LOCATION_HINT: "weur",
    };
  });
  // Two commits in one millisecond still post distinct, ordered times.
  const now = Date.now();
  const clock = vi.spyOn(Date, "now").mockReturnValue(now);
  try {
    await storeMessage(rpc, name, "usage-post-1");
    await storeMessage(rpc, name, "usage-post-2");
  } finally {
    clock.mockRestore();
  }
  expect(posts).toEqual([
    [expect.anything(), name, expect.any(Number), now],
    [expect.anything(), name, expect.any(Number), now + 1],
  ]);
  expect(hints).toEqual([{ locationHint: "weur" }, { locationHint: "weur" }]);
});

test("a usage post the Directory refuses is queued once and posted by its job", async () => {
  const name = "account-usage-retry";
  const { rpc, stub } = await instance(name);
  await rpc.applySettings(ctx, settings);
  vi.spyOn(console, "error").mockImplementation(() => {});
  const posts: unknown[][] = [];
  let frozen = true;
  await runInDurableObject(stub, (object: Account) => {
    const wrapped = object as unknown as { env: Env };
    wrapped.env = {
      ...wrapped.env,
      DIRECTORY: {
        get: () => ({
          updateUsage: (...args: unknown[]) => {
            if (frozen) {
              return Promise.reject(new Error("Directory frozen"));
            }
            posts.push(args);
            return Promise.resolve();
          },
        }),
        idFromName: () => ({}),
      } as unknown as DurableObjectNamespace,
    };
  });
  await storeMessage(rpc, name, "usage-retry-1");
  await storeMessage(rpc, name, "usage-retry-2");
  const queued = () =>
    runInDurableObject(
      stub,
      (_object: Account, state) =>
        durableObjectDb(state.storage).exec(
          "SELECT 1 FROM jobs WHERE kind = 'report usage'"
        ).length
    );
  expect(await queued()).toBe(1);
  expect(posts).toEqual([]);
  frozen = false;
  await runInDurableObject(stub, async (object: Account, state) => {
    durableObjectDb(state.storage).run(
      "UPDATE jobs SET dueAt = 0 WHERE kind = 'report usage'"
    );
    await object.alarm();
  });
  expect(posts).toEqual([
    [expect.anything(), name, expect.any(Number), expect.any(Number)],
  ]);
  expect(await queued()).toBe(0);
});

test("a slow SEND checkpoints and releases queued JMAP work between alarm slices", async () => {
  const name = "account-send-slicing";
  const { rpc, stub } = await instance(name);
  await rpc.applySettings(ctx, settings);
  await bindings.MAIL.put(
    `acct/${name}/sendmime`,
    "From: owner@example.org\r\nSubject: sliced\r\n\r\nbody"
  );
  await runInDurableObject(stub, async (object: Account, state) => {
    const db = durableObjectDb(state.storage);
    db.run("DELETE FROM jobs");
    const recipients = [
      "first@example.net",
      "second@example.net",
      "third@example.net",
    ];
    enqueue(db, "send", Date.now(), {
      blobHash: "sendmime",
      kind: "redirect",
      mailFrom: "owner@example.org",
      recipients,
      reserved: true,
      riskScored: true,
    });
    const reached = deferred<boolean>();
    const release = deferred<{ messageId: string }>();
    let now = Date.now();
    const clock = vi.spyOn(Date, "now").mockImplementation(() => now);
    const events: string[] = [];
    const wrapped = object as unknown as { env: Env };
    wrapped.env = {
      ...wrapped.env,
      SEND: {
        send: (message: EmailMessage) => {
          events.push(`send:${message.to}`);
          if (message.to === recipients[0]) {
            reached.settle(true);
            return release.promise;
          }
          const payload = JSON.parse(
            db.exec<{ payloadJson: string }>(
              "SELECT payloadJson FROM jobs WHERE kind = 'send'"
            )[0]?.payloadJson ?? "{}"
          ) as { providerIds: Record<string, string> };
          expect(payload.providerIds[recipients[0] ?? ""]).toBe(
            "accepted-first"
          );
          return Promise.resolve({ messageId: `accepted-${message.to}` });
        },
      } as unknown as SendEmail,
    };
    try {
      const firstSlice = object.alarm();
      await reached.promise;
      const interactive = object
        .jmap(ctx, mailRequest(name, "Mailbox/get"))
        .then((response) => {
          events.push("jmap");
          return response;
        });
      // A very slow in-flight call crosses the budget, but is neither timed out nor replayed.
      now += 30_000;
      expect(events).toEqual(["send:first@example.net"]);
      release.settle({ messageId: "accepted-first" });
      await firstSlice;
      expect(await interactive).toMatchObject({
        methodResponses: [["Mailbox/get", expect.anything(), "call"]],
      });
      expect(events).toEqual(["send:first@example.net", "jmap"]);
      expect(await state.storage.getAlarm()).toBe(now + 1000);
      expect(
        JSON.parse(
          db.exec<{ payloadJson: string }>(
            "SELECT payloadJson FROM jobs WHERE kind = 'send'"
          )[0]?.payloadJson ?? "{}"
        )
      ).toMatchObject({
        providerIds: { "first@example.net": "accepted-first" },
        recorded: ["first@example.net"],
      });

      now += 1000;
      await object.alarm();
      expect(events).toEqual([
        "send:first@example.net",
        "jmap",
        "send:second@example.net",
        "send:third@example.net",
      ]);
      expect(db.exec("SELECT 1 FROM jobs WHERE kind = 'send'")).toEqual([]);
    } finally {
      clock.mockRestore();
    }
  });
});

test.each([
  [
    "upload expiry",
    "uploads",
    1001,
    "acct/account-upload-expiry-slicing/up/1001",
  ],
  [
    "share expiry",
    "shares",
    2,
    "acct/account-share-expiry-slicing/share/token-0002",
  ],
] as const)(
  "%s releases queued JMAP work before its next alarm slice",
  async (kind, table, total, remainderKey) => {
    const name = `account-${kind.replace(" ", "-")}-slicing`;
    const { rpc, stub } = await instance(name);
    await rpc.applySettings(ctx, settings);
    await runInDurableObject(stub, async (object: Account, state) => {
      const db = durableObjectDb(state.storage);
      db.run("DELETE FROM jobs");
      if (kind === "upload expiry") {
        db.run(
          `WITH RECURSIVE n(i) AS (
             SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ?
           )
           INSERT INTO uploads(blobId, size, sha256, createdAt, expiresAt)
           SELECT 'u' || printf('%04d', i), 1, 'hash', 0, ? FROM n`,
          total,
          Date.now()
        );
      } else {
        db.run(
          `WITH RECURSIVE n(i) AS (
             SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ?
           )
           INSERT INTO shares(
             id, blobHash, token, name, type, size, expiresAt, createdAt,
             createdChange, updatedChange
           )
           SELECT printf('%04d', i), 'hash', 'token-' || printf('%04d', i),
             'file', 'text/plain', 1, ?, 0, 0, 0 FROM n`,
          total,
          Date.now()
        );
      }
      db.run("UPDATE meta SET value = ? WHERE key = 'used_bytes'", total);
      enqueue(db, kind, Date.now());

      const reached = deferred<boolean>();
      const release = deferred<boolean>();
      const events: string[] = [];
      const deleted: string[][] = [];
      let now = Date.now();
      const clock = vi.spyOn(Date, "now").mockImplementation(() => now);
      const remove = vi.fn(async (keys: string | string[]) => {
        const batch = typeof keys === "string" ? [keys] : keys;
        deleted.push(batch);
        events.push(`delete:${batch[0]}`);
        if (remove.mock.calls.length === 1) {
          reached.settle(true);
          await release.promise;
        }
        now += 200;
      });
      const wrapped = object as unknown as { env: Env };
      wrapped.env = {
        ...wrapped.env,
        // The first job run looks for a pending recovery's facts: there are none.
        MAIL: {
          delete: remove,
          get: () => Promise.resolve(null),
        } as unknown as R2Bucket,
      };

      try {
        const firstSlice = object.alarm();
        await reached.promise;
        const interactive = object
          .jmap(ctx, mailRequest(name, "Mailbox/get"))
          .then((response) => {
            events.push("jmap");
            return response;
          });
        now += 1001;
        release.settle(true);

        await firstSlice;
        expect(await interactive).toMatchObject({
          methodResponses: [["Mailbox/get", expect.anything(), "call"]],
        });
        expect(events.at(-1)).toBe("jmap");
        expect(deleted.flat()).not.toContain(remainderKey);
        expect(
          db.exec<{ count: number }>(
            `SELECT count(*) AS count FROM ${table}`
          )[0]?.count
        ).toBe(1);
        expect(
          db.exec<{ value: number }>(
            "SELECT value FROM meta WHERE key = 'used_bytes'"
          )[0]?.value
        ).toBe(1);
        expect(await state.storage.getAlarm()).toBe(now + 1000);

        now += 1000;
        await object.alarm();
        expect(deleted.flat()).toContain(remainderKey);
        expect(events.indexOf("jmap")).toBeLessThan(
          events.indexOf(`delete:${remainderKey}`)
        );
        expect(
          db.exec<{ count: number }>(
            `SELECT count(*) AS count FROM ${table}`
          )[0]?.count
        ).toBe(0);
        expect(
          db.exec<{ value: number }>(
            "SELECT value FROM meta WHERE key = 'used_bytes'"
          )[0]?.value
        ).toBe(0);
      } finally {
        clock.mockRestore();
      }
    });
  }
);

/**
 * Holds the Account's R2 `get` of `key` until `release`, so a test can park an operation at a known
 * await. `reached` settles once the read is waiting; it polls from the test's own context, since a
 * promise the Durable Object settled would resume the test inside the object's I/O context.
 */
const gateRead = async (
  stub: DurableObjectStub<Account>,
  key: string
): Promise<{ reached: Promise<void>; release: () => void }> => {
  const state = { waiting: false };
  const opened = deferred<boolean>();
  await runInDurableObject(stub, (object: Account) => {
    const wrapped = object as unknown as { env: Env };
    const mail = wrapped.env.MAIL;
    const get: R2Bucket["get"] = async (
      wanted: string,
      options?: R2GetOptions
    ) => {
      if (wanted === key) {
        state.waiting = true;
        await opened.promise;
      }
      return mail.get(wanted, options);
    };
    wrapped.env = {
      ...wrapped.env,
      MAIL: new Proxy(mail, {
        get: (target, property) => {
          if (property === "get") {
            return get;
          }
          const value: unknown = Reflect.get(target, property);
          return typeof value === "function" ? value.bind(target) : value;
        },
      }),
    };
  });
  const reached = vi.waitFor(() => {
    if (!state.waiting) {
      throw new Error(`no read of ${key} yet`);
    }
  }, IO_WAIT);
  return { reached, release: () => opened.settle(true) };
};

/** Records the Account's R2 reads of keys under `prefix`, in the order they start. */
const watchReads = async (
  stub: DurableObjectStub<Account>,
  prefix: string
): Promise<string[]> => {
  const reads: string[] = [];
  await runInDurableObject(stub, (object: Account) => {
    const wrapped = object as unknown as { env: Env };
    const mail = wrapped.env.MAIL;
    wrapped.env = {
      ...wrapped.env,
      MAIL: new Proxy(mail, {
        get: (target, property) => {
          const value: unknown = Reflect.get(target, property);
          if (property === "get") {
            return (key: string, options?: R2GetOptions) => {
              if (key.startsWith(prefix)) {
                reads.push(key);
              }
              return target.get(key, options);
            };
          }
          return typeof value === "function" ? value.bind(target) : value;
        },
      }),
    };
  });
  return reads;
};

/** Records `text` as Upload `u<id>` of the Account, with its bytes in R2; returns its hash. */
const recordImportUpload = async (
  rpc: AccountRpc,
  accountId: string,
  id: string,
  text = plainMessage(id)
): Promise<string> => {
  const bytes = new TextEncoder().encode(text);
  const sha256 = base32(
    new Uint8Array(await crypto.subtle.digest("SHA-256", bytes))
  );
  await bindings.MAIL.put(`acct/${accountId}/up/${id}`, bytes);
  await rpc.recordUpload(ctx, {
    blobId: `u${id}`,
    sha256,
    size: bytes.length,
  });
  return sha256;
};

interface JmapAnswer {
  methodResponses: [string, Record<string, unknown>, string][];
}

/** The `created` of an answer's first method response. */
const createdBy = (answer: JmapAnswer): Record<string, { id: string }> =>
  (answer.methodResponses[0]?.[1].created ?? {}) as Record<
    string,
    { id: string }
  >;

/**
 * Email/import of Upload `u<id>` into `mailbox`, as a plain promise: `expect().rejects` on the RPC
 * promise itself would read properties of it, each a further call that rejects unhandled.
 */
const importUpload = async (
  rpc: AccountRpc,
  accountId: string,
  id: string,
  mailbox: string
): Promise<JmapAnswer> =>
  (await rpc.jmap(
    ctx,
    mailRequest(accountId, "Email/import", {
      emails: { e: { blobId: `u${id}`, mailboxIds: { [mailbox]: true } } },
    })
  )) as JmapAnswer;

/**
 * Makes the Account's R2 `call` of `key` never settle while `stall.on`, as on staging on
 * 2026-10-25, and counts the stalled calls.
 */
const stallR2 = async (
  stub: DurableObjectStub<Account>,
  call: "get" | "head" | "delete",
  key: string
): Promise<{ on: boolean; stalled: number }> => {
  const stall = { on: true, stalled: 0 };
  await runInDurableObject(stub, (object: Account) => {
    const wrapped = object as unknown as { env: Env };
    const mail = wrapped.env.MAIL;
    wrapped.env = {
      ...wrapped.env,
      MAIL: new Proxy(mail, {
        get: (bucket, property) => {
          const value: unknown = Reflect.get(bucket, property);
          if (property === call && typeof value === "function") {
            return (asked: string | string[], ...rest: unknown[]) => {
              if ([asked].flat().includes(key) && stall.on) {
                stall.stalled += 1;
                // oxlint-disable-next-line promise/avoid-new -- an R2 call that never settles
                return new Promise(() => {});
              }
              return Reflect.apply(value, bucket, [asked, ...rest]);
            };
          }
          return typeof value === "function" ? value.bind(bucket) : value;
        },
      }),
    };
  });
  return stall;
};

/**
 * Runs `request` while R2 stalls, with a Mailbox/get queued behind it, and the Account's timers
 * advanced to the R2 deadline once the stalled call is reached; returns both answers.
 */
const pastStall = async (
  rpc: AccountRpc,
  stub: DurableObjectStub<Account>,
  stall: { stalled: number },
  name: string,
  request: unknown
): Promise<{ stalled: JmapAnswer; behind: JmapAnswer }> => {
  await runInDurableObject(stub, () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  });
  try {
    const stalled = rpc.jmap(ctx, request) as Promise<JmapAnswer>;
    await vi.waitFor(() => {
      expect(stall.stalled).toBe(1);
    }, IO_WAIT);
    let answered = false;
    const behind = (
      rpc.jmap(
        ctx,
        mailRequest(name, "Mailbox/get", { ids: [] })
      ) as Promise<JmapAnswer>
    ).finally(() => {
      answered = true;
    });
    await runInDurableObject(stub, () => null);
    // Queued behind the stalled call until its deadline.
    expect(answered).toBe(false);
    await runInDurableObject(stub, async () => {
      await vi.advanceTimersByTimeAsync(R2_CALL_TIMEOUT_MS);
    });
    return { behind: await behind, stalled: await stalled };
  } finally {
    await runInDurableObject(stub, () => {
      vi.useRealTimers();
    });
  }
};

/**
 * An import that must not wait for the Account's import lease: a leaked lease would hold it for
 * LEASE_WAIT (30 s) before it ran unprepared.
 */
const importsAtOnce = async (
  rpc: AccountRpc,
  accountId: string,
  id: string,
  mailbox: string
): Promise<JmapAnswer> => {
  await recordImportUpload(rpc, accountId, id);
  return Promise.race([
    importUpload(rpc, accountId, id, mailbox),
    scheduler.wait(2000).then(() => {
      throw new Error("the import waited for the lease");
    }),
  ]);
};

/** Parks the Account's queue on an Email/set whose attachment read waits for `release`. */
const parkQueue = async (
  rpc: AccountRpc,
  stub: DurableObjectStub<Account>,
  name: string,
  inbox: string
) => {
  await bindings.MAIL.put(`acct/${name}/up/parked`, "attachment");
  await rpc.recordUpload(ctx, {
    blobId: "uparked",
    sha256: "parked",
    size: 10,
  });
  const gate = await gateRead(stub, `acct/${name}/up/parked`);
  const parked = rpc.jmap(ctx, {
    methodCalls: [
      [
        "Email/set",
        {
          accountId: name,
          create: {
            draft: {
              attachments: [
                { blobId: "uparked", name: "a.txt", type: "text/plain" },
              ],
              bodyValues: { text: { value: "body" } },
              mailboxIds: { [inbox]: true },
              subject: "parked",
              textBody: [{ partId: "text" }],
            },
          },
        },
        "set",
      ],
    ],
    using: ["urn:ietf:params:jmap:core", "urn:ietf:params:jmap:mail"],
  });
  await gate.reached;
  return { parked, release: gate.release };
};

/** The `blobs` row of `hash`: its refcount and whether it is due for deletion. */
const blobRow = (stub: DurableObjectStub<Account>, hash: string) =>
  runInDurableObject(stub, (_object, state) =>
    state.storage.sql
      .exec<{ refcount: number; deleteAfter: number | null }>(
        "SELECT refcount, deleteAfter FROM blobs WHERE hash = ?",
        hash
      )
      .toArray()
      .map(({ deleteAfter, refcount }) => ({
        due: deleteAfter !== null,
        refcount,
      }))
  );

/** Email/copy of `ids` from `fromAccountId` into the inbox, destroying the originals. */
const copyRequest = (
  accountId: string,
  fromAccountId: string,
  ids: string[],
  inbox: string
) => ({
  methodCalls: [
    [
      "Email/copy",
      {
        accountId,
        create: Object.fromEntries(
          ids.map((id, index) => [
            `m${index}`,
            { id, mailboxIds: { [inbox]: true } },
          ])
        ),
        fromAccountId,
        onSuccessDestroyOriginal: true,
      },
      "copy",
    ],
  ],
  using: ["urn:ietf:params:jmap:core", "urn:ietf:params:jmap:mail"],
});

describe("Account RPC in workerd", () => {
  test("rejects a forged marker before every RPC", async () => {
    const { stub } = await instance("account-marker");
    const bad = internalContext("forged", "external");
    await runInDurableObject(stub, async (rpc: Account) => {
      const calls: (() => Promise<unknown>)[] = [
        () => rpc.jmap(bad, {}),
        () => rpc.deliver(bad, record(), envelope),
        () =>
          rpc.recordUpload(bad, { blobId: "utest", sha256: "abc", size: 1 }),
        () => rpc.mayUpload(bad, 1),
        () => rpc.applySettings(bad, settings),
        () => rpc.registerHub(bad, "user"),
        () => rpc.unregisterHub(bad, "user"),
        () => rpc.forgetUser(bad, "user", 0),
        () => rpc.currentState(bad),
        () =>
          rpc.sendEvent(
            bad,
            {
              at: Date.now(),
              detail: null,
              kind: "delivered",
              providerMessageId: "provider",
              recipient: "to@example.org",
            },
            "1"
          ),
        () => rpc.claimShareDownload(bad, "1"),
        () => rpc.readCardMedia(bad, "k1-1-p"),
        () => rpc.readForCopy(bad, { emailIds: [] }),
        () => rpc.destroyForCopy(bad, { emailIds: [] }),
        () => rpc.readCardsForCopy(bad, { cardIds: [] }),
        () => rpc.destroyCardsForCopy(bad, { cardIds: [] }),
        () => rpc.deleteAll(bad),
        () => rpc.ping(bad),
      ];
      for (const call of calls) {
        // A plain error with no status prefix, so the edge answers 503, not a client 403.
        await expect(Promise.resolve().then(call)).rejects.toThrow(
          /^Invalid internal marker$/u
        );
      }
    });
  });

  test("migrates once, caches settings across wakeups, and rearms alarms", async () => {
    const name = "account-reload";
    const { rpc, stub } = await instance(name);
    await rpc.applySettings(ctx, settings);
    expect(await rpc.ping(ctx)).toEqual({
      schemaVersion: SCHEMA_VERSIONS.Account,
    });
    const before = await rpc.currentState(ctx);
    await evictDurableObject(stub);
    const reloaded = await instance(name);
    expect(await reloaded.rpc.currentState(ctx)).toEqual(before);
    await runInDurableObject(stub, async (_object, state) => {
      expect(
        state.storage.sql
          .exec<{ value: string }>(
            "SELECT value FROM meta WHERE key = 'settings_json'"
          )
          .one().value
      ).toBe(JSON.stringify(settings));
      expect(await state.storage.getAlarm()).toBeGreaterThan(Date.now());
    });
  });

  test("failed migrations return 503 until the next wake retries", async () => {
    const name = "account-failed-migration";
    const { stub } = await instance(name);
    await runInDurableObject(stub, (_object, state) => {
      state.storage.sql.exec(
        "UPDATE meta SET value = 0 WHERE key = 'schema_version'"
      );
    });
    await evictDurableObject(stub);
    const failed = await instance(name);
    await runInDurableObject(failed.stub, (object: Account) => {
      expect(() => object.ping(ctx)).toThrow("503");
    });
    await runInDurableObject(stub, (_object, state) => {
      state.storage.sql.exec(
        "UPDATE meta SET value = ? WHERE key = 'schema_version'",
        LATEST_SCHEMA_VERSION
      );
    });
    await runInDurableObject(failed.stub, (object: Account) => {
      expect(() => object.ping(ctx)).toThrow("503");
    });
    await evictDurableObject(stub);
    const recovered = await instance(name);
    expect(await recovered.rpc.ping(ctx)).toEqual({
      schemaVersion: SCHEMA_VERSIONS.Account,
    });
  });

  test("a migration that keeps failing on wake is counted and logged with each wake", async () => {
    const name = "account-repeated-migration";
    const { stub } = await instance(name);
    // Version 1 again: v2 then recreates tables that exist, so every wake fails the same way.
    await runInDurableObject(stub, (_object, state) => {
      state.storage.sql.exec(
        "UPDATE meta SET value = 1 WHERE key = 'schema_version'"
      );
    });
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    const writes = vi.spyOn(bindings.METRICS, "writeDataPoint");
    try {
      for (let wake = 1; wake <= 2; wake += 1) {
        await evictDurableObject(stub);
        const woken = await instance(name);
        await runInDurableObject(woken.stub, (object: Account) => {
          expect(() => object.ping(ctx)).toThrow("503");
        });
      }
      const lines = errors.mock.calls
        .map(([line]) => JSON.parse(String(line)) as Record<string, unknown>)
        .filter((line) => String(line.outcome).startsWith("accountMigration"));
      expect(lines).toEqual([
        expect.objectContaining({
          accountId: name,
          outcome: "accountMigrationFailed",
          schemaVersion: 1,
          targetVersion: LATEST_SCHEMA_VERSION,
          wakes: 1,
        }),
        {
          accountId: name,
          doSchemaVersion: ACCOUNT_DO_SCHEMA_VERSION,
          outcome: "accountMigrationRetried",
          schemaVersion: 1,
          targetDoSchemaVersion: ACCOUNT_DO_SCHEMA_VERSION,
          targetVersion: LATEST_SCHEMA_VERSION,
          wakes: 2,
        },
        expect.objectContaining({
          outcome: "accountMigrationFailed",
          wakes: 2,
        }),
      ]);
      // The same wakes, counted through the metrics port.
      expect(
        writes.mock.calls
          .map(([point]) => point)
          .filter((point) => point?.indexes?.[0] === "accountMigrations")
          .map((point) => [
            point?.blobs?.[2],
            point?.blobs?.[3],
            point?.doubles?.[1],
          ])
      ).toEqual([
        ["failed", "1", 1],
        ["retried", "1", 2],
        ["failed", "1", 2],
      ]);
    } finally {
      errors.mockRestore();
      writes.mockRestore();
    }
    await runInDurableObject(stub, (_object, state) => {
      state.storage.sql.exec(
        "UPDATE meta SET value = ? WHERE key = 'schema_version'",
        LATEST_SCHEMA_VERSION
      );
    });
    await evictDurableObject(stub);
    const recovered = await instance(name);
    await recovered.rpc.ping(ctx);
    await runInDurableObject(stub, (_object, state) => {
      expect(
        state.storage.sql
          .exec("SELECT value FROM meta WHERE key = 'migration_wakes'")
          .toArray()
      ).toEqual([]);
    });
  });

  test("a Worker migration cut short twice counts as stuck, even with the store current", async () => {
    const name = "account-worker-retry-migration";
    const { stub } = await instance(name);
    await runInDurableObject(stub, (_object, state) => {
      const db = durableObjectDb(state.storage);
      new AccountStore(db).recordContact("friend@paypal.com");
      // Version 4 again: v5 then creates a table that exists, so the wake fails.
      putMeta(db, "do_schema_version", 4);
      // Two prior wakes flushed their count, then the runtime cut the migration short.
      putMeta(db, "migration_wakes", 2);
      expect(meta(db, "schema_version")).toBe(LATEST_SCHEMA_VERSION);
    });
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    const writes = vi.spyOn(bindings.METRICS, "writeDataPoint");
    try {
      await evictDurableObject(stub);
      const failed = await instance(name);
      await runInDurableObject(failed.stub, (object: Account, state) => {
        expect(() => object.ping(ctx)).toThrow("503");
        expect(meta(durableObjectDb(state.storage), "migration_wakes")).toBe(3);
      });
      expect(
        errors.mock.calls.map(([line]) => JSON.parse(String(line)))
      ).toContainEqual({
        accountId: name,
        doSchemaVersion: 4,
        outcome: "accountMigrationRetried",
        schemaVersion: LATEST_SCHEMA_VERSION,
        targetDoSchemaVersion: ACCOUNT_DO_SCHEMA_VERSION,
        targetVersion: LATEST_SCHEMA_VERSION,
        wakes: 3,
      });
      expect(
        writes.mock.calls.map(([point]) => [
          point?.indexes?.[0],
          point?.blobs?.[2],
          point?.doubles?.[1],
        ])
      ).toContainEqual(["accountMigrations", "stuck", 3]);
      await runInDurableObject(stub, (_object, state) => {
        state.storage.sql.exec("DROP TABLE do_contact_domain_skeletons");
      });
      await evictDurableObject(stub);
      const recovered = await instance(name);
      await recovered.rpc.ping(ctx);
      await runInDurableObject(stub, (_object, state) => {
        const db = durableObjectDb(state.storage);
        expect(meta(db, "migration_wakes")).toBeNull();
        expect(meta(db, "do_schema_version")).toBe(8);
      });
    } finally {
      errors.mockRestore();
      writes.mockRestore();
    }
  });

  test("new skeleton data queues the rewrite of the contact domain keys, and the wake is no migration", async () => {
    const name = "account-contact-domains-job";
    const { stub } = await instance(name);
    await runInDurableObject(stub, (_object, state) => {
      const db = durableObjectDb(state.storage);
      new AccountStore(db).recordContact("friend@paypal.com");
      db.run("DELETE FROM meta WHERE key = 'contact_domains_fingerprint'");
    });
    await evictDurableObject(stub);
    const woken = await instance(name);
    await woken.rpc.ping(ctx);
    await runInDurableObject(stub, (_object, state) => {
      const db = durableObjectDb(state.storage);
      expect(meta(db, "migration_wakes")).toBeNull();
      expect(
        db.exec("SELECT kind FROM jobs WHERE kind = 'contact domains'")
      ).toEqual([{ kind: "contact domains" }]);
      expect(db.exec("SELECT * FROM do_contact_domain_skeletons")).toEqual([]);
    });
    await runInDurableObject(stub, (object: Account) => object.alarm());
    await runInDurableObject(stub, (_object, state) => {
      const db = durableObjectDb(state.storage);
      expect(db.exec("SELECT domain FROM do_contact_domain_skeletons")).toEqual(
        [{ domain: "paypal.com" }]
      );
      expect(meta(db, "contact_domains_fingerprint")).not.toBeNull();
      expect(
        db.exec("SELECT kind FROM jobs WHERE kind = 'contact domains'")
      ).toEqual([]);
    });
  });

  test("a failed migration is retried lazily after 30 seconds and re-arms the alarm", async () => {
    const name = "account-lazy-migration";
    const { stub } = await instance(name);
    await runInDurableObject(stub, (_object, state) => {
      state.storage.sql.exec(
        "UPDATE meta SET value = 0 WHERE key = 'schema_version'"
      );
    });
    await evictDurableObject(stub);
    const failed = await instance(name);
    await runInDurableObject(failed.stub, async (object: Account, state) => {
      expect(() => object.ping(ctx)).toThrow("503");
      state.storage.sql.exec(
        "UPDATE meta SET value = ? WHERE key = 'schema_version'",
        LATEST_SCHEMA_VERSION
      );
      await state.storage.deleteAlarm();
      // Within the backoff the object keeps answering 503 without retrying.
      expect(() => object.ping(ctx)).toThrow("503");
      vi.useFakeTimers({ toFake: ["Date"] });
      try {
        vi.setSystemTime(Date.now() + 31_000);
        expect(await object.ping(ctx)).toEqual({
          schemaVersion: SCHEMA_VERSIONS.Account,
        });
      } finally {
        vi.useRealTimers();
      }
      expect(await state.storage.getAlarm()).not.toBeNull();
    });
  });

  test("enforces reader writes, Account scope, and disabled data calls", async () => {
    const name = "account-rights";
    const { rpc, stub } = await instance(name);
    await rpc.applySettings(ctx, settings);
    const reader = { ...ctx, role: "reader" as const };
    expect(
      await rpc.jmap(
        reader,
        mailRequest(name, "Mailbox/set", {
          create: { box: { name: "Denied" } },
        })
      )
    ).toMatchObject({
      methodResponses: [["error", { type: "accountReadOnly" }, "call"]],
    });
    expect(
      await rpc.jmap(reader, mailRequest("other-account", "Mailbox/get"))
    ).toMatchObject({
      methodResponses: [["error", { type: "accountNotFound" }, "call"]],
    });
    // Every capability the Session advertises is accepted in `using`.
    const pushUsing = mailRequest(name, "Mailbox/get");
    pushUsing.using.push(
      "urn:ietf:params:jmap:websocket",
      "urn:ietf:params:jmap:webpush-vapid"
    );
    expect(await rpc.jmap(reader, pushUsing)).toMatchObject({
      methodResponses: [["Mailbox/get", expect.any(Object), "call"]],
    });
    await rpc.applySettings(ctx, { ...settings, disabled: true });
    await runInDurableObject(stub, (object: Account) => {
      expect(() => object.currentState(ctx)).toThrow("410");
      expect(() => object.deliver(ctx, record(), envelope)).toThrow("410");
    });
    await rpc.applySettings(ctx, settings);
    expect(await rpc.mayUpload(ctx, 1)).toBe(true);
  });

  test("Sieve methods are accountNotSupportedByMethod below admin; VacationResponse is not", async () => {
    const name = "account-sieve-role";
    const { rpc } = await instance(name);
    await rpc.applySettings(ctx, settings);
    const call = (method: string) => ({
      methodCalls: [[method, { accountId: name }, "call"]],
      using: [
        "urn:ietf:params:jmap:core",
        "urn:ietf:params:jmap:sieve",
        "urn:ietf:params:jmap:vacationresponse",
      ],
    });
    expect(await rpc.jmap(ctx, call("SieveScript/get"))).toMatchObject({
      methodResponses: [["SieveScript/get", { list: [] }, "call"]],
    });
    for (const role of ["member", "reader"] as const) {
      for (const method of ["SieveScript/get", "SieveScript/query"]) {
        expect(await rpc.jmap({ ...ctx, role }, call(method))).toMatchObject({
          methodResponses: [
            ["error", { type: "accountNotSupportedByMethod" }, "call"],
          ],
        });
      }
      expect(
        await rpc.jmap({ ...ctx, role }, call("VacationResponse/get"))
      ).toMatchObject({
        methodResponses: [["VacationResponse/get", { notFound: [] }, "call"]],
      });
    }
  });

  test.each([false, true])(
    "reads each snapshot mark once without returning key names (delivery mark present: %s)",
    async (deliveryPresent) => {
      const { stub } = await instance(`account-snapshot-${deliveryPresent}`);
      await runInDurableObject(stub, async (_object, state) => {
        state.storage.sql.exec("DELETE FROM jobs");
        await state.storage.deleteAlarm();
        if (deliveryPresent) {
          state.storage.sql.exec(
            "INSERT INTO meta (key, value) VALUES ('state_EmailDelivery', 7)"
          );
        }
      });
      const probe = await meterObject(stub);
      const work = await measure(probe, () =>
        runInDurableObject(stub, (_object, state) => {
          const store = new AccountStore(durableObjectDb(state.storage));
          expect(store.changePositions().EmailDelivery).toEqual({
            changeId: deliveryPresent ? 7 : 0,
            epoch: 1,
            offset: null,
          });
        })
      );
      expect(work).toMatchObject({
        returnedBytes: 0,
        returnedRows: 1,
        rowsRead: deliveryPresent ? 19 : 18,
        statements: 1,
      });
    }
  );

  test("bounds read-only and write request statements while publishing exact changed states", async () => {
    const posted: AccountStateChange[] = [];
    const name = "account-request-overhead";
    const { rpc, stub } = await instance(name, {
      stateChange: (_ctx, change) => {
        posted.push(change);
        return Promise.resolve();
      },
    });
    const id = await storeMessage(rpc, name, "overhead");
    await rpc.registerHub(ctx, "overhead-hub");
    const inbox = await inboxOf(stub);
    await runInDurableObject(stub, async (_object, state) => {
      state.storage.sql.exec("DELETE FROM jobs");
      await state.storage.deleteAlarm();
    });
    const probe = await meterObject(stub);
    const read = await measure(probe, async () => {
      expect(
        await rpc.jmap(
          ctx,
          mailRequest(name, "SearchSnippet/get", {
            emailIds: [id],
            filter: { text: "body" },
          })
        )
      ).toMatchObject({
        methodResponses: [
          ["SearchSnippet/get", { list: [{ emailId: id }] }, "call"],
        ],
      });
    });
    expect(posted).toEqual([]);
    expect(read.statements).toBeLessThanOrEqual(21);
    const write = await measure(probe, async () => {
      expect(
        await rpc.jmap(
          ctx,
          mailRequest(name, "Mailbox/set", {
            update: { [inbox]: { sortOrder: 42 } },
          })
        )
      ).toMatchObject({
        methodResponses: [
          ["Mailbox/set", { updated: { [inbox]: null } }, "call"],
        ],
      });
    });
    expect(write.statements).toBeLessThanOrEqual(43);
    const after = await rpc.currentState(ctx);
    // A Mailbox's own fields touch no Membership: the change names no Mailbox for IMAP.
    expect(posted).toEqual([
      {
        accountId: name,
        changed: { Mailbox: after.changed.Mailbox },
        mailboxIds: [],
      },
    ]);
  });

  test("posts one shared Email/Mailbox state for a partial update batch and nothing for a rolled-back batch", async () => {
    const posted: AccountStateChange[] = [];
    const name = "account-email-update-batch";
    const { rpc, stub } = await instance(name, {
      stateChange: (_ctx, change) => {
        posted.push(change);
        return Promise.resolve();
      },
    });
    await rpc.applySettings(ctx, settings);
    const first = await storeMessage(rpc, name, "batch-one");
    const second = await storeMessage(rpc, name, "batch-two");
    const initial = await rpc.registerHub(ctx, "batch-hub");
    // The owner writes the shared $seen, which every User's state follows (ADR 0024).
    const owner = { ...ctx, ownsAccount: true };
    const result = (await rpc.jmap(
      owner,
      mailRequest(name, "Email/set", {
        update: {
          [first]: { "keywords/$seen": true },
          999: { "keywords/$seen": true },
          [second]: { "keywords/$seen": true },
        },
      })
    )) as { methodResponses: [string, { newState: string }, string][] };
    const newState = result.methodResponses[0]?.[1].newState;
    await vi.waitFor(() => expect(posted).toHaveLength(1), IO_WAIT);
    // Both Emails are in the Inbox, the Mailbox the change names for IMAP sessions.
    expect(posted).toEqual([
      {
        accountId: name,
        changed: { Email: newState, Mailbox: newState },
        mailboxIds: [await inboxOf(stub)],
      },
    ]);
    const after = await rpc.currentState(ctx);
    expect(after.changed.Quota).toBe(initial.changed.Quota);
    expect(after.changed.EmailDelivery).toBe(initial.changed.EmailDelivery);
    expect(Number(newState?.split(".")[1])).toBe(
      Number(initial.changed.Email?.split(".")[1]) + 1
    );

    await runInDurableObject(stub, (_object, state) => {
      state.storage.sql
        .exec(`CREATE TRIGGER fail_batch BEFORE INSERT ON keywords WHEN NEW.emailId = ${Number(second)}
        BEGIN SELECT RAISE(ABORT, 'simulated storage fault'); END`);
    });
    const failed = await rpc.jmap(
      owner,
      mailRequest(name, "Email/set", {
        update: {
          [first]: { "keywords/$flagged": true },
          [second]: { "keywords/$flagged": true },
        },
      })
    );
    expect(failed).toMatchObject({
      methodResponses: [["error", { type: "serverFail" }, "call"]],
    });
    expect(await rpc.currentState(ctx)).toEqual(after);
    expect(posted).toHaveLength(1);
    await runInDurableObject(stub, (_object, state) => {
      expect(
        state.storage.sql
          .exec("SELECT emailId FROM keywords WHERE keyword = '$flagged'")
          .toArray()
      ).toEqual([]);
    });
  });

  test("keeps each User's isSubscribed apart, posts its change to that User's hub only, and forgets a User's older rows, also when disabled", async () => {
    const posted: { hubId: string; changed: Record<string, string> }[] = [];
    const name = "account-subscriptions";
    const { rpc } = await instance(name, (hubId) => ({
      stateChange: (_ctx, change) => {
        posted.push({ changed: { ...change.changed }, hubId });
        return Promise.resolve();
      },
    }));
    await rpc.applySettings(ctx, settings);
    const owner = { ...ctx, ownsAccount: true, userId: "owner" };
    const reader = { ...ctx, role: "reader" as const, userId: "reader" };
    const mailboxState = async (caller: InternalContext) => {
      const current = await rpc.currentState(caller);
      return current.changed.Mailbox;
    };
    const registered = await rpc.registerHub(owner, "owner");
    expect(registered.changed.Mailbox).toBe(await mailboxState(owner));
    await rpc.registerHub(reader, "reader");
    const unsubscribed = async (caller: InternalContext) => {
      const reply = (await rpc.jmap(caller, {
        methodCalls: [
          [
            "Mailbox/query",
            { accountId: name, filter: { isSubscribed: false } },
            "q",
          ],
          [
            "Mailbox/get",
            {
              "#ids": { name: "Mailbox/query", path: "/ids", resultOf: "q" },
              accountId: name,
              properties: ["name"],
            },
            "g",
          ],
        ],
        using: ["urn:ietf:params:jmap:core", "urn:ietf:params:jmap:mail"],
      })) as {
        methodResponses: [string, { list?: { name: string }[] }, string][];
      };
      return (reply.methodResponses[1]?.[1].list ?? []).map((m) => m.name);
    };
    // A Grant holder is subscribed by default, as the owner is.
    expect(await unsubscribed(owner)).toEqual([]);
    expect(await unsubscribed(reader)).toEqual([]);

    const { list } = (
      (await rpc.jmap(
        owner,
        mailRequest(name, "Mailbox/get", { properties: ["role"] })
      )) as {
        methodResponses: [
          string,
          { list: { id: string; role: string }[] },
          string,
        ][];
      }
    ).methodResponses[0]?.[1] ?? { list: [] };
    const inbox = list.find((m) => m.role === "inbox")?.id ?? "";
    const ownerBefore = await mailboxState(owner);
    posted.length = 0;
    expect(
      await rpc.jmap(
        reader,
        mailRequest(name, "Mailbox/set", {
          update: { [inbox]: { isSubscribed: false } },
        })
      )
    ).toMatchObject({
      methodResponses: [
        ["Mailbox/set", { updated: { [inbox]: null } }, "call"],
      ],
    });
    expect(await unsubscribed(reader)).toEqual(["Inbox"]);
    expect(await unsubscribed(owner)).toEqual([]);
    // Only the reader's Mailbox state moved, so only their hub hears of it.
    const readerState = await mailboxState(reader);
    expect(readerState).not.toBe(ownerBefore);
    expect(await mailboxState(owner)).toBe(ownerBefore);
    expect(posted).toEqual([
      { changed: { Mailbox: readerState }, hubId: "reader" },
    ]);

    // The owner's own value is theirs alone too.
    posted.length = 0;
    await rpc.jmap(
      owner,
      mailRequest(name, "Mailbox/set", {
        update: { [inbox]: { isSubscribed: false } },
      })
    );
    expect(await mailboxState(reader)).toBe(readerState);
    expect(posted).toEqual([
      { changed: { Mailbox: await mailboxState(owner) }, hubId: "owner" },
    ]);

    // Each hub's snapshot carries its own User's Mailbox state.
    const ownerSnapshot = await rpc.registerHub(owner, "owner");
    const readerSnapshot = await rpc.registerHub(reader, "reader");
    expect(ownerSnapshot.changed.Mailbox).toBe(await mailboxState(owner));
    expect(readerSnapshot.changed.Mailbox).toBe(readerState);
    expect(ownerSnapshot.changed.Mailbox).not.toBe(readerState);

    // A call with no User changes the owner's value; the owner's registered hub hears of it.
    posted.length = 0;
    await rpc.jmap(
      { ...ctx, userId: null },
      mailRequest(name, "Mailbox/set", {
        update: { [inbox]: { isSubscribed: true } },
      })
    );
    expect(await mailboxState(reader)).toBe(readerState);
    expect(posted).toEqual([
      { changed: { Mailbox: await mailboxState(owner) }, hubId: "owner" },
    ]);

    // A rename every User sees goes to every hub with the one state they now share.
    posted.length = 0;
    const created = (await rpc.jmap(
      owner,
      mailRequest(name, "Mailbox/set", { create: { w: { name: "Work" } } })
    )) as {
      methodResponses: [string, { created: { w: { id: string } } }, string][];
    };
    const work = created.methodResponses[0]?.[1].created.w.id ?? "";
    const shared = await mailboxState(owner);
    expect(await mailboxState(reader)).toBe(shared);
    expect(posted.map((p) => [p.hubId, p.changed.Mailbox]).toSorted()).toEqual([
      ["owner", shared],
      ["reader", shared],
    ]);
    await rpc.jmap(
      reader,
      mailRequest(name, "Mailbox/set", {
        update: { [work]: { isSubscribed: false } },
      })
    );

    // A forget older than the row keeps it: the reader set it under a newer Grant.
    posted.length = 0;
    await rpc.forgetUser(ctx, "reader", 0);
    const kept = await unsubscribed(reader);
    expect(kept.toSorted()).toEqual(["Inbox", "Work"]);
    expect(posted).toEqual([]);
    // Forgetting records a Change only the forgotten User sees, posted to their hub alone.
    await rpc.forgetUser(ctx, "reader", Date.now() + 1);
    expect(await unsubscribed(reader)).toEqual([]);
    expect(await mailboxState(owner)).toBe(shared);
    expect(posted).toEqual([
      { changed: { Mailbox: await mailboxState(reader) }, hubId: "reader" },
    ]);

    // The Account delete path: forgetUser runs on a disabled Account too.
    await rpc.jmap(
      reader,
      mailRequest(name, "Mailbox/set", {
        update: { [inbox]: { isSubscribed: false } },
      })
    );
    await rpc.applySettings(ctx, { ...settings, disabled: true });
    await rpc.forgetUser(ctx, "reader", Date.now() + 1);
    await rpc.applySettings(ctx, settings);
    expect(await unsubscribed(reader)).toEqual([]);
  });

  test("keeps each User's $seen apart, posts their own Email and Mailbox states to their hub only, and forgets them behind a floor", async () => {
    const posted: { hubId: string; changed: Record<string, string> }[] = [];
    const name = "account-own-seen";
    const { rpc, stub } = await instance(name, (hubId) => ({
      stateChange: (_ctx, change) => {
        posted.push({ changed: { ...change.changed }, hubId });
        return Promise.resolve();
      },
    }));
    await rpc.applySettings(ctx, settings);
    const owner = { ...ctx, ownsAccount: true, userId: "owner" };
    const reader = { ...ctx, role: "reader" as const, userId: "reader" };
    await rpc.registerHub(owner, "owner");
    await rpc.registerHub(reader, "reader");
    const stored = await rpc.deliver(ctx, record(), envelope);
    expect(stored.outcome).toBe("stored");
    const [emailId = ""] = await runInDurableObject(stub, (_object, state) =>
      state.storage.sql
        .exec<{ id: number }>("SELECT id FROM emails")
        .toArray()
        .map((r) => String(r.id))
    );
    const states = async (caller: InternalContext) => {
      const current = await rpc.currentState(caller);
      return current.changed;
    };
    const ownerBefore = await states(owner);
    posted.length = 0;
    expect(
      await rpc.jmap(
        reader,
        mailRequest(name, "Email/set", {
          update: { [emailId]: { "keywords/$seen": true } },
        })
      )
    ).toMatchObject({
      methodResponses: [
        ["Email/set", { updated: { [emailId]: null } }, "call"],
      ],
    });
    const readerStates = await states(reader);
    expect(readerStates.Email).not.toBe(ownerBefore.Email);
    expect(await states(owner)).toEqual(ownerBefore);
    await vi.waitFor(() => expect(posted).toHaveLength(1), IO_WAIT);
    expect(posted).toEqual([
      {
        changed: { Email: readerStates.Email, Mailbox: readerStates.Mailbox },
        hubId: "reader",
      },
    ]);
    const snapshot = await rpc.registerHub(reader, "reader");
    expect(snapshot.changed.Email).toBe(readerStates.Email);

    // Forgetting goes to the reader's hub alone, and queues the GC of their rows.
    posted.length = 0;
    await rpc.forgetUser(ctx, "reader", Date.now() + 1);
    const forgotten = await states(reader);
    await vi.waitFor(() => expect(posted).toHaveLength(1), IO_WAIT);
    expect(posted).toEqual([
      {
        changed: { Email: forgotten.Email, Mailbox: forgotten.Mailbox },
        hubId: "reader",
      },
    ]);
    expect(await states(owner)).toEqual(ownerBefore);
    const left = await runInDurableObject(stub, (_object, state) => ({
      jobs: state.storage.sql
        .exec("SELECT kind FROM jobs WHERE kind = 'seen gc'")
        .toArray().length,
      rows: state.storage.sql.exec("SELECT * FROM user_seen").toArray().length,
    }));
    expect(left).toEqual({ jobs: 1, rows: 1 });
  });

  test("names the Mailboxes it touched, but none to a User's own $seen, after a hub's failed post, or past 64", async () => {
    const posted: { hubId: string; mailboxIds?: string[] }[] = [];
    let failing = false;
    const name = "account-changed-mailboxes";
    const { rpc, stub } = await instance(name, (hubId) => ({
      stateChange: (_ctx, change) => {
        if (failing) {
          return Promise.reject(new Error("lost"));
        }
        posted.push({
          hubId,
          ...(change.mailboxIds ? { mailboxIds: change.mailboxIds } : {}),
        });
        return Promise.resolve();
      },
    }));
    await rpc.applySettings(ctx, settings);
    const owner = { ...ctx, ownsAccount: true, userId: "owner" };
    const reader = { ...ctx, role: "reader" as const, userId: "reader" };
    await rpc.registerHub(owner, "owner");
    await rpc.registerHub(reader, "reader");
    const stored = await rpc.deliver(ctx, record(), envelope);
    expect(stored.outcome).toBe("stored");
    const emailId = stored.outcome === "stored" ? stored.emailId : "";
    const inbox = await inboxOf(stub);
    const set = async (caller: InternalContext, update: object) => {
      posted.length = 0;
      await rpc.jmap(
        caller,
        mailRequest(name, "Email/set", { update: { [emailId]: update } })
      );
    };
    // The reader's own $seen stamps no Mailbox: their hub hears any.
    await set(reader, { "keywords/$seen": true });
    await vi.waitFor(() => expect(posted).toHaveLength(1), IO_WAIT);
    expect(posted).toEqual([{ hubId: "reader" }]);
    await set(owner, { "keywords/$flagged": true });
    await vi.waitFor(() => expect(posted).toHaveLength(2), IO_WAIT);
    expect(posted).toContainEqual({ hubId: "owner", mailboxIds: [inbox] });
    // A post lost to a hub may have named the Mailbox its next one skips: the next names none.
    failing = true;
    await set(owner, { "keywords/$flagged": null });
    await vi.waitFor(async () => {
      const failures = await runInDurableObject(
        stub,
        (_object, state) =>
          state.storage.sql
            .exec<{ n: number }>(
              "SELECT sum(failures) AS n FROM do_subscribers"
            )
            .one().n
      );
      expect(failures).toBe(2);
    }, IO_WAIT);
    failing = false;
    await set(owner, { "keywords/$flagged": true });
    await vi.waitFor(() => expect(posted).toHaveLength(2), IO_WAIT);
    expect(posted.toSorted((a, b) => a.hubId.localeCompare(b.hubId))).toEqual([
      { hubId: "owner" },
      { hubId: "reader" },
    ]);
    // 65 Mailboxes touched at once are too many to name.
    const created = await rpc.jmap(
      owner,
      mailRequest(name, "Mailbox/set", {
        create: Object.fromEntries(
          Array.from({ length: 65 }, (_, n) => [`m${n}`, { name: `M${n}` }])
        ),
      })
    );
    const ids = Object.values(
      (
        created as {
          methodResponses: [
            string,
            { created: Record<string, { id: string }> },
          ][];
        }
      ).methodResponses[0]?.[1].created ?? {}
    ).map((m) => m.id);
    expect(ids).toHaveLength(65);
    await set(owner, {
      mailboxIds: Object.fromEntries(ids.map((id) => [id, true])),
    });
    await vi.waitFor(() => expect(posted).toHaveLength(2), IO_WAIT);
    expect(posted.every((post) => post.mailboxIds === undefined)).toBe(true);
  });

  test("posts a User's own Calendar and CalendarEvent states to their hub only, and forgetUser forgets their values", async () => {
    const posted: { hubId: string; changed: Record<string, string> }[] = [];
    const name = "account-calendar-own";
    const { rpc, stub } = await instance(name, (hubId) => ({
      stateChange: (_ctx, change) => {
        posted.push({ changed: { ...change.changed }, hubId });
        return Promise.resolve();
      },
    }));
    await rpc.applySettings(ctx, settings);
    const owner = { ...ctx, ownsAccount: true, userId: "owner" };
    const member = { ...ctx, role: "member" as const, userId: "member" };
    await rpc.registerHub(owner, "owner");
    await rpc.registerHub(member, "member");
    const calendarCall = async (
      caller: InternalContext,
      method: string,
      args: Record<string, unknown>
    ) => {
      const reply = (await rpc.jmap(caller, {
        methodCalls: [[method, { accountId: name, ...args }, "c"]],
        using: ["urn:ietf:params:jmap:core", "urn:ietf:params:jmap:calendars"],
      })) as { methodResponses: [string, Record<string, unknown>, string][] };
      return reply.methodResponses[0]?.[1] ?? {};
    };
    const states = async (caller: InternalContext) => {
      const current = await rpc.currentState(caller);
      return {
        Calendar: current.changed.Calendar,
        CalendarEvent: current.changed.CalendarEvent,
      };
    };
    const got = await calendarCall(owner, "Calendar/get", {
      properties: ["id"],
    });
    const calendarId = (got.list as { id: string }[])[0]?.id ?? "";
    const made = await calendarCall(owner, "CalendarEvent/set", {
      create: {
        e: {
          calendarIds: { [calendarId]: true },
          start: "2026-10-05T09:00:00",
          title: "Review",
        },
      },
    });
    const eventId =
      (made.created as Record<string, { id: string }>).e?.id ?? "";
    const ownerBefore = await states(owner);
    posted.length = 0;
    await calendarCall(member, "Calendar/set", {
      update: { [calendarId]: { isSubscribed: true } },
    });
    await calendarCall(member, "CalendarEvent/set", {
      update: { [eventId]: { keywords: { mine: true } } },
    });
    const memberAfter = await states(member);
    expect(await states(owner)).toEqual(ownerBefore);
    expect(memberAfter.Calendar).not.toBe(ownerBefore.Calendar);
    expect(memberAfter.CalendarEvent).not.toBe(ownerBefore.CalendarEvent);
    // Each own write moves only the member's state, and only their hub hears of it.
    expect(posted.every((p) => p.hubId === "member")).toBe(true);
    expect(posted.at(-1)).toEqual({
      changed: { CalendarEvent: memberAfter.CalendarEvent },
      hubId: "member",
    });

    const ownRows = () =>
      runInDurableObject(stub, (_object, state) => ({
        calendars: state.storage.sql
          .exec("SELECT userId FROM calendar_user_state")
          .toArray().length,
        events: state.storage.sql
          .exec("SELECT userId FROM calendar_event_user")
          .toArray().length,
      }));
    expect(await ownRows()).toEqual({ calendars: 1, events: 1 });
    posted.length = 0;
    await rpc.forgetUser(ctx, "member", Date.now() + 1);
    expect(await ownRows()).toEqual({ calendars: 0, events: 0 });
    const forgotten = await states(member);
    expect(forgotten.CalendarEvent).not.toBe(memberAfter.CalendarEvent);
    expect(await states(owner)).toEqual(ownerBefore);
    expect(posted.map((p) => p.hubId)).toEqual(["member"]);
    // Their states from before the forget are behind its floor.
    const changes = await calendarCall(member, "CalendarEvent/changes", {
      sinceState: memberAfter.CalendarEvent,
    });
    expect(changes).toMatchObject({ type: "cannotCalculateChanges" });
  });

  test("answers within the response budget an edge batch passes, and no more than the whole", async () => {
    const name = "account-response-budget";
    const { rpc } = await instance(name);
    await rpc.applySettings(ctx, settings);
    const reader = { ...ctx, role: "reader" as const };
    const read = mailRequest(name, "Mailbox/get");
    const whole = (await rpc.jmap(reader, read)) as {
      methodResponses: [string, Record<string, unknown>, string][];
    };
    expect(whole.methodResponses[0]?.[0]).toBe("Mailbox/get");
    // Too little left for the read: it is answered requestTooLarge.
    expect(await rpc.jmap(reader, read, { responseBudget: 64 })).toMatchObject({
      methodResponses: [["error", { type: "requestTooLarge" }, "call"]],
    });
    // An asked budget above the whole one is held to it.
    expect(
      await rpc.jmap(reader, read, { responseBudget: Number.MAX_SAFE_INTEGER })
    ).toEqual(whole);
  });

  test("delivers without R2 reads, deduplicates, and publishes only changed types", async () => {
    const posted: unknown[] = [];
    const { rpc, stub } = await instance("account-delivery", {
      stateChange: (_ctx, change) => {
        posted.push(change);
        return Promise.resolve();
      },
    });
    await rpc.applySettings(ctx, settings);
    const initial = await rpc.registerHub(ctx, "hub");
    // The seventeen change types and the push-only EmailDelivery.
    expect(Object.keys(initial.changed)).toHaveLength(18);
    await runInDurableObject(stub, (object: Account) => {
      (object as unknown as { env: Env }).env.MAIL = {
        get: () => {
          throw new Error("Delivery must not read R2");
        },
      } as unknown as R2Bucket;
    });
    const result = await rpc.deliver(ctx, record(), envelope);
    expect(result).toMatchObject({ blobWasNew: true, outcome: "stored" });
    await runInDurableObject(stub, () => {});
    expect(posted).toHaveLength(1);
    expect(
      Object.keys((posted[0] as { changed: object }).changed).toSorted()
    ).toEqual(["Email", "EmailDelivery", "Mailbox", "Quota", "Thread"]);
    const before = await rpc.currentState(ctx);
    expect(
      await rpc.deliver(ctx, record(), {
        ...envelope,
        rcptTo: "alias@example.org",
      })
    ).toMatchObject({ outcome: "duplicate" });
    expect(await rpc.currentState(ctx)).toEqual(before);
    expect(posted).toHaveLength(1);
    // A repeat of a delivery id answers its recorded outcome.
    const first = await rpc.deliver(ctx, record(), envelope, {
      deliveryId: "delivery-1",
    });
    expect(
      await rpc.deliver(
        ctx,
        record(),
        { ...envelope, retry: true },
        { deliveryId: "delivery-1" }
      )
    ).toEqual(first);
    await runInDurableObject(stub, (_object, state) => {
      expect(
        state.storage.sql
          .exec("SELECT deliveryId FROM do_delivery_receipts")
          .toArray()
      ).toEqual([{ deliveryId: "delivery-1" }]);
    });
  });

  test("a delivery that commits late and its retry under the same delivery id store the message once", async () => {
    const { rpc, stub } = await instance("account-delivery-late");
    await rpc.applySettings(ctx, settings);
    // Both calls are in the object before either commits: each passed the receipt check made
    // before the queue, so only the commit's own check in its transaction stops the second.
    const [late, retried] = await runInDurableObject(stub, (object: Account) =>
      Promise.all([
        object.deliver(ctx, record(), envelope, { deliveryId: "late-1" }),
        object.deliver(
          ctx,
          record(),
          { ...envelope, retry: true },
          { deliveryId: "late-1" }
        ),
      ])
    );
    expect(late).toMatchObject({ outcome: "stored" });
    expect(retried).toEqual(late);
    await runInDurableObject(stub, (_object, state) => {
      const count = (table: string) =>
        state.storage.sql
          .exec<{ n: number }>(`SELECT COUNT(*) AS n FROM ${table}`)
          .one().n;
      expect(count("emails")).toBe(1);
      expect(count("do_delivery_receipts")).toBe(1);
    });
  });

  test("EmailDelivery moves only when inbound delivery stores mail, wherever it is filed", async () => {
    const name = "account-delivery-state";
    const { rpc, stub } = await instance(name);
    const source = await instance("account-delivery-state-source");
    await rpc.applySettings(ctx, settings);
    await source.rpc.applySettings(ctx, settings);
    const states = async () => {
      const current = await rpc.currentState(ctx);
      return current.changed;
    };
    const activate = (script: string | null) =>
      runInDurableObject(stub, (_object, state) => {
        state.storage.sql.exec("DELETE FROM sieve_scripts");
        if (script === null) {
          return;
        }
        const compiled = compile(script);
        if (compiled.isErr()) {
          throw compiled.error;
        }
        state.storage.sql.exec(
          "INSERT INTO sieve_scripts (name, blobHash, scriptText, astJson, isActive, createdChange, updatedChange) VALUES ('active', NULL, ?, ?, 1, 1, 1)",
          script,
          serialize(compiled.value)
        );
      });
    const message = (tag: string) =>
      parseDelivery(
        new TextEncoder().encode(
          `From: sender@example.net\r\nTo: owner@example.org\r\nSubject: ${tag}\r\nMessage-ID: <${tag}@example.net>\r\nDate: Tue, 13 Oct 2026 12:00:00 +0000\r\n\r\nbody ${tag}`
        ),
        { from: envelope.mailFrom, to: envelope.rcptTo },
        `hash${tag}`,
        new Date().toISOString()
      );
    const call = async (
      method: string,
      args: Record<string, unknown>,
      callCtx = ctx
    ) => {
      const { methodResponses } = (await rpc.jmap(
        callCtx,
        mailRequest(name, method, args)
      )) as { methodResponses: [string, Record<string, unknown>, string][] };
      const [response] = methodResponses;
      expect(response?.[0]).toBe(method);
      expect(Object.keys(response?.[1].created as object)).toEqual(["one"]);
    };

    // A stored delivery moves it, with the Email state.
    const start = await states();
    const emailId = await storeMessage(rpc, name, "kept");
    const kept = await states();
    expect(kept.EmailDelivery).not.toBe(start.EmailDelivery);
    expect(kept.EmailDelivery).toBe(kept.Email);

    // Sieve discard and reject, and the discard a reject becomes on the retry path, store nothing.
    await activate("discard;");
    expect(
      await rpc.deliver(ctx, message("discarded"), envelope)
    ).toMatchObject({ outcome: "discard" });
    await activate('require "reject"; reject "policy";');
    expect(await rpc.deliver(ctx, message("rejected"), envelope)).toMatchObject(
      { outcome: "reject" }
    );
    expect(
      await rpc.deliver(ctx, message("retried"), { ...envelope, retry: true })
    ).toMatchObject({ outcome: "discard" });
    await activate(null);
    const refused = await states();
    expect(refused.EmailDelivery).toBe(kept.EmailDelivery);

    // Email/set create, Email/import and Email/copy add Emails, but are not inbound delivery.
    const inbox = await inboxOf(stub);
    await call("Email/set", {
      create: {
        one: {
          mailboxIds: { [inbox]: true },
          subject: "created",
        },
      },
    });
    const [, got] =
      (
        (await rpc.jmap(
          ctx,
          mailRequest(name, "Email/get", {
            ids: [emailId],
            properties: ["blobId"],
          })
        )) as {
          methodResponses: [string, { list: { blobId: string }[] }, string][];
        }
      ).methodResponses[0] ?? [];
    await call("Email/import", {
      emails: {
        one: { blobId: got?.list[0]?.blobId, mailboxIds: { [inbox]: true } },
      },
    });
    const copied = await storeMessage(
      source.rpc,
      "account-delivery-state-source",
      "copied"
    );
    await call(
      "Email/copy",
      {
        create: { one: { id: copied, mailboxIds: { [inbox]: true } } },
        fromAccountId: "account-delivery-state-source",
      },
      {
        ...ctx,
        role: "member" as const,
        roles: {
          [name]: "member" as const,
          "account-delivery-state-source": "reader" as const,
        },
      }
    );
    const added = await states();
    expect(added.Email).not.toBe(kept.Email);
    expect(added.EmailDelivery).toBe(kept.EmailDelivery);

    // Spam filed to Junk and a Sieve fileinto are still new mail arriving (RFC 8621 §1.5).
    expect(
      await rpc.deliver(
        ctx,
        {
          ...message("junk"),
          attachmentNames: ["payload.exe"],
          auth: {
            cfSpamScore: null,
            dkim: "fail",
            dkimDomains: [],
            dmarc: "fail",
            dmarcFrom: null,
            dmarcPolicy: "none",
            remoteIp: null,
            spf: "fail",
          },
        },
        envelope
      )
    ).toMatchObject({ outcome: "stored", spamBand: "spam" });
    const junk = await states();
    expect(junk.EmailDelivery).not.toBe(added.EmailDelivery);
    expect(junk.EmailDelivery).toBe(junk.Email);
    await activate(
      'require ["fileinto", "mailbox"]; fileinto :create "Lists";'
    );
    expect(await rpc.deliver(ctx, message("filed"), envelope)).toMatchObject({
      outcome: "stored",
      sieveAction: "fileinto",
    });
    const filed = await states();
    expect(filed.EmailDelivery).not.toBe(junk.EmailDelivery);
    expect(filed.EmailDelivery).toBe(filed.Email);
  });

  test("a script requiring mime files by the part headers read from R2, and by the message header without them", async () => {
    const name = "account-sieve-mime";
    const { rpc, stub } = await instance(name);
    await rpc.applySettings(ctx, settings);
    const script = `require ["fileinto", "mime", "mailbox"];
if header :mime :anychild :matches ["Content-Disposition", "Content-Type"] "*.pdf*" { fileinto :create "Invoices"; }`;
    await runInDurableObject(stub, (_object, state) => {
      state.storage.sql.exec(
        "INSERT INTO sieve_scripts (name, blobHash, scriptText, astJson, isActive, createdChange, updatedChange) VALUES ('active', NULL, ?, ?, 1, 1, 1)",
        script,
        serialize(compile(script).unwrap())
      );
    });
    const message = (hash: string) => {
      const bytes = new TextEncoder().encode(
        [
          "From: sender@example.net",
          "To: owner@example.org",
          `Subject: ${hash}`,
          'Content-Type: multipart/mixed; boundary="b"',
          "",
          "--b",
          "Content-Type: text/plain",
          "",
          "the invoice",
          "--b",
          'Content-Type: application/pdf; name="invoice.pdf"',
          "Content-Disposition: attachment",
          "",
          "JVBE",
          "--b--",
          "",
        ].join("\r\n")
      );
      return {
        bytes,
        record: parseDelivery(
          bytes,
          { from: envelope.mailFrom, to: envelope.rcptTo },
          hash,
          new Date().toISOString()
        ),
      };
    };
    const stored = message("mimestored");
    await bindings.MAIL.put(`acct/${name}/mimestored`, stored.bytes);
    expect(await rpc.deliver(ctx, stored.record, envelope)).toMatchObject({
      outcome: "stored",
      sieveAction: "fileinto",
    });
    // Without the object the part headers cannot be read: the delivery keeps the message.
    expect(
      await rpc.deliver(ctx, message("mimemissing").record, envelope)
    ).toMatchObject({ outcome: "stored", sieveAction: "none" });
  });

  test("retains blob references under hold and purges held rows on release", async () => {
    const name = "account-hold";
    const { rpc, stub } = await instance(name);
    await rpc.applySettings(ctx, { ...settings, hold: true });
    const result = await rpc.deliver(ctx, record(), envelope);
    if (result.outcome !== "stored") {
      throw new Error("Expected delivery");
    }
    await rpc.jmap(
      ctx,
      mailRequest(name, "Email/set", { destroy: [result.emailId] })
    );
    await runInDurableObject(stub, (_object, state) => {
      expect(
        state.storage.sql.exec("SELECT * FROM emails").toArray()
      ).toHaveLength(0);
      expect(
        state.storage.sql.exec("SELECT * FROM held_emails").toArray()
      ).toHaveLength(1);
      expect(
        state.storage.sql
          .exec<{ refcount: number; deleteAfter: number | null }>(
            "SELECT refcount, deleteAfter FROM blobs"
          )
          .one()
      ).toMatchObject({ deleteAfter: null, refcount: 1 });
    });
    // The lift queues the purge, once however often it lifts; its job releases the held rows.
    await rpc.applySettings(ctx, settings);
    await rpc.applySettings(ctx, { ...settings, hold: true });
    await rpc.applySettings(ctx, settings);
    await runInDurableObject(stub, async (object: Account, state) => {
      const count = (sql: string) =>
        state.storage.sql.exec(sql).toArray().length;
      expect(count("SELECT 1 FROM jobs WHERE kind = 'purge held'")).toBe(1);
      expect(count("SELECT 1 FROM held_emails")).toBe(1);
      await object.alarm();
      expect(count("SELECT 1 FROM jobs WHERE kind = 'purge held'")).toBe(0);
      expect(
        state.storage.sql.exec("SELECT * FROM held_emails").toArray()
      ).toHaveLength(0);
      expect(
        state.storage.sql
          .exec<{ refcount: number }>("SELECT refcount FROM blobs")
          .one().refcount
      ).toBe(0);
    });
  });

  test("a hold lifted on a disabled Account purges once it is enabled again, and erasure leaves no held row", async () => {
    const name = "account-hold-disabled";
    const { rpc, stub } = await instance(name);
    await rpc.applySettings(ctx, { ...settings, hold: true });
    const result = await rpc.deliver(ctx, record(), envelope);
    if (result.outcome !== "stored") {
      throw new Error("Expected delivery");
    }
    await rpc.jmap(
      ctx,
      mailRequest(name, "Email/set", { destroy: [result.emailId] })
    );
    const counts = () =>
      runInDurableObject(stub, async (object: Account, state) => {
        state.storage.sql.exec(
          "UPDATE jobs SET dueAt = 0 WHERE kind = 'purge held'"
        );
        await object.alarm();
        const count = (sql: string) =>
          state.storage.sql.exec(sql).toArray().length;
        return {
          held: count("SELECT 1 FROM held_emails"),
          jobs: count("SELECT 1 FROM jobs WHERE kind = 'purge held'"),
        };
      });
    // Disabled, the Account runs no job: the purge stays queued and the rows held.
    await rpc.applySettings(ctx, { ...settings, disabled: true });
    expect(await counts()).toEqual({ held: 1, jobs: 1 });
    // Enabled again, the next alarm runs it.
    await rpc.applySettings(ctx, settings);
    expect(await counts()).toEqual({ held: 0, jobs: 0 });

    // Erased while disabled with the purge still queued: nothing of the hold is left.
    await rpc.applySettings(ctx, { ...settings, hold: true });
    const again = await rpc.deliver(ctx, record(), envelope);
    if (again.outcome !== "stored") {
      throw new Error("Expected delivery");
    }
    await rpc.jmap(
      ctx,
      mailRequest(name, "Email/set", { destroy: [again.emailId] })
    );
    await rpc.applySettings(ctx, { ...settings, disabled: true });
    expect(await counts()).toEqual({ held: 1, jobs: 1 });
    await rpc.deleteAll(ctx);
    await runInDurableObject(stub, (_object, state) => {
      const count = (sql: string) =>
        state.storage.sql.exec(sql).toArray().length;
      expect(count("SELECT 1 FROM held_emails")).toBe(0);
      expect(count("SELECT 1 FROM blobs")).toBe(0);
      expect(count("SELECT 1 FROM jobs")).toBe(0);
    });
  });

  test("uses SQLite size in soft quota and counts Uploads exactly once", async () => {
    const { rpc, stub } = await instance("account-uploads");
    await rpc.applySettings(ctx, settings);
    const before = await rpc.currentState(ctx);
    expect(
      await rpc.recordUpload(ctx, {
        blobId: "uupload",
        sha256: "abc",
        size: 42,
      })
    ).toEqual({ ok: true });
    const afterUpload = await rpc.currentState(ctx);
    expect(afterUpload.changed.Quota).not.toBe(before.changed.Quota);
    await rpc.recordUpload(ctx, { blobId: "uupload", sha256: "abc", size: 42 });
    await runInDurableObject(stub, (_object, state) => {
      expect(
        state.storage.sql
          .exec<{ value: number }>(
            "SELECT value FROM meta WHERE key = 'used_bytes'"
          )
          .one().value
      ).toBe(42);
    });
    await rpc.applySettings(ctx, { ...settings, quotaSoftBytes: 42 });
    expect(await rpc.mayUpload(ctx, null)).toBe(false);
    expect(
      await rpc.recordUpload(ctx, { blobId: "uother", sha256: "def", size: 1 })
    ).toEqual({ error: "overQuota", ok: false });
  });

  test("answers a full store as overQuota and counts it", async () => {
    const name = "account-storage-full";
    const { rpc, stub } = await instance(name);
    await rpc.applySettings(ctx, settings);
    const points: AnalyticsEngineDataPoint[] = [];
    await runInDurableObject(stub, (object: Account, state) => {
      const wrapped = object as unknown as { env: Env };
      wrapped.env = {
        ...wrapped.env,
        METRICS: {
          writeDataPoint: (point) => {
            points.push(point ?? {});
          },
        },
      };
      // The text workerd gives a write past the Durable Object's storage limit.
      for (const table of ["uploads", "mailboxes", "emails"]) {
        state.storage.sql.exec(
          `CREATE TRIGGER full_${table} BEFORE INSERT ON ${table} BEGIN SELECT RAISE(ABORT, 'database or disk is full: SQLITE_FULL'); END`
        );
      }
    });
    expect(
      await rpc.recordUpload(ctx, { blobId: "ufull", sha256: "abc", size: 1 })
    ).toEqual({ error: "overQuota", ok: false });
    vi.spyOn(console, "error").mockImplementation(() => {});
    expect(
      await rpc.jmap(
        ctx,
        mailRequest(name, "Mailbox/set", { create: { box: { name: "Full" } } })
      )
    ).toMatchObject({
      methodResponses: [["error", { type: "overQuota" }, "call"]],
    });
    // Called in the object, as a rejected RPC is also reported as an uncaught one.
    await runInDurableObject(stub, async (object: Account) => {
      await expect(object.deliver(ctx, record(), envelope)).rejects.toThrow(
        "507"
      );
    });
    expect(
      points.filter((point) => point.indexes?.[0] === "sqliteFull")
    ).toHaveLength(3);
  });

  test("erasure skips a stale cached hold and keeps no Addresses", async () => {
    const { rpc, stub } = await instance("account-erase-hold");
    await rpc.applySettings(ctx, { ...settings, disabled: true, hold: true });
    await rpc.deleteAll(ctx);
    await runInDurableObject(stub, (_object, state) => {
      const [row] = state.storage.sql
        .exec<{ value: string }>(
          "SELECT value FROM meta WHERE key = 'settings_json'"
        )
        .toArray();
      const stored = JSON.parse(row?.value ?? "{}") as AccountSettings;
      expect(stored).toMatchObject({
        addresses: [],
        disabled: true,
        hold: false,
        sendingDomains: [],
      });
    });
  });

  test("ping wakes a disabled Account and reports the Account schema version", async () => {
    const { rpc } = await instance("account-ping-disabled");
    await rpc.applySettings(ctx, { ...settings, disabled: true });
    expect(await rpc.ping(ctx)).toEqual({
      schemaVersion: SCHEMA_VERSIONS.Account,
    });
  });

  test("an erased Account stays without an alarm after deleteAll and a wake", async () => {
    const name = "account-erased";
    const { rpc, stub } = await instance(name);
    await rpc.applySettings(ctx, { ...settings, disabled: true });
    await rpc.deleteAll(ctx);
    await evictDurableObject(stub);
    await instance(name);
    await runInDurableObject(stub, async (_object, state) => {
      expect(state.storage.sql.exec("SELECT * FROM jobs").toArray()).toEqual(
        []
      );
      expect(await state.storage.getAlarm()).toBeNull();
    });
  });

  test("a disabled Account with due jobs arms its alarm at most daily", async () => {
    const { rpc, stub } = await instance("account-disabled-alarm");
    await rpc.applySettings(ctx, { ...settings, disabled: true });
    await runInDurableObject(stub, async (object: Account, state) => {
      state.storage.sql.exec("UPDATE jobs SET dueAt = 0");
      const before = Date.now();
      await object.alarm();
      expect(await state.storage.getAlarm()).toBeGreaterThanOrEqual(
        before + 86_400_000
      );
    });
  });

  test("requests never postpone the alarm of an overdue job; the alarm handler re-arms from the jobs", async () => {
    const { rpc, stub } = await instance("account-alarm-starvation");
    await rpc.applySettings(ctx, settings);
    await runInDurableObject(stub, async (object: Account, state) => {
      const due = Date.now() + 60_000;
      state.storage.sql.exec("UPDATE jobs SET dueAt = ?", due);
      await state.storage.setAlarm(due);
      vi.useFakeTimers({ toFake: ["Date"] });
      try {
        // Steady reads while the job is overdue leave the alarm where it was.
        for (let step = 1; step <= 5; step += 1) {
          vi.setSystemTime(due + step * 500);
          await object.currentState(ctx);
          expect(await state.storage.getAlarm()).toBe(due);
        }
        // A job due earlier than the alarm still moves it earlier.
        vi.setSystemTime(due - 30_000);
        state.storage.sql.exec(
          "UPDATE jobs SET dueAt = ? WHERE id = (SELECT min(id) FROM jobs)",
          due - 20_000
        );
        await object.currentState(ctx);
        expect(await state.storage.getAlarm()).toBe(due - 20_000);
        // The alarm handler consumed its alarm and arms the next from the jobs, even if later.
        vi.setSystemTime(due + 10_000);
        state.storage.sql.exec("UPDATE jobs SET dueAt = ?", due + 3_600_000);
        await object.alarm();
        expect(await state.storage.getAlarm()).toBe(due + 3_600_000);
      } finally {
        vi.useRealTimers();
      }
    });
  });

  test("Mailbox/set destroying two large Mailboxes removes one slice in the call and one per alarm", async () => {
    const name = "account-mailbox-destroy-two";
    const { rpc, stub } = await instance(name);
    await rpc.applySettings(ctx, settings);
    const labels = await runInDurableObject(stub, (_object, state) => {
      const store = new AccountStore(durableObjectDb(state.storage));
      const ids = [
        store.createMailbox("One").unwrap(),
        store.createMailbox("Two").unwrap(),
      ];
      for (let i = 0; i < 600; i += 1) {
        const tag = `two-${i}`;
        store
          .deliver(
            parseDelivery(
              new TextEncoder().encode(plainMessage(tag)),
              { from: envelope.mailFrom, to: envelope.rcptTo },
              tag,
              new Date().toISOString()
            ),
            { keywords: [], mailboxIds: [ids[i % 2] as string] }
          )
          .unwrap();
      }
      state.storage.sql.exec("DELETE FROM jobs");
      return ids;
    });
    const left = () =>
      runInDurableObject(stub, (_object, state) =>
        labels.map(
          (id) =>
            state.storage.sql
              .exec<{ n: number }>(
                "SELECT count(*) AS n FROM memberships WHERE mailboxId = ?",
                Number(id)
              )
              .one().n
        )
      );
    expect(
      await rpc.jmap(
        ctx,
        mailRequest(name, "Mailbox/set", {
          destroy: labels,
          onDestroyRemoveEmails: true,
        })
      )
    ).toMatchObject({
      methodResponses: [["Mailbox/set", { destroyed: labels }, "call"]],
    });
    // The first destroy removed a slice; the second left all of its 300 to its job.
    expect(await left()).toEqual([50, 300]);
    await runInDurableObject(stub, (object: Account) => object.alarm());
    // Both jobs were due; the first ran, and the other waits for the next alarm.
    expect(await left()).toEqual([0, 300]);
  });

  test("Mailbox/set destroy of a large Mailbox answers at once, and each alarm removes a slice of its Emails", async () => {
    const name = "account-mailbox-destroy";
    const { rpc, stub } = await instance(name);
    await rpc.applySettings(ctx, settings);
    const label = await runInDurableObject(stub, (_object, state) => {
      const store = new AccountStore(durableObjectDb(state.storage));
      const id = store.createMailbox("Bulk").unwrap();
      for (let i = 0; i < 501; i += 1) {
        const tag = `bulk-${i}`;
        store
          .deliver(
            parseDelivery(
              new TextEncoder().encode(plainMessage(tag)),
              { from: envelope.mailFrom, to: envelope.rcptTo },
              tag,
              new Date().toISOString()
            ),
            { keywords: [], mailboxIds: [id] }
          )
          .unwrap();
      }
      // Only the destroy's job runs in the alarms below.
      state.storage.sql.exec("DELETE FROM jobs");
      return id;
    });
    const left = () =>
      runInDurableObject(stub, (_object, state) => ({
        jobs: state.storage.sql
          .exec("SELECT kind FROM jobs ORDER BY kind")
          .toArray()
          .map((row) => row.kind),
        memberships: state.storage.sql
          .exec<{ n: number }>(
            "SELECT count(*) AS n FROM memberships WHERE mailboxId = ?",
            Number(label)
          )
          .one().n,
      }));
    const before = (await rpc.jmap(
      ctx,
      mailRequest(name, "Email/query", { filter: { inMailbox: label } })
    )) as { methodResponses: [string, { queryState: string }][] };
    const queried = before.methodResponses[0]?.[1].queryState;
    expect(
      await rpc.jmap(
        ctx,
        mailRequest(name, "Mailbox/set", {
          destroy: [label],
          onDestroyRemoveEmails: true,
        })
      )
    ).toMatchObject({
      methodResponses: [["Mailbox/set", { destroyed: [label] }, "call"]],
    });
    expect(
      await rpc.jmap(ctx, mailRequest(name, "Mailbox/get", { ids: [label] }))
    ).toMatchObject({
      methodResponses: [["Mailbox/get", { notFound: [label] }, "call"]],
    });
    expect(await left()).toEqual({
      jobs: ["fts purge", "mailbox destroy"],
      memberships: 251,
    });
    // A query of the gone Mailbox is empty, though its job has 251 Memberships left, and so is
    // what queryChanges reads.
    expect(
      await rpc.jmap(
        ctx,
        mailRequest(name, "Email/query", {
          calculateTotal: true,
          filter: { inMailbox: label },
        })
      )
    ).toMatchObject({
      methodResponses: [["Email/query", { ids: [], total: 0 }, "call"]],
    });
    expect(
      await rpc.jmap(
        ctx,
        mailRequest(name, "Email/queryChanges", {
          calculateTotal: true,
          filter: { inMailbox: label },
          sinceQueryState: queried,
        })
      )
    ).toMatchObject({
      methodResponses: [["Email/queryChanges", { total: 0 }, "call"]],
    });
    await runInDurableObject(stub, (object: Account) => object.alarm());
    expect(await left()).toEqual({
      jobs: ["fts purge", "mailbox destroy"],
      memberships: 1,
    });
    await runInDurableObject(stub, (object: Account) => object.alarm());
    // The fts purge job waits five minutes after the last destroy (ADR 0046).
    expect(await left()).toEqual({ jobs: ["fts purge"], memberships: 0 });
    expect(await rpc.jmap(ctx, mailRequest(name, "Email/query"))).toMatchObject(
      {
        methodResponses: [["Email/query", { ids: [] }, "call"]],
      }
    );
  });

  test("uploads need the member or admin Role", async () => {
    const { rpc, stub } = await instance("account-upload-role");
    await rpc.applySettings(ctx, settings);
    const reader = { ...ctx, role: "reader" as const };
    await runInDurableObject(stub, (object: Account) => {
      expect(() => object.mayUpload(reader, 1)).toThrow("403");
      expect(() =>
        object.recordUpload(reader, { blobId: "ur", sha256: "abc", size: 1 })
      ).toThrow("403");
    });
    expect(await rpc.mayUpload({ ...ctx, role: "member" as const }, 1)).toBe(
      true
    );
  });
  test("subscriber failures reset on success and registration, then expire", async () => {
    let failing = true;
    let calls = 0;
    const { rpc, stub } = await instance("account-subscriber-failures", {
      stateChange: () => {
        calls += 1;
        return failing
          ? Promise.reject(new Error("offline"))
          : Promise.resolve();
      },
    });
    await rpc.applySettings(ctx, settings);
    await rpc.registerHub(ctx, "hub");
    const change = async (id: number) => {
      await rpc.recordUpload(ctx, { blobId: `u${id}`, sha256: "abc", size: 1 });
      await runInDurableObject(stub, () => {
        // Drain waitUntil.
      });
    };
    const failures = () =>
      runInDurableObject(stub, (_object, state) =>
        state.storage.sql
          .exec<{ failures: number }>("SELECT failures FROM do_subscribers")
          .toArray()
      );
    await change(1);
    expect(await failures()).toEqual([{ failures: 1 }]);
    failing = false;
    await change(2);
    expect(await failures()).toEqual([{ failures: 0 }]);
    failing = true;
    await change(3);
    await rpc.registerHub(ctx, "hub");
    expect(await failures()).toEqual([{ failures: 0 }]);
    await change(4);
    await change(5);
    await change(6);
    expect(await failures()).toEqual([]);
    await rpc.registerHub(ctx, "hub");
    await runInDurableObject(stub, (_object, state) => {
      state.storage.sql.exec(
        "UPDATE do_subscribers SET registeredAt = ?",
        Date.now() - 7 * 86_400_000 - 1
      );
    });
    await change(7);
    expect(calls).toBe(6);
    expect(await failures()).toEqual([]);
  });

  test("the alarm expires uploads through SQLite and exposes no helper RPCs", async () => {
    const { rpc, stub } = await instance("account-alarm");
    await rpc.applySettings(ctx, settings);
    await rpc.recordUpload(ctx, {
      blobId: "uexpired",
      sha256: "abc",
      size: 12,
    });
    await runInDurableObject(stub, async (object: Account, state) => {
      expect(
        Object.getOwnPropertyNames(Object.getPrototypeOf(object)).filter(
          (name) => name.startsWith("#")
        )
      ).toEqual([]);
      expect("guard" in object).toBe(false);
      expect("store" in object).toBe(false);
      state.storage.sql.exec("UPDATE uploads SET expiresAt = 0");
      state.storage.sql.exec(
        "UPDATE jobs SET dueAt = 0 WHERE kind = 'upload expiry'"
      );
      await object.alarm();
      expect(state.storage.sql.exec("SELECT * FROM uploads").toArray()).toEqual(
        []
      );
      expect(
        state.storage.sql
          .exec<{ value: number }>(
            "SELECT value FROM meta WHERE key = 'used_bytes'"
          )
          .one().value
      ).toBe(0);
      expect(await state.storage.getAlarm()).toBeGreaterThan(Date.now());
    });
  });
  test("hub posts carry no caller identity and a failing hub does not block the others", async () => {
    const seen: unknown[] = [];
    let calls = 0;
    const { rpc, stub } = await instance("account-hub-fanout", {
      stateChange: (context) => {
        calls += 1;
        seen.push(context);
        return calls % 2 === 1
          ? Promise.reject(new Error("offline"))
          : Promise.resolve();
      },
    });
    await rpc.applySettings(ctx, settings);
    await rpc.registerHub(ctx, "hub-a");
    await rpc.registerHub(ctx, "hub-b");
    await rpc.recordUpload(ctx, { blobId: "ufan", sha256: "abc", size: 1 });
    await runInDurableObject(stub, () => {
      // Drain waitUntil.
    });
    expect(seen).toHaveLength(2);
    for (const context of seen) {
      expect(context).toMatchObject({ role: null, userId: null });
      expect(context).not.toHaveProperty("roles");
    }
    const failures = await runInDurableObject(stub, (_object, state) =>
      state.storage.sql
        .exec<{ failures: number }>(
          "SELECT failures FROM do_subscribers ORDER BY failures"
        )
        .toArray()
        .map((row) => row.failures)
    );
    expect(failures).toEqual([0, 1]);
  });

  test("prepared Email/import keeps exact token-changing Share posts", async () => {
    const name = "account-share-posts";
    const put: Parameters<DirectoryRpc["putShareToken"]>[1][] = [];
    const deleted: string[] = [];
    const objects: string[] = [];
    const changes: AccountStateChange[] = [];
    const { rpc, stub } = await instance(name, {
      stateChange: (_ctx, change) => {
        changes.push(change);
        return Promise.resolve();
      },
    });
    const recordingBucket = (
      bucket: R2Bucket | undefined,
      copy: string
    ): R2Bucket => {
      const deleteKeys = (keys: string | string[]) => {
        const batch = typeof keys === "string" ? [keys] : keys;
        objects.push(...batch.map((key) => `${copy}:${key}`));
        return bucket?.delete(keys) ?? Promise.resolve();
      };
      if (!bucket) {
        return {
          delete: deleteKeys,
          get: () => Promise.resolve(null),
        } as unknown as R2Bucket;
      }
      return new Proxy(bucket, {
        get: (target, property) => {
          if (property === "delete") {
            return deleteKeys;
          }
          const value: unknown = Reflect.get(target, property);
          return typeof value === "function" ? value.bind(target) : value;
        },
      });
    };
    await runInDurableObject(stub, (object: Account) => {
      const wrapped = object as unknown as { env: Env };
      wrapped.env = {
        ...wrapped.env,
        DIRECTORY: {
          get: () =>
            ({
              deleteShareToken: (_ctx, token) => {
                deleted.push(token);
                return Promise.resolve();
              },
              putShareToken: (_ctx, row) => {
                put.push(row);
                return Promise.resolve();
              },
              updateUsage: () => Promise.resolve(),
            }) satisfies Partial<DirectoryRpc>,
          idFromName: () => ({}),
        } as unknown as DurableObjectNamespace,
        MAIL: recordingBucket(bindings.MAIL, "primary"),
        MAIL_REPLICA: recordingBucket(bindings.MAIL_REPLICA, "replica"),
      };
    });
    await rpc.applySettings(ctx, settings);
    await rpc.registerHub(ctx, "hub");
    const inbox = await inboxOf(stub);
    const request = (args: Record<string, unknown>) => ({
      ...mailRequest(name, "Share/set", args),
      using: ["urn:ietf:params:jmap:core", "urn:cubby:ext"],
    });

    await recordImportUpload(rpc, name, "shared");
    const created = (await rpc.jmap(ctx, {
      methodCalls: [
        [
          "Email/import",
          {
            accountId: name,
            emails: {
              imported: {
                blobId: "ushared",
                mailboxIds: { [inbox]: true },
              },
            },
          },
          "import",
        ],
        [
          "Share/set",
          {
            accountId: name,
            create: {
              shared: {
                blobId: "ushared",
                maxDownloads: 2,
                name: "shared.txt",
                type: "text/plain",
              },
            },
          },
          "share",
        ],
      ],
      using: [
        "urn:ietf:params:jmap:core",
        "urn:ietf:params:jmap:mail",
        "urn:cubby:ext",
      ],
    })) as JmapAnswer;
    expect(createdBy(created).imported?.id).toEqual(expect.any(String));
    const shareId = String(
      (
        created.methodResponses[1]?.[1].created as
          | Record<string, { id: string }>
          | undefined
      )?.shared?.id ?? ""
    );
    expect(shareId).not.toBe("");
    await runInDurableObject(stub, () => {
      // Drain waitUntil.
    });
    const row = await runInDurableObject(stub, (_object, state) =>
      state.storage.sql
        .exec<{ expiresAt: number; token: string }>(
          "SELECT expiresAt, token FROM shares WHERE id = ?",
          shareId
        )
        .one()
    );
    expect(put).toEqual([
      {
        accountId: name,
        expiresAt: row.expiresAt,
        shareId,
        token: row.token,
      },
    ]);

    put.length = 0;
    deleted.length = 0;
    await runInDurableObject(stub, (_object, state) => {
      state.storage.sql.exec(
        "INSERT INTO shares(id, blobHash, token, name, type, size, expiresAt, createdAt, createdChange, updatedChange) VALUES ('unchanged', 'babc', 'token-unchanged', 'f.txt', 'text/plain', 1, ?, 0, 1, 1)",
        Date.now() + 86_400_000
      );
    });
    const expiresAt = new Date(Date.now() + 2 * 86_400_000).toISOString();
    await rpc.jmap(
      ctx,
      request({
        update: {
          [shareId]: { expiresAt },
        },
      })
    );
    await runInDurableObject(stub, () => {
      // Drain waitUntil.
    });
    expect(put).toEqual([
      {
        accountId: name,
        expiresAt: Date.parse(expiresAt),
        shareId,
        token: row.token,
      },
    ]);

    put.length = 0;
    changes.length = 0;
    expect(
      await rpc.claimShareDownload(
        internalContext(marker, "share-download"),
        shareId
      )
    ).toMatchObject({ downloadCount: 1, ok: true });
    await runInDurableObject(stub, () => {
      // Drain waitUntil.
    });
    expect(changes).toEqual([
      expect.objectContaining({
        accountId: name,
        changed: { Share: expect.any(String) },
      }),
    ]);
    expect(put).toEqual([]);
    expect(deleted).toEqual([]);

    await rpc.jmap(ctx, request({ destroy: [shareId] }));
    await runInDurableObject(stub, () => {
      // Drain waitUntil.
    });
    expect(deleted).toEqual([row.token]);
    // The destroyed Share's object is deleted by a durable job, from both copies like expiry.
    expect(objects).toEqual([]);
    await runInDurableObject(stub, async (object: Account, state) => {
      expect(
        state.storage.sql
          .exec<{ payloadJson: string }>(
            "SELECT payloadJson FROM jobs WHERE kind = 'share delete'"
          )
          .one().payloadJson
      ).toBe(JSON.stringify({ tokens: [row.token] }));
      await object.alarm();
      expect(
        state.storage.sql
          .exec("SELECT 1 FROM jobs WHERE kind = 'share delete'")
          .toArray()
      ).toHaveLength(0);
    });
    expect(objects).toEqual([
      `primary:acct/${name}/share/${row.token}`,
      `replica:acct/${name}/share/${row.token}`,
    ]);
  });

  test("EmailSubmission/set posts attachment-link Shares to the Directory", async () => {
    const name = "account-submission-share-post";
    const put: Parameters<DirectoryRpc["putShareToken"]>[1][] = [];
    const { rpc, stub } = await instance(name);
    await runInDurableObject(stub, (object: Account) => {
      const wrapped = object as unknown as { env: Env };
      wrapped.env = {
        ...wrapped.env,
        DIRECTORY: {
          get: () =>
            ({
              deleteShareToken: () => Promise.resolve(),
              putShareToken: (_ctx, row) => {
                put.push(row);
                return Promise.resolve();
              },
              releaseSends: () => Promise.resolve(),
              reserveSends: () =>
                Promise.resolve({ day: "2026-10-15", ok: true } as const),
              updateUsage: () => Promise.resolve(),
            }) satisfies Partial<DirectoryRpc>,
          idFromName: () => ({}),
        } as unknown as DurableObjectNamespace,
      };
    });
    await rpc.applySettings(ctx, {
      ...settings,
      canonicalHost: "mail.example.org",
      quotaHardBytes: 50_000_000,
      quotaSoftBytes: 45_000_000,
    });
    const identityId = await runInDurableObject(stub, (_object, state) =>
      new AccountStore(durableObjectDb(state.storage))
        .createIdentity({ email: "owner@example.org" })
        .unwrap()
    );
    const raw = [
      "From: owner@example.org",
      "To: recipient@example.net",
      "Subject: linked attachment",
      "MIME-Version: 1.0",
      'Content-Type: multipart/mixed; boundary="outer"',
      "",
      "--outer",
      "Content-Type: text/plain; charset=utf-8",
      "",
      "body",
      "--outer",
      "Content-Type: application/octet-stream",
      'Content-Disposition: attachment; filename="large.bin"',
      "",
      "x".repeat(6 * 1024 * 1024),
      "--outer--",
      "",
    ].join("\r\n");
    const bytes = new TextEncoder().encode(raw);
    const hash = "submissionattachment";
    await bindings.MAIL.put(`acct/${name}/${hash}`, bytes);
    const stored = await rpc.deliver(
      ctx,
      parseDelivery(
        bytes,
        { from: "owner@example.org", to: "owner@example.org" },
        hash,
        new Date().toISOString()
      ),
      envelope
    );
    if (stored.outcome !== "stored") {
      throw new Error("expected a stored Email");
    }
    const submitted = (await rpc.jmap(ctx, {
      methodCalls: [
        [
          "EmailSubmission/set",
          {
            accountId: name,
            create: {
              submission: {
                emailId: stored.emailId,
                identityId,
                "urn:cubby:ext:linkLargeAttachments": true,
              },
            },
          },
          "submit",
        ],
      ],
      using: [
        "urn:ietf:params:jmap:core",
        "urn:ietf:params:jmap:mail",
        "urn:ietf:params:jmap:submission",
        "urn:cubby:ext",
      ],
    })) as JmapAnswer;
    const submissionResult = submitted.methodResponses[0]?.[1];
    expect(submissionResult).toMatchObject({
      created: { submission: { id: expect.any(String) } },
      notCreated: null,
    });
    await runInDurableObject(stub, () => {
      // Drain waitUntil.
    });
    const shares = await runInDurableObject(stub, (_object, state) =>
      state.storage.sql
        .exec<{
          expiresAt: number;
          id: string;
          token: string;
        }>("SELECT id, expiresAt, token FROM shares")
        .toArray()
    );
    expect(shares).toHaveLength(1);
    expect(put).toEqual([
      {
        accountId: name,
        expiresAt: shares[0]?.expiresAt,
        shareId: shares[0]?.id,
        token: shares[0]?.token,
      },
    ]);
  });

  test("Share expiry retains Directory and object cleanup", async () => {
    const name = "account-share-cleanup";
    const deleted: string[] = [];
    const objects: string[] = [];
    const { rpc, stub } = await instance(name);
    const recordingBucket = (copy: string) =>
      ({
        delete: (key: string) => {
          objects.push(`${copy}:${key}`);
          return Promise.resolve();
        },
        get: () => Promise.resolve(null),
      }) as unknown as R2Bucket;
    await rpc.applySettings(ctx, settings);
    await runInDurableObject(stub, (object: Account, state) => {
      const wrapped = object as unknown as { env: Env };
      wrapped.env = {
        ...wrapped.env,
        DIRECTORY: {
          get: () =>
            ({
              deleteShareToken: (_ctx, token) => {
                deleted.push(token);
                return Promise.resolve();
              },
              putShareToken: () => Promise.resolve(),
              putShareTokens: () => Promise.resolve(),
              updateUsage: () => Promise.resolve(),
            }) satisfies Partial<DirectoryRpc>,
          idFromName: () => ({}),
        } as unknown as DurableObjectNamespace,
        MAIL: recordingBucket("primary"),
        MAIL_REPLICA: recordingBucket("replica"),
      };
      state.storage.sql.exec(
        "INSERT INTO shares(id, blobHash, token, name, type, size, expiresAt, createdAt, createdChange, updatedChange) VALUES ('expired', 'babc', 'token-expired', 'f.txt', 'text/plain', 1, 0, 0, 1, 1)"
      );
      state.storage.sql.exec(
        "UPDATE meta SET value = 1 WHERE key = 'used_bytes'"
      );
      state.storage.sql.exec(
        "UPDATE jobs SET dueAt = 0 WHERE kind = 'share expiry'"
      );
    });
    await runInDurableObject(stub, async (object: Account, state) => {
      await object.alarm();
      expect(
        state.storage.sql
          .exec("SELECT 1 FROM shares WHERE id = 'expired'")
          .toArray()
      ).toEqual([]);
    });
    expect(deleted).toEqual(["token-expired", "token-expired"]);
    expect(objects).toEqual([
      `primary:acct/${name}/share/token-expired`,
      `replica:acct/${name}/share/token-expired`,
    ]);
  });

  test("deleteAll calls no other Worker: no Directory post, no recovery check", async () => {
    // The Directory's job run waits on deleteAll; a call back into it would lend the run that
    // call's subrequest depth, and staging's erasures nested until Cloudflare refused (10034).
    const name = "account-erase-quiet";
    const calls: string[] = [];
    const { rpc, stub } = await instance(name);
    await rpc.applySettings(ctx, settings);
    await runInDurableObject(stub, (_object, state) => {
      state.storage.sql.exec(
        "INSERT INTO shares(id, blobHash, token, name, type, size, expiresAt, createdAt, createdChange, updatedChange) VALUES ('live', 'babc', 'token-live', 'f.txt', 'text/plain', 1, ?, 0, 1, 1)",
        Date.now() + 86_400_000
      );
      state.storage.sql.exec(
        "UPDATE meta SET value = 1 WHERE key = 'used_bytes'"
      );
    });
    // A fresh instance has not looked for a pending recovery yet, as on the Directory's call.
    await evictDurableObject(stub);
    const recording = (binding: string) =>
      new Proxy(
        {},
        {
          get: (_target, method) =>
            typeof method === "string" && method !== "then"
              ? () => {
                  calls.push(`${binding}.${method}`);
                  return Promise.resolve(null);
                }
              : undefined,
        }
      );
    await runInDurableObject(stub, async (object: Account) => {
      const wrapped = object as unknown as { env: Env };
      wrapped.env = {
        ...wrapped.env,
        DIRECTORY: {
          get: () => recording("DIRECTORY"),
          idFromName: () => ({}),
        } as unknown as DurableObjectNamespace,
        INTERNAL_MARKER: marker,
        MAIL: recording("MAIL") as R2Bucket,
        MAIL_REPLICA: recording("MAIL_REPLICA") as R2Bucket,
      };
      await object.deleteAll(ctx);
    });
    await runInDurableObject(stub, () => {
      // Drain waitUntil.
    });
    expect(calls).toEqual([]);
  });

  test("a Directory loop's call posts its changes from the alarm", async () => {
    // The Directory calls Account after Account in one run (its outbox, its jobs). A post back into
    // it, or to a hub that asks it for the User's roles, while the run waits would lend the run that
    // post's subrequest depth, deeper with every Account.
    const { calls, stub } = await recordingPosts("account-deferred-posts");
    const alarms = await withAlarmsRecorded(stub, async (object) => {
      await deferredUpload(object, "u1");
      await deferredUpload(object, "u2");
    });
    expect(calls).toEqual([]);
    expect(alarms.length).toBeGreaterThan(0);
    expect(Math.max(...alarms)).toBeLessThanOrEqual(Date.now());
    await runInDurableObject(stub, async (object: Account) => {
      await object.alarm();
    });
    await runInDurableObject(stub, () => {
      // Drain waitUntil.
    });
    // Once, for both calls.
    expect(calls.toSorted()).toEqual([
      "DIRECTORY.updateUsage",
      "PUSH_HUB.stateChange",
    ]);
  });

  test("a move's hold posts what Directory loop calls left before it", async () => {
    // The hold promises the pushes of the operations before it, and its alarm runs no job.
    const { calls, rpc, stub } = await recordingPosts("account-deferred-hold");
    await withAlarmsRecorded(stub, (object) => deferredUpload(object, "u1"));
    expect(calls).toEqual([]);
    expect(await rpc.move(ctx, { step: "hold", to: 1 })).toMatchObject({
      state: "held",
    });
    expect(calls.toSorted()).toEqual([
      "DIRECTORY.updateUsage",
      "PUSH_HUB.stateChange",
    ]);
  });

  test("a quota crossing while posts are owed is counted once", async () => {
    // The alarm's post compares against the owed snapshot, from before the delivery that crossed.
    const { stub } = await recordingPosts("account-deferred-quota");
    const points: AnalyticsEngineDataPoint[] = [];
    await withAlarmsRecorded(stub, async (object) => {
      const wrapped = object as unknown as { env: Env };
      wrapped.env = {
        ...wrapped.env,
        METRICS: {
          writeDataPoint: (point) => {
            points.push(point ?? {});
          },
        },
      };
      await deferredUpload(object, "u1");
      await object.deliver(ctx, { ...record(), size: 10_500_000 }, envelope);
    });
    await runInDurableObject(stub, async (object: Account) => {
      await object.alarm();
    });
    await runInDurableObject(stub, () => {
      // Drain waitUntil.
    });
    expect(
      points
        .filter((point) => point.indexes?.[0] === "quotaCrossings")
        .map((point) => point.blobs?.[2])
    ).toEqual(["soft", "hard"]);
  });

  test.each([
    ["", false],
    [", after a restart", true],
  ])(
    "a restore's activation announces its states from a job%s",
    async (_label, restart) => {
      // The Directory's job run activates restore after restore; a hub post meanwhile would lend the
      // run its depth, as a Directory loop call's posts would. The job outlives the instance.
      const name = `account-restore-announce${restart ? "-restart" : ""}`;
      await recordingPosts(name);
      const stub = bindings.ACCOUNT.get(
        bindings.ACCOUNT.idFromName(name)
      ) as DurableObjectStub<Account>;
      await runInDurableObject(stub, (_object, state) => {
        putMeta(
          durableObjectDb(state.storage),
          "do_move_import",
          JSON.stringify({ restore: {}, source: name, state: "copied", to: 0 })
        );
      });
      await evictDurableObject(stub);
      const calls: string[] = [];
      const hub = {
        stateChange: () => {
          calls.push("PUSH_HUB.stateChange");
          return Promise.resolve();
        },
      };
      await instance(name, hub);
      const announces = () =>
        runInDurableObject(
          stub,
          (_object, state) =>
            state.storage.sql
              .exec<{ n: number }>(
                "SELECT count(*) AS n FROM jobs WHERE kind = 'announce states' AND dueAt <= ?",
                Date.now()
              )
              .one().n
        );
      await withAlarmsRecorded(stub, async (object) => {
        expect(
          await object.move(directoryLoop, { step: "activate", to: 0 })
        ).toEqual({ state: "active" });
      });
      expect(calls).toEqual([]);
      expect(await announces()).toBe(1);
      if (restart) {
        await evictDurableObject(stub);
        await instance(name, hub);
      }
      await runInDurableObject(stub, async (object: Account) => {
        await object.alarm();
      });
      await runInDurableObject(stub, () => {
        // Drain waitUntil.
      });
      expect(calls).toEqual(["PUSH_HUB.stateChange"]);
      expect(await announces()).toBe(0);
    }
  );

  test("a Directory loop's read owes nothing and sets no alarm", async () => {
    // The post-deploy sweep pings every Account; a ping must not cost each one an alarm run.
    const { stub } = await recordingPosts("account-deferred-read");
    const alarms = await withAlarmsRecorded(stub, (object) =>
      object.ping(directoryLoop)
    );
    expect(alarms).toEqual([]);
  });

  test("claimShareDownload holds maxDownloads under concurrency and refuses expired Shares", async () => {
    const { rpc, stub } = await instance("account-share-claim");
    await rpc.applySettings(ctx, settings);
    await runInDurableObject(stub, (_object, state) => {
      state.storage.sql.exec(
        "INSERT INTO shares(id, blobHash, token, name, type, size, expiresAt, maxDownloads, createdAt, createdChange, updatedChange) VALUES ('limited', 'babc', 'tok-limited', 'f.txt', 'text/plain', 7, ?, 2, ?, 1, 1)",
        Date.now() + 86_400_000,
        Date.now()
      );
      state.storage.sql.exec(
        "INSERT INTO shares(id, blobHash, token, name, type, size, expiresAt, createdAt, createdChange, updatedChange) VALUES ('old', 'babc', 'tok-old', 'f.txt', 'text/plain', 7, ?, ?, 1, 1)",
        Date.now() - 1,
        Date.now() - 2
      );
    });
    const publicCtx = internalContext(marker, "share-request");
    const claims = await Promise.all(
      [1, 2, 3].map(() => rpc.claimShareDownload(publicCtx, "limited"))
    );
    expect(claims.filter((claim) => claim?.ok)).toHaveLength(2);
    expect(claims).toContainEqual({ ok: false, reason: "exhausted" });
    expect(claims[0]).toMatchObject({
      downloadCount: 1,
      name: "f.txt",
      ok: true,
      size: 7,
      token: "tok-limited",
    });
    expect(await rpc.claimShareDownload(publicCtx, "old")).toEqual({
      ok: false,
      reason: "expired",
    });
    expect(await rpc.claimShareDownload(publicCtx, "missing")).toEqual({
      ok: false,
      reason: "notFound",
    });
  });

  test("the backup job streams a multipart CBY1 object to R2 in workerd", async () => {
    const name = "account-backup";
    const { rpc, stub } = await instance(name);
    await rpc.applySettings(ctx, settings);
    await rpc.deliver(ctx, record(), envelope);
    await runInDurableObject(stub, async (object: Account, state) => {
      (object as unknown as { env: Env }).env.BACKUP_KEY = btoa(
        String.fromCodePoint(...Array.from({ length: 32 }, (_, i) => i))
      );
      state.storage.sql.exec("UPDATE jobs SET dueAt = 0 WHERE kind = 'backup'");
      await object.alarm();
      expect(
        state.storage.sql
          .exec<{ payloadJson: string }>(
            "SELECT payloadJson FROM jobs WHERE kind = 'backup'"
          )
          .one().payloadJson
      ).toBe("{}");
    });
    const listed = await bindings.MAIL.list({ prefix: `acct/${name}/backup/` });
    expect(listed.objects).toHaveLength(1);
    const object = await bindings.MAIL.get(listed.objects[0]?.key ?? "");
    const bytes = new Uint8Array(
      (await object?.arrayBuffer()) ?? new ArrayBuffer(0)
    );
    expect(new TextDecoder().decode(bytes.subarray(0, 4))).toBe("CBY1");
    expect(object?.customMetadata).toMatchObject({ encryption: "CBY1" });
  });

  test("Email/copy and Blob/copy read another Account DO through readForCopy", async () => {
    const raw =
      "From: sender@example.net\r\nTo: owner@example.org\r\nSubject: copy me\r\nMessage-ID: <copy@example.net>\r\nDate: Tue, 13 Oct 2026 12:00:00 +0000\r\n\r\nbody";
    const bytes = new TextEncoder().encode(raw);
    const source = await instance("copy-source");
    const target = await instance("copy-target");
    await source.rpc.applySettings(ctx, settings);
    await target.rpc.applySettings(ctx, settings);
    const parsed = parseDelivery(
      bytes,
      { from: envelope.mailFrom, to: envelope.rcptTo },
      "copysourcehash",
      new Date().toISOString()
    );
    await bindings.MAIL.put("acct/copy-source/copysourcehash", bytes);
    await bindings.MAIL.put("acct/copy-source/up/blob1", "upload bytes");
    const stored = await source.rpc.deliver(ctx, parsed, envelope);
    if (stored.outcome !== "stored") {
      throw new Error("expected a stored Email");
    }
    const inbox = await runInDurableObject(target.stub, (_object, state) =>
      String(
        state.storage.sql
          .exec<{ id: number }>("SELECT id FROM mailboxes WHERE role = 'inbox'")
          .one().id
      )
    );
    const copyCtx = {
      ...ctx,
      role: "member" as const,
      roles: {
        "copy-source": "reader" as const,
        "copy-target": "member" as const,
      },
    };
    const response = (await target.rpc.jmap(copyCtx, {
      methodCalls: [
        [
          "Email/copy",
          {
            accountId: "copy-target",
            create: {
              one: { id: stored.emailId, mailboxIds: { [inbox]: true } },
            },
            fromAccountId: "copy-source",
          },
          "e",
        ],
        [
          "Blob/copy",
          {
            accountId: "copy-target",
            blobIds: ["ublob1"],
            fromAccountId: "copy-source",
          },
          "b",
        ],
      ],
      using: [
        "urn:ietf:params:jmap:core",
        "urn:ietf:params:jmap:mail",
        "urn:ietf:params:jmap:blob",
      ],
    })) as { methodResponses: [string, Record<string, unknown>, string][] };
    const [email, blob] = response.methodResponses;
    expect(email?.[0]).toBe("Email/copy");
    expect(Object.keys(email?.[1].created as object)).toEqual(["one"]);
    expect(blob?.[0]).toBe("Blob/copy");
    expect(Object.keys(blob?.[1].copied as object)).toEqual(["ublob1"]);

    // Without a Role on the source, the source is not found.
    const denied = (await target.rpc.jmap(
      { ...copyCtx, roles: { "copy-target": "member" } },
      {
        methodCalls: [
          [
            "Blob/copy",
            {
              accountId: "copy-target",
              blobIds: ["ublob1"],
              fromAccountId: "copy-source",
            },
            "b",
          ],
        ],
        using: ["urn:ietf:params:jmap:core", "urn:ietf:params:jmap:blob"],
      }
    )) as { methodResponses: [string, Record<string, unknown>, string][] };
    expect(denied.methodResponses[0]?.[1]).toMatchObject({
      type: "fromAccountNotFound",
    });
  });

  test.each([
    ["reading", "readForCopy", TOTAL_DEADLINE_MS],
    ["destroying", "destroyForCopy", WRITE_DEADLINE_MS],
  ] as const)(
    "Email/copy from a source that stalls %s frees the target's queue at the call's deadline",
    async (_case, method, ms) => {
      const sourceName = `stall-${method}-source`;
      const targetName = `stall-${method}-target`;
      const source = await instance(sourceName);
      const target = await instance(targetName);
      await source.rpc.applySettings(ctx, settings);
      await target.rpc.applySettings(ctx, settings);
      const emailId = await storeMessage(source.rpc, sourceName, "stalled");
      const inbox = await inboxOf(target.stub);
      const stalls = { count: 0 };
      // The target's calls of `method` on the source never settle; the rest reach it.
      await runInDurableObject(target.stub, (object: Account) => {
        const wrapped = object as unknown as { env: Env };
        const accounts = wrapped.env.ACCOUNT;
        wrapped.env = {
          ...wrapped.env,
          ACCOUNT: {
            get: (
              id: DurableObjectId,
              options?: DurableObjectNamespaceGetDurableObjectOptions
            ) =>
              new Proxy(accounts.get(id, options), {
                get: (stub, property) => {
                  if (property === method) {
                    return () => {
                      stalls.count += 1;
                      // oxlint-disable-next-line promise/avoid-new -- a call that never settles
                      return new Promise(() => {});
                    };
                  }
                  // An RPC method cannot be bound; it is called on the stub.
                  const methods = stub as unknown as Record<
                    string | symbol,
                    (...given: unknown[]) => unknown
                  >;
                  return (...args: unknown[]) => methods[property]?.(...args);
                },
              }),
            idFromName: (name: string) => accounts.idFromName(name),
          } as unknown as Env["ACCOUNT"],
        };
        vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      });
      try {
        const copying = target.rpc.jmap(
          {
            ...ctx,
            role: "member",
            roles: { [sourceName]: "member", [targetName]: "member" },
          },
          copyRequest(targetName, sourceName, [emailId], inbox)
        ) as Promise<JmapAnswer>;
        await vi.waitFor(() => {
          expect(stalls.count).toBe(1);
        }, IO_WAIT);
        let answered = false;
        const behind = (
          target.rpc.jmap(
            ctx,
            mailRequest(targetName, "Mailbox/get", { ids: [] })
          ) as Promise<JmapAnswer>
        ).finally(() => {
          answered = true;
        });
        await runInDurableObject(target.stub, () => null);
        // Queued behind the copy, which waits on the source.
        expect(answered).toBe(false);
        await runInDurableObject(target.stub, async () => {
          await vi.advanceTimersByTimeAsync(ms);
        });
        const mailboxes = await behind;
        expect(mailboxes.methodResponses[0]?.[0]).toBe("Mailbox/get");
        const { methodResponses } = await copying;
        if (method === "readForCopy") {
          expect(methodResponses).toEqual([
            [
              "error",
              {
                description: "the source Account did not answer in time",
                type: "serverUnavailable",
              },
              "copy",
            ],
          ]);
        } else {
          // The copy stands; whether the source destroyed the original is unknown.
          expect(methodResponses[0]?.[0]).toBe("Email/copy");
          expect(methodResponses[1]).toMatchObject([
            "Email/set",
            { notDestroyed: { [emailId]: { type: "serverFail" } } },
            "copy",
          ]);
        }
      } finally {
        await runInDurableObject(target.stub, () => {
          vi.useRealTimers();
        });
      }
    }
  );

  test("ContactCard/copy reads another Account DO and has it destroy the originals", async () => {
    const source = await instance("card-source");
    const target = await instance("card-target");
    await source.rpc.applySettings(ctx, settings);
    await target.rpc.applySettings(ctx, settings);
    const original = await runInDurableObject(source.stub, (_object, state) => {
      const store = new AccountStore(durableObjectDb(state.storage));
      return store
        .createCard({
          addressBookIds: [String(store.listAddressBooks()[0]?.id)],
          card: { name: { full: "Ann" }, uid: "urn:uuid:copied" },
        })
        .unwrap().id;
    });
    const copy = (role: "reader" | "member") =>
      target.rpc.jmap(
        {
          ...ctx,
          role: "member",
          roles: { "card-source": role, "card-target": "member" },
        },
        {
          methodCalls: [
            [
              "ContactCard/copy",
              {
                accountId: "card-target",
                create: { c: { id: original } },
                fromAccountId: "card-source",
                onSuccessDestroyOriginal: true,
              },
              "c",
            ],
          ],
          using: ["urn:ietf:params:jmap:core", "urn:ietf:params:jmap:contacts"],
        }
      ) as Promise<{ methodResponses: [string, Record<string, unknown>][] }>;
    // A reader on the source cannot move a card, so nothing is copied.
    const refused = await copy("reader");
    expect(refused.methodResponses[0]).toMatchObject([
      "error",
      { type: "accountReadOnly" },
      "c",
    ]);
    const moved = await copy("member");
    const [made, destroyed] = moved.methodResponses;
    expect(made?.[1].created).toMatchObject({ c: { id: expect.any(String) } });
    expect(destroyed?.[0]).toBe("ContactCard/set");
    expect(destroyed?.[1].destroyed).toEqual([original]);
    const left = await runInDurableObject(source.stub, (_object, state) =>
      new AccountStore(durableObjectDb(state.storage)).listCardIds()
    );
    expect(left).toEqual([]);
  });

  test("a copy's source destroys by the caller's Role there, whatever their Role in the target", async () => {
    const source = await instance("role-source");
    await source.rpc.applySettings(ctx, settings);
    const { cardId, eventId } = await runInDurableObject(
      source.stub,
      (_object, state) => {
        const store = new AccountStore(durableObjectDb(state.storage));
        return {
          cardId: store
            .createCard({
              addressBookIds: [String(store.listAddressBooks()[0]?.id)],
              card: { name: { full: "Kept" }, uid: "urn:uuid:kept" },
            })
            .unwrap().id,
          // Refused by Role before any lookup, so the id need not exist.
          eventId: "event-1",
        };
      }
    );
    // The context a target Account forwards: an admin there, a reader here.
    const forwarded = {
      ...ctx,
      role: "admin" as const,
      roles: {
        "role-source": "reader" as const,
        "role-target": "admin" as const,
      },
    };
    expect(
      await source.rpc.destroyCardsForCopy(forwarded, { cardIds: [cardId] })
    ).toMatchObject([
      "ContactCard/set",
      { destroyed: null, notDestroyed: { [cardId]: { type: "forbidden" } } },
    ]);
    expect(
      await source.rpc.destroyEventsForCopy(forwarded, { eventIds: [eventId] })
    ).toMatchObject([
      "CalendarEvent/set",
      { destroyed: null, notDestroyed: { [eventId]: { type: "forbidden" } } },
    ]);
    expect(
      await source.rpc.destroyForCopy(forwarded, { emailIds: ["e1"] })
    ).toMatchObject([
      "Email/set",
      { destroyed: null, notDestroyed: { e1: { type: "forbidden" } } },
    ]);
    const left = await runInDurableObject(source.stub, (_object, state) =>
      new AccountStore(durableObjectDb(state.storage)).listCardIds()
    );
    expect(left).toEqual([cardId]);
  });

  test("Email/copy onSuccessDestroyOriginal destroys the originals in the source Account DO", async () => {
    const posted: string[] = [];
    const hub: Partial<PushHubRpc> = {
      stateChange: (_ctx, change) => {
        posted.push(...Object.keys(change.changed));
        return Promise.resolve();
      },
    };
    const source = await instance("move-source", hub);
    const target = await instance("move-target");
    await source.rpc.applySettings(ctx, settings);
    await target.rpc.applySettings(ctx, settings);
    await source.rpc.registerHub(ctx, "user");
    const first = await storeMessage(source.rpc, "move-source", "move-1");
    const second = await storeMessage(source.rpc, "move-source", "move-2");
    const kept = await storeMessage(source.rpc, "move-source", "move-3");
    const inbox = await inboxOf(target.stub);
    const moveCtx = (role: "reader" | "member") => ({
      ...ctx,
      role: "member" as const,
      roles: { "move-source": role, "move-target": "member" as const },
    });
    const move = (role: "reader" | "member", ids: string[]) =>
      target.rpc.jmap(
        moveCtx(role),
        copyRequest("move-target", "move-source", ids, inbox)
      ) as Promise<{
        methodResponses: [string, Record<string, unknown>, string][];
      }>;

    // A reader on the source cannot move: nothing is copied, as on the same-DO path.
    const refused = await move("reader", [kept]);
    expect(
      refused.methodResponses.map(([name, args]) => [name, args.type])
    ).toEqual([["error", "accountReadOnly"]]);
    // The source still checks the Role itself.
    const forbidden = await source.rpc.destroyForCopy(moveCtx("reader"), {
      emailIds: [kept],
    });
    expect(forbidden).toMatchObject([
      "Email/set",
      { destroyed: null, notDestroyed: { [kept]: { type: "forbidden" } } },
    ]);

    posted.length = 0;
    const moved = await move("member", [first, second]);
    const [[copyName, copy] = [], [setName, set, setCallId] = []] =
      moved.methodResponses;
    expect(copyName).toBe("Email/copy");
    expect(Object.keys(copy?.created as object)).toEqual(["m0", "m1"]);
    expect([setName, setCallId]).toEqual(["Email/set", "copy"]);
    expect(set).toMatchObject({
      accountId: "move-source",
      destroyed: [first, second],
      notDestroyed: null,
    });
    const left = (await source.rpc.jmap(
      { ...ctx, role: "member" },
      mailRequest("move-source", "Email/get", { ids: [first, second] })
    )) as { methodResponses: [string, Record<string, unknown>, string][] };
    expect(left.methodResponses[0]?.[1].notFound).toEqual([first, second]);
    // The destroy ran the usual post-operation effects: the StateChange reached the hub.
    await vi.waitFor(() => expect(posted).toContain("Email"), IO_WAIT);

    // An original already gone when the source is asked is notFound, not an error.
    const again = await source.rpc.destroyForCopy(moveCtx("member"), {
      emailIds: [first],
    });
    expect(again).toMatchObject([
      "Email/set",
      { destroyed: null, notDestroyed: { [first]: { type: "notFound" } } },
    ]);
  });

  test("a destroy for a copy waits for the source's operation in flight", async () => {
    const name = "atom-source";
    const source = await instance(name);
    await source.rpc.applySettings(ctx, settings);
    const victim = await storeMessage(source.rpc, name, "atom-victim");
    const inbox = await inboxOf(source.stub);
    const memberCtx = {
      ...ctx,
      role: "member" as const,
      roles: { [name]: "member" as const },
    };
    await bindings.MAIL.put(`acct/${name}/up/gated`, "attachment");
    await source.rpc.recordUpload(ctx, {
      blobId: "ugated",
      sha256: "gated",
      size: 10,
    });
    const gate = await gateRead(source.stub, `acct/${name}/up/gated`);
    // An Email/set whose create reads its attachment from R2, parked on that read.
    const set = source.rpc.jmap(memberCtx, {
      methodCalls: [
        [
          "Email/set",
          {
            accountId: name,
            create: {
              draft: {
                attachments: [
                  { blobId: "ugated", name: "a.txt", type: "text/plain" },
                ],
                bodyValues: { text: { value: "body" } },
                mailboxIds: { [inbox]: true },
                subject: "parked",
                textBody: [{ partId: "text" }],
              },
            },
          },
          "set",
        ],
      ],
      using: ["urn:ietf:params:jmap:core", "urn:ietf:params:jmap:mail"],
    }) as Promise<{
      methodResponses: [string, Record<string, unknown>, string][];
    }>;
    await gate.reached;
    const destroy = source.rpc.destroyForCopy(memberCtx, {
      emailIds: [victim],
    });
    // Sent after the destroy on the same stub, so it reaches the Account after it; it reads outside
    // the queue, so it shows the destroy has not run.
    const during = await source.rpc.readForCopy(memberCtx, {
      emailIds: [victim],
    });
    expect(during.ok && during.emails[victim]).toMatchObject({
      blobHash: expect.any(String),
    });
    gate.release();
    const [setResponse, destroyed] = await Promise.all([set, destroy]);
    const [[, setArgs] = []] = setResponse.methodResponses;
    expect(Object.keys(setArgs?.created as object)).toEqual(["draft"]);
    expect(setArgs?.newState).not.toBe(setArgs?.oldState);
    // The destroy ran after the Email/set, from the state that call ended in.
    expect(destroyed).toEqual([
      "Email/set",
      expect.objectContaining({
        destroyed: [victim],
        oldState: setArgs?.newState,
      }),
    ]);
  });

  test("two Accounts moving mail to each other while both operations are in flight both complete", async () => {
    const left = await instance("swap-left");
    const right = await instance("swap-right");
    await left.rpc.applySettings(ctx, settings);
    await right.rpc.applySettings(ctx, settings);
    const fromLeft = await storeMessage(left.rpc, "swap-left", "swap-l");
    const fromRight = await storeMessage(right.rpc, "swap-right", "swap-r");
    const swapCtx = {
      ...ctx,
      role: "member" as const,
      roles: {
        "swap-left": "member" as const,
        "swap-right": "member" as const,
      },
    };
    const rightInbox = await inboxOf(right.stub);
    const leftInbox = await inboxOf(left.stub);
    // Each copy reads the other Account's bytes from R2; parking both there puts both operations in
    // flight before either asks the other to destroy its original.
    const leftGate = await gateRead(left.stub, "acct/swap-right/hashswapr");
    const rightGate = await gateRead(right.stub, "acct/swap-left/hashswapl");
    const moves = Promise.all([
      right.rpc.jmap(
        swapCtx,
        copyRequest("swap-right", "swap-left", [fromLeft], rightInbox)
      ),
      left.rpc.jmap(
        swapCtx,
        copyRequest("swap-left", "swap-right", [fromRight], leftInbox)
      ),
    ]) as Promise<
      { methodResponses: [string, Record<string, unknown>, string][] }[]
    >;
    await Promise.all([leftGate.reached, rightGate.reached]);
    leftGate.release();
    rightGate.release();
    let timer: ReturnType<typeof setTimeout> | undefined;
    // oxlint-disable-next-line promise/avoid-new -- a deadlock would never settle on its own
    const deadlock = new Promise<never>((_resolve, reject) => {
      // Fires with its own message well before the test's 30 s timeout, and far past what the moves
      // take on a loaded machine.
      timer = setTimeout(() => reject(new Error("deadlock")), 15_000);
    });
    const [toRight, toLeft] = await Promise.race([moves, deadlock]);
    clearTimeout(timer);
    expect(toRight?.methodResponses[1]?.[1].destroyed).toEqual([fromLeft]);
    expect(toLeft?.methodResponses[1]?.[1].destroyed).toEqual([fromRight]);
  });

  test("answers other requests while an import reads its Uploads, and retains a write no Email kept", async () => {
    const name = "account-import-prepared";
    const { rpc, stub } = await instance(name);
    await rpc.applySettings(ctx, settings);
    const upload = async (id: string, text: string) => {
      const bytes = new TextEncoder().encode(text);
      const sha256 = base32(
        new Uint8Array(await crypto.subtle.digest("SHA-256", bytes))
      );
      await bindings.MAIL.put(`acct/${name}/up/${id}`, bytes);
      await rpc.recordUpload(ctx, {
        blobId: `u${id}`,
        sha256,
        size: bytes.length,
      });
      return sha256;
    };
    const kept = await upload("kept", plainMessage("kept"));
    const refused = await upload("refused", plainMessage("refused"));
    const inbox = await inboxOf(stub);
    const made = (await rpc.jmap(
      ctx,
      mailRequest(name, "Mailbox/set", { create: { t: { name: "Target" } } })
    )) as { methodResponses: [string, Record<string, unknown>, string][] };
    const created = made.methodResponses[0]?.[1].created as
      | Record<string, { id: string }>
      | undefined;
    const target = created?.t?.id ?? "";
    const gate = await gateRead(stub, `acct/${name}/up/refused`);
    const importing = rpc.jmap(
      ctx,
      mailRequest(name, "Email/import", {
        emails: {
          kept: { blobId: "ukept", mailboxIds: { [inbox]: true } },
          refused: { blobId: "urefused", mailboxIds: { [target]: true } },
        },
      })
    ) as Promise<{
      methodResponses: [string, Record<string, unknown>, string][];
    }>;
    await gate.reached;
    // The import is still reading: the Account is free, and the Mailbox goes before its commit.
    const destroyed = (await rpc.jmap(
      ctx,
      mailRequest(name, "Mailbox/set", { destroy: [target] })
    )) as { methodResponses: [string, Record<string, unknown>, string][] };
    expect(destroyed.methodResponses[0]?.[1].destroyed).toEqual([target]);
    gate.release();
    const response = await importing;
    const imported = response.methodResponses[0]?.[1];
    expect(Object.keys(imported?.created as object)).toEqual(["kept"]);
    expect(imported?.notCreated).toEqual({
      refused: expect.objectContaining({ properties: ["mailboxIds"] }),
    });
    expect(await bindings.MAIL.head(`acct/${name}/${kept}`)).not.toBeNull();
    expect(await bindings.MAIL.head(`acct/${name}/${refused}`)).not.toBeNull();
    await runInDurableObject(stub, (_object, state) => {
      const rows = state.storage.sql
        .exec<{ hash: string; refcount: number; deleteAfter: number | null }>(
          "SELECT hash, refcount, deleteAfter FROM blobs ORDER BY refcount"
        )
        .toArray();
      expect(rows).toEqual([
        { deleteAfter: expect.any(Number), hash: refused, refcount: 0 },
        { deleteAfter: null, hash: kept, refcount: 1 },
      ]);
      expect(rows[0]?.deleteAfter).toBeGreaterThan(Date.now() + 50 * 60_000);
    });
  });

  test("answers an import into a full store as overQuota and retains its prepared write", async () => {
    const name = "account-import-full";
    const { rpc, stub } = await instance(name);
    await rpc.applySettings(ctx, settings);
    const upload = async (id: string) => {
      const bytes = new TextEncoder().encode(plainMessage(id));
      const sha256 = base32(
        new Uint8Array(await crypto.subtle.digest("SHA-256", bytes))
      );
      await bindings.MAIL.put(`acct/${name}/up/${id}`, bytes);
      await rpc.recordUpload(ctx, {
        blobId: `u${id}`,
        sha256,
        size: bytes.length,
      });
      return sha256;
    };
    const first = await upload("first");
    const second = await upload("second");
    const inbox = await inboxOf(stub);
    const points: AnalyticsEngineDataPoint[] = [];
    const full = (table: string) =>
      runInDurableObject(stub, (object: Account, state) => {
        const wrapped = object as unknown as { env: Env };
        wrapped.env = {
          ...wrapped.env,
          METRICS: {
            writeDataPoint: (point) => {
              points.push(point ?? {});
            },
          },
        };
        // The text workerd gives a write past the Durable Object's storage limit.
        state.storage.sql.exec(
          `CREATE TRIGGER full_${table} BEFORE INSERT ON ${table} BEGIN SELECT RAISE(ABORT, 'database or disk is full: SQLITE_FULL'); END`
        );
      });
    const importOne = (id: string) =>
      rpc.jmap(
        ctx,
        mailRequest(name, "Email/import", {
          emails: { e: { blobId: `u${id}`, mailboxIds: { [inbox]: true } } },
        })
      );
    const sqliteFull = () =>
      points.filter((point) => point.indexes?.[0] === "sqliteFull").length;
    vi.spyOn(console, "error").mockImplementation(() => {});
    await full("emails");
    // The commit fails on the full store; the object prepared for it gets a refcount-0 row.
    expect(await importOne("first")).toMatchObject({
      methodResponses: [["error", { type: "overQuota" }, "call"]],
    });
    expect(sqliteFull()).toBe(1);
    await runInDurableObject(stub, (_object, state) => {
      expect(
        state.storage.sql
          .exec("SELECT hash, refcount FROM blobs WHERE hash = ?", first)
          .toArray()
      ).toEqual([{ hash: first, refcount: 0 }]);
    });
    // When even that row cannot be written, it is counted and the answer still stands.
    await full("blobs");
    expect(await importOne("second")).toMatchObject({
      methodResponses: [["error", { type: "overQuota" }, "call"]],
    });
    expect(sqliteFull()).toBe(3);
    expect(await bindings.MAIL.head(`acct/${name}/${second}`)).not.toBeNull();
    // Neither held the Account's import lease past its answer.
    await runInDurableObject(stub, (_object, state) => {
      state.storage.sql.exec("DROP TRIGGER full_emails");
      state.storage.sql.exec("DROP TRIGGER full_blobs");
    });
    expect(
      createdBy(await importsAtOnce(rpc, name, "third", inbox))
    ).toMatchObject({ e: {} });
  });

  test("a preparation whose commits never run leaves an orphan the blob reconcile reports", async () => {
    const name = "account-import-crashed";
    const { rpc, stub } = await instance(name);
    await rpc.applySettings(ctx, settings);
    const bytes = new TextEncoder().encode(plainMessage("crashed"));
    const sha256 = base32(
      new Uint8Array(await crypto.subtle.digest("SHA-256", bytes))
    );
    await bindings.MAIL.put(`acct/${name}/up/crashed`, bytes);
    await rpc.recordUpload(ctx, {
      blobId: "ucrashed",
      sha256,
      size: bytes.length,
    });
    const inbox = await inboxOf(stub);
    await runInDurableObject(stub, async (_object, state) => {
      const db = durableObjectDb(state.storage);
      const store = new AccountStore(db);
      // What the Account does before queueing an import; a crash or redeploy here skips the commits
      // and the `retainUnheld` after them.
      const plan = planImports(
        mailRequest(name, "Email/import", {
          emails: { e: { blobId: "ucrashed", mailboxIds: { [inbox]: true } } },
        }),
        {
          accountId: name,
          blobs: blobAccess(bindings.MAIL, name),
          db,
          role: "admin",
          store,
        },
        { limits: DEFAULT_LIMITS, now: Date.now }
      );
      expect(plan).not.toBeNull();
      const prepared = plan ? await prepareImports(plan) : null;
      expect(prepared?.written).toEqual([{ hash: sha256, size: bytes.length }]);
      expect(await bindings.MAIL.head(`acct/${name}/${sha256}`)).not.toBeNull();
      expect(store.blobStatus(sha256)).toBeNull();
      // An object under an hour old is not judged; past that, it is reported, never deleted.
      const young = await reconcileSlice(
        db,
        bindings.MAIL,
        name,
        {},
        Date.now()
      );
      expect(young).toMatchObject({
        done: false,
        state: { orphans: { blob: 0 } },
      });
      const old = await reconcileSlice(
        db,
        bindings.MAIL,
        name,
        {},
        Date.now() + 2 * 60 * 60_000
      );
      expect(old.done).toBe(false);
      if (old.done) {
        throw new Error("the SQL tail must continue after the final R2 page");
      }
      const finished = await reconcileSlice(
        db,
        bindings.MAIL,
        name,
        old.state,
        Date.now() + 2 * 60 * 60_000
      );
      expect(finished).toEqual({
        done: true,
        report: {
          missing: { blob: 0, share: 0, upload: 0 },
          orphans: { blob: 1, share: 0, upload: 0 },
        },
      });
    });
  });

  test("streams an Upload over 16 MiB into its hash key in the preparation, checked by R2's sha256", async () => {
    const name = "account-import-streamed";
    const { rpc, stub } = await instance(name);
    await rpc.applySettings(ctx, {
      ...settings,
      maxSizeUpload: 100_000_000,
      quotaHardBytes: 200_000_000,
      quotaSoftBytes: 100_000_000,
    });
    const inbox = await inboxOf(stub);
    const head = `From: sender@example.net\r\nTo: owner@example.org\r\nSubject: large\r\nMessage-ID: <large@example.net>\r\nContent-Type: multipart/mixed; boundary="b"\r\n\r\n--b\r\nContent-Type: text/plain\r\n\r\nthe large one\r\n--b\r\nContent-Type: application/pdf\r\nContent-Transfer-Encoding: base64\r\n\r\n`;
    const text = `${head}${`${"JVBE".repeat(19)}\r\n`.repeat(300_000)}--b--\r\n`;
    const sha256 = await recordImportUpload(rpc, name, "large", text);
    const reads = await watchReads(stub, `acct/${name}/up/`);
    const answer = await importUpload(rpc, name, "large", inbox);
    const id = createdBy(answer).e?.id;
    expect(id).toBeDefined();
    // Read once, in the preparation; the commit read nothing.
    expect(reads).toEqual([`acct/${name}/up/large`]);
    const stored = await bindings.MAIL.head(`acct/${name}/${sha256}`);
    expect(stored?.size).toBe(text.length);
    expect(stored?.size).toBeGreaterThan(16 * 1024 * 1024);
    expect(stored?.checksums.sha256).toBeDefined();
    const got = (await rpc.jmap(
      ctx,
      mailRequest(name, "Email/get", {
        ids: [id],
        properties: ["size", "subject", "attachments"],
      })
    )) as JmapAnswer;
    expect(got.methodResponses[0]?.[1].list).toEqual([
      expect.objectContaining({ size: text.length, subject: "large" }),
    ]);
  });

  test("four overlapping imports behind a parked operation prepare one at a time and commit in order", async () => {
    const name = "account-import-admission";
    const { rpc, stub } = await instance(name);
    await rpc.applySettings(ctx, settings);
    const inbox = await inboxOf(stub);
    const ids = ["m1", "m2", "m3", "m4"];
    for (const id of ids) {
      // oxlint-disable-next-line no-await-in-loop -- recorded in order
      await recordImportUpload(rpc, name, id);
    }
    const reads = await watchReads(stub, `acct/${name}/up/m`);
    const { parked, release } = await parkQueue(rpc, stub, name, inbox);
    const imports = ids.map((id) => importUpload(rpc, name, id, inbox));
    // The first holds the lease: prepared, its commit waits for the queue. The others wait for the
    // lease and read nothing, so the Account holds one preparation.
    await vi.waitFor(() => {
      expect(reads).toEqual([`acct/${name}/up/m1`]);
    }, IO_WAIT);
    await scheduler.wait(50);
    expect(reads).toEqual([`acct/${name}/up/m1`]);
    release();
    await parked;
    const answers = await Promise.all(imports);
    // Each was prepared under the lease in turn and read once: no commit read it again.
    expect(reads).toEqual(ids.map((id) => `acct/${name}/up/${id}`));
    const created = answers.map((answer) => Number(createdBy(answer).e?.id));
    expect(created).toEqual(created.toSorted((x, y) => x - y));
    expect(new Set(created).size).toBe(4);
  });

  test("a move's hold is taken behind the operations queued before it and refuses the writes queued after it", async () => {
    const name = "account-hold-queue";
    const { rpc, stub } = await instance(name);
    await rpc.applySettings(ctx, settings);
    const inbox = await inboxOf(stub);
    const { parked, release } = await parkQueue(rpc, stub, name, inbox);
    let held = false;
    const hold = (async () => {
      const answer = await rpc.move(ctx, { step: "hold", to: 1 });
      held = true;
      return answer;
    })();
    // Passes the call's own check (no hold yet), then waits in the queue behind the hold.
    const write = (async () => {
      try {
        await rpc.jmap(
          ctx,
          mailRequest(name, "Mailbox/set", { create: { m: { name: "Late" } } })
        );
        return null;
      } catch (error) {
        return String(error);
      }
    })();
    await scheduler.wait(50);
    expect(held).toBe(false);
    release();
    expect(createdBy((await parked) as JmapAnswer)).toMatchObject({
      draft: { id: expect.any(String) },
    });
    expect(await hold).toMatchObject({ state: "held" });
    expect(await write).toContain("accountMoving");
    expect(await rpc.move(ctx, { step: "release", to: 1 })).toEqual({
      state: "released",
    });
  });

  test("a hold queued behind an operation that a release overtakes answers released, and the Account takes writes", async () => {
    const name = "account-hold-released";
    const { rpc, stub } = await instance(name);
    await rpc.applySettings(ctx, settings);
    const inbox = await inboxOf(stub);
    const { parked, release } = await parkQueue(rpc, stub, name, inbox);
    const hold = rpc.move(ctx, { step: "hold", to: 1 });
    await scheduler.wait(50);
    // The release is no queued operation: it lands while the hold still waits for its turn.
    expect(await rpc.move(ctx, { step: "release", to: 1 })).toEqual({
      state: "released",
    });
    release();
    await parked;
    expect(await hold).toEqual({ state: "released" });
    const late = await rpc.jmap(
      ctx,
      mailRequest(name, "Mailbox/set", { create: { m: { name: "Late" } } })
    );
    expect(createdBy(late as JmapAnswer)).toMatchObject({
      m: { id: expect.any(String) },
    });
  });

  test("an import that waits out the lease runs unprepared in the queue, and reads go on meanwhile", async () => {
    const name = "account-import-fallback";
    const { rpc, stub } = await instance(name);
    await rpc.applySettings(ctx, settings);
    const inbox = await inboxOf(stub);
    await recordImportUpload(rpc, name, "first");
    await recordImportUpload(rpc, name, "second");
    // Watching outside the gate, so a parked read counts as started.
    const gate = await gateRead(stub, `acct/${name}/up/first`);
    const reads = await watchReads(stub, `acct/${name}/up/`);
    const first = importUpload(rpc, name, "first", inbox);
    await gate.reached;
    // The Account's timers are faked in its own context, where the lease wait's timer fires.
    await runInDurableObject(stub, () => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    });
    try {
      const second = importUpload(rpc, name, "second", inbox);
      // A read answers while the first import prepares and the second waits for the lease.
      const mailboxes = (await rpc.jmap(
        ctx,
        mailRequest(name, "Mailbox/get", { ids: [inbox] })
      )) as JmapAnswer;
      expect(mailboxes.methodResponses[0]?.[1].list).toHaveLength(1);
      expect(reads).toEqual([`acct/${name}/up/first`]);
      await runInDurableObject(stub, async () => {
        await vi.advanceTimersByTimeAsync(LEASE_WAIT);
      });
      // Past the wait the second joins the queue unprepared and reads its Upload there, one message
      // at a time, while the first's preparation still holds the lease.
      expect(createdBy(await second)).toMatchObject({
        e: { id: expect.any(String) },
      });
      expect(reads).toEqual([
        `acct/${name}/up/first`,
        `acct/${name}/up/second`,
      ]);
    } finally {
      await runInDurableObject(stub, () => {
        vi.useRealTimers();
      });
    }
    gate.release();
    expect(createdBy(await first)).toMatchObject({
      e: { id: expect.any(String) },
    });
  });

  test("an import whose Upload read never settles gives up the lease at the preparation deadline", async () => {
    const name = "account-import-hung";
    const { rpc, stub } = await instance(name);
    await rpc.applySettings(ctx, settings);
    const inbox = await inboxOf(stub);
    await recordImportUpload(rpc, name, "hung");
    // The first read of the Upload never settles; the commit's own read does.
    await runInDurableObject(stub, (object: Account) => {
      const wrapped = object as unknown as { env: Env };
      const mail = wrapped.env.MAIL;
      let first = true;
      wrapped.env = {
        ...wrapped.env,
        MAIL: new Proxy(mail, {
          get: (bucket, property) => {
            const value: unknown = Reflect.get(bucket, property);
            if (property === "get") {
              return (key: string, options?: R2GetOptions) => {
                if (key === `acct/${name}/up/hung` && first) {
                  first = false;
                  // oxlint-disable-next-line promise/avoid-new -- an R2 read that never settles
                  return new Promise(() => {});
                }
                return bucket.get(key, options);
              };
            }
            return typeof value === "function" ? value.bind(bucket) : value;
          },
        }),
      };
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    });
    const reads = await watchReads(stub, `acct/${name}/up/hung`);
    try {
      const importing = importUpload(rpc, name, "hung", inbox);
      await vi.waitFor(() => {
        expect(reads).toHaveLength(1);
      }, IO_WAIT);
      await runInDurableObject(stub, async () => {
        await vi.advanceTimersByTimeAsync(PREPARE_DEADLINE);
      });
      // The commit read and stored it itself, and the lease is free for the next import.
      expect(createdBy(await importing)).toMatchObject({ e: {} });
      expect(reads).toHaveLength(2);
    } finally {
      await runInDurableObject(stub, () => {
        vi.useRealTimers();
      });
    }
    expect(
      createdBy(await importsAtOnce(rpc, name, "next", inbox))
    ).toMatchObject({ e: {} });
  });

  test("an Email/parse whose R2 head never settles answers serverUnavailable at the deadline and frees the queue", async () => {
    const name = "account-r2-head-stall";
    const { rpc, stub } = await instance(name);
    await rpc.applySettings(ctx, settings);
    await recordImportUpload(rpc, name, "parse");
    const stall = await stallR2(stub, "head", `acct/${name}/up/parse`);
    const parse = mailRequest(name, "Email/parse", { blobIds: ["uparse"] });
    const { behind, stalled } = await pastStall(rpc, stub, stall, name, {
      ...parse,
      methodCalls: [
        ...parse.methodCalls,
        ["Mailbox/get", { accountId: name, ids: [] }, "next"],
      ],
    });
    expect(stalled.methodResponses[0]).toEqual([
      "error",
      {
        description: expect.stringContaining("r2Stalled"),
        type: "serverUnavailable",
      },
      "call",
    ]);
    // The rest of the request, and the request queued behind it, ran.
    expect(stalled.methodResponses[1]?.[0]).toBe("Mailbox/get");
    expect(behind.methodResponses[0]?.[0]).toBe("Mailbox/get");
    // R2 answers again: the same call parses.
    stall.on = false;
    const parsed = (await rpc.jmap(ctx, parse)) as JmapAnswer;
    expect(Object.keys(parsed.methodResponses[0]?.[1].parsed ?? {})).toEqual([
      "uparse",
    ]);
  });

  test("a Blob/get whose R2 get never settles answers serverUnavailable at the deadline and frees the queue", async () => {
    const name = "account-r2-get-stall";
    const { rpc, stub } = await instance(name);
    await rpc.applySettings(ctx, settings);
    await recordImportUpload(rpc, name, "blob", "blob bytes");
    const stall = await stallR2(stub, "get", `acct/${name}/up/blob`);
    const blobGet = {
      methodCalls: [
        [
          "Blob/get",
          { accountId: name, ids: ["ublob"], properties: ["data:asText"] },
          "call",
        ],
      ],
      using: ["urn:ietf:params:jmap:core", "urn:ietf:params:jmap:blob"],
    };
    const { behind, stalled } = await pastStall(
      rpc,
      stub,
      stall,
      name,
      blobGet
    );
    expect(stalled.methodResponses[0]).toEqual([
      "error",
      {
        description: expect.stringContaining("r2Stalled"),
        type: "serverUnavailable",
      },
      "call",
    ]);
    expect(behind.methodResponses[0]?.[0]).toBe("Mailbox/get");
    stall.on = false;
    const read = (await rpc.jmap(ctx, blobGet)) as JmapAnswer;
    expect(read.methodResponses[0]?.[1].list).toEqual([
      { "data:asText": "blob bytes", id: "ublob" },
    ]);
  });

  test("a job whose R2 delete never settles fails at the deadline, backs off, and frees the queue", async () => {
    const name = "account-r2-job-stall";
    const { rpc, stub } = await instance(name);
    await rpc.applySettings(ctx, settings);
    await recordImportUpload(rpc, name, "expired");
    const stall = await stallR2(stub, "delete", `acct/${name}/up/expired`);
    const sql = <T extends Record<string, SqlStorageValue>>(query: string) =>
      runInDurableObject(stub, (_object, state) =>
        state.storage.sql.exec<T>(query).toArray()
      );
    const expiry = () =>
      sql<{ attempts: number; dueAt: number }>(
        "SELECT attempts, dueAt FROM jobs WHERE kind = 'upload expiry'"
      );
    const uploads = () => sql<{ blobId: string }>("SELECT blobId FROM uploads");
    const due = () =>
      sql("UPDATE jobs SET dueAt = 0 WHERE kind = 'upload expiry'");
    await sql("UPDATE uploads SET expiresAt = 0");
    await due();
    await runInDurableObject(stub, () => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    });
    try {
      const alarm = runInDurableObject(stub, (object: Account) =>
        object.alarm()
      );
      await vi.waitFor(() => {
        expect(stall.stalled).toBe(1);
      }, IO_WAIT);
      let answered = false;
      const behind = (
        rpc.jmap(
          ctx,
          mailRequest(name, "Mailbox/get", { ids: [] })
        ) as Promise<JmapAnswer>
      ).finally(() => {
        answered = true;
      });
      await runInDurableObject(stub, () => null);
      // Queued behind the job run until the delete's deadline.
      expect(answered).toBe(false);
      await runInDurableObject(stub, async () => {
        await vi.advanceTimersByTimeAsync(R2_CALL_TIMEOUT_MS);
      });
      await alarm;
      const next = await behind;
      expect(next.methodResponses[0]?.[0]).toBe("Mailbox/get");
    } finally {
      await runInDurableObject(stub, () => {
        vi.useRealTimers();
      });
    }
    // The job failed and backs off; the Upload it did not delete is still recorded.
    const [failed] = await expiry();
    expect(failed?.attempts).toBe(1);
    expect(failed?.dueAt ?? 0).toBeGreaterThan(Date.now());
    expect(await uploads()).toEqual([{ blobId: "uexpired" }]);
    // R2 answers again: the next run deletes it and the job completes.
    stall.on = false;
    await due();
    await runInDurableObject(stub, (object: Account) => object.alarm());
    const [done] = await expiry();
    expect(done?.attempts).toBe(0);
    expect(await uploads()).toEqual([]);
  });

  test("a blob delete that times out and lands after a redelivery is caught by the verify job, which restores the bytes", async () => {
    const name = "account-r2-late-delete";
    const { rpc, stub } = await instance(name);
    await rpc.applySettings(ctx, settings);
    const emailId = await storeMessage(rpc, name, "late");
    const key = `acct/${name}/hashlate`;
    const stored = await bindings.MAIL.get(key);
    const bytes = new Uint8Array((await stored?.arrayBuffer()) ?? []);
    // A replica holding its copy: the same bucket under a prefix of its own.
    const replica = {
      delete: (keys: string | string[]) =>
        bindings.MAIL.delete([keys].flat().map((asked) => `replica/${asked}`)),
      get: (asked: string) => bindings.MAIL.get(`replica/${asked}`),
      head: (asked: string) => bindings.MAIL.head(`replica/${asked}`),
      put: (asked: string, value: Uint8Array | ArrayBuffer) =>
        bindings.MAIL.put(`replica/${asked}`, value),
    } as unknown as R2Bucket;
    await replica.put(key, bytes);
    await runInDurableObject(stub, (object: Account) => {
      const wrapped = object as unknown as { env: Env };
      wrapped.env = { ...wrapped.env, MAIL_REPLICA: replica };
    });
    await rpc.jmap(ctx, mailRequest(name, "Email/set", { destroy: [emailId] }));
    const sql = (query: string, ...params: SqlStorageValue[]) =>
      runInDurableObject(stub, (_object, state) =>
        state.storage.sql.exec(query, ...params).toArray()
      );
    await sql("UPDATE blobs SET deleteAfter = 0 WHERE hash = 'hashlate'");
    await sql("UPDATE jobs SET dueAt = 0 WHERE kind = 'blob delete'");
    const stall = await stallR2(stub, "delete", key);
    await runInDurableObject(stub, () => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    });
    try {
      const alarm = runInDurableObject(stub, (object: Account) =>
        object.alarm()
      );
      await vi.waitFor(() => {
        expect(stall.stalled).toBe(1);
      }, IO_WAIT);
      await runInDurableObject(stub, async () => {
        await vi.advanceTimersByTimeAsync(R2_CALL_TIMEOUT_MS);
      });
      await alarm;
    } finally {
      await runInDurableObject(stub, () => {
        vi.useRealTimers();
      });
    }
    // The same bytes arrive again: the delivery asks for a repair, and the Worker puts them.
    const again = await rpc.deliver(
      ctx,
      parseDelivery(
        bytes,
        { from: envelope.mailFrom, to: envelope.rcptTo },
        "hashlate",
        new Date().toISOString()
      ),
      envelope
    );
    expect(again).toMatchObject({ outcome: "stored", repairBlob: true });
    await bindings.MAIL.put(key, bytes);
    // R2 applies the stalled delete only now, under the new Email.
    stall.on = false;
    await bindings.MAIL.delete(key);
    // The verify job, once due, puts the bytes back from the replica.
    expect(
      await sql(
        "UPDATE jobs SET dueAt = 0 WHERE kind = 'blob verify' RETURNING id"
      )
    ).toHaveLength(1);
    await runInDurableObject(stub, (object: Account) => object.alarm());
    const restored = await bindings.MAIL.get(key);
    expect(new Uint8Array((await restored?.arrayBuffer()) ?? [])).toEqual(
      bytes
    );
  });

  test("a blob delete streams the object into the replica, with its MD5, before deleting it", async () => {
    const name = "account-replica-copy";
    const { rpc, stub } = await instance(name);
    await rpc.applySettings(ctx, settings);
    const emailId = await storeMessage(rpc, name, "copied");
    const key = `acct/${name}/hashcopied`;
    const stored = await bindings.MAIL.get(key);
    const bytes = new Uint8Array((await stored?.arrayBuffer()) ?? []);
    const puts: R2PutOptions[] = [];
    // The replica: the same bucket under a prefix of its own.
    const replica = {
      get: (asked: string) => bindings.MAIL.get(`replica/${asked}`),
      head: (asked: string) => bindings.MAIL.head(`replica/${asked}`),
      put: (
        asked: string,
        value: ReadableStream<Uint8Array>,
        options: R2PutOptions
      ) => {
        puts.push(options);
        return bindings.MAIL.put(`replica/${asked}`, value, options);
      },
    } as unknown as R2Bucket;
    await runInDurableObject(stub, (object: Account) => {
      const wrapped = object as unknown as { env: Env };
      wrapped.env = { ...wrapped.env, MAIL_REPLICA: replica };
    });
    await rpc.jmap(ctx, mailRequest(name, "Email/set", { destroy: [emailId] }));
    await runInDurableObject(stub, (_object, state) => {
      state.storage.sql.exec(
        "UPDATE blobs SET deleteAfter = 0 WHERE hash = 'hashcopied'"
      );
      state.storage.sql.exec(
        "UPDATE jobs SET dueAt = 0 WHERE kind = 'blob delete'"
      );
    });
    await runInDurableObject(stub, (object: Account) => object.alarm());
    expect(await bindings.MAIL.head(key)).toBeNull();
    const copy = await bindings.MAIL.get(`replica/${key}`);
    expect(new Uint8Array((await copy?.arrayBuffer()) ?? [])).toEqual(bytes);
    expect(copy?.customMetadata).toEqual(stored?.customMetadata);
    expect(puts).toEqual([expect.objectContaining({ md5: expect.anything() })]);
  });

  for (const [stallAt, type] of [
    [1, "serverUnavailable"],
    [2, "serverFail"],
  ] as const) {
    test(`an Email/set whose create ${stallAt} of 2 never has its put answered is a ${type}`, async () => {
      const name = `account-r2-put-stall-${stallAt}`;
      const { rpc, stub } = await instance(name);
      await rpc.applySettings(ctx, settings);
      const inbox = await inboxOf(stub);
      let puts = 0;
      await runInDurableObject(stub, (object: Account) => {
        const wrapped = object as unknown as { env: Env };
        const mail = wrapped.env.MAIL;
        wrapped.env = {
          ...wrapped.env,
          MAIL: new Proxy(mail, {
            get: (bucket, property) => {
              const value = Reflect.get(bucket, property) as (
                ...args: unknown[]
              ) => unknown;
              if (property !== "put") {
                return value.bind(bucket);
              }
              return (key: string, ...rest: unknown[]) => {
                if (!key.includes("/up/")) {
                  puts += 1;
                  if (puts === stallAt) {
                    // oxlint-disable-next-line promise/avoid-new -- an R2 put that never settles
                    return new Promise(() => {});
                  }
                }
                return value.apply(bucket, [key, ...rest]);
              };
            },
          }),
        };
      });
      await runInDurableObject(stub, () => {
        vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      });
      let answer: JmapAnswer;
      try {
        const setting = rpc.jmap(
          ctx,
          mailRequest(name, "Email/set", {
            create: {
              a: { mailboxIds: { [inbox]: true }, subject: "first" },
              b: { mailboxIds: { [inbox]: true }, subject: "second" },
            },
          })
        ) as Promise<JmapAnswer>;
        await vi.waitFor(() => {
          expect(puts).toBe(stallAt);
        }, IO_WAIT);
        await runInDurableObject(stub, async () => {
          await vi.advanceTimersByTimeAsync(R2_CALL_TIMEOUT_MS + 1000);
        });
        answer = await setting;
      } finally {
        await runInDurableObject(stub, () => {
          vi.useRealTimers();
        });
      }
      expect(answer.methodResponses[0]).toMatchObject([
        "error",
        { type },
        "call",
      ]);
      // The first creation committed before the second stalled: a retry would make it twice.
      const emails = await runInDurableObject(stub, (_object, state) =>
        state.storage.sql.exec("SELECT id FROM emails").toArray()
      );
      expect(emails).toHaveLength(stallAt - 1);
    });
  }

  test("an import's lease is released after a refused creation, a thrown error and a failed write", async () => {
    const name = "account-import-lease";
    const { rpc, stub } = await instance(name);
    await rpc.applySettings(ctx, settings);
    const inbox = await inboxOf(stub);
    // A success.
    expect(
      createdBy(await importsAtOnce(rpc, name, "ok", inbox))
    ).toMatchObject({ e: {} });
    // A refused creation: its Mailbox is gone by the commit.
    const refused = await importsAtOnce(rpc, name, "refused", "999");
    expect(refused.methodResponses[0]?.[1].notCreated).toMatchObject({
      e: { type: "invalidProperties" },
    });
    // A thrown error: the cleanup's write of the refused creation's row fails.
    const thrown = await recordImportUpload(rpc, name, "thrown");
    await runInDurableObject(stub, (_object, state) => {
      state.storage.sql.exec(
        "CREATE TRIGGER boom BEFORE INSERT ON blobs WHEN NEW.refcount = 0 BEGIN SELECT RAISE(ABORT, 'boom'); END"
      );
    });
    const made = (await rpc.jmap(
      ctx,
      mailRequest(name, "Mailbox/set", { create: { t: { name: "Gone" } } })
    )) as JmapAnswer;
    const target = createdBy(made).t?.id ?? "";
    const gate = await gateRead(stub, `acct/${name}/up/thrown`);
    const failing = importUpload(rpc, name, "thrown", target);
    await gate.reached;
    await rpc.jmap(
      ctx,
      mailRequest(name, "Mailbox/set", { destroy: [target] })
    );
    gate.release();
    await expect(failing).rejects.toThrow("boom");
    await runInDurableObject(stub, (_object, state) => {
      state.storage.sql.exec("DROP TRIGGER boom");
    });
    expect(await blobRow(stub, thrown)).toEqual([]);
    expect(
      createdBy(await importsAtOnce(rpc, name, "after-throw", inbox))
    ).toMatchObject({ e: {} });
    // A failed R2 write, in the preparation and again in the commit.
    await runInDurableObject(stub, (object: Account) => {
      const wrapped = object as unknown as { env: Env };
      const mail = wrapped.env.MAIL;
      wrapped.env = {
        ...wrapped.env,
        MAIL: new Proxy(mail, {
          get: (bucket, property) => {
            if (property === "put") {
              return () => Promise.reject(new Error("R2 unavailable"));
            }
            const value: unknown = Reflect.get(bucket, property);
            return typeof value === "function" ? value.bind(bucket) : value;
          },
        }),
      };
    });
    vi.spyOn(console, "error").mockImplementation(() => {});
    const unwritten = await importsAtOnce(rpc, name, "unwritten", inbox);
    expect(unwritten.methodResponses[0]).toEqual([
      "error",
      expect.objectContaining({ type: "serverFail" }),
      "call",
    ]);
    await runInDurableObject(stub, (object: Account) => {
      const wrapped = object as unknown as { env: Env };
      wrapped.env = { ...wrapped.env, MAIL: bindings.MAIL };
    });
    expect(
      createdBy(await importsAtOnce(rpc, name, "after-put", inbox))
    ).toMatchObject({ e: {} });
  });

  test("an import whose Account is disabled during its preparation still gives its write a row", async () => {
    const name = "account-import-disabled";
    const { rpc, stub } = await instance(name);
    await rpc.applySettings(ctx, settings);
    const inbox = await inboxOf(stub);
    const hash = await recordImportUpload(rpc, name, "disabled");
    const gate = await gateRead(stub, `acct/${name}/up/disabled`);
    const importing = importUpload(rpc, name, "disabled", inbox);
    await gate.reached;
    await rpc.applySettings(ctx, { ...settings, disabled: true });
    gate.release();
    await expect(importing).rejects.toThrow("410");
    // Written before the Account was disabled: due for the blob delete job once it runs again.
    expect(await bindings.MAIL.head(`acct/${name}/${hash}`)).not.toBeNull();
    expect(await blobRow(stub, hash)).toEqual([{ due: true, refcount: 0 }]);
    await rpc.applySettings(ctx, settings);
    expect(
      createdBy(await importsAtOnce(rpc, name, "enabled", inbox))
    ).toMatchObject({ e: {} });
  });

  test("Share URLs use the canonical host and preserve the relative fallback", async () => {
    const name = "account-share-origin";
    const { rpc, stub } = await instance(name);
    await rpc.applySettings(ctx, settings);
    await runInDurableObject(stub, (_object, state) => {
      state.storage.sql.exec(
        "INSERT INTO shares(id, blobHash, token, name, type, size, expiresAt, createdAt, createdChange, updatedChange) VALUES ('share', 'babc', 'publictoken', 'a b#.txt', 'text/plain', 1, ?, ?, 1, 1)",
        Date.now() + 86_400_000,
        Date.now()
      );
    });
    const request = {
      ...mailRequest(name, "Share/get", { ids: ["share"] }),
      using: ["urn:ietf:params:jmap:core", "urn:cubby:ext"],
    };
    const relative = await rpc.jmap(ctx, request);
    expect(relative).toMatchObject({
      methodResponses: [
        [
          "Share/get",
          { list: [{ url: "/s/publictoken/a%20b%23.txt" }] },
          "call",
        ],
      ],
    });
    await rpc.applySettings(ctx, {
      ...settings,
      canonicalHost: "mail.example.org",
    });
    const absolute = await rpc.jmap(ctx, request);
    expect(absolute).toMatchObject({
      methodResponses: [
        [
          "Share/get",
          {
            list: [
              { url: "https://mail.example.org/s/publictoken/a%20b%23.txt" },
            ],
          },
          "call",
        ],
      ],
    });
  });
});

/** The `performance` points among the data points written. */
/**
 * The performance points one Account wrote. The spy is on the METRICS binding every object in the
 * test isolate shares, so an earlier test's Account whose alarm runs meanwhile (a `record outbound`
 * job retrying against the stub Directory) writes into it too; its points are left out. A
 * delivery's point carries no Account id, so its test asks for `""`.
 */
const performancePoints = (
  writes: {
    mock: { calls: [event?: AnalyticsEngineDataPoint | undefined][] };
  },
  accountId: string
) =>
  writes.mock.calls
    .map(([point]) => point ?? {})
    .filter(
      (point) =>
        String(point.indexes?.[0]).startsWith("performance:") &&
        point.blobs?.[0] === accountId
    );

describe("performance points", () => {
  const version = bindings.CF_VERSION_METADATA?.id ?? "";

  test("a request writes one point per method name, with its calls, work and Worker version", async () => {
    const name = "account-performance-request";
    const { rpc } = await instance(name);
    await rpc.applySettings(ctx, settings);
    const writes = vi.spyOn(bindings.METRICS, "writeDataPoint");
    try {
      await rpc.jmap(ctx, {
        methodCalls: [
          ["Mailbox/get", { accountId: name }, "a"],
          ["Email/query", { accountId: name }, "b"],
          ["Mailbox/get", { accountId: name, ids: [] }, "c"],
          ["Nope/get", { accountId: name }, "d"],
        ],
        using: ["urn:ietf:params:jmap:core", "urn:ietf:params:jmap:mail"],
      });
      const points = performancePoints(writes, name);
      expect(
        points.map((point) => [
          point.indexes?.[0],
          point.blobs?.[0],
          point.blobs?.[2],
          point.blobs?.[3],
          point.blobs?.[4],
          point.doubles?.[0],
        ])
      ).toEqual([
        [
          "performance:method:Mailbox/get",
          name,
          "method",
          "Mailbox/get",
          version,
          2,
        ],
        [
          "performance:method:Email/query",
          name,
          "method",
          "Email/query",
          version,
          1,
        ],
      ]);
      for (const point of points) {
        // Statements and rows read; the time may be 0, the clock standing still between I/O.
        expect(point.doubles?.[2]).toBeGreaterThan(0);
        expect(point.doubles?.[3]).toBeGreaterThan(0);
        expect(point.doubles?.[1]).toBeGreaterThanOrEqual(0);
      }
    } finally {
      writes.mockRestore();
    }
  });

  test("a request of the most calls stays far inside the 250 points of an invocation", async () => {
    const name = "account-performance-max";
    const { rpc } = await instance(name);
    await rpc.applySettings(ctx, settings);
    const methods = [
      "Mailbox/get",
      "Mailbox/changes",
      "Mailbox/query",
      "Thread/get",
      "Thread/changes",
      "Email/get",
      "Email/changes",
      "Email/query",
      "SearchSnippet/get",
      "Identity/get",
      "Identity/changes",
      "EmailSubmission/get",
      "EmailSubmission/query",
      "VacationResponse/get",
      "Quota/get",
      "SieveScript/get",
    ];
    expect(methods).toHaveLength(DEFAULT_LIMITS.maxCallsInRequest);
    const writes = vi.spyOn(bindings.METRICS, "writeDataPoint");
    try {
      await rpc.jmap(ctx, {
        methodCalls: methods.map((method, index) => [
          method,
          { accountId: name },
          String(index),
        ]),
        using: [
          "urn:ietf:params:jmap:core",
          "urn:ietf:params:jmap:mail",
          "urn:ietf:params:jmap:submission",
          "urn:ietf:params:jmap:vacationresponse",
          "urn:ietf:params:jmap:quota",
          "urn:ietf:params:jmap:sieve",
        ],
      });
      expect(
        performancePoints(writes, name).map((point) => point.blobs?.[3])
      ).toEqual(methods);
      expect(writes.mock.calls.length).toBeLessThanOrEqual(250);
    } finally {
      writes.mockRestore();
    }
  });

  test("a delivery writes one point with its work", async () => {
    const name = "account-performance-delivery";
    const { rpc } = await instance(name);
    await rpc.applySettings(ctx, settings);
    const writes = vi.spyOn(bindings.METRICS, "writeDataPoint");
    try {
      await storeMessage(rpc, name, "perf-delivery");
      // A delivery's point names no Account; an alarm's, which could leak in, always does.
      const points = performancePoints(writes, "");
      expect(
        points.map((point) => [
          point.blobs?.[2],
          point.blobs?.[3],
          point.blobs?.[4],
          point.doubles?.[0],
        ])
      ).toEqual([["delivery", "deliver", version, 1]]);
      expect(points[0]?.doubles?.[2]).toBeGreaterThan(0);
      expect(points[0]?.doubles?.[3]).toBeGreaterThan(0);
    } finally {
      writes.mockRestore();
    }
  });

  test("an alarm slice writes one point per job kind it ran", async () => {
    const name = "account-performance-alarm";
    const { rpc, stub } = await instance(name);
    await rpc.applySettings(ctx, settings);
    const writes = vi.spyOn(bindings.METRICS, "writeDataPoint");
    try {
      await runInDurableObject(stub, async (object: Account, state) => {
        const db = durableObjectDb(state.storage);
        db.run("DELETE FROM jobs");
        for (let job = 0; job < 3; job += 1) {
          enqueue(db, "upload expiry", Date.now() - 1000, {});
        }
        await object.alarm();
      });
      const points = performancePoints(writes, name);
      expect(
        points.map((point) => [
          point.blobs?.[0],
          point.blobs?.[2],
          point.blobs?.[3],
          point.doubles?.[0],
        ])
      ).toEqual([[name, "alarm", "upload expiry", 3]]);
      expect(points[0]?.doubles?.[2]).toBeGreaterThan(0);
    } finally {
      writes.mockRestore();
    }
  });
});
