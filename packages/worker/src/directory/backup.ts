// Nightly Directory backup, in the Account backups' CBY1 format
// (`../backup/cby1.ts`): streamed to R2 as a multipart upload, tables read by keyset in bounded
// frames, and sliced across alarm runs with the position saved between them, so the Directory never
// holds its dump in memory.
//
// Object `directory/backup/<YYYY-MM-DD>.jsonl.gz`. Frames are bound by the additional data
// `directory|<YYYY-MM-DD>|<frame index>`. A switch's snapshot (docs/ops/directory-switch.md)
// is the same dump, sliced one request a slice under the freeze, to
// `directory/snapshot/<stamp>.jsonl.gz` with `<stamp>` in place of the day, so it never takes a
// nightly key and no skip rule drops it. Frame 0 starts with the header line
// `{ createdAt, keyId, kind: "directory", schemaVersion, workerSchemaVersion }`; every table,
// including the Worker's `do_` tables, follows as `{ table, row }` lines; the trailer line is
// `{ end: true, frames }`.
//
// The Directory has no change counter, so the skip rule is a digest chained over every data frame's
// row lines as it is uploaded. When the finished chain equals the last written backup's, the upload
// is aborted and no object is written. A restore (`./restore.ts`) checks its replay by the same
// chain.
import { schemaVersion } from "@cubby/directory";
import type { Db } from "@cubby/directory";

import {
  backupKey,
  openCby1,
  planDigest,
  streamSlice,
  tablePlans,
} from "../backup/cby1";
import type { Cby1Options, Cby1State } from "../backup/cby1";
import { hex } from "../encoding";
import { migrateWorkerTables } from "./worker-schema";

export interface DirectoryBackupState extends Cby1State {
  /** SHA-256 chained over the row lines of every frame accepted so far, hex. */
  digest: string;
}

/** A slice either leaves the backup in progress or ends it, written or skipped as unchanged. */
export type DirectoryBackupSlice =
  | { next: DirectoryBackupState }
  | { next: null; written: boolean; digest: string };

/**
 * What one slice of a Directory dump reads and uploads: one part, at most 15,000 rows and 8 MiB of
 * plaintext, so a nightly backup slice fits an alarm beside the Directory's other jobs (ADR 0053).
 * A Directory row costs more per byte than an Account's (about 300 bytes against kilobytes), so the
 * bound is mostly its rows. At 233,000 rows (21 MB dumped) in local workerd (2026-11-03) a slice
 * took 111 to 295 ms; the defaults' four parts and 20 MiB took 314 to 575 ms. Snapshots and digests
 * slice the same way, so a dump's frames, and so its digest, come out alike wherever it is made.
 */
export const DIRECTORY_BACKUP_SLICE: Cby1Options = {
  partsPerSlice: 1,
  sliceBytes: 8 * 1024 * 1024,
  sliceRows: 15_000,
};

const encoder = new TextEncoder();
const METADATA = { encryption: "CBY1", kind: "backup" };

/** The digest after one more data frame: SHA-256 of the digest so far and the frame's row lines. */
export const chain = async (
  digest: string,
  rows: Uint8Array
): Promise<string> => {
  const prefix = encoder.encode(digest);
  const input = new Uint8Array(prefix.length + rows.length);
  input.set(prefix);
  input.set(rows, prefix.length);
  return hex(await crypto.subtle.digest("SHA-256", input));
};

/** The R2 key of the Directory's dump of one UTC day. */
export const directoryBackupKey = (date: string): string =>
  `directory/backup/${date}.jsonl.gz`;

/** A dump's R2 key and the day, or a snapshot's stamp, that its frames' additional data names. */
export interface DirectoryDump {
  key: string;
  date: string;
}

const DAY = /^\d{4}-\d{2}-\d{2}$/u;
const SNAPSHOT =
  /^directory\/snapshot\/(?<stamp>\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z)\.jsonl\.gz$/u;

/** The dump `from` names: a nightly backup's day or a snapshot's key; null for anything else. */
export const directoryDump = (from: string): DirectoryDump | null => {
  if (DAY.test(from)) {
    return { date: from, key: directoryBackupKey(from) };
  }
  const stamp = SNAPSHOT.exec(from)?.groups?.stamp;
  return stamp ? { date: stamp, key: from } : null;
};

/**
 * Starts a dump, the nightly one of `now`'s UTC day unless `dump` names another; a malformed
 * `BACKUP_KEY` throws before any upload.
 */
export const startDirectoryBackup = async (
  db: Db,
  bucket: R2Bucket,
  secret: string,
  now: number,
  dump?: DirectoryDump
): Promise<DirectoryBackupState> => {
  await backupKey(secret);
  migrateWorkerTables(db);
  const date = new Date(now).toISOString().slice(0, 10);
  const fresh = await openCby1(bucket, {
    createdAt: now,
    date: dump?.date ?? date,
    key: dump?.key ?? directoryBackupKey(date),
    metadata: METADATA,
    plan: await planDigest(tablePlans(db)),
  });
  return { ...fresh, digest: "" };
};

/**
 * Runs one slice, bounded by `DIRECTORY_BACKUP_SLICE`. A finished dump whose digest equals
 * `lastDigest` is aborted instead of completed, so an unchanged Directory writes nothing. `options`
 * is a seam for the format's tests only: a dump sliced by another bound is framed otherwise, and no
 * replay's digest would equal it.
 */
export const directoryBackupSlice = async (
  db: Db,
  bucket: R2Bucket,
  secret: string,
  state: DirectoryBackupState,
  lastDigest?: string,
  options: Cby1Options = DIRECTORY_BACKUP_SLICE
): Promise<DirectoryBackupSlice> => {
  migrateWorkerTables(db);
  let outcome: { written: boolean; digest: string } | null = null;
  const next = await streamSlice(
    db,
    bucket,
    secret,
    state,
    {
      finish: async (upload, parts, done) => {
        const written = done.digest !== lastDigest;
        await (written ? upload.complete(parts) : upload.abort());
        outcome = { digest: done.digest, written };
      },
      fold: async (current, rows) => ({
        ...current,
        digest: await chain(current.digest, rows),
      }),
      header: (keyId, current) => {
        const [workerSchema] = db.exec<{ value: number }>(
          "SELECT value FROM do_meta WHERE key = 'schema_version'"
        );
        return {
          createdAt: current.createdAt,
          keyId,
          kind: "directory",
          schemaVersion: schemaVersion(db),
          workerSchemaVersion: Number(workerSchema?.value ?? 0),
        };
      },
      metadata: METADATA,
      restart: (fresh) => ({ ...fresh, digest: "" }),
      scope: "directory",
      tables: tablePlans(db),
      trailer: (frames) => ({ end: true, frames }),
    },
    options
  );
  if (next) {
    return { next };
  }
  if (!outcome) {
    throw new Error("Directory backup ended without finishing its upload");
  }
  return { next: null, ...(outcome as { written: boolean; digest: string }) };
};

/** A bucket that keeps nothing: a dump streamed into it yields only its digest. */
const discarding = {
  createMultipartUpload: () => Promise.resolve({ uploadId: "discarded" }),
  resumeMultipartUpload: () => ({
    abort: () => Promise.resolve(),
    complete: () => Promise.resolve(),
    uploadPart: (partNumber: number) =>
      Promise.resolve({ etag: "discarded", partNumber }),
  }),
} as unknown as R2Bucket;

/**
 * Starts the dump a nightly backup of the Directory's tables would make now, written nowhere: its
 * slices (`directoryDigestSlice`) yield only its digest. Given a dump's `createdAt`, the header
 * line, and so frame 0's room for rows, is the dump's own: a faithful replay of that dump gives the
 * dump's digest.
 */
export const startDirectoryDigest = (
  db: Db,
  secret: string,
  createdAt: number
): Promise<DirectoryBackupState> =>
  startDirectoryBackup(db, discarding, secret, createdAt);

/** One slice of a digest `startDirectoryDigest` started: the state to resume, or the digest. */
export const directoryDigestSlice = async (
  db: Db,
  secret: string,
  state: DirectoryBackupState
): Promise<{ next: DirectoryBackupState } | { digest: string }> => {
  const slice = await directoryBackupSlice(db, discarding, secret, state);
  return slice.next ? { next: slice.next } : { digest: slice.digest };
};

/** Starts a switch's snapshot of the Directory taken at `now`; its key is the state's `key`. */
export const startDirectorySnapshot = (
  db: Db,
  bucket: R2Bucket,
  secret: string,
  now: number
): Promise<DirectoryBackupState> => {
  const stamp = new Date(now).toISOString().replaceAll(/[:.]/gu, "-");
  return startDirectoryBackup(db, bucket, secret, now, {
    date: stamp,
    key: `directory/snapshot/${stamp}.jsonl.gz`,
  });
};
