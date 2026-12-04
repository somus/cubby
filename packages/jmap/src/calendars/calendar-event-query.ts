// CalendarEvent/query and /queryChanges (JMAP Calendars 5.11, 5.12) over the store's event query,
// with server-side expansion into synthetic ids (ADR 0027).
import { DAY_MS, isTimeZoneId, LIMITS, parseLocal } from "@cubby/calendar";
import { Result } from "@cubby/result";
import {
  EVENT_SORTS,
  EVENT_TEXT_CONDITIONS,
  eventQueryHits,
} from "@cubby/store";
import type { EventCondition, EventQuery, EventSort } from "@cubby/store";
import { z } from "zod";

import { jmapError } from "../core/errors";
import type { JmapError } from "../core/errors";
import type { Args, MethodContext, MethodResult } from "../core/types";
import type { Comparator } from "../mail/collation";
import { parseArgs, stateOf, subscriberOf } from "../mail/common";
import { pageList, queryChangesAs } from "../mail/paging";
import { optionalFilterOf, queryArgs, STRING_FIELD } from "../mail/query-args";
import type { FieldReader } from "../mail/query-args";
import { eventViewer } from "./calendar-event";
import { syntheticId } from "./event-view";
import { calendarChangesReader } from "./sharing";

/**
 * CalendarEvent/query's largest `limit`: Bulwark pages by 1,000 and stops at the first shorter page
 * (docs/jmap-conformance.md item CAL11).
 */
const QUERY_MAX_LIMIT = 1000;

/** Each FilterCondition property (JMAP Calendars 5.11.1) and how its value is read. */
const FIELDS: ReadonlyMap<string, FieldReader> = new Map([
  ...["inCalendar", "uid", ...EVENT_TEXT_CONDITIONS].map(
    (name): [string, FieldReader] => [name, STRING_FIELD]
  ),
  ...["after", "before"].map((name): [string, FieldReader] => [
    name,
    { expected: "a LocalDateTime", read: parseLocal },
  ]),
]);

const invalid = (description: string) =>
  Result.err(jmapError("invalidArguments", description));

const sortOf = (
  sort: readonly z.infer<typeof Comparator>[] | null | undefined
): Result<EventSort[], JmapError> => {
  const out: EventSort[] = [];
  for (const comparator of sort ?? []) {
    const property = EVENT_SORTS.find((name) => name === comparator.property);
    if (property === undefined) {
      return Result.err(
        jmapError("unsupportedSort", `cannot sort by ${comparator.property}`)
      );
    }
    out.push({ isAscending: comparator.isAscending !== false, property });
  }
  return Result.ok(out);
};

const { query: QueryArgs, queryChanges: QueryChangesSchema } = queryArgs({
  expandRecurrences: z.boolean().optional(),
  timeZone: z
    .string()
    .refine((value) => isTimeZoneId(value), "must be an IANA time zone")
    .optional(),
});

/** An expanded query's filter: one condition with both bounds, at most `windowMs` apart. */
const expansionWindow = (
  condition: EventQuery["filter"]
): Result<void, JmapError> => {
  if (
    condition === null ||
    "operator" in condition ||
    condition.after === undefined ||
    condition.before === undefined
  ) {
    return invalid(
      "expandRecurrences needs a FilterCondition with after and before"
    );
  }
  return condition.before - condition.after > LIMITS.windowMs
    ? Result.err(
        jmapError(
          "expandDurationTooLarge",
          `at most ${LIMITS.windowMs / DAY_MS} days may be expanded`
        )
      )
    : Result.ok();
};

/**
 * The store's query for these arguments: an expansion needs one condition with both bounds, at most
 * `maxExpandedQueryDuration` apart (5.11).
 */
const planOf = (
  ctx: MethodContext,
  input: z.infer<typeof QueryChangesSchema> | z.infer<typeof QueryArgs>
): Result<EventQuery, JmapError> => {
  const filter = optionalFilterOf<EventCondition>(input.filter, FIELDS);
  if (filter.isErr()) {
    return filter;
  }
  const sort = sortOf(input.sort);
  if (sort.isErr()) {
    return sort;
  }
  const expand = input.expandRecurrences ?? false;
  const window = expand ? expansionWindow(filter.value) : Result.ok();
  if (window.isErr()) {
    return window;
  }
  return Result.ok({
    expand,
    filter: filter.value,
    sort: sort.value,
    timeZone: input.timeZone ?? "Etc/UTC",
    viewer: eventViewer(ctx),
  });
};

/**
 * The query's ids, synthetic for occurrences. Past the meter it is `cannotCalculateOccurrences`;
 * an expansion past the instance limits is `invalidArguments` worded as Bulwark matches it
 * (/expanded recurrences exceeds/), the one refusal on which it expands on the client instead.
 */
const idsOf = (
  ctx: MethodContext,
  query: EventQuery
): Result<string[], JmapError> => {
  const hits = eventQueryHits(ctx.db, query);
  if (hits === "tooMany") {
    return invalid(
      `the number of expanded recurrences exceeds ${LIMITS.instancesPerEvent} for one event or ${LIMITS.instancesPerQuery} in all; query without expandRecurrences or narrow the window`
    );
  }
  if (hits === "exhausted") {
    return Result.err(
      jmapError(
        "cannotCalculateOccurrences",
        `the query passes its expansion budget of ${LIMITS.candidatesPerQuery} rule candidates; narrow it`
      )
    );
  }
  return Result.ok(
    hits.map((hit) =>
      hit.recurrenceId === null ? hit.id : syntheticId(hit.id, hit.recurrenceId)
    )
  );
};

const calendarEventQuery = (args: Args, ctx: MethodContext): MethodResult => {
  const parsed = parseArgs(QueryArgs, args);
  if (parsed.isErr()) {
    return parsed;
  }
  const query = planOf(ctx, parsed.value);
  if (query.isErr()) {
    return query;
  }
  const queryState = stateOf(ctx.store, "CalendarEvent", subscriberOf(ctx));
  const ids = idsOf(ctx, query.value);
  if (ids.isErr()) {
    return ids;
  }
  const page = pageList(ids.value, parsed.value, {
    ...ctx.limits,
    queryMaxLimit: QUERY_MAX_LIMIT,
  });
  if (page.isErr()) {
    return page;
  }
  return Result.ok({
    accountId: ctx.accountId,
    // Synthetic ids never appear in /changes (5.8), so an expanded result cannot be followed.
    canCalculateChanges: !query.value.expand,
    queryState,
    ...page.value,
  });
};

const calendarEventQueryChanges = (
  args: Args,
  ctx: MethodContext
): MethodResult => {
  const parsed = parseArgs(QueryChangesSchema, args);
  if (parsed.isErr()) {
    return parsed;
  }
  const query = planOf(ctx, parsed.value);
  if (query.isErr()) {
    return query;
  }
  if (query.value.expand) {
    return Result.err(
      jmapError(
        "cannotCalculateChanges",
        "an expanded query cannot be followed"
      )
    );
  }
  // The query runs only when an event changed or the total is asked for; a refusal of it is the
  // method's answer.
  const refused: { error?: JmapError } = {};
  // A caller with per-Calendar rights is told only of the events of the Calendars they read.
  const { view, pageOf } = calendarChangesReader("CalendarEvent")(ctx);
  const changes = queryChangesAs(
    {
      calculateTotal: parsed.value.calculateTotal,
      ctx,
      current: () => {
        const ids = idsOf(ctx, query.value);
        if (ids.isErr()) {
          refused.error = ids.error;
          return [];
        }
        return ids.value;
      },
      maxChanges: parsed.value.maxChanges,
      sinceQueryState: parsed.value.sinceQueryState,
      type: "CalendarEvent",
    },
    view,
    pageOf
  );
  return refused.error ? Result.err(refused.error) : changes;
};

export const calendarEventQueryMethods = {
  query: calendarEventQuery,
  queryChanges: calendarEventQueryChanges,
};
