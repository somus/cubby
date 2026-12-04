// ShareNotification/get, /changes, /query, /queryChanges and /set (RFC 9670 §5) over the
// notifications the store keeps for this Account's Principal (ADR 0031). They are the Personal
// Account owner's: on any other Account, or for anyone else, the methods are not supported.
import { Result } from "@cubby/result";
import type { ShareNotificationView } from "@cubby/store";
import { z } from "zod";

import { fromTagged, jmapError } from "../core/errors";
import type { JmapError } from "../core/errors";
import type { Args, MethodContext, MethodResult } from "../core/types";
import {
  changesHandler,
  destroyEach,
  getArgsOf,
  listFound,
  parseArgs,
  pick,
  refusedEach,
  SET_ARGS,
  setResponse,
  startWriteSet,
  stateOf,
  subscriberOf,
  utcDate,
} from "../mail/common";
import {
  PagingArgs,
  pageList,
  QueryChangesArgs,
  queryChanges,
} from "../mail/paging";
import {
  queried,
  SHARE_NOTIFICATION_PROPERTIES,
  SHARE_NOTIFICATION_QUERY,
} from "./principal";

const TYPE = "ShareNotification";

/** The owner's own notifications; anyone else calling is told the Account does not do this. */
const ownerOnly = (ctx: MethodContext): Result<void, JmapError> =>
  subscriberOf(ctx) === null && ctx.sharesOnly !== true
    ? Result.ok()
    : Result.err(jmapError("accountNotSupportedByMethod"));

const render = (notice: ShareNotificationView): Record<string, unknown> => ({
  changedBy: notice.changedBy,
  created: utcDate(notice.created),
  id: notice.id,
  name: notice.name,
  newRights: notice.newRights,
  objectAccountId: notice.objectAccountId,
  objectId: notice.objectId,
  objectType: notice.objectType,
  oldRights: notice.oldRights,
});

/** Every notification rendered, oldest first, as the query surface reads them. */
const listing = (ctx: MethodContext) => ({
  accountId: ctx.accountId,
  limits: ctx.limits,
  objects: ctx.store.listShareNotifications().map(render),
  state: stateOf(ctx.store, TYPE),
});

const get = (args: Args, ctx: MethodContext): MethodResult => {
  const allowed = ownerOnly(ctx);
  if (allowed.isErr()) {
    return allowed;
  }
  const parsed = getArgsOf(args, ctx, SHARE_NOTIFICATION_PROPERTIES);
  if (parsed.isErr()) {
    return parsed;
  }
  const { ids, properties } = parsed.value;
  const { objects, state } = listing(ctx);
  const all = new Map(objects.map((object) => [String(object.id), object]));
  const asked = ids ?? [...all.keys()];
  if (asked.length > ctx.limits.maxObjectsInGet) {
    return Result.err(
      jmapError(
        "requestTooLarge",
        `more than ${ctx.limits.maxObjectsInGet} share notifications; ask for ids`
      )
    );
  }
  const found = listFound(
    ctx,
    asked,
    (id) => all.get(id),
    (object) => pick(object, properties ?? [...SHARE_NOTIFICATION_PROPERTIES])
  );
  return Result.ok({ accountId: ctx.accountId, ...found, state });
};

const changes = (args: Args, ctx: MethodContext): MethodResult => {
  const allowed = ownerOnly(ctx);
  return allowed.isErr() ? allowed : changesHandler(TYPE)(args, ctx);
};

/** The owner's notifications the filter matches, in the sort's order, and the current state. */
const matched = (
  args: Args,
  ctx: MethodContext,
  extra: typeof PagingArgs | typeof QueryChangesArgs
) =>
  ownerOnly(ctx).andThen(() => {
    const current = listing(ctx);
    return queried(SHARE_NOTIFICATION_QUERY, args, current, extra).map(
      (found) => ({ ...found, state: current.state })
    );
  });

const query = (args: Args, ctx: MethodContext): MethodResult => {
  const found = matched(args, ctx, PagingArgs);
  if (found.isErr()) {
    return found;
  }
  const page = pageList(found.value.ids, found.value.input, ctx.limits);
  return page.isErr()
    ? page
    : Result.ok({
        accountId: ctx.accountId,
        canCalculateChanges: true,
        queryState: found.value.state,
        ...page.value,
      });
};

const queryChangesMethod = (args: Args, ctx: MethodContext): MethodResult => {
  const found = matched(args, ctx, QueryChangesArgs);
  if (found.isErr()) {
    return found;
  }
  const input = found.value.input as {
    calculateTotal?: boolean;
    maxChanges?: number | null;
    sinceQueryState: string;
  };
  return queryChanges({
    calculateTotal: input.calculateTotal,
    ctx,
    current: () => found.value.ids,
    maxChanges: input.maxChanges,
    sinceQueryState: input.sinceQueryState,
    type: TYPE,
  });
};

/** RFC 9670 §5.3: the server makes notifications; a client may only destroy them. */
const set = (args: Args, ctx: MethodContext): MethodResult => {
  const allowed = ownerOnly(ctx);
  if (allowed.isErr()) {
    return allowed;
  }
  const parsed = parseArgs(z.object(SET_ARGS), args);
  if (parsed.isErr()) {
    return parsed;
  }
  const { create, update, destroy } = parsed.value;
  const oldState = startWriteSet(ctx, TYPE, parsed.value, true);
  if (oldState.isErr()) {
    return oldState;
  }
  const destroys = destroyEach(ctx, destroy, (id) => {
    const destroyed = ctx.store.destroyShareNotification(id);
    return destroyed.isErr()
      ? Result.err(fromTagged(destroyed.error))
      : Result.ok();
  });
  return Result.ok(
    setResponse({
      accountId: ctx.accountId,
      created: null,
      newState: stateOf(ctx.store, TYPE),
      oldState: oldState.value,
      updated: null,
      ...refusedEach(
        { create, update },
        jmapError(
          "forbidden",
          "share notifications are made by the server, and only destroyed"
        )
      ),
      ...destroys,
    })
  );
};

export const shareNotificationMethods = {
  changes,
  get,
  query,
  queryChanges: queryChangesMethod,
  set,
};
