// Email/import of Uploads over the buffered limit through the Worker's real R2 access
// (`blobAccess(...).streamUpload`) over a counted fake bucket, planned, prepared and committed as
// the Account DO runs them, with the blob delete job running between a preparation and its commit.
import {
  CAPABILITIES,
  DEFAULT_LIMITS,
  handleRequest,
  METHODS,
} from "@cubby/jmap";
import type {
  AccountBinding,
  JmapError,
  Limits,
  PreparedImports,
} from "@cubby/jmap";
import { openNodeDb } from "@cubby/sql/node";
import type { NodeDb } from "@cubby/sql/node";
import { AccountStore, migrate } from "@cubby/store";
import { afterEach, expect, test, vi } from "vitest";

import { retainUnheld, revivedDeleted } from "../../../src/account/blob-holds";
import { blobAccess } from "../../../src/account/blobs";
import {
  planImports,
  prepareImports,
} from "../../../src/account/import/prepare";
import { runJobs } from "../../../src/account/jobs";
import type { JobContext } from "../../../src/account/jobs";
import {
  enqueue,
  HOUR,
  migrateAccount,
} from "../../../src/account/persistence";
import { noMetrics } from "../../../src/metrics/points";
import { FakeBucket } from "../../support/fake-bucket";

const NOW = Date.parse("2026-10-19T12:00:00Z");
const MIB = 1024 * 1024;
const LIMITS: Limits = { ...DEFAULT_LIMITS, maxSizeUpload: 100_000_000 };
const USING = ["urn:ietf:params:jmap:core", "urn:ietf:params:jmap:mail"];

const opened: NodeDb[] = [];
afterEach(() => {
  for (const db of opened.splice(0)) {
    db.close();
  }
});

/** A message of `size` bytes: a text part, then a base64 attachment filling the rest. */
const message = (size: number): Uint8Array => {
  const head = `From: sender@example.org\r\nTo: me@example.org\r\nSubject: large\r\nMessage-ID: <large@example.org>\r\nContent-Type: multipart/mixed; boundary="b"\r\n\r\n--b\r\nContent-Type: text/plain\r\n\r\nthe large one\r\n--b\r\nContent-Type: application/pdf\r\nContent-Transfer-Encoding: base64\r\n\r\n`;
  const tail = "\r\n--b--\r\n";
  const line = `${"JVBE".repeat(19)}\r\n`;
  const room = size - head.length - tail.length;
  const body = line.repeat(Math.floor(room / line.length));
  return new TextEncoder().encode(
    `${head}${body}${"A".repeat(room - body.length)}${tail}`
  );
};

const RAW = message(24 * MIB);

/** Whether `bytes` are RAW's, compared without a deep equality's per-element work. */
const sameBytes = (bytes: Uint8Array | null): boolean =>
  bytes !== null && Buffer.from(bytes).equals(Buffer.from(RAW));

const setup = () => {
  const db = openNodeDb();
  opened.push(db);
  migrate(db);
  migrateAccount(db);
  const clock = { now: NOW };
  const store = new AccountStore(db, { now: () => clock.now });
  store.initialize("a1");
  const bucket = new FakeBucket();
  const r2 = bucket as unknown as R2Bucket;
  const binding: AccountBinding = {
    accountId: "a1",
    blobs: blobAccess(r2, "a1", () => clock.now),
    db,
    revivedDeleted: (prepared) => revivedDeleted(db, store, prepared),
    role: "admin",
    store,
  };
  const upload = async (raw: Uint8Array) => {
    const stored = await binding.blobs?.storeUpload?.(raw);
    if (!stored) {
      throw new Error("no storeUpload");
    }
    store.recordUpload(stored).unwrap();
    return stored;
  };
  const body = (blobId: string) => ({
    methodCalls: [
      [
        "Email/import",
        {
          accountId: "a1",
          emails: {
            m: {
              blobId,
              mailboxIds: { [store.mailboxIdByRole("inbox")]: true },
            },
          },
        },
        "0",
      ],
    ],
    using: USING,
  });
  /** One Email/import as the Account DO runs it: plan and prepare, then commit, then clean up. */
  const prepare = (blobId: string): Promise<PreparedImports | null> => {
    const plan = planImports(body(blobId), binding, {
      limits: LIMITS,
      now: () => clock.now,
    });
    return plan ? prepareImports(plan) : Promise.resolve(null);
  };
  const commit = async (blobId: string, prepared: PreparedImports | null) => {
    const response = await handleRequest(
      JSON.stringify(body(blobId)),
      {
        account: () => ({
          ...binding,
          ...(prepared ? { preparedImports: prepared } : {}),
        }),
        sessionState: "s",
      },
      {
        capabilities: CAPABILITIES,
        limits: LIMITS,
        methods: METHODS,
        now: () => clock.now,
      }
    );
    retainUnheld(db, store, prepared?.written ?? [], clock.now);
    const [, result] = response.unwrap().methodResponses[0] ?? [];
    return result as {
      created: Record<string, { id: string; size: number }> | null;
      notCreated: Record<string, JmapError> | null;
    };
  };
  /**
   * The blob delete job, run once: started at `startedAt`, deleting at `at` (both the clock by
   * default). With `deleteInDoubt`, R2 applies each delete but answers it with a failure.
   */
  const deleteJob = async (
    options: { startedAt?: number; at?: number; deleteInDoubt?: boolean } = {}
  ) => {
    const startedAt = options.startedAt ?? clock.now;
    db.run("DELETE FROM jobs");
    enqueue(db, "blob delete", startedAt);
    const now = vi.spyOn(Date, "now").mockReturnValue(options.at ?? clock.now);
    try {
      await runJobs({
        accountId: "a1",
        bucket: options.deleteInDoubt
          ? {
              delete: async (key: string) => {
                await bucket.delete(key);
                throw new Error("R2 delete timed out");
              },
            }
          : r2,
        db,
        internal: { requestId: "delete" },
        metrics: noMetrics,
        now: startedAt,
        sendMime: new Map(),
        store,
      } as unknown as JobContext);
    } finally {
      now.mockRestore();
    }
  };
  return { binding, bucket, clock, commit, deleteJob, prepare, store, upload };
};

test("imports a 24 MiB Upload with one read and one checked put, and commits it unread", async () => {
  const { bucket, commit, prepare, store, upload } = setup();
  const { blobId, sha256 } = await upload(RAW);
  const before = { ...bucket.counts };
  const prepared = await prepare(blobId);
  const result = await commit(blobId, prepared);
  expect(result.created?.m?.size).toBe(RAW.length);
  expect({
    bytesRead: bucket.counts.bytesRead - before.bytesRead,
    bytesWritten: bucket.counts.bytesWritten - before.bytesWritten,
    gets: bucket.counts.gets - before.gets,
    heads: bucket.counts.heads - before.heads,
    puts: bucket.counts.puts - before.puts,
  }).toEqual({
    bytesRead: RAW.length,
    bytesWritten: RAW.length,
    gets: 1,
    heads: 0,
    puts: 1,
  });
  expect(sameBytes(bucket.bytes(`acct/a1/${sha256}`))).toBe(true);
  expect(store.blobStatus(sha256)).toBe("referenced");
  expect(store.getEmail(result.created?.m?.id ?? "")).toMatchObject({
    blobHash: sha256,
    subject: "large",
  });
});

test("revives a hash at zero refs, and refuses it retryably when the delete job ran between preparation and commit", async () => {
  const { bucket, clock, commit, deleteJob, prepare, store, upload } = setup();
  const { blobId, sha256 } = await upload(RAW);
  const key = `acct/a1/${sha256}`;
  // A failed earlier write left its cleanup row, due in an hour; its object may be missing.
  store.retainUnreferencedBlob(sha256, RAW.length, NOW + HOUR);

  const prepared = await prepare(blobId);
  expect(prepared?.written).toEqual([{ hash: sha256, size: RAW.length }]);
  expect(bucket.objects.has(key)).toBe(true);
  // The delete job, due now, runs in the queue before the commit: it records the hash, then
  // deletes the object the preparation just wrote, then the row.
  clock.now = NOW + HOUR;
  await deleteJob();
  expect(bucket.objects.has(key)).toBe(false);
  const raced = await commit(blobId, prepared);
  expect(raced.notCreated?.m).toMatchObject({ type: "rateLimit" });
  // The write is listed, so its hash has a cleanup row again rather than an orphaned object.
  expect(store.blobStatus(sha256)).toBe("unreferenced");

  clock.now += 1;
  const retried = await commit(blobId, await prepare(blobId));
  expect(retried.created?.m?.size).toBe(RAW.length);
  expect(store.blobStatus(sha256)).toBe("referenced");
  expect(sameBytes(bucket.bytes(key))).toBe(true);
});

test("refuses a revived hash whose object the delete job removed in a run that started before the preparation", async () => {
  const { bucket, clock, commit, deleteJob, prepare, store, upload } = setup();
  const { blobId, sha256 } = await upload(RAW);
  const key = `acct/a1/${sha256}`;
  store.retainUnreferencedBlob(sha256, RAW.length, NOW - 2000);
  const prepared = await prepare(blobId);
  expect(bucket.objects.has(key)).toBe(true);
  // A run that started a second before the preparation deletes the object after it was written
  // again; its answer is a failure, so the row stays. The job records the delete when it happened.
  await deleteJob({ at: NOW + 5, deleteInDoubt: true, startedAt: NOW - 1000 });
  expect(bucket.objects.has(key)).toBe(false);
  expect(store.blobStatus(sha256)).toBe("unreferenced");
  clock.now = NOW + 10;
  const raced = await commit(blobId, prepared);
  expect(raced.notCreated?.m).toMatchObject({ type: "rateLimit" });
  expect(raced.created ?? {}).toEqual({});
});

test("refuses as tooLarge a message that misses its scaled deadline, and stores no Email", async () => {
  const { binding, bucket, commit, prepare, store, upload } = setup();
  const { blobId, sha256 } = await upload(RAW);
  // A clock that runs 10 s per look: the 24 MiB message's 46 s (20 s and 1 MB/s) pass within a few chunks.
  let ticks = NOW;
  binding.blobs = blobAccess(bucket as unknown as R2Bucket, "a1", () => {
    ticks += 10_000;
    return ticks;
  });
  const result = await commit(blobId, await prepare(blobId));
  expect(result.notCreated?.m).toEqual({
    description: expect.stringMatching(/within 46 s/u),
    type: "tooLarge",
  });
  expect(result.created ?? {}).toEqual({});
  expect(store.blobStatus(sha256)).toBe("unreferenced");
});

test("refuses on blobId an Upload whose bytes do not match its recorded hash, storing nothing", async () => {
  const { bucket, commit, prepare, upload } = setup();
  const { blobId, sha256 } = await upload(RAW);
  const changed = Uint8Array.from(RAW);
  changed[changed.length - 20] = 0x42;
  bucket.set(`acct/a1/up/${blobId.slice(1)}`, changed);
  const result = await commit(blobId, await prepare(blobId));
  expect(result.notCreated?.m).toMatchObject({
    properties: ["blobId"],
    type: "invalidProperties",
  });
  expect(bucket.objects.has(`acct/a1/${sha256}`)).toBe(false);
});
