// The AccountStore's blob lifecycle: references, grace and the blob delete job's reads and
// confirmations.
import { Result } from "@cubby/result";

import { BLOB_GRACE_MS, releaseShareBlob } from "../mail/write-steps";
import { readSettings } from "./account-store";
import { CONTENT_ROOTS, CONTENT_ROOT_TABLES } from "./content-roots";
import type { BlobDeletionCursor } from "./content-roots";
import { DESTROY_SLICE } from "./context";
import type { StoreContext } from "./context";
import { mutate } from "./transaction";

/**
 * SQL: the `blobs` row of `outer`'s hash is unreferenced and its sole content root, so the blob
 * delete job takes it, and a sharee's shadow of it waits for that delete (`purgeShareBlobs`).
 * Another root keeps the blob, whatever its state, so the shadow does not wait on it.
 */
const soleUnreferencedBlob = (outer: string): string => {
  const others = CONTENT_ROOT_TABLES.filter((table) => table !== "blobs").map(
    (table) => `AND NOT EXISTS (SELECT 1 FROM ${table} x WHERE x.hash = b.hash)`
  );
  return `EXISTS (SELECT 1 FROM blobs b WHERE b.hash = ${outer}.hash AND b.refcount = 0 ${others.join(" ")})`;
};

export const storedParts = (
  ctx: StoreContext,
  hashes: readonly string[]
): Map<string, { parts: number; messages: boolean }> => {
  const rows = ctx.db.exec<{
    blobHash: string;
    parts: number;
    messages: number;
  }>(
    `SELECT blobHash,
         max((length(bodyStructureJson) - length(replace(bodyStructureJson, '"subParts":', ''))) / 11) AS parts,
         max(instr(bodyStructureJson, '"message/rfc822"') > 0) AS messages
       FROM emails WHERE blobHash IN (SELECT value FROM json_each(?)) GROUP BY blobHash`,
    JSON.stringify(hashes)
  );
  return new Map(
    rows.map((row) => [
      row.blobHash,
      { messages: row.messages === 1, parts: row.parts },
    ])
  );
};

export const blobStatus = (
  ctx: StoreContext,
  hash: string
): "referenced" | "unreferenced" | null => {
  const rows = ctx.db.exec<{ refcount: number }>(
    `SELECT refcount FROM ${CONTENT_ROOTS} WHERE hash = ?`,
    hash
  );
  if (rows.length === 0) {
    return null;
  }
  return rows.some((row) => row.refcount > 0) ? "referenced" : "unreferenced";
};

export const canDeleteBlob = (
  ctx: StoreContext,
  hash: string,
  now: number = ctx.now()
): boolean => {
  const rows = ctx.db.exec<{
    refcount: number;
    deleteAfter: number | null;
  }>(`SELECT refcount, deleteAfter FROM ${CONTENT_ROOTS} WHERE hash = ?`, hash);
  return (
    rows.length > 0 &&
    rows.every(
      (row) =>
        row.refcount === 0 && row.deleteAfter !== null && row.deleteAfter <= now
    )
  );
};

/**
 * Removes the sharees' shadow blobs whose grace period has passed, their charges with them, as the
 * blob delete job does a blob and its bytes. A shadow whose blob is unreferenced and the hash's
 * sole content root waits for the blob's own delete, which comes later in the pass, or in a later
 * one after an R2 failure: a create in between revives both, as it would the blob of bytes only the
 * sharee held.
 */
const purgeShareBlobs = (ctx: StoreContext, now: number): void => {
  // One probe when none is due, as nearly always, rather than a transaction's bookkeeping.
  if (
    ctx.db.exec(
      `SELECT 1 FROM share_blobs s WHERE deleteAfter <= ?
           AND NOT ${soleUnreferencedBlob("s")} LIMIT 1`,
      now
    ).length === 0
  ) {
    return;
  }
  mutate(ctx, (tx): Result<void, never> => {
    for (const row of ctx.db.exec<{ charge: number }>(
      `DELETE FROM share_blobs WHERE deleteAfter <= ? AND refcount = 0
           AND NOT ${soleUnreferencedBlob("share_blobs")} RETURNING charge`,
      now
    )) {
      tx.usedBytesDelta -= row.charge;
    }
    return Result.ok();
  }).unwrap();
};

export const purgeContentBlobs = (
  ctx: StoreContext,
  now: number = ctx.now(),
  after?: BlobDeletionCursor
): { hashes: string[]; cursor: BlobDeletionCursor | null } => {
  if (after === undefined) {
    purgeShareBlobs(ctx, now);
  }
  const rows = ctx.db.exec<BlobDeletionCursor & { eligible: number }>(
    `WITH candidates AS MATERIALIZED (
         SELECT hash, deleteAfter FROM ${CONTENT_ROOTS}
         WHERE deleteAfter <= ? AND (deleteAfter, hash) > (?, ?)
         ORDER BY deleteAfter, hash LIMIT 100
       )
       SELECT hash, deleteAfter, NOT EXISTS (
         SELECT 1 FROM ${CONTENT_ROOTS} r WHERE r.hash = candidates.hash
           AND (r.refcount <> 0 OR r.deleteAfter IS NULL OR r.deleteAfter > ?)
       ) AS eligible
       FROM candidates ORDER BY deleteAfter, hash`,
    now,
    after?.deleteAfter ?? Number.MIN_SAFE_INTEGER,
    // '' sorts before every hash, so a pass without a cursor starts at the first due row.
    after?.hash ?? "",
    now
  );
  const last = rows.at(-1);
  return {
    cursor:
      rows.length === 100 && last
        ? { deleteAfter: last.deleteAfter, hash: last.hash }
        : null,
    hashes: [
      ...new Set(rows.filter((row) => row.eligible).map((row) => row.hash)),
    ],
  };
};

export const purgeHeld = (
  ctx: StoreContext,
  limit: number = DESTROY_SLICE
): {
  more: boolean;
  released: number;
} => {
  if (readSettings(ctx).hold) {
    return { more: false, released: 0 };
  }
  return ctx.db.transaction(() => {
    const rows = ctx.db.exec<{
      blobHash: string;
      emailId: number;
      shareCreated: number | null;
    }>(
      "SELECT emailId, blobHash, shareCreated FROM held_emails ORDER BY emailId LIMIT ?",
      limit
    );
    for (const row of rows) {
      ctx.db.run(
        `UPDATE blobs SET refcount = refcount - 1,
             deleteAfter = CASE WHEN refcount = 1 THEN ? ELSE deleteAfter END
           WHERE hash = ?`,
        ctx.now() + BLOB_GRACE_MS,
        row.blobHash
      );
      if (row.shareCreated) {
        releaseShareBlob(ctx, row.blobHash, ctx.now());
      }
    }
    const last = rows.at(-1);
    if (last) {
      ctx.db.run("DELETE FROM held_emails WHERE emailId <= ?", last.emailId);
    }
    return { more: rows.length === limit, released: rows.length };
  });
};

export const retainUnreferencedBlob = (
  ctx: StoreContext,
  hash: string,
  size: number,
  deleteAfter: number
): boolean =>
  mutate(ctx, (tx): Result<boolean, never> => {
    if (ctx.db.exec("SELECT 1 FROM blobs WHERE hash = ?", hash).length > 0) {
      return Result.ok(false);
    }
    ctx.db.run(
      "INSERT INTO blobs (hash, size, refcount, deleteAfter) VALUES (?, ?, 0, ?)",
      hash,
      size,
      deleteAfter
    );
    if (
      ctx.db.exec(
        `SELECT 1 FROM submission_blobs WHERE hash = ?
           UNION ALL SELECT 1 FROM sieve_blobs WHERE hash = ?`,
        hash,
        hash
      ).length === 0
    ) {
      tx.usedBytesDelta += size;
    }
    return Result.ok(true);
  }).unwrap();

export const confirmBlobDeleted = (
  ctx: StoreContext,
  hash: string,
  now: number = ctx.now()
): boolean =>
  mutate(ctx, (tx): Result<boolean, never> => {
    const rows = ctx.db.exec<{ size: number }>(
      `SELECT size FROM ${CONTENT_ROOTS} WHERE hash = ?`,
      hash
    );
    if (!canDeleteBlob(ctx, hash, now)) {
      return Result.ok(false);
    }
    for (const table of CONTENT_ROOT_TABLES) {
      ctx.db.run(`DELETE FROM ${table} WHERE hash = ?`, hash);
    }
    tx.usedBytesDelta -= Math.max(...rows.map((row) => row.size));
    return Result.ok(true);
  }).unwrap();
