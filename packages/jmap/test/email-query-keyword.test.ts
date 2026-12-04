// Email/query with a top-level Keyword, as Bulwark counts its labels: each answer equals a model of
// the Account, whatever plan the store takes, and a counted result runs no statement it can skip.
/* oxlint-disable no-await-in-loop -- each case reads the answer of the one before */
import type { SqlValue } from "@cubby/store";
import { describe, expect, it } from "vitest";

import { account, MINUTE, ok, T0 } from "./harness";
import type { Account } from "./harness";

interface Modelled {
  id: string;
  receivedAt: number;
  mailboxIds: string[];
  keywords: string[];
}

/**
 * `n` Emails over shuffled dates with ties: every tenth only in Trash and every tenth from the
 * fifth only in Junk, a third in the Inbox and the Archive, the rest in the Inbox; `$seen` on the
 * odd ones, and each `labels` Keyword on the Emails its test picks.
 */
const seed = (n: number, labels: Record<string, (i: number) => boolean>) => {
  const a = account();
  const trash = a.role("trash");
  const junk = a.role("junk");
  const emails: Modelled[] = [];
  for (let i = 0; i < n; i += 1) {
    let mailboxIds = [a.role("inbox")];
    if (i % 10 === 0) {
      mailboxIds = [trash];
    } else if (i % 10 === 5) {
      mailboxIds = [junk];
    } else if (i % 3 === 0) {
      mailboxIds = [a.role("inbox"), a.role("archive")];
    }
    const keywords = [
      ...(i % 2 === 1 ? ["$seen"] : []),
      ...Object.entries(labels)
        .filter(([, has]) => has(i))
        .map(([label]) => label),
    ];
    const receivedAt = T0 + ((i * 7) % Math.max(1, Math.floor(n / 2))) * MINUTE;
    const id = a.deliver(
      { receivedAt: new Date(receivedAt).toISOString() },
      mailboxIds,
      keywords
    );
    emails.push({ id, keywords, mailboxIds, receivedAt });
  }
  return { a, emails, junk, trash };
};

type Seeded = ReturnType<typeof seed>;

/** Bulwark's two label filters, total and unread, outside Trash and Junk. */
const filters = (s: Seeded, keyword: string) => {
  const other = { inMailboxOtherThan: [s.trash, s.junk] };
  return {
    total: { conditions: [{ hasKeyword: keyword }, other], operator: "AND" },
    unread: {
      conditions: [{ hasKeyword: keyword }, { notKeyword: "$seen" }, other],
      operator: "AND",
    },
  };
};

/** The model's answer to a filter, newest first, ties by id. */
const expected = (s: Seeded, keyword: string, unread: boolean): string[] =>
  s.emails
    .filter(
      (e) =>
        e.keywords.includes(keyword) &&
        (!unread || !e.keywords.includes("$seen")) &&
        e.mailboxIds.some((m) => m !== s.trash && m !== s.junk)
    )
    .toSorted(
      (x, y) => y.receivedAt - x.receivedAt || Number(y.id) - Number(x.id)
    )
    .map((e) => e.id);

/** The query's answer and every statement it ran. */
const traced = async (a: Account, args: Record<string, unknown>) => {
  const { db } = a.binding;
  const statements: string[] = [];
  a.binding.db = {
    ...db,
    exec: <T>(sql: string, ...params: SqlValue[]): T[] => {
      statements.push(sql);
      return db.exec<T>(sql, ...params);
    },
    iterate: <T>(sql: string, ...params: SqlValue[]): Iterable<T> => {
      statements.push(sql);
      return db.iterate<T>(sql, ...params);
    },
  };
  try {
    return { result: await ok(a, "Email/query", args), statements };
  } finally {
    a.binding.db = db;
  }
};

const paged = (sql: string) => sql.includes("LIMIT ? OFFSET ?");

/** Every page of every filter shape, with and without a total, against the model. */
/** Every page the model checks of a result of `size`: each limit, from each edge, with and without a total. */
const pages = (size: number) =>
  [1, 3, 50].flatMap((limit) =>
    [0, 1, size - 1, size, size + 3]
      .filter((position) => position >= 0)
      .flatMap((position) =>
        [true, false].map((calculateTotal) => ({
          calculateTotal,
          limit,
          position,
        }))
      )
  );

/** Every page of every filter shape, and pages from anchors, against the model. */
const matchesModel = async (s: Seeded, keyword: string) => {
  for (const [shape, filter] of Object.entries(filters(s, keyword))) {
    const all = expected(s, keyword, shape === "unread");
    for (const { calculateTotal, limit, position } of pages(all.length)) {
      const { result } = await traced(s.a, {
        calculateTotal,
        filter,
        limit,
        position,
      });
      expect(result.ids, `${keyword} ${shape} ${position}+${limit}`).toEqual(
        all.slice(position, position + limit)
      );
      expect(result.position).toBe(Math.min(position, all.length));
      expect(result.total).toBe(calculateTotal ? all.length : undefined);
    }
    for (const id of all.slice(0, 3)) {
      const { result } = await traced(s.a, { anchor: id, filter, limit: 2 });
      const at = all.indexOf(id);
      expect(result.ids).toEqual(all.slice(at, at + 2));
    }
  }
};

describe("Email/query a top-level Keyword", () => {
  const labels = {
    "$label:all": () => true,
    "$label:none": () => false,
    "$label:some": (i: number) => i % 4 === 1,
    "$label:trashed": (i: number) => i % 5 === 0,
  };

  it.each(Object.keys(labels))(
    "answers %s as the model does",
    async (keyword) => {
      await matchesModel(seed(40, labels), keyword);
    }
  );

  it("pages nothing once the total says the page is empty", async () => {
    const s = seed(40, labels);
    for (const keyword of ["$label:none", "$label:trashed"]) {
      const { result, statements } = await traced(s.a, {
        calculateTotal: true,
        filter: filters(s, keyword).total,
        limit: 1,
      });
      expect(result.total).toBe(0);
      expect(statements.filter(paged)).toEqual([]);
    }
    const some = expected(s, "$label:some", false);
    const past = await traced(s.a, {
      calculateTotal: true,
      filter: filters(s, "$label:some").total,
      position: some.length,
    });
    expect(past.result.ids).toEqual([]);
    expect(past.statements.filter(paged)).toEqual([]);
  });
});

const seededFrom = (sql: string) => sql.includes("FROM keywords k CROSS JOIN");

describe("Email/query seeds a top-level Keyword's candidates", () => {
  // 40 Emails: the next Email id is 41, and a third of it 13, the most a seeded Keyword holds less of.
  const CAP = Math.floor(41 / 3);

  it.each([
    [CAP - 1, true],
    [CAP, false],
    [CAP + 1, false],
    [40, false],
  ])("for a Keyword on %i of 40 Emails, seeded: %s", async (holders, seeds) => {
    const s = seed(40, { "$label:k": (i) => i < holders });
    await matchesModel(s, "$label:k");
    // Sorted by size, a page never walks: it reads the seed's set or the plan's own.
    for (const filter of Object.values(filters(s, "$label:k"))) {
      const { statements } = await traced(s.a, {
        filter,
        limit: 1,
        sort: [{ property: "size" }],
      });
      const page = statements.find(paged);
      expect(page === undefined ? null : seededFrom(page)).toBe(seeds);
    }
  });

  it("walks receivedAt for the page of a common seeded Keyword, and sorts a rare one", async () => {
    // 600 Emails: a page of 1 walks from ceil(sqrt(200)) = 15 matches.
    const s = seed(600, {
      "$label:common": (i) => i % 4 === 1,
      "$label:rare": (i) => i % 100 === 1,
    });
    for (const [keyword, walks] of [
      ["$label:common", true],
      ["$label:rare", false],
    ] as const) {
      const { result, statements } = await traced(s.a, {
        calculateTotal: true,
        filter: filters(s, keyword).total,
        limit: 1,
      });
      expect(result.ids).toEqual(expected(s, keyword, false).slice(0, 1));
      const page = statements.find(paged);
      expect(page === undefined ? null : seededFrom(page)).toBe(!walks);
    }
  });

  it("keeps a viewer's own $seen out of the seed", async () => {
    const s = seed(40, {});
    s.a.binding.subscriber = "someone";
    const { result, statements } = await traced(s.a, {
      calculateTotal: true,
      filter: { hasKeyword: "$seen" },
    });
    expect(result.total).toBe(20);
    expect(statements.some(seededFrom)).toBe(false);
  });
});
