import { durableObjectDb } from "@cubby/sql/durable-object";
// The guard sequence inside a real SQLite-backed Durable Object, through the DO Db adapter.
import { env, evictDurableObject, runInDurableObject } from "cloudflare:test";
import * as fc from "fast-check";
import { describe, expect, test } from "vitest";

import { LATEST_SCHEMA_VERSION } from "../../src/core/migrations";
import { verifyInvariants } from "../../src/invariants/invariants";
import { record } from "../fixtures";
import { guardSeed } from "../guard-seed";
import { runSequence, sequenceArb } from "../sequence";
import type { AccountDO } from "./worker";

// GUARD_SEED reaches workerd as a binding (vitest.workers.config.ts); PRs use the fixed seed.
const SEED = guardSeed((env as { GUARD_SEED?: string }).GUARD_SEED);
const RUNS = 8;

describe("Account DO", () => {
  test(`guard invariants hold inside a Durable Object (seed ${SEED})`, async () => {
    const sequences = fc.sample(sequenceArb(40), { numRuns: RUNS, seed: SEED });
    // Each sequence gets its own fresh Durable Object, named for the seed so a rerun starts fresh.
    try {
      await Promise.all(
        sequences.map((ops, index) =>
          runInDurableObject(
            env.ACCOUNT.get(env.ACCOUNT.idFromName(`guard-${SEED}-${index}`)),
            (instance: AccountDO) => {
              expect(instance.schemaVersion).toBe(LATEST_SCHEMA_VERSION);
              runSequence({ db: instance.db, reload: () => instance.db }, ops);
            }
          )
        )
      );
    } catch (error) {
      // The seed is printed so a failure can be replayed with GUARD_SEED.
      console.error(
        `Workers guard test failed; replay with GUARD_SEED=${SEED}`
      );
      throw error;
    }
  });

  test("the store survives eviction and the constructor migrates as a no-op", async () => {
    const stub = env.ACCOUNT.get(env.ACCOUNT.idFromName("evict"));
    await runInDurableObject(stub, (instance: AccountDO) => {
      instance.store.initialize("account-1");
      const result = instance.store.deliver(record({ messageId: ["m@x"] }), {
        keywords: [],
        mailboxIds: [instance.store.mailboxIdByRole("inbox")],
      });
      expect(result.isOk()).toBe(true);
    });
    await evictDurableObject(stub);
    await runInDurableObject(stub, (instance: AccountDO) => {
      expect(instance.schemaVersion).toBe(LATEST_SCHEMA_VERSION);
      expect(instance.store.listEmailIds()).toEqual(["1"]);
      expect(verifyInvariants(instance.db)).toEqual([]);
    });
  });

  test("the Db guards apply to Durable Object statements and transactions", async () => {
    const stub = env.ACCOUNT.get(env.ACCOUNT.idFromName("guard-limits"));
    await runInDurableObject(stub, (instance: AccountDO) => {
      const params = Array.from({ length: 101 }, (_, i) => i);
      expect(() =>
        instance.db.exec(
          `SELECT ${params.map(() => "?").join(", ")}`,
          ...params
        )
      ).toThrow(/101 parameters/u);
      expect(
        instance.db.run("UPDATE meta SET value = value WHERE key = 'epoch'")
      ).toEqual({ changes: 1 });
      // The no-await rule is enforced at runtime: a thenable result throws and rolls back.
      expect(() =>
        instance.db.transaction(() => {
          instance.db.run("UPDATE meta SET value = 99 WHERE key = 'epoch'");
          return Promise.resolve();
        })
      ).toThrow(/thenable/u);
      expect(
        instance.db.exec("SELECT value FROM meta WHERE key = 'epoch'")
      ).toEqual([{ value: 1 }]);
    });
  });

  test("a nested transaction is a savepoint inside a Durable Object", async () => {
    // A Sieve redirect's hold swap nests releaseBlobHold's transaction inside its own.
    const stub = env.ACCOUNT.get(env.ACCOUNT.idFromName("nested"));
    await runInDurableObject(stub, (instance: AccountDO) => {
      const { db } = instance;
      db.run("CREATE TABLE t (v TEXT)");
      const values = () => db.exec<{ v: string }>("SELECT v FROM t ORDER BY v");
      db.transaction(() => {
        db.run("INSERT INTO t VALUES ('outer')");
        expect(() =>
          db.transaction(() => {
            db.run("INSERT INTO t VALUES ('inner rolled back')");
            throw new Error("inner");
          })
        ).toThrow("inner");
        db.transaction(() => db.run("INSERT INTO t VALUES ('inner')"));
      });
      expect(values()).toEqual([{ v: "inner" }, { v: "outer" }]);
      // An inner commit is undone with the outer transaction that failed after it.
      expect(() =>
        db.transaction(() => {
          db.transaction(() => db.run("INSERT INTO t VALUES ('lost')"));
          throw new Error("outer");
        })
      ).toThrow("outer");
      expect(values()).toEqual([{ v: "inner" }, { v: "outer" }]);
    });
  });

  test("iterate steps lazily, and a cursor stopped early stays open", async () => {
    const stub = env.ACCOUNT.get(env.ACCOUNT.idFromName("iterate"));
    await runInDurableObject(stub, (instance: AccountDO) => {
      instance.db.run("CREATE TABLE t (v INTEGER)");
      for (let v = 0; v < 100; v += 1) {
        instance.db.run("INSERT INTO t VALUES (?)", v);
      }
      const rows = instance.db.iterate<{ v: number }>("SELECT v FROM t");
      const cursor = rows as unknown as SqlStorageCursor<{ v: number }>;
      const seen: number[] = [];
      for (const row of rows) {
        // Other statements run between rows.
        expect(instance.db.exec("SELECT v FROM t WHERE v = ?", row.v)).toEqual([
          { v: row.v },
        ]);
        seen.push(row.v);
        if (seen.length === 3) {
          break;
        }
      }
      expect(seen).toEqual([0, 1, 2]);
      // Lazy: only the rows stepped so far were read.
      expect(cursor.rowsRead).toBeLessThan(10);
      // workerd's cursor has no return(), so the break did not end the statement: it still steps,
      // and DDL on its table is refused until the cursor is collected. When this starts failing,
      // workerd closes cursors, and the Db.iterate comment and the migrations note change.
      const iterator = cursor[Symbol.iterator]() as Iterator<unknown>;
      expect(iterator.return).toBeUndefined();
      expect(cursor.next()).toEqual({ done: false, value: { v: 3 } });
      expect(() => instance.db.run("DROP TABLE t")).toThrow(/SQLITE_LOCKED/u);
      // Read to the end, the statement is done and the table can go.
      expect(cursor.toArray()).toHaveLength(96);
      instance.db.run("DROP TABLE t");
    });
  });

  test("the Durable Object Db counts its statements and the rows SQLite read and wrote for them", async () => {
    const stub = env.ACCOUNT.get(env.ACCOUNT.idFromName("work-meter"));
    await runInDurableObject(stub, (_instance: AccountDO, state) => {
      const db = durableObjectDb(state.storage);
      expect(db.work()).toEqual({ rowsRead: 0, rowsWritten: 0, statements: 0 });
      db.run("CREATE TABLE metered (n INTEGER)");
      for (let n = 0; n < 10; n += 1) {
        db.run("INSERT INTO metered (n) VALUES (?)", n);
      }
      // A run whose changes nobody reads is its one statement.
      const written = db.work();
      expect(written.statements).toBe(11);
      expect(written.rowsWritten).toBeGreaterThanOrEqual(10);
      // A full scan reads every row; an iterate counts the rows it has read by the reading.
      expect(db.exec("SELECT n FROM metered WHERE n > 7")).toHaveLength(2);
      const scanned = db.work();
      expect(scanned.statements).toBe(12);
      expect(scanned.rowsRead - written.rowsRead).toBe(10);
      expect([...db.iterate("SELECT n FROM metered")]).toHaveLength(10);
      // One row stepped, then left.
      db.iterate("SELECT n FROM metered")[Symbol.iterator]().next();
      const iterated = db.work();
      expect(iterated.statements).toBe(14);
      expect(iterated.rowsRead - scanned.rowsRead).toBeGreaterThanOrEqual(11);
      // A reading is a copy, not a live view.
      expect(scanned.statements).toBe(12);
      // A reading forgets the cursors it settled: rows one reads afterwards go uncounted, and the
      // Db holds no cursor that would keep its statement open longer than before.
      const left = db.iterate("SELECT n FROM metered")[Symbol.iterator]();
      left.next();
      const settled = db.work();
      expect(settled.rowsRead).toBeGreaterThan(iterated.rowsRead);
      while (left.next().done !== true) {
        // Step to the end after the reading.
      }
      expect(db.work()).toEqual(settled);
      // An iterateRaw steps arrays in select order, and its rows are counted as an iterate's.
      expect([
        ...db.iterateRaw<[number, number]>(
          "SELECT n, n * 2 FROM metered WHERE n < 2"
        ),
      ]).toEqual([
        [0, 0],
        [1, 2],
      ]);
      const raw = db.work();
      expect(raw.statements - settled.statements).toBe(1);
      expect(raw.rowsRead - settled.rowsRead).toBe(10);
    });
  });

  test("a run reads changes() once, when asked, and only before the next statement", async () => {
    const stub = env.ACCOUNT.get(env.ACCOUNT.idFromName("run-changes"));
    await runInDurableObject(stub, (_instance: AccountDO, state) => {
      const db = durableObjectDb(state.storage);
      db.run("CREATE TABLE counted (n INTEGER)");
      db.run("INSERT INTO counted (n) VALUES (1), (2), (3)");
      const before = db.work().statements;
      const updated = db.run("UPDATE counted SET n = n + 1 WHERE n > 1");
      expect(updated.changes).toBe(2);
      expect(updated.changes).toBe(2);
      expect(db.work().statements - before).toBe(2);
      const late = db.run("DELETE FROM counted WHERE n = 2");
      db.exec("SELECT 1");
      expect(() => late.changes).toThrow(/after another statement/u);
    });
  });
});
