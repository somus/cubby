// SORT's and THREAD's orderings over the fields the store reads (RFC 5256, RFC 5957): the base
// subject, the comparators, ORDEREDSUBJECT and REFERENCES, written as THREAD responses.
import { ResponseWriter, threadResponse } from "@cubby/imap";
import type { SortCriterion, ThreadAlgorithm } from "@cubby/imap";
import { decodeText } from "@cubby/mime";
import type { MessageFields } from "@cubby/store";
import { unicodeCasemap } from "@cubby/store";
import { describe, expect, test } from "vitest";

import { baseSubject, compareText, sortOrder } from "../../src/imap/sort";
import { normalizeMessageId, threadsOf } from "../../src/imap/thread";

const T0 = Date.parse("2026-10-01T00:00:00.000Z");
const MINUTE = 60_000;

describe("the base subject (RFC 5256 §2.1)", () => {
  test.each([
    ["hello", "HELLO", false],
    ["Re: hello", "HELLO", true],
    ["Re:Re:RE: hello", "HELLO", true],
    ["Fw: hello", "HELLO", true],
    ["FWD:  hello", "HELLO", true],
    ["Re [2]: hello", "HELLO", true],
    ["[list] Re: hello", "HELLO", true],
    ["[list] [other] Fwd: hello", "HELLO", true],
    // A blob alone is not a reply, and goes only when a subject is left after it.
    ["[list] hello", "HELLO", false],
    ["[list]", "[LIST]", false],
    ["[a] [b]", "[B]", false],
    ["Re: [list]", "[LIST]", true],
    // Trailers: "(fwd)" and white space, as often as they come.
    ["hello (fwd)", "HELLO", true],
    ["hello (FWD) (fwd)  ", "HELLO", true],
    ["hello(fwd)", "HELLO", true],
    // subj-fwd-hdr and subj-fwd-trl, then again from step (2).
    ["[fwd: hello]", "HELLO", true],
    ["Re: [fwd: Re: hello]", "HELLO", true],
    ["Re: [Fwd: [fwd: hello (fwd)]]", "HELLO", true],
    // Not around the whole: an ordinary blob.
    ["[fwd: hello] tail", "TAIL", false],
    // Tabs and continuations are a space, and runs of spaces one.
    ["hello\t \r\n  world", "HELLO WORLD", false],
    // Only "re", "fw" and "fwd" are reply or forward markers.
    ["Ref: hello", "REF: HELLO", false],
    ["AW: hello", "AW: HELLO", false],
    ["Re hello", "RE HELLO", false],
    ["", "", false],
    ["Re:", "", true],
  ])("%j is %j", (subject, key, replyOrForward) => {
    expect(baseSubject(subject)).toEqual({ key, replyOrForward });
  });

  test("encoded words are decoded first, and the rest compares by i;unicode-casemap", () => {
    const subject = decodeText(
      "=?utf-8?q?Re=3A_=5Bfwd=3A_Gr=C3=BC=C3=9Fe=5D?= =?utf-8?q?_=28fwd=29?="
    );
    expect(subject).toBe("Re: [fwd: Grüße] (fwd)");
    expect(baseSubject(subject)).toEqual({
      key: unicodeCasemap("Grüße"),
      replyOrForward: true,
    });
    expect(baseSubject("RE: GRÜSSE").key).toBe(baseSubject("re: grüsse").key);
  });
});

const sorted = (
  fields: readonly MessageFields[],
  criteria: readonly SortCriterion[]
) => sortOrder(fields, criteria).map((i) => i + 1);
const key = (name: SortCriterion["key"], reverse = false): SortCriterion => ({
  key: name,
  reverse,
});

describe("the comparators", () => {
  test("strings compare by code point, as their UTF-8 octets", () => {
    expect(compareText("", "A")).toBeLessThan(0);
    expect(compareText("AB", "A")).toBeGreaterThan(0);
    expect(compareText("A", "A")).toBe(0);
    // UTF-16 puts U+1F600 before U+FFFD; UTF-8 after it.
    expect(compareText("\u{1F600}", "�")).toBeGreaterThan(0);
    expect(compareText("\u{1F600}", "\u{1F601}")).toBeLessThan(0);
  });

  test("ARRIVAL and SIZE, ties by sequence number, which REVERSE leaves ascending", () => {
    const fields = [
      { receivedAt: T0 + 2, size: 30 },
      { receivedAt: T0, size: 10 },
      { receivedAt: T0 + 2, size: 10 },
      { receivedAt: T0, size: 20 },
    ];
    expect(sorted(fields, [key("ARRIVAL")])).toEqual([2, 4, 1, 3]);
    expect(sorted(fields, [key("ARRIVAL", true)])).toEqual([1, 3, 2, 4]);
    expect(sorted(fields, [key("SIZE")])).toEqual([2, 3, 4, 1]);
    expect(sorted(fields, [key("SIZE"), key("ARRIVAL", true)])).toEqual([
      3, 2, 4, 1,
    ]);
  });

  test("DATE is the Date header in UTC, else INTERNALDATE", () => {
    const fields = [
      { receivedAt: T0, sentAt: new Date(T0 + 3 * MINUTE).toISOString() },
      { receivedAt: T0 + 2 * MINUTE, sentAt: null },
      { receivedAt: T0 + 9 * MINUTE, sentAt: new Date(T0).toISOString() },
    ];
    expect(sorted(fields, [key("DATE")])).toEqual([3, 2, 1]);
  });

  test("SUBJECT by base subject, then the next criterion", () => {
    const fields = [
      { receivedAt: T0 + 1, subject: "Re: beta" },
      { receivedAt: T0 + 2, subject: "alpha" },
      { receivedAt: T0 + 3, subject: "[list] BETA" },
      { receivedAt: T0 + 4, subject: null },
    ];
    expect(sorted(fields, [key("SUBJECT")])).toEqual([4, 2, 1, 3]);
    expect(sorted(fields, [key("SUBJECT"), key("ARRIVAL", true)])).toEqual([
      4, 2, 3, 1,
    ]);
    expect(sorted(fields, [key("SUBJECT", true)])).toEqual([1, 3, 2, 4]);
  });

  test("FROM, TO and CC by the first address's mailbox; DISPLAYFROM and DISPLAYTO by its name", () => {
    const fields: MessageFields[] = [
      {
        cc: [{ email: "Zed@a.example", name: null }],
        from: [
          { email: "carol@b.example", name: "Alice" },
          { email: "aaron@b.example", name: null },
        ],
        to: [{ email: "bob@c.example", name: "" }],
      },
      {
        cc: [],
        from: [{ email: "BOB@z.example", name: null }],
        to: [{ email: "amy@c.example", name: "Zoe" }],
      },
      { cc: [{ email: "yan@a.example", name: null }], from: [], to: [] },
    ];
    expect(sorted(fields, [key("FROM")])).toEqual([3, 2, 1]);
    expect(sorted(fields, [key("TO")])).toEqual([3, 2, 1]);
    expect(sorted(fields, [key("CC")])).toEqual([2, 3, 1]);
    // "Alice" before the address "BOB@z.example"; an empty name is the address "bob@c.example".
    expect(sorted(fields, [key("DISPLAYFROM")])).toEqual([3, 1, 2]);
    expect(sorted(fields, [key("DISPLAYTO")])).toEqual([3, 1, 2]);
  });
});

/** A THREAD response's text for the matches, numbered from 1 in sequence order. */
const thread = (
  algorithm: ThreadAlgorithm,
  fields: readonly MessageFields[]
): string => {
  const w = new ResponseWriter();
  threadResponse(
    w,
    threadsOf(
      algorithm,
      fields.map((_, i) => i + 1),
      fields
    )
  );
  return new TextDecoder().decode(w.take()).replace(/\r\n$/u, "");
};

/** A message sent `minutes` after T0. */
const at = (minutes: number, fields: MessageFields = {}): MessageFields => ({
  receivedAt: T0,
  sentAt: new Date(T0 + minutes * MINUTE).toISOString(),
  subject: "",
  ...fields,
});

describe("ORDEREDSUBJECT", () => {
  test("a thread per base subject, its first message the root and the rest its children", () => {
    expect(
      thread("ORDEREDSUBJECT", [
        at(5, { subject: "Re: beta" }),
        at(1, { subject: "alpha" }),
        at(2, { subject: "beta" }),
        at(7, { subject: "Re: alpha" }),
        at(3, { subject: "Fwd: beta" }),
        at(0, { subject: "gamma" }),
        at(6, { subject: "re: Alpha" }),
      ])
    ).toBe("* THREAD (6)(2 (7)(4))(3 (5)(1))");
    expect(
      thread("ORDEREDSUBJECT", [
        at(1, { subject: "a" }),
        at(0, { subject: "re: a" }),
      ])
    ).toBe("* THREAD (2 1)");
    expect(thread("ORDEREDSUBJECT", [])).toBe("* THREAD");
  });

  test("equal sent dates go by sequence number", () => {
    expect(
      thread("ORDEREDSUBJECT", [
        at(0, { subject: "b" }),
        at(0, { subject: "a" }),
        at(0, { subject: "a" }),
      ])
    ).toBe("* THREAD (1)(2 3)");
  });
});

/** A message with Message-ID `id` and References `refs`. */
const msg = (
  minutes: number,
  id: string | null,
  refs: string[] = [],
  fields: MessageFields = {}
): MessageFields =>
  at(minutes, { inReplyTo: [], messageId: id, references: refs, ...fields });

describe("REFERENCES", () => {
  test("parents and children by References, siblings by sent date", () => {
    expect(
      thread("REFERENCES", [
        msg(0, "a@x"),
        msg(3, "c@x", ["a@x", "b@x"]),
        msg(1, "b@x", ["a@x"]),
        msg(2, "d@x", ["a@x"]),
        msg(9, "e@x"),
      ])
    ).toBe("* THREAD (1 (3 2)(4))(5)");
  });

  test("In-Reply-To's first id when there is no References", () => {
    expect(
      thread("REFERENCES", [
        msg(0, "a@x"),
        msg(1, "b@x", [], { inReplyTo: ["a@x", "z@x"] }),
      ])
    ).toBe("* THREAD (1 2)");
  });

  test("a missing parent is a dummy: kept over several at the root, gone over one", () => {
    expect(
      thread("REFERENCES", [
        msg(2, "b@x", ["gone@x"]),
        msg(1, "c@x", ["gone@x"]),
        msg(5, "d@x", ["gone2@x"]),
      ])
    ).toBe("* THREAD ((2)(1))(3)");
    // Below a message, a dummy's children take its place.
    expect(
      thread("REFERENCES", [
        msg(0, "a@x"),
        msg(2, "b@x", ["a@x", "gone@x"]),
        msg(1, "c@x", ["a@x", "gone@x"]),
      ])
    ).toBe("* THREAD (1 (3)(2))");
  });

  test("a link that would make a loop is not made", () => {
    // b is a's parent by a's References, so b's own References cannot make a its parent.
    expect(
      thread("REFERENCES", [
        msg(0, "a@x", ["b@x"]),
        msg(1, "b@x", ["a@x"]),
        msg(2, "c@x", ["c@x"]),
      ])
    ).toBe("* THREAD (2 1)(3)");
  });

  test("a duplicate or missing Message-ID is a unique one; quoting is normalized", () => {
    expect(
      thread("REFERENCES", [
        msg(0, "a@x"),
        msg(1, "a@x"),
        msg(2, null, ["a@x"]),
        msg(3, '"q.1"@x'),
        msg(4, "d@x", ["q.1@x"]),
      ])
    ).toBe("* THREAD (1 3)(2)(4 5)");
    expect(normalizeMessageId('"a\\"b"@x')).toBe('a"b@x');
    expect(normalizeMessageId("a@x")).toBe("a@x");
  });

  test("the root's threads of one base subject are merged", () => {
    // A reply under the original.
    expect(
      thread("REFERENCES", [
        msg(0, "a@x", [], { subject: "topic" }),
        msg(1, "b@x", [], { subject: "Re: topic" }),
      ])
    ).toBe("* THREAD (1 2)");
    // Two originals under a new dummy.
    expect(
      thread("REFERENCES", [
        msg(0, "a@x", [], { subject: "topic" }),
        msg(1, "b@x", [], { subject: "topic" }),
      ])
    ).toBe("* THREAD ((1)(2))");
    // A message into a dummy of that subject, and two dummies into one.
    expect(
      thread("REFERENCES", [
        msg(0, "a@x", ["gone@x"], { subject: "topic" }),
        msg(1, "b@x", ["gone@x"], { subject: "topic" }),
        msg(2, "c@x", [], { subject: "Re: topic" }),
        msg(3, "d@x", ["gone2@x"], { subject: "topic" }),
        msg(4, "e@x", ["gone2@x"], { subject: "topic" }),
      ])
    ).toBe("* THREAD ((1)(2)(3)(4)(5))");
    // An empty subject is never merged.
    expect(thread("REFERENCES", [msg(0, "a@x"), msg(1, "b@x")])).toBe(
      "* THREAD (1)(2)"
    );
  });

  test("a chain as long as the Mailbox walks no recursion", () => {
    const fields = Array.from({ length: 20_000 }, (_, i) =>
      msg(i, `m${i}@x`, i === 0 ? [] : [`m${i - 1}@x`])
    );
    expect(thread("REFERENCES", fields)).toBe(
      `* THREAD (${fields.map((_, i) => i + 1).join(" ")})`
    );
  });
});
