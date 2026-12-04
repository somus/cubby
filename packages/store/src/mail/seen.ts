// Per-User `$seen` (ADR 0024, docs/adr/0024-per-user-seen-overlay.md): a User's own value of an
// Email is their `user_seen` row, under their current viewer id; without one they see the shared
// Keyword. The SQL every protocol reads it with lives here, so JMAP and IMAP read it the same way.
import type { Db } from "@cubby/sql";

import {
  EMAIL_KEYS,
  OWN_ROWS_IN_THREADS,
  OWN_THREAD_KEYS,
  runWhole,
  within,
} from "../core/windows";
import type { RepairStep } from "../core/windows";

/** The one Keyword each User has their own of. */
export const SEEN = "$seen";

/** The Account job that deletes the rows of retired viewer ids, `SEEN_GC_SLICE` a run. */
export const SEEN_GC_JOB = "seen gc";

/** Rows one run of `SEEN_GC_JOB` deletes. */
export const SEEN_GC_SLICE = 5000;

/** SQL: whether the Email whose id is `email` has the shared `$seen`. */
const sharedSeen = (email: string): string =>
  `EXISTS (SELECT 1 FROM keywords k WHERE k.emailId = ${email} AND k.keyword = '$seen')`;

/** SQL: whether the Email whose id is `email` is a draft, which never counts as unread. */
const draft = (email: string): string =>
  `EXISTS (SELECT 1 FROM keywords k WHERE k.emailId = ${email} AND k.keyword = '$draft')`;

/** SQL with one parameter, a User id: their current viewer id, or null before their first own row. */
export const VIEWER_OF_USER =
  "(SELECT viewerId FROM seen_viewers WHERE userId = ? AND retired = 0)";

/**
 * SQL for a viewer's `$seen` of the Email whose id is `email`: their own row, else the shared one.
 * `viewer` names the viewer id: by default one parameter, the id itself, between two uses of
 * `email`; `VIEWER_OF_USER` looks it up from a User id in the same statement.
 */
export const viewerSeen = (email: string, viewer = "?"): string =>
  `coalesce((SELECT s.seen FROM user_seen s WHERE s.emailId = ${email} AND s.viewerId = ${viewer}), ${sharedSeen(email)})`;

/**
 * SQL over a `user_seen s` row of the Email `e`: how much the row moves its viewer's unread count
 * from the shared one, -1, 0 or 1. A draft counts as read either way.
 */
export const OWN_UNREAD_ADJUSTMENT = `CASE WHEN ${draft("e.id")} THEN 0 ELSE (1 - s.seen) - NOT ${sharedSeen("e.id")} END`;

/**
 * Each Email's Keywords, in no set order, as User `viewer` has them: the shared ones with their own
 * `$seen` in place of the shared one, their viewer id looked up once in the same statement; null, the
 * owner, takes the shared ones alone. `ids` are bound as one JSON array, so one statement reads any
 * number of them; each arm seeks the primary key from the array's values.
 */
export const keywordsOf = (
  db: Db,
  ids: readonly number[],
  viewer: string | null
): { emailId: number; keyword: string }[] =>
  viewer === null
    ? db.exec(
        "SELECT k.emailId, k.keyword FROM json_each(?) j JOIN keywords k ON k.emailId = j.value",
        JSON.stringify(ids)
      )
    : db.exec(
        // A User without a viewer id reads the shared rows alone: the second arm stops at `v`.
        `WITH v(viewerId) AS (SELECT ${VIEWER_OF_USER})
         SELECT k.emailId, k.keyword FROM v CROSS JOIN json_each(?) j JOIN keywords k ON k.emailId = j.value
         WHERE k.keyword <> '$seen' OR v.viewerId IS NULL
         UNION ALL
         SELECT j.value, '$seen' FROM v CROSS JOIN json_each(?) j
         WHERE v.viewerId IS NOT NULL AND ${viewerSeen("j.value", "v.viewerId")}`,
        viewer,
        JSON.stringify(ids),
        JSON.stringify(ids)
      );

/** The User's current viewer id, or null before their first own `$seen`. */
export const currentViewer = (db: Db, userId: string): number | null =>
  db.exec<{ viewerId: number }>(
    "SELECT viewerId FROM seen_viewers WHERE userId = ? AND retired = 0",
    userId
  )[0]?.viewerId ?? null;

/** One viewer id's difference from a Mailbox's unread counters, and its own HIGHESTMODSEQ mark. */
export interface SeenDifference {
  viewerId: number;
  mailboxId: number;
  unreadEmails: number;
  unreadThreads: number;
  highestChange: number;
}

/**
 * Every current viewer id's difference from the Mailbox counters, recounted from its rows where
 * `where` (SQL over `s`, `e` and `m`, with `params`) holds; a (viewer id, Mailbox) with no rows has
 * none. A Thread is unread for the viewer when the shared unread count of its Emails in the Mailbox
 * (`thread_counts`, ADR 0029) plus the viewer's adjustment is above zero. `highestChange` is the newest own change that passed
 * its Email's `updatedChange`. Forget and Restore recount with it.
 */
export const seenDifferences = (
  db: Db,
  where: string,
  ...params: (string | number)[]
): SeenDifference[] =>
  db.exec<SeenDifference>(
    `WITH pairs AS (
       SELECT s.viewerId, m.mailboxId, e.threadId, sum(${OWN_UNREAD_ADJUSTMENT}) AS adj,
         max(CASE WHEN s.changeId > e.updatedChange THEN s.changeId ELSE 0 END) AS high
       FROM user_seen s JOIN seen_viewers v ON v.viewerId = s.viewerId AND v.retired = 0
         JOIN emails e ON e.id = s.emailId JOIN memberships m ON m.emailId = e.id
         JOIN mailboxes mb ON mb.id = m.mailboxId
       WHERE ${where}
       GROUP BY s.viewerId, m.mailboxId, e.threadId
     ), counted AS (
       SELECT p.*, coalesce((SELECT c.unread FROM thread_counts c
         WHERE c.threadId = p.threadId AND c.mailboxId = p.mailboxId), 0) AS shared
       FROM pairs p
     )
     SELECT viewerId, mailboxId, sum(adj) AS unreadEmails,
       sum((shared + adj > 0) - (shared > 0)) AS unreadThreads, max(high) AS highestChange
     FROM counted GROUP BY viewerId, mailboxId`,
    ...params
  );

/**
 * Writes recounted differences over whatever `seen_counts` held for those pairs, or adds them to it
 * (`adding`), as a Restore does a window of Threads at a time.
 */
export const writeSeenCounts = (
  db: Db,
  counts: readonly SeenDifference[],
  adding = false
): void => {
  const plus = (column: string) =>
    adding
      ? `seen_counts.${column} + excluded.${column}`
      : `excluded.${column}`;
  for (const c of counts) {
    db.run(
      `INSERT INTO seen_counts (viewerId, mailboxId, unreadEmails, unreadThreads, highestChange)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT (viewerId, mailboxId) DO UPDATE SET
         unreadEmails = ${plus("unreadEmails")}, unreadThreads = ${plus("unreadThreads")},
         highestChange = max(highestChange, excluded.highestChange)`,
      c.viewerId,
      c.mailboxId,
      c.unreadEmails,
      c.unreadThreads,
      c.highestChange
    );
  }
};

/**
 * A Restore's repair of the own `$seen` rows (ADR 0024), in steps a window of keys at a time (each
 * given the time): rows of an Email or viewer id the dump lacks go, every current viewer id's
 * differences are recounted from its rows over the recounted `thread_counts`
 * (`recountThreadCounts` first) and added up a window of Threads at a time, and a retired viewer
 * id's leftover rows get their `SEEN_GC_JOB`. Set-based, in the caller's transaction.
 */
export const REPAIR_SEEN_STEPS: readonly RepairStep<number>[] = [
  {
    keys: EMAIL_KEYS,
    name: "seenRows",
    run: (db, window) => {
      db.run(
        `DELETE FROM user_seen WHERE ${within("emailId")}
           AND (NOT EXISTS (SELECT 1 FROM emails e WHERE e.id = user_seen.emailId)
             OR viewerId NOT IN (SELECT viewerId FROM seen_viewers))`,
        ...window
      );
    },
  },
  {
    name: "seenCounts",
    run: (db) => {
      db.run(
        `DELETE FROM seen_counts WHERE mailboxId NOT IN (SELECT id FROM mailboxes)
           OR viewerId NOT IN (SELECT viewerId FROM seen_viewers WHERE retired = 0)`
      );
      db.run("UPDATE seen_counts SET unreadEmails = 0, unreadThreads = 0");
    },
  },
  {
    keys: OWN_THREAD_KEYS,
    name: "seenDifferences",
    run: (db, window) => {
      writeSeenCounts(
        db,
        seenDifferences(db, OWN_ROWS_IN_THREADS, ...window),
        true
      );
    },
  },
  {
    name: "seenGc",
    run: (db, _window, now) => {
      db.run(
        `INSERT INTO jobs (kind, dueAt, payloadJson) SELECT ?, ?, '{}'
         WHERE EXISTS (SELECT 1 FROM user_seen s JOIN seen_viewers v ON v.viewerId = s.viewerId WHERE v.retired = 1)
           AND NOT EXISTS (SELECT 1 FROM jobs WHERE kind = ?)`,
        SEEN_GC_JOB,
        now,
        SEEN_GC_JOB
      );
    },
  },
];

/** `REPAIR_SEEN_STEPS` at once. */
export const repairSeen = (db: Db, now: number): void => {
  runWhole(db, REPAIR_SEEN_STEPS, now);
};
