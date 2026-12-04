import type { Db } from "@cubby/store";

import {
  backupKey,
  openCby1,
  planDigest,
  streamSlice,
  tablePlans,
} from "../backup/cby1";
import type { Cby1Options, Cby1State, TablePlan } from "../backup/cby1";
import { sequences } from "./move";
import { meta, putMeta } from "./persistence";

/**
 * Nightly Account backup, in the CBY1 format of `../backup/cby1.ts`, streamed to R2 with a
 * multipart upload and sliced across alarm runs so a large Account never holds its dump in memory
 * or starves other jobs.
 *
 * Object `acct/<id>/backup/<YYYY-MM-DD>.jsonl.gz`. Frames are bound to the Account by the additional
 * data `<accountId>|<YYYY-MM-DD>|<frame index>`. Frame 0 starts with the header line
 * `{ schemaVersion, epoch, changeCounter, createdAt, keyId }`; the trailer line is
 * `{ end: true, frames, changeCounter, rows, sequences }`: the row lines written per table, so a
 * restore can check it read every row, and the AUTOINCREMENT high-water marks (`sqlite_sequence`),
 * so a restored store never hands out an id again. FTS index internals are not dumped: they are
 * rebuilt from `fts_docs`.
 *
 * Because slices interleave with writes, a multi-slice dump is not a point-in-time snapshot: the
 * header and trailer counters bound the window. The skip rule compares the Change counter with the
 * one the last completed backup started from. A dump restarted because the tables changed starts
 * from the Change counter at its restart.
 */
export interface BackupState extends Cby1State {
  changeCounter: number;
  /** Row lines written so far per table (a split row counts once, at its last piece). */
  rows?: Record<string, number>;
}

export type BackupOptions = Cby1Options;

export { startedAt, uploadLost } from "../backup/cby1";

/**
 * The pull import's sealed password is written as null: a backup is kept 90 days and the credential
 * at most 7; a restored Import without it fails.
 */
const REDACTED: Readonly<Record<string, string[]>> = {
  imports: ["encryptedPassword"],
};

const accountTables = (db: Db): TablePlan[] =>
  tablePlans(
    db,
    (name) =>
      name !== "fts" && !(name.startsWith("fts_") && name !== "fts_docs"),
    (name) => REDACTED[name] ?? []
  );

const decoder = new TextDecoder();
const TABLE_FIELD = ',"table":"';
const LAST_PIECE = '"last":true';

/**
 * Adds one frame's row lines to the per-table counts. Every line is `{ row, table }` or
 * `{ chunk, last, table }` with `table` last (JSON.stringify keeps insertion order), so the name is
 * read from the end of the line without parsing the row.
 */
const countRowLines = (
  lines: Uint8Array,
  counts: Readonly<Record<string, number>>
): Record<string, number> => {
  const next = { ...counts };
  for (const line of decoder.decode(lines).split("\n")) {
    const at = line.lastIndexOf(TABLE_FIELD);
    if (
      at === -1 ||
      (line.startsWith('{"chunk":') &&
        line.slice(at - LAST_PIECE.length, at) !== LAST_PIECE)
    ) {
      continue;
    }
    const name = JSON.parse(
      line.slice(at + TABLE_FIELD.length - 1, -1)
    ) as string;
    next[name] = (next[name] ?? 0) + 1;
  }
  return next;
};

const uploadMetadata = (accountId: string): Record<string, string> => ({
  accountId,
  encryption: "CBY1",
  kind: "backup",
});

/** Starts a backup, or returns null when the Change counter has not moved since the last one. */
export const startBackup = async (
  db: Db,
  bucket: R2Bucket,
  accountId: string,
  secret: string,
  now: number
): Promise<BackupState | null> => {
  await backupKey(secret);
  const changeCounter = Number(meta(db, "change_counter"));
  if (meta(db, "do_backup_counter") === changeCounter) {
    return null;
  }
  const date = new Date(now).toISOString().slice(0, 10);
  const fresh = await openCby1(bucket, {
    createdAt: now,
    date,
    key: `acct/${accountId}/backup/${date}.jsonl.gz`,
    metadata: uploadMetadata(accountId),
    plan: await planDigest(accountTables(db)),
  });
  return { ...fresh, changeCounter };
};

/**
 * Runs one slice. Returns the state to save, or null once the object is complete (and the skip
 * counter recorded).
 */
export const backupSlice = (
  db: Db,
  bucket: R2Bucket,
  accountId: string,
  secret: string,
  state: BackupState,
  options: BackupOptions = {}
): Promise<BackupState | null> =>
  streamSlice(
    db,
    bucket,
    secret,
    state,
    {
      finish: async (upload, parts, done) => {
        await upload.complete(parts);
        putMeta(db, "do_backup_counter", done.changeCounter);
      },
      fold: (current, lines) =>
        Promise.resolve({
          ...current,
          rows: countRowLines(lines, current.rows ?? {}),
        }),
      header: (keyId, current) => ({
        changeCounter: current.changeCounter,
        createdAt: current.createdAt,
        epoch: Number(meta(db, "epoch")),
        keyId,
        schemaVersion: Number(meta(db, "schema_version")),
      }),
      metadata: uploadMetadata(accountId),
      restart: (fresh) => ({
        ...fresh,
        changeCounter: Number(meta(db, "change_counter")),
      }),
      scope: accountId,
      tables: accountTables(db),
      trailer: (frames, current) => ({
        changeCounter: Number(meta(db, "change_counter")),
        end: true,
        frames,
        rows: current.rows ?? {},
        sequences: sequences(db),
      }),
    },
    options
  );
