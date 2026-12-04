/* oxlint-disable no-bitwise -- the oracle is the bit-level lenient decoder */
// The native base64 path against the lenient decoder it stands in for: every way of decoding or
// counting base64 must give the bytes the lenient walk gives, and walk none of a well-formed part.
import { describe, expect, it } from "vitest";

import {
  decodeBase64,
  decodedSize,
  meterDecoders,
  partDecoder,
  sizeCounter,
} from "../src/part";
import type { DecoderMeter } from "../src/part";
import { base64, bytes, utf8 } from "./fixtures/build";
import { latin1Bytes, prng, randomChunks } from "./fixtures/generate";
import type { Rand } from "./fixtures/generate";

const ALPHABET =
  "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

const VALUE = new Int8Array(256).fill(-1);
for (const [i, c] of [...ALPHABET].entries()) {
  VALUE[c.codePointAt(0) ?? 0] = i;
}

/** The lenient decoder as it was before the native path: skip junk, `=` ends a group. */
const lenient = (input: Uint8Array): Uint8Array => {
  const out = new Uint8Array(input.length);
  let n = 0;
  let acc = 0;
  let bits = 0;
  for (const byte of input) {
    const v = VALUE[byte] as number;
    if (v < 0) {
      if (byte === 0x3d) {
        acc = 0;
        bits = 0;
      }
    } else {
      acc = ((acc << 6) | v) & 0xff_ff_ff;
      bits += 6;
      if (bits >= 8) {
        bits -= 8;
        out[n] = (acc >> bits) & 0xff;
        n += 1;
      }
    }
  }
  return out.subarray(0, n);
};

/** Byte equality without a deep diff of megabytes on failure. */
const same = (a: Uint8Array, b: Uint8Array): boolean =>
  a.length === b.length && a.every((x, i) => x === b[i]);

const streamed = (chunks: readonly Uint8Array[]): Uint8Array => {
  const decode = partDecoder("base64");
  const pieces = chunks.map((c, i) => decode(c, i === chunks.length - 1));
  const out = new Uint8Array(pieces.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of pieces) {
    out.set(p, at);
    at += p.length;
  }
  return out;
};

const counted = (chunks: readonly Uint8Array[]): number => {
  const counter = sizeCounter("base64");
  if (!counter) {
    throw new Error("no counter");
  }
  for (const c of chunks) {
    counter.take(c, 0, c.length);
  }
  return counter.finish(true);
};

const walked = (run: () => void): DecoderMeter => {
  const meter: DecoderMeter = { input: 0, walked: 0, work: 0 };
  meterDecoders(meter);
  try {
    run();
  } finally {
    meterDecoders(null);
  }
  return meter;
};

const pick = <T>(r: Rand, items: readonly T[]): T =>
  items[Math.floor(r() * items.length)] as T;

// Pieces of lenient base64: alphabet runs of every length (truncated groups), line breaks and
// white space of every kind, padding in odd places, and bytes outside the alphabet.
const TOKENS = [
  () => "QUJD",
  (r: Rand) => ALPHABET.slice(0, 1 + Math.floor(r() * 7)),
  () => "\r\n",
  () => "\n",
  () => "\r",
  () => " ",
  () => "\t",
  () => "\f",
  () => "=",
  () => "==",
  () => "\u0000",
  () => "\u0080",
  () => "ÿ",
  () => "*",
  () => "-",
  () => "\u000B",
];

/** Well-formed base64 of random bytes, then edited at a few random places. */
const fuzzed = (seed: number): Uint8Array => {
  const r = prng(seed);
  const length = Math.floor(r() * (r() < 0.02 ? 50_000 : 600));
  let s = base64(bytes(length, seed + 1));
  if (r() < 0.3) {
    s += "\r\n";
  }
  for (let edits = Math.floor(r() * 4); edits > 0; edits -= 1) {
    const at = Math.floor(r() * (s.length + 1));
    const cut = r() < 0.3 ? Math.floor(r() * 5) : 0;
    s = s.slice(0, at) + pick(r, TOKENS)(r) + s.slice(at + cut);
  }
  return latin1Bytes(s);
};

describe("native base64 decoding", () => {
  it("decodes and counts as the lenient walk does, however the input is shaped or cut", () => {
    for (let seed = 0; seed < 3000; seed += 1) {
      const input = fuzzed(seed);
      const expected = lenient(input);
      const r = prng(seed + 7);
      const chunks = randomChunks(input, r, Math.floor(r() * 6));
      const name = `seed ${seed}`;
      expect(same(decodeBase64(input), expected), name).toBe(true);
      expect(decodedSize(input, "base64"), name).toBe(expected.length);
      expect(same(streamed(chunks), expected), name).toBe(true);
      expect(counted(chunks), name).toBe(expected.length);
    }
  });

  it("matches the lenient walk around the native slice edge", () => {
    const body = base64(bytes(800_000, 3));
    const edge = 1024 * 1024;
    for (const junk of ["", "*", "=", "==", "é", " ", "\r\n"]) {
      for (let at = edge - 6; at <= edge + 6; at += 1) {
        const input = latin1Bytes(body.slice(0, at) + junk + body.slice(at));
        const expected = lenient(input);
        expect(same(decodeBase64(input), expected), `${junk} at ${at}`).toBe(
          true
        );
        expect(counted([input.subarray(0, 5), input.subarray(5)])).toBe(
          expected.length
        );
      }
    }
  });

  it("walks nothing of a well-formed part, and a few bytes per piece cut mid-group", () => {
    const input = utf8(`${base64(bytes(3_000_000, 5))}\r\n`);
    const r = prng(11);
    const chunks = randomChunks(input, r, 40);
    expect(
      walked(() => {
        decodeBase64(input);
        decodedSize(input, "base64");
      }).walked
    ).toBe(0);
    expect(walked(() => streamed(chunks)).walked).toBeLessThanOrEqual(
      8 * chunks.length
    );
    expect(walked(() => counted(chunks)).walked).toBeLessThanOrEqual(
      8 * chunks.length
    );
  });

  it("walks a malformed part at most once", () => {
    const body = base64(bytes(3_000_000, 6));
    for (const input of [
      // Every line padded, as some senders write it.
      utf8(body.replaceAll("\r\n", "=\r\n")),
      latin1Bytes(`${body.slice(0, 2_000_000)} ${body.slice(2_000_000)}`),
      latin1Bytes(`*${body}`),
    ]) {
      const chunks = randomChunks(input, prng(2), 10);
      for (const run of [
        () => decodeBase64(input),
        () => streamed(chunks),
        () => counted(chunks),
      ]) {
        expect(walked(run).walked).toBeLessThanOrEqual(input.length);
      }
    }
  });
});
