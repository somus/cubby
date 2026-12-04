/// <reference types="@cloudflare/vitest-plugin/types" />
/* oxlint-disable no-await-in-loop, no-console -- sequential local measurements; times are output, never assertions */
// Per-User `$seen` at target scale (ADR 0024): an unread query as a User with 0, 50k and every row,
// the forget control call and one GC slice, and a Restore's repair over four Users' rows.
// Run: bunx vitest run --config packages/worker/vitest.bench.config.ts seen
import { DEFAULT_LIMITS, METHODS } from "@cubby/jmap";
import type { MethodContext } from "@cubby/jmap";
import { durableObjectDb } from "@cubby/sql/durable-object";
import {
  AccountStore,
  EVERY_ID,
  recountThreadCounts,
  REPAIR_SEEN_STEPS,
  windowEnd,
} from "@cubby/store";
import type { Db, SqlValue, Window } from "@cubby/store";
import { env, runInDurableObject } from "cloudflare:test";
import { expect, test } from "vitest";

import type { Env } from "../../src/env";
import { benchResult, benchSizes } from "./bench-report";
import { seedMailboxAccount } from "./mailbox-query-fixture";

const bindings = env as unknown as Env;

/** A Db that counts the statements it runs and the rows SQLite read for them. */
const counted = (db: Db, storage: DurableObjectStorage) => {
  const work = { rowsRead: 0, statements: 0 };
  const exec = <T>(sql: string, ...params: SqlValue[]): T[] => {
    const cursor = storage.sql.exec(sql, ...params);
    const rows = cursor.toArray();
    work.rowsRead += cursor.rowsRead;
    work.statements += 1;
    return rows as T[];
  };
  const observed: Db = {
    ...db,
    exec,
    iterate: <T>(sql: string, ...params: SqlValue[]) =>
      exec<T>(sql, ...params)[Symbol.iterator](),
    run: (sql: string, ...params: SqlValue[]) => {
      exec(sql, ...params);
      const [row] = exec<{ c: number }>("SELECT changes() AS c");
      return { changes: row?.c ?? 0 };
    },
  };
  return { observed, work };
};

/** Gives `userId` their own `$seen` of the first `rows` Emails, every other one read. */
const plant = (db: Db, userId: string, rows: number) => {
  db.run("INSERT INTO seen_viewers (userId) VALUES (?)", userId);
  db.run(
    `INSERT INTO user_seen (emailId, viewerId, seen, changeId)
     SELECT id, (SELECT viewerId FROM seen_viewers WHERE userId = ? AND retired = 0), id % 2, 1
     FROM emails WHERE id <= ?`,
    userId,
    rows
  );
  recountThreadCounts(db);
};

const unreadArchive = async (db: Db, userId: string) => {
  const method = METHODS.get("Email/query");
  if (method?.kind !== "account") {
    throw new Error("Email/query must be an Account method");
  }
  const store = new AccountStore(db);
  const ctx: MethodContext = {
    account: () => null,
    accountId: "seen-bench",
    createdIds: new Map(),
    db,
    emit: () => {
      throw new Error("Email/query must not emit");
    },
    limits: DEFAULT_LIMITS,
    now: Date.now,
    role: "member",
    store,
    subscriber: userId,
  };
  const result = await method.handler(
    {
      accountId: ctx.accountId,
      calculateTotal: true,
      filter: {
        inMailbox: store.mailboxIdByRole("archive"),
        notKeyword: "$seen",
      },
      limit: 50,
      sort: [{ isAscending: false, property: "receivedAt" }],
    },
    ctx
  );
  return result.unwrap();
};

test.each(benchSizes([250_000]))(
  "per-User $seen with %i Emails",
  async (total) => {
    const stub = bindings.ACCOUNT.get(
      bindings.ACCOUNT.idFromName(`seen-bench-${total}`)
    );
    await seedMailboxAccount(stub, total, "seen-bench");
    await runInDurableObject(stub, (_instance, state) => {
      const db = durableObjectDb(state.storage);
      plant(db, "half", 50_000);
      plant(db, "every", total);
    });

    for (const [userId, rows] of [
      ["none", 0],
      ["half", 50_000],
      ["every", total],
    ] as const) {
      for (let run = 0; run < 3; run += 1) {
        const measured = await runInDurableObject(
          stub,
          async (_instance, state) => {
            const { observed, work } = counted(
              durableObjectDb(state.storage),
              state.storage
            );
            const start = performance.now();
            const page = await unreadArchive(observed, userId);
            expect(page.ids).toHaveLength(50);
            return { ms: performance.now() - start, ...work };
          }
        );
        benchResult(
          `Email/query unread Archive as a User with ${rows} own rows, ${total} Emails`,
          measured
        );
      }
    }

    const forget = await runInDurableObject(stub, (_instance, state) => {
      const { observed, work } = counted(
        durableObjectDb(state.storage),
        state.storage
      );
      const store = new AccountStore(observed);
      const start = performance.now();
      expect(store.forgetSeen("every", Date.now() + 1)).toBe(true);
      const forgetWork = { ms: performance.now() - start, ...work };
      work.rowsRead = 0;
      work.statements = 0;
      const sliceStart = performance.now();
      expect(store.collectSeen()).toBe(true);
      return {
        forget: forgetWork,
        slice: { ms: performance.now() - sliceStart, ...work },
      };
    });
    benchResult(
      `forget a User with ${total} own rows, ${total} Emails`,
      forget.forget
    );
    benchResult(`seen gc: one slice, ${total} Emails`, forget.slice);

    // Four Users with their own $seen of every Email: a Restore's repair recounts them a window at
    // a time, each window its own transaction as a page of the finish is (ADR 0050). The dearest
    // window by rows read.
    const repaired = await runInDurableObject(stub, (_instance, state) => {
      const db = durableObjectDb(state.storage);
      db.run("DELETE FROM user_seen");
      db.run("DELETE FROM seen_viewers");
      for (const userId of ["r1", "r2", "r3", "r4"]) {
        plant(db, userId, total);
      }
      const pages: { ms: number; rowsRead: number; statements: number }[] = [];
      const page = (
        step: (typeof REPAIR_SEEN_STEPS)[number],
        window: Window
      ) => {
        const { observed, work } = counted(db, state.storage);
        const start = performance.now();
        observed.transaction(() => step.run(observed, window, Date.now()));
        pages.push({ ms: performance.now() - start, ...work });
      };
      for (const step of REPAIR_SEEN_STEPS) {
        if (!step.keys) {
          page(step, EVERY_ID);
          continue;
        }
        let after = step.keys.first;
        let upTo = after;
        while (upTo !== step.keys.last) {
          upTo = windowEnd(db, step.keys, after);
          page(step, [after, upTo]);
          after = upTo;
        }
      }
      return pages.toSorted((a, b) => b.rowsRead - a.rowsRead)[0] ?? { ms: 0 };
    });
    benchResult(
      `restore repair of ${4 * total} own rows, dearest window, ${total} Emails`,
      repaired
    );
  }
);
