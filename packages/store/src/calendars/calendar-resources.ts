// Calendar events as CalDAV resources (ADR 0061): a resource is every row of one uid in one
// Calendar, named by the `href` its rows share, or by its lowest row id when they have none, which
// the protocol layer spells. Its change is the largest of its rows'. A Calendar's members are listed
// and synced in (change, row) order along `calendar_events_calendar_change`, each resource once, at
// its latest row. A uid's rows are found by `calendar_events_uid`, `+calendarId` keeping the
// planner off the Calendar's index, which would read every row of the Calendar for each, and a
// lookup's CROSS JOIN keeps the names it is given as the outer loop.
import { Result } from "@cubby/result";
import type { CannotCalculateChanges } from "@cubby/result";
import type { Db } from "@cubby/sql";

import { changePage, namesOf, syncCounter } from "../core/dav-resources";

/**
 * A resource in a Calendar: its lowest row id, the name a client chose (null for none), its last
 * change, and `at`, the row its (change, row) order places it by.
 */
export interface EventResource {
  id: number;
  href: string | null;
  change: number;
  at: number;
}

/** A resource as a lookup finds it: with its uid, its rows and their JSON's octets, for paging. */
export interface FoundEvents {
  id: number;
  href: string | null;
  change: number;
  uid: string;
  size: number;
  /** Its rows' ids, in id order. */
  ids: number[];
}

/** A resource's name in a lookup: the `href` a client chose, or the lowest row id of one without. */
export type EventRef = { href: string } | { id: number };

/** Where a listing or a sync stands in a Calendar's (change, row) order. */
export interface EventCursor {
  change: number;
  id: number;
}

const FOUND =
  "max(e.updatedChange) AS change, e.uid, sum(e.size) AS size, json_group_array(e.id) AS ids";

type FoundRow = Omit<FoundEvents, "ids"> & { ids: string };

const found = (row: FoundRow): FoundEvents => ({
  ...row,
  ids: (JSON.parse(row.ids) as number[]).toSorted((a, b) => a - b),
});

/**
 * The resources of `calendarId` that `refs` name, each found by its `href` or, for one that has
 * none, by its lowest row id. Two statements, one per kind of name.
 */
export const calendarObjects = (
  db: Db,
  calendarId: number,
  refs: readonly EventRef[]
): FoundEvents[] => {
  const { hrefs, ids } = namesOf(refs);
  return [
    ...(hrefs.length === 0
      ? []
      : db.exec<FoundRow>(
          `SELECT min(e.id) AS id, e.href, ${FOUND}
           FROM json_each(?) j CROSS JOIN calendar_events e ON e.calendarId = ? AND e.href = j.value
           GROUP BY e.uid`,
          JSON.stringify(hrefs),
          calendarId
        )),
    ...(ids.length === 0
      ? []
      : db.exec<FoundRow>(
          `SELECT f.id, NULL AS href, ${FOUND}
           FROM json_each(?) j CROSS JOIN calendar_events f ON f.id = j.value
           CROSS JOIN calendar_events e ON e.uid = f.uid AND +e.calendarId = f.calendarId
           WHERE +f.calendarId = ? AND f.href IS NULL
           GROUP BY f.id HAVING min(e.id) = f.id`,
          JSON.stringify(ids),
          calendarId
        )),
  ].map(found);
};

/** The resource of the rows of `ids` in `calendarId`, each once, in the order of their lowest id. */
export const calendarObjectsOfRows = (
  db: Db,
  calendarId: number,
  ids: readonly number[]
): FoundEvents[] =>
  db
    .exec<FoundRow>(
      `SELECT min(e.id) AS id, e.href, ${FOUND} FROM calendar_events e
       WHERE +e.calendarId = ? AND e.uid IN
         (SELECT f.uid FROM json_each(?) j JOIN calendar_events f ON f.id = j.value)
       GROUP BY e.uid ORDER BY 1`,
      calendarId,
      JSON.stringify(ids)
    )
    .map(found);

/** The Calendar and resource that hold `uid`, or null: UIDs are unique in the Account (ADR 0061). */
export const eventHolder = (
  db: Db,
  uid: string
): { calendarId: number; id: number; href: string | null } | null =>
  db.exec<{ calendarId: number; id: number; href: string | null }>(
    `SELECT calendarId, min(id) AS id, href FROM calendar_events WHERE uid = ?
     GROUP BY calendarId ORDER BY calendarId LIMIT 1`,
    uid
  )[0] ?? null;

/**
 * The resources of `calendarId` whose latest row comes after `after` in (change, row) order, at
 * most `limit`. Each row looks up its uid's other rows in the Calendar (`calendar_events_uid`), so
 * a resource of several rows is listed once, at its latest.
 */
export const calendarMembers = (
  db: Db,
  calendarId: number,
  after: EventCursor,
  limit: number
): EventResource[] =>
  db.exec<EventResource>(
    `SELECT (SELECT min(s.id) FROM calendar_events s
             WHERE s.uid = e.uid AND +s.calendarId = e.calendarId) AS id,
       e.href, e.updatedChange AS change, e.id AS at
     FROM calendar_events e
     WHERE e.calendarId = ? AND (e.updatedChange, e.id) > (?, ?)
       AND NOT EXISTS (SELECT 1 FROM calendar_events s
         WHERE s.uid = e.uid AND +s.calendarId = e.calendarId
           AND (s.updatedChange, s.id) > (e.updatedChange, e.id))
     ORDER BY e.updatedChange, e.id LIMIT ?`,
    calendarId,
    after.change,
    after.id,
    limit
  );

/**
 * A position in a Calendar's changes: every change up to `changeId` is seen, and of `changeId`
 * itself those of rows up to `eventId`, or all of them when `eventId` is null.
 */
export interface CalendarPosition {
  changeId: number;
  eventId: number | null;
}

/** A page of a Calendar's changes: its resources changed and those that left it, in order. */
export interface CalendarChanges {
  changed: EventResource[];
  /** A row that left the Calendar, with the name its resource had then; null for none. */
  removed: EventResource[];
  /** Where the page ends: the change counter when nothing is left. */
  next: CalendarPosition;
  more: boolean;
}

const byPosition = (a: EventResource, b: EventResource): number =>
  a.change - b.change || a.at - b.at;

/**
 * The changes of `calendarId` after `since`, at most `limit`: its resources whose latest row passed
 * it (`calendarMembers`), and its removal records of rows not back in it whose resource is gone,
 * both in (change, row) order. A position past the change counter, or below the removal records'
 * floor (`calendar_event_removal_floor`), cannot say what left: CannotCalculateChanges, which CalDAV
 * answers as an invalid sync token.
 */
export const calendarChangesSince = (
  db: Db,
  calendarId: number,
  since: CalendarPosition,
  limit: number
): Result<CalendarChanges, CannotCalculateChanges> => {
  const counter = syncCounter(
    db,
    since.changeId,
    since.eventId !== null,
    "calendar_event_removal_floor"
  );
  if (counter.isErr()) {
    return Result.err(counter.error);
  }
  const after = {
    change: since.changeId,
    id: since.eventId ?? Number.MAX_SAFE_INTEGER,
  };
  const changed = calendarMembers(db, calendarId, after, limit + 1);
  const removed = db.exec<EventResource>(
    `SELECT r.eventId AS id, r.href, r.changeId AS change, r.eventId AS at
     FROM calendar_event_removals r
     WHERE r.calendarId = ? AND (r.changeId, r.eventId) > (?, ?)
       AND NOT EXISTS (SELECT 1 FROM calendar_events e
         WHERE e.id = r.eventId AND e.calendarId = r.calendarId)
       AND (r.href IS NULL OR NOT EXISTS (SELECT 1 FROM calendar_events e
         WHERE e.calendarId = r.calendarId AND e.href = r.href))
     ORDER BY r.changeId, r.eventId LIMIT ?`,
    calendarId,
    after.change,
    after.id,
    limit + 1
  );
  const page = changePage(
    changed,
    removed,
    limit,
    byPosition,
    (row) => row.href ?? row.id
  );
  return Result.ok({
    changed: page.changed,
    more: page.more,
    next:
      page.more && page.last
        ? { changeId: page.last.change, eventId: page.last.at }
        : { changeId: counter.value, eventId: null },
    removed: page.removed,
  });
};

/**
 * Each Calendar's last change (ADR 0061): the largest of its own `updatedChange`, its events' and
 * its removal records', each one index seek. Its ctag and the change its sync token names.
 */
export const calendarChanges = (db: Db): Map<number, number> =>
  new Map(
    db
      .exec<{ id: number; change: number }>(
        `SELECT c.id, max(c.updatedChange,
           coalesce((SELECT max(e.updatedChange) FROM calendar_events e WHERE e.calendarId = c.id), 0),
           coalesce((SELECT max(r.changeId) FROM calendar_event_removals r WHERE r.calendarId = c.id), 0)
         ) AS change FROM calendars c`
      )
      .map((row) => [row.id, row.change])
  );
