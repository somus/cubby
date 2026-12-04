import { AccountStore } from "@cubby/store";
import type { Db } from "@cubby/store";

import type { JobContext } from "../src/account/jobs";
import { enqueue, putMeta } from "../src/account/persistence";
import { noMetrics } from "../src/metrics/points";

export const BLOB_DELETE_NOW = 1_790_000_000_000;

/** Only the dependencies used by the blob delete job; R2 has no latency. */
export const blobDeleteContext = (db: Db): JobContext => {
  const store = new AccountStore(db, { now: () => BLOB_DELETE_NOW });
  store.initialize("blob-delete");
  return {
    accountId: "blob-delete",
    bucket: { delete: () => Promise.resolve() } as unknown as R2Bucket,
    db,
    internal: { requestId: "blob-delete" },
    metrics: noMetrics,
    now: BLOB_DELETE_NOW,
    sendMime: new Map(),
    store,
  } as JobContext;
};

/** Synthetic roots keep the fixture focused on GC work, without creating unrelated Email data. */
export const seedBlobDeletion = (
  db: Db,
  expired: number,
  live: number
): void => {
  db.run(
    `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ?)
     INSERT INTO blobs (hash, size, refcount, deleteAfter)
     SELECT printf('%064d', i), 1, 0, ? FROM n`,
    expired,
    BLOB_DELETE_NOW
  );
  if (live > 0) {
    db.run(
      `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ?)
       INSERT INTO blobs (hash, size, refcount, deleteAfter)
       SELECT 'live-' || printf('%064d', i), 1, 1, NULL FROM n`,
      live
    );
  }
  putMeta(db, "used_bytes", expired + live);
  db.run("DELETE FROM jobs");
  enqueue(db, "blob delete", BLOB_DELETE_NOW);
};
