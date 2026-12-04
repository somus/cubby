/* oxlint-disable no-await-in-loop, no-console -- sequential local benchmark; measurements are output */
import { parseDelivery } from "@cubby/mime";
import { durableObjectDb } from "@cubby/sql/durable-object";
import type { SqlWork } from "@cubby/sql/durable-object";
import { AccountStore } from "@cubby/store";
import type { Db, SqlValue } from "@cubby/store";
import { env, runInDurableObject } from "cloudflare:test";
import { expect, test } from "vitest";

import { rekeyContactDomains } from "../../src/account/contacts";
import { deliverMessage } from "../../src/account/delivery";
import { migrateAccount } from "../../src/account/persistence";
import type { AccountSettings } from "../../src/contracts";
import type { Env } from "../../src/env";
import { benchResult } from "./bench-report";

const settings: AccountSettings = {
  addresses: ["me@example.org"],
  burstPerMinute: 20,
  disabled: false,
  hold: false,
  junkRetentionDays: 30,
  outboundBudgetPerDay: 500,
  quotaHardBytes: 10_000_000,
  quotaSoftBytes: 9_000_000,
  sendingDomains: ["example.org"],
  sendingSuspended: false,
  shareLimit: 100,
  spamThresholds: { spam: 6, suspicious: 3.5 },
  traceUntil: null,
  trashRetentionDays: 30,
  undoWindowSeconds: 0,
};

test("contact work per delivery at 10k, 100k and 500k contacts", async () => {
  const bindings = env as unknown as Env;
  for (const total of [10_000, 100_000, 500_000]) {
    const stub = bindings.ACCOUNT.get(
      bindings.ACCOUNT.idFromName(`contacts-${total}`)
    );
    for (let start = 1; start <= total; start += 10_000) {
      await runInDurableObject(stub, (_object, state) => {
        state.storage.sql.exec(
          `WITH RECURSIVE n(i) AS (SELECT CAST(? AS INTEGER) UNION ALL SELECT i + 1 FROM n WHERE i < ?)
           INSERT INTO contacts (address, domain, firstSeen, lastSeen, source)
           SELECT 'a@brand' || i || '.com', 'brand' || i || '.com', 1, 1, 'sent' FROM n`,
          start,
          Math.min(total, start + 9999)
        );
      });
    }
    const before = await runInDurableObject(stub, (_object, state) => {
      const db = durableObjectDb(state.storage);
      db.run("DROP TABLE do_contact_domain_skeletons");
      db.run("UPDATE meta SET value = 4 WHERE key = 'do_schema_version'");
      db.run("DELETE FROM meta WHERE key = 'contact_domains_fingerprint'");
      migrateAccount(db);
      return state.storage.sql.databaseSize;
    });
    // The `contact domains` job's runs, each its own call as each is its own alarm; the dearest
    // is reported.
    let payload: string | null = "{}";
    let dearest = { ms: 0, rowsRead: 0, rowsWritten: 0, statements: 0 };
    let runs = 0;
    const rekeyStart = Date.now();
    while (payload !== null) {
      const current = payload;
      const start = Date.now();
      const run: { next: string | null; work: SqlWork } =
        await runInDurableObject(stub, (_object, state) => {
          const db = durableObjectDb(state.storage);
          const next = rekeyContactDomains(db, current);
          return {
            next: next === null ? null : JSON.stringify(next),
            work: db.work(),
          };
        });
      const ms = Date.now() - start;
      if (ms > dearest.ms) {
        dearest = { ms, ...run.work };
      }
      payload = run.next;
      runs += 1;
    }
    const after = await runInDurableObject(
      stub,
      (_object, state) => state.storage.sql.databaseSize
    );
    console.log(
      JSON.stringify({
        after,
        before,
        rekeyMs: Date.now() - rekeyStart,
        runs,
        total,
      })
    );
    benchResult(`contact domains job, dearest run, ${total} contacts`, dearest);
    for (const sender of ["a@brand1.com", "unknown@unrelated.net"]) {
      for (let repeat = 0; repeat < 3; repeat += 1) {
        const start = Date.now();
        const measured = await runInDurableObject(stub, (_object, state) => {
          const base = durableObjectDb(state.storage);
          const counts = {
            contactRows: 0,
            contactStatements: 0,
            rowsRead: 0,
            statements: 0,
          };
          const exec = <T>(query: string, ...params: SqlValue[]): T[] => {
            const cursor = state.storage.sql.exec(query, ...params);
            const rows = cursor.toArray();
            counts.statements += 1;
            counts.rowsRead += cursor.rowsRead;
            if (/\bcontacts\b|\bdo_contact_domain_skeletons\b/u.test(query)) {
              counts.contactStatements += 1;
              counts.contactRows += cursor.rowsRead;
            }
            return rows as T[];
          };
          const db: Db = {
            ...base,
            exec,
            run: (query, ...params) => {
              exec(query, ...params);
              return {
                changes:
                  exec<{ c: number }>("SELECT changes() AS c")[0]?.c ?? 0,
              };
            },
          };
          const store = new AccountStore(db);
          store.initialize("contact-bench");
          Object.assign(counts, {
            contactRows: 0,
            contactStatements: 0,
            rowsRead: 0,
            statements: 0,
          });
          const record = parseDelivery(
            new TextEncoder().encode(
              `From: ${sender}\r\nTo: me@example.org\r\nSubject: hello\r\n\r\nhello`
            ),
            { from: sender, to: "me@example.org" },
            `${sender}-${repeat}`,
            "2026-10-15T12:00:00Z"
          );
          const result = deliverMessage(
            db,
            store,
            record,
            {
              mailFrom: sender,
              rcptTo: "me@example.org",
              retry: false,
            },
            settings,
            Date.now()
          );
          expect(result.outcome).toBe("stored");
          return counts;
        });
        const elapsedMs = Date.now() - start;
        console.log(
          JSON.stringify({ elapsedMs, repeat, sender, total, ...measured })
        );
        benchResult(`deliver from ${sender}, ${total} contacts`, {
          ms: elapsedMs,
          rowsRead: measured.rowsRead,
          statements: measured.statements,
        });
        expect(measured.contactStatements).toBeLessThanOrEqual(8);
        expect(measured.contactRows).toBeLessThanOrEqual(2);
      }
    }
  }
});
