// IMAP's 100k flows: SELECT, UID FETCH 1:* by pages, an IDLE wakeup after
// 500 flag changes, a resync below the retained Changes and SEARCH's substring scan, on one 100k
// Mailbox (ADR 0035).
// Opt-in: bunx vitest run --config packages/store/vitest.bench.config.ts mailbox-imap.bench.ts
import type { Db } from "@cubby/sql";
import { env, runInDurableObject } from "cloudflare:test";
import { expect, test } from "vitest";

import { FETCH_META_PAGE } from "../../src/imap/mailbox-imap";
import type { ImapViewer } from "../../src/imap/mailbox-imap";
import { AccountStore } from "../../src/store";
import { benchResult } from "./bench-report";
import { observe, resetUpdates, seedUpdates } from "./email-update-fixture";
import type { AccountDO } from "./worker";

const TOTAL = 100_000;
const OWNER: ImapViewer = { kind: "owner" };

test("IMAP reads of a 100k Mailbox", async () => {
  await runInDurableObject(
    env.ACCOUNT.get(env.ACCOUNT.idFromName("mailbox-imap-bench")),
    (instance: AccountDO, state) => {
      instance.store.initialize("mailbox-imap-bench");
      seedUpdates(instance.db, TOTAL, TOTAL);
      resetUpdates(instance.db);
      const inbox = instance.store.mailboxIdByRole("inbox");
      const run = <T>(
        name: string,
        use: (store: AccountStore, db: Db) => T
      ) => {
        const measured = observe(state.storage);
        const start = performance.now();
        const out = use(new AccountStore(measured.db), measured.db);
        const ms = performance.now() - start;
        const { rowsRead, statements } = measured.counts();
        benchResult(`IMAP ${name}, ${TOTAL} Emails`, {
          ms,
          rowsRead,
          statements,
        });
        return out;
      };
      const selected = run("SELECT, filling the stored state", (store) =>
        store.mailboxUids(inbox, OWNER)
      );
      run("SELECT", (store) => store.mailboxUids(inbox, OWNER));
      run("UID FETCH 1:* (FLAGS MODSEQ) by pages", (store) => {
        let fetched = 0;
        for (let uid = 1; uid <= TOTAL; uid += FETCH_META_PAGE) {
          fetched +=
            store.fetchMeta(
              inbox,
              Array.from({ length: FETCH_META_PAGE }, (_, i) => uid + i),
              OWNER
            )?.page.length ?? 0;
        }
        expect(fetched).toBe(TOTAL);
      });
      for (const result of instance.store.updateEmails(
        Array.from(
          { length: 500 },
          (_, i) => [String(i + 1), { addKeywords: ["$flagged"] }] as const
        ),
        "jmap"
      )) {
        result.unwrap();
      }
      const since = selected?.highestModseq ?? 0;
      const uidNext = selected?.uidNext ?? 0;
      run("delta after 500 flag changes", (store) =>
        expect(
          store.mailboxDelta(inbox, OWNER, since, uidNext)?.changed.uids.length
        ).toBe(500)
      );
      run("delta below the retained Changes", (store, db) => {
        db.run(
          "UPDATE meta SET value = (SELECT value + 1 FROM meta WHERE key = 'change_counter') WHERE key = 'oldest_change'"
        );
        expect(
          store.mailboxDelta(inbox, OWNER, since, uidNext)?.changed.uids.length
        ).toBe(500);
      });
      // SEARCH FROM matches a substring in JS over every row, unbudgeted (ADR 0048).
      instance.db.run(
        `UPDATE emails SET fromJson = json_array(json_object('name', 'Sender ' || id,
           'email', 'sender' || id || '@example.com'))`
      );
      run("SEARCH FROM substring", (store) =>
        expect(
          store
            .mailboxSearch(
              inbox,
              OWNER,
              { field: "from", kind: "contains", value: "SENDER 77" },
              { budget: { pages: Infinity }, headerValues: () => [] }
            )
            .unwrap().uids.length
        ).toBe(1111)
      );
    }
  );
});
