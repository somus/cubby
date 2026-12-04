// Renders Email objects (RFC 8621 §4.1) from stored rows or freshly parsed messages.
// Shared by Email/get and Email/parse.
import { classifyParts, decodeCharset, partDecoder } from "@cubby/mime";
import type { HeaderField } from "@cubby/mime";
import type { BodyPart, MailAddress } from "@cubby/model";
import { Result } from "@cubby/result";

import { jmapError } from "../core/errors";
import type { JmapError } from "../core/errors";
import { utcDate } from "./common";
import {
  headerList,
  headerPropertyValue,
  parseFields,
  parseHeaderProperty,
} from "./header-forms";

const EMAIL_METADATA = [
  "id",
  "blobId",
  "threadId",
  "mailboxIds",
  "keywords",
  "size",
  "receivedAt",
];
const EMAIL_HEADER_PROPERTIES = [
  "headers",
  "messageId",
  "inReplyTo",
  "references",
  "sender",
  "from",
  "to",
  "cc",
  "bcc",
  "replyTo",
  "subject",
  "sentAt",
];
const EMAIL_BODY_PROPERTIES = [
  "bodyStructure",
  "bodyValues",
  "textBody",
  "htmlBody",
  "attachments",
  "hasAttachment",
  "preview",
];
const EMAIL_PROPERTIES = new Set([
  ...EMAIL_METADATA,
  ...EMAIL_HEADER_PROPERTIES,
  ...EMAIL_BODY_PROPERTIES,
]);

/** RFC 8621 default `properties` for Email/get. */
export const DEFAULT_EMAIL_PROPERTIES = [
  ...EMAIL_METADATA,
  ...EMAIL_HEADER_PROPERTIES.filter((p) => p !== "headers"),
  "hasAttachment",
  "preview",
  "bodyValues",
  "textBody",
  "htmlBody",
  "attachments",
];

const PART_PROPERTIES = new Set([
  "partId",
  "blobId",
  "size",
  "headers",
  "name",
  "type",
  "charset",
  "disposition",
  "cid",
  "language",
  "location",
  "subParts",
]);
export const DEFAULT_BODY_PROPERTIES = [
  "partId",
  "blobId",
  "size",
  "name",
  "type",
  "charset",
  "disposition",
  "cid",
  "language",
  "location",
];

/** Validates property names, including `header:` forms. */
export const checkProperties = (
  properties: readonly string[],
  known: "email" | "part"
): Result<void, JmapError> => {
  const set = known === "email" ? EMAIL_PROPERTIES : PART_PROPERTIES;
  const bad = properties.filter(
    (p) =>
      !(
        set.has(p) ||
        (p.startsWith("header:") && parseHeaderProperty(p) !== null)
      )
  );
  return bad.length === 0
    ? Result.ok()
    : Result.err(
        jmapError(
          "invalidArguments",
          `unknown or invalid properties: ${bad.join(", ")}`
        )
      );
};

/** Everything the renderer needs about one message. */
export interface EmailSource {
  metadata: Record<string, unknown>;
  headerBlock: string;
  /** Typed header values already parsed (from the store row, or the parse). */
  typed: {
    from: MailAddress[];
    to: MailAddress[];
    cc: MailAddress[];
    bcc: MailAddress[];
    replyTo: MailAddress[];
    subject: string | null;
    sentAt: string | null;
  };
  hasAttachment: boolean;
  preview: string;
  bodyStructure: BodyPart;
  /** The blobId of a leaf part, or null when it has none. */
  partBlobId: (part: BodyPart) => string | null;
  /** `length` encoded bytes of a leaf part from `offset` within it, cut at the part's end. */
  readPart: (
    part: BodyPart,
    offset: number,
    length: number
  ) => Promise<Uint8Array | null>;
  /**
   * The header fields of every leaf by partId, read within the scanner's header budgets; empty when
   * the message cannot be read. The caller may serialize these reads.
   */
  partHeaders: () => Promise<Map<string, HeaderField[]>>;
}

export interface BodyOptions {
  bodyProperties: readonly string[];
  fetchTextBodyValues: boolean;
  fetchHTMLBodyValues: boolean;
  fetchAllBodyValues: boolean;
  maxBodyValueBytes: number;
  /**
   * The decoded UTF-8 bytes this Email's body values may use together; unbounded when absent. Each
   * value is read and decoded only as far as it can be kept.
   */
  bodyBudget?: number;
}

const addresses = (list: MailAddress[]): MailAddress[] | null =>
  list.length === 0
    ? null
    : list.map((a) => ({ email: a.email, name: a.name }));

const indexParts = (part: BodyPart, out: Map<string, BodyPart>): void => {
  if (part.partId !== null) {
    out.set(part.partId, part);
  }
  for (const sub of part.subParts ?? []) {
    indexParts(sub, out);
  }
};

const encoder = new TextEncoder();
const decoder = new TextDecoder();

/** UTF-8 continuation bytes are 0x80 to 0xBF. */
const continuation = (b: number | undefined): boolean =>
  b !== undefined && b >= 0x80 && b < 0xc0;

/** Cuts text to at most `max` UTF-8 bytes without splitting a character. */
const truncateUtf8 = (
  text: string,
  max: number
): { value: string; isTruncated: boolean } => {
  // A UTF-16 code unit is at most 3 UTF-8 bytes, so a short text needs no encoding.
  if (text.length * 3 <= max) {
    return { isTruncated: false, value: text };
  }
  const bytes = encoder.encode(text);
  if (bytes.length <= max) {
    return { isTruncated: false, value: text };
  }
  let end = max;
  // Step back over continuation bytes to a character boundary.
  while (end > 0 && continuation(bytes[end])) {
    end -= 1;
  }
  return { isTruncated: true, value: decoder.decode(bytes.subarray(0, end)) };
};

const charsetOf = (part: BodyPart): string | null =>
  part.type.startsWith("text/") ? (part.charset ?? "us-ascii") : part.charset;

/** A part's blobId as Email/get shows it: a part with a partId has one, a multipart part none. */
const blobIdOfPart = (
  part: BodyPart,
  partBlobId: EmailSource["partBlobId"]
): string | null => (part.partId === null ? null : partBlobId(part));

/**
 * Every blobId the parts of `structure` show in Email/get, from the same walk its bodyStructure
 * takes; textBody, htmlBody and attachments hold parts of that tree. Blob/lookup matches part
 * blobIds against these, so the two never disagree.
 */
export const structureBlobIds = (
  structure: BodyPart,
  partBlobId: EmailSource["partBlobId"]
): string[] => {
  const out: string[] = [];
  const visit = (part: BodyPart): void => {
    const id = blobIdOfPart(part, partBlobId);
    if (id !== null) {
      out.push(id);
    }
    for (const sub of part.subParts ?? []) {
      visit(sub);
    }
  };
  visit(structure);
  return out;
};

const renderPart = (
  source: EmailSource,
  part: BodyPart,
  properties: readonly string[],
  headers: Map<string, HeaderField[]> | null,
  withSubParts: boolean
): Record<string, unknown> => {
  const fields = part.partId === null ? [] : (headers?.get(part.partId) ?? []);
  const all: Record<string, () => unknown> = {
    blobId: () => blobIdOfPart(part, source.partBlobId),
    charset: () => charsetOf(part),
    cid: () => part.cid,
    disposition: () => part.disposition,
    headers: () => headerList(fields),
    language: () => part.language,
    location: () => part.location,
    name: () => part.name,
    partId: () => part.partId,
    size: () => part.size,
    subParts: () =>
      withSubParts && part.subParts
        ? part.subParts.map((p) =>
            renderPart(source, p, properties, headers, true)
          )
        : null,
    type: () => part.type,
  };
  const out: Record<string, unknown> = {};
  for (const property of properties) {
    const header = property.startsWith("header:")
      ? parseHeaderProperty(property)
      : null;
    out[property] = header
      ? headerPropertyValue(fields, header)
      : all[property]?.();
  }
  return out;
};

/** Properties rendered from body parts, whose part headers need the raw message. */
const PART_LISTS = new Set([
  "bodyStructure",
  "textBody",
  "htmlBody",
  "attachments",
]);

/** Whether a call asks for a property rendered from body parts. */
export const wantsPartLists = (properties: readonly string[]): boolean =>
  properties.some((p) => PART_LISTS.has(p));

/** Whether a part list renders part headers, which are read from the raw message. */
export const rendersPartHeaders = (
  properties: readonly string[],
  bodyProperties: readonly string[]
): boolean =>
  wantsPartLists(properties) &&
  bodyProperties.some((p) => p === "headers" || p.startsWith("header:"));

/** Charsets that decode every byte to at least one UTF-8 byte (UTF-8 itself, and single-byte sets). */
const NARROW_CHARSET =
  /^(?:us-ascii|ascii|utf-?8|iso-8859-\d+|latin\d?|windows-125\d|cp125\d|koi8-[ru]|ibm866|macintosh)$/iu;

/**
 * How many decoded bytes yield at least `max` UTF-8 bytes of text. A narrow charset needs as many
 * decoded bytes as text bytes (plus a BOM and one character); any other charset is allowed four
 * decoded bytes per text byte.
 */
const decodedNeed = (part: BodyPart, max: number): number =>
  NARROW_CHARSET.test(part.charset ?? "utf-8") ? max + 8 : max * 4 + 16;

/**
 * The first encoded read for a body value: what `need` decoded bytes take in a typical body. Base64
 * spends 4 encoded bytes per 3 plus line breaks; quoted-printable usually at most 3 per byte. Short
 * lines or many soft breaks take more, which later reads fetch.
 */
const firstRead = (part: BodyPart, need: number): number => {
  if (part.encoding === "base64") {
    return Math.ceil(need / 3) * 4 + Math.ceil(need / 57) * 2 + 8;
  }
  return part.encoding === "qp" ? Math.ceil(need * 3.25) + 8 : need;
};

/** The most encoded bytes read and decoded for one body value, whatever its transfer encoding. */
const BODY_VALUE_SCAN_LIMIT = 32 * 1024 * 1024;
/** The largest single read after the first; each later read doubles up to it. */
const MAX_READ = 4 * 1024 * 1024;

/**
 * Reads and decodes a part from its start until `need` decoded bytes are in hand, the part ends,
 * or `BODY_VALUE_SCAN_LIMIT` encoded bytes have been read. Null when the bytes cannot be read.
 */
const decodedPrefix = async (
  source: EmailSource,
  part: BodyPart,
  need: number
): Promise<{ bytes: Uint8Array; complete: boolean } | null> => {
  if (part.length === 0) {
    return { bytes: new Uint8Array(), complete: true };
  }
  const limit = Math.min(part.length, BODY_VALUE_SCAN_LIMIT);
  const decode = partDecoder(part.encoding);
  const pieces: Uint8Array[] = [];
  let have = 0;
  let offset = 0;
  let size = firstRead(part, need);
  do {
    // Each read decides the next: it continues only while the decoded text is short.
    // oxlint-disable-next-line no-await-in-loop
    const bytes = await source.readPart(
      part,
      offset,
      Math.min(size, limit - offset)
    );
    if (!bytes) {
      return null;
    }
    offset += bytes.length;
    const decoded = decode(bytes, offset >= part.length);
    pieces.push(decoded);
    have += decoded.length;
    size = Math.min(size * 2, MAX_READ);
    if (bytes.length === 0) {
      break;
    }
  } while (have < need && offset < limit);
  const out = new Uint8Array(have);
  let at = 0;
  for (const piece of pieces) {
    out.set(piece, at);
    at += piece.length;
  }
  return { bytes: out, complete: offset >= part.length };
};

/** Drops an incomplete UTF-8 sequence at the end of a prefix, so it does not read as invalid. */
const trimPartialUtf8 = (bytes: Uint8Array): Uint8Array => {
  let lead = bytes.length - 1;
  while (lead >= bytes.length - 3 && lead > 0 && continuation(bytes[lead])) {
    lead -= 1;
  }
  const first = bytes[lead] ?? 0;
  let width = 1;
  if (first >= 0xf0) {
    width = 4;
  } else if (first >= 0xe0) {
    width = 3;
  } else if (first >= 0xc0) {
    width = 2;
  }
  return bytes.length - lead < width ? bytes.subarray(0, lead) : bytes;
};

interface BodyValue {
  value: string;
  isEncodingProblem: boolean;
  isTruncated: boolean;
}

/**
 * One body value cut to `max` UTF-8 bytes. The part is read and decoded in pieces only until it can
 * yield `max` bytes; a value cut short that way, or by the scan limit, is truncated, and its
 * encoding problem is judged on what is returned.
 */
const bodyValue = async (
  source: EmailSource,
  part: BodyPart,
  max: number
): Promise<BodyValue> => {
  if (max <= 0) {
    return { isEncodingProblem: false, isTruncated: part.size > 0, value: "" };
  }
  const prefix = await decodedPrefix(source, part, decodedNeed(part, max));
  if (!prefix) {
    return { isEncodingProblem: true, isTruncated: false, value: "" };
  }
  const { bytes: decoded, complete } = prefix;
  const charsetText = decodeCharset(
    complete || !NARROW_CHARSET.test(part.charset ?? "utf-8")
      ? decoded
      : trimPartialUtf8(decoded),
    part.charset
  );
  // RFC 8621 §4.1.4: each CRLF becomes LF. A prefix cut between CR and LF drops the lone CR.
  const lines = charsetText.replaceAll("\r\n", "\n");
  const text = complete ? lines : lines.replace(/\r$/u, "");
  const { value, isTruncated } = truncateUtf8(text, max);
  return {
    isEncodingProblem: (complete ? text : value).includes("\uFFFD"),
    isTruncated: isTruncated || !complete,
    value,
  };
};

/**
 * Spends an Email's body values, in order, against a request-wide byte budget: a value beyond what
 * is left is cut (and marked truncated). Values were read with at least that much room, so the
 * result is the same as reading them one after another.
 */
export const spendBodyValues = (
  email: Record<string, unknown>,
  budget: { remaining: number }
): void => {
  const values = email.bodyValues as Record<string, BodyValue> | null;
  for (const entry of Object.values(values ?? {})) {
    const { value, isTruncated } = truncateUtf8(entry.value, budget.remaining);
    if (isTruncated) {
      entry.value = value;
      entry.isTruncated = true;
    }
    budget.remaining -= encoder.encode(entry.value).length;
  }
};

const sentAtOf = (sentAt: string | null): string | null => {
  const ms = sentAt === null ? Number.NaN : Date.parse(sentAt);
  return Number.isNaN(ms) ? null : utcDate(ms);
};

/**
 * The body values the fetch flags ask for: text/* parts of textBody, of htmlBody, or with
 * fetchAllBodyValues every text/* leaf of the structure, attachments included (RFC 8621 §4.2).
 */
const bodyValues = async (
  source: EmailSource,
  options: BodyOptions,
  bodies: { textBody: string[]; htmlBody: string[]; all: string[] },
  leaves: (ids: string[]) => BodyPart[]
): Promise<Record<string, unknown>> => {
  const wanted = new Set<string>(options.fetchAllBodyValues ? bodies.all : []);
  if (options.fetchTextBodyValues) {
    for (const id of bodies.textBody) {
      wanted.add(id);
    }
  }
  if (options.fetchHTMLBodyValues) {
    for (const id of bodies.htmlBody) {
      wanted.add(id);
    }
  }
  const parts = leaves([...wanted]).filter(
    (p) => p.partId !== null && p.type.startsWith("text/")
  );
  const out: Record<string, BodyValue> = {};
  let left = options.bodyBudget ?? Number.POSITIVE_INFINITY;
  for (const part of parts) {
    const max = Math.min(
      options.maxBodyValueBytes > 0
        ? options.maxBodyValueBytes
        : Number.POSITIVE_INFINITY,
      left
    );
    // One part at a time: each is read only as far as the room the earlier ones left.
    // oxlint-disable-next-line no-await-in-loop
    const value = await bodyValue(source, part, max);
    left -= encoder.encode(value.value).length;
    out[part.partId as string] = value;
  }
  return out;
};

/** Renders the requested properties of one Email. */
export const renderEmail = async (
  source: EmailSource,
  properties: readonly string[],
  options: BodyOptions
): Promise<Record<string, unknown>> => {
  let parsedFields: HeaderField[] | undefined;
  const fields = () => {
    parsedFields ??= parseFields(source.headerBlock);
    return parsedFields;
  };
  const header = (name: string, form: "MessageIds" | "Addresses") => () =>
    headerPropertyValue(fields(), { all: false, form, name });
  const fetchesValues =
    properties.includes("bodyValues") &&
    [
      options.fetchAllBodyValues,
      options.fetchTextBodyValues,
      options.fetchHTMLBodyValues,
    ].some(Boolean);
  const byId = new Map<string, BodyPart>();
  let classified: ReturnType<typeof classifyParts> | undefined;
  const bodies = () => {
    if (!classified) {
      indexParts(source.bodyStructure, byId);
      classified = classifyParts(source.bodyStructure);
    }
    return classified;
  };
  const leaves = (ids: string[]) =>
    ids.map((id) => byId.get(id)).filter((p): p is BodyPart => p !== undefined);

  const headers = rendersPartHeaders(properties, options.bodyProperties)
    ? await source.partHeaders()
    : null;
  const list = (kind: "textBody" | "htmlBody" | "attachments") => () =>
    leaves(bodies()[kind]).map((p) =>
      renderPart(source, p, options.bodyProperties, headers, false)
    );
  const { typed } = source;

  const computed: Record<string, () => unknown> = {
    attachments: list("attachments"),
    bcc: () => addresses(typed.bcc),
    bodyStructure: () =>
      renderPart(
        source,
        source.bodyStructure,
        [...new Set([...options.bodyProperties, "subParts"])],
        headers,
        true
      ),
    cc: () => addresses(typed.cc),
    from: () => addresses(typed.from),
    hasAttachment: () => source.hasAttachment,
    headers: () => headerList(fields()),
    htmlBody: list("htmlBody"),
    inReplyTo: header("In-Reply-To", "MessageIds"),
    messageId: header("Message-ID", "MessageIds"),
    preview: () => source.preview,
    references: header("References", "MessageIds"),
    replyTo: () => addresses(typed.replyTo),
    sender: header("Sender", "Addresses"),
    sentAt: () => sentAtOf(typed.sentAt),
    // `subject` is header:Subject:asText, so NFC as well (RFC 8621 §4.1.2.2).
    subject: () => typed.subject?.normalize("NFC") ?? null,
    textBody: list("textBody"),
    to: () => addresses(typed.to),
  };

  const values = fetchesValues
    ? await bodyValues(
        source,
        options,
        { ...bodies(), all: [...byId.keys()] },
        leaves
      )
    : {};
  const out: Record<string, unknown> = {};
  for (const property of properties) {
    if (property.startsWith("header:")) {
      const parsed = parseHeaderProperty(property);
      out[property] = parsed ? headerPropertyValue(fields(), parsed) : null;
    } else if (Object.hasOwn(source.metadata, property)) {
      out[property] = source.metadata[property];
    } else if (property === "bodyValues") {
      out.bodyValues = values;
    } else {
      out[property] = computed[property]?.() ?? null;
    }
  }
  return out;
};
