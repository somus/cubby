/// <reference types="@cloudflare/vitest-plugin/types" />
/* oxlint-disable no-await-in-loop, no-console -- sequential local measurements; times are output, never assertions */
// Bulwark 1.16.0's label counts (`getTagCounts`: per label, Email/query `hasKeyword` and
// `hasKeyword` plus `notKeyword $seen`, each ANDed with `inMailboxOtherThan` Trash and Junk,
// limit 1, calculateTotal), its Mailbox page's total and its Thread/get, measured as they run and
// against the statements the store ran before seeding Keywords (the plan's own set) and other
// candidates that answer the same.
// Run: BENCH_EMAILS=20000,250000 bunx vitest run --config packages/worker/vitest.bench.config.ts label-counts
import { DEFAULT_LIMITS, METHODS } from "@cubby/jmap";
import type { MethodContext } from "@cubby/jmap";
import { durableObjectDb } from "@cubby/sql/durable-object";
import { AccountStore, planEmailQuery } from "@cubby/store";
import type { Db, SqlValue } from "@cubby/store";
import { env, runInDurableObject } from "cloudflare:test";
import { expect, test } from "vitest";

import type { Env } from "../../src/env";
import { benchResult, benchSizes } from "./bench-report";
import { labelCalls, seedLabels } from "./label-counts-fixture";
import { seedMailboxAccount } from "./mailbox-query-fixture";
import { measure, meterObject } from "./perf-meter";

const bindings = env as unknown as Env;

const context = (db: Db): MethodContext => ({
  account: () => null,
  accountId: "mailbox-plan",
  createdIds: new Map(),
  db,
  emit: () => {
    throw new Error("no implicit responses");
  },
  limits: DEFAULT_LIMITS,
  now: Date.now,
  role: "admin",
  store: new AccountStore(db),
});

const call = async (db: Db, name: string, args: Record<string, unknown>) => {
  const method = METHODS.get(name);
  if (method?.kind !== "account") {
    throw new Error(`${name} must be an Account method`);
  }
  const result = await method.handler(
    { accountId: "mailbox-plan", ...args },
    context(db)
  );
  return result.unwrap() as Record<string, unknown>;
};

const roles = (db: Db) => {
  const store = new AccountStore(db);
  return {
    archive: Number(store.mailboxIdByRole("archive")),
    inbox: Number(store.mailboxIdByRole("inbox")),
    junk: Number(store.mailboxIdByRole("junk")),
    trash: Number(store.mailboxIdByRole("trash")),
  };
};

/** One statement's rows read and time, the median of five runs, and its first row. */
const statement = (
  sql: SqlStorage,
  query: string,
  ...params: SqlValue[]
): {
  ms: number;
  rowsRead: number;
  rows: Record<string, SqlStorageValue>[];
} => {
  const runs: { ms: number; rowsRead: number }[] = [];
  let rows: Record<string, SqlStorageValue>[] = [];
  for (let run = 0; run < 5; run += 1) {
    const start = performance.now();
    const cursor = sql.exec(query, ...params);
    rows = cursor.toArray();
    runs.push({ ms: performance.now() - start, rowsRead: cursor.rowsRead });
  }
  runs.sort((a, b) => a.ms - b.ms);
  return { ...(runs[2] as { ms: number; rowsRead: number }), rows };
};

const costOf = ({ ms, rowsRead }: { ms: number; rowsRead: number }) => ({
  ms,
  rowsRead,
});

const plan = (sql: SqlStorage, query: string, ...params: SqlValue[]) =>
  sql
    .exec(`EXPLAIN QUERY PLAN ${query}`, ...params)
    .toArray()
    .map((r) => String(r.detail));

/**
 * Candidate: a top-level `hasKeyword` seeds candidates from keywords_keyword, as a lone small
 * `inMailbox` seeds them from memberships; the rest of the filter is tested per candidate.
 */
const SEEDED_TOTAL = `SELECT count(*) AS n FROM keywords k CROSS JOIN emails e ON e.id = k.emailId
  WHERE k.keyword = ?
    AND EXISTS (SELECT 1 FROM memberships m WHERE m.emailId = e.id AND m.mailboxId NOT IN (?, ?))`;
const SEEDED_UNREAD = `${SEEDED_TOTAL}
    AND NOT EXISTS (SELECT 1 FROM keywords s WHERE s.emailId = e.id AND s.keyword = '$seen')`;

/**
 * Candidate: Account-wide counts per Keyword, less the Keyword's Emails in Trash and Junk, which
 * hold their Emails alone (store invariant 6). Simulated with a table built here.
 */
const COUNTER_TOTAL = `SELECT (SELECT emails FROM bench_keyword_counts WHERE keyword = ?)
  - (SELECT count(*) FROM keywords k CROSS JOIN memberships m ON m.emailId = k.emailId
     WHERE k.keyword = ? AND m.mailboxId IN (?, ?)) AS n`;
const COUNTER_TRASH = `SELECT (SELECT emails FROM bench_keyword_counts WHERE keyword = ?)
  - coalesce((SELECT sum(emails) FROM bench_mailbox_keyword_counts WHERE keyword = ? AND mailboxId IN (?, ?)), 0) AS n`;

test.each(benchSizes([20_000, 250_000]))(
  "label counts with %i Emails",
  async (total) => {
    const stub = bindings.ACCOUNT.get(
      bindings.ACCOUNT.idFromName(`label-counts-bench-${total}`)
    );
    await seedMailboxAccount(stub, total, "mailbox-plan");
    await runInDurableObject(stub, (_instance, state) => {
      seedLabels(durableObjectDb(state.storage));
    });
    const probe = await meterObject(stub);
    const ids = await runInDurableObject(stub, (_instance, state) =>
      roles(durableObjectDb(state.storage))
    );
    const calls = labelCalls(ids.trash, ids.junk);

    // The whole request as Bulwark sends it, five times.
    for (let run = 0; run < 5; run += 1) {
      let ms = 0;
      const work = await measure(probe, () =>
        runInDurableObject(stub, async (_instance, state) => {
          const db = durableObjectDb(state.storage);
          const start = performance.now();
          for (const c of calls) {
            await call(db, "Email/query", c.args);
          }
          ms = performance.now() - start;
        })
      );
      benchResult(`Bulwark label counts, ${total} Emails`, {
        ms,
        rowsRead: work.rowsRead,
        statements: work.statements,
      });
    }
    // Each call, once, with its total.
    for (const c of calls) {
      let ms = 0;
      let got: unknown;
      const work = await measure(probe, () =>
        runInDurableObject(stub, async (_instance, state) => {
          const start = performance.now();
          const result = await call(
            durableObjectDb(state.storage),
            "Email/query",
            c.args
          );
          got = result.total;
          ms = performance.now() - start;
        })
      );
      console.log(
        "LABEL_CALL",
        JSON.stringify({
          got,
          ms,
          name: c.name,
          rowsRead: work.rowsRead,
          statements: work.statements,
          total,
        })
      );
    }

    // The statements each call runs, their plans, and the candidates beside them.
    const report = await runInDurableObject(stub, (_instance, state) => {
      const db = durableObjectDb(state.storage);
      const { sql } = state.storage;
      const out: Record<string, unknown>[] = [];
      for (const label of ["red", "blue", "green", "pink"]) {
        const keyword = `$label:${label}`;
        for (const unread of [false, true]) {
          const conditions = [
            { hasKeyword: keyword },
            ...(unread ? [{ notKeyword: "$seen" }] : []),
            { inMailboxOtherThan: [ids.trash, ids.junk] },
          ];
          const planned = planEmailQuery(
            db,
            {
              collapseThreads: false,
              filter: { conditions, operator: "AND" },
              sort: [{ ascending: false, property: "receivedAt" }],
            },
            { matchHeader: () => false }
          ).unwrap();
          const p = planned as unknown as {
            set: { sql: string; params: SqlValue[] };
            order: string;
          };
          const countSql = `SELECT count(*) AS n FROM (${p.set.sql})`;
          const pageSql = `SELECT id FROM (${p.set.sql}) ORDER BY ${p.order} LIMIT 1 OFFSET 0`;
          const count = statement(sql, countSql, ...p.set.params);
          const page = statement(sql, pageSql, ...p.set.params);
          const seededSql = unread ? SEEDED_UNREAD : SEEDED_TOTAL;
          const seeded = statement(
            sql,
            seededSql,
            keyword,
            ids.trash,
            ids.junk
          );
          const seededPage = statement(
            sql,
            `SELECT e.id FROM keywords k CROSS JOIN emails e ON e.id = k.emailId
             WHERE k.keyword = ? AND (${p.set.sql.slice(p.set.sql.indexOf(" WHERE ") + 7)})
             ORDER BY e.receivedAt DESC, e.id DESC LIMIT 1`,
            keyword,
            ...p.set.params
          );
          const n = count.rows[0]?.n;
          expect(seeded.rows[0]?.n).toBe(n);
          out.push({
            count: { ms: count.ms, n, rowsRead: count.rowsRead },
            countPlan: plan(sql, countSql, ...p.set.params),
            label,
            page: { ms: page.ms, rowsRead: page.rowsRead },
            pagePlan: plan(sql, pageSql, ...p.set.params),
            seeded: { ms: seeded.ms, rowsRead: seeded.rowsRead },
            seededPage: { ms: seededPage.ms, rowsRead: seededPage.rowsRead },
            seededPlan: plan(sql, seededSql, keyword, ids.trash, ids.junk),
            unread,
          });
        }
      }
      return out;
    });
    for (const r of report) {
      console.log("LABEL_STATEMENTS", total, JSON.stringify(r));
    }

    // Counter candidates: their backfill, as a migration would run it, then their reads.
    const counters = await runInDurableObject(stub, (_instance, state) => {
      const { sql } = state.storage;
      const timed = (query: string) => {
        const start = performance.now();
        const cursor = sql.exec(query);
        cursor.toArray();
        return {
          ms: performance.now() - start,
          rowsRead: cursor.rowsRead,
          rowsWritten: cursor.rowsWritten,
        };
      };
      const backfill = {
        accountWide: timed(`CREATE TABLE bench_keyword_counts AS
          SELECT keyword, count(*) AS emails,
            sum(NOT EXISTS (SELECT 1 FROM keywords s WHERE s.emailId = k.emailId AND s.keyword IN ('$seen', '$draft'))) AS unread
          FROM keywords k GROUP BY keyword`),
        perMailbox: timed(`CREATE TABLE bench_mailbox_keyword_counts AS
          SELECT m.mailboxId, k.keyword, count(*) AS emails,
            sum(NOT EXISTS (SELECT 1 FROM keywords s WHERE s.emailId = k.emailId AND s.keyword IN ('$seen', '$draft'))) AS unread
          FROM keywords k JOIN memberships m ON m.emailId = k.emailId GROUP BY m.mailboxId, k.keyword`),
        rebuildKeywordIndex: timed(
          "CREATE INDEX bench_keywords_keyword ON keywords (keyword, emailId)"
        ),
        rebuildMembershipIndex: timed(
          "CREATE INDEX bench_memberships_mailbox ON memberships (mailboxId, emailId)"
        ),
      };
      sql.exec("DROP INDEX bench_keywords_keyword");
      sql.exec("DROP INDEX bench_memberships_mailbox");
      const reads: Record<string, unknown>[] = [];
      for (const label of ["red", "blue", "pink"]) {
        const keyword = `$label:${label}`;
        const sub = statement(
          sql,
          COUNTER_TOTAL,
          keyword,
          keyword,
          ids.trash,
          ids.junk
        );
        const pure = statement(
          sql,
          COUNTER_TRASH,
          keyword,
          keyword,
          ids.trash,
          ids.junk
        );
        reads.push({
          counterLessTrashQuery: {
            ms: sub.ms,
            n: sub.rows[0]?.n,
            rowsRead: sub.rowsRead,
          },
          counterOnly: {
            ms: pure.ms,
            n: pure.rows[0]?.n,
            rowsRead: pure.rowsRead,
          },
          label,
        });
      }
      const sizes = sql
        .exec(
          "SELECT count(*) AS keywords, (SELECT count(*) FROM bench_mailbox_keyword_counts) AS pairs FROM keywords"
        )
        .one();
      sql.exec("DROP TABLE bench_keyword_counts");
      sql.exec("DROP TABLE bench_mailbox_keyword_counts");
      return { backfill, reads, sizes };
    });
    console.log("LABEL_COUNTERS", total, JSON.stringify(counters));

    // Bulwark's Mailbox page: Email/query inMailbox with a total, its count alone, and Thread/get.
    for (const role of ["inbox", "archive"] as const) {
      const args = {
        calculateTotal: true,
        filter: { inMailbox: String(ids[role]) },
        limit: 50,
        position: 0,
        sort: [{ isAscending: false, property: "receivedAt" }],
      };
      let pageIds: string[] = [];
      let ms = 0;
      const work = await measure(probe, () =>
        runInDurableObject(stub, async (_instance, state) => {
          const start = performance.now();
          const page = await call(
            durableObjectDb(state.storage),
            "Email/query",
            args
          );
          ms = performance.now() - start;
          pageIds = page.ids as string[];
        })
      );
      // Bulwark's `#ids` of Thread/get: each listed Email's threadId, duplicates kept.
      const threadIds = await runInDurableObject(stub, (_instance, state) =>
        pageIds.map((id) =>
          String(
            state.storage.sql
              .exec("SELECT threadId FROM emails WHERE id = ?", Number(id))
              .one().threadId
          )
        )
      );
      const noTotal = await measure(probe, () =>
        runInDurableObject(stub, async (_instance, state) => {
          await call(durableObjectDb(state.storage), "Email/query", {
            ...args,
            calculateTotal: false,
          });
        })
      );
      let threadMs = 0;
      const thread = await measure(probe, () =>
        runInDurableObject(stub, async (_instance, state) => {
          const start = performance.now();
          await call(durableObjectDb(state.storage), "Thread/get", {
            ids: threadIds,
          });
          threadMs = performance.now() - start;
        })
      );
      const single = await runInDurableObject(stub, (_instance, state) => {
        const { sql } = state.storage;
        const query = `SELECT j.value AS id, e.id AS emailId FROM json_each(?) j
          JOIN threads t ON t.id = j.value
          LEFT JOIN emails e INDEXED BY emails_thread ON e.threadId = t.id
          ORDER BY j.key, e.receivedAt, e.id`;
        const distinct = JSON.stringify([...new Set(threadIds.map(Number))]);
        const all = JSON.stringify(threadIds.map(Number));
        const counter = statement(
          sql,
          "SELECT totalEmails FROM mailboxes WHERE id = ?",
          ids[role]
        );
        return {
          counter: {
            ms: counter.ms,
            n: counter.rows[0]?.totalEmails,
            rowsRead: counter.rowsRead,
          },
          planSingle: plan(sql, query, all),
          singleAll: costOf(statement(sql, query, all)),
          singleDistinct: costOf(statement(sql, query, distinct)),
        };
      });
      console.log(
        "MAILBOX_PAGE",
        total,
        role,
        JSON.stringify({
          distinctThreads: new Set(threadIds).size,
          page: { ms, rowsRead: work.rowsRead, statements: work.statements },
          pageNoTotal: {
            rowsRead: noTotal.rowsRead,
            statements: noTotal.statements,
          },
          single,
          threadGet: {
            ms: threadMs,
            rowsRead: thread.rowsRead,
            statements: thread.statements,
          },
        })
      );
      benchResult(
        `Bulwark Mailbox page with a total: ${role}, ${total} Emails`,
        {
          ms,
          rowsRead: work.rowsRead,
          statements: work.statements,
        }
      );
      benchResult(`Bulwark Mailbox page Thread/get: ${role}, ${total} Emails`, {
        ms: threadMs,
        rowsRead: thread.rowsRead,
        statements: thread.statements,
      });
    }
  }
);
