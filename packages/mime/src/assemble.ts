// Outgoing MIME assembly for EmailSubmission/set create.
//
// Takes a stored message's header bytes and body bytes and produces the bytes to send:
// - Bcc is removed (each recipient gets its own copy; Bcc never goes on the wire).
// - Platform-controlled headers are removed: Return-Path, Received, DKIM-Signature,
//   ARC-*, Feedback-ID and CFBL-*. Cloudflare's send path adds its own Received,
//   DKIM-Signature and Feedback-ID; the caller logs the names returned in `stripped`.
// - Message-ID and Date are added when absent, with the block's own line ending. A
//   Message-ID already present is kept, so the sent bytes match the stored Email. A held
//   send replaces the Date with its release time (`replaceDate`).
// - Everything else is copied byte for byte: removed fields are spliced out of the byte
//   array, nothing is decoded and re-encoded. The one exception is a UTF-8 byte order mark
//   at the start of a UTF-8 block, which the header parser does not see and which is dropped.
//
// Callers must pass the original header bytes from the stored message (see
// `messageBounds`), never the stored `headerBlock` text, which may be truncated at 256 KiB.

import { concatBytes, encoder } from "./bytes";
import { fieldName, findHeaderEnd } from "./headers";
import { isUtf8, latin1 } from "./part";

const STRIPPED_NAMES: ReadonlySet<string> = new Set([
  "bcc",
  "dkim-signature",
  "feedback-id",
  "received",
  "return-path",
]);
const STRIPPED_PREFIXES = ["arc-", "cfbl-"] as const;

const LF = 0x0a;
const CR = 0x0d;
const COLON = 0x3a;

export interface AssembleOptions {
  /** RFC 5322 date-time to add when the header has no Date; defaults to now. */
  date?: string;
  /**
   * Replace every Date field with `date`, for mail held for later release (JMAP send later). Only
   * JMAP sets it: RFC 4865 §6 has an SMTP submission's Date stay as the client wrote it.
   */
  replaceDate?: boolean;
  /**
   * Header fields to put before the message's own, each without its line ending, which is
   * the block's (the redirect loop marker).
   */
  leadingFields?: readonly string[];
  /** Message-ID to add when the header has none, with or without angle brackets. */
  messageId: string;
}

export interface Assembled {
  raw: Uint8Array;
  /** Original names of the header fields removed, in order, for logging. */
  stripped: string[];
}

const DAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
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

const pad2 = (n: number): string => String(n).padStart(2, "0");

/** RFC 5322 date-time in UTC, e.g. `Tue, 13 Oct 2026 10:00:00 +0000`. */
export const formatDate = (d: Date): string =>
  `${DAYS[d.getUTCDay()]}, ${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]} ${d.getUTCFullYear()} ` +
  `${pad2(d.getUTCHours())}:${pad2(d.getUTCMinutes())}:${pad2(d.getUTCSeconds())} +0000`;

/** Where a message's header fields end and its body starts, as byte offsets. */
export const messageBounds = (
  raw: Uint8Array
): { bodyStart: number; headerEnd: number } =>
  findHeaderEnd(raw, 0, raw.length);

const isStripped = (name: string): boolean =>
  STRIPPED_NAMES.has(name) || STRIPPED_PREFIXES.some((p) => name.startsWith(p));

interface Field {
  end: number;
  /** Field name as written (Latin-1 view of the bytes), or null for a line that is not a field. */
  name: string | null;
  start: number;
}

/**
 * The name a line starts, by the header parser's rule (`fieldName`). The parser decodes the
 * block as UTF-8 or windows-1252, this reads it as Latin-1; the result is the same because
 * a name and the white space before its colon are ASCII, which all three decode alike, and
 * any other byte is a character no name holds. A name holds no colon, white space or other
 * byte that may sit between it and the colon, so only the bytes before the first colon decide,
 * and the space and tab run just before that colon is left out of the decoded text: a padded
 * colon costs a byte scan, not a string as long as the padding.
 */
const lineFieldName = (line: Uint8Array): string | null => {
  const colon = line.indexOf(COLON);
  if (colon === -1) {
    return null;
  }
  let nameEnd = colon;
  while (
    nameEnd > 0 &&
    (line[nameEnd - 1] === 0x20 || line[nameEnd - 1] === 0x09)
  ) {
    nameEnd -= 1;
  }
  return fieldName(`${latin1(line.subarray(0, nameEnd))}:`);
};

/** Byte ranges of the fields in a header block; folded lines belong to their field. */
const fieldRanges = (header: Uint8Array): Field[] => {
  const fields: Field[] = [];
  let pos = 0;
  while (pos < header.length) {
    const lf = header.indexOf(LF, pos);
    const end = lf === -1 ? header.length : lf + 1;
    const first = header[pos];
    const last = fields.at(-1);
    if ((first === 0x20 || first === 0x09) && last) {
      last.end = end;
    } else {
      fields.push({
        end,
        name: lineFieldName(header.subarray(pos, end)),
        start: pos,
      });
    }
    pos = end;
  }
  return fields;
};

/**
 * The header block as the parser reads it. The parser's UTF-8 decoding drops a byte order
 * mark at the start of the block, so its first line is read without it: the mark is dropped
 * here too, and that line is stripped or kept by its name alone. A block that is not UTF-8 is
 * decoded as windows-1252, where the mark is text that makes the first line no field, so it
 * stays.
 */
const asParsed = (header: Uint8Array): Uint8Array =>
  header[0] === 0xef &&
  header[1] === 0xbb &&
  header[2] === 0xbf &&
  isUtf8(header)
    ? header.subarray(3)
    : header;

/** The block's line ending: CRLF unless its first line ends with a bare LF. */
const lineEnding = (header: Uint8Array): Uint8Array => {
  const lf = header.indexOf(LF);
  return lf > 0 && header[lf - 1] !== CR
    ? Uint8Array.of(LF)
    : Uint8Array.of(CR, LF);
};

const isBlank = (bytes: Uint8Array): boolean =>
  bytes.every((b) => b === CR || b === LF);

/** The block's lines to keep, with their lowercased field names, and the names of the fields to strip. */
const sortLines = (headerBytes: Uint8Array) => {
  const kept: { bytes: Uint8Array; key: string | null }[] = [];
  const stripped: string[] = [];
  for (const { start, end, name } of fieldRanges(headerBytes)) {
    const bytes = headerBytes.subarray(start, end);
    const key = name === null ? null : name.toLowerCase();
    if (name !== null && isStripped(key ?? "")) {
      stripped.push(name);
    } else if (name !== null || !isBlank(bytes)) {
      // Blank lines (the separator, if the caller included it) are dropped; one is added later.
      kept.push({ bytes, key });
    }
  }
  return { kept, stripped };
};

/**
 * Assembles the bytes to send. Message-ID and Date, when added, go after the last header
 * field and before the first line that is not a field, since a receiver may take such a
 * line as the start of the body.
 */
export const assembleOutgoing = (
  original: Uint8Array,
  bodyRaw: Uint8Array,
  opts: AssembleOptions
): Assembled => {
  const headerBytes = asParsed(original);
  const eol = lineEnding(headerBytes);
  const sorted = sortLines(headerBytes);
  const { stripped } = sorted;
  const kept =
    opts.replaceDate === true
      ? sorted.kept.filter((k) => k.key !== "date")
      : sorted.kept;
  const hasMessageId = kept.some((k) => k.key === "message-id");
  const hasDate = kept.some((k) => k.key === "date");
  const eolText = eol.length === 2 ? "\r\n" : "\n";
  const leading = (opts.leadingFields ?? []).map((line) =>
    encoder.encode(`${line}${eolText}`)
  );
  const added = [
    ...(hasMessageId
      ? []
      : [`Message-ID: <${opts.messageId.replaceAll(/^<|>$/gu, "")}>`]),
    ...(hasDate ? [] : [`Date: ${opts.date ?? formatDate(new Date())}`]),
  ].map((line) => encoder.encode(`${line}${eolText}`));
  const firstNonField = kept.findIndex((k) => k.key === null);
  const at = firstNonField === -1 ? kept.length : firstNonField;
  const head = kept.slice(0, at).map((k) => k.bytes);
  const tail = kept.slice(at).map((k) => k.bytes);
  const lastHead = head.at(-1);
  if (lastHead && lastHead.at(-1) !== LF) {
    head.push(eol);
  }
  const lastTail = tail.at(-1);
  if (lastTail && lastTail.at(-1) !== LF) {
    tail.push(eol);
  }
  return {
    raw: concatBytes([...leading, ...head, ...added, ...tail, eol, bodyRaw]),
    stripped,
  };
};
