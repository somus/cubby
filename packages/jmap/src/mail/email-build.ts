import {
  assembleOutgoing,
  concatBytes,
  formatDate,
  MAX_DEPTH,
  MAX_PARTS,
  messageBounds,
  utf8Length,
} from "@cubby/mime";
import { Result } from "@cubby/result";

import {
  base64Length,
  MAX_BUFFERED,
  MAX_DRAFT_ATTACHMENTS,
  sizeAtMost,
} from "../core/buffered";
import type { JmapError } from "../core/errors";
import { isObject } from "../core/patch";
import type { BlobAccess, MimeBuilder, MimeBuildOptions } from "../core/types";
import { parseHeaderProperty } from "./header-forms";
import type { HeaderForm } from "./header-forms";

const encoder = new TextEncoder();
const CRLF = "\r\n";
/** Header lines are folded between list items past this length (RFC 5322 §2.1.1). */
const FOLD_AT = 78;
const HEADER_VALUE_UNSAFE = /[\r\n]/u;
/**
 * A Raw value may fold, but every line break must be CRLF followed by a space or tab, and a folded
 * line may not be whitespace only (RFC 5322 §3.2.2), up to the next CRLF or the end. No other C0
 * control than HTAB, and no DEL.
 */
const RAW_VALUE_UNSAFE =
  // oxlint-disable-next-line no-control-regex -- the controls are what the pattern refuses
  /\r(?!\n[ \t])|(?<!\r)\n|\r\n[ \t]*(?:\r\n|$)|[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/u;
const FIELD_NAME = /^[!-9;-~]+$/u;
const MAILBOX = /^[^\s<>,@]+@[^\s<>,@]+$/u;
const URL_VALUE = /^[^\s<>]+$/u;
/**
 * Header fields the platform owns, refused on any create (docs/jmap-conformance.md item E7): trace
 * and authentication fields that would forge the server's own trust signals, fields Email Sending
 * strips or adds before send (ADR 0009,
 * docs/adr/0009-outbound-is-a-job-with-our-own-message-id.md), and MIME-Version.
 */
const SERVER_FIELDS: ReadonlySet<string> = new Set([
  "authentication-results",
  "dkim-signature",
  "feedback-id",
  "mime-version",
  "received",
  "return-path",
]);
const SERVER_PREFIXES = ["arc-", "cfbl-"] as const;
/** The fields RFC 5322 §3.6 allows at most once, so `:all` may give at most one entry. */
const SINGLE_FIELDS: ReadonlySet<string> = new Set([
  "bcc",
  "cc",
  "date",
  "from",
  "in-reply-to",
  "message-id",
  "references",
  "reply-to",
  "sender",
  "subject",
  "to",
]);
/** The Email properties that represent a header field (RFC 8621 §4.1.3), with their parsed form. */
const EMAIL_FIELDS: Readonly<
  Record<string, { field: string; name: string; form: HeaderForm }>
> = {
  bcc: { field: "bcc", form: "Addresses", name: "Bcc" },
  cc: { field: "cc", form: "Addresses", name: "Cc" },
  from: { field: "from", form: "Addresses", name: "From" },
  inReplyTo: { field: "in-reply-to", form: "MessageIds", name: "In-Reply-To" },
  messageId: { field: "message-id", form: "MessageIds", name: "Message-ID" },
  references: { field: "references", form: "MessageIds", name: "References" },
  replyTo: { field: "reply-to", form: "Addresses", name: "Reply-To" },
  sender: { field: "sender", form: "Addresses", name: "Sender" },
  sentAt: { field: "date", form: "Date", name: "Date" },
  subject: { field: "subject", form: "Text", name: "Subject" },
  to: { field: "to", form: "Addresses", name: "To" },
};
/** The EmailBodyPart properties that represent a header field the builder writes. */
const PART_FIELDS: Readonly<Record<string, string>> = {
  cid: "content-id",
  disposition: "content-disposition",
  language: "content-language",
  location: "content-location",
  name: "content-disposition",
};

interface BodyValue {
  value: string;
}

interface PartInput {
  blobId?: unknown;
  charset?: unknown;
  cid?: unknown;
  disposition?: unknown;
  language?: unknown;
  location?: unknown;
  name?: unknown;
  partId?: unknown;
  subParts?: unknown;
  type?: unknown;
  [property: string]: unknown;
}

interface BuiltPart {
  /** The body as pieces, joined once when the message is assembled, so no part is copied twice. */
  body: Uint8Array[];
  headers: string[];
  /** The `header:` fields given on this part, lowercased, by the property that set them. */
  fields: Map<string, string>;
}

interface PartContext {
  parts: number;
}

/** Header lines for one object's `header:` properties and the fields they set. */
interface CustomHeaders {
  /** Field name, lowercased, to the property that set it. */
  fields: Map<string, string>;
  lines: string[];
}

const error = (
  type: JmapError["type"],
  description: string,
  properties?: string[]
): JmapError => ({
  description,
  ...(properties === undefined ? {} : { properties }),
  type,
});

const invalid = (property: string, description: string): JmapError =>
  error("invalidProperties", description, [property]);

const blobNotFound = (notFound: readonly string[]): JmapError => ({
  description: `blob ${notFound.join(", ")} not found`,
  notFound: [...notFound],
  type: "blobNotFound",
});

const given = (value: unknown): boolean =>
  value !== undefined && value !== null;

const cleanString = (
  value: unknown,
  property: string
): Result<string, JmapError> =>
  typeof value !== "string" || HEADER_VALUE_UNSAFE.test(value)
    ? Result.err(
        invalid(property, `${property} must be a string without line breaks`)
      )
    : Result.ok(value);

const quote = (value: string): string =>
  `"${value.replaceAll("\\", "\\\\").replaceAll('"', '\\"')}"`;

const parameter = (name: string, value: string): string =>
  `; ${name}=${quote(value)}`;

/**
 * `Name: item<sep> item...`, folded before an item that would take the line past 78 characters.
 * A space separator is the fold itself; any other separator stays at the end of the line.
 */
const foldedField = (name: string, items: readonly string[], sep: string) => {
  let line = `${name}:`;
  const lines: string[] = [];
  for (const [index, item] of items.entries()) {
    const joint = index === 0 || sep === " " ? "" : sep;
    if (index > 0 && line.length + joint.length + 1 + item.length > FOLD_AT) {
      lines.push(`${line}${joint}`);
      line = ` ${item}`;
    } else {
      line = `${line}${joint} ${item}`;
    }
  }
  lines.push(line);
  return lines.join(CRLF);
};

const addressItem = (
  item: unknown,
  property: string
): Result<string, JmapError> => {
  if (!isObject(item)) {
    return Result.err(
      invalid(property, `${property} contains an invalid address`)
    );
  }
  if (typeof item.email !== "string" || !MAILBOX.test(item.email)) {
    return Result.err(
      invalid(property, `${property} contains an invalid email address`)
    );
  }
  if (!given(item.name)) {
    return Result.ok(item.email);
  }
  const name = cleanString(item.name, property);
  return name.isErr()
    ? name
    : Result.ok(`${quote(name.value)} <${item.email}>`);
};

const listOf = (
  value: unknown,
  property: string,
  render: (item: unknown) => Result<string, JmapError>
): Result<string[], JmapError> => {
  if (!Array.isArray(value)) {
    return Result.err(invalid(property, `${property} must be an array`));
  }
  const items: string[] = [];
  for (const item of value) {
    const rendered = render(item);
    if (rendered.isErr()) {
      return rendered;
    }
    items.push(rendered.value);
  }
  return Result.ok(items);
};

const messageIdItem = (
  item: unknown,
  property: string
): Result<string, JmapError> => {
  const id =
    typeof item === "string" ? item.replace(/^<(?<id>.*)>$/u, "$<id>") : "";
  return id.length === 0 || /[\s<>]/u.test(id)
    ? Result.err(
        invalid(property, `${property} contains an invalid message id`)
      )
    : Result.ok(`<${id}>`);
};

const groupItem = (
  item: unknown,
  property: string
): Result<string[], JmapError> => {
  if (!isObject(item)) {
    return Result.err(
      invalid(property, `${property} contains an invalid group`)
    );
  }
  const members = listOf(item.addresses, property, (address) =>
    addressItem(address, property)
  );
  if (members.isErr() || !given(item.name)) {
    return members;
  }
  const name = cleanString(item.name, property);
  return name.isErr()
    ? name
    : Result.ok([`${quote(name.value)}: ${members.value.join(", ")};`]);
};

/**
 * One header field from a value in the parsed form `form` (RFC 8621 §4.1.2), or null when the
 * value leaves the field out (null, or an empty list).
 */
const renderField = (
  name: string,
  form: HeaderForm,
  value: unknown,
  property: string
): Result<string | null, JmapError> => {
  if (value === null) {
    return Result.ok(null);
  }
  const folded = (items: Result<string[], JmapError>, sep: string) =>
    items.andThen((list) =>
      Result.ok(list.length === 0 ? null : foldedField(name, list, sep))
    );
  switch (form) {
    case "Raw": {
      if (typeof value !== "string" || RAW_VALUE_UNSAFE.test(value)) {
        return Result.err(
          invalid(property, `${property} must be a header field value`)
        );
      }
      return Result.ok(
        /^[ \t]/u.test(value) ? `${name}:${value}` : `${name}: ${value}`
      );
    }
    case "Text": {
      return cleanString(value, property).map((text) => `${name}: ${text}`);
    }
    case "Addresses": {
      return folded(
        listOf(value, property, (item) => addressItem(item, property)),
        ","
      );
    }
    case "GroupedAddresses": {
      return folded(
        listOf(value, property, (item) =>
          groupItem(item, property).map((parts) => parts.join(", "))
        ).map((groups) => groups.filter((group) => group.length > 0)),
        ","
      );
    }
    case "MessageIds": {
      return folded(
        listOf(value, property, (item) => messageIdItem(item, property)),
        " "
      );
    }
    case "Date": {
      const date = typeof value === "string" ? new Date(value) : null;
      return date === null || Number.isNaN(date.valueOf())
        ? Result.err(invalid(property, `${property} must be a valid date`))
        : Result.ok(`${name}: ${formatDate(date)}`);
    }
    default: {
      return folded(
        listOf(value, property, (item) =>
          typeof item === "string" && URL_VALUE.test(item)
            ? Result.ok(`<${item}>`)
            : Result.err(
                invalid(property, `${property} contains an invalid URL`)
              )
        ),
        ","
      );
    }
  }
};

const isServerField = (field: string): boolean =>
  SERVER_FIELDS.has(field) ||
  SERVER_PREFIXES.some((prefix) => field.startsWith(prefix));

/** Whether a client may set this field on the Email or a part (RFC 8621 §4.6, SERVER_FIELDS). */
const clientField = (field: string, isPart: boolean): boolean =>
  !(
    isServerField(field) ||
    (isPart
      ? field === "content-type" || field === "content-transfer-encoding"
      : field.startsWith("content-"))
  );

/**
 * The values one `header:` property writes: a list for `:all`, else the single value. A field
 * RFC 5322 §3.6 allows once takes at most one `:all` entry.
 */
const fieldValues = (
  field: string,
  all: boolean,
  form: HeaderForm,
  value: unknown,
  property: string
): Result<unknown[], JmapError> => {
  if (all) {
    if (!(value === null || Array.isArray(value))) {
      return Result.err(invalid(property, `${property} must be a list`));
    }
    return SINGLE_FIELDS.has(field) && value !== null && value.length > 1
      ? Result.err(
          invalid(property, `${property} names a field allowed only once`)
        )
      : Result.ok(value ?? []);
  }
  return Array.isArray(value) && ["Raw", "Text", "Date"].includes(form)
    ? Result.err(
        invalid(property, `${property} takes one value; use :all for a list`)
      )
    : Result.ok([value]);
};

/**
 * The `header:<name>[:as<Form>][:all]` properties of the Email (`prefix` "") or of one body part
 * (`prefix` its path and a slash), as header lines. Every form RFC 8621 §4.1.2 allows for the field
 * is accepted; `:all` takes a list and writes one field per entry. A field given twice, or also
 * through its own property (`represented`), is invalidProperties (RFC 8621 §4.6).
 */
const customHeaders = (
  object: Readonly<Record<string, unknown>>,
  prefix: string,
  represented: ReadonlyMap<string, string>,
  isPart: boolean
): Result<CustomHeaders, JmapError> => {
  const fields = new Map<string, string>();
  const lines: string[] = [];
  for (const [key, value] of Object.entries(object)) {
    if (!key.startsWith("header:")) {
      continue;
    }
    const property = `${prefix}${key}`;
    const parsed = parseHeaderProperty(key);
    if (parsed === null || !FIELD_NAME.test(parsed.name)) {
      return Result.err(
        invalid(
          property,
          `${property} is not a header field in an allowed form`
        )
      );
    }
    const field = parsed.name.toLowerCase();
    if (!clientField(field, isPart)) {
      return Result.err(
        invalid(property, `${property} is not a header field a client may set`)
      );
    }
    if (fields.has(field) || represented.has(field)) {
      return Result.err(
        invalid(property, `${property} repeats a header field already given`)
      );
    }
    fields.set(field, property);
    const values = fieldValues(field, parsed.all, parsed.form, value, property);
    if (values.isErr()) {
      return values;
    }
    for (const item of values.value) {
      const line = renderField(parsed.name, parsed.form, item, property);
      if (line.isErr()) {
        return line;
      }
      if (line.value !== null) {
        lines.push(line.value);
      }
    }
  }
  return Result.ok({ fields, lines });
};

const partProperty = (
  value: unknown,
  property: string
): Result<string | null, JmapError> =>
  given(value) ? cleanString(value, property) : Result.ok(null);

/** The line break before each delimiter belongs to the delimiter (RFC 2046 §5.1.1). */
const multipart = (
  type: string,
  parts: readonly BuiltPart[],
  custom?: CustomHeaders
): BuiltPart => {
  const boundary = `cubby-${crypto.randomUUID()}`;
  const body: Uint8Array[] = [];
  for (const [index, part] of parts.entries()) {
    body.push(
      encoder.encode(
        `${index === 0 ? "" : CRLF}--${boundary}${CRLF}${part.headers.join(CRLF)}${CRLF}${CRLF}`
      ),
      ...part.body
    );
  }
  body.push(encoder.encode(`${CRLF}--${boundary}--${CRLF}`));
  return {
    body,
    fields: custom?.fields ?? new Map(),
    headers: [
      `Content-Type: ${type}; boundary=${quote(boundary)}`,
      ...(custom?.lines ?? []),
    ],
  };
};

/* oxlint-disable no-bitwise -- base64 encoding is bit manipulation */
const BASE64_ALPHABET = encoder.encode(
  "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/"
);
const PAD = 0x3d;
const CRLF_BYTES = encoder.encode(CRLF);
/** The base64 character of the low six bits of `value`. */
const sextet = (value: number): number => BASE64_ALPHABET[value & 0x3f] ?? PAD;

/**
 * Writes the `count` significant characters of the 24-bit group `n`, then padding to four, breaking
 * the line after 76 characters.
 */
const putGroup = (
  out: Uint8Array,
  cursor: { at: number; line: number },
  n: number,
  count: number
): void => {
  for (let k = 0; k < 4; k += 1) {
    if (cursor.line === 76) {
      out.set(CRLF_BYTES, cursor.at);
      cursor.at += 2;
      cursor.line = 0;
    }
    out[cursor.at] = k < count ? sextet(n >> (18 - 6 * k)) : PAD;
    cursor.at += 1;
    cursor.line += 1;
  }
};

/**
 * Base64 in 76-character lines joined by CRLF (RFC 2045 §6.8), written straight into one buffer of
 * `base64Length` bytes: no binary string, encoded string or line list is built on the way.
 */
const base64 = (bytes: Uint8Array): Uint8Array => {
  const out = new Uint8Array(base64Length(bytes.length));
  const cursor = { at: 0, line: 0 };
  const whole = bytes.length - (bytes.length % 3);
  for (let i = 0; i < whole; i += 3) {
    putGroup(
      out,
      cursor,
      ((bytes[i] as number) << 16) |
        ((bytes[i + 1] as number) << 8) |
        (bytes[i + 2] as number),
      4
    );
  }
  if (whole < bytes.length) {
    const tail = new Uint8Array(3);
    tail.set(bytes.subarray(whole));
    putGroup(
      out,
      cursor,
      ((tail[0] as number) << 16) | ((tail[1] as number) << 8),
      bytes.length - whole + 1
    );
  }
  return out;
};
/* oxlint-enable no-bitwise */

/** Inline text with each line break as CRLF, so a bodyValue reads back exactly (RFC 8621 §4.1.4). */
const inlineText = (value: string): Uint8Array =>
  encoder.encode(value.replaceAll(/\r?\n/gu, CRLF));

/** The longest line 7bit and 8bit data may carry, excluding CRLF (RFC 2045 §2.7). */
const MAX_LINE = 998;

/** `bytes` with a CR written before each of its `loneFeeds` bare LFs. */
const withCrlf = (bytes: Uint8Array, loneFeeds: number): Uint8Array => {
  if (loneFeeds === 0) {
    return bytes;
  }
  const body = new Uint8Array(bytes.length + loneFeeds);
  let out = 0;
  for (let at = 0; at < bytes.length; at += 1) {
    if (bytes[at] === 0x0a && bytes[at - 1] !== 0x0d) {
      body[out] = 0x0d;
      out += 1;
    }
    body[out] = bytes[at] as number;
    out += 1;
  }
  return body;
};

/**
 * A message/rfc822 body as 7bit or 8bit, as RFC 2046 §5.2.1 allows no other encoding outbound,
 * with each bare LF written as CRLF. Err names what neither may carry: NUL, a bare CR or a line
 * over 998 octets (RFC 2045 §2.7, §2.8).
 */
const messageBody = (
  bytes: Uint8Array
): Result<{ body: Uint8Array; encoding: "7bit" | "8bit" }, string> => {
  let highest = 0;
  let loneFeeds = 0;
  let line = 0;
  for (let at = 0; at < bytes.length; at += 1) {
    const byte = bytes[at] as number;
    if (byte === 0x0d && bytes[at + 1] !== 0x0a) {
      return Result.err("a bare CR");
    }
    if (byte === 0) {
      return Result.err("a NUL byte");
    }
    highest = Math.max(highest, byte);
    if (byte === 0x0a) {
      loneFeeds += Number(bytes[at - 1] !== 0x0d);
      line = 0;
    } else {
      // A CR here ends the line, so it is not one of its octets.
      line += Number(byte !== 0x0d);
    }
    if (line > MAX_LINE) {
      return Result.err(`a line over ${MAX_LINE} octets`);
    }
  }
  return Result.ok({
    body: withCrlf(bytes, loneFeeds),
    encoding: highest < 0x80 ? "7bit" : "8bit",
  });
};

/** A leaf's body and Content-Transfer-Encoding: message/rfc822 as `messageBody`, else base64 or 8bit. */
const leafBody = (
  type: string,
  bytes: Uint8Array,
  encodeBase64: boolean
): Result<{ body: Uint8Array; encoding: string }, string> => {
  if (type === "message/rfc822") {
    return messageBody(bytes);
  }
  return Result.ok(
    encodeBase64
      ? { body: base64(bytes), encoding: "base64" }
      : { body: bytes, encoding: "8bit" }
  );
};

/** The part's media type, defaulting to text/plain; null when it is not a valid type. */
const mediaType = (input: PartInput): string | null => {
  const type = input.type === undefined ? "text/plain" : input.type;
  return typeof type === "string" &&
    /^[A-Za-z0-9!#$&^_.+-]+\/[A-Za-z0-9!#$&^_.+-]+$/u.test(type)
    ? type.toLowerCase()
    : null;
};

/** The convenience properties of a part that represent header fields, by field. */
const representedBy = (input: PartInput): Map<string, string> =>
  new Map(
    Object.entries(PART_FIELDS)
      .filter(([property]) => given(input[property]))
      .map(([property, field]) => [field, property])
  );

// MIME leaf and multipart validation necessarily branches over the RFC 8621 body-part shape.
// oxlint-disable-next-line complexity
const serializePart = async (
  input: PartInput,
  property: string,
  values: Readonly<Record<string, BodyValue>>,
  blobs: BlobAccess,
  context: PartContext,
  depth = 0
): Promise<Result<BuiltPart, JmapError>> => {
  if (context.parts >= MAX_PARTS) {
    return Result.err(
      invalid(property, `a message may contain at most ${MAX_PARTS} MIME parts`)
    );
  }
  context.parts += 1;
  const type = mediaType(input);
  if (type === null) {
    return Result.err(
      invalid(property, `${property} has an invalid media type`)
    );
  }
  const custom = customHeaders(
    input,
    `${property}/`,
    representedBy(input),
    true
  );
  if (custom.isErr()) {
    return custom;
  }

  if (type.startsWith("multipart/")) {
    if (depth >= MAX_DEPTH) {
      return Result.err(
        invalid(
          property,
          `MIME bodyStructure may be at most ${MAX_DEPTH} levels deep`
        )
      );
    }
    if (!Array.isArray(input.subParts) || input.subParts.length === 0) {
      return Result.err(
        invalid(property, `${property} multipart must have subParts`)
      );
    }
    const children: BuiltPart[] = [];
    for (const [index, child] of input.subParts.entries()) {
      if (!isObject(child)) {
        return Result.err(
          invalid(property, `${property} has an invalid subPart`)
        );
      }
      // Parts must retain input order, and BlobAccess may be stateful in tests and production.
      // oxlint-disable-next-line no-await-in-loop
      const built = await serializePart(
        child,
        `${property}/subParts/${index}`,
        values,
        blobs,
        context,
        depth + 1
      );
      if (built.isErr()) {
        return built;
      }
      children.push(built.value);
    }
    return Result.ok(multipart(type, children, custom.value));
  }

  const partId = partProperty(input.partId, property);
  if (partId.isErr()) {
    return partId;
  }
  const blobId = partProperty(input.blobId, property);
  if (blobId.isErr()) {
    return blobId;
  }
  const isText = type.startsWith("text/");
  let bytes: Uint8Array;
  if (blobId.value === null) {
    const bodyValue = partId.value === null ? undefined : values[partId.value];
    if (bodyValue === undefined) {
      bytes = new Uint8Array();
    } else if (isText) {
      bytes = inlineText(bodyValue.value);
    } else {
      bytes = encoder.encode(bodyValue.value);
    }
  } else {
    const found = await blobs.read(blobId.value);
    if (found === null) {
      return Result.err(blobNotFound([blobId.value]));
    }
    bytes = found;
  }

  const name = partProperty(input.name, property);
  const cid = partProperty(input.cid, property);
  const disposition = partProperty(input.disposition, property);
  const location = partProperty(input.location, property);
  const charset = partProperty(input.charset, property);
  for (const check of [name, cid, disposition, location, charset]) {
    if (check.isErr()) {
      return check;
    }
  }
  if (
    input.language !== undefined &&
    (!Array.isArray(input.language) ||
      input.language.some(
        (language) =>
          typeof language !== "string" || HEADER_VALUE_UNSAFE.test(language)
      ))
  ) {
    return Result.err(invalid(property, `${property} has an invalid language`));
  }

  const leaf = leafBody(type, bytes, blobId.value !== null || !isText);
  if (leaf.isErr()) {
    return Result.err(
      invalid(
        property,
        `${property} is message/rfc822 with ${leaf.error}, which 7bit and 8bit cannot carry`
      )
    );
  }
  const { body, encoding } = leaf.value;
  const inline = isText && blobId.value === null;
  const nameValue = name.unwrapOr(null);
  const charsetValue = charset.unwrapOr(null);
  const headers = [
    `Content-Type: ${type}${
      isText
        ? parameter("charset", inline ? "utf-8" : (charsetValue ?? "utf-8"))
        : ""
    }${nameValue === null ? "" : parameter("name", nameValue)}`,
    `Content-Transfer-Encoding: ${encoding}`,
  ];
  const dispositionValue =
    disposition.unwrapOr(null) ?? (nameValue === null ? null : "attachment");
  if (dispositionValue !== null) {
    headers.push(
      `Content-Disposition: ${dispositionValue}${
        nameValue === null ? "" : parameter("filename", nameValue)
      }`
    );
  }
  const cidValue = cid.unwrapOr(null);
  if (cidValue !== null) {
    headers.push(
      `Content-ID: <${cidValue.replace(/^<(?<cid>.*)>$/u, "$<cid>")}>`
    );
  }
  const locationValue = location.unwrapOr(null);
  if (locationValue !== null) {
    headers.push(`Content-Location: ${locationValue}`);
  }
  if (Array.isArray(input.language) && input.language.length > 0) {
    headers.push(`Content-Language: ${input.language.join(", ")}`);
  }
  return Result.ok({
    body: [body],
    fields: custom.value.fields,
    headers: [...headers, ...custom.value.lines],
  });
};

const bodyValues = (
  value: unknown
): Result<Readonly<Record<string, BodyValue>>, JmapError> => {
  if (!given(value)) {
    return Result.ok({});
  }
  if (!isObject(value)) {
    return Result.err(invalid("bodyValues", "bodyValues must be an object"));
  }
  for (const entry of Object.values(value)) {
    if (!isObject(entry) || typeof entry.value !== "string") {
      return Result.err(
        invalid("bodyValues", "bodyValues entries must contain a string value")
      );
    }
  }
  return Result.ok(value as Readonly<Record<string, BodyValue>>);
};

/**
 * Every body part given, with its property path, depth-first in document order; null past the part
 * or depth cap, which the build reports in its own terms.
 */
const partsOf = (
  email: Readonly<Record<string, unknown>>
): { path: string; part: Record<string, unknown> }[] | null => {
  const out: { path: string; part: Record<string, unknown> }[] = [];
  let capped = false;
  const walk = (part: unknown, path: string, depth: number) => {
    if (!isObject(part) || capped) {
      return;
    }
    if (out.length >= MAX_PARTS || depth > MAX_DEPTH) {
      capped = true;
      return;
    }
    out.push({ part, path });
    if (Array.isArray(part.subParts)) {
      for (const [index, child] of part.subParts.entries()) {
        walk(child, `${path}/subParts/${index}`, depth + 1);
      }
    }
  };
  walk(email.bodyStructure, "bodyStructure", 0);
  for (const key of ["textBody", "htmlBody", "attachments"]) {
    const list = email[key];
    for (const [index, part] of (Array.isArray(list) ? list : []).entries()) {
      walk(part, `${key}/${index}`, 0);
    }
  }
  return capped ? null : out;
};

/** textBody and htmlBody, if given, hold exactly one part of their own type (RFC 8621 §4.6). */
const singleBody = (
  email: Readonly<Record<string, unknown>>,
  key: "textBody" | "htmlBody"
): boolean => {
  const list = email[key];
  if (!given(list)) {
    return true;
  }
  if (!Array.isArray(list) || list.length !== 1 || !isObject(list[0])) {
    return false;
  }
  const [part] = list as PartInput[];
  const type = part?.type === undefined ? null : mediaType(part);
  return (
    type === null || type === (key === "textBody" ? "text/plain" : "text/html")
  );
};

/** The RFC 8621 §4.6 constraints within one EmailBodyPart, as property paths. */
const partShapeErrors = (
  part: Readonly<Record<string, unknown>>,
  path: string,
  values: Readonly<Record<string, unknown>>
): string[] => {
  const bad: string[] = [];
  if (part.headers !== undefined) {
    bad.push(`${path}/headers`);
  }
  const hasPartId = given(part.partId);
  if (hasPartId && given(part.blobId)) {
    bad.push(`${path}/partId`, `${path}/blobId`);
  } else if (
    hasPartId &&
    !(typeof part.partId === "string" && Object.hasOwn(values, part.partId))
  ) {
    bad.push(`${path}/partId`);
  }
  if (hasPartId && part.size !== undefined) {
    bad.push(`${path}/size`);
  }
  if (
    hasPartId &&
    given(part.charset) &&
    String(part.charset).toLowerCase() !== "utf-8"
  ) {
    bad.push(`${path}/charset`);
  }
  for (const key of Object.keys(part)) {
    if (/^header:content-transfer-encoding(?::|$)/iu.test(key)) {
      bad.push(`${path}/${key}`);
    }
  }
  return bad;
};

/**
 * The create constraints of RFC 8621 §4.6 that a server SHOULD enforce with invalidProperties,
 * checked before anything is read or built. Every offending property is named, by its path.
 */
const shapeErrors = (
  email: Readonly<Record<string, unknown>>,
  values: Readonly<Record<string, unknown>>
): string[] => {
  const bad: string[] = [];
  if (email.headers !== undefined) {
    bad.push("headers");
  }
  if (given(email.bodyStructure)) {
    bad.push(
      ...["textBody", "htmlBody", "attachments"].filter((key) =>
        given(email[key])
      )
    );
  }
  for (const key of ["textBody", "htmlBody"] as const) {
    if (!singleBody(email, key)) {
      bad.push(key);
    }
  }
  for (const [id, entry] of Object.entries(values)) {
    for (const flag of ["isEncodingProblem", "isTruncated"]) {
      if (isObject(entry) && entry[flag] === true) {
        bad.push(`bodyValues/${id}/${flag}`);
      }
    }
  }
  for (const { part, path } of partsOf(email) ?? []) {
    bad.push(...partShapeErrors(part, path, values));
  }
  return [...new Set(bad)];
};

/**
 * Blob-sourced leaves by blobId (occurrence counts, and of those the message/rfc822 ones) and the
 * body bytes the bodyValue parts will generate, before any read.
 */
interface Plan {
  blobs: Map<string, number>;
  messages: Map<string, number>;
  parts: number;
  text: number;
}

/** Bare LF line breaks, which `inlineText` writes as CRLF. */
const bareLineFeeds = (value: string): number => {
  let count = 0;
  for (
    let at = value.indexOf("\n");
    at !== -1;
    at = value.indexOf("\n", at + 1)
  ) {
    if (value[at - 1] !== "\r") {
      count += 1;
    }
  }
  return count;
};

/**
 * The body bytes a bodyValue part generates, as serializePart writes it: text and message/rfc822
 * with CRLF, else base64.
 */
const generatedLength = (type: string, value: string): number =>
  type.toLowerCase().startsWith("text/") ||
  type.toLowerCase() === "message/rfc822"
    ? utf8Length(value) + bareLineFeeds(value)
    : base64Length(utf8Length(value));

/** Counts one occurrence of a blob-sourced part, and of a message/rfc822 one apart. */
const countBlob = (plan: Plan, blobId: string, type: string): void => {
  plan.blobs.set(blobId, (plan.blobs.get(blobId) ?? 0) + 1);
  if (type.toLowerCase() === "message/rfc822") {
    plan.messages.set(blobId, (plan.messages.get(blobId) ?? 0) + 1);
  }
};

/** Walks the parts the way `serializePart` will, within the same depth and part caps. */
const planPart = (
  plan: Plan,
  input: unknown,
  values: Readonly<Record<string, BodyValue>>,
  defaultType: string,
  depth: number
): void => {
  if (plan.parts > MAX_PARTS || !isObject(input)) {
    return;
  }
  plan.parts += 1;
  const part = input as PartInput;
  const type = typeof part.type === "string" ? part.type : defaultType;
  if (type.toLowerCase().startsWith("multipart/")) {
    if (Array.isArray(part.subParts) && depth < MAX_DEPTH) {
      for (const child of part.subParts) {
        planPart(plan, child, values, "text/plain", depth + 1);
      }
    }
    return;
  }
  if (typeof part.blobId === "string") {
    countBlob(plan, part.blobId, type);
  } else if (
    typeof part.partId === "string" &&
    Object.hasOwn(values, part.partId)
  ) {
    plan.text += generatedLength(type, values[part.partId]?.value ?? "");
  }
};

const planEmail = (
  email: Readonly<Record<string, unknown>>,
  values: Readonly<Record<string, BodyValue>>
): Plan => {
  const plan: Plan = {
    blobs: new Map(),
    messages: new Map(),
    parts: 0,
    text: 0,
  };
  if (given(email.bodyStructure)) {
    planPart(plan, email.bodyStructure, values, "text/plain", 0);
  } else {
    for (const [key, type] of [
      ["textBody", "text/plain"],
      ["htmlBody", "text/html"],
    ] as const) {
      const list = email[key];
      for (const part of Array.isArray(list) ? list : []) {
        planPart(plan, part, values, type, 0);
      }
    }
  }
  const { attachments } = email;
  for (const part of Array.isArray(attachments) ? attachments : []) {
    planPart(plan, part, values, "application/octet-stream", 0);
  }
  return plan;
};

const tooLarge = (description: string, maxSize: number): JmapError => ({
  description,
  maxSize,
  type: "tooLarge",
});

/**
 * Reads for one build: each blob is fetched once and kept only until its last use, so a blob
 * attached many times costs one read and one copy in memory.
 */
const readOnce = (
  blobs: BlobAccess,
  uses: ReadonlyMap<string, number>
): {
  access: BlobAccess;
  peek: (blobId: string) => Promise<Uint8Array | null>;
} => {
  const cache = new Map<string, Uint8Array>();
  const remaining = new Map(uses);
  const peek = async (blobId: string) => {
    const cached = cache.get(blobId);
    if (cached) {
      return cached;
    }
    const bytes = await blobs.read(blobId);
    if (bytes) {
      cache.set(blobId, bytes);
    }
    return bytes;
  };
  return {
    access: {
      ...blobs,
      read: async (blobId) => {
        const bytes = await peek(blobId);
        const left = (remaining.get(blobId) ?? 1) - 1;
        remaining.set(blobId, left);
        if (left <= 0) {
          cache.delete(blobId);
        }
        return bytes;
      },
    },
    peek,
  };
};

/** A build's draft limit, and its admission once the message is sized (`MimeBuildOptions.admit`). */
interface BuildLimits {
  admit: (size: number) => JmapError | null;
  limit: number;
}

const buildLimits = (options: MimeBuildOptions | undefined): BuildLimits => ({
  admit: options?.admit ?? (() => null),
  limit: Math.min(
    options?.maxSizeAttachments ?? Infinity,
    MAX_DRAFT_ATTACHMENTS
  ),
});

const admitted = (refused: JmapError | null): Result<void, JmapError> =>
  refused === null ? Result.ok() : Result.err(refused);

/**
 * Checks every blob-sourced part against the draft attachment limit, and the message the parts
 * will generate against `MAX_BUFFERED`, before any body is read or assembled (ADR 0015,
 * docs/adr/0015-per-user-mailbox-state-and-buffered-limits.md). Sizes come from the `size` hook (R2
 * `head`); an encoded part counts as the most its encoded range can decode to (`sizeBound`), so it
 * is refused unread when that passes the limit. Each occurrence counts, and blob parts count as
 * their base64, but a message/rfc822 one as twice its size: it goes unencoded, and writing each bare
 * LF as CRLF at most doubles it. A blob neither hook can size (a test double) is read, one at a time, only while the
 * sizes known so far are within the limits. Blobs found missing on the way are then reported
 * together as blobNotFound with every missing id in `notFound` (RFC 8621 §4.6).
 */
const preflight = async (
  plan: Plan,
  blobs: BlobAccess,
  peek: (blobId: string) => Promise<Uint8Array | null>,
  { admit, limit }: BuildLimits
): Promise<Result<void, JmapError>> => {
  let attachments = 0;
  let generated = plan.text;
  const over = () =>
    attachments > limit
      ? Result.err(
          tooLarge(`attachments may total at most ${limit} bytes`, limit)
        )
      : Result.err(
          tooLarge(
            `the generated message may be at most ${MAX_BUFFERED} bytes`,
            MAX_BUFFERED
          )
        );
  const add = (blobId: string, size: number) => {
    const count = plan.blobs.get(blobId) ?? 0;
    const messages = plan.messages.get(blobId) ?? 0;
    attachments += size * count;
    generated += base64Length(size) * (count - messages) + 2 * size * messages;
    return attachments > limit || generated > MAX_BUFFERED;
  };
  const missing: string[] = [];
  const unsized: string[] = [];
  for (const blobId of plan.blobs.keys()) {
    // Each size is a cheap head; sequential keeps the request count to R2 bounded.
    // oxlint-disable-next-line no-await-in-loop
    const size = await sizeAtMost(blobs, blobId);
    if (size === undefined) {
      unsized.push(blobId);
    } else if (size === null) {
      missing.push(blobId);
    } else {
      add(blobId, size);
    }
  }
  if (attachments > limit || generated > MAX_BUFFERED) {
    return over();
  }
  for (const blobId of unsized) {
    // oxlint-disable-next-line no-await-in-loop
    const bytes = await peek(blobId);
    if (bytes === null) {
      missing.push(blobId);
    } else if (add(blobId, bytes.length)) {
      return over();
    }
  }
  return missing.length > 0
    ? Result.err(blobNotFound(missing))
    : admitted(admit(generated));
};

const inputParts = (
  value: unknown,
  property: string
): Result<PartInput[], JmapError> => {
  if (!given(value)) {
    return Result.ok([]);
  }
  if (!Array.isArray(value) || !value.every(isObject)) {
    return Result.err(
      invalid(property, `${property} must be an array of body parts`)
    );
  }
  return Result.ok(value as PartInput[]);
};

/** The text/html shorthand: one text and one HTML part, as a multipart/alternative when both. */
const buildShorthand = async (
  email: Readonly<Record<string, unknown>>,
  values: Readonly<Record<string, BodyValue>>,
  blobs: BlobAccess,
  context: PartContext
): Promise<Result<BuiltPart | null, JmapError>> => {
  const alternatives: BuiltPart[] = [];
  for (const property of ["textBody", "htmlBody"] as const) {
    const parts = inputParts(email[property], property);
    if (parts.isErr()) {
      return parts;
    }
    const [part] = parts.value;
    if (part !== undefined) {
      // The text version is built before the HTML one, in document order.
      // oxlint-disable-next-line no-await-in-loop
      const built = await serializePart(
        {
          type: property === "htmlBody" ? "text/html" : "text/plain",
          ...part,
        },
        `${property}/0`,
        values,
        blobs,
        context
      );
      if (built.isErr()) {
        return built;
      }
      alternatives.push(built.value);
    }
  }
  if (alternatives.length === 0) {
    return Result.ok(null);
  }
  return Result.ok(
    alternatives.length === 1
      ? (alternatives[0] as BuiltPart)
      : multipart("multipart/alternative", alternatives)
  );
};

const buildBody = async (
  email: Readonly<Record<string, unknown>>,
  values: Readonly<Record<string, BodyValue>>,
  source: BlobAccess,
  limits: BuildLimits
): Promise<Result<BuiltPart, JmapError>> => {
  const attachments = inputParts(email.attachments, "attachments");
  if (attachments.isErr()) {
    return attachments;
  }
  const plan = planEmail(email, values);
  const { access: blobs, peek } = readOnce(source, plan.blobs);
  const budget = await preflight(plan, source, peek, limits);
  if (budget.isErr()) {
    return budget;
  }
  const context: PartContext = { parts: 0 };
  const bodyParts: BuiltPart[] = [];
  if (given(email.bodyStructure)) {
    if (!isObject(email.bodyStructure)) {
      return Result.err(
        invalid("bodyStructure", "bodyStructure must be a body part")
      );
    }
    const built = await serializePart(
      email.bodyStructure,
      "bodyStructure",
      values,
      blobs,
      context
    );
    if (built.isErr()) {
      return built;
    }
    bodyParts.push(built.value);
  } else {
    const content = await buildShorthand(email, values, blobs, context);
    if (content.isErr()) {
      return content;
    }
    bodyParts.push(
      content.value ?? {
        body: [],
        fields: new Map(),
        headers: [
          'Content-Type: text/plain; charset="utf-8"',
          "Content-Transfer-Encoding: 8bit",
        ],
      }
    );
  }
  for (const [index, part] of attachments.value.entries()) {
    // Attachments retain order and are fetched one at a time to bound memory pressure.
    // oxlint-disable-next-line no-await-in-loop
    const built = await serializePart(
      { disposition: "attachment", type: "application/octet-stream", ...part },
      `attachments/${index}`,
      values,
      blobs,
      context
    );
    if (built.isErr()) {
      return built;
    }
    bodyParts.push(built.value);
  }
  return Result.ok(
    bodyParts.length === 1
      ? (bodyParts[0] as BuiltPart)
      : multipart("multipart/mixed", bodyParts)
  );
};

/** The Email's header fields: its own properties first, then its `header:` properties. */
const buildHeaders = (
  email: Readonly<Record<string, unknown>>
): Result<{ fields: Set<string>; lines: string[] }, JmapError> => {
  const lines: string[] = [];
  const represented = new Map<string, string>();
  for (const [property, { field, form, name }] of Object.entries(
    EMAIL_FIELDS
  )) {
    const value = email[property];
    if (value === undefined) {
      continue;
    }
    represented.set(field, property);
    const line = renderField(name, form, value, property);
    if (line.isErr()) {
      return line;
    }
    if (line.value !== null) {
      lines.push(line.value);
    }
  }
  const custom = customHeaders(email, "", represented, false);
  if (custom.isErr()) {
    return custom;
  }
  return Result.ok({
    fields: new Set([...represented.keys(), ...custom.value.fields.keys()]),
    lines: [...lines, ...custom.value.lines],
  });
};

const isBcc = (line: string): boolean => /^bcc:/iu.test(line);

/**
 * The draft's bytes: the assembled header block, its Bcc lines (assembly strips Bcc, as sending
 * does; a draft keeps it, after the other header fields), then the body pieces, joined in one copy.
 * Null when they would pass `MAX_BUFFERED`, checked before the copy is made.
 */
const draftBytes = (
  head: Uint8Array,
  bcc: readonly string[],
  body: readonly Uint8Array[]
): Uint8Array | null => {
  const { headerEnd } = messageBounds(head);
  const bccBytes = encoder.encode(bcc.map((line) => `${line}${CRLF}`).join(""));
  const pieces = [
    head.subarray(0, headerEnd),
    bccBytes,
    head.subarray(headerEnd),
    ...body,
  ];
  return pieces.reduce((sum, piece) => sum + piece.length, 0) > MAX_BUFFERED
    ? null
    : concatBytes(pieces);
};

const fromDomain = (value: unknown): string | null => {
  for (const item of Array.isArray(value) ? value : []) {
    const email = isObject(item) ? item.email : null;
    if (typeof email === "string" && MAILBOX.test(email)) {
      return email.slice(email.lastIndexOf("@") + 1).toLowerCase();
    }
  }
  return null;
};

/**
 * The draft's bytes from its header lines and body pieces. The header block is assembled alone, so
 * the body is copied once, into the draft.
 */
const assembleDraft = (
  email: Readonly<Record<string, unknown>>,
  lines: readonly string[],
  body: readonly Uint8Array[]
): Result<Uint8Array, JmapError> => {
  const { raw: head } = assembleOutgoing(
    encoder.encode(
      `${lines.filter((line) => !isBcc(line)).join(CRLF)}${CRLF}MIME-Version: 1.0${CRLF}`
    ),
    new Uint8Array(),
    {
      messageId: `${crypto.randomUUID()}@${fromDomain(email.from) ?? "cubby.invalid"}`,
    }
  );
  const raw = draftBytes(head, lines.filter(isBcc), body);
  return raw
    ? Result.ok(raw)
    : Result.err(
        tooLarge(
          `the generated message may be at most ${MAX_BUFFERED} bytes`,
          MAX_BUFFERED
        )
      );
};

export const mimeBuilder: MimeBuilder = {
  build: async (email, blobs, options) => {
    const values = bodyValues(email.bodyValues);
    if (values.isErr()) {
      return values;
    }
    const bad = shapeErrors(email, values.value);
    if (bad.length > 0) {
      return Result.err(
        error(
          "invalidProperties",
          "the Email breaks the creation rules of RFC 8621 §4.6",
          bad
        )
      );
    }
    const header = buildHeaders(email);
    if (header.isErr()) {
      return header;
    }
    const body = await buildBody(
      email,
      values.value,
      blobs,
      buildLimits(options)
    );
    if (body.isErr()) {
      return body;
    }
    // Header fields on the root part are the message's own (RFC 8621 §4.6), so they may not repeat
    // one the Email already sets.
    for (const [field, property] of body.value.fields) {
      if (header.value.fields.has(field)) {
        return Result.err(
          invalid(property, `${property} repeats a header field of the Email`)
        );
      }
    }
    return assembleDraft(
      email,
      [...header.value.lines, ...body.value.headers],
      body.value.body
    );
  },
};
