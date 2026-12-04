/// <reference types="@cloudflare/vitest-plugin/types" />
import { DEFAULT_LIMITS, METHODS } from "@cubby/jmap";
import type { MethodContext } from "@cubby/jmap";
import { parseDelivery } from "@cubby/mime";
import { durableObjectDb } from "@cubby/sql/durable-object";
import { AccountStore } from "@cubby/store";
import type { Db, SqlValue } from "@cubby/store";
import { env, runInDurableObject } from "cloudflare:test";
import { expect, test } from "vitest";

import type { Env } from "../../src/env";

const bindings = env as unknown as Env;
const scenarios = [
  { filter: { text: "inv" }, name: "common prefix" },
  {
    filter: {
      conditions: [{ subject: "inv" }, { body: "bill pay" }],
      operator: "OR",
    },
    name: "multiple expressions and columns",
  },
  { filter: { text: "absentprefix" }, name: "absent prefix" },
];

test.each(
  scenarios.flatMap((scenario) =>
    [1, 181].map((count) => ({ ...scenario, count }))
  )
)(
  "SearchSnippet/get uses MATCH alone for $count ids: $name",
  async ({ count, filter, name }) => {
    const stub = bindings.ACCOUNT.get(
      bindings.ACCOUNT.idFromName(`snippet-plan-${name}-${count}`)
    );
    await runInDurableObject(stub, async (_instance, state) => {
      const db = durableObjectDb(state.storage);
      const store = new AccountStore(db);
      store.initialize("snippet-plan");
      const record = parseDelivery(
        new TextEncoder().encode(
          "From: sender@example.org\r\nSubject: Invoice\r\n\r\nInvoice billing payment"
        ),
        { from: "sender@example.org", to: "me@example.org" },
        "snippet",
        "2026-10-01T00:00:00.000Z"
      );
      const emailIds = db
        .transaction(() =>
          Array.from(
            { length: 181 },
            (_, i) =>
              store
                .deliver(
                  { ...record, blobHash: `snippet-${i}` },
                  { keywords: [], mailboxIds: [store.mailboxIdByRole("inbox")] }
                )
                .unwrap().emailId
          )
        )
        .toReversed()
        .slice(0, count);
      const chunkSizes: number[] = [];
      const observed: Db = {
        ...db,
        exec: <T>(sql: string, ...params: SqlValue[]): T[] => {
          const rows = db.exec<T>(sql, ...params);
          if (sql.includes("fts MATCH")) {
            const plan = db.exec<{ detail: string }>(
              `EXPLAIN QUERY PLAN ${sql}`,
              ...params
            );
            // MATCH alone drives; the ids are only a list each match is tested against.
            expect(plan.map((row) => row.detail)).toEqual([
              "SCAN fts VIRTUAL TABLE INDEX 0:M7",
              "LIST SUBQUERY 1",
              "SCAN json_each VIRTUAL TABLE INDEX 1:",
              "CREATE BLOOM FILTER",
            ]);
            const requested = JSON.parse(String(params[6])) as number[];
            expect(rows).toHaveLength(
              name === "absent prefix" ? 0 : requested.length
            );
            // The old singleton-IN plan returns unrequested matches too. Compare the requested
            // subject/preview rows, while the cardinality assertion above guards that defect.
            expect(rows).toEqual(
              db
                .exec<{ id: number }>(
                  sql.replace("+rowid IN", "rowid IN"),
                  ...params
                )
                .filter((row) => requested.includes(row.id))
            );
            chunkSizes.push(requested.length);
          }
          return rows;
        },
      };
      const method = METHODS.get("SearchSnippet/get");
      if (method?.kind !== "account") {
        throw new Error("SearchSnippet/get must be an Account method");
      }
      const ctx: MethodContext = {
        account: () => null,
        accountId: "snippet-plan",
        createdIds: new Map(),
        db: observed,
        emit: () => {
          throw new Error(
            "SearchSnippet/get must not emit an implicit response"
          );
        },
        limits: DEFAULT_LIMITS,
        now: Date.now,
        role: "admin",
        store,
      };
      const result = await method.handler(
        { accountId: ctx.accountId, emailIds, filter },
        ctx
      );
      const response = result.unwrap();
      // The index is searched once for all the ids.
      expect(chunkSizes).toEqual([count]);
      expect(response.notFound).toBeNull();
      expect(response.list).toEqual(
        emailIds.map((emailId) => ({
          emailId,
          preview:
            name === "absent prefix" ? null : expect.stringContaining("<mark>"),
          subject: name === "absent prefix" ? null : "<mark>Invoice</mark>",
        }))
      );
    });
  }
);
