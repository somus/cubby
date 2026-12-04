// Email/queryChanges against random mutation sequences, checked against a full re-query.
/* oxlint-disable no-await-in-loop -- each run mutates the store between queries, so the steps are sequential */
import { CannotCalculateChanges, Result } from "@cubby/result";
import { migrate } from "@cubby/store";
import * as fc from "fast-check";
import { describe, expect, it, vi } from "vitest";

import { account, call, ok, query, T0 } from "./harness";
import type { Account } from "./harness";

/** Park-Miller minimal standard PRNG, seeded so failures replay. */
const MODULUS = 2_147_483_647;
const prng = (seed: number) => {
  let t = seed % MODULUS || 1;
  return () => {
    t = (t * 48_271) % MODULUS;
    return t / MODULUS;
  };
};

const QUERIES: Record<string, unknown>[] = [
  {},
  { collapseThreads: true },
  { filter: { inMailbox: "INBOX" } },
  { sort: [{ isAscending: true, property: "receivedAt" }] },
  {
    collapseThreads: true,
    filter: { inMailbox: "INBOX" },
    sort: [{ isAscending: true, property: "receivedAt" }],
  },
  { filter: { notKeyword: "$seen" }, sort: [{ property: "size" }] },
  {
    collapseThreads: true,
    filter: { inMailbox: "INBOX" },
    sort: [{ property: "receivedAt" }],
  },
  { filter: { allInThreadHaveKeyword: "$flagged" } },
  {
    sort: [
      {
        isAscending: false,
        keyword: "$seen",
        property: "someInThreadHaveKeyword",
      },
      { property: "subject" },
    ],
  },
  {
    collapseThreads: true,
    filter: { conditions: [{ header: ["X-Tag", "a"] }], operator: "NOT" },
  },
  { filter: { text: "alpha" }, sort: [{ property: "from" }] },
];

/** Applies a queryChanges result to the old ids, as a client does (RFC 8620 §5.6). */
const apply = (
  old: string[],
  removed: string[],
  added: { id: string; index: number }[]
) => {
  const gone = new Set(removed);
  const next = old.filter((id) => !gone.has(id));
  for (const { id, index } of added.toSorted((x, y) => x.index - y.index)) {
    next.splice(index, 0, id);
  }
  return next;
};

const mutate = (a: Account, random: () => number, step: number) => {
  const ids = a.store.listEmailIds();
  const pick = () => ids[Math.floor(random() * ids.length)];
  const boxes = [a.role("inbox"), a.role("archive"), a.role("trash")];
  const roll = random();
  if (ids.length < 3 || roll < 0.35) {
    const parent = random() < 0.5 ? pick() : undefined;
    a.deliver(
      {
        from: [
          { email: `u${Math.floor(random() * 5)}@example.com`, name: null },
        ],
        ftsText: random() < 0.5 ? "alpha bravo" : "charlie",
        headerBlock: `X-Tag: ${random() < 0.5 ? "a" : "b"}\r\n`,
        inReplyTo: parent ? [`m${parent}@x`] : [],
        messageId: [`m${step}@x`],
        receivedAt: new Date(
          T0 + Math.floor(random() * 1000) * 60_000
        ).toISOString(),
        size: Math.floor(random() * 5000),
        subject: parent ? "thread" : `s${Math.floor(random() * 4)}`,
      },
      [boxes[Math.floor(random() * 2)] ?? a.role("inbox")]
    );
    return;
  }
  const id = pick() ?? "";
  if (roll < 0.65) {
    const keyword = random() < 0.5 ? "$seen" : "$flagged";
    a.store
      .updateEmail(
        id,
        random() < 0.5
          ? { addKeywords: [keyword] }
          : { removeKeywords: [keyword] },
        "jmap"
      )
      .unwrap();
  } else if (roll < 0.85) {
    a.store
      .updateEmail(
        id,
        {
          mailboxIds: [
            boxes[Math.floor(random() * boxes.length)] ?? a.role("inbox"),
          ],
        },
        "jmap"
      )
      .unwrap();
  } else {
    a.store.destroyEmail(id).unwrap();
  }
};

describe("Email/queryChanges", () => {
  it("matches a full re-query after random mutation sequences", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.integer({ max: MODULUS - 1, min: 1 }),
        fc.integer({ max: 8, min: 0 }),
        fc.boolean(),
        async (seed, steps, calculateTotal) => {
          const random = prng(seed);
          const a = account();
          for (let i = 0; i < 6; i += 1) {
            mutate(a, random, i);
          }
          const queries = QUERIES.map(
            (q) =>
              JSON.parse(
                JSON.stringify(q).replaceAll(
                  '"INBOX"',
                  JSON.stringify(a.role("inbox"))
                )
              ) as Record<string, unknown>
          );
          const before = await Promise.all(
            queries.map((q) => ok(a, "Email/query", { ...q, limit: 500 }))
          );
          for (let i = 0; i < steps; i += 1) {
            mutate(a, random, 100 + i);
          }
          for (const [i, q] of queries.entries()) {
            const old = before[i] as { ids: string[]; queryState: string };
            const changes = await ok(a, "Email/queryChanges", {
              ...q,
              calculateTotal,
              sinceQueryState: old.queryState,
              upToId: old.ids[0] ?? "missing",
            });
            const now = await query(a, { ...q, limit: 500 });
            const replayed = apply(
              old.ids,
              changes.removed as string[],
              changes.added as { id: string; index: number }[]
            );
            expect(
              replayed,
              `seed ${seed}, query ${JSON.stringify(q)}`
            ).toEqual(now);
            if (calculateTotal) {
              expect(changes.total).toBe(now.length);
            } else {
              expect(changes).not.toHaveProperty("total");
            }
          }
          a.db.close();
        }
      ),
      { numRuns: Number(process.env.QC_RUNS ?? 50), seed: 20_261_015 }
    );
  });

  it("follows store migration v8 from a queryState taken before it", async () => {
    // A v7 store kept every Email outside Trash and Junk in the All Mail Mailbox (ADR 0011).
    const a = account("a1", "admin", { schemaVersion: 7 });
    const work = a.store.createMailbox("Work").unwrap();
    const ids = [
      a.deliver({ messageId: ["p@x"] }, [work]),
      a.deliver({ inReplyTo: ["p@x"], messageId: ["r@x"] }, [work]),
      a.deliver({}, [a.role("inbox")]),
      a.deliver({}, [a.role("archive")]),
      a.deliver({}, [a.role("trash")]),
    ];
    const counter = () =>
      Number(
        a.db.exec<{ value: number }>(
          "SELECT value FROM meta WHERE key = 'change_counter'"
        )[0]?.value
      );
    const changeId = counter() + 1;
    const [inserted] = a.db.exec<{ id: number }>(
      `INSERT INTO mailboxes (name, role, sortOrder, isSubscribed, uidValidity, uidNext, createdChange, updatedChange)
       VALUES ('All Mail', 'all', 7, 1, 1, 5, ?, ?) RETURNING id`,
      changeId,
      changeId
    );
    const all = inserted?.id ?? 0;
    for (const [index, id] of ids.slice(0, 4).entries()) {
      a.db.run(
        "INSERT INTO memberships (emailId, mailboxId, uid, deleted, addedChange) VALUES (?, ?, ?, 0, ?)",
        Number(id),
        all,
        index + 1,
        changeId
      );
    }
    // The first two Emails left Work and stayed in All alone, as archiving did in v7.
    a.db.run(
      "INSERT INTO tombstones (mailboxId, uid, emailId, changeId) SELECT mailboxId, uid, emailId, ? FROM memberships WHERE mailboxId = ?",
      changeId,
      Number(work)
    );
    a.db.run("DELETE FROM memberships WHERE mailboxId = ?", Number(work));
    // The counters a v7 store kept for these Memberships (store invariant 5).
    a.db.run(
      `UPDATE mailboxes SET
         totalEmails = (SELECT count(*) FROM memberships m WHERE m.mailboxId = mailboxes.id),
         totalThreads = (SELECT count(DISTINCT e.threadId) FROM memberships m JOIN emails e ON e.id = m.emailId
           WHERE m.mailboxId = mailboxes.id)`
    );
    a.db.run(
      "INSERT INTO changes (changeId, type, objectId, op, at) VALUES (?, 'Mailbox', ?, 'created', ?), (?, 'Email', ?, 'updated', ?), (?, 'Email', ?, 'updated', ?)",
      changeId,
      String(all),
      T0,
      changeId,
      ids[0] ?? "",
      T0,
      changeId,
      ids[1] ?? "",
      T0
    );
    a.db.run(
      "UPDATE meta SET value = ? WHERE key IN ('change_counter', 'state_Email', 'state_Mailbox')",
      changeId
    );
    const queries = [
      {},
      { collapseThreads: true },
      { filter: { inMailbox: a.role("archive") } },
      { collapseThreads: true, filter: { inMailbox: a.role("archive") } },
      { filter: { inMailbox: String(all) } },
      { filter: { inMailboxOtherThan: [a.role("trash")] } },
    ];
    const before = await Promise.all(
      queries.map((q) => ok(a, "Email/query", q))
    );
    expect((before[4] as { ids: string[] }).ids).toHaveLength(4);
    migrate(a.db);
    for (const [i, q] of queries.entries()) {
      const old = before[i] as { ids: string[]; queryState: string };
      const changes = await ok(a, "Email/queryChanges", {
        ...q,
        calculateTotal: true,
        sinceQueryState: old.queryState,
      });
      const now = await query(a, q);
      expect(
        apply(
          old.ids,
          changes.removed as string[],
          changes.added as { id: string; index: number }[]
        ),
        JSON.stringify(q)
      ).toEqual(now);
      expect(changes.total).toBe(now.length);
    }
    expect(await query(a, queries[2] ?? {})).toHaveLength(3);
    expect(await query(a, queries[4] ?? {})).toEqual([]);
  });

  it("propagates a Thread history error instead of skipping the widening", async () => {
    const a = account();
    a.deliver();
    const { queryState } = await ok(a, "Email/query", {
      collapseThreads: true,
    });
    a.deliver();
    const real = a.store.changesSince.bind(a.store);
    vi.spyOn(a.store, "changesSince").mockImplementation((type, since, max) =>
      type === "Thread"
        ? Result.err(new CannotCalculateChanges({ description: "pruned" }))
        : real(type, since, max)
    );
    const [name, error] = await call(a, "Email/queryChanges", {
      collapseThreads: true,
      sinceQueryState: queryState,
    });
    expect([name, error.type]).toEqual(["error", "cannotCalculateChanges"]);
    // Without a Thread-dependent query, Thread history is not consulted.
    const plain = await ok(a, "Email/queryChanges", {
      sinceQueryState: queryState,
    });
    expect(plain.added).toHaveLength(1);
  });

  it("returns an empty change for the current state and errors for unknown states", async () => {
    const a = account();
    a.deliver();
    const { queryState } = await ok(a, "Email/query", {});
    expect(
      await ok(a, "Email/queryChanges", { sinceQueryState: queryState })
    ).toMatchObject({
      added: [],
      newQueryState: queryState,
      removed: [],
    });
    const [, error] = await call(a, "Email/queryChanges", {
      sinceQueryState: "7.1",
    });
    expect(error.type).toBe("cannotCalculateChanges");
    a.deliver();
    a.deliver();
    const [, tooMany] = await call(a, "Email/queryChanges", {
      maxChanges: 1,
      sinceQueryState: queryState,
    });
    expect(tooMany.type).toBe("tooManyChanges");
  });
});
