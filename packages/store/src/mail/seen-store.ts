// The AccountStore's per-User `$seen` and subscription forgetting and collection (ADR 0024).
import { Panic, Result } from "@cubby/result";

import { scopeOf } from "../core/change-tracking";
import type { StoreContext } from "../core/context";
import {
  OBJECT_SHARES_SCHEMA_VERSION,
  schemaVersion,
} from "../core/migrations";
import { mutate } from "../core/transaction";
import {
  SEEN_GC_JOB,
  SEEN_GC_SLICE,
  currentViewer,
  seenDifferences,
  writeSeenCounts,
} from "./seen";
import type { SeenDifference } from "./seen";
import { countOwnSeen } from "./thread-counts";

export const forgetSubscriber = (
  ctx: StoreContext,
  userId: string,
  before: number
): number =>
  mutate(ctx, (tx) => {
    const forgotten = ctx.db.exec<{ mailboxId: number }>(
      "DELETE FROM mailbox_subscriptions WHERE userId = ? AND updatedAt < ? RETURNING mailboxId",
      userId,
      before
    );
    for (const { mailboxId } of forgotten) {
      tx.recordOwn("Mailbox", mailboxId, scopeOf(userId));
    }
    // A sharee's own Address book subscriptions (ADR 0031), forgotten with the rest.
    const books =
      schemaVersion(ctx.db) >= OBJECT_SHARES_SCHEMA_VERSION
        ? ctx.db.exec<{ bookId: number }>(
            "DELETE FROM address_book_subscriptions WHERE userId = ? AND updatedAt < ? RETURNING bookId",
            userId,
            before
          )
        : [];
    for (const { bookId } of books) {
      tx.recordOwn("AddressBook", bookId, userId);
    }
    return Result.ok(forgotten.length + books.length);
  }).unwrap();

/**
 * The Emails of a viewer id's rows written from the first Change at or after `before` (epoch ms)
 * on. Finding that Change scans the retained log once, as `changes` has no index on `at` and a
 * Grant change is too rare to pay one on every write; from there only the later Email Changes the
 * User sees are read, and never all their rows.
 */
const rowsSince = (
  ctx: StoreContext,
  viewerId: number,
  userId: string,
  before: number
): number[] =>
  ctx.db
    .exec<{ emailId: number }>(
      `WITH since(changeId) AS (SELECT min(changeId) FROM (SELECT changeId FROM changes WHERE at >= ?
           UNION ALL SELECT changeId FROM own_changes WHERE at >= ?))
         SELECT s.emailId FROM since, user_seen s
         WHERE s.viewerId = ? AND s.changeId >= since.changeId
           AND s.emailId IN (SELECT CAST(objectId AS INTEGER) FROM changes c, since
             WHERE c.type = 'Email' AND c.changeId >= since.changeId
             UNION ALL SELECT CAST(objectId AS INTEGER) FROM own_changes o, since
             WHERE o.subscriber = ? AND o.type = 'Email' AND o.changeId >= since.changeId)`,
      before,
      before,
      viewerId,
      userId
    )
    .map((r) => r.emailId);

/** Moves the kept rows of a retired viewer id to a new one for the User, and counts them. */
const keepRows = (
  ctx: StoreContext,
  old: number,
  userId: string,
  kept: readonly number[]
): SeenDifference[] => {
  const [made] = ctx.db.exec<{ viewerId: number }>(
    "INSERT INTO seen_viewers (userId) VALUES (?) RETURNING viewerId",
    userId
  );
  if (!made) {
    throw new Panic({ message: "insert returned no viewer id" });
  }
  ctx.db.run(
    `UPDATE user_seen SET viewerId = ? WHERE viewerId = ?
       AND emailId IN (SELECT value FROM json_each(?))`,
    made.viewerId,
    old,
    JSON.stringify(kept)
  );
  countOwnSeen(ctx.db, "s.viewerId = ?", made.viewerId);
  const counts = seenDifferences(ctx.db, "s.viewerId = ?", made.viewerId);
  writeSeenCounts(ctx.db, counts);
  return counts;
};

export const forgetSeen = (
  ctx: StoreContext,
  userId: string,
  before: number
): boolean =>
  mutate(ctx, (tx) => {
    const old = currentViewer(ctx.db, userId);
    if (old === null) {
      return Result.ok(false);
    }
    const kept = rowsSince(ctx, old, userId, before);
    // One row that goes is enough to know: the rows are never counted.
    const [dropped] = ctx.db.exec<{ emailId: number }>(
      `SELECT emailId FROM user_seen
         WHERE viewerId = ? AND emailId NOT IN (SELECT value FROM json_each(?)) LIMIT 1`,
      old,
      JSON.stringify(kept)
    );
    if (!dropped) {
      return Result.ok(false);
    }
    const counted = new Map(
      ctx.db
        .exec<{ mailboxId: number; emails: number; threads: number }>(
          "DELETE FROM seen_counts WHERE viewerId = ? RETURNING mailboxId, unreadEmails AS emails, unreadThreads AS threads",
          old
        )
        .map((c) => [c.mailboxId, `${c.emails}/${c.threads}`])
    );
    ctx.db.run("UPDATE seen_viewers SET retired = 1 WHERE viewerId = ?", old);
    const recounted = kept.length === 0 ? [] : keepRows(ctx, old, userId, kept);
    for (const mailboxId of new Set([
      ...counted.keys(),
      ...recounted.map((c) => c.mailboxId),
    ])) {
      const after = recounted.find((c) => c.mailboxId === mailboxId);
      const now = after
        ? `${after.unreadEmails}/${after.unreadThreads}`
        : "0/0";
      if ((counted.get(mailboxId) ?? "0/0") !== now) {
        tx.recordOwn("Mailbox", mailboxId, userId);
      }
    }
    const changeId = tx.changeId();
    ctx.db.run(
      `INSERT INTO email_states (subscriber, changeId, floorChange) VALUES (?, ?, ?)
         ON CONFLICT (subscriber) DO UPDATE SET floorChange = excluded.floorChange`,
      userId,
      changeId,
      changeId
    );
    // The floor's own Change: every state of theirs before it is refused, so it is never listed.
    tx.recordOwn("Email", dropped.emailId, userId);
    ctx.db.run(
      `INSERT INTO jobs (kind, dueAt, payloadJson) SELECT ?, ?, '{}'
         WHERE NOT EXISTS (SELECT 1 FROM jobs WHERE kind = ?)`,
      SEEN_GC_JOB,
      tx.now,
      SEEN_GC_JOB
    );
    return Result.ok(true);
  }).unwrap();

export const collectSeen = (
  ctx: StoreContext,
  limit: number = SEEN_GC_SLICE
): boolean =>
  ctx.db.transaction(() => {
    const [retired] = ctx.db.exec<{ viewerId: number }>(
      "SELECT viewerId FROM seen_viewers WHERE retired = 1 ORDER BY viewerId LIMIT 1"
    );
    if (!retired) {
      return false;
    }
    const counts = ctx.db.run(
      `DELETE FROM seen_thread_counts WHERE viewerId = ? AND (threadId, mailboxId) IN (
           SELECT threadId, mailboxId FROM seen_thread_counts WHERE viewerId = ? LIMIT ?)`,
      retired.viewerId,
      retired.viewerId,
      limit
    ).changes;
    const { changes } = ctx.db.run(
      `DELETE FROM user_seen WHERE viewerId = ? AND emailId IN (
           SELECT emailId FROM user_seen WHERE viewerId = ? ORDER BY emailId LIMIT ?)`,
      retired.viewerId,
      retired.viewerId,
      limit - counts
    );
    if (counts + changes < limit) {
      ctx.db.run(
        "DELETE FROM seen_viewers WHERE viewerId = ?",
        retired.viewerId
      );
    }
    return true;
  });
