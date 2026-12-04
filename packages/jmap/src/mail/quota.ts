// Quota/get, /changes, /query and /queryChanges (RFC 9425).
import { Result } from "@cubby/result";
import { z } from "zod";

import { jmapError } from "../core/errors";
import type { JmapError } from "../core/errors";
import type { Args, MethodContext, MethodResult } from "../core/types";
import { COLLATIONS, compareCollated, Comparator } from "./collation";
import {
  changesHandler,
  Id,
  parseArgs,
  pick,
  stateOf,
  getArgsOf,
  listFound,
} from "./common";
import { pageList, PagingArgs, queryChanges, QueryChangesArgs } from "./paging";
import { stateChangeId } from "./state";

export const QUOTA = "urn:ietf:params:jmap:quota";

const QUOTA_PROPERTIES = new Set([
  "id",
  "resourceType",
  "used",
  "warnLimit",
  "softLimit",
  "hardLimit",
  "scope",
  "name",
  "description",
  "types",
]);

interface QuotaObject extends Record<string, unknown> {
  id: string;
  resourceType: "octets";
  used: number;
  hardLimit: number | null;
  scope: "account";
  name: string;
  types: string[];
}

/**
 * The one Quota: `storage`. There is no `messages` Quota, because RFC 9425 requires a numeric
 * `hardLimit` and no Email count limit is enforced. Its `used` counts Emails, Contact cards and
 * calendar events (ADR 0028), so its `types` name all three.
 *
 * Writes fail with `overQuota` at the Account's soft limit while edits, destroys and sending go on,
 * which is what RFC 9425 §4.1 calls `softLimit` ("still allow some operations but refuse some
 * others"). There is no warning-only threshold, so `warnLimit` is null.
 *
 * The description carries the bytes pending release, which takes a scan of the blob tables; it is
 * only computed when `describe` is set, since /query, /queryChanges and a Quota/get without the
 * description never return it.
 */
const quotas = (ctx: MethodContext, describe: boolean): QuotaObject[] => {
  const settings = ctx.store.settings();
  const usage = describe ? ctx.store.usage() : null;
  return [
    {
      ...(usage === null
        ? {}
        : {
            description: `${ctx.accountId}; pendingRelease=${usage.pendingReleaseBytes} bytes`,
          }),
      hardLimit: settings.quotaHardBytes,
      id: "storage",
      name: "storage",
      resourceType: "octets",
      scope: "account",
      softLimit: settings.quotaSoftBytes,
      types: ["Email", "ContactCard", "CalendarEvent"],
      used: usage?.usedBytes ?? ctx.store.usedBytes(),
      warnLimit: null,
    },
  ];
};

/**
 * Whether a Quota/get returns any `description`: it asks for the property and for the one Quota.
 * Quotas are never created, so a creation reference names none.
 */
const wantsDescription = (
  ids: readonly string[] | null | undefined,
  properties: readonly string[] | null | undefined
): boolean =>
  (properties ?? ["description"]).includes("description") &&
  (ids ?? ["storage"]).includes("storage");

const quotaGet = (args: Args, ctx: MethodContext): MethodResult => {
  const parsed = getArgsOf(args, ctx, QUOTA_PROPERTIES);
  if (parsed.isErr()) {
    return parsed;
  }
  const { ids, properties } = parsed.value;
  const describe = wantsDescription(ids, properties);
  const all = new Map(quotas(ctx, describe).map((quota) => [quota.id, quota]));
  const { list, notFound } = listFound(
    ctx,
    ids ?? [...all.keys()],
    (id) => all.get(id),
    (quota) => pick(quota, properties ?? [...QUOTA_PROPERTIES])
  );
  return Result.ok({
    accountId: ctx.accountId,
    list,
    notFound,
    state: stateOf(ctx.store, "Quota"),
  });
};

interface QuotaFilterCondition {
  name?: string | undefined;
  resourceType?: string | undefined;
  scope?: string | undefined;
  type?: string | undefined;
}
interface QuotaFilterOperator {
  conditions: QuotaFilter[];
  operator: "AND" | "OR" | "NOT";
}
type QuotaFilter = QuotaFilterCondition | QuotaFilterOperator;

const Condition = z.strictObject({
  name: z.string().optional(),
  resourceType: z.string().optional(),
  scope: z.string().optional(),
  type: z.string().optional(),
});
const Filter: z.ZodType<QuotaFilter> = z.lazy(() =>
  z.union([
    z.strictObject({
      conditions: z.array(Filter),
      operator: z.enum(["AND", "OR", "NOT"]),
    }),
    Condition,
  ])
);
const QueryArgs = z.object({
  accountId: Id,
  filter: Filter.nullable().optional(),
  sort: z.array(Comparator).nullable().optional(),
  ...PagingArgs,
});
const QueryChangesSchema = z.object({
  accountId: Id,
  filter: Filter.nullable().optional(),
  sort: z.array(Comparator).nullable().optional(),
  ...QueryChangesArgs,
});

const unknownFilter = (filter: unknown): string | null => {
  if (typeof filter !== "object" || filter === null || Array.isArray(filter)) {
    return null;
  }
  if ("operator" in filter) {
    const { conditions } = filter as { conditions?: unknown };
    if (Array.isArray(conditions)) {
      for (const condition of conditions) {
        const unknown = unknownFilter(condition);
        if (unknown !== null) {
          return unknown;
        }
      }
    }
    return null;
  }
  return (
    Object.keys(filter).find(
      (key) => !["name", "scope", "resourceType", "type"].includes(key)
    ) ?? null
  );
};

const checkQuery = (args: Args): Result<void, JmapError> => {
  const unknown = unknownFilter(args.filter);
  if (unknown !== null) {
    return Result.err(
      jmapError("unsupportedFilter", `unknown filter property ${unknown}`)
    );
  }
  for (const raw of Array.isArray(args.sort) ? args.sort : []) {
    const comparator = (raw ?? {}) as {
      collation?: unknown;
      property?: unknown;
    };
    if (
      typeof comparator.property === "string" &&
      comparator.property !== "name" &&
      comparator.property !== "used"
    ) {
      return Result.err(
        jmapError("unsupportedSort", `cannot sort by ${comparator.property}`)
      );
    }
    if (
      typeof comparator.collation === "string" &&
      !COLLATIONS.has(comparator.collation)
    ) {
      return Result.err(
        jmapError(
          "unsupportedSort",
          `unsupported collation ${comparator.collation}`
        )
      );
    }
  }
  return Result.ok();
};

const matches = (quota: QuotaObject, filter: QuotaFilter): boolean => {
  if ("operator" in filter) {
    const results = filter.conditions.map((condition) =>
      matches(quota, condition)
    );
    if (filter.operator === "AND") {
      return results.every(Boolean);
    }
    if (filter.operator === "OR") {
      return results.some(Boolean);
    }
    return !results.some(Boolean);
  }
  return (
    (filter.name === undefined ||
      quota.name.toLowerCase().includes(filter.name.toLowerCase())) &&
    (filter.scope === undefined || quota.scope === filter.scope) &&
    (filter.resourceType === undefined ||
      quota.resourceType === filter.resourceType) &&
    (filter.type === undefined || quota.types.includes(filter.type))
  );
};

interface QueryInput {
  filter?: QuotaFilter | null | undefined;
  sort?: z.infer<typeof Comparator>[] | null | undefined;
}

const quotaIds = (ctx: MethodContext, input: QueryInput): string[] => {
  const sort = input.sort ?? [{ property: "name" }];
  return quotas(ctx, false)
    .filter(
      (quota) =>
        input.filter === null ||
        input.filter === undefined ||
        matches(quota, input.filter)
    )
    .toSorted((a, b) => {
      for (const comparator of sort) {
        const sign = comparator.isAscending === false ? -1 : 1;
        const difference =
          comparator.property === "used"
            ? a.used - b.used
            : compareCollated(comparator.collation, a.name, b.name);
        if (difference !== 0) {
          return sign * difference;
        }
      }
      return a.id.localeCompare(b.id);
    })
    .map((quota) => quota.id);
};

const quotaQuery = (args: Args, ctx: MethodContext): MethodResult => {
  const supported = checkQuery(args);
  if (supported.isErr()) {
    return supported;
  }
  const parsed = parseArgs(QueryArgs, args);
  if (parsed.isErr()) {
    return parsed;
  }
  const page = pageList(quotaIds(ctx, parsed.value), parsed.value, ctx.limits);
  if (page.isErr()) {
    return page;
  }
  return Result.ok({
    accountId: ctx.accountId,
    canCalculateChanges: true,
    queryState: stateOf(ctx.store, "Quota"),
    ...page.value,
  });
};

const quotaQueryChanges = (args: Args, ctx: MethodContext): MethodResult => {
  const supported = checkQuery(args);
  if (supported.isErr()) {
    return supported;
  }
  const parsed = parseArgs(QueryChangesSchema, args);
  if (parsed.isErr()) {
    return parsed;
  }
  const input = parsed.value;
  return queryChanges({
    calculateTotal: input.calculateTotal,
    ctx,
    current: () => quotaIds(ctx, input),
    maxChanges: input.maxChanges,
    sinceQueryState: input.sinceQueryState,
    type: "Quota",
  });
};

/** Standard changes; `updatedProperties` is `["used"]` unless a limit changed since the state. */
const quotaChanges = (args: Args, ctx: MethodContext): MethodResult => {
  const result = changesHandler("Quota")(args, ctx);
  if (result.isErr()) {
    return result;
  }
  const since = stateChangeId(String(args.sinceState));
  const limitsChanged =
    since === undefined || ctx.store.quotaLimitsChangedSince(since);
  return Result.ok({
    ...result.value,
    updatedProperties: limitsChanged ? null : ["used"],
  });
};

export const quotaMethods = {
  changes: quotaChanges,
  get: quotaGet,
  query: quotaQuery,
  queryChanges: quotaQueryChanges,
};
