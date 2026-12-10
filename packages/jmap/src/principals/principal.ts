// Principal/get, /changes, /query, /queryChanges and /set (RFC 9670 §2), over a list the caller
// supplies: the edge answers them from the Directory's Principals (ADR 0031). ShareNotification's
// query surface (§5.4) is here too; an Account answers its methods (`share-notification.ts`).
import { Result } from "@cubby/result";
import { z } from "zod";

import { CALENDARS } from "../calendars/calendar";
import { jmapError } from "../core/errors";
import type { JmapError } from "../core/errors";
import type { Args, Limits } from "../core/types";
import {
  checkIfInState,
  countSet,
  GetArgs,
  Id,
  parseArgs,
  pick,
  refusedEach,
  SET_ARGS,
  setResponse,
  tooManyIds,
  unknownProperties,
} from "../mail/common";
import { isUtcDate } from "../mail/email-filter";
import { PagingArgs, pageList, QueryChangesArgs } from "../mail/paging";

export const PRINCIPALS = "urn:ietf:params:jmap:principals";
/** An account capability only (RFC 9670 §1.5.2): the Principal that owns an Account. */
export const PRINCIPALS_OWNER = "urn:ietf:params:jmap:principals:owner";

/** What one Principal or ShareNotification method answers from. */
export interface Listing {
  /** The Account the call names, the one holding the caller's Principal data. */
  accountId: string;
  /** Every object the caller may see, rendered, in query order. */
  objects: readonly Record<string, unknown>[];
  state: string;
  limits: Limits;
}

type Handler = (args: Args, listing: Listing) => Result<Args, JmapError>;
type Condition = Record<string, unknown>;
type Filter = Condition | { operator: string; conditions: Filter[] };

const contains = (value: unknown, part: unknown): boolean =>
  typeof value === "string" &&
  typeof part === "string" &&
  value.toLowerCase().includes(part.toLowerCase());

/** One type's query surface: its filter conditions and how each matches, and its sorts. */
export interface QuerySpec {
  conditions: z.ZodObject;
  matches: (object: Record<string, unknown>, condition: Condition) => boolean;
  sortable: ReadonlySet<string>;
}

const filterOf = (conditions: z.ZodObject): z.ZodType<Filter> => {
  const filter: z.ZodType<Filter> = z.lazy(() =>
    z.union([
      z.strictObject({
        conditions: z.array(filter),
        operator: z.enum(["AND", "OR", "NOT"]),
      }),
      conditions,
    ])
  );
  return filter;
};

const matchesFilter = (
  spec: QuerySpec,
  object: Record<string, unknown>,
  filter: Filter
): boolean => {
  if (!("operator" in filter)) {
    return spec.matches(object, filter);
  }
  const each = (filter.conditions as Filter[]).map((condition) =>
    matchesFilter(spec, object, condition)
  );
  if (filter.operator === "AND") {
    return each.every(Boolean);
  }
  return filter.operator === "OR" ? each.some(Boolean) : !each.some(Boolean);
};

/** An unknown condition property anywhere in the filter tree. */
const unknownCondition = (
  filter: unknown,
  known: ReadonlySet<string>
): string | null => {
  if (typeof filter !== "object" || filter === null || Array.isArray(filter)) {
    return null;
  }
  if ("operator" in filter) {
    const { conditions } = filter as { conditions?: unknown };
    for (const condition of Array.isArray(conditions) ? conditions : []) {
      const found = unknownCondition(condition, known);
      if (found !== null) {
        return found;
      }
    }
    return null;
  }
  return Object.keys(filter).find((key) => !known.has(key)) ?? null;
};

const Comparator = z.object({
  isAscending: z.boolean().optional(),
  property: z.string(),
});

/** The objects the filter matches, in the sort's order (query order when it names none). */
export const queried = (
  spec: QuerySpec,
  args: Args,
  listing: Listing,
  extra: z.ZodRawShape
): Result<{ ids: string[]; input: Record<string, unknown> }, JmapError> => {
  const unknown = unknownCondition(
    args.filter,
    new Set(Object.keys(spec.conditions.shape))
  );
  if (unknown !== null) {
    return Result.err(
      jmapError("unsupportedFilter", `unknown filter property ${unknown}`)
    );
  }
  const parsed = parseArgs(
    z.object({
      accountId: Id,
      filter: filterOf(spec.conditions).nullable().optional(),
      sort: z.array(Comparator).nullable().optional(),
      ...extra,
    }),
    args
  );
  if (parsed.isErr()) {
    return parsed;
  }
  const { filter, sort } = parsed.value;
  const unsorted = (sort ?? []).find((c) => !spec.sortable.has(c.property));
  if (unsorted) {
    return Result.err(
      jmapError("unsupportedSort", `cannot sort by ${unsorted.property}`)
    );
  }
  const matched = listing.objects.filter(
    (object) => !filter || matchesFilter(spec, object, filter)
  );
  // Only ShareNotification sorts, by its UTCDate `created`.
  const [comparator] = sort ?? [];
  const ordered = comparator
    ? matched.toSorted(
        (a, b) =>
          (Date.parse(String(a[comparator.property])) -
            Date.parse(String(b[comparator.property]))) *
          (comparator.isAscending === false ? -1 : 1)
      )
    : matched;
  return Result.ok({
    ids: ordered.map((object) => String(object.id)),
    input: parsed.value,
  });
};

export const getHandler =
  (known: ReadonlySet<string>): Handler =>
  (args, listing) => {
    const parsed = parseArgs(GetArgs, args);
    if (parsed.isErr()) {
      return parsed;
    }
    const { ids, properties } = parsed.value;
    const checked = tooManyIds(ids, listing.limits.maxObjectsInGet).andThen(
      () => unknownProperties(properties, known)
    );
    if (checked.isErr()) {
      return checked;
    }
    const all = new Map(
      listing.objects.map((object) => [String(object.id), object])
    );
    const asked = ids ?? [...all.keys()];
    if (asked.length > listing.limits.maxObjectsInGet) {
      return Result.err(
        jmapError(
          "requestTooLarge",
          `more than ${listing.limits.maxObjectsInGet} objects; ask for ids`
        )
      );
    }
    const list: Args[] = [];
    const notFound: string[] = [];
    for (const id of asked) {
      const object = all.get(id);
      if (object) {
        list.push(pick(object, properties ?? [...known]));
      } else {
        notFound.push(id);
      }
    }
    return Result.ok({
      accountId: listing.accountId,
      list,
      notFound,
      state: listing.state,
    });
  };

const ChangesArgs = z.object({
  accountId: Id,
  maxChanges: z.number().int().min(1).nullable().optional(),
  sinceState: z.string(),
});

/**
 * A /changes over a list with no history: nothing changed since the current state, and any other
 * state cannot be calculated (RFC 9670 §2.2 allows this for a directory-backed list).
 */
export const changes: Handler = (args, listing) => {
  const parsed = parseArgs(ChangesArgs, args);
  if (parsed.isErr()) {
    return parsed;
  }
  return parsed.value.sinceState === listing.state
    ? Result.ok({
        accountId: listing.accountId,
        created: [],
        destroyed: [],
        hasMoreChanges: false,
        newState: listing.state,
        oldState: listing.state,
        updated: [],
      })
    : Result.err(jmapError("cannotCalculateChanges"));
};

const queryHandler =
  (spec: QuerySpec): Handler =>
  (args, listing) => {
    const found = queried(spec, args, listing, PagingArgs);
    if (found.isErr()) {
      return found;
    }
    const page = pageList(found.value.ids, found.value.input, listing.limits);
    return page.isErr()
      ? page
      : Result.ok({
          accountId: listing.accountId,
          // Only the current state's own query can be followed (`changes`).
          canCalculateChanges: false,
          queryState: listing.state,
          ...page.value,
        });
  };

const queryChangesHandler =
  (spec: QuerySpec): Handler =>
  (args, listing) => {
    const found = queried(spec, args, listing, QueryChangesArgs);
    if (found.isErr()) {
      return found;
    }
    if (found.value.input.sinceQueryState !== listing.state) {
      return Result.err(jmapError("cannotCalculateChanges"));
    }
    return Result.ok({
      accountId: listing.accountId,
      added: [],
      newQueryState: listing.state,
      oldQueryState: listing.state,
      removed: [],
      ...(found.value.input.calculateTotal === true
        ? { total: found.value.ids.length }
        : {}),
    });
  };

/** A /set's arguments, once its size and `ifInState` passed against `listing`. */
export const setArgs = (args: Args, listing: Listing) => {
  const parsed = parseArgs(z.object(SET_ARGS), args);
  if (parsed.isErr()) {
    return parsed;
  }
  if (countSet(parsed.value) > listing.limits.maxObjectsInSet) {
    return Result.err(
      jmapError(
        "requestTooLarge",
        `at most ${listing.limits.maxObjectsInSet} objects per call`
      )
    );
  }
  const current = checkIfInState(parsed.value.ifInState, listing.state);
  if (current.isErr()) {
    return current;
  }
  return parsed;
};

/** A /set that changes nothing: every create, update and destroy is `forbidden`. */
const setHandler =
  (description: string): Handler =>
  (args, listing) => {
    const parsed = setArgs(args, listing);
    if (parsed.isErr()) {
      return parsed;
    }
    const { create, update, destroy } = parsed.value;
    const refused = jmapError("forbidden", description);
    return Result.ok(
      setResponse({
        accountId: listing.accountId,
        created: null,
        destroyed: null,
        newState: listing.state,
        oldState: listing.state,
        updated: null,
        ...refusedEach({ create, update }, refused),
        ...refusedEach({ destroy }, refused),
      })
    );
  };

const PRINCIPAL_QUERY: QuerySpec = {
  conditions: z.strictObject({
    accountIds: z.array(Id).optional(),
    // JMAP Calendars §2.3.
    calendarAddress: z.string().optional(),
    email: z.string().optional(),
    name: z.string().optional(),
    text: z.string().optional(),
    timeZone: z.string().optional(),
    type: z.string().optional(),
  }),
  matches: (principal, condition) => {
    const accounts = (principal.accounts ?? {}) as Record<string, unknown>;
    const address = (
      principal.capabilities as Record<string, { calendarAddress?: string }>
    )[CALENDARS]?.calendarAddress;
    return Object.entries(condition).every(([key, value]) => {
      switch (key) {
        case "accountIds": {
          return (value as string[]).some((id) => Object.hasOwn(accounts, id));
        }
        case "calendarAddress": {
          return address?.toLowerCase() === String(value).toLowerCase();
        }
        case "text": {
          return ["name", "email", "description"].some((property) =>
            contains(principal[property], value)
          );
        }
        case "email":
        case "name": {
          return contains(principal[key], value);
        }
        default: {
          return principal[key] === value;
        }
      }
    });
  },
  sortable: new Set(),
};

const PRINCIPAL_PROPERTIES = new Set([
  "id",
  "type",
  "name",
  "description",
  "email",
  "timeZone",
  "capabilities",
  "accounts",
]);

const UTCDate = z.string().refine(isUtcDate, "must be a UTCDate");

export const SHARE_NOTIFICATION_QUERY: QuerySpec = {
  conditions: z.strictObject({
    after: UTCDate.nullable().optional(),
    before: UTCDate.nullable().optional(),
    // RFC 9670 §3.4: matched exactly.
    objectAccountId: Id.optional(),
    objectType: z.string().optional(),
  }),
  matches: (notification, condition) =>
    Object.entries(condition).every(([key, value]) => {
      const created = Date.parse(String(notification.created));
      switch (key) {
        case "after": {
          return value === null || created >= Date.parse(String(value));
        }
        case "before": {
          return value === null || created < Date.parse(String(value));
        }
        default: {
          return notification[key] === value;
        }
      }
    }),
  sortable: new Set(["created"]),
};

export const SHARE_NOTIFICATION_PROPERTIES = new Set([
  "id",
  "created",
  "changedBy",
  "objectType",
  "objectAccountId",
  "objectId",
  "oldRights",
  "newRights",
  "name",
]);

/** The methods the edge answers under `urn:ietf:params:jmap:principals`, by name. */
export const PRINCIPAL_METHODS: Readonly<Record<string, Handler>> = {
  "Principal/changes": changes,
  "Principal/get": getHandler(PRINCIPAL_PROPERTIES),
  "Principal/query": queryHandler(PRINCIPAL_QUERY),
  "Principal/queryChanges": queryChangesHandler(PRINCIPAL_QUERY),
  // RFC 9670 §6.1: a Principal's name and email are the Operator's, set in the admin API; the edge
  // lets a User set their own `timeZone` before this answers (docs/jmap-conformance.md item SH1).
  "Principal/set": setHandler("Principals are managed by the Operator"),
};
