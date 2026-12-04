// IMAP SEARCH over one Mailbox (docs/imap-conformance.md S1 to S6): every key, their combinations, the viewer's
// own `$seen` (ADR 0024), a sharee's visibility (ADR 0033) and the substring scan's budget.
import * as fc from "fast-check";
import { describe, expect, test } from "vitest";

import type { ImapViewer } from "../src/imap/mailbox-imap";
import {
  matches,
  SEARCH_SCAN_KEYS,
  SORT_FIELD_CHARS,
} from "../src/imap/mailbox-search";
import type { MailboxSearchKey } from "../src/imap/mailbox-search";
import {
  scanPages,
  SEARCH_KEYS,
  SEARCH_NAME_CHARS,
  SEARCH_PAGES,
  SEARCH_VALUE_CHARS,
} from "../src/mail/email-query";
import type { ShareAccess } from "../src/sharing/object-shares";
import { address } from "./fixtures";
import { DAY, setup } from "./helpers";
import type { Setup } from "./helpers";

const OWNER: ImapViewer = { kind: "owner" };
const user = (userId: string): ImapViewer => ({ kind: "user", userId });

/** Undecoded values of a field in an unfolded header block: enough for these tests. */
const headerValues = (block: string, name: string): string[] =>
  block
    .split("\r\n")
    .filter((line) => line.toLowerCase().startsWith(`${name.toLowerCase()}:`))
    .map((line) => line.slice(name.length + 1).trim());

const search = (
  s: Setup,
  key: MailboxSearchKey,
  viewer: ImapViewer = OWNER,
  mailboxId = s.role("inbox")
) => s.store.mailboxSearch(mailboxId, viewer, key, { headerValues }).unwrap();

const uids = (s: Setup, key: MailboxSearchKey, viewer: ImapViewer = OWNER) =>
  search(s, key, viewer).uids;

const ALL: MailboxSearchKey = { keys: [], kind: "and" };
const or = (...keys: MailboxSearchKey[]): MailboxSearchKey => ({
  keys,
  kind: "or",
});
const body = (value: string): MailboxSearchKey => ({ kind: "body", value });
// NOT NOT keeps a key its own list: the merge never reaches through NOT.
const asLists = (key: MailboxSearchKey): MailboxSearchKey => {
  if (key.kind === "and" || key.kind === "or") {
    return { ...key, keys: key.keys.map(asLists) };
  }
  if (key.kind === "not") {
    return { key: asLists(key.key), kind: "not" };
  }
  return key.kind === "body" || key.kind === "text"
    ? { key: { key, kind: "not" }, kind: "not" }
    : key;
};
/** The keys of a tree, operators included, as SEARCH_KEYS counts them. */
const keyCount = (key: MailboxSearchKey): number => {
  if (key.kind === "and" || key.kind === "or") {
    return key.keys.reduce((n, k) => n + keyCount(k), 1);
  }
  return key.kind === "not" ? 1 + keyCount(key.key) : 1;
};

const T0 = Date.parse("2026-10-01T00:00:00.000Z");

/**
 * Four messages in the Inbox, UIDs 1 to 4, and one in Archive: dates a day apart from T0, sizes
 * 100 to 400, and their own senders, subjects, headers and body words.
 */
const seed = () => {
  const s = setup();
  const ids = [
    s.deliver(
      {
        from: [address("alice@example.com", "Alice Liddell")],
        ftsText: "quarterly invoice attached",
        headerBlock: "Subject: Invoice\r\nX-Tag: alpha\r\n",
        receivedAt: new Date(T0).toISOString(),
        sentAt: new Date(T0 - DAY / 2).toISOString(),
        size: 100,
        subject: "Invoice for October",
      },
      undefined,
      ["$flagged"]
    ),
    s.deliver({
      cc: [address("carol@example.org")],
      ftsText: "lunch on friday",
      headerBlock: "Subject: Grüße\r\n",
      receivedAt: new Date(T0 + DAY).toISOString(),
      size: 200,
      subject: "Grüße aus Köln",
    }),
    s.deliver(
      {
        bcc: [address("dave@example.net")],
        ftsText: "meeting notes",
        headerBlock: "Subject: notes\r\nX-Tag: beta\r\n",
        receivedAt: new Date(T0 + 2 * DAY).toISOString(),
        sentAt: new Date(T0 + 2 * DAY).toISOString(),
        size: 300,
        subject: "Notes",
        to: [address("bob@example.com", "Bob")],
      },
      undefined,
      ["$answered", "$Custom"]
    ),
    s.deliver(
      {
        ftsText: "draft text",
        receivedAt: new Date(T0 + 3 * DAY).toISOString(),
        size: 400,
        subject: "Draft",
      },
      undefined,
      ["$draft", "$seen"]
    ),
  ];
  s.deliver({ subject: "Invoice elsewhere" }, [s.role("archive")]);
  return { ids, s };
};

describe("mailboxSearch keys", () => {
  test("flags and keywords, \\Deleted from the Membership", () => {
    const { s } = seed();
    expect(uids(s, ALL)).toEqual([1, 2, 3, 4]);
    expect(uids(s, { keys: [], kind: "or" })).toEqual([]);
    expect(uids(s, { keyword: "$flagged", kind: "keyword" })).toEqual([1]);
    expect(uids(s, { keyword: "$Answered", kind: "keyword" })).toEqual([3]);
    expect(uids(s, { keyword: "$custom", kind: "keyword" })).toEqual([3]);
    expect(uids(s, { keyword: "$seen", kind: "keyword" })).toEqual([4]);
    expect(
      uids(s, { key: { keyword: "$seen", kind: "keyword" }, kind: "not" })
    ).toEqual([1, 2, 3]);
    expect(uids(s, { keyword: "$draft", kind: "keyword" })).toEqual([4]);
    expect(uids(s, { kind: "deleted" })).toEqual([]);
    s.store
      .updateByUids(
        s.role("inbox"),
        [2],
        { deleted: true, keywords: [], mode: "add" },
        OWNER,
        "lrswipkxte"
      )
      .unwrap();
    expect(uids(s, { kind: "deleted" })).toEqual([2]);
    expect(uids(s, { key: { kind: "deleted" }, kind: "not" })).toEqual([
      1, 3, 4,
    ]);
  });

  test("INTERNALDATE and the Date header's date, by UTC day", () => {
    const { s } = seed();
    const day = T0 + DAY;
    expect(uids(s, { day, kind: "received", op: "before" })).toEqual([1]);
    expect(uids(s, { day, kind: "received", op: "on" })).toEqual([2]);
    expect(uids(s, { day, kind: "received", op: "since" })).toEqual([2, 3, 4]);
    // 1 was sent the day before T0; 2 and 4 have no Date header, so no sent key matches them.
    expect(uids(s, { day: T0, kind: "sent", op: "before" })).toEqual([1]);
    expect(uids(s, { day: T0 - DAY, kind: "sent", op: "on" })).toEqual([1]);
    expect(uids(s, { day: T0, kind: "sent", op: "since" })).toEqual([3]);
    expect(
      uids(s, {
        key: { day: T0, kind: "sent", op: "since" },
        kind: "not",
      })
    ).toEqual([1, 2, 4]);
  });

  test("LARGER and SMALLER are strict", () => {
    const { s } = seed();
    expect(uids(s, { kind: "larger", size: 200 })).toEqual([3, 4]);
    expect(uids(s, { kind: "smaller", size: 200 })).toEqual([1]);
  });

  test("SUBJECT, FROM, TO, CC and BCC match a substring, case aside by i;unicode-casemap", () => {
    const { s } = seed();
    const contains = (
      field: "subject" | "from" | "to" | "cc" | "bcc",
      value: string
    ) => uids(s, { field, kind: "contains", value });
    expect(contains("subject", "voice")).toEqual([1]);
    expect(contains("subject", "INVOICE FOR")).toEqual([1]);
    // UTF-8: the case map folds ü and Ü alike, and ö as written.
    expect(contains("subject", "GRÜSSE")).toEqual([]);
    expect(contains("subject", "grÜße aus kö")).toEqual([2]);
    expect(contains("from", "lice Lid")).toEqual([1]);
    expect(contains("from", "ALICE@EXAMPLE")).toEqual([1]);
    expect(contains("from", "Liddell <alice")).toEqual([1]);
    expect(contains("to", "bob@")).toEqual([3]);
    expect(contains("cc", "carol")).toEqual([2]);
    expect(contains("bcc", "dave")).toEqual([3]);
    // An empty string is in every message, even one without the field.
    expect(contains("cc", "")).toEqual([1, 2, 3, 4]);
  });

  test("HEADER matches a substring of a field's values; an empty string, any message with the field", () => {
    const { s } = seed();
    expect(uids(s, { kind: "header", name: "x-tag", value: "ALP" })).toEqual([
      1,
    ]);
    expect(uids(s, { kind: "header", name: "X-Tag", value: "" })).toEqual([
      1, 3,
    ]);
    expect(uids(s, { kind: "header", name: "subject", value: "üSS" })).toEqual(
      []
    );
    expect(uids(s, { kind: "header", name: "subject", value: "GRÜ" })).toEqual([
      2,
    ]);
  });

  test("BODY and TEXT search the full-text index by token prefix", () => {
    const { s } = seed();
    expect(uids(s, { kind: "body", value: "invoice" })).toEqual([1]);
    expect(uids(s, { kind: "body", value: "fri" })).toEqual([2]);
    expect(uids(s, { kind: "body", value: "" })).toEqual([1, 2, 3, 4]);
    expect(uids(s, { kind: "body", value: "!!" })).toEqual([]);
    expect(uids(s, { kind: "text", value: "notes" })).toEqual([3]);
    // The text keys are one search that drives the statement; the other keys test its hits.
    const and = (...keys: MailboxSearchKey[]) => uids(s, { keys, kind: "and" });
    expect(
      and(
        { kind: "text", value: "notes" },
        { keyword: "$answered", kind: "keyword" }
      )
    ).toEqual([3]);
    expect(
      and({ kind: "body", value: "lunch" }, { kind: "text", value: "friday" })
    ).toEqual([2]);
    expect(
      and(
        { kind: "body", value: "lunch" },
        { field: "subject", kind: "contains", value: "köln" }
      )
    ).toEqual([2]);
    expect(
      and({ kind: "body", value: "lunch" }, { kind: "smaller", size: 150 })
    ).toEqual([]);
  });

  test("a last word under three characters is a whole word, not a prefix", () => {
    const { s } = seed();
    expect(uids(s, { kind: "body", value: "fr" })).toEqual([]);
    expect(uids(s, { kind: "body", value: "fri" })).toEqual([2]);
    expect(uids(s, { kind: "body", value: "on" })).toEqual([2]);
    expect(uids(s, { kind: "body", value: "lunch o" })).toEqual([]);
    expect(uids(s, { kind: "body", value: "lunch on" })).toEqual([2]);
    expect(uids(s, { kind: "text", value: "no" })).toEqual([]);
    expect(uids(s, { kind: "text", value: "not" })).toEqual([3]);
    // A TEXT key repeated, case aside, is searched once and finds the same.
    expect(
      uids(s, {
        keys: [
          { kind: "text", value: "Notes" },
          { kind: "text", value: "notes" },
        ],
        kind: "and",
      })
    ).toEqual([3]);
  });

  test("a BODY or TEXT string of several words is one phrase, its last word a prefix", () => {
    const { s } = seed();
    s.deliver({ ftsText: "world says hello" });
    expect(uids(s, { kind: "body", value: "quarterly invoice" })).toEqual([1]);
    expect(uids(s, { kind: "body", value: 'Quarterly "invoice att' })).toEqual([
      1,
    ]);
    expect(uids(s, { kind: "body", value: "invoice quarterly" })).toEqual([]);
    expect(uids(s, { kind: "text", value: "says hel" })).toEqual([5]);
    expect(uids(s, { kind: "text", value: "hello world" })).toEqual([]);
    // Past 64 index tokens in all the index's cost grows too fast: refused. A spacing mark
    // (U+093E), a private-use character (U+E000) and characters newer than the tables of the
    // index (U+0898, U+0378) count as the index splits at them.
    const refused = (key: MailboxSearchKey) => {
      const result = s.store.mailboxSearch(s.role("inbox"), OWNER, key, {
        headerValues,
      });
      return result.isErr() && result.error._tag;
    };
    const forty = { kind: "text", value: "word ".repeat(40) } as const;
    for (const key of [
      { kind: "body", value: "word ".repeat(65) },
      { kind: "body", value: "in\u093E".repeat(65) },
      { kind: "text", value: `a${"-\uE000".repeat(64)}` },
      { kind: "body", value: "\u0898 ".repeat(100) },
      { kind: "body", value: `a${"\u0378-".repeat(65)}` },
      { keys: [forty, { key: forty, kind: "not" }], kind: "or" },
    ] as const) {
      expect(refused(key)).toBe("limit");
    }
    expect(uids(s, { kind: "body", value: "lunch ".repeat(64) })).toEqual([]);
  });

  test("BODY and TEXT keys merged into one search find what one list per key finds", () => {
    const { s } = seed();
    const TEXT_KEYS: MailboxSearchKey[] = [
      "invoice",
      "lunch",
      "fri",
      "no",
      "",
      "!!",
      "quarterly invoice",
      "notes notes",
    ].flatMap((value) => [body(value), { kind: "text", value } as const]);
    const OTHER_KEYS: MailboxSearchKey[] = [
      { keyword: "$flagged", kind: "keyword" },
      { kind: "larger", size: 150 },
      { field: "subject", kind: "contains", value: "o" },
      { kind: "uid", ranges: [[2, 4]] },
    ];
    const { tree } = fc.letrec<{ tree: MailboxSearchKey }>((tie) => ({
      tree: fc.oneof(
        { depthSize: "small", withCrossShrink: true },
        fc.constantFrom(...TEXT_KEYS, ...OTHER_KEYS),
        fc.record({
          keys: fc.array(tie("tree"), { maxLength: 4 }),
          kind: fc.constantFrom("and" as const, "or" as const),
        }),
        tie("tree").map((key): MailboxSearchKey => ({ key, kind: "not" }))
      ),
    }));
    fc.assert(
      fc.property(tree, (key) => {
        // Past SEARCH_KEYS both are refused before they run.
        fc.pre(keyCount(asLists(key)) <= SEARCH_KEYS);
        expect(uids(s, key)).toEqual(uids(s, asLists(key)));
      }),
      { numRuns: 300 }
    );
  });

  test("ORed BODY and TEXT keys are one search, and find what each finds", () => {
    const { s } = seed();
    expect(uids(s, or(body("invoice"), body("lunch")))).toEqual([1, 2]);
    expect(
      uids(
        s,
        or(body("invoice"), or(body("lunch"), { kind: "text", value: "notes" }))
      )
    ).toEqual([1, 2, 3]);
    expect(
      uids(s, { key: or(body("invoice"), body("lunch")), kind: "not" })
    ).toEqual([3, 4]);
    // A key without a word, beside them, keeps its own meaning.
    expect(uids(s, or(body("invoice"), body("")))).toEqual([1, 2, 3, 4]);
    expect(uids(s, or(body("invoice"), body("!!")))).toEqual([1]);
    expect(
      uids(s, {
        keys: [
          { kind: "uid", ranges: [[1, 3]] },
          body("quarterly"),
          or(body("invoice"), body("lunch")),
        ],
        kind: "and",
      })
    ).toEqual([1]);
  });

  test("a search that would read more of the index than one search may is refused with Limit", () => {
    const { s } = seed();
    // "common" twenty times in each of 25,000 indexed rows: about 200 pages a time it is written.
    s.db.transaction(() => {
      for (let row = 1; row <= 25_000; row += 1) {
        s.db.run(
          "INSERT INTO fts (rowid, body) VALUES (?, ?)",
          100_000 + row,
          "common ".repeat(20)
        );
      }
    });
    s.db.run("INSERT INTO fts (fts) VALUES ('optimize')");
    const result = s.store.mailboxSearch(
      s.role("inbox"),
      OWNER,
      body("common ".repeat(46)),
      { headerValues }
    );
    expect(result.isErr() && result.error._tag).toBe("limit");
    expect(uids(s, body("common ".repeat(25)))).toEqual([]);
  });

  test("UID ranges, EMAILID and THREADID", () => {
    const { ids, s } = seed();
    expect(
      uids(s, {
        kind: "uid",
        ranges: [
          [1, 1],
          [3, 9],
        ],
      })
    ).toEqual([1, 3, 4]);
    expect(uids(s, { kind: "uid", ranges: [] })).toEqual([]);
    // Under NOT and OR, and a second set beside the one that drives the statement.
    expect(
      uids(s, { key: { kind: "uid", ranges: [[2, 3]] }, kind: "not" })
    ).toEqual([1, 4]);
    expect(
      uids(s, {
        keys: [
          { kind: "uid", ranges: [[4, 4]] },
          { keyword: "$flagged", kind: "keyword" },
        ],
        kind: "or",
      })
    ).toEqual([1, 4]);
    expect(
      uids(s, {
        keys: [
          { kind: "uid", ranges: [[1, 3]] },
          { kind: "uid", ranges: [[3, 9]] },
          { kind: "larger", size: 250 },
        ],
        kind: "and",
      })
    ).toEqual([3]);
    expect(
      uids(s, { id: ids[1] ?? "", kind: "emailId", objectId: "Ea_1" })
    ).toEqual([2]);
    expect(uids(s, { id: null, kind: "emailId", objectId: "Ea_1" })).toEqual(
      []
    );
    const thread = s.store.fetchMeta(s.role("inbox"), [3], OWNER)?.page[0]
      ?.threadId;
    expect(
      uids(s, { id: thread ?? "", kind: "threadId", objectId: "Ta_1" })
    ).toEqual([3]);
  });

  test("MODSEQ matches at or above it and answers each match's MODSEQ", () => {
    const { ids, s } = seed();
    expect(search(s, ALL).modseqs).toBeNull();
    const before = s.counter();
    s.store.setKeywords(ids[0] ?? "", ["$junk"], [], "jmap").unwrap();
    const after = s.counter();
    expect(search(s, { kind: "modseq", modseq: after })).toMatchObject({
      modseqs: [after],
      uids: [1],
    });
    expect(search(s, { kind: "modseq", modseq: after + 1 })).toMatchObject({
      modseqs: [],
      uids: [],
    });
    const older = search(s, {
      key: { kind: "modseq", modseq: before + 1 },
      kind: "not",
    });
    expect(older.uids).toEqual([2, 3, 4]);
    expect(Math.max(...(older.modseqs ?? []))).toBeLessThanOrEqual(before);
  });
});

describe("mailboxSearch combinations and viewers", () => {
  test("AND, OR and NOT nest over SQL keys and substring keys alike", () => {
    const { s } = seed();
    expect(
      uids(s, {
        keys: [
          { field: "subject", kind: "contains", value: "o" },
          { kind: "larger", size: 150 },
        ],
        kind: "and",
      })
    ).toEqual([2, 3]);
    expect(
      uids(s, {
        keys: [
          { field: "from", kind: "contains", value: "alice" },
          { keyword: "$answered", kind: "keyword" },
        ],
        kind: "or",
      })
    ).toEqual([1, 3]);
    expect(
      uids(s, {
        key: {
          keys: [
            { field: "subject", kind: "contains", value: "notes" },
            { kind: "body", value: "draft" },
          ],
          kind: "or",
        },
        kind: "not",
      })
    ).toEqual([1, 2]);
    expect(
      uids(s, {
        keys: [
          { keys: [{ kind: "smaller", size: 350 }], kind: "and" },
          {
            keys: [
              { kind: "header", name: "x-tag", value: "beta" },
              {
                key: { field: "subject", kind: "contains", value: "grüße" },
                kind: "not",
              },
            ],
            kind: "and",
          },
        ],
        kind: "and",
      })
    ).toEqual([3]);
  });

  test("\\Seen is each User's own; the owner's is the shared Keyword", () => {
    const { ids, s } = seed();
    s.store.setKeywords(ids[0] ?? "", ["$seen"], [], "jmap", "a").unwrap();
    s.store.setKeywords(ids[3] ?? "", [], ["$seen"], "jmap", "b").unwrap();
    const seen: MailboxSearchKey = { keyword: "$seen", kind: "keyword" };
    const unseen: MailboxSearchKey = { key: seen, kind: "not" };
    expect(uids(s, seen, user("a"))).toEqual([1, 4]);
    expect(uids(s, seen, user("b"))).toEqual([]);
    expect(uids(s, unseen, user("b"))).toEqual([1, 2, 3, 4]);
    expect(uids(s, seen, user("c"))).toEqual([4]);
    expect(uids(s, seen)).toEqual([4]);
    // A's MODSEQ of 1 moved with their own $seen; the owner's did not.
    const mark = s.counter() - 1;
    expect(uids(s, { kind: "modseq", modseq: mark }, user("a"))).toEqual([1]);
    expect(uids(s, { kind: "modseq", modseq: mark })).toEqual([]);
  });

  test("a sharee searches only a Mailbox shared with them", () => {
    const { s } = seed();
    const inbox = s.role("inbox");
    const access: ShareAccess = {
      principalId: "p",
      shares: new Map([[`Mailbox:${inbox}`, "lrs"]]),
      userId: "u",
    };
    const sharee: ImapViewer = { access, kind: "sharee" };
    expect(uids(s, ALL, sharee)).toEqual([1, 2, 3, 4]);
    const archive = s.store.mailboxSearch(s.role("archive"), sharee, ALL, {
      headerValues,
    });
    expect(archive.isErr() && archive.error._tag).toBe("notFound");
    expect(
      s.store.mailboxSearch("999", OWNER, ALL, { headerValues }).isErr()
    ).toBe(true);
  });
});

/** What a search spent of a budget of `pages`, or the tag of the error it was refused with. */
const spent = (s: Setup, key: MailboxSearchKey, pages = SEARCH_PAGES) => {
  const budget = { pages };
  const found = s.store.mailboxSearch(s.role("inbox"), OWNER, key, {
    budget,
    headerValues,
  });
  return found.isErr() ? found.error._tag : pages - budget.pages;
};

/** An OR of `n` HEADER keys of distinct fields. */
const headerKeys = (n: number): MailboxSearchKey => ({
  keys: Array.from({ length: n }, (_, i) => ({
    kind: "header" as const,
    name: `x-${i}`,
    value: "",
  })),
  kind: "or",
});

/** A header block of Message-ID `id` and 500 bytes of padding. */
const idBlock = (id: string) =>
  `Message-ID: ${id}\r\nX-Pad: ${"p".repeat(500)}\r\n`;

const messageIdKey = (value: string): MailboxSearchKey => ({
  kind: "header",
  name: "Message-ID",
  value,
});

/** An AND of k NOT UID keys: 2k + 1 keys. */
const nots = (k: number): MailboxSearchKey => ({
  keys: Array.from({ length: k }, (_, i) => ({
    key: { kind: "uid", ranges: [[i + 1, i + 1]] },
    kind: "not",
  })),
  kind: "and",
});

const named = (name: string, value = ""): MailboxSearchKey => ({
  kind: "header",
  name,
  value,
});

describe("the substring scan's budget", () => {
  const subject: MailboxSearchKey = {
    field: "subject",
    kind: "contains",
    value: "o",
  };

  test("each row a key reads is charged with its column's bytes, once per key; SQL narrows the rows", () => {
    const { s } = seed();
    // The four subjects hold 19, 14 (not ASCII), 5 and 5 characters.
    const one = scanPages(4, 29, 14);
    expect(spent(s, subject)).toBeCloseTo(one);
    expect(spent(s, { keys: [subject, subject], kind: "or" })).toBeCloseTo(
      2 * one
    );
    // The size narrows the candidates to "Notes" and "Draft" before any row is matched in JS.
    expect(
      spent(s, { keys: [subject, { kind: "larger", size: 250 }], kind: "and" })
    ).toBeCloseTo(scanPages(2, 10, 0));
    // The header blocks hold 32, 16, 29 and 16 characters.
    expect(spent(s, { kind: "header", name: "x-tag", value: "a" })).toBeCloseTo(
      scanPages(4, 0, 93)
    );
    // An SQL-only search costs nothing, nor one whose only test is a UID set.
    expect(spent(s, ALL)).toBe(0);
    expect(
      spent(s, { key: { kind: "uid", ranges: [[2, 2]] }, kind: "not" })
    ).toBe(0);
  });

  test("a scan past what the budget has left is refused with Limit", () => {
    const { s } = seed();
    const cost = scanPages(4, 29, 14);
    expect(spent(s, subject, cost * 0.99)).toBe("limit");
    expect(spent(s, subject, cost * 1.01)).toBeCloseTo(cost);
  });

  test("more substring and HEADER keys than SEARCH_SCAN_KEYS are refused before any row is read", () => {
    const { s } = seed();
    expect(spent(s, headerKeys(SEARCH_SCAN_KEYS))).toBeGreaterThan(0);
    expect(spent(s, headerKeys(SEARCH_SCAN_KEYS + 1))).toBe("limit");
  });

  test("more keys than SEARCH_KEYS, or a name or value past its length, are refused before any row is read", () => {
    const { s } = seed();
    expect(spent(s, nots((SEARCH_KEYS - 1) / 2))).toBe(0);
    expect(spent(s, nots((SEARCH_KEYS + 1) / 2))).toBe("limit");
    expect(spent(s, named("x".repeat(SEARCH_NAME_CHARS)))).toBeGreaterThan(0);
    expect(spent(s, named("x".repeat(SEARCH_NAME_CHARS + 1)))).toBe("limit");
    const long = "v".repeat(SEARCH_VALUE_CHARS);
    expect(spent(s, named("x", long))).toBeGreaterThan(0);
    expect(spent(s, named("x", `${long}v`))).toBe("limit");
    expect(
      spent(s, { field: "subject", kind: "contains", value: `${long}v` })
    ).toBe("limit");
  });

  test("HEADER Message-ID of one whole id scans only the Emails with that stored id", () => {
    const s = setup();
    for (let i = 0; i < 200; i += 1) {
      s.deliver({ headerBlock: idBlock(`<m${i}@x>`), messageId: [`m${i}@x`] });
    }
    // The block names the id, but the stored id differs (a deviation, ADR 0048).
    s.deliver({ headerBlock: idBlock("<m7@x>"), messageId: ["other@x"] });
    const one = scanPages(1, 0, idBlock("<m7@x>").length);
    // A budget of three rows: the scan of all 201 would be refused.
    expect(spent(s, messageIdKey(" <m7@x> "), 3 * one)).toBeCloseTo(one);
    expect(search(s, messageIdKey("<m7@x>")).uids).toEqual([8]);
    expect(spent(s, messageIdKey("m7@x"), 3 * one)).toBe("limit");
    expect(search(s, messageIdKey("m7@x")).uids).toEqual([8, 201]);
    // Under NOT it narrows nothing.
    expect(
      spent(s, { key: messageIdKey("<m7@x>"), kind: "not" }, 3 * one)
    ).toBe("limit");
  });
});

/** `n` bare Emails in the Inbox, UIDs 1 to n, every third `$seen`, written in one statement each. */
const crowded = (n: number): Setup => {
  const s = setup();
  s.db.run(
    `WITH RECURSIVE i(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM i WHERE n < ?)
     INSERT INTO emails (id, blobHash, size, receivedAt, subject, normalizedSubject,
       subjectSortKey, fromSortKey, toSortKey, preview, hasAttachment, fromJson, toJson, ccJson,
       bccJson, replyToJson, inReplyToJson, referencesJson, recipientsJson, threadId, headerBlock,
       headerTruncated, bodyStructureJson, textBodyParts, htmlBodyParts, createdChange,
       updatedChange)
     SELECT n, printf('%064d', n), 100, n, '', '', '', '', '', '', 0, '[]', '[]', '[]', '[]',
       '[]', '[]', '[]', '[]', n, '', 0, '{}', '[]', '[]', 1, 1 FROM i`,
    n
  );
  s.db.run("INSERT INTO threads (id, createdChange) SELECT id, 1 FROM emails");
  s.db.run(
    "INSERT INTO memberships (emailId, mailboxId, uid, addedChange) SELECT id, ?, id, 1 FROM emails",
    s.role("inbox")
  );
  s.db.run(
    "INSERT INTO keywords (emailId, keyword) SELECT id, '$seen' FROM emails WHERE id % 3 = 0"
  );
  s.db.run(
    "UPDATE mailboxes SET totalEmails = ?, uidNext = ? WHERE id = ?",
    n,
    n + 1,
    s.role("inbox")
  );
  return s;
};

const keyword = (name: string): MailboxSearchKey => ({
  keyword: name,
  kind: "keyword",
});

describe("the flag and KEYWORD keys' charge", () => {
  const s = crowded(30_000);
  const unseen: MailboxSearchKey = { key: keyword("$seen"), kind: "not" };

  test("each is charged every Membership the statement steps, before any is read", () => {
    expect(spent(s, unseen)).toBe(30_000 / 96);
    expect(spent(s, keyword("$flagged"))).toBe(30_000 / 96);
    // \Deleted, sizes and dates are columns, not subqueries.
    expect(
      spent(s, {
        keys: [unseen, { key: { kind: "deleted" }, kind: "not" }],
        kind: "and",
      })
    ).toBe(30_000 / 96);
    expect(spent(s, { kind: "larger", size: 1 })).toBe(0);
    expect(search(s, unseen).uids).toHaveLength(20_000);
  });

  test("a top-level UID set charges only the Memberships it names", () => {
    const many: MailboxSearchKey = {
      keys: [
        { kind: "uid", ranges: [[1, 1000]] },
        {
          keys: Array.from({ length: SEARCH_KEYS - 3 }, (_, i) =>
            keyword(`k${i}`)
          ),
          kind: "or",
        },
      ],
      kind: "and",
    };
    expect(keyCount(many)).toBe(SEARCH_KEYS);
    expect(spent(s, many)).toBeCloseTo((1000 * (SEARCH_KEYS - 3)) / 96);
  });

  test("an EMAILID or a whole Message-ID charges only the Memberships of its Emails", () => {
    s.db.run("UPDATE emails SET messageId = 'm7@x' WHERE id = 7");
    const keywords: MailboxSearchKey = {
      keys: Array.from({ length: SEARCH_KEYS - 3 }, (_, i) => keyword(`k${i}`)),
      kind: "or",
    };
    const led = (lead: MailboxSearchKey): MailboxSearchKey => ({
      keys: [lead, keywords],
      kind: "and",
    });
    expect(
      spent(s, led({ id: "7", kind: "emailId", objectId: "Ea_7" }))
    ).toBeCloseTo((SEARCH_KEYS - 3) / 96);
    expect(
      spent(s, led({ kind: "header", name: "Message-ID", value: "<m7@x>" }))
    ).toBeCloseTo((SEARCH_KEYS - 3) / 96);
  });

  test("as many as SEARCH_KEYS allows over a large Mailbox is refused with Limit", () => {
    const negated: MailboxSearchKey = {
      keys: Array.from({ length: (SEARCH_KEYS - 1) / 2 }, (_, i) => ({
        key: keyword(`k${i}`),
        kind: "not" as const,
      })),
      kind: "and",
    };
    expect(keyCount(negated)).toBe(SEARCH_KEYS - 1);
    expect(spent(s, negated)).toBe("limit");
    expect(
      spent(s, {
        keys: Array.from({ length: SEARCH_KEYS - 1 }, (_, i) =>
          keyword(`k${i}`)
        ),
        kind: "or",
      })
    ).toBe("limit");
  });
});

describe("the scan's memory", () => {
  test("only each match's UID and MODSEQ are kept, never its header block or addresses", () => {
    const block = "X-Spam-Flag: NO\r\n".repeat(1000);
    const rows = Array.from({ length: 3 }, (_, i) => ({
      f_fromJson: "[]",
      f_headerBlock: block,
      modseq: 10 + i,
      uid: i + 1,
    }));
    const found = matches(rows, [(row) => row.uid !== 2], ["f_headerBlock"], {
      pages: Infinity,
    }).unwrap();
    expect(found).toStrictEqual({
      fields: null,
      modseqs: [10, 12],
      uids: [1, 3],
    });
  });

  test("SORT's and THREAD's fields are kept up to SORT_FIELD_CHARS, then refused", () => {
    const subject = "x".repeat(SORT_FIELD_CHARS / 4);
    const rows = (n: number) =>
      Array.from({ length: n }, (_, i) => ({ uid: i + 1, v_subject: subject }));
    expect(
      matches(rows(4), [], [], { pages: Infinity }, ["subject"]).unwrap().fields
    ).toHaveLength(4);
    expect(
      matches(rows(5), [], [], { pages: Infinity }, ["subject"]).isErr()
    ).toBe(true);
  });
});

describe("the fields SORT and THREAD read", () => {
  test("each match's asked fields come with it, in UID order, from the same statement", () => {
    const { s } = seed();
    const found = s.store
      .mailboxSearch(
        s.role("inbox"),
        OWNER,
        { kind: "smaller", size: 350 },
        {
          fields: ["receivedAt", "sentAt", "size", "subject", "from", "cc"],
          headerValues,
        }
      )
      .unwrap();
    expect(found.uids).toEqual([1, 2, 3]);
    expect(found.fields).toEqual([
      {
        cc: [],
        from: [{ email: "alice@example.com", name: "Alice Liddell" }],
        receivedAt: T0,
        sentAt: new Date(T0 - DAY / 2).toISOString(),
        size: 100,
        subject: "Invoice for October",
      },
      {
        cc: [{ email: "carol@example.org", name: null }],
        from: expect.any(Array),
        receivedAt: T0 + DAY,
        sentAt: null,
        size: 200,
        subject: "Grüße aus Köln",
      },
      expect.objectContaining({ size: 300, subject: "Notes" }),
    ]);
    expect(search(s, ALL).fields).toBeNull();
  });
});
