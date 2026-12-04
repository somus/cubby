// The boundary scanner: builds the MIME tree with byte offsets of every part body.
//
// postal-mime decodes parts but does not report where they sit in the raw message, and part
// blobIds need exactly that. This scanner takes the raw message in chunks, in one pass, and
// records for every leaf the offset and length of its still-encoded body. A caller that
// holds the whole message pushes it as one chunk.
//
// Rules, chosen to agree with postal-mime on well-formed and common malformed input:
// - Lines end at LF; CRs before the LF belong to the line break.
// - A delimiter is a line starting with `--<boundary>`, optionally `--` (close), then only
//   spaces, tabs or CRs. The line break before a delimiter belongs to the delimiter, so it is
//   not part of the preceding part (RFC 2046 §5.1.1).
// - Preamble and epilogue are ignored. A missing close delimiter ends the last part at the
//   end of its parent. A delimiter of an enclosing multipart ends every nested part: each line
//   is tested against the open boundaries outermost first, and a multipart's own boundary is
//   no longer tested once it is closed.
// - message/rfc822 parts are leaves, as in RFC 8621 bodyStructure. With `imap`, one whose body is
//   not transfer-encoded is also scanned as a message of its own, for IMAP alone (below).
//
// Limits: a multipart without a boundary parameter is a text/plain leaf; nesting deeper than
// MAX_DEPTH or more than MAX_PARTS parts turns the rest into application/octet-stream leaves;
// boundaries are matched byte for byte (case-sensitive), and a CR alone is not a line break.
// Headers are read into fields within budgets (headers.ts): the message's own within
// TOP_HEADER, each part's within PART_HEADER, all of them within MESSAGE_HEADERS. A header
// past its budget is read only as far as the budget goes; a part whose header could not be
// read at all is an application/octet-stream leaf. Body offsets never depend on the budget.
//
// Streaming: the scanner holds no line and no part body, only state. The open boundaries are
// matched together, a byte at a time, in one walk of a trie of their delimiters (`DashNode`), so
// boundaries that share a prefix cost it once a line; a header is held up to its budget and one
// byte more; a leaf's
// decoded size is counted as its bytes pass. A line taken into a part before it turned out to
// be a delimiter is given back from the state saved at its start. With `retain`, the encoded
// bytes of every leaf that can be a textBody or htmlBody part (text/plain or text/html, not an
// attachment) are kept, within RETAIN_PLAIN or RETAIN_HTML per leaf and RETAIN_MESSAGE in all,
// in byte order; a leaf cut by them keeps its first bytes.
//
// IMAP fields: with `imap`, every part also gets `BodyPart.imap`: its header's length, the header
// values BODYSTRUCTURE shows, the line count of a text/* or message/rfc822 body, and for the
// message's own root whether the header text is its bytes. Lines are counted as the scan passes
// them, so a body the scan runs over without looking (a part no delimiter can end) has its line
// breaks counted with indexOf. The encapsulated message of a message/rfc822 part in 7bit, 8bit or
// binary is scanned in the same pass, its envelope read from its header, within MAX_DEPTH and a
// part count and header budget of its own, so the JMAP tree is the same with `imap` as without.

import type {
  BodyPart,
  ImapEnvelope,
  ImapPart,
  TransferEncoding,
} from "@cubby/model";
import { IMAP_STRUCTURE_CAP } from "@cubby/model";

import { utf8Length } from "./bytes";
import { imapEnvelope } from "./envelope";
import {
  countHeaderScan,
  headerBudget,
  lastValue,
  parseStructured,
  partLimits,
  readHeader,
  readHeaderPrefix,
  spendHeader,
  spendPartHeader,
  TOP_HEADER,
} from "./headers";
import type {
  HeaderBudget,
  HeaderField,
  HeaderLimits,
  HeaderRead,
  Structured,
} from "./headers";
import { latin1, sizeCounter, utf8Ends, utf8Step, utf8Walk } from "./part";
import type { SizeCounter, Utf8Walk } from "./part";

export const MAX_DEPTH = 64;
export const MAX_PARTS = 10_000;
/**
 * The parts of all encapsulated messages together, and their headers' budget: an IMAP structure
 * past them would outgrow the row that stores it (a 1.19 MiB message holding one message of 10k
 * parts gave 2.8 MB of structure). A message whose scan reached them keeps no `imap.body`.
 */
export const MAX_ENCLOSED_PARTS = 1000;
const ENCLOSED_HEADERS = { bytes: 128 * 1024, fields: 1024 };
/** Encoded bytes kept of one text/plain leaf: TEXT_CAP's 256 Ki code units, 3 bytes each, base64. */
export const RETAIN_PLAIN = 1024 * 1024;
/** Encoded bytes kept of one text/html leaf: 4 Mi characters of ASCII HTML, base64. */
export const RETAIN_HTML = 6 * 1024 * 1024;
/** Encoded bytes kept of all leaves of one message. */
export const RETAIN_MESSAGE = 8 * 1024 * 1024;

const LF = 0x0a;
const CR = 0x0d;
const DASH = 0x2d;
const SP = 0x20;
const TAB = 0x09;
const MEDIA_TYPE = /^[^/\s]+\/[^/\s]+$/u;
const ANGLE = /^\s*<|>\s*$/gu;

export interface ScanResult {
  /** Header fields of the top-level message, as far as TOP_HEADER allows. */
  fields: HeaderField[];
  /** Byte offset where the top-level header fields end (start of the blank line). */
  headerEnd: number;
  /** Whether the top-level header went past TOP_HEADER, so `fields` holds only its start. */
  headerTruncated: boolean;
  root: BodyPart;
}

/** What a push scan found: the tree, the message's own header and the leaves kept. */
export interface Scan extends ScanResult {
  /** The message's own header as read. */
  top: HeaderRead;
  /** With `retain`, the encoded bytes kept of each leaf that can be body text, by partId. */
  retained: Map<string, Uint8Array>;
  /** Part headers cut by their budget, leaves cut by the retention caps. */
  warnings: string[];
}

export interface ScanOptions {
  /**
   * The message's own header, already read with `readHeader` within TOP_HEADER; read here
   * when absent. It counts against the message's header budget either way.
   */
  top?: HeaderRead | undefined;
  /** Receives one note when part headers were cut by their budget. */
  warnings?: string[];
  /** As PushScanOptions.imap. */
  imap?: boolean;
}

export interface PushScanOptions {
  /** When set, collects the header fields of every leaf by partId. */
  headers?: Map<string, HeaderField[]>;
  /**
   * With `headers`, also collects every multipart's header fields by the partId its children
   * extend, the message's own under "". Every entity is then in the map in the order its header
   * appears.
   */
  containers?: boolean;
  /** Whether to keep the encoded bytes of the leaves that can be body text. */
  retain?: boolean;
  /** Whether to record the IMAP fields (`BodyPart.imap`) and scan encapsulated messages. */
  imap?: boolean;
}

/** The message's own header as read, where it ends and where the body starts. */
export interface TopHeader {
  bodyStart: number;
  header: HeaderRead;
  headerEnd: number;
}

export interface PushScanner {
  /** Takes the next bytes of the message. The scanner keeps no reference to `chunk`. */
  push: (chunk: Uint8Array) => void;
  /** Ends the message and returns what the scan found. */
  end: () => Scan;
  /** The message's own header once it has been read, else null; kept if a push throws. */
  topHeader: () => TopHeader | null;
}

/** The scanner's options; `top` only for a message scanned whole (ScanOptions). */
interface ScannerOptions extends PushScanOptions {
  top?: HeaderRead | undefined;
}

/**
 * Bytes the scanner took and walked, and the most bytes it held at once (headers up to their
 * budget, retained leaves), so tests can check that work is linear and memory bounded.
 */
export interface ScanMeter {
  held: number;
  input: number;
  work: number;
}

let meter: ScanMeter | null = null;

/** Counts the push scanner's work into `counter` until called with null. */
export const meterScan = (counter: ScanMeter | null): void => {
  meter = counter;
};

const countWork = (n: number): void => {
  if (meter) {
    meter.work += n;
  }
};

type Common = Omit<
  BodyPart,
  "type" | "offset" | "length" | "size" | "subParts" | "partId"
>;

const encodingOf = (value: string | null): TransferEncoding => {
  switch (value?.trim().toLowerCase()) {
    case "base64": {
      return "base64";
    }
    case "quoted-printable": {
      return "qp";
    }
    case "8bit":
    case "binary": {
      return "8bit";
    }
    default: {
      // 7bit, absent, or an unknown encoding (x-uuencode and the like): served as is.
      return "7bit";
    }
  }
};

const defaultType = (parentSubtype: string | null): string =>
  parentSubtype === "digest" ? "message/rfc822" : "text/plain";

const splitLanguage = (value: string | null): string[] | null =>
  value
    ? value
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean)
    : null;

/** The BodyPart properties every part takes from its own header fields. */
const commonProps = (fields: readonly HeaderField[], type: string): Common => {
  const ct = parseStructured(lastValue(fields, "content-type") ?? "");
  const dispRaw = lastValue(fields, "content-disposition");
  const disp = dispRaw === null ? null : parseStructured(dispRaw);
  const name = disp?.params.get("filename") ?? ct.params.get("name") ?? null;
  return {
    charset: type.startsWith("text/")
      ? (ct.params.get("charset") ?? null)
      : null,
    cid: lastValue(fields, "content-id")?.replaceAll(ANGLE, "").trim() || null,
    disposition: disp?.value || null,
    encoding: encodingOf(lastValue(fields, "content-transfer-encoding")),
    language: splitLanguage(lastValue(fields, "content-language")),
    location: lastValue(fields, "content-location") || null,
    name: name?.trim() || null,
  };
};

/** Transfer encodings `BodyPart.encoding` names exactly. */
const NAMED_ENCODINGS = new Set(["7bit", "8bit", "base64", "quoted-printable"]);

type ImapProps = Omit<ImapPart, "header">;

/** A transfer encoding as written when `BodyPart.encoding` does not name it, else undefined. */
const unnamedEncoding = (
  fields: readonly HeaderField[]
): string | undefined => {
  const cte = lastValue(fields, "content-transfer-encoding")?.trim();
  return cte && !NAMED_ENCODINGS.has(cte.toLowerCase()) ? cte : undefined;
};

const dispositionParams = (
  fields: readonly HeaderField[]
): [string, string][] => {
  const disposition = lastValue(fields, "content-disposition");
  return disposition ? [...parseStructured(disposition).params] : [];
};

/**
 * The IMAP fields an entity takes from its own header, `declared` its parsed Content-Type; its
 * parameters only while the scanner keeps the declared type.
 */
const imapProps = (
  fields: readonly HeaderField[],
  declared: Structured,
  keepsType: boolean
): ImapProps => {
  const values: [keyof ImapProps, unknown][] = [
    ["params", keepsType ? [...declared.params] : []],
    ["description", lastValue(fields, "content-description")],
    ["md5", lastValue(fields, "content-md5")],
    ["encoding", unnamedEncoding(fields)],
    ["dispositionParams", dispositionParams(fields)],
  ];
  const out: Record<string, unknown> = {};
  for (const [key, value] of values) {
    // Empty values are left out, so a part's JSON holds only what it has.
    if (Array.isArray(value) ? value.length > 0 : Boolean(value)) {
      out[key] = value;
    }
  }
  return out as ImapProps;
};

/** Transfer encodings an encapsulated message is scanned in: its bytes are the message. */
const IDENTITY = new Set<TransferEncoding>(["7bit", "8bit"]);

/** Whether a frame is a message/rfc822 leaf whose message is its bytes as they stand. */
const encapsulates = (frame: {
  type: string;
  common: Common | null;
  imap: ImapProps | null;
}): boolean => {
  const cte = frame.imap?.encoding?.toLowerCase();
  const encoding = frame.common?.encoding ?? "base64";
  return (
    frame.type === "message/rfc822" &&
    (cte === undefined ? IDENTITY.has(encoding) : cte === "binary")
  );
};

/** Whether a frame's finished part counts its lines: a text/* or message/rfc822 leaf. */
const countsLines = (frame: {
  dash: Uint8Array | null;
  type: string;
}): boolean =>
  frame.dash === null &&
  (frame.type.startsWith("text/") || frame.type === "message/rfc822");

/**
 * Work a call into the engine counts for, in bytes: an `indexOf` costs about what comparing 16
 * bytes in a loop does, so 25 MiB of bare LFs took 390 ms searched an LF at a time, and a line
 * set up for delimiter matching about as much (host, Bun 1.4.3, 2026-10-28).
 */
const CALL_WORK = 16;

/**
 * The first LF in bytes[from, end), or -1: the first CALL_WORK bytes compared in place, so a short
 * line costs no call, and the rest by `indexOf`, which is faster over a long one.
 */
const nextLf = (bytes: Uint8Array, from: number): number => {
  const near = Math.min(from + CALL_WORK, bytes.length);
  for (let i = from; i < near; i += 1) {
    if (bytes[i] === LF) {
      return i;
    }
  }
  if (near === bytes.length) {
    return -1;
  }
  countWork(CALL_WORK);
  return bytes.indexOf(LF, near);
};

/** Whether the line at bytes[start] starts `--`, as a delimiter does. */
const twoDashes = (bytes: Uint8Array, start: number): boolean =>
  bytes[start] === DASH && bytes[start + 1] === DASH;

/** Whether the line bytes[start, lf) holds only CRs: a blank line, which ends a header. */
const isBlank = (bytes: Uint8Array, start: number, lf: number): boolean => {
  let i = start;
  while (i < lf && bytes[i] === CR) {
    i += 1;
  }
  return i === lf;
};

/** Line breaks in `bytes[from, end)`, counted a byte at a time: one search per LF cost 16 times more. */
const countLf = (bytes: Uint8Array, from: number): number => {
  let n = 0;
  for (let i = from; i < bytes.length; i += 1) {
    if (bytes[i] === LF) {
      n += 1;
    }
  }
  return n;
};

/**
 * The `--boundary` delimiter as raw bytes. The boundary is read from the bytes of the last
 * Content-Type field taken one character per byte, so an 8-bit boundary matches whatever
 * bytes the sender wrote, whichever charset the header text was decoded with.
 */
const dashBoundaryBytes = (
  raw: Uint8Array,
  header: HeaderRead
): Uint8Array | null => {
  const at = header.fields.findLastIndex((f) => f.name === "content-type");
  const start = header.starts[at];
  if (start === undefined) {
    return null;
  }
  const field = latin1(
    raw.subarray(start, header.starts[at + 1] ?? header.cut)
  );
  const value = field
    .slice(field.indexOf(":") + 1)
    .replaceAll(/\r?\n/gu, "")
    .trim();
  const boundary = parseStructured(value).params.get("boundary");
  if (!boundary) {
    return null;
  }
  const s = `--${boundary}`;
  const out = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i += 1) {
    out[i] = (s.codePointAt(i) ?? 0) % 256;
  }
  return out;
};

/** An entity's header while it is read: its first bytes, up to the budget and one byte more. */
interface HeaderHold {
  buf: Uint8Array;
  /** Bytes of `buf` filled. */
  len: number;
  /** `limits.bytes + 1`. */
  cap: number;
  /** The UTF-8 check of the whole header, started once it outgrew `cap`. */
  utf8: Utf8Walk | null;
}

/** A leaf's kept encoded bytes. */
interface Keep {
  buf: Uint8Array;
  len: number;
  cap: number;
}

const PREAMBLE = 0;
const IN_PART = 1;
const EPILOGUE = 2;

/** One entity on the path from the message to the innermost one being read. */
interface Frame {
  start: number;
  depth: number;
  /** The partId its children's ids extend; null for the message itself. */
  id: string | null;
  parentSubtype: string | null;
  /** Where the bytes taken into it end. */
  fed: number;
  /** Set while its header is read. */
  hold: HeaderHold | null;
  limits: HeaderLimits;
  /** The header pass's byte count, known once a blank line ended the header. */
  scanned: number;
  bodyStart: number;
  common: Common | null;
  type: string;
  /** A multipart's delimiter and children; null for a leaf. */
  dash: Uint8Array | null;
  /** Its delimiter's node in the trie of open delimiters, while it may still match. */
  node: DashNode | null;
  subtype: string;
  subParts: BodyPart[];
  state: number;
  /** Start of the current part's range. */
  open: number;
  /** Ranges opened, each by a delimiter. */
  ranges: number;
  /** A leaf's decoded size; null when it is its length. */
  size: SizeCounter | null;
  keep: Keep | null;
  /** Inside an encapsulated message, which only IMAP sees. */
  nested: boolean;
  /** With `imap`, what its header gave, set once the header is read. */
  imap: ImapProps | null;
  /** Line breaks before `bodyStart`. */
  lfBody: number;
  /** An encapsulated message's root: the message/rfc822 frame whose body it is. */
  encloser: Frame | null;
  /** A message/rfc822 frame: its encapsulated message's envelope. */
  envelope: ImapEnvelope | null;
  /** A message/rfc822 frame: `enclosedCuts()` when its message was opened. */
  cutsAtOpen: number;
  /** The message's own root: ImapPart.headerExact. */
  headerExact: boolean;
}

/**
 * One open delimiter in the trie of them all. A node hangs from the node whose dash its own shares
 * the longest prefix with: in `kids`, keyed by the position where it leaves that dash and its byte
 * there, or in `ends`, shortest first, when it is a prefix of that dash. A line walks one path down
 * the trie, each byte compared once, and passes every delimiter it may be: 64 nested boundaries
 * sharing a 1,000-byte prefix cost about 60 steps a byte when each was matched alone.
 */
interface DashNode {
  dash: Uint8Array;
  /** The multipart; null for the root, whose dash is the `--` that starts every delimiter. */
  frame: Frame | null;
  up: DashNode | null;
  /** Its key in `up.kids`, or -1 in `up.ends`. */
  key: number;
  kids: Map<number, DashNode> | null;
  ends: DashNode[];
}

const dashKey = (pos: number, b: number): number => pos * 256 + b;

/** How far `a` and `b` agree from `from`, where their first `from` bytes are known to. */
const agreeFrom = (a: Uint8Array, b: Uint8Array, from: number): number => {
  let pos = from;
  while (pos < a.length && pos < b.length && a[pos] === b[pos]) {
    pos += 1;
  }
  countWork(pos - from + 1);
  return pos;
};

/** Where a dash of `length` bytes, a prefix of `at`'s, goes in `at.ends`. */
const endAt = (at: DashNode, length: number): number => {
  let after = 0;
  while ((at.ends[after]?.dash.length ?? length) < length) {
    after += 1;
  }
  return after;
};

/**
 * The node a dash that agrees with `at`'s for `pos` bytes goes on down to: the same dash as one of
 * `at.ends` when it ends there, else the kid keyed by its byte at `pos`; undefined when none.
 */
const nextAt = (
  at: DashNode,
  dash: Uint8Array,
  pos: number
): DashNode | undefined => {
  if (pos < dash.length) {
    return at.kids?.get(dashKey(pos, dash[pos] as number));
  }
  const same = at.ends[endAt(at, pos)];
  return same?.dash.length === pos ? same : undefined;
};

/** Hangs `node`, whose dash agrees with `at`'s for `pos` bytes, from `at`. */
const hang = (at: DashNode, node: DashNode, pos: number): DashNode => {
  node.up = at;
  if (pos === node.dash.length) {
    at.ends.splice(endAt(at, pos), 0, node);
  } else {
    node.key = dashKey(pos, node.dash[pos] as number);
    at.kids ??= new Map();
    at.kids.set(node.key, node);
  }
  return node;
};

/**
 * Adds `frame`'s dash under `root`, walking the path its bytes take, each compared once; the same
 * dash again hangs under the first. A frame is added when its header ends, as the innermost open
 * entity, and taken out before any frame around it, so a node never has a child when it is taken
 * out.
 */
const addDash = (root: DashNode, frame: Frame, dash: Uint8Array): DashNode => {
  const node: DashNode = {
    dash,
    ends: [],
    frame,
    key: -1,
    kids: null,
    up: null,
  };
  let at = root;
  let pos = 0;
  for (;;) {
    pos = agreeFrom(at.dash, dash, pos);
    const next = nextAt(at, dash, pos);
    if (next === undefined) {
      return hang(at, node, pos);
    }
    // A kid agrees one byte further; the same dash ends where it is.
    pos += Number(pos < dash.length);
    at = next;
  }
};

/** Takes `frame`'s delimiter out of the trie: it can match no more. */
const dropDash = (frame: Frame): void => {
  const { node } = frame;
  const up = node?.up;
  if (!(node && up)) {
    return;
  }
  if (node.key === -1) {
    up.ends.splice(up.ends.indexOf(node), 1);
  } else {
    up.kids?.delete(node.key);
  }
  node.up = null;
};

/** A line's walk down the trie (`feed`) before it has left it. */
const WALKING = -2;

// The state of a delimiter match: bytes of the dash matched (0 to its length), then:
const DASH1 = -1;
const OPEN_TAIL = -2;
const CLOSE_TAIL = -3;
const DEAD = -4;

const isTail = (b: number): boolean => b === SP || b === TAB || b === CR;

/** The match state after the whole dash, on byte `b`. */
const afterDash = (b: number): number => {
  if (b === DASH) {
    return DASH1;
  }
  return isTail(b) ? OPEN_TAIL : DEAD;
};

/** The next match state of `dash` at `st` after byte `b`. */
const step = (dash: Uint8Array, st: number, b: number): number => {
  if (st >= 0 && st < dash.length) {
    return dash[st] === b ? st + 1 : DEAD;
  }
  if (st === dash.length) {
    return afterDash(b);
  }
  if (st === DASH1) {
    return b === DASH ? CLOSE_TAIL : DEAD;
  }
  return isTail(b) ? st : DEAD;
};

type Kind = "open" | "close";

const kindAt = (dash: Uint8Array, st: number): Kind | null => {
  if (st === dash.length || st === OPEN_TAIL) {
    return "open";
  }
  return st === CLOSE_TAIL ? "close" : null;
};

/**
 * Where the range of a part ends when a delimiter starts a line at `lineStart`: before the
 * line break that ends the previous line (its LF, and a CR before it), not before `min`.
 * `last` is the byte before that LF.
 */
const breakBefore = (lineStart: number, min: number, last: number): number => {
  let e = lineStart;
  if (e > min) {
    e -= 1;
    if (e > min && last === CR) {
      e -= 1;
    }
  }
  return e;
};

/**
 * The bytes findHeaderEnd walks for an entity `[start, end)` whose header ran to `end`: up to
 * `end`, and one more when its last line, starting at `lastLine`, has no LF before `end`.
 */
const headerScanTo = (start: number, end: number, lastLine: number): number =>
  end - start + Number(end > start && end > lastLine);

const grow = (buf: Uint8Array, need: number, cap: number): Uint8Array => {
  if (need <= buf.length) {
    return buf;
  }
  const next = new Uint8Array(
    Math.min(cap, Math.max(need, 2 * buf.length, 256))
  );
  next.set(buf);
  return next;
};

/** Copies `bytes[from, to)` after the first `len` bytes of `buf`, within `cap`; returns `buf`. */
const append = (
  buf: Uint8Array,
  len: number,
  cap: number,
  [bytes, from, to]: [Uint8Array, number, number]
): Uint8Array => {
  const n = Math.min(to - from, cap - len);
  if (n <= 0) {
    return buf;
  }
  const out = grow(buf, len + n, cap);
  out.set(bytes.subarray(from, from + n), len);
  countWork(n);
  return out;
};

/** A saved state of the innermost frame at the start of a line it took before it resolved. */
interface Mark {
  frame: Frame;
  size: number[] | null;
  utf8: Utf8Walk | null;
}

/** The line before the current one: where it starts and the byte before its LF. */
interface Line {
  last: number;
  start: number;
}

/**
 * A delimiter whose dash ends in a CR, on a line that is the dash and an LF: it is a delimiter
 * only while its line keeps that CR, and a delimiter of an enclosing multipart on the next line
 * takes the CR with the line break. Until the next line tells, the frames it would end are set
 * aside, unfinished.
 */
interface Pending {
  /** The stack index of the multipart whose delimiter it is. */
  at: number;
  /** Its state before the delimiter. */
  state: number;
  open: number;
  ranges: number;
  /** Whether the delimiter opened a child. */
  child: boolean;
  /** The frames it would end, outermost first, and where their range would end. */
  aside: Frame[];
  end: number;
  /** Where the delimiter line starts, and the line before it. */
  lineStart: number;
  before: Line;
  /** Line breaks before `lineStart` and before `end`. */
  lfLine: number;
  lfEnd: number;
}

/** Where a frame's range ends, and what its innermost frame still takes before it ends. */
interface Ending {
  /** Start of the range's last line. */
  lastLine: number;
  /** Whether the innermost frame's bytes end with its own last line (no LF), rather than with
   * a line break a delimiter takes. */
  ownLastLine: boolean;
  /** Where the bytes the innermost frame takes from the current chunk end. */
  upTo: number;
  /** Line breaks before the range's end. */
  lfEnd: number;
}

interface Scanner {
  /** Scans a chunk's lines; the chunk is read until `flush` or `finish`. */
  scan: (chunk: Uint8Array) => void;
  /** Takes what is still needed of the current chunk, so the caller can let it go. */
  flush: () => void;
  finish: () => Scan;
  topHeader: () => TopHeader | null;
}

/**
 * The parts opened and the header budget left, of the JMAP tree or of encapsulated messages, and
 * how many parts `limit` refused.
 */
interface Counts {
  budget: HeaderBudget;
  parts: number;
  limit: number;
  refused: number;
}

const createScanner = (opts: ScannerOptions): Scanner => {
  const tree: Counts = {
    budget: headerBudget(),
    limit: MAX_PARTS,
    parts: 0,
    refused: 0,
  };
  const enclosed: Counts = {
    budget: { ...ENCLOSED_HEADERS, cutParts: 0 },
    limit: MAX_ENCLOSED_PARTS,
    parts: 0,
    refused: 0,
  };
  const countsOf = (frame: { nested: boolean }): Counts =>
    frame.nested ? enclosed : tree;
  /** Whether a part limit was reached: the counts refused a part. */
  const full = (counts: Counts): boolean => {
    const reached = counts.parts >= counts.limit;
    counts.refused += Number(reached);
    return reached;
  };
  /** Grows whenever encapsulated messages lose a part to their limits. */
  const enclosedCuts = (): number =>
    enclosed.refused + enclosed.budget.cutParts;
  const stack: Frame[] = [];
  const retained = new Map<string, Uint8Array>();
  const warnings: string[] = [];
  let retainedTotal = 0;
  let held = 0;
  let top: TopHeader | null = null;

  // The current chunk and its offset in the message; the byte before it.
  let chunk: Uint8Array = new Uint8Array();
  let base = 0;
  let total = 0;
  let carry = LF;

  // The current line: where it starts, whether it has begun, whether it is all CRs so far, and
  // whether it may still be a delimiter.
  let lineStart = 0;
  let atLineStart = true;
  let allCR = true;
  let candidates = false;
  let mark: Mark | null = null;
  // The open delimiters (`DashNode`), and a line's walk down them (`feed`): the node it follows and
  // the bytes of its dash the line matched, or where the line left the trie (WALKING while it walks);
  // the delimiters the line holds whole; its length, its last byte other than a space, tab or CR,
  // and the two bytes after the walk.
  const dashes: DashNode = {
    dash: new Uint8Array([DASH, DASH]),
    ends: [],
    frame: null,
    key: -1,
    kids: null,
    up: null,
  };
  let walkNode = dashes;
  let walkPos = 0;
  let walkEnd = WALKING;
  const whole: DashNode[] = [];
  let lineLen = 0;
  let lastSolid = -1;
  let after0 = -1;
  let after1 = -1;
  // The position from which a byte other than a space, tab or CR rules the line out.
  let ruledFrom = Number.POSITIVE_INFINITY;
  // The line before the current one: where it starts and the byte before its LF.
  let prevStart = 0;
  let prevLast = LF;
  let pending: Pending | null = null;
  // Set once no boundary can match and the innermost entity is a body: the rest is its bytes.
  let quiet = false;
  // Line breaks before lineStart; with `imap`, those of the quiet rest when a part counts them.
  let lfs = 0;
  let quietCount = false;
  let quietLfs = 0;
  /** Line breaks before `pos`, a position of the current line or of the line break before it. */
  const lfBefore = (pos: number): number => (pos >= lineStart ? lfs : lfs - 1);

  const hold = (n: number): void => {
    held += n;
    if (meter && held > meter.held) {
      meter.held = held;
    }
  };

  const open = (
    start: number,
    depth: number,
    id: string | null,
    [parentSubtype, nested]: [string | null, boolean]
  ): void => {
    const counts = countsOf({ nested });
    counts.parts += 1;
    const limits = depth === 0 ? TOP_HEADER : partLimits(counts.budget);
    stack.push({
      bodyStart: start,
      common: null,
      cutsAtOpen: 0,
      dash: null,
      depth,
      encloser: null,
      envelope: null,
      fed: start,
      headerExact: false,
      hold: {
        buf: new Uint8Array(),
        cap: Math.max(0, limits.bytes) + 1,
        len: 0,
        utf8: null,
      },
      id,
      imap: null,
      keep: null,
      lfBody: 0,
      limits,
      nested,
      node: null,
      open: start,
      parentSubtype,
      ranges: 0,
      scanned: 0,
      size: null,
      start,
      state: PREAMBLE,
      subParts: [],
      subtype: "",
      type: "",
    });
  };

  /** Takes `bytes[from, to)` into `frame`: its header while it is read, else its leaf body. */
  const takeBytes = (
    frame: Frame,
    bytes: Uint8Array,
    from: number,
    to: number
  ): void => {
    const n = to - from;
    if (n <= 0) {
      return;
    }
    const h = frame.hold;
    if (h !== null) {
      const fit = Math.max(0, Math.min(n, h.cap - h.len));
      if (fit > 0) {
        const before = h.buf.length;
        h.buf = append(h.buf, h.len, h.cap, [bytes, from, to]);
        hold(h.buf.length - before);
        h.len += fit;
      }
      if (fit < n) {
        // Past the budget only the UTF-8 judgement needs the bytes.
        if (h.utf8 === null) {
          h.utf8 = utf8Walk();
          utf8Step(h.utf8, h.buf, 0, h.len);
          countWork(h.len);
        }
        utf8Step(h.utf8, bytes, from + fit, to);
        countWork(n - fit);
      }
      return;
    }
    if (frame.size !== null) {
      frame.size.take(bytes, from, to);
      countWork(n);
    }
    const k = frame.keep;
    if (k !== null && k.len < k.cap) {
      const before = k.buf.length;
      k.buf = append(k.buf, k.len, k.cap, [bytes, from, to]);
      hold(k.buf.length - before);
      k.len = Math.min(k.cap, k.len + n);
    }
  };

  /** Takes the current chunk's bytes up to `to` into `frame`. */
  const take = (frame: Frame, to: number): void => {
    if (to > frame.fed) {
      takeBytes(frame, chunk, frame.fed - base, to - base);
      frame.fed = to;
    }
  };

  const saveMark = (frame: Frame): Mark => ({
    frame,
    size: frame.size?.mark() ?? null,
    utf8: frame.hold?.utf8 ? [...frame.hold.utf8] : null,
  });

  /** Gives back what `m.frame` took after `at`, where `m` was saved. */
  const restoreMark = (m: Mark, at: number): void => {
    const { frame } = m;
    if (m.size !== null) {
      frame.size?.restore(m.size);
    }
    if (frame.hold !== null) {
      frame.hold.utf8 = m.utf8;
      frame.hold.len = Math.min(frame.hold.len, at - frame.start);
    }
    if (frame.keep !== null) {
      frame.keep.len = Math.min(frame.keep.len, at - frame.bodyStart);
    }
    frame.fed = at;
  };

  /** Reads `frame`'s header `[start, headerEnd)`, taking it up to `upTo` unless it is in place. */
  const readFrameHeader = (
    frame: Frame,
    [start, headerEnd]: [number, number],
    upTo: number
  ): { raw: Uint8Array; read: HeaderRead } => {
    const h = frame.hold as HeaderHold;
    if (frame.depth === 0 && opts.top) {
      // Read by the caller from the whole message, which is the current chunk.
      return { raw: chunk, read: opts.top };
    }
    // The whole header in the current chunk, none of it taken: read where it lies.
    if (
      frame.fed === frame.start &&
      start >= base &&
      headerEnd <= base + chunk.length
    ) {
      return {
        raw: chunk,
        read: readHeader(chunk, start - base, headerEnd - base, frame.limits),
      };
    }
    take(frame, upTo);
    const len = headerEnd - start;
    const read =
      len <= h.len
        ? readHeader(h.buf, 0, len, frame.limits)
        : readHeaderPrefix(
            h.buf,
            0,
            { available: h.len, end: len },
            frame.limits,
            h.utf8 !== null && utf8Ends(h.utf8)
          );
    return { raw: h.buf, read };
  };

  /**
   * The type the scanner gives an entity declared `type`: a multipart without a boundary is
   * text/plain, and one past MAX_DEPTH or MAX_PARTS, or an entity whose header the budget left
   * entirely unread, is application/octet-stream.
   */
  const scannedType = (
    frame: Frame,
    header: HeaderRead,
    type: string,
    boundary: string | undefined
  ): string => {
    if (header.truncated && header.fields.length === 0) {
      return "application/octet-stream";
    }
    if (!type.startsWith("multipart/")) {
      return type;
    }
    if (!boundary) {
      return "text/plain";
    }
    return frame.depth >= MAX_DEPTH || full(countsOf(frame))
      ? "application/octet-stream"
      : type;
  };

  /** Reads `frame`'s header and spends it from the budget. */
  const takeHeader = (
    frame: Frame,
    range: [number, number],
    upTo: number
  ): { raw: Uint8Array; read: HeaderRead } => {
    const { raw, read } = readFrameHeader(frame, range, upTo);
    held -= (frame.hold as HeaderHold).buf.length;
    frame.hold = null;
    const { budget } = countsOf(frame);
    if (frame.depth === 0) {
      spendHeader(budget, read);
    } else {
      spendPartHeader(budget, read);
    }
    return { raw, read };
  };

  /** Sets a leaf up to count its decoded size and, when it can be body text, keep its text. */
  const startLeaf = (frame: Frame, fields: HeaderField[]): void => {
    const common = frame.common as Common;
    if (!frame.nested) {
      opts.headers?.set(frame.id ?? "1", fields);
    }
    frame.size = sizeCounter(common.encoding);
    const eligible =
      !frame.nested &&
      common.disposition !== "attachment" &&
      (frame.type === "text/plain" || frame.type === "text/html");
    if (opts.retain && eligible) {
      const cap = Math.min(
        frame.type === "text/html" ? RETAIN_HTML : RETAIN_PLAIN,
        RETAIN_MESSAGE - retainedTotal
      );
      frame.keep = { buf: new Uint8Array(), cap, len: 0 };
    }
  };

  /** Sets a multipart up to match its delimiter, `boundary` as the header was read. */
  const startMultipart = (
    frame: Frame,
    { raw, read }: { raw: Uint8Array; read: HeaderRead },
    boundary: string
  ): void => {
    if (opts.containers && !frame.nested) {
      opts.headers?.set(frame.id ?? "", read.fields);
    }
    frame.subtype = frame.type.slice("multipart/".length);
    frame.dash =
      dashBoundaryBytes(raw, read) ?? new TextEncoder().encode(`--${boundary}`);
    frame.node = addDash(dashes, frame, frame.dash);
  };

  /**
   * With `imap`, records what `frame`'s header gives IMAP. Its header text and blank line give back
   * its bytes only when the blank line ends in an LF (`lineEnded`) or there is none (`noBlank`).
   */
  const noteImap = (
    frame: Frame,
    read: HeaderRead,
    [declared, declaredType]: [Structured, string],
    blank: { lfBody: number; lineEnded: boolean; noBlank: boolean }
  ): void => {
    if (!opts.imap) {
      return;
    }
    frame.imap = imapProps(read.fields, declared, frame.type === declaredType);
    frame.lfBody = blank.lfBody;
    frame.headerExact = read.exact && (blank.lineEnded || blank.noBlank);
    if (frame.encloser) {
      frame.encloser.envelope = imapEnvelope(read.fields);
    }
  };

  /**
   * Ends `frame`'s header at `headerEnd`, its body starting at `bodyStart` after `lfBody` line
   * breaks; `lineEnded` when the blank line between them ends in an LF.
   */
  const endHeader = (
    frame: Frame,
    [start, headerEnd, bodyStart]: [number, number, number],
    upTo: number,
    [lfBody, lineEnded]: [number, boolean]
  ): void => {
    const { raw, read } = takeHeader(frame, [start, headerEnd], upTo);
    if (frame.depth === 0) {
      top = { bodyStart, header: read, headerEnd };
    }
    const { fields } = read;
    const declared = parseStructured(lastValue(fields, "content-type") ?? "");
    const declaredType = MEDIA_TYPE.test(declared.value)
      ? declared.value
      : defaultType(frame.parentSubtype);
    const boundary = declared.params.get("boundary");
    frame.common = commonProps(fields, declaredType);
    frame.type = scannedType(frame, read, declaredType, boundary);
    frame.bodyStart = bodyStart;
    frame.fed = bodyStart;
    noteImap(frame, read, [declared, declaredType], {
      lfBody,
      lineEnded,
      noBlank: bodyStart === headerEnd,
    });
    if (frame.type.startsWith("multipart/") && boundary) {
      startMultipart(frame, { raw, read }, boundary);
    } else {
      startLeaf(frame, fields);
    }
  };

  /**
   * Counts the header pass of `frame`, whose range `[start, end)` ends as `at` says: a header
   * still being read ran to the end of the range (a last line of CRs alone is its blank line),
   * and a blank line that was the range's last line lost its LF to a delimiter.
   */
  const settleHeader = (
    frame: Frame,
    [start, end]: [number, number],
    at: Ending
  ): void => {
    if (frame.hold !== null) {
      const blank = at.ownLastLine && allCR && end > at.lastLine;
      endHeader(frame, [start, blank ? at.lastLine : end, end], at.upTo, [
        at.lfEnd,
        false,
      ]);
      frame.scanned = headerScanTo(start, end, at.lastLine);
    } else if (frame.bodyStart > end) {
      frame.scanned = headerScanTo(start, end, at.lastLine);
    }
    countHeaderScan(frame.scanned);
  };

  /** Records what was kept of leaf `leafId`, `length` bytes long, warning when it was cut. */
  const keepText = (frame: Frame, leafId: string, length: number): void => {
    const k = frame.keep;
    if (k === null) {
      return;
    }
    const kept = Math.min(k.len, length);
    retained.set(leafId, k.buf.subarray(0, kept));
    retainedTotal += kept;
    if (kept < length) {
      warnings.push(
        `text retained in part: part ${leafId}, ${kept} of ${length} bytes`
      );
    }
  };

  /** The IMAP fields of `frame`, whose header starts at `start` and body is `[bodyStart, end)`. */
  const imapOf = (
    frame: Frame,
    [start, bodyStart, end]: [number, number, number],
    at: Ending
  ): { imap?: ImapPart } => {
    if (!opts.imap) {
      return {};
    }
    const imap: ImapPart = { header: bodyStart - start, ...frame.imap };
    if (countsLines(frame)) {
      imap.lines = end > bodyStart ? at.lfEnd - frame.lfBody : 0;
    }
    const [body] = frame.dash === null ? frame.subParts : [];
    // A message whose scan lost a part to the enclosed limits shows none of its structure.
    if (body && frame.envelope && enclosedCuts() === frame.cutsAtOpen) {
      imap.envelope = frame.envelope;
      imap.body = body;
    }
    if (frame.depth === 0) {
      imap.headerExact = frame.headerExact;
    }
    return { imap };
  };

  /** Finishes `frame`, whose range ends at `end`, into its BodyPart. */
  const finish = (frame: Frame, end: number, at: Ending): BodyPart => {
    const start = Math.min(frame.start, end);
    settleHeader(frame, [start, end], at);
    dropDash(frame);
    const bodyStart = Math.min(frame.bodyStart, end);
    const length = end - bodyStart;
    const common = frame.common as Common;
    const imap = imapOf(frame, [start, bodyStart, end], at);
    if (frame.dash !== null) {
      return {
        ...common,
        length,
        offset: bodyStart,
        partId: null,
        size: length,
        subParts: frame.subParts,
        type: frame.type,
        ...imap,
      };
    }
    if (length > 0) {
      take(frame, at.upTo);
    }
    const leafId = frame.id ?? "1";
    keepText(frame, leafId, length);
    return {
      ...common,
      length,
      offset: bodyStart,
      partId: frame.nested ? null : leafId,
      size:
        frame.size === null || length === 0
          ? length
          : frame.size.finish(at.ownLastLine),
      subParts: null,
      type: frame.type,
      ...imap,
    };
  };

  /**
   * Finishes the frames of `frames` past index `keep`, deepest first, each attached to the one
   * that encloses it, all ending at `end`; returns the part of the outermost one finished.
   */
  const closeFrom = (
    frames: Frame[],
    keep: number,
    end: number,
    at: Ending
  ): BodyPart | null => {
    let part: BodyPart | null = null;
    const innermost = frames.length - 1;
    for (let i = innermost; i > keep; i -= 1) {
      const frame = frames[i] as Frame;
      if (part !== null) {
        frame.subParts.push(part);
      }
      part = finish(frame, end, {
        ...at,
        ownLastLine: at.ownLastLine && i === innermost,
      });
    }
    frames.length = keep + 1;
    return part;
  };

  /** Settles a pending CR delimiter as a delimiter: finishes the frames it set aside. */
  const commit = (): void => {
    const p = pending as Pending;
    pending = null;
    const frame = stack[p.at] as Frame;
    const counts = countsOf(frame);
    // The frames set aside come before the child the delimiter opened, in parts and budget.
    counts.parts -= Number(p.child);
    const part = closeFrom([frame, ...p.aside], 0, p.end, {
      lastLine: p.before.start,
      lfEnd: p.lfEnd,
      ownLastLine: false,
      upTo: p.lineStart,
    });
    counts.parts += Number(p.child);
    if (part !== null) {
      frame.subParts.push(part);
    }
    const child = stack[p.at + 1];
    if (p.child && child?.hold) {
      child.limits = partLimits(counts.budget);
      child.hold.cap = Math.max(0, child.limits.bytes) + 1;
    }
  };

  /** The outermost frame from stack index `from` on that `bytes`, a whole line, delimits. */
  const matchLine = (
    bytes: Uint8Array,
    from: number
  ): { at: number; kind: Kind } | null => {
    for (let i = from; i < stack.length; i += 1) {
      const frame = stack[i] as Frame;
      if (frame.dash !== null && frame.state !== EPILOGUE) {
        let st = 0;
        for (let k = 0; k < bytes.length && st !== DEAD; k += 1) {
          st = step(frame.dash, st, bytes[k] as number);
        }
        const kind = kindAt(frame.dash, st);
        if (kind !== null) {
          return { at: i, kind };
        }
      }
    }
    return null;
  };

  /**
   * Ends the current part of stack[at], whose range ends at `end`. A CR delimiter sets the frames
   * it would end aside instead, until the next line tells whether it is one.
   */
  const endPart = (
    at: number,
    crDelimiter: boolean,
    end: number,
    ending: Ending
  ): void => {
    const frame = stack[at] as Frame;
    if (crDelimiter) {
      take(stack.at(-1) as Frame, lineStart);
      const aside = stack.splice(at + 1);
      // Set aside, they are no delimiter's until `undo` gives them back, and it ends them at once.
      for (let i = aside.length - 1; i >= 0; i -= 1) {
        dropDash(aside[i] as Frame);
      }
      pending = {
        aside,
        at,
        before: { last: prevLast, start: prevStart },
        child: false,
        end,
        lfEnd: ending.lfEnd,
        lfLine: lfs,
        lineStart,
        open: frame.open,
        ranges: frame.ranges,
        state: frame.state,
      };
      return;
    }
    const part = closeFrom(stack, at, end, ending);
    if (part !== null) {
      frame.subParts.push(part);
    }
  };

  /** Opens the next part of `frame` at `next`, a child entity unless MAX_PARTS is reached. */
  const nextPart = (frame: Frame, next: number, crDelimiter: boolean): void => {
    frame.state = IN_PART;
    frame.open = next;
    frame.ranges += 1;
    if (full(countsOf(frame))) {
      return;
    }
    const n = frame.ranges;
    open(
      next,
      frame.depth + 1,
      frame.id === null ? `${n}` : `${frame.id}.${n}`,
      [frame.subtype, frame.nested]
    );
    if (pending !== null && crDelimiter) {
      pending.child = true;
    }
  };

  /**
   * Applies a delimiter of stack[at] on the line starting at lineStart, the next line starting
   * at `next`: ends the frames inside it as `ending` says, then opens its next part or closes
   * it. With `lastOfRange`, nothing after the line can take its line break.
   */
  const delimit = (
    [at, kind]: [number, Kind],
    next: number,
    lastOfRange: boolean,
    ending: Omit<Ending, "lfEnd">
  ): void => {
    const frame = stack[at] as Frame;
    if (mark !== null && mark.frame === stack.at(-1)) {
      restoreMark(mark, lineStart);
    }
    mark = null;
    const end = breakBefore(
      lineStart,
      frame.state === IN_PART ? frame.open : lineStart,
      prevLast
    );
    const dash = frame.dash as Uint8Array;
    const crDelimiter =
      !lastOfRange &&
      kind === "open" &&
      next - 1 - lineStart === dash.length &&
      dash.at(-1) === CR;
    endPart(at, crDelimiter, end, { ...ending, lfEnd: lfBefore(end) });
    if (kind === "close") {
      frame.state = EPILOGUE;
      dropDash(frame);
    } else {
      nextPart(frame, next, crDelimiter);
    }
  };

  /**
   * Undoes a pending CR delimiter, because a delimiter of an enclosing multipart followed it:
   * its line, without the CR that delimiter takes, is the last line of the range it ends.
   * Returns where that range ends.
   */
  const undo = (): number => {
    const p = pending as Pending;
    pending = null;
    mark = null;
    const frame = stack[p.at] as Frame;
    if (p.child) {
      stack.length = p.at + 1;
      countsOf(frame).parts -= 1;
    }
    ({ open: frame.open, ranges: frame.ranges, state: frame.state } = p);
    stack.push(...p.aside);
    const dash = frame.dash as Uint8Array;
    const line = dash.subarray(0, -1);
    const end = p.lineStart + line.length;
    const match = matchLine(line, p.at + 1);
    if (match === null) {
      const inner = stack.at(-1) as Frame;
      takeBytes(inner, line, 0, line.length);
      inner.fed = end;
      return end;
    }
    // The line delimits a frame inside: it ends that frame's current part.
    const saved = [lineStart, prevStart, prevLast, lfs];
    ({ lineStart, lfLine: lfs } = p);
    ({ last: prevLast, start: prevStart } = p.before);
    delimit([match.at, match.kind], end + 1, true, {
      lastLine: prevStart,
      ownLastLine: false,
      upTo: lineStart,
    });
    [lineStart = 0, prevStart = 0, prevLast = LF, lfs = 0] = saved;
    return end;
  };

  /** Applies a delimiter, first settling a pending CR delimiter by it. */
  const applyDelimiter = (
    delimiter: { at: number; kind: Kind },
    next: number,
    lastOfRange: boolean
  ): void => {
    const ending: Omit<Ending, "lfEnd"> = {
      lastLine: prevStart,
      ownLastLine: false,
      upTo: lineStart,
    };
    if (pending !== null && delimiter.at < pending.at) {
      ending.upTo = undo();
      ending.ownLastLine = true;
    } else if (pending !== null) {
      commit();
    }
    delimit([delimiter.at, delimiter.kind], next, lastOfRange, ending);
  };

  const startWalk = (): void => {
    walkNode = dashes;
    walkPos = 0;
    walkEnd = WALKING;
    whole.length = 0;
    lineLen = 0;
    lastSolid = -1;
    after0 = -1;
    after1 = -1;
    ruledFrom = Number.POSITIVE_INFINITY;
  };

  /** Starts a line whose first byte is `first`. */
  const startLine = (first: number): void => {
    atLineStart = false;
    allCR = true;
    candidates = false;
    if (first === DASH) {
      allCR = false;
      startWalk();
      candidates = (dashes.kids?.size ?? 0) > 0;
      countWork(CALL_WORK);
    }
    if (!candidates && pending !== null) {
      commit();
    }
  };

  /** Notes the delimiters a line that leaves `node` at byte `pos` holds whole. */
  const passWhole = (node: DashNode, pos: number): void => {
    if (node.frame !== null && pos === node.dash.length) {
      whole.push(node);
    }
    for (const end of node.ends) {
      if (end.dash.length > pos) {
        break;
      }
      whole.push(end);
    }
  };

  /**
   * Walks the line's next byte, `b`, down the trie: along the dash it follows, or on to the kid
   * keyed by `b`. Where no kid is, the walk ends: no byte after it can make the line a delimiter it
   * did not pass whole, and with none whole, the line is none.
   */
  const walkOn = (b: number): void => {
    if (walkNode.dash[walkPos] === b) {
      walkPos += 1;
      return;
    }
    passWhole(walkNode, walkPos);
    const kid = walkNode.kids?.get(dashKey(walkPos, b));
    if (kid === undefined) {
      walkEnd = walkPos;
      after0 = b;
      // Every delimiter passed whole ends by walkEnd: past its `--`, only a tail may follow.
      ruledFrom = whole.length === 0 ? -1 : walkEnd + 2;
    } else {
      walkNode = kid;
      walkPos += 1;
    }
  };

  /**
   * Walks the line on over chunk[from, n), to its LF, down the trie of open delimiters and then
   * over the bytes after them. Returns the LF (or n) while the line may still be a delimiter, else
   * the byte that ruled it out: one past the walk with no delimiter whole, or one other than a
   * space, tab or CR two bytes past the walk, past every delimiter's `--` close.
   */
  const feed = (from: number, n: number): number => {
    let i = from;
    for (; i < n; i += 1) {
      const b = chunk[i] as number;
      if (b === LF) {
        break;
      }
      if (walkEnd === WALKING) {
        walkOn(b);
      } else if (lineLen === walkEnd + 1) {
        after1 = b;
      }
      if (!isTail(b)) {
        lastSolid = lineLen;
      }
      lineLen += 1;
      if (lastSolid >= ruledFrom) {
        countWork(i + 1 - from);
        candidates = false;
        if (pending !== null) {
          commit();
        }
        return i;
      }
    }
    countWork(i - from);
    return i;
  };

  /** The byte at `pos` of a line the walk passed: its delimiter's, or one of the two after it. */
  const lineByte = (pos: number): number => {
    if (pos >= lineLen) {
      return -1;
    }
    if (pos < walkEnd) {
      return walkNode.dash[pos] as number;
    }
    return pos === walkEnd ? after0 : after1;
  };

  /**
   * How the line walked (`feed`) delimits with a dash of `len` bytes it holds whole: the dash, then
   * `--` or not, then only spaces, tabs and CRs; null when it does not.
   */
  const kindAfter = (len: number): Kind | null => {
    if (lastSolid < len) {
      return "open";
    }
    return lastSolid <= len + 1 &&
      lineByte(len) === DASH &&
      lineByte(len + 1) === DASH
      ? "close"
      : null;
  };

  /** The outermost delimiter the line walked so far (`feed`) completes. */
  const resolved = (): { at: number; kind: Kind } | null => {
    if (walkEnd === WALKING) {
      passWhole(walkNode, walkPos);
      walkEnd = walkPos;
    }
    let best: Frame | null = null;
    let kind: Kind = "open";
    for (const node of whole) {
      const frame = node.frame as Frame;
      const found =
        best === null || frame.depth < best.depth
          ? kindAfter(node.dash.length)
          : null;
      if (found !== null) {
        best = frame;
        kind = found;
      }
    }
    countWork(whole.length);
    return best === null ? null : { at: stack.indexOf(best), kind };
  };

  /** Notes when no line can be a delimiter any more and the innermost entity is a body. */
  const settleQuiet = (): void => {
    quiet =
      pending === null &&
      (stack.at(-1) as Frame).hold === null &&
      !stack.some((f) => f.dash !== null && f.state !== EPILOGUE);
    quietCount = quiet && opts.imap === true && stack.some(countsLines);
  };

  /**
   * With `imap`, opens the encapsulated message of `frame` at `start`, its body, when `frame` is a
   * message/rfc822 leaf whose body is not transfer-encoded and depth and parts allow.
   */
  const openMessage = (frame: Frame, start: number): void => {
    const deep = frame.depth + 1 >= MAX_DEPTH;
    if (!opts.imap || deep || !encapsulates(frame) || full(enclosed)) {
      return;
    }
    frame.cutsAtOpen = enclosedCuts();
    open(start, frame.depth + 1, frame.id ?? "1", [null, true]);
    (stack.at(-1) as Frame).encloser = frame;
  };

  /** Ends the line [lineStart, lf); `last` is the byte before the LF. */
  const endLine = (lf: number, last: number): void => {
    // A line ended alone, not run over with others (`skipLines`), costs about what a call does.
    countWork(CALL_WORK);
    const delimiter = candidates ? resolved() : null;
    candidates = false;
    if (delimiter === null) {
      if (pending !== null) {
        commit();
      }
      const inner = stack.at(-1) as Frame;
      if (inner.hold !== null && allCR) {
        // A blank line ends the header.
        endHeader(inner, [inner.start, lineStart, lf + 1], lineStart, [
          lfs + 1,
          true,
        ]);
        inner.scanned = lf + 1 - inner.start;
        openMessage(inner, lf + 1);
        settleQuiet();
      }
    } else {
      applyDelimiter(delimiter, lf + 1, false);
      settleQuiet();
    }
    mark = null;
    prevStart = lineStart;
    prevLast = last;
    lineStart = lf + 1;
    lfs += 1;
    atLineStart = true;
  };

  /** Matches a line that may be a delimiter from chunk[i]; returns where scanning goes on. */
  const scanCandidate = (i: number, n: number): number => {
    const at = feed(i, n);
    if (candidates && at < n) {
      endLine(base + at, at > 0 ? (chunk[at - 1] as number) : carry);
      return at + 1;
    }
    return at;
  };

  /** Scans a line known to be no delimiter from chunk[i] to its LF; returns where it ends. */
  const scanContent = (from: number, n: number): number => {
    let i = from;
    if (allCR) {
      while (i < n && chunk[i] === CR) {
        i += 1;
      }
      allCR = i === n || chunk[i] === LF;
    }
    const lf = nextLf(chunk, i);
    countWork((lf === -1 ? n : lf + 1) - i);
    if (lf === -1) {
      return n;
    }
    endLine(base + lf, lf > 0 ? (chunk[lf - 1] as number) : carry);
    return lf + 1;
  };

  // The line `mayDelimit` walks, chunk[lineAt, lineEnd), and where its last run of spaces, tabs
  // and CRs starts, once looked for (-1 before).
  let lineAt = 0;
  let lineEnd = 0;
  let tailFrom = -1;

  /** Whether chunk[at, lineEnd) may follow a dash: `--` or not, then only spaces, tabs and CRs. */
  const delimitsFrom = (at: number): boolean => {
    if (tailFrom === -1) {
      tailFrom = lineEnd;
      while (tailFrom > lineAt && isTail(chunk[tailFrom - 1] as number)) {
        tailFrom -= 1;
      }
      countWork(lineEnd - tailFrom);
    }
    return (
      at >= tailFrom ||
      (chunk[at] === DASH && chunk[at + 1] === DASH && at + 2 >= tailFrom)
    );
  };

  /**
   * Whether the line, agreeing with `node`'s dash for `pos` bytes, delimits with it or with a dash
   * of `node.ends` it holds whole.
   */
  const wholeDelimits = (node: DashNode, pos: number): boolean => {
    if (
      node.frame !== null &&
      pos === node.dash.length &&
      delimitsFrom(lineAt + pos)
    ) {
      return true;
    }
    for (const end of node.ends) {
      if (end.dash.length > pos) {
        return false;
      }
      if (delimitsFrom(lineAt + end.dash.length)) {
        return true;
      }
    }
    return false;
  };

  /**
   * Whether the line chunk[start, lf), which starts `--`, delimits an open frame: walked down the
   * trie of open delimiters in place, each byte compared once, as `feed` walks a line in pieces. Any
   * other line is a body's or a header's, whatever it starts with, so it costs no further matching
   * and no allocation. Through `feed`, 6M lines of `--` took 200 ms (host, Bun 1.4.4, 2026-10-28).
   */
  const mayDelimit = (start: number, lf: number): boolean => {
    lineAt = start;
    lineEnd = lf;
    tailFrom = -1;
    let node = dashes;
    let at = start;
    for (;;) {
      const { dash } = node;
      while (
        at < lf &&
        at - start < dash.length &&
        chunk[at] === dash[at - start]
      ) {
        at += 1;
      }
      if (wholeDelimits(node, at - start)) {
        countWork(at - start + 1);
        return true;
      }
      const kid =
        at < lf
          ? node.kids?.get(dashKey(at - start, chunk[at] as number))
          : undefined;
      if (kid === undefined) {
        countWork(at - start + 1);
        return false;
      }
      node = kid;
      at += 1;
    }
  };

  /**
   * Runs over whole lines from chunk[from], a line start, while none may delimit (`mayDelimit`)
   * and, in a header being read, none is blank: they are the body's or the header's bytes, taken
   * later, and only the last one's place matters (to a delimiter or blank line after it). Returns
   * the start of the first line it did not run over. A header of 12M one-byte lines took 330 ms
   * pushed a line at a time (host, Bun 1.4.4, 2026-10-28).
   */
  const skipLines = (from: number, n: number, header: boolean): number => {
    // The chunk and the line count in locals: a line of one byte costs about as much as a read of
    // the scanner's state.
    const bytes = chunk;
    let start = from;
    let last = -1;
    let lf = -1;
    let lines = 0;
    while (start < n) {
      const next = nextLf(bytes, start);
      if (
        next === -1 ||
        (twoDashes(bytes, start) && mayDelimit(start, next)) ||
        (header && isBlank(bytes, start, next))
      ) {
        break;
      }
      last = start;
      lf = next;
      start = next + 1;
      lines += 1;
    }
    if (lf !== -1) {
      lfs += lines;
      countWork(start - from);
      prevStart = base + last;
      prevLast = lf > 0 ? (bytes[lf - 1] as number) : carry;
      lineStart = base + start;
    }
    return start;
  };

  /** Scans on from chunk[i]: body lines run over, then one line or what the chunk has of it. */
  const scanFrom = (from: number, n: number): number => {
    let i = from;
    if (atLineStart && pending === null) {
      i = skipLines(i, n, (stack.at(-1) as Frame).hold !== null);
    }
    if (i >= n) {
      return n;
    }
    if (atLineStart) {
      startLine(chunk[i] as number);
    }
    return candidates ? scanCandidate(i, n) : scanContent(i, n);
  };

  const scan = (c: Uint8Array): void => {
    chunk = c;
    base = total;
    total += c.length;
    if (meter) {
      meter.input += c.length;
    }
    let i = 0;
    while (i < c.length) {
      if (quiet) {
        // The rest of the message is the innermost body's, taken as it is flushed or finished.
        if (quietCount) {
          quietLfs += countLf(c, i);
          countWork(c.length - i);
        }
        break;
      }
      i = scanFrom(i, c.length);
    }
  };

  const flush = (): void => {
    const inner = stack.at(-1) as Frame;
    const chunkEnd = base + chunk.length;
    if (candidates && mark === null) {
      // The line may still be a delimiter: save the state before it to give it back.
      take(inner, lineStart);
      mark = saveMark(inner);
    }
    take(inner, chunkEnd);
    if (chunk.length > 0) {
      carry = chunk.at(-1) as number;
    }
    chunk = new Uint8Array();
    base = chunkEnd;
  };

  const finishMessage = (): Scan => {
    const end = total;
    const ending: Omit<Ending, "lfEnd"> = {
      lastLine: lineStart,
      ownLastLine: true,
      upTo: end,
    };
    if (!atLineStart && candidates) {
      const delimiter = resolved();
      candidates = false;
      if (delimiter !== null) {
        applyDelimiter(delimiter, end + 1, true);
        ending.lastLine = end;
        ending.ownLastLine = false;
      }
    }
    if (pending !== null) {
      commit();
    }
    mark = null;
    const root = closeFrom(stack, -1, end, {
      ...ending,
      lfEnd: lfs + quietLfs,
    }) as BodyPart;
    if (tree.budget.cutParts > 0) {
      warnings.unshift(
        `part headers over budget: ${tree.budget.cutParts} read in part or not at all`
      );
    }
    const { header, headerEnd } = top as TopHeader;
    return {
      fields: header.fields,
      headerEnd,
      headerTruncated: header.truncated,
      retained,
      root,
      top: header,
      warnings,
    };
  };

  open(0, 0, null, [null, false]);
  return { finish: finishMessage, flush, scan, topHeader: () => top };
};

/** A push scanner over one message. */
export const pushScanner = (opts: PushScanOptions = {}): PushScanner => {
  const scanner = createScanner(opts);
  return {
    end: scanner.finish,
    push: (chunk) => {
      scanner.scan(chunk);
      scanner.flush();
    },
    topHeader: scanner.topHeader,
  };
};

/** Scans a whole message held in one buffer, reading headers and parts where they lie. */
const scanWhole = (raw: Uint8Array, opts: ScannerOptions): Scan => {
  const scanner = createScanner(opts);
  scanner.scan(raw);
  return scanner.finish();
};

/** Scans a whole message. */
export const scanMessage = (
  raw: Uint8Array,
  opts: ScanOptions = {}
): ScanResult => {
  const scan = scanWhole(raw, { imap: opts.imap === true, top: opts.top });
  opts.warnings?.push(...scan.warnings);
  return {
    fields: scan.fields,
    headerEnd: scan.headerEnd,
    headerTruncated: scan.headerTruncated,
    root: scan.root,
  };
};

/** `part` and its parts with `imap` replaced by what `keep` makes of it, `root` for the first. */
const mapImap = (
  part: BodyPart,
  keep: (imap: ImapPart, root: boolean) => ImapPart | null,
  root = true
): BodyPart => {
  const out: BodyPart = {
    ...part,
    subParts: part.subParts?.map((p) => mapImap(p, keep, false)) ?? null,
  };
  const imap = part.imap ? keep(part.imap, root) : null;
  if (imap) {
    out.imap = imap;
  } else {
    delete out.imap;
  }
  return out;
};

const withoutMessages = (imap: ImapPart): ImapPart => {
  const out = { ...imap };
  delete out.body;
  delete out.envelope;
  return out;
};

const fits = (part: BodyPart): boolean =>
  utf8Length(JSON.stringify(part)) <= IMAP_STRUCTURE_CAP;

/**
 * A body structure whose JSON fits IMAP_STRUCTURE_CAP: as it is, else without its encapsulated
 * messages' structures (which the renderer shows as unscanned), else with IMAP fields on its root
 * alone, so the message's own HEADER and TEXT still place.
 */
export const fitImap = (root: BodyPart): BodyPart => {
  if (fits(root)) {
    return root;
  }
  const flat = mapImap(root, withoutMessages);
  return fits(flat)
    ? flat
    : mapImap(flat, (imap, isRoot) => (isRoot ? imap : null));
};

/**
 * A stored message's body structure with its IMAP fields, as delivery records them: the backfill
 * of mail stored before the scanner recorded them.
 */
export const imapStructure = (raw: Uint8Array): BodyPart =>
  fitImap(scanWhole(raw, { imap: true }).root);

/** All leaf headers by partId, collected in one scan within the same budgets as scanMessage. */
export const allPartHeaders = (raw: Uint8Array): Map<string, HeaderField[]> => {
  const headers = new Map<string, HeaderField[]>();
  scanWhole(raw, { headers });
  return headers;
};

/**
 * The header fields of the body part `partId` (as numbered by the scanner), or null when
 * the message has no such part. Only leaves have partIds; for a single-part message, part
 * "1" is the message itself and its fields are the message header. Headers are read within
 * the same budgets as `scanMessage`, so these are the fields the delivery record was built from.
 */
export const partHeaders = (
  raw: Uint8Array,
  partId: string
): HeaderField[] | null => allPartHeaders(raw).get(partId) ?? null;
