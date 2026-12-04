// An EmailPushConfig's filter over just-delivered Emails (draft-ietf-jmap-emailpush-03 §4): the
// conditions Email/query takes, a header condition and the viewer's own `$seen` included.
import { scanPages, searchBudget } from "@cubby/store";
import type { Db, Subscriber } from "@cubby/store";
import { describe, expect, it } from "vitest";

import { emailPushMatches } from "../src/index";
import { account, ok } from "./harness";

/** One filter decided with a budget of its own. */
const pushMatches = (
  db: Db,
  subscriber: Subscriber,
  ids: readonly string[],
  filter: unknown
) => emailPushMatches(db, subscriber, ids, filter, searchBudget());

describe("emailPushMatches", () => {
  it("decides the filters of one request out of one budget of index pages", () => {
    const a = account("p3");
    const id = a.deliver({ ftsText: "invoice" });
    // "common" twenty times in each of 25,000 indexed rows: about 200 pages a time it is written,
    // so a phrase of it 25 times takes a little more than half the budget.
    a.db.transaction(() => {
      for (let row = 1; row <= 25_000; row += 1) {
        a.db.run(
          "INSERT INTO fts (rowid, body) VALUES (?, ?)",
          100_000 + row,
          "common ".repeat(20)
        );
      }
    });
    a.db.run("INSERT INTO fts (fts) VALUES ('optimize')");
    const filter = { text: `"${"common ".repeat(25).trim()}"` };
    const budget = searchBudget();
    expect(emailPushMatches(a.db, null, [id], filter, budget)).toEqual([]);
    expect(emailPushMatches(a.db, null, [id], filter, budget)).toBeNull();
    expect(pushMatches(a.db, null, [id], filter)).toEqual([]);
  });

  it("charges each header condition's blocks to the same budget", () => {
    const a = account("p4");
    const ids = [
      a.deliver({ headerBlock: `X-Pad: ${"p".repeat(20_000)}\r\n` }),
    ];
    const filter = { header: ["X-Pad"] };
    const budget = { pages: scanPages(1, 0, 10_000) };
    expect(emailPushMatches(a.db, null, ids, filter, budget)).toBeNull();
    expect(budget.pages).toBeLessThan(0);
    expect(pushMatches(a.db, null, ids, filter)).toEqual(ids);
  });

  it("decides the filter over the given Emails only, as the viewer sees them", async () => {
    const a = account("p1");
    const inbox = a.role("inbox");
    const junk = a.role("junk");
    const older = a.deliver({ subject: "older" });
    const filed = a.deliver({ subject: "filed" });
    const spam = a.deliver({ subject: "spam" }, [junk], ["$junk"]);
    const header = await a.deliverRaw(
      "From: a@example.net\r\nTo: me@example.org\r\nSubject: tagged\r\nX-Priority: 1\r\n\r\nhi\r\n"
    );
    await ok(a, "Email/set", {
      update: { [filed]: { "keywords/$seen": true } },
    });
    const delivered = [header, spam, filed];

    // Bulwark's default filter: not Junk.
    expect(
      pushMatches(a.db, null, delivered, {
        conditions: [{ notKeyword: "$junk" }, { inMailboxOtherThan: [junk] }],
        operator: "AND",
      })
    ).toEqual([filed, header]);
    expect(pushMatches(a.db, null, delivered, { inMailbox: inbox })).toEqual([
      filed,
      header,
    ]);
    expect(
      pushMatches(a.db, null, delivered, { header: ["X-Priority", "1"] })
    ).toEqual([header]);
    // The owner read `filed`, which another User sees too; their own `$seen` on `header` is theirs.
    await ok(
      { ...a, binding: { ...a.binding, role: "member", subscriber: "user-b" } },
      "Email/set",
      { update: { [header]: { "keywords/$seen": true } } }
    );
    expect(pushMatches(a.db, null, delivered, { notKeyword: "$seen" })).toEqual(
      [spam, header]
    );
    expect(
      pushMatches(a.db, "user-b", delivered, { notKeyword: "$seen" })
    ).toEqual([spam]);
    expect(pushMatches(a.db, null, delivered, null)).toEqual(
      delivered.toSorted((x, y) => Number(x) - Number(y))
    );
    expect(pushMatches(a.db, null, [older], { madeUp: 1 })).toBeNull();
    // A filter stored before the text cap it now passes cannot be decided either.
    expect(
      pushMatches(a.db, null, [older], { text: "in ".repeat(65) })
    ).toBeNull();
  });

  it("decides nothing when the filter alone binds more values than a statement takes", () => {
    const a = account("p2");
    const id = a.deliver({ subject: "one" });
    const many = Array.from({ length: 100 }, (_, i) => String(i + 1));
    expect(
      pushMatches(a.db, null, [id], { inMailboxOtherThan: many })
    ).toBeNull();
    expect(
      pushMatches(a.db, null, [id], { inMailboxOtherThan: many.slice(1) })
    ).toEqual([id]);
  });
});
