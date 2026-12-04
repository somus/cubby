/* oxlint-disable no-await-in-loop -- alarm work is ordered around durable checkpoints and bounded to one slice */
import { admits, parseAllowance, restoreDraft, takeParse } from "@cubby/jmap";
import type { BlobAccess, ParseAllowance } from "@cubby/jmap";
import { REPLICA_FRESH_DAYS } from "@cubby/model";
import type { BayesLabel } from "@cubby/spam";
import {
  BAYES_TRAIN_JOB,
  destroyBudget,
  FTS_PURGE_JOB,
  MAILBOX_DESTROY_JOB,
  SEEN_GC_JOB,
  SHARE_ALARM_JOB,
  SHARE_AUDIT_JOB,
  SHARE_CHILD_ALARM_JOB,
  SHARE_EDGE_JOB,
  SHARE_NOTICE_JOB,
  SMTP_DSN_JOB,
} from "@cubby/store";
import type {
  AccountStore,
  BlobDeletionCursor,
  Db,
  DestroyBudget,
} from "@cubby/store";

import type {
  AccountObject,
  AccountRpc,
  AccountSettings,
  DirectoryRpc,
  InternalContext,
} from "../contracts";
import type { PerformanceMeter } from "../metrics/performance";
import type { MetricOutcomes, Metrics } from "../metrics/points";
import { transferDeadline, withinR2 } from "../r2-deadline";
import { backupSlice, startBackup, startedAt, uploadLost } from "./backup";
import type { BackupState } from "./backup";
import { TRAIN_PER_RUN, trainEmail } from "./bayes";
import {
  blobHeld,
  markBlobDeleted,
  pruneDeletedBlobs,
  releaseBlobHold,
} from "./blob-holds";
import { rekeyContactDomains } from "./contacts";
import { DELIVERY_RECEIPT_RETENTION } from "./delivery";
import type { DqsLookup } from "./dqs";
import { IMPORT_JOB, importJob } from "./import/job";
import { ITIP_ATTEMPTS, ITIP_JOB, itipJob } from "./itip";
import { storageFull } from "./metrics";
import {
  CONTACT_DOMAINS_JOB,
  DAY,
  enqueue,
  HOUR,
  MAX_RETRY_AFTER,
  meta,
  putMeta,
  WAITS,
} from "./persistence";
import type { Job } from "./persistence";
import { reconcileSlice } from "./reconcile";
import type { ReconcileState } from "./reconcile";
import { SEND_BACKOFF } from "./send";
import type { OutboundRecord, RestoreDraftPayload } from "./send";
import { jobSend } from "./send-job";
import {
  SHARE_DIGEST_COPY_JOB,
  shareAlarmJob,
  shareChildAlarmJob,
  shareDigestCopyJob,
} from "./share-alarm";
import {
  shareAuditJob,
  shareEdgeJob,
  shareNoticeJob,
  shareReconcileJob,
} from "./sharing";
import { smtpDsnJob } from "./smtp-dsn";
import { releaseReservation } from "./suspension";

export interface JobContext {
  db: Db;
  store: AccountStore;
  settings: AccountSettings;
  bucket: R2Bucket;
  replica?: R2Bucket;
  blobs: BlobAccess;
  accountId: string;
  /**
   * Posts every type's state to every registered hub, after a restore changed the Epoch. Absent
   * where nothing is posted.
   */
  announceStates?: () => void;
  backupKey: string;
  /** Test only: plaintext bytes per backup frame, so a test's small dump has several frames. */
  backupFrameBytes?: number;
  now: number;
  internal: InternalContext;
  directory: DirectoryRpc;
  waitUntil: (promise: Promise<unknown>) => void;
  /** Spamhaus DQS for outbound link domains; absent or null when DQS is off. */
  dqs?: DqsLookup | null;
  /** Counts in Analytics Engine. */
  metrics: Metrics;
  /**
   * Makes the writes so far durable (`storage.sync()`), so a run's start mark outlives an isolate
   * that ends under the run. Absent where storage is not a Durable Object's.
   */
  flush?: () => Promise<void>;
  /** Measures each job run as a performance point by job kind; the caller flushes it. */
  performance?: PerformanceMeter;
  send: (
    mailFrom: string,
    recipient: string,
    raw: Uint8Array
  ) => Promise<{ messageId: string }>;
  /** One cached job's MIME at most (under 5 MiB), owned by the Account instance. */
  sendMime: Map<number, Uint8Array>;
  /**
   * The outbound sandbox's scope: the Directory's Domain names, asked once per send job run.
   * Absent when the sandbox is off (production); see `src/outbound/sandbox.ts`.
   */
  sandboxDomains?: () => Promise<string[]>;
  /** The exact addresses a send may also go to while the sandbox is on (`OUTBOUND_TEST_RECIPIENTS`). */
  sandboxAddresses?: ReadonlySet<string>;
  /**
   * Enqueues a turn of a pull Import for the import queue's consumer (`import/job.ts`, ADR 0051).
   * Absent where no Import can run.
   */
  startImport?: (importId: string) => void;
  /**
   * An Email a job filed as new mail (an SMTP DSN), for the email push the next post to the hubs
   * makes, as inbound delivery's are. Absent where nothing is posted.
   */
  delivered?: (emailId: string) => void;
  /** A stub to another Account, as the Directory says to reach it: a sharee's, for a notice. */
  reachAccount: (accountId: string, object: AccountObject) => AccountRpc;
}

const savePayload = (context: JobContext, job: Job, payload: unknown): void => {
  context.db.run(
    "UPDATE jobs SET payloadJson = ? WHERE id = ?",
    JSON.stringify(payload),
    job.id
  );
};

const REPLICA_FRESH_MS = REPLICA_FRESH_DAYS * DAY;

/**
 * Streams `source` into `target`'s `key` with its metadata and, when R2 reports one, its MD5 for R2
 * to check; nothing is buffered. Throws when R2 fails or stalls.
 */
const streamObject = async (
  source: R2ObjectBody,
  target: R2Bucket,
  key: string
): Promise<void> => {
  // workerd's put takes a stream only of known length; Node, in tests, has no FixedLengthStream.
  const { readable, writable } =
    typeof FixedLengthStream === "undefined"
      ? new TransformStream<Uint8Array, Uint8Array>()
      : new FixedLengthStream(source.size);
  const { md5 } = source.checksums;
  const copying = new AbortController();
  try {
    await Promise.all([
      source.body.pipeTo(writable, { signal: copying.signal }),
      // A put of a stream has no deadline of its own in `boundedBucket`; its length is known here.
      withinR2(
        target.put(key, readable, {
          customMetadata: source.customMetadata ?? {},
          httpMetadata: source.httpMetadata ?? {},
          ...(md5 ? { md5 } : {}),
        }),
        transferDeadline(source.size),
        "put"
      ),
    ]);
  } catch (error) {
    copying.abort(error);
    throw error;
  }
};

/**
 * Leaves the replica a copy of `key` younger than `REPLICA_FRESH_DAYS` (ADR 0041): one already there
 * is kept, else the primary's object is streamed across. False when the primary no longer has the
 * object, which then needs neither a copy nor a delete. Throws when R2 fails or stalls.
 */
const copyToReplica = async (
  bucket: R2Bucket,
  replica: R2Bucket,
  key: string,
  now: number
): Promise<boolean> => {
  const copy = await replica.head(key);
  if (copy && copy.uploaded.getTime() > now - REPLICA_FRESH_MS) {
    return true;
  }
  const source = await bucket.get(key);
  if (!source) {
    return false;
  }
  await streamObject(source, replica, key);
  return true;
};

/**
 * When a blob delete that failed or timed out is checked against a revival of its hash: R2 may still
 * apply the delete after the Account stopped waiting for it, and a revival in between (a delivery,
 * a submit or an import of the same bytes) would then reference a deleted object. On 2026-10-25,
 * 15:20 to 17:00 UTC, staging's R2 calls stalled for up to about 100 minutes without answering, so
 * the last check comes at 2 hours, past that; the first at 15 minutes catches the common case
 * sooner. The delete itself is retried by the next pass, which only removes a hash no Email holds.
 */
const BLOB_VERIFY_AFTER = [15 * 60_000, 2 * HOUR] as const;
const BLOB_VERIFY_JOB = "blob verify";

/**
 * A blob delete that may still land: the hash's mark is renewed, so a revival within the day puts
 * the bytes again (`repairBlob`) or refuses to count a prepared put (`revivedDeleted`), and one
 * `blob verify` job of the hash is (re)armed from now. All of it is in SQLite, so a restart, which
 * does not stop a request the old instance sent, keeps it.
 */
const deleteInDoubt = (db: Db, hash: string, now: number): void => {
  markBlobDeleted(db, hash, now);
  const payload = JSON.stringify({ check: 0, hash });
  const rearmed = db.exec<{ id: number }>(
    "UPDATE jobs SET dueAt = ?, payloadJson = ?, attempts = 0 WHERE kind = ? AND json_extract(payloadJson, '$.hash') = ? RETURNING id",
    now + BLOB_VERIFY_AFTER[0],
    payload,
    BLOB_VERIFY_JOB,
    hash
  );
  if (rearmed.length === 0) {
    enqueue(db, BLOB_VERIFY_JOB, now + BLOB_VERIFY_AFTER[0], {
      check: 0,
      hash,
    });
  }
};

/**
 * Deletes a hash's object from the primary once the replica, when bound, holds a fresh copy; the
 * replica's copy is left to its lifecycle rule. True also when the primary no longer had it, with no
 * delete sent. False when the copy failed, so no delete was sent and the mark stays, or when the
 * delete failed or timed out, which leaves it in doubt.
 */
const deleteContent = async (
  context: JobContext,
  hash: string
): Promise<boolean> => {
  const { accountId, bucket, db, replica, now } = context;
  const key = `acct/${accountId}/${hash}`;
  // The Account operation queue excludes reference changes across these awaits.
  let present: boolean;
  try {
    present =
      replica === undefined || (await copyToReplica(bucket, replica, key, now));
  } catch {
    return false;
  }
  if (!present) {
    return true;
  }
  try {
    await bucket.delete(key);
    return true;
  } catch {
    // A delete that failed or timed out may still land (`BLOB_VERIFY_AFTER`).
    deleteInDoubt(db, hash, Date.now());
    return false;
  }
};

/** Streams the replica's copy of `key` back into R2; false when the replica has none. */
const restoreFromReplica = async (
  context: JobContext,
  key: string
): Promise<boolean> => {
  const copy = await context.replica?.get(key);
  if (!copy) {
    return false;
  }
  await streamObject(copy, context.bucket, key);
  return true;
};

/** How a check that found a needed object missing is logged, by its `blobVerify` outcome. */
const VERIFY_LOG = {
  missing: { level: "alert", outcome: "blobMissing" },
  restored: { outcome: "blobRestored" },
} as const;

/**
 * One check of a hash whose delete was in doubt: when an Email or a job needs it and R2 has no
 * object, the replica's copy is put back, else `blobVerify` `missing` raises the alert
 * `blobBytesMissing`. Re-armed for the next check, then done.
 */
const verifyBlob = async (
  context: JobContext,
  job: Job
): Promise<number | null> => {
  const { accountId, bucket, db, store } = context;
  const { check, hash } = JSON.parse(job.payloadJson) as {
    check: number;
    hash: string;
  };
  const key = `acct/${accountId}/${hash}`;
  const needed = store.blobStatus(hash) === "referenced" || blobHeld(db, hash);
  if (needed && (await bucket.head(key)) === null) {
    const outcome = (await restoreFromReplica(context, key))
      ? "restored"
      : "missing";
    context.metrics.count({ accountId, metric: "blobVerify", outcome });
    console.error(
      JSON.stringify({
        accountId,
        hash,
        ...VERIFY_LOG[outcome],
        requestId: context.internal.requestId,
      })
    );
  }
  const after = BLOB_VERIFY_AFTER[check + 1];
  if (after === undefined) {
    return null;
  }
  savePayload(context, job, { check: check + 1, hash });
  return after - (BLOB_VERIFY_AFTER[check] ?? 0);
};

const deleteBlobs = async (
  context: JobContext,
  job: Job,
  deadline: number
): Promise<number> => {
  const { db, store, now } = context;
  const { cursor } = JSON.parse(job.payloadJson) as {
    cursor?: BlobDeletionCursor;
  };
  const page = store.purgeContentBlobs(now, cursor);
  // Holds belong to the Worker. Check only this page, in one indexed SQL query.
  const due = db.exec<{ hash: string }>(
    `SELECT value AS hash FROM json_each(?)
     WHERE NOT EXISTS (SELECT 1 FROM do_blob_holds WHERE hash = value)`,
    JSON.stringify(page.hashes)
  );
  let failed = 0;
  const refused = () => new Error(`R2 refused ${failed} blob deletes`);
  for (const { hash } of due) {
    if (Date.now() >= deadline) {
      // Keep the old page cursor: confirmed rows are gone, so the next run finds the remainder.
      // A failure before the deadline still fails the run, so it is logged and backed off.
      if (failed > 0) {
        throw refused();
      }
      return 1000;
    }
    const confirmed = db.transaction(() => {
      if (!store.canDeleteBlob(hash, now) || blobHeld(db, hash)) {
        return false;
      }
      // At the time of the delete, not the run's start: an Email/import preparation that began
      // between the two must see it (`revivedDeleted`).
      markBlobDeleted(db, hash, Date.now());
      return true;
    });
    if (!confirmed) {
      continue;
    }
    if (await deleteContent(context, hash)) {
      store.confirmBlobDeleted(hash, now);
    } else {
      // The rows, their bytes and the mark stay until the delete succeeds; the next pass finds them.
      failed += 1;
    }
  }
  savePayload(context, job, page.cursor ? { cursor: page.cursor } : {});
  if (failed > 0) {
    // After the cursor moved on, so one bad hash cannot stall its page: the run counts as failed.
    throw refused();
  }
  return page.cursor ? 1000 : HOUR;
};

/** Objects under `acct/<id>/<prefix>` are deleted once older than the age. */
const RETENTION: Readonly<Record<string, { prefix: string; maxAge: number }>> =
  {
    "backup retention": { maxAge: 90 * DAY, prefix: "backup/" },
    "trace retention": { maxAge: 7 * DAY, prefix: "trace/" },
  };
const RETENTION_PAGE = 500;

interface SweepState {
  cursor?: string;
  replica?: boolean;
}

/**
 * R2 lifecycle rules cannot match `acct/<id>/trace/`, so retention is an Account job. One run lists
 * one page of the primary (then the replica) and deletes what is too old; the cursor is saved in the
 * job so a large prefix is swept over several runs.
 */
const sweepPrefix = async (context: JobContext, job: Job): Promise<number> => {
  const rule = RETENTION[job.kind];
  if (!rule) {
    throw new Error("Unknown retention job");
  }
  const state = JSON.parse(job.payloadJson) as SweepState;
  const bucket = state.replica ? context.replica : context.bucket;
  if (!bucket) {
    savePayload(context, job, {});
    return DAY;
  }
  const listing = await bucket.list({
    limit: RETENTION_PAGE,
    prefix: `acct/${context.accountId}/${rule.prefix}`,
    ...(state.cursor ? { cursor: state.cursor } : {}),
  });
  const stale = listing.objects
    .filter((entry) => entry.uploaded.getTime() < context.now - rule.maxAge)
    .map((entry) => entry.key);
  if (stale.length > 0) {
    await bucket.delete(stale);
  }
  let next: SweepState = {};
  if (listing.truncated) {
    next = {
      cursor: listing.cursor,
      ...(state.replica ? { replica: true } : {}),
    };
  } else if (!state.replica && context.replica) {
    next = { replica: true };
  }
  savePayload(context, job, next);
  return next.cursor !== undefined || next.replica ? 1000 : DAY;
};

/**
 * Expired rows remain as the checkpoint until both R2 copies are deleted. Each batch is selected
 * afresh under the Account operation queue, so a renewed Upload between slices is left alone.
 * The job payload is unused.
 */
const expireUploads = async (
  context: JobContext,
  deadline: number
): Promise<number> => {
  while (Date.now() < deadline) {
    const ids = context.db
      .exec<{ blobId: string }>(
        "SELECT blobId FROM uploads WHERE expiresAt <= ? ORDER BY blobId LIMIT 1000",
        context.now
      )
      .map((row) => row.blobId);
    if (ids.length === 0) {
      return HOUR;
    }
    const keys = ids
      .filter((id) => /^u[A-Za-z0-9_-]+$/u.test(id))
      .map((id) => `acct/${context.accountId}/up/${id.slice(1)}`);
    if (keys.length > 0) {
      await context.bucket.delete(keys);
      if (context.replica) {
        await context.replica.delete(keys);
      }
    }
    // `expiresAt` is rechecked only after the deletes, which is safe: blobIds are random and never
    // reused, `store.upload()` already treats an expired row as absent, and the Account operation
    // queue holds requests while the deletes are awaited.
    context.store.expireUploads(ids, context.now);
    if (ids.length < 1000) {
      return HOUR;
    }
  }
  return 1000;
};

/** A backup unfinished this long after it started is abandoned and started again. */
const BACKUP_STALE_MS = 3 * DAY;

/**
 * What one run of the backup job writes and reads (ADR 0050): one part, of at most 16 MiB of row
 * lines and 30,000 rows read. At 250k Emails in local workerd (2026-10-29) a run took 250 to 290 ms,
 * about 10 us a row of Emails and 16 ms a MiB; 20 MiB and 50,000 rows took up to 494 ms with
 * fflate's gzip, 341 ms with the runtime's. A part holds less than 5 MiB compressed and is padded to
 * it, so the dump is larger: 178 MB where it was 131 MB.
 */
export const BACKUP_SLICE = {
  partsPerSlice: 1,
  sliceBytes: 16 * 1024 * 1024,
  sliceRows: 30_000,
};

/**
 * One backup slice per run. The multipart state lives in the job payload; an unfinished backup is
 * re-armed after a second so other due jobs run in between.
 */
const runBackup = async (context: JobContext, job: Job): Promise<number> => {
  const { db, bucket, accountId, now } = context;
  let { state } = JSON.parse(job.payloadJson) as { state?: BackupState };
  const counted = (outcome: MetricOutcomes["backups"]): void =>
    context.metrics.count({
      accountId,
      metric: "backups",
      outcome,
      reason: "account",
    });
  if (state && now - startedAt(state) > BACKUP_STALE_MS) {
    counted("abandoned");
    await bucket
      .resumeMultipartUpload(state.key, state.uploadId)
      .abort()
      .catch(() => {
        // An expired upload is already gone.
      });
    state = undefined;
  }
  if (!state) {
    const started = await startBackup(
      db,
      bucket,
      accountId,
      context.backupKey,
      now
    );
    if (!started) {
      counted("skipped");
      return DAY;
    }
    state = started;
    savePayload(context, job, { state });
  }
  let next: BackupState | null;
  try {
    next = await backupSlice(db, bucket, accountId, context.backupKey, state, {
      ...(context.backupFrameBytes
        ? { frameBytes: context.backupFrameBytes }
        : {}),
      ...BACKUP_SLICE,
    });
  } catch (error) {
    if (!uploadLost(error)) {
      throw error;
    }
    // The multipart upload is gone, so the saved parts are too: start again from the beginning.
    console.warn(
      JSON.stringify({
        accountId,
        outcome: "backupRestarted",
        requestId: context.internal.requestId,
      })
    );
    counted("restarted");
    savePayload(context, job, {});
    return 1000;
  }
  if (next) {
    savePayload(context, job, { state: next });
    return 1000;
  }
  savePayload(context, job, {});
  counted("written");
  return DAY;
};

const autoEmpty = (context: JobContext, destroys: DestroyBudget): number => {
  if (context.settings.hold) {
    return DAY;
  }
  const ids: string[] = [];
  for (const [role, days] of [
    ["trash", context.settings.trashRetentionDays],
    ["junk", context.settings.junkRetentionDays],
  ] as const) {
    if (days <= 0) {
      continue;
    }
    ids.push(
      ...context.store.autoEmptyCandidates(
        role,
        context.now - days * DAY,
        100 - ids.length
      )
    );
  }
  const destroyed = context.store.destroyEmails(ids, destroys).unwrap();
  return ids.length === 100 || destroyed < ids.length ? 1000 : DAY;
};

/** Rows per bulk Directory post (`recordOutbounds`, `putShareTokens`), one at a time. */
const DIRECTORY_CHUNK = 100;

const queuedRows = (context: JobContext, job: Job): OutboundRecord[] => {
  const [current] = context.db.exec<{ payloadJson: string }>(
    "SELECT payloadJson FROM jobs WHERE id = ?",
    job.id
  );
  return current
    ? ((JSON.parse(current.payloadJson) as { rows?: OutboundRecord[] }).rows ??
        [])
    : [];
};

/**
 * Posts queued outbound records to the Directory in chunks of 100, one chunk at a time.
 * `recordOutbounds` is an upsert, so a retry may repeat rows. On a failure the rows not yet
 * acknowledged are kept and the job backs off; rows a send appended while the posts were in
 * flight are kept either way.
 */
const recordOutbound = async (
  context: JobContext,
  job: Job,
  deadline: number
): Promise<number | null> => {
  const { rows = [] } = JSON.parse(job.payloadJson) as {
    rows?: OutboundRecord[];
  };
  let unacknowledged: OutboundRecord[] = [];
  let failed = false;
  for (let index = 0; index < rows.length; index += DIRECTORY_CHUNK) {
    if (Date.now() >= deadline) {
      unacknowledged = rows.slice(index);
      break;
    }
    try {
      await context.directory.recordOutbounds(
        context.internal,
        rows.slice(index, index + DIRECTORY_CHUNK).map((row) => ({
          ...row,
          accountId: context.accountId,
        }))
      );
    } catch {
      unacknowledged = rows.slice(index);
      failed = true;
      break;
    }
  }
  // Appends only ever add to the end of the queued rows.
  const appended = queuedRows(context, job).slice(rows.length);
  if (unacknowledged.length > 0) {
    savePayload(context, job, { rows: [...unacknowledged, ...appended] });
    if (failed) {
      throw new Error("recordOutbounds failed");
    }
    return 1000;
  }
  if (appended.length > 0) {
    savePayload(context, job, { rows: appended });
    return 0;
  }
  return null;
};

/** Reposts live tokens at most daily, checkpointing each acknowledged page for yield or retry. */
const repostShareTokens = async (
  context: JobContext,
  job: Job,
  deadline: number
): Promise<number> => {
  const { db, now, directory, internal, accountId } = context;
  const { repostedAt = 0, afterShareId = "" } = JSON.parse(job.payloadJson) as {
    repostedAt?: number;
    afterShareId?: string;
  };
  if (now - repostedAt < DAY) {
    return HOUR;
  }
  let after = afterShareId;
  while (Date.now() < deadline) {
    const tokens = db.exec<{
      shareId: string;
      expiresAt: number;
      token: string;
    }>(
      "SELECT id AS shareId, expiresAt, token FROM shares WHERE id > ? AND expiresAt > ? ORDER BY id LIMIT ?",
      after,
      now,
      DIRECTORY_CHUNK
    );
    if (tokens.length > 0) {
      await directory.putShareTokens(
        internal,
        tokens.map((token) => ({ ...token, accountId }))
      );
    }
    const last = tokens.at(-1);
    if (tokens.length < DIRECTORY_CHUNK || !last) {
      savePayload(context, job, { repostedAt: now });
      return HOUR;
    }
    after = last.shareId;
    savePayload(context, job, { afterShareId: after, repostedAt });
  }
  return 1000;
};

/** Deletes one Share's object from the primary, then from the replica when one is bound. */
const deleteShareObject = async (
  context: JobContext,
  token: string
): Promise<void> => {
  const key = `acct/${context.accountId}/share/${token}`;
  await context.bucket.delete(key);
  if (context.replica) {
    await context.replica.delete(key);
  }
};

/**
 * Deletes the objects of Shares destroyed by `Share/set` (their rows and bytes are already gone).
 * A failure retries the whole list with backoff: deletes are idempotent and tokens never reused.
 */
const deleteShareObjects = async (
  context: JobContext,
  job: Job,
  deadline: number
): Promise<number | null> => {
  const { tokens = [] } = JSON.parse(job.payloadJson) as {
    tokens?: string[];
  };
  for (const [index, token] of tokens.entries()) {
    if (Date.now() >= deadline) {
      savePayload(context, job, { tokens: tokens.slice(index) });
      return 1000;
    }
    await deleteShareObject(context, token);
  }
  return null;
};

/** Deletes at most 100 expired Shares within the alarm budget, then heals Directory tokens. */
const expireShares = async (
  context: JobContext,
  job: Job,
  deadline: number
): Promise<number> => {
  const { db, store, now, directory, internal } = context;
  const shares = db.exec<{ id: string; token: string }>(
    "SELECT id, token FROM shares WHERE expiresAt <= ? ORDER BY expiresAt, id LIMIT 100",
    now
  );
  for (const share of shares) {
    if (Date.now() >= deadline) {
      return 1000;
    }
    await deleteShareObject(context, share.token);
    store.destroyShare(share.id).unwrap();
    context.waitUntil(directory.deleteShareToken(internal, share.token));
  }
  return shares.length === 100
    ? 1000
    : repostShareTokens(context, job, deadline);
};

/** How often a full `blob reconcile` pass starts. */
const RECONCILE_INTERVAL = 7 * DAY;

/** One page of the blob reconcile; at the end of a pass, logs the drift and counts the result. */
const reconcileBlobs = async (
  context: JobContext,
  job: Job
): Promise<number> => {
  const result = await reconcileSlice(
    context.db,
    context.bucket,
    context.accountId,
    JSON.parse(job.payloadJson) as ReconcileState,
    context.now
  );
  if (!result.done) {
    savePayload(context, job, result.state);
    return 1000;
  }
  const { orphans, missing } = result.report;
  const drift =
    Object.values(orphans).some((n) => n > 0) ||
    Object.values(missing).some((n) => n > 0);
  const line = JSON.stringify({
    accountId: context.accountId,
    missing,
    orphans,
    outcome: drift ? "blobDrift" : "blobReconciled",
    requestId: context.internal.requestId,
  });
  if (drift) {
    console.warn(line);
  } else {
    console.log(line);
  }
  context.metrics.count({
    accountId: context.accountId,
    metric: "blobReconcile",
    outcome: drift ? "drift" : "clean",
  });
  savePayload(context, job, {});
  return RECONCILE_INTERVAL;
};

/**
 * A `record outbound` job retries at least every five minutes, well inside the hour an event for an
 * unrecorded provider id is retried (`RECORD_GRACE_MS`).
 */
const RECORD_RETRY_CAP = 5 * 60_000;

/**
 * A send job that throws follows the send schedule; other jobs back off exponentially to 6 h, a
 * `record outbound` job to five minutes.
 */
const failureBackoff = (job: Job): number => {
  if (job.kind === "send") {
    return (
      SEND_BACKOFF[Math.min(job.attempts, SEND_BACKOFF.length - 1)] ??
      MAX_RETRY_AFTER
    );
  }
  return Math.min(
    job.kind === "record outbound" ? RECORD_RETRY_CAP : MAX_RETRY_AFTER,
    60_000 * 2 ** Math.min(job.attempts, 9)
  );
};

/**
 * Stores again the draft a send every recipient refused, or a suspension canceled, had destroyed
 * through onSuccessDestroyEmail, as user undo does. A read that throws is retried as any job; a
 * draft that cannot be stored is logged as lost.
 */
const restoreDestroyedDraft = async (
  context: JobContext,
  job: Job
): Promise<null> => {
  const { draft, emailId, submissionId } = JSON.parse(
    job.payloadJson
  ) as RestoreDraftPayload;
  // Outside any request's parse allowance, alone in its alarm as a request's first parse would be.
  const stored = await restoreDraft(context, context.blobs, draft, null);
  const line = JSON.stringify({
    accountId: context.accountId,
    emailId,
    event: stored.isOk()
      ? "submission.undoRestoredDraft"
      : "submission.undoLostDraft",
    submissionId,
    ...(stored.isOk()
      ? { restoredId: stored.value.id }
      : { error: stored.error.type }),
  });
  if (stored.isOk()) {
    console.log(line);
  } else {
    console.warn(line);
  }
  return null;
};

/**
 * Trains `TRAIN_PER_RUN` of the Emails a User labelled, in order; the rest wait for the next run.
 * Jobs run oldest first: one waits until an older `bayes train` job is due, even one backing off
 * after a failure, so an earlier batch never overwrites a later label.
 */
const trainBayes = (context: JobContext, job: Job): number | null => {
  const [older] = context.db.exec<{ dueAt: number }>(
    "SELECT dueAt FROM jobs WHERE kind = ? AND id < ? ORDER BY id LIMIT 1",
    BAYES_TRAIN_JOB,
    job.id
  );
  if (older) {
    return Math.max(0, older.dueAt - context.now);
  }
  const { pending } = JSON.parse(job.payloadJson) as {
    pending: [number, BayesLabel][];
  };
  for (const [emailId, label] of pending.slice(0, TRAIN_PER_RUN)) {
    trainEmail(context.db, context.store, emailId, label, context.now);
  }
  const rest = pending.slice(TRAIN_PER_RUN);
  if (rest.length === 0) {
    return null;
  }
  savePayload(context, job, { pending: rest });
  return 0;
};

/** The history prune: Change history, send events and logs, deleted blobs and receipts. */
const pruneHistory = (context: JobContext): number => {
  context.store.pruneHistory(context.now);
  context.db.run(
    "DELETE FROM do_send_events WHERE at < ?",
    context.now - 30 * DAY
  );
  context.db.run("DELETE FROM send_log WHERE at < ?", context.now - DAY);
  pruneDeletedBlobs(context.db, context.now);
  context.db.run(
    "DELETE FROM do_delivery_receipts WHERE at < ?",
    context.now - DELIVERY_RECEIPT_RETENTION
  );
  context.db.run(
    "DELETE FROM outbound_risk WHERE bucket < ?",
    context.now - DAY
  );
  return DAY;
};

/**
 * The vacation prune: forgets the vacation replies sent more than 30 days ago, and the Sieve
 * duplicate ids that expired.
 */
const pruneVacation = (context: JobContext): number => {
  context.store.pruneVacationReplies(context.now - 30 * DAY);
  context.store.pruneSieveState(context.now);
  return DAY;
};

/** The most SMTP Submissions one `submission prune` run destroys. */
const SUBMISSION_PRUNE_LIMIT = 500;

/** A run's outcome: the delay until the job runs again, null once it is done, or `WAITS`. */
type JobResult = number | null | typeof WAITS;

/**
 * A job run's handler; `destroys` and `parses` are the alarm's, which every job destroying Emails
 * or parsing a message shares.
 */
type JobHandler = (
  context: JobContext,
  job: Job,
  deadline: number,
  destroys: DestroyBudget,
  parses: ParseAllowance
) => JobResult | Promise<JobResult>;

/** Releases the Emails destroyed under a hold that has lifted, a page a run. */
export const PURGE_HELD_JOB = "purge held";
/** Retries a usage report the Directory did not acknowledge. */
export const USAGE_REPORT_JOB = "report usage";
/** Retries one Share token put or delete the Directory did not acknowledge. */
export const SHARE_TOKEN_JOB = "share token";

/** Each job kind's handler: the delay until it runs again, or null once it is done. */
const JOB_HANDLERS: Record<string, JobHandler> = {
  // A restore's activation (ADR 0007), queued so the Directory's job run posts nothing meanwhile.
  "announce states": (context) => {
    context.announceStates?.();
    return null;
  },
  "auto-empty": (context, _job, _deadline, destroys) =>
    autoEmpty(context, destroys),
  backup: (context, job) => runBackup(context, job),
  [BAYES_TRAIN_JOB]: (context, job) => trainBayes(context, job),
  "backup retention": (context, job) => sweepPrefix(context, job),
  "blob delete": deleteBlobs,
  "blob reconcile": (context, job) => reconcileBlobs(context, job),
  [BLOB_VERIFY_JOB]: verifyBlob,
  // The Correspondents' domain keys under new skeleton data, a page a run (ADR 0052).
  [CONTACT_DOMAINS_JOB]: (context, job) => {
    const next = rekeyContactDomains(context.db, job.payloadJson);
    if (next === null) {
      return null;
    }
    savePayload(context, job, next);
    return 0;
  },
  "history prune": (context) => pruneHistory(context),
  // A destroyed Mailbox's remaining Memberships, one slice a run, so no request runs them all.
  [MAILBOX_DESTROY_JOB]: (context, job, _deadline, destroys) => {
    const { mailboxId } = JSON.parse(job.payloadJson) as { mailboxId: number };
    return context.store.removeDestroyedMailbox(mailboxId, destroys) ? 0 : null;
  },
  // Destroyed Emails' full-text rows, one slice a run (ADR 0046).
  [FTS_PURGE_JOB]: (context) => (context.store.purgeStaleFts() ? 0 : null),
  // A received scheduling message (ADR 0032), queued by its delivery; its iCalendar is parsed
  // within the alarm's allowance (ADR 0050), as one part.
  [ITIP_JOB]: (context, job, _deadline, _destroys, parses) => {
    // Given up before the payload is read: a payload that threw in an earlier run throws again.
    if (job.attempts >= ITIP_ATTEMPTS) {
      return itipJob(context, job);
    }
    const { calendar } = JSON.parse(job.payloadJson) as {
      calendar: { text: string };
    };
    return takeParse(parses, calendar.text.length, false, 1) === null
      ? WAITS
      : itipJob(context, job);
  },
  [IMPORT_JOB]: (context) =>
    importJob(context.store, context.settings, context.now, (importId) =>
      context.startImport?.(importId)
    ),
  // Done at once, purging nothing, when the hold was set again: its next lift queues another.
  [PURGE_HELD_JOB]: (context) => (context.store.purgeHeld().more ? 0 : null),
  "record outbound": recordOutbound,
  "release reservation": async (context, job) => {
    await releaseReservation(
      context.db,
      context.store,
      job.payloadJson,
      (domain, count, day) =>
        context.directory.releaseSends(context.internal, domain, count, day)
    );
    return null;
  },
  "report suspension": async (context, job) => {
    const { trigger } = JSON.parse(job.payloadJson) as { trigger: string };
    await context.directory.reportSuspension(
      context.internal,
      context.accountId,
      trigger
    );
    return null;
  },
  // A usage report the Directory did not acknowledge: the usage as it is now, stamped now.
  [USAGE_REPORT_JOB]: async (context) => {
    await context.directory.updateUsage(
      context.internal,
      context.accountId,
      context.store.usedBytes(),
      Date.now()
    );
    return null;
  },
  "restore draft": (context, job) => restoreDestroyedDraft(context, job),
  // A retired viewer id's own `$seen` rows, one slice a run (ADR 0024).
  [SEEN_GC_JOB]: (context) => (context.store.collectSeen() ? 0 : null),
  send: (context, job, deadline, _destroys, parses) =>
    jobSend(context, job, deadline, parses),
  // Object shares (ADR 0031): each reads what it tells when it runs.
  [SHARE_ALARM_JOB]: (context, job) => shareAlarmJob(context, job),
  [SHARE_AUDIT_JOB]: (context, job) => shareAuditJob(context, job.payloadJson),
  [SHARE_CHILD_ALARM_JOB]: (context, job) => shareChildAlarmJob(context, job),
  [SHARE_DIGEST_COPY_JOB]: (context, job) =>
    shareDigestCopyJob(context, job.payloadJson),
  "share delete": deleteShareObjects,
  [SHARE_EDGE_JOB]: (context, job) => shareEdgeJob(context, job.payloadJson),
  "share expiry": expireShares,
  [SHARE_NOTICE_JOB]: shareNoticeJob,
  "share reconcile": (context) => shareReconcileJob(context),
  // A Share token post the Directory did not acknowledge: put if the Share still has the token,
  // deleted otherwise.
  [SHARE_TOKEN_JOB]: async (context, job) => {
    const { shareId, token } = JSON.parse(job.payloadJson) as {
      shareId: string;
      token: string;
    };
    const share = context.store.getShare(shareId);
    await (share?.token === token
      ? context.directory.putShareToken(context.internal, {
          accountId: context.accountId,
          expiresAt: share.expiresAt,
          shareId,
          token,
        })
      : context.directory.deleteShareToken(context.internal, token));
    return null;
  },
  // An SMTP Submission's due DSN, queued by the store as its recipients settle.
  [SMTP_DSN_JOB]: (context, job, _deadline, _destroys, parses) =>
    smtpDsnJob(context, job, parses),
  // SMTP Submissions are kept 7 days after their last reportable event: 500 a run, daily, and
  // again in a minute while a run meets the limit, so a backlog drains.
  "submission prune": (context) =>
    context.store.pruneSmtpSubmissions(context.now, SUBMISSION_PRUNE_LIMIT) <
    SUBMISSION_PRUNE_LIMIT
      ? DAY
      : 60_000,
  "trace retention": (context, job) => sweepPrefix(context, job),
  "upload expiry": (context, _job, deadline) =>
    expireUploads(context, deadline),
  "vacation prune": (context) => pruneVacation(context),
};

const handleJob = (
  context: JobContext,
  job: Job,
  deadline: number,
  destroys: DestroyBudget,
  parses: ParseAllowance
): JobResult | Promise<JobResult> => {
  const handler = Object.hasOwn(JOB_HANDLERS, job.kind)
    ? JOB_HANDLERS[job.kind]
    : undefined;
  if (!handler) {
    throw new Error("Unsupported Account job kind");
  }
  return handler(context, job, deadline, destroys, parses);
};

/** A failed backup or blob reconcile run is also counted as that job's result, for the alerts. */
const countJobFailure = (context: JobContext, job: Job): void => {
  if (job.kind === "backup") {
    context.metrics.count({
      accountId: context.accountId,
      metric: "backups",
      outcome: "failed",
      reason: "account",
    });
  } else if (job.kind === "blob reconcile") {
    context.metrics.count({
      accountId: context.accountId,
      metric: "blobReconcile",
      outcome: "failed",
    });
  }
};

/**
 * Deletes a finished job, or re-arms one that completed a run; `job` is its row before the run's
 * start was marked (`markStarted`). One that `WAITS` keeps that row's due time and attempts.
 */
const settleJob = (
  context: JobContext,
  job: Job,
  delay: number | null | typeof WAITS,
  late: boolean
): void => {
  if (delay === null) {
    releaseBlobHold(context.db, context.store, job.id, context.now);
    context.db.run("DELETE FROM jobs WHERE id = ?", job.id);
    context.sendMime.delete(job.id);
    return;
  }
  if (delay === WAITS) {
    context.db.run(
      "UPDATE jobs SET dueAt = ?, attempts = ? WHERE id = ?",
      job.dueAt,
      job.attempts,
      job.id
    );
    return;
  }
  // `attempts` counts consecutive failed runs; a run that completes resets it. A job started past
  // the deadline yields before any work, so it keeps an escalated failure backoff.
  context.db.run(
    "UPDATE jobs SET dueAt = ?, attempts = ? WHERE id = ?",
    Date.now() + delay,
    late ? job.attempts : 0,
    job.id
  );
};

/** The `meta` key naming the job a run started and has not settled. */
const JOB_RUNNING = "do_job_running";

/**
 * Marks a run started before it does any work, durably: the job counts a failed attempt and backs
 * off as one, until the run settles it. A run the platform ends with the isolate (about 1 s of CPU)
 * never reaches the job's catch; its mark stays, so that job waits while others run (ADR 0050).
 */
const markStarted = async (context: JobContext, job: Job): Promise<void> => {
  context.db.run(
    "UPDATE jobs SET attempts = attempts + 1, dueAt = ? WHERE id = ?",
    Date.now() + failureBackoff(job),
    job.id
  );
  putMeta(context.db, JOB_RUNNING, job.id);
  await context.flush?.();
};

/**
 * A run an earlier alarm started and never settled: the isolate ended under it. It counts as that
 * job's failed run, logged and alerted as one; its mark already backed it off.
 */
const reportInterrupted = (context: JobContext): void => {
  const running = meta(context.db, JOB_RUNNING);
  if (running === null) {
    return;
  }
  context.db.run("DELETE FROM meta WHERE key = ?", JOB_RUNNING);
  const [job] = context.db.exec<Job>(
    "SELECT * FROM jobs WHERE id = ?",
    Number(running)
  );
  if (!job) {
    return;
  }
  context.metrics.count({
    accountId: context.accountId,
    metric: "jobs",
    outcome: "failed",
    reason: job.kind,
    value: 0,
  });
  countJobFailure(context, job);
  console.error(
    JSON.stringify({
      accountId: context.accountId,
      attempts: job.attempts,
      job: job.kind,
      outcome: "jobInterrupted",
      requestId: context.internal.requestId,
    })
  );
};

/**
 * What one alarm's jobs may do between them (ADR 0050): one parse allowance (ADR 0047), about
 * 330 ms of work. Each run takes its kind's dearest measured run in milliseconds at 250k Emails in
 * local workerd, as parse bytes at the allowance's rate, before it starts; a send's risk score takes
 * its message's parse bound as well. A job the allowance cannot take stays due for the next alarm,
 * armed at once; an alarm's first job always runs.
 */
const ALARM_MS = 330;
export const PARSE_BYTES_PER_MS = parseAllowance().bytes / ALARM_MS;
/** A run of a kind not listed: a page of a periodic job, measured at 1 to 10 ms. */
export const JOB_MS = 20;
const JOB_MS_BY_KIND: Readonly<Record<string, number>> = {
  // The whole alarm: a backup slice and a restored draft's build and parse each run alone.
  backup: ALARM_MS,
  "restore draft": ALARM_MS,
  // 88 to 95 ms (ADR 0046).
  [FTS_PURGE_JOB]: 95,
  // 36 to 44 ms a slice (ADR 0046).
  [MAILBOX_DESTROY_JOB]: 45,
  // 26 to 58 ms a run of 1,500 Correspondents, each with a domain of its own (ADR 0052).
  [CONTACT_DOMAINS_JOB]: 60,
};

/** Takes a run of `kind` from the alarm's work: false, taking nothing, past what is left. */
const takeWork = (work: ParseAllowance, kind: string): boolean => {
  const cost = (JOB_MS_BY_KIND[kind] ?? JOB_MS) * PARSE_BYTES_PER_MS;
  if (!admits(work, cost)) {
    return false;
  }
  work.bytes -= cost;
  return true;
};

export const runJobs = async (context: JobContext): Promise<void> => {
  // Cooperative: preparation, an in-flight SEND or another job can overrun the one-second budget.
  const deadline = Date.now() + 1000;
  reportInterrupted(context);
  const due = context.db.exec<{ id: number }>(
    "SELECT id FROM jobs WHERE dueAt <= ? ORDER BY dueAt, id LIMIT 16",
    context.now
  );
  let destroying = false;
  // The Emails this alarm's jobs may destroy between them, as one request may (ADR 0046), and
  // the work they may do.
  const destroys = destroyBudget();
  const work = parseAllowance();
  for (const { id } of due) {
    // Read again: an earlier job in this slice may have deleted it or appended to its payload.
    const [job] = context.db.exec<Job>("SELECT * FROM jobs WHERE id = ?", id);
    if (!job) {
      continue;
    }
    // One Mailbox destroy slice a run: its SQL is synchronous, so Date.now() does not advance and
    // the deadline below would let every due destroy run in this one request.
    if (job.kind === MAILBOX_DESTROY_JOB && destroying) {
      context.db.run(
        "UPDATE jobs SET dueAt = ? WHERE id = ?",
        Date.now() + 1000,
        job.id
      );
      continue;
    }
    if (!takeWork(work, job.kind)) {
      continue;
    }
    destroying ||= job.kind === MAILBOX_DESTROY_JOB;
    const started = Date.now();
    const measured = context.performance?.measure("alarm", job.kind);
    const counted = (outcome: MetricOutcomes["jobs"]): void => {
      measured?.();
      context.metrics.count({
        accountId: context.accountId,
        metric: "jobs",
        outcome,
        reason: job.kind,
        value: Date.now() - started,
      });
    };
    try {
      await markStarted(context, job);
      const delay = await handleJob(context, job, deadline, destroys, work);
      settleJob(context, job, delay, started >= deadline);
      context.db.run("DELETE FROM meta WHERE key = ?", JOB_RUNNING);
      // Only once the job's own row is settled: a failed write there makes it a failed run.
      counted("done");
    } catch (error) {
      // Caught per job, never left to the platform: a throwing alarm is retried at most 6 times,
      // backing off from 2 s, then dropped (Alarms docs, read 2026-10-13).
      counted("failed");
      countJobFailure(context, job);
      if (storageFull(error)) {
        context.metrics.count({
          accountId: context.accountId,
          metric: "sqliteFull",
          outcome: "full",
        });
      }
      console.error(
        JSON.stringify({
          accountId: context.accountId,
          job: job.kind,
          outcome: "jobFailed",
          requestId: context.internal.requestId,
        })
      );
      // Its start mark counted the attempt already.
      context.db.run(
        "UPDATE jobs SET dueAt = ?, attempts = ? WHERE id = ?",
        Date.now() + failureBackoff(job),
        job.attempts + 1,
        job.id
      );
      context.db.run("DELETE FROM meta WHERE key = ?", JOB_RUNNING);
    }
    // The Account re-arms from jobs after this operation, letting queued requests run first.
    if (Date.now() >= deadline) {
      break;
    }
  }
};
