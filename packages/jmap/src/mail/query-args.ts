// What ContactCard/query and CalendarEvent/query share: their arguments, and a FilterOperator or
// FilterCondition read into the store's filter, each condition property by its own reader
// (RFC 8620 §5.5).
import { Result } from "@cubby/result";
import { z } from "zod";

import { jmapError } from "../core/errors";
import type { JmapError } from "../core/errors";
import { isObject } from "../core/patch";
import { Comparator } from "./collation";
import { Id } from "./common";
import { PagingArgs, QueryChangesArgs } from "./paging";

/** A FilterOperator over conditions of type `C`, or one condition. */
export type Filter<C> =
  | C
  | { operator: "AND" | "OR" | "NOT"; conditions: Filter<C>[] };

/** How one condition property is read: its value, or null with what it should have been. */
export interface FieldReader {
  read: (value: unknown) => string | number | null;
  expected: string;
}

export const STRING_FIELD: FieldReader = {
  expected: "a String",
  read: (value) => (typeof value === "string" ? value : null),
};

const invalid = (description: string) =>
  Result.err(jmapError("invalidArguments", description));

/** A FilterCondition: each property by its reader; one without a reader is unsupportedFilter. */
const conditionOf = <C>(
  raw: Record<string, unknown>,
  fields: ReadonlyMap<string, FieldReader>
): Result<C, JmapError> => {
  const out: Record<string, string | number> = {};
  for (const [key, value] of Object.entries(raw)) {
    const field = fields.get(key);
    if (!field) {
      return Result.err(
        jmapError("unsupportedFilter", `unknown filter property ${key}`)
      );
    }
    const read = field.read(value);
    if (read === null) {
      return invalid(`${key} must be ${field.expected}`);
    }
    out[key] = read;
  }
  return Result.ok(out as C);
};

const OPERATORS = new Set(["AND", "OR", "NOT"]);

/** A FilterOperator or FilterCondition as the store's filter. */
const filterOf = <C>(
  raw: unknown,
  fields: ReadonlyMap<string, FieldReader>
): Result<Filter<C>, JmapError> => {
  if (!isObject(raw)) {
    return invalid("a filter must be an object");
  }
  if (!("operator" in raw)) {
    return conditionOf<C>(raw, fields);
  }
  const { operator, conditions, ...rest } = raw;
  if (
    !OPERATORS.has(String(operator)) ||
    !Array.isArray(conditions) ||
    Object.keys(rest).length > 0
  ) {
    return invalid("malformed FilterOperator");
  }
  const parsed: Filter<C>[] = [];
  for (const condition of conditions) {
    const one = filterOf<C>(condition, fields);
    if (one.isErr()) {
      return one;
    }
    parsed.push(one.value);
  }
  return Result.ok({
    conditions: parsed,
    operator: operator as "AND" | "OR" | "NOT",
  });
};

/** The filter of a /query or /queryChanges, null when absent. */
export const optionalFilterOf = <C>(
  raw: unknown,
  fields: ReadonlyMap<string, FieldReader>
): Result<Filter<C> | null, JmapError> =>
  raw === undefined || raw === null
    ? Result.ok(null)
    : filterOf<C>(raw, fields);

const SHARED = {
  accountId: Id,
  filter: z.unknown().optional(),
  sort: z.array(Comparator).nullable().optional(),
};

/** A /query's and its /queryChanges' arguments, with a type's own. */
export const queryArgs = <T extends z.ZodRawShape>(own: T) => ({
  query: z.object({ ...SHARED, ...own, ...PagingArgs }),
  queryChanges: z.object({ ...SHARED, ...own, ...QueryChangesArgs }),
});
