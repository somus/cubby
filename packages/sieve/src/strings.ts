import { decodeUtf8, truncate } from "./text";

/** An RFC 5322 field name: printable ASCII but the colon. */
export const FIELD_NAME = /^[!-9;-~]+$/u;
/** A pragmatic RFC 5322 addr-spec check: local part, "@", domain, no spaces or specials. */
export const ADDRESS = /^[^\s@<>()[\]\\,;:"]+@[^\s@<>()[\]\\,;:"]+$/u;

/** An address without the angle brackets it may be written in. */
export const bareAddress = (text: string): string => {
  const trimmed = text.trim();
  return trimmed.startsWith("<") && trimmed.endsWith(">")
    ? trimmed.slice(1, -1)
    : trimmed;
};

/**
 * An RFC 6154 use-attr: "\\" and an IMAP atom (no space, control, "(", ")", "{", "%", "*", '"',
 * "\\" or "]"), ASCII only.
 */
const SPECIAL_USE_ATTRIBUTE = /^\\[!#$&'+-[^-z|}~]+$/u;

/** Whether `value` has the syntax of a special-use attribute (RFC 8579 §4). */
export const isSpecialUseAttribute = (value: string): boolean =>
  SPECIAL_USE_ATTRIBUTE.test(value);

const ENCODED = /\$\{(?<kind>hex|unicode):(?<body>[^}]*)\}/giu;
const HEX_SEQUENCE =
  /^[ \t\r\n]*(?:[0-9a-f]{2}(?:[ \t\r\n]+[0-9a-f]{2})*)?[ \t\r\n]*$/iu;
const UNICODE_SEQUENCE =
  /^[ \t\r\n]*(?:[0-9a-f]+(?:[ \t\r\n]+[0-9a-f]+)*)?[ \t\r\n]*$/iu;

/**
 * RFC 5228 §2.4.2.4 encoded-character: replaces `${hex:...}` and `${unicode:...}` sequences.
 * Malformed sequences are left as they are; a code point outside Unicode scalar values is an
 * error, reported as the returned string.
 */
export const decodeEncodedCharacters = (
  value: string
): { ok: true; value: string } | { ok: false; message: string } => {
  let failure: string | null = null;
  const out = value.replaceAll(ENCODED, (whole, kind: string, body: string) => {
    if (kind.toLowerCase() === "hex") {
      if (!HEX_SEQUENCE.test(body)) {
        return whole;
      }
      const bytes = (body.match(/[0-9a-f]{2}/giu) ?? []).map((pair) =>
        Number.parseInt(pair, 16)
      );
      return decodeUtf8(bytes);
    }
    if (!UNICODE_SEQUENCE.test(body)) {
      return whole;
    }
    let text = "";
    for (const digits of body.match(/[0-9a-f]+/giu) ?? []) {
      const code =
        digits.length > 8
          ? Number.POSITIVE_INFINITY
          : Number.parseInt(digits, 16);
      if (code > 0x10_ff_ff || (code >= 0xd8_00 && code <= 0xdf_ff)) {
        failure ??= `invalid unicode code point ${digits} in encoded character`;
        return whole;
      }
      text += String.fromCodePoint(code);
    }
    return text;
  });
  return failure === null
    ? { ok: true, value: out }
    : { message: failure, ok: false };
};

const IDENTIFIER = /^[a-z_][a-z0-9_]*$/iu;
const NUMERIC = /^[0-9]+$/u;
/** `${`, the characters identifiers, numbers and their dots are made of, and `}`. */
const REFERENCE = /\$\{(?<inner>[a-z0-9_.]*)\}/iuy;

export const isIdentifier = (name: string): boolean => IDENTIFIER.test(name);

/** A parsed `${...}` reference: a namespace path (possibly empty) and a variable name. */
interface VariableRef {
  start: number;
  end: number;
  namespace: string[];
  name: string;
}

/**
 * Parses the reference starting at `start` (which points at "$"), or null if it is not one. The
 * match stops at the first character no reference holds, so a string of unclosed `${` is read once.
 */
const refAt = (text: string, start: number): VariableRef | null => {
  REFERENCE.lastIndex = start;
  const inner = REFERENCE.exec(text)?.groups?.inner;
  if (inner === undefined) {
    return null;
  }
  const close = start + 2 + inner.length;
  const parts = inner.split(".");
  const name = parts.at(-1) ?? "";
  const namespace = parts.slice(0, -1);
  if (!(NUMERIC.test(name) || IDENTIFIER.test(name))) {
    return null;
  }
  if (namespace.length > 0) {
    const [first, ...rest] = namespace;
    if (!(first !== undefined && IDENTIFIER.test(first))) {
      return null;
    }
    if (!rest.every((part) => NUMERIC.test(part) || IDENTIFIER.test(part))) {
      return null;
    }
  }
  return { end: close + 1, name, namespace, start };
};

const scanRefs = (text: string): VariableRef[] => {
  const refs: VariableRef[] = [];
  let at = text.indexOf("${");
  while (at !== -1) {
    const ref = refAt(text, at);
    if (ref) {
      refs.push(ref);
      at = text.indexOf("${", ref.end);
    } else {
      at = text.indexOf("${", at + 1);
    }
  }
  return refs;
};

/** True when the string contains at least one variable reference (RFC 5229 §3). */
export const hasVariableRef = (text: string): boolean =>
  scanRefs(text).length > 0;

/** The first namespaced reference in `text`, for the validator; no namespace is supported. */
export const firstNamespacedRef = (text: string): string | null => {
  const ref = scanRefs(text).find((r) => r.namespace.length > 0);
  return ref ? text.slice(ref.start, ref.end) : null;
};

/**
 * Expands variable references in one pass (RFC 5229 §3). Names are case-insensitive, numeric
 * names index the match variables (leading zeros ignored), unknown variables become "". The
 * result is capped at `maxLength`: appending stops once the cap is reached, so many references
 * to a long variable cost no more than the cap.
 */
export const interpolate = (
  text: string,
  variables: ReadonlyMap<string, string>,
  matches: readonly string[],
  maxLength: number
): string => {
  const refs = scanRefs(text);
  if (refs.length === 0) {
    return text;
  }
  let out = "";
  let last = 0;
  const append = (part: string): boolean => {
    out += part.slice(0, maxLength - out.length + 1);
    return out.length < maxLength;
  };
  for (const ref of refs) {
    if (!append(text.slice(last, ref.start))) {
      return truncate(out, maxLength);
    }
    if (ref.namespace.length === 0) {
      const value = NUMERIC.test(ref.name)
        ? (matches[Math.trunc(Number(ref.name))] ?? "")
        : (variables.get(ref.name.toLowerCase()) ?? "");
      if (!append(value)) {
        return truncate(out, maxLength);
      }
    }
    last = ref.end;
  }
  append(text.slice(last));
  return truncate(out, maxLength);
};
