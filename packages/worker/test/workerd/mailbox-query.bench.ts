import { durableObjectDb } from "@cubby/sql/durable-object";
/// <reference types="@cloudflare/vitest-plugin/types" />
/* oxlint-disable no-await-in-loop, no-console -- sequential local measurements; times are output, never assertions */
// Old versus selected plan, through Email/query, including the count-hint read.
// Run: bun run --cwd packages/worker bench:mailbox
import { AccountStore } from "@cubby/store";
import type { Db, SqlValue } from "@cubby/store";
import { env, runInDurableObject } from "cloudflare:test";
import { expect, test } from "vitest";

import type { Env } from "../../src/env";
import { benchResult, benchSizes } from "./bench-report";
import { queryMailbox, seedMailboxAccount } from "./mailbox-query-fixture";

const bindings = env as unknown as Env;

test.each(benchSizes([250_000, 1_000_000]))(
  "Email/query with %i Emails",
  async (total) => {
    const stub = bindings.ACCOUNT.get(
      bindings.ACCOUNT.idFromName(`mailbox-bench-${total}`)
    );
    await seedMailboxAccount(stub, total, "mailbox-plan");

    for (const role of ["inbox", "drafts", "archive"] as const) {
      const measured = await runInDurableObject(
        stub,
        async (_instance, state) => {
          const db = durableObjectDb(state.storage);
          const store = new AccountStore(db);
          const filter = { inMailbox: store.mailboxIdByRole(role) };
          let rowsRead = 0;
          const observed: Db = {
            ...db,
            exec: <T>(sql: string, ...params: SqlValue[]): T[] => {
              const cursor = state.storage.sql.exec(sql, ...params);
              const rows = cursor.toArray();
              rowsRead += cursor.rowsRead;
              return rows as T[];
            },
          };
          const baseline = { conditions: [filter], operator: "AND" };
          const old = await queryMailbox(db, { filter: baseline, limit: 50 });
          expect(await queryMailbox(db, { filter, limit: 50 })).toEqual(old);
          const measurements: { plan: string; ms: number; rowsRead: number }[] =
            [];
          for (let run = 0; run < 5; run += 1) {
            for (const plan of ["old", "selected"]) {
              rowsRead = 0;
              const start = performance.now();
              const result = await queryMailbox(observed, {
                filter: plan === "old" ? baseline : filter,
                limit: 50,
              });
              const ms = performance.now() - start;
              expect(result).toEqual(old);
              measurements.push({ ms, plan, rowsRead });
            }
          }
          return measurements;
        }
      );
      console.log(
        "MAILBOX_QUERY_WORKERD",
        JSON.stringify({ measured, role, total })
      );
      for (const { ms, plan, rowsRead } of measured) {
        if (plan === "selected") {
          benchResult(`Email/query inMailbox ${role}, ${total} Emails`, {
            ms,
            rowsRead,
          });
        }
      }
    }
  }
);
