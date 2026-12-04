// Mailbox/get, /changes, /query and /queryChanges (RFC 8621 §2), with `shareWith` and `myRights`
// as views of the store's Object shares (draft-ietf-jmap-mail-sharing, ADR 0033).
import { Result } from "@cubby/result";
import type { Letters, MailboxView } from "@cubby/store";
import { z } from "zod";

import { jmapError } from "../core/errors";
import type { JmapError } from "../core/errors";
import { shareWithOf } from "../core/share-with";
import type { Args, MethodContext, MethodResult } from "../core/types";
import { COLLATIONS, compareCollated, Comparator } from "./collation";
import {
  changesHandler,
  Id,
  parseArgs,
  pick,
  stateOf,
  subscriberOf,
  getArgsOf,
  listFound,
} from "./common";
import {
  pageList,
  PagingArgs,
  queryChangesAs,
  QueryChangesArgs,
} from "./paging";
import {
  MAIL_SHARE,
  MAILBOXES_SHARED,
  mailChangesReader,
  mailboxRightsOf,
  visibleMailboxes,
} from "./sharing";

const MAILBOX_PROPERTIES = new Set([
  "id",
  "name",
  "parentId",
  "role",
  "sortOrder",
  "totalEmails",
  "unreadEmails",
  "totalThreads",
  "unreadThreads",
  "myRights",
  "isSubscribed",
  "shareWith",
]);

/**
 * The Mailbox state the caller sees (ADR 0015,
 * docs/adr/0015-per-user-mailbox-state-and-buffered-limits.md).
 */
export const mailboxState = (
  ctx: Pick<MethodContext, "store" | "subscriber">
) => stateOf(ctx.store, "Mailbox", subscriberOf(ctx));

/**
 * A Mailbox as /get renders it. `myRights` is the caller's letters' view (ADR 0031); every Role may
 * set its own `$seen`, a reader too (ADR 0024). `shares` is every Mailbox's, read only when
 * `shareWith` is asked for.
 */
export const renderMailbox = (
  m: MailboxView,
  ctx: Parameters<typeof mailboxRightsOf>[0],
  shares: ReadonlyMap<string, Map<string, Letters>> | null = null
) => ({
  id: m.id,
  isSubscribed: m.isSubscribed,
  myRights: mailboxRightsOf(ctx, m.id, m.role !== null),
  name: m.name,
  parentId: m.parentId,
  role: m.role,
  shareWith: shareWithOf(MAILBOXES_SHARED, shares?.get(m.id), false),
  sortOrder: m.sortOrder,
  totalEmails: m.totalEmails,
  totalThreads: m.totalThreads,
  unreadEmails: m.unreadEmails,
  unreadThreads: m.unreadThreads,
});

/**
 * The properties a Mailbox/get answers. `shareWith` is Mail sharing's (draft-ietf-jmap-mail-sharing
 * §2): a get with every property gives it when the Request uses that capability. Only then is the
 * shares table read, so the owner's and a Grant holder's other gets cost what they did
 * (ADR 0033).
 */
const wantedProperties = (
  ctx: Pick<MethodContext, "using">,
  properties: readonly string[] | null | undefined
): readonly string[] =>
  properties ??
  [...MAILBOX_PROPERTIES].filter(
    (property) => property !== "shareWith" || ctx.using?.has(MAIL_SHARE)
  );

const mailboxGet = (args: Args, ctx: MethodContext): MethodResult => {
  const parsed = getArgsOf(args, ctx, MAILBOX_PROPERTIES);
  if (parsed.isErr()) {
    return parsed;
  }
  const { ids, properties } = parsed.value;
  const state = mailboxState(ctx);
  const all = new Map(visibleMailboxes(ctx).map((m) => [m.id, m]));
  const wanted = wantedProperties(ctx, properties);
  const shares = wanted.includes("shareWith")
    ? MAILBOXES_SHARED.shares(ctx)
    : null;
  const { list, notFound } = listFound(
    ctx,
    ids ?? [...all.keys()],
    (id) => all.get(id),
    (mailbox) => pick(renderMailbox(mailbox, ctx, shares), wanted)
  );
  return Result.ok({ accountId: ctx.accountId, list, notFound, state });
};

interface MailboxFilterCondition {
  parentId?: string | null | undefined;
  name?: string | undefined;
  role?: string | null | undefined;
  hasAnyRole?: boolean | undefined;
  isSubscribed?: boolean | undefined;
}
interface MailboxFilterOperator {
  operator: "AND" | "OR" | "NOT";
  conditions: MailboxFilter[];
}
type MailboxFilter = MailboxFilterCondition | MailboxFilterOperator;

const Condition = z.strictObject({
  hasAnyRole: z.boolean().optional(),
  isSubscribed: z.boolean().optional(),
  name: z.string().optional(),
  parentId: Id.nullable().optional(),
  role: z.string().nullable().optional(),
});
const Filter: z.ZodType<MailboxFilter> = z.lazy(() =>
  z.union([
    z.strictObject({
      conditions: z.array(Filter),
      operator: z.enum(["AND", "OR", "NOT"]),
    }),
    Condition,
  ])
);
const SORTABLE = new Set(["name", "sortOrder"]);
const CONDITION_KEYS = new Set([
  "hasAnyRole",
  "isSubscribed",
  "name",
  "parentId",
  "role",
]);

/** An unknown condition property anywhere in the filter tree, as Email/query reports it. */
const unknownCondition = (filter: unknown): string | null => {
  if (typeof filter !== "object" || filter === null || Array.isArray(filter)) {
    return null;
  }
  if ("operator" in filter) {
    const { conditions } = filter as { conditions?: unknown };
    if (!Array.isArray(conditions)) {
      return null;
    }
    for (const c of conditions) {
      const found = unknownCondition(c);
      if (found !== null) {
        return found;
      }
    }
    return null;
  }
  return Object.keys(filter).find((k) => !CONDITION_KEYS.has(k)) ?? null;
};

/** unsupportedFilter and unsupportedSort checks shared by Mailbox/query and /queryChanges. */
const checkQuery = (args: Args): Result<void, JmapError> => {
  const unknown = unknownCondition(args.filter);
  if (unknown !== null) {
    return Result.err(
      jmapError("unsupportedFilter", `unknown filter property ${unknown}`)
    );
  }
  const sort = Array.isArray(args.sort) ? (args.sort as unknown[]) : [];
  for (const c of sort) {
    const { property, collation } = (c ?? {}) as {
      property?: unknown;
      collation?: unknown;
    };
    if (typeof property === "string" && !SORTABLE.has(property)) {
      return Result.err(
        jmapError("unsupportedSort", `cannot sort by ${property}`)
      );
    }
    if (typeof collation === "string" && !COLLATIONS.has(collation)) {
      return Result.err(
        jmapError("unsupportedSort", `unsupported collation ${collation}`)
      );
    }
  }
  return Result.ok();
};

const QueryArgs = z.object({
  accountId: Id,
  filter: Filter.nullable().optional(),
  filterAsTree: z.boolean().optional(),
  sort: z.array(Comparator).nullable().optional(),
  sortAsTree: z.boolean().optional(),
  ...PagingArgs,
});
type QueryInput = Pick<
  z.infer<typeof QueryArgs>,
  "filter" | "filterAsTree" | "sort" | "sortAsTree"
>;

const matches = (m: MailboxView, filter: MailboxFilter): boolean => {
  if ("operator" in filter) {
    const results = filter.conditions.map((c) => matches(m, c));
    if (filter.operator === "AND") {
      return results.every(Boolean);
    }
    if (filter.operator === "OR") {
      return results.some(Boolean);
    }
    return !results.some(Boolean);
  }
  return (
    (filter.parentId === undefined || m.parentId === filter.parentId) &&
    (filter.name === undefined ||
      m.name.toLowerCase().includes(filter.name.toLowerCase())) &&
    (filter.role === undefined || m.role === filter.role) &&
    (filter.hasAnyRole === undefined ||
      (m.role !== null) === filter.hasAnyRole) &&
    (filter.isSubscribed === undefined ||
      m.isSubscribed === filter.isSubscribed)
  );
};

const compareBy =
  (sort: z.infer<typeof Comparator>[]) =>
  (a: MailboxView, b: MailboxView): number => {
    for (const c of sort) {
      const sign = c.isAscending === false ? -1 : 1;
      const diff =
        c.property === "name"
          ? compareCollated(c.collation, a.name, b.name)
          : a.sortOrder - b.sortOrder;
      if (diff !== 0) {
        return sign * diff;
      }
    }
    return Number(a.id) - Number(b.id);
  };

/** The full sorted, filtered id list (sortAsTree and filterAsTree per RFC 8621 §2.3). */
const mailboxQueryIds = (ctx: MethodContext, input: QueryInput): string[] => {
  const all = visibleMailboxes(ctx);
  const byId = new Map(all.map((m) => [m.id, m]));
  const filter = input.filter ?? null;
  const own = (m: MailboxView) => filter === null || matches(m, filter);
  const keep = (m: MailboxView): boolean => {
    if (!own(m)) {
      return false;
    }
    if (!input.filterAsTree || m.parentId === null) {
      return true;
    }
    const parent = byId.get(m.parentId);
    return parent !== undefined && keep(parent);
  };
  const compare = compareBy(
    input.sort ?? [{ property: "sortOrder" }, { property: "name" }]
  );
  if (!input.sortAsTree) {
    return all
      .filter(keep)
      .toSorted(compare)
      .map((m) => m.id);
  }
  const children = new Map<string | null, MailboxView[]>();
  for (const m of all) {
    const siblings = children.get(m.parentId) ?? [];
    siblings.push(m);
    children.set(m.parentId, siblings);
  }
  const out: string[] = [];
  const walk = (parentId: string | null) => {
    for (const m of (children.get(parentId) ?? []).toSorted(compare)) {
      if (keep(m)) {
        out.push(m.id);
      }
      walk(m.id);
    }
  };
  walk(null);
  return out;
};

const mailboxQuery = (args: Args, ctx: MethodContext): MethodResult => {
  const supported = checkQuery(args);
  if (supported.isErr()) {
    return supported;
  }
  const parsed = parseArgs(QueryArgs, args);
  if (parsed.isErr()) {
    return parsed;
  }
  const queryState = mailboxState(ctx);
  const page = pageList(
    mailboxQueryIds(ctx, parsed.value),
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

const QueryChangesSchema = z.object({
  accountId: Id,
  filter: Filter.nullable().optional(),
  filterAsTree: z.boolean().optional(),
  sort: z.array(Comparator).nullable().optional(),
  sortAsTree: z.boolean().optional(),
  ...QueryChangesArgs,
});

const mailboxQueryChanges = (args: Args, ctx: MethodContext): MethodResult => {
  const supported = checkQuery(args);
  if (supported.isErr()) {
    return supported;
  }
  const parsed = parseArgs(QueryChangesSchema, args);
  if (parsed.isErr()) {
    return parsed;
  }
  const input = parsed.value;
  const tree = input.sortAsTree === true || input.filterAsTree === true;
  const { view, pageOf } = mailChangesReader("Mailbox")(ctx);
  return queryChangesAs(
    {
      calculateTotal: input.calculateTotal,
      ctx,
      current: () => mailboxQueryIds(ctx, input),
      maxChanges: input.maxChanges,
      sinceQueryState: input.sinceQueryState,
      type: "Mailbox",
      // In a tree, a change to a parent can move or hide its descendants.
      widen: tree
        ? ({ touched }) =>
            Result.ok(
              touched.size === 0 ? [] : visibleMailboxes(ctx).map((m) => m.id)
            )
        : undefined,
    },
    view,
    pageOf
  );
};

export const mailboxReadMethods = {
  changes: changesHandler(
    "Mailbox",
    { updatedProperties: null },
    mailChangesReader("Mailbox")
  ),
  get: mailboxGet,
  query: mailboxQuery,
  queryChanges: mailboxQueryChanges,
};
