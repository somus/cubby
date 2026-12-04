// ParticipantIdentity/get, /changes and /set (JMAP Calendars §3), and CalendarEventNotification
// (§7): the notifications of changes made by Users other than the Account's owner (ADR 0027,
// ADR 0031).
import { formatUtc, parseUtc } from "@cubby/calendar";
import { Result } from "@cubby/result";
import type {
  CalendarNotificationView,
  NotificationHead,
  ParticipantIdentityView,
} from "@cubby/store";
import { z } from "zod";

import { jmapError } from "../core/errors";
import { rightsPerObject } from "../core/share-with";
import type { Args, MethodContext, MethodResult } from "../core/types";
import {
  changesHandler,
  destroyEach,
  Id,
  IdRef,
  listedGet,
  listFound,
  parseArgs,
  parseGet,
  GetArgs,
  refusedEach,
  resolveId,
  SET_ARGS,
  setResponse,
  startWriteSet,
  stateOf,
  subscriberOf,
  wire,
} from "../mail/common";
import {
  PagingArgs,
  pageList,
  QueryChangesArgs,
  queryChangesAs,
} from "../mail/paging";
import { viewerOf } from "./calendar-event";
import { hideNotificationAttendees } from "./event-view";
import type { Viewer } from "./event-view";
import { notificationReader, shareeIdentities, textHash } from "./sharing";

const PROPERTIES = new Set(["id", "name", "calendarAddress", "isDefault"]);

/**
 * A sharee's ParticipantIdentity state: their identities are their own Addresses, which no Change
 * of this Account records, so the state is a hash of what they see (JMAP Calendars 3.2: the state
 * "MUST reflect that user's view").
 */
const shareeState = (identities: readonly ParticipantIdentityView[]): string =>
  `s${textHash(JSON.stringify(identities))}`;

const listedIdentities = listedGet<ParticipantIdentityView>({
  known: PROPERTIES,
  list: (ctx) => ctx.store.listParticipantIdentities(subscriberOf(ctx)),
  render: (identity) => ({ ...identity }),
  type: "ParticipantIdentity",
});

/**
 * ParticipantIdentity/get: the Account's identities, or a sharee's own (conformance item CAL8),
 * never the owner's.
 */
const participantIdentityGet = (
  args: Args,
  ctx: MethodContext
): MethodResult => {
  if (!rightsPerObject(ctx)) {
    return listedIdentities(args, ctx);
  }
  const identities = shareeIdentities(ctx);
  return listedGet<ParticipantIdentityView>({
    known: PROPERTIES,
    list: () => identities,
    render: (identity) => ({ ...identity }),
    type: "ParticipantIdentity",
  })(args, ctx).map((answer) => ({
    ...answer,
    state: shareeState(identities),
  }));
};

const identityChanges = changesHandler("ParticipantIdentity");

/** ParticipantIdentity/changes: a sharee's state is known only as it is now. */
const participantIdentityChanges = (
  args: Args,
  ctx: MethodContext
): MethodResult => {
  if (!rightsPerObject(ctx)) {
    return identityChanges(args, ctx);
  }
  const parsed = parseArgs(
    z.object({ accountId: Id, sinceState: z.string() }).passthrough(),
    args
  );
  if (parsed.isErr()) {
    return parsed;
  }
  const state = shareeState(shareeIdentities(ctx));
  return parsed.value.sinceState === state
    ? Result.ok({
        accountId: ctx.accountId,
        created: [],
        destroyed: [],
        hasMoreChanges: false,
        newState: state,
        oldState: state,
        updated: [],
      })
    : Result.err(
        jmapError(
          "cannotCalculateChanges",
          "a sharee's identities are known only as they are now"
        )
      );
};

const forbidden = () =>
  jmapError(
    "forbidden",
    "participant identities follow the Account's Identities, which only an admin manages"
  );

/**
 * Participant identities are derived from the Identities (S7), so a create, update or destroy is
 * `forbidden` (§3.3 allows this for identities "configured out of band"); `onSuccessSetIsDefault`
 * sets the caller's own default. A sharee's default is their Primary Address, and their
 * `onSuccessSetIsDefault` is ignored, as §3.3 allows for a change not permitted.
 */
const participantIdentitySet = (
  args: Args,
  ctx: MethodContext
): MethodResult => {
  const parsed = parseArgs(
    z.object({
      ...SET_ARGS,
      onSuccessSetIsDefault: IdRef.nullable().optional(),
    }),
    args
  );
  if (parsed.isErr()) {
    return parsed;
  }
  const { create, update, destroy, onSuccessSetIsDefault } = parsed.value;
  const sharee = rightsPerObject(ctx);
  const oldState = sharee
    ? Result.ok(shareeState(shareeIdentities(ctx)))
    : startWriteSet(ctx, "ParticipantIdentity", parsed.value);
  if (oldState.isErr()) {
    return oldState;
  }
  const refused = refusedEach({ create, destroy, update }, forbidden());
  const failed = Object.values(refused).some(
    (map) => Object.keys(map).length > 0
  );
  const target = onSuccessSetIsDefault
    ? resolveId(ctx, onSuccessSetIsDefault)
    : null;
  // §3.3: an id not found is ignored, and the current default stays.
  const changed =
    failed || target === null || sharee
      ? []
      : ctx.store
          .setDefaultParticipantIdentity(subscriberOf(ctx), target)
          .unwrapOr([]);
  const updated = Object.fromEntries(
    changed.map((id) => [id, { isDefault: id === target }])
  );
  return Result.ok(
    setResponse({
      accountId: ctx.accountId,
      created: null,
      destroyed: null,
      newState: sharee
        ? oldState.value
        : stateOf(ctx.store, "ParticipantIdentity"),
      ...refused,
      oldState: oldState.value,
      updated,
    })
  );
};

export const participantIdentityMethods = {
  changes: participantIdentityChanges,
  get: participantIdentityGet,
  set: participantIdentitySet,
};

const NOTIFICATION_PROPERTIES = new Set([
  "id",
  "created",
  "changedBy",
  "comment",
  "type",
  "calendarEventId",
  "isDraft",
  "event",
  "eventPatch",
]);

/**
 * A notification as /get answers it, as the caller may see it (`hideNotificationAttendees`):
 * `isDraft` for created and updated, `eventPatch` for updated.
 */
const renderNotification = (
  viewer: () => Viewer,
  notification: CalendarNotificationView
): Record<string, unknown> => {
  const {
    isDraft,
    eventPatch,
    created,
    calendarId: _calendar,
    ...rest
  } = hideNotificationAttendees(viewer, notification);
  return {
    ...rest,
    created: formatUtc(created),
    ...(notification.type === "destroyed" ? {} : { isDraft }),
    ...(notification.type === "updated" ? { eventPatch } : {}),
  };
};

/** CalendarEventNotification/get (7.1): the notifications the caller sees. */
const notificationGet = (args: Args, ctx: MethodContext): MethodResult => {
  const reader = notificationReader(ctx);
  const parsed = parseGet(
    GetArgs,
    args,
    ctx,
    () => ctx.store.calendarNotificationHeads(reader).map((head) => head.id),
    "notifications"
  );
  if (parsed.isErr()) {
    return parsed;
  }
  const { asked, input } = parsed.value;
  const unknown = (input.properties ?? []).find(
    (name) => !NOTIFICATION_PROPERTIES.has(name)
  );
  if (unknown !== undefined) {
    return Result.err(
      jmapError("invalidArguments", `unknown property ${unknown}`)
    );
  }
  let viewer: Viewer | undefined;
  const viewerOnce = () => {
    viewer ??= viewerOf(ctx);
    return viewer;
  };
  const read = ctx.store.calendarNotifications(
    reader,
    asked.flatMap((raw) => resolveId(ctx, raw) ?? [])
  );
  const found = listFound(
    ctx,
    asked,
    (id) => read.get(id),
    (notification) => {
      const shown = renderNotification(viewerOnce, notification);
      return input.properties
        ? Object.fromEntries(
            ["id", ...input.properties]
              .filter((name) => shown[name] !== undefined)
              .map((name) => [name, shown[name]])
          )
        : shown;
    }
  );
  return Result.ok({
    accountId: ctx.accountId,
    ...found,
    state: stateOf(ctx.store, "CalendarEventNotification", subscriberOf(ctx)),
  });
};

/**
 * The changes of the notifications the caller sees: the owner's are the type's own; anyone
 * else's are kept to what they see now and what they dismissed (`notificationChangesSince`).
 */
const notificationPager = (ctx: MethodContext) => {
  const reader = notificationReader(ctx);
  return reader.owner
    ? undefined
    : (
        since: Parameters<MethodContext["store"]["changesSince"]>[1],
        size: number
      ) => ctx.store.notificationChangesSince(since, size, reader);
};

const notificationChanges = changesHandler(
  "CalendarEventNotification",
  {},
  (ctx) => {
    const pageOf = notificationPager(ctx);
    return pageOf === undefined
      ? { view: subscriberOf(ctx) }
      : { pageOf, view: subscriberOf(ctx) };
  }
);

/** §7.3: only destroy is supported, and it dismisses the notification for the caller alone. */
const notificationSet = (args: Args, ctx: MethodContext): MethodResult => {
  const parsed = parseArgs(z.object(SET_ARGS), args);
  if (parsed.isErr()) {
    return parsed;
  }
  const view = subscriberOf(ctx);
  // Anyone who sees a notification may dismiss it for themselves, a reader too.
  const oldState = startWriteSet(
    ctx,
    "CalendarEventNotification",
    parsed.value,
    true,
    view
  );
  if (oldState.isErr()) {
    return oldState;
  }
  const { create, update, destroy } = parsed.value;
  const refused = jmapError(
    "forbidden",
    "notifications are made by the server, and only destroyed"
  );
  const reader = notificationReader(ctx);
  const destroys = destroyEach(ctx, destroy, (id) =>
    wire(ctx.store.dismissCalendarNotification(reader, id))
  );
  return Result.ok(
    setResponse({
      accountId: ctx.accountId,
      created: null,
      newState: stateOf(ctx.store, "CalendarEventNotification", view),
      oldState: oldState.value,
      updated: null,
      ...refusedEach({ create, update }, refused),
      ...destroys,
    })
  );
};

/** A UTCDate a FilterCondition bounds `created` by. */
const UtcDate = z
  .string()
  .refine((value) => parseUtc(value) !== null, "must be a UTCDate");
const NotificationFilter = z
  .strictObject({
    after: UtcDate.nullable().optional(),
    before: UtcDate.nullable().optional(),
    calendarEventIds: z.array(Id).nullable().optional(),
    type: z.enum(["created", "updated", "destroyed"]).optional(),
  })
  .nullable()
  .optional();
const NotificationSort = z
  .array(
    z.object({
      isAscending: z.boolean().optional(),
      property: z.literal("created"),
    })
  )
  .nullable()
  .optional();

const FILTER_PROPERTIES = new Set([
  "after",
  "before",
  "calendarEventIds",
  "type",
]);

/** The filter property the server does not know, if any; a FilterOperator's are among them. */
const unknownFilterProperty = (filter: unknown): string | undefined =>
  typeof filter === "object" && filter !== null && !Array.isArray(filter)
    ? Object.keys(filter).find((key) => !FILTER_PROPERTIES.has(key))
    : undefined;

/** The property of the first Comparator that sorts by anything but `created`, if any. */
const unsupportedSortProperty = (sort: unknown): string | undefined =>
  (Array.isArray(sort) ? sort : [])
    .map((raw: unknown) => (raw as { property?: unknown } | null)?.property)
    .find(
      (property): property is string =>
        typeof property === "string" && property !== "created"
    );

/**
 * The arguments of a notification /query or /queryChanges. A filter or sort the server cannot
 * process (RFC 8620 5.5) is refused first: a FilterOperator or an unknown filter property is
 * `unsupportedFilter`, a sort by anything but `created` `unsupportedSort`. A known property with a
 * malformed value stays `invalidArguments`.
 */
const parseNotificationQuery = <S extends z.ZodRawShape>(
  args: Args,
  rest: S
) => {
  const unknown = unknownFilterProperty(args.filter);
  if (unknown !== undefined) {
    return Result.err(
      jmapError("unsupportedFilter", `unknown filter property ${unknown}`)
    );
  }
  const property = unsupportedSortProperty(args.sort);
  if (property !== undefined) {
    return Result.err(
      jmapError("unsupportedSort", `cannot sort by ${property}`)
    );
  }
  return parseArgs(
    z.object({
      accountId: Id,
      filter: NotificationFilter,
      sort: NotificationSort,
      ...rest,
    }),
    args
  );
};

/** Whether a notification meets a FilterCondition (7.4.1); each property left out matches all. */
const matcherOf = (
  filter: NonNullable<z.infer<typeof NotificationFilter>>
): ((head: NotificationHead) => boolean) => {
  const after = parseUtc(filter.after) ?? -Infinity;
  const before = parseUtc(filter.before) ?? Infinity;
  const events = filter.calendarEventIds
    ? new Set(filter.calendarEventIds)
    : null;
  return (head) =>
    head.created >= after &&
    head.created < before &&
    (filter.type ?? head.type) === head.type &&
    (events?.has(head.calendarEventId) ?? true);
};

/** The ids of the notifications the caller sees that match the filter, in the sort's order. */
const queryIds = (
  ctx: MethodContext,
  filter: z.infer<typeof NotificationFilter>,
  sort: z.infer<typeof NotificationSort>
): string[] => {
  const heads = ctx.store.calendarNotificationHeads(notificationReader(ctx));
  const ids = (filter ? heads.filter(matcherOf(filter)) : heads).map(
    (head) => head.id
  );
  return sort?.[0]?.isAscending === false ? ids.toReversed() : ids;
};

const notificationQuery = (args: Args, ctx: MethodContext): MethodResult => {
  const parsed = parseNotificationQuery(args, PagingArgs);
  if (parsed.isErr()) {
    return parsed;
  }
  const queryState = stateOf(
    ctx.store,
    "CalendarEventNotification",
    subscriberOf(ctx)
  );
  const ids = queryIds(ctx, parsed.value.filter, parsed.value.sort);
  const page = pageList(ids, parsed.value, ctx.limits);
  return page.isErr()
    ? page
    : Result.ok({
        accountId: ctx.accountId,
        canCalculateChanges: true,
        queryState,
        ...page.value,
      });
};

const notificationQueryChanges = (
  args: Args,
  ctx: MethodContext
): MethodResult => {
  const parsed = parseNotificationQuery(args, QueryChangesArgs);
  if (parsed.isErr()) {
    return parsed;
  }
  return queryChangesAs(
    {
      calculateTotal: parsed.value.calculateTotal,
      ctx,
      current: () => queryIds(ctx, parsed.value.filter, parsed.value.sort),
      maxChanges: parsed.value.maxChanges,
      sinceQueryState: parsed.value.sinceQueryState,
      type: "CalendarEventNotification",
    },
    subscriberOf(ctx),
    notificationPager(ctx)
  );
};

export const notificationMethods = {
  changes: notificationChanges,
  get: notificationGet,
  query: notificationQuery,
  queryChanges: notificationQueryChanges,
  set: notificationSet,
};
