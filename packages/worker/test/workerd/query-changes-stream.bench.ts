import { durableObjectDb } from "@cubby/sql/durable-object";
/// <reference types="@cloudflare/vitest-plugin/types" />
/* oxlint-disable no-await-in-loop, no-console -- opt-in local measurements; times are output, never assertions */
// Run: bunx vitest run --config packages/worker/vitest.bench.config.ts query-changes-stream
import type { SqlValue } from "@cubby/store";
import { env, runInDurableObject } from "cloudflare:test";
import { expect, test } from "vitest";

import type { Env } from "../../src/env";
import { benchResult, benchSizes } from "./bench-report";
import { seedMailboxAccount } from "./mailbox-query-fixture";
import { queryChanges, recordChanges } from "./query-changes-fixture";
import { observeDb, traceTotals } from "./reconcile-fixture";

const bindings = env as unknown as Env;

test.each(benchSizes([250_000, 1_000_000]))(
  "stream queryChanges with %i Emails",
  async (total) => {
    const stub = bindings.ACCOUNT.get(
      bindings.ACCOUNT.idFromName(`query-changes-stream-${total}`)
    );
    await seedMailboxAccount(stub, total, "query-changes");
    for (const changed of [1, 50]) {
      for (const collapseThreads of [false, true]) {
        const measured = await runInDurableObject(
          stub,
          async (_instance, state) => {
            const db = durableObjectDb(state.storage);
            const ids = Array.from(
              { length: changed },
              (_, i) => Math.floor(total / 2) + 1 + i
            );
            const sinceQueryState = recordChanges(db, ids);
            const observed = observeDb(db, state.storage.sql);
            let stepped = 0;
            let maxMaterializedRows = 0;
            const { exec } = observed.db;
            observed.db.exec = <T>(sql: string, ...params: SqlValue[]): T[] => {
              const rows = exec<T>(sql, ...params);
              maxMaterializedRows = Math.max(maxMaterializedRows, rows.length);
              return rows;
            };
            observed.db.iterate = function* iterate<T>(
              sql: string,
              ...params: SqlValue[]
            ): Generator<T> {
              const cursor = state.storage.sql.exec(sql, ...params);
              let returnedRows = 0;
              try {
                for (const row of cursor) {
                  returnedRows += 1;
                  stepped += 1;
                  yield row as T;
                }
              } finally {
                observed.trace.push({
                  query: sql,
                  returnedRows,
                  rowsRead: cursor.rowsRead,
                });
              }
            };
            observed.db.iterateRaw = function* iterateRaw<T extends SqlValue[]>(
              sql: string,
              ...params: SqlValue[]
            ): Generator<T> {
              const cursor = state.storage.sql.exec(sql, ...params);
              let returnedRows = 0;
              try {
                for (const row of cursor.raw<T>()) {
                  returnedRows += 1;
                  stepped += 1;
                  yield row;
                }
              } finally {
                observed.trace.push({
                  query: sql,
                  returnedRows,
                  rowsRead: cursor.rowsRead,
                });
              }
            };
            const measurements = [];
            for (let run = 0; run < 4; run += 1) {
              observed.trace.length = 0;
              stepped = 0;
              maxMaterializedRows = 0;
              const start = performance.now();
              const args = {
                calculateTotal: false,
                collapseThreads,
                sinceQueryState,
              };
              const result = await queryChanges(db, args);
              const ms = performance.now() - start;
              // Count on a separate call: instrumenting every cursor step would skew timings.
              expect(await queryChanges(observed.db, args)).toEqual(result);
              const added = result.added as { id: string; index: number }[];
              const removed = result.removed as string[];
              expect(result).not.toHaveProperty("total");
              expect(added.length).toBeGreaterThan(0);
              for (const { id, index } of added) {
                expect(index).toBe(
                  collapseThreads
                    ? Math.floor(total / 3) - Math.floor(Number(id) / 3)
                    : total - Number(id)
                );
              }
              // This maximum counts materialized SQL rows, not heap or cumulative allocations.
              measurements.push({
                added: added.length,
                maxMaterializedRows,
                ms,
                removed: removed.length,
                stepped,
                ...traceTotals(observed.trace),
              });
            }
            return measurements;
          }
        );
        console.log(
          "QUERY_CHANGES_STREAM_WORKERD",
          JSON.stringify({ changed, collapseThreads, measured, total })
        );
        for (const { ms, rowsRead, statements } of measured) {
          benchResult(
            `Email/queryChanges stream, ${changed} changed, collapse ${collapseThreads}, ${total} Emails`,
            { ms, rowsRead, statements }
          );
        }
      }
    }
  }
);
