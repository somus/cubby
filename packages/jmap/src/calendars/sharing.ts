// What JMAP Sharing (RFC 9670) adds to Calendars and their events (JMAP Calendars 4), as views of
// the store's rights (ADR 0031): `myRights` and `shareWith` rendered from letters, a caller's
// per-Calendar access, their own Participant identities, and whom a CalendarEventNotification is
// for. No rights rule lives here.
import {
  CALENDAR_RIGHTS,
  calendarLetters,
  calendarRights,
  heldOn,
  intersect,
} from "@cubby/store";
import type {
  CalendarAccess,
  CalendarRights,
  NotificationAuthor,
  NotificationReader,
  ParticipantIdentityView,
  ShareAccess,
} from "@cubby/store";

import { ceilingOf } from "../core/permissions";
import { rightsPerObject } from "../core/share-with";
import type { SharedType } from "../core/share-with";
import type { MethodContext } from "../core/types";
import { subscriberOf } from "../mail/common";
import type { ChangesReader } from "../mail/common";

/** What the calendar views read of a call: an Account binding, or a copy's source. */
export type CalendarCtx = Pick<MethodContext, "store" | "subscriber"> &
  Partial<
    Pick<
      MethodContext,
      "caller" | "role" | "shares" | "sharesOnly" | "sharedAccount"
    >
  >;

type Ctx = CalendarCtx;

/** A caller's own calendar addresses as `mailto:` URIs, from the Addresses the edge named. */
const ownAddressesOf = (
  ctx: Partial<Pick<MethodContext, "caller">>
): string[] =>
  (ctx.caller?.addresses ?? []).map((address) => `mailto:${address}`);

/** The largest prime below 2^31, the modulus of `textHash`. */
const MODULUS = 2_147_483_647;

/**
 * A short, stable hash of a string in base 36 (a polynomial one modulo a prime): the id of a
 * sharee's Participant identity and the state of their list, which no table holds.
 */
export const textHash = (text: string): string => {
  let hash = 0;
  for (const char of text) {
    hash = (hash * 31 + (char.codePointAt(0) ?? 0)) % MODULUS;
  }
  return hash.toString(36);
};

/**
 * The Participant identities in this Account of a caller with per-Calendar rights (`rightsPerObject`):
 * their own Addresses, never the owner's Identities (JMAP Calendars 3: the set "depends on the
 * authenticated user"; docs/jmap-conformance.md item CAL8). Each id is derived from the address; the Primary
 * Address is the default.
 */
export const shareeIdentities = (
  ctx: Partial<Pick<MethodContext, "caller">>
): ParticipantIdentityView[] => {
  const addresses = ctx.caller?.addresses ?? [];
  const primary = ctx.caller?.email?.toLowerCase() ?? addresses[0];
  const seen = new Set<string>();
  return addresses.map((address) => {
    let id = `s${textHash(address.toLowerCase())}`;
    while (seen.has(id)) {
      id = `${id}x`;
    }
    seen.add(id);
    return {
      calendarAddress: `mailto:${address}`,
      id,
      isDefault: address.toLowerCase() === primary?.toLowerCase(),
      name: ctx.caller?.name ?? address,
    };
  });
};

/** The calendar addresses a caller writes events as: their Participant identities'. */
const identityAddresses = (ctx: Ctx): string[] =>
  rightsPerObject(ctx)
    ? ownAddressesOf(ctx)
    : ctx.store
        .listParticipantIdentities(subscriberOf(ctx))
        .map((identity) => identity.calendarAddress);

const accessCache = new WeakMap<ShareAccess, CalendarAccess>();

/**
 * A caller's access Calendar by Calendar (`rightsPerObject`), read once per call; undefined for one
 * whose Role decides.
 */
export const calendarAccess = (ctx: Ctx): CalendarAccess | undefined => {
  const { shares } = ctx;
  if (shares === undefined || !rightsPerObject(ctx)) {
    return undefined;
  }
  const cached = accessCache.get(shares);
  if (cached) {
    return cached;
  }
  const access = ctx.store.calendarAccess(
    ctx.sharesOnly === true ? null : (ctx.role ?? null),
    shares,
    identityAddresses(ctx)
  );
  accessCache.set(shares, access);
  return access;
};

/**
 * The caller's CalendarRights on a Calendar: their Role's (none with shares alone) and their
 * share's, within a restricted app password's ceiling (`ceilingOf`, ADR 0065). `mayShare` holds
 * only while the Operator lets Users share (`sharing.objects`); the default Calendar cannot be
 * destroyed (CAL1).
 */
export const calendarRightsOf = (
  ctx: Pick<
    MethodContext,
    "allow" | "role" | "shares" | "sharesOnly" | "sharing"
  >,
  calendarId: string,
  isDefault: boolean
): CalendarRights => {
  const held = heldOn(
    ctx.sharesOnly === true ? null : ctx.role,
    ctx.shares ?? null,
    "Calendar",
    calendarId
  );
  const rights = calendarRights(
    ctx.allow === undefined
      ? held
      : intersect(held, ceilingOf("Calendar", ctx.allow)),
    isDefault
  );
  return ctx.sharing?.enabled === true
    ? rights
    : { ...rights, mayShare: false };
};

/**
 * Calendars as `shareWith` shares them: JMAP Calendars 4's eight CalendarRights, each sharee's as
 * granted, so Bulwark's presets match on the default Calendar too, where no one has `mayDelete`
 * (docs/jmap-conformance.md CAL1).
 */
export const CALENDARS_SHARED: SharedType = {
  isDefault: () => false,
  letters: calendarLetters,
  mayShareNew: (ctx) => calendarRightsOf(ctx, "", false).mayShare,
  render: (letters) => calendarRights(letters, false),
  rights: CALENDAR_RIGHTS,
  shares: (ctx) => ctx.store.calendarShares(),
  write: (ctx, id, requests, context) =>
    ctx.store.setCalendarShares(id, requests, context),
};

/**
 * Whose Calendar or CalendarEvent changes a call takes, and how they are read: a caller with
 * per-Calendar rights is told only of the Calendars they read (`shareeCalendarChangesSince`),
 * every other caller of the type's Changes as their Subscriber sees them.
 */
export const calendarChangesReader =
  (type: "Calendar" | "CalendarEvent") =>
  (ctx: MethodContext): ChangesReader => {
    const access = calendarAccess(ctx);
    const userId = subscriberOf(ctx);
    return access === undefined || userId === null
      ? { view: userId }
      : {
          pageOf: (since, size) =>
            ctx.store.shareeCalendarChangesSince(
              type,
              since,
              size,
              userId,
              access
            ),
          view: userId,
        };
  };

/** Who reads CalendarEventNotifications in this call (JMAP Calendars 7). */
export const notificationReader = (ctx: Ctx): NotificationReader => {
  const subscriber = subscriberOf(ctx);
  const access = calendarAccess(ctx);
  return {
    calendars: access === undefined ? null : [...access.readable],
    key: subscriber ?? "",
    owner: subscriber === null,
  };
};

/** The caller as a CalendarEventNotification names who made a change. */
export const authorOf = (ctx: Ctx): NotificationAuthor | undefined => {
  const { caller } = ctx;
  if (caller === undefined) {
    return undefined;
  }
  return {
    calendarAddress: caller.email === null ? null : `mailto:${caller.email}`,
    email: caller.email,
    name: caller.name,
    principalId: caller.principalId,
  };
};
