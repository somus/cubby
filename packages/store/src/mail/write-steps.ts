// The write steps the AccountStore's mail mutations share: Memberships, Threads, thread refs and
// Email destroy.
import type { DeliveryRecord, MailAddress } from "@cubby/model";
import { Panic } from "@cubby/result";
import { IN_CHUNK, chunk, placeholders } from "@cubby/sql";

import { DAY_MS } from "../core/context";
import type { StoreContext } from "../core/context";
import { rowsPerInsert } from "../core/transaction";
import { MAX_ID, readMeta, writeMeta } from "../core/tx";
import type { Tx } from "../core/tx";
import type { DestroyBudget } from "./destroy-budget";
import { holdIn, membershipsOf } from "./lookups";
import type { EmailRow } from "./lookups";

// Undo and a send every recipient refused store a destroyed draft again from its blob, so the grace
// outlasts the undo window maximum plus the send retry schedule.
export const BLOB_GRACE_MS = 7 * DAY_MS;

const FALLBACK_WINDOW_MS = 7 * DAY_MS;

/** The subject fallback's reach: the newest same-subject Emails it takes Threads from, and the Emails it reads. */
const FALLBACK_EMAILS = 500;

const FALLBACK_ROWS = 2000;

/** The bytes of an `fts_docs` row `d` the index tokenizes, every column; 0 for a missing row. */
const INDEXED_BYTES = `coalesce(octet_length(d.subject), 0) + coalesce(octet_length(d."from"), 0)
  + coalesce(octet_length(d."to"), 0) + coalesce(octet_length(d.cc), 0)
  + coalesce(octet_length(d.bcc), 0) + coalesce(octet_length(d.body), 0)
  + coalesce(octet_length(d.attachments), 0)`;

/**
 * One run of FTS_PURGE_JOB: at most this many destroyed Emails' full-text rows, holding at most
 * PURGE_TEXT bytes of indexed text in all their columns. Deleting them re-tokenizes the text: four
 * rows of 256 KiB - 1 of random words took 88 to 95 ms, as addresses and file names 53 to 57 ms,
 * 1,000 small rows 4 to 5 ms, at 250k Emails (workerd, 2026-10-28, `email-destroy.bench.ts`). A
 * row past PURGE_TEXT goes alone: at most about 1.3 MiB, 256 KiB of body and what a message's
 * 1 MiB of headers names, as much as its delivery indexed in one request.
 */
const PURGE_ROWS = 2000;

const PURGE_TEXT = 1024 * 1024;

export const participants = (
  lists: readonly (readonly MailAddress[])[]
): Set<string> => {
  const out = new Set<string>();
  for (const list of lists) {
    for (const address of list) {
      out.add(address.email.toLowerCase());
    }
  }
  return out;
};

/** What `placeInThread` knows of an arriving Email. */
interface ThreadInput {
  ownId: string | null;
  cited: string[];
  hasReplyHeaders: boolean;
  normalizedSubject: string;
  receivedAt: number;
  participants: Set<string>;
  /** The Mailboxes a create through shares sees (`DeliveryPlacement.sharee`); null, every one. */
  readable: readonly number[] | null;
}

export const addMembership = (
  ctx: StoreContext,
  tx: Tx,
  emailId: number,
  mailboxId: number
): void => {
  // The new Membership's change id is the Mailbox's HIGHESTMODSEQ (ADR 0035), set in the same row
  // write, which answers the uid it took.
  const [row] = ctx.db.exec<{ uid: number }>(
    "UPDATE mailboxes SET uidNext = uidNext + 1, highestModseq = ? WHERE id = ? RETURNING uidNext - 1 AS uid",
    tx.changeId(),
    mailboxId
  );
  if (!row) {
    throw new Panic({
      message: `Mailbox ${mailboxId} vanished mid-transaction`,
    });
  }
  tx.modseqWritten.add(mailboxId);
  ctx.db.run(
    "INSERT INTO memberships (emailId, mailboxId, uid, deleted, addedChange) VALUES (?, ?, ?, 0, ?)",
    emailId,
    mailboxId,
    row.uid,
    tx.changeId()
  );
};

export const removeMembership = (
  ctx: StoreContext,
  tx: Tx,
  emailId: number,
  mailboxId: number,
  uid: number,
  threadId: number
): void => {
  ctx.db.run(
    "INSERT INTO tombstones (mailboxId, uid, emailId, changeId, threadId) VALUES (?, ?, ?, ?, ?)",
    mailboxId,
    uid,
    emailId,
    tx.changeId(),
    threadId
  );
  tx.modseqMailboxes.add(mailboxId);
  ctx.db.run(
    "DELETE FROM memberships WHERE emailId = ? AND mailboxId = ?",
    emailId,
    mailboxId
  );
};

const createThread = (ctx: StoreContext, tx: Tx): number => {
  const id = readMeta(ctx.db, "next_thread_id");
  if (id >= MAX_ID) {
    throw new Panic({ message: "thread ids reached 2^53" });
  }
  writeMeta(ctx.db, "next_thread_id", id + 1);
  ctx.db.run(
    "INSERT INTO threads (id, createdChange) VALUES (?, ?)",
    id,
    tx.changeId()
  );
  tx.record("Thread", id, "created");
  return id;
};

/**
 * Merges every listed Thread into the one with the most Emails, ties to the lowest id; each Thread
 * is counted up to MERGE_MAX_ROWS + 1. When the others hold more than MERGE_MAX_ROWS Emails and
 * Thread references, nothing merges and the arriving Email joins that Thread alone.
 */
export const mergeThreads = (
  ctx: StoreContext,
  tx: Tx,
  threadIds: readonly number[]
): number => {
  const sizes = new Map(
    ctx.db
      .exec<{ threadId: number; emails: number; refs: number }>(
        `SELECT j.value AS threadId,
             (SELECT count(*) FROM (SELECT 1 FROM emails WHERE threadId = j.value LIMIT ?1)) AS emails,
             (SELECT count(*) FROM (SELECT 1 FROM thread_refs WHERE threadId = j.value LIMIT ?1)) AS refs
           FROM json_each(?2) j`,
        ctx.mergeMaxRows + 1,
        JSON.stringify(threadIds)
      )
      .map((row) => [row.threadId, row] as const)
  );
  const emails = (id: number) => sizes.get(id)?.emails ?? 0;
  const ordered = [...threadIds].toSorted(
    (a, b) => emails(b) - emails(a) || a - b
  );
  const [survivor, ...absorbed] = ordered;
  if (survivor === undefined) {
    throw new Panic({ message: "merge with no Threads" });
  }
  const moving = absorbed.reduce(
    (sum, id) => sum + emails(id) + (sizes.get(id)?.refs ?? 0),
    0
  );
  if (moving > ctx.mergeMaxRows) {
    tx.record("Thread", survivor, "updated");
    return survivor;
  }
  // Each moving Email's Change, read from its Thread before the move; one moved by an earlier
  // merge in this transaction, or created in it, has its own. The commit drops those it records.
  if (
    ctx.db.run(
      `INSERT INTO changes (changeId, type, objectId, op, at)
         SELECT ?1, 'Email', CAST(e.id AS TEXT), 'updated', ?2 FROM json_each(?3) j
         JOIN emails e ON e.threadId = j.value
         WHERE e.updatedChange <> ?1 AND e.createdChange <> ?1`,
      tx.changeId(),
      tx.now,
      JSON.stringify(absorbed)
    ).changes > 0
  ) {
    tx.mergedEmails = true;
  }
  for (const threadId of absorbed) {
    tx.mergeThread(threadId, survivor);
    // The first merge of an Email keeps the Thread it was in, which stays its THREADID (ADR 0020).
    ctx.db.run(
      `UPDATE emails SET firstThreadId = coalesce(firstThreadId, threadId), threadId = ?, updatedChange = ?
         WHERE threadId = ?`,
      survivor,
      tx.changeId(),
      threadId
    );
    ctx.db.run(
      "UPDATE thread_refs SET threadId = ? WHERE threadId = ?",
      survivor,
      threadId
    );
    ctx.db.run("DELETE FROM threads WHERE id = ?", threadId);
    tx.record("Thread", threadId, "destroyed");
  }
  tx.record("Thread", survivor, "updated");
  return survivor;
};

/**
 * `placeInThread` for a create through Mailbox shares (ADR 0057 R12): it sees only the Emails in
 * a Mailbox the caller reads (`readable`), so the Thread it joins names no Email hidden from them
 * and a create matching only hidden mail gets a new Thread, as one matching nothing does. Its
 * own and cited Message-IDs find the Threads of the visible Emails that carry them, never
 * `thread_refs`, whose rows hidden mail writes (an own Message-ID repoints its row, a cited one
 * keeps its first writer), so an id cited only by others or never arrived finds nothing. It joins
 * the lowest of those Threads holding a visible Email with the same normalized subject, and
 * merges none: a merge's survivor and cap count every Email of each Thread. Otherwise it gets a
 * new Thread: no subject and participant fallback, whose window of the newest Emails of a
 * subject hidden mail fills (owner decision 2026-11-05).
 */
const placeInVisibleThread = (
  ctx: StoreContext,
  tx: Tx,
  input: ThreadInput,
  readable: readonly number[]
): number => {
  const visible = JSON.stringify(readable);
  const lookup = input.ownId ? [input.ownId, ...input.cited] : input.cited;
  const [joined] =
    lookup.length === 0
      ? []
      : ctx.db.exec<{ threadId: number }>(
          `SELECT c.threadId FROM json_each(?1) j
             JOIN emails c INDEXED BY emails_message_id ON c.messageId = j.value
             WHERE EXISTS (SELECT 1 FROM memberships m
                 WHERE m.emailId = c.id AND m.mailboxId IN (SELECT value FROM json_each(?3)))
               AND EXISTS (SELECT 1 FROM emails e JOIN memberships m ON m.emailId = e.id
                 WHERE e.threadId = c.threadId AND +e.normalizedSubject = ?2
                   AND m.mailboxId IN (SELECT value FROM json_each(?3)))
             ORDER BY c.threadId LIMIT 1`,
          JSON.stringify(lookup),
          input.normalizedSubject,
          visible
        );
  if (joined !== undefined) {
    tx.record("Thread", joined.threadId, "updated");
    return joined.threadId;
  }
  return createThread(ctx, tx);
};

/** The Threads `thread_refs` holds for an arriving Email's own Message-ID and cited ids. */
const citedThreads = (ctx: StoreContext, input: ThreadInput): Set<number> => {
  const lookup = input.ownId ? [input.ownId, ...input.cited] : input.cited;
  const candidates = new Set<number>();
  for (const slice of chunk(lookup, IN_CHUNK)) {
    for (const row of ctx.db.exec<{ threadId: number }>(
      `SELECT DISTINCT threadId FROM thread_refs WHERE messageId IN (${placeholders(slice.length)})`,
      ...slice
    )) {
      candidates.add(row.threadId);
    }
  }
  return candidates;
};

/**
 * Picks or creates the Thread for an arriving Email, whatever created it (delivery, Email/set
 * create, import, copy, the Sent copy). In order: look up the own Message-ID and the cited ids in
 * `thread_refs` (the own id lets a parent that arrives after its reply find the reply's Thread);
 * keep the candidates holding an Email with the same normalized subject, joining one or merging
 * several; with no In-Reply-To or References and a non-empty subject, join the most recently
 * active Thread with that subject, an Email in the last 7 days and a From, To or Cc address in
 * common; otherwise create a Thread. A reply whose normalized subject changed passes no candidate
 * and starts a new Thread. A create through shares that does not see every Mailbox
 * (`readable`) is placed by `placeInVisibleThread`.
 */
export const placeInThread = (
  ctx: StoreContext,
  tx: Tx,
  input: ThreadInput
): number => {
  if (input.readable !== null) {
    return placeInVisibleThread(ctx, tx, input, input.readable);
  }
  const candidates = citedThreads(ctx, input);
  // The unary + keeps the planner on emails_thread: a passing candidate costs about 2 rows, a
  // failing one (a reply whose subject changed) its whole Thread, since a Thread's Emails share
  // one normalized subject. Without it SQLite picks emails_subject and reads every Email in the
  // Account with this subject (50,002 rows for a reply into a 50k-Email Thread, measured 2026-10-22).
  const passing =
    candidates.size === 0
      ? []
      : ctx.db
          .exec<{ threadId: number }>(
            `SELECT j.value AS threadId FROM json_each(?) j
               WHERE EXISTS (SELECT 1 FROM emails e WHERE e.threadId = j.value AND +e.normalizedSubject = ?)`,
            JSON.stringify([...candidates]),
            input.normalizedSubject
          )
          .map((row) => row.threadId);
  if (passing.length === 1 && passing[0] !== undefined) {
    tx.record("Thread", passing[0], "updated");
    return passing[0];
  }
  if (passing.length > 1) {
    return (ctx.mergeThreads ?? mergeThreads)(ctx, tx, passing);
  }
  if (!input.hasReplyHeaders && input.normalizedSubject !== "") {
    const since = input.receivedAt - FALLBACK_WINDOW_MS;
    const overlaps = (row: {
      fromJson: string;
      toJson: string;
      ccJson: string;
    }) => {
      const known = participants(
        [row.fromJson, row.toJson, row.ccJson].map(
          (json) => JSON.parse(json) as MailAddress[]
        )
      );
      return [...input.participants].some((p) => known.has(p));
    };
    // The newest same-subject Email, the lowest threadId among any tied with it, belongs to the
    // first Thread the full selection below visits: that Thread's last is the greatest, and ties
    // on last go to the lowest threadId. The full selection reads all of that Thread's Emails, so
    // a match on this one is the match it makes. No row means no candidate Thread.
    const [newest] = ctx.db.exec<{
      threadId: number;
      fromJson: string;
      toJson: string;
      ccJson: string;
    }>(
      `SELECT threadId, fromJson, toJson, ccJson FROM emails
         WHERE normalizedSubject = ? AND receivedAt >= ? ORDER BY receivedAt DESC, threadId ASC LIMIT 1`,
      input.normalizedSubject,
      since
    );
    if (newest === undefined) {
      return createThread(ctx, tx);
    }
    if (overlaps(newest)) {
      tx.record("Thread", newest.threadId, "updated");
      return newest.threadId;
    }
    const rows = ctx.db.iterate<{
      threadId: number;
      fromJson: string;
      toJson: string;
      ccJson: string;
    }>(
      // The Threads of the FALLBACK_EMAILS newest same-subject Emails, newest first, and at most
      // FALLBACK_ROWS of their Emails. Materialized in that order, the CTE needs no sort of the
      // join, so the LIMIT ends the read: a miss over 250k same-subject Threads read 1,250,022 rows
      // without the limits (653 ms, measured 2026-10-22).
      `WITH recent AS MATERIALIZED (
           SELECT threadId, max(receivedAt) AS last FROM (
             SELECT threadId, receivedAt FROM emails
             WHERE normalizedSubject = ? AND receivedAt >= ? ORDER BY receivedAt DESC, threadId ASC LIMIT ?)
           GROUP BY threadId ORDER BY last DESC, threadId ASC
         )
         SELECT r.threadId, e.fromJson, e.toJson, e.ccJson
         FROM recent r CROSS JOIN emails e ON e.threadId = r.threadId
         ORDER BY r.last DESC, r.threadId ASC LIMIT ?`,
      input.normalizedSubject,
      since,
      FALLBACK_EMAILS,
      FALLBACK_ROWS
    );
    // Candidate recency does not limit participant age. An early match leaves the DO cursor
    // open until GC (Db.iterate); the rest of this delivery and later transactions can still run.
    for (const row of rows) {
      if (overlaps(row)) {
        tx.record("Thread", row.threadId, "updated");
        return row.threadId;
      }
    }
  }
  return createThread(ctx, tx);
};

/**
 * Records the own Message-ID and the cited ids against `threadId`, even ids of messages that never
 * arrived, so a later reply citing them finds the Thread. Existing rows for cited ids are left
 * alone. The own Message-ID's row is the exception: it is repointed when the subject guard placed
 * the Email in another Thread, which keeps guard invariant 9 (`src/invariants.ts`). A sharee's
 * Email (`sharee`) repoints none, so it never takes a hidden Email's Message-ID (ADR 0057 R12).
 */
export const writeThreadRefs = (
  ctx: StoreContext,
  ownId: string | null,
  cited: readonly string[],
  threadId: number,
  sharee = false
): void => {
  if (ownId) {
    ctx.db.run(
      sharee
        ? "INSERT OR IGNORE INTO thread_refs (messageId, threadId) VALUES (?, ?)"
        : `INSERT INTO thread_refs (messageId, threadId) VALUES (?, ?)
         ON CONFLICT (messageId) DO UPDATE SET threadId = excluded.threadId`,
      ownId,
      threadId
    );
  }
  for (const slice of chunk(cited, rowsPerInsert(2))) {
    ctx.db.run(
      `INSERT OR IGNORE INTO thread_refs (messageId, threadId) VALUES ${slice.map(() => "(?, ?)").join(", ")}`,
      ...slice.flatMap((id) => [id, threadId])
    );
  }
};

export const purgeStaleFts = (ctx: StoreContext): boolean =>
  ctx.db.transaction(() => {
    const rows = ctx.db.exec<{ id: number; text: number }>(
      `SELECT s.rowid AS id, ${INDEXED_BYTES} AS text
         FROM stale_fts s LEFT JOIN fts_docs d ON d.rowid = s.rowid ORDER BY s.rowid LIMIT ?`,
      PURGE_ROWS + 1
    );
    let taken = 0;
    let text = 0;
    for (const row of rows) {
      text += row.text;
      if (taken === PURGE_ROWS || (taken > 0 && text > PURGE_TEXT)) {
        break;
      }
      taken += 1;
    }
    const ids = JSON.stringify(rows.slice(0, taken).map((row) => row.id));
    // External-content FTS5 needs the original values to remove a row's tokens.
    ctx.db.run(
      `INSERT INTO fts (fts, rowid, subject, "from", "to", cc, bcc, body, attachments)
         SELECT 'delete', rowid, subject, "from", "to", cc, bcc, body, attachments FROM fts_docs
         WHERE rowid IN (SELECT value FROM json_each(?))`,
      ids
    );
    ctx.db.run(
      "DELETE FROM fts_docs WHERE rowid IN (SELECT value FROM json_each(?))",
      ids
    );
    ctx.db.run(
      "DELETE FROM stale_fts WHERE rowid IN (SELECT value FROM json_each(?))",
      ids
    );
    return rows.length > taken;
  });

/** A sharee's reference to their shadow of a blob released; the last starts its grace period. */
export const releaseShareBlob = (
  ctx: StoreContext,
  hash: string,
  now: number
): void => {
  ctx.db.run(
    `UPDATE share_blobs SET refcount = refcount - 1,
         deleteAfter = CASE WHEN refcount = 1 THEN ? ELSE deleteAfter END
       WHERE hash = ?`,
    now + BLOB_GRACE_MS,
    hash
  );
};

/**
 * A destroyed Email's blob reference: kept while a hold lasts (`held_emails`), else released into
 * the blob's grace period. A sharee's Email releases its shadow blob's reference alike
 * (`releaseShareBlob`).
 */
const releaseBlobIn = (ctx: StoreContext, tx: Tx, email: EmailRow): void => {
  if (holdIn(ctx, tx)) {
    ctx.db.run(
      "INSERT INTO held_emails (emailId, blobHash, destroyedChange, shareCreated) VALUES (?, ?, ?, ?)",
      email.id,
      email.blobHash,
      tx.changeId(),
      email.shareCreated || null
    );
    return;
  }
  ctx.db.run(
    `UPDATE blobs SET refcount = refcount - 1,
         deleteAfter = CASE WHEN refcount = 1 THEN ? ELSE deleteAfter END
       WHERE hash = ?`,
    tx.now + BLOB_GRACE_MS,
    email.blobHash
  );
  if (email.shareCreated) {
    releaseShareBlob(ctx, email.blobHash, tx.now);
  }
};

/**
 * Destroys an Email, charging `budget` for it. Its full-text rows stay until FTS_PURGE_JOB
 * deletes them: the commit lists it in `stale_fts`, and every search joins to live Emails.
 */
export const destroyEmailIn = (
  ctx: StoreContext,
  tx: Tx,
  email: EmailRow,
  budget: DestroyBudget
): void => {
  const memberships = membershipsOf(ctx, email.id);
  tx.noteEmails([email.id]);
  for (const { mailboxId, uid } of memberships) {
    removeMembership(ctx, tx, email.id, mailboxId, uid, email.threadId);
  }
  ctx.db.run("DELETE FROM keywords WHERE emailId = ?", email.id);
  tx.destroyed.push(email.id);
  budget.emails -= 1;
  ctx.db.run("DELETE FROM emails WHERE id = ?", email.id);
  tx.record("Email", email.id, "destroyed");
  // Submission queries may sort by the referenced Email's sentAt.
  for (const submission of ctx.db.exec<{ id: number }>(
    "SELECT id FROM submissions WHERE emailId = ?",
    email.id
  )) {
    tx.record("EmailSubmission", submission.id, "updated");
  }

  releaseBlobIn(ctx, tx, email);

  // Whether any Email is left in the Thread: one index probe, not a count of the Thread.
  const [left] = ctx.db.exec<{ n: number }>(
    "SELECT EXISTS (SELECT 1 FROM emails WHERE threadId = ?) AS n",
    email.threadId
  );
  if ((left?.n ?? 0) === 0) {
    ctx.db.run("DELETE FROM threads WHERE id = ?", email.threadId);
    ctx.db.run("DELETE FROM thread_refs WHERE threadId = ?", email.threadId);
    tx.record("Thread", email.threadId, "destroyed");
  } else {
    tx.record("Thread", email.threadId, "updated");
  }

  // Keep invariant 9 for the newest remaining owner-origin Email that shares this Message-ID, else
  // give the newest sharee-created one the row if none is left. Each arm stops at the first entry
  // of emails_message_id it takes, where one ORDER BY over both would sort every holder.
  if (email.messageId) {
    const [newest] = ctx.db.exec<{ threadId: number; sharee: number }>(
      `SELECT * FROM (SELECT threadId, 0 AS sharee FROM emails
           WHERE messageId = ?1 AND shareCreated IS NULL ORDER BY id DESC LIMIT 1)
         UNION ALL SELECT * FROM (SELECT threadId, 1 FROM emails
           WHERE messageId = ?1 ORDER BY id DESC LIMIT 1)
         LIMIT 1`,
      email.messageId
    );
    if (newest) {
      writeThreadRefs(
        ctx,
        email.messageId,
        [],
        newest.threadId,
        newest.sharee === 1
      );
    }
  }
};

/**
 * The other order of `recordSentThreadRef` for an SMTP Submission: the Sent copy a client stores itself (APPEND, or a
 * `clientCopy` delivery) links the provider ids an SMTP Submission with its Message-ID
 * was already accepted under to its Thread. One probe of `submissions_message_id`; only SMTP
 * Submissions keep a Message-ID, and only for their retention.
 */
export const linkSmtpSentCopy = (
  ctx: StoreContext,
  record: DeliveryRecord,
  threadId: string
): void => {
  const [ownId] = record.messageId;
  if (ownId) {
    ctx.db.run(
      `INSERT OR IGNORE INTO thread_refs(messageId, threadId)
         SELECT trim(p.value, '<>'), ? FROM submissions s, json_each(s.providerIdsJson) p
         WHERE s.messageId = ?`,
      Number(threadId),
      ownId
    );
  }
};
