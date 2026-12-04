/// <reference types="@cloudflare/vitest-plugin/types" />
// The alert evaluation's Directory conditions, and the Directory job's reads on every run, read
// only the rows they name, counted with workerd's per-cursor rowsRead, and give what the full scans
// they replaced gave.
import { DirectoryStore } from "@cubby/directory";
import type { Db, JsonObject, SqlValue } from "@cubby/directory";
import { durableObjectDb } from "@cubby/sql/durable-object";
import { env, runInDurableObject } from "cloudflare:test";
import { expect, test } from "vitest";

import { internalContext } from "../../src/contracts";
import { localConditions } from "../../src/directory/jobs";
import { advanceMoves, stalledRecoveries } from "../../src/directory/moves";
import { pendingEffects } from "../../src/directory/outbox";
import { migrateWorkerTables } from "../../src/directory/worker-schema";
import type { Env } from "../../src/env";

const bindings = env as unknown as Env;

/** The scans `localConditions` and the alert mail ran before they became queries. */
const scannedConditions = (store: DirectoryStore, db: Db): string[] => [
  ...(pendingEffects(db).some((row) => row.attempts >= 3)
    ? ["adminSideEffectsFailing"]
    : []),
  ...store
    .listDomains()
    .filter((domain) => domain.status === "degraded")
    .map((domain) => `domain:${domain.name}`),
  ...store
    .listAccounts()
    .filter((row) => row.settings.sendingSuspended === true)
    .map((row) => `suspended:${row.id}`),
];
const scannedOperators = (store: DirectoryStore): string[] =>
  store
    .listUsers()
    .filter((user) => user.isOperator && !user.disabled)
    .map((user) => user.externalIdentity);

/** A Db whose reads record each statement's rows read and returned. */
const traced = (storage: DurableObjectStorage) => {
  const trace: { query: string; rowsRead: number; returned: number }[] = [];
  const db: Db = {
    ...durableObjectDb(storage),
    exec<T>(query: string, ...params: SqlValue[]): T[] {
      const cursor = storage.sql.exec(query, ...params);
      const rows = cursor.toArray();
      trace.push({ query, returned: rows.length, rowsRead: cursor.rowsRead });
      return rows as T[];
    },
  };
  return { db, trace };
};

const routed = (store: DirectoryStore, name: string): string => {
  const domain = store.addDomain(name, "zone").unwrap();
  for (const status of ["routing", "routed"] as const) {
    store.recordDomainStep(domain.id, { name: status, status }).unwrap();
  }
  return domain.id;
};

/** 1,500 Accounts: every 50th has settings, and 6 of those 30 are suspended. */
const seedAccounts = (store: DirectoryStore): void => {
  const settings: JsonObject[] = [
    { sendingSuspended: true },
    { sendingSuspended: false },
    { sendingSuspended: "true" },
    { sendingSuspended: 1 },
    { other: { sendingSuspended: true } },
  ];
  for (let i = 0; i < 1500; i += 1) {
    const row = store.createSharedAccount({ name: `team-${i}` }).unwrap();
    const patch = i % 50 === 0 ? settings[(i / 50) % settings.length] : null;
    if (patch) {
      store.setAccountSettings(row.id, patch).unwrap();
    }
  }
};

/** 400 Users, every 40th an Operator, every 80th deleted. */
const seedUsers = (store: DirectoryStore): void => {
  routed(store, "example.com");
  for (let i = 0; i < 400; i += 1) {
    const { user } = store
      .createUser({
        address: `user${i}@example.com`,
        externalIdentity: `user${i}@ext.example`,
        isOperator: i % 40 === 0,
      })
      .unwrap();
    if (i % 80 === 0) {
      store.deleteUser(user.id).unwrap();
    }
  }
};

/** 120 more Domains, 4 of them degraded. */
const seedDomains = (store: DirectoryStore): void => {
  for (let i = 0; i < 120; i += 1) {
    const id = routed(store, `d${i}.example`);
    if (i % 30 === 7) {
      store.recordDomainCheck(id, "drift").unwrap();
    }
  }
};

/** 2,000 outbox rows; only the last has failed three times. */
const seedOutbox = (db: Db): void => {
  for (let i = 0; i < 2000; i += 1) {
    db.run(
      "INSERT INTO do_outbox (kind, payload, attempts, nextAttemptAt, createdAt) VALUES ('settings', ?, ?, 0, 0)",
      JSON.stringify({ accountId: `a${i}` }),
      i === 1999 ? 3 : i % 3
    );
  }
};

test("the Directory's alert conditions match the full scans and read only matching rows", async () => {
  const stub = bindings.DIRECTORY.get(
    bindings.DIRECTORY.idFromName("alert-queries")
  );
  await runInDurableObject(stub, async (_object, state) => {
    const db = durableObjectDb(state.storage);
    const store = new DirectoryStore(db);
    migrateWorkerTables(db);
    seedAccounts(store);
    seedUsers(store);
    seedDomains(store);
    seedOutbox(db);
    const expected = scannedConditions(store, db);
    expect(expected.filter((c) => c.startsWith("suspended:"))).toHaveLength(6);
    expect(expected.filter((c) => c.startsWith("domain:"))).toHaveLength(4);
    expect(expected).toContain("adminSideEffectsFailing");
    const operators = scannedOperators(store);
    // Users 0, 80, 160, 240 and 320 are deleted Operators.
    expect(operators).toHaveLength(5);

    const probe = traced(state.storage);
    migrateWorkerTables(probe.db);
    const measured = new DirectoryStore(probe.db);
    probe.trace.length = 0;
    expect(await localConditions(measured, state.storage, probe.db)).toEqual(
      expected
    );
    expect(measured.listOperatorIdentities()).toEqual(operators);
    // In order: the first failing outbox row, the (empty) moves, one row per degraded Domain and
    // suspended Account, and per Operator (deleted or not) its index entry and Personal Account.
    expect(probe.trace.map((row) => row.rowsRead)).toEqual([1, 1, 4, 6, 20]);
    expect(probe.trace.map((row) => row.returned)).toEqual([1, 0, 4, 6, 5]);
  });
});

/** The single scans dueErasures and hasDueErasure ran before each OR branch had its own index. */
const SCANNED_DUE = `SELECT id FROM accounts
  WHERE erasing = 1 OR (disabled = 1 AND hold = 0 AND eraseAfter <= ?)
  ORDER BY eraseAfter, id`;
const SCANNED_ANY_DUE = `SELECT 1 FROM accounts
  WHERE erasing = 1 OR (disabled = 1 AND hold = 0 AND eraseAfter <= ?)
  LIMIT 1`;

const HOUR = 3_600_000;

/**
 * 1,500 Accounts and 100 Users. Every 10th Account is deleted with its erasure 0 to 6 hours out,
 * every 10th from the 2nd the same and held, every 10th from the 3rd deleted at once; every 4th
 * User is deleted with its erasure 0 to 4 hours out. Returns the Accounts deleted at once.
 */
const seedErasures = (store: DirectoryStore): string[] => {
  const dueNow: string[] = [];
  for (let i = 0; i < 1500; i += 1) {
    const { id } = store.createSharedAccount({ name: `team-${i}` }).unwrap();
    if (i % 10 === 1 || i % 10 === 2) {
      store.markAccountDisabled(id, { eraseAfterMs: (i % 7) * HOUR }).unwrap();
    }
    if (i % 10 === 2) {
      store.setHold(id, true).unwrap();
    }
    if (i % 10 === 3) {
      store.markAccountDisabled(id, { eraseAfterMs: 0 }).unwrap();
      dueNow.push(id);
    }
  }
  routed(store, "example.com");
  for (let i = 0; i < 100; i += 1) {
    const { user } = store
      .createUser({ address: `user${i}@example.com` })
      .unwrap();
    if (i % 4 === 0) {
      store.deleteUser(user.id, { eraseAfterMs: (i % 5) * HOUR }).unwrap();
    }
  }
  return dueNow;
};

/** 140 more Domains, 20 in each status. */
const seedDomainStatuses = (store: DirectoryStore, db: Db): void => {
  const statuses = [
    "planned",
    "routing",
    "routed",
    "sending",
    "ready",
    "degraded",
    "removing",
  ];
  for (let i = 0; i < 140; i += 1) {
    const { id } = store.addDomain(`s${i}.example`, "zone").unwrap();
    const status = statuses[i % statuses.length] as string;
    db.run(
      "UPDATE domains SET status = ?, statusBeforeDegraded = ? WHERE id = ?",
      status,
      status === "degraded" ? "routed" : null,
      id
    );
  }
};

test("due erasures and routing Domains match the full scans and read only their index ranges", async () => {
  const stub = bindings.DIRECTORY.get(
    bindings.DIRECTORY.idFromName("job-queries")
  );
  await runInDurableObject(stub, (_object, state) => {
    const db = durableObjectDb(state.storage);
    const clock = { now: 1_800_000_000_000 };
    const store = new DirectoryStore(db, { now: () => clock.now });
    const dueNow = seedErasures(store);
    seedDomainStatuses(store, db);
    for (const id of dueNow.slice(0, 40)) {
      store.beginErasure(id).unwrap();
    }
    const probe = traced(state.storage);
    const measured = new DirectoryStore(probe.db, { now: () => clock.now });
    const scanned = () => ({
      any: db.exec(SCANNED_ANY_DUE, clock.now).length > 0,
      due: db.exec<{ id: string }>(SCANNED_DUE, clock.now).map((row) => row.id),
    });
    const reads = (run: () => unknown) => {
      probe.trace.length = 0;
      run();
      return probe.trace.map((row) => [row.rowsRead, row.returned]);
    };

    // Due now: the 40 erasing, the other 110 deleted at once, 22 more Accounts and 5 Users; the 21
    // held due Accounts are not in accounts_due. Each statement reads its rows and one more.
    let expected = scanned();
    expect(expected.due).toHaveLength(177);
    expect(measured.dueErasures()).toEqual(expected.due);
    expect(measured.hasDueErasure()).toBe(expected.any);
    expect(reads(() => measured.dueErasures())).toEqual([[178, 177]]);
    expect(reads(() => measured.hasDueErasure())).toEqual([[1, 1]]);

    // Three hours on: 64 more Accounts and 15 more Users, with ties on eraseAfter.
    clock.now += 3 * HOUR;
    expected = scanned();
    expect(expected.due).toHaveLength(256);
    expect(measured.dueErasures()).toEqual(expected.due);
    expect(reads(() => measured.dueErasures())).toEqual([[257, 256]]);

    // With none erasing and every deleted Account held, nothing is due, and nothing is read but one
    // probe per branch.
    db.run("UPDATE accounts SET erasing = 0");
    db.run("UPDATE accounts SET hold = 1 WHERE disabled = 1");
    expect(scanned()).toEqual({ any: false, due: [] });
    expect(measured.dueErasures()).toEqual([]);
    expect(measured.hasDueErasure()).toBe(false);
    expect(reads(() => measured.dueErasures())).toEqual([[2, 0]]);
    expect(reads(() => measured.hasDueErasure())).toEqual([[2, 0]]);

    const routing = store
      .listDomains()
      .filter((domain) => domain.status === "routing");
    expect(routing).toHaveLength(20);
    expect(measured.listRoutingDomains()).toEqual(routing);
    expect(reads(() => measured.listRoutingDomains())).toEqual([[20, 20]]);
  });
});

/** advanceMoves' rows to advance (moves.ts `PENDING`). */
const PENDING = "(phase NOT IN ('failed', 'restored') OR wipeAt IS NOT NULL)";

/**
 * 1,500 moves, by `i % 50`: 0 to 21 failed and 22 to 43 restored, all without a wipe; then one each
 * of a restored, a grace and a failed move carrying a wipe, a copying move and two restores, one
 * restarted 10 times. None is due.
 */
const seedMoves = (db: Db, now: number): void => {
  const phases: Record<number, string> = {
    44: "restored",
    45: "grace",
    46: "copying",
    47: "restoring",
    48: "restoring",
    49: "failed",
  };
  for (let i = 0; i < 1500; i += 1) {
    const slot = i % 50;
    db.run(
      `INSERT INTO do_moves (accountId, phase, fromGeneration, toGeneration, region, startedAt,
       updatedAt, wipeAt, nextAttemptAt, kind, optionsJson) VALUES (?, ?, 0, 1, 'weur', 0, 0, ?, ?, 'pitr', ?)`,
      `a${String(i).padStart(4, "0")}`,
      phases[slot] ?? (slot < 22 ? "failed" : "restored"),
      [44, 45, 49].includes(slot) ? now + HOUR : null,
      now + 1000 + i,
      JSON.stringify({ pitr: { id: `p${i}`, restarts: slot === 47 ? 10 : 3 } })
    );
  }
};

test("the move job and stalledRecoveries read only the moves they act on", async () => {
  const stub = bindings.DIRECTORY.get(
    bindings.DIRECTORY.idFromName("move-queries")
  );
  await runInDurableObject(stub, async (_object, state) => {
    const db = durableObjectDb(state.storage);
    migrateWorkerTables(db);
    const now = 1_800_000_000_000;
    seedMoves(db, now);
    const [scannedNext] = db.exec<{ at: number }>(
      `SELECT min(nextAttemptAt) AS at FROM do_moves NOT INDEXED WHERE ${PENDING}`
    );
    const scannedStalled = db
      .exec<{ accountId: string }>(
        "SELECT accountId FROM do_moves NOT INDEXED WHERE phase = 'restoring' AND json_extract(optionsJson, '$.pitr.restarts') >= 10"
      )
      .map((row) => `pitrRecoveryStalled:${row.accountId}`);
    expect(scannedStalled).toHaveLength(30);

    const probe = traced(state.storage);
    migrateWorkerTables(probe.db);
    const store = new DirectoryStore(probe.db);
    probe.trace.length = 0;
    expect(
      await advanceMoves(
        probe.db,
        store,
        bindings,
        internalContext("m", "r"),
        now
      )
    ).toBe(scannedNext?.at);
    expect(
      stalledRecoveries(probe.db).map((id) => `pitrRecoveryStalled:${id}`)
    ).toEqual(scannedStalled);
    // In order: the due moves (none, one probe), the next attempt (one index entry), and the 60
    // restores, 30 of them stalled.
    expect(probe.trace.map((row) => [row.rowsRead, row.returned])).toEqual([
      [1, 0],
      [1, 1],
      [60, 30],
    ]);
  });
});
