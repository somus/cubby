// The response serializer. Every string that can carry a client's or a sender's bytes goes
// through `string`, which applies the literal rule: quoted only when it
// holds no CR, LF, NUL, `"`, `\` or (without UTF-8 enabled) 8-bit byte, otherwise a literal, so no
// value can end a line or open a response of its own. A value holding NUL, which a literal may
// not carry, goes out as its RFC 2047 encoded form. Atoms and response text are generated.
import type { FetchItem, Section } from "./command";
import { formatRanges, orderedRanges } from "./sequence-set";
import type { Ranges } from "./sequence-set";

const encoder = new TextEncoder();

export type Condition = "OK" | "NO" | "BAD" | "BYE" | "PREAUTH";

/** Response codes (RFC 9051 §7.1 and the v1 extensions) the session sends. */
export type ResponseCode =
  | {
      code:
        | "ALERT"
        | "PARSE"
        | "READ-ONLY"
        | "READ-WRITE"
        | "TRYCREATE"
        | "UIDNOTSTICKY"
        | "UNAVAILABLE"
        | "AUTHENTICATIONFAILED"
        | "AUTHORIZATIONFAILED"
        | "EXPIRED"
        | "PRIVACYREQUIRED"
        | "CONTACTADMIN"
        | "NOPERM"
        | "INUSE"
        | "EXPUNGEISSUED"
        | "CORRUPTION"
        | "SERVERBUG"
        | "CLIENTBUG"
        | "CANNOT"
        | "LIMIT"
        | "OVERQUOTA"
        | "ALREADYEXISTS"
        | "NONEXISTENT"
        | "NOTSAVED"
        | "HASCHILDREN"
        | "CLOSED"
        | "COMPRESSIONACTIVE"
        | "UNKNOWN-CTE"
        | "NOMODSEQ"
        | "TOOBIG"
        | "USEATTR";
    }
  | {
      code: "UIDNEXT" | "UIDVALIDITY" | "UNSEEN" | "HIGHESTMODSEQ";
      value: number;
    }
  | { code: "CAPABILITY"; capabilities: readonly string[] }
  | { code: "PERMANENTFLAGS"; flags: readonly string[] }
  | { code: "BADCHARSET"; charsets: readonly string[] }
  | { code: "APPENDUID"; uidValidity: number; uids: Ranges }
  /** `source[i]` was copied to `destination[i]` (RFC 4315 §3). */
  | {
      code: "COPYUID";
      uidValidity: number;
      source: readonly number[];
      destination: readonly number[];
    }
  | { code: "MODIFIED"; set: Ranges }
  | { code: "MAILBOXID"; id: string };

/**
 * A set's text. No set in the grammar may be empty, so an empty one is the caller's bug: it
 * throws rather than write invalid syntax.
 */
const setText = (ranges: Ranges): string => {
  if (ranges.length === 0) {
    throw new Error("empty set");
  }
  return formatRanges(ranges);
};

/** Numbers in their given order, consecutive runs as ranges, as COPYUID needs. */
const orderedSet = (numbers: readonly number[]): string =>
  setText(orderedRanges(numbers));

/** A response code's arguments as text; every one of them is generated. */
const codeArguments = (code: ResponseCode): string => {
  if ("value" in code) {
    return String(code.value);
  }
  if ("capabilities" in code) {
    return code.capabilities.join(" ");
  }
  if ("flags" in code) {
    return `(${code.flags.join(" ")})`;
  }
  if ("charsets" in code) {
    return `(${code.charsets.join(" ")})`;
  }
  if ("id" in code) {
    return `(${code.id})`;
  }
  if ("set" in code) {
    return setText(code.set);
  }
  if ("uids" in code) {
    return `${code.uidValidity} ${setText(code.uids)}`;
  }
  if ("source" in code) {
    return `${code.uidValidity} ${orderedSet(code.source)} ${orderedSet(code.destination)}`;
  }
  return "";
};

/**
 * Response text: generated, and still kept to printable US-ASCII. It never ends like a literal's
 * `{size}`, which a client that looks for one at a line's end would read past.
 */
const plainText = (text: string): string =>
  text.replaceAll(/[^ -~]/gu, "?").replace(/(?<=\{\d+)\}$/u, "?");

/** Whether bytes may go out quoted; 8-bit only with UTF-8 enabled and for a string's own UTF-8. */
const quotable = (bytes: Uint8Array, allow8bit: boolean): boolean => {
  for (const b of bytes) {
    if (b === 0x0d || b === 0x0a || b === 0x22 || b === 0x5c || b === 0) {
      return false;
    }
    if (b > 0x7f && !allow8bit) {
      return false;
    }
  }
  return true;
};

const base64 = (bytes: Uint8Array): string => {
  let binary = "";
  for (const b of bytes) {
    binary += String.fromCodePoint(b);
  }
  return btoa(binary);
};

/** Characters a header field name may hold that an atom may not. */
const NOT_ATOM = /[(){%*\]]/u;

/** A `section` as a response names it, such as `1.HEADER.FIELDS (FROM SUBJECT)`. */
const sectionSpec = ({ part, text }: Section): string => {
  const path = part.join(".");
  if (text === null) {
    return path;
  }
  const prefix = path === "" ? "" : `${path}.`;
  if (text.kind !== "HEADER.FIELDS") {
    return prefix + text.kind;
  }
  // The parser admits only field names without `"` and `\`, so quoting never needs escapes.
  const names = text.fields.map((field) => {
    const upper = field.toUpperCase();
    return NOT_ATOM.test(upper) ? `"${upper}"` : upper;
  });
  return `${prefix}HEADER.FIELDS${text.not ? ".NOT" : ""} (${names.join(" ")})`;
};

/** The name a FETCH response gives an item: `BODY[...]<offset>` for `BODY.PEEK[...]<o.n>`. */
export const fetchItemName = (item: FetchItem): string => {
  switch (item.kind) {
    case "BODY[]": {
      const origin = item.partial ? `<${item.partial.offset}>` : "";
      return `BODY[${sectionSpec(item.section)}]${origin}`;
    }
    case "BINARY": {
      const origin = item.partial ? `<${item.partial.offset}>` : "";
      return `BINARY[${item.part.join(".")}]${origin}`;
    }
    case "BINARY.SIZE": {
      return `BINARY.SIZE[${item.part.join(".")}]`;
    }
    default: {
      return item.kind;
    }
  }
};

const MONTHS = [
  "Jan",
  "Feb",
  "Mar",
  "Apr",
  "May",
  "Jun",
  "Jul",
  "Aug",
  "Sep",
  "Oct",
  "Nov",
  "Dec",
];

const pad = (n: number): string => String(n).padStart(2, "0");

/** An INTERNALDATE `date-time`, rendered in UTC (`+0000`), without its quotes. */
export const formatDateTime = (ms: number): string => {
  const d = new Date(ms);
  return `${pad(d.getUTCDate())}-${MONTHS[d.getUTCMonth()]}-${String(d.getUTCFullYear()).padStart(4, "0")} ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())} +0000`;
};

/**
 * Builds response lines into bytes. Tokens are separated by SP as written; `open` and `close`
 * bracket a parenthesised list. `take()` hands over everything written so far.
 */
export class ResponseWriter {
  private readonly parts: Uint8Array[] = [];
  private partBytes = 0;
  private text = "";
  /** Whether the next token needs no SP before it: after `(`, `[` or at a line's start. */
  private spaced = true;

  /** UTF8=ACCEPT or IMAP4rev2 is enabled, so quoted strings may carry UTF-8; set once enabled. */
  utf8: boolean;

  constructor(utf8 = false) {
    this.utf8 = utf8;
  }

  /** A cheap upper bound; UTF-8 uses at most 3 bytes per UTF-16 code unit. */
  get bufferedBytesUpperBound(): number {
    return this.partBytes + this.text.length * 3;
  }

  /** Starts an untagged line, `* `. */
  untagged(): this {
    this.text += "*";
    this.spaced = false;
    return this;
  }

  /** Starts a line with a client's tag, which the parser admitted as tag characters only. */
  tagged(tag: string): this {
    this.text += tag;
    this.spaced = false;
    return this;
  }

  /** A generated token: a command or data name, a flag, NIL. */
  atom(token: string): this {
    this.space();
    this.text += token;
    return this;
  }

  number(n: number): this {
    return this.atom(String(n));
  }

  /** A sequence set or UID set; throws on an empty one, which the grammar has no form for. */
  set(ranges: Ranges): this {
    return this.atom(setText(ranges));
  }

  /** A string under the literal rule. */
  string(value: string | Uint8Array): this {
    let bytes = typeof value === "string" ? encoder.encode(value) : value;
    if (bytes.includes(0)) {
      bytes = encoder.encode(`=?utf-8?b?${base64(bytes)}?=`);
    }
    const allow8bit = this.utf8 && typeof value === "string";
    if (quotable(bytes, allow8bit)) {
      this.space();
      this.text += '"';
      this.raw(bytes);
      this.text += '"';
      return this;
    }
    return this.literal(bytes);
  }

  nstring(value: string | Uint8Array | null): this {
    return value === null ? this.atom("NIL") : this.string(value);
  }

  /** A literal of exactly these bytes, as for a body section. */
  literal(bytes: Uint8Array): this {
    this.literalHeader(bytes.length);
    this.flush();
    this.parts.push(bytes);
    this.partBytes += bytes.length;
    return this;
  }

  /**
   * `{size}` CRLF, for a literal whose `size` bytes the caller streams after `take()`; with
   * `binary`, `~{size}`, a literal8 (RFC 9051 §4.3), which may carry any octet.
   */
  literalHeader(size: number, binary = false): this {
    this.space();
    this.text += `${binary ? "~" : ""}{${size}}\r\n`;
    return this;
  }

  open(): this {
    this.space();
    this.text += "(";
    this.spaced = true;
    return this;
  }

  close(): this {
    this.text += ")";
    this.spaced = false;
    return this;
  }

  /** Writes the next token with no SP before it, as between the lists of `1*address` or `1*body`. */
  adjacent(): this {
    this.spaced = true;
    return this;
  }

  /** A parenthesised list of generated atoms, such as FLAGS. */
  atoms(tokens: readonly string[]): this {
    this.open();
    for (const token of tokens) {
      this.atom(token);
    }
    return this.close();
  }

  /** `[code]` and text, then the end of the line. */
  status(code: ResponseCode | null, text: string): this {
    if (code) {
      this.space();
      this.text += "[";
      this.spaced = true;
      this.code(code);
      this.text += "]";
      this.spaced = false;
    }
    this.atom(plainText(text) || "done");
    return this.end();
  }

  /** Ends the line. */
  end(): this {
    this.text += "\r\n";
    this.spaced = true;
    return this;
  }

  /**
   * The bytes written since the last `take()`. A line may go on after it, as after a streamed
   * literal: the next token is spaced as if nothing had been taken.
   */
  take(): Uint8Array {
    this.flush();
    const out = new Uint8Array(this.partBytes);
    let at = 0;
    for (const part of this.parts) {
      out.set(part, at);
      at += part.length;
    }
    this.parts.length = 0;
    this.partBytes = 0;
    return out;
  }

  private code(code: ResponseCode): void {
    this.atom(code.code);
    const args = codeArguments(code);
    if (args !== "") {
      this.atom(args);
    }
  }

  private space(): void {
    if (!this.spaced) {
      this.text += " ";
    }
    this.spaced = false;
  }

  /** Appends bytes known to be quotable to the pending text. */
  private raw(bytes: Uint8Array): void {
    this.flush();
    this.parts.push(bytes);
    this.partBytes += bytes.length;
  }

  private flush(): void {
    if (this.text !== "") {
      const bytes = encoder.encode(this.text);
      this.parts.push(bytes);
      this.partBytes += bytes.length;
      this.text = "";
    }
  }
}

/** A status response: `<tag> OK [code] text` or, with a null tag, `* OK [code] text`. */
export const statusResponse = (
  writer: ResponseWriter,
  tag: string | null,
  condition: Condition,
  code: ResponseCode | null,
  text: string
): ResponseWriter => {
  if (tag === null) {
    writer.untagged();
  } else {
    writer.tagged(tag);
  }
  writer.atom(condition);
  return writer.status(code, text);
};

/**
 * A continuation request, `+ text`; with "" a bare `+ `, the empty challenge AUTHENTICATE
 * sends when the client gave no initial response.
 */
export const continuation = (
  writer: ResponseWriter,
  text: string
): ResponseWriter => writer.tagged("+").atom(plainText(text)).end();

/** What an ESEARCH response reports (RFC 4731, RFC 7162 §3.1.10); absent items are omitted. */
export interface EsearchResult {
  tag: string;
  uid: boolean;
  min?: number;
  max?: number;
  count?: number;
  all?: Ranges;
  modseq?: number;
}

/** `* ESEARCH (TAG "t") [UID] [MIN n] [MAX n] [COUNT n] [ALL set] [MODSEQ n]`. */
export const esearchResponse = (
  writer: ResponseWriter,
  result: EsearchResult
): ResponseWriter => {
  writer
    .untagged()
    .atom("ESEARCH")
    .open()
    .atom("TAG")
    .string(result.tag)
    .close();
  if (result.uid) {
    writer.atom("UID");
  }
  const counts = [
    ["MIN", result.min],
    ["MAX", result.max],
    ["COUNT", result.count],
  ] as const;
  for (const [name, value] of counts) {
    if (value !== undefined) {
      writer.atom(name);
      writer.number(value);
    }
  }
  if (result.all !== undefined && result.all.length > 0) {
    writer.atom("ALL");
    writer.set(result.all);
  }
  if (result.modseq !== undefined) {
    writer.atom("MODSEQ");
    writer.number(result.modseq);
  }
  return writer.end();
};

/** A message in a THREAD response (RFC 5256 §4): its number, null for a dummy parent. */
export interface ThreadNode {
  n: number | null;
  children: readonly ThreadNode[];
}

/** A thread list still to write, or the `)` that closes one. */
type ThreadStep = { node: ThreadNode; adjacent: boolean } | null;

/**
 * `* THREAD (2)(3 6 (4 23)(44 7 96))` (RFC 5256 §4), each thread a list. In a list, a message's
 * number comes first, then its one child's members inline or each of several children as a list of
 * its own; a dummy writes only its children, which are always several. The trees are walked with
 * a stack: a chain of replies is as deep as the Mailbox is large.
 */
export const threadResponse = (
  writer: ResponseWriter,
  threads: readonly ThreadNode[]
): ResponseWriter => {
  writer.untagged().atom("THREAD");
  const steps: ThreadStep[] = threads
    .map((node, i) => ({ adjacent: i > 0, node }))
    .toReversed();
  for (let step = steps.pop(); step !== undefined; step = steps.pop()) {
    if (step === null) {
      writer.close();
      continue;
    }
    if (step.adjacent) {
      writer.adjacent();
    }
    writer.open();
    steps.push(null);
    let { node } = step;
    while (node.n !== null && node.children.length === 1) {
      writer.number(node.n);
      node = node.children[0] as ThreadNode;
    }
    if (node.n !== null) {
      writer.number(node.n);
    }
    const lists = node.children.map((child, i) => ({
      adjacent: i > 0 || node.n === null,
      node: child,
    }));
    steps.push(...lists.toReversed());
  }
  return writer.end();
};

/** `* VANISHED [(EARLIER)] uids` (RFC 7162 §3.2.10). */
export const vanishedResponse = (
  writer: ResponseWriter,
  uids: Ranges,
  earlier: boolean
): ResponseWriter => {
  writer.untagged().atom("VANISHED");
  if (earlier) {
    writer.atom("(EARLIER)");
  }
  return writer.set(uids).end();
};
