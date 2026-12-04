import type { Db } from "@cubby/sql";

import { recountThreadCounts } from "../../src/mail/thread-counts";

// One recent Email per Thread, kept separate by distinct reply references. Pre-existing FTS
// documents are omitted: selection and delivery never read them. All relational roots are present.
export const seedSubjectThreads = (
  db: Db,
  total: number,
  now: number,
  tied: boolean
): void => {
  db.transaction(() => {
    db.run(
      `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ?)
       INSERT INTO threads (id, createdChange) SELECT i, 1 FROM n`,
      total
    );
    db.run(
      `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ?)
       INSERT INTO emails (id, blobHash, size, receivedAt, subject, normalizedSubject,
         subjectSortKey, fromSortKey, toSortKey, messageId, preview, hasAttachment,
         fromJson, toJson, ccJson, bccJson, replyToJson, inReplyToJson, referencesJson,
         recipientsJson, threadId, headerBlock, headerTruncated, bodyStructureJson,
         textBodyParts, htmlBodyParts, createdChange, updatedChange)
       SELECT i, 'seed-' || i, 1000, ? - i * ?, 'status', 'STATUS', 'STATUS',
         'OLD@X', 'ME@X', 'message-' || i, '', 0,
         '[{"email":"old@x","name":null}]', '[{"email":"me@x","name":null}]',
         '[]', '[]', '[]', '[]', '["parent-' || i || '"]', '["me@x"]',
         i, '', 0, '{}', '[]', '[]', 1, 1 FROM n`,
      total,
      now - 1000,
      tied ? 0 : 1
    );
    db.run(
      `INSERT INTO blobs (hash, size, refcount, deleteAfter)
       SELECT blobHash, size, 1, NULL FROM emails`
    );
    db.run(
      `INSERT INTO memberships (emailId, mailboxId, uid, deleted, addedChange)
       SELECT e.id, m.id, e.id, 0, 1 FROM emails e CROSS JOIN mailboxes m
       WHERE m.role IN ('inbox', 'all')`
    );
    db.run(
      "INSERT INTO thread_refs (messageId, threadId) SELECT messageId, threadId FROM emails"
    );
    db.run(
      `INSERT INTO thread_refs (messageId, threadId)
       SELECT 'parent-' || id, threadId FROM emails`
    );
    db.run(
      `UPDATE mailboxes SET uidNext = ?, totalEmails = ?, unreadEmails = ?,
       totalThreads = ?, unreadThreads = ? WHERE role IN ('inbox', 'all')`,
      total + 1,
      total,
      total,
      total,
      total
    );
    db.run(
      "UPDATE meta SET value = ? WHERE key IN ('next_email_id', 'next_thread_id')",
      total + 1
    );
    db.run("UPDATE meta SET value = ? WHERE key = 'used_bytes'", total * 1000);
    // The fixture bypasses delivery, so it recounts the pairs a write moves (ADR 0029).
    recountThreadCounts(db);
  });
};

// A notification Thread: `size` Emails with one subject from one sender within the fallback window,
// all in the Inbox and all but the newest read, threaded by subject alone (own Message-IDs, no reply
// references). The rest of the `total` Emails are background, each in its own Thread with its own
// subject. Thread 1 holds the notification Emails, Email 1 the newest.
export const seedNotificationThread = (
  db: Db,
  size: number,
  total: number,
  now: number
): void => {
  const threads = total - size + 1;
  db.transaction(() => {
    db.run(
      `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ?)
       INSERT INTO threads (id, createdChange) SELECT i, 1 FROM n`,
      threads
    );
    db.run(
      `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ?1)
       INSERT INTO emails (id, blobHash, size, receivedAt, subject, normalizedSubject,
         subjectSortKey, fromSortKey, toSortKey, messageId, preview, hasAttachment,
         fromJson, toJson, ccJson, bccJson, replyToJson, inReplyToJson, referencesJson,
         recipientsJson, threadId, headerBlock, headerTruncated, bodyStructureJson,
         textBodyParts, htmlBodyParts, createdChange, updatedChange)
       SELECT i, 'seed-' || i, 1000, ?2 - i * 1000,
         iif(i <= ?3, 'status', 'topic ' || i), iif(i <= ?3, 'STATUS', 'TOPIC ' || i),
         iif(i <= ?3, 'STATUS', 'TOPIC ' || i), 'OLD@X', 'ME@X', 'message-' || i, '', 0,
         '[{"email":"old@x","name":null}]', '[{"email":"me@x","name":null}]',
         '[]', '[]', '[]', '[]', '[]', '["me@x"]',
         iif(i <= ?3, 1, i - ?3 + 1), '', 0, '{}', '[]', '[]', 1, 1 FROM n`,
      total,
      now - 1000,
      size
    );
    db.run(
      `INSERT INTO blobs (hash, size, refcount, deleteAfter)
       SELECT blobHash, size, 1, NULL FROM emails`
    );
    db.run(
      `INSERT INTO memberships (emailId, mailboxId, uid, deleted, addedChange)
       SELECT e.id, m.id, e.id, 0, 1 FROM emails e CROSS JOIN mailboxes m
       WHERE m.role = 'inbox'`
    );
    db.run(
      `INSERT INTO keywords (emailId, keyword)
       SELECT id, '$seen' FROM emails WHERE threadId = 1 AND id > 1`
    );
    db.run(
      "INSERT INTO thread_refs (messageId, threadId) SELECT messageId, threadId FROM emails"
    );
    db.run(
      `UPDATE mailboxes SET uidNext = ?, totalEmails = ?, unreadEmails = ?,
       totalThreads = ?, unreadThreads = ? WHERE role = 'inbox'`,
      total + 1,
      total,
      threads,
      threads,
      threads
    );
    db.run("UPDATE meta SET value = ? WHERE key = 'next_email_id'", total + 1);
    db.run(
      "UPDATE meta SET value = ? WHERE key = 'next_thread_id'",
      threads + 1
    );
    db.run("UPDATE meta SET value = ? WHERE key = 'used_bytes'", total * 1000);
    // The fixture bypasses delivery, so it recounts the pairs a write moves (ADR 0029).
    recountThreadCounts(db);
  });
};
