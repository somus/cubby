// JSPROP (draft-ietf-calext-jscalendar-icalendar §4.2.5): a JSCalendar value at a JSON pointer,
// carried in iCalendar. The CalDAV writer reads its own lines back and writes what the read-back
// lacks or holds otherwise as JSPROP, so reading the resource gives the stored event again.
//
// The draft lets a JSPROP only add a property the mapping did not make. Two Cubby parameters go
// further, and only over what the writer itself made: `X-CUBBY-WAS` names a fingerprint of the
// value the mapping makes at the pointer, and the JSPROP replaces that value, or with
// `X-CUBBY-ABSENT=TRUE` removes it, only while it is still the same. A client that edits the
// property the value came from changes the fingerprint, so its edit wins over the JSPROP.
import { PROTOTYPE_NAMES } from "@cubby/model";

import { unescapeText } from "./ical";
import type { ICalProperty } from "./ical";
import { escapeText } from "./ical-write";
import { canonical, isObject } from "./json-checks";
import { pointerTokens } from "./patch";

/** Why a JSPROP cannot apply: it is malformed or names a prototype. */
export class JspropError extends Error {
  constructor(reason: string) {
    super(reason);
    this.name = "JspropError";
  }
}

/** A prime below 2^48: a hash times 31 plus a code point stays an exact double. */
const MODULUS = 281_474_976_710_597;

/**
 * A polynomial hash of a value's canonical JSON, in base 36. It tells a value the writer made from
 * a client's edit of it; nothing rests on its being hard to forge, as a client only edits its own.
 */
const fingerprint = (value: unknown): string => {
  let hash = 0;
  for (const char of canonical(value)) {
    hash = (hash * 31 + (char.codePointAt(0) ?? 0)) % MODULUS;
  }
  return hash.toString(36);
};

/** A JSPROP's pointer tokens and JSON value, or the JspropError that refuses it. */
const readJsprop = (
  property: ICalProperty
): { tokens: string[]; value: unknown } => {
  const pointer = property.params.JSPTR?.[0] ?? "";
  if (pointer === "" || pointer.startsWith("/")) {
    throw new JspropError("a JSPROP needs a JSPTR");
  }
  const tokens = pointerTokens(pointer);
  if (tokens.some((token) => PROTOTYPE_NAMES.has(token))) {
    throw new JspropError(`JSPROP ${pointer} names a prototype`);
  }
  try {
    return { tokens, value: JSON.parse(unescapeText(property.value)) };
  } catch {
    throw new JspropError(`JSPROP ${pointer} is not JSON`);
  }
};

/** The object `tokens` name from `target`, own members only, or undefined. */
const objectAt = (
  target: Record<string, unknown>,
  tokens: readonly string[]
): Record<string, unknown> | undefined => {
  let at: unknown = target;
  for (const token of tokens) {
    at = isObject(at) && Object.hasOwn(at, token) ? at[token] : undefined;
  }
  return isObject(at) ? at : undefined;
};

/**
 * Applies one JSPROP to `target`, a pointer from it: a value where the pointer names nothing, or
 * with `X-CUBBY-WAS` a replacement or removal of the value it fingerprints. Any other JSPROP, and
 * one whose parent is gone, is ignored as the draft says.
 */
export const applyJsprop = (
  target: Record<string, unknown>,
  property: ICalProperty
): void => {
  const { tokens, value } = readJsprop(property);
  const last = tokens.pop() ?? "";
  const parent = objectAt(target, tokens);
  const was = property.params["X-CUBBY-WAS"]?.[0];
  if (
    parent === undefined ||
    Object.hasOwn(parent, last) !== (was !== undefined)
  ) {
    return;
  }
  // A guarded JSPROP gives way when the client changed what the writer made.
  if (was !== undefined && fingerprint(parent[last]) !== was) {
    return;
  }
  if (property.params["X-CUBBY-ABSENT"]?.[0]?.toUpperCase() === "TRUE") {
    Reflect.deleteProperty(parent, last);
  } else {
    parent[last] = value;
  }
};

/** Whether two JSON values are equal, object keys in any order. */
const jsonEqual = (a: unknown, b: unknown): boolean => {
  if (a === b) {
    return true;
  }
  if (Array.isArray(a) && Array.isArray(b)) {
    return a.length === b.length && a.every((v, i) => jsonEqual(v, b[i]));
  }
  if (isObject(a) && isObject(b)) {
    const keys = Object.keys(a);
    return (
      keys.length === Object.keys(b).length &&
      keys.every((key) => Object.hasOwn(b, key) && jsonEqual(a[key], b[key]))
    );
  }
  return false;
};

/** A JSPTR is a quoted parameter value: no DQUOTE and no control character (RFC 5545 §3.1). */
// oxlint-disable-next-line no-control-regex -- control characters are what it finds
const UNPOINTABLE = /["\u0000-\u001F\u007F]/u;

const pointable = (value: Record<string, unknown>): boolean =>
  !Object.keys(value).some((key) => UNPOINTABLE.test(key));

const pointerOf = (path: readonly string[]): string =>
  path
    .map((token) => token.replaceAll("~", "~0").replaceAll("/", "~1"))
    .join("/");

const jspropLine = (
  path: readonly string[],
  value: unknown,
  over: unknown
): string => {
  const params = [`JSPTR="${pointerOf(path)}"`];
  if (over !== undefined) {
    params.push(`X-CUBBY-WAS=${fingerprint(over)}`);
  }
  if (value === undefined) {
    params.push("X-CUBBY-ABSENT=TRUE");
  }
  // A removal carries `true`: the draft has no null value (§4.2.5).
  // JSON leaves DEL raw, which TEXT may not hold (RFC 5545 §3.3.11): escape it in the JSON.
  const json =
    value === undefined
      ? "true"
      : JSON.stringify(value).replaceAll("\u007F", "\\u007f");
  return `JSPROP;${params.join(";")}:${escapeText(json)}`;
};

/** Whether the walk goes into two values: both objects whose keys a JSPTR can name. */
const descends = (
  original: unknown,
  back: unknown
): original is Record<string, unknown> =>
  isObject(original) &&
  isObject(back) &&
  pointable(original) &&
  pointable(back);

const walk = (
  path: string[],
  original: unknown,
  back: unknown,
  out: string[]
): void => {
  if (jsonEqual(original, back)) {
    return;
  }
  if (descends(original, back) && isObject(back)) {
    const keys = new Set([...Object.keys(original), ...Object.keys(back)]);
    for (const key of keys) {
      walk(
        [...path, key],
        Object.hasOwn(original, key) ? original[key] : undefined,
        Object.hasOwn(back, key) ? back[key] : undefined,
        out
      );
    }
  } else if (path.length > 0) {
    // The event itself is never replaced: its own keys are JSCalendar names a JSPTR can hold.
    out.push(jspropLine(path, original, back));
  }
};

/**
 * The JSPROP lines that turn `back`, what the written lines read back as, into `original`: as deep
 * as both are objects whose keys a JSPTR can name, a value where `back` lacks one, and a guarded
 * replacement or removal where it holds another or one too many.
 */
export const residueLines = (
  original: Record<string, unknown>,
  back: Record<string, unknown>
): string[] => {
  const out: string[] = [];
  walk([], original, back, out);
  return out;
};
