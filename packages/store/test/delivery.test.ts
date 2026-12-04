import { describe, expect, test } from "vitest";

import { sortKey } from "../src/core/subject";
import { address, record } from "./fixtures";
import { DAY, setup } from "./helpers";

const recordFor = (blobHash: string, envelopeTo: string, size = 1000) =>
  record({ blobHash, envelopeTo, size });

/** A receivedAt `seconds` after the start of 2026-09-30. */
const secondsIn = (seconds: number) =>
  new Date(Date.parse("2026-09-30T00:00:00Z") + seconds * 1000).toISOString();

describe("dedup by blob hash", () => {
  test("a hash held by a live Email appends the recipient and creates nothing", () => {
    const { store, role, deliver, counter, db, sound } = setup();
    const id = deliver({ blobHash: "same", envelopeTo: "a@example.org" });
    const at = counter();
    const again = store.deliver(recordFor("same", "b+tag@example.org"), {
      keywords: [],
      mailboxIds: [role("inbox")],
    });
    expect(again.isOk() && again.value).toMatchObject({
      blobWasNew: false,
      created: false,
      emailId: id,
    });
    sound();
    expect(counter()).toBe(at);
    expect(store.getEmail(id)?.recipients).toEqual([
      "a@example.org",
      "b+tag@example.org",
    ]);
    // A retry of the same envelope is idempotent.
    store.deliver(recordFor("same", "b+tag@example.org"), {
      keywords: [],
      mailboxIds: [role("inbox")],
    });
    expect(store.getEmail(id)?.recipients).toEqual([
      "a@example.org",
      "b+tag@example.org",
    ]);
    expect(db.exec("SELECT count(*) AS n FROM emails")).toEqual([{ n: 1 }]);
  });

  test("a hash in grace becomes a new Email, refcount 1, deleteAfter cleared, usage unchanged", () => {
    const { store, role, deliver, db, sound, meta } = setup();
    const first = deliver({ blobHash: "grace", size: 500 });
    expect(meta("used_bytes")).toBe(500);
    store.destroyEmail(first);
    sound();
    expect(meta("used_bytes")).toBe(500);
    const result = store.deliver(recordFor("grace", "me@example.org", 500), {
      keywords: [],
      mailboxIds: [role("inbox")],
    });
    sound();
    expect(result.isOk() && result.value).toMatchObject({
      blobWasNew: false,
      created: true,
    });
    expect(result.isOk() && result.value.emailId).not.toBe(first);
    expect(
      db.exec("SELECT refcount, deleteAfter FROM blobs WHERE hash = 'grace'")
    ).toEqual([{ deleteAfter: null, refcount: 1 }]);
    expect(meta("used_bytes")).toBe(500);
  });

  test("a record without an envelope stores no recipient and appends none on dedup", () => {
    const { store, role, deliver } = setup();
    const id = deliver({ blobHash: "no-envelope", envelopeTo: null });
    expect(store.getEmail(id)?.recipients).toEqual([]);
    const again = store.deliver(
      record({ blobHash: "no-envelope", envelopeTo: null }),
      {
        keywords: [],
        mailboxIds: [role("inbox")],
      }
    );
    expect(again.unwrap()).toMatchObject({ created: false, emailId: id });
    expect(store.getEmail(id)?.recipients).toEqual([]);
  });

  test("a new hash reports blobWasNew and adds its size once", () => {
    const { store, role, meta } = setup();
    const result = store.deliver(recordFor("fresh", "me@example.org", 700), {
      keywords: [],
      mailboxIds: [role("inbox")],
    });
    expect(result.isOk() && result.value.blobWasNew).toBe(true);
    expect(meta("used_bytes")).toBe(700);
  });

  test("one delivery is one change id carrying Email, Thread, Mailbox and Quota Changes", () => {
    const { deliver, counter, db } = setup();
    const before = counter();
    deliver();
    expect(counter()).toBe(before + 1);
    const types = db
      .exec<{ type: string }>(
        "SELECT DISTINCT type FROM changes WHERE changeId = ? ORDER BY type",
        counter()
      )
      .map((r) => r.type);
    expect(types).toEqual(["Email", "Mailbox", "Quota", "Thread"]);
  });
});

describe("threading", () => {
  test("a reply joins its parent through In-Reply-To", () => {
    const { store, deliver } = setup();
    const parent = deliver({ messageId: ["p@x"], subject: "Plans" });
    const reply = deliver({
      inReplyTo: ["p@x"],
      messageId: ["r@x"],
      subject: "Re: Plans",
    });
    expect(store.getEmail(reply)?.threadId).toBe(
      store.getEmail(parent)?.threadId
    );
  });

  test("a parent arriving after its reply finds the reply's Thread through its own Message-ID", () => {
    const { store, deliver } = setup();
    const reply = deliver({
      messageId: ["r@x"],
      references: ["p@x"],
      subject: "RE: Plans",
    });
    const parent = deliver({ messageId: ["p@x"], subject: "Plans" });
    expect(store.getEmail(parent)?.threadId).toBe(
      store.getEmail(reply)?.threadId
    );
  });

  test("a reply whose subject changed starts a new Thread", () => {
    const { store, deliver } = setup();
    const parent = deliver({ messageId: ["p@x"], subject: "Plans" });
    const reply = deliver({
      inReplyTo: ["p@x"],
      messageId: ["r@x"],
      subject: "Something else",
    });
    expect(store.getEmail(reply)?.threadId).not.toBe(
      store.getEmail(parent)?.threadId
    );
  });

  test("an Email citing two Threads merges them into the larger one", () => {
    const { store, deliver, db, counter } = setup();
    const a1 = deliver({
      from: [address("a@x")],
      messageId: ["a1@x"],
      subject: "Topic",
    });
    const a2 = deliver({
      inReplyTo: ["a1@x"],
      messageId: ["a2@x"],
      subject: "Re: Topic",
    });
    const b1 = deliver({
      from: [address("b@y")],
      messageId: ["b1@x"],
      subject: "Topic",
      to: [address("c@y")],
    });
    const bigger = store.getEmail(a1)?.threadId;
    const smaller = store.getEmail(b1)?.threadId;
    expect(bigger).toBe(store.getEmail(a2)?.threadId);
    expect(smaller).not.toBe(bigger);

    const joiner = deliver({
      messageId: ["j@x"],
      references: ["a2@x", "b1@x"],
      subject: "Re: Topic",
    });
    for (const id of [a1, a2, b1, joiner]) {
      expect(store.getEmail(id)?.threadId).toBe(bigger);
    }
    expect(store.getThreads([String(smaller)]).size).toBe(0);
    expect(
      store.getThreads([String(bigger)]).get(String(bigger))?.emailIds
    ).toHaveLength(4);
    const changes = db.exec<{ type: string; objectId: string; op: string }>(
      "SELECT type, objectId, op FROM changes WHERE changeId = ? AND type IN ('Email', 'Thread') ORDER BY type, objectId",
      counter()
    );
    expect(changes).toEqual(
      [
        { objectId: b1, op: "updated", type: "Email" },
        { objectId: joiner, op: "created", type: "Email" },
        { objectId: String(bigger), op: "updated", type: "Thread" },
        { objectId: String(smaller), op: "destroyed", type: "Thread" },
      ].toSorted(
        (x, y) =>
          x.type.localeCompare(y.type) || x.objectId.localeCompare(y.objectId)
      )
    );
    expect(db.exec("SELECT DISTINCT threadId FROM thread_refs")).toEqual([
      { threadId: Number(bigger) },
    ]);
  });

  test("an Email keeps its first Thread, its THREADID, through every merge that moves it", () => {
    const { store, deliver, sound } = setup();
    const x = deliver({ messageId: ["x@x"], subject: "Topic" });
    const y = deliver({
      from: [address("b@y")],
      messageId: ["y@x"],
      subject: "Topic",
      to: [address("c@y")],
    });
    const threadOf = (id: string) => store.getEmail(id)?.threadId;
    const first = { x: threadOf(x), y: threadOf(y) };
    const z = deliver({
      messageId: ["z@x"],
      references: ["x@x", "y@x"],
      subject: "Re: Topic",
    });
    const w = ["w1", "w2", "w3", "w4"].map((id, i) =>
      deliver({
        from: [address("w@w")],
        inReplyTo: i === 0 ? [] : [`w${i}@x`],
        messageId: [`${id}@x`],
        subject: "Topic",
        to: [address("v@w")],
      })
    );
    const wThread = threadOf(w[0] ?? "");
    // Y merged into X before; now X's three Emails merge into W's four.
    deliver({ references: ["z@x", "w4@x"], subject: "Re: Topic" });
    sound();
    expect(new Set([x, y, z, ...w].map(threadOf))).toEqual(new Set([wThread]));
    expect(
      [x, y, z, w[0] ?? ""].map((id) => store.getEmail(id)?.firstThreadId)
    ).toEqual([first.x, first.y, first.x, wThread]);
  });

  test("without reply headers, the same subject within 7 days and a shared participant joins", () => {
    const { store, deliver } = setup();
    const first = deliver({
      from: [address("ann@x")],
      receivedAt: "2026-10-01T00:00:00Z",
      subject: "Lunch?",
    });
    const near = deliver({
      from: [address("ANN@x")],
      receivedAt: "2026-10-05T00:00:00Z",
      subject: "Fwd: lunch?",
    });
    const stranger = deliver({
      from: [address("zed@q")],
      receivedAt: "2026-10-05T00:00:00Z",
      subject: "Lunch?",
      to: [address("yan@q")],
    });
    const late = deliver({
      from: [address("ann@x")],
      receivedAt: "2026-10-20T00:00:00Z",
      subject: "Lunch?",
    });
    const thread = store.getEmail(first)?.threadId;
    expect(store.getEmail(near)?.threadId).toBe(thread);
    expect(store.getEmail(stranger)?.threadId).not.toBe(thread);
    expect(store.getEmail(late)?.threadId).not.toBe(thread);
  });

  test("an empty subject never uses the fallback", () => {
    const { store, deliver } = setup();
    const a = deliver({ subject: "" });
    const b = deliver({ subject: "Re:" });
    expect(store.getEmail(a)?.threadId).not.toBe(store.getEmail(b)?.threadId);
  });

  test("an arriving Email guarded away from a cited Thread repoints its own Message-ID", () => {
    const { store, deliver, db } = setup();
    const citing = deliver({
      messageId: ["c@x"],
      references: ["ghost@x"],
      subject: "Alpha",
    });
    const ghost = deliver({ messageId: ["ghost@x"], subject: "Beta" });
    const thread = store.getEmail(ghost)?.threadId;
    expect(thread).not.toBe(store.getEmail(citing)?.threadId);
    expect(
      db.exec("SELECT threadId FROM thread_refs WHERE messageId = 'ghost@x'")
    ).toEqual([{ threadId: Number(thread) }]);
  });

  test("destroying the newest holder of a Message-ID repoints it to the next newest", () => {
    const { store, deliver, db, sound } = setup();
    const older = deliver({ messageId: ["dup@x"], subject: "One" });
    const newer = deliver({ messageId: ["dup@x"], subject: "Two" });
    store.destroyEmail(newer);
    sound();
    expect(
      db.exec("SELECT threadId FROM thread_refs WHERE messageId = 'dup@x'")
    ).toEqual([{ threadId: Number(store.getEmail(older)?.threadId) }]);
  });

  test("the last Email leaving a Thread destroys it and its refs", () => {
    const { store, deliver, db, sound } = setup();
    const id = deliver({ messageId: ["solo@x"], references: ["cited@x"] });
    const thread = store.getEmail(id)?.threadId;
    store.destroyEmail(id);
    sound();
    expect(store.getThreads([String(thread)]).size).toBe(0);
    expect(db.exec("SELECT * FROM thread_refs")).toEqual([]);
  });

  test("In-Reply-To and References together are capped at the 50 most recent ids", () => {
    const { deliver, db } = setup();
    const references = Array.from({ length: 60 }, (_, i) => `ref${i}@x`);
    deliver({ inReplyTo: ["parent@x"], references });
    const refs = db
      .exec<{ messageId: string }>("SELECT messageId FROM thread_refs")
      .map((r) => r.messageId);
    expect(refs).toHaveLength(50);
    expect(refs).toContain("parent@x");
    expect(refs).toContain("ref59@x");
    expect(refs).toContain("ref11@x");
    expect(refs).not.toContain("ref10@x");
  });

  test.each([
    { joins: true, newer: 499 },
    { joins: false, newer: 500 },
  ])(
    "the fallback looks at the Threads of the 500 newest same-subject Emails: $newer newer, joins $joins",
    ({ joins, newer }) => {
      const { store, deliver } = setup();
      const target = deliver({
        from: [address("a@x")],
        receivedAt: secondsIn(0),
        subject: "Status",
        to: [address("me@x")],
      });
      // Newer same-subject Emails with no participant in common, each its own Thread.
      for (let i = 1; i <= newer; i += 1) {
        deliver({
          from: [address(`s${i}@x`)],
          receivedAt: secondsIn(i),
          subject: "Status",
          to: [address(`o${i}@x`)],
        });
      }
      const arriving = deliver({
        from: [address("a@x")],
        receivedAt: secondsIn(newer + 1),
        subject: "Status",
        to: [address("me@x")],
      });
      expect(
        store.getEmail(arriving)?.threadId === store.getEmail(target)?.threadId
      ).toBe(joins);
    }
  );

  test("the fallback window is measured from the new Email's receivedAt", () => {
    const { store, deliver, clock } = setup();
    clock.now += 100 * DAY;
    const a = deliver({ receivedAt: "2026-01-01T00:00:00Z", subject: "Old" });
    const b = deliver({ receivedAt: "2026-01-03T00:00:00Z", subject: "Old" });
    expect(store.getEmail(a)?.threadId).toBe(store.getEmail(b)?.threadId);
  });
});

describe("sort keys", () => {
  test("i;unicode-casemap order puts Émile before Fred", () => {
    const { deliver, db } = setup();
    deliver({ from: [address("fred@example.com", "Fred")], subject: "Fred" });
    deliver({
      from: [address("emile@example.com", "Émile")],
      subject: "émile",
    });
    deliver({ from: [address("zed@example.com", "zed")], subject: "Zed" });
    const order = (column: string) =>
      db
        .exec<{ subject: string }>(
          `SELECT subject FROM emails ORDER BY ${column}, id`
        )
        .map((r) => r.subject);
    expect(order("subjectSortKey")).toEqual(["émile", "Fred", "Zed"]);
    expect(order("fromSortKey")).toEqual(["émile", "Fred", "Zed"]);
    expect(sortKey("Émile") < sortKey("Fred")).toBe(true);
  });

  test("subject, from and to keys are i;unicode-casemap (titlecase, NFKD, untrimmed); names win over addresses", () => {
    const { deliver, db } = setup();
    const named = deliver({
      from: [address("zed@example.com", "  Ｚoë Ada ")],
      subject: "  Re: Ｈello World ",
      to: [address("Bob@Example.com"), address("amy@example.com", "Amy")],
    });
    const blank = deliver({
      from: [address("X@Y.com", " ")],
      subject: null,
      to: [],
    });
    expect(
      db.exec(
        "SELECT subjectSortKey, fromSortKey, toSortKey FROM emails WHERE id IN (?, ?) ORDER BY id",
        Number(named),
        Number(blank)
      )
    ).toEqual([
      {
        fromSortKey: "  ZOE\u0308 ADA ",
        subjectSortKey: "  RE: HELLO WORLD ",
        toSortKey: "BOB@EXAMPLE.COM",
      },
      { fromSortKey: "X@Y.COM", subjectSortKey: "", toSortKey: "" },
    ]);
  });
});
