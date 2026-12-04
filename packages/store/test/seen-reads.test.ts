// Per-User `$seen` reads (ADR 0024): an Email, the Mailbox counters, a query and the states as the
// viewer has them, for the owner, a User without rows and a User with rows.
import { describe, expect, test } from "vitest";

import { EVERY_USER } from "../src/core/change-tracking";
import {
  emailQueryIds,
  planEmailQuery,
  usesSeen,
} from "../src/mail/email-query";
import type { EmailQuery, EmailSearchFilter } from "../src/mail/email-query";
import { keywordsOf } from "../src/mail/seen";
import { position, setup } from "./helpers";
import type { Setup } from "./helpers";

/** Matches the header `X-Tag: a` alone, so a filter with it runs as a header scan. */
const matchHeader = (block: string, name: string) =>
  name.toLowerCase() === "x-tag" && block.includes("X-Tag: a");

/**
 * An Inbox Thread of three, where the owner read the first; User "a" read the first two and keeps
 * the third, which the owner read as well, unread. A second Thread of one is unread for both.
 */
const seed = (s: Setup) => {
  const inbox = s.role("inbox");
  const first = s.deliver({
    headerBlock: "X-Tag: a\r\n",
    messageId: ["t1@x"],
    subject: "Topic",
  });
  const second = s.deliver({
    inReplyTo: ["t1@x"],
    messageId: ["t2@x"],
    subject: "Re: Topic",
  });
  const third = s.deliver({
    headerBlock: "X-Tag: a\r\n",
    inReplyTo: ["t2@x"],
    messageId: ["t3@x"],
    subject: "Re: Topic",
  });
  const alone = s.deliver({ messageId: ["o@x"], subject: "Other" });
  for (const [id, add, remove, viewer] of [
    [first, ["$seen"], [], null],
    [third, ["$seen"], [], null],
    [first, ["$seen"], [], "a"],
    [second, ["$seen"], [], "a"],
    [third, [], ["$seen"], "a"],
  ] as const) {
    s.store.setKeywords(id, add, remove, "jmap", viewer);
    s.sound();
  }
  return { alone, first, inbox, second, third };
};

const run = (s: Setup, viewer: string | null, query: Partial<EmailQuery>) =>
  [
    ...emailQueryIds(
      s.db,
      planEmailQuery(
        s.db,
        {
          collapseThreads: false,
          filter: null,
          sort: [{ ascending: true, property: "receivedAt" }],
          viewer,
          ...query,
        },
        { matchHeader }
      ).unwrap()
    ),
  ].toSorted();

describe("own $seen reads", () => {
  test("getEmail and listMailboxes give the viewer's $seen, MODSEQ and counters", () => {
    const s = setup();
    const { first, third, inbox } = seed(s);
    const keywords = (viewer: string | null, id: string) =>
      s.store.getEmail(id, viewer)?.keywords;
    expect(keywords(null, third)).toEqual(["$seen"]);
    expect(keywords("a", third)).toEqual([]);
    expect(keywords("b", third)).toEqual(["$seen"]);
    expect(keywords("a", first)).toEqual(["$seen"]);
    const owner = s.store.getEmail(third)?.modseq ?? 0;
    expect(s.store.getEmail(third, "b")?.modseq).toBe(owner);
    expect(s.store.getEmail(third, "a")?.modseq).toBe(s.counter());
    const counts = (viewer: string | null) => {
      const found = s.store.listMailboxes(viewer).find((m) => m.id === inbox);
      return [found?.unreadEmails, found?.unreadThreads];
    };
    // The owner: the second and the lone one; "a": the third and the lone one.
    expect(counts(null)).toEqual([2, 2]);
    expect(counts("a")).toEqual([2, 2]);
    expect(counts("b")).toEqual([2, 2]);
    s.store.setKeywords(third, ["$seen"], [], "jmap", "a");
    expect(counts("a")).toEqual([1, 1]);
    expect(counts(null)).toEqual([2, 2]);
  });

  test("keywordsOf reads a batch of Emails as the viewer has them", () => {
    const s = setup();
    const { first, second, third } = seed(s);
    s.store.setKeywords(second, ["$flagged"], [], "jmap");
    const ids = [first, second, third].map(Number);
    const listed = (viewer: string | null) =>
      keywordsOf(s.db, ids, viewer)
        .map((k) => `${k.emailId}:${k.keyword}`)
        .toSorted();
    expect(listed(null)).toEqual(
      [`${first}:$seen`, `${second}:$flagged`, `${third}:$seen`].toSorted()
    );
    expect(listed("a")).toEqual(
      [`${first}:$seen`, `${second}:$flagged`, `${second}:$seen`].toSorted()
    );
  });

  test("only a query that names $seen needs the viewer's id", () => {
    const sort = [{ ascending: true, property: "receivedAt" as const }];
    expect(usesSeen({ filter: null, sort })).toBe(false);
    expect(usesSeen({ filter: { hasKeyword: "$flagged" }, sort })).toBe(false);
    expect(
      usesSeen({
        filter: { conditions: [{ notKeyword: "$Seen" }], operator: "NOT" },
        sort,
      })
    ).toBe(true);
    expect(
      usesSeen({
        filter: null,
        sort: [{ ascending: true, keyword: "$seen", property: "hasKeyword" }],
      })
    ).toBe(true);
  });

  test("filters, Thread conditions, sorts and the header scan read the viewer's $seen", () => {
    const s = setup();
    const { alone, first, second, third } = seed(s);
    const filters: [EmailSearchFilter, string[], string[]][] = [
      // [filter, as the owner and "b" see it, as "a" sees it]
      [{ hasKeyword: "$seen" }, [first, third], [first, second]],
      [{ notKeyword: "$SEEN" }, [alone, second], [alone, third]],
      [{ allInThreadHaveKeyword: "$seen" }, [], []],
      [
        { someInThreadHaveKeyword: "$seen" },
        [first, second, third],
        [first, second, third],
      ],
      [{ noneInThreadHaveKeyword: "$seen" }, [alone], [alone]],
      [
        {
          conditions: [{ header: ["X-Tag"] }, { notKeyword: "$seen" }],
          operator: "AND",
        },
        [],
        [third],
      ],
      [{ hasKeyword: "$flagged" }, [], []],
    ];
    for (const [filter, shared, own] of filters) {
      expect(run(s, null, { filter })).toEqual(shared.toSorted());
      expect(run(s, "b", { filter })).toEqual(shared.toSorted());
      expect(run(s, "a", { filter })).toEqual(own.toSorted());
    }
    // "a" reads the third: the Thread is now all read for them alone.
    s.store.setKeywords(third, ["$seen"], [], "jmap", "a");
    expect(
      run(s, "a", { filter: { allInThreadHaveKeyword: "$seen" } })
    ).toEqual([first, second, third].toSorted());
    expect(
      run(s, null, { filter: { allInThreadHaveKeyword: "$seen" } })
    ).toEqual([]);
    const bySeen = (viewer: string | null) => [
      ...emailQueryIds(
        s.db,
        planEmailQuery(
          s.db,
          {
            collapseThreads: false,
            filter: null,
            sort: [
              { ascending: false, keyword: "$seen", property: "hasKeyword" },
            ],
            viewer,
          },
          { matchHeader }
        ).unwrap()
      ),
    ];
    // Read first; ties go by id in the first key's direction.
    expect(bySeen(null)).toEqual([third, first, alone, second]);
    expect(bySeen("a")).toEqual([third, second, first, alone]);
  });

  test("one User's own change moves only their Email and Mailbox states; a floor refuses the states before it", () => {
    const s = setup();
    const id = s.deliver();
    const shared = (type: string) =>
      s.store.changePosition(type, EVERY_USER).unwrap().changeId;
    const own = (type: string, viewer: string | null) =>
      s.store.changePosition(type, viewer).unwrap().changeId;
    const before = shared("Email");
    s.store.setKeywords(id, ["$seen"], [], "jmap", "a");
    const at = s.counter();
    expect(shared("Email")).toBe(before);
    expect(own("Email", null)).toBe(before);
    expect(own("Email", "b")).toBe(before);
    expect(own("Email", "a")).toBe(at);
    expect(own("Mailbox", "a")).toBe(at);
    expect(s.store.changePositions("a").Email?.changeId).toBe(at);
    expect(s.store.changePositions("b").Email?.changeId).toBe(before);
    expect(s.store.changePositions().Email?.changeId).toBe(before);
    const since = (viewer: string | null, changeId: number) =>
      s.store.changesSince("Email", position(changeId), 10, viewer);
    expect(since("a", before).unwrap()).toMatchObject({
      next: position(at),
      updated: [id],
    });
    expect(since("b", before).unwrap()).toMatchObject({
      next: position(before),
      updated: [],
    });
    // A floor at `at`, as forgetting "a" sets it: their states before it are not answered.
    s.db.run(
      "UPDATE email_states SET floorChange = ? WHERE subscriber = 'a'",
      at
    );
    expect(since("a", before).isErr()).toBe(true);
    expect(since("a", at).isOk()).toBe(true);
    expect(since("b", before).isOk()).toBe(true);
    expect(s.store.getEmail(id, "a")?.modseq).toBe(at);
  });
});
