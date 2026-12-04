// A text search can be read three ways: the fts matches joined to emails, a walk of emails_received
// testing each Email against the matches, and, under NOT, as the IN form the other conditions use.
// Their ids, totals and positions must agree; so must full-text conditions merged into one MATCH
// and the same conditions kept apart.
import type { DeliveryRecord } from "@cubby/model";
import type { Db, SqlValue } from "@cubby/sql";
import * as fc from "fast-check";
import { describe, expect, test, vi } from "vitest";

import {
  emailQueryCount,
  emailQueryIds,
  emailQueryPage,
  emailQueryPosition,
  emailQueryWindow,
  ftsExpression,
  matchPages,
  planEmailQuery,
  prefixGuard,
  queryWork,
  spendSearch,
  storedForms,
  storedPages,
} from "../src/mail/email-query";
import type {
  EmailQueryPlan,
  EmailSearchFilter,
  EmailSort,
  PageRequest,
  QueryWindow,
} from "../src/mail/email-query";
import { MAILBOX_DESTROY_JOB } from "../src/mail/mailbox-rules";
import { address } from "./fixtures";
import { setup } from "./helpers";
import type { Setup } from "./helpers";

const WORDS = ["invoice", "invite", "meeting", "report", "travel", "zephyr"];
const SENDERS = ["alice@example.com", "bob@example.com"];
const EMAILS = 60;
const HOUR = 3_600_000;
const T0 = Date.parse("2026-01-01T00:00:00Z");

/**
 * Email `i`, in a Thread of up to three, its body some of six words, one of two senders. Dates come
 * in tied pairs and run against the ids from the 20th to the 29th.
 */
const emailAt = (i: number): Partial<DeliveryRecord> => ({
  from: [address(SENDERS[i % 2] ?? "")],
  ftsText: `${WORDS.filter((_, w) => i % (w + 2) === 0).join(" ")} body${i}`,
  inReplyTo: i % 3 === 0 ? [] : [`m${i - (i % 3)}@x`],
  messageId: [`m${i}@x`],
  receivedAt: new Date(
    T0 + Math.floor((i >= 20 && i < 30 ? 100 - i : i) / 2) * HOUR
  ).toISOString(),
  subject: i % 4 === 0 ? "Invoice due" : "Hello",
});

const FLAGGED = "$flagged";

/**
 * Every fifth Email goes to Archive, the rest to Inbox, and every seventh and the first four to
 * Focus as well: Focus holds the oldest dates, so it is sparse at the top of date order.
 */
const seed = () => {
  const s = setup();
  const inbox = s.role("inbox");
  const archive = s.role("archive");
  const focus = s.store.createMailbox("Focus").unwrap();
  s.sound();
  for (let i = 0; i < EMAILS; i += 1) {
    s.deliver(
      emailAt(i),
      [i % 5 === 0 ? archive : inbox, ...(i % 7 === 0 || i < 4 ? [focus] : [])],
      i % 4 === 0 ? [FLAGGED] : []
    );
  }
  return {
    archive: Number(archive),
    focus: Number(focus),
    inbox: Number(inbox),
    s,
  };
};

const not = (...conditions: EmailSearchFilter[]): EmailSearchFilter => ({
  conditions,
  operator: "NOT",
});
const and = (...conditions: EmailSearchFilter[]): EmailSearchFilter => ({
  conditions,
  operator: "AND",
});
const or = (...conditions: EmailSearchFilter[]): EmailSearchFilter => ({
  conditions,
  operator: "OR",
});

/** A sort by whether an Email, or its Thread, has Keyword "a". */
const sortBy = (property: EmailSort["property"]): EmailSort[] => [
  { ascending: false, keyword: "a", property },
];

/** `a AND b` with no AND in it, so its full-text conditions stay apart. */
const apart = (a: EmailSearchFilter, b: EmailSearchFilter) =>
  not(or(not(a), not(b)));

const plan = (
  s: Setup,
  filter: EmailSearchFilter,
  sort: EmailSort[],
  collapseThreads = false
) =>
  planEmailQuery(
    s.db,
    { collapseThreads, filter, sort },
    { matchHeader: () => false }
  ).unwrap();

type SqlPlan = Extract<EmailQueryPlan, { kind: "sql" }>;

/** The plan read one way only: the matches joined, or emails_received walked. */
const driven = (p: EmailQueryPlan, walk: boolean): EmailQueryPlan => {
  if (p.kind === "scan" || p.text === null) {
    throw new Error("expected a text plan");
  }
  const { dense } = p.text;
  if (!walk) {
    return { ...p, text: null };
  }
  if (dense === null) {
    throw new Error("expected a walk");
  }
  return p.kind === "sql"
    ? { ...p, set: dense, text: null }
    : { ...p, select: dense, text: null };
};

const asSql = (p: EmailQueryPlan): SqlPlan => {
  if (p.kind !== "sql") {
    throw new Error(`expected an SQL plan, got ${p.kind}`);
  }
  return p;
};

/** Pages of a result `expected`: from positions, from the end and from anchors, one not in it. */
const requestsOver = (expected: readonly string[]): PageRequest[] =>
  [false, true].flatMap((total) =>
    [0, 3, 50].flatMap((limit) => [
      ...[0, 2, 7, 40, 70, -1, -5, -70].map((position) => ({
        anchor: null,
        limit,
        position,
        total,
      })),
      ...[...expected.slice(0, 12), "999"].flatMap((id) =>
        [-10, -2, 0, 3].map((offset) => ({
          anchor: { id: Number(id), offset },
          limit,
          position: 0,
          total,
        }))
      ),
    ])
  );

/** The page `req` asks of the whole result `expected`; null when the anchor is not in it. */
const windowOf = (expected: readonly string[], req: PageRequest) => {
  let start = req.position < 0 ? expected.length + req.position : req.position;
  if (req.anchor !== null) {
    const at = expected.indexOf(String(req.anchor.id));
    if (at === -1) {
      return null;
    }
    start = at + req.anchor.offset;
  }
  start = Math.max(0, start);
  const ids = expected.slice(start, start + req.limit);
  return {
    ids,
    position: ids.length === 0 ? Math.min(start, expected.length) : start,
  };
};

/** `db` with the statements that page in one (`pageOnce`) counted. */
const onceCounted = (db: Db) => {
  const counted = {
    db: {
      ...db,
      exec: <T>(sql: string, ...params: SqlValue[]): T[] => {
        if (sql.includes(" AS head, ")) {
          counted.once += 1;
        }
        return db.exec<T>(sql, ...params);
      },
    },
    once: 0,
  };
  return counted;
};

/** `got` is the page `req` asks of `expected`; a size not asked for is either unknown or right. */
const expectWindow = (
  got: QueryWindow | null,
  expected: readonly string[],
  req: PageRequest
) => {
  const want = windowOf(expected, req);
  expect(
    got && { ids: got.ids, position: got.position },
    JSON.stringify(req)
  ).toEqual(want);
  expect(
    want === null
      ? [null]
      : [req.total ? expected.length : null, expected.length]
  ).toContain(got?.total ?? null);
};

/** The filters below whose search is more than one lone word or prefix. */
const SEARCHED_ONCE = new Set([
  "a prefix ANDed with NOT text",
  "a prefix ANDed with an OR of text",
  "a prefix and a sender",
  "nested ANDs",
  "two text properties and a size",
]);

describe("text search read either way", () => {
  const { archive, focus, inbox, s } = seed();
  const filters: Record<string, EmailSearchFilter> = {
    "a common prefix": { text: "inv" },
    "a phrase in a Mailbox": and({ inMailbox: inbox }, { text: '"body1"' }),
    "a prefix ANDed with NOT text": and(
      { text: "inv" },
      not({ text: "travel" })
    ),
    "a prefix ANDed with an OR of text": and(
      { text: "inv" },
      or({ text: "meeting" }, { from: "bob" })
    ),
    "a prefix and a sender": and({ text: "inv" }, { from: "alice" }),
    "a prefix in Archive": and({ inMailbox: archive }, { text: "inv" }),
    "a prefix in Focus, sparse at the top": and(
      { text: "inv" },
      { inMailbox: focus }
    ),
    "a prefix outside Archive": and(
      { text: "inv" },
      { inMailboxOtherThan: [archive] }
    ),
    "a rare word": { text: "zephyr" },
    "a term with no token": and({ text: "inv" }, { subject: "  " }),
    "nested ANDs": and(
      and({ text: "inv" }),
      and({ from: "bob" }, { text: "rep" })
    ),
    "two text properties and a size": and(
      { body: "meeting", subject: "invoice" },
      { minSize: 1 }
    ),
  };
  const sorts: EmailSort[][] = [
    [{ ascending: false, property: "receivedAt" }],
    [{ ascending: true, property: "receivedAt" }],
    [{ ascending: true, property: "subject" }],
  ];

  test("the fixture has hits for most filters", () => {
    const sizes = Object.values(filters).map((f) =>
      emailQueryCount(s.db, asSql(plan(s, f, sorts[0] ?? [])))
    );
    expect(sizes.filter((n) => n > 0).length).toBeGreaterThanOrEqual(10);
    expect(Math.max(...sizes)).toBeGreaterThan(20);
  });

  for (const [name, filter] of Object.entries(filters)) {
    test(`${name}: ids, totals, pages and positions agree`, () => {
      for (const sort of sorts) {
        const reference = asSql(plan(s, not(not(filter)), sort));
        expect(reference.text).toBeNull();
        const expected = [...emailQueryIds(s.db, reference)];
        const p = asSql(plan(s, filter, sort));
        if (p.text === null) {
          // No searchable token: no text plan, and nothing matches.
          expect(expected).toEqual([]);
          continue;
        }
        expect(p.text.dense === null).toBe(sort[0]?.property !== "receivedAt");
        const ways = p.text.dense === null ? [false] : [false, true];
        expect(emailQueryCount(s.db, p)).toBe(expected.length);
        expect([...emailQueryIds(s.db, p)]).toEqual(expected);
        for (const walk of ways) {
          const one = asSql(driven(p, walk));
          expect([...emailQueryIds(s.db, one)]).toEqual(expected);
          expect(emailQueryCount(s.db, one)).toBe(expected.length);
          for (const [limit, start] of [
            [5, 0],
            [5, 7],
            [50, 0],
          ] as const) {
            const page = expected.slice(start, start + limit);
            expect(emailQueryPage(s.db, one, limit, start)).toEqual(page);
            expect(emailQueryPage(s.db, p, limit, start)).toEqual(page);
            expect(
              emailQueryPage(s.db, p, limit, start, expected.length)
            ).toEqual(page);
          }
          // An anchor: its position, then the page from there.
          for (const [index, id] of expected.entries()) {
            expect(emailQueryPosition(s.db, one, Number(id))).toBe(index);
            expect(emailQueryPage(s.db, p, 3, index)).toEqual(
              expected.slice(index, index + 3)
            );
          }
        }
      }
    });

    test(`${name}: collapsed Threads agree`, () => {
      for (const sort of sorts) {
        const expected = [
          ...emailQueryIds(s.db, plan(s, not(not(filter)), sort, true)),
        ];
        const p = plan(s, filter, sort, true);
        expect([...emailQueryIds(s.db, p)]).toEqual(expected);
        if (p.kind === "collapse" && p.text?.dense) {
          expect([...emailQueryIds(s.db, driven(p, true))]).toEqual(expected);
          expect([...emailQueryIds(s.db, driven(p, false))]).toEqual(expected);
        }
      }
    });

    test(`${name}: a window of one statement pages as the steps do`, () => {
      for (const sort of sorts) {
        const reference = asSql(plan(s, not(not(filter)), sort));
        const expected = [...emailQueryIds(s.db, reference)];
        const requests = requestsOver(expected);
        for (const p of [asSql(plan(s, filter, sort)), reference]) {
          const counted = onceCounted(s.db);
          for (const req of requests) {
            expectWindow(emailQueryWindow(counted.db, p, req), expected, req);
          }
          // A search of more than a lone word pages in one statement.
          if (p.text !== null) {
            expect(counted.once).toBe(
              SEARCHED_ONCE.has(name) ? requests.length : 0
            );
          }
        }
      }
    });
  }

  test("a Keyword-seeded search pages in steps, as the plan without the seed", () => {
    for (const filter of [
      and({ hasKeyword: FLAGGED }, not({ text: "travel" })),
      and({ hasKeyword: FLAGGED }, or({ text: "inv" }, { text: "meeting" })),
    ]) {
      for (const sort of sorts) {
        const p = asSql(plan(s, filter, sort));
        expect(p.seeded).not.toBeNull();
        const { conditions } = filter as { conditions: EmailSearchFilter[] };
        const unseeded = asSql(
          plan(
            s,
            and(not(not(conditions[0] ?? {})), ...conditions.slice(1)),
            sort
          )
        );
        expect(unseeded.seeded).toBeNull();
        const expected = [...emailQueryIds(s.db, unseeded)];
        expect(expected.length).toBeGreaterThan(3);
        expect([...emailQueryIds(s.db, p)]).toEqual(expected);
        const counted = onceCounted(s.db);
        for (const req of requestsOver(expected)) {
          expectWindow(emailQueryWindow(counted.db, p, req), expected, req);
        }
        expect(counted.once).toBe(0);
      }
    }
  });

  test("full-text conditions merged into one MATCH find what they find apart", () => {
    const sort = sorts[0] ?? [];
    for (const [a, b] of [
      [{ text: "inv" }, { from: "alice" }],
      [{ text: "inv" }, { text: "meeting" }],
      [{ subject: "invoice" }, { body: "zephyr" }],
      [{ text: '"body1"' }, { text: "inv" }],
    ] as [EmailSearchFilter, EmailSearchFilter][]) {
      const merged = asSql(plan(s, and(a, b), sort));
      const kept = asSql(plan(s, apart(a, b), sort));
      expect(merged.fts).toHaveLength(1);
      expect(kept.text).toBeNull();
      expect([...emailQueryIds(s.db, merged)]).toEqual([
        ...emailQueryIds(s.db, kept),
      ]);
      expect(emailQueryCount(s.db, merged)).toBe(emailQueryCount(s.db, kept));
    }
  });

  test("a narrow result read whole by the probe is paged in its order, ties by id", () => {
    const statements: string[] = [];
    const db: Db = {
      ...s.db,
      exec: <T>(sql: string, ...params: SqlValue[]): T[] => {
        statements.push(sql);
        return s.db.exec<T>(sql, ...params);
      },
    };
    for (const filter of [
      { text: "zephyr" },
      and({ text: "report" }, { from: "alice" }),
      and({ text: "inv" }, { inMailboxOtherThan: [inbox] }),
    ]) {
      for (const ascending of [false, true]) {
        const sort: EmailSort[] = [{ ascending, property: "receivedAt" }];
        const expected = [
          ...emailQueryIds(s.db, asSql(plan(s, not(not(filter)), sort))),
        ];
        expect(expected.length).toBeGreaterThan(3);
        const p = asSql(plan(s, filter, sort));
        // Over 60 Emails a page of 30 walks from 21 hits; these have 6 to 10.
        for (const start of [0, 1, 2, expected.length - 1, expected.length]) {
          statements.length = 0;
          expect(emailQueryPage(db, p, 30, start)).toEqual(
            expected.slice(start, start + 30)
          );
          // The probe's rows were the whole result: no page statement ran.
          expect(statements.some((sql) => sql.includes("OFFSET"))).toBe(false);
        }
      }
    }
  });
});

/** A header condition holds where the block names the field, and holds the value if given. */
const headerHas = (block: string, name: string, value?: string) =>
  block.includes(`${name}:`) && (value === undefined || block.includes(value));

describe("text conditions under OR and NOT searched in one MATCH", () => {
  const { focus, s } = seed();
  const sort: EmailSort[] = [{ ascending: false, property: "receivedAt" }];
  const TEXTS: EmailSearchFilter[] = [
    { text: "inv" },
    { text: "Inv" },
    { text: "meeting" },
    { text: '"body1"' },
    { text: "invoice report" },
    { text: "zephyr" },
    { text: "  " },
    { from: "alice" },
    { subject: "invoice" },
    { body: "meeting", subject: "hello" },
    // Under three characters, quotes inside, diacritics and other scripts, a repeated word.
    { text: "in" },
    { text: 'say "invoice report" now' },
    { text: 'inv"oice' },
    { text: "Ínvoice café" },
    { text: "請求書" },
    { text: '"report report"' },
    { subject: "invoice invoice" },
  ];
  const OTHERS: EmailSearchFilter[] = [
    { hasKeyword: FLAGGED },
    { inMailbox: focus },
    { minSize: 0 },
    {},
    { header: ["Subject"] },
    { header: ["Subject", "nope"] },
    { header: ["Subject"], text: "inv" },
  ];
  const { tree } = fc.letrec<{ tree: EmailSearchFilter }>((tie) => ({
    tree: fc.oneof(
      { depthSize: "small", withCrossShrink: true },
      fc.constantFrom(...TEXTS, ...OTHERS),
      fc.record({
        conditions: fc.array(tie("tree"), { maxLength: 4 }),
        operator: fc.constantFrom("AND", "OR", "NOT"),
      }) as fc.Arbitrary<EmailSearchFilter>
    ),
  }));
  /**
   * The filter as the plan read it before ORs were merged: every text condition beside a test
   * that always holds, so it stays its own list.
   */
  const asLists = (filter: EmailSearchFilter): EmailSearchFilter => {
    if ("operator" in filter) {
      return { ...filter, conditions: filter.conditions.map(asLists) };
    }
    return TEXTS.includes(filter) ? { ...filter, minSize: 0 } : filter;
  };
  const listsOf = (filter: EmailSearchFilter) =>
    plan(s, filter, sort).fts.length;

  /** `s.db` where the index cannot size a prefix, so every term is a whole word. */
  const wholeWords: Db = {
    ...s.db,
    exec: <T>(sql: string, ...params: SqlValue[]): T[] =>
      sql.includes("fts_idx") ? [] : s.db.exec<T>(sql, ...params),
  };
  const planIn = (db: Db, filter: EmailSearchFilter, collapse: boolean) =>
    planEmailQuery(
      db,
      { collapseThreads: collapse, filter, sort },
      { matchHeader: headerHas }
    ).unwrap();

  test("find what one list per condition finds", () => {
    let fewer = 0;
    fc.assert(
      fc.property(tree, fc.boolean(), (filter, prefixes) => {
        const db = prefixes ? s.db : wholeWords;
        for (const collapse of [false, true]) {
          const merged = planIn(db, filter, collapse);
          const lists = planIn(db, asLists(filter), collapse);
          fewer += merged.fts.length < lists.fts.length ? 1 : 0;
          expect([...emailQueryIds(s.db, merged)]).toEqual([
            ...emailQueryIds(s.db, lists),
          ]);
          if (merged.kind === "sql" && lists.kind === "sql") {
            expect(emailQueryCount(s.db, merged)).toBe(
              emailQueryCount(s.db, lists)
            );
          }
        }
      }),
      { numRuns: 400 }
    );
    // The trees often hold text conditions the merge joined.
    expect(fewer).toBeGreaterThan(50);
  });

  test("an OR or NOT of text conditions is one list, beside its other branches", () => {
    const lists = listsOf;
    const texts = TEXTS.slice(0, 6);
    expect(lists(or(...texts))).toBe(1);
    expect(lists(not(...texts))).toBe(1);
    expect(lists(or(...texts, { hasKeyword: FLAGGED }))).toBe(1);
    expect(lists(or(texts[0] ?? {}, or(texts[1] ?? {}, { minSize: 0 })))).toBe(
      1
    );
    expect(lists(and({ hasKeyword: FLAGGED }, or(...texts)))).toBe(1);
    // A branch that ANDs text with another test keeps its own list.
    expect(lists(or(...texts, { minSize: 0, text: "rep" }))).toBe(2);
  });
});

describe("text conditions looked up once", () => {
  const { s } = seed();
  const sort: EmailSort[] = [{ ascending: false, property: "receivedAt" }];
  const matches = (filter: EmailSearchFilter) =>
    asSql(plan(s, filter, sort)).fts.length;

  test("an OR branch repeated, case aside, is searched once and finds the same", () => {
    const once = { text: "invoi" };
    const twice = or({ text: "Invoi" }, { text: "invoi" });
    expect(matches(twice)).toBe(matches(once));
    expect(emailQueryCount(s.db, asSql(plan(s, twice, sort)))).toBe(
      emailQueryCount(s.db, asSql(plan(s, once, sort)))
    );
  });

  test("texts the index tells apart stay apart: precomposed and decomposed Hangul", () => {
    const t = setup();
    const composed = "한국어";
    const decomposed = composed.normalize("NFD");
    t.deliver({ ftsText: composed });
    t.deliver({ ftsText: decomposed });
    const count = (filter: EmailSearchFilter) =>
      emailQueryCount(t.db, asSql(plan(t, filter, sort)));
    expect(count({ text: `"${composed}"` })).toBe(1);
    expect(count({ text: `"${decomposed}"` })).toBe(1);
    expect(
      count(or({ text: `"${composed}"` }, { text: `"${decomposed}"` }))
    ).toBe(2);
    expect(count({ text: `"${composed}" "${decomposed}"` })).toBe(0);
  });

  test("the guard counts the pages a prefix spans in the index", () => {
    expect(prefixGuard(s.db)("inv")).toBe(true);
    expect(prefixGuard(s.db, 0)("inv")).toBe(false);
  });

  test("the prefixes of one search share the guard's pages, each read one way throughout", () => {
    const inv = storedPages(s.db, ["inv"]) ?? 0;
    const guard = prefixGuard(s.db, inv);
    expect(guard("inv")).toBe(true);
    expect(guard("mee")).toBe(false);
    expect(guard("inv")).toBe(true);
    expect(prefixGuard(s.db, inv)("mee")).toBe(true);
  });

  test("a prefix the index cannot size is searched as a whole word", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => null);
    const failing = {
      ...s.db,
      exec: () => {
        throw new Error("no such table: fts_idx");
      },
    } as Db;
    expect(prefixGuard(failing)("inv")).toBe(false);
    expect(warn).toHaveBeenCalledOnce();
    warn.mockRestore();
    expect(prefixGuard({ ...s.db, exec: () => [] } as Db)("inv")).toBe(false);
  });
});

/** A guard that lets every prefix through. */
const any = () => true;

describe("the full-text expression", () => {
  test("looks a repeated term up once, case aside, and a term under three characters up as a whole word", () => {
    expect(ftsExpression("in ".repeat(64), null, any)).toBe('"in"');
    expect(ftsExpression("invoi report Invoi INVOI", "body", any)).toBe(
      '{body} : ("invoi"* AND "report"*)'
    );
    // The last token decides: "a-b" is the phrase "a b", "x-inv" ends in a prefix.
    expect(ftsExpression("t a-b x-inv", null, any)).toBe(
      '"t" AND "a-b" AND "x-inv"*'
    );
    // A quoted phrase is never a prefix: the phrase and the same word apart are one term.
    expect(ftsExpression('"in" in', null, any)).toBe('"in"');
    // Decomposed, "cafe" and a combining acute are still four letters.
    expect(ftsExpression("cafe\u0301", null, any)).toBe('"cafe\u0301"*');
  });

  test("asks the guard for each prefix, and searches one it refuses as a whole word", () => {
    const asked: string[] = [];
    const guard = (text: string) => {
      asked.push(text);
      return text !== "The";
    };
    expect(ftsExpression("The Café report", null, guard)).toBe(
      '"The" AND "Café"* AND "report"*'
    );
    expect(asked).toEqual(["The", "Café", "report"]);
  });
});

describe("the prefix guard's page count", () => {
  /**
   * Prefixes as a client types them. The index keeps Hangul, kana with dakuten, Greek with tonos
   * and Cyrillic й as written, and folds case and the accents of Latin letters.
   */
  const prefixes = ["안녕하", "がっこ", "Είν", "йог", "ÉTÉ", "Straß"];
  const PER_ROW = 500;

  test("counts at least the pages the stored words span, whatever the script", () => {
    const s = setup();
    // 100 rows of 500 words starting with each prefix, an ASCII suffix apart: tens of pages each.
    s.db.transaction(() => {
      for (let row = 1; row <= 100; row += 1) {
        const body = prefixes
          .flatMap((p) =>
            Array.from(
              { length: PER_ROW },
              (_, i) => `${p}${(row * PER_ROW + i).toString(36)}`
            )
          )
          .join(" ");
        s.db.run("INSERT INTO fts (rowid, body) VALUES (?, ?)", row, body);
      }
    });
    s.db.run(
      "CREATE VIRTUAL TABLE fts_tokens USING fts5vocab(fts, 'instance')"
    );
    for (const [k, typed] of prefixes.entries()) {
      // The prefix as the tokenizer stored it: row 1's first word of it, its suffix taken off.
      const suffix = PER_ROW.toString(36);
      const [first] = s.db.exec<{ term: string }>(
        "SELECT term FROM fts_tokens WHERE doc = 1 AND offset = ?",
        k * PER_ROW
      );
      expect(first?.term.endsWith(suffix)).toBe(true);
      const stored = first?.term.slice(0, -suffix.length) ?? "";
      const real = storedPages(s.db, [stored]) ?? 0;
      expect(real).toBeGreaterThan(20);
      expect(storedPages(s.db, storedForms(typed))).toBeGreaterThanOrEqual(
        real
      );
    }
  });
});

describe("the pages a search reads", () => {
  const { s } = seed();
  const prefix = storedPages(s.db, ["inv"]) ?? 0;
  const word = storedPages(s.db, ["invoice"], false) ?? 0;
  const charge = (...expressions: string[]) =>
    matchPages(s.db, expressions) ?? 0;

  test("counts a prefix's range, a whole word's own term, a lookup of each, and each time a term is written", () => {
    expect(prefix).toBeGreaterThan(0);
    // A lookup costs more than nothing, a prefix's more than a word's.
    expect(charge('"inv"*')).toBeGreaterThan(prefix);
    expect(charge('"invoice"')).toBeGreaterThan(word);
    expect(charge('"inv"*') - prefix).toBeGreaterThan(
      charge('"invoice"') - word
    );
    expect(charge('{body} : ("inv"*)', '"invoice"')).toBe(
      charge('"inv"*') + charge('"invoice"')
    );
    expect(charge('("inv"*) OR ("Inv"*)')).toBe(2 * charge('"inv"*'));
    // A phrase reads each of its words; the IMAP form writes the prefix after a space.
    expect(charge('"meeting inv" *')).toBe(
      charge('"meeting"') + charge('"inv"*')
    );
  });

  test("counts a token repeated in a phrase once for each time, as the index reads it", () => {
    expect(charge('"invoice invoice"')).toBe(2 * charge('"invoice"'));
    expect(charge(`"${"invoice ".repeat(8)}"`)).toBe(8 * charge('"invoice"'));
    expect(charge('"invoice invoice" *')).toBe(
      charge('"invoice"') + charge('"invoice"*')
    );
  });

  test("refuses to count an expression it did not make", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => null);
    expect(matchPages(s.db, ['"inv" NEAR "x"'])).toBeNull();
    expect(warn).toHaveBeenCalledOnce();
    warn.mockRestore();
  });

  test("charges a whole word beside a rarer operand of its AND at most a few times the rarer one's pages", () => {
    const t = setup();
    // "common" in every row, enough rows to span many pages; "rare" in one.
    t.db.transaction(() => {
      for (let row = 1; row <= 6000; row += 1) {
        t.db.run(
          "INSERT INTO fts (rowid, body) VALUES (?, ?)",
          row,
          `${"common ".repeat(20)}${row === 7 ? "rare" : ""}`
        );
      }
    });
    const of = (...expressions: string[]) => matchPages(t.db, expressions) ?? 0;
    expect(storedPages(t.db, ["common"], false) ?? 0).toBeGreaterThan(
      10 * (storedPages(t.db, ["rare"], false) ?? 0)
    );
    const paired = of('"common" AND "rare"');
    expect(paired).toBeLessThan(of('"common"') + of('"rare"'));
    expect(paired).toBeGreaterThan(of('"rare"'));
    // A phrase is an AND of its positions; a prefix is merged whole, so its merge stays charged.
    expect(of('"common rare"')).toBe(paired);
    const prefixed = of('"com"* AND "rare"');
    expect(prefixed).toBeLessThan(of('"com"*') + of('"rare"'));
    expect(prefixed).toBeGreaterThan(paired);
    // Under OR nothing is skipped.
    expect(of('("common") OR ("rare")')).toBe(of('"common"') + of('"rare"'));
  });

  test("counts a word written with a mark the index folds as the word", () => {
    expect(matchPages(s.db, ['"inv́oice"']) ?? 0).toBeGreaterThanOrEqual(word);
  });

  test("a text search's own list counts its tested conditions, and is probed when sorted, anchored or walked deep", () => {
    const byDate: EmailSort[] = [{ ascending: false, property: "receivedAt" }];
    const near = { anchored: false, position: 0, sortsAll: false };
    const own = (filter: EmailSearchFilter, read = near, by = byDate) =>
      queryWork(s.db, plan(s, filter, by), read).own;
    expect(own({ text: "inv" })).toMatchObject({ probed: false, tests: 0 });
    expect(
      own(and({ text: "inv" }, { hasKeyword: FLAGGED }, { minSize: 1 }))
    ).toMatchObject({ probed: false, tests: 2 });
    expect(
      own({ text: "inv" }, { anchored: true, position: 0, sortsAll: true })
        ?.probed
    ).toBe(true);
    expect(
      own({ text: "inv" }, { anchored: false, position: 100, sortsAll: false })
        ?.probed
    ).toBe(false);
    expect(
      own(
        { text: "inv" },
        { anchored: false, position: 20_000, sortsAll: false }
      )?.probed
    ).toBe(true);
    expect(
      own({ text: "inv" }, { anchored: false, position: -5, sortsAll: false })
        ?.probed
    ).toBe(true);
    expect(
      own({ text: "inv" }, near, [{ ascending: true, property: "subject" }])
        ?.probed
    ).toBe(true);
    // Each test of a row a conjunct holds is a test of the list's rows, a Thread's its probe.
    expect(
      own(
        and(
          { text: "inv" },
          or({ hasKeyword: "a" }, { notKeyword: "b" }, { minSize: 1 })
        )
      )?.tests
    ).toBe(2);
    expect(
      own(and({ text: "inv" }, { someInThreadHaveKeyword: "a" }))?.tests
    ).toBe(1);
    // A keyword sort is tested on each of them too.
    expect(
      own({ text: "inv" }, near, [
        { ascending: false, keyword: "a", property: "hasKeyword" },
      ])?.tests
    ).toBe(1);
  });

  test("without a text plan, the rows stepped are charged once for each test of the filter and sort", () => {
    const tested = (filter: EmailSearchFilter | null, by: EmailSort[] = []) =>
      queryWork(s.db, plan(s, filter as EmailSearchFilter, by), {
        anchored: false,
        position: 0,
        sortsAll: false,
      }).tested;
    // Every Email: the next id less one, as none was destroyed.
    const every = s.meta("next_email_id") - 1;
    const inbox = Number(s.role("inbox"));
    const inInbox = s.db.exec<{ n: number }>(
      "SELECT totalEmails AS n FROM mailboxes WHERE id = ?",
      inbox
    )[0]?.n;
    expect(tested({ minSize: 1 })).toBe(0);
    // A lone Mailbox, whose counters hold its total, is not charged.
    expect(tested({ inMailbox: inbox })).toBe(0);
    expect(
      tested(or({ hasKeyword: "a" }, { notKeyword: "b" }, { inMailbox: 1 }))
    ).toBe(3 * every);
    // A Thread test: a probe of each row and a list built over every Email.
    expect(tested(not({ allInThreadHaveKeyword: "a" }, { minSize: 1 }))).toBe(
      2 * every
    );
    // A small Mailbox ANDed seeds the candidates: its Emails, tested for the rest.
    expect(tested(and({ inMailbox: inbox }, { notKeyword: "b" }))).toBe(
      inInbox
    );
    expect(tested(and({ header: ["X-Tag"] }, { hasKeyword: "a" }))).toBe(every);
    // A whole Message-ID narrows the scan to the Emails with that stored id, none here.
    expect(
      tested(and({ header: ["Message-ID", "<none@x>"] }, { hasKeyword: "a" }))
    ).toBe(0);
    // Beside a text plan only the Thread lists are charged, each over every Email.
    expect(tested(and({ text: "inv" }, { hasKeyword: "a" }))).toBe(0);
    expect(tested(and({ text: "inv" }, { someInThreadHaveKeyword: "a" }))).toBe(
      every
    );
    // A Keyword that seeds the candidates: only its holders are stepped, none here.
    expect(tested(and({ hasKeyword: "a" }, { notKeyword: "b" }))).toBe(0);
    // Keyword sorts are tested for every row as conditions are.
    expect(tested(null, sortBy("hasKeyword"))).toBe(every);
    expect(tested(null, sortBy("someInThreadHaveKeyword"))).toBe(2 * every);
    // Paged from an anchor, every row is ranked, then stepped again; a list is built once.
    // Email/queryChanges reads the whole result, but in one statement: once.
    expect(
      queryWork(s.db, plan(s, { hasKeyword: "a" } as EmailSearchFilter, []), {
        anchored: true,
        position: 0,
        sortsAll: true,
      }).tested
    ).toBe(0);
    const threaded = plan(
      s,
      or({ hasKeyword: "a" }, { someInThreadHaveKeyword: "b" }),
      []
    );
    expect(
      queryWork(s.db, threaded, { anchored: true, position: 0, sortsAll: true })
        .tested
    ).toBe(2 * 2 * every + every);
    expect(
      queryWork(s.db, threaded, {
        anchored: false,
        position: 0,
        sortsAll: true,
      }).tested
    ).toBe(2 * every + every);
  });

  test("a scan the Message-ID no longer narrows, its values past the bound, is charged every Email", () => {
    const tested = (keywords: number) =>
      queryWork(
        s.db,
        plan(
          s,
          and(
            { header: ["Message-ID", "<none@x>"] },
            ...Array.from({ length: keywords }, (_, i) => ({
              hasKeyword: `k${i}`,
            }))
          ),
          []
        ),
        { anchored: false, position: 0, sortsAll: false }
      ).tested;
    expect(tested(10)).toBe(0);
    // 50 Keywords bind the narrowing past MAX_PARAMS beside the scan's own columns.
    expect(tested(50)).toBe(50 * (s.meta("next_email_id") - 1));
  });

  test("charges a list the Account's Email ids, and refuses past the budget, taking nothing", () => {
    const budget = { pages: 100_000 };
    const work = {
      lists: [] as string[],
      matches: ['"inv"*'],
      own: null as {
        match: string;
        passes: number;
        probed: boolean;
        staleProbe: boolean;
        tests: number;
      } | null,
      reads: 1,
      tested: 0,
    };
    const spent = (w: typeof work): number => {
      const before = budget.pages;
      expect(spendSearch(s.db, budget, w)).toBe(true);
      return before - budget.pages;
    };
    // The prefix's pages and its lookup.
    const once = spent(work);
    expect(once).toBeGreaterThan(prefix);
    expect(spent({ ...work, reads: 2 })).toBe(2 * once);
    // 60 Emails: ids up to 61, one page's worth of list rows and one of probes.
    expect(spent({ ...work, lists: ['"inv"*'] })).toBe(once + 2);
    // Its own list stepped through, not probed: the rows alone, again for each condition tested.
    const own = {
      match: '"inv"*',
      passes: 1,
      probed: false,
      staleProbe: false,
      tests: 0,
    };
    expect(spent({ ...work, own })).toBe(once + 1);
    expect(spent({ ...work, own: { ...own, tests: 3 } })).toBe(once + 4);
    expect(spent({ ...work, own: { ...own, probed: true } })).toBe(once + 2);
    // A count of its rows that probes stale_fts for each, as a probed list does.
    expect(spent({ ...work, own: { ...own, staleProbe: true } })).toBe(
      once + 2
    );
    // The tests of rows, 96 a page, once whatever the reads.
    expect(spent({ ...work, reads: 2, tested: 3 * 96 })).toBe(2 * once + 3);
    // Without a full-text search too: 64 tests of 60 rows, 40 pages.
    const keywords = { ...work, matches: [], tested: 64 * 60 };
    budget.pages = 39;
    expect(spendSearch(s.db, budget, keywords)).toBe(false);
    expect(budget.pages).toBe(39);
    budget.pages = 40;
    expect(spent(keywords)).toBe(40);
    budget.pages = once - 1;
    expect(spendSearch(s.db, budget, work)).toBe(false);
    expect(budget.pages).toBe(once - 1);
  });
});

/** What a query of `t` without a text plan is charged, in tests of a row (`queryWork`). */
const tested = (
  t: Setup,
  filter: EmailSearchFilter,
  by: EmailSort[] = []
): number =>
  queryWork(t.db, plan(t, filter, by), {
    anchored: false,
    position: 0,
    sortsAll: false,
  }).tested;

describe("what a query without a text plan is charged", () => {
  const notKeywords = Array.from({ length: 30 }, (_, i) => ({
    notKeyword: `k${i}`,
  }));

  test("a small Mailbox and a Keyword seed from the one with fewer Emails, and are charged for it", () => {
    const t = setup();
    const inbox = Number(t.role("inbox"));
    const archive = t.role("archive");
    for (let i = 0; i < 300; i += 1) {
      t.deliver({}, [archive], [FLAGGED]);
    }
    for (let i = 0; i < 700; i += 1) {
      t.deliver({}, [archive]);
    }
    for (let i = 0; i < 5; i += 1) {
      t.deliver({}, [String(inbox)], [FLAGGED]);
    }
    const flaggedInInbox = and(
      { inMailbox: inbox },
      { hasKeyword: FLAGGED },
      ...notKeywords
    );
    // 305 hold the Keyword, five are in the Inbox: its Memberships seed, tested for the other 31.
    expect(tested(t, flaggedInInbox)).toBe(5 * 31);
    const p = plan(t, flaggedInInbox, []);
    expect(
      emailQueryWindow(t.db, p as SqlPlan, {
        anchor: null,
        limit: 50,
        position: 0,
        total: true,
      })?.total
    ).toBe(5);
    // A Keyword fewer hold than the Mailbox has seeds instead: its holders, tested for the rest.
    for (let i = 0; i < 3; i += 1) {
      t.deliver({}, [archive], ["$rare"]);
    }
    const rareInArchive = and(
      { inMailbox: Number(archive) },
      { hasKeyword: "$rare" },
      ...notKeywords
    );
    expect(tested(t, rareInArchive)).toBe(3 * 31);
  });

  test("every Email is the next id less one while a Mailbox destroy job may hold uncounted Memberships", () => {
    const t = setup();
    for (let i = 0; i < 10; i += 1) {
      t.deliver({});
    }
    const lone = or({ hasKeyword: "a" }, { notKeyword: "b" });
    expect(tested(t, lone)).toBe(2 * 10);
    t.db.run("UPDATE mailboxes SET totalEmails = 0");
    expect(tested(t, lone)).toBe(0);
    t.db.run(
      "INSERT INTO jobs (kind, dueAt, payloadJson) VALUES (?, 0, '{}')",
      MAILBOX_DESTROY_JOB
    );
    expect(tested(t, lone)).toBe(2 * 10);
  });

  test("a lone large Mailbox is charged its own test once a keyword sort tests every Email", () => {
    const t = setup();
    for (let i = 0; i < 10; i += 1) {
      t.deliver({});
    }
    const inbox = Number(t.role("inbox"));
    // Past MAILBOX_CANDIDATE_LIMIT by its counter: every Email is a candidate.
    t.db.run("UPDATE mailboxes SET totalEmails = 20000 WHERE id = ?", inbox);
    expect(tested(t, { inMailbox: inbox })).toBe(0);
    expect(tested(t, { inMailbox: inbox }, sortBy("hasKeyword"))).toBe(2 * 10);
  });
});

describe("what a text query reads once", () => {
  const { s } = seed();

  /** The statements of a query's plan, charge and first page with its total, by what they read. */
  const reads = (filter: EmailSearchFilter) => {
    const statements: string[] = [];
    const db: Db = {
      ...s.db,
      exec: <T>(sql: string, ...params: SqlValue[]): T[] => {
        statements.push(`${sql} ${params.join(" ")}`);
        return s.db.exec<T>(sql, ...params);
      },
    };
    const p = planEmailQuery(
      db,
      {
        collapseThreads: false,
        filter,
        sort: [{ ascending: false, property: "receivedAt" }],
      },
      { matchHeader: () => false }
    ).unwrap();
    const work = queryWork(db, p, {
      anchored: false,
      position: 0,
      sortsAll: false,
    });
    expect(spendSearch(db, { pages: 100_000 }, work)).toBe(true);
    const window = emailQueryWindow(db, asSql(p), {
      anchor: null,
      limit: 30,
      position: 0,
      total: true,
    });
    return {
      nextEmailId: statements.filter((sql) =>
        sql.startsWith("SELECT value FROM meta WHERE key = ? next_email_id")
      ).length,
      termPages: statements.filter((sql) => sql.includes("fts_idx")).length,
      total: window?.total,
    };
  };

  test("a word asks the index for its pages once and reads the next Email id once", () => {
    expect(reads({ text: "zephyr" })).toEqual({
      nextEmailId: 1,
      termPages: 1,
      total: emailQueryCount(s.db, asSql(plan(s, { text: "zephyr" }, []))),
    });
  });

  test("a prefix the guard counted is charged from that count", () => {
    const filter = { text: "inv" };
    expect(ftsExpression(filter.text, null, prefixGuard(s.db))).toContain("*");
    expect(reads(filter)).toEqual({
      nextEmailId: 1,
      termPages: 1,
      total: emailQueryCount(s.db, asSql(plan(s, filter, []))),
    });
  });

  test("the charge is the same with and without the guard's count", () => {
    const filter = { text: "inv" };
    const spent = (p: EmailQueryPlan): number => {
      const budget = { pages: 100_000 };
      const read = { anchored: false, position: 0, sortsAll: false };
      expect(spendSearch(s.db, budget, queryWork(s.db, p, read))).toBe(true);
      return 100_000 - budget.pages;
    };
    const p = plan(s, filter, []);
    const { memo: _memo, ...bare } = p;
    expect(spent(p)).toBe(spent(bare as EmailQueryPlan));
    expect(spent(p)).toBeGreaterThan(0);
  });
});
