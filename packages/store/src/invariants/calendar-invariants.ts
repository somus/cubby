// The guard invariants of the calendar tables (ADR 0027), beside the mail store's and the contacts
// tables'. `calendarInvariants` checks what the current state alone can show; `CalendarsTracker`
// the rules that compare consecutive states.
import {
  checkEvent,
  MAX_EVENT_BYTES,
  ORIGIN_LIMITS,
  ownValuesOf,
  RECEIVED_LIMITS,
} from "@cubby/calendar";
import type { JSCalendarEvent } from "@cubby/calendar";
import { violations as each } from "@cubby/sql";
import type { Db, SqlValue } from "@cubby/sql";

import {
  deriveEventColumns,
  MAX_EVENTS,
  MAX_EVENTS_BYTES,
} from "../calendars/calendar-events";
import { MAX_CALENDARS } from "../calendars/calendars";
import {
  CALENDAR_OWN_SCHEMA_VERSION,
  CALENDARS_SCHEMA_VERSION,
} from "../core/migrations";
import {
  atVersion,
  CollectionTracker,
  removalsOf,
  totalsOf,
} from "./collection-invariants";
import type { CollectionSpec } from "./collection-invariants";

/** Calendars and their events, for the rules collections share. */
const CALENDARS: CollectionSpec = {
  collection: "calendar",
  collectionTable: "calendars",
  floorKey: "calendar_event_removal_floor",
  label: "calendars",
  member: "event",
  memberTable: "calendar_events",
  membershipsSql: "SELECT calendarId AS c, id AS m FROM calendar_events",
  removalColumns: ["calendarId", "eventId"],
  removalsTable: "calendar_event_removals",
  totals: {
    bytesKey: "calendar_event_bytes",
    countKey: "calendar_event_count",
    maxBytes: MAX_EVENTS_BYTES,
    maxCount: MAX_EVENTS,
    maxOne: MAX_EVENT_BYTES,
  },
};

// An initialized Account has exactly one default Calendar and at most MAX_CALENDARS; every event
// is in a Calendar that exists; every default Participant identity names an Identity.
const references = (db: Db): string[] => [
  ...each<{ n: number }>(
    db,
    `SELECT count(*) AS n FROM calendars WHERE isDefault = 1
     HAVING n <> 1 AND EXISTS (SELECT 1 FROM mailboxes)`,
    (r) => `calendars: ${r.n} default calendars`
  ),
  ...each<{ n: number }>(
    db,
    "SELECT count(*) AS n FROM calendars HAVING n > ?",
    (r) => `calendars: ${r.n} calendars, over the limit`,
    MAX_CALENDARS
  ),
  ...each<{ id: number; calendarId: number }>(
    db,
    `SELECT id, calendarId FROM calendar_events e
     WHERE NOT EXISTS (SELECT 1 FROM calendars c WHERE c.id = e.calendarId)`,
    (r) => `calendars: event ${r.id} is in missing calendar ${r.calendarId}`
  ),
  ...each<{ subscriber: string }>(
    db,
    `SELECT subscriber FROM participant_defaults p
     WHERE NOT EXISTS (SELECT 1 FROM identities i WHERE i.id = p.identityId)`,
    (r) => `calendars: ${r.subscriber}'s default participant is gone`
  ),
  ...each<{ uid: string }>(
    db,
    "SELECT uid FROM calendar_events GROUP BY uid HAVING count(DISTINCT privacy) > 1",
    (r) => `calendars: events of uid ${r.uid} differ in privacy`
  ),
];

// A CalDAV resource (ADR 0061) is every row of one uid in one Calendar, so an href names
// one uid there, and the rows of a uid there share theirs, or all have none.
const resources = (db: Db): string[] => [
  ...each<{ calendarId: number; href: string }>(
    db,
    `SELECT calendarId, href FROM calendar_events WHERE href IS NOT NULL
     GROUP BY calendarId, href HAVING count(DISTINCT uid) > 1`,
    (r) =>
      `calendars: href ${r.href} names two uids in calendar ${r.calendarId}`
  ),
  ...each<{ calendarId: number; uid: string }>(
    db,
    `SELECT calendarId, uid FROM calendar_events GROUP BY calendarId, uid
     HAVING count(DISTINCT coalesce(href, '')) > 1`,
    (r) =>
      `calendars: events of uid ${r.uid} in calendar ${r.calendarId} differ in href`
  ),
];

/** What a User's own values may hold (JMAP Calendars 4.3, 5.4). */
const OWN_CALENDAR = new Set([
  "name",
  "color",
  "sortOrder",
  "isSubscribed",
  "isVisible",
  "includeInAvailability",
  "timeZone",
  "defaultAlertsWithTime",
  "defaultAlertsWithoutTime",
]);

// From v25: each User's own values are of a Calendar or event that exists, never empty for an
// event, and hold only what a User may have their own of.
const ownValues = (db: Db): string[] => [
  ...each<{ userId: string; calendarId: number }>(
    db,
    `SELECT userId, calendarId FROM calendar_user_state s
     WHERE NOT EXISTS (SELECT 1 FROM calendars c WHERE c.id = s.calendarId)`,
    (r) =>
      `calendars: ${r.userId}'s own values of missing calendar ${r.calendarId}`
  ),
  ...each<{ userId: string; eventId: number }>(
    db,
    `SELECT userId, eventId FROM calendar_event_user u
     WHERE NOT EXISTS (SELECT 1 FROM calendar_events e WHERE e.id = u.eventId)`,
    (r) => `calendars: ${r.userId}'s own values of missing event ${r.eventId}`
  ),
  ...db
    .exec<{ userId: string; calendarId: number; json: string }>(
      "SELECT userId, calendarId, json FROM calendar_user_state"
    )
    .filter((r) =>
      Object.keys(JSON.parse(r.json)).some((k) => !OWN_CALENDAR.has(k))
    )
    .map(
      (r) =>
        `calendars: ${r.userId}'s own values of calendar ${r.calendarId} hold shared ones`
    ),
  ...db
    .exec<{ userId: string; eventId: number; json: string }>(
      "SELECT userId, eventId, json FROM calendar_event_user"
    )
    .filter((r) => {
      const own = JSON.parse(r.json) as JSCalendarEvent;
      const { updated: _updated, ...values } = own;
      return (
        Object.keys(own).length === 0 ||
        JSON.stringify(ownValuesOf(values)) !== JSON.stringify(values)
      );
    })
    .map(
      (r) =>
        `calendars: ${r.userId}'s own values of event ${r.eventId} are empty or shared`
    ),
];

const DERIVED = [
  "uid",
  "recurrenceId",
  "privacy",
  "startUtc",
  "floating",
  "spanStart",
  "spanEnd",
  "created",
  "updated",
  "searchText",
  "size",
] as const;

// Each event's JSON is a valid Event and its columns are what it derives. One with no organizer was
// written at the origin, within `ORIGIN_LIMITS`; one with an organizer is held to `RECEIVED_LIMITS`
// whatever the Identities are now: an Identity added later turns a received event, written within
// the wider limits, into one the Account organizes without any write.
const derived = (db: Db): string[] =>
  db
    .exec<Record<string, SqlValue> & { id: number; eventJson: string }>(
      `SELECT id, ${DERIVED.join(", ")}, eventJson FROM calendar_events`
    )
    .flatMap((row) => {
      const event = JSON.parse(row.eventJson) as JSCalendarEvent;
      const columns = deriveEventColumns(event);
      const limits =
        typeof event.organizerCalendarAddress === "string"
          ? RECEIVED_LIMITS
          : ORIGIN_LIMITS;
      return checkEvent(event, limits) !== null ||
        DERIVED.some((column) => columns[column] !== row[column])
        ? [
            `calendars: event ${row.id} is invalid or its derived columns are stale`,
          ]
        : [];
    });

/**
 * One message per violated calendar rule; empty before v20. `derived: false` leaves out the check
 * that parses every event, as the contacts check does.
 */
export const calendarInvariants = (
  db: Db,
  { derived: checkDerived = true }: { derived?: boolean } = {}
): string[] =>
  atVersion(db, CALENDARS_SCHEMA_VERSION)
    ? [
        ...references(db),
        ...(atVersion(db, CALENDAR_OWN_SCHEMA_VERSION) ? ownValues(db) : []),
        ...resources(db),
        ...totalsOf(db, CALENDARS),
        ...removalsOf(db, CALENDARS),
        ...(checkDerived ? derived(db) : []),
      ]
    : [];

/** Follows the calendar tables from one committed transaction to the next. */
export class CalendarsTracker extends CollectionTracker {
  constructor(db: Db) {
    super(db, CALENDARS, CALENDARS_SCHEMA_VERSION);
  }
}
