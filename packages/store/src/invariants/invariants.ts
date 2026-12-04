import type { MailAddress, MailboxRole } from "@cubby/model";
// The nine guard invariants of the Account store.
// verifyInvariants checks what the current state alone can show; InvariantTracker adds the checks
// that compare consecutive states (invariants 1 to 4).
import { violations as each } from "@cubby/sql";
import type { Db, SqlValue } from "@cubby/sql";

import { CHANGE_TYPES } from "../core/migrations";
import { addressSortKey, normalizeSubject, sortKey } from "../core/subject";
import {
  BLOB_KEYS,
  EMAIL_KEYS,
  EVERY_ID,
  OWN_ROWS_IN_THREADS,
  OWN_THREAD_KEYS,
  THREAD_KEYS,
  VIEWER_KEYS,
  whole,
  within,
} from "../core/windows";
import type { CheckStep, Window } from "../core/windows";
import {
  MAILBOX_DESTROY_JOB,
  MAX_MAILBOX_DEPTH,
  MAX_MAILBOX_NAME_OCTETS,
  ROLE_NAMES,
} from "../mail/mailbox-rules";
import { PAIR_TOTALS } from "../mail/thread-counts";
import { CalendarsTracker, calendarInvariants } from "./calendar-invariants";
import { ContactsTracker, contactInvariants } from "./contacts-invariants";
import { sharingInvariants } from "./sharing-invariants";

const MAX_ID = 2 ** 53;
const encoder = new TextEncoder();
const UNREAD =
  "NOT EXISTS (SELECT 1 FROM keywords k WHERE k.emailId = m.emailId AND k.keyword IN ('$seen', '$draft'))";

const meta = (db: Db, key: string): number | null => {
  const [row] = db.exec<{ value: SqlValue }>(
    "SELECT value FROM meta WHERE key = ?",
    key
  );
  return row ? Number(row.value) : null;
};

const hasTable = (db: Db, name: string): boolean =>
  db.exec("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?", name)
    .length > 0;

const hasColumn = (db: Db, table: string, name: string): boolean =>
  db.exec("SELECT 1 FROM pragma_table_info(?) WHERE name = ?", table, name)
    .length > 0;

// From v13; earlier schemas, which upgrade tests check, have neither.
const hasFirstThread = (db: Db): boolean =>
  db.exec(
    "SELECT 1 FROM pragma_table_info('emails') WHERE name = 'firstThreadId'"
  ).length > 0;

/** Each Email's first Thread, its THREADID (ADR 0020); none before v13. */
const firstThreadsOf = (db: Db): Map<number, number> =>
  new Map(
    hasFirstThread(db)
      ? db
          .exec<{ id: number; first: number }>(
            "SELECT id, coalesce(firstThreadId, threadId) AS first FROM emails"
          )
          .map((r) => [r.id, r.first] as const)
      : []
  );

// 1. uidNext exceeds every uid issued; a uid is never reused within a Mailbox.
const uids = (db: Db): string[] => [
  ...each<{ id: number; uidNext: number; maxUid: number }>(
    db,
    `SELECT id, uidNext, maxUid FROM (
       SELECT mb.id, mb.uidNext, max(
         coalesce((SELECT max(uid) FROM memberships WHERE mailboxId = mb.id), 0),
         coalesce((SELECT max(uid) FROM tombstones WHERE mailboxId = mb.id), 0)) AS maxUid
       FROM mailboxes mb)
     WHERE maxUid >= uidNext`,
    (r) =>
      `1: Mailbox ${r.id} uidNext ${r.uidNext} is not above uid ${r.maxUid}`
  ),
  ...each<{ mailboxId: number; uid: number }>(
    db,
    `SELECT t.mailboxId, t.uid FROM tombstones t
       JOIN memberships m ON m.mailboxId = t.mailboxId AND m.uid = t.uid
     UNION ALL
     SELECT mailboxId, uid FROM tombstones GROUP BY mailboxId, uid HAVING count(*) > 1`,
    (r) => `1: uid ${r.uid} reused in Mailbox ${r.mailboxId}`
  ),
];

// From v10 a Change one Subscriber sees moves only their state (`subscriberStates` below); from
// v30 it is an `own_changes` row, and every `changes` row is seen by every User.
const sharedChanges = (db: Db): string =>
  hasTable(db, "mailbox_states") ? "AND subscriber IS NULL" : "";

/** The table of the Changes one Subscriber alone sees: `own_changes` from v30, else `changes`. */
const ownChanges = (db: Db): string =>
  hasTable(db, "own_changes") ? "own_changes" : "changes";

// 3. From v30 every Change one Subscriber sees is in `own_changes`, under the counter and at or
// past oldest_change; a floor the own cap set is never past the counter.
const ownLog = (db: Db, counterValue: number, oldest: number): string[] =>
  hasTable(db, "own_changes") && hasTable(db, "mailbox_states")
    ? [
        ...each<{ n: number }>(
          db,
          "SELECT count(*) AS n FROM changes WHERE subscriber IS NOT NULL HAVING n > 0",
          (r) => `3: ${r.n} Changes one Subscriber sees are in the shared log`
        ),
        ...each<{ high: number }>(
          db,
          "SELECT max(changeId) AS high FROM own_changes HAVING high > ?",
          (r) =>
            `3: own Changes reach ${r.high}, past the counter ${counterValue}`,
          counterValue
        ),
        ...each<{ low: number }>(
          db,
          "SELECT min(changeId) AS low FROM own_changes HAVING low < ?",
          (r) => `3: own Changes start at ${r.low}, before oldest ${oldest}`,
          oldest
        ),
        ...each<{ subscriber: string; type: string; floor: number }>(
          db,
          "SELECT subscriber, type, floor FROM own_change_floors WHERE floor > ?",
          (r) =>
            `3: own ${r.type} floor ${r.floor} of "${r.subscriber}" is past the counter ${counterValue}`,
          counterValue
        ),
      ]
    : [];

// 3. The counter covers every recorded Change; per-type states and oldest_change are consistent.
const counter = (db: Db): string[] => {
  const value = meta(db, "change_counter") ?? 0;
  const oldest = meta(db, "oldest_change") ?? 1;
  const out = each<{ high: number; low: number }>(
    db,
    "SELECT max(changeId) AS high, min(changeId) AS low FROM changes HAVING high > ? OR low < ?",
    (r) =>
      `3: Changes span ${r.low}..${r.high} outside oldest ${oldest} and counter ${value}`,
    value,
    oldest
  );
  if (oldest > value + 1) {
    out.push(`3: oldest_change ${oldest} is above the counter ${value}`);
  }
  out.push(...ownLog(db, value, oldest));
  const shared = sharedChanges(db);
  for (const type of CHANGE_TYPES) {
    const state = meta(db, `state_${type}`) ?? 0;
    const [row] = db.exec<{ id: number | null }>(
      `SELECT max(changeId) AS id FROM changes WHERE type = ? ${shared}`,
      type
    );
    if (state > value || state < (row?.id ?? 0)) {
      out.push(
        `3: state_${type} ${state} does not match its Changes (max ${row?.id}, counter ${value})`
      );
    }
  }
  return out;
};

// From v16 (ADR 0024); earlier schemas, which upgrade tests check, have no own `$seen`.
const hasOwnSeen = (db: Db): boolean => hasTable(db, "user_seen");

// From v25; earlier schemas have no own Calendar values.
const hasOwnCalendars = (db: Db): boolean => hasTable(db, "calendar_states");
/** A sharee's own AddressBook and ContactCard states (v27, ADR 0031). */
const hasShareeStates = (db: Db): boolean =>
  hasTable(db, "address_book_states");
/** Each sharee type's own marks, all with a floor. */
const SHAREE_TYPES: [type: string, table: string][] = [
  ["AddressBook", "address_book_states"],
  ["ContactCard", "contact_card_states"],
];
/** A Calendar sharee's floors and each User's own CalendarEventNotification marks (v28). */
const hasCalendarShares = (db: Db): boolean =>
  hasTable(db, "calendar_event_notification_states");
const NOTIFICATIONS: [type: string, table: string] = [
  "CalendarEventNotification",
  "calendar_event_notification_states",
];

/** The types a Change one Subscriber alone sees may have, each with the table of their own marks. */
const ownTypes = (db: Db): [type: string, table: string][] => [
  ["Mailbox", "mailbox_states"],
  ...(hasOwnSeen(db) ? [["Email", "email_states"] as [string, string]] : []),
  ...(hasOwnCalendars(db)
    ? [
        ["Calendar", "calendar_states"] as [string, string],
        ["CalendarEvent", "calendar_event_states"] as [string, string],
      ]
    : []),
  ...(hasShareeStates(db) ? SHAREE_TYPES : []),
  ...(hasCalendarShares(db) ? [NOTIFICATIONS] : []),
];

/** The own marks with a floor, from the version that made each. */
const flooredTypes = (db: Db): [type: string, table: string][] => [
  ...(hasOwnSeen(db) ? [["Email", "email_states"] as [string, string]] : []),
  ...(hasOwnCalendars(db)
    ? [["CalendarEvent", "calendar_event_states"] as [string, string]]
    : []),
  ...(hasShareeStates(db) ? SHAREE_TYPES : []),
  ...(hasCalendarShares(db)
    ? [["Calendar", "calendar_states"] as [string, string], NOTIFICATIONS]
    : []),
];

// 3. Only Mailbox, Email, Calendar, CalendarEvent, AddressBook, ContactCard and
// CalendarEventNotification updates, and CalendarEventNotification dismissals (destroyed), are
// seen by one Subscriber alone, and each Subscriber's own state of a type covers their Changes of it
// without passing the counter. A floor never passes the state.
const subscriberStates = (db: Db): string[] => {
  if (!hasTable(db, "mailbox_states")) {
    return [];
  }
  const counterValue = meta(db, "change_counter") ?? 0;
  const types = ownTypes(db);
  return [
    ...each<{ type: string; objectId: string; op: string }>(
      db,
      `SELECT type, objectId, op FROM ${ownChanges(db)}
       WHERE subscriber IS NOT NULL AND (type NOT IN (${types.map(() => "?").join(", ")})
         OR (op <> 'updated' AND NOT (type = 'CalendarEventNotification' AND op = 'destroyed')))`,
      (r) => `3: ${r.type} ${r.objectId} ${r.op} is seen by one Subscriber`,
      ...types.map(([type]) => type)
    ),
    ...types.flatMap(([type, table]) => [
      ...each<{ subscriber: string; state: number | null; high: number }>(
        db,
        `SELECT c.subscriber, s.changeId AS state, max(c.changeId) AS high FROM ${ownChanges(db)} c
           LEFT JOIN ${table} s ON s.subscriber = c.subscriber
         WHERE c.subscriber IS NOT NULL AND c.type = ? GROUP BY c.subscriber
         HAVING s.changeId IS NULL OR s.changeId < high`,
        (r) =>
          `3: ${type} state ${r.state} of "${r.subscriber}" is below its Changes (max ${r.high})`,
        type
      ),
      ...each<{ subscriber: string; changeId: number }>(
        db,
        `SELECT subscriber, changeId FROM ${table} WHERE changeId > ? OR changeId < 1`,
        (r) =>
          `3: ${type} state ${r.changeId} of "${r.subscriber}" is outside the counter`,
        counterValue
      ),
    ]),
    ...flooredTypes(db).flatMap(([type, table]) =>
      each<{ subscriber: string; changeId: number; floorChange: number }>(
        db,
        `SELECT subscriber, changeId, floorChange FROM ${table} WHERE floorChange > changeId OR floorChange < 0`,
        (r) =>
          `3: ${type} floor ${r.floorChange} of "${r.subscriber}" is above its state ${r.changeId}`
      )
    ),
  ];
};

// 3. A User's own `$seen` was written at a committed change id, and a Mailbox's own mark of it
// (`highestChange`, their HIGHESTMODSEQ) covers every own change that passed its Email's MODSEQ.
const ownSeenChanges = (db: Db, window: Window = EVERY_ID): string[] =>
  hasOwnSeen(db)
    ? [
        ...each<{ emailId: number; viewerId: number; changeId: number }>(
          db,
          `SELECT emailId, viewerId, changeId FROM user_seen
           WHERE (changeId > ? OR changeId < 1 OR seen NOT IN (0, 1)) AND ${within("emailId")}`,
          (r) =>
            `3: own $seen of Email ${r.emailId} for viewer ${r.viewerId} has change id ${r.changeId} or a value outside 0 and 1`,
          meta(db, "change_counter") ?? 0,
          ...window
        ),
        ...each<{
          viewerId: number;
          mailboxId: number;
          emailId: number;
          changeId: number;
          high: number;
        }>(
          db,
          `SELECT s.viewerId, m.mailboxId, s.emailId, s.changeId, coalesce(c.highestChange, 0) AS high
           FROM user_seen s JOIN seen_viewers v ON v.viewerId = s.viewerId AND v.retired = 0
             JOIN emails e ON e.id = s.emailId JOIN memberships m ON m.emailId = s.emailId
             JOIN mailboxes mb ON mb.id = m.mailboxId
             LEFT JOIN seen_counts c ON c.viewerId = s.viewerId AND c.mailboxId = m.mailboxId
           WHERE s.changeId > e.updatedChange AND coalesce(c.highestChange, 0) < s.changeId
             AND ${within("s.emailId")}`,
          (r) =>
            `3: highestChange ${r.high} of viewer ${r.viewerId} in Mailbox ${r.mailboxId} is below Email ${r.emailId}'s own change ${r.changeId}`,
          ...window
        ),
      ]
    : [];

// From v31 (ADR 0035); earlier schemas, which upgrade tests check, store neither.
const hasImapState = (db: Db): boolean =>
  db.exec(
    "SELECT 1 FROM pragma_table_info('mailboxes') WHERE name = 'highestModseq'"
  ).length > 0;

/** SQL over a Mailbox `mb`: the largest of its Emails' `updatedChange` and its Tombstones' change ids. */
const RECOMPUTED_MODSEQ = `max(
  coalesce((SELECT max(e.updatedChange) FROM memberships m JOIN emails e ON e.id = m.emailId
    WHERE m.mailboxId = mb.id), 0),
  coalesce((SELECT max(t.changeId) FROM tombstones t WHERE t.mailboxId = mb.id), 0))`;

// 3. A stored HIGHESTMODSEQ matches a recount from the Emails and Tombstones, both bounded below by
// `tombstone_floor - 1`, as pruning a Tombstone cuts it from the recount alone (ADR 0020, ADR 0035).
const storedModseqs = (db: Db): string[] =>
  hasImapState(db)
    ? each<{ id: number; stored: number; recount: number }>(
        db,
        `SELECT id, stored, recount FROM (
           SELECT mb.id, mb.highestModseq AS stored, ${RECOMPUTED_MODSEQ} AS recount
           FROM mailboxes mb WHERE mb.highestModseq IS NOT NULL)
         WHERE max(stored, ?) <> max(recount, ?)`,
        (r) =>
          `3: Mailbox ${r.id} highestModseq ${r.stored} but recount ${r.recount}`,
        (meta(db, "tombstone_floor") ?? 1) - 1,
        (meta(db, "tombstone_floor") ?? 1) - 1
      )
    : [];

// 3. EmailDelivery takes the change id of the delivery's own Email Change, so it never passes Email
// (and Email never passes the counter, above).
const deliveryState = (db: Db): string[] => {
  const delivery = meta(db, "state_EmailDelivery") ?? 0;
  const email = meta(db, "state_Email") ?? 0;
  return delivery > email
    ? [`3: state_EmailDelivery ${delivery} is above state_Email ${email}`]
    : [];
};

// 4. A Tombstone never claims a change id that has not been committed, nor one below
// `tombstone_floor`, which never passes the next change id.
const tombstones = (db: Db): string[] => {
  const value = meta(db, "change_counter") ?? 0;
  const floor = meta(db, "tombstone_floor") ?? 1;
  const out = each<{ mailboxId: number; uid: number; changeId: number }>(
    db,
    "SELECT mailboxId, uid, changeId FROM tombstones WHERE changeId > ? OR changeId < ?",
    (r) => `4: Tombstone ${r.mailboxId}/${r.uid} has change id ${r.changeId}`,
    value,
    Math.max(floor, 1)
  );
  if (floor > value + 1) {
    out.push(`4: tombstone_floor ${floor} is above the counter ${value}`);
  }
  return out;
};

// 5. Counters equal a recount from memberships and keywords.
const counters = (db: Db): string[] =>
  each<{ id: number; stored: string; recount: string }>(
    db,
    `SELECT id, stored, recount FROM (
       SELECT mb.id,
         mb.totalEmails || '/' || mb.unreadEmails || '/' || mb.totalThreads || '/' || mb.unreadThreads AS stored,
         (SELECT count(*) FROM memberships m WHERE m.mailboxId = mb.id) || '/' ||
         (SELECT count(*) FROM memberships m WHERE m.mailboxId = mb.id AND ${UNREAD}) || '/' ||
         (SELECT count(DISTINCT e.threadId) FROM memberships m JOIN emails e ON e.id = m.emailId
            WHERE m.mailboxId = mb.id) || '/' ||
         (SELECT count(DISTINCT e.threadId) FROM memberships m JOIN emails e ON e.id = m.emailId
            WHERE m.mailboxId = mb.id AND ${UNREAD}) AS recount
       FROM mailboxes mb)
     WHERE stored <> recount`,
    (r) => `5: Mailbox ${r.id} counters ${r.stored} but recount ${r.recount}`
  );

// 5. A stored `totalSize` equals a recount of its Emails' octets (ADR 0035).
const totalSizes = (db: Db): string[] =>
  hasImapState(db)
    ? each<{ id: number; stored: number; recount: number }>(
        db,
        `SELECT id, stored, recount FROM (
           SELECT mb.id, mb.totalSize AS stored,
             (SELECT coalesce(sum(e.size), 0) FROM memberships m JOIN emails e ON e.id = m.emailId
              WHERE m.mailboxId = mb.id) AS recount
           FROM mailboxes mb WHERE mb.totalSize IS NOT NULL)
         WHERE stored <> recount`,
        (r) =>
          `5: Mailbox ${r.id} totalSize ${r.stored} but recount ${r.recount}`
      )
    : [];

/** The viewer id `v.viewerId`'s unread test of Membership `m`: their own `$seen`, else the shared one. */
const VIEWER_UNREAD = `NOT EXISTS (SELECT 1 FROM keywords k WHERE k.emailId = m.emailId AND k.keyword = '$draft')
  AND NOT coalesce((SELECT s.seen FROM user_seen s WHERE s.emailId = m.emailId AND s.viewerId = v.viewerId),
    EXISTS (SELECT 1 FROM keywords k WHERE k.emailId = m.emailId AND k.keyword = '$seen'))`;

// 5. Each current viewer id's counters, the Mailbox's plus its difference, equal a recount with their
// own `$seen` in place of the shared one.
const viewerCounters = (db: Db): string[] =>
  hasOwnSeen(db)
    ? each<{ viewerId: number; id: number; stored: string; recount: string }>(
        db,
        `SELECT viewerId, id, stored, recount FROM (
           SELECT v.viewerId, mb.id,
             (mb.unreadEmails + coalesce(c.unreadEmails, 0)) || '/' ||
             (mb.unreadThreads + coalesce(c.unreadThreads, 0)) AS stored,
             (SELECT count(*) FROM memberships m WHERE m.mailboxId = mb.id AND ${VIEWER_UNREAD}) || '/' ||
             (SELECT count(DISTINCT e.threadId) FROM memberships m JOIN emails e ON e.id = m.emailId
                WHERE m.mailboxId = mb.id AND ${VIEWER_UNREAD}) AS recount
           FROM seen_viewers v JOIN mailboxes mb
             LEFT JOIN seen_counts c ON c.viewerId = v.viewerId AND c.mailboxId = mb.id
           WHERE v.retired = 0)
         WHERE stored <> recount`,
        (r) =>
          `5: Mailbox ${r.id} unread counters ${r.stored} for viewer ${r.viewerId} but recount ${r.recount}`
      )
    : [];

// From v23 (ADR 0029); earlier schemas, which upgrade tests check, have none.
const hasThreadCounts = (db: Db): boolean => hasTable(db, "thread_counts");

/**
 * Stored pair counts against their recount, each SQL selecting `pair` (`threadId/mailboxId` and a
 * viewer id) and `counts` with the window's two parameters, each read once: the stored rows the
 * recount lacks, then the recounted rows the store lacks, as labels.
 */
const pairDrift = (
  db: Db,
  stored: string,
  recount: string,
  window: Window
): { stored: string[]; recount: string[] } => {
  const rows = db.exec<{ side: number; pair: string; counts: string }>(
    `WITH a AS MATERIALIZED (${stored}), b AS MATERIALIZED (${recount})
     SELECT 0 AS side, pair, counts FROM (SELECT pair, counts FROM a EXCEPT SELECT pair, counts FROM b)
     UNION ALL
     SELECT 1, pair, counts FROM (SELECT pair, counts FROM b EXCEPT SELECT pair, counts FROM a)
     ORDER BY side, pair, counts`,
    ...window,
    ...window
  );
  const side = (which: number) =>
    rows.filter((r) => r.side === which).map((r) => `${r.pair}:${r.counts}`);
  return { recount: side(1), stored: side(0) };
};

// 5. Each (Mailbox, Thread) pair's stored counts equal a recount from memberships and keywords: its
// Emails, and those neither `$seen` nor `$draft`; a pair with no Emails has no row (ADR 0029).
const threadCounts = (db: Db, window: Window = EVERY_ID): string[] => {
  if (!hasThreadCounts(db)) {
    return [];
  }
  const drift = pairDrift(
    db,
    `SELECT threadId || '/' || mailboxId AS pair, emails || '/' || unread AS counts
     FROM thread_counts WHERE ${within("threadId")}`,
    `SELECT e.threadId || '/' || m.mailboxId AS pair, count(*) || '/' || sum(${UNREAD}) AS counts
     FROM emails e JOIN memberships m ON m.emailId = e.id WHERE ${within("e.threadId")}
     GROUP BY e.threadId, m.mailboxId`,
    window
  );
  return [
    ...drift.stored.map((r) => `5: thread counts ${r} but recount differs`),
    ...drift.recount.map((r) => `5: thread counts lack recount ${r}`),
  ];
};

// 5. Each current viewer id's stored adjustment of each pair equals a recount from its own `$seen`
// rows, and a zero one has no row.
const viewerThreadCounts = (db: Db, window: Window = EVERY_ID): string[] => {
  if (!hasThreadCounts(db)) {
    return [];
  }
  const drift = pairDrift(
    db,
    `SELECT c.threadId || '/' || c.mailboxId || '/' || c.viewerId AS pair,
       CAST(c.adjustment AS TEXT) AS counts
     FROM seen_thread_counts c JOIN seen_viewers v ON v.viewerId = c.viewerId AND v.retired = 0
     WHERE ${within("c.threadId")}`,
    `SELECT e.threadId || '/' || m.mailboxId || '/' || s.viewerId AS pair,
       CAST(sum((${VIEWER_UNREAD}) - (${UNREAD})) AS TEXT) AS counts
     FROM user_seen s JOIN seen_viewers v ON v.viewerId = s.viewerId AND v.retired = 0
       JOIN emails e ON e.id = s.emailId JOIN memberships m ON m.emailId = e.id
     WHERE ${OWN_ROWS_IN_THREADS}
     GROUP BY e.threadId, m.mailboxId, s.viewerId HAVING counts <> '0'`,
    window
  );
  return [
    ...drift.stored.map(
      (r) => `5: viewer thread counts ${r} but recount differs`
    ),
    ...drift.recount.map((r) => `5: viewer thread counts lack recount ${r}`),
  ];
};

// 6. A viewer id's thread counts name a viewer id.
const viewerThreadCountsDangling = (db: Db): string[] =>
  hasThreadCounts(db)
    ? each<{ viewerId: number }>(
        db,
        `SELECT DISTINCT viewerId FROM seen_thread_counts c
         WHERE NOT EXISTS (SELECT 1 FROM seen_viewers v WHERE v.viewerId = c.viewerId)`,
        (r) => `6: viewer thread counts of viewer ${r.viewerId} are dangling`
      )
    : [];

// 6. Own `$seen` rows name a live Email and a viewer id; counts name a live Mailbox and a current
// viewer id; a User has at most one current viewer id.
const ownSeenDangling = (db: Db, window: Window = EVERY_ID): string[] =>
  hasOwnSeen(db)
    ? each<{ emailId: number; viewerId: number }>(
        db,
        `SELECT emailId, viewerId FROM user_seen s
         WHERE (NOT EXISTS (SELECT 1 FROM emails e WHERE e.id = s.emailId)
            OR NOT EXISTS (SELECT 1 FROM seen_viewers v WHERE v.viewerId = s.viewerId))
           AND ${within("s.emailId")}`,
        (r) => `6: own $seen ${r.emailId}/${r.viewerId} is dangling`,
        ...window
      )
    : [];

const ownSeenRows = (db: Db): string[] =>
  hasOwnSeen(db)
    ? [
        ...each<{ viewerId: number; mailboxId: number }>(
          db,
          `SELECT viewerId, mailboxId FROM seen_counts c
           WHERE NOT EXISTS (SELECT 1 FROM mailboxes mb WHERE mb.id = c.mailboxId)
              OR NOT EXISTS (SELECT 1 FROM seen_viewers v WHERE v.viewerId = c.viewerId AND v.retired = 0)`,
          (r) => `6: seen counts ${r.viewerId}/${r.mailboxId} are dangling`
        ),
        ...each<{ userId: string }>(
          db,
          "SELECT userId FROM seen_viewers WHERE retired = 0 GROUP BY userId HAVING count(*) > 1",
          (r) => `6: User "${r.userId}" has more than one current viewer id`
        ),
      ]
    : [];

// 6. Label rules.
const labels = (db: Db, window: Window = EVERY_ID): string[] => [
  ...each<{ id: number }>(
    db,
    `SELECT id FROM emails e WHERE ${within("e.id")}
       AND NOT EXISTS (SELECT 1 FROM memberships m WHERE m.emailId = e.id)`,
    (r) => `6: Email ${r.id} has no Membership`,
    ...window
  ),
  ...each<{ emailId: number }>(
    db,
    // `+` keeps the window's range on the primary key the way in, not the Mailbox's uids.
    `SELECT DISTINCT m.emailId FROM memberships m JOIN mailboxes mb ON mb.id = +m.mailboxId
     WHERE mb.role IN ('trash', 'junk') AND ${within("m.emailId")}
       AND (SELECT count(*) FROM memberships o WHERE o.emailId = m.emailId) > 1`,
    (r) => `6: Email ${r.emailId} is in Trash or Junk and elsewhere`,
    ...window
  ),
  ...each<{ emailId: number; mailboxId: number }>(
    db,
    `SELECT m.emailId, m.mailboxId FROM memberships m
     WHERE ${within("m.emailId")} AND (NOT EXISTS (SELECT 1 FROM emails e WHERE e.id = m.emailId)
        OR (NOT EXISTS (SELECT 1 FROM mailboxes mb WHERE mb.id = m.mailboxId)
          AND NOT EXISTS (SELECT 1 FROM jobs j WHERE j.kind = ?
            AND json_extract(j.payloadJson, '$.mailboxId') = m.mailboxId)))`,
    (r) => `6: Membership ${r.emailId}/${r.mailboxId} is dangling`,
    ...window,
    MAILBOX_DESTROY_JOB
  ),
];

// 7. A message blob's refcount counts its Emails and held Emails; one at zero has its grace.
const blobRefcounts = (db: Db, window: Window = whole(BLOB_KEYS)): string[] =>
  each<{
    hash: string;
    refcount: number;
    deleteAfter: number | null;
    n: number;
  }>(
    db,
    `SELECT * FROM (
       SELECT b.hash, b.refcount, b.deleteAfter,
         (SELECT count(*) FROM emails e WHERE e.blobHash = b.hash)
         + (SELECT count(*) FROM held_emails h WHERE h.blobHash = b.hash) AS n
       FROM blobs b WHERE ${within("b.hash")})
     WHERE refcount <> n OR (refcount = 0) <> (deleteAfter IS NOT NULL)`,
    (r) =>
      `7: blob ${r.hash} refcount ${r.refcount}, ${r.n} references, deleteAfter ${r.deleteAfter}`,
    ...window
  );

// From v36, a sharee's Emails and the ones held after their destroy.
const shareCreated = (db: Db): boolean =>
  hasColumn(db, "emails", "shareCreated");

// 7. Every Email's blob has its row, and from v36 each sharee Email its shadow: one read of the
// window's Emails, so a restore's finish checks the shadows a window at a time too.
const emailBlobs = (db: Db, window: Window = EVERY_ID): string[] => {
  const noShadow = shareCreated(db)
    ? "e.shareCreated = 1 AND NOT EXISTS (SELECT 1 FROM share_blobs s WHERE s.hash = e.blobHash)"
    : "0";
  return each<{ id: number; noBlob: number }>(
    db,
    `SELECT * FROM (
       SELECT id, NOT EXISTS (SELECT 1 FROM blobs b WHERE b.hash = e.blobHash) AS noBlob,
         ${noShadow} AS noShadow
       FROM emails e WHERE ${within("e.id")})
     WHERE noBlob OR noShadow`,
    (r) =>
      r.noBlob
        ? `7: Email ${r.id} references a missing blob`
        : `7: sharee Email ${r.id} has no shadow blob`,
    ...window
  );
};

// The sharees' shadow blobs' charges are a part of the usage (v36). A term of its own: a Durable
// Object's SQLite allows five terms in a compound SELECT, which the blobs fill.
const shareeCharges = (db: Db): string =>
  shareCreated(db)
    ? " + (SELECT coalesce(sum(charge), 0) FROM share_blobs)"
    : "";

// 7. Each shadow blob's refcount is its sharee Emails, live and held, and its grace starts at 0;
// each held sharee Email has its shadow (a live one's is `emailBlobs`).
const shareBlobs = (db: Db): string[] =>
  shareCreated(db)
    ? [
        ...each<{
          hash: string;
          refcount: number;
          deleteAfter: number | null;
          n: number;
        }>(
          db,
          `SELECT * FROM (
             SELECT b.hash, b.refcount, b.deleteAfter,
               (SELECT count(*) FROM emails e WHERE e.blobHash = b.hash AND e.shareCreated = 1)
               + (SELECT count(*) FROM held_emails h WHERE h.blobHash = b.hash AND h.shareCreated = 1)
               AS n
             FROM share_blobs b)
           WHERE refcount <> n OR (refcount = 0) <> (deleteAfter IS NOT NULL)`,
          (r) =>
            `7: shadow blob ${r.hash} refcount ${r.refcount}, ${r.n} sharee references, deleteAfter ${r.deleteAfter}`
        ),
        ...each<{ hash: string }>(
          db,
          `SELECT DISTINCT blobHash AS hash FROM held_emails
           WHERE shareCreated = 1 AND blobHash NOT IN (SELECT hash FROM share_blobs)`,
          (r) => `7: held sharee Emails of ${r.hash} have no shadow blob`
        ),
      ]
    : [];

// 7. Submission and Sieve blob refcounts and grace, and usage.
const blobs = (db: Db): string[] => {
  const out = [
    ...each<{
      hash: string;
      refcount: number;
      deleteAfter: number | null;
      n: number;
    }>(
      db,
      `SELECT * FROM (
         SELECT b.hash, b.refcount, b.deleteAfter,
           (SELECT count(*) FROM submissions s WHERE s.mimeHash = b.hash) AS n
         FROM submission_blobs b)
       WHERE refcount <> n OR (refcount = 0) <> (deleteAfter IS NOT NULL)`,
      (r) =>
        `7: submission blob ${r.hash} refcount ${r.refcount}, ${r.n} references, deleteAfter ${r.deleteAfter}`
    ),
    ...each<{ id: number }>(
      db,
      `SELECT id FROM submissions s
       WHERE NOT EXISTS (SELECT 1 FROM submission_blobs b WHERE b.hash = s.mimeHash)`,
      (r) => `7: Submission ${r.id} references a missing submission blob`
    ),
    ...each<{
      hash: string;
      refcount: number;
      deleteAfter: number | null;
      n: number;
    }>(
      db,
      `SELECT * FROM (
         SELECT b.hash, b.refcount, b.deleteAfter,
           (SELECT count(*) FROM sieve_scripts s WHERE s.blobHash = b.hash) AS n
         FROM sieve_blobs b)
       WHERE refcount <> n OR (refcount = 0) <> (deleteAfter IS NOT NULL)`,
      (r) =>
        `7: sieve blob ${r.hash} refcount ${r.refcount}, ${r.n} references, deleteAfter ${r.deleteAfter}`
    ),
    ...each<{ id: number }>(
      db,
      `SELECT id FROM sieve_scripts s WHERE blobHash IS NOT NULL
       AND NOT EXISTS (SELECT 1 FROM sieve_blobs b WHERE b.hash = s.blobHash)`,
      (r) => `7: Sieve script ${r.id} references a missing sieve blob`
    ),
  ];
  const [bytes] = db.exec<{ total: number | null }>(
    `SELECT coalesce(sum(size), 0)${shareeCharges(db)} AS total FROM (
       SELECT hash AS id, size FROM blobs
       UNION ALL
       SELECT hash AS id, size FROM submission_blobs s
         WHERE NOT EXISTS (SELECT 1 FROM blobs b WHERE b.hash = s.hash)
       UNION ALL
       SELECT hash AS id, size FROM sieve_blobs s
         WHERE NOT EXISTS (SELECT 1 FROM blobs b WHERE b.hash = s.hash)
           AND NOT EXISTS (SELECT 1 FROM submission_blobs a WHERE a.hash = s.hash)
       UNION ALL SELECT blobId AS id, size FROM uploads
       UNION ALL SELECT id, size FROM shares
     )`
  );
  const used = meta(db, "used_bytes") ?? 0;
  if (used !== (bytes?.total ?? 0)) {
    out.push(`7: used_bytes ${used} but blobs total ${bytes?.total ?? 0}`);
  }
  return out;
};

// 8. Ids and change ids stay below 2^53.
const ids = (db: Db): string[] => {
  const nextEmail = meta(db, "next_email_id") ?? 1;
  const out = (["change_counter", "next_email_id", "next_thread_id"] as const)
    .map((key) => [key, meta(db, key) ?? 0] as const)
    .filter(([, value]) => !Number.isSafeInteger(value) || value >= MAX_ID)
    .map(([key, value]) => `8: ${key} ${value} is not below 2^53`);
  return [
    ...out,
    ...each<{ id: number }>(
      db,
      "SELECT max(id) AS id FROM emails HAVING max(id) >= ?",
      (r) => `8: Email id ${r.id} is not below next_email_id ${nextEmail}`,
      nextEmail
    ),
  ];
};

// The newest owner-origin Email of e's Message-ID is e. A sharee's create (from v36) never takes a
// Message-ID's row, so an id only sharees' Emails hold is held to a live Thread alone (`threads`).
const newestOwnerOrigin = (db: Db): string =>
  shareCreated(db)
    ? `e.shareCreated IS NULL
       AND e.id = (SELECT max(id) FROM emails n WHERE n.shareCreated IS NULL AND n.messageId = e.messageId)`
    : "e.id = (SELECT max(id) FROM emails n WHERE n.messageId = e.messageId)";

// 9. The newest owner-origin Email holding a Message-ID is reachable through thread_refs; each Email
// is in a live Thread, its first Thread was issued and its source's object ids are whole.
const emailThreads = (db: Db, window: Window = EVERY_ID): string[] => [
  ...each<{
    id: number;
    messageId: string;
    threadId: number;
    ref: number | null;
  }>(
    db,
    `SELECT e.id, e.messageId, e.threadId, r.threadId AS ref FROM emails e
     LEFT JOIN thread_refs r ON r.messageId = e.messageId
     WHERE ${within("e.id")} AND e.messageId IS NOT NULL
       AND ${newestOwnerOrigin(db)}
       AND (r.threadId IS NULL OR r.threadId <> e.threadId)`,
    (r) =>
      `9: Email ${r.id} <${r.messageId}> is in Thread ${r.threadId} but thread_refs points at ${r.ref}`,
    ...window
  ),
  ...each<{ id: number; threadId: number }>(
    db,
    `SELECT id, threadId FROM emails e WHERE ${within("e.id")}
       AND NOT EXISTS (SELECT 1 FROM threads t WHERE t.id = e.threadId)`,
    (r) => `9: Email ${r.id} is in missing Thread ${r.threadId}`,
    ...window
  ),
  // A first Thread was issued. It may be the Email's Thread again: a Restore re-creates a Thread
  // merged away while its dump was read, and a later merge may keep that one.
  ...(hasFirstThread(db)
    ? each<{ id: number; firstThreadId: number }>(
        db,
        `SELECT id, firstThreadId FROM emails WHERE firstThreadId >= ? AND ${within("id")}`,
        (r) =>
          `9: Email ${r.id} has first Thread ${r.firstThreadId}, never issued`,
        meta(db, "next_thread_id") ?? 1,
        ...window
      )
    : []),
  // A cross-Account copy keeps both of its source's IMAP ids or neither (ADR 0040; from v34).
  ...(hasColumn(db, "emails", "objectEmailId")
    ? each<{ id: number }>(
        db,
        `SELECT id FROM emails WHERE ${within("id")} AND ((objectEmailId IS NULL) != (objectThreadId IS NULL)
           OR substr(objectEmailId, 1, 1) != 'E' OR substr(objectThreadId, 1, 1) != 'T')`,
        (r) =>
          `9: Email ${r.id} keeps one of its source's object ids, or a malformed one`,
        ...window
      )
    : []),
];

// 9. Threads and refs are live.
const threads = (db: Db): string[] => [
  ...each<{ messageId: string; threadId: number }>(
    db,
    "SELECT messageId, threadId FROM thread_refs r WHERE NOT EXISTS (SELECT 1 FROM threads t WHERE t.id = r.threadId)",
    (r) =>
      `9: thread_refs <${r.messageId}> points at missing Thread ${r.threadId}`
  ),
  ...each<{ id: number }>(
    db,
    "SELECT id FROM threads t WHERE NOT EXISTS (SELECT 1 FROM emails e WHERE e.threadId = t.id)",
    (r) => `9: Thread ${r.id} has no Email`
  ),
];

// The Mailbox tree: parents exist, no cycles, at most MAX_MAILBOX_DEPTH deep, unique sibling names
// within the octet cap, and role Mailboxes at the top level under their canonical names.
const mailboxTree = (db: Db): string[] => [
  ...each<{ id: number; parentId: number }>(
    db,
    `SELECT id, parentId FROM mailboxes m
     WHERE parentId IS NOT NULL AND NOT EXISTS (SELECT 1 FROM mailboxes p WHERE p.id = m.parentId)`,
    (r) => `tree: Mailbox ${r.id} has missing parent ${r.parentId}`
  ),
  // From v9; earlier schemas, which upgrade tests check, have no subscriptions to dangle.
  ...(hasTable(db, "mailbox_subscriptions")
    ? each<{ userId: string; mailboxId: number }>(
        db,
        `SELECT userId, mailboxId FROM mailbox_subscriptions s
         WHERE NOT EXISTS (SELECT 1 FROM mailboxes m WHERE m.id = s.mailboxId)`,
        (r) => `tree: subscription ${r.userId}/${r.mailboxId} is dangling`
      )
    : []),
  ...each<{ id: number }>(
    db,
    `WITH RECURSIVE up(start, parentId, depth) AS (
       SELECT id, parentId, 1 FROM mailboxes
       UNION ALL SELECT up.start, m.parentId, up.depth + 1 FROM up JOIN mailboxes m ON m.id = up.parentId
       WHERE up.depth <= ?)
     SELECT start AS id FROM up GROUP BY start HAVING max(depth) > ?`,
    (r) =>
      `tree: Mailbox ${r.id} is in a cycle or deeper than ${MAX_MAILBOX_DEPTH}`,
    MAX_MAILBOX_DEPTH,
    MAX_MAILBOX_DEPTH
  ),
  ...each<{ name: string }>(
    db,
    "SELECT name FROM mailboxes GROUP BY coalesce(parentId, 0), name HAVING count(*) > 1",
    (r) => `tree: sibling name ${JSON.stringify(r.name)} is not unique`
  ),
  ...db
    .exec<{ id: number; name: string }>("SELECT id, name FROM mailboxes")
    .filter(
      (r) =>
        r.name.trim() === "" ||
        r.name !== r.name.normalize("NFC") ||
        encoder.encode(r.name).length > MAX_MAILBOX_NAME_OCTETS
    )
    .map(
      (r) =>
        `tree: Mailbox ${r.id} name is blank, not NFC or over ${MAX_MAILBOX_NAME_OCTETS} octets`
    ),
  ...db
    .exec<{
      id: number;
      role: MailboxRole;
      name: string;
      parentId: number | null;
    }>("SELECT id, role, name, parentId FROM mailboxes WHERE role IS NOT NULL")
    .filter((r) => r.parentId !== null || r.name !== ROLE_NAMES[r.role])
    .map(
      (r) =>
        `tree: role Mailbox ${r.role} is not top-level ${ROLE_NAMES[r.role]}`
    ),
];

// Stored sort keys and the threading key match what delivery computes from the subject, from and
// to fields.
const sortKeys = (db: Db): string[] =>
  db
    .exec<{
      id: number;
      subject: string | null;
      fromJson: string;
      toJson: string;
      subjectSortKey: string;
      fromSortKey: string;
      toSortKey: string;
      normalizedSubject: string;
    }>(
      "SELECT id, subject, fromJson, toJson, subjectSortKey, fromSortKey, toSortKey, normalizedSubject FROM emails"
    )
    .filter(
      (r) =>
        r.subjectSortKey !== sortKey(r.subject ?? "") ||
        r.fromSortKey !==
          addressSortKey(JSON.parse(r.fromJson) as MailAddress[]) ||
        r.toSortKey !== addressSortKey(JSON.parse(r.toJson) as MailAddress[]) ||
        r.normalizedSubject !== normalizeSubject(r.subject ?? "")
    )
    .map((r) => `sort: Email ${r.id} has stale sort or threading keys`);

// Not one of the nine, but cheap: the full-text index has one row per Email, and one per destroyed
// Email whose rows the purge job has yet to delete, which `stale_fts` lists (ADR 0046). Paged, each
// window of ids counts its own rows.
const fullText = (db: Db, window: Window = EVERY_ID): string[] => {
  const stale = hasTable(db, "stale_fts");
  return each<{ n: number }>(
    db,
    `SELECT n FROM (SELECT
       (SELECT count(*) FROM fts_docs c WHERE ${within("c.rowid")}
          AND NOT EXISTS (SELECT 1 FROM emails e WHERE e.id = c.rowid)
          ${stale ? "AND NOT EXISTS (SELECT 1 FROM stale_fts s WHERE s.rowid = c.rowid)" : ""})
       + (SELECT count(*) FROM emails e WHERE ${within("e.id")}
          AND NOT EXISTS (SELECT 1 FROM fts_docs c WHERE c.rowid = e.id))
       ${stale ? `+ (SELECT count(*) FROM stale_fts s JOIN emails e ON e.id = s.rowid WHERE ${within("s.rowid")})` : ""} AS n)
     WHERE n > 0`,
    (r) => `fts: ${r.n} rows out of step with emails`,
    ...window,
    ...window,
    ...(stale ? window : [])
  );
};

/**
 * 7. A finalized SMTP Submission has the `settledAt` its 7-day retention counts from (v33), whether
 * the send job ended it or a suspension or revoked Grant canceled it; without one the prune never
 * releases its MIME.
 */
const smtpRetention = (db: Db): string[] => {
  const [table] = db.exec<{ sql: string }>(
    "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'submissions'"
  );
  return table?.sql.includes("settledAt")
    ? each<{ id: number }>(
        db,
        "SELECT id FROM submissions WHERE origin = 'smtp' AND finalized = 1 AND settledAt IS NULL",
        (r) => `7: finalized SMTP Submission ${r.id} has no settledAt`
      )
    : [];
};

/**
 * Returns one message per violated rule; empty when the store is sound. `sortKeys: false` leaves
 * out the checks that read every Email or card into memory (the keys and derived columns are
 * computed from the row itself, so copying whole rows cannot break them): a restore's gate on a
 * large store runs without them.
 */
export const verifyInvariants = (
  db: Db,
  { sortKeys: checkSortKeys = true }: { sortKeys?: boolean } = {}
): string[] => [
  ...uids(db),
  ...counter(db),
  ...subscriberStates(db),
  ...ownSeenChanges(db),
  ...storedModseqs(db),
  ...deliveryState(db),
  ...tombstones(db),
  ...counters(db),
  ...totalSizes(db),
  ...viewerCounters(db),
  ...threadCounts(db),
  ...viewerThreadCounts(db),
  ...viewerThreadCountsDangling(db),
  ...labels(db),
  ...ownSeenDangling(db),
  ...ownSeenRows(db),
  ...blobRefcounts(db),
  ...emailBlobs(db),
  ...blobs(db),
  ...shareBlobs(db),
  ...smtpRetention(db),
  ...ids(db),
  ...emailThreads(db),
  ...threads(db),
  ...fullText(db),
  ...mailboxTree(db),
  ...contactInvariants(db, { derived: checkSortKeys }),
  ...calendarInvariants(db, { derived: checkSortKeys }),
  ...sharingInvariants(db),
  ...(checkSortKeys ? sortKeys(db) : []),
];

// 5. Paged: each Mailbox's counters equal the sums of its pairs, which `threadCounts` checks against
// a recount a window of Threads at a time. A Mailbox's Threads are its pairs, so this stands for
// `counters` without reading every Membership at once.
const pairCounters = (db: Db): string[] =>
  each<{ id: number; stored: string; recount: string }>(
    db,
    `SELECT id, stored, recount FROM (
       SELECT mb.id,
         mb.totalEmails || '/' || mb.unreadEmails || '/' || mb.totalThreads || '/' || mb.unreadThreads AS stored,
         coalesce(t.emails, 0) || '/' || coalesce(t.unread, 0) || '/' || coalesce(t.threads, 0) || '/' ||
           coalesce(t.unreadThreads, 0) AS recount
       FROM mailboxes mb LEFT JOIN (${PAIR_TOTALS}) t ON t.mailboxId = mb.id)
     WHERE stored <> recount`,
    (r) => `5: Mailbox ${r.id} counters ${r.stored} but recount ${r.recount}`
  );

// 5. Paged: each current viewer id's differences from the Mailbox counters equal the sums of its
// pairs' adjustments, which `viewerThreadCounts` checks a window at a time; with `pairCounters`
// this stands for `viewerCounters`. A window of viewer ids at a time.
const viewerPairCounters = (db: Db, window: Window): string[] =>
  hasOwnSeen(db)
    ? each<{ viewerId: number; id: number; stored: string; recount: string }>(
        db,
        `SELECT viewerId, id, stored, recount FROM (
           SELECT v.viewerId, mb.id,
             coalesce(c.unreadEmails, 0) || '/' || coalesce(c.unreadThreads, 0) AS stored,
             coalesce(d.unreadEmails, 0) || '/' || coalesce(d.unreadThreads, 0) AS recount
           FROM seen_viewers v JOIN mailboxes mb
             LEFT JOIN seen_counts c ON c.viewerId = v.viewerId AND c.mailboxId = mb.id
             LEFT JOIN (
               SELECT s.viewerId, s.mailboxId, sum(s.adjustment) AS unreadEmails,
                 sum((coalesce(t.unread, 0) + s.adjustment > 0) - (coalesce(t.unread, 0) > 0)) AS unreadThreads
               FROM seen_thread_counts s
                 LEFT JOIN thread_counts t ON t.threadId = s.threadId AND t.mailboxId = s.mailboxId
               WHERE ${within("s.viewerId")}
               GROUP BY s.viewerId, s.mailboxId) d ON d.viewerId = v.viewerId AND d.mailboxId = mb.id
           WHERE v.retired = 0 AND ${within("v.viewerId")})
         WHERE stored <> recount`,
        (r) =>
          `5: Mailbox ${r.id} unread differences ${r.stored} for viewer ${r.viewerId} but recount ${r.recount}`,
        ...window,
        ...window
      )
    : [];

/**
 * The checks of `verifyInvariants` without the sort keys, as pages of a restore's finish (ADR
 * 0050): the Account-wide ones at once, then each check of Emails, Threads or blobs a window of keys
 * at a time. A rule that spans rows checks them in one window: an Email's Memberships, Keywords
 * and documents share its id, a pair's Emails its Thread, and a blob's references are counted
 * whole. The Mailbox counters are checked against the pairs (`pairCounters`). At the latest schema
 * only.
 */
export const INVARIANT_PAGES: readonly CheckStep[] = [
  {
    check: (db) => [
      ...uids(db),
      ...counter(db),
      ...subscriberStates(db),
      ...storedModseqs(db),
      ...deliveryState(db),
      ...tombstones(db),
      ...pairCounters(db),
      ...totalSizes(db),
      ...viewerThreadCountsDangling(db),
      ...ownSeenRows(db),
      ...blobs(db),
      ...shareBlobs(db),
      ...smtpRetention(db),
      ...ids(db),
      ...threads(db),
      ...mailboxTree(db),
      ...contactInvariants(db, { derived: false }),
      ...calendarInvariants(db, { derived: false }),
      ...sharingInvariants(db),
    ],
    name: "store",
  },
  {
    check: (db, window) => [
      ...ownSeenChanges(db, window),
      ...ownSeenDangling(db, window),
    ],
    keys: EMAIL_KEYS,
    name: "ownSeen",
  },
  { check: labels, keys: EMAIL_KEYS, name: "labels" },
  { check: emailBlobs, keys: EMAIL_KEYS, name: "emailBlobShadows" },
  { check: emailThreads, keys: EMAIL_KEYS, name: "emailThreads" },
  { check: fullText, keys: EMAIL_KEYS, name: "fullText" },
  { check: threadCounts, keys: THREAD_KEYS, name: "threadCounts" },
  {
    check: viewerThreadCounts,
    keys: OWN_THREAD_KEYS,
    name: "viewerThreadCounts",
  },
  { check: blobRefcounts, keys: BLOB_KEYS, name: "blobRefcounts" },
  {
    check: viewerPairCounters,
    keys: VIEWER_KEYS,
    name: "viewerCounters",
  },
];

interface Membership {
  emailId: number;
  mailboxId: number;
  uid: number;
}

interface Snapshot {
  counter: number;
  epoch: number;
  /** Each Email's first Thread, its THREADID (ADR 0020). */
  firstThreads: Map<number, number>;
  tombstoneFloor: number;
  /** Each Tombstone's change id, by `mailboxId:uid`. */
  tombstones: Map<string, number>;
  mailboxes: Map<number, { uidValidity: number; uidNext: number }>;
  memberships: Map<string, Membership>;
  maxUid: Map<number, number>;
  maxMailboxId: number;
  identities: Set<number>;
  maxIdentityId: number;
  /** Each Email's MODSEQ for each User with own `$seen` or a floor, by `userId:emailId` (ADR 0024). */
  modseqs: Map<string, number>;
  /** Each `seen_counts.highestChange`, by `viewerId:mailboxId`. */
  highestChanges: Map<string, number>;
  /** Each User's own Email state and floor. */
  emailStates: Map<string, { changeId: number; floorChange: number }>;
  /** Each User's HIGHESTMODSEQ of each Mailbox, by `userId:mailboxId`, the owner's as `''` (ADR 0035). */
  highestModseqs: Map<string, number>;
}

/**
 * Each User's HIGHESTMODSEQ of each Mailbox from a recount: the Mailbox's own, the User's
 * `highestChange` there and their floor (ADR 0024, ADR 0035); the owner's alone before v16.
 */
const highestModseqsOf = (db: Db): Map<string, number> => {
  const low = (meta(db, "tombstone_floor") ?? 1) - 1;
  const mailboxes = `SELECT mb.id, max(${RECOMPUTED_MODSEQ}, ${low}) AS hms FROM mailboxes mb`;
  const rows = hasOwnSeen(db)
    ? db.exec<{ userId: string; id: number; hms: number }>(
        `WITH r AS (${mailboxes}),
           u(userId) AS (SELECT '' UNION SELECT userId FROM seen_viewers WHERE retired = 0
             UNION SELECT subscriber FROM email_states)
         SELECT u.userId, r.id,
           max(r.hms, coalesce(c.highestChange, 0), coalesce(st.floorChange, 0)) AS hms
         FROM u CROSS JOIN r
           LEFT JOIN seen_viewers v ON v.userId = u.userId AND v.retired = 0
           LEFT JOIN seen_counts c ON c.viewerId = v.viewerId AND c.mailboxId = r.id
           LEFT JOIN email_states st ON st.subscriber = u.userId`
      )
    : db
        .exec<{ id: number; hms: number }>(mailboxes)
        .map((r) => ({ ...r, userId: "" }));
  return new Map(rows.map((r) => [`${r.userId}:${r.id}`, r.hms] as const));
};

/** The own `$seen` marks the tracker compares (ADR 0024); none before v16. */
const ownSeenOf = (
  db: Db
): Pick<Snapshot, "modseqs" | "highestChanges" | "emailStates"> => {
  if (!hasOwnSeen(db)) {
    return {
      emailStates: new Map(),
      highestChanges: new Map(),
      modseqs: new Map(),
    };
  }
  return {
    emailStates: new Map(
      db
        .exec<{ subscriber: string; changeId: number; floorChange: number }>(
          "SELECT subscriber, changeId, floorChange FROM email_states"
        )
        .map((r) => [r.subscriber, r] as const)
    ),
    highestChanges: new Map(
      db
        .exec<{ viewerId: number; mailboxId: number; highestChange: number }>(
          "SELECT viewerId, mailboxId, highestChange FROM seen_counts"
        )
        .map((r) => [`${r.viewerId}:${r.mailboxId}`, r.highestChange] as const)
    ),
    modseqs: new Map(
      db
        .exec<{ userId: string; id: number; modseq: number }>(
          `SELECT u.userId, e.id,
             max(e.updatedChange, coalesce(s.changeId, 0), coalesce(st.floorChange, 0)) AS modseq
           FROM (SELECT userId FROM seen_viewers WHERE retired = 0
                 UNION SELECT subscriber FROM email_states WHERE subscriber <> '') u
             CROSS JOIN emails e
             LEFT JOIN seen_viewers v ON v.userId = u.userId AND v.retired = 0
             LEFT JOIN user_seen s ON s.emailId = e.id AND s.viewerId = v.viewerId
             LEFT JOIN email_states st ON st.subscriber = u.userId`
        )
        .map((r) => [`${r.userId}:${r.id}`, r.modseq] as const)
    ),
  };
};

/** The Tombstone floor, and each Tombstone's change id by `mailboxId:uid`. */
const tombstonesOf = (
  db: Db
): Pick<Snapshot, "tombstoneFloor" | "tombstones"> => ({
  tombstoneFloor: meta(db, "tombstone_floor") ?? 1,
  tombstones: new Map(
    db
      .exec<{ mailboxId: number; uid: number; changeId: number }>(
        "SELECT mailboxId, uid, changeId FROM tombstones"
      )
      .map((r) => [`${r.mailboxId}:${r.uid}`, r.changeId] as const)
  ),
});

/** Each Mailbox's UIDVALIDITY and uidNext, the largest Mailbox id seen, and the Epoch they hold in. */
const mailboxesOf = (
  db: Db,
  previous: Snapshot | null
): Pick<Snapshot, "epoch" | "mailboxes" | "maxMailboxId"> => {
  const mailboxes = new Map<number, { uidValidity: number; uidNext: number }>();
  let maxMailboxId = previous?.maxMailboxId ?? 0;
  for (const row of db.exec<{
    id: number;
    uidValidity: number;
    uidNext: number;
  }>("SELECT id, uidValidity, uidNext FROM mailboxes")) {
    mailboxes.set(row.id, row);
    maxMailboxId = Math.max(maxMailboxId, row.id);
  }
  return { epoch: meta(db, "epoch") ?? 0, mailboxes, maxMailboxId };
};

const snapshot = (db: Db, previous: Snapshot | null): Snapshot => {
  const maxUid = previous
    ? new Map(previous.maxUid)
    : new Map<number, number>();
  const memberships = new Map<string, Membership>();
  for (const row of db.exec<Membership>(
    "SELECT emailId, mailboxId, uid FROM memberships"
  )) {
    memberships.set(`${row.mailboxId}:${row.emailId}`, row);
    maxUid.set(
      row.mailboxId,
      Math.max(maxUid.get(row.mailboxId) ?? 0, row.uid)
    );
  }
  const identities = new Set(
    db.exec<{ id: number }>("SELECT id FROM identities").map((r) => r.id)
  );
  return {
    counter: meta(db, "change_counter") ?? 0,
    firstThreads: firstThreadsOf(db),
    highestModseqs: highestModseqsOf(db),
    identities,
    maxIdentityId: Math.max(previous?.maxIdentityId ?? 0, ...identities),
    maxUid,
    memberships,
    ...mailboxesOf(db, previous),
    ...tombstonesOf(db),
    ...ownSeenOf(db),
  };
};

// 3. A User's MODSEQ of an Email never goes back, nor does a Mailbox's own mark of it or a User's
// own Email state or floor, which are never pruned (RFC 7162 §3.1, ADR 0024).
/** Each mark of `next` below its value in `prev`, as a violation of invariant 3. */
const wentBack = (
  what: string,
  prev: ReadonlyMap<string, number>,
  next: ReadonlyMap<string, number>
): string[] =>
  [...next]
    .filter(([key, value]) => value < (prev.get(key) ?? value))
    .map(
      ([key, value]) =>
        `3: ${what} of ${key} went back from ${prev.get(key)} to ${value}`
    );

const ownSeenStep = (prev: Snapshot, next: Snapshot): string[] => [
  ...wentBack("MODSEQ", prev.modseqs, next.modseqs),
  ...wentBack("HIGHESTMODSEQ", prev.highestModseqs, next.highestModseqs),
  ...wentBack("highestChange", prev.highestChanges, next.highestChanges),
  ...[...prev.emailStates]
    .filter(([subscriber, before]) => {
      const after = next.emailStates.get(subscriber);
      return (
        !after ||
        after.changeId < before.changeId ||
        after.floorChange < before.floorChange
      );
    })
    .map(
      ([subscriber]) => `3: Email state of "${subscriber}" went back or went`
    ),
];

// 4. The floor never goes back, and a Tombstone at or above it stays: every removal from the floor
// on is still known, for QRESYNC's VANISHED (RFC 7162 §3.2.6).
const tombstoneStep = (prev: Snapshot, next: Snapshot): string[] => {
  const out: string[] = [];
  if (next.tombstoneFloor < prev.tombstoneFloor) {
    out.push(
      `4: tombstone_floor went back from ${prev.tombstoneFloor} to ${next.tombstoneFloor}`
    );
  }
  for (const [key, changeId] of prev.tombstones) {
    if (changeId >= next.tombstoneFloor && !next.tombstones.has(key)) {
      out.push(
        `4: Tombstone ${key} at change ${changeId} went, above the floor ${next.tombstoneFloor}`
      );
    }
  }
  return out;
};

// 9. An Email's first Thread, its THREADID, never changes (RFC 8474 §5.2).
const threadIdStep = (prev: Snapshot, next: Snapshot): string[] =>
  [...next.firstThreads]
    .filter(([id, first]) => (prev.firstThreads.get(id) ?? first) !== first)
    .map(
      ([id, first]) =>
        `9: Email ${id} first Thread changed from ${prev.firstThreads.get(id)} to ${first}`
    );

// 3. Exactly one step per transaction that wrote Changes, none otherwise.
const counterStep = (db: Db, prev: Snapshot, next: Snapshot): string[] => {
  const [row] = db.exec<{ n: number }>(
    hasTable(db, "own_changes")
      ? "SELECT (SELECT count(*) FROM changes WHERE changeId > ?) + (SELECT count(*) FROM own_changes WHERE changeId > ?) AS n"
      : "SELECT count(*) AS n FROM changes WHERE changeId > ? AND ? IS NOT NULL",
    prev.counter,
    prev.counter
  );
  const written = row?.n ?? 0;
  if (next.counter === prev.counter + 1) {
    return written === 0
      ? [`3: counter moved to ${next.counter} with no Change written`]
      : [];
  }
  if (next.counter === prev.counter) {
    return written > 0
      ? [`3: ${written} Changes written without moving the counter`]
      : [];
  }
  return [`3: counter moved from ${prev.counter} to ${next.counter}`];
};

// Identity ids are monotonic: a new Identity's id is above every id seen before.
const identityStep = (prev: Snapshot, next: Snapshot): string[] =>
  [...next.identities]
    .filter((id) => !prev.identities.has(id) && id <= prev.maxIdentityId)
    .map((id) => `identity: id ${id} was reused or went back`);

// 2. uidValidity never changes within an Epoch, and a Restore, which raises the Epoch, raises it
// (ADR 0035); uidNext never goes back; Mailbox ids are not reused.
const mailboxStep = (prev: Snapshot, next: Snapshot): string[] => {
  const restored = next.epoch !== prev.epoch;
  const out: string[] = [];
  for (const [id, mailbox] of next.mailboxes) {
    const before = prev.mailboxes.get(id);
    if (!before) {
      if (id <= prev.maxMailboxId) {
        out.push(`2: Mailbox id ${id} was reused`);
      }
      continue;
    }
    if (
      restored
        ? mailbox.uidValidity <= before.uidValidity
        : mailbox.uidValidity !== before.uidValidity
    ) {
      out.push(
        `2: Mailbox ${id} uidValidity changed from ${before.uidValidity} to ${mailbox.uidValidity}`
      );
    }
    if (mailbox.uidNext < before.uidNext) {
      out.push(
        `1: Mailbox ${id} uidNext went back from ${before.uidNext} to ${mailbox.uidNext}`
      );
    }
  }
  return out;
};

// 1 and 4. New Memberships take uids above every earlier uid; every removal left a Tombstone at this change id.
const membershipStep = (db: Db, prev: Snapshot, next: Snapshot): string[] => {
  const out: string[] = [];
  for (const [key, m] of next.memberships) {
    const before = prev.memberships.get(key);
    const isNew = !before || before.uid !== m.uid;
    if (isNew && m.uid <= (prev.maxUid.get(m.mailboxId) ?? 0)) {
      out.push(
        `1: Email ${m.emailId} got uid ${m.uid} in Mailbox ${m.mailboxId}, not above earlier uids`
      );
    }
  }
  for (const [key, m] of prev.memberships) {
    if (next.memberships.get(key)?.uid === m.uid) {
      continue;
    }
    const found = db.exec(
      "SELECT 1 FROM tombstones WHERE mailboxId = ? AND uid = ? AND emailId = ? AND changeId = ?",
      m.mailboxId,
      m.uid,
      m.emailId,
      next.counter
    );
    if (found.length === 0) {
      out.push(
        `4: removal of Email ${m.emailId} uid ${m.uid} from Mailbox ${m.mailboxId} left no Tombstone`
      );
    }
  }
  return out;
};

/**
 * Checks every invariant after each committed transaction, including those that need the previous state:
 * uids strictly increase (1), uidValidity is fixed within an Epoch (2), the counter moves by exactly one
 * when Changes are written and no User's MODSEQ of an Email, HIGHESTMODSEQ of a Mailbox, own mark or own
 * Email state goes back (3), every removed
 * Membership left a Tombstone at the removing change id and the Tombstones from the floor on stay (4),
 * and an Email's first Thread is fixed (9).
 */
export class InvariantTracker {
  private db: Db;
  private previous: Snapshot;
  private readonly contacts: ContactsTracker;
  private readonly calendars: CalendarsTracker;

  constructor(db: Db) {
    this.db = db;
    this.previous = snapshot(db, null);
    this.contacts = new ContactsTracker(db);
    this.calendars = new CalendarsTracker(db);
  }

  /** Follows the store to a reopened Db (a simulated reload) while keeping the previous snapshot. */
  reopen(db: Db): void {
    this.db = db;
  }

  /** Call once after each transaction. Returns every violation found. */
  check(): string[] {
    const prev = this.previous;
    const next = snapshot(this.db, prev);
    this.previous = next;
    return [
      ...verifyInvariants(this.db),
      ...counterStep(this.db, prev, next),
      ...mailboxStep(prev, next),
      ...identityStep(prev, next),
      ...membershipStep(this.db, prev, next),
      ...tombstoneStep(prev, next),
      ...threadIdStep(prev, next),
      ...ownSeenStep(prev, next),
      ...this.contacts.check(this.db),
      ...this.calendars.check(this.db),
    ];
  }
}
