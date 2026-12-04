import { durableObjectDb } from "@cubby/sql/durable-object";
/// <reference types="@cloudflare/vitest-plugin/types" />
/* oxlint-disable no-await-in-loop, no-console -- opt-in local measurements; times are output, never assertions */
// Run: bun run --cwd packages/worker bench:query-changes
import { AccountStore } from "@cubby/store";
import { env, runInDurableObject } from "cloudflare:test";
import { expect, test } from "vitest";

import type { Env } from "../../src/env";
import { benchResult, benchSizes } from "./bench-report";
import { seedMailboxAccount } from "./mailbox-query-fixture";
import { queryChanges, recordChanges } from "./query-changes-fixture";
import { observeDb, traceTotals } from "./reconcile-fixture";

const bindings = env as unknown as Env;

test.each(benchSizes([250_000, 1_000_000]))(
  "Email/queryChanges with %i Emails",
  async (total) => {
    const stub = bindings.ACCOUNT.get(
      bindings.ACCOUNT.idFromName(`query-changes-${total}`)
    );
    await seedMailboxAccount(stub, total, "query-changes");
    for (const role of [null, "inbox", "archive"] as const) {
      for (const changed of [0, 1, 50]) {
        for (const collapseThreads of [false, true]) {
          const measured = await runInDurableObject(
            stub,
            async (_instance, state) => {
              const db = durableObjectDb(state.storage);
              const store = new AccountStore(db);
              const ids = Array.from({ length: changed }, (_, i) =>
                role === "inbox" ? 501 + i : Math.floor(total / 2) + 1 + i
              );
              const sinceQueryState = recordChanges(db, ids);
              const observed = observeDb(db, state.storage.sql);
              const measurements = [];
              for (let run = 0; run < 3; run += 1) {
                observed.trace.length = 0;
                const start = performance.now();
                const result = await queryChanges(observed.db, {
                  calculateTotal: false,
                  collapseThreads,
                  filter:
                    role === null
                      ? null
                      : { inMailbox: store.mailboxIdByRole(role) },
                  sinceQueryState,
                });
                const ms = performance.now() - start;
                expect(result.oldQueryState).toBe(sinceQueryState);
                expect(result).not.toHaveProperty("total");
                if (changed === 0) {
                  expect(result.added).toEqual([]);
                  expect(result.removed).toEqual([]);
                }
                measurements.push({ ms, ...traceTotals(observed.trace) });
              }
              return measurements;
            }
          );
          console.log(
            "QUERY_CHANGES_WORKERD",
            JSON.stringify({ changed, collapseThreads, measured, role, total })
          );
          for (const { ms, rowsRead, statements } of measured) {
            benchResult(
              `Email/queryChanges ${role ?? "all"}, ${changed} changed, collapse ${collapseThreads}, ${total} Emails`,
              { ms, rowsRead, statements }
            );
          }
        }
      }
    }

    // Evaluate the proposed indexed prefix COUNT before adding a rank planner. The targets are
    // current representatives near the middle; each thread has three Emails. This isolates the
    // rank cost, without the additional membership/history reads of a complete queryChanges call.
    for (const collapseThreads of [false, true]) {
      for (const changed of [1, 50]) {
        const measured = await runInDurableObject(stub, (_instance, state) => {
          const db = durableObjectDb(state.storage);
          const observed = observeDb(db, state.storage.sql);
          const sibling = collapseThreads
            ? `AND NOT EXISTS (SELECT 1 FROM emails s WHERE s.threadId = e.threadId
               AND (s.receivedAt, s.id) > (e.receivedAt, e.id))`
            : "";
          const measurements = [];
          const middle = Math.floor(total / 6) * 3 + 2;
          for (let run = 0; run < 3; run += 1) {
            observed.trace.length = 0;
            const start = performance.now();
            for (let i = 0; i < changed; i += 1) {
              const id = middle + 3 * i;
              const [rank] = observed.db.exec<{ n: number }>(
                `SELECT count(*) AS n FROM emails e
               WHERE (e.receivedAt, e.id) > (?, ?) ${sibling}`,
                1_790_000_000_000 + id * 1000,
                id
              );
              expect(rank?.n).toBe(
                collapseThreads ? Math.ceil((total - id) / 3) : total - id
              );
            }
            measurements.push({
              ms: performance.now() - start,
              ...traceTotals(observed.trace),
            });
          }
          return measurements;
        });
        console.log(
          "QUERY_CHANGES_RANK_CANDIDATE",
          JSON.stringify({ changed, collapseThreads, measured, total })
        );
      }
    }
  }
);
