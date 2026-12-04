// Email/query filters and sorts (RFC 8621 §4.4): validated, then mapped onto the store's
// protocol-neutral search model, which compiles them to SQL.
import { decodeText, headerValue } from "@cubby/mime";
import { Result } from "@cubby/result";
import {
  EMAIL_SORTS,
  SEARCH_KEYS,
  SEARCH_NAME_CHARS,
  SEARCH_PAGES,
  SEARCH_TEXT_TOKENS,
  SEARCH_VALUE_CHARS,
  searchTokens,
} from "@cubby/store";
import type {
  EmailSearchCondition,
  EmailSearchFilter,
  EmailSort,
  HeaderMatcher,
} from "@cubby/store";

import { jmapError } from "../core/errors";
import type { JmapError } from "../core/errors";
import { isObject } from "../core/patch";
import type { MethodContext } from "../core/types";
import { COLLATIONS, isAsciiCasemap } from "./collation";
import { numericId, resolveId } from "./common";

/** The store's condition, with Mailbox Ids and UTCDates as RFC 8621 writes them. */
export interface EmailCondition extends Omit<
  EmailSearchCondition,
  "inMailbox" | "inMailboxOtherThan" | "before" | "after" | "inAnyMailbox"
> {
  inMailbox?: string;
  inMailboxOtherThan?: string[];
  before?: string;
  after?: string;
}
export interface EmailFilterOperator {
  operator: "AND" | "OR" | "NOT";
  conditions: EmailFilter[];
}
export type EmailFilter = EmailCondition | EmailFilterOperator;

type Kind =
  | "id"
  | "ids"
  | "date"
  | "uint"
  | "keyword"
  | "bool"
  | "text"
  | "header";
const CONDITION_KINDS: Record<keyof EmailCondition, Kind> = {
  after: "date",
  allInThreadHaveKeyword: "keyword",
  bcc: "text",
  before: "date",
  body: "text",
  cc: "text",
  from: "text",
  hasAttachment: "bool",
  hasKeyword: "keyword",
  header: "header",
  inMailbox: "id",
  inMailboxOtherThan: "ids",
  maxSize: "uint",
  minSize: "uint",
  noneInThreadHaveKeyword: "keyword",
  notKeyword: "keyword",
  someInThreadHaveKeyword: "keyword",
  subject: "text",
  text: "text",
  to: "text",
};
const UTC_DATE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/u;

/**
 * A UTCDate (RFC 8620 §1.4) naming a real instant: `2026-13-01T00:00:00Z` and `2026-02-30T00:00:00Z`
 * match the pattern but are not dates. An unreadable date would bind as NULL in SQL.
 */
export const isUtcDate = (value: string): boolean => {
  const ms = Date.parse(value);
  return (
    UTC_DATE.test(value) &&
    !Number.isNaN(ms) &&
    new Date(ms).toISOString().slice(0, 19) === value.slice(0, 19)
  );
};

const invalid = (description: string) =>
  Result.err(jmapError("invalidArguments", description));

const validValue = (kind: Kind, value: unknown): boolean => {
  switch (kind) {
    case "id":
    case "keyword":
    case "text": {
      return typeof value === "string";
    }
    case "ids": {
      return Array.isArray(value) && value.every((v) => typeof v === "string");
    }
    case "date": {
      return typeof value === "string" && isUtcDate(value);
    }
    case "uint": {
      return Number.isSafeInteger(value) && (value as number) >= 0;
    }
    case "bool": {
      return typeof value === "boolean";
    }
    case "header": {
      return (
        Array.isArray(value) &&
        value.length >= 1 &&
        value.length <= 2 &&
        value.every((v) => typeof v === "string")
      );
    }
    default: {
      return false;
    }
  }
};

/** What a filter's walk has left: index tokens, and conditions with operators (`SEARCH_KEYS`). */
interface Left {
  left: number;
  keys: number;
}

const unsupported = (description: string) =>
  Result.err(jmapError("unsupportedFilter", description));

/** A header condition longer than the server matches every row against (`SEARCH_NAME_CHARS`). */
const headerTooLong = (key: string, v: unknown): boolean => {
  const [name = "", value = ""] = key === "header" ? (v as string[]) : [];
  return name.length > SEARCH_NAME_CHARS || value.length > SEARCH_VALUE_CHARS;
};

/**
 * A FilterCondition, checked; its text conditions' tokens are taken from those `tokens` has left,
 * and each of its properties from its keys.
 */
const parseCondition = (
  value: Record<string, unknown>,
  tokens: Left
): Result<EmailFilter, JmapError> => {
  for (const [key, v] of Object.entries(value)) {
    const kind = (CONDITION_KINDS as Record<string, Kind | undefined>)[key];
    if (kind === undefined) {
      return Result.err(
        jmapError("unsupportedFilter", `unknown filter property ${key}`)
      );
    }
    if (!validValue(kind, v)) {
      return invalid(`invalid value for filter property ${key}`);
    }
    tokens.keys -= 1;
    if (headerTooLong(key, v)) {
      return unsupported(
        `a header name is longer than ${SEARCH_NAME_CHARS} characters, or its value than ${SEARCH_VALUE_CHARS}`
      );
    }
    if (kind === "text") {
      tokens.left -= searchTokens(v as string);
    }
  }
  if (tokens.left < 0) {
    return unsupported(
      `the text conditions hold more than ${SEARCH_TEXT_TOKENS} words; search for fewer`
    );
  }
  if (tokens.keys < 0) {
    return unsupported(
      `the filter holds more than ${SEARCH_KEYS} conditions and operators`
    );
  }
  return Result.ok(value as EmailCondition);
};

/**
 * Validates a FilterOperator or FilterCondition tree. Unknown properties are `unsupportedFilter`,
 * as is a tree whose text conditions hold more than SEARCH_TEXT_TOKENS index tokens in all, each
 * of which the index looks up, one of more than SEARCH_KEYS condition properties and operators, each
 * tested for every row read, or a header condition past SEARCH_NAME_CHARS or SEARCH_VALUE_CHARS
 * (ADR 0048). `tokens` is the walk's own: what its conditions have left.
 */
export const parseFilter = (
  value: unknown,
  tokens?: Left
): Result<EmailFilter, JmapError> => {
  if (!isObject(value)) {
    return invalid("a filter must be an object");
  }
  const left = tokens ?? { keys: SEARCH_KEYS, left: SEARCH_TEXT_TOKENS };
  if (!("operator" in value)) {
    return parseCondition(value, left);
  }
  left.keys -= 1;
  if (left.keys < 0) {
    return unsupported(
      `the filter holds more than ${SEARCH_KEYS} conditions and operators`
    );
  }
  const { operator, conditions } = value;
  if (operator !== "AND" && operator !== "OR" && operator !== "NOT") {
    return invalid(`unknown filter operator ${String(operator)}`);
  }
  if (!Array.isArray(conditions) || Object.keys(value).length !== 2) {
    return invalid("a FilterOperator has exactly operator and conditions");
  }
  const parsed: EmailFilter[] = [];
  for (const c of conditions) {
    const inner = parseFilter(c, left);
    if (inner.isErr()) {
      return inner;
    }
    parsed.push(inner.value);
  }
  return Result.ok({ conditions: parsed, operator });
};

/**
 * A search whose full-text conditions would read more of the index than the request has left of
 * `SEARCH_PAGES`, all its calls together.
 */
export const tooBroad = (): JmapError =>
  jmapError(
    "unsupportedFilter",
    `the text conditions would read more than the ${SEARCH_PAGES} pages of the full-text index one request may; search for fewer or rarer words, or split the request`
  );

/** A header scan that spent what the request had left of the same budget (ADR 0048). */
export const scanTooBroad = (): JmapError =>
  jmapError(
    "unsupportedFilter",
    "the header conditions would scan more Emails than one request may; add a narrower condition such as inMailbox, use fewer header conditions, or split the request"
  );

/** Thread-keyword conditions make a result depend on sibling Emails. */
export const hasThreadCondition = (filter: EmailFilter): boolean =>
  "operator" in filter
    ? filter.conditions.some(hasThreadCondition)
    : filter.allInThreadHaveKeyword !== undefined ||
      filter.someInThreadHaveKeyword !== undefined ||
      filter.noneInThreadHaveKeyword !== undefined;

const mailboxParam = (
  ctx: Pick<MethodContext, "createdIds">,
  id: string
): number => numericId(resolveId(ctx, id) ?? "") ?? 0;

/**
 * The store's form of a validated filter: Mailbox ids resolved (`#creationId` included; an unknown
 * one matches nothing) and UTCDates read as epoch ms. Properties keep their order, which is the
 * order the store binds their values in.
 */
export const toSearchFilter = (
  ctx: Pick<MethodContext, "createdIds">,
  filter: EmailFilter
): EmailSearchFilter => {
  if ("operator" in filter) {
    return {
      conditions: filter.conditions.map((c) => toSearchFilter(ctx, c)),
      operator: filter.operator,
    };
  }
  return Object.fromEntries(
    Object.entries(filter).map(([key, value]) => {
      switch (key) {
        case "inMailbox": {
          return [key, mailboxParam(ctx, value as string)];
        }
        case "inMailboxOtherThan": {
          return [key, (value as string[]).map((id) => mailboxParam(ctx, id))];
        }
        case "before":
        case "after": {
          return [key, Date.parse(value as string)];
        }
        default: {
          return [key, value];
        }
      }
    })
  );
};

/**
 * A header condition over one Email's header block: the field exists, and contains the value, which
 * the store gives lowercased (`splitForScan`), once per query rather than once per row.
 */
export const matchHeader: HeaderMatcher = (headerBlock, name, needle) => {
  const values = headerValue(headerBlock, name, { all: true });
  if (needle === undefined) {
    return values.length > 0;
  }
  return values.some((v) => decodeText(v).toLowerCase().includes(needle));
};

// ---------------------------------------------------------------- sorting

export interface Comparator {
  property: string;
  isAscending?: boolean | undefined;
  collation?: string | undefined;
  keyword?: string | undefined;
}

export const hasThreadSort = (sort: readonly Comparator[]): boolean =>
  sort.some(
    (c) =>
      c.property === "allInThreadHaveKeyword" ||
      c.property === "someInThreadHaveKeyword"
  );

const isSortProperty = (property: string): property is EmailSort["property"] =>
  Object.hasOwn(EMAIL_SORTS, property);

/** The store's sort for a list of Comparators; none is receivedAt descending. */
export const toSearchSort = (
  sort: readonly Comparator[] | null | undefined
): Result<EmailSort[], JmapError> => {
  const list =
    sort && sort.length > 0
      ? sort
      : [{ isAscending: false, property: "receivedAt" }];
  const out: EmailSort[] = [];
  for (const c of list) {
    if (c.collation !== undefined && !COLLATIONS.has(c.collation)) {
      return Result.err(
        jmapError("unsupportedSort", `unsupported collation ${c.collation}`)
      );
    }
    if (!isSortProperty(c.property)) {
      return Result.err(
        jmapError("unsupportedSort", `cannot sort by ${c.property}`)
      );
    }
    if (EMAIL_SORTS[c.property] === "keyword" && c.keyword === undefined) {
      return invalid(`sorting by ${c.property} needs a keyword`);
    }
    out.push({
      ascending: c.isAscending !== false,
      asciiCasemap: isAsciiCasemap(c.collation),
      keyword: c.keyword,
      property: c.property,
    });
  }
  return Result.ok(out);
};
