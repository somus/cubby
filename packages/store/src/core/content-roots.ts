// The tables whose rows own a content object `acct/<id>/<hash>`.
// The blob delete job and the blob reconcile both read the roots through this one list, so a new
// root is either added here or recognised by neither.

/** Every content-root table; each has `hash`, `size`, `refcount` and `deleteAfter` columns. */
export const CONTENT_ROOT_TABLES = [
  "blobs",
  "submission_blobs",
  "sieve_blobs",
] as const;

/**
 * A subquery with one row per root row (`hash`, `size`, `refcount`, `deleteAfter`), for use as
 * `FROM ${CONTENT_ROOTS} r`. SQLite pushes a `WHERE` on `hash` into each arm, so each table is still
 * read through its primary key.
 */
export const CONTENT_ROOTS = `(${CONTENT_ROOT_TABLES.map(
  (table) => `SELECT hash, size, refcount, deleteAfter FROM ${table}`
).join(" UNION ALL ")})`;

/** Position in the deletion indexes; ties are ordered by hash (the WITHOUT ROWID primary key). */
export interface BlobDeletionCursor {
  deleteAfter: number;
  hash: string;
}
