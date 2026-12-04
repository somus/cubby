/* oxlint-disable no-bitwise -- the PRNG is 32-bit integer arithmetic */
// Seeded generators of well-formed and malformed MIME messages for the push scanner's
// differential tests. The same seed always gives the same bytes. Messages are built as Latin-1
// strings, one character per byte, so any byte can be written.

export type Rand = () => number;

/** xorshift32, its seed spread by a multiplicative hash so that small seeds start well apart. */
export const prng = (seed: number): Rand => {
  let x = Math.imul((seed >>> 0) + 1, 0x9e_37_79_b1) >>> 0 || 1;
  return () => {
    x ^= x << 13;
    x ^= x >>> 17;
    x ^= x << 5;
    x >>>= 0;
    return x / 4_294_967_296;
  };
};

const int = (r: Rand, lo: number, hi: number): number =>
  lo + Math.floor(r() * (hi - lo + 1));
const pick = <T>(r: Rand, items: readonly T[]): T =>
  items[Math.floor(r() * items.length)] as T;
const chance = (r: Rand, p: number): boolean => r() < p;

/** One byte per character. */
export const latin1Bytes = (s: string): Uint8Array => {
  const out = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i += 1) {
    out[i] = (s.codePointAt(i) ?? 0) & 0xff;
  }
  return out;
};

/** UTF-8 of `s` as a Latin-1 string. */
const utf8Chars = (s: string): string => {
  let out = "";
  for (const b of new TextEncoder().encode(s)) {
    out += String.fromCodePoint(b);
  }
  return out;
};

const TOKEN_CHARS =
  "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789'()+_,-./:=?";

const token = (r: Rand, lo: number, hi: number): string => {
  let s = "";
  for (let n = int(r, lo, hi); n > 0; n -= 1) {
    s += pick(r, [...TOKEN_CHARS]);
  }
  return s;
};

const WORDS = [
  "hello",
  "world",
  "café",
  "日本語",
  "Grüße",
  "--",
  "-",
  "=",
  "=3D",
  "=C3=A9",
  "=ZZ",
  "=4",
  "https://example.com/a?b=c",
  "mailto:x@example.org",
  '<a href="https://example.net/x">link</a>',
  "<p>para</p>",
  "<br>",
  "\t",
  " ",
  "  ",
  "\r",
];

interface Gen {
  r: Rand;
  /** The line break: CRLF, LF, or either at random per line. */
  eol: () => string;
  /** Boundaries of the enclosing multiparts, outermost first. */
  outer: string[];
  /** Entities left to generate, so a message stays small. */
  budget: number;
  maxDepth: number;
}

/** A line of text: words, 8-bit bytes, lone CRs. */
const textLine = (g: Gen, max = 12): string => {
  const { r } = g;
  let s = "";
  for (let n = int(r, 0, max); n > 0; n -= 1) {
    const roll = r();
    if (roll < 0.08) {
      s += String.fromCodePoint(int(r, 0x80, 0xff));
    } else if (roll < 0.6) {
      s += utf8Chars(pick(r, WORDS));
    } else {
      s += token(r, 1, 8);
    }
    s += chance(r, 0.7) ? " " : "";
  }
  return s;
};

const textBody = (g: Gen): string => {
  const lines: string[] = [];
  for (let n = int(g.r, 0, 6); n > 0; n -= 1) {
    lines.push(textLine(g));
  }
  return lines.map((l) => `${l}${g.eol()}`).join("");
};

const B64 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

const base64Body = (g: Gen): string => {
  const { r } = g;
  let s = "";
  const width = pick(r, [76, 64, 4, 1000]);
  for (let n = int(r, 0, 400); n > 0; n -= 1) {
    const roll = r();
    if (roll < 0.01) {
      s += "=";
    } else if (roll < 0.02) {
      s += pick(r, [" ", "\t", "*", "\r", "-"]);
    } else if (roll < 0.025) {
      // A run of text that is valid UTF-8 once decoded.
      s += btoa(utf8Chars(pick(r, ["café", "日本語", "abc"])));
    } else {
      s += pick(r, [...B64]);
    }
    if (s.length % width === 0) {
      s += g.eol();
    }
  }
  return chance(r, 0.5) ? `${s}${g.eol()}` : s;
};

const qpBody = (g: Gen): string => {
  const { r } = g;
  const lines: string[] = [];
  for (let n = int(r, 0, 8); n > 0; n -= 1) {
    let line = "";
    for (let k = int(r, 0, 10); k > 0; k -= 1) {
      const roll = r();
      if (roll < 0.25) {
        line += `=${int(r, 0, 255).toString(16).toUpperCase().padStart(2, "0")}`;
      } else if (roll < 0.3) {
        line += pick(r, ["=", "=4", "=G1", "= ", "==", "=\t", "=\r"]);
      } else if (roll < 0.4) {
        line += pick(r, [" ", "\t", "  ", " \t", "\r", " \r "]);
      } else if (roll < 0.45) {
        line += String.fromCodePoint(int(r, 0x80, 0xff));
      } else {
        line += utf8Chars(pick(r, WORDS));
      }
    }
    // A soft break, trailing white space, or both.
    line += pick(r, ["", "", "=", " ", "\t ", "= ", "=  \t", "\r", " \r"]);
    lines.push(line);
  }
  const joined = lines.map((l) => `${l}${g.eol()}`).join("");
  return chance(r, 0.3) ? joined.slice(0, -1) : joined;
};

const CHARSETS = [
  null,
  "utf-8",
  "utf-8",
  "iso-8859-1",
  "windows-1252",
  "shift_jis",
  "x-unknown",
  '"utf-8"',
];
const ENCODINGS = [
  null,
  "base64",
  "quoted-printable",
  "Quoted-Printable",
  "7bit",
  "8bit",
  "binary",
  "x-uuencode",
];
const LEAF_TYPES = [
  "text/plain",
  "text/plain",
  "text/html",
  "text/html",
  "image/png",
  "application/pdf",
  "message/rfc822",
  "application/octet-stream",
  "garbage",
  "text/",
  "multipart/mixed",
];
const SUBTYPES = ["mixed", "alternative", "related", "digest", "signed"];

/** A boundary related to the enclosing `parent`: longer, shorter, or one already open. */
const relatedBoundary = (
  r: Rand,
  outer: string[],
  parent: string,
  roll: number
): string => {
  if (roll < 0.15) {
    return `${parent}${pick(r, ["x", "-", "--", "0", "=_"])}`;
  }
  if (roll < 0.25 && parent.length > 1) {
    return parent.slice(0, int(r, 1, parent.length - 1));
  }
  return pick(r, outer);
};

/** A boundary of its own: with a space, trailing white space or a CR, an 8-bit byte, or long. */
const freshBoundary = (r: Rand, roll: number): string => {
  if (roll < 0.33) {
    return `${token(r, 1, 6)} ${token(r, 1, 6)}`;
  }
  if (roll < 0.36) {
    return `${token(r, 1, 8)}${pick(r, [" ", "\t", "\r", "  "])}`;
  }
  if (roll < 0.38) {
    return `${token(r, 1, 4)}${String.fromCodePoint(int(r, 0x80, 0xff))}${token(r, 1, 4)}`;
  }
  return roll < 0.4 ? token(r, 70, 200) : token(r, 1, 30);
};

/** A boundary, often related to an enclosing one. */
const boundaryFor = (g: Gen): string => {
  const { r, outer } = g;
  const parent = outer.at(-1);
  const roll = r();
  return parent !== undefined && roll < 0.3
    ? relatedBoundary(r, outer, parent, roll)
    : freshBoundary(r, roll);
};

/** A delimiter line's white space after the boundary (and `--`). */
const delimiterTail = (r: Rand): string =>
  pick(r, ["", "", "", " ", "\t", " \t ", "\r", " \r", "\r\r", "   "]);

/** A line that looks like a delimiter of `b` but is not, or is one of an enclosing boundary. */
const nearMiss = (g: Gen, b: string): string =>
  pick(g.r, [
    `--${b}x`,
    `--${b}-`,
    `--${b}---`,
    `-${b}`,
    `--${b.slice(0, -1)}`,
    ` --${b}`,
    `--${b}--x`,
    `--${b} -`,
    `--${pick(g.r, g.outer.length > 0 ? g.outer : [b])}`,
  ]);

const headerValueText = (g: Gen): string => {
  const { r } = g;
  const roll = r();
  if (roll < 0.1) {
    return `=?UTF-8?B?${btoa(utf8Chars("Grüße"))}?= ${textLine(g, 3)}`;
  }
  if (roll < 0.15) {
    return String.fromCodePoint(int(r, 0x80, 0xff), int(r, 0x80, 0xff));
  }
  return textLine(g, 5).replaceAll("\r", "");
};

/** Up to two filler fields, some folded. */
const fillerLines = (g: Gen): string[] => {
  const { r } = g;
  const lines: string[] = [];
  for (let n = int(r, 0, 2); n > 0; n -= 1) {
    lines.push(`X-Gen-${token(r, 1, 4)}: ${headerValueText(g)}`);
    if (chance(r, 0.2)) {
      lines.push(`${pick(r, [" ", "\t"])}${headerValueText(g)}`);
    }
  }
  return lines;
};

/** A Content-Type field, its parameters sometimes folded onto lines of their own. */
const contentTypeLine = (g: Gen, type: string, params: string[]): string => {
  const { r } = g;
  let value = `${pick(r, ["Content-Type", "content-type", "Content-Type "])}: ${type}`;
  for (const p of params) {
    value += chance(r, 0.3) ? `;${g.eol()}\t${p}` : `; ${p}`;
  }
  return value;
};

/** Content-Disposition, Content-ID, Content-Language and Content-Location, each at random. */
const optionalLines = (g: Gen): string[] => {
  const { r } = g;
  return [
    chance(r, 0.3)
      ? `Content-Disposition: ${pick(r, ["inline", "attachment", 'attachment; filename="a.txt"', "inline; filename=b.html", "attachment; filename*=utf-8''%C3%BC.txt"])}`
      : null,
    chance(r, 0.1) ? `Content-ID: <${token(r, 1, 8)}@x>` : null,
    chance(r, 0.05) ? "Content-Language: en, de" : null,
    chance(r, 0.05)
      ? `Content-Location: https://example.com/${token(r, 1, 5)}`
      : null,
  ].filter((line) => line !== null);
};

/** Header lines of an entity, its Content-Type chosen by `type`. */
const headerLines = (
  g: Gen,
  type: string,
  params: string[],
  cte: string | null
): string[] => [
  ...fillerLines(g),
  // A Content-Type the last one overrides.
  ...(chance(g.r, 0.05) ? ["Content-Type: text/x-overridden"] : []),
  ...(type === "" ? [] : [contentTypeLine(g, type, params)]),
  ...(cte === null ? [] : [`Content-Transfer-Encoding: ${cte}`]),
  ...optionalLines(g),
  ...fillerLines(g),
];

/**
 * A leaf's body; a message/rfc822 one is usually a message, mostly an entity of its own
 * (`nested`), multipart as often as any.
 */
const leafBody = (
  g: Gen,
  [type, cte]: [string, string | null],
  nested: () => string
): string => {
  if (type === "message/rfc822" && chance(g.r, 0.7)) {
    const head = `From: inner@example.com${g.eol()}Subject: inner${g.eol()}`;
    return chance(g.r, 0.8)
      ? `${head}${nested()}`
      : `${head}${g.eol()}${textBody(g)}`;
  }
  switch (cte?.toLowerCase()) {
    case "base64": {
      return base64Body(g);
    }
    case "quoted-printable": {
      return qpBody(g);
    }
    default: {
      return textBody(g);
    }
  }
};

type Child = (g: Gen, depth: number) => string;

/** The parts of a multipart body, each after its delimiter: some empty, some after a near miss. */
const partsOf = (g: Gen, b: string, depth: number, child: Child): string => {
  const { r } = g;
  let out = "";
  const parts = chance(r, 0.1) ? 0 : int(r, 1, 5);
  for (let i = 0; i < parts && g.budget > 0; i += 1) {
    if (chance(r, 0.1)) {
      out += `${nearMiss(g, b)}${g.eol()}`;
    }
    out += `--${b}${delimiterTail(r)}${g.eol()}`;
    // One part in ten is empty; the line break before the next delimiter belongs to it.
    if (!chance(r, 0.1)) {
      out += child(g, depth + 1);
      out += chance(r, 0.9) ? g.eol() : "";
    }
  }
  return out;
};

/** The close delimiter, usually; then sometimes an epilogue with a delimiter in it. */
const closeOf = (g: Gen, b: string): string => {
  const { r } = g;
  if (!chance(r, 0.85)) {
    return "";
  }
  let out = `--${b}--${delimiterTail(r)}${chance(r, 0.8) ? g.eol() : ""}`;
  if (chance(r, 0.3)) {
    out += textBody(g);
    out += chance(r, 0.3) ? `--${b}${g.eol()}` : "";
  }
  return out;
};

/** A multipart body of boundary `b`, its parts built by `child`. */
const multipartOf = (g: Gen, b: string, depth: number, child: Child): string =>
  `${chance(g.r, 0.3) ? textBody(g) : ""}${partsOf(g, b, depth, child)}${closeOf(g, b)}`;

/** What an entity's header declares. */
interface Declared {
  boundary: string | null;
  cte: string | null;
  params: string[];
  type: string;
}

const multipartType = (g: Gen): Declared => {
  const { r } = g;
  const type = `multipart/${pick(r, SUBTYPES)}`;
  const boundary = boundaryFor(g);
  const param =
    chance(r, 0.6) || /[ \t\r"\\;]/u.test(boundary)
      ? `boundary="${boundary}"`
      : `boundary=${boundary}`;
  // Now and then no boundary parameter at all: read as text/plain.
  return chance(r, 0.03)
    ? { boundary: null, cte: null, params: [], type }
    : { boundary, cte: null, params: [param], type };
};

const leafType = (g: Gen): Declared => {
  const { r } = g;
  const type = chance(r, 0.1) ? "" : pick(r, LEAF_TYPES);
  const charset = pick(r, CHARSETS);
  const params = charset === null ? [] : [`charset=${charset}`];
  if (chance(r, 0.1)) {
    params.push(`name="${token(r, 1, 6)}.bin"`);
  }
  // An attached message is mostly not transfer-encoded, so its own parts are scanned.
  const plain = type === "message/rfc822" && chance(r, 0.8);
  return {
    boundary: null,
    cte: plain ? null : pick(r, ENCODINGS),
    params,
    type,
  };
};

/** Header and body joined by a blank line, or by none. */
const joinEntity = (
  g: Gen,
  header: string,
  blank: boolean,
  body: string
): string => {
  if (header !== "") {
    return `${header}${blank ? `${g.eol()}${g.eol()}` : g.eol()}${body}`;
  }
  return blank ? `${g.eol()}${body}` : body;
};

/** An entity: header lines, a blank line (usually), a body. */
const entityOf = (g: Gen, depth: number): string => {
  g.budget -= 1;
  const multipart =
    depth < g.maxDepth &&
    g.budget > 0 &&
    chance(g.r, depth === 0 ? 0.85 : 0.35);
  const { boundary, cte, params, type } = multipart
    ? multipartType(g)
    : leafType(g);
  const header = headerLines(g, type, params, cte).join(g.eol());
  const blank = chance(g.r, 0.97);
  if (boundary === null) {
    const body = leafBody(g, [type, cte], () => entityOf(g, depth + 1));
    return joinEntity(g, header, blank, body);
  }
  g.outer.push(boundary);
  const body = multipartOf(g, boundary, depth, entityOf);
  g.outer.pop();
  return joinEntity(g, header, blank, body);
};

const eolFor = (r: Rand): (() => string) => {
  const roll = r();
  if (roll < 0.65) {
    return () => "\r\n";
  }
  if (roll < 0.9) {
    return () => "\n";
  }
  return () => (r() < 0.5 ? "\r\n" : "\n");
};

/** Random byte edits: a lone CR, a dropped byte, a doubled line. */
const mutate = (r: Rand, s: string): string => {
  let out = s;
  for (let n = int(r, 1, 4); n > 0 && out.length > 0; n -= 1) {
    const at = int(r, 0, out.length - 1);
    const roll = r();
    if (roll < 0.3) {
      out = `${out.slice(0, at)}\r${out.slice(at)}`;
    } else if (roll < 0.6) {
      out = `${out.slice(0, at)}${out.slice(at + 1)}`;
    } else if (roll < 0.8) {
      const lf = out.indexOf("\n", at);
      const start = out.lastIndexOf("\n", at) + 1;
      const end = lf === -1 ? out.length : lf + 1;
      out = `${out.slice(0, end)}${out.slice(start, end)}${out.slice(end)}`;
    } else {
      out = `${out.slice(0, at)}${String.fromCodePoint(int(r, 0, 255))}${out.slice(at)}`;
    }
  }
  return out;
};

/** A random message of a few KB at most; one in five is mutated after it is built. */
export const randomMessage = (seed: number): Uint8Array => {
  const r = prng(seed);
  const g: Gen = {
    budget: int(r, 1, 24),
    eol: eolFor(r),
    maxDepth: int(r, 0, 6),
    outer: [],
    r,
  };
  const top = [
    "From: Alice <alice@example.com>",
    `To: bob@example.org, ${token(r, 1, 6)}@example.net`,
    `Subject: ${headerValueText(g)}`,
    "Date: Tue, 13 Oct 2026 10:00:00 +0000",
    `Message-ID: <${token(r, 4, 10)}@example.com>`,
  ].join(g.eol());
  const message = `${top}${g.eol()}${entityOf(g, 0)}`;
  return latin1Bytes(chance(r, 0.2) ? mutate(r, message) : message);
};

/** `depth` nested multiparts, each boundary the one before it plus a character. */
export const deepNesting = (depth: number, seed: number): Uint8Array => {
  const r = prng(seed);
  const eol = r() < 0.5 ? "\r\n" : "\n";
  let base = token(r, 1, 6);
  const open: string[] = [];
  let out = "Subject: deep\n".replace("\n", eol);
  for (let d = 0; d < depth; d += 1) {
    out += `Content-Type: multipart/mixed; boundary="${base}"${eol}${eol}--${base}${eol}`;
    open.push(base);
    base = `${base}${pick(r, ["x", "-", "="])}`;
  }
  out += `Content-Type: text/plain${eol}${eol}deepest${eol}`;
  for (const b of open.toReversed()) {
    if (r() < 0.8) {
      out += `--${b}--${eol}`;
    }
  }
  return latin1Bytes(out);
};

/** A multipart of `count` small parts, some of them nested multiparts of a few parts each. */
export const manyParts = (count: number, seed: number): Uint8Array => {
  const r = prng(seed);
  let out = `Subject: many\r\nContent-Type: multipart/mixed; boundary=m\r\n\r\n`;
  let made = 1;
  while (made < count) {
    if (r() < 0.05) {
      const n = int(r, 1, 5);
      out += `--m\r\nContent-Type: multipart/alternative; boundary=n\r\n\r\n`;
      for (let i = 0; i < n; i += 1) {
        out += `--n\r\nContent-Type: text/plain\r\n\r\np${made + i}\r\n`;
      }
      out += "--n--\r\n";
      made += n + 1;
    } else {
      out += r() < 0.1 ? "--m\r\n" : `--m\r\n\r\n${made}\r\n`;
      made += 1;
    }
  }
  out += "--m--\r\n";
  return latin1Bytes(out);
};

const field = (i: number, len: number): string =>
  `X-F${i}: ${"v".repeat(len)}\r\n`;
const fields = (n: number, len: number): string =>
  Array.from({ length: n }, (_, i) => field(i, len)).join("");
const part = (headers: string, body = "b\r\n"): string =>
  `--p\r\n${headers}Content-Type: text/plain\r\n\r\n${body}`;
const mixed = (parts: string[]): string =>
  `Subject: budget\r\nContent-Type: multipart/mixed; boundary=p\r\n\r\n${parts.join("\r\n")}\r\n--p--\r\n`;

/**
 * Messages whose headers reach the header budgets: the message's own (256 KiB, 1,024 fields),
 * a part's (64 KiB, 256 fields) and the message's in all (1 MiB, 8,192 fields), with the cut in
 * a folded field, inside a UTF-8 character, and with invalid UTF-8 past the cut.
 */
export const headerBudgetMessages = (): { name: string; raw: Uint8Array }[] => {
  const utf8Long = utf8Chars("é".repeat(70_000));
  return [
    { name: "top fields over 1,024", raw: fields(1500, 10) },
    { name: "top bytes over 256 KiB", raw: fields(300, 1000) },
    {
      name: "top one field over 256 KiB, UTF-8 cut",
      raw: `Subject: ${utf8Chars("日本".repeat(50_000))}\r\n`,
    },
    {
      name: "top folded field over the cut",
      raw: `${fields(10, 100)}X-Fold: a\r\n${" b\r\n".repeat(100_000)}`,
    },
    {
      name: "top invalid UTF-8 past the cut",
      raw: `Subject: ${utf8Long}\r\n${fields(200, 1000)}X-Bad: \u00FF\u00FE\r\n`,
    },
    {
      name: "top header with no blank line",
      raw: `${fields(400, 1000)}no blank line, no body`,
    },
    {
      name: "part fields over 256",
      raw: mixed([part(fields(300, 5)), part("")]),
    },
    {
      name: "part bytes over 64 KiB",
      raw: mixed([part(fields(80, 1000)), part(fields(2, 10))]),
    },
    {
      name: "part with invalid UTF-8 past 64 KiB",
      raw: mixed([part(`X-U: ${utf8Long}\r\nX-Bad: \u00C3\r\n`)]),
    },
    {
      name: "message bytes over 1 MiB",
      raw: mixed(Array.from({ length: 20 }, () => part(fields(60, 1000)))),
    },
    {
      name: "message fields over 8,192",
      raw: mixed(Array.from({ length: 40 }, () => part(fields(250, 2)))),
    },
    {
      name: "part with no blank line",
      raw: mixed([part(fields(100, 1000)).replace("\r\n\r\n", "\r\n")]),
    },
  ].map(({ name, raw }) => ({ name, raw: latin1Bytes(raw) }));
};

/**
 * Hand-written edge cases: line breaks a delimiter owns, outer delimiters inside inner parts,
 * prefix-related boundaries, and a boundary ending in a CR, whose delimiter line followed by an
 * outer delimiter only matches with the line break the outer delimiter takes.
 */
export const edgeCases = (): { name: string; raw: Uint8Array }[] =>
  Object.entries({
    "a CR": "\r",
    "a blank line": "\r\n\r\n",
    "an LF": "\n",
    "base64 before an outer delimiter":
      "Content-Type: multipart/mixed; boundary=b\r\n\r\n--b\r\nContent-Transfer-Encoding: base64\r\n\r\nYWJj\r\nZA\r\n--b--\r\n",
    "blank line with two CRs before an outer delimiter":
      "Content-Type: multipart/mixed; boundary=b\r\n\r\n--b\r\nX: y\r\r\n--b\r\nX: y\r\n\r\n--b\r\n\r\r\n--b--",
    "boundary ending in CR at the end of the message":
      'Content-Type: multipart/mixed; boundary="i\r"\n\n--i\r\nA\n--i\r\n',
    "boundary ending in CR inside a nested part, then an outer delimiter":
      'Content-Type: multipart/mixed; boundary=o\n\n--o\nContent-Type: multipart/mixed; boundary="i\r"\n\n--i\r\nContent-Type: multipart/mixed; boundary=i\n\n--i\nZ\n--i\r\n--o--\n',
    "boundary ending in CR, then an outer delimiter":
      'Content-Type: multipart/mixed; boundary=o\n\n--o\nContent-Type: multipart/mixed; boundary="i\r"\n\n--i\r\nA\n--i\r\n--o\nB\n--o--\n',
    "boundary ending in CR, then an outer delimiter, chunk-split":
      'Content-Type: multipart/mixed; boundary=o\n\n--o\nContent-Type: multipart/mixed; boundary="i\r"\n\n--i\r\nContent-Transfer-Encoding: quoted-printable\n\nq=\n--i\r\n--o \t\r\n',
    "boundary ending in CR, then text":
      'Content-Type: multipart/mixed; boundary=o\n\n--o\nContent-Type: multipart/mixed; boundary="i\r"\n\n--i\r\nA\n--i\r\nX: y\n\nC\n--o--\n',
    "delimiter at the end without a line break":
      "Content-Type: multipart/mixed; boundary=b\r\n\r\n--b\r\n\r\nx\r\n--b",
    "delimiter right after a delimiter":
      "Content-Type: multipart/mixed; boundary=b\r\n\r\n--b\r\n--b\r\n--b\r\n\r\n--b--\r\n",
    "digest default type":
      "Content-Type: multipart/digest; boundary=d\n\n--d\n\nFrom: a@b\n\nx\n--d--\n",
    empty: "",
    "header line before an outer delimiter":
      "Content-Type: multipart/mixed; boundary=b\n\n--b\nX: y\n--b\nContent-Type: multipart/mixed; boundary=c\n--b--\n",
    "header only, no line break": "Subject: x",
    "inner delimiter after the inner close":
      "Content-Type: multipart/mixed; boundary=o\r\n\r\n--o\r\nContent-Type: multipart/mixed; boundary=i\r\n\r\n--i\r\n\r\na\r\n--i--\r\n--i\r\nb\r\n--o\r\n\r\nc\r\n--o--\r\n",
    "lone CRs in delimiter lines":
      "Content-Type: multipart/mixed; boundary=b\r\n\r\n--b\rX\r\n--b\r\r\n\r\nx\r--b\r\n--b--\r",
    "multipart without a boundary": "Content-Type: multipart/mixed\n\nbody\n",
    "nested part opened by the line before an outer delimiter":
      "Content-Type: multipart/mixed; boundary=o\r\n\r\n--o\r\nContent-Type: multipart/mixed; boundary=i\r\n\r\n--i\r\n--o\r\n\r\nz\r\n--o--",
    "no close at any level":
      "Content-Type: multipart/mixed; boundary=o\n\n--o\nContent-Type: multipart/alternative; boundary=i\n\n--i\n\na\n--i\n\nb\n",
    "outer close is an inner open":
      "Content-Type: multipart/mixed; boundary=ab\r\n\r\n--ab\r\nContent-Type: multipart/mixed; boundary=ab--\r\n\r\n--ab--\r\nX\r\n--ab--\r\n",
    "quoted-printable before an outer delimiter":
      "Content-Type: multipart/mixed; boundary=b\r\n\r\n--b\r\nContent-Transfer-Encoding: quoted-printable\r\n\r\na=3D \t=\r\n=C3=A9  \r\r\n--b\r\nContent-Transfer-Encoding: quoted-printable\r\n\r\n=\r\n--b--",
    "white space after delimiters":
      "Content-Type: multipart/mixed; boundary=b\r\n\r\n--b \t \r\n\r\nx\r\n--b--\t\t\r\n",
  }).map(([name, raw]) => ({ name, raw: latin1Bytes(raw) }));

/** `raw` cut at `count` random points (possibly empty pieces). */
export const randomChunks = (
  raw: Uint8Array,
  r: Rand,
  count: number
): Uint8Array[] => {
  const cuts = Array.from({ length: count }, () =>
    int(r, 0, raw.length)
  ).toSorted((a, b) => a - b);
  const out: Uint8Array[] = [];
  let at = 0;
  for (const c of cuts) {
    out.push(raw.subarray(at, c));
    at = c;
  }
  out.push(raw.subarray(at));
  return out;
};

/** `raw` in pieces of `size` bytes. */
export const fixedChunks = (raw: Uint8Array, size: number): Uint8Array[] => {
  const out: Uint8Array[] = [];
  for (let at = 0; at < raw.length; at += size) {
    out.push(raw.subarray(at, at + size));
  }
  return out;
};
