import { CONTENT_ROOTS, CONTENT_ROOT_TABLES } from "@cubby/store";
import type { Db } from "@cubby/store";

import { DAY, HOUR } from "./persistence";

/**
 * The `blob reconcile` job: compares the Account's R2 prefix with the tables that own its objects
 * and reports drift in both directions. It writes nothing, and deletes only an `up/` object with no
 * Upload row once it is older than `UPLOAD_ORPHAN_AGE` (`deleteStray`).
 *
 * | Key under `acct/<id>/` | Owning row |
 * |---|---|
 * | `<hash>` | a content root (`CONTENT_ROOTS`: `blobs`, `submission_blobs`, `sieve_blobs`) or a redirect hold |
 * | `up/<id>` | `uploads` (blobId `u<id>`) |
 * | `share/<token>` | `shares` |
 *
 * Other subprefixes (`backup/`, `trace/`) are kept by the retention jobs and skipped.
 * R2 lists keys in order, so each page bounds the SQL range checked for missing objects. After
 * the listing ends, SQL-only keys are paged separately. The cursor, last key and counts are saved
 * in the job between runs.
 */
type Kind = "blob" | "upload" | "share";

export interface ReconcileState {
  cursor?: string;
  /** R2 is exhausted; `after` now advances through SQL-only missing objects. */
  sqlOnly?: boolean;
  /** Last processed key suffix (after `acct/<id>/`). */
  after?: string;
  orphans?: Partial<Record<Kind, number>>;
  missing?: Partial<Record<Kind, number>>;
}

export interface ReconcileReport {
  orphans: Record<Kind, number>;
  missing: Record<Kind, number>;
}

const PAGE = 1000;
/** An object this young may belong to a write whose row is not committed yet (inbound, upload). */
const GRACE = HOUR;
/**
 * An `up/` object older than this with no Upload row is deleted. Its key is random and no row is
 * written for it later: an Upload's row expires 24 hours after it is written (`UPLOAD_TTL_MS` in
 * the store), and is written after its object lands, or before a temporary Upload's multipart
 * completes, so twice that leaves the put's own time a day's margin, and a restore, whose rows keep
 * their `expiresAt`, brings back none live. Such objects are a sharee's scratch write whose delete
 * failed and puts that landed after their call gave up (ADR 0057 R11); a hash key is left alone, as
 * a later write of the same bytes would reference it again.
 */
const UPLOAD_ORPHAN_AGE = 2 * DAY;

const KINDS: readonly { kind: Kind; prefix: string }[] = [
  { kind: "upload", prefix: "up/" },
  { kind: "share", prefix: "share/" },
];

const kindOf = (suffix: string): Kind | null => {
  for (const { kind, prefix } of KINDS) {
    if (suffix.startsWith(prefix)) {
      return kind;
    }
  }
  return suffix.includes("/") ? null : "blob";
};

/**
 * The part after `prefix` of the keys in the range (after, upto], as bounds on that remainder; null
 * when no key with the prefix is in the range. A bound of null is open.
 */
const restRange = (
  prefix: string,
  after: string,
  upto: string | null
): { low: string | null; high: string | null } | null => {
  let low: string | null = null;
  if (after.startsWith(prefix)) {
    low = after.slice(prefix.length);
  } else if (after > prefix) {
    return null;
  }
  let high: string | null = null;
  if (upto !== null) {
    if (upto.startsWith(prefix)) {
      high = upto.slice(prefix.length);
    } else if (upto < prefix) {
      return null;
    }
  }
  return { high, low };
};

/** Only applicable predicates: nullable OR bounds prevent SQLite index seeks. */
const rangeWhere = (
  column: string,
  low: string | null,
  high: string | null
) => {
  const clauses: string[] = [];
  const params: string[] = [];
  if (low !== null) {
    clauses.push(`${column} > ?`);
    params.push(low);
  }
  if (high !== null) {
    clauses.push(`${column} <= ?`);
    params.push(high);
  }
  return {
    params,
    sql: clauses.length ? `WHERE ${clauses.join(" AND ")}` : "",
  };
};

interface Row {
  suffix: string;
  kind: Kind;
  /** Whether the object must exist now: not due for deletion, not expired. */
  live: boolean;
}

/** Bound the grouped ownership read before aggregating the content roots and redirect holds. */
const blobRowsIn = (
  db: Db,
  now: number,
  after: string,
  upto: string | null,
  limit: number | undefined
): Row[] => {
  let high = upto;
  if (limit !== undefined) {
    // ORDER BY lets SQLite merge the indexed arms and stop after `limit` distinct hashes.
    // A LIMIT on the grouped ownership query alone would still read the whole SQL tail.
    const bound = rangeWhere("hash", after, high);
    const tables = [...CONTENT_ROOT_TABLES, "do_blob_holds"];
    const hashes = db.exec<{ hash: string }>(
      `${tables.map((table) => `SELECT hash FROM ${table} ${bound.sql}`).join(" UNION ")}
       ORDER BY hash LIMIT ?`,
      ...tables.flatMap(() => bound.params),
      limit
    );
    high = hashes.at(-1)?.hash ?? after;
  }
  // A hash is live when any of its rows is. It never contains "/", so it cannot collide with a
  // subprefix key. This WHERE is pushed into every UNION arm.
  const bound = rangeWhere("hash", after, high);
  return db
    .exec<{ hash: string; live: number }>(
      `SELECT hash, max(live) AS live FROM (
       SELECT hash, (deleteAfter IS NULL OR deleteAfter > ?) AS live FROM ${CONTENT_ROOTS}
       UNION ALL SELECT hash, 1 AS live FROM do_blob_holds
     ) ${bound.sql}
     GROUP BY hash`,
      now,
      ...bound.params
    )
    .map((row) => ({ kind: "blob", live: row.live === 1, suffix: row.hash }));
};

/** Rows whose key falls in (after, upto], each table read by its key's index. */
const rowsIn = (
  db: Db,
  now: number,
  after: string,
  upto: string | null,
  limit?: number
): Row[] => {
  const rows = blobRowsIn(db, now, after, upto, limit);
  const uploads = restRange("up/", after, upto);
  if (uploads) {
    const bound = rangeWhere(
      "blobId",
      `u${uploads.low ?? ""}`,
      uploads.high === null ? null : `u${uploads.high}`
    );
    for (const row of db.exec<{ blobId: string; live: number }>(
      `SELECT blobId, expiresAt > ? AS live FROM uploads
       ${bound.sql} ORDER BY blobId LIMIT ?`,
      now,
      ...bound.params,
      limit ?? -1
    )) {
      if (row.blobId.startsWith("u")) {
        rows.push({
          kind: "upload",
          live: row.live === 1,
          suffix: `up/${row.blobId.slice(1)}`,
        });
      }
    }
  }
  const shares = restRange("share/", after, upto);
  if (shares) {
    const bound = rangeWhere("token", shares.low, shares.high);
    for (const row of db.exec<{ token: string; live: number }>(
      `SELECT token, expiresAt > ? AS live FROM shares
       ${bound.sql} ORDER BY token LIMIT ?`,
      now,
      ...bound.params,
      limit ?? -1
    )) {
      rows.push({
        kind: "share",
        live: row.live === 1,
        suffix: `share/${row.token}`,
      });
    }
  }
  // Each kind contributes its first `limit` keys. Their merged first page is therefore complete,
  // including when a slice crosses a subprefix. Later keys are read again on the next slice.
  if (limit === undefined) {
    return rows;
  }
  // Suffixes are unique across kinds and use the same binary ordering as SQLite and R2.
  return rows
    .toSorted((a, b) => (a.suffix < b.suffix ? -1 : 1))
    .slice(0, limit);
};

const counts = (
  partial: Partial<Record<Kind, number>> = {}
): Record<Kind, number> => ({
  blob: partial.blob ?? 0,
  share: partial.share ?? 0,
  upload: partial.upload ?? 0,
});

/** Accumulate drift without changing the ownership, expiry or young-object grace rules. */
const addDrift = (
  rows: Row[],
  listed: { suffix: string; uploaded: number }[],
  state: ReconcileState,
  now: number
): ReconcileReport => {
  const owned = new Set(rows.map((row) => row.suffix));
  const present = new Set(listed.map((object) => object.suffix));
  const orphans = counts(state.orphans);
  const missing = counts(state.missing);
  for (const object of listed) {
    const kind = kindOf(object.suffix);
    if (
      kind !== null &&
      !owned.has(object.suffix) &&
      object.uploaded < now - GRACE
    ) {
      orphans[kind] += 1;
    }
  }
  for (const row of rows) {
    if (row.live && !present.has(row.suffix)) {
      missing[row.kind] += 1;
    }
  }
  return { missing, orphans };
};

/**
 * Deletes the listed `up/` objects no row owns that are older than `UPLOAD_ORPHAN_AGE`; they still
 * count as orphans, so the pass that deletes them reports them once. Best effort: a failed delete is
 * logged and the slice goes on, so the drift report is never stalled; the next pass finds them again.
 */
const deleteStray = async (
  bucket: R2Bucket,
  prefix: string,
  rows: Row[],
  listed: { suffix: string; uploaded: number }[],
  now: number
): Promise<void> => {
  const owned = new Set(rows.map((row) => row.suffix));
  const stray = listed
    .filter(
      (object) =>
        object.suffix.startsWith("up/") &&
        !owned.has(object.suffix) &&
        object.uploaded < now - UPLOAD_ORPHAN_AGE
    )
    .map((object) => `${prefix}${object.suffix}`);
  if (stray.length === 0) {
    return;
  }
  try {
    await bucket.delete(stray);
  } catch (error) {
    console.warn(
      JSON.stringify({
        error: error instanceof Error ? error.message.slice(0, 200) : "",
        objects: stray.length,
        outcome: "strayDeleteFailed",
        prefix,
      })
    );
  }
};

/**
 * Lists one page and adds its drift to the saved counts. Returns the state to save while the listing
 * continues, or the finished report.
 */
export const reconcileSlice = async (
  db: Db,
  bucket: R2Bucket,
  accountId: string,
  state: ReconcileState,
  now: number,
  page = PAGE
): Promise<
  | { done: false; state: ReconcileState }
  | { done: true; report: ReconcileReport }
> => {
  const prefix = `acct/${accountId}/`;
  const listing = state.sqlOnly
    ? { objects: [], truncated: false as const }
    : await bucket.list({
        limit: page,
        prefix,
        ...(state.cursor ? { cursor: state.cursor } : {}),
      });
  const after = state.after ?? "";
  const listed = listing.objects.map((object) => ({
    suffix: object.key.slice(prefix.length),
    uploaded: object.uploaded.getTime(),
  }));
  const last = listed.at(-1)?.suffix ?? after;
  const tail = state.sqlOnly || (!listing.truncated && listed.length === 0);
  const upto = tail ? null : last;
  const rows = rowsIn(db, now, after, upto, tail ? page : undefined);
  const { missing, orphans } = addDrift(rows, listed, state, now);
  await deleteStray(bucket, prefix, rows, listed, now);
  if (listing.truncated) {
    return {
      done: false,
      state: {
        after: last,
        cursor: listing.cursor,
        missing,
        orphans,
      },
    };
  }
  if (!tail || rows.length === page) {
    return {
      done: false,
      state: {
        after: (tail ? rows.at(-1)?.suffix : last) ?? after,
        missing,
        orphans,
        sqlOnly: true,
      },
    };
  }
  return { done: true, report: { missing, orphans } };
};
