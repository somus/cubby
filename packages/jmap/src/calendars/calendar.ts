// Calendar/get, /changes and /set (JMAP Calendars §4) over the store's Calendars (ADR 0027), with
// `shareWith` and `myRights` as views of the store's Object shares (RFC 9670, ADR 0031).
import { Forbidden, NotFound, Result } from "@cubby/result";
import { AVAILABILITY, readableCalendars } from "@cubby/store";
import type {
  CalendarInput,
  CalendarPatch,
  CalendarView,
  Letters,
} from "@cubby/store";
import { z } from "zod";

import {
  newShares,
  sharedGet,
  shareWithOf,
  shareWithSpec,
  rightsPerObject,
} from "../core/share-with";
import type { MethodContext } from "../core/types";
import { collectionSet } from "../mail/collection";
import { changesHandler, subscriberOf, UnsignedInt } from "../mail/common";
import { eventViewer } from "./calendar-event";
import {
  calendarAccess,
  calendarChangesReader,
  calendarRightsOf,
  CALENDARS_SHARED,
} from "./sharing";

export const CALENDARS = "urn:ietf:params:jmap:calendars";
export const CALENDARS_PARSE = "urn:ietf:params:jmap:calendars:parse";

const PROPERTIES = new Set([
  "id",
  "name",
  "description",
  "color",
  "sortOrder",
  "isSubscribed",
  "isVisible",
  "isDefault",
  "includeInAvailability",
  "defaultAlertsWithTime",
  "defaultAlertsWithoutTime",
  "timeZone",
  "shareWith",
  "myRights",
]);

/** A Grant holder on a Shared Account, subscribed to its Calendars by default (CAL2); no sharee. */
const subscribedByDefault = (ctx: MethodContext): boolean =>
  ctx.sharedAccount === true && ctx.sharesOnly !== true;

/**
 * The Calendars the caller sees, as they have them: every one for the owner and a Grant holder;
 * for a caller with per-Calendar rights only those they read (`mayReadItems`), since one shared
 * for free/busy alone "MUST NOT be returned" (JMAP Calendars 4.1).
 */
const visibleCalendars = (ctx: MethodContext): CalendarView[] => {
  const all = ctx.store.listCalendars(
    subscriberOf(ctx),
    subscribedByDefault(ctx)
  );
  const access = calendarAccess(ctx);
  return access === undefined ? all : readableCalendars(all, access);
};

/** A Calendar the caller sees, or null for one they cannot. */
const calendarFor = (ctx: MethodContext, id: string): CalendarView | null => {
  const calendar = ctx.store.getCalendar(
    id,
    subscriberOf(ctx),
    subscribedByDefault(ctx)
  );
  const access = calendarAccess(ctx);
  return calendar !== null &&
    (access === undefined || access.readable.has(Number(id)))
    ? calendar
    : null;
};

const render = (
  calendar: CalendarView,
  ctx: MethodContext,
  shares: ReadonlyMap<string, Map<string, Letters>> | null
): Record<string, unknown> => ({
  ...calendar,
  myRights: calendarRightsOf(ctx, calendar.id, calendar.isDefault),
  shareWith: shareWithOf(
    CALENDARS_SHARED,
    shares?.get(calendar.id),
    calendar.isDefault
  ),
});

const calendarGet = sharedGet({
  known: PROPERTIES,
  list: visibleCalendars,
  render,
  shared: CALENDARS_SHARED,
  type: "Calendar",
  view: subscriberOf,
});

/** A default-alert map: the store checks each Alert. */
const Alerts = z.record(z.string(), z.unknown()).nullable().optional();
const Mutable = {
  color: z.string().nullable().optional(),
  defaultAlertsWithTime: Alerts,
  defaultAlertsWithoutTime: Alerts,
  description: z.string().nullable().optional(),
  includeInAvailability: z.enum(AVAILABILITY).optional(),
  isSubscribed: z.boolean().optional(),
  isVisible: z.boolean().optional(),
  timeZone: z.string().nullable().optional(),
};
const CreateObject = z.strictObject({
  name: z.string(),
  sortOrder: UnsignedInt.optional(),
  ...Mutable,
});
// In a PatchObject a null sets a property to its default (RFC 8620 §5.3): 0, true and "all".
const PatchObject = z.strictObject({
  includeInAvailability: z
    .enum(AVAILABILITY)
    .nullable()
    .transform((value) => value ?? "all")
    .optional(),
  isSubscribed: z
    .boolean()
    .nullable()
    .transform((value) => value ?? true)
    .optional(),
  isVisible: z
    .boolean()
    .nullable()
    .transform((value) => value ?? true)
    .optional(),
  name: z.string().optional(),
  sortOrder: UnsignedInt.nullable()
    .transform((value) => value ?? 0)
    .optional(),
  ...Object.fromEntries(
    Object.entries(Mutable).filter(
      ([name]) =>
        !["includeInAvailability", "isSubscribed", "isVisible"].includes(name)
    )
  ),
});

/**
 * A caller with per-Calendar rights destroys only a Calendar they see, holding `mayDelete`; the
 * store keeps any event they could not destroy one by one (`calendarHasEvent`).
 */
const destroyRefusal = (
  ctx: MethodContext,
  id: string
): Forbidden | NotFound | null => {
  const calendar = calendarFor(ctx, id);
  if (!calendar) {
    return new NotFound({ description: `Calendar ${id} not found` });
  }
  return calendarRightsOf(ctx, id, calendar.isDefault).mayDelete
    ? null
    : new Forbidden({
        description: "destroying this calendar needs mayDelete",
      });
};

/** Calendar/set (JMAP Calendars 4.3): `onDestroyRemoveEvents`, `onSuccessSetIsDefault`, `shareWith`. */
const calendarSet = collectionSet<CalendarView>({
  clientSet: [
    "description",
    "color",
    "sortOrder",
    "isSubscribed",
    "isVisible",
    "includeInAvailability",
    "timeZone",
    "defaultAlertsWithTime",
    "defaultAlertsWithoutTime",
  ],
  create: (ctx, input, shares) =>
    rightsPerObject(ctx)
      ? Result.err(
          new Forbidden({
            description: "creating a calendar needs the member or admin Role",
          })
        )
      : ctx.store.createCalendar(
          input as unknown as CalendarInput,
          subscriberOf(ctx),
          newShares(CALENDARS_SHARED, ctx, shares)
        ),
  createSchema: CreateObject,
  destroy: (ctx, id, removeEvents) => {
    const refused = rightsPerObject(ctx) ? destroyRefusal(ctx, id) : null;
    return refused
      ? Result.err(refused)
      : ctx.store.destroyCalendar(
          id,
          removeEvents,
          eventViewer(ctx),
          ctx.sharing?.actor
        );
  },
  get: calendarFor,
  // JMAP Calendars 4.3: anyone subscribed sets these, each User their own.
  ownProperties: [
    "name",
    "color",
    "sortOrder",
    "isSubscribed",
    "isVisible",
    "timeZone",
    "includeInAvailability",
    "defaultAlertsWithTime",
    "defaultAlertsWithoutTime",
  ],
  patchSchema: PatchObject,
  removeArgument: "onDestroyRemoveEvents",
  // Only the server-set properties are compared against it, so the shares are not read.
  render: (calendar, ctx) => render(calendar, ctx, null),
  rights: (isDefault, ctx) => calendarRightsOf(ctx, "", isDefault),
  rightsPerObject,
  serverSet: ["id", "isDefault", "myRights"],
  setDefault: (ctx, id) =>
    rightsPerObject(ctx)
      ? Result.err(
          new Forbidden({
            description:
              "changing the default calendar needs the member or admin Role",
          })
        )
      : ctx.store.setDefaultCalendar(id),
  shareWith: shareWithSpec(CALENDARS_SHARED),
  type: "Calendar",
  // An admin of a Shared Account names, colors and zones the Calendar for every User without their
  // own value (CAL2).
  update: (ctx, id, patch) =>
    ctx.store.updateCalendar(
      id,
      patch as CalendarPatch,
      subscriberOf(ctx),
      ctx.role === "admin" && ctx.sharedAccount === true,
      subscribedByDefault(ctx)
    ),
});

export const calendarMethods = {
  changes: changesHandler("Calendar", {}, calendarChangesReader("Calendar")),
  get: calendarGet,
  set: calendarSet,
};
