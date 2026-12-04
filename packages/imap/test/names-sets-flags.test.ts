import * as fc from "fast-check";
import { describe, expect, it } from "vitest";

import {
  MAILBOX_FLAGS,
  decodeMailboxName,
  displayFlags,
  encodeMailboxName,
  formatRanges,
  inRanges,
  parseSequenceSet,
  rangesOf,
  resolveSet,
  storeFlag,
  storeKeyword,
} from "../src/index";

/** Every number of resolved ranges, ascending. */
const numbersOf = (ranges: readonly (readonly [number, number])[]): number[] =>
  ranges.flatMap(([lo, hi]) =>
    Array.from({ length: hi - lo + 1 }, (_, i) => lo + i)
  );

describe("modified UTF-7 (RFC 3501 §5.1.3)", () => {
  it("encodes and decodes the RFC's examples", () => {
    expect(encodeMailboxName("~peter/mail/台北/日本語")).toBe(
      "~peter/mail/&U,BTFw-/&ZeVnLIqe-"
    );
    expect(decodeMailboxName("~peter/mail/&U,BTFw-/&ZeVnLIqe-")).toBe(
      "~peter/mail/台北/日本語"
    );
    expect(encodeMailboxName("Tom & Jerry")).toBe("Tom &- Jerry");
    expect(decodeMailboxName("Tom &- Jerry")).toBe("Tom & Jerry");
    expect(encodeMailboxName("Entwürfe")).toBe("Entw&APw-rfe");
    expect(encodeMailboxName("\u{1F4E7} mail")).toBe("&2D3c5w- mail");
  });

  it("refuses non-canonical and malformed names", () => {
    for (const name of [
      "&Jjo!",
      "&U,BTFw-&ZeVnLIqe-",
      "&AGE-",
      "&-&",
      "aé",
      "&U,BTF-",
      "&2D3-",
      "&3ec-",
      "&AB/-",
      "&-\t",
    ]) {
      expect(decodeMailboxName(name), name).toBeNull();
    }
  });

  it("round-trips every well-formed name", () => {
    fc.assert(
      fc.property(fc.string({ unit: "grapheme" }), (name) => {
        const encoded = encodeMailboxName(name);
        expect(encoded).toMatch(/^[ -~]*$/u);
        expect(decodeMailboxName(encoded)).toBe(name);
      }),
      { numRuns: 1000 }
    );
  });

  it("decodes only what it would encode the same way", () => {
    fc.assert(
      fc.property(
        fc.string({
          unit: fc.constantFrom("&", "-", "A", ",", "+", "Z", "a", "0", "/"),
        }),
        (text) => {
          const decoded = decodeMailboxName(text);
          if (decoded !== null) {
            expect(encodeMailboxName(decoded)).toBe(text);
          }
        }
      ),
      { numRuns: 2000 }
    );
  });
});

const set = (text: string) => {
  const parsed = parseSequenceSet(text);
  if (parsed?.kind !== "set") {
    throw new Error(text);
  }
  return parsed.ranges;
};

describe("sequence sets", () => {
  it("parses sets, ranges, * and $", () => {
    expect(parseSequenceSet("2,4:7,9,12:*")).toEqual({
      kind: "set",
      ranges: [
        [2, 2],
        [4, 7],
        [9, 9],
        [12, "*"],
      ],
    });
    expect(parseSequenceSet("$")).toEqual({ kind: "saved" });
    for (const bad of [
      "",
      "0",
      "1,",
      ",1",
      "1::2",
      "01",
      "4294967296",
      "1:$",
      "a",
      "1,$",
    ]) {
      expect(parseSequenceSet(bad), bad).toBeNull();
    }
    expect(parseSequenceSet("4294967295")).toEqual({
      kind: "set",
      ranges: [[4_294_967_295, 4_294_967_295]],
    });
  });

  it("resolves * against the largest number and normalises (RFC 9051 §9 examples)", () => {
    expect(resolveSet(set("2,4:7,9,12:*"), 15)).toEqual([
      [2, 2],
      [4, 7],
      [9, 9],
      [12, 15],
    ]);
    expect(resolveSet(set("*:4,5:7"), 10)).toEqual([[4, 10]]);
    // A UID range past the last UID still includes it.
    expect(resolveSet(set("3291:*"), 3000)).toEqual([[3000, 3291]]);
    expect(resolveSet(set("*"), 0)).toEqual([]);
    expect(formatRanges(resolveSet(set("5,1,2,3,9:7"), 9))).toBe("1:3,5,7:9");
  });

  it("answers membership, iterates and builds ranges from numbers", () => {
    const ranges = rangesOf([1, 2, 3, 7, 9, 10]);
    expect(ranges).toEqual([
      [1, 3],
      [7, 7],
      [9, 10],
    ]);
    expect(numbersOf(ranges)).toEqual([1, 2, 3, 7, 9, 10]);
    expect([0, 1, 3, 4, 7, 8, 10, 11].map((n) => inRanges(ranges, n))).toEqual([
      false,
      true,
      true,
      false,
      true,
      false,
      true,
      false,
    ]);
  });

  it("resolves to the same numbers as expanding the set by hand", () => {
    const seq = fc.oneof(
      fc.integer({ max: 60, min: 1 }),
      fc.constant("*" as const)
    );
    fc.assert(
      fc.property(
        fc.array(fc.tuple(seq, seq), { maxLength: 8, minLength: 1 }),
        fc.integer({ max: 50, min: 0 }),
        (ranges, max) => {
          const expected = new Set<number>();
          for (const [a, b] of ranges) {
            const x = a === "*" ? max : a;
            const y = b === "*" ? max : b;
            for (
              let n = Math.max(1, Math.min(x, y));
              n <= Math.max(x, y);
              n += 1
            ) {
              expected.add(n);
            }
          }
          const resolved = resolveSet(ranges, max);
          expect(numbersOf(resolved)).toEqual(
            [...expected].toSorted((p, q) => p - q)
          );
          expect(rangesOf(numbersOf(resolved))).toEqual(resolved);
        }
      )
    );
  });
});

describe("flags", () => {
  it("maps system flags to Keywords and \\Deleted to the Membership bit, case-insensitively", () => {
    expect(storeFlag("\\SEEN")).toEqual({ keyword: "$seen" });
    expect(storeFlag("\\Answered")).toEqual({ keyword: "$answered" });
    expect(storeFlag("\\flagged")).toEqual({ keyword: "$flagged" });
    expect(storeFlag("\\Draft")).toEqual({ keyword: "$draft" });
    expect(storeFlag("\\Deleted")).toEqual({ deleted: true });
    expect(storeFlag("$MailFlagBit0")).toEqual({ keyword: "$mailflagbit0" });
    expect(storeFlag("\\Recent")).toBeNull();
    expect(storeFlag("\\Other")).toBeNull();
    expect(storeFlag("x".repeat(256))).toBeNull();
    expect(storeKeyword("NonJunk")).toBe("nonjunk");
  });

  it("shows Keywords in their usual case and \\Deleted last", () => {
    expect(
      displayFlags(
        [
          "$seen",
          "$answered",
          "$mailflagbit1",
          "$forwarded",
          "nonjunk",
          "work",
        ],
        true
      )
    ).toEqual([
      "\\Seen",
      "\\Answered",
      "$MailFlagBit1",
      "$Forwarded",
      "NonJunk",
      "work",
      "\\Deleted",
    ]);
    expect(displayFlags(["bad flag", "a(b"], false)).toEqual([]);
  });

  it("lists the system flags and the display table in FLAGS", () => {
    expect(MAILBOX_FLAGS.slice(0, 5)).toEqual([
      "\\Answered",
      "\\Flagged",
      "\\Draft",
      "\\Deleted",
      "\\Seen",
    ]);
    expect(MAILBOX_FLAGS).toContain("$MailFlagBit2");
  });
});
