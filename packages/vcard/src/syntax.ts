// vCard's content lines (RFC 6350 §3, RFC 2426 §2.4 for 3.0): parameters, escaping, folding, and
// the guards that keep a key read from a file away from a prototype.

export type Card = Record<string, unknown>;
export type Entry = Record<string, unknown>;
export type Param = readonly [string, string | readonly string[]];
export type VCardVersion = "3.0" | "4.0";

export interface Prop {
  group: string | undefined;
  /** Upper case. */
  name: string;
  /** By lower-case name, every value of every occurrence. */
  params: Map<string, string[]>;
  /** As written: still escaped. */
  value: string;
}

/** Keys that would reach Object.prototype or a constructor; a vCard naming one is refused. */
const UNSAFE = new Set(["__proto__", "constructor", "prototype"]);
/** RFC 9553 §1.4.1 Id. */
export const ID = /^[\w-]{1,255}$/u;
/** RFC 6350 §3.3 name, group and parameter name. */
export const NAME = /^[A-Za-z0-9-]+$/u;
/** RFC 6350 §3.2 and RFC 2426 §2.6: lines SHOULD NOT be longer than 75 octets. */
const FOLD_OCTETS = 75;

export class VCardError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "VCardError";
  }
}

export const isObject = (value: unknown): value is Entry =>
  typeof value === "object" && value !== null && !Array.isArray(value);

export const str = (value: unknown): value is string =>
  typeof value === "string";

/** Sets a key read from the file; one that would reach a prototype refuses the vCard. */
export const put = (target: Entry | unknown[], key: string, value: unknown) => {
  if (UNSAFE.has(key)) {
    throw new VCardError(`${JSON.stringify(key)} cannot be a key`);
  }
  (target as Entry)[key] = value;
};

/** A parsed JSON value's keys, checked as `put` checks them. */
export const checkKeys = (value: unknown): void => {
  if (Array.isArray(value)) {
    for (const entry of value) {
      checkKeys(entry);
    }
  } else if (isObject(value)) {
    for (const [key, entry] of Object.entries(value)) {
      put({}, key, entry);
      checkKeys(entry);
    }
  }
};

export const trueKeys = (value: unknown): string[] =>
  isObject(value)
    ? Object.keys(value).filter((key) => value[key] === true)
    : [];

/** Whether two JSON values are equal, member order aside. */
export const jsonEqual = (a: unknown, b: unknown): boolean => {
  if (a === b) {
    return true;
  }
  if (Array.isArray(a)) {
    return (
      Array.isArray(b) &&
      a.length === b.length &&
      a.every((value, index) => jsonEqual(value, b[index]))
    );
  }
  if (!(isObject(a) && isObject(b))) {
    return false;
  }
  const keys = Object.keys(a);
  return (
    keys.length === Object.keys(b).length &&
    keys.every((key) => Object.hasOwn(b, key) && jsonEqual(a[key], b[key]))
  );
};

// ---- Text, values and parameters (RFC 6350 §3.3, §3.4; RFC 6868) ----

export const escapeText = (value: string): string =>
  value.replaceAll(/[\\,;]/gu, "\\$&").replaceAll(/\r\n|\r|\n/gu, "\\n");

/** Every `\x` is `x`, but `\n` and `\N` are a line break. */
export const unescapeText = (value: string): string =>
  value.replaceAll(/\\(?<char>.)/gu, (_, char: string) =>
    char.toLowerCase() === "n" ? "\n" : char
  );

/** A value written as it is (a URI, a raw unknown value), without the line breaks a Card may hold. */
export const raw = (value: string): string =>
  value.replaceAll(/[\r\n]+/gu, " ");

/** Splits on `separator` where no backslash escapes it; the parts stay escaped. */
export const splitEscaped = (value: string, separator: string): string[] => {
  const parts = [""];
  for (let index = 0; index < value.length; index += 1) {
    const char = value[index] as string;
    if (char === "\\" && index + 1 < value.length) {
      parts[parts.length - 1] += char + (value[index + 1] as string);
      index += 1;
    } else if (char === separator) {
      parts.push("");
    } else {
      parts[parts.length - 1] += char;
    }
  }
  return parts;
};

/** A structured value's fields, each a list of unescaped values. */
export const fieldsOf = (value: string): string[][] =>
  splitEscaped(value, ";").map((field) =>
    splitEscaped(field, ",").map(unescapeText)
  );

export const structured = (fields: readonly (readonly string[])[]): string =>
  fields.map((field) => field.map(escapeText).join(",")).join(";");

/** Splits on `separator` outside double quotes. */
const splitUnquoted = (value: string, separator: string): string[] => {
  const parts = [""];
  let quoted = false;
  for (const char of value) {
    if (char === '"') {
      quoted = !quoted;
    }
    if (char === separator && !quoted) {
      parts.push("");
    } else {
      parts[parts.length - 1] += char;
    }
  }
  return parts;
};

/** A parameter value: quotes dropped and RFC 6868 `^n`, `^'` and `^^` decoded. */
const paramValueOf = (value: string): string =>
  value
    .replace(/^"(?<inner>.*)"$/u, "$<inner>")
    .replaceAll(/\^(?<char>[n'^])/gu, (_, char: string) => {
      if (char === "n") {
        return "\n";
      }
      return char === "'" ? '"' : "^";
    });

const paramValue = (value: string): string => {
  const encoded = value
    .replaceAll("^", "^^")
    .replaceAll(/\r\n|\r|\n/gu, "^n")
    .replaceAll('"', "^'");
  return /[:;,]/u.test(encoded) ? `"${encoded}"` : encoded;
};

/** The index of the colon that ends a content line's name and parameters, outside quotes; -1 for none. */
const colonOf = (line: string): number => {
  let quoted = false;
  for (let index = 0; index < line.length; index += 1) {
    if (line[index] === '"') {
      quoted = !quoted;
    } else if (line[index] === ":" && !quoted) {
      return index;
    }
  }
  return -1;
};

/** The parameters by lower-case name, or null when a name is not one. */
const parseParams = (
  rawParams: readonly string[]
): Map<string, string[]> | null => {
  const params = new Map<string, string[]>();
  for (const param of rawParams) {
    const equals = param.indexOf("=");
    // A bare parameter (vCard 2.1's `TEL;WORK:`) is a TYPE.
    const key = equals === -1 ? "type" : param.slice(0, equals).toLowerCase();
    if (!NAME.test(key)) {
      return null;
    }
    const values = splitUnquoted(param.slice(equals + 1), ",").map(
      paramValueOf
    );
    params.set(key, [...(params.get(key) ?? []), ...values]);
  }
  return params;
};

/** Whether a group, when there is one, is a valid name. */
export const validGroup = (group: string | undefined): boolean =>
  group === undefined || NAME.test(group);

/** One unfolded content line, or null when it is not one. */
export const parseLine = (line: string): Prop | null => {
  const colon = colonOf(line);
  if (colon === -1) {
    return null;
  }
  const [head = "", ...rawParams] = splitUnquoted(line.slice(0, colon), ";");
  const dot = head.lastIndexOf(".");
  const group = dot === -1 ? undefined : head.slice(0, dot);
  const name = head.slice(dot + 1).toUpperCase();
  const params = parseParams(rawParams);
  if (!(NAME.test(name) && validGroup(group) && params)) {
    return null;
  }
  return { group, name, params, value: line.slice(colon + 1) };
};

export const first = (prop: Prop, name: string): string | undefined =>
  prop.params.get(name)?.[0];

export const contentLine = (
  name: string,
  params: readonly Param[],
  value: string,
  group?: string
): string => {
  const rendered = params
    .map(
      ([key, values]) =>
        `;${key}=${(typeof values === "string" ? [values] : values).map(paramValue).join(",")}`
    )
    .join("");
  return `${group === undefined ? "" : `${group}.`}${name}${rendered}:${value}`;
};

const utf8Length = (char: string): number => {
  const code = char.codePointAt(0) ?? 0;
  if (code < 0x80) {
    return 1;
  }
  if (code < 0x8_00) {
    return 2;
  }
  return code < 0x1_00_00 ? 3 : 4;
};

/** A content line folded at 75 octets, never inside a UTF-8 sequence, with CRLF line breaks. */
export const fold = (line: string): string => {
  const out: string[] = [];
  let current = "";
  let size = 0;
  for (const char of line) {
    const length = utf8Length(char);
    if (size + length > FOLD_OCTETS) {
      out.push(current);
      current = " ";
      size = 1;
    }
    current += char;
    size += length;
  }
  out.push(current);
  return `${out.join("\r\n")}\r\n`;
};

export const unfold = (text: string): string[] => {
  const out: string[] = [];
  for (const line of text.split(/\r\n|\n|\r/u)) {
    if ((line.startsWith(" ") || line.startsWith("\t")) && out.length > 0) {
      out[out.length - 1] += line.slice(1);
    } else if (line !== "") {
      out.push(line);
    }
  }
  return out;
};
