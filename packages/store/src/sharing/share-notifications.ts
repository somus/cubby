// ShareNotifications (RFC 9670 §5): the records telling this Account's Principal that their rights
// on another Account's collection changed, written by the sharing Account's `share notice` job
// (ADR 0031). Each change is one notification; the oldest go past the cap (§5 lets the server
// remove them).
import type { Db } from "@cubby/sql";

import type { Tx } from "../core/tx";

/** The most ShareNotifications an Account keeps; a newer one pushes the oldest out. */
export const MAX_SHARE_NOTIFICATIONS = 500;

/** Who made a share change, as the Directory named them when it routed the notice. */
export interface ShareChangedBy {
  name: string;
  email: string | null;
  principalId: string | null;
}

export interface ShareNotificationView {
  id: string;
  /** Epoch ms. */
  created: number;
  changedBy: ShareChangedBy;
  objectType: string;
  objectAccountId: string;
  objectId: string;
  oldRights: Record<string, boolean> | null;
  newRights: Record<string, boolean> | null;
  name: string | null;
}

interface NotificationRow {
  id: string;
  created: number;
  changedByJson: string;
  objectType: string;
  objectAccountId: string;
  objectId: string;
  oldRightsJson: string | null;
  newRightsJson: string | null;
  name: string | null;
}

const parsed = <T>(json: string | null): T | null =>
  json === null ? null : (JSON.parse(json) as T);

const view = (row: NotificationRow): ShareNotificationView => ({
  changedBy: JSON.parse(row.changedByJson) as ShareChangedBy,
  created: row.created,
  id: row.id,
  name: row.name,
  newRights: parsed(row.newRightsJson),
  objectAccountId: row.objectAccountId,
  objectId: row.objectId,
  objectType: row.objectType,
  oldRights: parsed(row.oldRightsJson),
});

/**
 * Records a notification once: a retried job finds its id and adds nothing. Past the cap the
 * oldest are destroyed. Says whether it was new.
 */
export const addNotificationIn = (
  db: Db,
  tx: Tx,
  notice: ShareNotificationView
): boolean => {
  if (
    db.exec("SELECT 1 FROM share_notifications WHERE id = ?", notice.id)
      .length > 0
  ) {
    return false;
  }
  db.run(
    `INSERT INTO share_notifications (id, created, changedByJson, objectType, objectAccountId, objectId,
       oldRightsJson, newRightsJson, name, changeId)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    notice.id,
    notice.created,
    JSON.stringify(notice.changedBy),
    notice.objectType,
    notice.objectAccountId,
    notice.objectId,
    notice.oldRights === null ? null : JSON.stringify(notice.oldRights),
    notice.newRights === null ? null : JSON.stringify(notice.newRights),
    notice.name,
    tx.changeId()
  );
  tx.record("ShareNotification", notice.id, "created");
  for (const { id } of db.exec<{ id: string }>(
    `DELETE FROM share_notifications WHERE id IN (
       SELECT id FROM share_notifications ORDER BY created DESC, id DESC LIMIT -1 OFFSET ?)
     RETURNING id`,
    MAX_SHARE_NOTIFICATIONS
  )) {
    tx.record("ShareNotification", id, "destroyed");
  }
  return true;
};

const SELECT =
  "SELECT id, created, changedByJson, objectType, objectAccountId, objectId, oldRightsJson, newRightsJson, name FROM share_notifications";

/** Every notification, oldest first (RFC 9670 §5.3's `created` order, ties by id). */
export const listNotifications = (db: Db): ShareNotificationView[] =>
  db.exec<NotificationRow>(`${SELECT} ORDER BY created, id`).map(view);

/** Destroys one notification (RFC 9670 §5.2: the only change a client may make). */
export const destroyNotificationIn = (db: Db, tx: Tx, id: string): boolean => {
  const { changes } = db.run(
    "DELETE FROM share_notifications WHERE id = ?",
    id
  );
  if (changes > 0) {
    tx.record("ShareNotification", id, "destroyed");
  }
  return changes > 0;
};
