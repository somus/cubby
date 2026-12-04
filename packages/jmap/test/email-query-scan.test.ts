// The header scan pages, counts and collapses exactly as the SQL plan does, in bounded memory.
// Every fixture header is mirrored by a keyword, so a header filter has a header-free twin that
// runs through the SQL plan; the two must answer alike for any filter, sort and paging.
import {
  evaluateScan,
  pushdown,
  scanPages,
  SEARCH_KEYS,
  SEARCH_NAME_CHARS,
  SEARCH_PAGES,
  SEARCH_VALUE_CHARS,
  splitForScan,
} from "@cubby/store";
import type { Sql, SqlValue } from "@cubby/store";
import * as fc from "fast-check";
import { describe, expect, it } from "vitest";

import type { MethodContext } from "../src/core/types";
import { matchHeader, toSearchFilter } from "../src/mail/email-filter";
import type { EmailFilter } from "../src/mail/email-filter";
import { account, address, call, MINUTE, request, T0 } from "./harness";

const at = (minutes: number) => new Date(T0 + minutes * MINUTE).toISOString();

const SEED = 20_261_014;

/** Each header condition and the keyword every Email it matches carries. */
const HEADERS: [string[], string][] = [
  [["X-Tag"], "h-any"],
  [["x-tag", "ALPHA"], "h-alpha"],
  [["X-Tag", "beta"], "h-beta"],
  [["X-Tag", "gamma"], "h-gamma"],
  [["List-Id"], "h-list"],
  [["X-None"], "h-none"],
];

/** The X-Tag fields of Email i and the keywords they imply. */
const tags = (i: number): { block: string; keywords: string[] } => {
  switch (i % 5) {
    case 1: {
      return { block: "X-Tag: Alpha\r\n", keywords: ["h-any", "h-alpha"] };
    }
    case 2: {
      return { block: "X-Tag: Beta\r\n", keywords: ["h-any", "h-beta"] };
    }
    case 3: {
      return {
        block: "X-Tag: Gamma Alpha\r\n",
        keywords: ["h-any", "h-alpha", "h-gamma"],
      };
    }
    case 4: {
      return {
        block: "X-Tag: Beta\r\nX-Tag: =?utf-8?q?Gamma?=\r\n",
        keywords: ["h-any", "h-beta", "h-gamma"],
      };
    }
    default: {
      return { block: "", keywords: [] };
    }
  }
};

const EMAILS = 90;
const THREADS = 25;

/** Keywords Email i carries when i is a multiple of the number. */
const PERIODIC: [string, number][] = [
  ["h-list", 7],
  ["$flagged", 4],
  ["$seen", 3],
];

/** Email i: in Thread i % THREADS, with tied dates, sizes and names. */
const email = (i: number) => {
  const { block, keywords } = tags(i);
  const list = i % 7 === 0 ? "List-Id: <news.example.com>\r\n" : "";
  return {
    keywords: [
      ...keywords,
      ...PERIODIC.filter(([, n]) => i % n === 0).map(([k]) => k),
    ],
    record: {
      from: [address(`u${i % 4}@example.com`, i % 6 === 0 ? "" : `U${i % 4}`)],
      ftsText: i % 6 === 1 ? "the invoice is due" : "a note",
      headerBlock: `Subject: s${i % 9}\r\n${block}${list}`,
      inReplyTo: i >= THREADS ? [`m${i % THREADS}@x`] : [],
      messageId: [`m${i}@x`],
      receivedAt: at((i * 7) % 30),
      sentAt: i % 5 === 0 ? null : at((i * 11) % 13),
      size: 100 * (1 + (i % 3)),
      subject: `s${i % 9}`,
    },
  };
};

const seed = () => {
  const a = account();
  const mailboxes = [
    a.role("inbox"),
    a.role("archive"),
    a.store.createMailbox("Work").unwrap(),
  ];
  const ids = Array.from({ length: EMAILS }, (_, i) => {
    const { keywords, record } = email(i);
    const placed =
      i % 8 === 0 ? [mailboxes[0], mailboxes[2]] : [mailboxes[i % 3]];
    return a.deliver(
      record,
      placed.map((m) => m ?? ""),
      keywords
    );
  });
  return { a, ids, mailboxes };
};

type Filter = Record<string, unknown>;

const s = seed();

/** A header filter and its header-free twin. */
const SQL_LEAVES: Filter[] = [
  { inMailbox: s.mailboxes[0] },
  { inMailbox: s.mailboxes[2] },
  { inMailboxOtherThan: [s.mailboxes[1]] },
  { hasKeyword: "$flagged" },
  { notKeyword: "$seen" },
  { minSize: 200 },
  { before: at(15) },
  { text: "invoice" },
  { someInThreadHaveKeyword: "$flagged" },
  { allInThreadHaveKeyword: "$seen" },
];

/** Dates that match the UTCDate pattern but name no instant; unchecked, they bind as NULL. */
const BAD_DATES: Filter[] = [
  { before: "2026-13-01T00:00:00Z" },
  { after: "2026-02-30T00:00:00Z" },
];

/** Header filters and their header-free twins over the given header-free leaves. */
const filterPairs = (leaves: Filter[]) =>
  fc.letrec<{ pair: [Filter, Filter] }>((tie) => {
    const sqlLeaf = fc.constantFrom<Filter>(...leaves);
    const headerLeaf = fc
      .constantFrom(...HEADERS)
      .map(([header, keyword]): [Filter, Filter] => [
        { header },
        { hasKeyword: keyword },
      ]);
    // A condition with a header and another property is the AND of the two.
    const mixedLeaf = fc
      .tuple(fc.constantFrom(...HEADERS), sqlLeaf)
      .map(([[header, keyword], other]): [Filter, Filter] => [
        { header, ...other },
        { conditions: [{ hasKeyword: keyword }, other], operator: "AND" },
      ]);
    return {
      pair: fc.oneof(
        { depthSize: "small", withCrossShrink: true },
        headerLeaf,
        mixedLeaf,
        sqlLeaf.map((f): [Filter, Filter] => [f, f]),
        fc
          .tuple(
            fc.constantFrom("AND", "OR", "NOT"),
            fc.array(tie("pair"), { maxLength: 3 })
          )
          .map(([operator, children]): [Filter, Filter] => [
            { conditions: children.map((c) => c[0]), operator },
            { conditions: children.map((c) => c[1]), operator },
          ])
      ),
    };
  }).pair;

const filterPair = filterPairs([...SQL_LEAVES, ...BAD_DATES]);

const comparator = fc.record(
  {
    isAscending: fc.boolean(),
    keyword: fc.constant("$flagged"),
    property: fc.constantFrom(
      "receivedAt",
      "sentAt",
      "size",
      "subject",
      "from",
      "hasKeyword",
      "someInThreadHaveKeyword"
    ),
  },
  { requiredKeys: ["property", "isAscending"] }
);

const paging = fc.oneof(
  fc.record(
    { position: fc.integer({ max: 100, min: -100 }) },
    { requiredKeys: [] }
  ),
  fc.record({
    anchor: fc.oneof(fc.constantFrom(...s.ids), fc.constant("999999")),
    anchorOffset: fc.integer({ max: 12, min: -12 }),
  })
);

const queryArgs = fc.record(
  {
    calculateTotal: fc.boolean(),
    collapseThreads: fc.boolean(),
    limit: fc.constantFrom(0, 1, 3, 7, 50),
    sort: fc.array(comparator, { maxLength: 2 }),
  },
  { requiredKeys: ["calculateTotal", "collapseThreads", "limit"] }
);

const answer = async (args: Record<string, unknown>) => {
  const [name, result] = await call(s.a, "Email/query", args);
  if (name === "error") {
    return { error: result.type };
  }
  const { ids, position, total, limit } = result;
  return { ids, limit, position, total };
};

describe("Email/query header scan", () => {
  it(`answers as the SQL plan does for its header-free twin (seed ${SEED})`, async () => {
    await fc.assert(
      fc.asyncProperty(
        filterPair,
        queryArgs,
        paging,
        async ([header, twin], args, page) => {
          const scanned = await answer({ ...args, ...page, filter: header });
          const planned = await answer({ ...args, ...page, filter: twin });
          expect(scanned).toEqual(planned);
        }
      ),
      { numRuns: 600, seed: SEED }
    );
  });

  it(`narrows in SQL to a superset of what the scan matches, NULL conditions included (seed ${SEED})`, () => {
    // Bad dates reach the SQL here, past the argument checks, to bind as NULL.
    const ctx = { createdIds: new Map() } as unknown as MethodContext;
    fc.assert(
      fc.property(filterPairs([...SQL_LEAVES, ...BAD_DATES]), ([header]) => {
        const filter = toSearchFilter(ctx, header as unknown as EmailFilter);
        const where = pushdown(filter);
        const columns: Sql[] = [];
        const tree = splitForScan(filter, columns);
        const params = columns.flatMap((c) => c.params);
        fc.pre(where.params.length <= 100 && params.length <= 100);
        const narrowed = new Set(
          s.a.db
            .exec<{ id: number }>(
              `SELECT e.id AS id FROM emails e WHERE ${where.sql}`,
              ...where.params
            )
            .map((r) => r.id)
        );
        const list = columns.map((c, i) => `, (${c.sql}) AS c${i}`).join("");
        for (const row of s.a.db.exec<Record<string, number | string | null>>(
          `SELECT e.id AS id, e.headerBlock AS headerBlock${list} FROM emails e`,
          ...params
        )) {
          const match = evaluateScan(
            tree,
            {
              columns: columns.map((_, i) => Number(row[`c${i}`])),
              headerBlock: String(row.headerBlock),
            },
            matchHeader
          );
          expect(match === true && !narrowed.has(Number(row.id))).toBe(false);
        }
      }),
      { numRuns: 400, seed: SEED }
    );
  });

  it("refuses a UTCDate that names no instant", async () => {
    const [name, result] = await call(s.a, "Email/query", {
      filter: {
        conditions: [
          {
            conditions: [
              { header: ["X-Foo"] },
              { before: "2026-13-01T00:00:00Z" },
            ],
            operator: "OR",
          },
        ],
        operator: "NOT",
      },
    });
    expect([name, result.type]).toEqual(["error", "invalidArguments"]);
  });

  it("the twins differ in plan: only the header filter reads headerBlock", async () => {
    const statements: string[] = [];
    const { db } = s.a.binding;
    const traced = {
      ...db,
      exec: <T>(sql: string, ...params: SqlValue[]): T[] => {
        statements.push(sql);
        return db.exec<T>(sql, ...params);
      },
    };
    s.a.binding.db = traced;
    try {
      await answer({ filter: { header: ["X-Tag"] } });
      expect(statements.some((q) => q.includes("headerBlock"))).toBe(true);
      statements.length = 0;
      await answer({ filter: { hasKeyword: "h-any" } });
      expect(statements.some((q) => q.includes("headerBlock"))).toBe(false);
    } finally {
      s.a.binding.db = db;
    }
  });
});

/** An Account of `n` Emails with a header of about 530 bytes each, every other one in the Archive. */
const large = (n: number) => {
  const a = account();
  const archive = a.role("archive");
  const inbox = a.role("inbox");
  for (let i = 0; i < n; i += 1) {
    a.deliver(
      {
        headerBlock: `Subject: m${i}\r\nX-Pad: ${"p".repeat(500)}\r\n${i % 10 === 0 ? "X-Ten: yes\r\n" : ""}`,
        messageId: [`l${i}@x`],
        receivedAt: at(i),
      },
      [i % 2 === 0 ? archive : inbox]
    );
  }
  return { a, archive };
};

/** Runs a query, counting rows materialized per statement and rows stepped from cursors. */
const traced = async (
  a: ReturnType<typeof large>["a"],
  args: Record<string, unknown>
) => {
  const { db } = a.binding;
  const seen = { headerBytes: 0, maxRows: 0, stepped: 0 };
  a.binding.db = {
    ...db,
    exec: <T>(sql: string, ...params: SqlValue[]): T[] => {
      const rows = db.exec<T>(sql, ...params);
      seen.maxRows = Math.max(seen.maxRows, rows.length);
      const bytes = rows.reduce(
        (n, r) =>
          n + String((r as { headerBlock?: unknown }).headerBlock ?? "").length,
        0
      );
      seen.headerBytes = Math.max(seen.headerBytes, bytes);
      return rows;
    },
    *iterate<T>(sql: string, ...params: SqlValue[]): Generator<T> {
      for (const row of db.iterate<T>(sql, ...params)) {
        const keys = Object.keys(row as object);
        expect(keys).not.toContain("headerBlock");
        seen.stepped += 1;
        yield row;
      }
    },
  };
  try {
    const [name, result] = await call(a, "Email/query", args);
    expect(name).toBe("Email/query");
    return { result, seen };
  } finally {
    a.binding.db = db;
  }
};

describe("header scan memory", () => {
  const N = 2000;
  const big = large(N);

  it("a header that matches nothing holds one batch of headers, however many it reads", async () => {
    const { result, seen } = await traced(big.a, {
      filter: { header: ["X-Does-Not-Exist"] },
      limit: 1,
    });
    expect(result.ids).toEqual([]);
    expect(seen.stepped).toBe(N);
    expect(seen.maxRows).toBeLessThanOrEqual(32);
    expect(seen.headerBytes).toBeLessThanOrEqual(32 * 600);
  });

  it("a page that fills early stops reading candidates", async () => {
    const { result, seen } = await traced(big.a, {
      filter: { header: ["X-Pad"] },
      limit: 1,
    });
    expect(result.ids).toHaveLength(1);
    expect(seen.stepped).toBeLessThanOrEqual(32);
  });

  it.each([
    { calculateTotal: true, filter: { header: ["X-Ten"] }, limit: 5 },
    { filter: { header: ["X-Ten"] }, limit: 5, position: -150 },
    {
      anchor: "1001",
      anchorOffset: -100,
      filter: { header: ["X-Pad"] },
      limit: 3,
    },
    {
      calculateTotal: true,
      collapseThreads: true,
      filter: { header: ["X-Pad"], inMailbox: big.archive },
      limit: 500,
    },
  ])(
    "a total, a negative position, an anchor or collapse holds one batch: %j",
    async (args) => {
      const { result, seen } = await traced(big.a, args);
      expect(result.ids).not.toHaveLength(0);
      expect(seen.maxRows).toBeLessThanOrEqual(500);
      expect(seen.headerBytes).toBeLessThanOrEqual(32 * 600);
    }
  );

  // A limit above the maximum is clamped to 500 (RFC 8620 §5.5); the scan still holds one batch.
  it.each([
    { calculateTotal: true, filter: { header: ["X-Pad"] }, limit: 10_000 },
    { filter: { header: ["X-Pad"] }, limit: 10_000, position: -1000 },
    {
      anchor: "1500",
      anchorOffset: -400,
      calculateTotal: true,
      filter: { header: ["X-Pad"] },
      limit: 10_000,
    },
  ])(
    "a query clamped to the maximum pages 500 in one batch: %j",
    async (args) => {
      const { result, seen } = await traced(big.a, args);
      expect(result.limit).toBe(500);
      expect(result.ids).toHaveLength(500);
      expect(seen.maxRows).toBeLessThanOrEqual(500);
      expect(seen.headerBytes).toBeLessThanOrEqual(32 * 600);
    }
  );

  it("pushes the header-free part of the filter into SQL", async () => {
    const { result, seen } = await traced(big.a, {
      calculateTotal: true,
      filter: {
        conditions: [
          { header: ["X-Pad"], inMailbox: big.archive },
          { conditions: [{ header: ["X-Ten"] }], operator: "NOT" },
        ],
        operator: "AND",
      },
    });
    expect(result.total).toBe(N / 2 - N / 10);
    expect(seen.stepped).toBe(N / 2);
  });

  it("narrows a top-level OR of header conditions in SQL", async () => {
    const { result, seen } = await traced(big.a, {
      calculateTotal: true,
      filter: {
        conditions: [
          { header: ["X-Ten"], inMailbox: big.archive },
          { header: ["X-Pad"], inMailbox: big.archive },
        ],
        operator: "OR",
      },
    });
    expect(result.total).toBe(N / 2);
    expect(seen.stepped).toBe(N / 2);
  });
});

describe("header scan budget", () => {
  const N = 500;
  const big = large(N);
  const bytes =
    big.a.binding.db.exec<{ n: number }>(
      "SELECT sum(length(headerBlock)) AS n FROM emails"
    )[0]?.n ?? 0;
  // Two header conditions: each candidate and its block are charged twice, the candidate once more.
  const filter = {
    conditions: [{ header: ["X-A"] }, { header: ["X-B"] }],
    operator: "OR",
  };
  const cost = scanPages(3 * N, 0, 2 * bytes);
  const fits = Math.floor(SEARCH_PAGES / cost);

  it("the scans of one request share the search budget; the one past it is unsupportedFilter", async () => {
    expect(fits).toBeGreaterThan(0);
    expect(fits).toBeLessThan(15);
    const calls = Array.from(
      { length: fits + 1 },
      (_, i): [string, Record<string, unknown>, string] => [
        "Email/query",
        { accountId: big.a.id, calculateTotal: true, filter },
        `c${i}`,
      ]
    );
    const { methodResponses: answers } = await request(big.a, calls);
    expect(answers.slice(0, fits).map(([name]) => name)).toEqual(
      Array.from({ length: fits }, () => "Email/query")
    );
    expect(answers.at(-1)?.[0]).toBe("error");
    expect(answers.at(-1)?.[1].type).toBe("unsupportedFilter");
    // The next request has its own budget.
    const [next] = await call(big.a, "Email/query", { filter });
    expect(next).toBe("Email/query");
  });

  it("Email/queryChanges past the budget is unsupportedFilter", async () => {
    const [, first] = await call(big.a, "Email/query", { filter });
    const calls = Array.from(
      { length: fits + 1 },
      (_, i): [string, Record<string, unknown>, string] => [
        "Email/queryChanges",
        {
          accountId: big.a.id,
          calculateTotal: true,
          filter,
          sinceQueryState: first.queryState,
        },
        `c${i}`,
      ]
    );
    const { methodResponses: answers } = await request(big.a, calls);
    expect(answers.at(-2)?.[0]).toBe("Email/queryChanges");
    expect(answers.at(-1)?.[1].type).toBe("unsupportedFilter");
  });
});

/** An AND of k notKeyword conditions: k + 1 conditions and operators. */
const notKeywords = (k: number) => ({
  conditions: Array.from({ length: k }, (_, i) => ({ notKeyword: `k${i}` })),
  operator: "AND",
});

describe("filter limits", () => {
  const a = account();
  a.deliver({ headerBlock: "X-Tag: a\r\n" });
  const type = async (filter: unknown) => {
    const [name, result] = await call(a, "Email/query", { filter });
    return name === "error" ? result.type : name;
  };
  const sorted = async (filter: unknown, comparators: number) => {
    const [name, result] = await call(a, "Email/query", {
      filter,
      sort: Array.from({ length: comparators }, (_, i) => ({
        keyword: `k${i}`,
        property: "hasKeyword",
      })),
    });
    return name === "error" ? result.type : name;
  };

  it("a header name or value past its length is unsupportedFilter", async () => {
    const name = "x".repeat(SEARCH_NAME_CHARS);
    const value = "v".repeat(SEARCH_VALUE_CHARS);
    expect(await type({ header: [name, value] })).toBe("Email/query");
    expect(await type({ header: [`${name}x`] })).toBe("unsupportedFilter");
    expect(await type({ header: ["X-Tag", `${value}v`] })).toBe(
      "unsupportedFilter"
    );
  });

  it("more conditions and operators than SEARCH_KEYS is unsupportedFilter", async () => {
    expect(await type(notKeywords(SEARCH_KEYS - 1))).toBe("Email/query");
    expect(await type(notKeywords(SEARCH_KEYS))).toBe("unsupportedFilter");
    // Each property of a condition counts.
    expect(
      await type({
        conditions: [
          notKeywords(SEARCH_KEYS - 3),
          { hasKeyword: "a", notKeyword: "b" },
        ],
        operator: "OR",
      })
    ).toBe("unsupportedFilter");
  });

  it("each sort Comparator counts toward SEARCH_KEYS", async () => {
    expect(await sorted(null, SEARCH_KEYS)).toBe("Email/query");
    expect(await sorted(null, SEARCH_KEYS + 1)).toBe("unsupportedSort");
    expect(await sorted(notKeywords(SEARCH_KEYS - 3), 2)).toBe("Email/query");
    expect(await sorted(notKeywords(SEARCH_KEYS - 3), 3)).toBe(
      "unsupportedFilter"
    );
  });
});

describe("Message-ID fast path", () => {
  const a = account();
  const ids = Array.from({ length: 300 }, (_, i) =>
    a.deliver({
      headerBlock: `Message-ID: <id${i}@x>\r\nX-Pad: ${"p".repeat(500)}\r\n`,
      messageId: [`id${i}@x`],
    })
  );
  // The block names id7, but the stored id differs (a deviation, ADR 0048).
  const odd = a.deliver({
    headerBlock: "Message-ID: <id7@x>\r\n",
    messageId: ["other@x"],
  });

  it("a whole msg-id reads only the Emails with that stored id", async () => {
    const { result, seen } = await traced(a, {
      calculateTotal: true,
      filter: { header: ["Message-ID", "<id7@x>"] },
    });
    expect(result.ids).toEqual([ids[7]]);
    expect(seen.stepped).toBe(1);
  });

  it("narrows under OR and beside other conditions, never under NOT", async () => {
    const narrowed = await traced(a, {
      filter: {
        conditions: [
          { header: ["Message-ID", "<id7@x>"] },
          { header: ["Message-ID", "<id9@x>"], minSize: 0 },
        ],
        operator: "OR",
      },
    });
    expect(narrowed.result.ids).toHaveLength(2);
    expect(narrowed.seen.stepped).toBe(2);
    const negated = await traced(a, {
      calculateTotal: true,
      filter: {
        conditions: [{ header: ["Message-ID", "<id7@x>"] }],
        operator: "NOT",
      },
    });
    expect(negated.result.total).toBe(299);
    expect(negated.seen.stepped).toBe(301);
  });

  it("any other value scans every candidate", async () => {
    const { result, seen } = await traced(a, {
      filter: { header: ["Message-ID", "id7@x"] },
    });
    expect((result.ids as string[]).toSorted()).toEqual(
      [odd, ids[7]].toSorted()
    );
    expect(seen.stepped).toBe(301);
  });
});
