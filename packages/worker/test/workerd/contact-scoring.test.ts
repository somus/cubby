import { parseDelivery } from "@cubby/mime";
import { score } from "@cubby/spam";
import { durableObjectDb } from "@cubby/sql/durable-object";
import { AccountStore } from "@cubby/store";
import { env, runInDurableObject } from "cloudflare:test";
import { expect, test } from "vitest";

import { contactsReader } from "../../src/account/contacts";
import type { Env } from "../../src/env";
import { rekeyAll } from "../support/contact-keys";
import { observeDb, traceTotals } from "./reconcile-fixture";

const bindings = env as unknown as Env;

test.each([100, 10_000])(
  "scoring has a fixed read budget with %i contacts sharing a registrable skeleton",
  async (total) => {
    const stub = bindings.ACCOUNT.get(
      bindings.ACCOUNT.idFromName(`contact-scoring-${total}`)
    );
    await runInDurableObject(stub, (_instance, state) => {
      const db = durableObjectDb(state.storage);
      db.run(
        `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ?)
      INSERT INTO contacts (address, domain, firstSeen, lastSeen, source)
      SELECT 'a@h' || i || '.shared.com', 'h' || i || '.shared.com', 1, 1, 'sent' FROM n`,
        total
      );
      rekeyAll(db);
      const observed = observeDb(db, state.storage.sql);
      observed.db.iterate = () => {
        throw new Error("scoring must not scan contact history");
      };
      const cases = [
        { lookalike: 0, relationship: -4, sender: "a@h1.shared.com" },
        { lookalike: 0, relationship: -4, sender: "stranger@h1.shared.com" },
        { lookalike: 0, relationship: 0, sender: "stranger@unseen.shared.com" },
        { lookalike: 4, relationship: 0, sender: "stranger@h1.shаred.com" },
        { lookalike: 0, relationship: 0, sender: "stranger@unknown.net" },
      ];
      for (let repeat = 0; repeat < 4; repeat += 1) {
        for (const { sender, relationship, lookalike } of cases) {
          const record = parseDelivery(
            new TextEncoder().encode(
              `From: ${sender}\r\nSubject: hello\r\n\r\nhello`
            ),
            { from: sender, to: "me@example.org" },
            "hash",
            "2026-10-15T12:00:00Z"
          );
          observed.trace.length = 0;
          const result = score(record, {
            bayes: null,
            contacts: contactsReader(
              observed.db,
              new AccountStore(observed.db)
            ),
            ownDomains: [],
          });
          expect(
            result.breakdown.find((entry) => entry.signal === "relationship")
              ?.points
          ).toBe(relationship);
          expect(
            result.breakdown.find((entry) => entry.signal === "lookalike")
              ?.points
          ).toBe(lookalike);
          const work = traceTotals(observed.trace);
          expect(work.statements).toBeLessThanOrEqual(8);
          expect(work.rowsRead).toBeLessThanOrEqual(8);
          expect(work.returnedRows).toBeLessThanOrEqual(2);
        }
      }
    });
  }
);
