// The push scanner against the scanner it replaced (fixtures/scan-oracle.ts): part offsets are
// persisted in bodyStructure and part blobIds, so any difference is a data bug. Each message is
// compared whole and pushed at random split points; the generators are seeded, so a failure
// names the message and split that reproduce it.
import { describe, expect, it } from "vitest";

import {
  decodedSize,
  isUtf8,
  sizeCounter,
  utf8Ends,
  utf8Step,
  utf8Walk,
} from "../src/part";
import type { ScanMeter } from "../src/scan";
import {
  allPartHeaders,
  MAX_DEPTH,
  meterScan,
  pushScanner,
  scanMessage,
} from "../src/scan";
import { CRLF, entity, multipartBody, utf8 } from "./fixtures/build";
import { corpus } from "./fixtures/corpus";
import {
  deepNesting,
  edgeCases,
  fixedChunks,
  headerBudgetMessages,
  latin1Bytes,
  manyParts,
  prng,
  randomChunks,
  randomMessage,
} from "./fixtures/generate";
import type { Rand } from "./fixtures/generate";
import * as oracle from "./fixtures/scan-oracle";

/** Random messages compared; each is pushed whole and at three seeded sets of split points. */
const RANDOM = 1500;

interface Named {
  name: string;
  raw: Uint8Array;
}

const fixtures = (): Named[] => [
  ...corpus().map((f) => ({ name: f.name, raw: f.raw })),
  ...edgeCases(),
  ...headerBudgetMessages(),
];

/** What the oracle scanner gives for `raw`: the tree, header, warnings and leaf headers. */
const expected = (raw: Uint8Array) => {
  const warnings: string[] = [];
  return {
    headers: oracle.allPartHeaders(raw),
    scan: oracle.scanMessage(raw, { warnings }),
    warnings,
  };
};

/** The push scanner over `chunks`, in the oracle's shape. */
const pushed = (chunks: readonly Uint8Array[]) => {
  const headers = new Map();
  const scanner = pushScanner({ headers });
  for (const c of chunks) {
    scanner.push(c);
  }
  const { fields, headerEnd, headerTruncated, root, warnings } = scanner.end();
  return {
    headers,
    scan: { fields, headerEnd, headerTruncated, root },
    warnings,
  };
};

/** Split points for `raw`: a few, many, and single bytes (two-byte pieces for large ones). */
const splits = (raw: Uint8Array, r: Rand): Uint8Array[][] => [
  randomChunks(raw, r, 1 + Math.floor(r() * 8)),
  randomChunks(raw, r, 1 + Math.floor(r() * 64)),
  fixedChunks(raw, raw.length < 16_384 ? 1 : 2),
];

const compare = ({ name, raw }: Named, seed: number): void => {
  const want = expected(raw);
  const warnings: string[] = [];
  expect(
    { ...want, scan: scanMessage(raw, { warnings }), warnings },
    `${name}, whole`
  ).toEqual(want);
  expect(allPartHeaders(raw), `${name}, whole headers`).toEqual(want.headers);
  for (const [i, chunks] of splits(raw, prng(seed)).entries()) {
    expect(
      pushed(chunks),
      `${name}, split ${i}: ${chunks.map((c) => c.length).join(",")}`
    ).toEqual(want);
  }
};

describe("the push scanner gives what the oracle gives", () => {
  it("for the corpus, the edge cases and the header budget cases", () => {
    for (const [i, m] of fixtures().entries()) {
      compare(m, i + 1);
    }
  });

  it(`for ${RANDOM} random messages`, () => {
    for (let seed = 1; seed <= RANDOM; seed += 1) {
      compare({ name: `random ${seed}`, raw: randomMessage(seed) }, seed);
    }
  });

  it("for nesting at and past MAX_DEPTH", () => {
    for (const depth of [MAX_DEPTH - 1, MAX_DEPTH, MAX_DEPTH + 1, 70]) {
      compare(
        { name: `depth ${depth}`, raw: deepNesting(depth, depth) },
        depth
      );
    }
  });

  it("for parts at and past MAX_PARTS", () => {
    for (const n of [9999, 10_000, 10_001, 10_050]) {
      const raw = manyParts(n, n);
      const want = expected(raw);
      expect(pushed([raw]), `${n} parts, whole`).toEqual(want);
      expect(
        pushed(randomChunks(raw, prng(n), 200)),
        `${n} parts, split`
      ).toEqual(want);
    }
  });
});

describe("pieces of the push scanner", () => {
  it("counts a part's decoded size as decodedSize does, however it is split", () => {
    const r = prng(7);
    const alphabet = latin1Bytes("=AF09 \t\r\nxZ-");
    for (let n = 0; n < 3000; n += 1) {
      const bytes = Uint8Array.from(
        { length: Math.floor(r() * 60) },
        () => alphabet[Math.floor(r() * alphabet.length)] as number
      );
      for (const encoding of ["qp", "base64"] as const) {
        const counter = sizeCounter(encoding);
        if (counter === null) {
          throw new Error(encoding);
        }
        for (const piece of randomChunks(bytes, r, Math.floor(r() * 5))) {
          counter.take(piece, 0, piece.length);
        }
        expect(counter.finish(true), `${encoding} ${bytes}`).toBe(
          decodedSize(bytes, encoding)
        );
      }
    }
  });

  it("gives back a line taken past a line break, as if the part ended before it", () => {
    const r = prng(8);
    const alphabet = latin1Bytes("=AF0 \t\r\nx");
    for (let n = 0; n < 2000; n += 1) {
      const text = Array.from({ length: Math.floor(r() * 40) }, () =>
        String.fromCodePoint(
          alphabet[Math.floor(r() * alphabet.length)] as number
        )
      ).join("");
      // The part's bytes end at the last line break; the line after it is taken, then given back.
      const lines = `${text}\n${"--b x"}`;
      const end = text.length + 1;
      const bytes = latin1Bytes(lines);
      const counter = sizeCounter("qp");
      if (counter === null) {
        throw new Error("qp");
      }
      counter.take(bytes, 0, end);
      const saved = counter.mark();
      counter.take(bytes, end, bytes.length);
      counter.restore(saved);
      // The line break before the delimiter is not the part's.
      const cut = text.endsWith("\r") ? text.length - 1 : text.length;
      expect(counter.finish(false), JSON.stringify(text)).toBe(
        decodedSize(bytes.subarray(0, cut), "qp")
      );
    }
  });

  it("judges UTF-8 a piece at a time as isUtf8 judges it whole", () => {
    const r = prng(9);
    const pool = [
      0x41, 0x80, 0xbf, 0xc2, 0xc3, 0xe0, 0xed, 0xef, 0xf0, 0xf4, 0xf5, 0xa0,
      0x9f, 0x90, 0x8f,
    ];
    for (let n = 0; n < 5000; n += 1) {
      const bytes = Uint8Array.from(
        { length: Math.floor(r() * 12) },
        () => pool[Math.floor(r() * pool.length)] as number
      );
      const walk = utf8Walk();
      for (const piece of randomChunks(bytes, r, Math.floor(r() * 4))) {
        utf8Step(walk, piece, 0, piece.length);
      }
      expect(utf8Ends(walk), `${bytes}`).toBe(isUtf8(bytes));
    }
  });
});

describe("retention", () => {
  const message = multipartBody("r", [
    entity(["Content-Type: text/plain"], "plain one"),
    entity(["Content-Type: text/html"], "<p>html</p>"),
    entity(
      ["Content-Type: text/plain", "Content-Disposition: attachment"],
      "an attached text"
    ),
    entity(["Content-Type: image/png"], "png"),
    entity(["Content-Type: multipart/mixed"], "no boundary: text/plain"),
    entity(["Content-Type: text/plain", "Content-Disposition: inline"], ""),
  ]);
  const raw = utf8(
    entity(["Content-Type: multipart/mixed; boundary=r"], message)
  );

  it("keeps the leaves that can be body text, whole, and nothing else", () => {
    const scanner = pushScanner({ retain: true });
    for (const c of randomChunks(raw, prng(3), 20)) {
      scanner.push(c);
    }
    const scan = scanner.end();
    const text = (id: string) =>
      new TextDecoder().decode(scan.retained.get(id));
    expect([...scan.retained.keys()]).toEqual(["1", "2", "5", "6"]);
    expect(text("1")).toBe("plain one");
    expect(text("2")).toBe("<p>html</p>");
    expect(text("5")).toBe("no boundary: text/plain");
    expect(text("6")).toBe("");
    expect(scan.warnings).toEqual([]);
  });

  it("keeps nothing unless asked", () => {
    const scanner = pushScanner();
    scanner.push(raw);
    expect(scanner.end().retained.size).toBe(0);
  });
});

/** The push scanner's work over `chunks`, retaining text. */
const work = (chunks: readonly Uint8Array[]): ScanMeter => {
  const meter: ScanMeter = { held: 0, input: 0, work: 0 };
  meterScan(meter);
  try {
    const scanner = pushScanner({ retain: true });
    for (const c of chunks) {
      scanner.push(c);
    }
    scanner.end();
  } finally {
    meterScan(null);
  }
  return meter;
};
/** `n` lines of `line`. */
const lines = (line: string, n: number): string => `${line}${CRLF}`.repeat(n);

describe("the push scanner's work", () => {
  // Each line walks one trie of the open delimiters, each byte compared once: matched against each
  // open boundary in turn, 60 nested boundaries sharing a 1,000-byte prefix cost 60 steps a byte
  // (5 MiB of such lines took 523 ms; host, Bun 1.4.4, 2026-10-28).
  describe("with 60 open boundaries sharing a 1,000-byte prefix", () => {
    const prefix = "p".repeat(1000);
    let nest = "";
    for (let d = 0; d < 60; d += 1) {
      nest += `Content-Type: multipart/mixed; boundary="${prefix}${d}"${CRLF}${CRLF}--${prefix}${d}${CRLF}`;
    }
    const close = Array.from(
      { length: 60 },
      (_, d) => `--${prefix}${59 - d}--${CRLF}`
    ).join("");

    it.each([
      [
        "lines that leave the prefix last",
        `${CRLF}${lines(`--${prefix}z`, 2000)}`,
      ],
      ["lines that leave it first", `${CRLF}${lines(`--q${prefix}`, 2000)}`],
      ["lines of two dashes", `${CRLF}${lines("--", 200_000)}`],
      ["a part header of such lines", lines(`--${prefix}z`, 2000)],
      [
        "delimiters of the innermost one",
        `${CRLF}${lines(`--${prefix}59${CRLF}${CRLF}x`, 1000)}`,
      ],
    ])("is a few steps per byte for %s", (_, body) => {
      const raw = latin1Bytes(`${nest}${body}${CRLF}${close}`);
      for (const size of [4096, 64 * 1024]) {
        const meter = work(fixedChunks(raw, size));
        expect(meter.input).toBe(raw.length);
        expect(meter.work).toBeLessThanOrEqual(4 * meter.input);
      }
      expect(pushed(fixedChunks(raw, 4096))).toEqual(expected(raw));
    });
  });

  // A line ended alone costs about what 16 bytes do: a header of 12M one-byte lines took 330 ms
  // a line at a time (host, Bun 1.4.4, 2026-10-28). Lines that cannot end it are run over.
  it.each([
    ["the message's own", `${"a\n".repeat(400_000)}${CRLF}body${CRLF}`],
    [
      "a part's",
      `Content-Type: multipart/mixed; boundary=b${CRLF}${CRLF}--b${CRLF}${"a\n".repeat(400_000)}${CRLF}body${CRLF}--b--${CRLF}`,
    ],
  ])("is a few steps per byte for %s header of short lines", (_, text) => {
    const raw = latin1Bytes(`Subject: x${CRLF}${text}`);
    const meter = work(fixedChunks(raw, 64 * 1024));
    expect(meter.work).toBeLessThanOrEqual(3 * meter.input);
    expect(pushed(fixedChunks(raw, 64 * 1024))).toEqual(expected(raw));
  });

  it("is a few steps per byte for 10,000 parts", () => {
    const raw = manyParts(10_000, 1);
    const meter = work(randomChunks(raw, prng(1), 100));
    // Its delimiter and blank lines are ended alone, at CALL_WORK each.
    expect(meter.work).toBeLessThanOrEqual(5 * meter.input);
  });

  // A line that cannot delimit is a body's, with no delimiter matching, and a short line costs no
  // search: each counts CALL_WORK, 16 steps, which lines of one to four bytes made 5 to 17 steps a
  // byte (25 MiB of LFs took 390 ms, 6M lines of `--` 470 ms; host, 2026-10-28). Now a step a byte
  // to scan, one to retain the text, one to step a line of dashes through the delimiter's states,
  // and a search a line past 16 bytes.
  it.each([
    ["bare LFs", "\n".repeat(400_000), "b"],
    ["short lines", "ab\r\n".repeat(100_000), "b"],
    ["lines of two dashes", "--\r\n".repeat(100_000), "b"],
    ["a short boundary with a byte after it", "--ax\r\n".repeat(100_000), "a"],
    [
      "dashes and the boundary's first letter",
      "--b\n".repeat(100_000),
      "b".repeat(60),
    ],
    [
      "the boundary with a byte too few",
      `--${"b".repeat(59)}\n`.repeat(10_000),
      "b".repeat(60),
    ],
  ])(
    "is a step per byte for a part of %s, the delimiter after them still found",
    (_, body, boundary) => {
      const raw = latin1Bytes(
        `Content-Type: multipart/mixed; boundary="${boundary}"${CRLF}${CRLF}--${boundary}${CRLF}${CRLF}${body}${CRLF}--${boundary}${CRLF}${CRLF}last${CRLF}--${boundary}--${CRLF}`
      );
      const meter = work(fixedChunks(raw, 64 * 1024));
      expect(meter.work).toBeLessThanOrEqual(3.5 * meter.input);
      expect(pushed(fixedChunks(raw, 64 * 1024))).toEqual(expected(raw));
    }
  );

  it("counts the lines of a quiet text body a step per byte, IMAP's line counts unchanged", () => {
    const raw = latin1Bytes(
      `Content-Type: text/plain${CRLF}${CRLF}${"\n".repeat(400_000)}`
    );
    const meter: ScanMeter = { held: 0, input: 0, work: 0 };
    meterScan(meter);
    let root;
    try {
      const scanner = pushScanner({ imap: true });
      for (const c of fixedChunks(raw, 64 * 1024)) {
        scanner.push(c);
      }
      ({ root } = scanner.end());
    } finally {
      meterScan(null);
    }
    expect(meter.work).toBeLessThanOrEqual(1.1 * meter.input);
    expect(root).toMatchObject({ imap: { lines: 400_000 } });
  });
});
