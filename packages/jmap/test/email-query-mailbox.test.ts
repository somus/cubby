import type { SqlValue } from "@cubby/store";
// A single inMailbox condition may use a membership-led plan. Keep it answer-equivalent to the
// general filter plan, represented here by a semantically identical one-child AND.
/* oxlint-disable no-await-in-loop -- parity checks intentionally run the two plans sequentially */
import * as fc from "fast-check";
import { describe, expect, it } from "vitest";

import { account, address, call, MINUTE, ok, request, T0 } from "./harness";
import type { Account } from "./harness";

const SEED = 20_261_015;
const EMAILS = 64;
const THREADS = 11;

const at = (minutes: number) => new Date(T0 + minutes * MINUTE).toISOString();

interface EmailShape {
  from: number;
  keywords: number;
  mailboxMask: number;
  receivedAt: number;
  sentAt: number | null;
  size: number;
  subject: number;
  to: number;
}

const emailShape = fc.record<EmailShape>({
  from: fc.integer({ max: 5, min: 0 }),
  keywords: fc.integer({ max: 7, min: 0 }),
  mailboxMask: fc.integer({ max: 15, min: 1 }),
  receivedAt: fc.integer({ max: 8, min: 0 }),
  sentAt: fc.option(fc.integer({ max: 6, min: 0 }), { nil: null }),
  size: fc.integer({ max: 4, min: 0 }),
  subject: fc.integer({ max: 7, min: 0 }),
  to: fc.integer({ max: 5, min: 0 }),
});

const SHAPES = fc.sample(emailShape, { numRuns: EMAILS, seed: SEED });

const SUBJECTS = [
  "apple",
  "Apple",
  "eclair",
  "éclair",
  "Zulu",
  "_under",
  "同じ",
  "same",
];
const NAMES = ["alice", "Alice", "émile", "Fred", "_under", "同じ"];
const KEYWORD_BITS = [
  ["$seen", 1],
  ["$flagged", 2],
  ["custom", 4],
] as const;
const FIXED_MAILBOX_MASKS = new Map([
  [0, 0b0101],
  [THREADS, 0b0010],
]);

const keywords = (shape: EmailShape) =>
  KEYWORD_BITS.filter(
    ([, bit]) => Math.floor(shape.keywords / bit) % 2 === 1
  ).map(([keyword]) => keyword);

const seededRecord = (shape: EmailShape, index: number) => {
  const thread = index % THREADS;
  return {
    from: [address(`from${shape.from}@example.com`, NAMES[shape.from] ?? null)],
    inReplyTo: index >= THREADS ? [`root${thread}@example.com`] : [],
    messageId: [
      index < THREADS
        ? `root${index}@example.com`
        : `message${index}@example.com`,
    ],
    receivedAt: at(shape.receivedAt),
    sentAt: shape.sentAt === null ? null : at(shape.sentAt),
    size: (shape.size + 1) * 100,
    subject: SUBJECTS[shape.subject] ?? "",
    to: [address(`to${shape.to}@example.com`, NAMES[shape.to] ?? null)],
  };
};

const seed = () => {
  const a = account();
  const inbox = a.role("inbox");
  const archive = a.role("archive");
  const focus = a.store.createMailbox("Focus").unwrap();
  const work = a.store.createMailbox("Work").unwrap();
  const mailboxes = [inbox, archive, focus, work];
  const ids: string[] = [];

  for (const [i, shape] of SHAPES.entries()) {
    // Pin two members of one Thread to different folders, and one Email to two folders.
    const mailboxMask = FIXED_MAILBOX_MASKS.get(i) ?? shape.mailboxMask;
    ids.push(
      a.deliver(
        seededRecord(shape, i),
        mailboxes.filter(
          (_, bit) => Math.floor(mailboxMask / 2 ** bit) % 2 === 1
        ),
        keywords(shape)
      )
    );
  }

  return { a, archive, focus, ids };
};

type Filter = Record<string, unknown>;

const direct = (mailboxId: string): Filter => ({ inMailbox: mailboxId });
const compound = (mailboxId: string): Filter => ({
  conditions: [{ inMailbox: mailboxId }],
  operator: "AND",
});

const answer = async (
  a: Account,
  mailboxId: string,
  args: Record<string, unknown>
) => {
  const [directName, directResult] = await call(a, "Email/query", {
    ...args,
    filter: direct(mailboxId),
  });
  const [compoundName, compoundResult] = await call(a, "Email/query", {
    ...args,
    filter: compound(mailboxId),
  });
  expect([directName, directResult]).toEqual([compoundName, compoundResult]);
};

const keywordSorts = [
  "hasKeyword",
  "allInThreadHaveKeyword",
  "someInThreadHaveKeyword",
] as const;
const scalarSorts = [
  "receivedAt",
  "sentAt",
  "size",
  "subject",
  "from",
  "to",
] as const;
const stringSorts = ["subject", "from", "to"] as const;

const comparator = fc.oneof(
  fc.record(
    {
      isAscending: fc.boolean(),
      property: fc.constantFrom(...scalarSorts),
    },
    { requiredKeys: ["isAscending", "property"] }
  ),
  fc.record(
    {
      isAscending: fc.boolean(),
      keyword: fc.constantFrom("$seen", "$flagged", "custom", "missing"),
      property: fc.constantFrom(...keywordSorts),
    },
    { requiredKeys: ["isAscending", "keyword", "property"] }
  ),
  fc.record(
    {
      collation: fc.constantFrom("i;ascii-casemap", "i;unicode-casemap"),
      isAscending: fc.boolean(),
      property: fc.constantFrom(...stringSorts),
    },
    { requiredKeys: ["collation", "isAscending", "property"] }
  )
);

describe("Email/query single-Mailbox plan parity", () => {
  const s = seed();

  const sortCases = [
    ...scalarSorts.flatMap((property) =>
      [true, false].map((isAscending) => ({ isAscending, property }))
    ),
    ...keywordSorts.flatMap((property) =>
      [true, false].map((isAscending) => ({
        isAscending,
        keyword: "$seen",
        property,
      }))
    ),
    ...stringSorts.flatMap((property) =>
      ["i;ascii-casemap", "i;unicode-casemap"].flatMap((collation) =>
        [true, false].map((isAscending) => ({
          collation,
          isAscending,
          property,
        }))
      )
    ),
  ].flatMap((sort) =>
    [false, true].map((collapseThreads) => ({ collapseThreads, sort }))
  );

  it.each(sortCases)(
    "matches the general plan for sort $sort.property, $sort.isAscending, $sort.collation; collapse=$collapseThreads",
    async ({ collapseThreads, sort }) => {
      await answer(s.a, s.focus, {
        calculateTotal: true,
        collapseThreads,
        limit: 500,
        sort: [sort],
      });
    }
  );

  it(`matches for multikey sorts, collapsing and paging (seed ${SEED})`, async () => {
    const sort = fc.oneof(
      fc.constant("omitted" as const),
      fc.constant(null),
      fc.constant([]),
      fc.array(comparator, { maxLength: 3, minLength: 1 })
    );
    const page = fc.oneof(
      fc.record(
        { position: fc.constantFrom(-100, -9, -1, 0, 3, 500) },
        { requiredKeys: ["position"] }
      ),
      fc.record(
        {
          anchor: fc.oneof(
            fc.constantFrom(...s.ids),
            fc.constant("999999"),
            fc.constant("not-an-id")
          ),
          anchorOffset: fc.constantFrom(-100, -3, 0, 2, 100),
        },
        { requiredKeys: ["anchor", "anchorOffset"] }
      )
    );
    await fc.assert(
      fc.asyncProperty(
        sort,
        page,
        fc.boolean(),
        fc.boolean(),
        fc.constantFrom(0, 1, 5, 500),
        async (sortValue, paging, collapseThreads, calculateTotal, limit) => {
          await answer(s.a, s.focus, {
            calculateTotal,
            collapseThreads,
            limit,
            ...paging,
            ...(sortValue === "omitted" ? {} : { sort: sortValue }),
          });
        }
      ),
      { numRuns: 180, seed: SEED }
    );
  });

  it.each(["empty", "sparse", "dense"] as const)(
    `matches across fresh %s Mailbox distributions (seed ${SEED})`,
    async (density) => {
      await fc.assert(
        fc.asyncProperty(
          fc.array(emailShape, { maxLength: 18, minLength: 8 }),
          fc.nat(),
          comparator,
          fc.boolean(),
          fc.constantFrom(-20, -1, 0, 2, 50),
          async (shapes, selection, sort, collapseThreads, position) => {
            const a = account();
            try {
              const target = a.store
                .createMailbox(`Target ${density}`)
                .unwrap();
              const inbox = a.role("inbox");
              const archive = a.role("archive");
              const selected = selection % shapes.length;
              for (const [i, shape] of shapes.entries()) {
                const belongs =
                  density === "sparse"
                    ? i === selected
                    : density === "dense" && i !== selected;
                const base = shape.mailboxMask % 2 === 0 ? archive : inbox;
                a.deliver(
                  seededRecord(shape, i),
                  belongs ? [base, target] : [base],
                  keywords(shape)
                );
              }
              await answer(a, target, {
                calculateTotal: true,
                collapseThreads,
                limit: 5,
                position,
                sort: [sort],
              });
            } finally {
              a.db.close();
            }
          }
        ),
        { numRuns: 10, seed: SEED }
      );
    }
  );

  it("resolves creation ids and treats nonexistent or malformed ids alike", async () => {
    const response = await request(
      s.a,
      [
        ["Email/query", { accountId: s.a.id, filter: direct("#focus") }, "d"],
        ["Email/query", { accountId: s.a.id, filter: compound("#focus") }, "c"],
      ],
      { createdIds: { focus: s.focus } }
    );
    expect(response.methodResponses[0]?.slice(0, 2)).toEqual(
      response.methodResponses[1]?.slice(0, 2)
    );
    for (const mailboxId of ["999999", "not-an-id", "", "#missing"]) {
      await answer(s.a, mailboxId, { calculateTotal: true });
    }
  });

  it("keeps queryChanges identical after delivery, moves, a keyword change and deletion", async () => {
    const args = {
      collapseThreads: true,
      sort: [
        { property: "subject" },
        { isAscending: false, property: "receivedAt" },
      ],
    };
    const before = await ok(s.a, "Email/query", {
      ...args,
      filter: direct(s.focus),
    });
    const target = before.ids as string[];
    const outside = s.ids.find((id) => !target.includes(id));
    expect(target.length).toBeGreaterThanOrEqual(3);
    expect(outside).toBeDefined();

    s.a.deliver({ subject: "new" }, [s.focus]);
    s.a.store
      .updateEmail(outside ?? "", { mailboxIds: [s.focus] }, "jmap")
      .unwrap();
    s.a.store
      .updateEmail(target[0] ?? "", { mailboxIds: [s.archive] }, "jmap")
      .unwrap();
    s.a.store
      .updateEmail(target[1] ?? "", { addKeywords: ["parity-change"] }, "jmap")
      .unwrap();
    s.a.store.destroyEmail(target[2] ?? "").unwrap();

    const changes = (filter: Filter) =>
      call(s.a, "Email/queryChanges", {
        ...args,
        calculateTotal: true,
        filter,
        sinceQueryState: before.queryState,
      });
    expect(await changes(direct(s.focus))).toEqual(
      await changes(compound(s.focus))
    );
  });
});

/** The query's answer, with its statements and the rows stepped from cursors. */
const traced = async (a: Account, args: Record<string, unknown>) => {
  const { db } = a.binding;
  const seen = { statements: [] as string[], stepped: 0 };
  a.binding.db = {
    ...db,
    exec: <T>(sql: string, ...params: SqlValue[]): T[] => {
      seen.statements.push(sql);
      return db.exec<T>(sql, ...params);
    },
    *iterateRaw<T extends SqlValue[]>(
      sql: string,
      ...params: SqlValue[]
    ): Generator<T> {
      seen.statements.push(sql);
      for (const row of db.iterateRaw<T>(sql, ...params)) {
        seen.stepped += 1;
        yield row;
      }
    },
  };
  try {
    return { result: await ok(a, "Email/query", args), seen };
  } finally {
    a.binding.db = db;
  }
};
const counted = (statements: readonly string[]) =>
  statements.some((q) => q.includes("count("));

describe("Email/query a lone Mailbox's total", () => {
  it("takes totalEmails and totalThreads from the counters, and counts once another condition joins", async () => {
    const s = seed();
    const box = s.a.store.listMailboxes().find((m) => m.id === s.focus);
    expect(box?.totalEmails).toBeGreaterThan(5);
    const flat = await traced(s.a, {
      calculateTotal: true,
      filter: direct(s.focus),
      limit: 2,
    });
    expect(flat.result.total).toBe(box?.totalEmails);
    expect(counted(flat.seen.statements)).toBe(false);

    const collapsed = await traced(s.a, {
      calculateTotal: true,
      collapseThreads: true,
      filter: direct(s.focus),
      limit: 1,
    });
    expect(collapsed.result.total).toBe(box?.totalThreads);
    // The pass stops at the page instead of stepping every candidate for the total.
    expect(collapsed.seen.stepped).toBeLessThan(box?.totalEmails ?? 0);

    const narrowed = await traced(s.a, {
      calculateTotal: true,
      filter: {
        conditions: [{ inMailbox: s.focus }, { notKeyword: "$seen" }],
        operator: "AND",
      },
      limit: 2,
    });
    expect(counted(narrowed.seen.statements)).toBe(true);
    expect(narrowed.result.total).toBeLessThan(box?.totalEmails ?? 0);
  });

  it.each([false, true])(
    "answers a page past the total at the total, collapse=%s",
    async (collapseThreads) => {
      const s = seed();
      const page = await ok(s.a, "Email/query", {
        calculateTotal: true,
        collapseThreads,
        filter: direct(s.focus),
        position: 10_000,
      });
      expect(page.ids).toEqual([]);
      expect(page.position).toBe(page.total);
      await answer(s.a, s.focus, {
        calculateTotal: true,
        collapseThreads,
        position: 10_000,
      });
    }
  );
});
