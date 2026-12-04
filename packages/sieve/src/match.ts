// Comparators (RFC 4790, RFC 5228 §2.7.3), match types (RFC 5228 §2.7.1, RFC 5231) and the
// :matches wildcard engine with RFC 5229 §3.2 captures. All work is charged to a step meter.

import type { ComparatorName, Match, Relation } from "./compiled";
import { asciiLower } from "./text";

/** Charges evaluation steps; throws when the budget runs out (the interpreter catches it). */
export interface Meter {
  charge: (steps: number) => void;
}

/** One step per this many characters scanned by a single match attempt. */
const CHARS_PER_STEP = 4096;

export const scanCost = (length: number): number =>
  Math.floor(length / CHARS_PER_STEP);

const numericKey = (text: string): string | null => {
  const digits = /^[0-9]+/u.exec(text)?.[0];
  if (digits === undefined) {
    return null;
  }
  return digits.replace(/^0+(?=.)/u, "");
};

/** RFC 4790 §9.1 i;ascii-numeric ordering: a string without leading digits is positive infinity. */
const compareNumeric = (a: string, b: string): number => {
  const x = numericKey(a);
  const y = numericKey(b);
  if (x === null || y === null) {
    if (x === y) {
      return 0;
    }
    return x === null ? 1 : -1;
  }
  if (x.length !== y.length) {
    return x.length < y.length ? -1 : 1;
  }
  if (x === y) {
    return 0;
  }
  return x < y ? -1 : 1;
};

const fold = (comparator: ComparatorName, text: string): string =>
  comparator === "i;ascii-casemap" ? asciiLower(text) : text;

const compareFolded = (a: string, b: string): number => {
  if (a === b) {
    return 0;
  }
  return a < b ? -1 : 1;
};

const compareOrdered = (
  comparator: ComparatorName,
  a: string,
  b: string
): number => {
  if (comparator === "i;ascii-numeric") {
    return compareNumeric(a, b);
  }
  const x = fold(comparator, a);
  const y = fold(comparator, b);
  return compareFolded(x, y);
};

const holds = (relation: Relation, order: number): boolean => {
  switch (relation) {
    case "gt": {
      return order > 0;
    }
    case "ge": {
      return order >= 0;
    }
    case "lt": {
      return order < 0;
    }
    case "le": {
      return order <= 0;
    }
    case "eq": {
      return order === 0;
    }
    default: {
      return order !== 0;
    }
  }
};

type Token =
  | { kind: "literal"; text: string }
  | { kind: "one" }
  | { kind: "any" };

interface WildcardPattern {
  tokens: Token[];
  captureOf: number[];
  wildcards: number;
}

/** Splits a :matches pattern; "\" escapes the next character. Consecutive literals are joined. */
const compilePattern = (pattern: string): Token[] => {
  const tokens: Token[] = [];
  let literal = "";
  const flush = (): void => {
    if (literal !== "") {
      tokens.push({ kind: "literal", text: literal });
      literal = "";
    }
  };
  for (let i = 0; i < pattern.length; i += 1) {
    const char = pattern[i] ?? "";
    if (char === "\\" && i + 1 < pattern.length) {
      literal += pattern[i + 1] ?? "";
      i += 1;
    } else if (char === "*") {
      flush();
      tokens.push({ kind: "any" });
    } else if (char === "?") {
      flush();
      tokens.push({ kind: "one" });
    } else {
      literal += char;
    }
  }
  flush();
  return tokens;
};

const preparePattern = (pattern: string): WildcardPattern => {
  const tokens = compilePattern(pattern);
  const captureOf: number[] = [];
  let wildcards = 0;
  for (const token of tokens) {
    if (token.kind === "literal") {
      captureOf.push(-1);
    } else {
      wildcards += 1;
      captureOf.push(wildcards);
    }
  }
  return { captureOf, tokens, wildcards };
};

const charLength = (text: string, at: number): number => {
  const code = text.codePointAt(at);
  return code !== undefined && code > 0xff_ff ? 2 : 1;
};

/** State of one wildcard match: the pattern, the folded subject, captures and the last "*". */
interface Search {
  tokens: Token[];
  captureOf: number[];
  value: string;
  subject: string;
  captures: string[];
  token: number;
  at: number;
  scanned: number;
  /** Token index of the most recent "*", or -1; it is the only choice point. */
  star: number;
  starStart: number;
  starEnd: number;
}

/** Consumes one token at the current position; false when it cannot match there. */
const step = (search: Search): boolean => {
  const token = search.tokens[search.token];
  const capture = search.captureOf[search.token] ?? 0;
  if (!token) {
    return false;
  }
  if (token.kind === "literal") {
    search.scanned += token.text.length;
    if (!search.subject.startsWith(token.text, search.at)) {
      return false;
    }
    search.at += token.text.length;
  } else if (token.kind === "one") {
    if (search.at >= search.subject.length) {
      return false;
    }
    const length = charLength(search.value, search.at);
    search.captures[capture] = search.value.slice(
      search.at,
      search.at + length
    );
    search.at += length;
  } else {
    // A new "*" fixes every earlier one: only the most recent star is ever extended.
    search.star = search.token;
    search.starStart = search.at;
    search.starEnd = search.at;
    search.captures[capture] = "";
  }
  search.token += 1;
  return true;
};

/** Grows the most recent "*" by the smallest useful amount; false when it cannot grow. */
const extendStar = (search: Search): boolean => {
  if (search.star === -1) {
    return false;
  }
  const { subject } = search;
  const next = search.tokens[search.star + 1];
  let end: number;
  if (next === undefined) {
    // A trailing "*" absorbs the rest at once.
    end = search.starEnd < subject.length ? subject.length : subject.length + 1;
  } else {
    end =
      search.starEnd +
      (search.starEnd < subject.length
        ? charLength(search.value, search.starEnd)
        : 1);
    if (next.kind === "literal") {
      const found = subject.indexOf(next.text, end);
      search.scanned +=
        (found === -1 ? subject.length : found) - search.starEnd;
      end = found === -1 ? subject.length + 1 : found;
    }
  }
  if (end > subject.length) {
    return false;
  }
  search.starEnd = end;
  search.captures[search.captureOf[search.star] ?? 0] = search.value.slice(
    search.starStart,
    end
  );
  search.token = search.star + 1;
  search.at = end;
  return true;
};

/**
 * Wildcard match with shortest-first captures (RFC 5229 §3.2), using the two-pointer glob
 * algorithm: only the most recent "*" is a choice point, so the work is linear in the value
 * for each pattern segment instead of exponential. Returns the captures (index 0 is the whole
 * value) or null.
 */
const wildcardMatch = (
  value: string,
  pattern: WildcardPattern,
  meter: Meter,
  subject: string
): string[] | null => {
  const { captureOf, tokens, wildcards } = pattern;
  const search: Search = {
    at: 0,
    captureOf,
    captures: Array.from({ length: wildcards + 1 }, () => ""),
    scanned: 0,
    star: -1,
    starEnd: 0,
    starStart: 0,
    subject,
    token: 0,
    tokens,
    value,
  };
  meter.charge(1);
  for (;;) {
    while (search.token < tokens.length && step(search)) {
      // consume
    }
    if (search.token === tokens.length && search.at === subject.length) {
      search.captures[0] = value;
      meter.charge(scanCost(search.scanned));
      return search.captures;
    }
    meter.charge(1);
    if (!extendStar(search)) {
      meter.charge(scanCost(search.scanned));
      return null;
    }
    if (search.scanned > CHARS_PER_STEP) {
      meter.charge(scanCost(search.scanned));
      search.scanned %= CHARS_PER_STEP;
    }
  }
};

/** The outcome of comparing values to keys: whether it matched and, for :matches, the captures. */
export interface MatchOutcome {
  matched: boolean;
  captures: string[] | null;
}

const NO_MATCH: MatchOutcome = { captures: null, matched: false };
const MATCHED: MatchOutcome = { captures: null, matched: true };

/** A key as `attempt` uses it; a :matches key's pattern is compiled at its first attempt. */
interface PreparedKey {
  raw: string;
  folded: string;
  wildcard?: WildcardPattern;
}

/** `compareOrdered` of a value, given folded, and a prepared key. */
const orderOf = (
  comparator: ComparatorName,
  value: string,
  folded: string,
  key: PreparedKey
): number =>
  comparator === "i;ascii-numeric"
    ? compareNumeric(value, key.raw)
    : compareFolded(folded, key.folded);

const attempt = (
  match: Match,
  value: string,
  folded: string,
  key: PreparedKey,
  meter: Meter
): MatchOutcome => {
  const { comparator, matchType } = match;
  switch (matchType.type) {
    case "is": {
      return orderOf(comparator, value, folded, key) === 0 ? MATCHED : NO_MATCH;
    }
    case "contains": {
      return folded.includes(key.folded) ? MATCHED : NO_MATCH;
    }
    case "matches": {
      key.wildcard ??= preparePattern(key.folded);
      const captures = wildcardMatch(value, key.wildcard, meter, folded);
      return captures ? { captures, matched: true } : NO_MATCH;
    }
    case "value": {
      return holds(matchType.relation, orderOf(comparator, value, folded, key))
        ? MATCHED
        : NO_MATCH;
    }
    default: {
      return NO_MATCH;
    }
  }
};

/**
 * Applies a match to a list of values and keys: true when any value matches any key, or for
 * :count when the number of values relates to any key. Each key attempt costs a step; scanning
 * a value costs one step per 4 KiB, charged once per value however many keys it is tried with.
 */
export const evaluateMatch = (
  match: Match,
  values: readonly string[],
  keys: readonly string[],
  meter: Meter
): MatchOutcome => {
  const { comparator, matchType } = match;
  if (matchType.type === "count") {
    const count = String(values.length);
    for (const key of keys) {
      meter.charge(1);
      if (holds(matchType.relation, compareOrdered(comparator, count, key))) {
        return MATCHED;
      }
    }
    return NO_MATCH;
  }
  // Prepare a key only when short-circuit evaluation first reaches it, then reuse it for every
  // later value. A long wildcard or case-insensitive key can otherwise be walked and allocated
  // once per header field.
  const prepared: (PreparedKey | undefined)[] = Array.from({
    length: keys.length,
  });
  for (const value of values) {
    meter.charge(scanCost(value.length));
    const folded = fold(comparator, value);
    for (let index = 0; index < keys.length; index += 1) {
      meter.charge(1);
      let key = prepared[index];
      if (key === undefined) {
        const raw = keys[index] as string;
        key = { folded: fold(comparator, raw), raw };
        prepared[index] = key;
      }
      const outcome = attempt(match, value, folded, key, meter);
      if (outcome.matched) {
        return outcome;
      }
    }
  }
  return NO_MATCH;
};
