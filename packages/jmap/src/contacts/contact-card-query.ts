// ContactCard/query and /queryChanges (RFC 9610 §3.3, §3.4) over the store's card query.
import { Result } from "@cubby/result";
import {
  CARD_FIELD_CONDITIONS,
  CARD_SORTS,
  cardQueryIds,
  cardQueryParams,
  readableBooks,
} from "@cubby/store";
import type { CardCondition, CardFilter, CardSort } from "@cubby/store";
import type { z } from "zod";

import { jmapError } from "../core/errors";
import type { JmapError } from "../core/errors";
import type { Args, MethodContext, MethodResult } from "../core/types";
import type { Comparator } from "../mail/collation";
import { isAsciiCasemap, COLLATIONS } from "../mail/collation";
import { parseArgs, stateOf } from "../mail/common";
import { pageStream, queryChangesAs } from "../mail/paging";
import { optionalFilterOf, queryArgs, STRING_FIELD } from "../mail/query-args";
import type { FieldReader } from "../mail/query-args";
import { contactsView } from "./sharing";

/** The books a sharee's queries stay within (ADR 0031); null for every other caller. */
const withinOf = (ctx: MethodContext): number[] | null =>
  ctx.shares !== undefined && ctx.sharesOnly === true
    ? [...readableBooks(ctx.shares).keys()]
    : null;

/** RFC 8620 §1.4 UTCDate, as milliseconds; null for one of the wrong form or naming no date. */
const dateOf = (value: unknown): number | null => {
  if (
    typeof value !== "string" ||
    !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/u.test(value)
  ) {
    return null;
  }
  const time = Date.parse(value);
  return Number.isNaN(time) ? null : time;
};

const UTC_DATE: FieldReader = { expected: "a UTCDate", read: dateOf };

/** Each FilterCondition property (RFC 9610 §3.3.1) and how its value is read. */
const FIELDS: ReadonlyMap<string, FieldReader> = new Map([
  ...[
    "inAddressBook",
    "uid",
    "hasMember",
    "kind",
    "text",
    ...CARD_FIELD_CONDITIONS,
  ].map((name): [string, FieldReader] => [name, STRING_FIELD]),
  ...["createdBefore", "createdAfter", "updatedBefore", "updatedAfter"].map(
    (name): [string, FieldReader] => [name, UTC_DATE]
  ),
]);
/** Durable Object SQLite binds at most 100 parameters, and the query binds a filter's twice. */
const MAX_PARAMS = 90;

/**
 * The sort as the store reads it. The name parts sort by their i;unicode-casemap keys, so
 * i;ascii-casemap is unsupportedSort there (docs/jmap-conformance.md item K7).
 */
const sortOf = (
  sort: readonly z.infer<typeof Comparator>[] | null | undefined
): Result<CardSort[], JmapError> => {
  const out: CardSort[] = [];
  for (const comparator of sort ?? []) {
    if (!Object.hasOwn(CARD_SORTS, comparator.property)) {
      return Result.err(
        jmapError("unsupportedSort", `cannot sort by ${comparator.property}`)
      );
    }
    const { collation } = comparator;
    if (
      collation !== undefined &&
      (!COLLATIONS.has(collation) ||
        (isAsciiCasemap(collation) && comparator.property.startsWith("name/")))
    ) {
      return Result.err(
        jmapError("unsupportedSort", `unsupported collation ${collation}`)
      );
    }
    out.push({
      isAscending: comparator.isAscending !== false,
      property: comparator.property as CardSort["property"],
    });
  }
  return Result.ok(out);
};

const { query: QueryArgs, queryChanges: QueryChangesSchema } = queryArgs({});

/** The filter and sort of a /query or /queryChanges, checked. */
const planOf = (input: {
  filter?: unknown;
  sort?: z.infer<typeof Comparator>[] | null | undefined;
}): Result<{ filter: CardFilter | null; sort: CardSort[] }, JmapError> => {
  const filter = optionalFilterOf<CardCondition>(input.filter, FIELDS);
  if (filter.isErr()) {
    return filter;
  }
  if (cardQueryParams(filter.value) > MAX_PARAMS) {
    return Result.err(
      jmapError("unsupportedFilter", "the filter is too complex")
    );
  }
  const sort = sortOf(input.sort);
  return sort.isErr()
    ? sort
    : Result.ok({ filter: filter.value, sort: sort.value });
};

const contactCardQuery = (args: Args, ctx: MethodContext): MethodResult => {
  const parsed = parseArgs(QueryArgs, args);
  if (parsed.isErr()) {
    return parsed;
  }
  const plan = planOf(parsed.value);
  if (plan.isErr()) {
    return plan;
  }
  const queryState = stateOf(ctx.store, "ContactCard", contactsView(ctx));
  const { filter, sort } = plan.value;
  const within = withinOf(ctx);
  const page = pageStream(
    () => cardQueryIds(ctx.db, filter, sort, within),
    parsed.value,
    ctx.limits
  );
  if (page.isErr()) {
    return page;
  }
  return Result.ok({
    accountId: ctx.accountId,
    canCalculateChanges: true,
    queryState,
    ...page.value,
  });
};

const contactCardQueryChanges = (
  args: Args,
  ctx: MethodContext
): MethodResult => {
  const parsed = parseArgs(QueryChangesSchema, args);
  if (parsed.isErr()) {
    return parsed;
  }
  const plan = planOf(parsed.value);
  if (plan.isErr()) {
    return plan;
  }
  const { filter, sort } = plan.value;
  const within = withinOf(ctx);
  const { shares } = ctx;
  return queryChangesAs(
    {
      calculateTotal: parsed.value.calculateTotal,
      ctx,
      current: () => cardQueryIds(ctx.db, filter, sort, within),
      maxChanges: parsed.value.maxChanges,
      sinceQueryState: parsed.value.sinceQueryState,
      type: "ContactCard",
    },
    contactsView(ctx),
    within === null || shares === undefined
      ? undefined
      : (since, size) =>
          ctx.store.shareeChangesSince("ContactCard", since, size, shares)
  );
};

export const contactCardQueryMethods = {
  query: contactCardQuery,
  queryChanges: contactCardQueryChanges,
};
