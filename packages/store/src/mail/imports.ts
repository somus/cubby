// Import rows of the server-side pull import. The Account store wraps these in transactions and
// Change rows; the pull itself, the IMAP session and the credential's encryption are the Worker's.
import type { DeliveryRecord } from "@cubby/model";
import type { Db } from "@cubby/sql";

/**
 * An Import's state. `queued` until its first slice runs; `paused` by its User; `paused:quota` when
 * the Account reached its soft limit, until there is room for the message that did not fit. The
 * last three are final: the credential is gone by then.
 */
export type ImportStatus =
  | "queued"
  | "running"
  | "paused"
  | "paused:quota"
  | "completed"
  | "failed"
  | "canceled";

/** The statuses of an Import that still holds the Account's one Import slot and its credential. */
export const ACTIVE_IMPORT_STATUSES: readonly ImportStatus[] = [
  "queued",
  "running",
  "paused",
  "paused:quota",
];

/** Internal error type left while an import slice is outside the operation queue. */
export const IMPORT_SLICE_RUNNING = "sliceRunning";

/** One IMAP folder's progress, in import order. */
export interface ImportFolderProgress {
  /** The folder's path as the server lists it, decoded from modified UTF-7. */
  folder: string;
  /** The Mailbox its messages go to, once the slice that reached it resolved it. */
  mailboxId: string | null;
  /**
   * A view (Gmail's All Mail, Starred, Important): imported after every other folder, and a
   * duplicate found there adds no Mailbox to the Email already imported.
   */
  view: boolean;
  /** Imported into Junk, so new Emails get `$junk`. */
  junk: boolean;
  uidValidity: number | null;
  /** The highest UID handled; every UID at or below it in this UIDVALIDITY is done. */
  lastUid: number;
  /** Messages the folder held when it was last searched. */
  total: number;
  imported: number;
  duplicates: number;
  skipped: number;
  done: boolean;
}

/** A message the Import did not import, as `skippedMessages` keeps the first of them. */
export interface SkippedMessage {
  folder: string;
  uid: number;
  /** RFC822.SIZE as the server reported it, or the bytes received; null when unknown. */
  size: number | null;
  /** `tooLarge`, `deleted` (flagged `\Deleted` at the source) or `expunged` (gone meanwhile). */
  reason: string;
  subject: string | null;
}

/** How many skipped messages an Import names; the folder counts hold the rest. */
export const MAX_SKIPPED_LISTED = 100;

/** The last error, shown on the Import; `size` is what an `overQuota` pause waits room for. */
export interface ImportError {
  type: string;
  description: string;
  at: number;
  size?: number;
  /** How many slices in a row ended with this same error type. */
  repeats?: number;
  /** Internal: the visible error before the current slice's crash marker. */
  previousType?: string;
  /** Internal: its repeat count. */
  previousRepeats?: number;
}

/** Keeps the kill marker while successful progress resets its prior ordinary error streak. */
export const progressedImportError = (
  error: ImportError | null
): ImportError | null =>
  error?.type === IMPORT_SLICE_RUNNING
    ? {
        at: error.at,
        description: error.description,
        ...(error.repeats === undefined ? {} : { repeats: error.repeats }),
        type: error.type,
      }
    : null;

export interface ImportView {
  id: string;
  host: string;
  port: number;
  username: string;
  /** IMAP folder to Mailbox path (`/`-separated), or null to skip the folder. */
  folderMap: Record<string, string | null> | null;
  status: ImportStatus;
  progress: ImportFolderProgress[];
  /** The first `MAX_SKIPPED_LISTED` messages not imported. */
  skippedMessages: SkippedMessage[];
  error: ImportError | null;
  /** When the stored credential is deleted; null once it is gone. */
  credentialExpiresAt: number | null;
  /** Consecutive slices that failed, for the backoff. */
  failures: number;
  createdAt: number;
  updatedAt: number;
  completedAt: number | null;
  createdChange: number;
  updatedChange: number;
}

export interface ImportInput {
  id: string;
  host: string;
  port: number;
  username: string;
  /** The password sealed by the Worker; the store never sees it in the clear. */
  encryptedPassword: string;
  credentialExpiresAt: number;
  folderMap: Record<string, string | null> | null;
}

export interface ImportPatch {
  status?: ImportStatus;
  progress?: ImportFolderProgress[];
  skippedMessages?: SkippedMessage[];
  error?: ImportError | null;
  failures?: number;
}

/**
 * What a pulled message is matched by before its body is fetched (`AccountStore.heldImports`):
 * its metadata FETCH, normalized as the store keeps an Email's.
 */
export interface HeldMessage {
  messageId: string;
  /** RFC822.SIZE. */
  size: number;
  /** INTERNALDATE, as an ISO time. */
  receivedAt: string;
  /** The ENVELOPE's Subject, decoded and trimmed, whole. */
  subject: string | null;
  /** The ENVELOPE's Date, as an ISO time. */
  sentAt: string | null;
}

/** One fetched message of a folder, in UID order, for `AccountStore.commitImported`. */
export type ImportedMessage =
  | {
      uid: number;
      record: DeliveryRecord;
      keywords: readonly string[];
    }
  /**
   * A message whose body was not fetched because one Email of the Account matches it
   * (`AccountStore.heldImports`): a duplicate of that Email.
   */
  | { uid: number; held: HeldMessage }
  /** A message not imported: over the buffered limit, flagged `\Deleted`, or gone. */
  | {
      uid: number;
      skipped: string;
      size?: number | null;
      subject?: string | null;
    };

/**
 * What one commit did. It stops early at the soft limit (`overQuota`), and before a message matched
 * without its body that no single Email matches any more.
 */
export interface ImportCommit {
  /** Messages handled, a prefix of the batch. */
  handled: number;
  created: number;
  duplicates: number;
  /** Duplicates whose folder's Mailbox was added to the Email already imported. */
  merged: number;
  skipped: number;
  /** Bytes of the first message that did not fit, when the commit stopped at the soft limit. */
  overQuota: number | null;
  /** The Import's status after the commit: a User's pause or cancel stops the slice. */
  status: ImportStatus;
}

export interface ImportRow {
  id: string;
  host: string;
  port: number;
  username: string;
  encryptedPassword: string | null;
  credentialExpiresAt: number | null;
  folderMapJson: string | null;
  status: string;
  progressJson: string;
  skippedJson: string;
  errorJson: string | null;
  failures: number;
  createdAt: number;
  updatedAt: number;
  completedAt: number | null;
  createdChange: number;
  updatedChange: number;
}

export const importView = (row: ImportRow): ImportView => ({
  completedAt: row.completedAt,
  createdAt: row.createdAt,
  createdChange: row.createdChange,
  credentialExpiresAt:
    row.encryptedPassword === null ? null : row.credentialExpiresAt,
  error:
    row.errorJson === null ? null : (JSON.parse(row.errorJson) as ImportError),
  failures: row.failures,
  folderMap:
    row.folderMapJson === null
      ? null
      : (JSON.parse(row.folderMapJson) as Record<string, string | null>),
  host: row.host,
  id: row.id,
  port: row.port,
  progress: JSON.parse(row.progressJson) as ImportFolderProgress[],
  skippedMessages: JSON.parse(row.skippedJson) as SkippedMessage[],
  status: row.status as ImportStatus,
  updatedAt: row.updatedAt,
  updatedChange: row.updatedChange,
  username: row.username,
});

export const importRow = (db: Db, id: string): ImportRow | undefined =>
  db.exec<ImportRow>("SELECT * FROM imports WHERE id = ?", id)[0];

export const isActiveImport = (status: string): boolean =>
  (ACTIVE_IMPORT_STATUSES as readonly string[]).includes(status);

/** Writes the row's mutable columns; a final status deletes the credential with it. */
export const writeImport = (
  db: Db,
  changeId: number,
  now: number,
  current: ImportView,
  patch: ImportPatch
): void => {
  const status = patch.status ?? current.status;
  const final = !isActiveImport(status);
  const error = patch.error === undefined ? current.error : patch.error;
  db.run(
    `UPDATE imports SET status = ?, progressJson = ?, skippedJson = ?, errorJson = ?, failures = ?, updatedAt = ?,
       completedAt = CASE WHEN ? THEN coalesce(completedAt, ?) ELSE NULL END,
       encryptedPassword = CASE WHEN ? THEN NULL ELSE encryptedPassword END,
       credentialExpiresAt = CASE WHEN ? THEN NULL ELSE credentialExpiresAt END,
       updatedChange = ? WHERE id = ?`,
    status,
    JSON.stringify(patch.progress ?? current.progress),
    JSON.stringify(patch.skippedMessages ?? current.skippedMessages),
    error === null ? null : JSON.stringify(error),
    patch.failures ?? current.failures,
    now,
    Number(final),
    now,
    Number(final),
    Number(final),
    changeId,
    current.id
  );
};
