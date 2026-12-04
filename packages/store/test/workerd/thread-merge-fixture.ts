import type { Db } from "@cubby/sql";

import { recountThreadCounts } from "../../src/mail/thread-counts";
import { record } from "../fixtures";

const NOW = Date.parse("2026-10-15T12:00:00Z");

// Fifty equal Threads with all relational roots. Existing FTS bodies are omitted: merging never reads them.
export const seedThreadMerge = (db: Db, total: number) => {
  db.transaction(() => {
    db.run(`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 50)
      INSERT INTO threads (id, createdChange) SELECT i, 1 FROM n`);
    db.run(
      `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ?)
      INSERT INTO emails (id, blobHash, size, receivedAt, subject, normalizedSubject,
        subjectSortKey, fromSortKey, toSortKey, messageId, preview, hasAttachment,
        fromJson, toJson, ccJson, bccJson, replyToJson, inReplyToJson, referencesJson,
        recipientsJson, threadId, headerBlock, headerTruncated, bodyStructureJson,
        textBodyParts, htmlBodyParts, createdChange, updatedChange)
      SELECT i, 'seed-' || i, 1000, ? + i, 'status', 'STATUS', 'STATUS', '', '',
        'message-' || i, '', 0, '[]', '[]', '[]', '[]', '[]', '[]', '[]', '[]',
        1 + CAST((i - 1) / ? AS INTEGER), '', 0, '{}', '[]', '[]', 1, 1 FROM n`,
      total,
      NOW - total,
      total / 50
    );
    db.run(
      "INSERT INTO blobs (hash, size, refcount, deleteAfter) SELECT blobHash, size, 1, NULL FROM emails"
    );
    db.run(`INSERT INTO memberships (emailId, mailboxId, uid, deleted, addedChange)
      SELECT e.id, m.id, e.id, 0, 1 FROM emails e CROSS JOIN mailboxes m WHERE m.role = 'inbox'`);
    db.run(
      "INSERT INTO thread_refs (messageId, threadId) SELECT messageId, threadId FROM emails"
    );
    db.run(
      `UPDATE mailboxes SET uidNext = ?, totalEmails = ?, unreadEmails = ?,
      totalThreads = 50, unreadThreads = 50 WHERE role = 'inbox'`,
      total + 1,
      total,
      total
    );
    db.run("UPDATE meta SET value = ? WHERE key = 'next_email_id'", total + 1);
    db.run("UPDATE meta SET value = 51 WHERE key = 'next_thread_id'");
    db.run("UPDATE meta SET value = ? WHERE key = 'used_bytes'", total * 1000);
    // The fixture bypasses delivery, so it recounts the pairs a write moves (ADR 0029).
    recountThreadCounts(db);
  });
};

export const mergeDelivery = (total: number) =>
  record({
    blobHash: "incoming",
    messageId: ["incoming"],
    receivedAt: new Date(NOW).toISOString(),
    references: Array.from(
      { length: 50 },
      (_, i) => `message-${(i * total) / 50 + 1}`
    ),
    subject: "status",
  });

/**
 * `threads` Threads of `size` Emails (ids 1..threads*size), then single-Email Threads up to
 * `total`. Every Email is in the Inbox and every other one in the Archive too, so each Thread has
 * two (Mailbox, Thread) pairs.
 */
export const seedCitedThreads = (
  db: Db,
  total: number,
  threads: number,
  size: number
) => {
  const merged = threads * size;
  db.transaction(() => {
    db.run(
      `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ?)
       INSERT INTO emails (id, blobHash, size, receivedAt, subject, normalizedSubject,
         subjectSortKey, fromSortKey, toSortKey, messageId, preview, hasAttachment,
         fromJson, toJson, ccJson, bccJson, replyToJson, inReplyToJson, referencesJson,
         recipientsJson, threadId, headerBlock, headerTruncated, bodyStructureJson,
         textBodyParts, htmlBodyParts, createdChange, updatedChange)
       SELECT i, 'seed-' || i, 1000, ? + i, iif(i <= ?3, 'status', 'topic ' || i),
         iif(i <= ?3, 'STATUS', 'TOPIC ' || i), 'STATUS', '', '',
         'message-' || i, '', 0, '[]', '[]', '[]', '[]', '[]', '[]', '[]', '[]',
         CAST(iif(i <= ?3, 1 + (i - 1) / CAST(?4 AS INTEGER), ?5 + i - ?3) AS INTEGER), '', 0, '{}', '[]', '[]', 1, 1 FROM n`,
      total,
      NOW - total,
      merged,
      size,
      threads
    );
    db.run(
      "INSERT INTO threads (id, createdChange) SELECT DISTINCT threadId, 1 FROM emails"
    );
    db.run(
      "INSERT INTO blobs (hash, size, refcount, deleteAfter) SELECT blobHash, size, 1, NULL FROM emails"
    );
    db.run(
      `INSERT INTO memberships (emailId, mailboxId, uid, deleted, addedChange)
       SELECT e.id, m.id, e.id, 0, 1 FROM emails e JOIN mailboxes m
         ON m.role = 'inbox' OR (m.role = 'archive' AND e.id % 2 = 0)`
    );
    db.run(
      "INSERT INTO thread_refs (messageId, threadId) SELECT messageId, threadId FROM emails"
    );
    db.run(
      `UPDATE mailboxes SET uidNext = ?1, totalEmails = (SELECT count(*) FROM memberships WHERE mailboxId = mailboxes.id),
         unreadEmails = (SELECT count(*) FROM memberships WHERE mailboxId = mailboxes.id),
         totalThreads = (SELECT count(DISTINCT threadId) FROM emails e JOIN memberships m ON m.emailId = e.id WHERE m.mailboxId = mailboxes.id),
         unreadThreads = (SELECT count(DISTINCT threadId) FROM emails e JOIN memberships m ON m.emailId = e.id WHERE m.mailboxId = mailboxes.id)
       WHERE role IN ('inbox', 'archive')`,
      total + 1
    );
    db.run("UPDATE meta SET value = ? WHERE key = 'next_email_id'", total + 1);
    db.run(
      "UPDATE meta SET value = ? WHERE key = 'next_thread_id'",
      total - merged + threads + 1
    );
    db.run("UPDATE meta SET value = ? WHERE key = 'used_bytes'", total * 1000);
    recountThreadCounts(db);
  });
};

/** A delivery citing the first Email of each of `seedCitedThreads`'s Threads. */
export const citingDelivery = (threads: number, size: number) =>
  record({
    blobHash: "incoming",
    messageId: ["incoming"],
    receivedAt: new Date(NOW).toISOString(),
    references: Array.from(
      { length: threads },
      (_, i) => `message-${i * size + 1}`
    ),
    subject: "status",
  });
