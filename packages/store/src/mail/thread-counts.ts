// Per-(Mailbox, Thread) counts (ADR 0029, docs/adr/0029-thread-counts-kept-per-pair.md): each pair's
// Emails and shared unread Emails in `thread_counts`, and each viewer id's adjustment of the unread
// ones from its own `$seen` in `seen_thread_counts` (ADR 0024). A write moves them by the Emails it
// changed, so a Mailbox's Thread counts move by the pairs that cross zero, never by a recount.
import type { Db } from "@cubby/sql";

import { EVERY_ID, OWN_ROWS_IN_THREADS, within } from "../core/windows";
import type { Window } from "../core/windows";
import { OWN_UNREAD_ADJUSTMENT } from "./seen";

/** How a current viewer id's own `$seen` on a pair's Emails moves their unread count (ADR 0024). */
export interface ViewerContribution {
  adjustment: number;
  userId: string;
}

/** A (Mailbox, Thread) pair's counts. */
export interface Contribution {
  total: number;
  unread: number;
  /** Each current viewer id with a non-zero adjustment on the pair; any other counts as shared. */
  viewers: Map<number, ViewerContribution>;
}

/** One Email's part in the counts of its pairs: one Email in each of its Mailboxes. */
export interface Share {
  threadId: number;
  mailboxIds: number[];
  /** The Email's octets, for its Mailboxes' `totalSize` (ADR 0035). */
  size: number;
  /** 1 when the Email is unread for every User: neither `$seen` nor `$draft`. */
  unread: number;
  viewers: Map<number, ViewerContribution>;
}

/** SQL: 1 when the Email `e` counts as unread for every User. */
const SHARED_UNREAD =
  "NOT EXISTS (SELECT 1 FROM keywords k WHERE k.emailId = e.id AND k.keyword IN ('$seen', '$draft'))";

/**
 * A pair's stored counts and, in the same statement, each current viewer id's adjustment there:
 * one key probe and a row per viewer id with one.
 */
export const contribution = (
  db: Db,
  mailboxId: number,
  threadId: number
): Contribution => {
  const rows = db.exec<{
    viewerId: number | null;
    userId: string | null;
    total: number;
    unread: number;
  }>(
    `SELECT NULL AS viewerId, NULL AS userId, emails AS total, unread FROM thread_counts
     WHERE threadId = ? AND mailboxId = ?
     UNION ALL
     SELECT c.viewerId, v.userId, 0, c.adjustment FROM seen_thread_counts c
       JOIN seen_viewers v ON v.viewerId = c.viewerId AND v.retired = 0
     WHERE c.threadId = ? AND c.mailboxId = ?`,
    threadId,
    mailboxId,
    threadId,
    mailboxId
  );
  const out: Contribution = { total: 0, unread: 0, viewers: new Map() };
  for (const row of rows) {
    if (row.viewerId === null || row.userId === null) {
      out.total = row.total;
      out.unread = row.unread;
    } else {
      out.viewers.set(row.viewerId, {
        adjustment: row.unread,
        userId: row.userId,
      });
    }
  }
  return out;
};

/**
 * Each listed Email's Share, in one statement: its Mailboxes and shared unread, and each current
 * viewer id's adjustment from its own row. An Email that is gone has none. The second arm reads
 * nothing while the Account has no own rows.
 */
export const sharesOf = (
  db: Db,
  ids: readonly number[]
): Map<number, Share> => {
  const out = new Map<number, Share>();
  if (ids.length === 0) {
    return out;
  }
  const json = JSON.stringify(ids);
  const rows = db.exec<{
    emailId: number;
    threadId: number;
    size: number;
    mailboxId: number | null;
    viewerId: number | null;
    userId: string | null;
    value: number;
  }>(
    `SELECT e.id AS emailId, e.threadId, e.size, m.mailboxId, NULL AS viewerId, NULL AS userId,
       ${SHARED_UNREAD} AS value
     FROM json_each(?) j JOIN emails e ON e.id = j.value JOIN memberships m ON m.emailId = e.id
     UNION ALL
     SELECT e.id, e.threadId, e.size, NULL, s.viewerId, v.userId, ${OWN_UNREAD_ADJUSTMENT}
     FROM json_each(?) j JOIN emails e ON e.id = j.value JOIN user_seen s ON s.emailId = e.id
       JOIN seen_viewers v ON v.viewerId = s.viewerId AND v.retired = 0
     WHERE EXISTS (SELECT 1 FROM user_seen)`,
    json,
    json
  );
  for (const row of rows) {
    const share: Share = out.get(row.emailId) ?? {
      mailboxIds: [],
      size: row.size,
      threadId: row.threadId,
      unread: 0,
      viewers: new Map(),
    };
    out.set(row.emailId, share);
    if (row.mailboxId !== null) {
      share.mailboxIds.push(row.mailboxId);
      share.unread = row.value;
    } else if (
      row.viewerId !== null &&
      row.userId !== null &&
      row.value !== 0
    ) {
      share.viewers.set(row.viewerId, {
        adjustment: row.value,
        userId: row.userId,
      });
    }
  }
  return out;
};

/** Whether two Shares count the same in the same pairs. */
export const sameShare = (a: Share | null, b: Share | null): boolean => {
  if (a === null || b === null) {
    return a === b;
  }
  return (
    a.threadId === b.threadId &&
    a.unread === b.unread &&
    a.mailboxIds.length === b.mailboxIds.length &&
    a.mailboxIds.every((id) => b.mailboxIds.includes(id)) &&
    a.viewers.size === b.viewers.size &&
    [...a.viewers].every(
      ([id, v]) => b.viewers.get(id)?.adjustment === v.adjustment
    )
  );
};

/** Writes a pair's counts where they moved: a pair left with no Emails, or a zero adjustment, goes. */
export const writeContribution = (
  db: Db,
  mailboxId: number,
  threadId: number,
  before: Contribution,
  after: Contribution
): void => {
  if (after.total !== before.total || after.unread !== before.unread) {
    if (after.total === 0) {
      db.run(
        "DELETE FROM thread_counts WHERE threadId = ? AND mailboxId = ?",
        threadId,
        mailboxId
      );
    } else {
      db.run(
        `INSERT INTO thread_counts (threadId, mailboxId, emails, unread) VALUES (?, ?, ?, ?)
         ON CONFLICT (threadId, mailboxId) DO UPDATE SET emails = excluded.emails, unread = excluded.unread`,
        threadId,
        mailboxId,
        after.total,
        after.unread
      );
    }
  }
  for (const viewerId of new Set([
    ...before.viewers.keys(),
    ...after.viewers.keys(),
  ])) {
    const was = before.viewers.get(viewerId)?.adjustment ?? 0;
    const is = after.viewers.get(viewerId)?.adjustment ?? 0;
    if (was === is) {
      continue;
    }
    if (is === 0) {
      db.run(
        "DELETE FROM seen_thread_counts WHERE threadId = ? AND mailboxId = ? AND viewerId = ?",
        threadId,
        mailboxId,
        viewerId
      );
    } else {
      db.run(
        `INSERT INTO seen_thread_counts (threadId, mailboxId, viewerId, adjustment) VALUES (?, ?, ?, ?)
         ON CONFLICT (threadId, mailboxId, viewerId) DO UPDATE SET adjustment = excluded.adjustment`,
        threadId,
        mailboxId,
        viewerId,
        is
      );
    }
  }
};

/**
 * Counts the current viewer ids' adjustments from their rows where `where` (SQL over `s`, `e` and
 * `m`, with `params`) holds, into pairs that hold none for them; a zero sum is not kept. Set-based,
 * in the caller's transaction.
 */
export const countOwnSeen = (
  db: Db,
  where: string,
  ...params: (string | number)[]
): void => {
  db.run(
    `INSERT INTO seen_thread_counts (threadId, mailboxId, viewerId, adjustment)
     SELECT e.threadId, m.mailboxId, s.viewerId, sum(${OWN_UNREAD_ADJUSTMENT}) AS adjustment
     FROM user_seen s JOIN seen_viewers v ON v.viewerId = s.viewerId AND v.retired = 0
       JOIN emails e ON e.id = s.emailId JOIN memberships m ON m.emailId = e.id
     WHERE ${where}
     GROUP BY e.threadId, m.mailboxId, s.viewerId HAVING adjustment <> 0`,
    ...params
  );
};

/** Recounts the pairs of a window of Threads from the Memberships and Keywords. */
export const recountSharedPairs = (db: Db, window: Window): void => {
  db.run(`DELETE FROM thread_counts WHERE ${within("threadId")}`, ...window);
  db.run(
    `INSERT INTO thread_counts (threadId, mailboxId, emails, unread)
     SELECT e.threadId, m.mailboxId, count(*), sum(${SHARED_UNREAD})
     FROM emails e JOIN memberships m ON m.emailId = e.id WHERE ${within("e.threadId")}
     GROUP BY e.threadId, m.mailboxId`,
    ...window
  );
};

/** Recounts the viewer ids' adjustments of a window of Threads' pairs from their own `$seen`. */
export const recountOwnPairs = (db: Db, window: Window): void => {
  db.run(
    `DELETE FROM seen_thread_counts WHERE ${within("threadId")}`,
    ...window
  );
  countOwnSeen(db, OWN_ROWS_IN_THREADS, ...window);
};

/**
 * Recounts every pair from the Memberships, Keywords and own `$seen` rows, as a Restore needs:
 * O(Account), set-based, in the caller's transaction; a Restore's finish runs the two a window of
 * Threads at a time. A retired viewer id's rows go with the rest.
 */
export const recountThreadCounts = (db: Db): void => {
  recountSharedPairs(db, EVERY_ID);
  recountOwnPairs(db, EVERY_ID);
};

/** SQL: each Mailbox's counters summed from its pairs, by `mailboxId`. */
export const PAIR_TOTALS = `SELECT mailboxId, sum(emails) AS emails, sum(unread) AS unread,
  count(*) AS threads, sum(unread > 0) AS unreadThreads FROM thread_counts GROUP BY mailboxId`;

/**
 * Every Mailbox's counters from its pairs, as a Restore needs after `recountThreadCounts`: a
 * Mailbox's Threads are its pairs, its unread Threads those with an unread Email. One read of the
 * pairs, not of every Membership.
 */
export const recountMailboxCounts = (db: Db): void => {
  db.run(
    "UPDATE mailboxes SET totalEmails = 0, unreadEmails = 0, totalThreads = 0, unreadThreads = 0"
  );
  db.run(
    `UPDATE mailboxes SET totalEmails = t.emails, unreadEmails = t.unread,
       totalThreads = t.threads, unreadThreads = t.unreadThreads
     FROM (${PAIR_TOTALS}) t WHERE t.mailboxId = mailboxes.id`
  );
};
