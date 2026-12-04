// How CalendarEvent/get shows an event (JMAP Calendars 5, 5.7): JMAP's own properties beside the
// stored JSCalendar Event, synthetic ids for server-expanded occurrences, the participant filters,
// and the computed `utcStart` and `utcEnd`.
import {
  formatUtc,
  isObject,
  isOccurrence,
  keepParticipants,
  LIMITS,
  Meter,
  occurrenceEvent,
  occurrencesAmong,
  parseDuration,
  parseLocal,
  timesOf,
  toUtc,
} from "@cubby/calendar";
import type { JSCalendarEvent } from "@cubby/calendar";
import type { CalendarNotificationView, EventRecord } from "@cubby/store";

/** A synthetic id: the base event's id, `_`, and the recurrence id as `YYYYMMDDTHHMMSS`. */
const SYNTHETIC =
  /^(?<base>[1-9]\d{0,15})_(?<y>\d{4})(?<mo>\d{2})(?<d>\d{2})T(?<h>\d{2})(?<mi>\d{2})(?<s>\d{2})$/u;

/** The synthetic id of an occurrence (ADR 0027): stable across edits of other overrides. */
export const syntheticId = (baseId: string, recurrenceId: string): string =>
  `${baseId}_${recurrenceId.replaceAll(/[-:]/gu, "")}`;

/** The base id and recurrence id a synthetic id names, or null for any other id. */
export const parseSyntheticId = (
  id: string
): { baseId: string; recurrenceId: string } | null => {
  const g = SYNTHETIC.exec(id)?.groups;
  if (!g) {
    return null;
  }
  const recurrenceId = `${g.y}-${g.mo}-${g.d}T${g.h}:${g.mi}:${g.s}`;
  return parseLocal(recurrenceId) === null
    ? null
    : { baseId: g.base ?? "", recurrenceId };
};

/** The event's id as stored, for a stored or a synthetic id. */
export const baseIdOf = (id: string): string =>
  parseSyntheticId(id)?.baseId ?? id;

/**
 * Whether an occurrence's recurrence id names one of a recurring event's occurrences, spending
 * `meter`, which one /get or /set call shares: once it is spent, a recurrence id its overrides do
 * not name is no occurrence, so the call's remaining synthetic ids are notFound.
 */
export const hasOccurrence = (
  event: JSCalendarEvent,
  recurrenceId: string,
  meter: Meter
): boolean => isOccurrence(event, recurrenceId, meter) === true;

/** The expansion work one /get or /set call may spend on its synthetic ids. */
export const callMeter = (): Meter => new Meter(LIMITS.candidatesPerQuery);

/** Whether a recurrence id names one of a stored event's occurrences. */
export type OccurrenceCheck = (
  record: EventRecord,
  recurrenceId: string
) => boolean;

/**
 * The check for a /get of `ids`: each base event's synthetic ids are found together, once, when the
 * first is asked (`occurrencesAmong`), all spending `meter`.
 */
export const askedOccurrences = (
  ids: readonly string[],
  meter: Meter
): OccurrenceCheck => {
  const asked = new Map<string, string[]>();
  for (const id of ids) {
    const synthetic = parseSyntheticId(id);
    if (synthetic) {
      const list = asked.get(synthetic.baseId) ?? [];
      list.push(synthetic.recurrenceId);
      asked.set(synthetic.baseId, list);
    }
  }
  const found = new Map<string, Set<string>>();
  return (record, recurrenceId) => {
    const known =
      found.get(record.id) ??
      occurrencesAmong(record.event, asked.get(record.id) ?? [], meter);
    found.set(record.id, known);
    return known.has(recurrenceId);
  };
};

/** What the caller is, for the filters 5.7 asks for. */
export interface Viewer {
  /** The caller's own calendar addresses (their Participant identities), lowercased. */
  addresses: ReadonlySet<string>;
  /**
   * Whether the caller may modify the event (`mayWriteAll`, or `mayWriteOwn` for one they own): if
   * not, `hideAttendees` hides (5.7).
   */
  writes: (record: EventRecord) => boolean;
  isOrigin: (event: JSCalendarEvent) => boolean;
}

/** Whether a participant is an owner or one of the caller's own identities (5.7). */
const ownOrOwner =
  (viewer: Viewer) =>
  (participant: Record<string, unknown>): boolean =>
    (isObject(participant.roles) && participant.roles.owner === true) ||
    (typeof participant.calendarAddress === "string" &&
      viewer.addresses.has(participant.calendarAddress.toLowerCase()));

/**
 * A CalendarEventNotification as the caller may see it: with `hideAttendees` before or after, one
 * who may not modify the event sees, in its event and patch, only owners and themselves (5.7). The
 * viewer is read only then.
 */
export const hideNotificationAttendees = (
  viewerOf: () => Viewer,
  notification: CalendarNotificationView
): CalendarNotificationView => {
  const { event, eventPatch } = notification;
  const record = {
    calendarId: notification.calendarId,
    event,
    id: notification.calendarEventId,
    isDraft: notification.isDraft,
  };
  if (event.hideAttendees !== true && eventPatch?.hideAttendees !== true) {
    return notification;
  }
  const viewer = viewerOf();
  if (viewer.writes(record)) {
    return notification;
  }
  const keep = ownOrOwner(viewer);
  return {
    ...notification,
    event: keepParticipants(event, keep),
    eventPatch:
      eventPatch === null
        ? null
        : keepParticipants(eventPatch as JSCalendarEvent, keep),
  };
};

/** The arguments of CalendarEvent/get that shape each event. */
export interface ViewArgs {
  properties: readonly string[] | null | undefined;
  recurrenceOverridesBefore: number | null;
  recurrenceOverridesAfter: number | null;
  reduceParticipants: boolean;
  timeZone: string;
  /** Whether a synthetic id's recurrence id is an occurrence, within the call's `callMeter`. */
  occurs: OccurrenceCheck;
}

/** The event with only the overrides whose recurrence id, in UTC, falls between the bounds. */
const boundOverrides = (
  event: JSCalendarEvent,
  args: ViewArgs
): JSCalendarEvent => {
  if (
    !isObject(event.recurrenceOverrides) ||
    (args.recurrenceOverridesBefore === null &&
      args.recurrenceOverridesAfter === null)
  ) {
    return event;
  }
  const zone =
    typeof event.timeZone === "string" ? event.timeZone : args.timeZone;
  const kept = Object.entries(event.recurrenceOverrides).filter(([key]) => {
    const utc = toUtc(parseLocal(key) ?? 0, zone);
    return (
      (args.recurrenceOverridesBefore === null ||
        utc < args.recurrenceOverridesBefore) &&
      (args.recurrenceOverridesAfter === null ||
        utc >= args.recurrenceOverridesAfter)
    );
  });
  return { ...event, recurrenceOverrides: Object.fromEntries(kept) };
};

/** `utcStart` and `utcEnd`: a floating event is read in the call's time zone (5). */
const utcTimes = (event: JSCalendarEvent, timeZone: string) => {
  const zone = typeof event.timeZone === "string" ? event.timeZone : timeZone;
  const times = timesOf(
    parseLocal(event.start) ?? 0,
    parseDuration(event.duration) ?? { days: 0, seconds: 0 },
    zone
  );
  return {
    utcEnd: formatUtc(times.endUtc),
    utcStart: formatUtc(times.startUtc),
  };
};

const COMPUTED = new Set(["utcStart", "utcEnd"]);

/**
 * One event or occurrence as CalendarEvent/get answers it, or null when a synthetic id names no
 * occurrence. With no `properties`, every stored property and JMAP's own, but not `utcStart` and
 * `utcEnd`; with them, those asked for that have a value, and `id` always. Bulwark asks for
 * `utcStart`, `utcEnd` and `recurrenceOverrides` together, which 5.7 forbids; all three are answered
 * (docs/jmap-conformance.md item CAL6).
 */
export const renderEvent = (
  record: EventRecord,
  id: string,
  args: ViewArgs,
  viewer: Viewer
): Record<string, unknown> | null => {
  const synthetic = parseSyntheticId(id);
  let { event } = record;
  if (synthetic) {
    const occurrence = args.occurs(record, synthetic.recurrenceId)
      ? occurrenceEvent(event, synthetic.recurrenceId)
      : null;
    if (!occurrence) {
      return null;
    }
    event = occurrence;
  }
  if (
    args.reduceParticipants ||
    (event.hideAttendees === true && !viewer.writes(record))
  ) {
    event = keepParticipants(event, ownOrOwner(viewer));
  }
  event = boundOverrides(event, args);
  const full: Record<string, unknown> = {
    ...event,
    calendarIds: { [record.calendarId]: true },
    id,
    isDraft: record.isDraft,
    isOrigin: viewer.isOrigin(record.event),
    useDefaultAlerts: event.useDefaultAlerts ?? false,
    ...(synthetic ? { baseEventId: record.id } : {}),
  };
  if (!args.properties) {
    return full;
  }
  const extra = args.properties.some((name) => COMPUTED.has(name))
    ? utcTimes(event, args.timeZone)
    : {};
  const all: Record<string, unknown> = {
    ...full,
    ...extra,
    ...(synthetic ? { recurrenceOverrides: null, recurrenceRule: null } : {}),
  };
  return Object.fromEntries(
    ["id", ...args.properties]
      .filter((name) => Object.hasOwn(all, name) && all[name] !== undefined)
      .map((name) => [name, all[name]])
  );
};
