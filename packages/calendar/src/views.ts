// What an event shows to whom (JMAP Calendars 5.7, jscalendarbis 3.4.3), each User's own per-user
// values in it (5.4), and the text a search reads in it.
import { parseUtc } from "./datetime";
import { isOccurrence, LIMITS } from "./expand";
import type { JSCalendarEvent } from "./jscalendar";
import { isObject } from "./json-checks";
import { pointerTokens } from "./patch";
import { Meter } from "./rrule";

/**
 * The properties a private event shows to a sharee: 3.4.3's basic time and metadata, and the
 * per-user properties of JMAP Calendars 5.4, which are not the owner's data.
 */
const PRIVATE_VISIBLE: ReadonlySet<string> = new Set([
  "@type",
  "created",
  "duration",
  "endTimeZone",
  "freeBusyStatus",
  "privacy",
  "recurrenceId",
  "recurrenceIdTimeZone",
  "recurrenceOverrides",
  "recurrenceRule",
  "sequence",
  "showWithoutTime",
  "start",
  "timeZone",
  "uid",
  "updated",
  "version",
  "keywords",
  "color",
  "useDefaultAlerts",
  "alerts",
]);

/** An event's `privacy`, as 3.4.3 reads it: an unknown value counts as private. */
export const privacyOf = (
  event: JSCalendarEvent
): "public" | "private" | "secret" => {
  const { privacy } = event;
  if (privacy === undefined || privacy === "public") {
    return "public";
  }
  return privacy === "secret" ? "secret" : "private";
};

/** A private event as a sharee sees it: only the visible properties, its overrides cut to match. */
export const privateView = (event: JSCalendarEvent): JSCalendarEvent => {
  const out: JSCalendarEvent = {};
  for (const [name, value] of Object.entries(event)) {
    if (PRIVATE_VISIBLE.has(name)) {
      out[name] = value;
    }
  }
  if (isObject(out.recurrenceOverrides)) {
    out.recurrenceOverrides = Object.fromEntries(
      Object.entries(out.recurrenceOverrides).map(([key, patch]) => [
        key,
        isObject(patch)
          ? Object.fromEntries(
              Object.entries(patch).filter(
                ([pointer]) =>
                  pointer === "excluded" ||
                  PRIVATE_VISIBLE.has(pointerTokens(pointer)[0] ?? "")
              )
            )
          : patch,
      ])
    );
  }
  return out;
};

/**
 * The per-user properties of JMAP Calendars 5.4: in a shared Calendar each User has their own
 * values, and a User without one has the default, the property left out.
 */
const PER_USER: readonly string[] = [
  "keywords",
  "color",
  "freeBusyStatus",
  "useDefaultAlerts",
  "alerts",
];

/** Whether an override's pointer reaches into a per-user property. */
const isPerUserPointer = (pointer: string): boolean =>
  PER_USER.includes(pointerTokens(pointer)[0] ?? "");

/** Each override's pointers that `keep` accepts; an override left empty stays when `empty`. */
const overridesWhere = (
  event: JSCalendarEvent,
  keep: (pointer: string) => boolean,
  empty: boolean
): Record<string, unknown> =>
  Object.fromEntries(
    Object.entries(
      isObject(event.recurrenceOverrides) ? event.recurrenceOverrides : {}
    ).flatMap(([key, patch]): [string, unknown][] => {
      if (!isObject(patch)) {
        return empty ? [[key, patch]] : [];
      }
      const kept = Object.fromEntries(
        Object.entries(patch).filter(([pointer]) => keep(pointer))
      );
      return empty || Object.keys(kept).length > 0 ? [[key, kept]] : [];
    })
  );

/**
 * A User's own values in an event: its per-user properties and each override's pointers into
 * them (JMAP Calendars 5.4).
 */
export const ownValuesOf = (event: JSCalendarEvent): JSCalendarEvent => {
  const out: JSCalendarEvent = {};
  for (const name of PER_USER) {
    if (event[name] !== undefined) {
      out[name] = event[name];
    }
  }
  const overrides = overridesWhere(event, isPerUserPointer, false);
  if (Object.keys(overrides).length > 0) {
    out.recurrenceOverrides = overrides;
  }
  return out;
};

/**
 * The event without any User's own values. An override left empty stays: one the rule does not
 * make adds an occurrence.
 */
export const sharedValuesOf = (event: JSCalendarEvent): JSCalendarEvent => {
  const out: JSCalendarEvent = {};
  for (const [name, value] of Object.entries(event)) {
    if (!PER_USER.includes(name)) {
      out[name] = value;
    }
  }
  if (isObject(event.recurrenceOverrides)) {
    out.recurrenceOverrides = overridesWhere(
      event,
      (pointer) => !isPerUserPointer(pointer),
      true
    );
  }
  return out;
};

/**
 * The shared overrides with each of a User's own override pointers set over them, for an occurrence
 * the shared event still has: an override of its own, or a recurrence id its rule or start makes.
 * One the owner's later change took away is left out, as it would otherwise add an occurrence that
 * no longer exists. A rule too costly to check within one event's share of the meter keeps none.
 */
const mergedOverrides = (
  event: JSCalendarEvent,
  own: Record<string, unknown>
): Record<string, unknown> => {
  const shared = event.recurrenceOverrides;
  const out = isObject(shared) ? { ...shared } : {};
  const meter = new Meter(LIMITS.candidatesPerEvent);
  for (const [key, patch] of Object.entries(own)) {
    if (!Object.hasOwn(out, key) && isOccurrence(event, key, meter) !== true) {
      continue;
    }
    const base = out[key];
    out[key] = {
      ...(isObject(base) ? base : {}),
      ...(isObject(patch) ? patch : {}),
    };
  }
  return out;
};

/**
 * `event` with a User's own values in place of its per-user ones: an override only they set is
 * added, and `updated` is the later of the event's and theirs (JMAP Calendars 5.4).
 */
export const withOwnValues = (
  event: JSCalendarEvent,
  own: JSCalendarEvent
): JSCalendarEvent => {
  const out = sharedValuesOf(event);
  for (const name of PER_USER) {
    if (own[name] !== undefined) {
      out[name] = own[name];
    }
  }
  if (isObject(own.recurrenceOverrides)) {
    out.recurrenceOverrides = mergedOverrides(out, own.recurrenceOverrides);
  }
  if ((parseUtc(own.updated) ?? 0) > (parseUtc(event.updated) ?? 0)) {
    out.updated = own.updated;
  }
  return out;
};

/** Whether a participant has the owner role (JMAP Calendars 4). */
export const isOwner = (participant: unknown): boolean =>
  isObject(participant) &&
  isObject(participant.roles) &&
  participant.roles.owner === true;

/**
 * The event with only the participants `keep` accepts, in the base and in every override: an
 * override's pointer into a participant left out is dropped, and a whole `participants` it sets is
 * cut the same way (JMAP Calendars 5.7, `hideAttendees` and `reduceParticipants`).
 */
export const keepParticipants = (
  event: JSCalendarEvent,
  keep: (participant: Record<string, unknown>) => boolean
): JSCalendarEvent => {
  const cut = (map: unknown) =>
    isObject(map)
      ? Object.fromEntries(
          Object.entries(map).filter(([, p]) => isObject(p) && keep(p))
        )
      : map;
  const kept = cut(event.participants);
  const known = isObject(event.participants) ? event.participants : {};
  const out: JSCalendarEvent = { ...event };
  if (event.participants !== undefined) {
    out.participants = kept;
  }
  if (isObject(event.recurrenceOverrides)) {
    out.recurrenceOverrides = Object.fromEntries(
      Object.entries(event.recurrenceOverrides).map(([key, patch]) => {
        if (!isObject(patch)) {
          return [key, patch];
        }
        const entries = Object.entries(patch).flatMap(
          ([pointer, value]): [string, unknown][] => {
            const tokens = pointerTokens(pointer);
            if (tokens[0] !== "participants") {
              return [[pointer, value]];
            }
            if (tokens.length === 1) {
              return [[pointer, cut(value)]];
            }
            const id = tokens[1] ?? "";
            const participant = tokens.length === 2 ? value : known[id];
            return isObject(participant) && keep(participant)
              ? [[pointer, value]]
              : [];
          }
        );
        return [key, Object.fromEntries(entries)];
      })
    );
  }
  return out;
};

/** Every String inside a value, at any depth. */
const stringsIn = (value: unknown): string[] => {
  if (typeof value === "string") {
    return [value];
  }
  if (Array.isArray(value)) {
    return value.flatMap(stringsIn);
  }
  return isObject(value) ? Object.values(value).flatMap(stringsIn) : [];
};

const named = (map: unknown, fields: readonly string[]): string[] =>
  isObject(map)
    ? Object.values(map).flatMap((entry) =>
        isObject(entry)
          ? fields.flatMap((field) =>
              typeof entry[field] === "string" ? [entry[field]] : []
            )
          : []
      )
    : [];

/**
 * The text each CalendarEvent/query condition reads (JMAP Calendars 5.11.1), from the event and,
 * for an event that is not expanded, from its overrides too.
 */
export const eventText = (event: JSCalendarEvent) => {
  const out = {
    description:
      typeof event.description === "string" ? [event.description] : [],
    location: [
      ...named(event.locations, ["name", "description"]),
      ...named(event.virtualLocations, ["name"]),
    ],
    owner: named(
      isObject(event.participants)
        ? Object.fromEntries(
            Object.entries(event.participants).filter(([, p]) => isOwner(p))
          )
        : {},
      ["name", "email"]
    ),
    participant: named(event.participants, ["name", "email"]),
    title: typeof event.title === "string" ? [event.title] : [],
  };
  const overrides = isObject(event.recurrenceOverrides)
    ? Object.values(event.recurrenceOverrides)
    : [];
  for (const patch of overrides.filter(isObject)) {
    for (const [pointer, value] of Object.entries(patch)) {
      const [first] = pointerTokens(pointer);
      if (first === "title" || first === "description") {
        out[first].push(...stringsIn(value));
      } else if (first === "locations" || first === "virtualLocations") {
        out.location.push(...stringsIn(value));
      } else if (first === "participants") {
        out.participant.push(...stringsIn(value));
      }
    }
  }
  return out;
};

export type EventField = keyof ReturnType<typeof eventText>;
