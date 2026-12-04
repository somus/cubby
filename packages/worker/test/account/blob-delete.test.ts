import { openNodeDb } from "@cubby/sql/node";
import type { NodeDb } from "@cubby/sql/node";
import { migrate } from "@cubby/store";
import { afterEach, expect, test, vi } from "vitest";

import { holdBlob } from "../../src/account/blob-holds";
import { runJobs } from "../../src/account/jobs";
import { DAY, HOUR, migrateAccount } from "../../src/account/persistence";
import type { Job } from "../../src/account/persistence";
import { R2_CALL_TIMEOUT_MS } from "../../src/r2-deadline";
import {
  BLOB_DELETE_NOW,
  blobDeleteContext,
  seedBlobDeletion,
} from "../blob-delete-fixture";
import { FakeBucket } from "../support/fake-bucket";

const opened: NodeDb[] = [];
const hashOf = (n: number): string => String(n).padStart(64, "0");
const keyOf = (n: number): string => `acct/blob-delete/${hashOf(n)}`;
const deletionJob = (db: NodeDb): Job => {
  const [job] = db.exec<Job>("SELECT * FROM jobs WHERE kind = 'blob delete'");
  if (!job) {
    throw new Error("missing blob delete job");
  }
  return job;
};

const setup = (expired: number) => {
  vi.spyOn(Date, "now").mockReturnValue(BLOB_DELETE_NOW);
  const db = openNodeDb();
  opened.push(db);
  migrate(db);
  migrateAccount(db);
  const context = blobDeleteContext(db);
  seedBlobDeletion(db, expired, 0);
  const deleted = vi.spyOn(context.bucket, "delete");
  return { context, db, deleted };
};

afterEach(() => {
  for (const db of opened.splice(0)) {
    db.close();
  }
  vi.restoreAllMocks();
});

test("held and alternate live roots at the front do not starve a later page", async () => {
  const { context, db, deleted } = setup(201);
  db.run(
    "INSERT INTO do_blob_holds (jobId, hash, size) SELECT row_number() OVER (ORDER BY hash), hash, size FROM blobs WHERE hash <= ?",
    hashOf(100)
  );
  db.run(
    "INSERT INTO sieve_blobs (hash, size, refcount, deleteAfter) SELECT hash, size, 1, NULL FROM blobs WHERE hash > ? AND hash <= ?",
    hashOf(100),
    hashOf(200)
  );
  await runJobs(context);
  expect(deleted).not.toHaveBeenCalled();
  expect(JSON.parse(deletionJob(db).payloadJson)).toEqual({
    cursor: { deleteAfter: BLOB_DELETE_NOW, hash: hashOf(100) },
  });
  // A fresh store/context models the job resuming after an eviction.
  vi.spyOn(Date, "now").mockReturnValue(deletionJob(db).dueAt);
  await runJobs({ ...blobDeleteContext(db), now: deletionJob(db).dueAt });
  expect(JSON.parse(deletionJob(db).payloadJson)).toEqual({
    cursor: { deleteAfter: BLOB_DELETE_NOW, hash: hashOf(200) },
  });
  vi.spyOn(Date, "now").mockReturnValue(deletionJob(db).dueAt);
  await runJobs({ ...context, now: deletionJob(db).dueAt });
  expect(deleted.mock.calls).toEqual([[keyOf(201)]]);
  expect(deletionJob(db)).toMatchObject({
    dueAt: BLOB_DELETE_NOW + 2000 + HOUR,
    payloadJson: "{}",
  });
  expect(context.store.usage().usedBytes).toBe(200);
  // A released hold behind the cursor is revisited on the next pass.
  db.run("DELETE FROM do_blob_holds WHERE hash = ?", hashOf(1));
  await runJobs({ ...context, now: deletionJob(db).dueAt });
  expect(deleted.mock.calls).toEqual([[keyOf(201)], [keyOf(1)]]);
});

test.each(["submission_blobs", "sieve_blobs"])(
  "%s protects a shared hash while live, in grace, or without a deadline",
  async (table) => {
    const { context, db, deleted } = setup(4);
    db.run(
      `INSERT INTO ${table} (hash, size, refcount, deleteAfter) VALUES (?, 1, 1, NULL), (?, 1, 0, ?), (?, 1, 0, NULL)`,
      hashOf(1),
      hashOf(2),
      BLOB_DELETE_NOW + HOUR,
      hashOf(3)
    );
    await runJobs(context);
    expect(deleted.mock.calls).toEqual([[keyOf(4)]]);
    expect(context.store.usage().usedBytes).toBe(3);
  }
);

test.each(["reference", "hold"])(
  "rechecks a %s acquired after selecting the page, before deleting its object",
  async (protection) => {
    const { context, db, deleted } = setup(2);
    deleted.mockImplementationOnce(() => {
      if (protection === "reference") {
        db.run(
          "UPDATE blobs SET refcount = 1, deleteAfter = NULL WHERE hash = ?",
          hashOf(2)
        );
      } else {
        holdBlob(db, 999, hashOf(2), 1);
      }
      return Promise.resolve();
    });
    await runJobs(context);
    expect(deleted.mock.calls).toEqual([[keyOf(1)]]);
    expect(context.store.blobStatus(hashOf(2))).not.toBeNull();
    expect(context.store.usage().usedBytes).toBe(1);
    expect(
      db.exec("SELECT 1 FROM do_deleted_blobs WHERE hash = ?", hashOf(2))
    ).toEqual([]);
  }
);

test("a primary delete failure keeps the hash's accounting, moves past it, and the next pass deletes it", async () => {
  const { context, db, deleted } = setup(202);
  // Complete one full page first, so the failing page starts from a saved cursor.
  await runJobs(context);
  deleted
    .mockImplementationOnce(() => Promise.resolve())
    .mockRejectedValueOnce(new Error("R2 failed"));
  vi.spyOn(console, "error").mockImplementation(() => {});
  await runJobs({ ...context, now: deletionJob(db).dueAt });
  expect(deletionJob(db)).toMatchObject({ attempts: 1 });
  expect(JSON.parse(deletionJob(db).payloadJson)).toEqual({
    cursor: { deleteAfter: BLOB_DELETE_NOW, hash: hashOf(200) },
  });
  expect(context.store.blobStatus(hashOf(101))).toBeNull();
  expect(context.store.blobStatus(hashOf(102))).toBe("unreferenced");
  expect(context.store.blobStatus(hashOf(103))).toBeNull();
  expect(context.store.usage().usedBytes).toBe(3);

  await runJobs({
    ...blobDeleteContext(db),
    bucket: context.bucket,
    now: deletionJob(db).dueAt,
  });
  expect(deletionJob(db)).toMatchObject({ attempts: 0, payloadJson: "{}" });
  expect(context.store.blobStatus(hashOf(102))).toBe("unreferenced");
  expect(context.store.usage().usedBytes).toBe(1);
  await runJobs({ ...context, now: deletionJob(db).dueAt });
  expect(context.store.blobStatus(hashOf(102))).toBeNull();
  expect(context.store.usage().usedBytes).toBe(0);
  expect(deleted.mock.calls.filter(([key]) => key === keyOf(101))).toHaveLength(
    1
  );
});

test("deletes a hash shared by all roots once, including a page-boundary tie", async () => {
  const { context, db, deleted } = setup(100);
  for (const table of ["submission_blobs", "sieve_blobs"]) {
    db.run(
      `INSERT INTO ${table} SELECT * FROM blobs WHERE hash = ?`,
      hashOf(100)
    );
  }
  await runJobs(context);
  await runJobs({ ...context, now: deletionJob(db).dueAt });
  expect(deleted).toHaveBeenCalledTimes(100);
  expect(context.store.usage().usedBytes).toBe(0);
  expect(
    db.exec(
      "SELECT hash FROM submission_blobs UNION ALL SELECT hash FROM sieve_blobs"
    )
  ).toEqual([]);
});

test.each([false, true])(
  "blob deletion yields mid-page and rechecks new roots (replica=%s)",
  async (replicated) => {
    const { context, db, deleted } = setup(201);
    let now = BLOB_DELETE_NOW;
    vi.spyOn(Date, "now").mockImplementation(() => now);
    deleted.mockImplementation(() => {
      now += 200;
      return Promise.resolve();
    });
    // A replica that already holds a fresh copy of each: one head per hash, no copy.
    const replicaHead = vi.fn((key: string) => {
      now += 200;
      return Promise.resolve({ key, uploaded: new Date(now) });
    });
    if (replicated) {
      context.replica = { head: replicaHead } as unknown as R2Bucket;
    }
    await runJobs(context);
    expect(deleted).toHaveBeenCalledTimes(replicated ? 3 : 5);
    expect(deletionJob(db).payloadJson).toBe("{}");
    expect(deletionJob(db).dueAt).toBe(now + 1000);
    db.run(
      "UPDATE blobs SET refcount = 1, deleteAfter = NULL WHERE hash = ?",
      hashOf(6)
    );
    holdBlob(db, 999, hashOf(7), 1);
    for (
      let alarm = 0;
      alarm < 100 && context.store.usage().usedBytes > 2;
      alarm += 1
    ) {
      now = deletionJob(db).dueAt;
      const calls = deleted.mock.calls.length + replicaHead.mock.calls.length;
      // oxlint-disable-next-line no-await-in-loop -- each alarm commits before the next slice
      await runJobs({ ...context, now });
      expect(
        deleted.mock.calls.length + replicaHead.mock.calls.length - calls
      ).toBeLessThanOrEqual(replicated ? 6 : 5);
    }
    expect(context.store.usage().usedBytes).toBe(2);
    expect(deleted.mock.calls).not.toContainEqual([keyOf(6)]);
    expect(deleted.mock.calls).not.toContainEqual([keyOf(7)]);
    expect(new Set(deleted.mock.calls.map(([key]) => key)).size).toBe(199);
    expect(replicaHead.mock.calls).toEqual(
      replicated ? deleted.mock.calls : []
    );
  }
);

test("an R2 delete failure skips its hash, not the rest of its page, and the next pass retries it", async () => {
  const { context, db, deleted } = setup(3);
  deleted.mockImplementationOnce(() =>
    Promise.reject(new Error("R2 delete failed"))
  );
  vi.spyOn(console, "error").mockImplementation(() => {});
  await runJobs(context);
  expect(deleted.mock.calls).toEqual([[keyOf(1)], [keyOf(2)], [keyOf(3)]]);
  expect(context.store.blobStatus(hashOf(1))).toBe("unreferenced");
  expect(context.store.blobStatus(hashOf(2))).toBeNull();
  expect(context.store.usage().usedBytes).toBe(1);
  // The run counts as failed and backs off; its pass ended, so the next one starts over.
  expect(deletionJob(db)).toMatchObject({ attempts: 1, payloadJson: "{}" });

  await runJobs({ ...context, now: deletionJob(db).dueAt });
  expect(deleted.mock.calls.at(-1)).toEqual([keyOf(1)]);
  expect(context.store.usage().usedBytes).toBe(0);
  expect(deletionJob(db).attempts).toBe(0);
});

test("a root that becomes due behind the saved cursor is deleted on the next pass", async () => {
  const { context, db, deleted } = setup(101);
  db.run(
    "INSERT INTO do_blob_holds (jobId, hash, size) SELECT row_number() OVER (ORDER BY hash), hash, size FROM blobs WHERE hash <= ?",
    hashOf(100)
  );
  await runJobs(context);
  expect(JSON.parse(deletionJob(db).payloadJson)).toEqual({
    cursor: { deleteAfter: BLOB_DELETE_NOW, hash: hashOf(100) },
  });
  // Due earlier than the cursor's row, so this pass has already gone past it.
  db.run(
    "INSERT INTO blobs (hash, size, refcount, deleteAfter) VALUES (?, 1, 0, ?)",
    hashOf(0),
    BLOB_DELETE_NOW - 1
  );
  db.run("UPDATE meta SET value = value + 1 WHERE key = 'used_bytes'");
  await runJobs({ ...context, now: deletionJob(db).dueAt });
  expect(deleted.mock.calls).toEqual([[keyOf(101)]]);
  expect(deletionJob(db).payloadJson).toBe("{}");

  await runJobs({ ...context, now: deletionJob(db).dueAt });
  expect(deleted.mock.calls).toEqual([[keyOf(101)], [keyOf(0)]]);
  expect(context.store.blobStatus(hashOf(0))).toBeNull();
});

test("a delete that failed before the deadline still fails the run that yields at it", async () => {
  const { context, db, deleted } = setup(3);
  deleted.mockImplementationOnce(() => {
    // The failed call also outlasts the slice's one-second budget.
    vi.spyOn(Date, "now").mockReturnValue(BLOB_DELETE_NOW + 2000);
    return Promise.reject(new Error("R2 delete failed"));
  });
  const logged = vi.spyOn(console, "error").mockImplementation(() => {});
  await runJobs(context);
  expect(deleted.mock.calls).toEqual([[keyOf(1)]]);
  expect(deletionJob(db)).toMatchObject({ attempts: 1, payloadJson: "{}" });
  expect(logged).toHaveBeenCalledWith(expect.stringContaining("jobFailed"));
  expect(context.store.usage().usedBytes).toBe(3);
});

/** The MD5 R2 reports for the primary's object. */
const MD5 = new Uint8Array(16).fill(7).buffer;

/** One due hash whose object the primary holds, and a replica with a copy uploaded that long ago. */
const replicated = (copiedAgo: number | null) => {
  const { context, db } = setup(1);
  const primary = new FakeBucket();
  const replica = new FakeBucket();
  const bytes = new TextEncoder().encode("message");
  primary.set(keyOf(1), bytes, {
    customMetadata: { kind: "message" },
    httpMetadata: { contentType: "message/rfc822" },
    md5: MD5,
  });
  if (copiedAgo !== null) {
    replica.set(keyOf(1), bytes, { uploaded: BLOB_DELETE_NOW - copiedAgo });
  }
  // Whether the replica holds the copy when the primary's delete is sent.
  const copiedFirst = vi.fn(() => replica.bytes(keyOf(1)) !== null);
  const primaryDelete = primary.delete.bind(primary);
  vi.spyOn(primary, "delete").mockImplementation((keys) => {
    copiedFirst();
    return primaryDelete(keys);
  });
  return {
    bytes,
    context: {
      ...context,
      bucket: primary as unknown as R2Bucket,
      replica: replica as unknown as R2Bucket,
    },
    copiedFirst,
    db,
    primary,
    replica,
  };
};

test("a blob delete copies the object to the replica, then deletes it from the primary", async () => {
  const { bytes, context, copiedFirst, primary, replica } = replicated(null);
  await runJobs(context);
  expect(copiedFirst).toHaveReturnedWith(true);
  expect(primary.objects.has(keyOf(1))).toBe(false);
  expect(replica.objects.get(keyOf(1))).toMatchObject({
    bytes,
    customMetadata: { kind: "message" },
    httpMetadata: { contentType: "message/rfc822" },
  });
  expect(replica.deleted).toEqual([]);
  expect(context.store.blobStatus(hashOf(1))).toBeNull();
});

test.each([
  ["a fresh replica copy is kept", 6 * DAY - 1, 0],
  ["a stale replica copy is copied again", 6 * DAY + 1, 1],
])("%s", async (_name, copiedAgo, puts) => {
  const { context, copiedFirst, primary, replica } = replicated(copiedAgo);
  await runJobs(context);
  expect(copiedFirst).toHaveReturnedWith(true);
  expect(replica.counts.puts).toBe(puts);
  expect(primary.counts.gets).toBe(puts);
  expect(primary.objects.has(keyOf(1))).toBe(false);
  expect(context.store.blobStatus(hashOf(1))).toBeNull();
});

test("a hash the primary no longer holds needs no copy and no delete", async () => {
  const { context, primary, replica } = replicated(null);
  primary.objects.delete(keyOf(1));
  await runJobs(context);
  expect(replica.counts.puts).toBe(0);
  expect(primary.counts.deletes).toBe(0);
  expect(context.store.blobStatus(hashOf(1))).toBeNull();
});

test.each([
  ["replica", "head"],
  ["primary", "get"],
  ["replica", "put"],
] as const)(
  "a failed %s %s sends no delete, keeps the hash and its mark, and the next pass retries it",
  async (side, call) => {
    const { context, db, primary, replica } = replicated(null);
    vi.spyOn({ primary, replica }[side], call).mockRejectedValueOnce(
      new Error("R2 failed")
    );
    vi.spyOn(console, "error").mockImplementation(() => {});
    await runJobs(context);
    expect(primary.deleted).toEqual([]);
    expect(primary.objects.has(keyOf(1))).toBe(true);
    expect(context.store.blobStatus(hashOf(1))).toBe("unreferenced");
    expect(
      db.exec("SELECT 1 FROM do_deleted_blobs WHERE hash = ?", hashOf(1))
    ).toHaveLength(1);
    expect(db.exec("SELECT 1 FROM jobs WHERE kind = 'blob verify'")).toEqual(
      []
    );
    expect(deletionJob(db)).toMatchObject({ attempts: 1 });

    await runJobs({ ...context, now: deletionJob(db).dueAt });
    expect(replica.objects.has(keyOf(1))).toBe(true);
    expect(primary.deleted).toEqual([keyOf(1)]);
    expect(context.store.blobStatus(hashOf(1))).toBeNull();
  }
);

/**
 * `replicated`'s hash after a delete in doubt that R2 applied late, past a revival of the hash: the
 * replica holds the job's copy, the primary nothing. With the `blob verify` job and the context's
 * `count`.
 */
const lateDelete = async () => {
  const replicatedHash = replicated(null);
  const { bytes, context, db, primary, replica } = replicatedHash;
  const count = vi.fn();
  // R2 applies the delete but answers it with a failure: it is in doubt.
  vi.mocked(primary.delete).mockImplementationOnce(() => {
    primary.objects.delete(keyOf(1));
    return Promise.reject(new Error("R2 delete timed out"));
  });
  vi.spyOn(console, "error").mockImplementation(() => {});
  await runJobs({ ...context, metrics: { count } });
  expect(replica.bytes(keyOf(1))).toEqual(bytes);
  expect(context.store.blobStatus(hashOf(1))).toBe("unreferenced");
  // A revival takes the hash again and writes its bytes; then R2 applies a late delete of them.
  db.run(
    "UPDATE blobs SET refcount = 1, deleteAfter = NULL WHERE hash = ?",
    hashOf(1)
  );
  primary.set(keyOf(1), bytes);
  primary.objects.delete(keyOf(1));
  const [verify] = db.exec<Job>(
    "SELECT * FROM jobs WHERE kind = 'blob verify'"
  );
  if (!verify) {
    throw new Error("missing blob verify job");
  }
  return {
    ...replicatedHash,
    context: { ...context, metrics: { count }, now: verify.dueAt },
    count,
    verify,
  };
};

test("a delete in doubt that lands after a revival is restored by blob verify from the job's copy", async () => {
  const { bytes, context, count, primary } = await lateDelete();
  const restored = vi.spyOn(primary, "put");
  await runJobs(context);
  expect(count).toHaveBeenCalledWith(
    expect.objectContaining({ metric: "blobVerify", outcome: "restored" })
  );
  // Streamed back, never held whole, with the metadata and MD5 the copy kept.
  expect(restored).toHaveBeenCalledWith(
    keyOf(1),
    expect.any(ReadableStream),
    expect.objectContaining({ md5: MD5 })
  );
  expect(primary.objects.get(keyOf(1))).toMatchObject({
    bytes,
    customMetadata: { kind: "message" },
    httpMetadata: { contentType: "message/rfc822" },
    md5: MD5,
  });
});

test("a restore whose put never answers fails the check at its deadline, to be retried", async () => {
  const { context, count, db, primary, verify } = await lateDelete();
  // oxlint-disable-next-line promise/avoid-new -- an R2 put that never answers
  vi.spyOn(primary, "put").mockReturnValue(new Promise(() => {}));
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    const run = runJobs(context);
    await vi.advanceTimersByTimeAsync(R2_CALL_TIMEOUT_MS + 1000);
    await run;
  } finally {
    vi.useRealTimers();
  }
  expect(count).not.toHaveBeenCalledWith(
    expect.objectContaining({ metric: "blobVerify" })
  );
  const [after] = db.exec<Job>("SELECT * FROM jobs WHERE id = ?", verify.id);
  // Backed off with the same check, not advanced to the next.
  expect(after).toMatchObject({ attempts: 1, payloadJson: verify.payloadJson });
  expect(after?.dueAt).toBeGreaterThan(Date.now());
  expect(primary.objects.has(keyOf(1))).toBe(false);
});

test("a replica put that never settles sends no delete once its deadline passes", async () => {
  const { context, db, primary, replica } = replicated(null);
  // oxlint-disable-next-line promise/avoid-new -- an R2 put that never answers
  vi.spyOn(replica, "put").mockReturnValue(new Promise(() => {}));
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    const run = runJobs(context);
    await vi.advanceTimersByTimeAsync(R2_CALL_TIMEOUT_MS + 1000);
    await run;
  } finally {
    vi.useRealTimers();
  }
  expect(primary.counts.deletes).toBe(0);
  expect(primary.objects.has(keyOf(1))).toBe(true);
  expect(context.store.blobStatus(hashOf(1))).toBe("unreferenced");
  expect(deletionJob(db)).toMatchObject({ attempts: 1 });
});

test("with no replica bound, a blob delete only deletes the primary's object", async () => {
  const { context } = setup(1);
  const primary = new FakeBucket();
  primary.set(keyOf(1), new TextEncoder().encode("message"));
  await runJobs({ ...context, bucket: primary as unknown as R2Bucket });
  expect(primary.deleted).toEqual([keyOf(1)]);
  expect(primary.counts).toMatchObject({ deletes: 1, gets: 0, heads: 0 });
  expect(context.store.blobStatus(hashOf(1))).toBeNull();
});

test("a pass removes the sharee shadow blobs past their grace with their charges, never a live one", async () => {
  const { context, db } = setup(1);
  db.run(
    "INSERT INTO share_blobs (hash, size, refcount, charge, deleteAfter) VALUES ('a', 10, 0, 10, ?), ('b', 20, 0, 20, ?), ('c', 40, 1, 40, NULL)",
    BLOB_DELETE_NOW,
    BLOB_DELETE_NOW + 1
  );
  db.run("UPDATE meta SET value = value + 70 WHERE key = 'used_bytes'");
  const used = () =>
    db.exec<{ value: number }>(
      "SELECT value FROM meta WHERE key = 'used_bytes'"
    )[0]?.value;
  const before = used() ?? 0;
  await runJobs(context);
  // The expired blob's byte and the due shadow's charge leave.
  expect(used()).toBe(before - 1 - 10);
  expect(db.exec("SELECT hash FROM share_blobs ORDER BY hash")).toEqual([
    { hash: "b" },
    { hash: "c" },
  ]);
});
