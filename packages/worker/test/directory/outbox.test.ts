import { migrate } from "@cubby/directory";
import { openNodeDb } from "@cubby/sql/node";
import { afterEach, describe, expect, test, vi } from "vitest";

import {
  drainOutbox,
  enqueueEffects,
  pendingEffects,
} from "../../src/directory/outbox";

const databases: ReturnType<typeof openNodeDb>[] = [];
afterEach(() => {
  for (const db of databases.splice(0)) {
    db.close();
  }
});

const open = () => {
  const db = openNodeDb();
  databases.push(db);
  migrate(db);
  return db;
};

const unresolved = (): never => {
  throw new Error("Deferred promise resolved before initialization");
};

const deferred = () => {
  let release: () => void = unresolved;
  // oxlint-disable-next-line promise/avoid-new -- the test holds a push in flight explicitly
  const promise = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { promise, release: () => release() };
};

describe("Directory outbox", () => {
  test("coalesces pending settings pushes and keeps other effects", () => {
    const db = open();
    enqueueEffects(db, { affectedAccountIds: ["a", "a", "b"] }, 0);
    enqueueEffects(
      db,
      {
        affectedAccountIds: ["a"],
        createdGrants: [{ accountId: "b", userId: "v" }],
        removedAddresses: [{ accountId: "b", address: "x@example.com" }],
        revokedGrants: [{ accountId: "a", userId: "u" }],
        sharedAddresses: [{ accountId: "a", address: "team@example.com" }],
      },
      7
    );
    expect(pendingEffects(db).map((row) => row.kind)).toEqual([
      "settings",
      "settings",
      "revokeGrant",
      "newGrant",
      "removeIdentities",
      "startIdentity",
    ]);
    // Grant rows carry the time of the Grant change, so a retry forgets only older subscriptions.
    expect(pendingEffects(db)).toContainEqual(
      expect.objectContaining({ accountId: "b", at: 7, kind: "newGrant" })
    );
  });

  test("deletes delivered rows and backs off failed ones until a later drain", async () => {
    const db = open();
    enqueueEffects(
      db,
      {
        affectedAccountIds: ["a", "b"],
        revokedGrants: [{ accountId: "a", userId: "u" }],
      },
      0
    );
    let now = 1000;
    const settings = vi.fn((accountId: string) =>
      accountId === "b"
        ? Promise.reject(new Error("Account unavailable"))
        : Promise.resolve()
    );
    const handlers = {
      forgetSharee: vi.fn(() => Promise.resolve()),
      leftShares: vi.fn(() => Promise.resolve()),
      newGrant: vi.fn(() => Promise.resolve()),
      removeIdentities: vi.fn(() => Promise.resolve()),
      startIdentity: vi.fn(() => Promise.resolve()),
      revokeGrant: vi.fn(() => Promise.resolve()),
      routingRules: vi.fn(() => Promise.resolve()),
      settings,
    };
    expect(await drainOutbox(db, handlers, () => now)).toBe(1);
    expect(pendingEffects(db)).toEqual([
      expect.objectContaining({
        accountId: "b",
        attempts: 1,
        lastError: "Account unavailable",
      }),
    ]);
    // Not due yet: the 30 s backoff holds the row.
    now += 10_000;
    await drainOutbox(db, handlers, () => now);
    expect(settings).toHaveBeenCalledTimes(2);
    settings.mockImplementation(() => Promise.resolve());
    now += 30_000;
    expect(await drainOutbox(db, handlers, () => now)).toBe(0);
    expect(handlers.revokeGrant).toHaveBeenCalledWith("a", "u", 0);
  });

  test("an enqueue while a settings push is in flight keeps the row for the newer state", async () => {
    const db = open();
    enqueueEffects(db, { affectedAccountIds: ["a"] }, 0);
    // The snapshot a push carries is read when the handler runs; `state` stands in for the Directory.
    let state = "hold off";
    const delivered: string[] = [];
    const inFlight = deferred();
    const blocked = deferred();
    const handlers = {
      forgetSharee: () => Promise.resolve(),
      leftShares: () => Promise.resolve(),
      newGrant: () => Promise.resolve(),
      removeIdentities: () => Promise.resolve(),
      revokeGrant: () => Promise.resolve(),
      routingRules: () => Promise.resolve(),
      startIdentity: () => Promise.resolve(),
      settings: async () => {
        delivered.push(state);
        if (delivered.length === 1) {
          inFlight.release();
          await blocked.promise;
        }
      },
    };
    const draining = drainOutbox(db, handlers, () => 1);
    await inFlight.promise;
    // A hold is set and its push enqueued while the first push, carrying the old snapshot, is in flight.
    state = "hold on";
    enqueueEffects(db, { affectedAccountIds: ["a"] }, 1);
    blocked.release();
    // Before generations the delivered row was deleted here and "hold on" never reached the Account.
    expect(await draining).toBe(1);
    expect(pendingEffects(db)).toEqual([
      expect.objectContaining({
        accountId: "a",
        attempts: 0,
        kind: "settings",
      }),
    ]);
    expect(await drainOutbox(db, handlers, () => 2)).toBe(0);
    expect(delivered).toEqual(["hold off", "hold on"]);
  });

  test("a failed in-flight push is released for a retry and an unclaimed row still coalesces", async () => {
    const db = open();
    enqueueEffects(db, { affectedAccountIds: ["a"] }, 0);
    const settings = vi.fn(() => Promise.reject(new Error("down")));
    const handlers = {
      forgetSharee: () => Promise.resolve(),
      leftShares: () => Promise.resolve(),
      newGrant: () => Promise.resolve(),
      removeIdentities: () => Promise.resolve(),
      revokeGrant: () => Promise.resolve(),
      routingRules: () => Promise.resolve(),
      startIdentity: () => Promise.resolve(),
      settings,
    };
    expect(await drainOutbox(db, handlers, () => 0)).toBe(1);
    // A failed row backs off; a new enqueue adds a row due now rather than waiting on it.
    enqueueEffects(db, { affectedAccountIds: ["a"] }, 1);
    enqueueEffects(db, { affectedAccountIds: ["a"] }, 1);
    expect(pendingEffects(db).map((row) => row.attempts)).toEqual([1, 0]);
  });

  test("a Domain's rule sync is one row however many Address writes enqueue it", async () => {
    const db = open();
    enqueueEffects(db, { routingDomainIds: ["d1", "d1"] }, 0);
    enqueueEffects(db, { routingDomainIds: ["d1"] }, 0);
    enqueueEffects(db, { routingDomainIds: ["d2"] }, 0);
    expect(pendingEffects(db)).toEqual([
      expect.objectContaining({ domainId: "d1", kind: "routingRules" }),
      expect.objectContaining({ domainId: "d2", kind: "routingRules" }),
    ]);
    const synced: string[] = [];
    const handlers = {
      forgetSharee: () => Promise.resolve(),
      leftShares: () => Promise.resolve(),
      newGrant: () => Promise.resolve(),
      removeIdentities: () => Promise.resolve(),
      revokeGrant: () => Promise.resolve(),
      routingRules: (domainId: string) => {
        synced.push(domainId);
        return Promise.resolve();
      },
      settings: () => Promise.resolve(),
      startIdentity: () => Promise.resolve(),
    };
    expect(await drainOutbox(db, handlers, () => 1)).toBe(0);
    expect(synced).toEqual(["d1", "d2"]);
  });
});
