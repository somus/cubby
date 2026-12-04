// ESMTP parameters on MAIL and RCPT (RFC 5321 §4.1.2), with the DSN parameters of RFC 3461,
// SIZE (RFC 1870), BODY (RFC 6152) and AUTH (RFC 4954 §5). Values arrive xtext-decoded, as
// JMAP's Envelope keeps them. Any other keyword is refused, so a client never believes an
// extension we do not offer took effect.

export type Notify = "SUCCESS" | "FAILURE" | "DELAY";

export interface MailParameters {
  /** SIZE: the client's estimate of the message in bytes. */
  size: number | null;
  body: "7BIT" | "8BITMIME" | null;
  ret: "FULL" | "HDRS" | null;
  envid: string | null;
  /** AUTH=: the mailbox the client says authorised the message, `<>` when none. */
  auth: string | null;
}

export interface RcptParameters {
  notify: "NEVER" | readonly Notify[] | null;
  orcpt: { type: string; address: string } | null;
}

/** Why parameters failed: `syntax` is 501 5.5.4, `unknown` is 555 5.5.4 (RFC 5321 §4.1.1.11). */
export type ParameterError = "syntax" | "unknown";

const KEYWORD = /^[A-Za-z0-9][A-Za-z0-9-]*$/u;
/** `esmtp-value`: CHAR but SP, `=` and controls. */
const VALUE = /^[!-<>-~]+$/u;
/** `xtext`: `!` to `~`, with `+` only before two uppercase hex digits and no `=`. */
const XTEXT = /^(?:[!-*,-<>-~]|\+[0-9A-F]{2})*$/u;
const HEXCHAR = /\+(?<hex>[0-9A-F]{2})/gu;
/** Decoded values carry printable ASCII only, so none can break a header line it is copied into. */
const PRINTABLE = /^[ -~]*$/u;
const ADDR_TYPE = /^[A-Za-z0-9!#$%&'*+/=?^_`{|}~-]+$/u;
const DIGITS = /^\d{1,20}$/u;

/** RFC 3461 §4.4 and §4.2: the encoded lengths a conforming server must accept, and no more. */
const ENVID_MAX = 100;
const ORCPT_MAX = 500;

/** An xtext value decoded; null when it is not xtext or decodes to anything but printable ASCII. */
const decodeXtext = (value: string): string | null => {
  if (!XTEXT.test(value)) {
    return null;
  }
  const text = value.replaceAll(HEXCHAR, (_match, hex: string) =>
    String.fromCodePoint(Number.parseInt(hex, 16))
  );
  return PRINTABLE.test(text) ? text : null;
};

/** `keyword[=value]` words; null when one breaks the grammar or a keyword repeats. */
const split = (words: readonly string[]): Map<string, string | null> | null => {
  const out = new Map<string, string | null>();
  for (const word of words) {
    const eq = word.indexOf("=");
    const keyword = (eq === -1 ? word : word.slice(0, eq)).toUpperCase();
    const value = eq === -1 ? null : word.slice(eq + 1);
    if (
      !KEYWORD.test(keyword) ||
      (value !== null && !VALUE.test(value)) ||
      out.has(keyword)
    ) {
      return null;
    }
    out.set(keyword, value);
  }
  return out;
};

const oneOf = <T extends string>(
  value: string | null,
  allowed: readonly T[]
): T | null => {
  const upper = value?.toUpperCase();
  return allowed.find((a) => a === upper) ?? null;
};

const NOTIFY: readonly Notify[] = ["SUCCESS", "FAILURE", "DELAY"];

/** NOTIFY's value: NEVER alone, or SUCCESS, FAILURE and DELAY each at most once. */
const notifyValue = (value: string | null): RcptParameters["notify"] => {
  const items = value?.toUpperCase().split(",") ?? [];
  if (items.length === 1 && items[0] === "NEVER") {
    return "NEVER";
  }
  const out: Notify[] = [];
  for (const item of items) {
    const notify = oneOf(item, NOTIFY);
    if (!notify || out.includes(notify)) {
      return null;
    }
    out.push(notify);
  }
  return out.length > 0 ? out : null;
};

/** ORCPT's value: `addr-type ";" xtext`. */
const orcptValue = (value: string | null): RcptParameters["orcpt"] => {
  const semi = value?.indexOf(";") ?? -1;
  if (value === null || semi === -1 || value.length > ORCPT_MAX) {
    return null;
  }
  const type = value.slice(0, semi);
  const address = decodeXtext(value.slice(semi + 1));
  return ADDR_TYPE.test(type) && address ? { address, type } : null;
};

/** One reader per parameter, keyed by its lowercase keyword; null for an invalid value. */
type Readers<T> = { readonly [K in keyof T]: (value: string | null) => T[K] };

const MAIL: Readers<MailParameters> = {
  auth: (value) => (value === null ? null : decodeXtext(value)),
  body: (value) => oneOf(value, ["7BIT", "8BITMIME"] as const),
  envid: (value) =>
    value !== null && value.length <= ENVID_MAX ? decodeXtext(value) : null,
  ret: (value) => oneOf(value, ["FULL", "HDRS"] as const),
  size: (value) =>
    value !== null && DIGITS.test(value) ? Number(value) : null,
};

const RCPT: Readers<RcptParameters> = {
  notify: notifyValue,
  orcpt: orcptValue,
};

/** Reads one parameter into `out`; false when its value is invalid. */
const take = <T, K extends keyof T>(
  out: T,
  readers: Readers<T>,
  key: K,
  value: string | null
): boolean => {
  const parsed = readers[key](value);
  out[key] = parsed;
  return parsed !== null;
};

const parameters = <T extends object>(
  words: readonly string[],
  readers: Readers<T>,
  empty: T
): T | ParameterError => {
  const pairs = split(words);
  if (!pairs) {
    return "syntax";
  }
  const out = { ...empty };
  for (const [keyword, value] of pairs) {
    const key = keyword.toLowerCase();
    if (!Object.hasOwn(readers, key)) {
      return "unknown";
    }
    if (!take(out, readers, key as keyof T, value)) {
      return "syntax";
    }
  }
  return out;
};

/** MAIL's parameters. */
export const mailParameters = (
  words: readonly string[]
): MailParameters | ParameterError =>
  parameters(words, MAIL, {
    auth: null,
    body: null,
    envid: null,
    ret: null,
    size: null,
  });

/** RCPT's parameters. */
export const rcptParameters = (
  words: readonly string[]
): RcptParameters | ParameterError =>
  parameters(words, RCPT, { notify: null, orcpt: null });
