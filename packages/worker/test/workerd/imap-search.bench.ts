/// <reference types="@cloudflare/vitest-plugin/types" />
// IMAP SEARCH HEADER over a 100k Mailbox (ADR 0048): every row's header block decoded by
// the Worker's own matcher, unbudgeted. SUBJECT and FROM are measured in
// the store's mailbox-imap bench.
// Run: bunx vitest run --config packages/worker/vitest.bench.config.ts imap-search
import { durableObjectDb } from "@cubby/sql/durable-object";
import { AccountStore } from "@cubby/store";
import { env, runInDurableObject } from "cloudflare:test";
import { expect, test } from "vitest";

import {
  resetUpdates,
  seedUpdates,
} from "../../../store/test/workerd/email-update-fixture";
import type { Env } from "../../src/env";
import { searchHeaderValues } from "../../src/imap/search";
import { benchResult } from "./bench-report";
import { measure, meterObject } from "./perf-meter";

const bindings = env as unknown as Env;
const TOTAL = 100_000;

test("IMAP SEARCH HEADER of a 100k Mailbox", async () => {
  const stub = bindings.ACCOUNT.get(
    bindings.ACCOUNT.idFromName("imap-search-bench")
  );
  const probe = await meterObject(stub);
  const inDb = <T>(use: (db: ReturnType<typeof durableObjectDb>) => T) =>
    runInDurableObject(stub, (_object, state) =>
      use(durableObjectDb(state.storage))
    );
  // About 2 KB of header block each, as delivered mail carries: one in ten flagged as spam.
  const inbox = await inDb((db) => {
    seedUpdates(db, TOTAL, TOTAL);
    resetUpdates(db);
    db.run(
      `UPDATE emails SET headerBlock = 'X-Spam-Flag: ' || CASE WHEN id % 10 = 0 THEN 'YES' ELSE 'NO' END
         || char(13, 10) || replace(hex(zeroblob(28)), '00',
         'Received: from relay.example.net by mx.example.org; Sat, 25 Oct 2026' || char(13, 10))`
    );
    const store = new AccountStore(db);
    const id = store.mailboxIdByRole("inbox");
    store.mailboxStates([id], { kind: "owner" });
    return id;
  });
  let matched = 0;
  const start = performance.now();
  const work = await measure(probe, () =>
    inDb((db) => {
      matched = new AccountStore(db)
        .mailboxSearch(
          inbox,
          { kind: "owner" },
          {
            key: { kind: "header", name: "X-Spam-Flag", value: "YES" },
            kind: "not",
          },
          { budget: { pages: Infinity }, headerValues: searchHeaderValues }
        )
        .unwrap().uids.length;
    })
  );
  const ms = performance.now() - start;
  expect(matched).toBe(90_000);
  benchResult(`IMAP SEARCH NOT HEADER, ${TOTAL} Emails`, {
    ms,
    rowsRead: work.rowsRead,
    statements: work.statements,
  });
  // The header blocks scanned, which size the store's byte cap.
  expect(work.returnedBytes).toBeGreaterThan(190_000_000);
});
