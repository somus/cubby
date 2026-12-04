// fallow-ignore-file code-duplication -- a frozen copy of the scanner src/scan.ts replaced, kept as its oracle
// fallow-ignore-file complexity -- a frozen copy of the scanner src/scan.ts replaced, kept as its oracle
// The test oracle for the push scanner (src/scan.ts): the boundary scanner as it was before it,
// which reads a whole message at once, one pass per nesting level. Part offsets are persisted,
// so the push scanner must give exactly what this gives (test/scan-push.test.ts). Not used by
// the product.
//
// The boundary scanner: builds the MIME tree with byte offsets of every part body.
//
// postal-mime decodes parts but does not report where they sit in the raw message, and part
// blobIds need exactly that. This scanner walks the raw bytes once per nesting level, keyed
// by the boundary parameter of each multipart Content-Type, and records for every leaf the
// offset and length of its still-encoded body.
//
// Rules, chosen to agree with postal-mime on well-formed and common malformed input:
// - Lines end at LF; CRs before the LF belong to the line break.
// - A delimiter is a line starting with `--<boundary>`, optionally `--` (close), then only
//   spaces or tabs. The line break before a delimiter belongs to the delimiter, so it is
//   not part of the preceding part (RFC 2046 §5.1.1).
// - Preamble and epilogue are ignored. A missing close delimiter ends the last part at the
//   end of its parent. A delimiter of an enclosing multipart ends every nested part,
//   because each level only scans the byte range its parent assigned it.
// - message/rfc822 parts are leaves, as in RFC 8621 bodyStructure.
//
// Limits: a multipart without a boundary parameter is a text/plain leaf; nesting deeper than
// MAX_DEPTH or more than MAX_PARTS parts turns the rest into application/octet-stream leaves;
// boundaries are matched byte for byte (case-sensitive), and a CR alone is not a line break.
// Headers are read into fields within budgets (headers.ts): the message's own within
// TOP_HEADER, each part's within PART_HEADER, all of them within MESSAGE_HEADERS. A header
// past its budget is read only as far as the budget goes; a part whose header could not be
// read at all is an application/octet-stream leaf. Body offsets never depend on the budget.

import type { BodyPart, TransferEncoding } from "@cubby/model";

import {
  findHeaderEnd,
  headerBudget,
  lastValue,
  parseStructured,
  partLimits,
  readHeader,
  spendHeader,
  spendPartHeader,
  TOP_HEADER,
} from "../../src/headers";
import type { HeaderBudget, HeaderField, HeaderRead } from "../../src/headers";
import { decodedSize, latin1 } from "../../src/part";

/** Reads a part's header within PART_HEADER and what is left of the message budget. */
const readPartHeader = (
  budget: HeaderBudget,
  raw: Uint8Array,
  start: number,
  end: number
): HeaderRead => {
  const read = readHeader(raw, start, end, partLimits(budget));
  spendPartHeader(budget, read);
  return read;
};

export const MAX_DEPTH = 64;
export const MAX_PARTS = 10_000;

const LF = 0x0a;
const CR = 0x0d;
const DASH = 0x2d;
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

export interface ScanOptions {
  /**
   * The message's own header, already read with `readHeader` within TOP_HEADER; read here
   * when absent. It counts against the message's header budget either way.
   */
  top?: HeaderRead | undefined;
  /** Receives one note when part headers were cut by their budget. */
  warnings?: string[];
}

interface Ctx {
  budget: HeaderBudget;
  /** When set, collects the header fields of every leaf by partId. */
  headers?: Map<string, HeaderField[]>;
  parts: number;
  raw: Uint8Array;
  top?: HeaderRead | undefined;
}

interface Entity {
  header: HeaderRead;
  headerEnd: number;
  part: BodyPart;
}

/** The message's own header: the one read before the scan, or read now within TOP_HEADER. */
const topHeader = (ctx: Ctx, start: number, headerEnd: number): HeaderRead => {
  const read = ctx.top ?? readHeader(ctx.raw, start, headerEnd, TOP_HEADER);
  spendHeader(ctx.budget, read);
  return read;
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

/** Whether the line raw[pos, lineEnd) is a delimiter; returns "open", "close" or null. */
const delimiterAt = (
  raw: Uint8Array,
  pos: number,
  lineEnd: number,
  dashBoundary: Uint8Array
): "open" | "close" | null => {
  if (lineEnd - pos < dashBoundary.length) {
    return null;
  }
  for (const [i, b] of dashBoundary.entries()) {
    if (raw[pos + i] !== b) {
      return null;
    }
  }
  let i = pos + dashBoundary.length;
  let kind: "open" | "close" = "open";
  if (i + 1 < lineEnd && raw[i] === DASH && raw[i + 1] === DASH) {
    kind = "close";
    i += 2;
  }
  for (; i < lineEnd; i += 1) {
    const c = raw[i];
    if (c !== 0x20 && c !== 0x09 && c !== CR) {
      return null;
    }
  }
  return kind;
};

// The start of the line break that ends just before `pos` (a delimiter line), not before `min`.
const lineBreakStart = (raw: Uint8Array, min: number, pos: number): number => {
  let e = pos;
  if (e > min && raw[e - 1] === LF) {
    e -= 1;
    if (e > min && raw[e - 1] === CR) {
      e -= 1;
    }
  }
  return e;
};

/** Byte ranges [start, end) of the body parts of a multipart body in raw[start, end). */
const partRanges = (
  raw: Uint8Array,
  start: number,
  end: number,
  dashBoundary: Uint8Array
): [number, number][] => {
  const ranges: [number, number][] = [];
  // Start of the part being read, once the first delimiter has been seen.
  let open: number | null = null;
  let pos = start;
  while (pos < end) {
    const found = raw.indexOf(LF, pos);
    const lf = found === -1 || found >= end ? end : found;
    const kind =
      raw[pos] === DASH ? delimiterAt(raw, pos, lf, dashBoundary) : null;
    if (kind !== null) {
      if (open !== null) {
        ranges.push([open, lineBreakStart(raw, open, pos)]);
      }
      if (kind === "close") {
        return ranges;
      }
      open = Math.min(lf + 1, end);
    }
    pos = lf + 1;
  }
  if (open !== null) {
    ranges.push([open, end]);
  }
  return ranges;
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

/**
 * The type the scanner gives an entity declared `type`: a multipart without a boundary is
 * text/plain, and one past MAX_DEPTH or MAX_PARTS, or an entity whose header the budget left
 * entirely unread, is application/octet-stream.
 */
const scannedType = (
  ctx: Ctx,
  header: HeaderRead,
  type: string,
  boundary: string | undefined,
  depth: number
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
  return depth >= MAX_DEPTH || ctx.parts >= MAX_PARTS
    ? "application/octet-stream"
    : type;
};

const scanEntity = (
  ctx: Ctx,
  start: number,
  end: number,
  depth: number,
  parentSubtype: string | null,
  partId: string | null
): Entity => {
  ctx.parts += 1;
  const { raw } = ctx;
  const { headerEnd, bodyStart } = findHeaderEnd(raw, start, end);
  const header =
    depth === 0
      ? topHeader(ctx, start, headerEnd)
      : readPartHeader(ctx.budget, raw, start, headerEnd);
  const { fields } = header;
  const declared = parseStructured(lastValue(fields, "content-type") ?? "");
  const declaredType = MEDIA_TYPE.test(declared.value)
    ? declared.value
    : defaultType(parentSubtype);
  const common = commonProps(fields, declaredType);
  const boundary = declared.params.get("boundary");
  const type = scannedType(ctx, header, declaredType, boundary, depth);

  if (type.startsWith("multipart/") && boundary) {
    const subtype = type.slice("multipart/".length);
    const dashBoundary =
      dashBoundaryBytes(raw, header) ??
      new TextEncoder().encode(`--${boundary}`);
    const ranges = partRanges(raw, bodyStart, end, dashBoundary);
    const subParts: BodyPart[] = [];
    for (const [i, [s, e]] of ranges.entries()) {
      if (ctx.parts >= MAX_PARTS) {
        break;
      }
      const childId = partId === null ? `${i + 1}` : `${partId}.${i + 1}`;
      subParts.push(scanEntity(ctx, s, e, depth + 1, subtype, childId).part);
    }
    const length = end - bodyStart;
    const part: BodyPart = {
      ...common,
      length,
      offset: bodyStart,
      partId: null,
      size: length,
      subParts,
      type,
    };
    return { header, headerEnd, part };
  }

  const leafId = partId ?? "1";
  ctx.headers?.set(leafId, fields);
  const part: BodyPart = {
    ...common,
    length: end - bodyStart,
    offset: bodyStart,
    partId: leafId,
    size: decodedSize(raw.subarray(bodyStart, end), common.encoding),
    subParts: null,
    type,
  };
  return { header, headerEnd, part };
};

/** Scans a whole message. */
export const scanMessage = (
  raw: Uint8Array,
  opts: ScanOptions = {}
): ScanResult => {
  const ctx: Ctx = { budget: headerBudget(), parts: 0, raw, top: opts.top };
  const { part, header, headerEnd } = scanEntity(
    ctx,
    0,
    raw.length,
    0,
    null,
    null
  );
  if (ctx.budget.cutParts > 0) {
    opts.warnings?.push(
      `part headers over budget: ${ctx.budget.cutParts} read in part or not at all`
    );
  }
  return {
    fields: header.fields,
    headerEnd,
    headerTruncated: header.truncated,
    root: part,
  };
};

/** All leaf headers by partId, collected in one scan within the same budgets as scanMessage. */
export const allPartHeaders = (raw: Uint8Array): Map<string, HeaderField[]> => {
  const headers = new Map<string, HeaderField[]>();
  const ctx: Ctx = { budget: headerBudget(), headers, parts: 0, raw };
  scanEntity(ctx, 0, raw.length, 0, null, null);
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
