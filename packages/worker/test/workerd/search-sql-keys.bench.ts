/// <reference types="@cloudflare/vitest-plugin/types" />
/* oxlint-disable no-await-in-loop -- sequential local measurements; times are output, never assertions */
// The conditions SQLite decides by a subquery for every row a search steps (`TEST_ROWS_PER_PAGE`)
// at target scale: IMAP SEARCH of Keywords over a 250k Mailbox and Email/query of Keywords, Mailboxes
// and Threads with its total, up to what SEARCH_KEYS lets one search hold; the dearest each lets
// through; and column comparisons, which are not charged.
// Run: bunx vitest run --config packages/worker/vitest.bench.config.ts search-sql-keys
import {
  AccountStore,
  emailQueryWindow,
  planEmailQuery,
  queryWork,
  SEARCH_PAGES,
  spendSearch,
  TEST_ROWS_PER_PAGE,
} from "@cubby/store";
import type { EmailSearchFilter, MailboxSearchKey } from "@cubby/store";
import { expect, test } from "vitest";

import { benchResult, benchSizes } from "./bench-report";
import { searchBench } from "./search-bench-fixture";

const keyword = (name: string): MailboxSearchKey => ({
  keyword: name,
  kind: "keyword",
});
const not = (key: MailboxSearchKey): MailboxSearchKey => ({ key, kind: "not" });
const many = (
  kind: "and" | "or",
  n: number,
  key: (i: number) => MailboxSearchKey
): MailboxSearchKey => ({
  keys: Array.from({ length: n }, (_, i) => key(i)),
  kind,
});
/** `n` Comparators of `property` by Keywords no Email has. */
const bySeen = (property: string, n: number) =>
  Array.from({ length: n }, (_, i) => ({
    isAscending: false,
    keyword: `absent${i}`,
    property,
  }));
/** A budget no search here spends, to time a search the budget refuses. */
const UNBUDGETED = 1_000_000_000;
const anyOf = (conditions: object[]) => ({ conditions, operator: "OR" });
const absent = (n: number, property = "hasKeyword") =>
  Array.from({ length: n }, (_, i) => ({ [property]: `absent${i}` }));

test.each(benchSizes([250_000]))(
  "SQL-decided search keys with %i Emails",
  async (total) => {
    const { imap, inbox, inDb, jmap } = await searchBench(
      "search-sql-keys-bench",
      total
    );
    // Half the Emails seen, one in twenty flagged, one in ten with a label, the oldest `oldest`.
    await inDb((db) => {
      db.run(
        `INSERT INTO keywords (emailId, keyword)
         SELECT id, '$seen' FROM emails WHERE id % 2 = 0
         UNION ALL SELECT id, '$flagged' FROM emails WHERE id % 20 = 0
         UNION ALL SELECT id, 'label' || (id % 50) FROM emails WHERE id % 10 = 0
         UNION ALL SELECT 1, 'oldest'`
      );
      db.run(
        "UPDATE meta SET value = (SELECT max(id) + 1 FROM emails) WHERE key = 'next_email_id'"
      );
      new AccountStore(db).mailboxStates([inbox], { kind: "owner" });
    });

    // Ordinary searches.
    await imap("ALL", { keys: [], kind: "and" });
    await imap("UNSEEN", not(keyword("$seen")));
    await imap("FLAGGED", keyword("$flagged"));
    await imap("UNSEEN UNDELETED", {
      keys: [not(keyword("$seen")), not({ kind: "deleted" })],
      kind: "and",
    });
    await imap("UID 1:1000 UNSEEN", {
      keys: [{ kind: "uid", ranges: [[1, 1000]] }, not(keyword("$seen"))],
      kind: "and",
    });
    await jmap("notKeyword $seen", { notKeyword: "$seen" });
    await jmap("inMailbox and notKeyword $seen", {
      inMailbox: String(inbox),
      notKeyword: "$seen",
    });

    // Keywords past the budget, refused since the charge.
    for (const n of [4, 31]) {
      await imap(
        `${n} NOT KEYWORD`,
        many("and", n, (i) => not(keyword(`absent${i}`)))
      );
    }
    await imap(
      "OR of 63 KEYWORD",
      many("or", 63, (i) => keyword(`absent${i}`))
    );
    await jmap("8 hasKeyword ORed", anyOf(absent(8)));
    await jmap("63 hasKeyword ORed", anyOf(absent(63)));
    await jmap(
      "16 someInThreadHaveKeyword ORed",
      anyOf(absent(16, "someInThreadHaveKeyword"))
    );
    await jmap(
      "16 inMailbox ORed",
      anyOf(
        Array.from({ length: 16 }, (_, i) => ({ inMailbox: String(1000 + i) }))
      )
    );

    // The dearest each lets through.
    await imap(
      "3 NOT KEYWORD",
      many("and", 3, (i) => not(keyword(`absent${i}`)))
    );
    // 61 Keywords, an OR, a UID set and the AND: SEARCH_KEYS.
    const fit = Math.floor((SEARCH_PAGES * TEST_ROWS_PER_PAGE) / 61) - 1;
    await imap(`UID 1:${fit} OR of 61 KEYWORD`, {
      keys: [
        { kind: "uid", ranges: [[1, fit]] },
        many("or", 61, (i) => keyword(`absent${i}`)),
      ],
      kind: "and",
    });
    await jmap(
      "3 hasKeyword ORed, the oldest Email matching",
      anyOf([{ hasKeyword: "oldest" }, ...absent(2)])
    );
    await jmap("someInThreadHaveKeyword, the oldest Thread matching", {
      someInThreadHaveKeyword: "oldest",
    });
    await jmap(
      "someInThreadHaveKeyword and hasKeyword ORed",
      anyOf([{ someInThreadHaveKeyword: "absent" }, { hasKeyword: "oldest" }])
    );

    // Column comparisons, not charged.
    await imap(
      "OR of 63 LARGER",
      many("or", 63, (i) => ({ kind: "larger", size: 1000 + i }))
    );
    await imap(
      "OR of 63 DELETED",
      many("or", 63, () => ({ kind: "deleted" }))
    );

    // Sorts by Keywords: each comparator a test of every row.
    await jmap(
      "sorted by 16 hasKeyword, unbudgeted",
      null,
      UNBUDGETED,
      bySeen("hasKeyword", 16)
    );
    await jmap(
      "sorted by 8 someInThreadHaveKeyword, unbudgeted",
      null,
      UNBUDGETED,
      bySeen("someInThreadHaveKeyword", 8)
    );
    await jmap("sorted by 1 someInThreadHaveKeyword", null, SEARCH_PAGES, [
      {
        isAscending: false,
        keyword: "$flagged",
        property: "someInThreadHaveKeyword",
      },
    ]);

    // A Mailbox of 2,000 ANDed with three Keywords.
    const small = await inDb((db) => {
      const archive = new AccountStore(db).mailboxIdByRole("archive");
      db.run(
        "INSERT INTO memberships (emailId, mailboxId, uid, deleted, addedChange) SELECT id, ?, id, 0, 1 FROM emails WHERE id > ?",
        archive,
        total - 2000
      );
      db.run(
        "UPDATE mailboxes SET totalEmails = 2000, uidNext = ? WHERE id = ?",
        total + 1,
        archive
      );
      return archive;
    });
    await jmap("a Mailbox of 2,000 and 3 notKeyword", {
      conditions: [
        { inMailbox: String(small) },
        { notKeyword: "$seen" },
        { notKeyword: "$flagged" },
        { notKeyword: "$answered" },
      ],
      operator: "AND",
    });

    // One Thread of THREAD unread Emails.
    const THREAD = 20_000;
    await inDb((db) => {
      db.run("UPDATE emails SET threadId = 1 WHERE id <= ?", THREAD);
      db.run(
        "DELETE FROM keywords WHERE emailId <= ? AND keyword = '$seen'",
        THREAD
      );
    });
    await jmap(`someInThreadHaveKeyword $seen, a Thread of ${THREAD}`, {
      someInThreadHaveKeyword: "$seen",
    });
    await jmap(`allInThreadHaveKeyword $seen, a Thread of ${THREAD}`, {
      allInThreadHaveKeyword: "$seen",
    });
    await jmap(
      `allInThreadHaveKeyword $seen and hasKeyword ORed, a Thread of ${THREAD}`,
      anyOf([{ allInThreadHaveKeyword: "$seen" }, { hasKeyword: "absent" }])
    );
    await jmap(
      `allInThreadHaveKeyword of 4 Keywords ORed, a Thread of ${THREAD}, unbudgeted`,
      anyOf(
        ["$seen", "$flagged", "label7", "label8"].map((k) => ({
          allInThreadHaveKeyword: k,
        }))
      ),
      UNBUDGETED
    );
    await jmap(`noneInThreadHaveKeyword $flagged, a Thread of ${THREAD}`, {
      noneInThreadHaveKeyword: "$flagged",
    });

    // As a User with their own `$seen`, and as a sharee who reads the Junk Mailbox, the odd half:
    // the store's plan, charge and page, as Email/query takes them with the viewer and Mailboxes.
    const junk = await inDb((db) => {
      const id = Number(new AccountStore(db).mailboxIdByRole("junk"));
      db.run(
        "INSERT INTO memberships (emailId, mailboxId, uid, deleted, addedChange) SELECT id, ?, id, 0, 1 FROM emails WHERE id % 2 = 1",
        id
      );
      db.run(
        "UPDATE mailboxes SET totalEmails = ?, uidNext = ? WHERE id = ?",
        total / 2,
        total + 1,
        id
      );
      db.run("INSERT INTO seen_viewers (userId) VALUES ('u1')");
      db.run(
        `INSERT INTO user_seen (emailId, viewerId, seen, changeId)
         SELECT id, (SELECT viewerId FROM seen_viewers WHERE userId = 'u1'),
           CASE WHEN id % 8 = 0 THEN 0 ELSE 1 END, 1
         FROM emails WHERE id % 4 = 1 OR id % 8 = 0`
      );
      return id;
    });
    const viewed = async (
      name: string,
      query: Omit<Parameters<typeof planEmailQuery>[1], "collapseThreads">,
      anchor: number | null = null
    ) => {
      for (let run = 0; run < 3; run += 1) {
        await inDb((db) => {
          const budget = { pages: UNBUDGETED };
          const start = performance.now();
          const plan = planEmailQuery(
            db,
            { ...query, collapseThreads: false },
            { budget, matchHeader: () => false }
          ).unwrap();
          spendSearch(
            db,
            budget,
            queryWork(db, plan, {
              anchored: anchor !== null,
              position: 0,
              sortsAll: anchor !== null,
            })
          );
          if (plan.kind === "sql") {
            emailQueryWindow(db, plan, {
              anchor: anchor === null ? null : { id: anchor, offset: 0 },
              limit: 50,
              position: 0,
              total: true,
            });
          }
          const ms = performance.now() - start;
          const pages = Math.round(UNBUDGETED - budget.pages);
          benchResult(`Email/query ${name}, ${total} Emails`, { ms });
          console.log(
            `  ${pages} pages, ${pages <= SEARCH_PAGES ? "admitted" : "refused"}`
          );
        });
      }
    };
    const byDate = [{ ascending: false, property: "receivedAt" as const }];
    for (const [who, viewer, mailboxes] of [
      ["as a User", "u1", null],
      ["as a sharee", "u1", [junk]],
    ] as const) {
      const view = { mailboxes: mailboxes && [...mailboxes], viewer };
      for (const property of [
        "someInThreadHaveKeyword",
        "allInThreadHaveKeyword",
        "noneInThreadHaveKeyword",
      ] as const) {
        const own = { [property]: "$seen" } as EmailSearchFilter;
        await viewed(`${property} $seen ${who}`, {
          ...view,
          filter: own,
          sort: byDate,
        });
        await viewed(`${property} $seen and hasKeyword ORed ${who}`, {
          ...view,
          filter: {
            conditions: [own, { hasKeyword: "absent" }],
            operator: "OR",
          },
          sort: byDate,
        });
      }
      await viewed(`sorted by allInThreadHaveKeyword $seen ${who}`, {
        ...view,
        filter: null,
        sort: [
          {
            ascending: false,
            keyword: "$seen",
            property: "allInThreadHaveKeyword",
          },
        ],
      });
      // Three statements from an anchor: a count, the anchor's position and the page.
      await viewed(
        `noneInThreadHaveKeyword $flagged from an anchor ${who}`,
        {
          ...view,
          filter: { noneInThreadHaveKeyword: "$flagged" },
          sort: byDate,
        },
        THREAD + 3
      );
    }
    expect(total).toBeGreaterThan(0);
  }
);
