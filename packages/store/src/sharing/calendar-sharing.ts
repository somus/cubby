// What a caller with Calendar shares may see and do (ADR 0031; JMAP Calendars 4): the Calendars
// they read, their rights on each, which they hold as letters (`rights.ts`), and their own
// Participant identities, which the event rights read. Data they have no right to read is treated
// as nonexistent (JMAP Calendars 4.1, RFC 8621 §9.5): no id, count or content of it leaves here.
import { writesAsOwner } from "@cubby/calendar";
import type { JSCalendarEvent } from "@cubby/calendar";
import type { Role } from "@cubby/model";
import type { Db } from "@cubby/sql";

import type { CalendarView } from "../calendars/calendars";
import type { ChangePage, ChangePosition } from "../core/changes";
import type { ShareAccess } from "./object-shares";
import { calendarRights, roleLetters, union } from "./rights";
import type { CalendarRights, Letters } from "./rights";

/**
 * A caller whose rights are decided Calendar by Calendar: a sharee, or a reader who also has
 * shares. Their letters on each Calendar, the Calendars they read (`mayReadItems`), their
 * Participant identities' calendar addresses, lowercased, and whether a Role gives them letters.
 */
export interface CalendarAccess {
  letters: ReadonlyMap<number, Letters>;
  role: boolean;
  readable: ReadonlySet<number>;
  addresses: ReadonlySet<string>;
}

/**
 * A caller's CalendarAccess: their Role's letters (none with shares alone) on every Calendar, with
 * their shares' added.
 */
export const calendarAccessOf = (
  db: Db,
  role: Role | null,
  shares: ShareAccess,
  addresses: Iterable<string>
): CalendarAccess => {
  const letters = new Map<number, Letters>();
  for (const [key, held] of shares.shares) {
    const [kind, id] = key.split(":");
    if (kind === "Calendar") {
      letters.set(Number(id), held);
    }
  }
  if (role !== null) {
    for (const { id } of db.exec<{ id: number }>("SELECT id FROM calendars")) {
      letters.set(id, union(roleLetters(role), letters.get(id) ?? ""));
    }
  }
  return {
    addresses: new Set([...addresses].map((address) => address.toLowerCase())),
    letters,
    readable: new Set(
      [...letters]
        .filter(([, held]) => calendarRights(held, false).mayReadItems)
        .map(([id]) => id)
    ),
    role: role !== null,
  };
};

/** The caller's CalendarRights on a Calendar, as letters give them (the default's `mayDelete` aside). */
export const rightsOn = (
  access: CalendarAccess,
  calendarId: number
): CalendarRights =>
  calendarRights(access.letters.get(calendarId) ?? "", false);

/**
 * Whether the caller may create, change or destroy the event in the Calendar: `mayWriteAll`, or
 * `mayWriteOwn` for an event they own or no one owns (JMAP Calendars 4).
 */
export const mayWriteEvent = (
  access: CalendarAccess,
  calendarId: number,
  event: JSCalendarEvent
): boolean => {
  const rights = rightsOn(access, calendarId);
  return (
    rights.mayWriteAll ||
    (rights.mayWriteOwn && writesAsOwner(event, access.addresses))
  );
};

/** The Calendars of `calendars` the caller reads. */
export const readableCalendars = (
  calendars: readonly CalendarView[],
  access: CalendarAccess
): CalendarView[] =>
  calendars.filter((calendar) => access.readable.has(Number(calendar.id)));

/** A page of Calendar changes, kept to the Calendars the caller reads. */
export const shareeCalendarChanges = (
  page: ChangePage,
  access: CalendarAccess
): ChangePage => {
  const keep = (ids: readonly string[]) =>
    ids.filter((id) => access.readable.has(Number(id)));
  return {
    ...page,
    created: keep(page.created),
    destroyed: keep(page.destroyed),
    updated: keep(page.updated),
  };
};

/**
 * A page of CalendarEvent changes as the caller sees it: an event in a Calendar they read now is
 * created or updated (one moved in is `updated`), but a secret one, which does not exist for them
 * (JMAP Calendars 5.7), is never named: an event made secret floors their state instead
 * (`floorEventSharees`). A caller whose Role reads every Calendar is named it, as any reader is,
 * for CalendarEvent/changes to report it destroyed. One in no Calendar they read is destroyed only
 * when a removal record says it left one since `since`, and otherwise it never existed for them.
 */
export const shareeEventChanges = (
  db: Db,
  page: ChangePage,
  since: ChangePosition,
  access: CalendarAccess
): ChangePage => {
  const ids = [...page.created, ...page.updated, ...page.destroyed];
  if (ids.length === 0) {
    return page;
  }
  const calendars = JSON.stringify([...access.readable]);
  const list = JSON.stringify(ids.map(Number));
  const rows = db.exec<{ id: number; privacy: string }>(
    `SELECT id, privacy FROM calendar_events
     WHERE id IN (SELECT value FROM json_each(?)) AND calendarId IN (SELECT value FROM json_each(?))`,
    list,
    calendars
  );
  const visible = new Set(rows.map((row) => String(row.id)));
  const secret = new Set(
    rows.filter((row) => row.privacy === "secret").map((row) => String(row.id))
  );
  const left = new Set(
    db
      .exec<{ eventId: number }>(
        `SELECT DISTINCT eventId FROM calendar_event_removals
         WHERE eventId IN (SELECT value FROM json_each(?)) AND calendarId IN (SELECT value FROM json_each(?))
           AND changeId > ? AND secret = 0`,
        list,
        calendars,
        since.changeId
      )
      .map((row) => String(row.eventId))
  );
  const created = new Set(page.created);
  const shown = (id: string) =>
    visible.has(id) && (access.role || !secret.has(id));
  return {
    ...page,
    created: ids.filter((id) => created.has(id) && shown(id)),
    destroyed: ids.filter((id) => !visible.has(id) && left.has(id)),
    updated: ids.filter((id) => !created.has(id) && shown(id)),
  };
};
