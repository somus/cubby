import { Result } from "@cubby/result";
import type { AccountStore, SubmissionView } from "@cubby/store";
import { z } from "zod";

import { jmapError } from "../core/errors";
import type { JmapError } from "../core/errors";
import type { Args, MethodContext, MethodResult } from "../core/types";
import { COLLATIONS, Comparator } from "./collation";
import {
  changesHandler,
  Id,
  parseArgs,
  pick,
  resolveId,
  stateOf,
  utcDate,
  getArgsOf,
} from "./common";
import { pageList, PagingArgs, queryChanges, QueryChangesArgs } from "./paging";

const PROPERTIES = new Set([
  "id",
  "identityId",
  "emailId",
  "threadId",
  "envelope",
  "sendAt",
  "undoStatus",
  "deliveryStatus",
  "dsnBlobIds",
  "mdnBlobIds",
]);
const get = (args: Args, ctx: MethodContext): MethodResult => {
  const parsed = getArgsOf(args, ctx, PROPERTIES);
  if (parsed.isErr()) {
    return parsed;
  }
  const { ids, properties } = parsed.value;
  const items: [string, SubmissionView | null][] = ids
    ? ids.map((raw) => {
        const id = resolveId(ctx, raw);
        return [raw, id === null ? null : ctx.store.getSubmission(id)];
      })
    : ctx.store.listSubmissions().map((item) => [item.id, item]);
  const list: Args[] = [];
  const notFound: string[] = [];
  for (const [raw, item] of items) {
    if (!item) {
      notFound.push(raw);
      continue;
    }
    list.push(
      pick(
        {
          deliveryStatus: item.deliveryStatus,
          dsnBlobIds: [],
          emailId: item.emailId,
          envelope: item.envelope,
          id: item.id,
          identityId: item.identityId,
          mdnBlobIds: [],
          sendAt: utcDate(item.sendAt),
          threadId: item.threadId,
          undoStatus: item.undoStatus,
        },
        properties ?? [...PROPERTIES]
      )
    );
  }
  return Result.ok({
    accountId: ctx.accountId,
    list,
    notFound,
    state: stateOf(ctx.store, "EmailSubmission"),
  });
};

type JmapSubmission = SubmissionView & { emailId: string; threadId: string };

/** JMAP shows the Submissions it made; an SMTP one has no Email and is not JMAP's to show. */
const isJmap = (
  submission: SubmissionView | null
): submission is JmapSubmission =>
  submission?.origin === "jmap" &&
  submission.emailId !== null &&
  submission.threadId !== null;

export const jmapSubmission = (
  ctx: MethodContext,
  id: string
): JmapSubmission | null => {
  const submission = ctx.store.getSubmission(id);
  return isJmap(submission) ? submission : null;
};

/**
 * The store as EmailSubmission/get reads it: the Submissions JMAP made, so an SMTP one is neither
 * listed nor found by id. Its origin is read with the Submission, so nothing is read twice.
 */
const jmapView = (ctx: MethodContext): MethodContext => {
  const { store } = ctx;
  const view: AccountStore = Object.create(store);
  view.getSubmission = (id) => {
    const submission = store.getSubmission(id);
    return isJmap(submission) ? submission : null;
  };
  view.listSubmissions = () => store.listSubmissions().filter(isJmap);
  return { ...ctx, store: view };
};

const getJmap = (args: Args, ctx: MethodContext): MethodResult =>
  get(args, jmapView(ctx));

const Condition = z.strictObject({
  after: z.iso.datetime().optional(),
  before: z.iso.datetime().optional(),
  emailIds: z.array(Id).optional(),
  identityIds: z.array(Id).optional(),
  threadIds: z.array(Id).optional(),
  undoStatus: z.string().optional(),
});
type ConditionValue = z.infer<typeof Condition>;
type FilterValue =
  | ConditionValue
  | { operator: "AND" | "OR" | "NOT"; conditions: FilterValue[] };
const Filter: z.ZodType<FilterValue> = z.lazy(() =>
  z.union([
    Condition,
    z.strictObject({
      conditions: z.array(Filter),
      operator: z.enum(["AND", "OR", "NOT"]),
    }),
  ])
);
const QueryShape = {
  accountId: Id,
  filter: Filter.nullable().optional(),
  sort: z.array(Comparator).nullable().optional(),
};
const QueryArgs = z.object({ ...QueryShape, ...PagingArgs });
const ChangesArgs = z.object({ ...QueryShape, ...QueryChangesArgs });
const FILTER_KEYS = new Set(Object.keys(Condition.shape));
const SORT_KEYS = new Set(["emailId", "threadId", "sentAt", "sendAt"]);

const checkFilter = (value: unknown): Result<void, JmapError> => {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return Result.ok();
  }
  if (
    "operator" in value &&
    "conditions" in value &&
    Array.isArray(value.conditions)
  ) {
    for (const item of value.conditions) {
      const checked = checkFilter(item);
      if (checked.isErr()) {
        return checked;
      }
    }
  } else {
    const unknown = Object.keys(value).find((key) => !FILTER_KEYS.has(key));
    if (unknown) {
      return Result.err(
        jmapError("unsupportedFilter", `unknown filter property ${unknown}`)
      );
    }
  }
  return Result.ok();
};

const checkQuery = (args: Args): Result<void, JmapError> => {
  const filter = checkFilter(args.filter);
  if (filter.isErr()) {
    return filter;
  }
  if (Array.isArray(args.sort)) {
    for (const raw of args.sort as unknown[]) {
      const parsed = Comparator.safeParse(raw);
      if (
        parsed.success &&
        (!SORT_KEYS.has(parsed.data.property) ||
          (parsed.data.collation !== undefined &&
            !COLLATIONS.has(parsed.data.collation)))
      ) {
        return Result.err(jmapError("unsupportedSort"));
      }
    }
  }
  return Result.ok();
};

const matches = (item: JmapSubmission, filter: FilterValue): boolean => {
  if ("operator" in filter) {
    if (filter.operator === "AND") {
      return filter.conditions.every((f) => matches(item, f));
    }
    if (filter.operator === "OR") {
      return filter.conditions.some((f) => matches(item, f));
    }
    return !filter.conditions.some((f) => matches(item, f));
  }
  return (
    (filter.after === undefined || item.sendAt >= Date.parse(filter.after)) &&
    (filter.before === undefined || item.sendAt < Date.parse(filter.before)) &&
    (filter.emailIds === undefined || filter.emailIds.includes(item.emailId)) &&
    (filter.identityIds === undefined ||
      filter.identityIds.includes(item.identityId)) &&
    (filter.threadIds === undefined ||
      filter.threadIds.includes(item.threadId)) &&
    (filter.undoStatus === undefined || item.undoStatus === filter.undoStatus)
  );
};

const queryIds = (
  ctx: MethodContext,
  input: z.infer<typeof QueryArgs>
): string[] => {
  const sort = input.sort ?? [{ isAscending: false, property: "sendAt" }];
  return ctx.store
    .listSubmissions()
    .filter(isJmap)
    .filter(
      (item) =>
        input.filter === null ||
        input.filter === undefined ||
        matches(item, input.filter)
    )
    .toSorted((a, b) => {
      for (const comparator of sort) {
        const field = comparator.property;
        // sentAt (RFC 8621 §7.3) is the time the message was or will be sent: sendAt.
        const diff =
          field === "emailId" || field === "threadId"
            ? a[field].localeCompare(b[field], "en", { numeric: true })
            : a.sendAt - b.sendAt;
        if (diff !== 0) {
          return (comparator.isAscending === false ? -1 : 1) * diff;
        }
      }
      return a.id.localeCompare(b.id, "en", { numeric: true });
    })
    .map((item) => item.id);
};

const query = (args: Args, ctx: MethodContext): MethodResult => {
  const supported = checkQuery(args);
  if (supported.isErr()) {
    return supported;
  }
  const parsed = parseArgs(QueryArgs, args);
  if (parsed.isErr()) {
    return parsed;
  }
  const page = pageList(queryIds(ctx, parsed.value), parsed.value, ctx.limits);
  return page.isErr()
    ? page
    : Result.ok({
        accountId: ctx.accountId,
        canCalculateChanges: true,
        queryState: stateOf(ctx.store, "EmailSubmission"),
        ...page.value,
      });
};

const changes = (args: Args, ctx: MethodContext): MethodResult => {
  const supported = checkQuery(args);
  if (supported.isErr()) {
    return supported;
  }
  const parsed = parseArgs(ChangesArgs, args);
  if (parsed.isErr()) {
    return parsed;
  }
  const input = parsed.value;
  return queryChanges({
    calculateTotal: input.calculateTotal,
    ctx,
    current: () => queryIds(ctx, input),
    maxChanges: input.maxChanges,
    sinceQueryState: input.sinceQueryState,
    type: "EmailSubmission",
  });
};

export const submissionReadMethods = {
  changes: changesHandler("EmailSubmission"),
  get: getJmap,
  query,
  queryChanges: changes,
};
