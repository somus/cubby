import { DirectoryStore, migrate } from "@cubby/directory";
import { openNodeDb } from "@cubby/sql/node";
import { afterEach, describe, expect, test, vi } from "vitest";

import { internalContext } from "../../src/contracts";
import { startDirectoryBackup } from "../../src/directory/backup";
import {
  analyticsAlerts,
  ERASE_RECHECK,
  eraseDueAccounts,
  recheckErasedAccounts,
  runDirectoryJobs,
} from "../../src/directory/jobs";
import { pendingEffects } from "../../src/directory/outbox";
import { settingsSnapshot } from "../../src/directory/settings";
import { migrateWorkerTables } from "../../src/directory/worker-schema";
import type { Env } from "../../src/env";
import { PLACEMENT_DEADLINE_MS } from "../../src/http/rpc-call";
import { recordingMetrics } from "../../src/metrics/points";
import { MetricsQueryError } from "../../src/metrics/query";
import { decodeCby1 } from "../support/cby1";
import { FakeBucket } from "../support/fake-bucket";

const databases: ReturnType<typeof openNodeDb>[] = [];
afterEach(() => {
  for (const db of databases.splice(0)) {
    db.close();
  }
});

/**
 * Records a first use, as an Account's object does when it is created (ADR 0013,
 * docs/adr/0013-durable-object-placement.md).
 */
const place = (store: DirectoryStore, id: string): void => {
  store
    .recordPlacement(id, { at: 1, colo: "MRS", continent: "EU", via: "jmap" })
    .unwrap();
};

const fixture = () => {
  const db = openNodeDb();
  databases.push(db);
  migrate(db);
  const now = Date.now();
  const store = new DirectoryStore(db, { now: () => now });
  const row = store.createSharedAccount({ name: "team" }).unwrap();
  place(store, row.id);
  const order: string[] = [];
  const account = {
    deleteAll: vi.fn(() => {
      order.push("deleteAll");
      return Promise.resolve();
    }),
    ping: vi.fn(() => Promise.resolve({ schemaVersion: 1 })),
  };
  const env = {
    ACCOUNT: { get: () => account, idFromName: (id: string) => id },
    MAIL: {
      delete: vi.fn(() => {
        order.push("r2");
        return Promise.resolve();
      }),
      list: vi.fn(() =>
        Promise.resolve({
          objects: [{ key: `acct/${row.id}/blob` }],
          truncated: false,
        })
      ),
    },
    PUSH_HUB: {
      get: () => ({ ping: vi.fn(() => Promise.resolve()) }),
      idFromName: (id: string) => id,
    },
  } as unknown as Env;
  const data = new Map<string, unknown>();
  const storage = {
    delete: (keys: string | string[]) => {
      for (const key of Array.isArray(keys) ? keys : [keys]) {
        data.delete(key);
      }
      return Promise.resolve(true);
    },
    get: (key: string) => Promise.resolve(data.get(key)),
    list: ({ limit, prefix }: { limit?: number; prefix: string }) =>
      Promise.resolve(
        new Map(
          [...data]
            .filter(([key]) => key.startsWith(prefix))
            .toSorted(([a], [b]) => (a < b ? -1 : 1))
            .slice(0, limit)
            .map(([key, value]) => [key, structuredClone(value)])
        )
      ),
    put: (key: string, value: unknown) => {
      data.set(key, structuredClone(value));
      return Promise.resolve();
    },
  } as unknown as DurableObjectStorage;
  return { account, db, env, now, order, row, storage, store };
};
const ctx = internalContext("marker", "job");

describe("Directory erasure", () => {
  test("erases R2 before Account state and deletes the Directory row last", async () => {
    const f = fixture();
    f.store.markAccountDisabled(f.row.id, { eraseAfterMs: 0 }).unwrap();
    f.account.deleteAll.mockImplementation(() => {
      expect(f.store.getAccount(f.row.id).isOk()).toBe(true);
      f.order.push("deleteAll");
      return Promise.resolve();
    });
    await eraseDueAccounts(f.store, f.env, ctx, f.storage);
    expect(f.order).toEqual(["r2", "deleteAll"]);
    expect(f.account.deleteAll).toHaveBeenCalledWith(ctx);
    expect(f.store.getAccount(f.row.id).isErr()).toBe(true);
  });
  test("queues a rule sync for each Domain routed by Address rules that loses an Address", async () => {
    const f = fixture();
    migrateWorkerTables(f.db);
    const route = (
      name: string,
      steps: [string, Record<string, unknown>][]
    ) => {
      const domain = f.store.addDomain(name, "zone-1").unwrap();
      for (const [index, [step, detail]] of steps.entries()) {
        f.store
          .recordDomainStep(domain.id, {
            detail: detail as never,
            name: step,
            status: index === 0 ? "routing" : "routed",
          })
          .unwrap();
      }
      return domain.id;
    };
    const rules = route("mail.example.com", [
      ["enable-routing", { subdomain: true }],
      ["routing-ready", { routing: "rules" }],
    ]);
    route("example.com", [
      ["enable-routing", { subdomain: false }],
      ["routing-ready", { wasConfigured: false }],
    ]);
    for (const address of [
      "a@mail.example.com",
      "b@mail.example.com",
      "a@example.com",
    ]) {
      f.store.addAddress(address, f.row.id).unwrap();
    }
    f.store.markAccountDisabled(f.row.id, { eraseAfterMs: 0 }).unwrap();
    await eraseDueAccounts(f.store, f.env, ctx, f.storage, f.db);
    expect(f.store.listAddresses()).toEqual([]);
    expect(pendingEffects(f.db)).toEqual([
      expect.objectContaining({ domainId: rules, kind: "routingRules" }),
    ]);
  });
  test("erases the replica prefix too before Account state", async () => {
    const f = fixture();
    f.store.markAccountDisabled(f.row.id, { eraseAfterMs: 0 }).unwrap();
    const replica = {
      delete: vi.fn((keys: string[]) => {
        f.order.push(`replica:${keys.join(",")}`);
        return Promise.resolve();
      }),
      list: vi.fn(() =>
        Promise.resolve({
          objects: [{ key: `acct/${f.row.id}/copy` }],
          truncated: false,
        })
      ),
    };
    const env = { ...f.env, MAIL_REPLICA: replica } as unknown as Env;
    // The primary answers only once the replica has been listed: the two are cleared at once.
    vi.mocked(f.env.MAIL.list).mockImplementation(async () => {
      await vi.waitFor(() => expect(replica.list).toHaveBeenCalledOnce());
      return {
        objects: [{ key: `acct/${f.row.id}/blob` }],
        truncated: false,
      } as never;
    });
    await eraseDueAccounts(f.store, env, ctx, f.storage);
    expect(replica.list).toHaveBeenCalledWith({
      limit: 1000,
      prefix: `acct/${f.row.id}/`,
    });
    expect(f.order.toSorted()).toEqual([
      "deleteAll",
      "r2",
      `replica:acct/${f.row.id}/copy`,
    ]);
    expect(f.order.at(-1)).toBe("deleteAll");
    expect(f.store.getAccount(f.row.id).isErr()).toBe(true);
  });
  test("a replica clear that fails waits for the primary's, then keeps the Account due", async () => {
    const f = fixture();
    f.store.markAccountDisabled(f.row.id, { eraseAfterMs: 0 }).unwrap();
    const replica = {
      delete: vi.fn(() => Promise.resolve()),
      list: vi.fn(() => Promise.reject(new Error("replica unavailable"))),
    };
    const env = { ...f.env, MAIL_REPLICA: replica } as unknown as Env;
    let settled = false;
    let settledBeforePrimary: boolean | undefined;
    // The primary answers after the replica has failed.
    vi.mocked(f.env.MAIL.list).mockImplementation(async () => {
      await vi.waitFor(() => expect(replica.list).toHaveBeenCalledOnce());
      settledBeforePrimary = settled;
      return {
        objects: [{ key: `acct/${f.row.id}/blob` }],
        truncated: false,
      } as never;
    });
    await expect(
      eraseDueAccounts(f.store, env, ctx, f.storage).finally(() => {
        settled = true;
      })
    ).rejects.toThrow("Account erasure failed");
    expect(settledBeforePrimary).toBe(false);
    expect(f.order).toEqual(["r2"]);
    expect(f.account.deleteAll).not.toHaveBeenCalled();
    expect(f.store.getAccount(f.row.id).unwrap().erasing).toBe(true);
  });
  test("a failed erasure leaves the row and prevents undelete while permitting a retry", async () => {
    const f = fixture();
    f.store.markAccountDisabled(f.row.id, { eraseAfterMs: 0 }).unwrap();
    f.account.deleteAll.mockRejectedValueOnce(new Error("storage unavailable"));
    await expect(
      eraseDueAccounts(f.store, f.env, ctx, f.storage)
    ).rejects.toThrow("Account erasure failed");
    expect(f.store.getAccount(f.row.id).unwrap().erasing).toBe(true);
    expect(f.store.undeleteAccount(f.row.id).isErr()).toBe(true);
    await eraseDueAccounts(f.store, f.env, ctx, f.storage);
    expect(f.store.getAccount(f.row.id).isErr()).toBe(true);
  });
  test("hold blocks due erasure", async () => {
    const f = fixture();
    f.store.markAccountDisabled(f.row.id, { eraseAfterMs: 0 }).unwrap();
    f.store.setHold(f.row.id, true).unwrap();
    await eraseDueAccounts(f.store, f.env, ctx, f.storage);
    expect(f.env.MAIL.list).not.toHaveBeenCalled();
    expect(f.store.getAccount(f.row.id).isOk()).toBe(true);
  });
  test("bounds erasure work and rotates past failed Accounts on the next alarm", async () => {
    const f = fixture();
    for (let i = 0; i < 8; i += 1) {
      place(
        f.store,
        f.store.createSharedAccount({ name: `team-${i}` }).unwrap().id
      );
    }
    const ids = f.store
      .listAccounts()
      .map(({ id }) => id)
      .toSorted();
    for (const id of ids) {
      f.store.markAccountDisabled(id, { eraseAfterMs: 0 }).unwrap();
    }
    const last = ids.at(-1);
    vi.mocked(f.env.MAIL.list).mockImplementation(({ prefix } = {}) => {
      if (prefix !== `acct/${last}/`) {
        return Promise.reject(new Error("R2 unavailable"));
      }
      return Promise.resolve({
        delimitedPrefixes: [],
        objects: [],
        truncated: false,
      });
    });
    await expect(
      eraseDueAccounts(f.store, f.env, ctx, f.storage)
    ).rejects.toThrow("Account erasure failed");
    expect(f.env.MAIL.list).toHaveBeenCalledTimes(8);
    expect(f.account.deleteAll).not.toHaveBeenCalled();
    await expect(
      eraseDueAccounts(f.store, f.env, ctx, f.storage)
    ).rejects.toThrow("Account erasure failed");
    expect(f.env.MAIL.list).toHaveBeenCalledTimes(16);
    expect(f.account.deleteAll).toHaveBeenCalledOnce();
    expect(f.store.getAccount(last ?? "").isErr()).toBe(true);
  });
});

describe("Directory erasure recheck", () => {
  test("clears an erased Account's prefix once more after the recheck delay, then forgets it", async () => {
    const f = fixture();
    f.store.markAccountDisabled(f.row.id, { eraseAfterMs: 0 }).unwrap();
    // Read before the erasure, which records its own time: a clock tick between them is harmless.
    const erasedAt = Date.now();
    await eraseDueAccounts(f.store, f.env, ctx, f.storage);
    expect(f.store.getAccount(f.row.id).isErr()).toBe(true);
    expect(f.env.MAIL.list).toHaveBeenCalledOnce();
    // A message whose object landed after the first sweep.
    vi.mocked(f.env.MAIL.list).mockClear();
    expect(
      await recheckErasedAccounts(f.storage, f.env, erasedAt)
    ).toBeGreaterThanOrEqual(erasedAt + ERASE_RECHECK);
    expect(f.env.MAIL.list).not.toHaveBeenCalled();
    const due = erasedAt + ERASE_RECHECK + 1000;
    expect(await recheckErasedAccounts(f.storage, f.env, due)).toBeNull();
    expect(f.env.MAIL.list).toHaveBeenCalledWith({
      limit: 1000,
      prefix: `acct/${f.row.id}/`,
    });
    expect(f.env.MAIL.delete).toHaveBeenLastCalledWith([
      `acct/${f.row.id}/blob`,
    ]);
    // Idempotent and bounded: a later run has nothing left to recheck.
    vi.mocked(f.env.MAIL.list).mockClear();
    expect(await recheckErasedAccounts(f.storage, f.env, due)).toBeNull();
    expect(f.env.MAIL.list).not.toHaveBeenCalled();
    expect(await f.storage.get("jobs.eraseRecheck")).toBeUndefined();
  });
  test("keeps a recheck whose prefix is still truncated or whose listing failed, for the next run", async () => {
    const f = fixture();
    f.store.markAccountDisabled(f.row.id, { eraseAfterMs: 0 }).unwrap();
    await eraseDueAccounts(f.store, f.env, ctx, f.storage);
    const due = Date.now() + ERASE_RECHECK + 1000;
    vi.mocked(f.env.MAIL.list).mockClear();
    vi.mocked(f.env.MAIL.list).mockResolvedValue({
      delimitedPrefixes: [],
      objects: [{ key: `acct/${f.row.id}/late` }],
      truncated: true,
    } as never);
    expect(await recheckErasedAccounts(f.storage, f.env, due)).toBe(due);
    // At most one bounded batch of pages per run.
    expect(f.env.MAIL.list).toHaveBeenCalledTimes(8);
    vi.mocked(f.env.MAIL.list).mockRejectedValueOnce(new Error("R2 down"));
    await expect(recheckErasedAccounts(f.storage, f.env, due)).rejects.toThrow(
      "R2 down"
    );
    vi.mocked(f.env.MAIL.list).mockResolvedValue({
      delimitedPrefixes: [],
      objects: [],
      truncated: false,
    } as never);
    expect(await recheckErasedAccounts(f.storage, f.env, due)).toBeNull();
  });
  test("a recheck that fails for one Account still clears the others, then throws", async () => {
    const f = fixture();
    const due = Date.now();
    await f.storage.put("jobs.eraseRecheck", { failing: due, other: due });
    vi.mocked(f.env.MAIL.list).mockImplementation((options) =>
      options?.prefix === "acct/failing/"
        ? Promise.reject(new Error("r2Stalled"))
        : Promise.resolve({
            delimitedPrefixes: [],
            objects: [],
            truncated: false,
          } as never)
    );
    await expect(recheckErasedAccounts(f.storage, f.env, due)).rejects.toThrow(
      "r2Stalled"
    );
    expect(f.env.MAIL.list).toHaveBeenCalledWith({
      limit: 1000,
      prefix: "acct/other/",
    });
    expect(await f.storage.get("jobs.eraseRecheck")).toEqual({ failing: due });
  });
  test("the job wakes for a pending recheck sooner than its next tick", async () => {
    const f = fixture();
    f.store.markAccountDisabled(f.row.id, { eraseAfterMs: 0 }).unwrap();
    const erasedAt = Date.now();
    await eraseDueAccounts(f.store, f.env, ctx, f.storage);
    // A run a minute later: the next tick would be five minutes on, the recheck is due in four.
    const now = erasedAt + 60_000;
    await runDirectoryJobs(f.store, f.storage, f.env, ctx, now);
    const next = (await f.storage.get("jobs.nextWakeAt")) as number;
    expect(next).toBeGreaterThanOrEqual(erasedAt + ERASE_RECHECK);
    expect(next).toBeLessThan(now + ERASE_RECHECK - 50_000);
  });
  test("a failed erasure is retried within half a minute, not at the next tick", async () => {
    const f = fixture();
    f.store.markAccountDisabled(f.row.id, { eraseAfterMs: 0 }).unwrap();
    f.account.deleteAll.mockRejectedValueOnce(new Error("storage unavailable"));
    await expect(
      runDirectoryJobs(f.store, f.storage, f.env, ctx, f.now)
    ).rejects.toThrow("Account erasure failed");
    expect(await f.storage.get("jobs.nextWakeAt")).toBe(f.now + 30_000);
  });
});

describe("Directory maintenance", () => {
  test("continues reconciliation after a failed Domain and resumes a bounded batch", async () => {
    const f = fixture();
    for (let i = 0; i < 10; i += 1) {
      f.store.addDomain(`example${i}.com`, "zone").unwrap();
    }
    const services = {
      alerts: () => Promise.resolve([]),
      metrics: recordingMetrics(),
      reconcile: vi.fn(() => Promise.resolve({ error: null })),
    };
    services.reconcile.mockRejectedValueOnce(new Error("API unavailable"));
    await runDirectoryJobs(f.store, f.storage, f.env, ctx, f.now, services);
    expect(services.reconcile).toHaveBeenCalledTimes(8);
    expect(
      services.metrics.points
        .filter((point) => point.metric === "domainReconcile")
        .map((point) => `${point.domain}:${point.outcome}`)
    ).toEqual([
      "example0.com:failed",
      ...[1, 2, 3, 4, 5, 6, 7].map((i) => `example${i}.com:clean`),
    ]);
    expect(services.metrics.points.at(-1)).toMatchObject({
      metric: "jobs",
      outcome: "done",
      reason: "directory",
      value: expect.any(Number),
    });
    expect(await f.storage.get("jobs.nextWakeAt")).toBe(f.now + 1000);
    await runDirectoryJobs(
      f.store,
      f.storage,
      f.env,
      ctx,
      f.now + 1000,
      services
    );
    expect(services.reconcile).toHaveBeenCalledTimes(10);
    expect(await f.storage.get("jobs.reconcileCursor")).toBe(0);
  });
  test("sweeps past a failed target with bounded work and persists retries", async () => {
    const f = fixture();
    for (let i = 0; i < 19; i += 1) {
      place(
        f.store,
        f.store.createSharedAccount({ name: `team-${i}` }).unwrap().id
      );
    }
    f.account.ping.mockRejectedValueOnce(new Error("migration failed"));
    await runDirectoryJobs(f.store, f.storage, f.env, ctx, f.now);
    expect(f.account.ping).toHaveBeenCalledTimes(2);
    await runDirectoryJobs(f.store, f.storage, f.env, ctx, f.now + 3_600_000);
    expect(f.account.ping).toHaveBeenCalledTimes(10);
    expect(await f.storage.get("jobs.nextWakeAt")).toBe(f.now + 3_601_000);
    await runDirectoryJobs(f.store, f.storage, f.env, ctx, f.now + 3_601_000);
    expect(f.account.ping).toHaveBeenCalledTimes(18);
    await runDirectoryJobs(f.store, f.storage, f.env, ctx, f.now + 3_602_000);
    expect(f.account.ping).toHaveBeenCalledTimes(21);
    expect(await f.storage.get("jobs.sweepFailed")).toBe(false);
  });
  test("prunes and reconciles at their intervals and resumes deployment sweeps", async () => {
    const f = fixture();
    f.store.addDomain("example.com", "zone").unwrap();
    const expire = (key: string) =>
      f.db.run(
        `INSERT INTO idempotency_keys (actorUserId, key, fingerprint, status, body, expiresAt)
         VALUES ('admin', ?, '', 200, '', ?)`,
        key,
        f.now
      );
    const unpruned = () =>
      f.db
        .exec<{ key: string }>("SELECT key FROM idempotency_keys ORDER BY key")
        .map(({ key }) => key);
    expire("first");
    const services = {
      alerts: vi.fn(() => Promise.resolve([])),
      reconcile: vi.fn(() => Promise.resolve({ error: null })),
    };
    await runDirectoryJobs(f.store, f.storage, f.env, ctx, f.now, services);
    expect(unpruned()).toEqual([]);
    expire("second");
    await runDirectoryJobs(
      f.store,
      f.storage,
      f.env,
      ctx,
      f.now + 300_000,
      services
    );
    expect(unpruned()).toEqual(["second"]);
    expect(services.reconcile).toHaveBeenCalledTimes(1);
    expect(f.account.ping).toHaveBeenCalledTimes(1);
    f.store.setSetting("deployment.version", "next", null);
    await runDirectoryJobs(
      f.store,
      f.storage,
      f.env,
      ctx,
      f.now + 3_600_000,
      services
    );
    expect(unpruned()).toEqual([]);
    expect(f.account.ping).toHaveBeenCalledTimes(2);
  });
  test("settings snapshots merge Account overrides and only enable ready sending Domains", () => {
    const f = fixture();
    const domain = f.store.addDomain("example.com", "zone").unwrap();
    for (const status of ["routing", "routed"] as const) {
      f.store.recordDomainStep(domain.id, { name: status, status }).unwrap();
    }
    f.store.addAddress("team@example.com", f.row.id).unwrap();
    f.store.setSetting("quota.softBytes", 1000, null);
    f.store
      .setAccountSettings(f.row.id, {
        quotaSoftBytes: 500,
        spamThresholds: { spam: 8, suspicious: 2 },
      })
      .unwrap();
    f.store.setHold(f.row.id, true).unwrap();
    expect(settingsSnapshot(f.store, f.row.id)).toMatchObject({
      addresses: ["team@example.com"],
      hold: true,
      quotaSoftBytes: 500,
      sendingDomains: [],
      spamThresholds: { spam: 8, suspicious: 2 },
    });
    for (const status of ["sending", "ready"] as const) {
      f.store.recordDomainStep(domain.id, { name: status, status }).unwrap();
    }
    expect(settingsSnapshot(f.store, f.row.id)?.sendingDomains).toEqual([
      "example.com",
    ]);
  });
});

const RAW_BACKUP_KEY = Uint8Array.from({ length: 32 }, (_, i) => i);
const BACKUP_KEY = btoa(String.fromCodePoint(...RAW_BACKUP_KEY));

describe("Directory alerts, backups and Domain follow-ups", () => {
  test("mails every Operator and posts the webhook once per condition per hour", async () => {
    const f = fixture();
    const domain = f.store.addDomain("example.com", "zone").unwrap();
    for (const status of ["routing", "routed"] as const) {
      f.store.recordDomainStep(domain.id, { name: status, status }).unwrap();
    }
    const created = f.store
      .createUser({
        address: "op@example.com",
        externalIdentity: "op@ext.example",
        isOperator: true,
      })
      .unwrap();
    expect(created.user.isOperator).toBe(true);
    f.store.setSetting("alerts.from", "alerts@example.com", null);
    f.store.setSetting("alertWebhookUrl", "https://hooks.example/alert", null);
    f.store.setAccountSettings(f.row.id, { sendingSuspended: true }).unwrap();
    const webhook = vi.fn((_url: string, _init: RequestInit) =>
      Promise.resolve(new Response(null, { status: 204 }))
    );
    vi.stubGlobal("fetch", webhook);
    const sendMail = vi.fn(() => Promise.resolve());
    const services = {
      alerts: () => Promise.resolve(["sendFailures"]),
      reconcile: () => Promise.resolve(null),
      sendMail,
    };
    try {
      await runDirectoryJobs(
        f.store,
        f.storage,
        f.env,
        ctx,
        f.now,
        services,
        f.db
      );
      await runDirectoryJobs(
        f.store,
        f.storage,
        f.env,
        ctx,
        f.now + 300_000,
        services,
        f.db
      );
      expect(webhook).toHaveBeenCalledOnce();
      expect(JSON.parse(String(webhook.mock.calls[0]?.[1].body))).toMatchObject(
        {
          // The fixture has no BACKUP_KEY, so the nightly backup fails and alerts too.
          conditions: [
            "sendFailures",
            "directoryBackupFailed",
            `suspended:${f.row.id}`,
          ],
        }
      );
      expect(sendMail).toHaveBeenCalledOnce();
      expect(sendMail).toHaveBeenCalledWith(
        expect.objectContaining({
          from: "alerts@example.com",
          text: expect.stringContaining(`suspended:${f.row.id}`),
          to: "op@ext.example",
        })
      );
      await runDirectoryJobs(
        f.store,
        f.storage,
        f.env,
        ctx,
        f.now + 3_600_000,
        services,
        f.db
      );
      expect(webhook).toHaveBeenCalledTimes(2);
      expect(sendMail).toHaveBeenCalledTimes(2);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  test("raises mailHostUnreachable when the mail host fails two probes in a row", async () => {
    const f = fixture();
    f.store.setSetting("alertWebhookUrl", "https://hooks.example/alert", null);
    f.store.setSetting("mail.host", "mail.example.com", null);
    f.store.setSetting("imap.enabled", true, null);
    const webhook = vi.fn((_url: string, _init: RequestInit) =>
      Promise.resolve(new Response(null, { status: 204 }))
    );
    vi.stubGlobal("fetch", webhook);
    vi.spyOn(console, "error").mockImplementation(() => {});
    const connect = vi.fn(() => {
      throw new Error("proxy request failed");
    });
    const services = {
      alerts: () => Promise.resolve([]),
      connect,
      reconcile: () => Promise.resolve(null),
    };
    try {
      await runDirectoryJobs(f.store, f.storage, f.env, ctx, f.now, services);
      expect(webhook).not.toHaveBeenCalled();
      await runDirectoryJobs(
        f.store,
        f.storage,
        f.env,
        ctx,
        f.now + 300_000,
        services
      );
      expect(webhook).toHaveBeenCalledOnce();
      expect(JSON.parse(String(webhook.mock.calls[0]?.[1].body))).toMatchObject(
        { conditions: ["mailHostUnreachable:993:connectFailed"] }
      );
      expect(connect).toHaveBeenCalledTimes(2);
    } finally {
      vi.unstubAllGlobals();
      vi.restoreAllMocks();
    }
  });

  test("probes no mail host behind Spectrum", async () => {
    const f = fixture();
    f.store.setSetting("alertWebhookUrl", "https://hooks.example/alert", null);
    f.store.setSetting("mail.host", "mail.example.com", null);
    f.store.setSetting("imap.enabled", true, null);
    const webhook = vi.fn((_url: string, _init: RequestInit) =>
      Promise.resolve(new Response(null, { status: 204 }))
    );
    vi.stubGlobal("fetch", webhook);
    const connect = vi.fn(() => {
      throw new Error("proxy request failed");
    });
    const services = {
      alerts: () => Promise.resolve([]),
      connect,
      reconcile: () => Promise.resolve(null),
    };
    const env = { ...f.env, SPECTRUM_EDGE_TLS: "1" };
    try {
      await runDirectoryJobs(f.store, f.storage, env, ctx, f.now, services);
      await runDirectoryJobs(
        f.store,
        f.storage,
        env,
        ctx,
        f.now + 300_000,
        services
      );
      expect(connect).not.toHaveBeenCalled();
      expect(webhook).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  test("raises the retry backlog, metricsUnavailable and a performance regression only after two evaluations in a row", async () => {
    const f = fixture();
    f.store.setSetting("alertWebhookUrl", "https://hooks.example/alert", null);
    const webhook = vi.fn((_url: string, _init: RequestInit) =>
      Promise.resolve(new Response(null, { status: 204 }))
    );
    vi.stubGlobal("fetch", webhook);
    const found: string[][] = [
      [
        "deliveryRetryBacklog",
        "metricsUnavailable",
        "sqliteFull",
        "performanceRegression",
      ],
      ["metricsUnavailable"],
      ["deliveryRetryBacklog", "performanceRegression"],
      ["deliveryRetryBacklog", "performanceRegression"],
    ];
    const services = {
      alerts: () => Promise.resolve(found.shift() ?? []),
      reconcile: () => Promise.resolve(null),
    };
    const raised = () =>
      webhook.mock.calls.map(
        (call) =>
          (JSON.parse(String(call[1].body)) as { conditions: string[] })
            .conditions
      );
    try {
      for (let tick = 0; tick < 4; tick += 1) {
        // Each tick reads the state the previous one left.
        // oxlint-disable-next-line no-await-in-loop
        await runDirectoryJobs(
          f.store,
          f.storage,
          f.env,
          ctx,
          f.now + tick * 300_000,
          services,
          f.db
        );
      }
      // Each tick's webhook body, less the fixture's own backup failure.
      expect(
        raised().map((conditions) =>
          conditions.filter(
            (condition) => condition !== "directoryBackupFailed"
          )
        )
      ).toEqual([
        ["sqliteFull"],
        ["metricsUnavailable"],
        ["deliveryRetryBacklog", "performanceRegression"],
      ]);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  test("counts the pass as failed when an alert channel fails", async () => {
    const f = fixture();
    f.store.setSetting("alertWebhookUrl", "https://hooks.example/alert", null);
    vi.stubGlobal("fetch", () =>
      Promise.resolve(new Response(null, { status: 500 }))
    );
    const services = {
      alerts: () => Promise.resolve(["sqliteFull"]),
      metrics: recordingMetrics(),
      reconcile: () => Promise.resolve(null),
    };
    try {
      await expect(
        runDirectoryJobs(f.store, f.storage, f.env, ctx, f.now, services, f.db)
      ).rejects.toThrow();
      expect(services.metrics.points.at(-1)).toMatchObject({
        metric: "jobs",
        outcome: "failed",
        reason: "directory",
      });
    } finally {
      vi.unstubAllGlobals();
    }
  });

  test("a webhook that never answers times out, and the alert mail and the next run still go", async () => {
    const f = fixture();
    const domain = f.store.addDomain("example.com", "zone").unwrap();
    for (const status of ["routing", "routed"] as const) {
      f.store.recordDomainStep(domain.id, { name: status, status }).unwrap();
    }
    f.store
      .createUser({
        address: "op@example.com",
        externalIdentity: "op@ext.example",
        isOperator: true,
      })
      .unwrap();
    f.store.setSetting("alerts.from", "alerts@example.com", null);
    f.store.setSetting("alertWebhookUrl", "https://hooks.example/alert", null);
    // A destination that accepts the connection and never answers: only the signal ends it.
    const webhook = vi.fn(
      (_url: string, init: RequestInit) =>
        // oxlint-disable-next-line promise/avoid-new -- a destination that answers only by being aborted
        new Promise<Response>((_resolve, reject) => {
          init.signal?.addEventListener("abort", () =>
            reject(init.signal?.reason)
          );
        })
    );
    vi.stubGlobal("fetch", webhook);
    // The post-deploy pass is over, so this run sends no ping, whose deadline is also 10 s.
    await f.storage.put("jobs.sweepPass", {
      cursor: null,
      done: 0,
      exhausted: false,
      retryAt: f.now + 3_600_000,
      start: f.now,
      total: 0,
      version: "initial",
    });
    // The webhook's 10 s deadline runs in 5 ms; every other timer keeps its delay.
    const realSetTimeout = globalThis.setTimeout;
    const deadlines: number[] = [];
    const timeout = vi.spyOn(globalThis, "setTimeout").mockImplementation(((
      handler: () => void,
      ms?: number
    ) => {
      if (ms === 10_000) {
        deadlines.push(ms);
        return realSetTimeout(handler, 5);
      }
      return realSetTimeout(handler, ms);
    }) as typeof setTimeout);
    const sendMail = vi.fn(() => Promise.resolve());
    const services = {
      alerts: () => Promise.resolve(["sqliteFull"]),
      metrics: recordingMetrics(),
      reconcile: () => Promise.resolve(null),
      sendMail,
    };
    try {
      await expect(
        runDirectoryJobs(f.store, f.storage, f.env, ctx, f.now, services, f.db)
      ).rejects.toThrow("did not answer within 10 s");
      expect(deadlines).toEqual([10_000]);
      expect(sendMail).toHaveBeenCalledOnce();
      expect(services.metrics.points.at(-1)).toMatchObject({
        metric: "jobs",
        outcome: "failed",
        reason: "directory",
      });
      // The failed channel is retried on the next alert tick; the mail already sent is not.
      await expect(
        runDirectoryJobs(
          f.store,
          f.storage,
          f.env,
          ctx,
          f.now + 300_000,
          services,
          f.db
        )
      ).rejects.toThrow("did not answer");
      expect(webhook).toHaveBeenCalledTimes(2);
      expect(sendMail).toHaveBeenCalledOnce();
    } finally {
      timeout.mockRestore();
      vi.unstubAllGlobals();
    }
  });

  test("cancels a streaming webhook response body unread, on success and on failure", async () => {
    const f = fixture();
    f.store.setSetting("alertWebhookUrl", "https://hooks.example/alert", null);
    const cancelled: number[] = [];
    let status = 200;
    vi.stubGlobal("fetch", () => {
      const answered = status;
      // A body that would stream forever if anyone read it.
      const body = new ReadableStream<Uint8Array>({
        cancel: () => {
          cancelled.push(answered);
        },
        pull: (controller) => {
          controller.enqueue(new Uint8Array(1024));
        },
      });
      return Promise.resolve(new Response(body, { status: answered }));
    });
    const services = {
      alerts: () => Promise.resolve(["sqliteFull"]),
      reconcile: () => Promise.resolve(null),
    };
    try {
      await runDirectoryJobs(
        f.store,
        f.storage,
        f.env,
        ctx,
        f.now,
        services,
        f.db
      );
      status = 500;
      await f.storage.delete(["jobs.alertAt", "jobs.alertsSent"]);
      await expect(
        runDirectoryJobs(f.store, f.storage, f.env, ctx, f.now, services, f.db)
      ).rejects.toThrow("webhook failed");
      expect(cancelled).toEqual([200, 500]);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  test("a webhook body whose cancel fails changes neither a success nor a failure", async () => {
    const f = fixture();
    f.store.setSetting("alertWebhookUrl", "https://hooks.example/alert", null);
    let status = 200;
    vi.stubGlobal("fetch", () => {
      const body = new ReadableStream<Uint8Array>({
        cancel: () => Promise.reject(new Error("cancel failed")),
      });
      return Promise.resolve(new Response(body, { status }));
    });
    const services = {
      alerts: () => Promise.resolve(["sqliteFull"]),
      reconcile: () => Promise.resolve(null),
    };
    try {
      await runDirectoryJobs(
        f.store,
        f.storage,
        f.env,
        ctx,
        f.now,
        services,
        f.db
      );
      expect(await f.storage.get("jobs.alertsSent")).toHaveProperty(
        "webhook:sqliteFull"
      );
      status = 500;
      await f.storage.delete(["jobs.alertAt", "jobs.alertsSent"]);
      await expect(
        runDirectoryJobs(f.store, f.storage, f.env, ctx, f.now, services, f.db)
      ).rejects.toThrow("Directory alert webhook failed");
    } finally {
      vi.unstubAllGlobals();
    }
  });

  test("never follows a webhook redirect and refuses a stored webhook URL that is not plain https", async () => {
    const f = fixture();
    f.store.setAccountSettings(f.row.id, { sendingSuspended: true }).unwrap();
    const webhook = vi.fn((_url: string, _init: RequestInit) =>
      Promise.resolve(
        new Response(null, {
          headers: { location: "https://elsewhere.example/" },
          status: 302,
        })
      )
    );
    vi.stubGlobal("fetch", webhook);
    const services = {
      alerts: () => Promise.resolve([]),
      reconcile: () => Promise.resolve(null),
    };
    try {
      f.store.setSetting(
        "alertWebhookUrl",
        "https://hooks.example/alert",
        null
      );
      await expect(
        runDirectoryJobs(f.store, f.storage, f.env, ctx, f.now, services, f.db)
      ).rejects.toThrow("redirect");
      expect(webhook).toHaveBeenCalledOnce();
      expect(webhook.mock.calls[0]?.[1].redirect).toBe("manual");

      // Written around validation, as a row from before it existed would be: never posted.
      for (const url of [
        "http://hooks.example/alert",
        "https://user:pass@hooks.example/alert",
      ]) {
        webhook.mockClear();
        // oxlint-disable-next-line no-await-in-loop -- each URL is one alert run in turn
        await f.storage.delete(["jobs.alertAt", "jobs.alertsSent"]);
        f.store.setSetting("alertWebhookUrl", url, null);
        // oxlint-disable-next-line no-await-in-loop -- each URL is one alert run in turn
        await expect(
          runDirectoryJobs(
            f.store,
            f.storage,
            f.env,
            ctx,
            f.now,
            services,
            f.db
          )
        ).rejects.toThrow("https: URL without credentials");
        expect(webhook).not.toHaveBeenCalled();
      }
    } finally {
      vi.unstubAllGlobals();
    }
  });

  test("writes a CBY1 backup nightly and skips an unchanged Directory", async () => {
    const f = fixture();
    const bucket = new FakeBucket({ minPart: 0 });
    const env = {
      ...f.env,
      BACKUP_KEY,
      MAIL: bucket,
    } as unknown as Env;
    const services = {
      alerts: () => Promise.resolve([]),
      metrics: recordingMetrics(),
      reconcile: () => Promise.resolve(null),
    };
    const day = (offset: number) =>
      new Date(f.now + offset * 86_400_000).toISOString().slice(0, 10);
    await runDirectoryJobs(f.store, f.storage, env, ctx, f.now, services, f.db);
    expect([...bucket.objects.keys()]).toEqual([
      `directory/backup/${day(0)}.jsonl.gz`,
    ]);
    const lines = await decodeCby1(
      bucket.bytes(`directory/backup/${day(0)}.jsonl.gz`) ?? new Uint8Array(),
      RAW_BACKUP_KEY,
      "directory",
      day(0)
    );
    expect(lines[0]).toMatchObject({
      kind: "directory",
      schemaVersion: expect.any(Number),
      workerSchemaVersion: expect.any(Number),
    });
    expect(lines).toContainEqual(
      expect.objectContaining({
        row: expect.objectContaining({ id: f.row.id }),
        table: "accounts",
      })
    );
    expect(await f.storage.get("jobs.backupState")).toBeUndefined();
    // The next night with no change uploads and aborts, writing nothing; a change is backed up.
    await runDirectoryJobs(
      f.store,
      f.storage,
      env,
      ctx,
      f.now + 86_400_000,
      services,
      f.db
    );
    expect(bucket.objects.has(`directory/backup/${day(1)}.jsonl.gz`)).toBe(
      false
    );
    expect(
      [...bucket.uploads.values()].map((upload) => upload.state === "aborted")
    ).toEqual([false, true]);
    f.store.setSetting("spam.suspicious", 4, null);
    await runDirectoryJobs(
      f.store,
      f.storage,
      env,
      ctx,
      f.now + 2 * 86_400_000,
      services,
      f.db
    );
    expect(bucket.objects.has(`directory/backup/${day(2)}.jsonl.gz`)).toBe(
      true
    );
    expect(await f.storage.get("jobs.backupFailed")).toBe(false);
    expect(
      services.metrics.points
        .filter((point) => point.metric === "backups")
        .map((point) => `${point.reason}:${point.outcome}`)
    ).toEqual(["directory:written", "directory:skipped", "directory:written"]);
  });

  test("restarts a Directory backup whose multipart upload R2 no longer has", async () => {
    const f = fixture();
    const bucket = new FakeBucket({ minPart: 0 });
    let lose = true;
    const losing = {
      createMultipartUpload: (key: string, options?: R2MultipartOptions) =>
        bucket.createMultipartUpload(key, options),
      resumeMultipartUpload: (key: string, uploadId: string) => ({
        ...bucket.resumeMultipartUpload(key, uploadId),
        uploadPart: (partNumber: number, value: Uint8Array) =>
          lose
            ? Promise.reject(
                new Error(
                  "uploadPart: The specified multipart upload does not exist. (10024)"
                )
              )
            : bucket
                .resumeMultipartUpload(key, uploadId)
                .uploadPart(partNumber, value),
      }),
    };
    const env = {
      ...f.env,
      BACKUP_KEY,
      MAIL: losing,
    } as unknown as Env;
    const services = {
      alerts: () => Promise.resolve([]),
      reconcile: () => Promise.resolve(null),
    };
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    await runDirectoryJobs(f.store, f.storage, env, ctx, f.now, services, f.db);
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining("directoryBackupRestarted")
    );
    // The lost upload's position is dropped and the next slice is due at once, not tomorrow.
    expect(await f.storage.get("jobs.backupState")).toBeUndefined();
    expect(await f.storage.get("jobs.nextWakeAt")).toBe(f.now + 1000);
    lose = false;
    await runDirectoryJobs(
      f.store,
      f.storage,
      env,
      ctx,
      f.now + 1000,
      services,
      f.db
    );
    expect(bucket.counts.multiparts).toBe(2);
    expect(
      bucket.objects.has(
        `directory/backup/${new Date(f.now).toISOString().slice(0, 10)}.jsonl.gz`
      )
    ).toBe(true);
    warn.mockRestore();
  });

  test("measures a Directory backup's abandonment age from when it started, not from its day", async () => {
    const f = fixture();
    const bucket = new FakeBucket({ minPart: 0 });
    const env = { ...f.env, BACKUP_KEY, MAIL: bucket } as unknown as Env;
    const services = {
      alerts: () => Promise.resolve([]),
      reconcile: () => Promise.resolve(null),
    };
    const DAY = 86_400_000;
    const date = new Date(f.now - 3 * DAY).toISOString().slice(0, 10);
    // Started at 23:59 of its day; 2 days and an hour later is past 3 days from midnight.
    const createdAt = Date.parse(`${date}T23:59:00Z`);
    const now = createdAt + 2 * DAY + 3_600_000;
    const state = await startDirectoryBackup(
      f.db,
      bucket as unknown as R2Bucket,
      BACKUP_KEY,
      createdAt
    );
    await f.storage.put("jobs.backupState", state);
    await f.storage.put("jobs.backupAt", now + DAY);

    await runDirectoryJobs(f.store, f.storage, env, ctx, now, services, f.db);

    expect(bucket.counts.multiparts).toBe(1);
    expect(bucket.uploads.get(state.uploadId)?.state).not.toBe("aborted");
    expect(bucket.objects.has(`directory/backup/${date}.jsonl.gz`)).toBe(true);
  });

  test("reconcile drift on a ready Domain queues settings for its Accounts", async () => {
    const f = fixture();
    const domain = f.store.addDomain("example.com", "zone").unwrap();
    for (const status of ["routing", "routed", "sending", "ready"] as const) {
      f.store.recordDomainStep(domain.id, { name: status, status }).unwrap();
    }
    f.store.addAddress("team@example.com", f.row.id).unwrap();
    const services = {
      alerts: () => Promise.resolve([]),
      reconcile: () =>
        Promise.resolve({ error: "Catch-all no longer targets this Worker" }),
    };
    await runDirectoryJobs(
      f.store,
      f.storage,
      f.env,
      ctx,
      f.now,
      services,
      f.db
    );
    expect(f.store.getDomain(domain.id).unwrap().status).toBe("degraded");
    expect(pendingEffects(f.db)).toEqual([
      expect.objectContaining({ accountId: f.row.id, kind: "settings" }),
    ]);
  });

  test("polls Domains waiting for routing every 30 seconds", async () => {
    const f = fixture();
    const domain = f.store.addDomain("example.com", "zone").unwrap();
    f.store
      .recordDomainStep(domain.id, {
        name: "enable-routing",
        status: "routing",
      })
      .unwrap();
    const resumeRouting = vi.fn(() => Promise.resolve(true));
    await runDirectoryJobs(
      f.store,
      f.storage,
      f.env,
      ctx,
      f.now,
      {
        alerts: () => Promise.resolve([]),
        reconcile: () => Promise.resolve(null),
        resumeRouting,
      },
      f.db
    );
    expect(resumeRouting).toHaveBeenCalledWith(
      expect.objectContaining({ id: domain.id })
    );
    expect(await f.storage.get("jobs.nextWakeAt")).toBe(f.now + 30_000);
  });
});

/** One `SQLITE_FULL` in the hour and an empty retry queue. */
const storageFullHour = (statement: string) =>
  Promise.resolve(
    statement.includes("deliveryQueue")
      ? []
      : [{ events: 1, metric: "sqliteFull", outcome: "full", reason: "" }]
  );

const refusing = () => Promise.reject(new MetricsQueryError(403, "forbidden"));

describe("Analytics Engine alerts", () => {
  test("raise nothing without the SQL API and only the active conditions with it", async () => {
    expect(
      await analyticsAlerts(null, "cubby_dev", Date.now(), "job", true)
    ).toEqual([]);
    expect(
      await analyticsAlerts(
        storageFullHour,
        "cubby_dev",
        Date.now(),
        "job",
        true
      )
    ).toEqual(["sqliteFull"]);
  });

  test("a failed query raises metricsUnavailable so a broken token cannot silence them", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    expect(
      await analyticsAlerts(refusing, "cubby_dev", Date.now(), "job", true)
    ).toEqual(["metricsUnavailable"]);
    expect(JSON.parse(String(error.mock.calls[0]?.[0]))).toEqual({
      outcome: "metricsQueryFailed",
      requestId: "job",
      status: 403,
    });
    error.mockRestore();
  });
});

describe("Accounts never used", () => {
  test("erasure clears R2 and the row, and creates no object to empty", async () => {
    const f = fixture();
    const unused = f.store.createSharedAccount({ name: "unused" }).unwrap();
    f.store.markAccountDisabled(f.row.id, { eraseAfterMs: 0 }).unwrap();
    f.store.markAccountDisabled(unused.id, { eraseAfterMs: 0 }).unwrap();
    await eraseDueAccounts(f.store, f.env, ctx, f.storage);
    expect(f.account.deleteAll).toHaveBeenCalledTimes(1);
    expect(f.store.getAccount(unused.id).isErr()).toBe(true);
    expect(f.store.getAccount(f.row.id).isErr()).toBe(true);
  });

  test("the post-deploy sweep pings only Accounts that have an object", async () => {
    const f = fixture();
    for (let i = 0; i < 3; i += 1) {
      f.store.createSharedAccount({ name: `unused-${i}` }).unwrap();
    }
    for (let at = 0; at < 4; at += 1) {
      // oxlint-disable-next-line no-await-in-loop -- one alarm run after another
      await runDirectoryJobs(
        f.store,
        f.storage,
        f.env,
        ctx,
        f.now + at * 3_600_000
      );
    }
    expect(f.account.ping).toHaveBeenCalledTimes(1);
  });
});

const HOUR = 3_600_000;
const TICK = 300_000;

/** Pings record the object they reach, `account:<id>` or `hub:<id>`; `failing` ones throw. */
const sweepFixture = (failing: (name: string) => boolean = () => false) => {
  const f = fixture();
  let next = 0;
  const store = new DirectoryStore(f.db, {
    newId: () => {
      next += 1;
      return `id-${String(next).padStart(5, "0")}`;
    },
    now: () => f.now,
  });
  const pinged: string[] = [];
  const ping = (name: string) => () => {
    pinged.push(name);
    return failing(name)
      ? Promise.reject(new Error("migration failed"))
      : Promise.resolve({ schemaVersion: 1 });
  };
  const env = {
    ...f.env,
    ACCOUNT: {
      get: (id: string) => ({ ping: ping(`account:${id}`) }),
      idFromName: (id: string) => id,
    },
    PUSH_HUB: {
      get: (id: string) => ({ ping: ping(`hub:${id}`) }),
      idFromName: (id: string) => id,
    },
  } as unknown as Env;
  return { ...f, env, pinged, store };
};
type SweepFixture = ReturnType<typeof sweepFixture>;

const sharedAccounts = (f: SweepFixture, count: number): string[] =>
  Array.from({ length: count }, (_, i) => {
    const { id } = f.store.createSharedAccount({ name: `team-${i}` }).unwrap();
    place(f.store, id);
    return id;
  });
const pass = (f: SweepFixture) =>
  f.storage.get<{ cursor: unknown; done: number }>("jobs.sweepPass");
const passOver = async (f: SweepFixture): Promise<boolean> => {
  const state = await pass(f);
  return state?.cursor === null;
};
const run = (f: SweepFixture, at: number) =>
  runDirectoryJobs(f.store, f.storage, f.env, ctx, at);

/**
 * Runs the job at each wake it asks for, calling `afterRun` after each run, until the pass is over;
 * returns the last run's time.
 */
const finishPass = async (
  f: SweepFixture,
  at: number,
  afterRun: () => Promise<void> = () => Promise.resolve(),
  runs = 0
): Promise<number> => {
  if (runs === 1000) {
    throw new Error("the pass never ended");
  }
  await run(f, at);
  await afterRun();
  if (await passOver(f)) {
    return at;
  }
  const next = await f.storage.get<number>("jobs.nextWakeAt");
  return finishPass(f, next ?? at + TICK, afterRun, runs + 1);
};
/** Runs the job `count` ticks after `at`, one after another; returns the last run's time. */
const runTicks = async (
  f: SweepFixture,
  at: number,
  count: number
): Promise<number> => {
  if (count === 0) {
    return at;
  }
  await run(f, at + TICK);
  return runTicks(f, at + TICK, count - 1);
};
const retryKeys = async (f: SweepFixture): Promise<string[]> => {
  const entries = await f.storage.list({ prefix: "jobs.sweepRetry:" });
  return [...entries.keys()];
};

describe("post-deploy sweep cursor", () => {
  test("covers every target once per pass, Accounts then Push hubs in id order, resuming from its cursor", async () => {
    const f = sweepFixture();
    const domain = f.store.addDomain("example.com", "zone").unwrap();
    for (const status of ["routing", "routed"] as const) {
      f.store.recordDomainStep(domain.id, { name: status, status }).unwrap();
    }
    const accounts = [f.row.id, ...sharedAccounts(f, 20)];
    const users = Array.from(
      { length: 4 },
      (_, i) =>
        f.store
          .createUser({
            address: `u${i}@example.com`,
            externalIdentity: `u${i}@ext.example`,
          })
          .unwrap().user.id
    );
    // 29 targets (21 Accounts in use, 4 Users and their unused Personal Accounts) over the hour:
    // the first run sweeps ceil(29 * 5 / 60) of them.
    await run(f, f.now);
    expect(f.pinged).toHaveLength(3);
    expect(await pass(f)).toMatchObject({
      cursor: { id: f.pinged[2]?.slice("account:".length), kind: "account" },
      done: 3,
    });
    // Mid-pass, the last Account goes and one is added after the cursor; a restarted object reads
    // only the saved pass, so a fresh store resumes it.
    const removed = accounts.toSorted().at(-1) ?? "";
    f.store.markAccountDisabled(removed, { eraseAfterMs: 0 }).unwrap();
    f.store.beginErasure(removed).unwrap();
    f.store.eraseAccount(removed).unwrap();
    const [added = ""] = sharedAccounts(f, 1);
    const restarted = {
      ...f,
      store: new DirectoryStore(f.db, { now: () => f.now }),
    };
    const ended = await finishPass(restarted, f.now + HOUR);
    const expected = [
      ...[...accounts.filter((id) => id !== removed), added]
        .toSorted()
        .map((id) => `account:${id}`),
      ...users.toSorted().map((id) => `hub:${id}`),
    ];
    expect(f.pinged).toEqual(expected);
    // The pass is over until the next deploy, which sweeps everything once more.
    await run(f, ended + TICK);
    expect(f.pinged).toHaveLength(expected.length);
    f.store.setSetting("deployment.version", "next", null);
    await finishPass(f, ended + 2 * TICK);
    expect(f.pinged.slice(expected.length)).toEqual(expected);
    expect(await f.storage.get("jobs.sweepFailed")).toBe(false);
  });

  test("skips a target added before its cursor", async () => {
    const f = sweepFixture();
    // Only ids the test names: id-00001 to id-00012.
    f.store.markAccountDisabled(f.row.id, { eraseAfterMs: 0 }).unwrap();
    f.store.beginErasure(f.row.id).unwrap();
    f.store.eraseAccount(f.row.id).unwrap();
    const accounts = sharedAccounts(f, 12);
    await run(f, f.now);
    expect(f.pinged).toEqual([`account:${accounts[0]}`]);
    const early = new DirectoryStore(f.db, {
      newId: () => "id-00000",
      now: () => f.now,
    });
    place(early, early.createSharedAccount({ name: "early" }).unwrap().id);
    await finishPass(f, f.now + HOUR);
    expect(f.pinged).toEqual(accounts.map((id) => `account:${id}`));
  });

  test("a ping that never answers fails its target at the placement deadline, and the pass goes on", async () => {
    vi.useFakeTimers();
    try {
      const f = sweepFixture();
      const [stalled = ""] = [f.row.id, ...sharedAccounts(f, 20)].toSorted();
      const env = {
        ...f.env,
        ACCOUNT: {
          get: (id: string) =>
            id === stalled
              ? {
                  ping: () => {
                    f.pinged.push(`account:${id}`);
                    // oxlint-disable-next-line promise/avoid-new -- a ping that never answers
                    return new Promise(() => {});
                  },
                }
              : f.env.ACCOUNT.get(id as unknown as DurableObjectId),
          idFromName: (id: string) => id,
        },
      } as unknown as Env;
      // 21 targets: the first run sweeps two, the stalled one first.
      const done = runDirectoryJobs(f.store, f.storage, env, ctx, f.now);
      await vi.advanceTimersByTimeAsync(PLACEMENT_DEADLINE_MS - 1);
      expect(f.pinged).toEqual([`account:${stalled}`]);
      await vi.advanceTimersByTimeAsync(1);
      await done;
      expect(f.pinged).toHaveLength(2);
      expect(await retryKeys(f)).toEqual([
        `jobs.sweepRetry:account:${stalled}`,
      ]);
    } finally {
      vi.useRealTimers();
    }
  });

  test("a successful ping drops a retry entry that a run cut short left behind", async () => {
    const f = sweepFixture();
    const sorted = [f.row.id, ...sharedAccounts(f, 20)].toSorted();
    // 21 targets: the first run sweeps two.
    await run(f, f.now);
    expect(f.pinged).toHaveLength(2);
    // A run that stored the failure of the sixth but not the cursor past it.
    const stale = sorted[5] ?? "";
    await f.storage.put(`jobs.sweepRetry:account:${stale}`, {
      attempts: 1,
      target: { id: stale, kind: "account" },
    });
    // The next run pings the third to the tenth; the pass is not over, so no retry runs.
    await run(f, f.now + HOUR);
    expect(f.pinged).toContain(`account:${stale}`);
    expect(await passOver(f)).toBe(false);
    expect(await retryKeys(f)).toEqual([]);
    expect(await f.storage.get("jobs.sweepFailed")).toBe(false);
  });

  test.each([20, 2000])(
    "keeps its saved state the same small size with %i targets, all failing",
    async (count) => {
      const f = sweepFixture(() => true);
      sharedAccounts(f, count - 1);
      const put = f.storage.put.bind(f.storage) as (
        key: string,
        value: unknown
      ) => Promise<void>;
      let written = 0;
      f.storage.put = ((key: string, value: unknown) => {
        written += key.length + JSON.stringify(value).length;
        return put(key, value);
      }) as typeof f.storage.put;
      let largestRun = 0;
      let largestPass = 0;
      await finishPass(f, f.now, async () => {
        largestRun = Math.max(largestRun, written);
        written = 0;
        const state = await pass(f);
        largestPass = Math.max(largestPass, JSON.stringify(state).length);
      });
      expect(new Set(f.pinged).size).toBe(count);
      expect(largestPass).toBeLessThan(220);
      // The pass, at most eight retry entries and the job's own state.
      expect(largestRun).toBeLessThan(2000);
      expect(await retryKeys(f)).toHaveLength(count);
      expect(await f.storage.get("jobs.sweepFailed")).toBe(true);
      // A deploy's pass drops every entry, 128 a call, and fails its first targets afresh.
      f.store.setSetting("deployment.version", "next", null);
      await run(f, f.now + 2 * HOUR);
      const left = await retryKeys(f);
      expect(left.length).toBeGreaterThan(0);
      expect(left.length).toBeLessThanOrEqual(8);
    }
  );

  test("tries a failed target three times at most, alerts until the next pass, which starts clean", async () => {
    let broken = "";
    const f = sweepFixture((name) => name === broken);
    const [first = ""] = sharedAccounts(f, 2);
    broken = `account:${first}`;
    const tries = () => f.pinged.filter((name) => name === broken).length;
    // The pass, its retry in the run that ends it and one more a tick later.
    let at = await runTicks(f, await finishPass(f, f.now), 4);
    expect(tries()).toBe(3);
    expect(await retryKeys(f)).toEqual([]);
    expect(await f.storage.get("jobs.sweepFailed")).toBe(true);
    // The next pass fails it twice, then a deploy starts one without its retry entry.
    f.store.setSetting("deployment.version", "v2", null);
    at = await finishPass(f, at + TICK);
    expect(tries()).toBe(5);
    expect(await retryKeys(f)).toEqual([`jobs.sweepRetry:account:${first}`]);
    broken = "";
    f.store.setSetting("deployment.version", "v3", null);
    await runTicks(f, await finishPass(f, at + 1000), 3);
    expect(f.pinged.filter((name) => name === `account:${first}`)).toHaveLength(
      6
    );
    expect(await retryKeys(f)).toEqual([]);
    expect(await f.storage.get("jobs.sweepFailed")).toBe(false);
  });
});
