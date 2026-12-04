// IMAP APPEND's preparation and commit (`prepareAppend`, `commitAppend`) through the Worker's real
// R2 access over a counted fake bucket: Email/import's checks, and a fresh Email for every APPEND.
import { DEFAULT_LIMITS } from "@cubby/jmap";
import type { Limits } from "@cubby/jmap";
import { openNodeDb } from "@cubby/sql/node";
import type { NodeDb } from "@cubby/sql/node";
import { AccountStore, migrate } from "@cubby/store";
import type { ImapViewer } from "@cubby/store";
import { afterEach, expect, test } from "vitest";

import { markBlobDeleted } from "../../../src/account/blob-holds";
import { blobAccess } from "../../../src/account/blobs";
import {
  commitAppend,
  prepareAppend,
} from "../../../src/account/import/prepare";
import { migrateAccount } from "../../../src/account/persistence";
import { FakeBucket } from "../../support/fake-bucket";

const NOW = Date.parse("2026-10-25T12:00:00Z");
const OWNER: ImapViewer = { kind: "owner" };
const RECEIVED = "2026-10-01T08:00:00.000Z";
const LIMIT = 1000;
const LIMITS: Limits = { ...DEFAULT_LIMITS, maxSizeUpload: LIMIT };
const RAW = new TextEncoder().encode(
  "From: a@example.org\r\nSubject: draft\r\nMessage-ID: <d@example.org>\r\n\r\nbody\r\n"
);

const opened: NodeDb[] = [];
afterEach(() => {
  for (const db of opened.splice(0)) {
    db.close();
  }
});

const setup = () => {
  const db = openNodeDb();
  opened.push(db);
  migrate(db);
  migrateAccount(db);
  const store = new AccountStore(db, { now: () => NOW });
  store.initialize("a1");
  const bucket = new FakeBucket();
  const blobs = blobAccess(bucket as unknown as R2Bucket, "a1", () => NOW);
  const drafts = store.mailboxIdByRole("drafts");
  /** The session's part: the literal streamed into a recorded Upload. */
  const upload = async (raw: Uint8Array = RAW) => {
    const stored = await blobs.storeUpload?.(raw);
    if (!stored) {
      throw new Error("no storeUpload");
    }
    store.recordUpload(stored).unwrap();
    return stored.blobId;
  };
  const prepare = (blobId: string, viewer: ImapViewer = OWNER) =>
    prepareAppend({ blobs, store }, blobId, {
      limits: LIMITS,
      now: () => NOW,
      viewer,
    });
  const append = async (raw: Uint8Array = RAW, viewer: ImapViewer = OWNER) =>
    prepare(await upload(raw), viewer);
  const commit = (
    message: Parameters<typeof commitAppend>[1],
    viewer: ImapViewer = OWNER
  ) =>
    commitAppend({ db, store }, message, {
      flags: { deleted: false, keywords: ["$Draft"] },
      letters: "lrswipkxte",
      mailboxId: drafts,
      receivedAt: RECEIVED,
      viewer,
    });
  /** A User reaching Drafts by a share of `l r s i`: by it alone, or beside a reader Grant. */
  const through = (kind: "sharee" | "user"): ImapViewer => {
    const access = {
      principalId: "p-s",
      shares: new Map([[`Mailbox:${drafts}`, "lrsi"]]),
      userId: "user-s",
    };
    return kind === "sharee"
      ? { access, kind }
      : { access, kind, userId: "user-s" };
  };
  return { append, bucket, commit, db, prepare, store, through, upload };
};

test("an APPEND of bytes already stored is a second Email, with nothing written again", async () => {
  const { append, bucket, commit, store } = setup();
  const first = await append();
  const message = first.outcome.unwrap();
  expect(first.written).toEqual([{ hash: message.hash, size: RAW.length }]);
  const one = commit(message).unwrap();
  const { puts } = bucket.counts;
  const second = await append();
  expect(second.written).toEqual([]);
  // Only the Upload was put.
  expect(bucket.counts.puts).toBe(puts + 1);
  const two = commit(second.outcome.unwrap()).unwrap();
  expect(two.emailId).not.toBe(one.emailId);
  expect(two.uid).toBeGreaterThan(one.uid);
  expect(store.getEmail(two.emailId)).toMatchObject({
    blobHash: message.hash,
    keywords: ["$draft"],
    receivedAt: RECEIVED,
  });
});

/** Lets the unawaited delete of a scratch key run. */
const settled = () =>
  // oxlint-disable-next-line promise/avoid-new -- one turn of the event loop
  new Promise((resolve) => {
    setTimeout(resolve, 0);
  });

test("a sharee's APPEND of bytes already stored takes a write to a scratch key, the stored object untouched, and is held to the soft limit", async () => {
  const { append, bucket, commit, db, prepare, store, through, upload } =
    setup();
  const first = await append();
  const { hash } = first.outcome.unwrap();
  commit(first.outcome.unwrap()).unwrap();
  const key = `acct/a1/${hash}`;
  const kept = bucket.objects.get(key);
  const refcount = () =>
    db.exec<{ refcount: number }>(
      "SELECT refcount FROM blobs WHERE hash = ?",
      hash
    )[0]?.refcount;
  const before = refcount();
  const { puts } = bucket.counts;
  // Whatever holds the bytes, possibly mail the sharee cannot see, their APPEND takes as long.
  const sharee = through("sharee");
  const again = await append(RAW, sharee);
  expect(again.outcome.unwrap().hash).toBe(hash);
  expect(again.written).toEqual([]);
  // The Upload, then the bytes again under a scratch key, deleted once they land.
  expect(bucket.counts.puts).toBe(puts + 2);
  await settled();
  expect(bucket.objects.get(key)).toBe(kept);
  const scratch = bucket.deleted.filter((k) => k.startsWith("acct/a1/up/"));
  expect(scratch).toHaveLength(1);
  expect(bucket.objects.has(scratch[0] ?? "")).toBe(false);
  // Committed, the Email references the stored object, which stays as it was.
  const made = commit(again.outcome.unwrap(), sharee).unwrap();
  expect(store.getEmail(made.emailId)?.blobHash).toBe(hash);
  expect(refcount()).toBe((before ?? 0) + 1);
  expect(bucket.objects.get(key)).toBe(kept);
  const blobId = await upload();
  store.writeSettings({ ...store.settings(), quotaSoftBytes: 0 });
  const over = await prepare(blobId, sharee);
  expect(over.outcome.isErr() && over.outcome.error).toMatchObject({
    type: "overQuota",
  });
});

test("a reader by Grant with shares APPENDs stored bytes as the owner does: nothing written again", async () => {
  const { append, bucket, commit, through } = setup();
  const first = await append();
  commit(first.outcome.unwrap()).unwrap();
  const { puts } = bucket.counts;
  const again = await append(RAW, through("user"));
  expect(again.written).toEqual([]);
  // Only the Upload was put.
  expect(bucket.counts.puts).toBe(puts + 1);
});

test("a create's put of a stored hash with scratch leaves the stored object and no scratch object", async () => {
  const bucket = new FakeBucket();
  const blobs = blobAccess(bucket as unknown as R2Bucket, "a1", () => NOW);
  const { hash } = await blobs.storeMessage(RAW);
  const key = `acct/a1/${hash}`;
  const kept = bucket.objects.get(key);
  const { puts } = bucket.counts;
  await blobs.storeMessage(RAW, { scratch: true, stored: () => true });
  await settled();
  expect(bucket.counts.puts).toBe(puts + 1);
  expect(bucket.objects.get(key)).toBe(kept);
  expect([...bucket.objects.keys()]).toEqual([key]);
  // Without scratch a stored hash is not written at all.
  await blobs.storeMessage(RAW, { stored: () => true });
  expect(bucket.counts.puts).toBe(puts + 1);
});

test("refuses unread past the import limit, and new bytes past the soft limit", async () => {
  const { append, bucket, prepare, store, upload } = setup();
  const { gets } = bucket.counts;
  const big = await append(new Uint8Array(LIMIT + 1));
  expect(big.outcome.isErr() && big.outcome.error).toMatchObject({
    maxSize: LIMIT,
    type: "tooLarge",
  });
  expect(bucket.counts.gets).toBe(gets);
  const blobId = await upload();
  store.writeSettings({ ...store.settings(), quotaSoftBytes: 0 });
  const over = await prepare(blobId);
  expect(over.outcome.isErr() && over.outcome.error).toMatchObject({
    type: "overQuota",
  });
  expect(bucket.counts.gets).toBe(gets);
});

test("revives bytes at zero refs, and refuses retryably when the delete job removed them since", async () => {
  const { append, commit, db, store } = setup();
  const first = await append();
  const { hash } = first.outcome.unwrap();
  store.retainUnreferencedBlob(hash, RAW.length, NOW + 60_000);
  const second = await append();
  const revived = second.outcome.unwrap();
  expect(revived.revivedSince).toBe(NOW);
  markBlobDeleted(db, hash, NOW);
  expect(commit(revived)).toMatchObject({
    error: { type: "rateLimit" },
  });
});

test("answers a missing Upload as not found", async () => {
  const { store } = setup();
  const { outcome, written } = await prepareAppend(
    { blobs: blobAccess(new FakeBucket() as unknown as R2Bucket, "a1"), store },
    "unone",
    { limits: LIMITS, now: () => NOW, viewer: OWNER }
  );
  expect(outcome.isErr() && outcome.error).toMatchObject({
    type: "invalidProperties",
  });
  expect(written).toEqual([]);
});
