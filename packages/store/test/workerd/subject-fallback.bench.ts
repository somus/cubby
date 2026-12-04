import type { Db, SqlValue } from "@cubby/sql";
// Opt-in: bunx vitest run --config packages/store/vitest.bench.config.ts subject-fallback
/* oxlint-disable no-console -- before/after measurements are the benchmark output */
import { env, runInDurableObject } from "cloudflare:test";
import { expect, test } from "vitest";

import { AccountStore } from "../../src/store";
import { address, record } from "../fixtures";
import { benchResult } from "./bench-report";
import {
  seedNotificationThread,
  seedSubjectThreads,
} from "./subject-fallback-fixture";
import type { AccountDO } from "./worker";

const TOTAL = 250_000;
const NOW = Date.parse("2026-10-15T12:00:00Z");

const meter = (base: Db, sql: SqlStorage) => {
  const total = { returnedRows: 0, rowsRead: 0, rowsWritten: 0, statements: 0 };
  const fallback = {
    returnedRows: 0,
    rowsRead: 0,
    rowsWritten: 0,
    statements: 0,
  };
  // Statements and rows read per query text, to name what grows.
  const byQuery = new Map<string, { rowsRead: number; statements: number }>();
  const count = (
    query: string,
    cursor: SqlStorageCursor<Record<string, SqlStorageValue>>,
    returnedRows: number
  ) => {
    const targets = [total];
    if (
      query.includes("max(receivedAt)") ||
      query.startsWith("SELECT threadId, fromJson") ||
      query.startsWith("SELECT fromJson")
    ) {
      targets.push(fallback);
    }
    for (const target of targets) {
      target.statements += 1;
      target.rowsRead += cursor.rowsRead;
      target.rowsWritten += cursor.rowsWritten;
      target.returnedRows += returnedRows;
    }
    const entry = byQuery.get(query) ?? { rowsRead: 0, statements: 0 };
    entry.statements += 1;
    entry.rowsRead += cursor.rowsRead;
    byQuery.set(query, entry);
  };
  const exec = <T>(query: string, ...params: SqlValue[]): T[] => {
    const cursor = sql.exec(query, ...params);
    const rows = cursor.toArray();
    count(query, cursor, rows.length);
    return rows as T[];
  };
  const db: Db = {
    exec,
    *iterate<T>(query: string, ...params: SqlValue[]): Iterable<T> {
      const cursor = sql.exec(query, ...params);
      let returnedRows = 0;
      try {
        for (const row of cursor) {
          returnedRows += 1;
          yield row as T;
        }
      } finally {
        count(query, cursor, returnedRows);
      }
    },
    *iterateRaw<T extends SqlValue[]>(
      query: string,
      ...params: SqlValue[]
    ): Iterable<T> {
      const cursor = sql.exec(query, ...params);
      let returnedRows = 0;
      try {
        for (const row of cursor.raw<T>()) {
          returnedRows += 1;
          yield row;
        }
      } finally {
        count(query, cursor, returnedRows);
      }
    },
    run(query, ...params) {
      exec(query, ...params);
      return {
        changes: exec<{ c: number }>("SELECT changes() AS c")[0]?.c ?? 0,
      };
    },
    transaction: base.transaction,
  };
  return { byQuery, db, fallback, total };
};

test.each(["first", "miss", "tie"])(
  "subject fallback at 250k: %s",
  async (kind) => {
    const stub = env.ACCOUNT.get(
      env.ACCOUNT.idFromName(`fallback-bench-${kind}`)
    );
    await runInDurableObject(stub, (instance: AccountDO, state) => {
      instance.store.initialize("subject-fallback-bench");
      seedSubjectThreads(instance.db, TOTAL, NOW, kind === "tie");
      const measured = meter(instance.db, state.storage.sql);
      const store = new AccountStore(measured.db, { now: () => NOW });
      const placement = {
        keywords: [],
        mailboxIds: [instance.store.mailboxIdByRole("inbox")],
      };
      const start = Date.now();
      const result = store
        .deliver(
          record({
            blobHash: "incoming",
            from: [address("new@x")],
            receivedAt: new Date(NOW).toISOString(),
            subject: "status",
            to: [address(kind === "miss" ? "alias@x" : "me@x")],
          }),
          placement
        )
        .unwrap();
      const elapsedMs = Date.now() - start;
      expect(result.threadId).toBe(kind === "miss" ? String(TOTAL + 1) : "1");
      benchResult(`subject fallback ${kind}, ${TOTAL} Threads`, {
        ms: elapsedMs,
        rowsRead: measured.total.rowsRead,
        statements: measured.total.statements,
      });
      console.log(
        JSON.stringify({
          elapsedMs,
          emails: TOTAL,
          fallback: measured.fallback,
          kind,
          threadId: result.threadId,
          total: measured.total,
        })
      );
    });
  }
);

test.each([100, 1000, 10_000, 50_000])(
  "subject fallback into a %i-Email Thread at 250k",
  async (size) => {
    const stub = env.ACCOUNT.get(
      env.ACCOUNT.idFromName(`fallback-bench-thread-${size}`)
    );
    await runInDurableObject(stub, (instance: AccountDO, state) => {
      instance.store.initialize("subject-fallback-bench");
      seedNotificationThread(instance.db, size, TOTAL, NOW);
      const measured = meter(instance.db, state.storage.sql);
      const store = new AccountStore(measured.db, { now: () => NOW });
      const placement = {
        keywords: [],
        mailboxIds: [instance.store.mailboxIdByRole("inbox")],
      };
      const start = Date.now();
      const result = store
        .deliver(
          record({
            blobHash: "incoming",
            from: [address("old@x")],
            messageId: ["incoming@x"],
            receivedAt: new Date(NOW).toISOString(),
            subject: "status",
            to: [address("me@x")],
          }),
          placement
        )
        .unwrap();
      const elapsedMs = Date.now() - start;
      expect(result.threadId).toBe("1");
      benchResult(
        `subject fallback into a ${size}-Email Thread, ${TOTAL} Emails`,
        {
          ms: elapsedMs,
          rowsRead: measured.total.rowsRead,
          statements: measured.total.statements,
        }
      );
      const heaviest = [...measured.byQuery]
        .filter(([, entry]) => entry.rowsRead > 10)
        .map(([query, entry]) => ({
          query: query.replaceAll(/\s+/gu, " ").slice(0, 120),
          ...entry,
        }));
      console.log(
        JSON.stringify({
          elapsedMs,
          fallback: measured.fallback,
          heaviest,
          size,
          total: measured.total,
        })
      );
    });
  }
);
