import { describe, expect, it } from "vitest";

import {
  account,
  field,
  address,
  call,
  MINUTE,
  ok,
  query,
  T0,
} from "./harness";

const at = (minutes: number) => new Date(T0 + minutes * MINUTE).toISOString();

/** Six Emails in four Threads, spread over Mailboxes, Keywords and fields. */
const seed = () => {
  const a = account();
  const inbox = a.role("inbox");
  const archive = a.role("archive");
  const work = a.store.createMailbox("Work").unwrap();
  const e = {
    a1: a.deliver(
      {
        attachmentNames: ["invoice.pdf"],
        from: [address("alice@example.com", "Alice")],
        ftsText: "Please find the invoice attached",
        hasAttachment: true,
        headerBlock:
          "Subject: Invoice\r\nX-Priority: 1\r\nList-Id: <billing.example.com>\r\n",
        messageId: ["a1@x"],
        receivedAt: at(1),
        size: 5000,
        subject: "Invoice",
        to: [address("me@example.org")],
      },
      [inbox, work],
      ["$seen"]
    ),
    a2: a.deliver(
      {
        from: [address("bob@example.net", "Bob")],
        ftsText: "Paid the invoice yesterday",
        headerBlock: "Subject: Re: Invoice\r\n",
        inReplyTo: ["a1@x"],
        messageId: ["a2@x"],
        receivedAt: at(2),
        size: 800,
        subject: "Re: Invoice",
        to: [address("alice@example.com")],
      },
      [inbox],
      ["$seen", "$flagged"]
    ),
    b1: a.deliver(
      {
        cc: [address("carol@example.org")],
        from: [address("zed@example.com", "Zed")],
        ftsText: "Lunch on Friday?",
        headerBlock: "Subject: Lunch\r\nX-Priority: 5\r\n",
        messageId: ["b1@x"],
        receivedAt: at(3),
        sentAt: at(-100),
        size: 300,
        subject: "Lunch",
        to: [address("me@example.org")],
      },
      [archive]
    ),
    c1: a.deliver(
      {
        bcc: [address("secret@example.org")],
        from: [address("ann@example.com", "ann")],
        ftsText: "Crème brûlée recipe",
        messageId: ["c1@x"],
        receivedAt: at(4),
        sentAt: at(4),
        size: 1200,
        subject: "Dessert",
        to: [address("zoe@example.org")],
      },
      [inbox],
      ["$flagged"]
    ),
    d1: a.deliver(
      {
        from: [address("ops@example.com")],
        ftsText: "Disk usage report",
        messageId: ["d1@x"],
        receivedAt: at(5),
        size: 20_000,
        subject: "Report",
      },
      [work],
      ["$seen"]
    ),
    d2: a.deliver(
      {
        from: [address("ops@example.com")],
        ftsText: "Second disk usage report",
        inReplyTo: ["d1@x"],
        messageId: ["d2@x"],
        receivedAt: at(6),
        size: 21_000,
        subject: "Re: Report",
      },
      [work]
    ),
  };
  return { a, archive, e, inbox, work };
};

const sorted = (ids: string[]) => ids.toSorted();

/** `n` copies of the prefix "in". */
const words = (n: number) => Array.from({ length: n }, () => "in").join(" ");

describe("Email/query filters", () => {
  const s = seed();
  const { a, e } = s;
  const match = async (filter: Record<string, unknown>) =>
    sorted(await query(a, { filter }));

  it("inMailbox and inMailboxOtherThan", async () => {
    expect(await match({ inMailbox: s.inbox })).toEqual(
      sorted([e.a1, e.a2, e.c1])
    );
    expect(await match({ inMailbox: "999" })).toEqual([]);
    expect(await match({ inMailboxOtherThan: [s.inbox] })).toEqual(
      sorted([e.a1, e.b1, e.d1, e.d2])
    );
  });

  it("before, after, minSize and maxSize", async () => {
    expect(await match({ before: at(3) })).toEqual(sorted([e.a1, e.a2]));
    expect(await match({ after: at(5) })).toEqual(sorted([e.d1, e.d2]));
    expect(await match({ minSize: 5000 })).toEqual(sorted([e.a1, e.d1, e.d2]));
    expect(await match({ maxSize: 800 })).toEqual(sorted([e.b1]));
  });

  it("hasKeyword, notKeyword and hasAttachment", async () => {
    expect(await match({ hasKeyword: "$Flagged" })).toEqual(
      sorted([e.a2, e.c1])
    );
    expect(await match({ notKeyword: "$seen" })).toEqual(
      sorted([e.b1, e.c1, e.d2])
    );
    expect(await match({ hasAttachment: true })).toEqual(sorted([e.a1]));
  });

  it("thread keyword conditions", async () => {
    expect(await match({ allInThreadHaveKeyword: "$seen" })).toEqual(
      sorted([e.a1, e.a2])
    );
    expect(await match({ someInThreadHaveKeyword: "$seen" })).toEqual(
      sorted([e.a1, e.a2, e.d1, e.d2])
    );
    expect(await match({ noneInThreadHaveKeyword: "$seen" })).toEqual(
      sorted([e.b1, e.c1])
    );
  });

  it("full-text conditions with prefix terms, per column and diacritics folded", async () => {
    expect(await match({ text: "invoi" })).toEqual(sorted([e.a1, e.a2]));
    expect(await match({ subject: "lunch" })).toEqual(sorted([e.b1]));
    expect(await match({ from: "example.net" })).toEqual(sorted([e.a2]));
    expect(await match({ to: "alice" })).toEqual(sorted([e.a2]));
    expect(await match({ cc: "carol" })).toEqual(sorted([e.b1]));
    expect(await match({ bcc: "secret@example.org" })).toEqual(sorted([e.c1]));
    expect(await match({ body: "creme brulee" })).toEqual(sorted([e.c1]));
    expect(await match({ text: "invoice.pdf" })).toEqual(sorted([e.a1]));
    expect(await match({ body: "invoice", subject: "re" })).toEqual(
      sorted([e.a2])
    );
    expect(await match({ text: '"quoted' })).toEqual([]);
    expect(await match({ text: "!!!" })).toEqual([]);
  });

  it("a term under three characters is a whole word; a repeated term or condition matches as once", async () => {
    // "Re" is a word of two subjects; as a prefix it would find "Report" and "recipe" too.
    expect(await match({ text: "re" })).toEqual(sorted([e.a2, e.d2]));
    expect(await match({ text: "rep" })).toEqual(sorted([e.d1, e.d2]));
    expect(await match({ body: "on" })).toEqual(sorted([e.b1]));
    expect(await match({ body: "fr" })).toEqual([]);
    const once = await match({ text: "invoi" });
    expect(await match({ text: "invoi ".repeat(64).trim() })).toEqual(once);
    expect(
      await match({
        conditions: [{ text: "invoi" }, { text: "invoi" }],
        operator: "AND",
      })
    ).toEqual(once);
  });

  it("header conditions, alone and under OR and NOT", async () => {
    expect(await match({ header: ["X-Priority"] })).toEqual(
      sorted([e.a1, e.b1])
    );
    expect(await match({ header: ["x-priority", "5"] })).toEqual(
      sorted([e.b1])
    );
    expect(await match({ header: ["List-Id", "BILLING"] })).toEqual(
      sorted([e.a1])
    );
    expect(
      await match({
        conditions: [{ header: ["X-Priority", "1"] }, { subject: "dessert" }],
        operator: "OR",
      })
    ).toEqual(sorted([e.a1, e.c1]));
    expect(
      await match({ conditions: [{ header: ["X-Priority"] }], operator: "NOT" })
    ).toEqual(sorted([e.a2, e.c1, e.d1, e.d2]));
    expect(
      await match({ header: ["X-Priority"], inMailbox: s.archive })
    ).toEqual(sorted([e.b1]));
  });

  it("nests AND, OR and NOT, including NOT over full text", async () => {
    expect(
      await match({
        conditions: [
          { inMailbox: s.inbox },
          { conditions: [{ text: "invoice" }], operator: "NOT" },
        ],
        operator: "AND",
      })
    ).toEqual(sorted([e.c1]));
    expect(
      await match({
        conditions: [{ hasKeyword: "$flagged" }, { minSize: 20_000 }],
        operator: "OR",
      })
    ).toEqual(sorted([e.a2, e.c1, e.d1, e.d2]));
    expect(await match({ conditions: [], operator: "AND" })).toHaveLength(6);
  });

  it("rejects unknown and malformed conditions", async () => {
    const filters = [
      { bogus: 1 },
      { before: "yesterday" },
      { header: [] },
      { minSize: -1 },
      { conditions: [], operator: "XOR" },
    ];
    const responses = await Promise.all(
      filters.map((filter) => call(a, "Email/query", { filter }))
    );
    const errors = responses.map(([, error]) => error.type);
    expect(errors).toEqual([
      "unsupportedFilter",
      "invalidArguments",
      "invalidArguments",
      "invalidArguments",
      "invalidArguments",
    ]);
  });

  it("refuses filters that bind too many values", async () => {
    const ids = Array.from({ length: 120 }, (_, i) => String(i + 1));
    const [, error] = await call(a, "Email/query", {
      filter: { inMailboxOtherThan: ids },
    });
    expect(error.type).toBe("unsupportedFilter");
  });

  it("refuses text conditions of more than 64 words in all", async () => {
    const results = await Promise.all(
      [
        { text: words(64) },
        { text: words(65) },
        { body: "it's", subject: words(63) },
        // The index splits at a spacing mark (U+093E) and keeps a private-use character.
        { text: "in\u093E".repeat(65) },
        { text: `a${"-\uE000".repeat(64)}` },
        // Characters newer than the tables of the index are token characters to it.
        { text: "\u0898 ".repeat(100_000) },
        { body: `a${"\u0378-".repeat(65)}` },
        {
          conditions: Array.from({ length: 65 }, () => ({ from: "in" })),
          operator: "AND",
        },
        {
          conditions: [{ to: words(40) }, { cc: words(40) }],
          operator: "OR",
        },
      ].map((filter) => call(a, "Email/query", { filter }))
    );
    expect(results.map(([name, args]) => args.type ?? name)).toEqual([
      "Email/query",
      "unsupportedFilter",
      "unsupportedFilter",
      "unsupportedFilter",
      "unsupportedFilter",
      "unsupportedFilter",
      "unsupportedFilter",
      "unsupportedFilter",
      "unsupportedFilter",
    ]);
  });
});

describe("Email/query phrase search (RFC 8621 §4.4.1)", () => {
  const a = account();
  const quarterly = a.deliver({
    ftsText: "The quarterly report is attached",
    subject: "Quarterly report",
  });
  const reversed = a.deliver({
    ftsText: "Report on the quarterly numbers",
    subject: "Numbers",
  });
  const quoted = a.deliver({
    ftsText: 'He said "ship it" and don\'t look back',
    subject: "Release",
  });
  const cafe = a.deliver({ ftsText: "Café quarterlyreview", subject: "Menu" });
  const match = async (text: string, key = "text") =>
    sorted(await query(a, { filter: { [key]: text } }));

  it("matches a double-quoted phrase only as adjacent words, with no prefix", async () => {
    expect(await match("quarterly report")).toEqual(
      sorted([quarterly, reversed])
    );
    expect(await match('"quarterly report"')).toEqual([quarterly]);
    expect(await match('"quarter report"')).toEqual([]);
    expect(await match('"quarterly report" attach')).toEqual([quarterly]);
  });

  it("takes single quotes as a phrase only at word boundaries", async () => {
    expect(await match("'quarterly report'")).toEqual([quarterly]);
    expect(await match("don't look")).toEqual([quoted]);
    expect(await match("'don't look'")).toEqual([quoted]);
    expect(await match("'look don't'")).toEqual([]);
  });

  it("unescapes a backslash inside a phrase", async () => {
    expect(await match(String.raw`"said \"ship it\""`)).toEqual([quoted]);
    expect(await match(String.raw`'don\'t look'`)).toEqual([quoted]);
    expect(await match(String.raw`"it\" said"`)).toEqual([]);
  });

  it("reads an unmatched quote as part of a term", async () => {
    expect(await match('"quarterly report')).toEqual(
      sorted([quarterly, reversed])
    );
    expect(await match("report'")).toEqual(sorted([quarterly, reversed]));
  });

  it("opens no phrase at a quote after a combining mark", async () => {
    // NFD: the quote follows U+0301, so it is inside the word, as after a precomposed é.
    expect(await match("café' quarterly'")).toEqual([cafe]);
  });

  it("reads control characters as white space, in Email/query and SearchSnippet/get", async () => {
    expect(await match("quarterly\u0000report")).toEqual(
      sorted([quarterly, reversed])
    );
    expect(await match('"quarterly\u0000report\u0007"')).toEqual([quarterly]);
    const result = await ok(a, "SearchSnippet/get", {
      emailIds: [quarterly],
      filter: { text: '"quarterly\u0000report"' },
    });
    expect(result.list).toEqual([
      {
        emailId: quarterly,
        preview: "The <mark>quarterly report</mark> is attached",
        subject: "<mark>Quarterly report</mark>",
      },
    ]);
  });

  it("limits a phrase to the column of its condition", async () => {
    expect(await match('"quarterly report"', "subject")).toEqual([quarterly]);
    expect(await match('"ship it"', "subject")).toEqual([]);
    expect(await match('"ship it"', "body")).toEqual([quoted]);
  });

  it("highlights the phrase in SearchSnippet/get", async () => {
    const result = await ok(a, "SearchSnippet/get", {
      emailIds: [quarterly, reversed],
      filter: { text: '"quarterly report"' },
    });
    const [hit, miss] = result.list as {
      subject: string | null;
      preview: string | null;
    }[];
    expect(hit?.subject).toBe("<mark>Quarterly report</mark>");
    expect(hit?.preview).toBe("The <mark>quarterly report</mark> is attached");
    expect(miss?.preview).toBeNull();
  });
});

describe("Email/query sorting", () => {
  const { a, e } = seed();
  const order = (sort: Record<string, unknown>[]) => query(a, { sort });

  it("defaults to receivedAt descending", async () => {
    expect(await query(a, {})).toEqual([e.d2, e.d1, e.c1, e.b1, e.a2, e.a1]);
  });

  it("sorts by every supported property", async () => {
    expect(
      await order([{ isAscending: true, property: "receivedAt" }])
    ).toEqual([e.a1, e.a2, e.b1, e.c1, e.d1, e.d2]);
    expect(await order([{ property: "size" }])).toEqual([
      e.b1,
      e.a2,
      e.c1,
      e.a1,
      e.d1,
      e.d2,
    ]);
    const bySent = await order([{ property: "sentAt" }]);
    expect(bySent.slice(-2)).toEqual([e.b1, e.c1]);
    expect(
      await order([{ property: "from" }, { property: "receivedAt" }])
    ).toEqual([e.a1, e.c1, e.a2, e.d1, e.d2, e.b1]);
    expect(
      await order([{ property: "to" }, { property: "receivedAt" }])
    ).toEqual([e.a2, e.a1, e.b1, e.d1, e.d2, e.c1]);
    expect(
      await order([{ collation: "i;unicode-casemap", property: "subject" }])
    ).toEqual(
      [e.c1, e.a1, e.b1, e.a2, e.d2, e.d1].toSorted((x, y) => {
        const subjects: Record<string, string> = {
          [e.a1]: "invoice",
          [e.a2]: "re: invoice",
          [e.b1]: "lunch",
          [e.c1]: "dessert",
          [e.d1]: "report",
          [e.d2]: "re: report",
        };
        return (
          (subjects[x] ?? "").localeCompare(subjects[y] ?? "") ||
          Number(x) - Number(y)
        );
      })
    );
    expect(
      await order([
        { isAscending: false, keyword: "$flagged", property: "hasKeyword" },
        { property: "receivedAt" },
      ])
    ).toEqual([e.a2, e.c1, e.a1, e.b1, e.d1, e.d2]);
    expect(
      await order([
        {
          isAscending: false,
          keyword: "$seen",
          property: "allInThreadHaveKeyword",
        },
        { property: "receivedAt" },
      ])
    ).toEqual([e.a1, e.a2, e.b1, e.c1, e.d1, e.d2]);
    expect(
      await order([
        {
          isAscending: false,
          keyword: "$seen",
          property: "someInThreadHaveKeyword",
        },
        { property: "receivedAt" },
      ])
    ).toEqual([e.a1, e.a2, e.d1, e.d2, e.b1, e.c1]);
  });

  it("rejects unknown sorts, collations and missing keywords", async () => {
    const sorts = [
      [{ property: "threadId" }],
      [{ collation: "i;octet", property: "subject" }],
      [{ property: "hasKeyword" }],
    ];
    const responses = await Promise.all(
      sorts.map((sort) => call(a, "Email/query", { sort }))
    );
    const types = responses.map(([, error]) => error.type);
    expect(types).toEqual([
      "unsupportedSort",
      "unsupportedSort",
      "invalidArguments",
    ]);
  });
});

describe("collapseThreads and paging", () => {
  const { a, e } = seed();

  it("keeps the first Email of each Thread in sort order", async () => {
    expect(await query(a, { collapseThreads: true })).toEqual([
      e.d2,
      e.c1,
      e.b1,
      e.a2,
    ]);
    expect(
      await query(a, {
        collapseThreads: true,
        sort: [{ property: "receivedAt" }],
      })
    ).toEqual([e.a1, e.b1, e.c1, e.d1]);
    const scanned = await query(a, {
      collapseThreads: true,
      filter: { conditions: [{ header: ["X-Nothing"] }], operator: "NOT" },
    });
    expect(scanned).toEqual([e.d2, e.c1, e.b1, e.a2]);
    const result = await ok(a, "Email/query", {
      calculateTotal: true,
      collapseThreads: true,
    });
    expect(result).toMatchObject({ collapseThreads: true, total: 4 });
  });

  it("pages by position, negative position and anchor", async () => {
    const all = await query(a, {});
    const page = await ok(a, "Email/query", {
      calculateTotal: true,
      limit: 2,
      position: 1,
    });
    expect(page).toMatchObject({ ids: all.slice(1, 3), position: 1, total: 6 });
    expect(page.limit).toBeUndefined();
    expect(
      await ok(a, "Email/query", { limit: 2, position: -2 })
    ).toMatchObject({ ids: all.slice(4), position: 4 });
    expect(
      await ok(a, "Email/query", { limit: 10, position: -20 })
    ).toMatchObject({ ids: all, position: 0 });
    expect(
      await ok(a, "Email/query", { anchor: all[3], anchorOffset: -1, limit: 2 })
    ).toMatchObject({
      ids: all.slice(2, 4),
      position: 2,
    });
    expect(
      await ok(a, "Email/query", { anchor: all[0], anchorOffset: -5, limit: 1 })
    ).toMatchObject({
      ids: all.slice(0, 1),
      position: 0,
    });
    expect(await ok(a, "Email/query", { position: 50 })).toMatchObject({
      ids: [],
      position: 6,
    });
    // An omitted or null limit is 50 (docs/jmap-conformance.md item Q3), echoed as RFC 8620
    // §5.5 asks.
    expect(await field(a, "Email/query", {}, "limit")).toBe(50);
    expect(await field(a, "Email/query", { limit: null }, "limit")).toBe(50);
    expect(
      await field(a, "Email/query", { limit: 7 }, "limit")
    ).toBeUndefined();
    expect(await field(a, "Email/query", { limit: 10_000 }, "limit")).toBe(500);
    const [, missing] = await call(a, "Email/query", { anchor: "999" });
    expect(missing.type).toBe("anchorNotFound");
    const scanned = await ok(a, "Email/query", {
      anchor: all[1],
      calculateTotal: true,
      filter: { conditions: [{ header: ["X-Nothing"] }], operator: "NOT" },
      limit: 2,
    });
    expect(scanned).toMatchObject({
      ids: all.slice(1, 3),
      position: 1,
      total: 6,
    });
  });

  it("returns the Email state as queryState", async () => {
    const result = await ok(a, "Email/query", {});
    const { state } = await ok(a, "Email/get", { ids: [] });
    expect(result).toMatchObject({
      canCalculateChanges: true,
      queryState: state,
    });
  });
});
