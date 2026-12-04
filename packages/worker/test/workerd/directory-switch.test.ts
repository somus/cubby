/// <reference types="@cloudflare/vitest-plugin/types" />
/* oxlint-disable no-await-in-loop, unicorn/no-await-expression-member -- the flow is one ordered conversation with the Worker */
// A switch of the live Directory to another object (docs/ops/directory-switch.md) through the real
// Worker: the freeze, the snapshot replayed and checked, a deploy simulated by setting
// DIRECTORY_NAME, then the rollback or the activation.
import { DirectoryStore } from "@cubby/directory";
import { durableObjectDb } from "@cubby/sql/durable-object";
import {
  createExecutionContext,
  env,
  runInDurableObject,
  waitOnExecutionContext,
} from "cloudflare:test";
import { describe, expect, test, vi } from "vitest";

import { handleAdmin } from "../../src/admin/service";
import type { AdminResponse, SwitchState } from "../../src/admin/types";
import { internalContext } from "../../src/contracts";
import type { DeliveryRetryMessage } from "../../src/contracts";
import type { Directory } from "../../src/directory/directory-do";
import { REPLAY_KEY } from "../../src/directory/restore";
import type { DirectoryReplayRpc } from "../../src/directory/restore";
import type { Env } from "../../src/env";
import { consumeDeliveryRetries } from "../../src/inbound/retry";
import worker from "../../src/index";

const bindings = env as unknown as Env;
const MARKER = "switch-marker";
const LIVE = "switch-live";
bindings.INTERNAL_MARKER = MARKER;
bindings.BOOTSTRAP_TOKEN = "switch-bootstrap";
bindings.BACKUP_KEY = btoa(String.fromCodePoint(...new Uint8Array(32).fill(9)));
bindings.DIRECTORY_NAME = LIVE;

const ORIGIN = "https://localhost:8787";
const USING = ["urn:ietf:params:jmap:core", "urn:ietf:params:jmap:mail"];

const stubOf = (name: string) =>
  bindings.DIRECTORY.get(bindings.DIRECTORY.idFromName(name));

const fetchWorker = async (
  path: string,
  init: RequestInit = {},
  bound: Env = bindings
): Promise<Response> => {
  const execution = createExecutionContext();
  const response = await worker.fetch(
    new Request(`${ORIGIN}${path}`, init) as Parameters<typeof worker.fetch>[0],
    bound,
    execution
  );
  await waitOnExecutionContext(execution);
  return response;
};

let operator = "";
let operatorId = "";
let ada = { accountId: "", auth: "", userId: "" };
let late = { accountId: "", auth: "", userId: "" };
const queued: DeliveryRetryMessage[] = [];
let snapshotKey = "";

interface Answer {
  status: number;
  body: Record<string, unknown>;
  retryAfter: string | null;
}

const admin = async (
  method: string,
  path: string,
  body?: unknown
): Promise<Answer> => {
  const response = await fetchWorker(path, {
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    headers: {
      authorization: `Bearer ${operator}`,
      "content-type": "application/json",
    },
    method,
  });
  return {
    body: (await response.json()) as Record<string, unknown>,
    retryAfter: response.headers.get("retry-after"),
    status: response.status,
  };
};

/** Repeats the switch's step while it answers 202 pending; answers the last answer. */
const switchAll = async (into: string): Promise<Answer> => {
  for (;;) {
    const answer = await admin("POST", "/admin/directory/switch", { into });
    if (answer.status !== 202) {
      return answer;
    }
    expect(answer.body).toMatchObject({ into, pending: true });
  }
};

const mailboxGet = (auth: string, accountId: string) =>
  fetchWorker("/jmap/api", {
    body: JSON.stringify({
      methodCalls: [["Mailbox/get", { accountId, ids: null }, "m"]],
      using: USING,
    }),
    headers: { authorization: auth, "content-type": "application/json" },
    method: "POST",
  });

/** A User with an app password. */
const newUser = async (local: string) => {
  const created = await admin("POST", "/admin/users", {
    address: `${local}@example.test`,
  });
  expect(created.status).toBe(201);
  const { account, user } = created.body as {
    account: { id: string };
    user: { id: string };
  };
  const password = await admin("POST", "/admin/app-passwords", {
    label: "switch",
    userId: user.id,
  });
  expect(password.status).toBe(201);
  return {
    accountId: account.id,
    auth: `Bearer ${(password.body as { secret: string }).secret}`,
    userId: user.id,
  };
};

const ctx = () => internalContext(MARKER, crypto.randomUUID());

const sequencesOf = (name: string) =>
  runInDurableObject(stubOf(name), (_object, state) =>
    Object.fromEntries(
      state.storage.sql
        .exec<{ name: string; seq: number }>(
          "SELECT name, seq FROM sqlite_sequence"
        )
        .toArray()
        .map((row) => [row.name, row.seq])
    )
  );

/** Runs the object's alarm as workerd would; answers whether it left one armed. */
const alarmRearms = (name: string) =>
  runInDurableObject(stubOf(name), async (object: Directory, state) => {
    await state.storage.deleteAlarm();
    // A backup is due, and would be written by any job run.
    await state.storage.put("jobs.backupAt", 0);
    await object.alarm();
    return (await state.storage.getAlarm()) !== null;
  });

/** An Account's usage post and a send reservation are refused, as the edge's 503. */
const refusesWrites = (name: string, refusal = /^503 directoryFrozen/u) =>
  runInDurableObject(stubOf(name), (object: Directory) => {
    expect(() =>
      object.updateUsage(ctx(), ada.accountId, 1, Date.now())
    ).toThrow(refusal);
    expect(() => object.reserveSends(ctx(), "example.test", 1)).toThrow(
      refusal
    );
  });

/** A promise the test settles itself (the worker's lib has no `Promise.withResolvers`). */
const gate = () => {
  const settle: { resolve?: (value: null) => void } = {};
  // oxlint-disable-next-line promise/avoid-new -- a promise settled by the test, not by any API
  const promise = new Promise<null>((resolve) => {
    settle.resolve = resolve;
  });
  return { promise, resolve: () => settle.resolve?.(null) };
};

const nightlyBackups = async () =>
  (await bindings.MAIL.list({ prefix: "directory/backup/" })).objects.length;

/**
 * Inbound mail to `to` through an edge with `bound` over the bindings; a delivery retry it queues
 * lands in `queued`. Answers its rejects (permanent) and what it threw (a temporary 421).
 */
const receive = async (to: string, bound: Partial<Env> = {}) => {
  const raw = new TextEncoder().encode(
    [
      "From: Sender <sender@example.net>",
      `To: ${to}`,
      "Subject: During the freeze",
      "Message-ID: <switch-1@example.net>",
      "",
      "Hello.",
      "",
    ].join("\r\n")
  );
  const rejects: string[] = [];
  const execution = createExecutionContext();
  let thrown: string | null = null;
  try {
    await worker.email(
      {
        from: "sender@example.net",
        headers: new Headers(),
        raw: new Blob([raw]).stream(),
        rawSize: raw.byteLength,
        setReject: (reason: string) => rejects.push(reason),
        to,
      } as unknown as ForwardableEmailMessage,
      {
        ...bindings,
        ...bound,
        DELIVERY_RETRY: {
          send: (message: DeliveryRetryMessage) => {
            queued.push(message);
            return Promise.resolve();
          },
        },
      } as unknown as Env,
      execution
    );
  } catch (error) {
    thrown = (error as Error).message;
  }
  await waitOnExecutionContext(execution);
  return { rejects, thrown };
};

describe("Directory switch", () => {
  test("a freeze refuses writes with a retryable 503, answers reads and runs no job; mail to a first use waits in the retry queue", async () => {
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
    const users = (await admin("GET", "/admin/users")).body as unknown as {
      id: string;
      isOperator: boolean;
    }[];
    operatorId = users.find((user) => user.isOperator)?.id ?? "";
    ada = await newUser("ada");
    late = await newUser("late");
    expect((await mailboxGet(ada.auth, ada.accountId)).status).toBe(200);

    const frozen = await admin("POST", "/admin/directory/freeze", {});
    expect(frozen).toMatchObject({
      body: { awaitingActivation: false, frozen: true, live: true, name: LIVE },
      status: 200,
    });
    // The newest audit row (the freeze's) goes, so the snapshot's largest audit id is below the
    // live mark, as after a prune.
    await runInDurableObject(stubOf(LIVE), (_object, state) => {
      state.storage.sql.exec(
        "DELETE FROM audit WHERE id = (SELECT max(id) FROM audit)"
      );
    });
    const write = await admin("POST", "/admin/users", {
      address: "refused@example.test",
    });
    expect(write.status).toBe(503);
    expect(write.retryAfter).toBe("2");
    expect(JSON.stringify(write.body)).toContain("directoryFrozen");
    expect((await admin("GET", "/admin/users")).status).toBe(200);
    expect((await mailboxGet(ada.auth, ada.accountId)).status).toBe(200);
    await refusesWrites(LIVE);

    // late's Account has never been used: its first use is a Directory write, so the mail waits.
    expect(await receive("late@example.test")).toEqual({
      rejects: [],
      thrown: null,
    });
    expect(queued).toHaveLength(1);

    expect(await alarmRearms(LIVE)).toBe(false);
    expect(await nightlyBackups()).toBe(0);
  });

  test("a change the snapshot does not hold refuses the switch", async () => {
    const refused = await runInDurableObject(
      stubOf(LIVE),
      (_object, state): Promise<AdminResponse> => {
        const db = durableObjectDb(state.storage);
        const { MAIL } = bindings;
        // A write lands on the live tables once the snapshot is written.
        const changing = {
          createMultipartUpload: (
            ...args: Parameters<R2Bucket["createMultipartUpload"]>
          ) => MAIL.createMultipartUpload(...args),
          resumeMultipartUpload: (key: string, uploadId: string) => {
            const upload = MAIL.resumeMultipartUpload(key, uploadId);
            return {
              abort: () => upload.abort(),
              complete: async (parts: R2UploadedPart[]) => {
                const done = await upload.complete(parts);
                db.run(
                  "UPDATE users SET displayName = 'Changed' WHERE id = ?",
                  ada.userId
                );
                return done;
              },
              uploadPart: (
                ...args: Parameters<R2MultipartUpload["uploadPart"]>
              ) => upload.uploadPart(...args),
            };
          },
        } as unknown as R2Bucket;
        let saved: SwitchState | undefined;
        const step = () =>
          handleAdmin(
            new DirectoryStore(db),
            { ...bindings, MAIL: changing },
            internalContext(MARKER, "refused", operatorId),
            {
              body: { into: "switch-refused" },
              id: "switch",
              method: "POST",
              resource: "directory",
            },
            db,
            {
              confirmedAlerts: (found) => Promise.resolve(found),
              directory: {
                activate: () => Promise.resolve(0),
                exclusive: (run) => run(),
                freeze: () => Promise.resolve(),
                state: () => ({
                  awaitingActivation: false,
                  frozen: true,
                  live: true,
                  name: LIVE,
                  objectId: "live",
                  switching: saved?.into ?? null,
                }),
                switchState: {
                  get: () => saved,
                  put: (next) => {
                    saved = next ?? undefined;
                  },
                },
              },
              localAlerts: () => Promise.resolve([]),
            }
          );
        return (async () => {
          for (;;) {
            const answer = await step();
            if (answer.status !== 202) {
              return answer;
            }
          }
        })();
      }
    );
    const body = refused.body as {
      code: string;
      details: {
        digest: string;
        dumpDigest: string;
        liveDigest: string;
        snapshotDigest: string;
        report: { users: { changed: string[] } };
      };
    };
    expect(body.code).toBe("switchRefused");
    expect(body.details.digest).toBe(body.details.snapshotDigest);
    expect(body.details.dumpDigest).toBe(body.details.snapshotDigest);
    expect(body.details.liveDigest).not.toBe(body.details.snapshotDigest);
    expect(body.details.report.users.changed).toEqual([ada.userId]);
    // The refused target keeps its replay mark and serves nothing.
    await runInDurableObject(
      stubOf("switch-refused"),
      async (_object, state) => {
        expect(await state.storage.get(REPLAY_KEY)).toBeDefined();
      }
    );
  });

  test("a switch replays its snapshot with matching digests and carries the AUTOINCREMENT marks", async () => {
    const live = await sequencesOf(LIVE);
    const switched = await switchAll("switch-a");
    expect(switched.status).toBe(200);
    // A rerun after the last step answers the switch again, its post-steps not run twice.
    expect(await switchAll("switch-a")).toMatchObject({
      body: { digest: switched.body.digest },
      status: 200,
    });
    const body = switched.body as {
      from: string;
      digest: string;
      dumpDigest: string;
      liveDigest: string;
      objectId: string;
      report: Record<string, unknown>;
      sequences: Record<string, number>;
    };
    expect(body.from).toMatch(/^directory\/snapshot\/.+\.jsonl\.gz$/u);
    expect(body.digest).toBe(body.dumpDigest);
    expect(body.liveDigest).toBe(body.dumpDigest);
    expect(body.report).toMatchObject({
      accounts: { added: [], removed: [] },
      generationsAhead: [],
      users: { added: [], changed: [], removed: [] },
    });
    expect(body.sequences).toEqual(live);
    expect(live.audit).toBeGreaterThan(0);
    expect(live.do_outbox).toBeGreaterThan(0);
    const target = await sequencesOf("switch-a");
    // Raised to the live mark, with the switch's own audit row after it.
    expect(target.audit).toBe((live.audit ?? 0) + 1);
    expect(target.do_outbox).toBe(live.do_outbox);
    expect(await bindings.MAIL.head(body.from)).not.toBeNull();
    expect(await nightlyBackups()).toBe(0);
    expect(body.objectId).toBe(
      bindings.DIRECTORY.idFromName("switch-a").toString()
    );
    snapshotKey = body.from;
  });

  test("a check that finds its target replaying anew goes back to the replay; a rollback waits out a step", async () => {
    let saved: SwitchState | undefined = {
      answer: null,
      createdAt: Date.now(),
      dump: null,
      from: snapshotKey,
      into: "switch-anew",
      liveDigest: "live",
      phase: "check",
      snapshotDigest: "live",
    };
    let busy = false;
    const step = (method: string, id: string) =>
      runInDurableObject(stubOf(LIVE), (_object, state) => {
        const db = durableObjectDb(state.storage);
        return handleAdmin(
          new DirectoryStore(db),
          bindings,
          internalContext(MARKER, "anew", operatorId),
          { body: { into: "switch-anew" }, id, method, resource: "directory" },
          db,
          {
            confirmedAlerts: (found) => Promise.resolve(found),
            directory: {
              activate: () => Promise.resolve(0),
              exclusive: (run) => (busy ? Promise.resolve(null) : run()),
              freeze: () => Promise.resolve(),
              state: () => ({
                awaitingActivation: false,
                frozen: true,
                live: true,
                name: LIVE,
                objectId: "live",
                switching: saved?.into ?? null,
              }),
              switchState: {
                get: () => saved,
                put: (next) => {
                  saved = next ?? undefined;
                },
              },
            },
            localAlerts: () => Promise.resolve([]),
          }
        );
      });
    // The target named at the check is empty (deleted after a refusal): the check replays into it.
    expect(await step("POST", "switch")).toMatchObject({
      body: { into: "switch-anew", pending: true },
      status: 202,
    });
    expect(saved?.phase).toBe("replay");
    // A rollback while a step runs is refused, and leaves the switch alone.
    busy = true;
    expect(await step("DELETE", "freeze")).toMatchObject({
      body: { code: "switchRunning" },
      status: 409,
    });
    expect(saved?.into).toBe("switch-anew");
    busy = false;
    expect(
      await (
        stubOf("switch-anew") as unknown as DirectoryReplayRpc
      ).discardReplay(internalContext(MARKER, "anew"))
    ).toEqual({ discarded: true });
  });

  test("rollback: back to the former name, the unfreeze restores its service and the target serves nothing", async () => {
    bindings.DIRECTORY_NAME = "switch-a";
    expect(await admin("GET", "/admin/directory")).toMatchObject({
      body: {
        awaitingActivation: true,
        live: true,
        name: "switch-a",
        objectId: bindings.DIRECTORY.idFromName("switch-a").toString(),
      },
      status: 200,
    });
    expect(
      (await admin("POST", "/admin/users", { address: "x@example.test" }))
        .status
    ).toBe(503);
    expect((await mailboxGet(ada.auth, ada.accountId)).status).toBe(200);
    expect(await alarmRearms(LIVE)).toBe(false);
    expect(await alarmRearms("switch-a")).toBe(false);
    // Still named: the rollback waits for the deploy back.
    expect(
      await admin("DELETE", "/admin/directory/freeze", { into: "switch-a" })
    ).toMatchObject({ body: { code: "notServing" }, status: 409 });

    // Its day's dump is written: the alarm the unfreeze arms fires a second later, in real time,
    // and may run its jobs before the next freeze; that run writes no backup the checks count.
    await runInDurableObject(stubOf(LIVE), (_object, state) =>
      state.storage.put("jobs.backupAt", Date.now() + 86_400_000)
    );
    bindings.DIRECTORY_NAME = LIVE;
    expect(
      await admin("DELETE", "/admin/directory/freeze", { into: "switch-a" })
    ).toMatchObject({
      body: { frozen: false, live: true, name: LIVE },
      status: 200,
    });
    expect(
      (await admin("POST", "/admin/users", { address: "after@example.test" }))
        .status
    ).toBe(201);
    await runInDurableObject(stubOf(LIVE), async (_object, state) => {
      expect(await state.storage.getAlarm()).not.toBeNull();
    });
    await runInDurableObject(stubOf("switch-a"), async (object: Directory) => {
      await expect(object.verifyCredential(ctx(), "secret")).rejects.toThrow(
        /^503 directoryNotLive/u
      );
    });

    // The mail queued during the freeze lands now.
    const ack = vi.fn();
    await consumeDeliveryRetries(
      {
        messages: queued.map((body, index) => ({
          ack,
          attempts: 1,
          body,
          id: `retry-${index}`,
          retry: vi.fn(),
          timestamp: new Date(),
        })),
        queue: "cubby-dev-delivery-retry",
      } as unknown as MessageBatch<unknown>,
      bindings
    );
    expect(ack).toHaveBeenCalledOnce();

    // The snapshot replays by its key, as a day's dump does.
    let rehearsal: Answer;
    do {
      rehearsal = await admin("POST", "/admin/directory/restore", {
        from: snapshotKey,
        into: "switch-rehearsal",
      });
    } while (rehearsal.status === 202);
    expect(rehearsal).toMatchObject({ body: { matches: true }, status: 200 });
    for (const into of ["switch-a", "switch-rehearsal", "switch-refused"]) {
      expect(
        await admin("DELETE", "/admin/directory/restore", { into })
      ).toMatchObject({ body: { deleted: true }, status: 200 });
    }
  });

  test("a freeze is refused while an Account move runs, and waits for an admin write already under way", async () => {
    await runInDurableObject(stubOf(LIVE), (_object, state) => {
      state.storage.sql.exec(
        "INSERT INTO do_moves (accountId, phase, fromGeneration, toGeneration, region, startedAt, updatedAt, nextAttemptAt) VALUES (?, 'holding', 0, 1, 'weur', 0, 0, ?)",
        late.accountId,
        Date.now() + 3_600_000
      );
    });
    expect(await admin("POST", "/admin/directory/freeze", {})).toMatchObject({
      body: {
        code: "moveInProgress",
        details: { accountIds: [late.accountId] },
      },
      status: 409,
    });
    await runInDurableObject(stubOf(LIVE), (_object, state) => {
      state.storage.sql.exec("DELETE FROM do_moves");
    });

    // A backup request is past the freeze check and waits on the Account before it audits.
    const held = gate();
    const reached = gate();
    const { ACCOUNT } = bindings;
    bindings.ACCOUNT = {
      get: () => ({
        runBackup: async () => {
          reached.resolve();
          await held.promise;
          return { dueAt: 1 };
        },
      }),
      idFromName: (name: string) => ACCOUNT.idFromName(name),
    } as unknown as DurableObjectNamespace;
    try {
      const write = admin(
        "POST",
        `/admin/accounts/${ada.accountId}/backup`,
        {}
      );
      await reached.promise;
      let answered = false;
      const freeze = admin("POST", "/admin/directory/freeze", {}).then(
        (answer) => {
          answered = true;
          return answer;
        }
      );
      // The freeze takes effect at once, and answers only once the write has ended.
      let state = await admin("GET", "/admin/directory");
      for (
        let tries = 0;
        tries < 50 && state.body.frozen !== true;
        tries += 1
      ) {
        state = await admin("GET", "/admin/directory");
      }
      expect(state.body.frozen).toBe(true);
      expect(answered).toBe(false);
      held.resolve();
      expect((await write).status).toBe(202);
      expect((await freeze).status).toBe(200);
    } finally {
      bindings.ACCOUNT = ACCOUNT;
    }
    const audited = await runInDurableObject(stubOf(LIVE), (_object, state) =>
      state.storage.sql
        .exec<{ n: number }>(
          "SELECT count(*) AS n FROM audit WHERE action = 'backup'"
        )
        .one()
    );
    expect(audited.n).toBe(1);
  });

  test("activation clears the mark, arms the alarm and pushes each Account its settings once; the former object runs no job", async () => {
    expect((await admin("POST", "/admin/directory/freeze", {})).status).toBe(
      200
    );
    expect((await switchAll("switch-b")).status).toBe(200);
    bindings.DIRECTORY_NAME = "switch-b";

    const accounts = (await admin("GET", "/admin/accounts"))
      .body as unknown as {
      id: string;
      placement: unknown;
    }[];
    const placed = accounts
      .filter((row) => row.placement !== null)
      .map((row) => row.id);
    expect(placed).toEqual(
      expect.arrayContaining([ada.accountId, late.accountId])
    );
    const pushes = new Map<string, number>();
    const { ACCOUNT } = bindings;
    const names = new Map(
      accounts.map((row) => [ACCOUNT.idFromName(row.id).toString(), row.id])
    );
    bindings.ACCOUNT = {
      get: (
        id: DurableObjectId,
        options?: DurableObjectNamespaceGetDurableObjectOptions
      ) => {
        const stub = ACCOUNT.get(id, options);
        return new Proxy(stub, {
          get: (target, key) => {
            const value = Reflect.get(target, key) as unknown;
            if (key !== "applySettings" || typeof value !== "function") {
              return value;
            }
            return (...args: unknown[]) => {
              const accountId = names.get(id.toString()) ?? id.toString();
              pushes.set(accountId, (pushes.get(accountId) ?? 0) + 1);
              return Reflect.apply(value, target, args) as unknown;
            };
          },
        });
      },
      idFromName: (name: string) => ACCOUNT.idFromName(name),
    } as unknown as DurableObjectNamespace;
    try {
      const activated = await admin("POST", "/admin/directory/activate", {
        into: "switch-b",
      });
      expect(activated).toMatchObject({
        body: { activated: true, into: "switch-b", pending: 0 },
        status: 200,
      });
      expect(activated.body.pushed).toBe(accounts.length);
      expect(Object.fromEntries(pushes)).toEqual(
        Object.fromEntries(placed.map((id) => [id, 1]))
      );
      await runInDurableObject(stubOf("switch-b"), async (_object, state) => {
        expect(await state.storage.get(REPLAY_KEY)).toBeUndefined();
        expect(await state.storage.getAlarm()).not.toBeNull();
      });
      expect(
        (await admin("POST", "/admin/users", { address: "new@example.test" }))
          .status
      ).toBe(201);
      // A repeat pushes nothing.
      expect(
        await admin("POST", "/admin/directory/activate", { into: "switch-b" })
      ).toMatchObject({ body: { pushed: 0 }, status: 200 });
      expect(Object.fromEntries(pushes)).toEqual(
        Object.fromEntries(placed.map((id) => [id, 1]))
      );
    } finally {
      bindings.ACCOUNT = ACCOUNT;
    }

    // The former object runs no job and answers nothing, retryably: an old isolate that still
    // names it, after the deploy, tries again and reaches switch-b.
    const notLive = /^503 directoryNotLive/u;
    expect(await alarmRearms(LIVE)).toBe(false);
    await runInDurableObject(stubOf(LIVE), async (object: Directory) => {
      await expect(object.runScheduled(ctx(), Date.now())).rejects.toThrow(
        notLive
      );
      expect(() => object.resolveRecipient(ctx(), "ada@example.test")).toThrow(
        notLive
      );
      await expect(object.verifyCredential(ctx(), "secret")).rejects.toThrow(
        notLive
      );
    });
    expect(await nightlyBackups()).toBe(0);
    await refusesWrites(LIVE, notLive);
    const stale = { DIRECTORY_NAME: LIVE };
    const password = await admin("POST", "/admin/app-passwords", {
      label: "stale",
      userId: ada.userId,
    });
    expect(password.status).toBe(201);
    const signIn = await fetchWorker(
      "/jmap/api",
      {
        body: JSON.stringify({
          methodCalls: [["Mailbox/get", { accountId: ada.accountId }, "m"]],
          using: USING,
        }),
        headers: {
          authorization: `Bearer ${(password.body as { secret: string }).secret}`,
          "content-type": "application/json",
        },
        method: "POST",
      },
      { ...bindings, ...stale }
    );
    expect(signIn.status).toBe(503);
    expect(signIn.headers.get("retry-after")).toBe("2");
    await signIn.body?.cancel();
    // Mail through it is a temporary failure (421), which the sender retries: no bounce.
    const before = queued.length;
    const mail = await receive("ada@example.test", stale);
    expect(mail.rejects).toEqual([]);
    expect(mail.thrown).toMatch(notLive);
    expect(queued).toHaveLength(before);

    // Going back now would lose what switch-b took since its activation.
    bindings.DIRECTORY_NAME = LIVE;
    try {
      expect(
        await admin("DELETE", "/admin/directory/freeze", { into: "switch-b" })
      ).toMatchObject({ body: { code: "switchActivated" }, status: 409 });
    } finally {
      bindings.DIRECTORY_NAME = "switch-b";
    }
  });
});
