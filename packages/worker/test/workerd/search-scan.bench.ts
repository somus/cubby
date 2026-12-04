/// <reference types="@cloudflare/vitest-plugin/types" />
/* oxlint-disable no-await-in-loop -- sequential local measurements; times are output, never assertions */
// The scans the search budget charges (ADR 0048) at target scale: IMAP SEARCH's substring and HEADER
// keys and Email/query's header conditions, over shapes of the dearest content a sender can write per
// row or per byte: a search of the whole Account, refused, and of each shape the most Emails that
// fit the budget, the dearest search it lets through.
// Run: bunx vitest run --config packages/worker/vitest.bench.config.ts search-scan
import { AccountStore, scanPages, SEARCH_PAGES } from "@cubby/store";
import type { MailboxSearchKey } from "@cubby/store";
import { expect, test } from "vitest";

import { benchSizes } from "./bench-report";
import { searchBench } from "./search-bench-fixture";

/** The Emails each shape but the typical one is written to. */
const SHAPE = 10_000;

// oxlint-disable-next-line no-control-regex -- every ASCII character, controls included
const ASCII = /^[\u0000-\u007F]*$/u;

const RECEIVED =
  "Received: from relay.example.net by mx.example.org; Sat, 25 Oct 2026\r\n";

/** About 2 KB of header block of `line` repeated. */
const block = (line: string): string =>
  line.repeat(Math.floor(2000 / line.length));

/** What one shape writes: a subject, an address list and a header block. */
interface Shape {
  subject: string;
  from: string;
  header: string;
}

const address = (name: string | null, email: string) => ({ email, name });

const TYPICAL: Shape = {
  from: JSON.stringify([address("Sender 12345", "sender12345@example.com")]),
  header: `X-Spam-Flag: NO\r\n${block(RECEIVED)}`,
  subject: "Quarterly report 12345 for the finance team",
};

/** The shapes, the dearest per row or per byte a sender can write among them. */
const SHAPES: Record<string, Shape> = {
  empty: { from: "[]", header: "", subject: "" },
  "empty fields": { ...TYPICAL, header: block("X:\r\n") },
  "empty fields with bare LF": { ...TYPICAL, header: block("X:\n") },
  "empty fields with bare LF and no colon": {
    ...TYPICAL,
    header: block("X\n"),
  },
  "encoded words": {
    ...TYPICAL,
    header: block("X: =?utf-8?q?=C3=A9?=\r\n"),
  },
  "encoded words alternating CJK charsets": {
    ...TYPICAL,
    header: block("X: =?gbk?Q?a?= =?shift_jis?Q?a?= =?iso-2022-jp?Q?a?=\r\n"),
  },
  "encoded words alternating CJK charsets, short fields": {
    ...TYPICAL,
    header: block("X: =?gbk?Q?a?=\r\nX: =?shift_jis?Q?a?=\r\n"),
  },
  "encoded words folded": {
    ...TYPICAL,
    header: `X: ${"=?utf-8?b?w6k=?= ".repeat(110)}\r\n`.replaceAll(
      "= =",
      "=\r\n =?"
    ),
  },
  "encoded words in Latin-2": {
    ...TYPICAL,
    header: block("X: =?iso-8859-2?q?a?=\r\n"),
  },
  "encoded words in an unknown charset": {
    ...TYPICAL,
    header: block("X: =?x?q?a?=\r\n"),
  },
  "encoded words in an unknown charset on one line": {
    ...TYPICAL,
    header: `X: ${"=?x?q?a?= ".repeat(200)}\r\n`,
  },
  "long NFKD expansions": {
    from: JSON.stringify(
      Array.from({ length: 30 }, (_, i) =>
        address("ﷺ".repeat(20), `a${i}@example.com`)
      )
    ),
    header: `X: ${"ﷺ".repeat(1000)}\r\n`,
    subject: "ﷺ".repeat(400),
  },
  "long non-ASCII": {
    from: JSON.stringify(
      Array.from({ length: 30 }, (_, i) =>
        address(`Été ${i}`, `a${i}@example.com`)
      )
    ),
    header: `X: ${"Été ".repeat(500)}\r\n`,
    subject: "Été ".repeat(100),
  },
  "many short addresses": {
    ...TYPICAL,
    from: JSON.stringify(
      Array.from({ length: 60 }, (_, i) => address(null, `a${i}@b.c`))
    ),
  },
  "short ASCII fields": { ...TYPICAL, header: block("X: a\r\n") },
  "short non-ASCII fields": { ...TYPICAL, header: block("X: é\r\n") },
  typical: TYPICAL,
};

const contains = (
  field: "subject" | "from",
  value: string
): MailboxSearchKey => ({ field, kind: "contains", value });
const header = (name: string, value = ""): MailboxSearchKey => ({
  kind: "header",
  name,
  value,
});
const or = (keys: MailboxSearchKey[]): MailboxSearchKey => ({
  keys,
  kind: "or",
});
const uids = (
  first: number,
  last: number,
  key: MailboxSearchKey
): MailboxSearchKey => ({
  keys: [{ kind: "uid", ranges: [[first, last]] }, key],
  kind: "and",
});

/** The UTCDate of Email `id`'s receivedAt in the update fixture. */
const dateOf = (id: number): string =>
  new Date(1_790_000_000_000 + id).toISOString().replace(".000", "");

test.each(benchSizes([250_000]))(
  "search scans with %i Emails",
  async (total) => {
    const { imap, inbox, inDb, jmap } = await searchBench(
      "search-scan-bench",
      total
    );
    const write = (shape: Shape, from: number, to: number) =>
      inDb((db) =>
        db.run(
          "UPDATE emails SET subject = ?, fromJson = ?, headerBlock = ? WHERE id BETWEEN ? AND ?",
          shape.subject,
          shape.from,
          shape.header,
          from,
          to
        )
      );
    for (let from = 1; from <= total; from += 50_000) {
      await write(TYPICAL, from, from + 49_999);
    }
    await inDb((db) =>
      new AccountStore(db).mailboxStates([inbox], { kind: "owner" })
    );

    // The whole Account of typical Emails, refused.
    await imap("SUBJECT of every Email", contains("subject", "zz"));
    await imap("HEADER of every Email", header("Received"));
    await jmap("header of every Email", { header: ["Received"] });

    // A whole Message-ID reads only the Emails with that stored id: found, not refused.
    const target = Math.floor(total / 2);
    await inDb((db) => {
      db.run("UPDATE emails SET messageId = 'm' || id || '@example.org'");
      db.run(
        "UPDATE emails SET headerBlock = ? || headerBlock WHERE id = ?",
        `Message-ID: <m${target}@example.org>\r\n`,
        target
      );
    });
    await imap(
      "HEADER Message-ID of every Email",
      header("Message-ID", `<m${target}@example.org>`)
    );
    await jmap("header Message-ID of every Email", {
      header: ["Message-ID", `<m${target}@example.org>`],
    });

    // Each shape: the most of its Emails a search may scan.
    const first = total - SHAPE + 1;
    /** Each search: its name, its key, the column its keys read and how many keys. */
    const keys: [
      string,
      (n: number) => MailboxSearchKey,
      keyof Shape,
      number,
    ][] = [
      ["SUBJECT", () => contains("subject", "zz"), "subject", 1],
      ["FROM", () => contains("from", "zz"), "from", 1],
      [
        "4 FROM",
        () => or(["za", "zb", "zc", "zd"].map((v) => contains("from", v))),
        "from",
        4,
      ],
      ["HEADER X", () => header("X", "zz"), "header", 1],
      ["HEADER Y", () => header("Y", "zz"), "header", 1],
      [
        "32 HEADER X",
        (n) =>
          or(Array.from({ length: 32 }, (_, i) => header("X", `z${i}${n}`))),
        "header",
        32,
      ],
    ];
    for (const [name, shape] of Object.entries(SHAPES)) {
      // Typical Emails fill the Account; each other shape, its last SHAPE Emails.
      const from = shape === TYPICAL ? 1 : first;
      await write(shape, from, total);
      for (const [keyName, key, column, count] of keys) {
        const length = count * shape[column].length;
        const perRow =
          column !== "header" && ASCII.test(shape[column])
            ? scanPages(count, length, 0)
            : scanPages(count, 0, length);
        const fit = Math.min(
          total - from + 1,
          Math.floor(SEARCH_PAGES / perRow) - 1
        );
        await imap(
          `${keyName} of ${name}, the most that fit`,
          uids(from, from + fit - 1, key(fit))
        );
      }
      // A candidate pays a row of its own beside its condition's (`decide`).
      const fit = Math.min(
        total - from + 1,
        Math.floor(SEARCH_PAGES / scanPages(2, 0, shape.header.length)) - 1
      );
      await jmap(`header X of ${name}, the most that fit`, {
        after: dateOf(from),
        before: dateOf(from + fit),
        header: ["X", "zz"],
      });
    }
    expect(total).toBeGreaterThan(0);
  }
);
