// Restoring an Account (docs/ops/account-restore.md): the parts a restore's target runs to build
// its store, and the facts it takes from the object serving the Account.
//
// A restore from a dump builds a new generation the way a move does (`./move.ts`): the serving
// object is held, the target replays the CBY1 dump from R2 in alarm-sliced groups of frames at the
// dump's own schema version, then migrates to the latest version, takes the live object's Epoch,
// id marks, Push hubs and queued sends, and scans the Account's R2 prefix for message objects the
// restored store does not reference (recovering the newer inbound ones when asked). An undo copies
// a former object's tables instead of a dump and finishes the same way. Point-in-time recovery uses
// the same finishing facts on the Account's own object.
import { parseAllowance, takeParse } from "@cubby/jmap";
import { parseDeliverySafe } from "@cubby/mime";
import {
  BLOB_KEYS,
  CARD_KEYS,
  CONTENT_ROOTS,
  deriveCardColumns,
  EMAIL_KEYS,
  EVERY_ID,
  joinCardMedia,
  sameCardMedia,
  FTS_PURGE_JOB,
  INVARIANT_PAGES,
  LATEST_SCHEMA_VERSION,
  MAILBOX_DESTROY_JOB,
  MAX_PARAMS,
  OWN_THREAD_KEYS,
  recountMailboxCounts,
  recountOwnPairs,
  recountSharedPairs,
  REPAIR_SEEN_STEPS,
  runStep,
  runWhole,
  stepsPrint,
  THREAD_KEYS,
  whole as wholeKeys,
  windowEnd,
  within,
} from "@cubby/store";
import type {
  AccountStore,
  CardColumns,
  CardMedia,
  Db,
  Key,
  PagedStep,
  Window,
} from "@cubby/store";

import type { Cby1Cursor, Cby1Row } from "../backup/cby1-read";
import type { LiveFacts } from "../contracts";
import { FTS_COLUMNS, MOVE_META, raiseSequences, sequences } from "./move";
import { CONTACT_DOMAINS_FINGERPRINT, meta, putMeta } from "./persistence";

type SqlValue = string | number | null;

/** The dump's header line, as the Account backup writes it (`./backup.ts`). */
export interface DumpHeader {
  schemaVersion: number;
  epoch: number;
  changeCounter: number;
  /** When the dump started. */
  createdAt: number;
}

/** The dump's trailer line, as the Account backup writes it. */
export interface DumpTrailer {
  end: true;
  frames: number;
  changeCounter: number;
  rows: Record<string, number>;
  sequences: Record<string, number>;
}

/** What the scan of the Account's R2 prefix found: message objects the restored store lacks. */
export interface RestoreReport {
  /** Message objects no row of the restored store references. */
  unreferenced: number;
  /** Of those, the ones written since the dump started. */
  newer: number;
  /** Of those, inbound messages (their metadata names an envelope recipient). */
  newerInbound: number;
  /** Newer inbound messages put back into the Inbox (`recoverNewer`). */
  recovered: number;
  /** Sends the live object had queued that the restored store has no job for. */
  sendsDropped?: number;
}

/** A restore target's build, saved in its copy state (`ImportState.restore`). */
export interface RestoreBuild {
  /** Where the rows come from: a CBY1 dump in R2, or a former object's tables (an undo). */
  from: "dump" | "object";
  /** The object serving the Account, held: its Epoch, id marks, hubs and sends are taken. */
  live: string;
  stage: "replay" | "finish" | "scan";
  dump?: { key: string; date: string };
  header?: DumpHeader;
  /** Where the replay stands in the dump. */
  cursor?: Cby1Cursor | null;
  /** Rows replayed per table. */
  rows?: Record<string, number>;
  trailer?: DumpTrailer;
  /** When the restored data was taken: the dump's start (or day). */
  since: number;
  recoverNewer: boolean;
  /** The scan's R2 listing cursor, and its counts so far. */
  scanCursor?: string;
  /**
   * Within a page whose recoveries passed one allowance: the last object counted, listed after
   * instead of the cursor.
   */
  scanAfter?: string;
  report?: RestoreReport;
  /** Where the finish stands (`finishPage`). */
  finish?: FinishCursor;
  /** The R2 sizes of the submitted and held messages whose root rows the dump lacks, read as the finish began. */
  sizes?: Record<string, number>;
}

/** The next step of a restore's finish, the key its window starts after, and the violations so far. */
export interface FinishCursor {
  step: number;
  after?: Key;
  broken: number;
  /** The first violation, cut to 160 characters. */
  first?: string;
  /** The print of the steps `step` counts in (`stepsPrint`). */
  steps?: string;
  /** Whether the live facts were applied. */
  lived?: true;
}

/**
 * `meta` keys a replay never takes from a dump: the object's own move and restore state, its
 * placement, its wake counter, the Worker schema version and contact-key fingerprint (the `do_`
 * tables are created at the latest version, and the finish queues the job that rewrites the keys
 * the dump brought, ADR 0052), and the backup skip counter, so the restored store is backed up
 * again at the next nightly run.
 */
const UNREPLAYED_META = new Set([
  ...Object.values(MOVE_META),
  "migration_wakes",
  "do_schema_version",
  CONTACT_DOMAINS_FINGERPRINT,
  "do_backup_counter",
  "do_pitr_marker",
  "do_pitr_marked_at",
  "do_pitr_done",
  "do_pitr_applied",
  "do_job_running",
  "do_import_lease",
]);

/**
 * Tables a replay leaves out: the DQS answers are a one-hour cache, and the Push hubs are the
 * live object's (`applyLive`). The FTS index internals are never in a dump.
 */
const UNREPLAYED_TABLES = new Set(["do_dqs_cache", "do_subscribers"]);

const quote = (name: string): string => `"${name.replaceAll('"', '""')}"`;

/** Whether a table exists in the store being built; a dump's table the schema lacks fails it. */
const tableColumns = (db: Db, table: string): Set<string> =>
  new Set(
    db
      .exec<{ name: string }>(`SELECT name FROM pragma_table_info(?)`, table)
      .map((column) => column.name)
  );

/** A row the replay cannot take: the restore fails with the reason rather than retrying. */
export class RestoreError extends Error {
  readonly reason: string;

  constructor(reason: string) {
    super(`restore failed: ${reason}`);
    this.name = "RestoreError";
    this.reason = reason;
  }
}

/**
 * The oldest dump schema version a restore takes: the migrations before it rewrite every Email or
 * card in one transaction, seconds of work at 250k Emails, which a restore's finish cannot fit in
 * an alarm (ADR 0052).
 */
export const MIN_DUMP_SCHEMA_VERSION = 24;

/**
 * A dump's header line, checked: one this build can replay, at a version it knows, no older than
 * `MIN_DUMP_SCHEMA_VERSION`, with its Change counter, Epoch and start.
 */
export const dumpHeader = (line: unknown): DumpHeader => {
  const header = (line ?? {}) as Partial<DumpHeader>;
  const version = Number(header.schemaVersion);
  if (
    !Number.isInteger(version) ||
    version < 1 ||
    version > LATEST_SCHEMA_VERSION
  ) {
    throw new RestoreError(`dumpSchema:${String(header.schemaVersion)}`);
  }
  if (version < MIN_DUMP_SCHEMA_VERSION) {
    throw new RestoreError(
      `dumpTooOld:schema v${version}, oldest restorable v${MIN_DUMP_SCHEMA_VERSION}`
    );
  }
  const { changeCounter, createdAt, epoch } = header;
  if (
    typeof changeCounter !== "number" ||
    typeof createdAt !== "number" ||
    typeof epoch !== "number"
  ) {
    throw new RestoreError("dumpHeader");
  }
  return { changeCounter, createdAt, epoch, schemaVersion: version };
};

/**
 * Detaches the Mailboxes of a group whose parent the dump lacks (a parent destroyed while the dump
 * was written, after its child was read), in the group's own transaction before its commit: a
 * deferred foreign-key violation there would reset the object rather than fail the restore. A
 * detached Mailbox whose name a top-level one has already takes its id after the name.
 */
const detachOrphanMailboxes = (db: Db): void => {
  const dangling =
    "parentId IS NOT NULL AND parentId NOT IN (SELECT id FROM mailboxes)";
  db.run(
    `UPDATE mailboxes SET name = name || ' (' || id || ')' WHERE ${dangling}
     AND name IN (SELECT name FROM mailboxes WHERE parentId IS NULL)`
  );
  db.run(`UPDATE mailboxes SET parentId = NULL WHERE ${dangling}`);
};

/** The run of rows from `index` of one table with the same columns, within the parameter limit. */
const nextBatch = (rows: readonly Cby1Row[], index: number): Cby1Row[] => {
  const first = rows[index] as Cby1Row;
  const shape = Object.keys(first.row).join("\u0000");
  const limit = Math.max(
    1,
    Math.floor(MAX_PARAMS / Object.keys(first.row).length)
  );
  const batch: Cby1Row[] = [];
  for (let at = index; at < rows.length && batch.length < limit; at += 1) {
    const candidate = rows[at] as Cby1Row;
    if (
      candidate.table !== first.table ||
      Object.keys(candidate.row).join("\u0000") !== shape
    ) {
      break;
    }
    batch.push(candidate);
  }
  return batch;
};

/**
 * Tables whose later row wins a UNIQUE conflict: `meta`'s keys, and a card's uid or an event's uid
 * and recurrence id, which a dump read across writes can hold twice when the object was destroyed in
 * an earlier slice and made again, with a higher id, in a later one (ADR 0025, ADR 0027). The repair
 * then drops the loser's book and address rows. A card's photo, too, may come twice under its key
 * when it was removed and put back between slices.
 */
const REPLACED: ReadonlySet<string> = new Set([
  "meta",
  "card_media",
  "cards",
  "calendar_events",
]);

/** The tables with one default row, kept by a unique index on `isDefault`. */
const WITH_DEFAULT: ReadonlySet<string> = new Set([
  "address_books",
  "calendars",
]);

/**
 * A torn dump's Address books, or Calendars, keep one default, the one read last: the default moved
 * between the slices that read the two.
 */
const oneDefault = (
  db: Db,
  table: string,
  rows: readonly Cby1Row[]
): readonly Cby1Row[] => {
  const last = rows.findLast((line) => Number(line.row.isDefault) === 1);
  if (!last) {
    return rows;
  }
  db.run(`UPDATE ${quote(table)} SET isDefault = 0 WHERE isDefault = 1`);
  return rows.map((line) =>
    line === last || Number(line.row.isDefault) !== 1
      ? line
      : { ...line, row: { ...line.row, isDefault: 0 } }
  );
};

/** Inserts one batch of a table's rows, after checking the schema has their columns. */
const insertBatch = (
  db: Db,
  batch: readonly Cby1Row[],
  columns: ReadonlySet<string>
): void => {
  const { table } = batch[0] as Cby1Row;
  if (columns.size === 0) {
    throw new RestoreError(`unknownTable:${table}`);
  }
  const names = Object.keys((batch[0] as Cby1Row).row);
  const missing = names.find((name) => !columns.has(name));
  if (missing !== undefined) {
    throw new RestoreError(`unknownColumn:${table}.${missing}`);
  }
  const kept =
    table === "meta"
      ? batch.filter((line) => !UNREPLAYED_META.has(String(line.row.key)))
      : batch;
  if (kept.length === 0) {
    return;
  }
  const rows = WITH_DEFAULT.has(table) ? oneDefault(db, table, kept) : kept;
  const marks = `(${names.map(() => "?").join(", ")})`;
  db.run(
    `INSERT ${REPLACED.has(table) ? "OR REPLACE " : ""}INTO ${quote(table)} (${names.map(quote).join(", ")})
     VALUES ${rows.map(() => marks).join(", ")}`,
    ...rows.flatMap((line) => names.map((name) => line.row[name] ?? null))
  );
  if (table === "fts_docs") {
    const ids = kept.map((line) => Number(line.row.rowid));
    db.run(
      `INSERT INTO fts (rowid, ${FTS_COLUMNS}) SELECT rowid, ${FTS_COLUMNS} FROM fts_docs
       WHERE rowid >= ? AND rowid <= ?`,
      Math.min(...ids),
      Math.max(...ids)
    );
  }
};

/**
 * Inserts one group of a dump's rows, in the caller's transaction, and returns the per-table counts
 * with them. `fts_docs` rows are indexed as they land. Foreign keys are checked at the commit: a
 * Mailbox may come before its parent, and the caller keeps a group open while the `mailboxes` table
 * runs on.
 */
export const replayRows = (
  db: Db,
  rows: readonly Cby1Row[],
  counts: Readonly<Record<string, number>>
): Record<string, number> => {
  const next = { ...counts };
  db.run("PRAGMA defer_foreign_keys = ON");
  const columnsOf = new Map<string, Set<string>>();
  for (let index = 0; index < rows.length;) {
    const batch = nextBatch(rows, index);
    index += batch.length;
    const { table } = batch[0] as Cby1Row;
    next[table] = (next[table] ?? 0) + batch.length;
    if (UNREPLAYED_TABLES.has(table)) {
      continue;
    }
    const columns = columnsOf.get(table) ?? tableColumns(db, table);
    columnsOf.set(table, columns);
    insertBatch(db, batch, columns);
  }
  // The group holds the whole mailboxes table (`groupEnds`): a parent missing now is missing for
  // good, and must not reach the deferred foreign-key check at the commit.
  if (columnsOf.has("mailboxes")) {
    detachOrphanMailboxes(db);
  }
  return next;
};

/**
 * Whether a group of frames may be committed after this frame: not inside a split row, and not
 * while the `mailboxes` table runs on, whose parents may come in a later frame.
 */
export const groupEnds = (
  rows: readonly Cby1Row[],
  splitOpen: boolean,
  last: boolean
): boolean => last || (!splitOpen && rows.at(-1)?.table !== "mailboxes");

const BLOB_GRACE_MS = 7 * 86_400_000;

/** The Change counter repaired rows are created at: the dump's, as no repair writes a Change. */
const changeOf = (db: Db): number => Number(meta(db, "change_counter") ?? 0);

/**
 * Rows that point at an Email or Mailbox the dump lacks, a window of Emails at a time. A Mailbox
 * the dump's Changes record as destroyed keeps its Memberships: its destroy's job had yet to remove
 * them (ADR 0044), and a job is queued to (`queueDestroys`), if the dump lacks one. Dropping them
 * would file its Emails into the Archive (`fileStrays`).
 */
const repairReferences = (db: Db, window: Window): void => {
  db.run(
    `DELETE FROM memberships WHERE ${within("emailId")}
       AND (NOT EXISTS (SELECT 1 FROM emails e WHERE e.id = memberships.emailId)
         OR (NOT EXISTS (SELECT 1 FROM mailboxes mb WHERE mb.id = memberships.mailboxId)
           AND CAST(mailboxId AS TEXT) NOT IN
             (SELECT objectId FROM changes WHERE type = 'Mailbox' AND op = 'destroyed')))`,
    ...window
  );
  db.run(
    `DELETE FROM keywords WHERE ${within("emailId")}
       AND NOT EXISTS (SELECT 1 FROM emails e WHERE e.id = keywords.emailId)`,
    ...window
  );
};

/**
 * An Email destroyed under a hold between the dumps of `emails` and `held_emails` comes back live,
 * holding its blob reference itself: the hold's reference goes, before the refcounts count it, and
 * so that its next destroy can write it again.
 */
const dropRevivedHolds = (db: Db): void => {
  db.run(
    "DELETE FROM held_emails WHERE EXISTS (SELECT 1 FROM emails e WHERE e.id = held_emails.emailId)"
  );
};

/** A destroy job for each missing Mailbox the Memberships still name, and no subscription to one. */
const queueDestroys = (db: Db, now: number): void => {
  db.run(
    `INSERT INTO jobs (kind, dueAt, payloadJson)
     SELECT ?1, ?2, json_object('mailboxId', d.mailboxId) FROM
       (SELECT DISTINCT mailboxId FROM memberships WHERE mailboxId NOT IN (SELECT id FROM mailboxes)) d
     WHERE NOT EXISTS (SELECT 1 FROM jobs j WHERE j.kind = ?1
       AND json_extract(j.payloadJson, '$.mailboxId') = d.mailboxId)`,
    MAILBOX_DESTROY_JOB,
    now
  );
  db.run(
    "DELETE FROM mailbox_subscriptions WHERE mailboxId NOT IN (SELECT id FROM mailboxes)"
  );
};

/**
 * An Email whose document the dump lacks (destroyed between the two reads) is indexed by its
 * subject, a window of Emails at a time. `fts` is external-content over `fts_docs`, so it is fed
 * from `emails` before the doc rows are added: once they are, the index reads them as present.
 */
const repairDocuments = (db: Db, window: Window): void => {
  for (const table of ["fts", "fts_docs"]) {
    db.run(
      `INSERT INTO ${table} (rowid, subject) SELECT id, subject FROM emails e
       WHERE ${within("e.id")} AND NOT EXISTS (SELECT 1 FROM fts_docs c WHERE c.rowid = e.id)`,
      ...window
    );
  }
};

/** Trash and Junk win (docs/jmap-conformance.md item M5): an Email in either keeps that one alone. */
const trashWins = (db: Db): void => {
  for (const role of ["trash", "junk"]) {
    db.run(
      `DELETE FROM memberships WHERE mailboxId <> (SELECT id FROM mailboxes WHERE role = ?)
       AND emailId IN (SELECT m.emailId FROM memberships m JOIN mailboxes mb ON mb.id = m.mailboxId
                       WHERE mb.role = ?)`,
      role,
      role
    );
  }
};

/**
 * History as the dump's `meta` bounds it: Changes below `oldest_change` and Tombstones below
 * `tombstone_floor` (a history prune between their reads and the `meta` read), and a Tombstone that
 * collides with a membership of the same Mailbox and uid (an Email moved or destroyed between the
 * `memberships` and `tombstones` reads), go.
 */
const repairHistory = (db: Db): void => {
  db.run(
    "DELETE FROM changes WHERE changeId < ?",
    Number(meta(db, "oldest_change") ?? 1)
  );
  // A store from v30 on keeps one Subscriber's Changes apart (ADR 0033).
  if (tableColumns(db, "own_changes").size > 0) {
    db.run(
      "DELETE FROM own_changes WHERE changeId < ?",
      Number(meta(db, "oldest_change") ?? 1)
    );
  }
  db.run(
    "DELETE FROM tombstones WHERE changeId < ?",
    Number(meta(db, "tombstone_floor") ?? 1)
  );
  db.run(
    "DELETE FROM card_removals WHERE changeId < ?",
    Number(meta(db, "card_removal_floor") ?? 1)
  );
  db.run(
    "DELETE FROM calendar_event_removals WHERE changeId < ?",
    Number(meta(db, "calendar_event_removal_floor") ?? 1)
  );
  db.run(
    `DELETE FROM tombstones WHERE EXISTS (SELECT 1 FROM memberships m
       WHERE m.mailboxId = tombstones.mailboxId AND m.uid = tombstones.uid)`
  );
};

/** A Thread for each restored Email's, a window of Threads at a time. */
const addThreads = (db: Db, window: Window): void => {
  db.run(
    `INSERT INTO threads (id, createdChange) SELECT DISTINCT threadId, ? FROM emails e
     WHERE ${within("e.threadId")} AND NOT EXISTS (SELECT 1 FROM threads t WHERE t.id = e.threadId)`,
    changeOf(db),
    ...window
  );
};

/** No Thread without an Email, and no thread_refs row naming a missing Thread. */
const dropThreads = (db: Db): void => {
  db.run("DELETE FROM threads WHERE id NOT IN (SELECT threadId FROM emails)");
  db.run(
    "DELETE FROM thread_refs WHERE threadId NOT IN (SELECT id FROM threads)"
  );
};

/**
 * thread_refs name the newest owner-origin Email of each Message-ID, a window of Emails at a time;
 * a sharee's create takes no row (ADR 0057 R12). Only drift is written: a dump that mostly agrees
 * rewrites few rows.
 */
const repairRefs = (db: Db, window: Window): void => {
  db.run(
    `INSERT OR REPLACE INTO thread_refs (messageId, threadId)
     SELECT e.messageId, e.threadId FROM emails e
     WHERE ${within("e.id")} AND e.messageId IS NOT NULL AND e.shareCreated IS NULL
       AND e.id = (SELECT max(id) FROM emails n
         WHERE n.messageId = e.messageId AND n.shareCreated IS NULL)
       AND NOT EXISTS (SELECT 1 FROM thread_refs r
         WHERE r.messageId = e.messageId AND r.threadId = e.threadId)`,
    ...window
  );
};

/** Emails left in no Mailbox go to Archive, with uids above the Archive's, a window at a time. */
const fileStrays = (db: Db, window: Window): void => {
  const [archive] = db.exec<{ id: number; uidNext: number }>(
    "SELECT id, uidNext FROM mailboxes WHERE role = 'archive'"
  );
  if (!archive) {
    return;
  }
  const change = changeOf(db);
  const filed = db.run(
    `INSERT INTO memberships (emailId, mailboxId, uid, deleted, addedChange)
     SELECT e.id, ?, ? + row_number() OVER (ORDER BY e.id) - 1, 0, ? FROM emails e
     WHERE ${within("e.id")} AND NOT EXISTS (SELECT 1 FROM memberships m WHERE m.emailId = e.id)`,
    archive.id,
    archive.uidNext,
    change,
    ...window
  ).changes;
  if (filed > 0) {
    db.run(
      "UPDATE mailboxes SET uidNext = uidNext + ? WHERE id = ?",
      filed,
      archive.id
    );
  }
};

/** Every Mailbox's uidNext above every uid its memberships and Tombstones used. */
const raiseUidNext = (db: Db): void => {
  db.run(
    `UPDATE mailboxes SET uidNext = max(uidNext,
       coalesce((SELECT max(uid) FROM memberships WHERE mailboxId = mailboxes.id), 0) + 1,
       coalesce((SELECT max(uid) FROM tombstones WHERE mailboxId = mailboxes.id), 0) + 1)`
  );
};

/** The submitted messages a dump's Submissions name that its `submission_blobs` lacks. */
export const missingSubmissionBlobs = (db: Db): string[] =>
  db
    .exec<{ hash: string }>(
      `SELECT DISTINCT mimeHash AS hash FROM submissions
       WHERE mimeHash NOT IN (SELECT hash FROM submission_blobs)`
    )
    .map((row) => row.hash);

/**
 * The messages a dump's held Emails name that neither its `blobs` nor a shadow (`share_blobs`)
 * sizes: an Email made after the blobs read and destroyed into its hold before the held_emails read.
 */
export const missingHeldBlobs = (db: Db): string[] =>
  db
    .exec<{ hash: string }>(
      `SELECT DISTINCT blobHash AS hash FROM held_emails h
       WHERE NOT EXISTS (SELECT 1 FROM blobs b WHERE b.hash = h.blobHash)
         AND NOT EXISTS (SELECT 1 FROM share_blobs s WHERE s.hash = h.blobHash)`
    )
    .map((row) => row.hash);

/**
 * A blob row for each restored Email's message, a window of Emails at a time. Its size is the
 * largest among the window's Emails of that hash, the first window's to name it: Emails of one
 * hash hold the same message, so their sizes agree.
 */
const addBlobs = (db: Db, window: Window): void => {
  db.run(
    `INSERT INTO blobs (hash, size, refcount) SELECT blobHash, max(size), 0 FROM emails e
     WHERE ${within("e.id")} AND NOT EXISTS (SELECT 1 FROM blobs b WHERE b.hash = e.blobHash)
     GROUP BY blobHash`,
    ...window
  );
};

/** SQL: the references to the row `t` of each blob table. */
const REFERENCES = {
  blobs:
    "(SELECT count(*) FROM emails e WHERE e.blobHash = t.hash) + (SELECT count(*) FROM held_emails h WHERE h.blobHash = t.hash)",
  share_blobs:
    "(SELECT count(*) FROM emails e WHERE e.blobHash = t.hash AND e.shareCreated = 1) + (SELECT count(*) FROM held_emails h WHERE h.blobHash = t.hash AND h.shareCreated = 1)",
  sieve_blobs:
    "(SELECT count(*) FROM sieve_scripts s WHERE s.blobHash = t.hash)",
  submission_blobs:
    "(SELECT count(*) FROM submissions s WHERE s.mimeHash = t.hash)",
} as const;

/** A blob table's refcounts from the references, and grace from them, within a window of hashes. */
const recountRefs = (
  db: Db,
  table: keyof typeof REFERENCES,
  now: number,
  window: Window
): void => {
  const refs = REFERENCES[table];
  // Only drift is written: a dump that mostly agrees rewrites few rows.
  db.run(
    `UPDATE ${table} AS t SET refcount = ${refs}
     WHERE ${within("t.hash")} AND refcount IS NOT (${refs})`,
    ...window
  );
  db.run(
    `UPDATE ${table} SET deleteAfter = NULL
     WHERE ${within("hash")} AND refcount > 0 AND deleteAfter IS NOT NULL`,
    ...window
  );
  db.run(
    `UPDATE ${table} SET deleteAfter = ? WHERE ${within("hash")} AND refcount = 0 AND deleteAfter IS NULL`,
    now + BLOB_GRACE_MS,
    ...window
  );
};

/**
 * A blob row for each held Email's message the dump lacks one for (read before the Email was made,
 * the hold after its destroy), which `addBlobs` finds from live Emails alone: sized from its shadow,
 * else from the message's R2 object (`sizes`, read by the caller); one with neither keeps no row,
 * as no bytes or no size are known for it. Then a shadow blob for each message a sharee's Emails,
 * live or held, hold without one (charged nothing: the dump has no record of a charge), and every
 * shadow's refcount and grace from them. A shadow no Email holds needs no blob row: it outlives its
 * deleted blob in the live store too, and leaves with its grace.
 */
const repairShareBlobs = (
  db: Db,
  now: number,
  sizes: ReadonlyMap<string, number>
): void => {
  db.run(
    `INSERT INTO blobs (hash, size, refcount)
     SELECT DISTINCT s.hash, s.size, 0 FROM held_emails h JOIN share_blobs s ON s.hash = h.blobHash
     WHERE NOT EXISTS (SELECT 1 FROM blobs b WHERE b.hash = s.hash)`
  );
  for (const hash of missingHeldBlobs(db)) {
    const size = sizes.get(hash);
    if (size !== undefined) {
      db.run(
        "INSERT INTO blobs (hash, size, refcount) VALUES (?, ?, 0)",
        hash,
        size
      );
    }
  }
  db.run(
    `INSERT INTO share_blobs (hash, size, refcount, charge)
     SELECT blobHash, max(size), 0, 0 FROM (
       SELECT blobHash, size FROM emails WHERE shareCreated = 1
       UNION ALL SELECT h.blobHash, b.size FROM held_emails h JOIN blobs b ON b.hash = h.blobHash
         WHERE h.shareCreated = 1)
     WHERE blobHash NOT IN (SELECT hash FROM share_blobs) GROUP BY blobHash`
  );
  recountRefs(db, "share_blobs", now, wholeKeys(BLOB_KEYS));
};

/**
 * A Submission or Sieve script made between its root table's read and its own: its root row,
 * sized from the message's R2 object (`sizes`, read by the caller), else its blob row, and a
 * script by its UTF-8 bytes; their refcounts and grace recounted.
 */
const repairSideBlobs = (
  db: Db,
  now: number,
  sizes: ReadonlyMap<string, number>
): void => {
  for (const hash of missingSubmissionBlobs(db)) {
    db.run(
      `INSERT INTO submission_blobs (hash, size, refcount)
       VALUES (?, coalesce(?, (SELECT size FROM blobs WHERE hash = ?), 0), 0)`,
      hash,
      sizes.get(hash) ?? null,
      hash
    );
  }
  db.run(
    `INSERT INTO sieve_blobs (hash, size, refcount)
     SELECT blobHash, length(CAST(max(scriptText) AS BLOB)), 0 FROM sieve_scripts
     WHERE blobHash IS NOT NULL AND blobHash NOT IN (SELECT hash FROM sieve_blobs)
     GROUP BY blobHash`
  );
  recountRefs(db, "submission_blobs", now, wholeKeys(BLOB_KEYS));
  recountRefs(db, "sieve_blobs", now, wholeKeys(BLOB_KEYS));
};

/** The Mailbox counters from the recounted pairs, and the used bytes, sharees' shadow charges with them. */
const repairTotals = (db: Db): void => {
  recountMailboxCounts(db);
  db.run(
    `UPDATE meta SET value = (SELECT coalesce(sum(size), 0) FROM (
       SELECT hash, size FROM blobs
       UNION ALL SELECT hash, size FROM submission_blobs s WHERE s.hash NOT IN (SELECT hash FROM blobs)
       UNION ALL SELECT hash, size FROM sieve_blobs s WHERE s.hash NOT IN (SELECT hash FROM blobs)
         AND s.hash NOT IN (SELECT hash FROM submission_blobs)
       UNION ALL SELECT blobId, size FROM uploads
       UNION ALL SELECT id, size FROM shares))
       + (SELECT coalesce(sum(charge), 0) FROM share_blobs) WHERE key = 'used_bytes'`
  );
};

/** Exactly one default Address book, as `repairContacts` says. */
const repairDefaultBook = (db: Db, change: number): void => {
  if (db.exec("SELECT 1 FROM address_books WHERE isDefault = 1").length > 0) {
    return;
  }
  const promoted = db.run(
    "UPDATE address_books SET isDefault = 1 WHERE id = (SELECT min(id) FROM address_books)"
  ).changes;
  if (promoted === 0) {
    db.run(
      `INSERT INTO address_books (name, isDefault, createdChange, updatedChange)
       VALUES ('Contacts', 1, ?, ?)`,
      change,
      change
    );
  }
};

interface CardRepairRow {
  id: number;
  cardJson: string;
  created: number;
  updated: number;
  size: number;
  mediaBytes: number;
}

/**
 * A card's columns from its JSON and its `card_media` rows, which a dump read across writes may
 * hold from another version of the card (`card_media` sorts before `cards`): a row's photo goes
 * back into its Media, a Media whose row the dump missed is dropped, and the rows are rewritten when
 * they are not what the card so put together derives.
 */
const repairCardMedia = (db: Db, row: CardRepairRow): CardColumns => {
  const rows =
    row.mediaBytes > 0
      ? db.exec<CardMedia>(
          "SELECT key, mediaType, uri FROM card_media WHERE cardId = ?",
          row.id
        )
      : [];
  const card = joinCardMedia(row.cardJson, rows);
  const media = card.media as Record<string, unknown> | undefined;
  const whole =
    typeof media === "object" && media !== null
      ? {
          ...card,
          media: Object.fromEntries(
            Object.entries(media).filter(
              ([, entry]) =>
                typeof entry !== "object" || entry === null || "uri" in entry
            )
          ),
        }
      : card;
  const columns = deriveCardColumns(whole, row);
  if (!sameCardMedia(rows, columns.media)) {
    db.run("DELETE FROM card_media WHERE cardId = ?", row.id);
    for (const entry of columns.media) {
      db.run(
        "INSERT INTO card_media (cardId, key, mediaType, uri) VALUES (?, ?, ?, ?)",
        row.id,
        entry.key,
        entry.mediaType,
        entry.uri
      );
    }
  }
  return columns;
};

/**
 * The contacts tables as their cards need them (ADR 0025): exactly one default Address book (a dump
 * with books but no default makes its first one the default, and one with none gets a new
 * "Contacts", without a Change, as migration v17 does); no book row naming a missing card or book,
 * and no subscription to a missing book; a card left in no book in the default one. Each card's
 * addresses are written again (`repairCards`).
 */
const repairBooks = (db: Db): void => {
  repairDefaultBook(db, changeOf(db));
  db.run(
    `DELETE FROM card_books WHERE cardId NOT IN (SELECT id FROM cards)
       OR bookId NOT IN (SELECT id FROM address_books)`
  );
  db.run(
    "DELETE FROM address_book_subscriptions WHERE bookId NOT IN (SELECT id FROM address_books)"
  );
  db.run(
    `INSERT INTO card_books (bookId, cardId)
     SELECT (SELECT id FROM address_books WHERE isDefault = 1), c.id FROM cards c
     WHERE NOT EXISTS (SELECT 1 FROM card_books b WHERE b.cardId = c.id)`
  );
  db.run("DELETE FROM card_emails");
  db.run(
    "DELETE FROM card_media WHERE cardId NOT IN (SELECT id FROM cards WHERE mediaBytes > 0)"
  );
};

/**
 * Each card's photos put together with its JSON (`repairCardMedia`), and its addresses, sizes and
 * `mediaBytes` from the two, a window of cards at a time.
 */
const repairCards = (db: Db, window: Window): void => {
  for (const row of db.iterate<CardRepairRow>(
    `SELECT id, cardJson, created, updated, size, mediaBytes FROM cards WHERE ${within("id")}`,
    ...window
  )) {
    const columns = repairCardMedia(db, row);
    db.run(
      `UPDATE cards SET cardJson = ?, size = ?, mediaBytes = ?
       WHERE id = ? AND (cardJson <> ? OR size <> ? OR mediaBytes <> ?)`,
      columns.cardJson,
      columns.size,
      columns.mediaBytes,
      row.id,
      columns.cardJson,
      columns.size,
      columns.mediaBytes
    );
    for (const address of columns.emails) {
      db.run(
        "INSERT INTO card_emails (address, cardId) VALUES (?, ?)",
        address,
        row.id
      );
    }
  }
};

/** The totals the contact limits read. */
const countCards = (db: Db): void => {
  db.run(
    `UPDATE meta SET value = CASE key
       WHEN 'card_count' THEN (SELECT count(*) FROM cards)
       ELSE (SELECT coalesce(sum(size), 0) FROM cards) END
     WHERE key IN ('card_count', 'card_bytes')`
  );
};

/**
 * The calendar tables as their events need them (ADR 0027): exactly one default Calendar (the
 * first, or a new "Calendar" without a Change, as migration v20 does); an event in a missing
 * Calendar moved to the default; a User's default Participant identity naming a missing Identity
 * dropped; the totals the limits read recounted.
 */
const repairCalendars = (db: Db, change: number): void => {
  if (db.exec("SELECT 1 FROM calendars WHERE isDefault = 1").length === 0) {
    const promoted = db.run(
      "UPDATE calendars SET isDefault = 1 WHERE id = (SELECT min(id) FROM calendars)"
    ).changes;
    if (promoted === 0) {
      db.run(
        `INSERT INTO calendars (name, isDefault, createdChange, updatedChange)
         VALUES ('Calendar', 1, ?, ?)`,
        change,
        change
      );
    }
  }
  db.run(
    `UPDATE calendar_events SET calendarId = (SELECT id FROM calendars WHERE isDefault = 1)
     WHERE calendarId NOT IN (SELECT id FROM calendars)`
  );
  db.run(
    "DELETE FROM participant_defaults WHERE identityId NOT IN (SELECT id FROM identities)"
  );
  db.run(
    "DELETE FROM calendar_user_state WHERE calendarId NOT IN (SELECT id FROM calendars)"
  );
  db.run(
    "DELETE FROM calendar_event_user WHERE eventId NOT IN (SELECT id FROM calendar_events)"
  );
  db.run(
    `UPDATE meta SET value = CASE key
       WHEN 'calendar_event_count' THEN (SELECT count(*) FROM calendar_events)
       ELSE (SELECT coalesce(sum(size), 0) FROM calendar_events) END
     WHERE key IN ('calendar_event_count', 'calendar_event_bytes')`
  );
};

/** What a restore's finish steps read besides the store, and what applying the live facts did. */
export interface FinishContext {
  now: number;
  /** The R2 sizes of the submitted and held messages whose root rows the dump lacks. */
  sizes: ReadonlyMap<string, number>;
  /** The dump's id marks. */
  sequences: Record<string, number>;
  live?: LiveFacts;
  applied?: LiveApplied;
}

type FinishStep = PagedStep<FinishContext>;

/**
 * Repairs what a dump written while the Account changed may hold: a slice read after a write sees
 * rows an earlier slice missed, so rows may point at Emails, Mailboxes or Threads the dump lacks,
 * uids may pass a Mailbox's uidNext, and counters and blob refcounts may not match. Set-based SQL
 * after the migrations, each step over a window of Emails, Threads, blobs or cards at a time or
 * once. A dump whose header and trailer Change counters are equal saw no write but perhaps a
 * history prune, which writes no Change: it needs `repairHistory` only.
 */
const REPAIR_STEPS: readonly FinishStep[] = [
  { name: "detach", run: detachOrphanMailboxes },
  { keys: EMAIL_KEYS, name: "references", run: repairReferences },
  { name: "destroys", run: (db, _window, { now }) => queueDestroys(db, now) },
  { keys: EMAIL_KEYS, name: "documents", run: repairDocuments },
  { name: "trash", run: trashWins },
  { name: "history", run: repairHistory },
  { keys: THREAD_KEYS, name: "threads", run: addThreads },
  { name: "dropThreads", run: dropThreads },
  { keys: EMAIL_KEYS, name: "refs", run: repairRefs },
  { name: "uidNext", run: raiseUidNext },
  { keys: EMAIL_KEYS, name: "strays", run: fileStrays },
  { keys: EMAIL_KEYS, name: "blobs", run: addBlobs },
  {
    name: "sideBlobs",
    run: (db, _window, { now, sizes }) => repairSideBlobs(db, now, sizes),
  },
  { name: "revived", run: dropRevivedHolds },
  {
    name: "heldBlobs",
    run: (db, _window, { now, sizes }) => repairShareBlobs(db, now, sizes),
  },
  {
    keys: BLOB_KEYS,
    name: "refcounts",
    run: (db, window, { now }) => recountRefs(db, "blobs", now, window),
  },
  { keys: THREAD_KEYS, name: "pairs", run: recountSharedPairs },
  { keys: OWN_THREAD_KEYS, name: "ownPairs", run: recountOwnPairs },
  { name: "totals", run: repairTotals },
  ...REPAIR_SEEN_STEPS.map((step): FinishStep => ({
    ...step,
    run: (db, window, { now }) => step.run(db, window, now),
  })),
  { name: "books", run: repairBooks },
  { keys: CARD_KEYS, name: "cards", run: repairCards },
  { name: "countCards", run: countCards },
  { name: "calendars", run: (db) => repairCalendars(db, changeOf(db)) },
];

/** `REPAIR_STEPS` at once, in the caller's transaction. */
export const repairDump = (
  db: Db,
  now: number,
  sizes: ReadonlyMap<string, number> = new Map()
): void => {
  runWhole(db, REPAIR_STEPS, { now, sequences: {}, sizes });
};

/** Whether a dump saw writes while it was written: its Change counter moved between header and trailer. */
const dumpMoved = (build: RestoreBuild): boolean =>
  build.trailer?.changeCounter !== build.header?.changeCounter;

/** Whether a trailer line carries its Change counter, row counts and id marks. */
const wholeTrailer = (trailer: Partial<DumpTrailer>): boolean =>
  typeof trailer.changeCounter === "number" &&
  typeof trailer.rows === "object" &&
  trailer.rows !== null &&
  typeof trailer.sequences === "object" &&
  trailer.sequences !== null;

/** The replay's counts against the dump's trailer; a mismatch names what differs. */
export const replayMismatch = (
  build: RestoreBuild,
  framesRead: number
): string | null => {
  const { trailer } = build;
  if (!trailer) {
    return "noTrailer";
  }
  if (trailer.frames !== framesRead) {
    return `frameMismatch:${framesRead}/${trailer.frames}`;
  }
  if (!wholeTrailer(trailer)) {
    return "dumpTrailer";
  }
  const read = build.rows ?? {};
  for (const name of new Set([
    ...Object.keys(trailer.rows),
    ...Object.keys(read),
  ])) {
    if ((trailer.rows[name] ?? 0) !== (read[name] ?? 0)) {
      return `countMismatch:${name}`;
    }
  }
  return null;
};

/** When the object began serving, from its placement record. */
const activation = (db: Db): { activatedAt?: number } => {
  const placement = meta(db, MOVE_META.placement);
  const at =
    typeof placement === "string"
      ? (JSON.parse(placement) as { at?: unknown }).at
      : undefined;
  return typeof at === "number" ? { activatedAt: at } : {};
};

/** How far back a live Submission may still have been pending when the restored data was taken. */
const SEND_LOOKBACK_MS = 7 * 86_400_000;
/** The most live Submissions one restore takes back. */
const LIVE_SUBMISSIONS = 1000;

/** `meta` counters that hand out ids no restore may give again. */
const COUNTERS = ["next_email_id", "next_thread_id", "change_counter"];

/** The columns of a Submission's sending state, the only ones a restore takes from the live object. */
const SUBMISSION_STATE =
  "id, undoStatus, deliveryStatusJson, providerIdsJson, started, finalized, onSuccessApplied, reserved, reservationDay, reservationReleased, updatedChange";
/** The most bytes of Submission state one restore carries, newest first. */
const SUBMISSION_BYTES = 512 * 1024;

/** The live Submissions' sending state, newest first, within `SUBMISSION_BYTES`. */
const liveSubmissions = (db: Db, since: number): Record<string, SqlValue>[] => {
  const kept: Record<string, SqlValue>[] = [];
  let bytes = 0;
  for (const row of db.exec<Record<string, SqlValue>>(
    `SELECT ${SUBMISSION_STATE} FROM submissions WHERE sendAt >= ? ORDER BY id DESC LIMIT ?`,
    since - SEND_LOOKBACK_MS,
    LIVE_SUBMISSIONS
  )) {
    bytes += JSON.stringify(row).length;
    if (bytes > SUBMISSION_BYTES) {
      break;
    }
    kept.push(row);
  }
  return kept;
};

/**
 * What a restore takes from the object serving the Account at the time (`move` step `live`, or a
 * point-in-time recovery's mark): its Epoch, its id marks, its Push hubs, its queued sends, and its
 * Submissions that may have been pending in the restored data.
 */
export const liveFacts = (db: Db, since: number): LiveFacts => ({
  ...activation(db),
  counters: Object.fromEntries(
    COUNTERS.map((key) => [key, Number(meta(db, key) ?? 0)])
  ),
  emails: Number(
    db.exec<{ n: number }>("SELECT count(*) AS n FROM emails")[0]?.n ?? 0
  ),
  epoch: Number(meta(db, "epoch") ?? 0),
  imports: db.exec<{ id: string; status: string }>(
    "SELECT id, status FROM imports"
  ),
  sendHolds: db.exec<{ jobId: number; hash: string; size: number }>(
    "SELECT h.jobId, h.hash, h.size FROM do_blob_holds h JOIN jobs j ON j.id = h.jobId WHERE j.kind = 'send'"
  ),
  sendJobs: db.exec<{
    id: number;
    payloadJson: string;
    dueAt: number;
    attempts: number;
  }>("SELECT id, payloadJson, dueAt, attempts FROM jobs WHERE kind = 'send'"),
  sequences: sequences(db),
  shares: db.exec<{ id: string }>("SELECT id FROM shares").map((row) => row.id),
  submissions: liveSubmissions(db, since),
  subscribers: db.exec<Record<string, SqlValue>>(
    "SELECT * FROM do_subscribers"
  ),
});

/** What applying the live facts changed that a report should name. */
export interface LiveApplied {
  /** Sends the live object had queued that the restored store has no job for: not sent. */
  sendsDropped: number;
  /** Emails the live object had beyond the restored store's count (net; PITR reports it). */
  emailsDropped: number;
}

/**
 * Sends: a restored `send` job runs only if the live object still had it queued, and then with the
 * live job's payload (its recipients' progress), due time, attempts and message hold, so nobody
 * accepted since the restored data was taken gets the message again. The Submissions take the
 * live sending state.
 */
const applySends = (db: Db, live: LiveFacts): number => {
  db.run(
    "DELETE FROM jobs WHERE kind = 'send' AND id NOT IN (SELECT value FROM json_each(?))",
    JSON.stringify(live.sendJobs.map((job) => job.id))
  );
  let dropped = 0;
  for (const job of live.sendJobs) {
    const kept = db.run(
      "UPDATE jobs SET payloadJson = ?, dueAt = ?, attempts = ? WHERE id = ? AND kind = 'send'",
      job.payloadJson,
      job.dueAt,
      job.attempts,
      job.id
    ).changes;
    dropped += kept === 0 ? 1 : 0;
  }
  db.run("DELETE FROM do_blob_holds WHERE jobId NOT IN (SELECT id FROM jobs)");
  for (const hold of live.sendHolds) {
    db.run(
      "INSERT OR REPLACE INTO do_blob_holds (jobId, hash, size) SELECT ?, ?, ? WHERE EXISTS (SELECT 1 FROM jobs WHERE id = ?)",
      hold.jobId,
      hold.hash,
      hold.size,
      hold.jobId
    );
  }
  for (const row of live.submissions) {
    const names = Object.keys(row).filter((name) => name !== "id");
    db.run(
      `UPDATE submissions SET ${names.map((name) => `${quote(name)} = ?`).join(", ")} WHERE id = ?`,
      ...names.map((name) => row[name] ?? null),
      row.id ?? null
    );
  }
  return dropped;
};

/**
 * Shares the live object no longer had are gone with their tokens' bytes (`share delete`), and a
 * restored Import the live object had finished or canceled takes that status without its sealed
 * credential, so neither a revoked link nor a canceled pull comes back.
 */
const applyRevocations = (db: Db, live: LiveFacts, now: number): void => {
  const liveShares = JSON.stringify(live.shares);
  const gone = db.exec<{ token: string }>(
    "SELECT token FROM shares WHERE id NOT IN (SELECT value FROM json_each(?))",
    liveShares
  );
  if (gone.length > 0) {
    // Their bytes leave the quota with them, as a Share's destruction takes them out.
    db.run(
      `UPDATE meta SET value = value - (SELECT coalesce(sum(size), 0) FROM shares
         WHERE id NOT IN (SELECT value FROM json_each(?))) WHERE key = 'used_bytes'`,
      liveShares
    );
    db.run(
      "DELETE FROM shares WHERE id NOT IN (SELECT value FROM json_each(?))",
      liveShares
    );
    db.run(
      "INSERT INTO jobs (kind, dueAt, payloadJson, attempts) VALUES ('share delete', ?, ?, 0)",
      now,
      JSON.stringify({ tokens: gone.map((row) => row.token) })
    );
  }
  const finished = live.imports.filter((row) => row.status !== "running");
  db.run(
    `UPDATE imports SET encryptedPassword = NULL, credentialExpiresAt = NULL, updatedAt = ?,
       status = coalesce((SELECT json_extract(value, '$.status') FROM json_each(?)
                          WHERE json_extract(value, '$.id') = imports.id), 'canceled')
     WHERE status = 'running'
       AND id NOT IN (SELECT json_extract(value, '$.id') FROM json_each(?)
                      WHERE json_extract(value, '$.status') = 'running')`,
    now,
    JSON.stringify(finished),
    JSON.stringify(live.imports)
  );
};

/**
 * Applies the live object's facts to a restored store, in the caller's transaction:
 *
 * - the Epoch becomes one above both, so every state a client holds from before is answered
 *   `cannotCalculateChanges` (ADR 0007), and every Mailbox's UIDVALIDITY rises (ADR 0035);
 * - the id marks (AUTOINCREMENT, and the Email, Thread and change counters) are raised to the
 *   live object's (and the dump's), so no id is given twice;
 * - the Push hubs are the live object's, which the activation then tells the new states;
 * - a `send` job runs only if the live object still had it queued: one it ran since the restored
 *   data was taken is not sent again, and the Submissions it finished take their live rows;
 * - the backup, blob reconcile and Share expiry jobs start afresh: the backup not before a day
 *   from now, so the day's dump is not overwritten; the other two at once, the reconcile to report
 *   drift against R2 and the expiry job to post the restored Shares' tokens to the Directory again.
 */
export const applyLive = (
  db: Db,
  live: LiveFacts,
  marks: Record<string, number> = {}
): LiveApplied => {
  const now = Date.now();
  putMeta(
    db,
    "epoch",
    Math.max(Number(meta(db, "epoch") ?? 0), live.epoch) + 1
  );
  raiseSequences(db, marks);
  raiseSequences(db, live.sequences);
  // Email and Thread ids come from meta counters, not AUTOINCREMENT: they rise the same way.
  for (const [key, value] of Object.entries(live.counters)) {
    if (COUNTERS.includes(key)) {
      putMeta(db, key, Math.max(Number(meta(db, key) ?? 0), value));
    }
  }
  // UIDs issued after the restored data was taken are issued again, so the Restore takes a change
  // id of its own, which no Change records, and every Mailbox takes it as its UIDVALIDITY: above any
  // it had, even after an earlier Restore with no write since (RFC 9051 §2.3.1.1, ADR 0035). Its
  // HIGHESTMODSEQ and size are recounted at the first IMAP read.
  const change = Number(meta(db, "change_counter") ?? 0) + 1;
  putMeta(db, "change_counter", change);
  db.run(
    "UPDATE mailboxes SET uidValidity = ?, highestModseq = NULL, totalSize = NULL",
    change
  );
  db.run("DELETE FROM do_subscribers");
  for (const hub of live.subscribers) {
    const names = Object.keys(hub);
    db.run(
      `INSERT INTO do_subscribers (${names.map(quote).join(", ")}) VALUES (${names.map(() => "?").join(", ")})`,
      ...names.map((name) => hub[name] ?? null)
    );
  }
  const sendsDropped = applySends(db, live);
  applyRevocations(db, live, now);
  // Not before tomorrow: the day's dump, the one restored from or the live object's of the day,
  // must not be overwritten by the restored store's.
  db.run(
    "UPDATE jobs SET payloadJson = '{}', dueAt = max(dueAt, ?) WHERE kind = 'backup'",
    now + 86_400_000
  );
  db.run(
    "UPDATE jobs SET payloadJson = '{}', dueAt = ? WHERE kind IN ('blob reconcile', 'share expiry')",
    now
  );
  db.run("DELETE FROM meta WHERE key = 'do_backup_counter'");
  const emails = Number(
    db.exec<{ n: number }>("SELECT count(*) AS n FROM emails")[0]?.n ?? 0
  );
  return {
    emailsDropped: Math.max(0, live.emails - emails),
    sendsDropped,
  };
};

/** R2 objects listed per page of the scan. */
const SCAN_PAGE = 500;

const emptyReport = (): RestoreReport => ({
  newer: 0,
  newerInbound: 0,
  recovered: 0,
  unreferenced: 0,
});

/** The hashes among `hashes` some live row of the store owns. */
const ownedHashes = (db: Db, hashes: readonly string[]): Set<string> => {
  const owned = new Set<string>();
  for (let start = 0; start < hashes.length; start += MAX_PARAMS / 2) {
    const chunk = hashes.slice(start, start + MAX_PARAMS / 2);
    const marks = chunk.map(() => "?").join(", ");
    for (const row of db.exec<{ hash: string }>(
      `SELECT hash FROM ${CONTENT_ROOTS} WHERE hash IN (${marks}) AND refcount > 0
       UNION SELECT hash FROM do_blob_holds WHERE hash IN (${marks})`,
      ...chunk,
      ...chunk
    )) {
      owned.add(row.hash);
    }
  }
  return owned;
};

/**
 * Puts one newer inbound message back: parsed as delivery parses it and filed into the Inbox
 * without Sieve, spam scoring or any reply, so nothing is sent again.
 */
const recover = async (
  db: Db,
  store: AccountStore,
  bucket: R2Bucket,
  object: R2Object,
  hash: string,
  alive: () => void
): Promise<boolean> => {
  const body = await bucket.get(object.key);
  if (!body) {
    return false;
  }
  const bytes = new Uint8Array(await body.arrayBuffer());
  // The build may have been given up while the message was read: nothing lands then.
  alive();
  const metadata = object.customMetadata ?? {};
  const { record } = parseDeliverySafe(
    bytes,
    { from: "", to: metadata.envelopeTo ?? "" },
    hash,
    metadata.receivedAt ?? object.uploaded.toISOString(),
    { trustAuth: true }
  );
  const delivered = db.transaction(() =>
    store.deliver(
      { ...record, envelopeFrom: "", envelopeTo: metadata.envelopeTo ?? "" },
      {
        inbound: true,
        keywords: [],
        mailboxIds: [store.mailboxIdByRole("inbox")],
      }
    )
  );
  return delivered.isOk() && delivered.value.created;
};

/** What a scan page reaches beyond the store: the bucket, and the held live object. */
export interface ScanHost {
  bucket: R2Bucket;
  accountId: string;
  /** Of `hashes`, those the live object's Emails reference: mail that still existed there. */
  liveReferenced: (hashes: string[]) => Promise<Set<string>>;
  /** Throws when the build was given up meanwhile. */
  alive: () => void;
}

/**
 * How the scan counts an object: one a row owns, or unreferenced and older than the dump, newer, or
 * newer and inbound, which the restore may put back.
 */
type Scanned = "owned" | "older" | "newer" | "inbound";

const classify = (
  object: R2Object,
  hash: string,
  owned: ReadonlySet<string>,
  build: RestoreBuild
): Scanned => {
  if (owned.has(hash) || object.customMetadata?.kind === "sieve") {
    return "owned";
  }
  if (object.uploaded.getTime() < build.since) {
    return "older";
  }
  return object.customMetadata?.envelopeTo ? "inbound" : "newer";
};

const tally = (report: RestoreReport, scanned: Scanned): void => {
  if (scanned === "owned") {
    return;
  }
  report.unreferenced += 1;
  if (scanned === "older") {
    return;
  }
  report.newer += 1;
  if (scanned === "inbound") {
    report.newerInbound += 1;
  }
};

/**
 * Counts a page's objects in order, putting back those `live` names. Each is parsed and stored
 * within one allowance a page (ADR 0047, ADR 0050), the first always; past it the count stops, and
 * the key of the last object counted is returned for the next call to list after.
 */
const countPage = async (
  [db, store, host]: [Db, AccountStore, ScanHost],
  objects: readonly { object: R2Object; hash: string; scanned: Scanned }[],
  live: ReadonlySet<string>,
  report: RestoreReport
): Promise<string | null> => {
  const parses = parseAllowance();
  let last = "";
  for (const { hash, object, scanned } of objects) {
    if (live.has(hash)) {
      if (takeParse(parses, object.size, true) === null) {
        return last;
      }
      // oxlint-disable-next-line no-await-in-loop -- one message read and stored at a time
      if (await recover(db, store, host.bucket, object, hash, host.alive)) {
        report.recovered += 1;
      }
    }
    tally(report, scanned);
    last = object.key;
  }
  return null;
};

/**
 * One page of the scan of `acct/<id>/` (its message objects only, not the subprefixes): counts the
 * objects no row references, and with `recoverNewer` puts back the newer inbound ones the held live
 * object still references (Emails it held; never mail a Sieve script rejected or discarded, a
 * refused delivery or mail deleted since, whose objects stay in R2 for a while). Returns the build
 * with its cursor and counts, and whether the listing ended.
 */
export const scanPage = async (
  db: Db,
  store: AccountStore,
  host: ScanHost,
  build: RestoreBuild
): Promise<{ build: RestoreBuild; done: boolean }> => {
  const prefix = `acct/${host.accountId}/`;
  const listing = await host.bucket.list({
    delimiter: "/",
    include: ["customMetadata"],
    limit: SCAN_PAGE,
    prefix,
    ...(build.scanCursor ? { cursor: build.scanCursor } : {}),
    ...(build.scanAfter ? { startAfter: build.scanAfter } : {}),
  });
  const objects = listing.objects.filter(
    (object) => !object.key.slice(prefix.length).includes("/")
  );
  const hashes = objects.map((object) => object.key.slice(prefix.length));
  const owned = ownedHashes(db, hashes);
  const scanned = objects.map((object, at) =>
    classify(object, hashes[at] ?? "", owned, build)
  );
  const inbound = hashes.filter((_hash, at) => scanned[at] === "inbound");
  const live =
    build.recoverNewer && inbound.length > 0
      ? await host.liveReferenced(inbound)
      : new Set<string>();
  const report = { ...(build.report ?? emptyReport()) };
  const stopped = await countPage(
    [db, store, host],
    objects.map((object, at) => ({
      hash: hashes[at] ?? "",
      object,
      scanned: scanned[at] ?? "owned",
    })),
    live,
    report
  );
  if (stopped !== null) {
    const { scanCursor: _cursor, ...rest } = build;
    return { build: { ...rest, report, scanAfter: stopped }, done: false };
  }
  const { scanAfter: _after, scanCursor: _cursor, ...rest } = build;
  return {
    build: {
      ...rest,
      report,
      ...(listing.truncated ? { scanCursor: listing.cursor } : {}),
    },
    done: !listing.truncated,
  };
};

/**
 * Lists every full-text row without an Email for the purge job and queues it (ADR 0046), rather
 * than deleting them here, unbounded: the rows a destroy left, and those a purge between a backup's
 * reads of `fts_docs` and `stale_fts` deleted from the store but not from the dump, which writes no
 * Change and so leaves the dump's counters equal. The rows are listed a window of ids at a time.
 */
const STALE_FTS_STEPS: readonly FinishStep[] = [
  {
    // An Email destroyed between the dumps of `emails` and `stale_fts` comes back, its rows with it.
    name: "staleBack",
    run: (db) => {
      db.run(
        "DELETE FROM stale_fts WHERE EXISTS (SELECT 1 FROM emails e WHERE e.id = stale_fts.rowid)"
      );
    },
  },
  {
    keys: EMAIL_KEYS,
    name: "staleList",
    run: (db, window) => {
      db.run(
        `INSERT OR IGNORE INTO stale_fts (rowid)
         SELECT rowid FROM fts_docs c WHERE ${within("c.rowid")}
           AND NOT EXISTS (SELECT 1 FROM emails e WHERE e.id = c.rowid)`,
        ...window
      );
    },
  },
  {
    name: "purgeJob",
    run: (db, _window, { now }) => {
      db.run(
        `INSERT INTO jobs (kind, dueAt, payloadJson) SELECT ?1, ?2, '{}'
         WHERE EXISTS (SELECT 1 FROM stale_fts) AND NOT EXISTS (SELECT 1 FROM jobs WHERE kind = ?1)`,
        FTS_PURGE_JOB,
        now
      );
    },
  },
];

/** The live object's facts, applied once with the dump's id marks (`applyLive`). */
const LIVE_STEP: FinishStep = {
  name: "live",
  run: (db, _window, context) => {
    if (!context.live) {
      throw new RestoreError("noLiveFacts");
    }
    context.applied = applyLive(db, context.live, context.sequences);
  },
};

/**
 * The repair a build needs: a dump that saw writes all of it, every other dump its history alone,
 * an undo's copy none. Every dump's history is bounded by its `oldest_change` and `tombstone_floor`
 * (`repairHistory`): a history prune writes no Change, so a dump whose only write was one has equal
 * Change counters.
 */
const repairsOf = (build: RestoreBuild): readonly FinishStep[] => {
  if (build.from !== "dump") {
    return [];
  }
  return dumpMoved(build)
    ? REPAIR_STEPS
    : [{ name: "history", run: repairHistory }];
};

/**
 * A restore's finish: the repair (`repairsOf`), the live facts applied, the stale full-text rows
 * listed, and the store must then hold every guard invariant but the sort keys, which read each
 * Email into memory and which whole rows cannot break (`INVARIANT_PAGES`).
 */
const finishSteps = (build: RestoreBuild): readonly FinishStep[] => [
  ...repairsOf(build),
  LIVE_STEP,
  ...STALE_FTS_STEPS,
  ...INVARIANT_PAGES,
];

/**
 * A build after a page that applied the live facts: their report, and an undo's data dated when
 * the object it replaced began serving, as it is the former object's, frozen then.
 */
const reported = (
  build: RestoreBuild,
  { applied, live }: FinishContext
): RestoreBuild => {
  if (!applied) {
    return build;
  }
  const report = { ...emptyReport(), sendsDropped: applied.sendsDropped };
  return build.from === "object"
    ? { ...build, report, since: live?.activatedAt ?? build.since }
    : { ...build, report };
};

/**
 * Where the finish goes on in `steps`, printed `print`: where it stood, if it stood in the same
 * steps. After a deploy that changed them it starts again from the first, or, once the live facts
 * were applied (they raise the Epoch and the change counter, so they apply once), from the step
 * after them. The repair converges to the same store run again, and the steps after the live facts
 * list and read only; the violations are counted again from there.
 */
const resumed = (
  at: FinishCursor | undefined,
  steps: readonly FinishStep[],
  print: string
): FinishCursor => {
  if (at?.steps === print) {
    return at;
  }
  return at?.lived
    ? { broken: 0, lived: true, step: steps.indexOf(LIVE_STEP) + 1 }
    : { broken: 0, step: 0 };
};

/** Whether the next page of a restore's finish applies the live facts, which the caller reads first. */
export const finishNeedsLive = (build: RestoreBuild): boolean => {
  const steps = finishSteps(build);
  return (
    steps[resumed(build.finish, steps, stepsPrint(steps)).step] === LIVE_STEP
  );
};

/**
 * One page of a restore's finish (`finishSteps`), in the caller's transaction: its next step over
 * one window of keys, or whole, and where the finish then stands. A reset during the page rolls it
 * back with its position, so the next alarm runs it again. After the last page a violation found
 * on any fails the restore with their count and the first; else the build moves to its scan.
 */
export const finishPage = (
  db: Db,
  build: RestoreBuild,
  context: FinishContext,
  /** Tests only: rows a window holds, for its key space's own. */
  rows?: number
): RestoreBuild => {
  const steps = finishSteps(build);
  const print = stepsPrint(steps);
  const at = resumed(build.finish, steps, print);
  const step = steps[at.step] as FinishStep;
  let window = EVERY_ID;
  let more = false;
  if (step.keys) {
    const after = at.after ?? step.keys.first;
    const upTo = windowEnd(db, step.keys, after, rows);
    window = [after, upTo];
    more = upTo !== step.keys.last;
  }
  const broken = runStep(db, step, window, context);
  const first = (at.first ?? broken[0])?.slice(0, 160);
  const finish: FinishCursor = {
    broken: at.broken + broken.length,
    step: more ? at.step : at.step + 1,
    ...(more ? { after: window[1] } : {}),
    ...(first === undefined ? {} : { first }),
    ...(at.lived || step === LIVE_STEP ? { lived: true as const } : {}),
    steps: print,
  };
  if (finish.step < steps.length) {
    return {
      ...(step === LIVE_STEP ? reported(build, context) : build),
      finish,
    };
  }
  if (finish.broken > 0) {
    throw new RestoreError(`invariants: ${finish.broken}, first ${first}`);
  }
  const { finish: _finish, sizes: _sizes, ...done } = build;
  return { ...done, stage: "scan" };
};

/**
 * `finishSteps` at once, in the caller's transaction: what the live facts changed, and the
 * violations, any of which fails the restore.
 */
export const finishBuild = (
  db: Db,
  build: RestoreBuild,
  live: LiveFacts,
  now: number,
  sizes: ReadonlyMap<string, number> = new Map()
): { broken: string[]; applied: LiveApplied } => {
  const context: FinishContext = {
    live,
    now,
    sequences: build.trailer?.sequences ?? {},
    sizes,
  };
  const broken = runWhole(db, finishSteps(build), context);
  return { applied: context.applied as LiveApplied, broken };
};
/** Of `hashes`, those an Email of this store (or a held one) references. */
export const referencedHashes = (
  db: Db,
  hashes: readonly string[]
): string[] => {
  const found: string[] = [];
  for (let start = 0; start < hashes.length; start += MAX_PARAMS / 2) {
    const chunk = hashes.slice(start, start + MAX_PARAMS / 2);
    const marks = chunk.map(() => "?").join(", ");
    found.push(
      ...db
        .exec<{ hash: string }>(
          `SELECT blobHash AS hash FROM emails WHERE blobHash IN (${marks})
           UNION SELECT blobHash FROM held_emails WHERE blobHash IN (${marks})`,
          ...chunk,
          ...chunk
        )
        .map((row) => row.hash)
    );
  }
  return found;
};
