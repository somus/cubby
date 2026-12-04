// Builds the delivery record from raw message bytes, held whole or pushed in chunks.
// Synchronous: the MIME tree comes from the boundary scanner (scan.ts), addresses from
// postal-mime's address parser and encoded words from the RFC 2047 decoder in rfc2047.ts.

import type {
  BodyPart,
  DeliveryRecord,
  MailAddress,
  MailLink,
} from "@cubby/model";

import { ADDRESS_LIST_CAP, parseAddressList } from "./address";
import { parseAuth } from "./auth";
import { eachTextPiece, htmlReader, plainText } from "./body-text";
import type { PartBytes } from "./body-text";
import {
  decodeText,
  findHeaderEnd,
  lastValue,
  parseMessageIds,
  readHeader,
  TEXT_FIELD_CAP,
  TOP_HEADER,
} from "./headers";
import type { HeaderField, HeaderRead } from "./headers";
import { decodeCharset, decodePart } from "./part";
import { fitImap, pushScanner, scanMessage } from "./scan";
import type { Scan, TopHeader } from "./scan";
import {
  eachHtmlLink,
  flattenWhitespace,
  htmlToText,
  MAX_CONVERT_INPUT,
  MAX_URL_CHARS,
  textLinkScanner,
} from "./text";

/** Cap on the stored header block (TOP_HEADER's bytes) and on indexed body text (256 KiB). */
export const HEADER_CAP = TOP_HEADER.bytes;
export const TEXT_CAP = 256 * 1024;
/** The most HTML parts of one message converted to text for the index. */
export const MAX_CONVERTED_PARTS = 16;
const PREVIEW_CHARS = 256;
export const MAX_LINKS = 500;

export interface ParseOptions {
  /**
   * Whether to read Cloudflare's Authentication-Results and X-CF-SpamH-Score. True for
   * inbound delivery; the import path passes false, since an imported message's headers were
   * never added by our Cloudflare, and `auth` is then null.
   */
  trustAuth?: boolean;
}

export interface Envelope {
  from: string | null;
  to: string | null;
}

interface Bodies {
  attachments: string[];
  htmlBody: string[];
  textBody: string[];
}

const textField = (
  fields: readonly HeaderField[],
  name: string,
  warnings: string[]
): string | null => {
  const v = lastValue(fields, name);
  if (v !== null && v.length > TEXT_FIELD_CAP) {
    warnings.push(
      `${name}: over ${TEXT_FIELD_CAP} characters, decoded in part`
    );
  }
  return v === null ? null : decodeText(v);
};

const addresses = (
  fields: readonly HeaderField[],
  name: string,
  warnings: string[]
): MailAddress[] => {
  const v = lastValue(fields, name);
  if (v !== null && v.length > ADDRESS_LIST_CAP) {
    warnings.push(
      `${name}: address list over ${ADDRESS_LIST_CAP} characters, read in part`
    );
  }
  return v === null ? [] : parseAddressList(v);
};

const parseDate = (value: string | null): string | null => {
  if (value === null) {
    return null;
  }
  const t = Date.parse(value);
  return Number.isNaN(t) ? null : new Date(t).toISOString();
};

const indexParts = (part: BodyPart, into: Map<string, BodyPart>): void => {
  if (part.partId !== null) {
    into.set(part.partId, part);
  }
  for (const sub of part.subParts ?? []) {
    indexParts(sub, into);
  }
};

const isInlineMediaType = (type: string): boolean =>
  type.startsWith("image/") ||
  type.startsWith("audio/") ||
  type.startsWith("video/");

const isInlinePart = (
  part: BodyPart,
  i: number,
  multipartType: string
): boolean =>
  part.disposition !== "attachment" &&
  (part.type === "text/plain" ||
    part.type === "text/html" ||
    isInlineMediaType(part.type)) &&
  (i === 0 ||
    (multipartType !== "related" &&
      (isInlineMediaType(part.type) || !part.name)));

interface Lists {
  attachments: BodyPart[];
  htmlBody: BodyPart[] | null;
  textBody: BodyPart[] | null;
}

/** An inline leaf inside multipart/alternative goes to exactly one list. */
const pushAlternative = (part: BodyPart, lists: Lists): void => {
  if (part.type === "text/plain") {
    lists.textBody?.push(part);
  } else if (part.type === "text/html") {
    lists.htmlBody?.push(part);
  } else {
    lists.attachments.push(part);
  }
};

/** An inline leaf outside multipart/alternative (RFC 8621 §4.1.4). */
const pushInline = (
  part: BodyPart,
  inAlternative: boolean,
  lists: Lists
): void => {
  if (inAlternative && part.type === "text/plain") {
    lists.htmlBody = null;
  }
  if (inAlternative && part.type === "text/html") {
    lists.textBody = null;
  }
  lists.textBody?.push(part);
  lists.htmlBody?.push(part);
  if (!(lists.textBody && lists.htmlBody) && isInlineMediaType(part.type)) {
    lists.attachments.push(part);
  }
};

/** After an alternative: a side that found nothing borrows what the other side found. */
const fillAlternative = (
  lists: Lists,
  textLength: number,
  htmlLength: number
): void => {
  const { textBody, htmlBody } = lists;
  if (!(textBody && htmlBody)) {
    return;
  }
  // Found HTML part only
  if (textLength === textBody.length && htmlLength !== htmlBody.length) {
    textBody.push(...htmlBody.slice(htmlLength));
  }
  // Found plaintext part only
  if (htmlLength === htmlBody.length && textLength !== textBody.length) {
    htmlBody.push(...textBody.slice(textLength));
  }
};

/**
 * A transcription of the RFC 8621 §4.1.4 reference algorithm. `lists` carries this level's
 * textBody and htmlBody, which become null below an alternative once one side is chosen.
 */
const parseStructure = (
  parts: readonly BodyPart[],
  multipartType: string,
  inAlternative: boolean,
  outer: Lists
): void => {
  const lists: Lists = { ...outer };
  const textLength = lists.textBody ? lists.textBody.length : -1;
  const htmlLength = lists.htmlBody ? lists.htmlBody.length : -1;

  for (const [i, part] of parts.entries()) {
    if (part.type.startsWith("multipart/")) {
      const sub = part.type.split("/")[1] ?? "";
      parseStructure(
        part.subParts ?? [],
        sub,
        inAlternative || sub === "alternative",
        lists
      );
    } else if (!isInlinePart(part, i, multipartType)) {
      lists.attachments.push(part);
    } else if (multipartType === "alternative") {
      pushAlternative(part, lists);
    } else {
      pushInline(part, inAlternative, lists);
    }
  }

  if (multipartType === "alternative") {
    fillAlternative(lists, textLength, htmlLength);
  }
};

const partIds = (list: readonly BodyPart[]): string[] =>
  list.map((p) => p.partId).filter((id): id is string => id !== null);

/** textBody, htmlBody and attachments per the RFC 8621 §4.1.4 algorithm, as partIds. */
export const classifyParts = (root: BodyPart): Bodies => {
  const textBody: BodyPart[] = [];
  const htmlBody: BodyPart[] = [];
  const attachments: BodyPart[] = [];
  parseStructure([root], "mixed", false, { attachments, htmlBody, textBody });
  return {
    attachments: partIds(attachments),
    htmlBody: partIds(htmlBody),
    textBody: partIds(textBody),
  };
};

/**
 * An attachment for hasAttachment: anything in attachmentParts except an inline part with
 * a Content-ID (an image the HTML references), unless it is explicitly an attachment.
 */
const isRealAttachment = (part: BodyPart): boolean =>
  part.disposition === "attachment" || part.cid === null;

/** Decoded text of a text/* leaf in its charset. */
export const partText = (raw: Uint8Array, part: BodyPart): string => {
  const bytes = decodePart(
    raw.subarray(part.offset, part.offset + part.length),
    part.encoding
  );
  return decodeCharset(bytes, part.charset);
};

/** Cuts `text` to at most `cap` UTF-8 bytes without splitting a character. */
const capUtf8 = (text: string, cap: number): string => {
  if (text.length * 3 <= cap) {
    return text;
  }
  const { read } = new TextEncoder().encodeInto(text, new Uint8Array(cap));
  return text.slice(0, read);
};

const PART_FAILED = /^part (?<part>\S+) (?:text|links) failed/u;

/**
 * Runs one part's text or link work; on an exception (a charset decoder that throws on its
 * input, say) records a warning naming the part and returns the fallback, so one unreadable
 * part leaves the others and the body structure intact.
 */
const partAttempt = <T>(
  warnings: string[],
  part: BodyPart,
  stage: string,
  run: () => T,
  fallback: T
): T => {
  try {
    return run();
  } catch (error) {
    warnings.push(
      `part ${part.partId ?? "?"} ${stage} failed: ${String(error)}`
    );
    return fallback;
  }
};

/**
 * Reads leaf text: the bytes a part is read from (the whole message, or what a streamed scan
 * kept of the part), and HTML as far as conversion looks.
 */
interface TextReader {
  bytesOf: (part: BodyPart) => PartBytes;
  html: (part: BodyPart) => string;
}

/**
 * The index text of a leaf, null for a part that is not text/plain or text/html, or one a
 * streamed parse kept nothing of. Plain text is read until it holds `want` UTF-16 code units;
 * HTML as far as `htmlToText` looks.
 */
const leafText = (
  reader: TextReader,
  part: BodyPart,
  [want, convert]: [number, { left: number; parts: number }],
  warnings: string[]
): string | null => {
  const at = reader.bytesOf(part);
  if (at.cut && at.raw.length === 0) {
    return null;
  }
  if (part.type === "text/plain") {
    return plainText(at.raw, at.part, want, at.cut);
  }
  if (part.type === "text/html") {
    // Past the message's conversion cap a part gives no text, as a part kept nothing of gives none.
    if (convert.left <= 0 || convert.parts <= 0) {
      return null;
    }
    const html = reader.html(part);
    const input =
      convert.left < MAX_CONVERT_INPUT ? html.slice(0, convert.left) : html;
    convert.left -= Math.min(input.length, MAX_CONVERT_INPUT);
    convert.parts -= 1;
    return htmlToText(input, warnings);
  }
  return null;
};

/**
 * Body text for the index: the text/plain parts of textBody, with an HTML part converted to
 * text where textBody holds HTML because no plain alternative exists. Line breaks are
 * normalized to LF; the result is capped at TEXT_CAP UTF-8 bytes. A part is read only as far as
 * the cap can still use: TEXT_CAP code units, less what earlier parts gave, are at least
 * TEXT_CAP bytes, so the capped text is what reading every part whole gave.
 */
const bodyText = (
  reader: TextReader,
  textBody: readonly string[],
  byId: Map<string, BodyPart>,
  warnings: string[]
): string => {
  const chunks: string[] = [];
  let length = 0;
  // HTML converted for all the parts together: 12 parts of 2 MiB of tags, each read and converted
  // to its own cap, took 600 ms, 38 ms now (host, Bun 1.4.4, 2026-10-28).
  // At most MAX_CONVERTED_PARTS of them: each conversion costs about 0.23 ms however small, and
  // 10,000 parts of `<p>hi there</p>` took 1.7 s (host, Bun 1.4.4, 2026-10-28).
  const convert = { left: MAX_CONVERT_INPUT, parts: MAX_CONVERTED_PARTS };
  for (const id of textBody) {
    const part = byId.get(id);
    // What the joined text still needs, separators included, and two code units over, so a
    // cut never falls inside the last character read.
    const want = TEXT_CAP - length - chunks.length + 2;
    const text = part
      ? partAttempt(
          warnings,
          part,
          "text",
          () => leafText(reader, part, [want, convert], warnings),
          null
        )
      : null;
    if (text !== null) {
      chunks.push(text);
      length += text.length;
    }
    // The joined text holds at least TEXT_CAP code units, so at least TEXT_CAP bytes.
    if (length + chunks.length - 1 >= TEXT_CAP) {
      break;
    }
  }
  return capUtf8(chunks.join("\n"), TEXT_CAP);
};

const leaves = (part: BodyPart): BodyPart[] =>
  part.subParts ? part.subParts.flatMap(leaves) : [part];

const LINK_SCHEME = /^(?:https?|mailto):/iu;

/** Bare URLs of a plain part, read a piece at a time until `more` says stop. */
const plainLinks = (
  { cut, part, raw }: PartBytes,
  visit: (link: MailLink) => void,
  more: () => boolean
): number => {
  const scanner = textLinkScanner(visit);
  eachTextPiece(
    raw,
    part,
    (piece) => {
      scanner.push(piece);
      return more();
    },
    cut
  );
  return scanner.end();
};

/**
 * Links in document order from the text and HTML bodies: anchors (href and visible text)
 * in HTML parts, bare http(s) URLs in plain parts. Only http, https and mailto links are
 * kept; the number dropped (javascript:, data:, relative and the like) is reported in
 * `warnings`. Deduplicated by href, first wins; at most MAX_LINKS. HTML is read as far as
 * conversion looks (MAX_HTML_INPUT); a plain part is read whole, a piece at a time, until
 * MAX_LINKS links are kept.
 */
const bodyLinks = (
  reader: TextReader,
  root: BodyPart,
  bodies: Bodies,
  warnings: string[]
): MailLink[] => {
  const ids = new Set([...bodies.textBody, ...bodies.htmlBody]);
  const seen = new Map<string, MailLink>();
  let dropped = 0;
  let cut = 0;
  const add = (link: MailLink): void => {
    if (!LINK_SCHEME.test(link.href)) {
      dropped += 1;
    } else if (!seen.has(link.href) && seen.size < MAX_LINKS) {
      seen.set(link.href, link);
    }
  };
  for (const part of leaves(root)) {
    if (seen.size >= MAX_LINKS) {
      break;
    }
    if (!ids.has(part.partId ?? "")) {
      continue;
    }
    if (part.type === "text/html") {
      partAttempt(
        warnings,
        part,
        "links",
        () => {
          eachHtmlLink(reader.html(part), add);
          return 0;
        },
        0
      );
    } else if (part.type === "text/plain") {
      cut += partAttempt(
        warnings,
        part,
        "links",
        () =>
          plainLinks(reader.bytesOf(part), add, () => seen.size < MAX_LINKS),
        0
      );
    }
  }
  if (dropped > 0) {
    warnings.push(`dropped ${dropped} links not using http, https or mailto`);
  }
  if (cut > 0) {
    warnings.push(`cut ${cut} links longer than ${MAX_URL_CHARS} characters`);
  }
  return [...seen.values()];
};

/** The first PREVIEW_CHARS characters of the body text, white space collapsed. */
const preview = (text: string): string => {
  let flat = flattenWhitespace(text.slice(0, PREVIEW_CHARS * 8));
  if (flat.length < PREVIEW_CHARS * 2 && text.length > PREVIEW_CHARS * 8) {
    flat = flattenWhitespace(text);
  }
  return [...flat].slice(0, PREVIEW_CHARS).join("");
};

/** Runs one stage; on an exception records a warning and returns the fallback instead. */
const attempt = <T>(
  warnings: string[],
  stage: string,
  run: () => T,
  fallback: () => T
): T => {
  try {
    return run();
  } catch (error) {
    warnings.push(`${stage} failed: ${String(error)}`);
    return fallback();
  }
};

interface Body {
  bodies: Bodies;
  byId: Map<string, BodyPart>;
  ftsText: string;
  root: BodyPart;
}

const bodyOf = (
  root: BodyPart,
  reader: TextReader,
  warnings: string[]
): Body => {
  const bodies = classifyParts(root);
  const byId = new Map<string, BodyPart>();
  indexParts(root, byId);
  return {
    bodies,
    byId,
    ftsText: bodyText(reader, bodies.textBody, byId, warnings),
    root,
  };
};

/** The degraded body: everything after the header as one application/octet-stream part. */
const opaqueBody = (size: number, bodyStart: number): Body => {
  const root: BodyPart = {
    charset: null,
    cid: null,
    disposition: null,
    encoding: "7bit",
    language: null,
    length: size - bodyStart,
    location: null,
    name: null,
    offset: bodyStart,
    partId: "1",
    size: size - bodyStart,
    subParts: null,
    type: "application/octet-stream",
  };
  return {
    bodies: { attachments: ["1"], htmlBody: [], textBody: [] },
    byId: new Map([["1", root]]),
    ftsText: "",
    root,
  };
};

/** What a record is built from, however the message was read. */
interface Source {
  bodyStart: number;
  /** The message's own header, null when it could not be read. */
  header: HeaderRead | null;
  headerEnd: number;
  reader: TextReader;
  /** The body tree; a throw degrades the body to one opaque part. */
  root: () => BodyPart;
  size: number;
}

interface Delivery {
  blobHash: string;
  envelope: Envelope;
  opts: ParseOptions;
  receivedAt: string;
}

/**
 * The typed fields and authentication results of the message's own header, each degraded on
 * its own; a header past its budget is noted first.
 */
const headerFields = (
  warnings: string[],
  { header, headerEnd }: Pick<Source, "header" | "headerEnd">,
  opts: ParseOptions
) => {
  const fields = header?.fields ?? [];
  if (header?.truncated) {
    warnings.push(
      `header over budget: read ${header.fields.length} fields, ${header.bytes} of ${headerEnd} bytes`
    );
  }
  // One attempt per typed field, so one bad header never empties the others.
  const one = <T>(name: string, run: () => T, fallback: T): T =>
    attempt(warnings, name, run, () => fallback);
  const typed = {
    bcc: one("bcc", () => addresses(fields, "bcc", warnings), []),
    cc: one("cc", () => addresses(fields, "cc", warnings), []),
    from: one("from", () => addresses(fields, "from", warnings), []),
    inReplyTo: one(
      "in-reply-to",
      () => parseMessageIds(lastValue(fields, "in-reply-to")),
      []
    ),
    messageId: one(
      "message-id",
      () => parseMessageIds(lastValue(fields, "message-id")),
      []
    ),
    references: one(
      "references",
      () => parseMessageIds(lastValue(fields, "references")),
      []
    ),
    replyTo: one("reply-to", () => addresses(fields, "reply-to", warnings), []),
    sentAt: one("date", () => parseDate(lastValue(fields, "date")), null),
    subject: one("subject", () => textField(fields, "subject", warnings), null),
    to: one("to", () => addresses(fields, "to", warnings), []),
  };
  const auth = attempt(
    warnings,
    "authentication results",
    () => ((opts.trustAuth ?? true) ? parseAuth(fields) : null),
    () => null
  );
  return { auth, typed };
};

const recordOf = (
  warnings: string[],
  source: Source,
  { blobHash, envelope, opts, receivedAt }: Delivery
): { record: DeliveryRecord; warnings: string[] } => {
  const { header, reader } = source;
  const { auth, typed } = headerFields(warnings, source, opts);
  const body = attempt(
    warnings,
    "body",
    () => bodyOf(source.root(), reader, warnings),
    () => opaqueBody(source.size, source.bodyStart)
  );
  const links = attempt(
    warnings,
    "links",
    () => bodyLinks(reader, body.root, body.bodies, warnings),
    () => []
  );
  const attachments = body.bodies.attachments
    .map((id) => body.byId.get(id))
    .filter((p) => p !== undefined);

  const record: DeliveryRecord = {
    ...typed,
    attachmentNames: attachments.map((p) => p.name).filter((n) => n !== null),
    attachmentParts: body.bodies.attachments,
    auth,
    blobHash,
    bodyStructure: fitImap(body.root),
    envelopeFrom: envelope.from,
    envelopeTo: envelope.to,
    ftsText: body.ftsText,
    hasAttachment: attachments.some(isRealAttachment),
    headerBlock: header?.text ?? "",
    headerTruncated: header?.truncated ?? true,
    htmlBodyParts: body.bodies.htmlBody,
    links,
    preview: preview(body.ftsText),
    receivedAt,
    size: source.size,
    textBodyParts: body.bodies.textBody,
  };
  const unread = new Set(
    warnings.map((w) => PART_FAILED.exec(w)?.groups?.part).filter(Boolean)
  ).size;
  if (unread > 0) {
    record.unreadParts = unread;
  }
  return { record, warnings };
};

/**
 * Parses a raw message into a delivery record and the warnings met on the way. Malformed
 * input never throws: each stage that fails degrades (header fields to empty values, the
 * body to one application/octet-stream part, HTML to the naive tag stripper) and adds a
 * warning. Only a platform fault (out of memory and the like) can escape.
 */
export const parseDeliverySafe = (
  raw: Uint8Array,
  envelope: Envelope,
  blobHash: string,
  receivedAt: string,
  opts: ParseOptions = {}
): { record: DeliveryRecord; warnings: string[] } => {
  const warnings: string[] = [];
  const { headerEnd, bodyStart } = findHeaderEnd(raw, 0, raw.length);
  const header = attempt(
    warnings,
    "header",
    () => readHeader(raw, 0, headerEnd, TOP_HEADER),
    () => null
  );
  const bytesOf = (part: BodyPart): PartBytes => ({ part, raw });
  return recordOf(
    warnings,
    {
      bodyStart,
      header,
      headerEnd,
      reader: { bytesOf, html: htmlReader(bytesOf) },
      root: () =>
        scanMessage(raw, { imap: true, top: header ?? undefined, warnings })
          .root,
      size: raw.length,
    },
    { blobHash, envelope, opts, receivedAt }
  );
};

/**
 * Each part's bytes as a streamed scan kept them, the part placed at their start, cut when they
 * are only its first bytes.
 */
const keptBytes = (
  retained: Map<string, Uint8Array>
): ((part: BodyPart) => PartBytes) => {
  const views = new Map<string, PartBytes>();
  return (part) => {
    const id = part.partId ?? "";
    let at = views.get(id);
    if (at === undefined) {
      const raw = retained.get(id) ?? new Uint8Array();
      at = {
        cut: raw.length < part.length,
        part: { ...part, length: raw.length, offset: 0 },
        raw,
      };
      views.set(id, at);
    }
    return at;
  };
};

/** What a streamed parse ended with: the scan, or the failure that stopped it. */
interface Streamed {
  failure: { error: unknown } | null;
  scan: Scan | null;
  size: number;
  top: TopHeader | null;
}

/**
 * The record source of a streamed parse: the header the scanner read, if any, and the body
 * tree, or the scanner's failure thrown in its place so the body degrades.
 */
const streamedSource = (
  warnings: string[],
  { failure, scan, size, top }: Streamed
): Source => {
  const bytesOf = keptBytes(scan?.retained ?? new Map());
  const head = top ?? { bodyStart: 0, header: null, headerEnd: 0 };
  return {
    bodyStart: head.bodyStart,
    header: head.header,
    headerEnd: head.headerEnd,
    reader: { bytesOf, html: htmlReader(bytesOf) },
    root: () => {
      if (scan === null) {
        throw (failure as { error: unknown }).error;
      }
      warnings.push(...scan.warnings);
      return scan.root;
    },
    size,
  };
};

/** Parses a message pushed a chunk at a time. */
export interface DeliveryParser {
  /** Takes the next bytes of the message; the parser keeps no reference to `chunk`. */
  push: (chunk: Uint8Array) => void;
  end: () => { record: DeliveryRecord; warnings: string[] };
}

/**
 * A delivery parser for a message pushed in chunks. It holds the header within its budgets, the
 * part tree, and the encoded bytes of the leaves that can be body text within the retention
 * caps (scan.ts), so its memory does not grow with the message. The record is the one
 * parseDeliverySafe builds from the whole message, except where a leaf passed its cap: that
 * leaf's text and links come from the bytes kept (none from a leaf that kept nothing), its
 * charset is judged on them when it has no usable label, and the warning `text retained in part`
 * names it. With `headers`, the scan also collects every leaf's header fields there by partId, as
 * `allPartHeaders` does for a whole message.
 */
export const deliveryParser = (
  envelope: Envelope,
  blobHash: string,
  receivedAt: string,
  opts: ParseOptions & { headers?: Map<string, HeaderField[]> } = {}
): DeliveryParser => {
  const scanner = pushScanner({
    imap: true,
    retain: true,
    ...(opts.headers ? { headers: opts.headers } : {}),
  });
  let size = 0;
  let failure: { error: unknown } | null = null;
  return {
    end: () => {
      const warnings: string[] = [];
      let scan: Scan | null = null;
      if (failure === null) {
        try {
          scan = scanner.end();
        } catch (error) {
          failure = { error };
        }
      }
      // A scanner that failed after the message's own header still has it, as the whole
      // message's parse does.
      const top = scanner.topHeader();
      if (failure !== null && top === null) {
        warnings.push(`header failed: ${String(failure.error)}`);
      }
      return recordOf(
        warnings,
        streamedSource(warnings, { failure, scan, size, top }),
        { blobHash, envelope, opts, receivedAt }
      );
    },
    push: (chunk) => {
      size += chunk.length;
      if (failure === null) {
        try {
          scanner.push(chunk);
        } catch (error) {
          failure = { error };
        }
      }
    },
  };
};

const BUDGET_WARNINGS: readonly [RegExp, string][] = [
  [/^header over budget/u, "header"],
  [/^part headers over budget/u, "partHeaders"],
  [/^[a-z-]+: address list over/u, "addressList"],
  [/^subject: over \d+ characters/u, "subject"],
  [/^html over \d+ characters/u, "html"],
  [/^cut \d+ links longer/u, "url"],
  [/^text retained in part/u, "textRetained"],
  [PART_FAILED, "partFailed"],
];

/**
 * Which parser budgets a parse's warnings say were reached (`header`, `partHeaders`,
 * `addressList`, `subject`, `html`, `url`, `textRetained`), and `partFailed` when a part's text or links
 * could not be read, each once, for logs and metrics. The warnings
 * themselves can quote message text; these names cannot.
 */
export const budgetsReached = (warnings: readonly string[]): string[] =>
  BUDGET_WARNINGS.filter(([pattern]) =>
    warnings.some((w) => pattern.test(w))
  ).map(([, name]) => name);

/** parseDeliverySafe without the warnings. Malformed input never throws. */
export const parseDelivery = (
  raw: Uint8Array,
  envelope: Envelope,
  blobHash: string,
  receivedAt: string,
  opts: ParseOptions = {}
): DeliveryRecord =>
  parseDeliverySafe(raw, envelope, blobHash, receivedAt, opts).record;
