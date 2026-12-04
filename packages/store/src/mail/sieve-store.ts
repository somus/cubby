// The AccountStore's Sieve scripts, their blobs, and the duplicate and notification state Sieve
// keeps.
import {
  InvalidProperties,
  NotFound,
  Panic,
  Result,
  SieveIsActive,
} from "@cubby/result";
import type { SqlValue } from "@cubby/sql";

import { isUnsignedInt } from "../core/account-store";
import type { StoreContext } from "../core/context";
import { parseId } from "../core/object-ids";
import { mutate } from "../core/transaction";
import type { Tx } from "../core/tx";
import { HOUR_MS } from "../submission/mdn-store";
import { encoder } from "./mailbox-store";
import { NOTIFY_HOURLY_CAP } from "./sieve-policy";
import { BLOB_GRACE_MS } from "./write-steps";

export const MAX_SIEVE_SCRIPTS = 10;

const MAX_SIEVE_BYTES = 64 * 1024;

export interface SieveScriptView {
  id: string;
  name: string;
  scriptText: string;
  blobHash: string | null;
  blobSize: number;
  astJson: string;
  isActive: boolean;
  createdChange: number;
  updatedChange: number;
}

export interface SieveScriptInput {
  name: string;
  scriptText: string;
  /** The content hash of the stored source; every script has one. */
  blobHash: string;
  blobSize: number;
  astJson: string;
  isActive?: boolean;
}

export interface SieveScriptPatch {
  name?: string;
  scriptText?: string;
  blobHash?: string;
  blobSize?: number;
  astJson?: string;
}

const retainSieveBlob = (
  ctx: StoreContext,
  tx: Tx,
  hash: string | null,
  size: number
): void => {
  if (hash === null) {
    return;
  }
  const [row] = ctx.db.exec<{ refcount: number }>(
    "SELECT refcount FROM sieve_blobs WHERE hash = ?",
    hash
  );
  if (row) {
    ctx.db.run(
      "UPDATE sieve_blobs SET refcount = refcount + 1, deleteAfter = NULL WHERE hash = ?",
      hash
    );
    return;
  }
  ctx.db.run(
    "INSERT INTO sieve_blobs (hash, size, refcount, deleteAfter) VALUES (?, ?, 1, NULL)",
    hash,
    size
  );
  if (
    ctx.db.exec("SELECT 1 FROM blobs WHERE hash = ?", hash).length === 0 &&
    ctx.db.exec("SELECT 1 FROM submission_blobs WHERE hash = ?", hash)
      .length === 0
  ) {
    tx.usedBytesDelta += size;
  }
};

const releaseSieveBlob = (
  ctx: StoreContext,
  tx: Tx,
  hash: string | null
): void => {
  if (hash === null) {
    return;
  }
  ctx.db.run(
    `UPDATE sieve_blobs SET refcount = refcount - 1,
         deleteAfter = CASE WHEN refcount = 1 THEN ? ELSE deleteAfter END
       WHERE hash = ?`,
    tx.now + BLOB_GRACE_MS,
    hash
  );
};

/** The scripts `where` selects, in id order; the active one and one by id are single-row reads. */
const sieveScripts = (
  ctx: StoreContext,
  where = "",
  ...params: SqlValue[]
): SieveScriptView[] =>
  ctx.db
    .exec<{
      id: number;
      name: string;
      scriptText: string;
      blobHash: string | null;
      blobSize: number | null;
      astJson: string;
      isActive: number;
      createdChange: number;
      updatedChange: number;
    }>(
      `SELECT s.*, b.size AS blobSize FROM sieve_scripts s
         LEFT JOIN sieve_blobs b ON b.hash = s.blobHash ${where} ORDER BY s.id`,
      ...params
    )
    .map((row) => ({
      astJson: row.astJson,
      blobHash: row.blobHash,
      blobSize: row.blobSize ?? 0,
      createdChange: row.createdChange,
      id: String(row.id),
      isActive: row.isActive === 1,
      name: row.name,
      scriptText: row.scriptText,
      updatedChange: row.updatedChange,
    }));

export const listSieveScripts = (ctx: StoreContext): SieveScriptView[] =>
  sieveScripts(ctx);

export const getSieveScript = (
  ctx: StoreContext,
  id: string
): SieveScriptView | null => {
  const parsed = parseId(id);
  return parsed === null
    ? null
    : (sieveScripts(ctx, "WHERE s.id = ?", parsed)[0] ?? null);
};

export const activeScript = (ctx: StoreContext): SieveScriptView | null =>
  sieveScripts(ctx, "WHERE s.isActive = 1")[0] ?? null;

const validateSieve = (
  input: Pick<SieveScriptInput, "blobSize" | "name" | "scriptText">
): Result<void, InvalidProperties> => {
  if (input.name.trim() === "" || encoder.encode(input.name).length > 512) {
    return Result.err(new InvalidProperties({ properties: ["name"] }));
  }
  if (encoder.encode(input.scriptText).length > MAX_SIEVE_BYTES) {
    return Result.err(
      new InvalidProperties({
        description: `script exceeds ${MAX_SIEVE_BYTES} bytes`,
        properties: ["script"],
      })
    );
  }
  if (!isUnsignedInt(input.blobSize)) {
    return Result.err(new InvalidProperties({ properties: ["blobSize"] }));
  }
  return Result.ok();
};

export const createSieveScript = (
  ctx: StoreContext,
  input: SieveScriptInput
): Result<string, InvalidProperties> =>
  mutate(ctx, (tx): Result<string, InvalidProperties> => {
    const valid = validateSieve(input);
    if (valid.isErr()) {
      return valid;
    }
    if (input.blobHash.length === 0) {
      return Result.err(new InvalidProperties({ properties: ["blobHash"] }));
    }
    const [count] = ctx.db.exec<{ n: number }>(
      "SELECT count(*) AS n FROM sieve_scripts"
    );
    if ((count?.n ?? 0) >= MAX_SIEVE_SCRIPTS) {
      return Result.err(
        new InvalidProperties({
          description: `at most ${MAX_SIEVE_SCRIPTS} Sieve scripts are allowed`,
          properties: ["name"],
        })
      );
    }
    if (
      ctx.db.exec("SELECT 1 FROM sieve_scripts WHERE name = ?", input.name)
        .length > 0
    ) {
      return Result.err(
        new InvalidProperties({
          description: "a Sieve script already has this name",
          properties: ["name"],
        })
      );
    }
    const change = tx.changeId();
    if (input.isActive === true) {
      for (const row of ctx.db.exec<{ id: number }>(
        "SELECT id FROM sieve_scripts WHERE isActive = 1"
      )) {
        ctx.db.run(
          "UPDATE sieve_scripts SET isActive = 0 WHERE id = ?",
          row.id
        );
        tx.record("SieveScript", row.id, "updated");
      }
    }
    retainSieveBlob(ctx, tx, input.blobHash, input.blobSize);
    const [inserted] = ctx.db.exec<{ id: number }>(
      `INSERT INTO sieve_scripts
          (name, blobHash, scriptText, astJson, isActive, createdChange, updatedChange)
         VALUES (?, ?, ?, ?, ?, ?, ?) RETURNING id`,
      input.name,
      input.blobHash,
      input.scriptText,
      input.astJson,
      Number(input.isActive === true),
      change,
      change
    );
    if (!inserted) {
      throw new Panic({ message: "Sieve script insert returned no id" });
    }
    const { id } = inserted;
    tx.record("SieveScript", id, "created");
    return Result.ok(String(id));
  });

export const updateSieveScript = (
  ctx: StoreContext,
  id: string,
  patch: SieveScriptPatch
): Result<void, NotFound | InvalidProperties> =>
  mutate(ctx, (tx): Result<void, NotFound | InvalidProperties> => {
    const current = getSieveScript(ctx, id);
    if (!current) {
      return Result.err(
        new NotFound({ description: `Sieve script ${id} not found` })
      );
    }
    const next = {
      astJson: patch.astJson ?? current.astJson,
      blobHash:
        patch.blobHash === undefined ? current.blobHash : patch.blobHash,
      blobSize: patch.blobSize ?? current.blobSize,
      name: patch.name ?? current.name,
      scriptText: patch.scriptText ?? current.scriptText,
    };
    const valid = validateSieve(next);
    if (valid.isErr()) {
      return valid;
    }
    const [clash] = ctx.db.exec<{ id: number }>(
      "SELECT id FROM sieve_scripts WHERE name = ? AND id <> ?",
      next.name,
      Number(current.id)
    );
    if (clash) {
      return Result.err(new InvalidProperties({ properties: ["name"] }));
    }
    if (
      next.blobHash === current.blobHash &&
      next.blobSize !== current.blobSize
    ) {
      return Result.err(new InvalidProperties({ properties: ["blobSize"] }));
    }
    if (
      next.name === current.name &&
      next.scriptText === current.scriptText &&
      next.blobHash === current.blobHash &&
      next.blobSize === current.blobSize &&
      next.astJson === current.astJson
    ) {
      return Result.ok();
    }
    if (next.blobHash !== current.blobHash) {
      releaseSieveBlob(ctx, tx, current.blobHash);
      retainSieveBlob(ctx, tx, next.blobHash, next.blobSize);
    }
    ctx.db.run(
      "UPDATE sieve_scripts SET name = ?, scriptText = ?, blobHash = ?, astJson = ? WHERE id = ?",
      next.name,
      next.scriptText,
      next.blobHash,
      next.astJson,
      Number(current.id)
    );
    tx.record("SieveScript", current.id, "updated");
    return Result.ok();
  });

export const cacheSieveAst = (
  ctx: StoreContext,
  id: string,
  astJson: string
): void => {
  ctx.db.run(
    "UPDATE sieve_scripts SET astJson = ? WHERE id = ?",
    astJson,
    Number(id)
  );
};

export const abandonSieveBlob = (
  ctx: StoreContext,
  hash: string,
  size: number
): void => {
  mutate(ctx, (tx): Result<void, never> => {
    if (
      ctx.db.exec("SELECT 1 FROM sieve_blobs WHERE hash = ?", hash).length > 0
    ) {
      return Result.ok();
    }
    ctx.db.run(
      "INSERT INTO sieve_blobs (hash, size, refcount, deleteAfter) VALUES (?, ?, 0, ?)",
      hash,
      size,
      tx.now + BLOB_GRACE_MS
    );
    if (
      ctx.db.exec("SELECT 1 FROM blobs WHERE hash = ?", hash).length === 0 &&
      ctx.db.exec("SELECT 1 FROM submission_blobs WHERE hash = ?", hash)
        .length === 0
    ) {
      tx.usedBytesDelta += size;
    }
    return Result.ok();
  }).unwrap();
};

export const destroySieveScript = (
  ctx: StoreContext,
  id: string
): Result<void, NotFound | SieveIsActive> =>
  mutate(ctx, (tx): Result<void, NotFound | SieveIsActive> => {
    const current = getSieveScript(ctx, id);
    if (!current) {
      return Result.err(
        new NotFound({ description: `Sieve script ${id} not found` })
      );
    }
    if (current.isActive) {
      return Result.err(
        new SieveIsActive({
          description: "the active script cannot be destroyed",
        })
      );
    }
    releaseSieveBlob(ctx, tx, current.blobHash);
    ctx.db.run("DELETE FROM sieve_scripts WHERE id = ?", Number(current.id));
    tx.record("SieveScript", current.id, "destroyed");
    return Result.ok();
  });

export const activateSieveScript = (
  ctx: StoreContext,
  id: string | null
): Result<void, NotFound> =>
  mutate(ctx, (tx): Result<void, NotFound> => {
    const next = id === null ? null : getSieveScript(ctx, id);
    if (id !== null && !next) {
      return Result.err(
        new NotFound({ description: `Sieve script ${id} not found` })
      );
    }
    const active = activeScript(ctx);
    if (active?.id === next?.id) {
      return Result.ok();
    }
    if (active) {
      ctx.db.run(
        "UPDATE sieve_scripts SET isActive = 0 WHERE id = ?",
        Number(active.id)
      );
      tx.record("SieveScript", active.id, "updated");
    }
    if (next) {
      ctx.db.run(
        "UPDATE sieve_scripts SET isActive = 1 WHERE id = ?",
        Number(next.id)
      );
      tx.record("SieveScript", next.id, "updated");
    }
    return Result.ok();
  });

export const duplicateSeen = (
  ctx: StoreContext,
  idHash: string,
  now: number = ctx.now()
): boolean =>
  ctx.db.exec(
    "SELECT 1 FROM sieve_duplicates WHERE idHash = ? AND expiresAt > ?",
    idHash,
    now
  ).length > 0;

export const recordDuplicates = (
  ctx: StoreContext,
  entries: readonly { idHash: string; expiresAt: number }[]
): void => {
  if (entries.length === 0) {
    return;
  }
  ctx.db.transaction(() => {
    for (const { idHash, expiresAt } of entries) {
      ctx.db.run(
        `INSERT INTO sieve_duplicates (idHash, expiresAt) VALUES (?, ?)
           ON CONFLICT (idHash) DO UPDATE SET expiresAt = excluded.expiresAt`,
        idHash,
        expiresAt
      );
    }
  });
};

export const claimNotification = (
  ctx: StoreContext,
  now: number = ctx.now()
): boolean =>
  ctx.db.transaction(() => {
    const [sent] = ctx.db.exec<{ n: number }>(
      "SELECT count(*) AS n FROM sieve_notified WHERE at > ?",
      now - HOUR_MS
    );
    if ((sent?.n ?? 0) >= NOTIFY_HOURLY_CAP) {
      return false;
    }
    ctx.db.run("INSERT INTO sieve_notified (at) VALUES (?)", now);
    return true;
  });

export const pruneSieveState = (
  ctx: StoreContext,
  now: number = ctx.now()
): void => {
  ctx.db.run("DELETE FROM sieve_duplicates WHERE expiresAt <= ?", now);
  ctx.db.run("DELETE FROM sieve_notified WHERE at <= ?", now - HOUR_MS);
};
