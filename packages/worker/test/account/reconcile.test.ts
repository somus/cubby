import { openNodeDb } from "@cubby/sql/node";
import type { NodeDb } from "@cubby/sql/node";
import { migrate } from "@cubby/store";
import type { Db, SqlValue } from "@cubby/store";
import { afterEach, describe, expect, it } from "vitest";

import { migrateAccount } from "../../src/account/persistence";
import { reconcileSlice } from "../../src/account/reconcile";
import type {
  ReconcileReport,
  ReconcileState,
} from "../../src/account/reconcile";

const NOW = Date.parse("2026-10-13T12:00:00Z");
const DAY = 86_400_000;
const OLD = NOW - DAY;
const PREFIX = "acct/account-1/";

let opened: NodeDb[] = [];
afterEach(() => {
  for (const db of opened) {
    db.close();
  }
  opened = [];
});

const database = (): NodeDb => {
  const db = openNodeDb();
  opened.push(db);
  migrate(db);
  migrateAccount(db);
  return db;
};

/** Lists keys in order with an R2-style cursor and records every call. */
const bucketOf = (objects: Map<string, number>) => {
  const deletes: unknown[] = [];
  const lists: R2ListOptions[] = [];
  const bucket = {
    delete: (keys: unknown) => {
      deletes.push(keys);
      return Promise.resolve();
    },
    list: (options: R2ListOptions) => {
      lists.push(options);
      const keys = [...objects.keys()]
        .filter(
          (key) =>
            key.startsWith(options.prefix ?? "") &&
            (options.cursor === undefined || key > options.cursor)
        )
        .toSorted();
      const page = keys.slice(0, options.limit ?? 1000);
      const truncated = page.length < keys.length;
      return Promise.resolve({
        delimitedPrefixes: [],
        objects: page.map((key) => ({
          key,
          uploaded: new Date(objects.get(key) ?? 0),
        })),
        truncated,
        ...(truncated ? { cursor: page.at(-1) } : {}),
      });
    },
    put: () => {
      deletes.push("put");
      return Promise.resolve(null);
    },
  } as unknown as R2Bucket;
  return { bucket, deletes, lists };
};

const run = async (
  db: Db,
  bucket: R2Bucket,
  page: number
): Promise<{ report: ReconcileReport; runs: number }> => {
  let state: ReconcileState = {};
  for (let runs = 1; runs < 100; runs += 1) {
    // oxlint-disable-next-line no-await-in-loop -- slices run one after another, as the job does
    const result = await reconcileSlice(
      db,
      bucket,
      "account-1",
      structuredClone(state),
      NOW,
      page
    );
    if (result.done) {
      return { report: result.report, runs };
    }
    ({ state } = result);
  }
  throw new Error("reconcile did not finish");
};

const seed = (db: NodeDb) => {
  for (const [hash, deleteAfter] of [
    ["aaaa", null],
    ["mmmm", null],
    // Missing: a referenced row without its object.
    ["tttt", null],
    // Due for deletion: its object may already be gone.
    ["zzzz", NOW - 1],
  ] as const) {
    db.run(
      "INSERT INTO blobs (hash, size, refcount, deleteAfter) VALUES (?, 1, ?, ?)",
      hash,
      deleteAfter === null ? 1 : 0,
      deleteAfter
    );
  }
  db.run(
    "INSERT INTO uploads (blobId, size, sha256, createdAt, expiresAt) VALUES ('ukept', 1, 'x', ?, ?), ('ulost', 1, 'x', ?, ?)",
    OLD,
    NOW + DAY,
    OLD,
    NOW + DAY
  );
  db.run(
    `INSERT INTO shares (id, blobHash, token, name, type, size, expiresAt, createdAt, createdChange, updatedChange)
     VALUES ('s1', 'aaaa', 'tok-kept', 'a', 'text/plain', 1, ?, ?, 0, 0),
            ('s2', 'aaaa', 'tok-lost', 'b', 'text/plain', 1, ?, ?, 0, 0)`,
    NOW + DAY,
    OLD,
    NOW + DAY,
    OLD
  );
  return new Map<string, number>([
    [`${PREFIX}aaaa`, OLD],
    [`${PREFIX}mmmm`, OLD],
    [`${PREFIX}backup/2026-10-12.jsonl.gz`, OLD],
    // Orphans: objects no row owns.
    [`${PREFIX}orphan`, OLD],
    [`${PREFIX}share/tok-gone`, OLD],
    [`${PREFIX}up/stray`, OLD],
    // Too young to judge: its row may not be committed yet.
    [`${PREFIX}young`, NOW - 60_000],
    [`${PREFIX}share/tok-kept`, OLD],
    [`${PREFIX}trace/2026-10-13/1.jsonl`, OLD],
    [`${PREFIX}up/kept`, OLD],
    // Another Account's object is never listed.
    ["acct/account-2/aaaa", OLD],
  ]);
};

describe("blob reconcile", () => {
  it.each([1, 2, 3, 1000])(
    "reports orphans and missing objects in both directions with pages of %d",
    async (page) => {
      const db = database();
      const objects = seed(db);
      const { bucket, deletes } = bucketOf(objects);
      const { report } = await run(db, bucket, page);
      expect(report).toEqual({
        missing: { blob: 1, share: 1, upload: 1 },
        orphans: { blob: 1, share: 1, upload: 1 },
      });
      // Reports only.
      expect(deletes).toEqual([]);
    }
  );

  it.each([1, 1000])(
    "counts Submission, Sieve and redirect-hold roots as owners with pages of %d",
    async (page) => {
      const db = database();
      db.run(
        "INSERT INTO submission_blobs (hash, size, refcount, deleteAfter) VALUES ('ssub', 1, 1, NULL), ('sboth', 1, 1, NULL)"
      );
      db.run(
        "INSERT INTO sieve_blobs (hash, size, refcount, deleteAfter) VALUES ('ssieve', 1, 1, NULL)"
      );
      db.run(
        "INSERT INTO do_blob_holds (jobId, hash, size) VALUES (1, 'shold', 1)"
      );
      // A hash with a due Email row but a live Submission row is still live.
      db.run(
        "INSERT INTO blobs (hash, size, refcount, deleteAfter) VALUES ('sboth', 1, 0, ?)",
        NOW - 1
      );
      const present = await run(
        db,
        bucketOf(
          new Map(
            ["ssub", "ssieve", "shold", "sboth"].map((hash) => [
              `${PREFIX}${hash}`,
              OLD,
            ])
          )
        ).bucket,
        page
      );
      expect(present.report).toEqual({
        missing: { blob: 0, share: 0, upload: 0 },
        orphans: { blob: 0, share: 0, upload: 0 },
      });
      const absent = await run(db, bucketOf(new Map()).bucket, page);
      expect(absent.report.missing.blob).toBe(4);
    }
  );

  it.each([1, 1000])(
    "deletes only up/ objects with no Upload row older than two days, with pages of %d",
    async (page) => {
      const db = database();
      const objects = seed(db);
      const STALE = NOW - 2 * DAY - 1;
      objects.set(`${PREFIX}up/scratch`, STALE);
      objects.set(`${PREFIX}up/kept`, STALE);
      objects.set(`${PREFIX}orphan`, STALE);
      objects.set(`${PREFIX}share/tok-gone`, STALE);
      const { bucket, deletes } = bucketOf(objects);
      const { report } = await run(db, bucket, page);
      expect(report.orphans).toEqual({ blob: 1, share: 1, upload: 2 });
      // `up/stray` is a day old, `up/kept` has its row, and other kinds are only reported.
      expect(deletes.flat()).toEqual([`${PREFIX}up/scratch`]);
    }
  );

  it("reports and moves on when the stray delete fails", async () => {
    const db = database();
    const objects = seed(db);
    objects.set(`${PREFIX}up/scratch`, NOW - 2 * DAY - 1);
    const { bucket } = bucketOf(objects);
    bucket.delete = () => Promise.reject(new Error("R2 refused"));
    const { report } = await run(db, bucket, 1000);
    expect(report.orphans).toEqual({ blob: 1, share: 1, upload: 2 });
  });

  it("an empty prefix with no rows is clean in one run", async () => {
    const db = database();
    const { bucket } = bucketOf(new Map());
    expect(await run(db, bucket, 1000)).toEqual({
      report: {
        missing: { blob: 0, share: 0, upload: 0 },
        orphans: { blob: 0, share: 0, upload: 0 },
      },
      runs: 1,
    });
  });

  it.each([false, true])(
    "bounds SQL-only missing objects after an empty or final listing (has object: %s)",
    async (hasObject) => {
      const db = database();
      db.run(
        `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 203)
         INSERT INTO blobs (hash, size, refcount, deleteAfter)
         SELECT printf('%064d', i), 1, 1, NULL FROM n`
      );
      const objects = new Map<string, number>();
      if (hasObject) {
        objects.set(`${PREFIX}${"1".padStart(64, "0")}`, OLD);
      }
      const { bucket, lists } = bucketOf(objects);
      let returned = 0;
      const observed: Db = {
        ...db,
        exec: <T>(sql: string, ...params: SqlValue[]): T[] => {
          const rows = db.exec<T>(sql, ...params);
          returned = Math.max(returned, rows.length);
          return rows;
        },
      };
      const { report, runs } = await run(observed, bucket, 11);
      expect(report).toEqual({
        missing: { blob: hasObject ? 202 : 203, share: 0, upload: 0 },
        orphans: { blob: 0, share: 0, upload: 0 },
      });
      expect(returned).toBeLessThanOrEqual(11);
      expect(runs).toBeGreaterThan(18);
      expect(lists).toHaveLength(1);
    }
  );

  it.each([1, 2, 3, 7, 1000])(
    "preserves the pre-seek drift counts across subprefixes and overlapping roots (page %d)",
    async (page) => {
      const db = database();
      const objects = seed(db);
      db.run(
        `INSERT INTO blobs (hash, size, refcount, deleteAfter)
         VALUES ('held', 1, 0, ?), ('future', 1, 0, ?), ('shared', 1, 0, ?)`,
        NOW,
        NOW + 1,
        NOW
      );
      db.run(
        "INSERT INTO submission_blobs (hash, size, refcount, deleteAfter) VALUES ('shared', 1, 1, NULL), ('sieve', 1, 0, ?)",
        NOW
      );
      db.run(
        "INSERT INTO sieve_blobs (hash, size, refcount, deleteAfter) VALUES ('sieve', 1, 1, NULL)"
      );
      db.run(
        "INSERT INTO do_blob_holds (jobId, hash, size) VALUES (1, 'held', 1), (2, 'held', 1)"
      );
      db.run(
        "INSERT INTO uploads (blobId, size, sha256, createdAt, expiresAt) VALUES ('uexpired', 1, 'x', ?, ?)",
        OLD,
        NOW
      );
      db.run(
        `INSERT INTO shares (id, blobHash, token, name, type, size, expiresAt, createdAt, createdChange, updatedChange)
         VALUES ('expired', 'aaaa', 'expired', 'a', 'text/plain', 1, ?, ?, 0, 0)`,
        NOW,
        OLD
      );
      objects.set(`${PREFIX}up/expired`, OLD);
      objects.set(`${PREFIX}share/expired`, OLD);
      objects.set(`${PREFIX}trace/last`, OLD);
      // These counts are also exercised against the implementation on master before the rewrite.
      const present = await run(db, bucketOf(objects).bucket, page);
      expect(present.report).toEqual({
        missing: { blob: 5, share: 1, upload: 1 },
        orphans: { blob: 1, share: 1, upload: 1 },
      });
      const absent = await run(db, bucketOf(new Map()).bucket, page);
      expect(absent.report).toEqual({
        missing: { blob: 7, share: 2, upload: 2 },
        orphans: { blob: 0, share: 0, upload: 0 },
      });
    }
  );
});
