/// <reference types="@cloudflare/vitest-plugin/types" />
/* oxlint-disable no-await-in-loop -- one request at a time on one object */
// Email/query searches the full-text index once per MATCH expression, however it pages: the work of
// a search is invisible to the statement and row counts, so the query plans' index scans are
// counted instead.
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
const EMAILS = 60;

const or = (...conditions: unknown[]) => ({ conditions, operator: "OR" });
const and = (...conditions: unknown[]) => ({ conditions, operator: "AND" });

/**
 * Filters and how many distinct MATCH expressions each searches. A filter that pages in `steps`
 * may search again in each statement of a page (the probe, the page, and past the end the count):
 * a lone word or prefix, which costs less to search again than to keep, and a search only inside
 * other conditions, unless its page counts the whole result (`searchesOnce` in
 * packages/store/src/mail/email-query.ts).
 */
const filters = (inbox: string) => [
  { filter: { text: "inv pay" }, searches: 1 },
  { filter: { text: '"invoice payment"' }, searches: 1 },
  { filter: { text: "pay zephyr" }, searches: 1 },
  { filter: and({ text: "inv pay" }, { inMailbox: inbox }), searches: 1 },
  { filter: and({ text: "inv" }, { from: "sender" }), searches: 1 },
  { filter: or({ text: "inv" }, { text: "pay" }), searches: 1 },
  {
    filter: or({ text: "inv" }, { text: "pay" }, { minSize: 1 }),
    searches: 1,
    steps: true,
  },
  {
    filter: and({ text: "pay" }, or({ text: "inv" }, { minSize: 1 })),
    searches: 2,
  },
  { filter: and({ text: "inv pay" }, { header: ["X-Tag"] }), searches: 1 },
  { filter: and({ text: "inv" }, { header: ["X-Tag"] }), searches: 1 },
  { filter: { text: "inv" }, searches: 1, steps: true },
  { filter: or({ text: "inv" }, { text: "INV" }), searches: 1, steps: true },
];

const pagings = [
  {},
  { calculateTotal: true },
  { position: 5 },
  { position: 200 },
  { calculateTotal: true, position: -3 },
  { limit: 5, position: -40 },
  { anchorOffset: -20, limit: 5 },
  { anchorOffset: 2, calculateTotal: true },
];

const sorts = [
  [{ isAscending: false, property: "receivedAt" }],
  [{ isAscending: true, property: "subject" }],
];

test("Email/query and Email/queryChanges search the index once per MATCH expression", async () => {
  const stub = bindings.ACCOUNT.get(
    bindings.ACCOUNT.idFromName("email-query-match")
  );
  await runInDurableObject(stub, async (_instance, state) => {
    const db = durableObjectDb(state.storage);
    const store = new AccountStore(db);
    store.initialize("email-query-match");
    const inbox = store.mailboxIdByRole("inbox");
    db.transaction(() => {
      for (let i = 0; i < EMAILS; i += 1) {
        const record = parseDelivery(
          new TextEncoder().encode(
            `From: sender@example.org\r\nSubject: Invoice ${i % 7}\r\nX-Tag: ${i % 2}\r\n\r\nInvoice payment${i % 10 === 0 ? " zephyr" : ""}`
          ),
          { from: "sender@example.org", to: "me@example.org" },
          `match-${i}`,
          new Date(Date.UTC(2026, 9, 1, 0, i)).toISOString()
        );
        store.deliver(record, { keywords: [], mailboxIds: [inbox] }).unwrap();
      }
    });
    // The index scans in the plans of the statements a request runs.
    let scanned = 0;
    const countScans = (sql: string, params: SqlValue[]): void => {
      if (sql.includes("fts MATCH")) {
        scanned += db
          .exec<{ detail: string }>(`EXPLAIN QUERY PLAN ${sql}`, ...params)
          .filter((row) =>
            row.detail.startsWith("SCAN fts VIRTUAL TABLE")
          ).length;
      }
    };
    const observed: Db = {
      ...db,
      exec: <T>(sql: string, ...params: SqlValue[]): T[] => {
        countScans(sql, params);
        return db.exec<T>(sql, ...params);
      },
      iterate: <T>(sql: string, ...params: SqlValue[]) => {
        countScans(sql, params);
        return db.iterate<T>(sql, ...params);
      },
      iterateRaw: <T extends SqlValue[]>(
        sql: string,
        ...params: SqlValue[]
      ) => {
        countScans(sql, params);
        return db.iterateRaw<T>(sql, ...params);
      },
    };
    const ctx: MethodContext = {
      account: () => null,
      accountId: "email-query-match",
      createdIds: new Map(),
      db: observed,
      emit: () => {
        throw new Error("Email/query must not emit an implicit response");
      },
      limits: DEFAULT_LIMITS,
      now: Date.now,
      role: "admin",
      store,
    };
    const call = async (name: string, args: object) => {
      const method = METHODS.get(name);
      if (method?.kind !== "account") {
        throw new Error(`${name} must be an Account method`);
      }
      scanned = 0;
      const result = await method.handler(
        { accountId: ctx.accountId, ...args },
        ctx
      );
      return { response: result.unwrap(), scans: scanned };
    };
    for (const { filter, searches, steps = false } of filters(inbox)) {
      const searched = (scans: number, label: string) => {
        // Some scan is always counted, so a plan reworded by SQLite cannot pass as none.
        expect(scans, label).toBeGreaterThan(0);
        expect(scans, label).toBeLessThanOrEqual(
          steps ? 3 * searches : searches
        );
        expect(scans, label).toBeGreaterThanOrEqual(searches);
      };
      for (const sort of sorts) {
        for (const collapseThreads of [false, true]) {
          const query = { collapseThreads, filter, sort };
          const all = await call("Email/query", { ...query, limit: EMAILS });
          const { ids, queryState } = all.response as {
            ids: string[];
            queryState: string;
          };
          searched(all.scans, JSON.stringify(query));
          for (const paging of pagings) {
            const args = {
              ...query,
              ...paging,
              ...("anchorOffset" in paging
                ? { anchor: ids[Math.floor(ids.length / 2)] }
                : {}),
            };
            const page = await call("Email/query", args);
            searched(page.scans, JSON.stringify(args));
          }
          const changes = await call("Email/queryChanges", {
            ...query,
            calculateTotal: true,
            sinceQueryState: queryState,
          });
          searched(changes.scans, JSON.stringify(query));
        }
      }
    }
  });
});
