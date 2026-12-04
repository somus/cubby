// enotify (RFC 5435) with its one method, mailto (RFC 5436): the URI as RFC 6068 reads it, and the
// :encodeurl modifier.

import { LIMITS } from "./limits";
import { asciiLower, decodeUtf8 } from "./text";

/** What a notification goes to and carries, from its mailto URI. */
export interface MailtoTarget {
  /** The path's, `to`'s and `cc`'s addresses, deduplicated without case, as written. */
  recipients: string[];
  subject: string | null;
  body: string | null;
}

/**
 * A plain addr-spec of printable ASCII: no display name, no white space, control character or
 * specials, and nothing outside ASCII once percent-decoded.
 */
const ADDRESS = /^[!#-'*-+\-./0-9=?A-Z^-~]+@[!#-'*-+\-./0-9=?A-Z^-~]+$/u;
const SCHEME = /^(?<scheme>[a-z][a-z0-9+.-]*):/iu;
const PERCENT = /^[0-9a-f]{2}$/iu;

/** RFC 3986 percent-decoding as UTF-8; null for a malformed escape. */
const percentDecode = (text: string): string | null => {
  const bytes: number[] = [];
  for (let i = 0; i < text.length; i += 1) {
    const code = text.codePointAt(i) ?? 0;
    if (code === 0x25) {
      const hex = text.slice(i + 1, i + 3);
      if (!PERCENT.test(hex)) {
        return null;
      }
      bytes.push(Number.parseInt(hex, 16));
      i += 2;
    } else if (code < 0x80) {
      bytes.push(code);
    } else {
      // Only ASCII is legal in a URI; anything else makes it invalid.
      return null;
    }
  }
  return decodeUtf8(bytes);
};

/** The URI's scheme, lowercased, or null when it has none. */
export const uriScheme = (uri: string): string | null => {
  const scheme = SCHEME.exec(uri)?.groups?.scheme;
  return scheme === undefined ? null : asciiLower(scheme);
};

/** The hfields of a mailto URI, names lowercased, both sides decoded; null for a bad escape. */
const headerFields = (query: string): [string, string][] | null => {
  const out: [string, string][] = [];
  for (const field of query.split("&")) {
    const equals = field.indexOf("=");
    const name = percentDecode(equals === -1 ? field : field.slice(0, equals));
    const value = percentDecode(equals === -1 ? "" : field.slice(equals + 1));
    if (name === null || value === null) {
      return null;
    }
    out.push([asciiLower(name), value]);
  }
  return out;
};

/**
 * The plain addresses, deduplicated without case, as written; null when one is not a plain
 * address or a bad escape, or there are none or more than `LIMITS.maxNotifyRecipients`.
 */
const distinctAddresses = (
  addresses: readonly (string | null)[]
): string[] | null => {
  const seen = new Set<string>();
  const recipients: string[] = [];
  for (const decoded of addresses) {
    const address = decoded?.trim();
    if (address === undefined || !ADDRESS.test(address)) {
      return null;
    }
    const key = address.toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      recipients.push(address);
    }
  }
  return recipients.length === 0 ||
    recipients.length > LIMITS.maxNotifyRecipients
    ? null
    : recipients;
};

/**
 * A mailto URI's recipients, subject and body (RFC 6068), or null when it is not one Cubby
 * sends to: no recipient, more than `LIMITS.maxNotifyRecipients`, one that is not a plain
 * address, or a malformed escape. Header fields other than to, cc, subject and body are ignored,
 * as RFC 5436 §2.1 requires of from, auto-submitted, received, message-id and date.
 */
export const parseMailto = (uri: string): MailtoTarget | null => {
  if (uriScheme(uri) !== "mailto") {
    return null;
  }
  const rest = uri.slice("mailto:".length);
  const query = rest.indexOf("?");
  const path = query === -1 ? rest : rest.slice(0, query);
  const fields = query === -1 ? [] : headerFields(rest.slice(query + 1));
  if (fields === null) {
    return null;
  }
  let subject: string | null = null;
  let body: string | null = null;
  const addresses = path === "" ? [] : path.split(",").map(percentDecode);
  for (const [name, value] of fields) {
    if (name === "to" || name === "cc") {
      addresses.push(...value.split(","));
    } else if (name === "subject") {
      subject ??= value;
    } else if (name === "body") {
      body ??= value;
    }
  }
  const recipients = distinctAddresses(addresses);
  return recipients === null ? null : { body, recipients, subject };
};

const UNRESERVED = /^[A-Za-z0-9._~-]$/u;

/** A lone surrogate, which has no UTF-8 form. */
const LONE_SURROGATE = /^[\uD800-\uDFFF]$/u;

/**
 * One character as %XX octets of its UTF-8 form: `encodeURIComponent`, which leaves `!'()*`, and
 * U+FFFD for a lone surrogate, on which it throws.
 */
const percentEncoded = (char: string): string => {
  if (LONE_SURROGATE.test(char)) {
    return "%EF%BF%BD";
  }
  const encoded = encodeURIComponent(char);
  return encoded === char
    ? `%${(char.codePointAt(0) ?? 0).toString(16).toUpperCase().padStart(2, "0")}`
    : encoded;
};

/** RFC 5435 §6 :encodeurl: every octet of the UTF-8 form outside RFC 3986's unreserved set, as %XX. */
export const encodeUrl = (text: string): string => {
  let out = "";
  for (const char of text) {
    out += UNRESERVED.test(char) ? char : percentEncoded(char);
  }
  return out;
};
