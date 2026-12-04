// Email/query and Email/queryChanges (RFC 8621 §4.4, §4.5). The store compiles and runs the
// search; this layer reads the arguments and pages the result.
import { Result } from "@cubby/result";
import {
  emailQueryIds,
  emailQueryWindow,
  emailsInThreads,
  planEmailQuery,
  queryWork,
  SEARCH_KEYS,
  SEARCH_TEXT_TOKENS,
  searchBudget,
  spendSearch,
  threadsOfEmails,
  usesSeen,
} from "@cubby/store";
import type { EmailQueryPlan, SearchRead } from "@cubby/store";
import { z } from "zod";

import { jmapError } from "../core/errors";
import type { JmapError } from "../core/errors";
import type { Args, MethodContext, MethodResult } from "../core/types";
import { CollationArg } from "./collation";
import {
  emailState,
  Id,
  parseArgs,
  subscriberOf,
  touchedSince,
} from "./common";
import {
  hasThreadCondition,
  hasThreadSort,
  matchHeader,
  parseFilter,
  toSearchFilter,
  toSearchSort,
  scanTooBroad,
  tooBroad,
} from "./email-filter";
import type { Comparator, EmailFilter } from "./email-filter";
import {
  effectiveLimit,
  pageStream,
  PagingArgs,
  queryChangesAs,
  QueryChangesArgs,
} from "./paging";
import type { Page, Paging } from "./paging";
import { mailChangesReader, readableMailboxes } from "./sharing";

const ComparatorSchema = z.object({
  collation: CollationArg,
  isAscending: z.boolean().optional(),
  keyword: z.string().optional(),
  property: z.string(),
});

const Common = {
  accountId: Id,
  collapseThreads: z.boolean().optional(),
  filter: z.unknown().optional(),
  sort: z.array(ComparatorSchema).nullable().optional(),
};

interface Query {
  filter: EmailFilter | null;
  sort: Comparator[] | null | undefined;
  collapseThreads: boolean;
}

const plan = (
  ctx: MethodContext,
  query: Query,
  read: SearchRead
): Result<EmailQueryPlan, JmapError> => {
  const sort = toSearchSort(query.sort);
  if (sort.isErr()) {
    return sort;
  }
  const search = {
    collapseThreads: query.collapseThreads,
    filter: query.filter === null ? null : toSearchFilter(ctx, query.filter),
    sort: sort.value,
  };
  const budget = ctx.searchBudget ?? searchBudget();
  // The caller's own `$seen` (ADR 0024), only for a query that names it.
  const planned = planEmailQuery(
    ctx.db,
    {
      ...search,
      // A sharee's query sees only the Mailboxes they read (ADR 0033).
      mailboxes: readableMailboxes(ctx),
      viewer: usesSeen(search) ? subscriberOf(ctx) : null,
    },
    {
      budget,
      matchHeader,
      unnarrowed: (params) => {
        const fields = { event: "headerScanUnnarrowed", params };
        if (ctx.log) {
          ctx.log(fields.event, fields);
        } else {
          console.log(JSON.stringify({ accountId: ctx.accountId, ...fields }));
        }
      },
    }
  );
  if (planned.isErr()) {
    return Result.err(
      jmapError(
        "unsupportedFilter",
        `the filter and sort bind more than ${planned.error.most} values; split the query`
      )
    );
  }
  if (!spendSearch(ctx.db, budget, queryWork(ctx.db, planned.value, read))) {
    return Result.err(tooBroad());
  }
  return Result.ok(planned.value);
};

type SqlPlan = Extract<EmailQueryPlan, { kind: "sql" }>;

/** Pages in SQL: the anchor's position by row_number, the page by LIMIT and OFFSET. */
const pageSql = (
  ctx: MethodContext,
  p: SqlPlan,
  paging: Paging
): Result<Page, JmapError> => {
  const { limit, echo } = effectiveLimit(paging.limit, ctx.limits);
  const window = emailQueryWindow(ctx.db, p, {
    anchor:
      paging.anchor === undefined || paging.anchor === null
        ? null
        : { id: Number(paging.anchor), offset: paging.anchorOffset ?? 0 },
    limit,
    position: paging.position ?? 0,
    total: paging.calculateTotal === true,
  });
  if (window === null) {
    return Result.err(jmapError("anchorNotFound"));
  }
  const page: Page = { ids: window.ids, position: window.position };
  if (paging.calculateTotal && window.total !== null) {
    page.total = window.total;
  }
  if (echo) {
    page.limit = limit;
  }
  return Result.ok(page);
};

const readQuery = (input: {
  filter?: unknown;
  sort?: Comparator[] | null | undefined;
  collapseThreads?: boolean | undefined;
}): Result<Query, JmapError> => {
  // Each Comparator is tested for every row as a condition is, so they count toward SEARCH_KEYS.
  const comparators = input.sort?.length ?? 0;
  if (comparators > SEARCH_KEYS) {
    return Result.err(
      jmapError(
        "unsupportedSort",
        `the sort holds more than ${SEARCH_KEYS} comparators`
      )
    );
  }
  let filter: EmailFilter | null = null;
  if (input.filter !== undefined && input.filter !== null) {
    const parsed = parseFilter(input.filter, {
      keys: SEARCH_KEYS - comparators,
      left: SEARCH_TEXT_TOKENS,
    });
    if (parsed.isErr()) {
      return parsed;
    }
    filter = parsed.value;
  }
  return Result.ok({
    collapseThreads: input.collapseThreads ?? false,
    filter,
    sort: input.sort,
  });
};

const QueryArgs = z.object({ ...Common, ...PagingArgs });

const QueryChangesSchema = z.object({ ...Common, ...QueryChangesArgs });

/** The query the arguments describe, and its plan, or the first error. */
const planQuery = (
  ctx: MethodContext,
  input: Parameters<typeof readQuery>[0],
  read: SearchRead
): Result<{ query: Query; compiled: EmailQueryPlan }, JmapError> =>
  readQuery(input).andThen((query) =>
    plan(ctx, query, read).map((compiled) => ({ compiled, query }))
  );

/** Whether a header scan stopped where its budget ran out, so its result is cut short. */
const scanRefused = (p: EmailQueryPlan): boolean =>
  p.kind === "scan" && p.budget.pages < 0;

/**
 * A plan's page: an SQL set pages in SQL; a collapsed pass or a header scan steps its result, in
 * one pass when it reads a full-text list, which a second pass would search again.
 */
const pagePlan = (
  ctx: MethodContext,
  p: EmailQueryPlan,
  paging: Paging
): Result<Page, JmapError> => {
  if (p.kind === "sql") {
    return pageSql(ctx, p, paging);
  }
  const page = pageStream(
    () => emailQueryIds(ctx.db, p),
    paging,
    ctx.limits,
    p.kind === "collapse" ? p.total : null,
    p.fts.length > 0
  );
  return scanRefused(p) ? Result.err(scanTooBroad()) : page;
};

const emailQuery = (args: Args, ctx: MethodContext): MethodResult => {
  const parsed = parseArgs(QueryArgs, args);
  if (parsed.isErr()) {
    return parsed;
  }
  const input = parsed.value;
  const prepared = planQuery(ctx, input, {
    anchored: input.anchor !== undefined && input.anchor !== null,
    position: input.position ?? 0,
    sortsAll: input.anchor !== undefined && input.anchor !== null,
  });
  if (prepared.isErr()) {
    return prepared;
  }
  const { query, compiled: p } = prepared.value;
  const queryState = emailState(ctx);
  const page = pagePlan(ctx, p, input);
  if (page.isErr()) {
    return page;
  }
  return Result.ok({
    accountId: ctx.accountId,
    canCalculateChanges: true,
    collapseThreads: query.collapseThreads,
    queryState,
    ...page.value,
  });
};

const emailQueryChanges = (args: Args, ctx: MethodContext): MethodResult => {
  const parsed = parseArgs(QueryChangesSchema, args);
  if (parsed.isErr()) {
    return parsed;
  }
  const input = parsed.value;
  // Email/queryChanges reads the whole result in its order.
  const prepared = planQuery(ctx, input, {
    anchored: false,
    position: 0,
    sortsAll: true,
  });
  if (prepared.isErr()) {
    return prepared;
  }
  const { query, compiled } = prepared.value;
  const { collapseThreads, filter, sort } = query;
  // With collapseThreads or a thread-keyword filter or sort, a sibling's change can move an Email
  // that has no Change of its own, so every Email in a touched Thread counts.
  const threadDependent =
    collapseThreads ||
    (filter !== null && hasThreadCondition(filter)) ||
    hasThreadSort(sort ?? []);
  const { sinceQueryState } = input;
  const { view, pageOf } = mailChangesReader("Email")(ctx);
  const threadReader = mailChangesReader("Thread")(ctx);
  const { shares } = ctx;
  const changes = queryChangesAs(
    {
      calculateTotal: input.calculateTotal,
      ctx,
      current: () => emailQueryIds(ctx.db, compiled),
      maxChanges: input.maxChanges,
      sinceQueryState,
      type: "Email",
      widen: threadDependent
        ? ({ touched }) => {
            const threads = new Set(threadsOfEmails(ctx.db, touched));
            const changed = touchedSince(
              ctx.store,
              "Thread",
              sinceQueryState,
              ctx.limits.maxMaxChanges,
              threadReader.view,
              threadReader.pageOf
            );
            if (changed.isErr()) {
              return changed;
            }
            for (const id of changed.value.touched) {
              threads.add(Number(id));
            }
            const siblings = emailsInThreads(ctx.db, threads);
            if (shares === undefined || ctx.sharesOnly !== true) {
              return Result.ok(siblings);
            }
            // A sharee's siblings are only the Emails they see.
            const visible = ctx.store.shareeEmailMailboxes(
              shares,
              siblings.map(Number)
            );
            return Result.ok(siblings.filter((id) => visible.has(Number(id))));
          }
        : undefined,
    },
    view,
    pageOf
  );
  return scanRefused(compiled) ? Result.err(scanTooBroad()) : changes;
};

export const emailQueryMethods = {
  query: emailQuery,
  queryChanges: emailQueryChanges,
};
