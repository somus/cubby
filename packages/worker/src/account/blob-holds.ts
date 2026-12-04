import type { AccountStore, Db } from "@cubby/store";

import { DAY, HOUR } from "./persistence";

/**
 * Message objects that jobs, not Emails, keep alive (ADR 0003,
 * docs/adr/0003-per-account-blob-prefix-and-refcount.md).
 *
 * A system send holds its assembled MIME in `do_blob_holds`; a Sieve `redirect` holds its inbound
 * object until assembly is persisted. The blob delete job skips held hashes. When the job ends, the
 * hold is released; if nothing else holds or references the hash, a refcount-0 `blobs` row due in
 * an hour makes the object eligible for deletion (`AccountStore.retainUnreferencedBlob`).
 *
 * The delete job also records each hash it removes in `do_deleted_blobs` for a day, and renews the
 * mark when a delete fails or times out, as R2 may still apply it (ADR 0039). The inbound
 * Worker writes the object before it calls `deliver`, and a delete that ran in between would leave
 * the new Email without bytes, so a delivery of a recently deleted hash answers `repairBlob: true`
 * and the Worker writes the bytes again.
 */
export const holdBlob = (
  db: Db,
  jobId: number,
  hash: string,
  size: number
): void => {
  db.run(
    "INSERT OR REPLACE INTO do_blob_holds (jobId, hash, size) VALUES (?, ?, ?)",
    jobId,
    hash,
    size
  );
};

export const releaseBlobHold = (
  db: Db,
  store: AccountStore,
  jobId: number,
  now: number
): void => {
  const [hold] = db.exec<{ hash: string; size: number }>(
    "SELECT hash, size FROM do_blob_holds WHERE jobId = ?",
    jobId
  );
  if (!hold) {
    return;
  }
  db.transaction(() => {
    db.run("DELETE FROM do_blob_holds WHERE jobId = ?", jobId);
    if (
      db.exec("SELECT 1 FROM do_blob_holds WHERE hash = ? LIMIT 1", hold.hash)
        .length === 0
    ) {
      store.retainUnreferencedBlob(hold.hash, hold.size, now + HOUR);
    }
  });
};

export const blobHeld = (db: Db, hash: string): boolean =>
  db.exec("SELECT 1 FROM do_blob_holds WHERE hash = ? LIMIT 1", hash).length >
  0;

export const markBlobDeleted = (db: Db, hash: string, now: number): void => {
  db.run(
    "INSERT OR REPLACE INTO do_deleted_blobs (hash, deletedAt) VALUES (?, ?)",
    hash,
    now
  );
};

export const recentlyDeleted = (db: Db, hash: string, now: number): boolean =>
  db.exec(
    "SELECT 1 FROM do_deleted_blobs WHERE hash = ? AND deletedAt > ?",
    hash,
    now - DAY
  ).length > 0;

/**
 * Whether the blob delete job removed the object of a prepared message since its preparation
 * revived the hash's row (`revivedSince`): the row is gone, or the job marked the hash deleted at
 * or after then. The put may have landed before the delete, so the commit must not count a
 * reference to it (`AccountBinding.revivedDeleted`).
 */
export const revivedDeleted = (
  db: Db,
  store: AccountStore,
  message: { hash: string; revivedSince?: number }
): boolean =>
  message.revivedSince !== undefined &&
  (store.blobStatus(message.hash) === null ||
    db.exec(
      "SELECT 1 FROM do_deleted_blobs WHERE hash = ? AND deletedAt >= ?",
      message.hash,
      message.revivedSince
    ).length > 0);

export const pruneDeletedBlobs = (db: Db, now: number): void => {
  db.run("DELETE FROM do_deleted_blobs WHERE deletedAt <= ?", now - DAY);
};

/**
 * Objects an Email/import wrote before its commits (`prepareImports`) that no root holds once the
 * request is done, after a refused creation or a failed request: each gets a refcount-0 `blobs` row
 * due in an hour, as an unstored inbound message does, so the blob delete job removes it unless a
 * later creation references it first.
 */
export const retainUnheld = (
  db: Db,
  store: AccountStore,
  written: readonly { hash: string; size: number }[],
  now: number
): void => {
  for (const { hash, size } of written) {
    if (store.blobStatus(hash) === null && !blobHeld(db, hash)) {
      store.retainUnreferencedBlob(hash, size, now + HOUR);
    }
  }
};
