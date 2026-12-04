// The header and address tests' view of a header: the fields `@cubby/mime` splits and decodes,
// and Sieve's own address-list parsing.

import { splitHeaderFields } from "@cubby/mime";

export interface HeaderField {
  /** Lower-cased field name. */
  name: string;
  /** Unfolded value with surrounding white space removed, still MIME-encoded. */
  value: string;
}

/** The fields of a header block, unfolded; a line that starts no field is left out. */
export const parseHeaderBlock = (block: string): HeaderField[] =>
  splitHeaderFields(block).flatMap(({ name, value }) =>
    name === null ? [] : [{ name, value }]
  );

/** Headers the address test applies to (RFC 5228 §5.1 requires restricting it to address fields). */
export const ADDRESS_HEADERS: ReadonlySet<string> = new Set([
  "from",
  "sender",
  "reply-to",
  "to",
  "cc",
  "bcc",
  "resent-from",
  "resent-sender",
  "resent-to",
  "resent-cc",
  "resent-bcc",
  "return-path",
  "delivered-to",
  "envelope-to",
  "x-original-to",
  "errors-to",
  "disposition-notification-to",
]);

const stripComments = (text: string): string => {
  let out = "";
  let depth = 0;
  let quoted = false;
  for (let i = 0; i < text.length; i += 1) {
    const char = text[i] ?? "";
    if (quoted) {
      out += char;
      if (char === "\\") {
        out += text[i + 1] ?? "";
        i += 1;
      } else if (char === '"') {
        quoted = false;
      }
    } else if (depth > 0) {
      if (char === "\\") {
        i += 1;
      } else if (char === "(") {
        depth += 1;
      } else if (char === ")") {
        depth -= 1;
      }
    } else if (char === "(") {
      depth = 1;
      out += " ";
    } else {
      if (char === '"') {
        quoted = true;
      }
      out += char;
    }
  }
  return out;
};

const unquote = (text: string): string =>
  text.replaceAll(/"(?<inner>(?:[^"\\]|\\.)*)"/gu, (_w, inner: string) =>
    inner.replaceAll(/\\(?<char>.)/gu, "$<char>")
  );

const addressOf = (entry: string): string | null => {
  const open = entry.lastIndexOf("<");
  const close = entry.lastIndexOf(">");
  let spec = open !== -1 && close > open ? entry.slice(open + 1, close) : entry;
  // Drop an obsolete source route such as "@a,@b:".
  const route = spec.lastIndexOf(":");
  if (spec.trimStart().startsWith("@") && route !== -1) {
    spec = spec.slice(route + 1);
  }
  const address = unquote(spec.trim()).replaceAll(/\s+/gu, "");
  return address === "" ? null : address;
};

/**
 * Parses an address-list header value into bare addresses. Groups contribute their members,
 * comments and display names are dropped, an empty group yields nothing.
 */
export const parseAddressList = (value: string): string[] => {
  const text = stripComments(value);
  const out: string[] = [];
  let entry = "";
  let quoted = false;
  let angle = false;
  const push = (): void => {
    const address = addressOf(entry);
    if (address !== null) {
      out.push(address);
    }
    entry = "";
  };
  for (let i = 0; i < text.length; i += 1) {
    const char = text[i] ?? "";
    if (quoted) {
      entry += char;
      if (char === "\\") {
        entry += text[i + 1] ?? "";
        i += 1;
      } else if (char === '"') {
        quoted = false;
      }
      continue;
    }
    if (char === '"') {
      quoted = true;
      entry += char;
    } else if (char === "<") {
      angle = true;
      entry += char;
    } else if (char === ">") {
      angle = false;
      entry += char;
    } else if (!angle && char === ":") {
      // A group display name ends here; its members follow.
      entry = "";
    } else if (!angle && (char === "," || char === ";")) {
      push();
    } else {
      entry += char;
    }
  }
  push();
  return out;
};

export interface AddressParts {
  all: string;
  localpart: string;
  domain: string;
  /** The local part before its first "+", or all of it (RFC 5233 §4). */
  user: string;
  /** The local part after its first "+"; null without one, so the address matches no key. */
  detail: string | null;
}

/** The parts of an address. The "+" split is the Directory's: at the first "+". */
export const splitAddress = (address: string): AddressParts => {
  const at = address.lastIndexOf("@");
  const localpart = at === -1 ? address : address.slice(0, at);
  const plus = localpart.indexOf("+");
  return {
    all: address,
    detail: plus === -1 ? null : localpart.slice(plus + 1),
    domain: at === -1 ? "" : address.slice(at + 1),
    localpart,
    user: plus === -1 ? localpart : localpart.slice(0, plus),
  };
};
