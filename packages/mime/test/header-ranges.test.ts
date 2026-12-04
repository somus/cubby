// Part headers read from a stored message with leaf bodies left out (partHeaderRanges): the push
// scanner finds the same fields, and scans the same header bytes (`headerBytesScanned`), as from
// the whole message.
import type { BodyPart } from "@cubby/model";
import { describe, expect, it } from "vitest";

import { meterHeaders } from "../src/headers";
import type { HeaderField, HeaderMeter } from "../src/headers";
import type { RangeOptions } from "../src/index";
import {
  allPartHeaders,
  parseDelivery,
  partHeaderRanges,
  pushScanner,
  readPartHeaders,
} from "../src/index";
import {
  base64,
  bytes,
  CRLF,
  entity,
  multipartBody,
  utf8,
} from "./fixtures/build";
import { corpus } from "./fixtures/corpus";
import {
  deepNesting,
  edgeCases,
  headerBudgetMessages,
  manyParts,
  prng,
  randomChunks,
  randomMessage,
} from "./fixtures/generate";

const AT = "2026-10-19T00:00:00.000Z";
const KIB = 1024;

const structure = (raw: Uint8Array): BodyPart =>
  parseDelivery(raw, { from: null, to: null }, "h", AT).bodyStructure;

const leafBodies = (part: BodyPart): BodyPart[] =>
  part.subParts ? part.subParts.flatMap(leafBodies) : [part];

/** Pushes `pieces` through the scanner, each cut at random points, and counts header work. */
const scanPieces = (
  pieces: readonly Uint8Array[],
  seed: number
): { headers: Map<string, HeaderField[]>; meter: HeaderMeter } => {
  const meter: HeaderMeter = { read: 0, scanned: 0 };
  const headers = new Map<string, HeaderField[]>();
  const r = prng(seed);
  meterHeaders(meter);
  try {
    const scanner = pushScanner({ headers });
    for (const piece of pieces) {
      for (const chunk of randomChunks(piece, r, 3)) {
        scanner.push(chunk);
      }
    }
    scanner.end();
  } finally {
    meterHeaders(null);
  }
  return { headers, meter };
};

/** The message with every given leaf body left out. */
const without = (
  raw: Uint8Array,
  skipped: readonly { offset: number; length: number }[]
): Uint8Array[] => {
  const pieces: Uint8Array[] = [];
  let at = 0;
  for (const { offset, length } of skipped) {
    pieces.push(raw.subarray(at, offset));
    at = offset + length;
  }
  pieces.push(raw.subarray(at));
  return pieces;
};

const fixtures = () => [
  ...corpus(),
  ...edgeCases(),
  ...headerBudgetMessages(),
  ...Array.from({ length: 500 }, (_, i) => ({
    name: `random ${i + 1}`,
    raw: randomMessage(i + 1),
  })),
  { name: "64 deep", raw: deepNesting(64, 3) },
  { name: "2,000 parts", raw: manyParts(2000, 5) },
];

/** A multipart message with a text part and attachments of the given decoded sizes. */
const withAttachments = (sizes: readonly number[]): Uint8Array =>
  utf8(
    entity(
      [
        "From: a@example.org",
        "Subject: attachments",
        'Content-Type: multipart/mixed; boundary="outer"',
      ],
      multipartBody(
        "outer",
        [
          entity(["Content-Type: text/plain", "X-Tag: text"], `hello${CRLF}`),
          ...sizes.map((size, i) =>
            entity(
              [
                `Content-Type: application/octet-stream; name="a${i}.bin"`,
                "Content-Transfer-Encoding: base64",
                `X-Tag: attachment ${i}`,
              ],
              base64(bytes(size, i + 1))
            )
          ),
        ],
        { epilogue: "the end" }
      )
    )
  );

describe("part headers with leaf bodies left out", () => {
  it("match the whole message's for every fixture, every leaf body left out", () => {
    for (const [index, { name, raw }] of fixtures().entries()) {
      const skipped = leafBodies(structure(raw))
        .filter((leaf) => leaf.length > 0)
        .toSorted((a, b) => a.offset - b.offset);
      const whole = scanPieces([raw], index);
      const elided = scanPieces(without(raw, skipped), index);
      expect(elided.headers, name).toEqual(allPartHeaders(raw));
      // `read` counts bytes held across a chunk's end, so it depends on where chunks fall.
      expect(elided.meter.scanned, name).toBe(whole.meter.scanned);
    }
  });

  it("skips the three largest leaf bodies of at least 256 KiB, in at most four ranges", () => {
    const raw = withAttachments([
      300 * KIB,
      100 * KIB,
      900 * KIB,
      400 * KIB,
      500 * KIB,
    ]);
    const leaves = leafBodies(structure(raw));
    const ranges = partHeaderRanges(structure(raw), raw.length);
    const kept = ranges.reduce((sum, range) => sum + range.length, 0);
    // The 900, 500 and 400 KiB attachments are skipped; the 300 and 100 KiB ones are read.
    const skipped = [leaves[3], leaves[5], leaves[4]].reduce(
      (sum, leaf) => sum + (leaf?.length ?? 0),
      0
    );
    expect(ranges).toHaveLength(4);
    expect(kept).toBe(raw.length - skipped);
    const pieces = ranges.map(({ offset, length }) =>
      raw.subarray(offset, offset + length)
    );
    expect(scanPieces(pieces, 1).headers).toEqual(allPartHeaders(raw));
  });

  it("reads a message with no large leaf whole, and a single-part message's header alone", () => {
    const small = withAttachments([100 * KIB]);
    expect(partHeaderRanges(structure(small), small.length)).toEqual([
      { length: small.length, offset: 0 },
    ]);
    const single = utf8(
      entity(
        ["Subject: one", "Content-Transfer-Encoding: base64"],
        base64(bytes(400 * KIB, 9))
      )
    );
    const root = structure(single);
    expect(partHeaderRanges(root, single.length)).toEqual([
      { length: root.offset, offset: 0 },
    ]);
    expect(scanPieces([single.subarray(0, root.offset)], 2).headers).toEqual(
      allPartHeaders(single)
    );
  });

  it("reads the whole message when the stored structure does not fit it", () => {
    const raw = withAttachments([300 * KIB, 400 * KIB]);
    const root = structure(raw);
    expect(partHeaderRanges(root, root.offset + 1000)).toEqual([
      { length: root.offset + 1000, offset: 0 },
    ]);
    const [first, second] = leafBodies(root).slice(1);
    if (!(first && second)) {
      throw new Error("missing leaves");
    }
    second.offset = first.offset + 10;
    expect(partHeaderRanges(root, raw.length)).toEqual([
      { length: raw.length, offset: 0 },
    ]);
  });
});

/** Reads `raw`'s ranges as `readPartHeaders` would from storage, counting the reads. */
const reader =
  (raw: Uint8Array, reads: { count: number }) =>
  (range: { offset: number; length: number }) => {
    reads.count += 1;
    return Promise.resolve([
      raw.subarray(range.offset, range.offset + range.length),
    ]);
  };

const tag = (fields: HeaderField[]): string | null =>
  fields.find((field) => field.name === "x-tag")?.value ?? null;

describe("readPartHeaders", () => {
  it("reads the leaves' headers through the ranges, as the whole message has them", async () => {
    const raw = withAttachments([300 * KIB, 900 * KIB]);
    const reads = { count: 0 };
    expect(
      await readPartHeaders(structure(raw), raw.length, reader(raw, reads), {
        maxBytes: raw.length,
      })
    ).toEqual(allPartHeaders(raw));
    expect(reads.count).toBe(3);
  });

  it("adds every multipart's header with containers, in the order headers appear", async () => {
    const raw = utf8(
      entity(
        ["Subject: nested", 'Content-Type: multipart/mixed; boundary="a"'],
        multipartBody("a", [
          entity(["Content-Type: text/plain", "X-Tag: 1"], "one"),
          entity(
            ['Content-Type: multipart/alternative; boundary="b"', "X-Tag: 2"],
            multipartBody("b", [
              entity(["Content-Type: text/plain", "X-Tag: 2.1"], "two"),
              entity(["Content-Type: text/html", "X-Tag: 2.2"], "<p>2</p>"),
            ])
          ),
          entity(["Content-Type: message/rfc822", "X-Tag: 3"], "Subject: in"),
        ])
      )
    );
    const headers = await readPartHeaders(
      structure(raw),
      raw.length,
      reader(raw, { count: 0 }),
      { containers: true, maxBytes: raw.length }
    );
    if (!(headers instanceof Map)) {
      throw new TypeError(`no headers: ${headers}`);
    }
    expect([...headers].map(([id, fields]) => [id, tag(fields)])).toEqual([
      ["", null],
      ["1", "1"],
      ["2", "2"],
      ["2.1", "2.1"],
      ["2.2", "2.2"],
      ["3", "3"],
    ]);
  });

  it("refuses past maxBytes before reading, and when a range cannot be read", async () => {
    const raw = withAttachments([100 * KIB]);
    const reads = { count: 0 };
    expect(
      await readPartHeaders(structure(raw), raw.length, reader(raw, reads), {
        maxBytes: raw.length - 1,
      })
    ).toBe("overBudget");
    expect(reads.count).toBe(0);
    expect(
      await readPartHeaders(
        structure(raw),
        raw.length,
        () => Promise.resolve(null),
        { maxBytes: raw.length }
      )
    ).toBe("unreadable");
  });

  it("skips mid-size bodies with more ranges and a lower threshold", async () => {
    const raw = withAttachments(Array.from({ length: 20 }, () => 100 * KIB));
    const root = structure(raw);
    const read = (ranges: RangeOptions) =>
      partHeaderRanges(root, raw.length, ranges).reduce(
        (sum, range) => sum + range.length,
        0
      );
    // The defaults skip nothing under 256 KiB; 32 ranges from 64 KiB skip all 20 bodies.
    expect(read({})).toBe(raw.length);
    expect(read({ maxRanges: 32, skipAtLeast: 64 * KIB })).toBeLessThan(
      16 * KIB
    );
    expect(
      await readPartHeaders(root, raw.length, reader(raw, { count: 0 }), {
        maxBytes: 16 * KIB,
        ranges: { maxRanges: 32, skipAtLeast: 64 * KIB },
      })
    ).toEqual(allPartHeaders(raw));
  });

  it("stops reading once the signal aborts, returning the stream", async () => {
    const raw = withAttachments([100 * KIB]);
    const controller = new AbortController();
    let pulled = 0;
    let returned = false;
    // One range, in 1 KiB chunks; the signal aborts after the third.
    const chunked = (range: { offset: number; length: number }) => {
      const chunks = async function* chunks() {
        try {
          for (let at = 0; at < range.length; at += KIB) {
            pulled += 1;
            if (pulled === 3) {
              controller.abort();
            }
            yield raw.subarray(
              range.offset + at,
              range.offset + Math.min(at + KIB, range.length)
            );
          }
        } finally {
          returned = true;
        }
      };
      return Promise.resolve(chunks());
    };
    expect(
      await readPartHeaders(structure(raw), raw.length, chunked, {
        maxBytes: raw.length,
        signal: controller.signal,
      })
    ).toBe("aborted");
    // The third chunk is pulled, then refused: the scanner never takes it.
    expect(pulled).toBe(3);
    expect(returned).toBe(true);
  });
});
