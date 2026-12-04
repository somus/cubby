// CalendarEventNotifications (JMAP Calendars 7): one record of each event change a User other than
// the Account's owner made, or of a received scheduling message applied (ADR 0032), kept once for
// every User who may see it, with who dismissed it (`calendar_notification_dismissals`, `''` for
// the owner). Its author never sees it, and only the owner sees one of a private or secret event.
// A Calendar's readers see its notifications: the Account's own Users all, a sharee those of the
// Calendars they read (ADR 0031).
import type { JSCalendarEvent } from "@cubby/calendar";
import { canonical, privacyOf } from "@cubby/calendar";
import type { Db } from "@cubby/sql";

import type { Tx } from "../core/tx";

/** The most notifications an Account keeps; past it the oldest go (JMAP Calendars 7 MAY). */
export const MAX_CALENDAR_NOTIFICATIONS = 1000;

/** The meta key below whose change id a sharee's notification changes are not answered. */
export const NOTIFICATION_FLOOR = "calendar_notification_floor";

/** Who made a change, as JMAP Calendars 7's Person names them. */
export interface NotificationAuthor {
  name: string;
  email: string | null;
  principalId: string | null;
  calendarAddress: string | null;
}

export type NotificationType = "created" | "updated" | "destroyed";

export interface CalendarNotificationView {
  id: string;
  /** Epoch ms. */
  created: number;
  changedBy: NotificationAuthor;
  comment: string | null;
  type: NotificationType;
  calendarEventId: string;
  /** The event's Calendar when it changed; not a property JMAP renders. */
  calendarId: string;
  isDraft: boolean;
  event: JSCalendarEvent;
  eventPatch: Record<string, unknown> | null;
}

/**
 * Who reads notifications: their key (`''` the owner, else their User id), whether they are the
 * Account's owner, and the Calendars they read, null for every one.
 */
export interface NotificationReader {
  key: string;
  owner: boolean;
  calendars: readonly number[] | null;
}

/** One change to record. */
export interface NotificationInput {
  type: NotificationType;
  eventId: number;
  calendarId: number;
  /** The event before the change, or after a create, without any User's own values. */
  event: JSCalendarEvent;
  /** The event after an update. */
  after: JSCalendarEvent | null;
  isDraft: boolean;
  /** The author's key, who never sees it. */
  authorKey: string;
  changedBy: NotificationAuthor;
  /** What the author said of the change: a received scheduling message's COMMENT. */
  comment?: string | null;
}

/** The top-level PatchObject that turns `before` into `after` (RFC 8620 §5.3). */
const patchOf = (
  before: JSCalendarEvent,
  after: JSCalendarEvent
): Record<string, unknown> => {
  const patch: Record<string, unknown> = {};
  for (const name of new Set([...Object.keys(before), ...Object.keys(after)])) {
    if (canonical(before[name]) !== canonical(after[name])) {
      patch[name] = after[name] ?? null;
    }
  }
  return patch;
};

/**
 * Removes the notifications past the cap, leaving each a removal record (who could see it), so a
 * reader is told of it as destroyed only if they could have seen it; records older than the kept
 * Change history, below which no state is answered anyway, go.
 */
const dropOldest = (db: Db, tx: Tx, last: number): void => {
  db.run(
    `INSERT OR IGNORE INTO calendar_notification_removals (id, calendarId, ownerOnly, authorKey, changeId)
     SELECT id, calendarId, ownerOnly, authorKey, ? FROM calendar_notifications WHERE id <= ?`,
    tx.changeId(),
    last
  );
  for (const { id } of db.exec<{ id: number }>(
    "DELETE FROM calendar_notifications WHERE id <= ? RETURNING id",
    last
  )) {
    tx.record("CalendarEventNotification", id, "destroyed");
  }
  db.run(
    "DELETE FROM calendar_notification_dismissals WHERE notificationId <= ?",
    last
  );
  db.run(
    `DELETE FROM calendar_notification_removals
     WHERE changeId < (SELECT value FROM meta WHERE key = 'oldest_change')`
  );
};

/**
 * Records one notification, which its author never sees. Only the owner may see one of an event
 * private or secret before or after (7 MUST). Past the cap the oldest go (`dropOldest`). One
 * statement until the cap is reached.
 */
export const addCalendarNotificationIn = (
  db: Db,
  tx: Tx,
  input: NotificationInput
): void => {
  const ownerOnly =
    privacyOf(input.event) !== "public" ||
    (input.after !== null && privacyOf(input.after) !== "public");
  const [row] = db.exec<{ id: number }>(
    `INSERT INTO calendar_notifications (created, type, eventId, calendarId, ownerOnly, authorKey,
       changedByJson, comment, eventJson, patchJson, isDraft, changeId)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING id`,
    tx.now,
    input.type,
    input.eventId,
    input.calendarId,
    Number(ownerOnly),
    input.authorKey,
    JSON.stringify(input.changedBy),
    input.comment ?? null,
    JSON.stringify(input.event),
    input.after === null
      ? null
      : JSON.stringify(patchOf(input.event, input.after)),
    Number(input.isDraft),
    tx.changeId()
  );
  if (!row) {
    return;
  }
  tx.record("CalendarEventNotification", row.id, "created");
  // Ids only grow, one at a time (v28), so none is past the cap until one passes it.
  if (row.id > MAX_CALENDAR_NOTIFICATIONS) {
    dropOldest(db, tx, row.id - MAX_CALENDAR_NOTIFICATIONS);
  }
};

/**
 * Keeps an event's notifications to the owner once the owner makes it private or secret (7 MUST:
 * no one else may see its details), and sets a floor below which a non-owner's changes are not
 * answered, since those they saw are now gone for them without a Change of their own.
 */
export const hideEventNotificationsIn = (
  db: Db,
  tx: Tx,
  eventId: number
): void => {
  const hidden = db.exec<{ id: number }>(
    "UPDATE calendar_notifications SET ownerOnly = 1 WHERE eventId = ? AND ownerOnly = 0 RETURNING id",
    eventId
  );
  if (hidden.length === 0) {
    return;
  }
  for (const { id } of hidden) {
    tx.record("CalendarEventNotification", id, "updated");
  }
  db.run(
    `INSERT INTO meta (key, value) VALUES (?, ?)
     ON CONFLICT (key) DO UPDATE SET value = excluded.value`,
    NOTIFICATION_FLOOR,
    tx.changeId()
  );
};

interface NotificationRow {
  id: number;
  created: number;
  type: NotificationType;
  eventId: number;
  calendarId: number;
  changedByJson: string;
  comment: string | null;
  eventJson: string;
  patchJson: string | null;
  isDraft: number;
}

const view = (row: NotificationRow): CalendarNotificationView => ({
  calendarEventId: String(row.eventId),
  calendarId: String(row.calendarId),
  changedBy: JSON.parse(row.changedByJson) as NotificationAuthor,
  comment: row.comment,
  created: row.created,
  event: JSON.parse(row.eventJson) as JSCalendarEvent,
  eventPatch:
    row.patchJson === null
      ? null
      : (JSON.parse(row.patchJson) as Record<string, unknown>),
  id: String(row.id),
  isDraft: row.isDraft === 1,
  type: row.type,
});

/**
 * The condition over `n` (a notification or its removal record) that a reader may see it: not
 * theirs, of a public event unless they are the owner, and of a Calendar they read.
 */
const mayBeSeenBy = (
  reader: NotificationReader
): { sql: string; params: (string | number)[] } => ({
  params: [
    reader.key,
    Number(reader.owner),
    ...(reader.calendars === null ? [] : [JSON.stringify(reader.calendars)]),
  ],
  sql: `n.authorKey <> ? AND (? OR n.ownerOnly = 0)${
    reader.calendars === null
      ? ""
      : " AND n.calendarId IN (SELECT value FROM json_each(?))"
  }`,
});

/** The condition a reader's notifications meet, and its parameters, over `n`: seen, not dismissed. */
const visibleTo = (
  reader: NotificationReader
): { sql: string; params: (string | number)[] } => {
  const seen = mayBeSeenBy(reader);
  return {
    params: [reader.key, ...seen.params],
    sql: `NOT EXISTS (SELECT 1 FROM calendar_notification_dismissals d
            WHERE d.notificationId = n.id AND d.userKey = ?) AND ${seen.sql}`,
  };
};

/**
 * The ids among `ids` of the notifications a reader sees, oldest first (7.4.2 `created`, ties by
 * id).
 */
export const visibleNotificationIds = (
  db: Db,
  reader: NotificationReader,
  ids: readonly string[]
): string[] => {
  const { sql, params } = visibleTo(reader);
  return db
    .exec<{ id: number }>(
      `SELECT id FROM calendar_notifications n WHERE id IN (SELECT value FROM json_each(?)) AND ${sql} ORDER BY created, id`,
      JSON.stringify(ids.map(Number).filter(Number.isSafeInteger)),
      ...params
    )
    .map((row) => String(row.id));
};

/** What CalendarEventNotification/query filters and sorts on (7.4), without the events. */
export interface NotificationHead {
  id: string;
  created: number;
  type: NotificationType;
  calendarEventId: string;
}

/** Every notification a reader sees, as its query reads it, oldest first. */
export const notificationHeads = (
  db: Db,
  reader: NotificationReader
): NotificationHead[] => {
  const { sql, params } = visibleTo(reader);
  return db
    .exec<{
      id: number;
      created: number;
      type: NotificationType;
      eventId: number;
    }>(
      `SELECT id, created, type, eventId FROM calendar_notifications n WHERE ${sql} ORDER BY created, id`,
      ...params
    )
    .map((row) => ({
      calendarEventId: String(row.eventId),
      created: row.created,
      id: String(row.id),
      type: row.type,
    }));
};

/** The notifications of `ids` a reader sees, by id. */
export const readNotifications = (
  db: Db,
  reader: NotificationReader,
  ids: readonly string[]
): Map<string, CalendarNotificationView> => {
  const { sql, params } = visibleTo(reader);
  return new Map(
    db
      .exec<NotificationRow>(
        `SELECT n.id, n.created, n.type, n.eventId, n.calendarId, n.changedByJson, n.comment, n.eventJson, n.patchJson, n.isDraft
         FROM json_each(?) j JOIN calendar_notifications n ON n.id = j.value WHERE ${sql}`,
        JSON.stringify(ids.map(Number).filter(Number.isSafeInteger)),
        ...params
      )
      .map((row) => [String(row.id), view(row)])
  );
};

/**
 * Dismisses a notification for one reader (7.3: destroy), a Change only they see; false when they
 * do not see it.
 */
export const dismissNotificationIn = (
  db: Db,
  tx: Tx,
  reader: NotificationReader,
  id: string
): boolean => {
  if (!readNotifications(db, reader, [id]).has(id)) {
    return false;
  }
  db.run(
    "INSERT INTO calendar_notification_dismissals (notificationId, userKey) VALUES (?, ?)",
    Number(id),
    reader.key
  );
  tx.recordDismissal(Number(id), reader.key);
  return true;
};

/**
 * Of `ids`, those gone for a reader that they could have seen: dismissed by them, or removed past
 * the cap and one they could see (its removal record). The only notifications reported destroyed to
 * a User other than the owner, so no id they never saw reaches them.
 */
export const goneFor = (
  db: Db,
  reader: NotificationReader,
  ids: readonly string[]
): Set<string> => {
  const list = JSON.stringify(ids.map(Number).filter(Number.isSafeInteger));
  const seen = mayBeSeenBy(reader);
  return new Set(
    db
      .exec<{ id: number }>(
        `SELECT notificationId AS id FROM calendar_notification_dismissals
         WHERE userKey = ? AND notificationId IN (SELECT value FROM json_each(?))
         UNION SELECT id FROM calendar_notification_removals n
         WHERE id IN (SELECT value FROM json_each(?)) AND ${seen.sql}`,
        reader.key,
        list,
        list,
        ...seen.params
      )
      .map((row) => String(row.id))
  );
};
