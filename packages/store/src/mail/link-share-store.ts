// The AccountStore's Shares: expiring public links to a copied blob.
import {
  Forbidden,
  InvalidProperties,
  NotFound,
  OverQuota,
  Result,
} from "@cubby/result";

import { isUnsignedInt, readSettings, usedBytes } from "../core/account-store";
import type { StoreContext } from "../core/context";
import { mutate } from "../core/transaction";

export interface ShareView {
  id: string;
  blobHash: string;
  token: string;
  name: string;
  type: string;
  size: number;
  expiresAt: number;
  maxDownloads: number | null;
  downloadCount: number;
  createdAt: number;
  createdChange: number;
  updatedChange: number;
}

export interface ShareInput {
  id: string;
  blobHash: string;
  token: string;
  name: string;
  type: string;
  size: number;
  expiresAt: number;
  maxDownloads?: number | null;
}

export interface SharePatch {
  name?: string;
  type?: string;
  expiresAt?: number;
  maxDownloads?: number | null;
}

export const listShares = (ctx: StoreContext): ShareView[] =>
  ctx.db.exec<ShareView>("SELECT * FROM shares ORDER BY id");

export const getShare = (ctx: StoreContext, id: string): ShareView | null =>
  ctx.db.exec<ShareView>("SELECT * FROM shares WHERE id = ?", id)[0] ?? null;

export const createShare = (
  ctx: StoreContext,
  input: ShareInput
): Result<void, InvalidProperties | OverQuota> =>
  mutate(ctx, (tx): Result<void, InvalidProperties | OverQuota> => {
    if (
      input.id.length === 0 ||
      input.token.length === 0 ||
      input.blobHash.length === 0 ||
      input.name.length === 0 ||
      input.type.length === 0 ||
      !isUnsignedInt(input.size) ||
      !Number.isSafeInteger(input.expiresAt) ||
      input.expiresAt <= tx.now ||
      (input.maxDownloads !== undefined &&
        input.maxDownloads !== null &&
        (!Number.isSafeInteger(input.maxDownloads) || input.maxDownloads < 0))
    ) {
      return Result.err(new InvalidProperties({ properties: ["share"] }));
    }
    if (
      getShare(ctx, input.id) ||
      ctx.db.exec("SELECT 1 FROM shares WHERE token = ?", input.token).length >
        0
    ) {
      return Result.err(new InvalidProperties({ properties: ["id", "token"] }));
    }
    // Expired rows awaiting the expiry job do not count against the active Share limit.
    const [count] = ctx.db.exec<{ n: number }>(
      "SELECT count(*) AS n FROM shares WHERE expiresAt > ?",
      tx.now
    );
    if ((count?.n ?? 0) >= readSettings(ctx).shareLimit) {
      return Result.err(new OverQuota({ description: "share limit exceeded" }));
    }
    if (usedBytes(ctx) + input.size > readSettings(ctx).quotaSoftBytes) {
      return Result.err(
        new OverQuota({ description: "storage quota exceeded" })
      );
    }
    const change = tx.changeId();
    ctx.db.run(
      `INSERT INTO shares
          (id, blobHash, token, name, type, size, expiresAt, maxDownloads,
           downloadCount, createdAt, createdChange, updatedChange)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?)`,
      input.id,
      input.blobHash,
      input.token,
      input.name,
      input.type,
      input.size,
      input.expiresAt,
      input.maxDownloads ?? null,
      tx.now,
      change,
      change
    );
    tx.usedBytesDelta += input.size;
    tx.record("Share", input.id, "created");
    return Result.ok();
  });

export const updateShare = (
  ctx: StoreContext,
  id: string,
  patch: SharePatch
): Result<void, NotFound | InvalidProperties> =>
  mutate(ctx, (tx): Result<void, NotFound | InvalidProperties> => {
    const current = getShare(ctx, id);
    if (!current) {
      return Result.err(new NotFound({ description: `Share ${id} not found` }));
    }
    const next = {
      expiresAt: patch.expiresAt ?? current.expiresAt,
      maxDownloads:
        patch.maxDownloads === undefined
          ? current.maxDownloads
          : patch.maxDownloads,
      name: patch.name ?? current.name,
      type: patch.type ?? current.type,
    };
    if (
      next.name.length === 0 ||
      next.type.length === 0 ||
      !Number.isSafeInteger(next.expiresAt) ||
      (next.maxDownloads !== null &&
        (!Number.isSafeInteger(next.maxDownloads) || next.maxDownloads < 0))
    ) {
      return Result.err(new InvalidProperties({ properties: ["share"] }));
    }
    if (
      next.name === current.name &&
      next.type === current.type &&
      next.expiresAt === current.expiresAt &&
      next.maxDownloads === current.maxDownloads
    ) {
      return Result.ok();
    }
    ctx.db.run(
      "UPDATE shares SET name = ?, type = ?, expiresAt = ?, maxDownloads = ? WHERE id = ?",
      next.name,
      next.type,
      next.expiresAt,
      next.maxDownloads,
      id
    );
    tx.record("Share", id, "updated");
    return Result.ok();
  });

export const destroyShare = (
  ctx: StoreContext,
  id: string
): Result<void, NotFound> =>
  mutate(ctx, (tx): Result<void, NotFound> => {
    const current = getShare(ctx, id);
    if (!current) {
      return Result.err(new NotFound({ description: `Share ${id} not found` }));
    }
    ctx.db.run("DELETE FROM shares WHERE id = ?", id);
    tx.usedBytesDelta -= current.size;
    tx.record("Share", id, "destroyed");
    return Result.ok();
  });

export const recordShareDownload = (
  ctx: StoreContext,
  id: string
): Result<void, NotFound | Forbidden> =>
  mutate(ctx, (tx): Result<void, NotFound | Forbidden> => {
    const share = getShare(ctx, id);
    if (!share) {
      return Result.err(new NotFound({ description: `Share ${id} not found` }));
    }
    if (
      share.expiresAt <= tx.now ||
      (share.maxDownloads !== null && share.downloadCount >= share.maxDownloads)
    ) {
      return Result.err(
        new Forbidden({ description: "the Share is no longer available" })
      );
    }
    ctx.db.run(
      "UPDATE shares SET downloadCount = downloadCount + 1 WHERE id = ?",
      id
    );
    tx.record("Share", id, "updated");
    return Result.ok();
  });
