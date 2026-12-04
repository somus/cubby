// A delivery whose references cite one Email in each of n Threads, at 250k Emails: the statements and
// rows of the whole delivery, the share of the per-Thread merge statements, and what the same merge
// costs as set-based statements over a json_each list of the absorbed Threads. Every Email of the
// merged Threads is in the Inbox and every other one in the Archive too, so each Thread has two
// (Mailbox, Thread) pairs. Opt-in:
// bunx vitest run --config packages/store/vitest.bench.config.ts thread-merge-scale
/* oxlint-disable no-console -- the counts are the benchmark output */
import type { Db, SqlValue } from "@cubby/sql";
import { env, runInDurableObject } from "cloudflare:test";
import { expect, test } from "vitest";

import { AccountStore } from "../../src/store";
import { benchResult } from "./bench-report";
import { observe } from "./email-update-fixture";
import { citingDelivery, seedCitedThreads } from "./thread-merge-fixture";
import type { AccountDO } from "./worker";

const TOTAL = 250_000;

/** The merge's per-Thread statements in mergeThreads and Tx.mergeThread, by their text. */
const PER_THREAD = [
  "UPDATE emails SET firstThreadId",
  "UPDATE thread_refs SET threadId",
  "DELETE FROM threads WHERE id",
  "SELECT mailboxId FROM thread_counts",
  "SELECT NULL AS viewerId",
  "INSERT INTO thread_counts",
  "DELETE FROM thread_counts",
];

// A set-based merge of every Thread but 1 into 1: the same rows written in a fixed number of
// statements whatever the number of Threads.
const SET_BASED = [
  `UPDATE emails SET firstThreadId = coalesce(firstThreadId, threadId), threadId = ?1, updatedChange = ?2
   FROM json_each(?3) j WHERE emails.threadId = j.value`,
  "UPDATE thread_refs SET threadId = ?1 FROM json_each(?3) j WHERE thread_refs.threadId = j.value",
  "DELETE FROM threads WHERE id IN (SELECT value FROM json_each(?3))",
  `SELECT c.threadId, c.mailboxId, c.emails, c.unread FROM json_each(?3) j
   JOIN thread_counts c ON c.threadId = j.value`,
  `INSERT INTO thread_counts (threadId, mailboxId, emails, unread)
   SELECT ?1, c.mailboxId, sum(c.emails), sum(c.unread) FROM thread_counts c
   WHERE c.threadId = ?1 OR c.threadId IN (SELECT value FROM json_each(?3)) GROUP BY c.mailboxId
   ON CONFLICT (threadId, mailboxId) DO UPDATE SET emails = excluded.emails, unread = excluded.unread`,
  "DELETE FROM thread_counts WHERE threadId IN (SELECT value FROM json_each(?3))",
];

// One Thread is a plain reply, no merge. A delivery cites at most 50 references (MAX_REFERENCES).
// Two Threads of 5000 merge at the cap (5000 Emails and 5000 references move, MERGE_MAX_ROWS);
// the larger cases pass it and join the largest Thread without merging.
const CASES: [threads: number, size: number][] = [
  [1, 50_000],
  [2, 3],
  [10, 3],
  [50, 3],
  [2, 5000],
  [2, 25_000],
  [10, 5000],
];

test.each(CASES)(
  "deliver merging %i Threads of %i Emails at 250k",
  async (threads, size) => {
    const name = `merge ${threads} Threads of ${size}`;
    await runInDurableObject(
      env.ACCOUNT.get(env.ACCOUNT.idFromName(`current ${name}`)),
      (instance: AccountDO, state) => {
        instance.store.initialize("thread-merge-scale");
        seedCitedThreads(instance.db, TOTAL, threads, size);
        const measured = observe(state.storage);
        const traced: {
          query: string;
          rowsRead: number;
          rowsWritten: number;
        }[] = [];
        const exec = measured.db.exec.bind(measured.db);
        const db: Db = {
          ...measured.db,
          exec: <T>(query: string, ...params: SqlValue[]): T[] => {
            const before = measured.counts();
            const rows = exec<T>(query, ...params);
            const after = measured.counts();
            traced.push({
              query,
              rowsRead: after.rowsRead - before.rowsRead,
              rowsWritten: after.rowsWritten - before.rowsWritten,
            });
            return rows;
          },
          run: (query, ...params) => {
            const before = measured.counts();
            const result = measured.db.run(query, ...params);
            const after = measured.counts();
            traced.push({
              query,
              rowsRead: after.rowsRead - before.rowsRead,
              rowsWritten: after.rowsWritten - before.rowsWritten,
            });
            return result;
          },
        };
        const store = new AccountStore(db);
        const start = performance.now();
        const delivered = store
          .deliver(citingDelivery(threads, size), {
            inbound: true,
            keywords: [],
            mailboxIds: [store.mailboxIdByRole("inbox")],
          })
          .unwrap();
        const ms = Math.round(performance.now() - start);
        expect(delivered.threadId).toBe("1");
        const counts = measured.counts();
        const perThread = traced.filter(({ query }) =>
          PER_THREAD.some((prefix) => query.trim().startsWith(prefix))
        );
        benchResult(`deliver ${name}, ${TOTAL} Emails`, {
          ms,
          rowsRead: counts.rowsRead,
          statements: counts.statements,
        });
        console.log(
          JSON.stringify({
            case: name,
            heaviest: traced
              .filter((t) => t.rowsRead > 1000)
              .map((t) => ({
                ...t,
                query: t.query.replaceAll(/\s+/gu, " ").slice(0, 90),
              })),
            mergeRowsRead: perThread.reduce((n, t) => n + t.rowsRead, 0),
            mergeRowsWritten: perThread.reduce((n, t) => n + t.rowsWritten, 0),
            mergeStatements: perThread.length,
            ms,
            total: counts,
          })
        );
      }
    );
    await runInDurableObject(
      env.ACCOUNT.get(env.ACCOUNT.idFromName(`set ${name}`)),
      (instance: AccountDO, state) => {
        instance.store.initialize("thread-merge-scale");
        seedCitedThreads(instance.db, TOTAL, threads, size);
        const absorbed = JSON.stringify(
          Array.from({ length: threads - 1 }, (_, i) => i + 2)
        );
        const candidates = JSON.stringify(
          Array.from({ length: threads }, (_, i) => i + 1)
        );
        // placeInThread's subject check before 2026-10-22, and the EXISTS form it runs since, which
        // stops at one Email with the subject per Thread (the unary + keeps the planner on emails_thread).
        for (const [label, query] of [
          [
            "subject check before",
            "SELECT DISTINCT threadId FROM emails WHERE normalizedSubject = ?2 AND threadId IN (SELECT value FROM json_each(?1))",
          ],
          [
            "subject check by EXISTS",
            `SELECT j.value AS threadId FROM json_each(?1) j
             WHERE EXISTS (SELECT 1 FROM emails e WHERE e.threadId = j.value AND +e.normalizedSubject = ?2)`,
          ],
        ] as const) {
          const check = state.storage.sql.exec(query, candidates, "STATUS");
          expect(check.toArray()).toHaveLength(threads);
          const plan = state.storage.sql
            .exec<{ detail: string }>(
              `EXPLAIN QUERY PLAN ${query}`,
              candidates,
              "STATUS"
            )
            .toArray()
            .map((row) => row.detail);
          console.log(
            JSON.stringify({
              case: `${name}, ${label}`,
              plan,
              rowsRead: check.rowsRead,
            })
          );
        }
        const out = { rowsRead: 0, rowsWritten: 0, statements: 0 };
        const start = performance.now();
        state.storage.transactionSync(() => {
          for (const query of SET_BASED) {
            const cursor = state.storage.sql.exec(query, 1, 2, absorbed);
            cursor.toArray();
            out.statements += 1;
            out.rowsRead += cursor.rowsRead;
            out.rowsWritten += cursor.rowsWritten;
          }
        });
        const ms = Math.round(performance.now() - start);
        expect(
          state.storage.sql
            .exec("SELECT count(*) AS n FROM emails WHERE threadId = 1")
            .one().n
        ).toBe(threads * size);
        const plans = SET_BASED.slice(0, 3).map((query) =>
          state.storage.sql
            .exec<{ detail: string }>(
              `EXPLAIN QUERY PLAN ${query}`,
              1,
              2,
              absorbed
            )
            .toArray()
            .map((row) => row.detail)
        );
        console.log(
          JSON.stringify({ case: `${name}, set-based`, ms, ...out, plans })
        );
      }
    );
  }
);
