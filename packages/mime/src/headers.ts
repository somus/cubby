// Header block splitting and structured header values (RFC 5322, RFC 2045, RFC 2231).

import { concatBytes, encoder } from "./bytes";
import { decodeCharset, decodeUtf8OrLatinAs, isUtf8 } from "./part";
import { decodeWords } from "./rfc2047";

const LF = 0x0a;
const CR = 0x0d;

/**
 * Bytes or characters header reading walks, copied or decoded: `scanned` by the passes over the
 * whole header (finding its end, judging its charset), `read` by those that read it into fields,
 * which the header budgets bound.
 */
export interface HeaderMeter {
  read: number;
  scanned: number;
}

let meter: HeaderMeter | null = null;

/**
 * Counts header reading's work into `counter` until called with null, so tests can check that a
 * header costs a bounded amount of work per byte, and that reading it into fields stops at its
 * budget. Unset, counting costs one null check. Only the passes that call `spend` are counted, so
 * the bounds cover those alone; a new pass over the header must call it too, or the meter will
 * not see it.
 */
export const meterHeaders = (counter: HeaderMeter | null): void => {
  meter = counter;
};

const spend = (scanned: number, read: number): void => {
  if (meter) {
    meter.scanned += scanned;
    meter.read += read;
  }
};

/**
 * Counts `bytes` walked to find where a header ends, for a pass that walks them outside
 * `findHeaderEnd` (the push scanner, which finds header ends line by line as bytes arrive).
 */
export const countHeaderScan = (bytes: number): void => spend(bytes, 0);

/** One header field as it appears in the block. */
export interface HeaderField {
  /** Lowercased field name, or null for a line that is not a field (kept for byte-exactness). */
  name: string | null;
  /** The field's full text, folded lines and line breaks included. */
  raw: string;
  /** The value after the colon, unfolded, with surrounding white space trimmed. */
  value: string;
}

/** Where an entity's header ends and its body starts, as byte offsets. */
export interface HeaderBounds {
  /** First byte of the body, after the blank line. Equal to `end` when there is no body. */
  bodyStart: number;
  /** End of the header fields: the start of the blank separator line. */
  headerEnd: number;
}

/** Bytes compared in place before a search: one `indexOf` per short line cost 16 times more. */
const NEAR = 16;

/**
 * The first LF in raw[from, end), else `end`: the first NEAR bytes compared in place, the rest by
 * `indexOf`. A header of 12M one-byte lines took 545 ms searched a line at a time (host, Bun
 * 1.4.4, 2026-10-28).
 */
const lineEnd = (raw: Uint8Array, from: number, end: number): number => {
  const near = Math.min(from + NEAR, end);
  for (let i = from; i < near; i += 1) {
    if (raw[i] === LF) {
      return i;
    }
  }
  if (near === end) {
    return end;
  }
  // A search costs about what comparing NEAR bytes does.
  spend(NEAR, 0);
  const found = raw.indexOf(LF, near);
  return found === -1 || found >= end ? end : found;
};

/**
 * Finds the blank line that ends the header of the entity in `raw[start, end)`. A line is
 * blank when it holds nothing but CRs before its LF. Without a blank line the whole entity
 * is header and the body is empty.
 */
export const findHeaderEnd = (
  raw: Uint8Array,
  start: number,
  end: number
): HeaderBounds => {
  let pos = start;
  while (pos < end) {
    const lf = lineEnd(raw, pos, end);
    spend(lf + 1 - pos, 0);
    let i = pos;
    while (i < lf && raw[i] === CR) {
      i += 1;
    }
    if (i === lf) {
      return { bodyStart: Math.min(lf + 1, end), headerEnd: pos };
    }
    pos = lf + 1;
  }
  return { bodyStart: end, headerEnd: end };
};

const FIELD_START = /^(?<name>[!-9;-~]+)[ \t]*:/u;

/**
 * The name of the header field a line starts, as written, or null when the line is not a
 * field: a name of printable ASCII other than the colon, any amount of space or tab, then a
 * colon. The parser and outgoing assembly (`assemble.ts`) both use this. Assembly reads the
 * bytes as Latin-1 and drops a leading byte order mark as the parser's decoding does, so a
 * line JMAP reads as Bcc or a platform field is the line assembly strips.
 */
export const fieldName = (line: string): string | null =>
  FIELD_START.exec(line)?.groups?.name ?? null;

/** Removes the line breaks of folded header text (RFC 5322 §2.2.3). */
const unfold = (value: string): string => value.replaceAll(/\r?\n/gu, "");

const isFold = (c: string | undefined): boolean => c === " " || c === "\t";

/**
 * Splits header text into fields, unfolding continuation lines. A field runs from a line
 * that does not start with a space or tab up to the next such line, so a folded field is one
 * slice of `text`, found without listing the lines.
 */
export const splitHeaderFields = (text: string): HeaderField[] => {
  const fields: HeaderField[] = [];
  let start = 0;
  while (start < text.length) {
    let end = text.indexOf("\n", start);
    while (end !== -1 && isFold(text[end + 1])) {
      end = text.indexOf("\n", end + 1);
    }
    end = end === -1 ? text.length : end + 1;
    const raw = text.slice(start, end);
    // Walked to its end, copied, and its value unfolded.
    spend(0, 3 * raw.length);
    const name = fieldName(raw)?.toLowerCase() ?? null;
    const value =
      name === null ? "" : unfold(raw.slice(raw.indexOf(":") + 1)).trim();
    fields.push({ name, raw, value });
    start = end;
  }
  return fields;
};

/** How much of a header is parsed into fields: its bytes and its fields (lines that start one). */
export interface HeaderLimits {
  bytes: number;
  fields: number;
}

/**
 * The header of the message itself. Its bytes are also the stored header block's cap, so the
 * stored block and the fields JMAP, Sieve and spam read are the same text.
 */
export const TOP_HEADER: HeaderLimits = { bytes: 256 * 1024, fields: 1024 };
/** The header of each body part. */
export const PART_HEADER: HeaderLimits = { bytes: 64 * 1024, fields: 256 };
/** All headers of one message together, the message's own included. */
export const MESSAGE_HEADERS: HeaderLimits = {
  bytes: 1024 * 1024,
  fields: 8192,
};

/** A header read within its limits. */
export interface HeaderRead {
  /** How many bytes were read into fields. */
  bytes: number;
  /** End of the bytes read into fields; the header's end unless it was cut. */
  cut: number;
  fields: HeaderField[];
  /** Byte offset of each field in `fields`. */
  starts: number[];
  /** The bytes read, decoded: UTF-8, or windows-1252 when the whole header is not UTF-8. */
  text: string;
  /** Whether the header went past its limits, so `fields` holds only its first part. */
  truncated: boolean;
  /** Whether `text` encodes back to exactly the header's bytes: whole, UTF-8, no byte order mark. */
  exact: boolean;
}

const isContinuation = (b: number | undefined): boolean =>
  b !== undefined && b >= 0x80 && b < 0xc0;

/** Where the line at `pos` ends, its LF included, within `end`. */
const nextLine = (raw: Uint8Array, pos: number, end: number): number => {
  const lf = raw.indexOf(LF, pos);
  const next = lf === -1 || lf >= end ? end : lf + 1;
  spend(0, next - pos);
  return next;
};

/**
 * Collects in `starts` the offset of each field of `raw[start, end)` that starts within
 * `byteEnd`, up to `fields` of them. Returns where the field past that count starts, or -1
 * when the count was not reached.
 */
const collectStarts = (
  raw: Uint8Array,
  start: number,
  end: number,
  limits: { byteEnd: number; fields: number },
  starts: number[]
): number => {
  for (let pos = start; pos < end; pos = nextLine(raw, pos, end)) {
    const startsField =
      pos === start || (raw[pos] !== 0x20 && raw[pos] !== 0x09);
    if (startsField && pos > limits.byteEnd) {
      return -1;
    }
    if (startsField && starts.length >= limits.fields) {
      return pos;
    }
    if (startsField) {
      starts.push(pos);
    }
  }
  return -1;
};

/** A cut inside a field at `byteEnd`, backed off at most 3 bytes to a UTF-8 lead byte. */
const midFieldCut = (
  raw: Uint8Array,
  byteEnd: number,
  utf8: boolean
): number => {
  let cut = byteEnd;
  if (utf8) {
    while (cut > byteEnd - 3 && isContinuation(raw[cut])) {
      cut -= 1;
    }
  }
  return cut;
};

/**
 * Where to stop reading the header `raw[start, end)` into fields: before the first field past
 * `limits.fields`, or after the last line break within `limits.bytes` that starts a new field
 * (never inside a folded field). When the first field alone is over the byte limit there is no
 * such line break, and the field is cut mid-field at the limit, backed off by at most 3 bytes
 * to a UTF-8 lead byte when the header is UTF-8 (in another charset, at the limit exactly).
 * Counting walks the line breaks with `indexOf`; nothing is decoded or listed.
 */
const headerCut = (
  raw: Uint8Array,
  start: number,
  { available, end }: { available: number; end: number },
  limits: HeaderLimits,
  utf8: boolean,
  starts: number[]
): number => {
  const byteEnd = start + Math.max(0, limits.bytes);
  // Lines past `byteEnd` can only end the count with -1, so `available` bytes are enough.
  const pastCount = collectStarts(
    raw,
    start,
    available,
    { byteEnd, fields: limits.fields },
    starts
  );
  if (pastCount !== -1) {
    return pastCount;
  }
  if (end <= byteEnd) {
    return end;
  }
  // The last field started within the limit runs past it: drop it, unless it is the first.
  return starts.length > 1
    ? (starts.pop() as number)
    : midFieldCut(raw, byteEnd, utf8);
};

/**
 * Reads a header of which `raw` holds only the start, as `readHeader` reads it whole: the header
 * is `[start, end)`, `raw` holds `[start, available)`, at least `limits.bytes + 1` bytes of it
 * when the header is longer, and `utf8` says whether the whole header is UTF-8. Nothing past the
 * cut is needed but that one byte, which tells whether a field starts at the limit.
 */
export const readHeaderPrefix = (
  raw: Uint8Array,
  start: number,
  { available, end }: { available: number; end: number },
  limits: HeaderLimits,
  utf8: boolean
): HeaderRead => {
  const starts: number[] = [];
  const cut = headerCut(raw, start, { available, end }, limits, utf8, starts);
  // The whole header judged for UTF-8; what was read decoded.
  spend(end - start, cut - start);
  const text = decodeUtf8OrLatinAs(raw.subarray(start, cut), utf8);
  const fields = splitHeaderFields(text);
  const bom =
    raw[start] === 0xef && raw[start + 1] === 0xbb && raw[start + 2] === 0xbf;
  return {
    bytes: cut - start,
    cut,
    exact: utf8 && cut === end && !bom,
    fields,
    starts: starts.slice(0, fields.length),
    text,
    truncated: cut < end,
  };
};

/**
 * Reads the header `raw[start, end)` into fields, at most `limits.bytes` bytes and
 * `limits.fields` fields of it, and decodes nothing past that. Whether the text is UTF-8 is
 * judged on the whole header, so the fields read the same however much of it fits.
 */
export const readHeader = (
  raw: Uint8Array,
  start: number,
  end: number,
  limits: HeaderLimits
): HeaderRead =>
  readHeaderPrefix(
    raw,
    start,
    { available: end, end },
    limits,
    isUtf8(raw, start, end)
  );

/** The header budget of one message: what is left of MESSAGE_HEADERS, and the parts cut by it. */
export interface HeaderBudget {
  bytes: number;
  /** Part headers (not the message's own) that were cut or not read at all. */
  cutParts: number;
  fields: number;
}

export const headerBudget = (): HeaderBudget => ({
  bytes: MESSAGE_HEADERS.bytes,
  cutParts: 0,
  fields: MESSAGE_HEADERS.fields,
});

/** Takes what a header read used from the message budget. */
export const spendHeader = (budget: HeaderBudget, read: HeaderRead): void => {
  budget.bytes -= read.bytes;
  budget.fields -= read.fields.length;
};

/** A part header's limits: PART_HEADER within what is left of the message budget. */
export const partLimits = (budget: HeaderBudget): HeaderLimits => ({
  bytes: Math.min(PART_HEADER.bytes, budget.bytes),
  fields: Math.min(PART_HEADER.fields, budget.fields),
});

/** Takes what a part header read used from the message budget, counting it when cut. */
export const spendPartHeader = (
  budget: HeaderBudget,
  read: HeaderRead
): void => {
  spendHeader(budget, read);
  if (read.truncated) {
    budget.cutParts += 1;
  }
};

/** The value of the last field named `name`, as RFC 8621 reads a single-valued header. */
export const lastValue = (
  fields: readonly HeaderField[],
  name: string
): string | null => {
  for (let i = fields.length - 1; i >= 0; i -= 1) {
    const f = fields[i];
    if (f?.name === name) {
      return f.value;
    }
  }
  return null;
};

/**
 * The most characters of unstructured text given to the RFC 2047 decoder, which keeps an
 * object and a byte array per encoded word (about 24 MiB for 256 KiB of short words).
 */
export const TEXT_FIELD_CAP = 64 * 1024;

/**
 * RFC 2047 encoded-word decoding of unstructured text, then trimmed. Text longer than
 * TEXT_FIELD_CAP is cut at the last white space within the cap first, so no encoded word
 * is split.
 */
export const decodeText = (value: string): string => {
  let text = value;
  if (text.length > TEXT_FIELD_CAP) {
    const space = text.slice(0, TEXT_FIELD_CAP).search(/\s\S*$/u);
    text = text.slice(0, space > 0 ? space : TEXT_FIELD_CAP);
  }
  return decodeWords(text).trim();
};

/** A Content-Type or Content-Disposition value with its parameters. */
export interface Structured {
  params: Map<string, string>;
  /** The lowercased value before the first `;`. */
  value: string;
}

// Characters next to which a removed comment leaves nothing: `text/(c)plain` is text/plain.
const NO_SPACE_AROUND = new Set(["/", "=", ";"]);

/**
 * Removes RFC 5322 comments outside quoted strings. Backslash escapes are honoured inside
 * both quoted strings and comments, so `\)` does not end a comment. A removed comment
 * leaves one space, so the tokens on either side do not fuse, except next to `/`, `=` or
 * `;`, where a space would change the value.
 */
export const stripComments = (value: string): string => {
  if (!value.includes("(")) {
    return value;
  }
  const out: string[] = [];
  let prev = "";
  let quoted = false;
  let escaped = false;
  let depth = 0;
  let pendingSpace = false;
  const emit = (c: string): void => {
    out.push(c);
    prev = c;
  };
  for (const c of value) {
    if (depth > 0) {
      if (escaped) {
        escaped = false;
      } else if (c === "\\") {
        escaped = true;
      } else {
        depth += Number(c === "(") - Number(c === ")");
      }
    } else if (quoted) {
      emit(c);
      quoted = escaped || c !== '"';
      escaped = !escaped && c === "\\";
    } else if (c === "(") {
      depth = 1;
      pendingSpace = true;
    } else {
      if (
        pendingSpace &&
        !NO_SPACE_AROUND.has(c) &&
        !NO_SPACE_AROUND.has(prev)
      ) {
        emit(" ");
      }
      pendingSpace = false;
      quoted = c === '"';
      emit(c);
    }
  }
  return out.join("");
};

/** Splits on `;` outside quoted strings, after removing comments. */
export const splitParams = (value: string): string[] => {
  const out: string[] = [];
  let cur = "";
  let quoted = false;
  let escaped = false;
  for (const c of stripComments(value)) {
    if (quoted) {
      cur += c;
      quoted = escaped || c !== '"';
      escaped = !escaped && c === "\\";
    } else if (c === ";") {
      out.push(cur);
      cur = "";
    } else {
      quoted = c === '"';
      cur += c;
    }
  }
  out.push(cur);
  return out;
};

const unquote = (value: string): string => {
  const v = value.trim();
  if (v.length >= 2 && v.startsWith('"') && v.endsWith('"')) {
    return v.slice(1, -1).replaceAll(/\\(?<c>.)/gu, "$<c>");
  }
  return v;
};

const HEX2 = /^[0-9a-fA-F]{2}$/u;

/** The bytes of an RFC 2231 extended value: %XX escapes, other characters as UTF-8. */
const percentBytes = (s: string): Uint8Array => {
  const chunks: Uint8Array[] = [];
  const ascii: number[] = [];
  const flush = (): void => {
    if (ascii.length > 0) {
      chunks.push(Uint8Array.from(ascii));
      ascii.length = 0;
    }
  };
  for (let i = 0; i < s.length; i += 1) {
    const hex = s.slice(i + 1, i + 3);
    const c = s.codePointAt(i) ?? 0;
    if (c === 0x25 && HEX2.test(hex)) {
      ascii.push(Number.parseInt(hex, 16));
      i += 2;
    } else if (c < 0x80) {
      ascii.push(c);
    } else {
      flush();
      const ch = String.fromCodePoint(c);
      chunks.push(encoder.encode(ch));
      i += ch.length - 1;
    }
  }
  flush();
  return concatBytes(chunks);
};

interface Segment {
  extended: boolean;
  index: number;
  text: string;
}

const CHARSET_PREFIX = /^(?<charset>[^']*)'[^']*'(?<rest>.*)$/su;

/**
 * Joins RFC 2231 continuation segments. Consecutive extended segments are percent-decoded
 * together (a character may span segments) in the charset declared by the first segment;
 * plain segments are taken as they are; the resulting strings are concatenated.
 */
const joinSegments = (list: Segment[]): string => {
  const sorted = list.toSorted((a, b) => a.index - b.index);
  let charset: string | null = null;
  const parts: string[] = [];
  let pending: Uint8Array[] = [];
  const flush = (): void => {
    if (pending.length > 0) {
      parts.push(decodeCharset(concatBytes(pending), charset));
      pending = [];
    }
  };
  for (const [i, seg] of sorted.entries()) {
    if (seg.extended) {
      const m = i === 0 ? CHARSET_PREFIX.exec(seg.text) : null;
      if (m) {
        charset = m.groups?.charset || null;
      }
      pending.push(percentBytes(m?.groups?.rest ?? seg.text));
    } else {
      flush();
      parts.push(seg.text);
    }
  }
  flush();
  return parts.join("");
};

const EXTENDED_KEY = /^(?<base>.+?)\*(?:(?<index>\d+)(?<star>\*)?)?$/u;

/**
 * Parses `value; key=val; ...` with RFC 2231 continuations (`name*0*=`) and charset
 * extended values (`name*=utf-8''...`). Parameter names are lowercased. A non-standard
 * RFC 2047 encoded word inside a plain parameter value is decoded too, as mailers send it.
 */
export const parseStructured = (input: string): Structured => {
  const [head = "", ...rest] = splitParams(input);
  const plain = new Map<string, string>();
  const segments = new Map<string, Segment[]>();
  for (const item of rest) {
    const eq = item.indexOf("=");
    if (eq === -1) {
      continue;
    }
    const key = item.slice(0, eq).trim().toLowerCase();
    const text = unquote(item.slice(eq + 1));
    const groups = EXTENDED_KEY.exec(key)?.groups;
    if (groups?.base) {
      const list = segments.get(groups.base) ?? [];
      list.push({
        extended: groups.index === undefined || groups.star === "*",
        index: Number(groups.index ?? 0),
        text,
      });
      segments.set(groups.base, list);
    } else if (!plain.has(key)) {
      plain.set(key, text);
    }
  }
  const params = new Map<string, string>();
  for (const [key, val] of plain) {
    // A boundary is matched byte for byte and is never decoded.
    params.set(
      key,
      key !== "boundary" && val.includes("=?") ? decodeWords(val) : val
    );
  }
  for (const [key, list] of segments) {
    params.set(key, joinSegments(list));
  }
  return { params, value: head.trim().toLowerCase() };
};

/** Splits on `separator` characters outside quoted strings; white space outside quotes is dropped. */
const tokens = (value: string, separators: string): string[] => {
  const out: string[] = [];
  let cur = "";
  let quoted = false;
  let escaped = false;
  for (const c of value) {
    if (quoted) {
      cur += c;
      quoted = escaped || c !== '"';
      escaped = !escaped && c === "\\";
    } else if (separators.includes(c)) {
      out.push(cur);
      cur = "";
    } else if (!/\s/u.test(c)) {
      quoted = c === '"';
      cur += c;
    }
  }
  out.push(cur);
  return out;
};

/**
 * Message ids from Message-ID, In-Reply-To or References, without angle brackets. Comments
 * are removed first; quoted local parts are kept whole, including their spaces.
 */
export const parseMessageIds = (value: string | null): string[] => {
  if (value === null) {
    return [];
  }
  const clean = stripComments(value);
  if (clean.includes("<")) {
    // Every token after a "<" up to its ">" is an id.
    return tokens(clean, "<")
      .slice(1)
      .map((t) => tokens(t, ">")[0] ?? "")
      .filter(Boolean);
  }
  // Bare ids without brackets, as some broken mailers write them.
  return tokens(clean, ", \t\r\n").filter((t) => t.includes("@"));
};

/**
 * The value(s) of header `name` (case-insensitive) in a header block: everything after the
 * colon with line breaks removed (unfolded) but white space kept, for the RFC 8621
 * `header:X:asY` forms and Sieve's header test. Without `all`, the last instance or null,
 * as RFC 8621 reads a single value; with `all`, every instance in order.
 */
export function headerValue(headerBlock: string, name: string): string | null;
export function headerValue(
  headerBlock: string,
  name: string,
  opts: { all: true }
): string[];
export function headerValue(
  headerBlock: string,
  name: string,
  opts?: { all?: boolean }
): string | string[] | null;
export function headerValue(
  headerBlock: string,
  name: string,
  opts: { all?: boolean } = {}
): string | string[] | null {
  const key = name.toLowerCase();
  const values = splitHeaderFields(headerBlock)
    .filter((f) => f.name === key)
    .map((f) => unfold(f.raw.slice(f.raw.indexOf(":") + 1)));
  return opts.all ? values : (values.at(-1) ?? null);
}
