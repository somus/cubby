// The 250k-Email Account the destroy benches start from: every Email its own Thread, in one
// Mailbox (and the Inbox too, with `elsewhere`), each with a 24-word body in the full-text index as
// delivery writes it, and the first `large` with LARGE_TEXT - 1 bytes of indexed text: a body of
// eight words repeated; with `text: "words"`, a body of words of random letters, nearly all
// distinct, the dearest text for the index to tokenize and to delete; with `text: "addresses"`, as
// many bytes spread over the address columns as addresses and over the attachment names.
import type { Db } from "@cubby/sql";

import { recountThreadCounts } from "../../src/mail/thread-counts";

export const TOTAL = 250_000;
export const NOW = Date.parse("2026-10-15T12:00:00Z");
const LARGE_TEXT = 256 * 1024;

/**
 * `length` characters of random words of 4 to 9 letters, two at a time written by `shape`, the
 * same for the same `seed`.
 */
const randomWords = (
  seed: number,
  length: number,
  shape: (a: string, b: string) => string = (a, b) => `${a} ${b}`
): string => {
  // Park and Miller's generator.
  let state = seed;
  const word = () => {
    let out = "";
    state = (state * 48_271) % 2_147_483_647;
    for (let i = 4 + (state % 6); i > 0; i -= 1) {
      state = (state * 48_271) % 2_147_483_647;
      out += String.fromCodePoint(97 + (state % 26));
    }
    return out;
  };
  const words: string[] = [];
  let total = 0;
  while (total < length) {
    const next = shape(word(), word());
    words.push(next);
    total += next.length + 1;
  }
  return words.join(" ").slice(0, length);
};

type Columns = Record<
  "attachments" | "bcc" | "body" | "cc" | "from" | "to",
  string
>;

/** A display name and its address, as delivery indexes an address. */
const address = (name: string, domain: string) =>
  `${name} ${name}@${domain}.example`;

/** A large row's columns, LARGE_TEXT - 1 bytes in all. */
const largeText = (id: number, text: "words" | "addresses"): Columns => {
  const none = { attachments: "", bcc: "", body: "", cc: "", from: "", to: "" };
  if (text === "words") {
    return { ...none, body: randomWords(id, LARGE_TEXT - 1) };
  }
  // Four address columns and the attachment names, a fifth each.
  const part = Math.floor((LARGE_TEXT - 1) / 5);
  return {
    ...none,
    attachments: randomWords(
      id * 5,
      LARGE_TEXT - 1 - 4 * part,
      (a, b) => `${a}-${b}.pdf`
    ),
    bcc: randomWords(id * 5 + 1, part, address),
    cc: randomWords(id * 5 + 2, part, address),
    from: randomWords(id * 5 + 3, part, address),
    to: randomWords(id * 5 + 4, part, address),
  };
};

/**
 * `total` Emails, each its own Thread, all in the Mailbox `label` and, with `elsewhere`, in the
 * Inbox too; `large` of them with LARGE_TEXT - 1 bytes of indexed text as `text` says.
 */
export const seed = (
  db: Db,
  label: number,
  options: {
    elsewhere: boolean;
    large: number;
    text?: "repeated" | "words" | "addresses";
  }
) => {
  const { text = "repeated" } = options;
  db.transaction(() => {
    db.run(
      `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ?)
       INSERT INTO threads (id, createdChange) SELECT i, 1 FROM n`,
      TOTAL
    );
    db.run(
      `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ?1)
       INSERT INTO emails (id, blobHash, size, receivedAt, subject, normalizedSubject,
         subjectSortKey, fromSortKey, toSortKey, messageId, preview, hasAttachment,
         fromJson, toJson, ccJson, bccJson, replyToJson, inReplyToJson, referencesJson,
         recipientsJson, threadId, headerBlock, headerTruncated, bodyStructureJson,
         textBodyParts, htmlBodyParts, createdChange, updatedChange)
       SELECT i, 'seed-' || i, iif(i <= ?3, ?4, 2000), ?2 - i, 'topic ' || i, 'TOPIC ' || i,
         'TOPIC ' || i, '', '', 'message-' || i, '', 0, '[]', '[]', '[]', '[]', '[]', '[]',
         '[]', '[]', i, '', 0, '{}', '[]', '[]', 1, 1 FROM n`,
      TOTAL,
      NOW,
      options.large,
      LARGE_TEXT
    );
    db.run(
      "INSERT INTO blobs (hash, size, refcount, deleteAfter) SELECT blobHash, size, 1, NULL FROM emails"
    );
    db.run(
      `INSERT INTO memberships (emailId, mailboxId, uid, deleted, addedChange)
       SELECT e.id, m.id, e.id, 0, 1 FROM emails e JOIN mailboxes m
         ON m.id = ? OR (? AND m.role = 'inbox')`,
      label,
      Number(options.elsewhere)
    );
    db.run(
      "INSERT INTO thread_refs (messageId, threadId) SELECT messageId, threadId FROM emails"
    );
    db.run(
      `INSERT INTO fts_docs (rowid, subject, "from", "to", cc, bcc, body, attachments)
       SELECT id, subject, 'Sender sender@example.com', 'me@example.org', '', '',
         iif(id <= ?, substr(replace(hex(zeroblob(?)), '00',
           'project deadline budget review draft update quarterly report '), 1, ?),
           'invoice ' || id || ' meeting agenda project deadline budget review draft update '
           || 'quarterly report summary schedule travel booking customer account payment '
           || 'receipt order shipping delivery support'), ''
       FROM emails`,
      options.large,
      LARGE_TEXT / 8,
      LARGE_TEXT
    );
    const large = text === "repeated" ? 0 : options.large;
    for (let id = 1; id <= large; id += 1) {
      const columns = largeText(id, text as "words" | "addresses");
      db.run(
        `UPDATE fts_docs SET subject = '', "from" = ?, "to" = ?, cc = ?, bcc = ?, body = ?,
           attachments = ? WHERE rowid = ?`,
        columns.from,
        columns.to,
        columns.cc,
        columns.bcc,
        columns.body,
        columns.attachments,
        id
      );
    }
    db.run(
      `INSERT INTO fts (rowid, subject, "from", "to", cc, bcc, body, attachments)
       SELECT rowid, subject, "from", "to", cc, bcc, body, attachments FROM fts_docs`
    );
    db.run(
      `UPDATE mailboxes SET uidNext = ?1,
         totalEmails = (SELECT count(*) FROM memberships WHERE mailboxId = mailboxes.id),
         unreadEmails = (SELECT count(*) FROM memberships WHERE mailboxId = mailboxes.id),
         totalThreads = (SELECT count(*) FROM memberships WHERE mailboxId = mailboxes.id),
         unreadThreads = (SELECT count(*) FROM memberships WHERE mailboxId = mailboxes.id),
         totalSize = (SELECT coalesce(sum(e.size), 0) FROM memberships m JOIN emails e
           ON e.id = m.emailId WHERE m.mailboxId = mailboxes.id)`,
      TOTAL + 1
    );
    db.run("UPDATE meta SET value = ? WHERE key = 'next_email_id'", TOTAL + 1);
    db.run("UPDATE meta SET value = ? WHERE key = 'next_thread_id'", TOTAL + 1);
    db.run(
      "UPDATE meta SET value = (SELECT sum(size) FROM emails) WHERE key = 'used_bytes'"
    );
    recountThreadCounts(db);
  });
};
