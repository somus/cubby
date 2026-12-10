// FETCH rendering over what the scanner recorded in `BodyPart.imap`:
// ENVELOPE, BODYSTRUCTURE and BODY, the items that come whole from the message's row, and where
// each BODY[section] lies in the stored message, so the Worker range-reads it from R2. Every value
// from a header goes through the writer's literal rule.
import type { BodyPart, ImapAddress, ImapEnvelope } from "@cubby/model";

import type { FetchItem, Partial, Section } from "./command";
import { formatDateTime } from "./response";
import type { ResponseWriter } from "./response";

const LF = 0x0a;
const CR = 0x0d;
const SP = 0x20;
const TAB = 0x09;
const COLON = 0x3a;

const encoder = new TextEncoder();
const decoder = new TextDecoder();

const ENCODINGS = {
  "7bit": "7BIT",
  "8bit": "8BIT",
  base64: "BASE64",
  qp: "QUOTED-PRINTABLE",
} as const;

/**
 * What a multipart with no part, or a message/rfc822 whose message was not scanned (transfer-encoded,
 * or past the depth or part limits), shows for a body: an empty text/plain part, as Dovecot does.
 */
const EMPTY_TEXT: BodyPart = {
  charset: null,
  cid: null,
  disposition: null,
  encoding: "7bit",
  imap: { header: 0, lines: 0 },
  language: null,
  length: 0,
  location: null,
  name: null,
  offset: 0,
  partId: null,
  size: 0,
  subParts: null,
  type: "text/plain",
};

const EMPTY_ENVELOPE: ImapEnvelope = {
  bcc: [],
  cc: [],
  date: null,
  from: [],
  inReplyTo: null,
  messageId: null,
  replyTo: [],
  sender: [],
  subject: null,
  to: [],
};

/** A text part with no parameters shows the RFC 2045 default charset. */
const DEFAULT_PARAMS: [string, string][] = [["charset", "US-ASCII"]];

const writeAddresses = (
  w: ResponseWriter,
  list: readonly ImapAddress[]
): void => {
  if (list.length === 0) {
    w.atom("NIL");
    return;
  }
  w.open();
  for (const [i, a] of list.entries()) {
    if (i > 0) {
      w.adjacent();
    }
    w.open()
      .nstring(a.name)
      .nstring(a.route ?? null)
      .nstring(a.mailbox)
      .nstring(a.host);
    w.close();
  }
  w.close();
};

/** An ENVELOPE's parenthesised value; Sender and Reply-To default to From (RFC 9051 §7.5.2). */
export const writeEnvelope = (w: ResponseWriter, e: ImapEnvelope): void => {
  w.open().nstring(e.date).nstring(e.subject);
  writeAddresses(w, e.from);
  writeAddresses(w, e.sender.length > 0 ? e.sender : e.from);
  writeAddresses(w, e.replyTo.length > 0 ? e.replyTo : e.from);
  writeAddresses(w, e.to);
  writeAddresses(w, e.cc);
  writeAddresses(w, e.bcc);
  w.nstring(e.inReplyTo).nstring(e.messageId).close();
};

const NON_ASCII = /[\u0080-\u{10FFFF}]/u;

/** RFC 2231 attribute-char: printable ASCII but `*`, `'`, `%` and the tspecials. */
const ATTRIBUTE_CHAR = /^[!#$&+\-.0-9A-Z^_`a-z{|}~]$/u;

/**
 * A parameter value as an RFC 2231 extended value: its UTF-8, every byte but an attribute-char
 * percent-encoded. Parameters are stored decoded, so without UTF-8 enabled a non-ASCII value goes
 * out in the form a rev1 client decodes, rather than as 8-bit bytes in a literal.
 */
const extendedValue = (value: string): string => {
  let out = "";
  for (const b of encoder.encode(value)) {
    const c = String.fromCodePoint(b);
    out += ATTRIBUTE_CHAR.test(c)
      ? c
      : `%${b.toString(16).toUpperCase().padStart(2, "0")}`;
  }
  return out;
};

const writeParams = (
  w: ResponseWriter,
  params: readonly [string, string][] | undefined
): void => {
  if (params === undefined || params.length === 0) {
    w.atom("NIL");
    return;
  }
  w.open();
  for (const [name, value] of params) {
    if (w.utf8 || !NON_ASCII.test(value)) {
      w.string(name.toUpperCase()).string(value);
    } else {
      w.string(`${name.toUpperCase()}*`).string(
        `utf-8''${extendedValue(value)}`
      );
    }
  }
  w.close();
};

/** body-ext-1part's or body-ext-mpart's disposition, language and location. */
const writeExtension = (w: ResponseWriter, part: BodyPart): void => {
  if (part.disposition === null) {
    w.atom("NIL");
  } else {
    w.open().string(part.disposition.toUpperCase());
    writeParams(w, part.imap?.dispositionParams);
    w.close();
  }
  const language = part.language ?? [];
  if (language.length === 1) {
    w.string(language[0] as string);
  } else if (language.length === 0) {
    w.atom("NIL");
  } else {
    w.open();
    for (const tag of language) {
      w.string(tag);
    }
    w.close();
  }
  w.nstring(part.location);
};

const subtypeOf = (part: BodyPart): string =>
  part.type.slice(part.type.indexOf("/") + 1).toUpperCase();

/** A part's parameters; a text part with none shows the RFC 2045 default charset. */
const paramsOf = (part: BodyPart): [string, string][] | undefined =>
  part.imap?.params ??
  (part.type.startsWith("text/") ? DEFAULT_PARAMS : undefined);

/** A `body-type-1part`'s type and `body-fields`. */
const writeBodyFields = (w: ResponseWriter, part: BodyPart): void => {
  const imap = part.imap ?? { header: 0 };
  w.string(part.type.slice(0, part.type.indexOf("/")).toUpperCase());
  w.string(subtypeOf(part));
  writeParams(w, paramsOf(part));
  w.nstring(part.cid === null ? null : `<${part.cid}>`);
  w.nstring(imap.description ?? null);
  w.string(imap.encoding?.toUpperCase() ?? ENCODINGS[part.encoding]);
  w.number(part.length);
};

const isMessagePart = (part: BodyPart): boolean =>
  part.type === "message/rfc822";

/**
 * The `body`s inside a body: a multipart's parts (an empty text part for none), a message/rfc822
 * part's message (an empty text part when it was not scanned), nothing for any other part.
 */
const innerBodies = (part: BodyPart): readonly BodyPart[] => {
  if (part.subParts !== null) {
    return part.subParts.length > 0 ? part.subParts : [EMPTY_TEXT];
  }
  return isMessagePart(part) ? [part.imap?.body ?? EMPTY_TEXT] : [];
};

/** What a body writes before its inner bodies: a part's fields, and a message's envelope. */
const writeBodyHead = (w: ResponseWriter, part: BodyPart): void => {
  if (part.subParts !== null) {
    return;
  }
  writeBodyFields(w, part);
  if (isMessagePart(part)) {
    writeEnvelope(w, part.imap?.envelope ?? EMPTY_ENVELOPE);
  }
};

/** What a body writes after its inner bodies: a multipart's subtype, a part's lines if it has any. */
const writeBodyTail = (w: ResponseWriter, part: BodyPart): void => {
  if (part.subParts !== null) {
    w.string(subtypeOf(part));
  } else if (part.type.startsWith("text/") || isMessagePart(part)) {
    w.number(part.imap?.lines ?? 0);
  }
};

/** BODYSTRUCTURE's extension data: body-ext-mpart or body-ext-1part. */
const writeBodyExtension = (w: ResponseWriter, part: BodyPart): void => {
  if (part.subParts === null) {
    w.nstring(part.imap?.md5 ?? null);
  } else {
    writeParams(w, part.imap?.params);
  }
  writeExtension(w, part);
};

/** One `body`: BODYSTRUCTURE with `extended`, BODY without (RFC 9051 §7.5.2). */
const writeBody = (
  w: ResponseWriter,
  part: BodyPart,
  extended: boolean
): void => {
  w.open();
  writeBodyHead(w, part);
  for (const [i, inner] of innerBodies(part).entries()) {
    // A multipart's bodies follow one another with no SP (`1*body`).
    if (i > 0) {
      w.adjacent();
    }
    writeBody(w, inner, extended);
  }
  writeBodyTail(w, part);
  if (extended) {
    writeBodyExtension(w, part);
  }
  w.close();
};

/** BODYSTRUCTURE (`extended`) or BODY of a message whose root body part is `root`. */
export const writeBodyStructure = (
  w: ResponseWriter,
  root: BodyPart,
  extended: boolean
): void => writeBody(w, root, extended);

/** What the items that come whole from a message's row are rendered from. */
export interface FetchedMessage {
  size: number;
  /** INTERNALDATE, ms since the epoch. */
  receivedAt: number;
  /** For ENVELOPE. */
  envelope?: ImapEnvelope;
  /** For BODY and BODYSTRUCTURE: the root with its IMAP fields. */
  structure?: BodyPart;
  /** For PREVIEW: the Email's stored preview, at most 256 characters, "" when it has no text. */
  preview?: string;
}

/**
 * Writes `item` and its value when it comes whole from the row (ENVELOPE, BODY, BODYSTRUCTURE,
 * RFC822.SIZE, INTERNALDATE, PREVIEW) and returns true; returns false for any other item. Throws when the
 * value it needs was not given, which is the caller's bug.
 */
export const writeFetchItem = (
  w: ResponseWriter,
  item: FetchItem,
  message: FetchedMessage
): boolean => {
  const need = <T>(value: T | undefined): T => {
    if (value === undefined) {
      throw new Error(`FETCH ${item.kind} without its value`);
    }
    return value;
  };
  switch (item.kind) {
    case "RFC822.SIZE": {
      w.atom(item.kind).number(message.size);
      return true;
    }
    case "INTERNALDATE": {
      w.atom(item.kind).string(formatDateTime(message.receivedAt));
      return true;
    }
    case "ENVELOPE": {
      w.atom(item.kind);
      writeEnvelope(w, need(message.envelope));
      return true;
    }
    case "BODY":
    case "BODYSTRUCTURE": {
      w.atom(item.kind);
      writeBody(w, need(message.structure), item.kind === "BODYSTRUCTURE");
      return true;
    }
    case "PREVIEW": {
      // Every message has its preview stored, so LAZY never needs NIL (RFC 8970 §3.2).
      w.atom(item.kind).string(need(message.preview));
      return true;
    }
    default: {
      return false;
    }
  }
};

/** Where a section's bytes lie in the stored message. */
export interface SectionRange {
  offset: number;
  length: number;
  /**
   * HEADER.FIELDS (.NOT): the range is a header with its blank line, of which only these fields
   * (or all but them) are sent, through `headerFields`.
   */
  fields?: { names: readonly string[]; not: boolean };
}

/** What the next number of a section path selects in, after `part` (null: the message's root). */
const containerOf = (
  root: BodyPart,
  part: BodyPart | null
): BodyPart | undefined => {
  if (part === null) {
    return root;
  }
  if (part.subParts !== null) {
    return part;
  }
  return isMessagePart(part) ? part.imap?.body : undefined;
};

/** Part `n` of `container`: of a multipart its nth part, of anything else itself as part 1. */
const childOf = (container: BodyPart, n: number): BodyPart | null => {
  if (container.subParts !== null) {
    return container.subParts[n - 1] ?? null;
  }
  return n === 1 ? container : null;
};

/** The part a section path names (RFC 9051 §6.4.5), or null when there is none. */
const partAt = (root: BodyPart, path: readonly number[]): BodyPart | null => {
  let part: BodyPart | null = null;
  for (const n of path) {
    const container = containerOf(root, part);
    part = container ? childOf(container, n) : null;
    if (part === null) {
      return null;
    }
  }
  return part;
};

/** A message's own bytes: where it starts, where its body starts, where it ends. */
interface MessageBounds {
  start: number;
  body: number;
  end: number;
}

/** The bounds of the message `part` holds (the whole message for null); null when not scanned. */
const messageOf = (
  root: BodyPart,
  size: number,
  part: BodyPart | null
): MessageBounds | null => {
  if (part === null) {
    return { body: root.offset, end: size, start: 0 };
  }
  const inner = isMessagePart(part) ? part.imap?.body : undefined;
  return inner === undefined
    ? null
    : {
        body: inner.offset,
        end: part.offset + part.length,
        start: part.offset,
      };
};

/** HEADER, HEADER.FIELDS, TEXT or the whole of a message. */
const messageRange = (
  { start, body, end }: MessageBounds,
  text: Section["text"]
): SectionRange | null => {
  if (text === null) {
    return { length: end - start, offset: start };
  }
  if (text.kind === "TEXT") {
    return { length: end - body, offset: body };
  }
  if (text.kind === "MIME") {
    return null;
  }
  const header = { length: body - start, offset: start };
  return text.kind === "HEADER.FIELDS"
    ? { ...header, fields: { names: text.fields, not: text.not } }
    : header;
};

/** A part's bytes, or its MIME header; null for anything else, which a message answers. */
const partRange = (
  part: BodyPart,
  text: Section["text"]
): SectionRange | null => {
  if (text === null) {
    return { length: part.length, offset: part.offset };
  }
  const header = part.imap?.header;
  return text.kind === "MIME" && header !== undefined
    ? { length: header, offset: part.offset - header }
    : null;
};

/**
 * Where `section` lies in a stored message of `size` bytes whose root body part is `root`, or null
 * when the message has no such section (or its structure lacks the IMAP fields that place it).
 */
export const sectionRange = (
  root: BodyPart,
  size: number,
  section: Section
): SectionRange | null => {
  if (section.part.length === 0) {
    const whole = messageOf(root, size, null) as MessageBounds;
    return messageRange(whole, section.text);
  }
  const part = partAt(root, section.part);
  if (part === null) {
    return null;
  }
  const { text } = section;
  if (text === null || text.kind === "MIME") {
    return partRange(part, text);
  }
  const message = messageOf(root, size, part);
  return message && messageRange(message, text);
};

/** What BINARY[part] sends (RFC 9051 §6.4.5): bytes of the stored message and how they decode. */
export interface BinarySection {
  offset: number;
  length: number;
  /** The transfer encoding to undo; null sends the bytes as stored. */
  decode: "base64" | "qp" | null;
  /** The decoded size: BINARY.SIZE. */
  size: number;
}

/**
 * Where BINARY[part] lies in a stored message of `size` bytes and how it decodes: the whole message,
 * for no part, as stored; a part decoded from base64 or quoted-printable, any other as stored; null
 * when the message has no such part, `notLeaf` for a multipart or message part, which BINARY may not
 * name, and `unknown` for a transfer encoding that cannot be undone (`NO [UNKNOWN-CTE]`). A part's
 * decoded size is the one delivery recorded, `BodyPart.size`.
 */
export const binarySection = (
  root: BodyPart,
  size: number,
  path: readonly number[]
): BinarySection | "unknown" | "notLeaf" | null => {
  if (path.length === 0) {
    return { decode: null, length: size, offset: 0, size };
  }
  const part = partAt(root, path);
  if (part === null) {
    return null;
  }
  if (part.subParts !== null || part.type.startsWith("message/")) {
    return "notLeaf";
  }
  const written = part.imap?.encoding?.toLowerCase();
  if (written !== undefined && written !== "binary") {
    return "unknown";
  }
  const decode =
    part.encoding === "base64" || part.encoding === "qp" ? part.encoding : null;
  return {
    decode,
    length: part.length,
    offset: part.offset,
    size: decode === null ? part.length : part.size,
  };
};

/** What `<offset.length>` takes of `length` bytes: where it starts in them and how many. */
export const partialSpan = (
  length: number,
  partial: Partial | null
): { start: number; length: number } => {
  if (partial === null) {
    return { length, start: 0 };
  }
  const start = Math.min(partial.offset, length);
  return { length: Math.min(partial.length, length - start), start };
};

/**
 * BODY[HEADER] from the stored header block when the root's `headerExact` says it re-encodes to the
 * header's bytes: its UTF-8, then the blank line, which `headerEnd` (the root's offset) places.
 */
export const storedHeader = (
  headerBlock: string,
  headerEnd: number
): Uint8Array => {
  const text = encoder.encode(headerBlock);
  if (text.length >= headerEnd) {
    return text.subarray(0, headerEnd);
  }
  const out = new Uint8Array(headerEnd);
  out.set(text);
  out.fill(CR, text.length, headerEnd - 1);
  out[headerEnd - 1] = LF;
  return out;
};

/** Where the colon of the field starting at `start` is, or -1 when its first line has none. */
const colonAt = (header: Uint8Array, start: number, end: number): number => {
  for (let i = start; i < end && header[i] !== LF; i += 1) {
    if (header[i] === COLON) {
      return i;
    }
  }
  return -1;
};

const isBlank = (b: number | undefined): boolean => b === SP || b === TAB;

/** The lowercased name of the field starting at `start`, or null when its first line has none. */
const fieldName = (
  header: Uint8Array,
  start: number,
  end: number
): string | null => {
  let nameEnd = colonAt(header, start, end);
  while (nameEnd > start && isBlank(header[nameEnd - 1])) {
    nameEnd -= 1;
  }
  const bytes = header.subarray(start, Math.max(start, nameEnd));
  if (bytes.length === 0 || bytes.some((b) => b <= SP || b > 0x7e)) {
    return null;
  }
  return decoder.decode(bytes).toLowerCase();
};

/**
 * HEADER.FIELDS (or .NOT): the fields of `header` named in `names` (or all others), as written and
 * in order, then a blank line, as the section is sent. A line that starts no field is never sent.
 */
export const headerFields = (
  header: Uint8Array,
  names: readonly string[],
  not: boolean
): Uint8Array => {
  const wanted = new Set(names.map((n) => n.toLowerCase()));
  const kept: Uint8Array[] = [];
  let total = 2;
  let start = 0;
  while (start < header.length) {
    let lf = header.indexOf(LF, start);
    while (lf !== -1 && (header[lf + 1] === SP || header[lf + 1] === TAB)) {
      lf = header.indexOf(LF, lf + 1);
    }
    const end = lf === -1 ? header.length : lf + 1;
    const name = fieldName(header, start, end);
    if (name !== null && wanted.has(name) !== not) {
      kept.push(header.subarray(start, end));
      total += end - start;
    }
    start = end;
  }
  const out = new Uint8Array(total);
  let at = 0;
  for (const piece of kept) {
    out.set(piece, at);
    at += piece.length;
  }
  out[at] = CR;
  out[at + 1] = LF;
  return out;
};
