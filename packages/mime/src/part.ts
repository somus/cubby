// Part blobIds and transfer decoding for serving a body part.
//
// A part blobId is `p<hash>.<offset>.<length>.<enc>`: the stored message's hash, the byte
// offset and length of the part's encoded body within the raw message, and its transfer
// encoding. Serving the blob reads that byte range and undoes the transfer encoding. The
// charset is never converted: RFC 8621 defines a part's blob as its octets after the
// Content-Transfer-Encoding is decoded.

import type { BodyPart, TransferEncoding } from "@cubby/model";

const ENCODINGS: ReadonlySet<string> = new Set<TransferEncoding>([
  "7bit",
  "8bit",
  "base64",
  "qp",
]);
const HASH = /^[a-z0-9]+$/u;
// Canonical decimal: no sign, no leading zeros, so each part has exactly one blobId.
const UINT = /^(?:0|[1-9][0-9]*)$/u;

export interface PartRef {
  encoding: TransferEncoding;
  hash: string;
  length: number;
  offset: number;
}

/** Forms the blobId of a body part of the message stored under `hash`. */
export const encodePartBlobId = (
  hash: string,
  part: Pick<BodyPart, "offset" | "length" | "encoding">
): string => `p${hash}.${part.offset}.${part.length}.${part.encoding}`;

/** Parses a part blobId. Returns null when `id` is not a well-formed part blobId. */
export const decodePartBlobId = (id: string): PartRef | null => {
  if (!id.startsWith("p")) {
    return null;
  }
  const fields = id.slice(1).split(".");
  if (fields.length !== 4) {
    return null;
  }
  const [hash, offset, length, encoding] = fields as [
    string,
    string,
    string,
    string,
  ];
  const wellFormed =
    HASH.test(hash) &&
    UINT.test(offset) &&
    UINT.test(length) &&
    ENCODINGS.has(encoding);
  if (!wellFormed) {
    return null;
  }
  const off = Number(offset);
  const len = Number(length);
  if (!(Number.isSafeInteger(off) && Number.isSafeInteger(len))) {
    return null;
  }
  return {
    encoding: encoding as TransferEncoding,
    hash,
    length: len,
    offset: off,
  };
};

const B64 = new Int8Array(256).fill(-1);
for (const [i, c] of [
  ..."ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/",
].entries()) {
  B64[c.codePointAt(0) ?? 0] = i;
}
const EQUALS = 0x3d;
const CR = 0x0d;
const LF = 0x0a;
const SP = 0x20;
const TAB = 0x09;

/* oxlint-disable no-bitwise -- base64 and quoted-printable decoding are bit manipulation */

/** The bits of a base64 group read so far, carried from one piece of input to the next. */
interface Base64State {
  acc: number;
  bits: number;
}

/**
 * One pass over base64 input from `state`, writing into `out` when given; returns the decoded
 * length and leaves `state` where the input ended.
 */
const base64Walk = (
  bytes: Uint8Array,
  out: Uint8Array | null,
  state: Base64State
): number => {
  let { acc, bits } = state;
  let n = 0;
  // oxlint-disable-next-line typescript/prefer-for-of -- an iterator over a 25 MiB part takes 2.5 times as long
  for (let i = 0; i < bytes.length; i += 1) {
    const byte = bytes[i] as number;
    const v = B64[byte] as number;
    if (v < 0) {
      if (byte === EQUALS) {
        acc = 0;
        bits = 0;
      }
      continue;
    }
    acc = ((acc << 6) | v) & 0xff_ff_ff;
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      if (out) {
        out[n] = (acc >> bits) & 0xff;
      }
      n += 1;
    }
  }
  state.acc = acc;
  state.bits = bits;
  return n;
};

/** Bytes given to the piece decoders, and bytes they walked or copied to decode them. */
export interface DecoderMeter {
  input: number;
  /** Base64 bytes any decoder walked a byte at a time, not decoded natively. */
  walked: number;
  work: number;
}

let meter: DecoderMeter | null = null;

/**
 * Counts the piece decoders' work into `counter` until called with null, so tests can check that
 * each input byte costs a bounded amount of work however the input is shaped. Unset, a piece
 * costs one null check. Only the piece decoders' loops that call `spend` are counted, so the
 * bound covers those alone; a new pass over the input must call it too, or the meter will not
 * see it. `walked` counts every base64 decode, piece decoder or not.
 */
export const meterDecoders = (counter: DecoderMeter | null): void => {
  meter = counter;
};

const walk = (
  bytes: Uint8Array,
  out: Uint8Array | null,
  state: Base64State
): number => {
  if (meter) {
    meter.walked += bytes.length;
  }
  return base64Walk(bytes, out, state);
};

// Per byte: 1 for a character of the base64 alphabet, 8 for `=` and 0 for any other, so four bytes
// sum to more than 4 only with an `=` among them.
const COUNTED = Uint8Array.from(B64, (v, byte) => {
  if (v >= 0) {
    return 1;
  }
  return byte === EQUALS ? 8 : 0;
});

const NO_WORDS = new Uint32Array();

/** Bits held and bytes counted, as `base64Walk` keeps them without decoding. */
interface Count {
  bits: number;
  n: number;
}

/** Adds `chars` characters of the alphabet to `count`: 6 bits each, a byte for every 8. */
const addChars = (count: Count, chars: number): void => {
  const bits = count.bits + 6 * chars;
  count.n += Math.floor(bits / 8);
  count.bits = bits % 8;
};

/** Counts `bytes[from, to)` a byte at a time: `=` drops the bits held. */
const countBytes = (
  bytes: Uint8Array,
  from: number,
  to: number,
  count: Count
): void => {
  for (let i = from; i < to; i += 1) {
    const c = COUNTED[bytes[i] as number] as number;
    if (c === 8) {
      count.bits = 0;
    } else {
      addChars(count, c);
    }
  }
};

/**
 * What `base64Walk` counts from `state`, decoding nothing, a 32-bit word at a time: a word without
 * `=` adds its characters, one with `=` is counted a byte at a time. It allocates nothing per byte.
 * Measured on Node 26, 2026-10-23: the native decoder takes a string as large as its input, and
 * counting a 25 MiB attachment with it as Email/copy streams the message filled V8's young
 * generation with 32 MiB of those strings, where the walk left 1.5 MiB. And `indexOf` finds `=`
 * in 14 MiB in 0.4 ms on a Node Buffer but 10 ms on a Uint8Array, longer than this whole count.
 */
const base64Count = (bytes: Uint8Array, state: Base64State): number => {
  const count: Count = { bits: state.bits, n: 0 };
  const head = Math.min(bytes.length, (4 - (bytes.byteOffset % 4)) % 4);
  const words = Math.floor((bytes.length - head) / 4);
  countBytes(bytes, 0, head, count);
  // Past `head` the bytes are 4-aligned, unless they end first, with no word to read.
  const view =
    words > 0
      ? new Uint32Array(bytes.buffer, bytes.byteOffset + head, words)
      : NO_WORDS;
  let held = 0;
  // oxlint-disable-next-line typescript/prefer-for-of -- as in base64Walk, the iterator is slower
  for (let k = 0; k < words; k += 1) {
    const w = view[k] as number;
    const c =
      (COUNTED[w & 0xff] as number) +
      (COUNTED[(w >>> 8) & 0xff] as number) +
      (COUNTED[(w >>> 16) & 0xff] as number) +
      (COUNTED[w >>> 24] as number);
    if (c > 4) {
      addChars(count, held);
      held = 0;
      countBytes(bytes, head + 4 * k, head + 4 * k + 4, count);
    } else {
      held += c;
    }
  }
  addChars(count, held);
  countBytes(bytes, head + 4 * words, bytes.length, count);
  state.bits = count.bits;
  return count.n;
};

// Input per native decode, so its string stays under a few MiB.
const SLICE = 1024 * 1024;
// The "latin1" label is windows-1252 (WHATWG Encoding): bytes below 0x80 keep their code points
// and every other byte becomes a character outside the base64 alphabet.
const chars = new TextDecoder("latin1");

/** Room for what `length` base64 bytes decode to, with up to three characters carried in. */
const base64Room = (length: number): number => Math.floor((length * 3) / 4) + 1;

/** Where the group left open with `bits` held ends: after its last character or an `=`. */
const groupEnd = (bytes: Uint8Array, from: number, bits: number): number => {
  // 6, 4 or 2 bits held: 1, 2 or 3 of the group's 4 characters read.
  let need = bits / 2;
  for (let i = from; i < bytes.length; i += 1) {
    const byte = bytes[i] as number;
    if (byte === EQUALS) {
      return i + 1;
    }
    if ((B64[byte] as number) >= 0) {
      need -= 1;
      if (need === 0) {
        return i + 1;
      }
    }
  }
  return bytes.length;
};

/**
 * Decodes whole groups of `slice` natively into `into`, stopping before a group the slice leaves
 * unfinished; null when the native decoder rejects the slice (a byte outside the alphabet and
 * ASCII white space, or `=` before its end).
 */
const nativeGroups = (
  slice: Uint8Array,
  into: Uint8Array
): { read: number; written: number } | null => {
  try {
    // Uint8Array.prototype.setFromBase64 is in workerd 1.20261012 (checked 2026-10-23).
    return into.setFromBase64(chars.decode(slice), {
      lastChunkHandling: "stop-before-partial",
    });
  } catch (error) {
    if (error instanceof SyntaxError) {
      return null;
    }
    throw error;
  }
};

/**
 * Decodes the slice of `bytes` from `at` natively into `into`; returns what it wrote and the
 * bytes `[from, end)` left to walk after it: the unfinished group the last slice ends with, a
 * slice holding no whole group (which would otherwise never move on), or a slice the native
 * decoder rejects.
 */
const nativeSlice = (
  bytes: Uint8Array,
  at: number,
  into: Uint8Array
): { end: number; from: number; written: number } => {
  const end = Math.min(at + SLICE, bytes.length);
  const done = nativeGroups(bytes.subarray(at, end), into);
  if (done === null) {
    return { end, from: at, written: 0 };
  }
  const from = at + done.read;
  const whole = done.read > 0 && end < bytes.length;
  return { end: whole ? from : end, from, written: done.written };
};

/**
 * `base64Walk` from `state`, writing into `out` (with `base64Room` of `bytes`). A slice up to
 * SLICE bytes is decoded natively when the native decoder takes it, which then decodes it as
 * `base64Walk` would; a slice it rejects is walked from the same state, so lenient input decodes
 * as before. A group left open between slices is finished by walking.
 */
const base64Run = (
  bytes: Uint8Array,
  out: Uint8Array,
  state: Base64State
): number => {
  let n = 0;
  let i = 0;
  while (i < bytes.length) {
    let from = i;
    let end = 0;
    if (state.bits === 0) {
      const slice = nativeSlice(bytes, i, out.subarray(n));
      ({ from, end } = slice);
      n += slice.written;
    } else {
      end = groupEnd(bytes, i, state.bits);
    }
    n += walk(bytes.subarray(from, end), out.subarray(n), state);
    i = end;
  }
  return n;
};

const hexNibble = (c: number): number => {
  if (c >= 0x30 && c <= 0x39) {
    return c - 0x30;
  }
  const lower = c | 0x20;
  if (lower >= 0x61 && lower <= 0x66) {
    return lower - 0x61 + 10;
  }
  return -1;
};

/** The byte an `=XX` escape at `bytes[i]` stands for, or -1 when none ends before `end`. */
const qpEscape = (bytes: Uint8Array, i: number, end: number): number => {
  if (bytes[i] !== EQUALS || i + 2 >= end) {
    return -1;
  }
  const hi = hexNibble(bytes[i + 1] ?? 0);
  const lo = hi >= 0 ? hexNibble(bytes[i + 2] ?? 0) : -1;
  return lo >= 0 ? (hi << 4) | lo : -1;
};

/**
 * Writes the decoded escapes and literals of one QP line `bytes[start, end)` into `out` when
 * given; returns the new length.
 */
const qpLine = (
  bytes: Uint8Array,
  start: number,
  end: number,
  out: Uint8Array | null,
  at: number
): number => {
  let n = at;
  for (let i = start; i < end; i += 1) {
    const escaped = qpEscape(bytes, i, end);
    if (out) {
      out[n] = escaped >= 0 ? escaped : (bytes[i] as number);
    }
    i += escaped >= 0 ? 2 : 0;
    n += 1;
  }
  return n;
};

/* oxlint-enable no-bitwise */

/**
 * Lenient base64: characters outside the alphabet are skipped, and `=` ends a unit, so
 * bodies whose every line is padded decode correctly. A trailing group of one character
 * carries no byte and is dropped. Matches postal-mime's decoder.
 */
export const decodeBase64 = (bytes: Uint8Array): Uint8Array => {
  const out = new Uint8Array(base64Room(bytes.length));
  // A view, not a copy: a whole attachment copied would hold it twice at once.
  return out.subarray(0, base64Run(bytes, out, { acc: 0, bits: 0 }));
};

const isWsp = (c: number | undefined): boolean => c === SP || c === TAB;

/**
 * The QP line `bytes[pos, lf)` without its break (CRs before the LF belong to it) and trailing
 * white space: where its content ends and where its break starts.
 */
const qpLineBounds = (
  bytes: Uint8Array,
  pos: number,
  lf: number
): { breakStart: number; end: number } => {
  let end = lf;
  while (end > pos && bytes[end - 1] === CR) {
    end -= 1;
  }
  const breakStart = end;
  while (end > pos && isWsp(bytes[end - 1])) {
    end -= 1;
  }
  return { breakStart, end };
};

// One pass over quoted-printable input, writing into `out` when given; returns the decoded length.
const qpWalk = (bytes: Uint8Array, out: Uint8Array | null): number => {
  let n = 0;
  let pos = 0;
  while (pos < bytes.length) {
    const found = bytes.indexOf(LF, pos);
    const lf = found === -1 ? bytes.length : found;
    const { breakStart, end } = qpLineBounds(bytes, pos, lf);
    const soft = end > pos && bytes[end - 1] === EQUALS;
    n = qpLine(bytes, pos, soft ? end - 1 : end, out, n);
    if (found !== -1 && !soft) {
      out?.set(bytes.subarray(breakStart, lf + 1), n);
      n += lf + 1 - breakStart;
    }
    pos = lf + 1;
  }
  return n;
};

/**
 * Quoted-printable per RFC 2045 §6.7: `=XX` escapes, `=` at the end of a line is a soft
 * break, trailing white space on a line is dropped, and an invalid escape is kept as
 * literal text. Hard line breaks keep the bytes they were sent with (CRLF or LF).
 */
export const decodeQuotedPrintable = (bytes: Uint8Array): Uint8Array => {
  const out = new Uint8Array(bytes.length);
  return out.slice(0, qpWalk(bytes, out));
};

/**
 * Undoes the transfer encoding of a part body. `bytes` is the encoded body exactly as
 * located by its offset and length. 7bit and 8bit are returned unchanged (same buffer).
 */
export const decodePart = (
  bytes: Uint8Array,
  encoding: TransferEncoding
): Uint8Array => {
  switch (encoding) {
    case "base64": {
      return decodeBase64(bytes);
    }
    case "qp": {
      return decodeQuotedPrintable(bytes);
    }
    default: {
      return bytes;
    }
  }
};

const spend = (input: number, work: number): void => {
  if (meter) {
    meter.input += input;
    meter.work += work;
  }
};

// What a piece of filler decodes to; empty, so no caller can change it.
const NOTHING = new Uint8Array();

/** A base64 decoder for input in pieces: the bits of an unfinished group carry over. */
const base64Stream = (): ((chunk: Uint8Array) => Uint8Array) => {
  const state: Base64State = { acc: 0, bits: 0 };
  return (chunk) => {
    // At most twice: decoded natively, then walked where the native decoder rejects it.
    spend(chunk.length, 2 * chunk.length);
    const out = new Uint8Array(base64Room(chunk.length));
    const n = base64Run(chunk, out, state);
    return n === 0 ? NOTHING : out.slice(0, n);
  };
};

/**
 * Whether the byte at `i` of the held quoted-printable tail can still change meaning with more
 * input: white space or a CR (which a line break may turn into trailing white space or part of
 * the break), `=` (a soft break or an escape), or the hex digit after `=`.
 */
const qpPending = (byte: number, before: number | undefined): boolean =>
  isWsp(byte) || byte === CR || byte === EQUALS || before === EQUALS;

const joinBytes = (pieces: readonly Uint8Array[]): Uint8Array => {
  if (pieces.length === 1) {
    return pieces[0] as Uint8Array;
  }
  let length = 0;
  for (const p of pieces) {
    length += p.length;
  }
  const out = new Uint8Array(length);
  let at = 0;
  for (const p of pieces) {
    out.set(p, at);
    at += p.length;
  }
  return out;
};

/**
 * Where a piece of quoted-printable input without a line break can be cut: before its tail of
 * bytes that more input may still change (`qpPending`). `before1` and `before2` are the two bytes
 * held before the piece. 0 when the whole piece is such a tail.
 */
const qpPieceCut = (
  chunk: Uint8Array,
  before1: number | undefined,
  before2: number | undefined
): number => {
  const at = (i: number): number | undefined => {
    if (i >= 0) {
      return chunk[i];
    }
    return i === -1 ? before1 : before2;
  };
  let cut = chunk.length;
  while (cut > 0 && qpPending(chunk[cut - 1] as number, at(cut - 2))) {
    cut -= 1;
  }
  return cut;
};

/**
 * The most bytes of an unsettled quoted-printable tail held between pieces. RFC 2045 lines are
 * at most 76 characters; a longer run of white space, CRs and `=` with no line break is kept
 * as text, all but its last two bytes, where decoding the whole part would have dropped it as
 * trailing white space if a line break followed. Holding it all instead would keep up to the
 * whole part (25 MiB of spaces) in memory.
 */
export const QP_HELD_MAX = 4 * 1024;

/** Decodes quoted-printable bytes in the middle of a line: escapes only, nothing trimmed. */
const qpLiteral = (bytes: Uint8Array): Uint8Array => {
  const out = new Uint8Array(bytes.length);
  return out.subarray(0, qpLine(bytes, 0, bytes.length, out, 0));
};

/**
 * A quoted-printable decoder for input in pieces. Input is decoded up to the tail that more
 * input may still change (white space, CRs, `=` or `=X` after the last line break), which is
 * held. Only each new piece is scanned, and the held tail is at most QP_HELD_MAX bytes, so every
 * byte costs a bounded amount of work and memory, however the input is shaped.
 */
const qpStream = (): ((chunk: Uint8Array, end: boolean) => Uint8Array) => {
  let held: Uint8Array[] = [];
  let heldLength = 0;
  let before1: number | undefined;
  let before2: number | undefined;
  return (chunk, end) => {
    // The piece is scanned once for its cut point.
    spend(chunk.length, chunk.length);
    // After the last line break only the bytes more input may still change are held, so a
    // held tail is never more than a run of such bytes, which holds no complete escape.
    const lf = chunk.lastIndexOf(LF);
    const pieceCut =
      lf === -1
        ? qpPieceCut(chunk, before1, before2)
        : lf + 1 + qpPieceCut(chunk.subarray(lf + 1), LF, chunk[lf - 1]);
    const cut = end ? chunk.length : pieceCut;
    if (chunk.length > 0) {
      before2 = chunk.length > 1 ? chunk.at(-2) : before1;
      before1 = chunk.at(-1);
    }
    let out: Uint8Array = new Uint8Array();
    if (cut > 0 || end) {
      const settled = joinBytes([...held, chunk.subarray(0, cut)]);
      // Joined (the held tail copied in front), then decoded.
      spend(0, heldLength + settled.length);
      out = decodeQuotedPrintable(settled);
      held = [];
      heldLength = 0;
    }
    if (cut < chunk.length) {
      spend(0, chunk.length - cut);
      held.push(chunk.slice(cut));
      heldLength += chunk.length - cut;
    }
    if (heldLength <= QP_HELD_MAX) {
      return out;
    }
    const tail = joinBytes(held);
    // Joined, then decoded as text.
    spend(0, 2 * tail.length);
    held = [tail.slice(-2)];
    heldLength = 2;
    return joinBytes([out, qpLiteral(tail.subarray(0, -2))]);
  };
};

/**
 * Undoes a transfer encoding piece by piece. Each call takes the next encoded bytes and returns
 * what they decode to; `end` marks the last piece and flushes it. The pieces decode to the same
 * bytes as `decodePart` of the whole, and each input byte costs a bounded amount of work, however
 * the input is split or shaped.
 */
export const partDecoder = (
  encoding: TransferEncoding
): ((chunk: Uint8Array, end: boolean) => Uint8Array) => {
  if (encoding === "base64") {
    const decode = base64Stream();
    return (chunk) => decode(chunk);
  }
  if (encoding === "qp") {
    return qpStream();
  }
  return (chunk) => chunk;
};

/** Size in bytes of the decoded part, counted without writing the decoded bytes. */
export const decodedSize = (
  bytes: Uint8Array,
  encoding: TransferEncoding
): number => {
  switch (encoding) {
    case "base64": {
      return base64Count(bytes, { acc: 0, bits: 0 });
    }
    case "qp": {
      return qpWalk(bytes, null);
    }
    default: {
      return bytes.length;
    }
  }
};

/**
 * Counts a part's decoded size from its encoded bytes taken a piece at a time, as `decodedSize`
 * counts the whole part. The state at the start of a line can be saved and restored, so a line
 * taken before it turned out to be a delimiter can be given back.
 */
export interface SizeCounter {
  /** Takes the next encoded bytes, `bytes[from, to)`. */
  take: (bytes: Uint8Array, from: number, to: number) => void;
  /** The state after the last line break taken. */
  mark: () => number[];
  restore: (state: readonly number[]) => void;
  /**
   * The decoded size of the bytes taken. With `lastLine`, the bytes after the last line break
   * taken are the part's last line; without it, they are none and that line break is not the
   * part's (it belongs to a delimiter).
   */
  finish: (lastLine: boolean) => number;
}

const base64Counter = (): SizeCounter => {
  const state: Base64State = { acc: 0, bits: 0 };
  let n = 0;
  return {
    finish: () => n,
    mark: () => [state.acc, state.bits, n],
    restore: ([acc = 0, bits = 0, size = 0]) => {
      state.acc = acc;
      state.bits = bits;
      n = size;
    },
    take: (bytes, from, to) => {
      n += base64Count(bytes.subarray(from, to), state);
    },
  };
};

const isHex = (c: number): boolean => hexNibble(c) >= 0;

/**
 * Quoted-printable sizes as `qpWalk` counts them, a byte at a time. A line's trailing white
 * space and CRs, a pending `=` and a pending `=X` are held as counts until a later byte or the
 * line's end settles them, so a line of any length costs constant memory.
 */
const qpCounter = (): SizeCounter => {
  // Lines before the current one, without the last one's line break.
  let settled = 0;
  // The last line's hard line break (its CRs and LF), when it has one.
  let lineBreak = 0;
  // The current line: bytes counted so far, white space and CRs held at its end, whether an
  // `=` precedes them, and an escape in progress (1: `=`, 2: `=X`).
  let line = 0;
  let ws = 0;
  let cr = 0;
  let softEq = false;
  let escape = 0;
  // Whether the current line has bytes, taken a byte at a time.
  let begun = false;
  const flushHeld = (): void => {
    line += Number(softEq) + ws + cr;
    softEq = false;
    ws = 0;
    cr = 0;
  };
  /** Takes `b` into an escape in progress; returns whether it was used up. */
  const settleEscape = (b: number): boolean => {
    const was = escape;
    escape = 0;
    if (was === 1 && isHex(b)) {
      escape = 2;
      return true;
    }
    if (was === 1) {
      // The `=` is a soft line break if only white space follows it on the line.
      softEq = true;
    } else if (was === 2) {
      // `=XY` is one byte; `=X` and anything else are two.
      line += isHex(b) ? 1 : 2;
      return isHex(b);
    }
    return false;
  };
  const byte = (b: number): void => {
    begun = true;
    if (settleEscape(b)) {
      return;
    }
    if (b === SP || b === TAB) {
      if (cr > 0) {
        flushHeld();
      }
      ws += 1;
    } else if (b === CR) {
      cr += 1;
    } else {
      flushHeld();
      if (b === EQUALS) {
        escape = 1;
      } else {
        line += 1;
      }
    }
  };
  const endLine = (hasBreak: boolean): void => {
    let soft = softEq;
    if (escape === 1) {
      soft = true;
    } else if (escape === 2) {
      line += 2;
    }
    settled += lineBreak + line;
    lineBreak = hasBreak && !soft ? cr + 1 : 0;
    line = 0;
    ws = 0;
    cr = 0;
    softEq = false;
    escape = 0;
    begun = false;
  };
  /** Counts the whole lines of `bytes[from, to)` as qpWalk does; returns where the last ends. */
  const wholeLines = (bytes: Uint8Array, from: number, to: number): number => {
    let i = from;
    for (let lf = bytes.indexOf(LF, i); lf !== -1 && lf < to;) {
      const { breakStart, end } = qpLineBounds(bytes, i, lf);
      const soft = end > i && bytes[end - 1] === EQUALS;
      settled += lineBreak + qpLine(bytes, i, soft ? end - 1 : end, null, 0);
      lineBreak = soft ? 0 : lf + 1 - breakStart;
      i = lf + 1;
      lf = bytes.indexOf(LF, i);
    }
    return i;
  };
  return {
    finish: (lastLine) => {
      if (!lastLine) {
        return settled;
      }
      endLine(false);
      return settled;
    },
    mark: () => [settled, lineBreak],
    restore: ([s = 0, b = 0]) => {
      settled = s;
      lineBreak = b;
      line = 0;
      ws = 0;
      cr = 0;
      softEq = false;
      escape = 0;
      begun = false;
    },
    take: (bytes, from, to) => {
      let i = from;
      if (begun) {
        // A line begun in an earlier piece goes on a byte at a time to its LF.
        const lf = bytes.indexOf(LF, i);
        const stop = lf === -1 || lf >= to ? to : lf;
        for (; i < stop; i += 1) {
          byte(bytes[i] as number);
        }
        if (stop === to) {
          return;
        }
        endLine(true);
        i = stop + 1;
      }
      const view = to === bytes.length ? bytes : bytes.subarray(0, to);
      // A line that starts and ends here is counted whole; the rest begins a line.
      for (i = wholeLines(view, i, to); i < to; i += 1) {
        byte(bytes[i] as number);
      }
    },
  };
};

/** A size counter for `encoding`; 7bit and 8bit parts are as long as their bytes. */
export const sizeCounter = (encoding: TransferEncoding): SizeCounter | null => {
  if (encoding === "base64") {
    return base64Counter();
  }
  return encoding === "qp" ? qpCounter() : null;
};

/** A charset label as TextDecoder takes it; Bun's types list the labels, Workers' take any string. */
type Label = ConstructorParameters<typeof TextDecoder>[0];

/** Every label of the Encoding Standard (https://encoding.spec.whatwg.org/encodings.json, 2026-10-29). */
const LABELS: ReadonlySet<string> = new Set(
  `
unicode-1-1-utf-8 unicode11utf8 unicode20utf8 utf-8 utf8 x-unicode20utf8 866 cp866 csibm866 ibm866 csisolatin2
iso-8859-2 iso-ir-101 iso8859-2 iso88592 iso_8859-2 iso_8859-2:1987 l2 latin2 csisolatin3 iso-8859-3
iso-ir-109 iso8859-3 iso88593 iso_8859-3 iso_8859-3:1988 l3 latin3 csisolatin4 iso-8859-4 iso-ir-110 iso8859-4
iso88594 iso_8859-4 iso_8859-4:1988 l4 latin4 csisolatincyrillic cyrillic iso-8859-5 iso-ir-144 iso8859-5
iso88595 iso_8859-5 iso_8859-5:1988 arabic asmo-708 csiso88596e csiso88596i csisolatinarabic ecma-114
iso-8859-6 iso-8859-6-e iso-8859-6-i iso-ir-127 iso8859-6 iso88596 iso_8859-6 iso_8859-6:1987 csisolatingreek
ecma-118 elot_928 greek greek8 iso-8859-7 iso-ir-126 iso8859-7 iso88597 iso_8859-7 iso_8859-7:1987
sun_eu_greek csiso88598e csisolatinhebrew hebrew iso-8859-8 iso-8859-8-e iso-ir-138 iso8859-8 iso88598
iso_8859-8 iso_8859-8:1988 visual csiso88598i iso-8859-8-i logical csisolatin6 iso-8859-10 iso-ir-157
iso8859-10 iso885910 l6 latin6 iso-8859-13 iso8859-13 iso885913 iso-8859-14 iso8859-14 iso885914 csisolatin9
iso-8859-15 iso8859-15 iso885915 iso_8859-15 l9 iso-8859-16 cskoi8r koi koi8 koi8-r koi8_r koi8-ru koi8-u
csmacintosh mac macintosh x-mac-roman dos-874 iso-8859-11 iso8859-11 iso885911 tis-620 windows-874 cp1250
windows-1250 x-cp1250 cp1251 windows-1251 x-cp1251 ansi_x3.4-1968 ascii cp1252 cp819 csisolatin1 ibm819
iso-8859-1 iso-ir-100 iso8859-1 iso88591 iso_8859-1 iso_8859-1:1987 l1 latin1 us-ascii windows-1252 x-cp1252
cp1253 windows-1253 x-cp1253 cp1254 csisolatin5 iso-8859-9 iso-ir-148 iso8859-9 iso88599 iso_8859-9
iso_8859-9:1989 l5 latin5 windows-1254 x-cp1254 cp1255 windows-1255 x-cp1255 cp1256 windows-1256 x-cp1256
cp1257 windows-1257 x-cp1257 cp1258 windows-1258 x-cp1258 x-mac-cyrillic x-mac-ukrainian chinese csgb2312
csiso58gb231280 gb2312 gb_2312 gb_2312-80 gbk iso-ir-58 x-gbk gb18030 big5 big5-hkscs cn-big5 csbig5 x-x-big5
cseucpkdfmtjapanese euc-jp x-euc-jp csiso2022jp iso-2022-jp csshiftjis ms932 ms_kanji shift-jis shift_jis sjis
windows-31j x-sjis cseuckr csksc56011987 euc-kr iso-ir-149 korean ks_c_5601-1987 ks_c_5601-1989 ksc5601
ksc_5601 windows-949 csiso2022kr hz-gb-2312 iso-2022-cn iso-2022-cn-ext iso-2022-kr replacement unicodefffe
utf-16be csunicode iso-10646-ucs-2 ucs-2 unicode unicodefeff utf-16 utf-16le x-user-defined
`
    .trim()
    .split(/\s+/u)
);

/** The listed labels the runtime refused once. */
const refused = new Set<string>();

/**
 * A new decoder of a charset label (a streaming one keeps state); null for a label the Encoding
 * Standard does not define or the runtime refuses, and the caller falls back. A refused label
 * throws, and each throw took about 46 µs in workerd, so a header block of 2 KB of encoded words
 * in an unknown charset took 6.6 ms to decode (2026-10-29): only listed labels are tried, and one
 * refused is not tried again.
 */
const decoderFor = (charset: string): TextDecoder | null => {
  const label = charset.trim().toLowerCase();
  if (!LABELS.has(label) || refused.has(label)) {
    return null;
  }
  try {
    return new TextDecoder(label as Label);
  } catch {
    refused.add(label);
    return null;
  }
};

const utf8 = new TextDecoder("utf-8");
// Resolved on first use. If the runtime lacks windows-1252, bytes map to Latin-1 code points.
let win1252: TextDecoder | null | undefined;

/** One character per byte (code points 0-255), so the string maps back to the exact bytes. */
export const latin1 = (bytes: Uint8Array): string => {
  let out = "";
  for (const b of bytes) {
    out += String.fromCodePoint(b);
  }
  return out;
};

// The range a UTF-8 sequence's second byte must fall in, by lead byte (WHATWG Encoding,
// "UTF-8 decoder"): narrower after E0, ED, F0 and F4, which excludes overlong forms,
// surrogates and code points above U+10FFFF.
const secondByte = (lead: number): [number, number] => {
  switch (lead) {
    case 0xe0: {
      return [0xa0, 0xbf];
    }
    case 0xed: {
      return [0x80, 0x9f];
    }
    case 0xf0: {
      return [0x90, 0xbf];
    }
    case 0xf4: {
      return [0x80, 0x8f];
    }
    default: {
      return [0x80, 0xbf];
    }
  }
};

/** Bytes in the sequence a lead byte starts, or 0 when it cannot start one. */
const sequenceLength = (lead: number): number => {
  if (lead < 0x80) {
    return 1;
  }
  if (lead >= 0xc2 && lead <= 0xdf) {
    return 2;
  }
  if (lead >= 0xe0 && lead <= 0xef) {
    return 3;
  }
  return lead >= 0xf0 && lead <= 0xf4 ? 4 : 0;
};

const isTrailByte = (c: number | undefined): boolean =>
  c !== undefined && c >= 0x80 && c <= 0xbf;

/** Length of the well-formed UTF-8 sequence at `bytes[i]`, or 0 when none ends by `end`. */
const sequenceAt = (bytes: Uint8Array, i: number, end: number): number => {
  const lead = bytes[i] as number;
  const n = sequenceLength(lead);
  if (n < 2) {
    return n;
  }
  const [lo, hi] = secondByte(lead);
  const second = bytes[i + 1] as number;
  if (i + n > end || second < lo || second > hi) {
    return 0;
  }
  for (let k = i + 2; k < i + n; k += 1) {
    if (!isTrailByte(bytes[k])) {
      return 0;
    }
  }
  return n;
};

/**
 * Whether `bytes[start, end)` are well-formed UTF-8, as a fatal TextDecoder judges them.
 * Reads the bytes without decoding them, so a block of any size costs no string.
 */
export const isUtf8 = (
  bytes: Uint8Array,
  start = 0,
  end = bytes.length
): boolean => {
  for (let i = start; i < end;) {
    // ASCII in place: through `sequenceAt`, a 24 MiB header took 68 ms (host, Bun 1.4.4, 2026-10-28).
    if ((bytes[i] as number) < 0x80) {
      i += 1;
      continue;
    }
    const n = sequenceAt(bytes, i, end);
    if (n === 0) {
      return false;
    }
    i += n;
  }
  return true;
};

/**
 * `isUtf8` over bytes taken a piece at a time: the bytes the open sequence still needs, the range
 * the next one must fall in, and whether every byte so far fits. A plain array, so the state is
 * copied to be saved.
 */
export type Utf8Walk = [need: number, lo: number, hi: number, ok: number];

export const utf8Walk = (): Utf8Walk => [0, 0x80, 0xbf, 1];

/** Walks `bytes[from, to)` from `state`. */
export const utf8Step = (
  state: Utf8Walk,
  bytes: Uint8Array,
  from: number,
  to: number
): void => {
  let [need, lo, hi, ok] = state;
  for (let i = from; i < to && ok === 1; i += 1) {
    const b = bytes[i] as number;
    if (need === 0) {
      const n = sequenceLength(b);
      if (n === 0) {
        ok = 0;
      } else if (n > 1) {
        [lo, hi] = secondByte(b);
        need = n - 1;
      }
    } else if (b < lo || b > hi) {
      ok = 0;
    } else {
      lo = 0x80;
      hi = 0xbf;
      need -= 1;
    }
  }
  state[0] = need;
  state[1] = lo;
  state[2] = hi;
  state[3] = ok;
};

/** Whether the bytes walked are well-formed UTF-8, no sequence left open. */
export const utf8Ends = (state: Utf8Walk): boolean =>
  state[3] === 1 && state[0] === 0;

/**
 * The bytes as UTF-8 text when `asUtf8`, otherwise as windows-1252 (legacy 8-bit mail). The
 * caller decides, so a slice of a block can be decoded as the whole block is judged.
 */
export const decodeUtf8OrLatinAs = (
  bytes: Uint8Array,
  asUtf8: boolean
): string => {
  if (asUtf8) {
    return utf8.decode(bytes);
  }
  if (win1252 === undefined) {
    win1252 = decoderFor("windows-1252");
  }
  return win1252 ? win1252.decode(bytes) : latin1(bytes);
};

/** UTF-8 when the bytes are valid UTF-8, otherwise windows-1252 (legacy 8-bit mail). */
export const decodeUtf8OrLatin = (bytes: Uint8Array): string =>
  decodeUtf8OrLatinAs(bytes, isUtf8(bytes));

/** One decoder per label for whole decodes, which keep no state between calls; null if refused. */
const wholeDecoders = new Map<string, TextDecoder | null>();

/**
 * The shared decoder of a label for `decode` without `stream`. Making one per call cost each short
 * encoded word in a CJK charset its constructor (ADR 0048); the map holds at most the listed labels.
 */
const wholeDecoderFor = (charset: string): TextDecoder | null => {
  const label = charset.trim().toLowerCase();
  let decoder = wholeDecoders.get(label);
  if (decoder === undefined) {
    decoder = decoderFor(label);
    if (LABELS.has(label)) {
      wholeDecoders.set(label, decoder);
    }
  }
  return decoder;
};

/**
 * Decodes decoded part bytes to text in `charset`. An absent or unknown charset falls back
 * to UTF-8, or windows-1252 when the bytes are not valid UTF-8.
 */
export const decodeCharset = (
  bytes: Uint8Array,
  charset: string | null
): string => {
  const decoder = charset ? wholeDecoderFor(charset) : null;
  return decoder ? decoder.decode(bytes) : decodeUtf8OrLatin(bytes);
};

/**
 * Decodes a part's text piece by piece as `decodeCharset` decodes the whole part: each call
 * takes the next transfer-decoded bytes, `end` marking the last, and a character split between
 * pieces is joined. Without a known charset the choice of UTF-8 or windows-1252 depends on the
 * whole part, so `wholeIsUtf8` is asked then, and only then.
 */
export const charsetStream = (
  charset: string | null,
  wholeIsUtf8: () => boolean
): ((bytes: Uint8Array, end: boolean) => string) => {
  const decoder =
    (charset ? decoderFor(charset) : null) ??
    (wholeIsUtf8() ? new TextDecoder("utf-8") : decoderFor("windows-1252"));
  if (!decoder) {
    return (bytes) => latin1(bytes);
  }
  return (bytes, end) => decoder.decode(bytes, { stream: !end });
};

/**
 * Checks UTF-8 piece by piece: false once the bytes so far cannot be well-formed UTF-8, and,
 * at `end`, once they are not. A sequence split between pieces is joined.
 */
export const utf8Check = (): ((bytes: Uint8Array, end: boolean) => boolean) => {
  const fatal = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
  return (bytes, end) => {
    try {
      fatal.decode(bytes, { stream: !end });
      return true;
    } catch {
      return false;
    }
  };
};
