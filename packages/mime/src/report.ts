// multipart/report (RFC 6522): the container of MDNs (RFC 8098) and of DSNs (RFC 3464).
//
// Built in three components, in RFC 6522 §3's order: a human-readable text/plain part, the
// machine-readable report `message/<reportType>` (its subtype is the report-type parameter),
// and optionally the original message's header as text/rfc822-headers, or the whole original as
// message/rfc822 (RFC 3464 §2's RET=FULL). The report is 7-bit: its
// fields are written in groups separated by a blank line (one group for an MDN; RFC 3464's
// per-message and per-recipient groups for a DSN), and every name and value is cleaned to
// printable ASCII, so no value can end its line and start a field of its own.
//
// Read: the message must be multipart/report, and its report component is the first child of
// type `message/<report-type>`. The human-readable part is the first child before it, the
// returned content the child after it.

import type { BodyPart } from "@cubby/model";

import { bytesToBase64, concatBytes, encoder } from "./bytes";
import { lastValue, parseStructured, splitHeaderFields } from "./headers";
import type { HeaderField } from "./headers";
import { decodePart, decodeUtf8OrLatin } from "./part";
import { scanMessage } from "./scan";

const CRLF = "\r\n";
const CR = 0x0d;
const LF = 0x0a;
const TAB = 0x09;
/** RFC 5322 §2.1.1: no line longer than 998 characters. */
const MAX_LINE = 998;
const NOT_PRINTABLE = /[^ -~]/gu;

/** One field of a report, its name and value as written. */
export type ReportField = readonly [name: string, value: string];

interface ReportSpec {
  /** The boundary of the multipart/report; random, so no part's text can hold it by chance. */
  boundary: string;
  /**
   * The message's own header fields, each one line without its line ending. MIME-Version and the
   * Content-Type follow them.
   */
  header: readonly string[];
  /** The human-readable explanation, plain text. */
  text: string;
  /** The report's media subtype under message/, which is also the report-type parameter. */
  reportType: string;
  /** The report's fields, in groups separated by a blank line. */
  groups: readonly (readonly ReportField[])[];
  /** The original message's header bytes, returned as text/rfc822-headers. */
  returnedHeader?: Uint8Array | null;
  /** The whole original message, returned as message/rfc822 in place of its header. */
  returnedMessage?: Uint8Array | null;
}

/**
 * A report field's name or value as printable ASCII: control characters (CR and LF among them)
 * and anything outside ASCII become nothing. Callers refuse such values before building; this
 * keeps one that slips through from adding a field of its own.
 */
export const reportText = (value: string): string =>
  value.replaceAll(NOT_PRINTABLE, "").trim();

/** `bytes` with every CR, LF or CRLF line break as CRLF (RFC 2045 §6.8's canonical text). */
export const crlfBytes = (bytes: Uint8Array): Uint8Array => {
  const out: number[] = [];
  for (let i = 0; i < bytes.length; i += 1) {
    const b = bytes[i] as number;
    if (b === CR || b === LF) {
      out.push(CR, LF);
      i += Number(b === CR && bytes[i + 1] === LF);
    } else {
      out.push(b);
    }
  }
  return Uint8Array.from(out);
};

/**
 * Whether canonical text can go as 7bit inside a multipart with `boundary`: printable ASCII and
 * tabs, lines of at most 998 characters, and no line that would read as the boundary.
 */
const sevenBit = (bytes: Uint8Array, boundary: string): boolean => {
  let line = 0;
  for (const b of bytes) {
    if (b === LF) {
      line = 0;
    } else if (b !== CR && b !== TAB && (b < 0x20 || b > 0x7e)) {
      return false;
    } else {
      line += 1;
      if (line > MAX_LINE) {
        return false;
      }
    }
  }
  return !new TextDecoder().decode(bytes).includes(`--${boundary}`);
};

/** A part of `type` whose body is the canonical text `bytes`: 7bit when it can be, else base64. */
export const textEntity = (
  type: string,
  bytes: Uint8Array,
  boundary: string
): Uint8Array[] => {
  if (sevenBit(bytes, boundary)) {
    return [
      encoder.encode(
        `Content-Type: ${type}${CRLF}Content-Transfer-Encoding: 7bit${CRLF}${CRLF}`
      ),
      bytes,
    ];
  }
  const lines = bytesToBase64(bytes).match(/.{1,76}/gu) ?? [];
  return [
    encoder.encode(
      `Content-Type: ${type}${CRLF}Content-Transfer-Encoding: base64${CRLF}${CRLF}${lines.join(CRLF)}`
    ),
  ];
};

/** An identity encoding (RFC 2045 §6.2), from the weakest. */
type IdentityEncoding = "7bit" | "8bit" | "binary";

/**
 * A message of the header fields `header`, then MIME-Version and a multipart Content-Type of `type`
 * with `boundary`, holding `parts` (each its header and body bytes). A multipart takes the strongest
 * encoding of its parts (RFC 2045 §6.4), written when it is not 7bit.
 */
export const multipartMessage = (
  header: readonly string[],
  type: string,
  parts: readonly Uint8Array[][],
  boundary: string,
  encoding: IdentityEncoding = "7bit"
): Uint8Array => {
  const head = [
    ...header,
    "MIME-Version: 1.0",
    `Content-Type: ${type};${CRLF} boundary="${boundary}"`,
    ...(encoding === "7bit" ? [] : [`Content-Transfer-Encoding: ${encoding}`]),
  ].join(CRLF);
  return concatBytes([
    encoder.encode(`${head}${CRLF}${CRLF}`),
    ...parts.flatMap((part) => [
      encoder.encode(`--${boundary}${CRLF}`),
      ...part,
      encoder.encode(CRLF),
    ]),
    encoder.encode(`--${boundary}--${CRLF}`),
  ]);
};

/** The identity encoding `bytes` need as they are: binary once a line passes 998 octets. */
const identityEncoding = (bytes: Uint8Array): IdentityEncoding => {
  let encoding: IdentityEncoding = "7bit";
  let line = 0;
  for (const b of bytes) {
    line = b === LF ? 0 : line + 1;
    if (line > MAX_LINE + 1) {
      return "binary";
    }
    if (b > 0x7e) {
      encoding = "8bit";
    }
  }
  return encoding;
};

/**
 * A message/rfc822 part holding `bytes` as they are: RFC 2046 §5.2.1 allows it no encoding but the
 * identity ones.
 */
const messageEntity = (
  bytes: Uint8Array,
  encoding: IdentityEncoding
): Uint8Array[] => [
  encoder.encode(
    `Content-Type: message/rfc822${CRLF}Content-Transfer-Encoding: ${encoding}${CRLF}${CRLF}`
  ),
  bytes,
];

/** Builds a multipart/report message (RFC 6522). */
export const buildReport = (spec: ReportSpec): Uint8Array => {
  const { boundary } = spec;
  const reportType = reportText(spec.reportType);
  const report = spec.groups
    .map((group) =>
      group
        .map(([name, value]) => `${reportText(name)}: ${reportText(value)}`)
        .join(CRLF)
    )
    .join(CRLF + CRLF);
  const parts = [
    textEntity(
      "text/plain; charset=utf-8",
      crlfBytes(encoder.encode(spec.text)),
      boundary
    ),
    [
      encoder.encode(
        `Content-Type: message/${reportType}${CRLF}Content-Transfer-Encoding: 7bit${CRLF}${CRLF}${report}`
      ),
    ],
  ];
  const encoding = spec.returnedMessage
    ? identityEncoding(spec.returnedMessage)
    : "7bit";
  if (spec.returnedMessage) {
    parts.push(messageEntity(spec.returnedMessage, encoding));
  } else if (spec.returnedHeader) {
    parts.push(
      textEntity(
        "text/rfc822-headers",
        crlfBytes(spec.returnedHeader),
        boundary
      )
    );
  }
  return multipartMessage(
    spec.header,
    `multipart/report; report-type=${reportType}`,
    parts,
    boundary,
    encoding
  );
};

/** The components of a multipart/report as the scanner found them. */
interface Report {
  /** The message's own header fields. */
  fields: HeaderField[];
  /** The report-type parameter, lowercased. */
  reportType: string;
  /** The human-readable component, or null when nothing comes before the report. */
  human: BodyPart | null;
  /** The machine-readable component, `message/<reportType>`. */
  report: BodyPart;
  /** The returned message or a part of it, or null. */
  returned: BodyPart | null;
}

/** The report-type of a scanned multipart/report, lowercased; null for any other message. */
export const reportTypeOf = ({
  fields,
  root,
}: Pick<ReturnType<typeof scanMessage>, "fields" | "root">): string | null =>
  root.type === "multipart/report"
    ? (parseStructured(lastValue(fields, "content-type") ?? "")
        .params.get("report-type")
        ?.toLowerCase() ?? "")
    : null;

/**
 * The components of `raw` when it is a multipart/report whose report-type is one of `types`,
 * else null. `raw` may be the start of a longer message: the scanner ends what the bytes cut.
 */
export const findReport = (
  raw: Uint8Array,
  types: readonly string[]
): Report | null => {
  const scanned = scanMessage(raw);
  const { fields, root } = scanned;
  const reportType = reportTypeOf(scanned);
  if (reportType === null || !types.includes(reportType)) {
    return null;
  }
  const children = root.subParts ?? [];
  const at = children.findIndex((c) => c.type === `message/${reportType}`);
  const report = children[at];
  if (report === undefined) {
    return null;
  }
  return {
    fields,
    human: at > 0 ? (children[0] ?? null) : null,
    report,
    reportType,
    returned: children[at + 1] ?? null,
  };
};

/** A report field: a header field with a name, as every line that starts a field has. */
export type ReportLine = HeaderField & { name: string };

/**
 * The report component's field groups, read from its decoded bytes as header fields, or null
 * when it decodes to more than `cap` bytes. A group ends at a blank line; other lines that are no
 * field are skipped.
 */
export const reportGroups = (
  raw: Uint8Array,
  part: BodyPart,
  cap: number
): ReportLine[][] | null => {
  if (part.size > cap) {
    return null;
  }
  const text = decodeUtf8OrLatin(
    decodePart(
      raw.subarray(part.offset, part.offset + part.length),
      part.encoding
    )
  );
  const groups: ReportLine[][] = [[]];
  for (const field of splitHeaderFields(text)) {
    const { name } = field;
    if (name !== null) {
      groups.at(-1)?.push({ ...field, name });
    } else if (field.raw.trim() === "" && groups.at(-1)?.length) {
      groups.push([]);
    }
  }
  return groups.filter((group) => group.length > 0);
};
