import type { Db, SqlValue } from "@cubby/sql";
import { durableObjectDb } from "@cubby/sql/durable-object";

import { recountThreadCounts } from "../../src/mail/thread-counts";

/** Counts the production adapter's physical statements, including each SELECT changes(). */
export const observe = (storage: DurableObjectStorage) => {
  const trace: {
    query: string;
    cursor: { rowsRead: number; rowsWritten: number };
  }[] = [];
  let transactions = 0;
  const db = durableObjectDb({
    sql: {
      exec(query: string, ...params: SqlValue[]) {
        const cursor = storage.sql.exec(query, ...params);
        trace.push({ cursor, query });
        return cursor;
      },
    },
    transactionSync<T>(fn: () => T): T {
      transactions += 1;
      return storage.transactionSync(fn);
    },
  } as unknown as DurableObjectStorage);
  return {
    counts: () => ({
      // Reads of a (Mailbox, Thread) pair's stored counts (ADR 0029).
      contributions: trace.filter(({ query }) =>
        query.includes("emails AS total")
      ).length,
      rowsRead: trace.reduce((n, { cursor }) => n + cursor.rowsRead, 0),
      rowsWritten: trace.reduce((n, { cursor }) => n + cursor.rowsWritten, 0),
      statements: trace.length,
      transactions,
    }),
    db,
  };
};

/** Relational fixture for keyword mutations; no MIME, blob or FTS access is needed by this path. */
export const seedUpdates = (
  db: Db,
  total: number,
  threadSize: number
): void => {
  db.transaction(() => {
    db.run(
      `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ?)
       INSERT INTO emails (id, blobHash, size, receivedAt, subject, normalizedSubject,
         subjectSortKey, fromSortKey, toSortKey, preview, hasAttachment, fromJson,
         toJson, ccJson, bccJson, replyToJson, inReplyToJson, referencesJson, recipientsJson,
         threadId, headerBlock, headerTruncated, bodyStructureJson, textBodyParts, htmlBodyParts,
         createdChange, updatedChange)
       SELECT i, printf('%064d', i), 100, 1790000000000 + i, '', '', '', '', '',
         '', 0, '[]', '[]', '[]', '[]', '[]', '[]', '[]', '[]',
         1 + CAST((i - 1) / ? AS INTEGER), '', 0, '{}', '[]', '[]', 1, 1 FROM n`,
      total,
      threadSize
    );
    db.run(
      "INSERT INTO threads(id, createdChange) SELECT DISTINCT threadId, 1 FROM emails"
    );
    db.run(
      `INSERT INTO memberships(emailId, mailboxId, uid, deleted, addedChange)
       SELECT id, (SELECT id FROM mailboxes WHERE role = 'inbox'), id, 0, 1 FROM emails`
    );
    db.run(
      `UPDATE mailboxes SET totalEmails = ?, unreadEmails = ?, totalThreads = ?, unreadThreads = ?,
         uidNext = ? WHERE role = 'inbox'`,
      total,
      total,
      Math.ceil(total / threadSize),
      Math.ceil(total / threadSize),
      total + 1
    );
    // The fixture bypasses delivery, so it recounts the pairs a write moves (ADR 0029).
    recountThreadCounts(db);
  });
};

/** Restores the fixture after a keyword-only measurement, outside the traced operation. */
export const resetUpdates = (db: Db): void => {
  db.run("DELETE FROM keywords");
  db.run("DELETE FROM changes WHERE changeId > 1");
  db.run("UPDATE emails SET updatedChange = 1");
  db.run(
    "UPDATE meta SET value = 1 WHERE key IN ('change_counter', 'state_Mailbox')"
  );
  db.run("UPDATE meta SET value = 0 WHERE key = 'state_Email'");
  db.run(
    "UPDATE mailboxes SET unreadEmails = totalEmails, unreadThreads = totalThreads, updatedChange = 1"
  );
  recountThreadCounts(db);
};
