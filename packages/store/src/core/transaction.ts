// The one transaction every store mutation runs in, and the bookkeeping its commit writes:
// counters, usage, Change rows and the counter bump.
import { Panic } from "@cubby/result";
import type { Result } from "@cubby/result";
import { IN_CHUNK, chunk, inTransaction, placeholders } from "@cubby/sql";
import type { Db } from "@cubby/sql";

import { FTS_PURGE_JOB } from "../mail/destroy-budget";
import { writeContribution } from "../mail/thread-counts";
import type { OwnStateType, StoreContext, Subscriber } from "./context";
import type { ChangeType } from "./migrations";
import { Tx, addMeta, viewerDeltas, writeMeta } from "./tx";
import type { ChangeEntry, ViewerDelta } from "./tx";

/** Rows per multi-row INSERT so each statement stays under 100 bound parameters. */
export const rowsPerInsert = (paramsPerRow: number): number =>
  Math.floor(99 / paramsPerRow);

/** How long after a destroy FTS_PURGE_JOB first runs (`queueFtsPurge`). */
const FTS_PURGE_DELAY = 5 * 60_000;

/** Database growth or shrinkage that earns a Quota Change on its own. */
const DATABASE_SIZE_STEP = 1024 * 1024;

export const optionalMeta = (db: Db, key: string): number =>
  Number(
    db.exec<{ value: unknown }>("SELECT value FROM meta WHERE key = ?", key)[0]
      ?.value ?? 0
  );

/** The types a Subscriber has an own state of, each with the table of their marks. */
export const OWN_STATE_TABLES = [
  ["Mailbox", "mailbox_states"],
  ["Email", "email_states"],
  ["Calendar", "calendar_states"],
  ["CalendarEvent", "calendar_event_states"],
  ["AddressBook", "address_book_states"],
  ["ContactCard", "contact_card_states"],
  ["CalendarEventNotification", "calendar_event_notification_states"],
] as const;

/** The Subscriber a `changes.subscriber` value names. */
const subscriberFrom = (scope: string): Subscriber =>
  scope === "" ? null : scope;

/** Whether a type has Changes one Subscriber alone sees. */
export const hasOwnState = (type: ChangeType): type is OwnStateType =>
  OWN_STATE_TABLES.some(([own]) => own === type);

/** The Account job that trains the Bayes model on the Emails a User labelled. */
export const BAYES_TRAIN_JOB = "bayes train";

/** Queues one `BAYES_TRAIN_JOB` for the Emails the transaction's writes labelled, if any. */
const queueTraining = (ctx: StoreContext, tx: Tx): void => {
  if (tx.labelled.length > 0) {
    ctx.db.run(
      "INSERT INTO jobs (kind, dueAt, payloadJson) VALUES (?, ?, ?)",
      BAYES_TRAIN_JOB,
      tx.now,
      JSON.stringify({ pending: tx.labelled })
    );
  }
};

/**
 * Lists the destroyed Emails' full-text rows for FTS_PURGE_JOB, and queues it unless queued, due
 * after FTS_PURGE_DELAY: the calls of a large expunge or of a client's run of destroys come
 * first, and their alarms carry none of the purge.
 */
const queueFtsPurge = (ctx: StoreContext, tx: Tx): void => {
  if (tx.destroyed.length === 0) {
    return;
  }
  ctx.db.run(
    "INSERT OR IGNORE INTO stale_fts (rowid) SELECT value FROM json_each(?)",
    JSON.stringify(tx.destroyed)
  );
  ctx.db.run(
    `INSERT INTO jobs (kind, dueAt, payloadJson) SELECT ?1, ?2, '{}'
       WHERE NOT EXISTS (SELECT 1 FROM jobs WHERE kind = ?1)`,
    FTS_PURGE_JOB,
    tx.now + FTS_PURGE_DELAY
  );
};

/** Each dirty pair's counts written, its moves summed per Mailbox, and per viewer id and Mailbox. */
const countPairs = (
  ctx: StoreContext,
  tx: Tx
): {
  deltas: Map<number, [number, number, number, number]>;
  own: Map<string, ViewerDelta & { mailboxId: number }>;
} => {
  const deltas = new Map<number, [number, number, number, number]>();
  const own = new Map<string, ViewerDelta & { mailboxId: number }>();
  for (const pair of tx.dirty.values()) {
    const { before, after } = pair;
    writeContribution(ctx.db, pair.mailboxId, pair.threadId, before, after);
    const d = deltas.get(pair.mailboxId) ?? [0, 0, 0, 0];
    d[0] += after.total - before.total;
    d[1] += after.unread - before.unread;
    d[2] += Number(after.total > 0) - Number(before.total > 0);
    d[3] += Number(after.unread > 0) - Number(before.unread > 0);
    deltas.set(pair.mailboxId, d);
    for (const delta of viewerDeltas(before, after)) {
      const key = `${delta.viewerId}:${pair.mailboxId}`;
      const entry = own.get(key) ?? {
        ...delta,
        emails: 0,
        mailboxId: pair.mailboxId,
        threads: 0,
      };
      entry.emails += delta.emails;
      entry.threads += delta.threads;
      own.set(key, entry);
    }
  }
  return { deltas, own };
};

/**
 * Moves each viewer id's difference from a Mailbox's unread counters, with a Mailbox Change only
 * that User sees; one the transaction also changed for every User is seen by every User. A Mailbox
 * the transaction destroyed takes no counts.
 */
const applyViewerDeltas = (
  ctx: StoreContext,
  tx: Tx,
  own: Iterable<ViewerDelta & { mailboxId: number }>
): void => {
  for (const { viewerId, mailboxId, userId, emails, threads } of own) {
    if (emails === 0 && threads === 0) {
      continue;
    }
    const { changes } = ctx.db.run(
      `INSERT INTO seen_counts (viewerId, mailboxId, unreadEmails, unreadThreads)
         SELECT ?, id, ?, ? FROM mailboxes WHERE id = ?
         ON CONFLICT (viewerId, mailboxId) DO UPDATE SET unreadEmails = unreadEmails + excluded.unreadEmails,
           unreadThreads = unreadThreads + excluded.unreadThreads`,
      viewerId,
      emails,
      threads,
      mailboxId
    );
    if (changes > 0) {
      tx.recordOwn("Mailbox", mailboxId, userId);
    }
  }
};

/**
 * Notes the Mailboxes a commit sets the HIGHESTMODSEQ of, as written: only a failed COMMIT could
 * undo it, and then a StateChange names a Mailbox that did not move, whose delta finds nothing.
 */
const noteStamped = (
  ctx: StoreContext,
  mailboxIds: readonly number[]
): void => {
  if (mailboxIds.length === 0) {
    return;
  }
  ctx.stamps += 1;
  for (const id of mailboxIds) {
    ctx.stamped.set(id, ctx.stamps);
  }
};

/**
 * Moves a Mailbox's counters by `counts` (total, unread, Threads, unread Threads) and its
 * `totalSize` by `size`, and sets its HIGHESTMODSEQ in the same row write when `stamp`. Only a
 * count that moved records a Mailbox Change: neither IMAP column does, and a null `totalSize`
 * stays null (ADR 0035).
 */
const writeMailboxCounts = (
  ctx: StoreContext,
  tx: Tx,
  mailboxId: number,
  counts: readonly number[],
  size: number,
  stamp: boolean
): void => {
  const run = ctx.db.run(
    `UPDATE mailboxes SET totalEmails = totalEmails + ?, unreadEmails = unreadEmails + ?,
         totalThreads = totalThreads + ?, unreadThreads = unreadThreads + ?, totalSize = totalSize + ?,
         highestModseq = CASE WHEN ? THEN ? ELSE highestModseq END WHERE id = ?`,
    ...counts,
    size,
    Number(stamp),
    stamp ? tx.changeId() : null,
    mailboxId
  );
  if (counts.some((n) => n !== 0) && run.changes > 0) {
    tx.record("Mailbox", mailboxId, "updated");
  }
};

/**
 * Moves each dirty pair's counts by what the transaction changed and writes them, then each
 * Mailbox's counters by the pairs whose counts crossed zero, and each viewer id's difference from
 * them (`viewerDeltas`, ADR 0024, ADR 0029).
 */
const applyCounterDeltas = (ctx: StoreContext, tx: Tx): void => {
  tx.settleShares();
  const { deltas, own } = countPairs(ctx, tx);
  applyViewerDeltas(ctx, tx, own.values());
  const modseq = tx.unstampedMailboxes();
  noteStamped(ctx, [...modseq, ...tx.modseqWritten]);
  // A Mailbox whose counts and size stay takes its HIGHESTMODSEQ in the one UPDATE below.
  for (const [mailboxId, counts] of deltas) {
    const size = tx.sizes.get(mailboxId) ?? 0;
    if (size !== 0 || counts.some((n) => n !== 0)) {
      writeMailboxCounts(
        ctx,
        tx,
        mailboxId,
        counts,
        size,
        modseq.delete(mailboxId) || tx.modseqWritten.has(mailboxId)
      );
    }
  }
  for (const slice of chunk([...modseq], IN_CHUNK)) {
    ctx.db.run(
      `UPDATE mailboxes SET highestModseq = ? WHERE id IN (${placeholders(slice.length)})`,
      tx.changeId(),
      ...slice
    );
  }
};

/**
 * Quota `used` includes the SQLite size, which moves without any accounted write. A Quota Change
 * is recorded once it has drifted more than 1 MiB from the size last recorded.
 */
const trackDatabaseSize = (ctx: StoreContext, tx: Tx): void => {
  const size = ctx.databaseSize();
  const recorded = optionalMeta(ctx.db, "quota_database_size");
  if (Math.abs(size - recorded) > DATABASE_SIZE_STEP) {
    writeMeta(ctx.db, "quota_database_size", size);
    tx.record("Quota", "storage", "updated");
  }
};

/**
 * Deletes the `updated` Changes a merge wrote (`mergeThreads`) of the Emails the transaction
 * records a Change of every User sees, which `writeChanges` writes instead.
 */
const dropMergedDuplicates = (
  ctx: StoreContext,
  tx: Tx,
  shared: readonly ChangeEntry[]
): void => {
  const ids = shared.filter((r) => r.type === "Email").map((r) => r.objectId);
  for (const slice of chunk(ids, IN_CHUNK)) {
    ctx.db.run(
      `DELETE FROM changes WHERE type = 'Email' AND changeId = ? AND objectId IN (${placeholders(slice.length)})`,
      tx.changeId(),
      ...slice
    );
  }
};

/**
 * Notes each own state the scoped Changes moved, as written: only a failed COMMIT, the last step,
 * could undo it, and then the Account DO posts a state that did not move, which a client finds
 * unchanged.
 */
const noteOwnMoves = (
  ctx: StoreContext,
  scoped: readonly ChangeEntry[]
): void => {
  for (const { type, subscriber } of scoped) {
    if (hasOwnState(type)) {
      ctx.moves += 1;
      ctx.moved.set(`${type}\u0000${subscriber ?? ""}`, {
        at: ctx.moves,
        subscriber: subscriberFrom(subscriber ?? ""),
        type,
      });
    }
  }
};

/**
 * Inserts the transaction's Change rows and moves the high-water marks: `state_<type>` for the
 * rows every User sees, `mailbox_states` and `email_states` for a Subscriber's own (ADR 0015,
 * ADR 0024). Returns the rows every User sees.
 */
const writeChanges = (
  ctx: StoreContext,
  tx: Tx,
  changeId: number
): ChangeEntry[] => {
  const rows = [...tx.rows.values()];
  const shared = rows.filter((r) => r.subscriber === null);
  if (tx.mergedEmails) {
    dropMergedDuplicates(ctx, tx, shared);
  }
  for (const slice of chunk(shared, rowsPerInsert(5))) {
    ctx.db.run(
      `INSERT INTO changes (changeId, type, objectId, op, at) VALUES ${slice.map(() => "(?, ?, ?, ?, ?)").join(", ")}`,
      ...slice.flatMap((r) => [changeId, r.type, r.objectId, r.op, tx.now])
    );
  }
  const changedTypes = new Set(shared.map((r) => r.type));
  if (tx.mergedEmails) {
    changedTypes.add("Email");
  }
  if (changedTypes.size > 0) {
    const states = [...changedTypes];
    ctx.db.run(
      `INSERT INTO meta (key, value) VALUES ${states.map(() => "(?, ?)").join(", ")}
         ON CONFLICT (key) DO UPDATE SET value = excluded.value`,
      ...states.flatMap((type) => [`state_${type}`, changeId])
    );
  }
  const scoped = rows.filter((r) => r.subscriber !== null);
  for (const slice of chunk(scoped, rowsPerInsert(6))) {
    ctx.db.run(
      `INSERT INTO own_changes (changeId, type, objectId, op, at, subscriber) VALUES ${slice.map(() => "(?, ?, ?, ?, ?, ?)").join(", ")}`,
      ...slice.flatMap((r) => [
        changeId,
        r.type,
        r.objectId,
        r.op,
        tx.now,
        r.subscriber,
      ])
    );
  }
  // A floor's state is already at this change id (`floorSharee`).
  for (const [type, table] of OWN_STATE_TABLES) {
    const marked = [
      ...new Set(
        scoped
          .filter((r) => r.type === type && !r.floor)
          .map((r) => r.subscriber ?? "")
      ),
    ];
    for (const slice of chunk(marked, rowsPerInsert(2))) {
      ctx.db.run(
        `INSERT INTO ${table} (subscriber, changeId) VALUES ${slice.map(() => "(?, ?)").join(", ")}
           ON CONFLICT (subscriber) DO UPDATE SET changeId = excluded.changeId`,
        ...slice.flatMap((subscriber) => [subscriber, changeId])
      );
    }
  }
  noteOwnMoves(ctx, scoped);
  return shared;
};

/**
 * Deletes the destroyed Emails' own `$seen` rows, which the recount no longer found, and raises
 * `highestChange` in every Mailbox of each Email a viewer id set its own `$seen` of, to this change:
 * their HIGHESTMODSEQ there (ADR 0024). Change ids only grow, so this one is the largest.
 */
const settleOwnSeen = (ctx: StoreContext, tx: Tx, changeId: number): void => {
  for (const slice of chunk(tx.destroyed, IN_CHUNK)) {
    ctx.db.run(
      `DELETE FROM user_seen WHERE emailId IN (${placeholders(slice.length)})`,
      ...slice
    );
  }
  for (const [viewerId, emailIds] of tx.ownSeen) {
    for (const slice of chunk(emailIds, IN_CHUNK)) {
      ctx.db.run(
        `INSERT INTO seen_counts (viewerId, mailboxId, highestChange)
           SELECT ?, m.mailboxId, ? FROM memberships m JOIN mailboxes mb ON mb.id = m.mailboxId
           WHERE m.emailId IN (${placeholders(slice.length)})
           ON CONFLICT (viewerId, mailboxId) DO UPDATE SET highestChange = excluded.highestChange`,
        viewerId,
        changeId,
        ...slice
      );
    }
  }
};

const commit = (ctx: StoreContext, tx: Tx): void => {
  queueTraining(ctx, tx);
  queueFtsPurge(ctx, tx);
  applyCounterDeltas(ctx, tx);

  if (tx.usedBytesDelta !== 0) {
    addMeta(ctx.db, "used_bytes", tx.usedBytesDelta);
    tx.record("Quota", "storage", "updated");
  }
  trackDatabaseSize(ctx, tx);

  if (tx.rows.size === 0) {
    if (tx.hasChangeId) {
      throw new Panic({
        message: "transaction allocated a change id but recorded no Change",
      });
    }
    return;
  }

  const changeId = tx.changeId();
  const shared = writeChanges(ctx, tx, changeId);
  writeMeta(ctx.db, "change_counter", changeId);
  settleOwnSeen(ctx, tx, changeId);

  // A Mailbox's `updatedChange` follows the Changes every User sees, not one User's subscription.
  const touched = (type: ChangeType) =>
    shared
      .filter((r) => r.type === type && r.op !== "destroyed")
      .map((r) => Number(r.objectId));
  for (const slice of chunk(touched("Email"), IN_CHUNK)) {
    ctx.db.run(
      `UPDATE emails SET updatedChange = ? WHERE id IN (${placeholders(slice.length)})`,
      changeId,
      ...slice
    );
  }
  for (const slice of chunk(touched("Mailbox"), IN_CHUNK)) {
    ctx.db.run(
      `UPDATE mailboxes SET updatedChange = ? WHERE id IN (${placeholders(slice.length)})`,
      changeId,
      ...slice
    );
  }
  const touchRows = (type: ChangeType) =>
    shared.filter((row) => row.type === type && row.op !== "destroyed");
  for (const row of touchRows("EmailSubmission")) {
    ctx.db.run(
      "UPDATE submissions SET updatedChange = ? WHERE id = ?",
      changeId,
      Number(row.objectId)
    );
  }
  for (const row of touchRows("SieveScript")) {
    ctx.db.run(
      "UPDATE sieve_scripts SET updatedChange = ? WHERE id = ?",
      changeId,
      Number(row.objectId)
    );
  }
  for (const row of touchRows("Share")) {
    ctx.db.run(
      "UPDATE shares SET updatedChange = ? WHERE id = ?",
      changeId,
      row.objectId
    );
  }
};

/**
 * Runs `fn` in one transaction. A returned Err rolls the transaction back.
 * On success the bookkeeping is committed: counters, usage, Change rows and the counter bump.
 */
export const mutate = <T, E>(
  ctx: StoreContext,
  fn: (tx: Tx) => Result<T, E>
): Result<T, E> =>
  inTransaction(ctx.db, () => {
    const tx = new Tx(ctx.db, ctx.now());
    const result = fn(tx);
    if (result.isOk()) {
      commit(ctx, tx);
    }
    return result;
  });
