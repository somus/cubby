// What JMAP Calendars 4's event rights read of an event: who owns it, and whether a change is one
// `mayRSVP` allows. The store decides a sharee's write with them (ADR 0031); the rules live here,
// below every protocol, as the iTIP ones do.
import { isOccurrence, LIMITS } from "./expand";
import type { JSCalendarEvent } from "./jscalendar";
import { canonical, isObject } from "./json-checks";
import { pointerTokens } from "./patch";
import { Meter } from "./rrule";
import { isOwner } from "./views";

/** Whether a participant is one of the User's Participant identities (JMAP Calendars 3). */
const isOneOf = (participant: unknown, addresses: ReadonlySet<string>) =>
  isObject(participant) &&
  typeof participant.calendarAddress === "string" &&
  addresses.has(participant.calendarAddress.toLowerCase());

const participantsOf = (event: JSCalendarEvent): Record<string, unknown> =>
  isObject(event.participants) ? event.participants : {};

/**
 * Whether `mayWriteOwn` lets the User write the event (JMAP Calendars 4): they are an owner of it,
 * a participant with the owner role at one of their addresses, or it has no owner at all.
 */
export const writesAsOwner = (
  event: JSCalendarEvent,
  addresses: ReadonlySet<string>
): boolean => {
  const owners = Object.values(participantsOf(event)).filter(isOwner);
  return (
    owners.length === 0 || owners.some((owner) => isOneOf(owner, addresses))
  );
};

/** The participant properties `mayRSVP` lets a User change of their own participants. */
const RSVP_FIELDS: ReadonlySet<string> = new Set([
  "participationStatus",
  "expectReply",
  "scheduleSequence",
  "scheduleUpdated",
]);

/** A participant without what `mayRSVP` changes. */
const withoutReply = (participant: unknown): string =>
  canonical(
    isObject(participant)
      ? Object.fromEntries(
          Object.entries(participant).filter(([name]) => !RSVP_FIELDS.has(name))
        )
      : participant
  );

/**
 * Whether a participant `after` adds is one `mayRSVP` lets the User add: themselves, when the event
 * has `mayInviteSelf`, or anyone, when it has `mayInviteOthers` and they are a participant already;
 * either way without roles.
 */
const mayAdd = (
  participant: unknown,
  before: JSCalendarEvent,
  addresses: ReadonlySet<string>
): boolean => {
  if (!isObject(participant) || participant.roles !== undefined) {
    return false;
  }
  if (isOneOf(participant, addresses)) {
    return (
      before.mayInviteSelf === true ||
      (before.mayInviteOthers === true &&
        Object.values(participantsOf(before)).some((p) =>
          isOneOf(p, addresses)
        ))
    );
  }
  return (
    before.mayInviteOthers === true &&
    Object.values(participantsOf(before)).some((p) => isOneOf(p, addresses))
  );
};

/** Whether the base participants differ only as `mayRSVP` allows. */
const participantsAllowed = (
  before: JSCalendarEvent,
  after: JSCalendarEvent,
  addresses: ReadonlySet<string>
): boolean => {
  const old = participantsOf(before);
  const next = participantsOf(after);
  if (Object.keys(old).some((id) => !Object.hasOwn(next, id))) {
    return false;
  }
  return Object.entries(next).every(([id, participant]) => {
    if (!Object.hasOwn(old, id)) {
      return mayAdd(participant, before, addresses);
    }
    const was = old[id];
    return isOneOf(was, addresses)
      ? withoutReply(was) === withoutReply(participant)
      : canonical(was) === canonical(participant);
  });
};

/** Whether an override pointer is one `mayRSVP` lets the User change: a reply of their own. */
const isOwnReply = (
  pointer: string,
  before: JSCalendarEvent,
  addresses: ReadonlySet<string>
): boolean => {
  const [first, id, field, ...rest] = pointerTokens(pointer);
  return (
    first === "participants" &&
    rest.length === 0 &&
    field !== undefined &&
    RSVP_FIELDS.has(field) &&
    isOneOf(participantsOf(before)[id ?? ""], addresses)
  );
};

const overridesOf = (event: JSCalendarEvent): Record<string, unknown> =>
  isObject(event.recurrenceOverrides) ? event.recurrenceOverrides : {};

/** An override patch, or none (undefined); null for anything else, which no reply may touch. */
const patchOf = (value: unknown): Record<string, unknown> | null => {
  if (value === undefined) {
    return {};
  }
  return isObject(value) ? value : null;
};

/** Whether two patches of one override differ only by the User's own replies. */
const onlyOwnReplies = (
  was: Record<string, unknown>,
  now: Record<string, unknown>,
  before: JSCalendarEvent,
  addresses: ReadonlySet<string>
): boolean =>
  [...new Set([...Object.keys(was), ...Object.keys(now)])].every(
    (pointer) =>
      canonical(was[pointer]) === canonical(now[pointer]) ||
      isOwnReply(pointer, before, addresses)
  );

/**
 * Whether the overrides differ only by the User's own replies; a new override is allowed only on an
 * occurrence the event already makes, so a reply cannot add one.
 */
const overridesAllowed = (
  before: JSCalendarEvent,
  after: JSCalendarEvent,
  addresses: ReadonlySet<string>
): boolean => {
  const old = overridesOf(before);
  const next = overridesOf(after);
  const meter = new Meter(LIMITS.candidatesPerEvent);
  return [...new Set([...Object.keys(old), ...Object.keys(next)])].every(
    (key) => {
      if (canonical(old[key]) === canonical(next[key])) {
        return true;
      }
      const was = patchOf(old[key]);
      const now = patchOf(next[key]);
      return (
        was !== null &&
        now !== null &&
        (Object.hasOwn(old, key) ||
          isOccurrence(before, key, meter) === true) &&
        onlyOwnReplies(was, now, before, addresses)
      );
    }
  );
};

/** The event without what `rsvpOnly` compares apart, nor its `updated`. */
const rest = (event: JSCalendarEvent): string =>
  canonical(
    Object.fromEntries(
      Object.entries(event).filter(
        ([name]) =>
          !["participants", "recurrenceOverrides", "updated"].includes(name)
      )
    )
  );

/**
 * Whether `after` differs from `before` only as JMAP Calendars 4's `mayRSVP` allows: the reply
 * properties of the User's own participants (their Participant identities, `addresses`, lowercased
 * calendar addresses), in the event or one occurrence, and the participants `mayInviteSelf` or
 * `mayInviteOthers` lets them add.
 */
export const rsvpOnly = (
  before: JSCalendarEvent,
  after: JSCalendarEvent,
  addresses: ReadonlySet<string>
): boolean =>
  rest(before) === rest(after) &&
  participantsAllowed(before, after, addresses) &&
  overridesAllowed(before, after, addresses);
