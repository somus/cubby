// Forward-only schema migrations.
// Version 1 creates the mail tables, history tables, blobs, uploads, identities, jobs and the full-text index.
// The object, filtering, outbound and push tables arrive in later versions with the features that use them.
// The Account DO migrates only before it serves a request: at wake-up, on a retry after a failed wake
// (no query has run), and after deleteAll on restore (which cancels open statements). DDL beside
// requests is unsafe: a request that stopped a Db.iterate cursor early leaves its statement open until
// garbage collection, and DROP or ALTER on its table fails meanwhile with SQLITE_LOCKED.
import type { MailAddress } from "@cubby/model";
import { Panic } from "@cubby/result";
import { applyMigrations, recordedVersion } from "@cubby/sql";
import type { Db, Migration } from "@cubby/sql";

import { addressSortKey, normalizeSubject, sortKey } from "./subject";

/**
 * The change types; v17 added AddressBook and ContactCard (RFC 9610 §7), v20 the four of JMAP
 * Calendars (draft-ietf-jmap-calendars-33 §10.4 to §10.7).
 */
export const CHANGE_TYPES = [
  "Email",
  "Mailbox",
  "Thread",
  "Identity",
  "EmailSubmission",
  "VacationResponse",
  "SieveScript",
  "Quota",
  "Share",
  "Import",
  "AddressBook",
  "ContactCard",
  "Calendar",
  "CalendarEvent",
  "CalendarEventNotification",
  "ParticipantIdentity",
  "ShareNotification",
] as const;
export type ChangeType = (typeof CHANGE_TYPES)[number];

/**
 * The `state_<type>` keys v1 writes, frozen as released: a type added later gets its key from its
 * own migration. They include `state_Export`, the state of a server-side Export that was planned and
 * never built. Every store holds it and the builds before its removal require it, so a store created
 * now still gets it, for a rollback; nothing reads it any more.
 */
const V1_STATE_TYPES = [
  "Email",
  "Mailbox",
  "Thread",
  "Identity",
  "EmailSubmission",
  "VacationResponse",
  "SieveScript",
  "Quota",
  "Share",
  "Import",
  "Export",
] as const;

const v1: Migration = {
  statements: [
    `CREATE TABLE meta (key TEXT PRIMARY KEY, value) WITHOUT ROWID`,
    `CREATE TABLE mailboxes (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      parentId INTEGER REFERENCES mailboxes(id),
      name TEXT NOT NULL,
      sortOrder INTEGER NOT NULL DEFAULT 0,
      isSubscribed INTEGER NOT NULL DEFAULT 1,
      role TEXT UNIQUE,
      uidValidity INTEGER NOT NULL,
      uidNext INTEGER NOT NULL DEFAULT 1,
      totalEmails INTEGER NOT NULL DEFAULT 0,
      unreadEmails INTEGER NOT NULL DEFAULT 0,
      totalThreads INTEGER NOT NULL DEFAULT 0,
      unreadThreads INTEGER NOT NULL DEFAULT 0,
      createdChange INTEGER NOT NULL,
      updatedChange INTEGER NOT NULL
    )`,
    `CREATE UNIQUE INDEX mailboxes_sibling_name ON mailboxes (coalesce(parentId, 0), name)`,
    `CREATE TABLE emails (
      id INTEGER PRIMARY KEY,
      blobHash TEXT NOT NULL,
      size INTEGER NOT NULL,
      receivedAt INTEGER NOT NULL,
      sentAt TEXT,
      subject TEXT,
      normalizedSubject TEXT NOT NULL,
      subjectSortKey TEXT NOT NULL,
      fromSortKey TEXT NOT NULL,
      toSortKey TEXT NOT NULL,
      messageId TEXT,
      preview TEXT NOT NULL,
      hasAttachment INTEGER NOT NULL,
      fromJson TEXT NOT NULL,
      toJson TEXT NOT NULL,
      ccJson TEXT NOT NULL,
      bccJson TEXT NOT NULL,
      replyToJson TEXT NOT NULL,
      inReplyToJson TEXT NOT NULL,
      referencesJson TEXT NOT NULL,
      recipientsJson TEXT NOT NULL,
      authJson TEXT,
      threadId INTEGER NOT NULL,
      headerBlock TEXT NOT NULL,
      headerTruncated INTEGER NOT NULL,
      bodyStructureJson TEXT NOT NULL,
      textBodyParts TEXT NOT NULL,
      htmlBodyParts TEXT NOT NULL,
      trainedAs TEXT,
      createdChange INTEGER NOT NULL,
      updatedChange INTEGER NOT NULL
    )`,
    `CREATE INDEX emails_thread ON emails (threadId, receivedAt)`,
    `CREATE INDEX emails_blob ON emails (blobHash)`,
    `CREATE INDEX emails_message_id ON emails (messageId)`,
    `CREATE INDEX emails_subject ON emails (normalizedSubject, receivedAt)`,
    `CREATE INDEX emails_received ON emails (receivedAt)`,
    // Sort keys approximate i;unicode-casemap; computed in JS at delivery.
    `CREATE INDEX emails_subject_sort ON emails (subjectSortKey, receivedAt, id)`,
    `CREATE INDEX emails_from_sort ON emails (fromSortKey, receivedAt, id)`,
    `CREATE INDEX emails_to_sort ON emails (toSortKey, receivedAt, id)`,
    `CREATE TABLE memberships (
      emailId INTEGER NOT NULL,
      mailboxId INTEGER NOT NULL,
      uid INTEGER NOT NULL,
      deleted INTEGER NOT NULL DEFAULT 0,
      addedChange INTEGER NOT NULL,
      PRIMARY KEY (emailId, mailboxId),
      UNIQUE (mailboxId, uid)
    ) WITHOUT ROWID`,
    `CREATE TABLE keywords (
      emailId INTEGER NOT NULL,
      keyword TEXT NOT NULL,
      PRIMARY KEY (emailId, keyword)
    ) WITHOUT ROWID`,
    `CREATE INDEX keywords_keyword ON keywords (keyword, emailId)`,
    `CREATE TABLE threads (id INTEGER PRIMARY KEY, createdChange INTEGER NOT NULL)`,
    `CREATE TABLE thread_refs (messageId TEXT PRIMARY KEY, threadId INTEGER NOT NULL) WITHOUT ROWID`,
    `CREATE INDEX thread_refs_thread ON thread_refs (threadId)`,
    `CREATE TABLE changes (
      changeId INTEGER NOT NULL,
      type TEXT NOT NULL,
      objectId TEXT NOT NULL,
      op TEXT NOT NULL,
      at INTEGER NOT NULL
    )`,
    `CREATE INDEX changes_type ON changes (type, changeId, objectId)`,
    `CREATE INDEX changes_id ON changes (changeId)`,
    `CREATE TABLE tombstones (
      mailboxId INTEGER NOT NULL,
      uid INTEGER NOT NULL,
      emailId INTEGER NOT NULL,
      changeId INTEGER NOT NULL
    )`,
    `CREATE INDEX tombstones_mailbox ON tombstones (mailboxId, uid)`,
    `CREATE INDEX tombstones_change ON tombstones (changeId)`,
    `CREATE TABLE blobs (
      hash TEXT PRIMARY KEY,
      size INTEGER NOT NULL,
      refcount INTEGER NOT NULL,
      deleteAfter INTEGER
    ) WITHOUT ROWID`,
    `CREATE INDEX blobs_delete_after ON blobs (deleteAfter) WHERE deleteAfter IS NOT NULL`,
    `CREATE TABLE held_emails (
      emailId INTEGER PRIMARY KEY,
      blobHash TEXT NOT NULL,
      destroyedChange INTEGER NOT NULL
    )`,
    `CREATE TABLE uploads (
      blobId TEXT PRIMARY KEY,
      size INTEGER NOT NULL,
      sha256 TEXT NOT NULL,
      createdAt INTEGER NOT NULL,
      expiresAt INTEGER NOT NULL
    ) WITHOUT ROWID`,
    `CREATE TABLE identities (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      email TEXT NOT NULL,
      name TEXT NOT NULL DEFAULT '',
      replyToJson TEXT,
      bccJson TEXT,
      textSignature TEXT NOT NULL DEFAULT '',
      htmlSignature TEXT NOT NULL DEFAULT '',
      mayDelete INTEGER NOT NULL DEFAULT 1,
      createdChange INTEGER NOT NULL,
      updatedChange INTEGER NOT NULL
    )`,
    // Bayes tokens for the spam filter; updatedAt drives least-recently-updated eviction.
    `CREATE TABLE bayes_tokens (
      token TEXT PRIMARY KEY,
      spamCount INTEGER NOT NULL DEFAULT 0,
      hamCount INTEGER NOT NULL DEFAULT 0,
      updatedAt INTEGER NOT NULL
    ) WITHOUT ROWID`,
    `CREATE INDEX bayes_tokens_updated ON bayes_tokens (updatedAt)`,
    `CREATE TABLE jobs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      kind TEXT NOT NULL,
      dueAt INTEGER NOT NULL,
      payloadJson TEXT NOT NULL,
      attempts INTEGER NOT NULL DEFAULT 0
    )`,
    `CREATE INDEX jobs_due ON jobs (dueAt)`,
    // External content lives in fts_docs, keyed by Email id, so snippet() and highlight() work
    // and rows can be deleted with their original values.
    `CREATE TABLE fts_docs (
      rowid INTEGER PRIMARY KEY,
      subject TEXT,
      "from" TEXT,
      "to" TEXT,
      cc TEXT,
      bcc TEXT,
      body TEXT,
      attachments TEXT
    )`,
    `CREATE VIRTUAL TABLE fts USING fts5(
      subject, "from", "to", cc, bcc, body, attachments,
      content = 'fts_docs',
      content_rowid = 'rowid',
      tokenize = 'unicode61 remove_diacritics 2'
    )`,
    `INSERT INTO meta (key, value) VALUES
      ('change_counter', 0),
      ('epoch', 1),
      ('oldest_change', 1),
      ('next_email_id', 1),
      ('next_thread_id', 1),
      ('used_bytes', 0),
      ('bayes_spam_docs', 0),
      ('bayes_ham_docs', 0),
      ('trash_retention_days', 30),
      ('junk_retention_days', 30),
      ${V1_STATE_TYPES.map((type) => `('state_${type}', 0)`).join(",\n      ")}`,
  ],
  version: 1,
};

const v2: Migration = {
  statements: [
    `INSERT OR IGNORE INTO meta (key, value) VALUES
      ('quota_soft', 5368709120),
      ('quota_hard', 5905580032),
      ('sending_suspended', 0)`,
    `CREATE TABLE sieve_scripts (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL UNIQUE,
      blobHash TEXT,
      scriptText TEXT NOT NULL,
      astJson TEXT NOT NULL,
      isActive INTEGER NOT NULL DEFAULT 0,
      createdChange INTEGER NOT NULL,
      updatedChange INTEGER NOT NULL
    )`,
    `CREATE UNIQUE INDEX sieve_one_active ON sieve_scripts (isActive) WHERE isActive = 1`,
    `CREATE TABLE vacation (
      id TEXT PRIMARY KEY CHECK (id = 'singleton'),
      isEnabled INTEGER NOT NULL DEFAULT 0,
      fromDate TEXT,
      toDate TEXT,
      subject TEXT,
      textBody TEXT,
      htmlBody TEXT,
      updatedChange INTEGER NOT NULL
    ) WITHOUT ROWID`,
    `CREATE TABLE vacation_replied (
      address TEXT PRIMARY KEY,
      repliedAt INTEGER NOT NULL
    ) WITHOUT ROWID`,
    `CREATE TABLE submission_blobs (
      hash TEXT PRIMARY KEY,
      size INTEGER NOT NULL,
      refcount INTEGER NOT NULL,
      deleteAfter INTEGER
    ) WITHOUT ROWID`,
    `CREATE TABLE sieve_blobs (
      hash TEXT PRIMARY KEY,
      size INTEGER NOT NULL,
      refcount INTEGER NOT NULL,
      deleteAfter INTEGER
    ) WITHOUT ROWID`,
    `CREATE TABLE submissions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      emailId INTEGER NOT NULL,
      identityId INTEGER NOT NULL,
      threadId INTEGER NOT NULL,
      envelopeJson TEXT NOT NULL,
      recipientsJson TEXT NOT NULL,
      reservationDay TEXT,
      reservationReleased INTEGER NOT NULL DEFAULT 0,
      sendAt INTEGER NOT NULL,
      undoStatus TEXT NOT NULL,
      deliveryStatusJson TEXT NOT NULL,
      providerIdsJson TEXT NOT NULL,
      mimeHash TEXT NOT NULL,
      started INTEGER NOT NULL DEFAULT 0,
      finalized INTEGER NOT NULL DEFAULT 0,
      onSuccessUpdateEmailJson TEXT,
      onSuccessDestroyEmail INTEGER NOT NULL DEFAULT 0,
      onSuccessApplied INTEGER NOT NULL DEFAULT 0,
      createdChange INTEGER NOT NULL,
      updatedChange INTEGER NOT NULL
    )`,
    `CREATE UNIQUE INDEX submissions_email ON submissions (emailId)`,
    `CREATE INDEX submissions_send_at ON submissions (sendAt, undoStatus)`,
    `CREATE TABLE send_log (
      recipient TEXT NOT NULL,
      at INTEGER NOT NULL,
      submissionId INTEGER
    )`,
    `CREATE INDEX send_log_at ON send_log (at)`,
    `CREATE INDEX send_log_submission ON send_log (submissionId)`,
    `CREATE TABLE suppressed_recipients (
      address TEXT PRIMARY KEY,
      reason TEXT NOT NULL,
      until INTEGER
    ) WITHOUT ROWID`,
    `CREATE TABLE outbound_risk (
      bucket INTEGER PRIMARY KEY,
      points INTEGER NOT NULL
    ) WITHOUT ROWID`,
    `CREATE TABLE shares (
      id TEXT PRIMARY KEY,
      blobHash TEXT NOT NULL,
      token TEXT NOT NULL UNIQUE,
      name TEXT NOT NULL,
      type TEXT NOT NULL,
      size INTEGER NOT NULL,
      expiresAt INTEGER NOT NULL,
      maxDownloads INTEGER,
      downloadCount INTEGER NOT NULL DEFAULT 0,
      createdAt INTEGER NOT NULL,
      createdChange INTEGER NOT NULL,
      updatedChange INTEGER NOT NULL
    ) WITHOUT ROWID`,
    `CREATE INDEX shares_expires ON shares (expiresAt)`,
    `CREATE TABLE contacts (
      address TEXT PRIMARY KEY,
      firstSeen INTEGER NOT NULL
    ) WITHOUT ROWID`,
  ],
  version: 2,
};

// v3: resubmission after cancel or total failure, and the current shape of contacts.
const v3: Migration = {
  statements: [
    // A Submission whose every recipient failed permanently is `failed`; it no longer blocks
    // a new Submission of the same Email, and neither does a canceled one.
    `ALTER TABLE submissions ADD COLUMN failed INTEGER NOT NULL DEFAULT 0`,
    `UPDATE submissions SET failed = 1
     WHERE finalized = 1 AND undoStatus <> 'canceled' AND providerIdsJson = '{}'`,
    `DROP INDEX submissions_email`,
    `CREATE UNIQUE INDEX submissions_email_active ON submissions (emailId)
     WHERE undoStatus <> 'canceled' AND failed = 0`,
    `CREATE INDEX submissions_email_id ON submissions (emailId)`,
    // contacts becomes (address, domain, lastSeen, source); firstSeen stays for the
    // first-time-recipients risk signal.
    `CREATE TABLE contacts_v3 (
      address TEXT PRIMARY KEY,
      domain TEXT NOT NULL,
      lastSeen INTEGER NOT NULL,
      source TEXT NOT NULL CHECK (source IN ('sent', 'replied')),
      firstSeen INTEGER NOT NULL
    ) WITHOUT ROWID`,
    `INSERT INTO contacts_v3 (address, domain, lastSeen, source, firstSeen)
     SELECT address, lower(substr(address, instr(address, '@') + 1)), firstSeen, 'sent', firstSeen
     FROM contacts`,
    `DROP TABLE contacts`,
    `ALTER TABLE contacts_v3 RENAME TO contacts`,
    `CREATE INDEX contacts_domain ON contacts (domain)`,
    `CREATE INDEX contacts_first_seen ON contacts (firstSeen)`,
  ],
  version: 3,
};

// v4: blob GC indexes for the Submission and Sieve roots, and the Quota bookkeeping keys.
const v4: Migration = {
  statements: [
    // The unified blob GC selects due rows from all three root tables, as v1 indexes `blobs`.
    `CREATE INDEX submission_blobs_delete_after ON submission_blobs (deleteAfter)
     WHERE deleteAfter IS NOT NULL`,
    `CREATE INDEX sieve_blobs_delete_after ON sieve_blobs (deleteAfter)
     WHERE deleteAfter IS NOT NULL`,
    // The change id of the last quota limit change, and the SQLite size last recorded as a Quota
    // Change. The v2 quota_soft and quota_hard rows stay but are not read: settings_json is the source.
    `INSERT OR IGNORE INTO meta (key, value) VALUES
      ('quota_limits_change', 0),
      ('quota_database_size', 0)`,
    // The messages Quota no longer exists; its history would name an object Quota/get cannot find.
    `DELETE FROM changes WHERE type = 'Quota' AND objectId = 'messages'`,
  ],
  version: 4,
};

const REKEY_BATCH = 500;

/** The types whose /query sort or match changed in v5; their earlier query states are refused. */
const V5_QUERY_TYPES = ["Email", "Mailbox", "SieveScript", "Quota"] as const;

// v5: the stored sort keys become exact i;unicode-casemap (RFC 5051) keys: titlecase, else
// uppercase, then NFKD, untrimmed, and the threading key folds the same way. Every Email's keys are
// recomputed in id order. Thread ids and memberships stay: only later placements use the new key.
// Query results may move without a Change, so in a store that has issued states the affected types
// get a new state at a fresh change id, which also becomes their query floor: an earlier
// sinceQueryState answers cannotCalculateChanges, while /changes from it stays valid.
const v5: Migration = {
  rewrite: (db) => {
    let after = 0;
    for (;;) {
      const rows = db.exec<{
        id: number;
        subject: string | null;
        fromJson: string;
        toJson: string;
      }>(
        "SELECT id, subject, fromJson, toJson FROM emails WHERE id > ? ORDER BY id LIMIT ?",
        after,
        REKEY_BATCH
      );
      for (const row of rows) {
        db.run(
          `UPDATE emails SET subjectSortKey = ?, fromSortKey = ?, toSortKey = ?,
             normalizedSubject = ? WHERE id = ?`,
          sortKey(row.subject ?? ""),
          addressSortKey(JSON.parse(row.fromJson) as MailAddress[]),
          addressSortKey(JSON.parse(row.toJson) as MailAddress[]),
          normalizeSubject(row.subject ?? ""),
          row.id
        );
        after = row.id;
      }
      if (rows.length < REKEY_BATCH) {
        break;
      }
    }
    const [counter] = db.exec<{ value: number }>(
      "SELECT value FROM meta WHERE key = 'change_counter'"
    );
    const issued = Number(counter?.value ?? 0);
    if (issued === 0) {
      return;
    }
    const floor = issued + 1;
    db.run("UPDATE meta SET value = ? WHERE key = 'change_counter'", floor);
    for (const type of V5_QUERY_TYPES) {
      db.run("UPDATE meta SET value = ? WHERE key = ?", floor, `state_${type}`);
      db.run(
        "INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value",
        `query_floor_${type}`,
        floor
      );
    }
  },
  statements: [],
  version: 5,
};

// v6: vacation replies are deduplicated per sender and handle (RFC 5230 §4.2), so a script with a
// new reason or another explicit :handle replies again within the window. The store writes every
// handle with a ":" prefix, so a row kept from v1 is the only one with the bare handle "", which no
// handle matches; the vacation prune job removes it.
const v6: Migration = {
  statements: [
    `CREATE TABLE vacation_replied_v6 (
      address TEXT NOT NULL,
      handle TEXT NOT NULL DEFAULT '',
      repliedAt INTEGER NOT NULL,
      PRIMARY KEY (address, handle)
    ) WITHOUT ROWID`,
    `INSERT INTO vacation_replied_v6 (address, handle, repliedAt)
     SELECT address, '', repliedAt FROM vacation_replied`,
    `DROP TABLE vacation_replied`,
    `ALTER TABLE vacation_replied_v6 RENAME TO vacation_replied`,
    `CREATE INDEX vacation_replied_at ON vacation_replied (repliedAt)`,
  ],
  version: 6,
};

// v7: onSuccessUpdateEmail and onSuccessDestroyEmail of a create apply when the Submission is
// created (RFC 8621 §7.5). `revertJson` keeps what undo needs to take them back: the patched
// properties before and after the update, or the destroyed draft of an undoable send. Rows from
// before v7 keep `onSuccessApplied = 0` and their deferred patch, which still applies at finalize.
// The column is added only when missing, so a store whose marker was moved back migrates again.
const v7: Migration = {
  rewrite: (db) => {
    const [table] = db.exec<{ sql: string }>(
      "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'submissions'"
    );
    if (!table?.sql.includes("revertJson")) {
      db.run("ALTER TABLE submissions ADD COLUMN revertJson TEXT");
    }
  },
  statements: [],
  version: 7,
};

// Deliberately a frozen copy of the unread rule (invariants.ts, tx.ts): a released migration must not
// change when the live code does.
const UNREAD =
  "NOT EXISTS (SELECT 1 FROM keywords k WHERE k.emailId = m.emailId AND k.keyword IN ('$seen', '$draft'))";

/** The Archive role Mailbox: the one with the role, else a top-level Archive given it, else a new one. */
const archiveFor = (
  db: Db,
  changeId: number,
  record: (id: number, op: "created" | "updated") => void
): number => {
  const [role] = db.exec<{ id: number }>(
    "SELECT id FROM mailboxes WHERE role = 'archive'"
  );
  if (role) {
    return role.id;
  }
  const [named] = db.exec<{ id: number }>(
    "SELECT id FROM mailboxes WHERE parentId IS NULL AND name = 'Archive'"
  );
  if (named) {
    db.run("UPDATE mailboxes SET role = 'archive' WHERE id = ?", named.id);
    record(named.id, "updated");
    return named.id;
  }
  const [created] = db.exec<{ id: number }>(
    `INSERT INTO mailboxes (name, role, sortOrder, isSubscribed, uidValidity, uidNext, createdChange, updatedChange)
     VALUES ('Archive', 'archive', 6, 1, ?, 1, ?, ?) RETURNING id`,
    changeId,
    changeId,
    changeId
  );
  if (!created) {
    throw new Panic({ message: "v8: inserting Archive returned no id" });
  }
  record(created.id, "created");
  return created.id;
};

/** A Mailbox list without `all`, or Archive alone when `all` was all it held. */
const withoutAll = (ids: string[], all: string, archive: string): string[] => {
  const kept = ids.filter((id) => id !== all);
  return kept.length > 0 || ids.length === 0 ? kept : [archive];
};

/**
 * Maps the `all` id out of the Mailbox lists a pending send's undo would put back, and out of the
 * drafts queued `restore draft` jobs would store again.
 */
const rewriteReverts = (db: Db, all: number, archive: number): void => {
  const rows = db.exec<{ id: number; revertJson: string }>(
    "SELECT id, revertJson FROM submissions WHERE revertJson IS NOT NULL"
  );
  for (const row of rows) {
    const revert = JSON.parse(row.revertJson) as {
      before?: { mailboxIds?: string[] };
      after?: { mailboxIds?: string[] };
      destroyed?: { mailboxIds: string[] };
    };
    for (const lists of [revert.before, revert.after, revert.destroyed]) {
      if (lists?.mailboxIds) {
        lists.mailboxIds = withoutAll(
          lists.mailboxIds,
          String(all),
          String(archive)
        );
      }
    }
    db.run(
      "UPDATE submissions SET revertJson = ? WHERE id = ?",
      JSON.stringify(revert),
      row.id
    );
  }
  const jobs = db.exec<{ id: number; payloadJson: string }>(
    "SELECT id, payloadJson FROM jobs WHERE kind = 'restore draft'"
  );
  for (const job of jobs) {
    const payload = JSON.parse(job.payloadJson) as {
      draft?: { mailboxIds?: string[] };
    };
    if (payload.draft?.mailboxIds) {
      payload.draft.mailboxIds = withoutAll(
        payload.draft.mailboxIds,
        String(all),
        String(archive)
      );
      db.run(
        "UPDATE jobs SET payloadJson = ? WHERE id = ?",
        JSON.stringify(payload),
        job.id
      );
    }
  }
};

/** Archive's counters as one comparable string. */
const countsOf = (db: Db, mailboxId: number): string =>
  db.exec<{ counts: string }>(
    `SELECT totalEmails || '/' || unreadEmails || '/' || totalThreads || '/' || unreadThreads AS counts
     FROM mailboxes WHERE id = ?`,
    mailboxId
  )[0]?.counts ?? "";

/** Gives each Email whose only Membership is `all` an Archive Membership with a fresh uid, in id order. */
const moveAllOnlyToArchive = (
  db: Db,
  all: number,
  archive: number,
  changeId: number
): void => {
  const [mailbox] = db.exec<{ uidNext: number }>(
    "SELECT uidNext FROM mailboxes WHERE id = ?",
    archive
  );
  const { changes: moved } = db.run(
    `INSERT INTO memberships (emailId, mailboxId, uid, deleted, addedChange)
     SELECT m.emailId, ?, ? + row_number() OVER (ORDER BY m.emailId) - 1, 0, ?
     FROM memberships m
     WHERE m.mailboxId = ?
       AND NOT EXISTS (SELECT 1 FROM memberships o WHERE o.emailId = m.emailId AND o.mailboxId <> ?)`,
    archive,
    mailbox?.uidNext ?? 1,
    changeId,
    all,
    all
  );
  db.run(
    "UPDATE mailboxes SET uidNext = uidNext + ? WHERE id = ?",
    moved,
    archive
  );
};

/** Removes every `all` Membership with a Tombstone and an Email Change; returns how many there were. */
const removeAllMemberships = (
  db: Db,
  all: number,
  changeId: number,
  now: number
): number => {
  db.run(
    `INSERT INTO tombstones (mailboxId, uid, emailId, changeId)
     SELECT mailboxId, uid, emailId, ? FROM memberships WHERE mailboxId = ?`,
    changeId,
    all
  );
  const { changes: updated } = db.run(
    `INSERT INTO changes (changeId, type, objectId, op, at)
     SELECT ?, 'Email', CAST(emailId AS TEXT), 'updated', ? FROM memberships WHERE mailboxId = ?`,
    changeId,
    now,
    all
  );
  db.run(
    `UPDATE emails SET updatedChange = ?
     WHERE id IN (SELECT emailId FROM memberships WHERE mailboxId = ?)`,
    changeId,
    all
  );
  db.run("DELETE FROM memberships WHERE mailboxId = ?", all);
  return updated;
};

/** Recounts a Mailbox's counters from its Memberships and Keywords. */
const recount = (db: Db, mailboxId: number): void => {
  db.run(
    `UPDATE mailboxes SET
       totalEmails = (SELECT count(*) FROM memberships m WHERE m.mailboxId = mailboxes.id),
       unreadEmails = (SELECT count(*) FROM memberships m WHERE m.mailboxId = mailboxes.id AND ${UNREAD}),
       totalThreads = (SELECT count(DISTINCT e.threadId) FROM memberships m JOIN emails e ON e.id = m.emailId
                       WHERE m.mailboxId = mailboxes.id),
       unreadThreads = (SELECT count(DISTINCT e.threadId) FROM memberships m JOIN emails e ON e.id = m.emailId
                        WHERE m.mailboxId = mailboxes.id AND ${UNREAD})
     WHERE id = ?`,
    mailboxId
  );
};

/** Writes the Mailbox Changes, touches the kept Mailboxes and moves the counter and type states. */
const commitV8 = (
  db: Db,
  changeId: number,
  now: number,
  mailboxChanges: readonly [number, string][],
  types: readonly string[]
): void => {
  for (const [id, op] of mailboxChanges) {
    db.run(
      "INSERT INTO changes (changeId, type, objectId, op, at) VALUES (?, 'Mailbox', ?, ?, ?)",
      changeId,
      String(id),
      op,
      now
    );
    db.run("UPDATE mailboxes SET updatedChange = ? WHERE id = ?", changeId, id);
  }
  for (const key of ["change_counter", ...types.map((t) => `state_${t}`)]) {
    db.run("UPDATE meta SET value = ? WHERE key = ?", changeId, key);
  }
};

// v8: the All Mail Mailbox (role `all`) is dropped (ADR 0011). In one change, as normal operations
// write it: an Email whose only Membership is `all` gains an Archive Membership with a fresh uid;
// every `all` Membership is removed with a Tombstone; every Email that had one gets an updated
// Change and the `all` Mailbox a destroyed one; Archive's counters are recounted. Clients holding
// earlier states see the Email updates and the destroy through /changes and queryChanges. The work
// is set-based SQL in the migration's one transaction, as v5 rewrote every Email in one; a store
// without an `all` Mailbox (new, or already migrated) is left alone.
const dropAllMailbox = (db: Db, now: number): void => {
  const [all] = db.exec<{ id: number }>(
    "SELECT id FROM mailboxes WHERE role = 'all'"
  );
  if (!all) {
    return;
  }
  const [counter] = db.exec<{ value: number }>(
    "SELECT value FROM meta WHERE key = 'change_counter'"
  );
  const changeId = Number(counter?.value ?? 0) + 1;
  const mailboxChanges: [number, string][] = [];
  const archive = archiveFor(db, changeId, (id, op) =>
    mailboxChanges.push([id, op])
  );
  const before = countsOf(db, archive);
  moveAllOnlyToArchive(db, all.id, archive, changeId);
  const updated = removeAllMemberships(db, all.id, changeId, now);
  db.run("DELETE FROM mailboxes WHERE id = ?", all.id);
  recount(db, archive);
  if (mailboxChanges.length === 0 && countsOf(db, archive) !== before) {
    mailboxChanges.push([archive, "updated"]);
  }
  mailboxChanges.push([all.id, "destroyed"]);
  rewriteReverts(db, all.id, archive);
  commitV8(
    db,
    changeId,
    now,
    mailboxChanges,
    updated > 0 ? ["Mailbox", "Email"] : ["Mailbox"]
  );
};

const v8: Migration = {
  rewrite: (db) => dropAllMailbox(db, Date.now()),
  statements: [],
  version: 8,
};

// v9: `isSubscribed` per User (RFC 8621 §2). The Personal Account owner's stays in the Mailbox row;
// every other User's is a row here, a missing row reading as the default (`listMailboxes`). Nothing is
// copied: on a Shared Account the column's old values belong to no one User, so every User starts at
// the default.
// IF NOT EXISTS, so a store whose marker was moved back migrates again.
const v9: Migration = {
  statements: [
    `CREATE TABLE IF NOT EXISTS mailbox_subscriptions (
      userId TEXT NOT NULL,
      mailboxId INTEGER NOT NULL,
      isSubscribed INTEGER NOT NULL,
      updatedAt INTEGER NOT NULL,
      PRIMARY KEY (userId, mailboxId)
    ) WITHOUT ROWID`,
    `CREATE INDEX IF NOT EXISTS mailbox_subscriptions_mailbox ON mailbox_subscriptions (mailboxId)`,
  ],
  version: 9,
};

// v10: Mailbox states per User (ADR 0015,
// docs/adr/0015-per-user-mailbox-state-and-buffered-limits.md). A Change only one Subscriber sees
// names them in `changes.subscriber` ('' for the owner's value on the Mailbox row); every earlier
// row is seen by every User and keeps null. `mailbox_states` keeps each Subscriber's last such
// change id past pruning. The column is added only when missing, so a store whose marker was moved
// back migrates again.
const v10: Migration = {
  rewrite: (db) => {
    const [table] = db.exec<{ sql: string }>(
      "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'changes'"
    );
    if (!table?.sql.includes("subscriber")) {
      db.run("ALTER TABLE changes ADD COLUMN subscriber TEXT");
    }
  },
  statements: [
    `CREATE TABLE IF NOT EXISTS mailbox_states (
      subscriber TEXT PRIMARY KEY,
      changeId INTEGER NOT NULL
    ) WITHOUT ROWID`,
  ],
  version: 10,
};

// v11: the server-side pull import. One row per Import; the password is sealed by the Worker under
// the backup key and cleared when the Import ends or its credential expires. `errorJson` is the
// last error; `progressJson` the folders in import order; `skippedJson` the first 100 messages not
// imported.
const v11: Migration = {
  statements: [
    `CREATE TABLE IF NOT EXISTS imports (
      id TEXT PRIMARY KEY,
      host TEXT NOT NULL,
      port INTEGER NOT NULL,
      username TEXT NOT NULL,
      encryptedPassword TEXT,
      credentialExpiresAt INTEGER,
      folderMapJson TEXT,
      status TEXT NOT NULL,
      progressJson TEXT NOT NULL,
      skippedJson TEXT NOT NULL DEFAULT '[]',
      errorJson TEXT,
      failures INTEGER NOT NULL DEFAULT 0,
      createdAt INTEGER NOT NULL,
      updatedAt INTEGER NOT NULL,
      completedAt INTEGER,
      createdChange INTEGER NOT NULL,
      updatedChange INTEGER NOT NULL
    ) WITHOUT ROWID`,
  ],
  version: 11,
};

// v12: jobs looked up by kind (each accepted recipient's `record outbound` job, a Submission's
// `send` job on cancel, the periodic jobs) search an index instead of scanning every job. The id,
// as the rowid, ends every index entry, so `kind = ? ORDER BY id` and `kind = ? AND id < ?` need
// no second column. IF NOT EXISTS, so a store whose marker was moved back migrates again.
const v12: Migration = {
  statements: [`CREATE INDEX IF NOT EXISTS jobs_kind ON jobs (kind)`],
  version: 12,
};

// v13: IMAP foundations (ADR 0020, docs/adr/0020-imap-object-ids-threadid-and-tombstone-retention.md).
// `emails.firstThreadId` keeps the Thread an Email was in before a merge first moved it, so its
// THREADID never changes; null while it is still there. `tombstone_floor` is the lowest change id
// from which every Membership removal still has its Tombstone; until now `oldest_change` bounded
// them both. Both are added only when missing, so a store whose marker was moved back migrates again.
const v13: Migration = {
  rewrite: (db) => {
    const [table] = db.exec<{ sql: string }>(
      "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'emails'"
    );
    if (!table?.sql.includes("firstThreadId")) {
      db.run("ALTER TABLE emails ADD COLUMN firstThreadId INTEGER");
    }
    db.run(
      `INSERT OR IGNORE INTO meta (key, value)
       SELECT 'tombstone_floor', value FROM meta WHERE key = 'oldest_change'`
    );
  },
  statements: [],
  version: 13,
};

// v14: send later (ADR 0022, docs/adr/0022-held-submissions-reserve-at-release.md). A Submission
// records which protocol made it (`origin`) and when (`createdAt`, for the Arrival-Date an SMTP DSN
// must carry, RFC 4865 §5.1.2); an SMTP one has no Email, so `emailId` and `threadId` become
// nullable, which SQLite allows only by rebuilding the table. `held` marks a FUTURERELEASE hold,
// `reserved = 0` a Submission whose budgets and Directory reservation wait for its release, and
// `createdBy` the User who made it (null for a Personal Account's owner). Rows from before keep their
// ids, and the AUTOINCREMENT mark is carried over, so no id is given twice; their `createdAt` is
// their `sendAt`, the nearest known time. Rebuilt only when `origin` is missing, so a store whose
// marker was moved back migrates again.
const v14: Migration = {
  rewrite: (db) => {
    const [table] = db.exec<{ sql: string }>(
      "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'submissions'"
    );
    if (table?.sql.includes("origin")) {
      return;
    }
    const [mark] = db.exec<{ seq: number }>(
      "SELECT seq FROM sqlite_sequence WHERE name = 'submissions'"
    );
    const kept =
      "id, emailId, identityId, threadId, envelopeJson, recipientsJson, reservationDay, reservationReleased, sendAt, undoStatus, deliveryStatusJson, providerIdsJson, mimeHash, started, finalized, onSuccessUpdateEmailJson, onSuccessDestroyEmail, onSuccessApplied, createdChange, updatedChange, failed, revertJson";
    for (const statement of [
      `CREATE TABLE submissions_v14 (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        emailId INTEGER,
        identityId INTEGER NOT NULL,
        threadId INTEGER,
        envelopeJson TEXT NOT NULL,
        recipientsJson TEXT NOT NULL,
        reservationDay TEXT,
        reservationReleased INTEGER NOT NULL DEFAULT 0,
        sendAt INTEGER NOT NULL,
        undoStatus TEXT NOT NULL,
        deliveryStatusJson TEXT NOT NULL,
        providerIdsJson TEXT NOT NULL,
        mimeHash TEXT NOT NULL,
        started INTEGER NOT NULL DEFAULT 0,
        finalized INTEGER NOT NULL DEFAULT 0,
        onSuccessUpdateEmailJson TEXT,
        onSuccessDestroyEmail INTEGER NOT NULL DEFAULT 0,
        onSuccessApplied INTEGER NOT NULL DEFAULT 0,
        createdChange INTEGER NOT NULL,
        updatedChange INTEGER NOT NULL,
        failed INTEGER NOT NULL DEFAULT 0,
        revertJson TEXT,
        origin TEXT NOT NULL DEFAULT 'jmap' CHECK (origin IN ('jmap', 'smtp')),
        createdAt INTEGER NOT NULL,
        held INTEGER NOT NULL DEFAULT 0,
        reserved INTEGER NOT NULL DEFAULT 1,
        createdBy TEXT,
        CHECK ((emailId IS NULL) = (origin = 'smtp') AND (threadId IS NULL) = (origin = 'smtp'))
      )`,
      `INSERT INTO submissions_v14 (${kept}, createdAt) SELECT ${kept}, sendAt FROM submissions`,
      "DROP TABLE submissions",
      "ALTER TABLE submissions_v14 RENAME TO submissions",
      `CREATE UNIQUE INDEX submissions_email_active ON submissions (emailId)
       WHERE undoStatus <> 'canceled' AND failed = 0 AND emailId IS NOT NULL`,
      "CREATE INDEX submissions_email_id ON submissions (emailId)",
      "CREATE INDEX submissions_send_at ON submissions (sendAt, undoStatus)",
      // The held cap and a revoked Grant's cancel read only the held Submissions still pending.
      `CREATE INDEX submissions_held ON submissions (createdBy)
       WHERE held = 1 AND undoStatus = 'pending'`,
      "DELETE FROM sqlite_sequence WHERE name IN ('submissions', 'submissions_v14')",
    ]) {
      db.run(statement);
    }
    db.run(
      `INSERT INTO sqlite_sequence (name, seq)
       SELECT 'submissions', max(?, coalesce((SELECT max(id) FROM submissions), 0))`,
      mark?.seq ?? 0
    );
  },
  statements: [],
  version: 14,
};

// v15: MDN/send (ADR 0023, docs/adr/0023-mdns-are-a-client-request-the-store-limits.md). One row
// per Email an MDN went out for, so a second is refused even after a client clears `$mdnsent`, and
// by time, for the hourly cap and the 30-day prune. IF NOT EXISTS, so a store whose marker was moved
// back migrates again.
const v15: Migration = {
  statements: [
    `CREATE TABLE IF NOT EXISTS mdn_sent (
      emailId INTEGER PRIMARY KEY,
      at INTEGER NOT NULL
    )`,
    "CREATE INDEX IF NOT EXISTS mdn_sent_at ON mdn_sent (at)",
  ],
  version: 15,
};

// v16: `$seen` per User (ADR 0024, docs/adr/0024-per-user-seen-overlay.md). A
// User's own `$seen` of an Email is a `user_seen` row, 0 or 1, under their viewer id
// (`seen_viewers`); without one they see the shared Keyword. Revoking or creating a Grant retires the
// viewer id, and a job deletes its rows. `seen_counts` keeps each viewer id's difference from the
// Mailbox row's unread counters, and `highestChange`, the last own change in the Mailbox that passed
// its Email's `updatedChange` (their HIGHESTMODSEQ, RFC 7162 §3.1). `email_states` is the Email
// state's `mailbox_states`, plus the User's floor: their states below it are not answered. Nothing is
// copied: today's shared values are every User's default. IF NOT EXISTS, so a store whose marker
// was moved back migrates again.
const v16: Migration = {
  statements: [
    `CREATE TABLE IF NOT EXISTS seen_viewers (
      viewerId INTEGER PRIMARY KEY AUTOINCREMENT,
      userId TEXT NOT NULL,
      retired INTEGER NOT NULL DEFAULT 0
    )`,
    `CREATE UNIQUE INDEX IF NOT EXISTS seen_viewers_current ON seen_viewers (userId) WHERE retired = 0`,
    `CREATE TABLE IF NOT EXISTS user_seen (
      emailId INTEGER NOT NULL,
      viewerId INTEGER NOT NULL,
      seen INTEGER NOT NULL,
      changeId INTEGER NOT NULL,
      PRIMARY KEY (emailId, viewerId)
    ) WITHOUT ROWID`,
    `CREATE INDEX IF NOT EXISTS user_seen_viewer ON user_seen (viewerId, emailId)`,
    `CREATE TABLE IF NOT EXISTS seen_counts (
      viewerId INTEGER NOT NULL,
      mailboxId INTEGER NOT NULL,
      unreadEmails INTEGER NOT NULL DEFAULT 0,
      unreadThreads INTEGER NOT NULL DEFAULT 0,
      highestChange INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (viewerId, mailboxId)
    ) WITHOUT ROWID`,
    `CREATE TABLE IF NOT EXISTS email_states (
      subscriber TEXT PRIMARY KEY,
      changeId INTEGER NOT NULL,
      floorChange INTEGER NOT NULL DEFAULT 0
    ) WITHOUT ROWID`,
  ],
  version: 16,
};

// v17: Contacts (ADR 0025, docs/adr/0025-contacts-live-in-the-account-store.md). Address books
// and Contact cards, a card's books (`card_books`), its lowercased email addresses (`card_emails`)
// and a record of each card that left a book (`card_removals`, as Tombstones are for Mailboxes).
// `cards.cardJson` is the whole Card but `id` and `addressBookIds`; the other columns are derived
// from it on every write; `meta.card_bytes` and `card_count` keep the totals the limits check, and
// `card_removal_floor` is the removal records' Tombstone floor (ADR 0020). `href` is a CardDAV
// resource name, unset until that layer exists. No foreign keys: a Move copies tables in name
// order. The new states start at the counter, so no client holds a state from before them, and the
// default book is made without a Change. Only a store with Mailboxes gets it here: a Restore
// replays its dump into an empty store first, and `initialize` makes it for a new Account. IF NOT
// EXISTS and OR IGNORE, so a store whose marker was moved back migrates again.
const v17: Migration = {
  statements: [
    `CREATE TABLE IF NOT EXISTS address_books (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      description TEXT,
      sortOrder INTEGER NOT NULL DEFAULT 0,
      isDefault INTEGER NOT NULL DEFAULT 0,
      isSubscribed INTEGER NOT NULL DEFAULT 1,
      createdChange INTEGER NOT NULL,
      updatedChange INTEGER NOT NULL
    )`,
    `CREATE UNIQUE INDEX IF NOT EXISTS address_books_default ON address_books (isDefault)
     WHERE isDefault = 1`,
    `CREATE TABLE IF NOT EXISTS cards (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      uid TEXT NOT NULL UNIQUE,
      href TEXT,
      kind TEXT NOT NULL,
      created INTEGER NOT NULL,
      updated INTEGER NOT NULL,
      givenKey TEXT,
      surnameKey TEXT,
      surname2Key TEXT,
      searchText TEXT NOT NULL,
      cardJson TEXT NOT NULL,
      size INTEGER NOT NULL,
      createdChange INTEGER NOT NULL,
      updatedChange INTEGER NOT NULL
    )`,
    "CREATE INDEX IF NOT EXISTS cards_created ON cards (created)",
    "CREATE INDEX IF NOT EXISTS cards_updated ON cards (updated)",
    `CREATE TABLE IF NOT EXISTS card_books (
      bookId INTEGER NOT NULL,
      cardId INTEGER NOT NULL,
      PRIMARY KEY (bookId, cardId)
    ) WITHOUT ROWID`,
    "CREATE INDEX IF NOT EXISTS card_books_card ON card_books (cardId, bookId)",
    `CREATE TABLE IF NOT EXISTS card_emails (
      address TEXT NOT NULL,
      cardId INTEGER NOT NULL,
      PRIMARY KEY (address, cardId)
    ) WITHOUT ROWID`,
    "CREATE INDEX IF NOT EXISTS card_emails_card ON card_emails (cardId)",
    `CREATE TABLE IF NOT EXISTS card_removals (
      bookId INTEGER NOT NULL,
      cardId INTEGER NOT NULL,
      changeId INTEGER NOT NULL
    )`,
    "CREATE INDEX IF NOT EXISTS card_removals_book ON card_removals (bookId, changeId)",
    "CREATE INDEX IF NOT EXISTS card_removals_change ON card_removals (changeId)",
    `INSERT OR IGNORE INTO meta (key, value)
     SELECT 'state_' || t.type, m.value FROM meta m,
       (SELECT 'AddressBook' AS type UNION ALL SELECT 'ContactCard') t
     WHERE m.key = 'change_counter'`,
    `INSERT OR IGNORE INTO meta (key, value)
     VALUES ('card_bytes', 0), ('card_count', 0), ('card_removal_floor', 1)`,
    `INSERT INTO address_books (name, isDefault, createdChange, updatedChange)
     SELECT 'Contacts', 1, value, value FROM meta WHERE key = 'change_counter'
       AND EXISTS (SELECT 1 FROM mailboxes) AND NOT EXISTS (SELECT 1 FROM address_books)`,
  ],
  version: 17,
};

/** The version that made the contacts tables. */
export const CONTACTS_SCHEMA_VERSION = v17.version;

// v18: Sieve duplicate and enotify (ADR 0026,
// docs/adr/0026-sieve-duplicate-enotify-and-vacation-seconds.md). `sieve_duplicates` keeps a hash
// of each duplicate test's handle and id, never the id itself, until it expires; `sieve_notified`
// one row per notification queued, for the hourly cap. The vacation prune job removes what has
// passed from both. IF NOT EXISTS, so a store whose marker was moved back migrates again.
const v18: Migration = {
  statements: [
    `CREATE TABLE IF NOT EXISTS sieve_duplicates (
      idHash TEXT PRIMARY KEY,
      expiresAt INTEGER NOT NULL
    ) WITHOUT ROWID`,
    "CREATE INDEX IF NOT EXISTS sieve_duplicates_expires ON sieve_duplicates (expiresAt)",
    "CREATE TABLE IF NOT EXISTS sieve_notified (id INTEGER PRIMARY KEY, at INTEGER NOT NULL)",
    "CREATE INDEX IF NOT EXISTS sieve_notified_at ON sieve_notified (at)",
  ],
  version: 18,
};

// v19: a card's `mediaBytes`, the UTF-8 octets of its `data:` Media URIs whose key is at most 200
// characters, the ones a `k` blobId names (ADR 0025, `CardColumns.mediaBytes`). ContactCard/get
// budgets the photos it inlines from it without reading a card's JSON. The column is added only
// when missing, so a store whose marker was moved back migrates again.
const v19: Migration = {
  rewrite: (db) => {
    const [table] = db.exec<{ sql: string }>(
      "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'cards'"
    );
    if (!table?.sql.includes("mediaBytes")) {
      db.run(
        "ALTER TABLE cards ADD COLUMN mediaBytes INTEGER NOT NULL DEFAULT 0"
      );
    }
    db.run(`UPDATE cards SET mediaBytes = (
       SELECT coalesce(sum(length(CAST(m.value ->> 'uri' AS BLOB))), 0)
       FROM json_each(cards.cardJson, '$.media') m
       WHERE m.type = 'object' AND length(m.key) <= 200
         AND m.value ->> 'uri' LIKE 'data:%')
     WHERE json_type(cardJson, '$.media') = 'object'`);
  },
  statements: [],
  version: 19,
};

// v20: Calendars (ADR 0027, docs/adr/0027-calendars-store-jscalendar-and-expand-on-read.md).
// Calendars, their events (`calendar_events`, one Calendar each), a record of each event that left
// a Calendar (`calendar_event_removals`, as `card_removals` are for books) and each User's default
// Participant identity (`participant_defaults`, '' for the owner). `eventJson` is the whole
// JSCalendar Event but JMAP's own properties; the other columns are derived from it on every write:
// the UTC envelope a query prefilters on (`spanEnd` null when the rule has no end), the start a
// query sorts on, read as UTC when floating, and the folded search text. `meta.calendar_event_count`
// and `calendar_event_bytes` keep the totals the limits check, and `calendar_event_removal_floor` is
// the removal records' floor. `href` is a CalDAV resource name, unset until that layer exists. No
// foreign keys: a Move copies tables in name order. The four new states start at the counter; the
// default Calendar is made without a Change, and only in a store with Mailboxes, as v17's book.
const v20: Migration = {
  statements: [
    `CREATE TABLE IF NOT EXISTS calendars (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      description TEXT,
      color TEXT,
      sortOrder INTEGER NOT NULL DEFAULT 0,
      isDefault INTEGER NOT NULL DEFAULT 0,
      isSubscribed INTEGER NOT NULL DEFAULT 1,
      isVisible INTEGER NOT NULL DEFAULT 1,
      includeInAvailability TEXT NOT NULL DEFAULT 'all',
      timeZone TEXT,
      defaultAlertsWithTime TEXT,
      defaultAlertsWithoutTime TEXT,
      createdChange INTEGER NOT NULL,
      updatedChange INTEGER NOT NULL
    )`,
    `CREATE UNIQUE INDEX IF NOT EXISTS calendars_default ON calendars (isDefault)
     WHERE isDefault = 1`,
    `CREATE TABLE IF NOT EXISTS calendar_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      uid TEXT NOT NULL,
      recurrenceId TEXT,
      calendarId INTEGER NOT NULL,
      href TEXT,
      isDraft INTEGER NOT NULL DEFAULT 0,
      privacy TEXT NOT NULL,
      startUtc INTEGER NOT NULL,
      floating INTEGER NOT NULL,
      spanStart INTEGER NOT NULL,
      spanEnd INTEGER,
      created INTEGER NOT NULL,
      updated INTEGER NOT NULL,
      searchText TEXT NOT NULL,
      eventJson TEXT NOT NULL,
      size INTEGER NOT NULL,
      createdChange INTEGER NOT NULL,
      updatedChange INTEGER NOT NULL
    )`,
    `CREATE UNIQUE INDEX IF NOT EXISTS calendar_events_uid
     ON calendar_events (uid, coalesce(recurrenceId, ''))`,
    "CREATE INDEX IF NOT EXISTS calendar_events_calendar ON calendar_events (calendarId)",
    "CREATE INDEX IF NOT EXISTS calendar_events_span ON calendar_events (spanStart)",
    `CREATE TABLE IF NOT EXISTS calendar_event_removals (
      calendarId INTEGER NOT NULL,
      eventId INTEGER NOT NULL,
      changeId INTEGER NOT NULL
    )`,
    `CREATE INDEX IF NOT EXISTS calendar_event_removals_calendar
     ON calendar_event_removals (calendarId, changeId)`,
    `CREATE INDEX IF NOT EXISTS calendar_event_removals_change
     ON calendar_event_removals (changeId)`,
    `CREATE TABLE IF NOT EXISTS participant_defaults (
      subscriber TEXT PRIMARY KEY,
      identityId INTEGER NOT NULL
    ) WITHOUT ROWID`,
    `INSERT OR IGNORE INTO meta (key, value)
     SELECT 'state_' || t.type, m.value FROM meta m,
       (SELECT 'Calendar' AS type UNION ALL SELECT 'CalendarEvent'
        UNION ALL SELECT 'CalendarEventNotification' UNION ALL SELECT 'ParticipantIdentity') t
     WHERE m.key = 'change_counter'`,
    `INSERT OR IGNORE INTO meta (key, value) VALUES ('calendar_event_count', 0),
       ('calendar_event_bytes', 0), ('calendar_event_removal_floor', 1)`,
    `INSERT INTO calendars (name, isDefault, createdChange, updatedChange)
     SELECT 'Calendar', 1, value, value FROM meta WHERE key = 'change_counter'
       AND EXISTS (SELECT 1 FROM mailboxes) AND NOT EXISTS (SELECT 1 FROM calendars)`,
  ],
  version: 20,
};

/** The version that made the calendar tables. */
export const CALENDARS_SCHEMA_VERSION = v20.version;

// v21: a card's photos apart from its JSON (ADR 0025, "Photos"). Each `data:` Media a `k` blobId
// names, as `mediaBytes` counts them, moves to a `card_media` row with the type ContactCard/get
// gives it, and leaves its Media in `cardJson` without a `uri`; `size` stays the whole Card's. So
// get reads a card past its inline budget without its photos. Only cards whose JSON holds a `data:`
// `uri` are read, one at a time: at most the 128 MiB of card JSON an Account holds. `mediaBytes` is
// then recounted from the rows, so a store whose marker was moved back, whose v19 counted the moved
// JSON, migrates again.

type V21Json = Record<string, unknown>;

const isV21Object = (value: unknown): value is V21Json =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/**
 * Deliberately a frozen copy of the split v21 made (jscontact.ts `splitCardMedia`): a `data:` uri,
 * its scheme in any case, under a key of at most 200 characters; its type the Media's own, else
 * the URI's, else text/plain.
 */
const v21Split = (
  card: V21Json
): {
  stored: V21Json;
  media: { key: string; mediaType: string; uri: string }[];
} => {
  const media: { key: string; mediaType: string; uri: string }[] = [];
  if (!isV21Object(card.media)) {
    return { media, stored: card };
  }
  const kept = Object.entries(card.media).map(([key, entry]) => {
    if (!(
      isV21Object(entry) &&
      typeof entry.uri === "string" &&
      /^data:/iu.test(entry.uri) &&
      key.length <= 200
    )) {
      return [key, entry];
    }
    const { uri, ...rest } = entry as V21Json & { uri: string };
    const comma = uri.indexOf(",");
    const meta = uri.slice("data:".length, comma === -1 ? undefined : comma);
    media.push({
      key,
      mediaType:
        typeof rest.mediaType === "string"
          ? rest.mediaType
          : meta.split(";")[0] || "text/plain",
      uri,
    });
    return [key, rest];
  });
  // fromEntries defines each key as its own.
  return media.length === 0
    ? { media, stored: card }
    : { media, stored: { ...card, media: Object.fromEntries(kept) } };
};

const v21: Migration = {
  rewrite: (db) => {
    const ids = db
      .exec<{ id: number }>(
        `SELECT id FROM cards WHERE cardJson LIKE '%"uri":"data:%'`
      )
      .map((row) => row.id);
    for (const id of ids) {
      const [row] = db.exec<{ cardJson: string }>(
        "SELECT cardJson FROM cards WHERE id = ?",
        id
      );
      const { media, stored } = v21Split(
        JSON.parse(row?.cardJson ?? "{}") as V21Json
      );
      if (media.length > 0) {
        db.run(
          "UPDATE cards SET cardJson = ? WHERE id = ?",
          JSON.stringify(stored),
          id
        );
      }
      for (const entry of media) {
        db.run(
          "INSERT OR REPLACE INTO card_media (cardId, key, mediaType, uri) VALUES (?, ?, ?, ?)",
          id,
          entry.key,
          entry.mediaType,
          entry.uri
        );
      }
    }
    const counted = `coalesce((SELECT sum(length(CAST(uri AS BLOB)))
       FROM card_media WHERE cardId = cards.id), 0)`;
    db.run(
      `UPDATE cards SET mediaBytes = ${counted} WHERE mediaBytes <> ${counted}`
    );
  },
  statements: [
    `CREATE TABLE IF NOT EXISTS card_media (
      cardId INTEGER NOT NULL,
      key TEXT NOT NULL,
      mediaType TEXT NOT NULL,
      uri TEXT NOT NULL,
      PRIMARY KEY (cardId, key)
    )`,
  ],
  version: 21,
};

// v22: emails_received covers a collapsed pass. A Thread-collapsed Email/query steps (id, threadId)
// in receivedAt order; over (receivedAt) alone every row was a table lookup for its threadId. With
// (receivedAt, id, threadId) the scan is covered and ordered to the id tiebreak in both directions.
// An index on (receivedAt, threadId) is not taken: its order stops short of the id tiebreak.
// Measured in workerd at 250k Emails, 2026-10-22: stepping every Email to the end as arrays took
// 75-79 ms instead of 139-180 ms (the Archive, 90% of them: 107-112 ms instead of 176-202 ms); the
// database grew by 1.4 MB (0.4%), and the rebuild took 137 ms. IF EXISTS and IF NOT EXISTS, so a
// store whose marker was moved back migrates again.
const v22: Migration = {
  statements: [
    "DROP INDEX IF EXISTS emails_received",
    "CREATE INDEX IF NOT EXISTS emails_received ON emails (receivedAt, id, threadId)",
  ],
  version: 22,
};

// v23: per-(Mailbox, Thread) counts (ADR 0029, docs/adr/0029-thread-counts-kept-per-pair.md).
// `thread_counts` keeps each pair's Emails and the ones unread for every User (neither `$seen` nor
// `$draft`); `seen_thread_counts` keeps each viewer id's adjustment of a pair's unread Emails from
// its own `$seen` (ADR 0024), a row only where it is not zero. A write moves them by the Emails it
// changed, and a Mailbox's Thread counters by the pairs that cross zero. Backfilled in two grouped
// statements, one pass over the Memberships and one over the own rows of current viewer ids (a
// retired one's rows are never counted). Emptied first, so a store whose marker was moved back
// migrates again.
const v23: Migration = {
  statements: [
    `CREATE TABLE IF NOT EXISTS thread_counts (
      threadId INTEGER NOT NULL,
      mailboxId INTEGER NOT NULL,
      emails INTEGER NOT NULL,
      unread INTEGER NOT NULL,
      PRIMARY KEY (threadId, mailboxId)
    ) WITHOUT ROWID`,
    `CREATE TABLE IF NOT EXISTS seen_thread_counts (
      threadId INTEGER NOT NULL,
      mailboxId INTEGER NOT NULL,
      viewerId INTEGER NOT NULL,
      adjustment INTEGER NOT NULL,
      PRIMARY KEY (threadId, mailboxId, viewerId)
    ) WITHOUT ROWID`,
    "CREATE INDEX IF NOT EXISTS seen_thread_counts_viewer ON seen_thread_counts (viewerId)",
    "DELETE FROM thread_counts",
    `INSERT INTO thread_counts (threadId, mailboxId, emails, unread)
     SELECT e.threadId, m.mailboxId, count(*),
       sum(NOT EXISTS (SELECT 1 FROM keywords k WHERE k.emailId = e.id AND k.keyword IN ('$seen', '$draft')))
     FROM memberships m JOIN emails e ON e.id = m.emailId
     GROUP BY e.threadId, m.mailboxId`,
    "DELETE FROM seen_thread_counts",
    `INSERT INTO seen_thread_counts (threadId, mailboxId, viewerId, adjustment)
     SELECT e.threadId, m.mailboxId, s.viewerId,
       sum(CASE WHEN EXISTS (SELECT 1 FROM keywords k WHERE k.emailId = e.id AND k.keyword = '$draft') THEN 0
         ELSE (1 - s.seen) - NOT EXISTS (SELECT 1 FROM keywords k WHERE k.emailId = e.id AND k.keyword = '$seen')
         END) AS adjustment
     FROM user_seen s JOIN seen_viewers v ON v.viewerId = s.viewerId AND v.retired = 0
       JOIN emails e ON e.id = s.emailId JOIN memberships m ON m.emailId = e.id
     GROUP BY e.threadId, m.mailboxId, s.viewerId HAVING adjustment <> 0`,
  ],
  version: 23,
};

// v24: ContactCard/query's name sorts read an index in order. Without one each scanned every card
// and sorted them all, though a first page wants 50 and queryChanges stops at the changed card.
// Each index is the ascending ORDER BY of card-query.ts `orderBy` exactly, `x IS NULL, x, id`; a
// descending sort still sorts every card with the part, as no known client asks for one. Measured
// in workerd at 25k cards in one book, 2026-10-22: a surname-sorted first page of 50 read 102 rows
// instead of 50,051, and the three indexes took 57 ms to build. IF NOT EXISTS, so a store whose
// marker was moved back migrates again.
const v24: Migration = {
  statements: [
    "CREATE INDEX IF NOT EXISTS cards_given ON cards (givenKey IS NULL, givenKey, id)",
    "CREATE INDEX IF NOT EXISTS cards_surname ON cards (surnameKey IS NULL, surnameKey, id)",
    "CREATE INDEX IF NOT EXISTS cards_surname2 ON cards (surname2Key IS NULL, surname2Key, id)",
  ],
  version: 24,
};

// v25: Calendar Own state (JMAP Calendars 4.3, 5.4; ADR 0027's per-user overlay, after ADR 0015).
// `calendar_user_state` keeps a User's own values of a Calendar, as JSON of only the properties they
// set (one left out is the owner's name, color or time zone, or the draft's default for the rest);
// `calendar_event_user` keeps a User's own per-user properties of an event and its overrides, and
// their own `updated`. The Personal Account's owner keeps theirs in the shared rows. `updatedAt` is
// the write's time, before which a Grant change forgets. `calendar_states` and
// `calendar_event_states` are the two types' `mailbox_states` and `email_states`, the event one with
// a floor below which a User's states are not answered. Nothing is copied: today's shared values
// stay the owner's, and every other User starts from the defaults. IF NOT EXISTS, so a store whose
// marker was moved back migrates again.
const v25: Migration = {
  statements: [
    `CREATE TABLE IF NOT EXISTS calendar_user_state (
      userId TEXT NOT NULL,
      calendarId INTEGER NOT NULL,
      json TEXT NOT NULL,
      updatedAt INTEGER NOT NULL,
      PRIMARY KEY (userId, calendarId)
    ) WITHOUT ROWID`,
    "CREATE INDEX IF NOT EXISTS calendar_user_state_calendar ON calendar_user_state (calendarId)",
    `CREATE TABLE IF NOT EXISTS calendar_event_user (
      userId TEXT NOT NULL,
      eventId INTEGER NOT NULL,
      json TEXT NOT NULL,
      updatedAt INTEGER NOT NULL,
      PRIMARY KEY (userId, eventId)
    ) WITHOUT ROWID`,
    "CREATE INDEX IF NOT EXISTS calendar_event_user_event ON calendar_event_user (eventId)",
    `CREATE TABLE IF NOT EXISTS calendar_states (
      subscriber TEXT PRIMARY KEY,
      changeId INTEGER NOT NULL
    ) WITHOUT ROWID`,
    `CREATE TABLE IF NOT EXISTS calendar_event_states (
      subscriber TEXT PRIMARY KEY,
      changeId INTEGER NOT NULL,
      floorChange INTEGER NOT NULL DEFAULT 0
    ) WITHOUT ROWID`,
  ],
  version: 25,
};

/** The schema version from which a User has their own Calendar and event values. */
export const CALENDAR_OWN_SCHEMA_VERSION = v25.version;

// v26: the distinct addresses this Account sent scheduling messages to today, for the daily cap
// (JMAP Calendars 9.4). Only today's rows are kept: a scheduling write deletes the others.
const v26: Migration = {
  statements: [
    `CREATE TABLE IF NOT EXISTS itip_sends (
      day TEXT NOT NULL,
      recipient TEXT NOT NULL,
      PRIMARY KEY (day, recipient)
    ) WITHOUT ROWID`,
  ],
  version: 26,
};

// v27: Object shares (ADR 0031). `object_shares` holds each Principal's rights on one collection
// of this Account as RFC 4314 letters in canonical order (`rights.ts`), keyed by Principal id (the
// sharee's Personal Account id), with the sharee's User id for their own-state rows. A sharee's own
// `isSubscribed` of an Address book is an `address_book_subscriptions` row (ADR 0015's shape; a
// missing row reads false), and `address_book_states` and `contact_card_states` are their two types'
// `email_states`, with the floor a share change sets. `share_notifications` holds the
// ShareNotifications this Account's Principal received (RFC 9670 §5). `protected_emails` keeps the
// owner notice of a new or widened share from destroy and move until `until`.
// `share_change_counts` counts each User's `shareWith` changes today. The ShareNotification state
// starts at the counter. IF NOT EXISTS and OR IGNORE, so a store whose marker was moved back
// migrates again.
const v27: Migration = {
  statements: [
    `CREATE TABLE IF NOT EXISTS object_shares (
      kind TEXT NOT NULL,
      objectId INTEGER NOT NULL,
      principalId TEXT NOT NULL,
      userId TEXT NOT NULL,
      rights TEXT NOT NULL,
      createdAt INTEGER NOT NULL,
      changeId INTEGER NOT NULL,
      PRIMARY KEY (kind, objectId, principalId)
    ) WITHOUT ROWID`,
    "CREATE INDEX IF NOT EXISTS object_shares_principal ON object_shares (principalId, kind)",
    `CREATE TABLE IF NOT EXISTS address_book_subscriptions (
      bookId INTEGER NOT NULL,
      userId TEXT NOT NULL,
      isSubscribed INTEGER NOT NULL,
      updatedAt INTEGER NOT NULL,
      PRIMARY KEY (bookId, userId)
    ) WITHOUT ROWID`,
    "CREATE INDEX IF NOT EXISTS address_book_subscriptions_user ON address_book_subscriptions (userId)",
    `CREATE TABLE IF NOT EXISTS address_book_states (
      subscriber TEXT PRIMARY KEY,
      changeId INTEGER NOT NULL,
      floorChange INTEGER NOT NULL DEFAULT 0
    ) WITHOUT ROWID`,
    `CREATE TABLE IF NOT EXISTS contact_card_states (
      subscriber TEXT PRIMARY KEY,
      changeId INTEGER NOT NULL,
      floorChange INTEGER NOT NULL DEFAULT 0
    ) WITHOUT ROWID`,
    `CREATE TABLE IF NOT EXISTS share_notifications (
      id TEXT PRIMARY KEY,
      created INTEGER NOT NULL,
      changedByJson TEXT NOT NULL,
      objectType TEXT NOT NULL,
      objectAccountId TEXT NOT NULL,
      objectId TEXT NOT NULL,
      oldRightsJson TEXT,
      newRightsJson TEXT,
      name TEXT,
      changeId INTEGER NOT NULL
    ) WITHOUT ROWID`,
    "CREATE INDEX IF NOT EXISTS share_notifications_created ON share_notifications (created, id)",
    `CREATE TABLE IF NOT EXISTS protected_emails (
      emailId INTEGER PRIMARY KEY,
      until INTEGER NOT NULL
    )`,
    `CREATE TABLE IF NOT EXISTS share_change_counts (
      day TEXT NOT NULL,
      userId TEXT NOT NULL,
      count INTEGER NOT NULL,
      PRIMARY KEY (day, userId)
    ) WITHOUT ROWID`,
    `INSERT OR IGNORE INTO meta (key, value)
     SELECT 'state_ShareNotification', value FROM meta WHERE key = 'change_counter'`,
  ],
  version: 27,
};

/** The version that made the Object share tables. */
export const OBJECT_SHARES_SCHEMA_VERSION = v27.version;

// v28: CalendarEventNotifications (JMAP Calendars 7) and Calendar shares (ADR 0031, slice 4).
// `calendar_notifications` keeps one notification per change made by a User other than the
// Account's owner, with the event before the change (or after a create), the patch between, its
// Calendar then, whether only the owner may see it (a private or secret event, 7), and its
// author, who never sees it; `calendar_notification_dismissals` keeps who destroyed each (`''`
// the owner). Its ids only grow with no AUTOINCREMENT: only the cap removes rows, the oldest, so
// the newest, whose id the next one follows, always stays; each removed one leaves a
// `calendar_notification_removals` record of who could see it, kept as long as the Changes.
// `calendar_event_notification_states` is the type's `email_states`, and
// `calendar_states` gets the floor a share change sets, as `calendar_event_states` has. A removal
// record says whether the event was secret, which a sharee is never told of; the existing ones
// read 0, which a sharee with no share yet cannot be told of either. The table changes are IF NOT
// EXISTS, and each column is added only when missing, so a store whose marker was moved back
// migrates again.
const v28: Migration = {
  rewrite: (db) => {
    for (const [table, column] of [
      ["calendar_states", "floorChange"],
      ["calendar_event_removals", "secret"],
    ] as const) {
      const [found] = db.exec<{ sql: string }>(
        "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?",
        table
      );
      if (!found?.sql.includes(column)) {
        db.run(
          `ALTER TABLE ${table} ADD COLUMN ${column} INTEGER NOT NULL DEFAULT 0`
        );
      }
    }
  },
  statements: [
    `CREATE TABLE IF NOT EXISTS calendar_notifications (
      id INTEGER PRIMARY KEY,
      created INTEGER NOT NULL,
      type TEXT NOT NULL,
      eventId INTEGER NOT NULL,
      calendarId INTEGER NOT NULL,
      ownerOnly INTEGER NOT NULL,
      authorKey TEXT NOT NULL,
      changedByJson TEXT NOT NULL,
      comment TEXT,
      eventJson TEXT NOT NULL,
      patchJson TEXT,
      isDraft INTEGER NOT NULL,
      changeId INTEGER NOT NULL
    )`,
    `CREATE TABLE IF NOT EXISTS calendar_notification_removals (
      id INTEGER PRIMARY KEY,
      calendarId INTEGER NOT NULL,
      ownerOnly INTEGER NOT NULL,
      authorKey TEXT NOT NULL,
      changeId INTEGER NOT NULL
    )`,
    `CREATE TABLE IF NOT EXISTS calendar_notification_dismissals (
      notificationId INTEGER NOT NULL,
      userKey TEXT NOT NULL,
      PRIMARY KEY (notificationId, userKey)
    ) WITHOUT ROWID`,
    `CREATE TABLE IF NOT EXISTS calendar_event_notification_states (
      subscriber TEXT PRIMARY KEY,
      changeId INTEGER NOT NULL,
      floorChange INTEGER NOT NULL DEFAULT 0
    ) WITHOUT ROWID`,
  ],
  version: 28,
};

// v29: received scheduling messages this Account processed today (ADR 0032), counted per sender
// address and, under the key '', in all, for the daily caps. Only today's rows are kept: processing
// deletes the others.
const v29: Migration = {
  statements: [
    `CREATE TABLE IF NOT EXISTS itip_inbound (
      day TEXT NOT NULL,
      key TEXT NOT NULL,
      count INTEGER NOT NULL,
      PRIMARY KEY (day, key)
    ) WITHOUT ROWID`,
  ],
  version: 29,
};

// v30: Mailbox shares (ADR 0031 slice 8, ADR 0033), and own-state Changes on their own cap (the
// sharing design 1.13). A Tombstone keeps the Thread its Email was in when it left the Mailbox, so
// a sharee's Thread/changes can tell a Thread they saw from one they never did after its Email is
// gone; the Tombstones from before keep null, and no sharee state reaches back to them, since every
// Mailbox share starts with a floor. `mailbox_states` gets the floor a share change sets, as
// `email_states` has. A Change one Subscriber alone sees moves from `changes` to `own_changes`,
// which `pruneHistory` cuts on its own row cap and the age limit, as ADR 0020 did for Tombstones;
// `own_change_floors` keeps, per Subscriber and type, the last own Change cut, below which their
// states of the type are not answered. The tables and the move are IF NOT EXISTS and idempotent,
// and each column is added only when missing, so a store whose marker was moved back migrates again.
const v30: Migration = {
  rewrite: (db) => {
    for (const [table, column, type] of [
      ["tombstones", "threadId", "INTEGER"],
      ["mailbox_states", "floorChange", "INTEGER NOT NULL DEFAULT 0"],
    ] as const) {
      const [found] = db.exec<{ sql: string }>(
        "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?",
        table
      );
      if (!found?.sql.includes(column)) {
        db.run(`ALTER TABLE ${table} ADD COLUMN ${column} ${type}`);
      }
    }
  },
  statements: [
    `CREATE TABLE IF NOT EXISTS own_changes (
      changeId INTEGER NOT NULL,
      type TEXT NOT NULL,
      objectId TEXT NOT NULL,
      op TEXT NOT NULL,
      at INTEGER NOT NULL,
      subscriber TEXT NOT NULL
    )`,
    "CREATE INDEX IF NOT EXISTS own_changes_subscriber ON own_changes (subscriber, type, changeId, objectId)",
    "CREATE INDEX IF NOT EXISTS own_changes_id ON own_changes (changeId)",
    `CREATE TABLE IF NOT EXISTS own_change_floors (
      subscriber TEXT NOT NULL,
      type TEXT NOT NULL,
      floor INTEGER NOT NULL,
      PRIMARY KEY (subscriber, type)
    ) WITHOUT ROWID`,
    `INSERT INTO own_changes (changeId, type, objectId, op, at, subscriber)
     SELECT changeId, type, objectId, op, at, subscriber FROM changes WHERE subscriber IS NOT NULL`,
    "DELETE FROM changes WHERE subscriber IS NOT NULL",
  ],
  version: 30,
};

/** The version from which a Change one Subscriber alone sees is an `own_changes` row. */
export const OWN_CHANGES_SCHEMA_VERSION = v30.version;

// v31: IMAP mailbox state (ADR 0035). A Mailbox's HIGHESTMODSEQ and the octets of its Emails (STATUS
// SIZE) are stored, null until the first IMAP read fills them, so the migration rewrites no row; a
// commit keeps both once set. A partial index finds the Memberships marked `\Deleted`, so EXPUNGE
// and STATUS DELETED read only those; it holds no row today. Each column is added only when
// missing, and any value is cleared, so a store whose marker was moved back after an older build
// wrote without keeping them migrates again to sound values.
const v31: Migration = {
  rewrite: (db) => {
    const [found] = db.exec<{ sql: string }>(
      "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'mailboxes'"
    );
    for (const column of ["highestModseq", "totalSize"]) {
      if (!found?.sql.includes(column)) {
        db.run(`ALTER TABLE mailboxes ADD COLUMN ${column} INTEGER`);
      }
    }
    db.run(
      "UPDATE mailboxes SET highestModseq = NULL, totalSize = NULL WHERE highestModseq IS NOT NULL OR totalSize IS NOT NULL"
    );
  },
  statements: [
    "CREATE INDEX IF NOT EXISTS memberships_deleted ON memberships (mailboxId, uid) WHERE deleted = 1",
  ],
  version: 31,
};

// v32: IMAP structure backfills. An Email delivered since the scanner records
// the IMAP fields carries them in `bodyStructureJson`; for one stored before, the IMAP Worker scans
// its message from R2 once and stores the structure in `imapStructure`, null until then. A column
// rather than a table of its own goes with its Email at no cost: a delete of 500 Emails from a
// table keyed by them read 1,000 rows more (the IN list's), 9% of Email/set destroy 500. The
// column is added only when missing.
const v32: Migration = {
  rewrite: (db) => {
    const [found] = db.exec<{ sql: string }>(
      "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'emails'"
    );
    if (!found?.sql.includes("imapStructure")) {
      db.run("ALTER TABLE emails ADD COLUMN imapStructure TEXT");
    }
  },
  statements: [],
  version: 32,
};

// v33: SMTP submission (ADR 0036; retention, ADR 0037). `submitKey` answers a
// client's retry of the same message with the first Submission for 15 minutes; it is unique while
// set, and `createSubmission` clears an older holder's key in the transaction that takes it.
// `messageId` keeps the client's Message-ID, which the provider replaces on the wire, for reply
// threading. `settledAt` is the last reportable event of a finalized SMTP Submission, which the
// daily prune destroys 7 days later. Columns are added only when missing, then their partial
// indexes; no row is rewritten. `smtp_mdn_sent` records an MDN an SMTP Submission carries, which ADR
// 0023's hourly cap counts with `mdn_sent`'s; a table of its own, since `mdn_sent` is keyed by Email
// and making that key nullable would rebuild it.
const v33: Migration = {
  rewrite: (db) => {
    const [found] = db.exec<{ sql: string }>(
      "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'submissions'"
    );
    for (const [column, type] of [
      ["submitKey", "TEXT"],
      ["messageId", "TEXT"],
      ["settledAt", "INTEGER"],
    ] as const) {
      if (!found?.sql.includes(column)) {
        db.run(`ALTER TABLE submissions ADD COLUMN ${column} ${type}`);
      }
    }
    for (const statement of [
      "CREATE UNIQUE INDEX IF NOT EXISTS submissions_submit_key ON submissions (submitKey) WHERE submitKey IS NOT NULL",
      "CREATE INDEX IF NOT EXISTS submissions_message_id ON submissions (messageId) WHERE messageId IS NOT NULL",
      "CREATE INDEX IF NOT EXISTS submissions_settled ON submissions (settledAt) WHERE origin = 'smtp' AND finalized = 1",
    ]) {
      db.run(statement);
    }
  },
  statements: [
    `CREATE TABLE IF NOT EXISTS smtp_mdn_sent (
      submissionId INTEGER PRIMARY KEY,
      at INTEGER NOT NULL
    )`,
    "CREATE INDEX IF NOT EXISTS smtp_mdn_sent_at ON smtp_mdn_sent (at)",
  ],
  version: 33,
};

// v34: cross-Account COPY and MOVE (ADR 0040). A copy made in this Account from another one keeps
// the source's IMAP EMAILID and THREADID (RFC 8474 §5.1, §5.2) in `objectEmailId` and
// `objectThreadId`, the object ids as IMAP reported them; null on every other Email, whose ids are
// derived from its own (ADR 0020). JMAP ids never read them. Each column is added only when missing.
// A partial index finds a copy by the id it keeps, for a repeated copy's dedupe and SEARCH EMAILID;
// it holds no row until a copy is made.
const v34: Migration = {
  rewrite: (db) => {
    const [found] = db.exec<{ sql: string }>(
      "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'emails'"
    );
    for (const column of ["objectEmailId", "objectThreadId"]) {
      if (!found?.sql.includes(column)) {
        db.run(`ALTER TABLE emails ADD COLUMN ${column} TEXT`);
      }
    }
    // After the columns: a migration's statements run before its rewrite.
    db.run(
      "CREATE INDEX IF NOT EXISTS emails_object_email ON emails (objectEmailId) WHERE objectEmailId IS NOT NULL"
    );
  },
  statements: [],
  version: 34,
};

// v35: deferred full-text deletes (ADR 0046). A destroyed Email's `fts` and `fts_docs` rows stay
// until the `fts purge` job deletes them, a slice a run; `stale_fts` lists their rowids, the
// destroyed Email ids, which are never reused (`next_email_id` only grows). A new empty table.
const v35: Migration = {
  statements: [
    "CREATE TABLE IF NOT EXISTS stale_fts (rowid INTEGER PRIMARY KEY)",
  ],
  version: 35,
};

// v36: a sharee's create (ADR 0057 slice 5). `shareCreated` is 1 on an Email a sharee created
// through Mailbox shares, and on its `held_emails` row once destroyed under a hold; null elsewhere.
// A sharee's Emails of one message also reference its `share_blobs` row, a shadow of the blob kept
// as if the sharee had stored the message alone: the same refcount (their live and held Emails)
// and grace period (`deleteAfter`), and a `charge`, what its first create added to `used_bytes`
// beyond what the blob itself added, released when the blob delete job removes the shadow. So
// usage moves as it would for a message only the sharee holds, whatever hidden mail holds it. Each
// column is added only when missing.
const v36: Migration = {
  rewrite: (db) => {
    for (const table of ["emails", "held_emails"]) {
      const [found] = db.exec<{ sql: string }>(
        "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?",
        table
      );
      if (!found?.sql.includes("shareCreated")) {
        db.run(`ALTER TABLE ${table} ADD COLUMN shareCreated INTEGER`);
      }
    }
  },
  statements: [
    `CREATE TABLE IF NOT EXISTS share_blobs (
      hash TEXT PRIMARY KEY,
      size INTEGER NOT NULL,
      refcount INTEGER NOT NULL,
      charge INTEGER NOT NULL,
      deleteAfter INTEGER
    ) WITHOUT ROWID`,
    "CREATE INDEX IF NOT EXISTS share_blobs_delete_after ON share_blobs (deleteAfter) WHERE deleteAfter IS NOT NULL",
  ],
  version: 36,
};

// v37: CalDAV and CardDAV (ADR 0061). A card's `href` is one name in every book, so unique where
// set; an event's is shared by the rows of its uid in one Calendar, so not. `cards (updatedChange)`
// serves an address book's sync, and `(calendarId, updatedChange)` a Calendar's sync and ctag,
// replacing `calendar_events_calendar`, its prefix. A removal record keeps the resource's `href`, so
// a sync can name a destroyed resource by the name its client chose; the existing records read
// null, served by the derived name. Indexes and nullable columns only: no row is rewritten, and
// every `href` is null until a DAV write sets one. Each column is added only when missing.
const v37: Migration = {
  rewrite: (db) => {
    for (const table of ["card_removals", "calendar_event_removals"]) {
      const [found] = db.exec<{ sql: string }>(
        "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?",
        table
      );
      if (!found?.sql.includes("href")) {
        db.run(`ALTER TABLE ${table} ADD COLUMN href TEXT`);
      }
    }
  },
  statements: [
    "CREATE UNIQUE INDEX IF NOT EXISTS cards_href ON cards (href) WHERE href IS NOT NULL",
    "CREATE INDEX IF NOT EXISTS cards_updated_change ON cards (updatedChange)",
    `CREATE INDEX IF NOT EXISTS calendar_events_href ON calendar_events (calendarId, href)
     WHERE href IS NOT NULL`,
    `CREATE INDEX IF NOT EXISTS calendar_events_calendar_change
     ON calendar_events (calendarId, updatedChange)`,
    "DROP INDEX IF EXISTS calendar_events_calendar",
  ],
  version: 37,
};

const SCHEMA_VERSION = { key: "schema_version", table: "meta" };

/** Every migration in version order. Append only; never edit a released version. */
const MIGRATIONS: readonly Migration[] = [
  v1,
  v2,
  v3,
  v4,
  v5,
  v6,
  v7,
  v8,
  v9,
  v10,
  v11,
  v12,
  v13,
  v14,
  v15,
  v16,
  v17,
  v18,
  v19,
  v20,
  v21,
  v22,
  v23,
  v24,
  v25,
  v26,
  v27,
  v28,
  v29,
  v30,
  v31,
  v32,
  v33,
  v34,
  v35,
  v36,
  v37,
];

/** The version this build migrates to. */
export const LATEST_SCHEMA_VERSION = MIGRATIONS.at(-1)?.version ?? 0;

/** Reads `meta.schema_version`; 0 for an empty store. */
export const schemaVersion = (db: Db): number =>
  recordedVersion(db, SCHEMA_VERSION);

/**
 * Applies pending migrations in order, each in its own transaction, recording `meta.schema_version`.
 * A failing migration throws and leaves the store at the last good version. Returns the version reached.
 * `target` stops at an earlier version, for upgrade tests.
 */
export const migrate = (
  db: Db,
  target: number = LATEST_SCHEMA_VERSION
): number =>
  applyMigrations(db, MIGRATIONS, {
    ...SCHEMA_VERSION,
    from: schemaVersion(db),
    target,
  });
