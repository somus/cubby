import { durableObjectDb } from "@cubby/sql/durable-object";
/// <reference types="@cloudflare/vitest-plugin/types" />
import { AccountStore, planEmailQuery } from "@cubby/store";
import type { Db, SqlValue } from "@cubby/store";
import { env, runInDurableObject } from "cloudflare:test";
import { expect, test } from "vitest";

import type { Env } from "../../src/env";
import {
  finishMailboxSeed,
  queryMailbox,
  seedMailboxEmails,
} from "./mailbox-query-fixture";

const bindings = env as unknown as Env;

test("small old folders seed from membership; dense folders retain the date scan", async () => {
  const stub = bindings.ACCOUNT.get(
    bindings.ACCOUNT.idFromName("mailbox-plan")
  );
  await runInDurableObject(stub, async (_instance, state) => {
    const db = durableObjectDb(state.storage);
    const store = new AccountStore(db);
    store.initialize("mailbox-plan");
    seedMailboxEmails(db, 1, 20_000);
    finishMailboxSeed(db);
    const reads: number[] = [];
    const plans: string[][] = [];
    const observed: Db = {
      ...db,
      exec: <T>(sql: string, ...params: SqlValue[]): T[] => {
        const cursor = state.storage.sql.exec(sql, ...params);
        const rows = cursor.toArray();
        if (/\bemails e\b/u.test(sql)) {
          reads.push(cursor.rowsRead);
          plans.push(
            db
              .exec<{ detail: string }>(`EXPLAIN QUERY PLAN ${sql}`, ...params)
              .map((row) => row.detail)
          );
        }
        return rows as T[];
      },
    };
    const check = async (role: "inbox" | "drafts" | "sent" | "archive") => {
      const filter = { inMailbox: store.mailboxIdByRole(role) };
      reads.length = 0;
      plans.length = 0;
      const result = await queryMailbox(observed, { filter, limit: 50 });
      const old = await queryMailbox(db, {
        filter: { conditions: [filter], operator: "AND" },
        limit: 50,
      });
      expect(result).toEqual(old);
      expect(result.ids).toHaveLength(50);
      expect(reads).toHaveLength(1);
      return {
        plan: plans[0]?.join("\n") ?? "",
        rowsRead: reads[0] ?? Infinity,
      };
    };
    const sparse = await check("inbox");
    expect(sparse.rowsRead).toBeLessThan(5000);
    expect(sparse.plan).toContain("SEARCH e USING INTEGER PRIMARY KEY");
    expect(sparse.plan).toContain("(mailboxId=?)");
    expect(sparse.plan).not.toContain("SCAN e");

    const boundary = await check("drafts");
    expect(boundary.plan).toContain("SEARCH e USING INTEGER PRIMARY KEY");
    const above = await check("sent");
    expect(above.plan).toContain("SCAN e USING COVERING INDEX emails_received");
    const dense = await check("archive");
    expect(dense.rowsRead).toBeLessThan(200);
    expect(dense.plan).toContain("SCAN e USING COVERING INDEX emails_received");
  });
});

test("a collapsed pass steps emails_received as a covering index, in both directions", async () => {
  const stub = bindings.ACCOUNT.get(
    bindings.ACCOUNT.idFromName("collapse-plan")
  );
  await runInDurableObject(stub, (_instance, state) => {
    const db = durableObjectDb(state.storage);
    const store = new AccountStore(db);
    store.initialize("collapse-plan");
    seedMailboxEmails(db, 1, 20_000);
    finishMailboxSeed(db);
    const archive = Number(store.mailboxIdByRole("archive"));
    for (const filter of [null, { inMailbox: archive }]) {
      for (const ascending of [false, true]) {
        const p = planEmailQuery(
          db,
          {
            collapseThreads: true,
            filter,
            sort: [{ ascending, property: "receivedAt" }],
          },
          { matchHeader: () => false }
        ).unwrap();
        if (p.kind !== "collapse") {
          throw new Error(`expected a collapsed plan, got ${p.kind}`);
        }
        const plan = db
          .exec<{ detail: string }>(
            `EXPLAIN QUERY PLAN ${p.select.sql}`,
            ...p.select.params
          )
          .map((row) => row.detail);
        expect(plan).toContain("SCAN e USING COVERING INDEX emails_received");
        expect(plan.join("\n")).not.toContain("TEMP B-TREE");
      }
    }
  });
});
