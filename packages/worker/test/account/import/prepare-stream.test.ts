// Email/import of Uploads over the buffered limit (ADR 0016, docs/adr/0016-import-bounds.md):
// streamed in the preparation, alone, through BlobAccess.streamUpload; refused by the commit, never
// read there, when they could not be prepared, retryably only when a retry can succeed.
import { setTimeout as sleep } from "node:timers/promises";

import {
  DEFAULT_LIMITS,
  MAX_BUFFERED,
  StreamDeadlineError,
  UploadDigestError,
} from "@cubby/jmap";
import type {
  BlobAccess,
  JmapError,
  Limits,
  PreparedImports,
} from "@cubby/jmap";
import { deliveryParser } from "@cubby/mime";
import { afterEach, describe, expect, it } from "vitest";

import {
  account,
  config,
  contentHash,
  MINUTE,
  request,
  T0,
  USING,
} from "../../../../jmap/test/harness";
import type { Account, Call } from "../../../../jmap/test/harness";
import {
  markBlobDeleted,
  revivedDeleted,
} from "../../../src/account/blob-holds";
import {
  LEASE_WAITED_OUT,
  nothingPrepared,
  planImports,
  prepareImports,
} from "../../../src/account/import/prepare";
import { migrateAccount } from "../../../src/account/persistence";

const MIB = 1024 * 1024;
/** A `maxSizeUpload` small enough to hold a message at it in a test. */
const LIMIT = 24 * MIB;
const LIMITS: Limits = { ...DEFAULT_LIMITS, maxSizeUpload: LIMIT };
const CHUNK = 64 * 1024;

const opened: Account[] = [];
afterEach(() => {
  for (const a of opened.splice(0)) {
    a.db.close();
  }
});

/** A message of exactly `size` bytes: a text part and a base64 attachment filling the rest. */
const sized = (size: number, tag = "big"): string => {
  const head = `From: sender@example.org\r\nSubject: ${tag}\r\nMessage-ID: <${tag}@example.org>\r\nContent-Type: multipart/mixed; boundary="b"\r\n\r\n--b\r\nContent-Type: text/plain\r\n\r\nhello ${tag}\r\n--b\r\nContent-Type: application/octet-stream\r\nContent-Transfer-Encoding: base64\r\n\r\n`;
  const tail = "\r\n--b--\r\n";
  const room = size - head.length - tail.length;
  const line = `${"QUJD".repeat(19)}\r\n`;
  const body = line.repeat(Math.floor(room / line.length));
  return `${head}${body}${"A".repeat(room - body.length)}${tail}`;
};

/** About 0.9 MB counted per record: twenty pass the 16 MiB record budget. */
const large = (n: number) =>
  `From: s@example.org\r\nMessage-ID: <l${n}@example.org>\r\nX-Pad: ${"x".repeat(200_000)}\r\n\r\n${"a".repeat(250_000)}\r\n`;

const small = (n: number) =>
  `From: sender@example.org\r\nSubject: m${n}\r\nMessage-ID: <m${n}@example.org>\r\n\r\nBody ${n}\r\n`;

/** R2 as the stream sees it: Upload gets, message puts and their bytes, and what was in flight. */
interface Counts {
  gets: number;
  puts: number;
  bytes: number;
  /** Buffered reads that ran while a stream did. */
  beside: number;
}

/**
 * Gives the Account a `streamUpload` that behaves as the Worker's: it lists the hash in `written`
 * before its put, pushes the Upload through the delivery parser in 64 KiB chunks, checks the bytes
 * against the recorded hash, and stores nothing when they differ. `fault` makes it fail as R2 or
 * the deadline would.
 */
const streaming = (a: Account, fault?: () => Error | null) => {
  const counts: Counts = { beside: 0, bytes: 0, gets: 0, puts: 0 };
  let active = 0;
  const { read } = a.blobs;
  a.blobs.read = (blobId) => {
    counts.beside += active;
    return read(blobId);
  };
  const stream: NonNullable<BlobAccess["streamUpload"]> = async (
    upload,
    written,
    options
  ) => {
    counts.gets += 1;
    const raw = a.blobs.uploads.get(upload.blobId);
    if (!raw) {
      return null;
    }
    active += 1;
    try {
      await sleep(1);
      const store = options.store !== false;
      if (store) {
        counts.puts += 1;
        written.push({ hash: upload.sha256, size: upload.size });
      }
      const error = fault?.();
      if (error) {
        throw error;
      }
      const parser = deliveryParser(
        { from: null, to: null },
        upload.sha256,
        options.receivedAt,
        { trustAuth: false }
      );
      for (let offset = 0; offset < raw.length; offset += CHUNK) {
        parser.push(raw.subarray(offset, offset + CHUNK));
        counts.bytes += Math.min(CHUNK, raw.length - offset);
      }
      if (contentHash(Buffer.from(raw).toString()) !== upload.sha256) {
        throw new UploadDigestError(
          "upload does not match its recorded SHA-256"
        );
      }
      if (store) {
        a.blobs.messages.set(upload.sha256, raw);
      }
      return { hash: upload.sha256, size: upload.size, ...parser.end() };
    } finally {
      active -= 1;
    }
  };
  const blobs: BlobAccess = a.blobs;
  blobs.streamUpload = stream;
  return counts;
};

const open = (fault?: () => Error | null) => {
  const a = account();
  opened.push(a);
  return { a, counts: streaming(a, fault), inbox: { [a.role("inbox")]: true } };
};

const importBody = (a: Account, emails: Record<string, unknown>) => ({
  methodCalls: [["Email/import", { accountId: a.id, emails }, "c0"]],
  using: USING,
});

/** Plans and prepares as the Account DO does before queueing the request. */
const prepare = (
  a: Account,
  emails: Record<string, unknown>,
  deadline?: number,
  now: () => number = () => T0
): Promise<PreparedImports | null> => {
  const plan = planImports(importBody(a, emails), a.binding, {
    limits: LIMITS,
    now,
  });
  return plan ? prepareImports(plan, deadline) : Promise.resolve(null);
};

/** Email/import with what `prepare` returned, at `now`, as the queued request runs it. */
const commit = async (
  a: Account,
  emails: Record<string, unknown>,
  prepared: PreparedImports | null,
  now = T0
) => {
  if (prepared) {
    a.binding.preparedImports = prepared;
  }
  try {
    const response = await request(
      a,
      [["Email/import", { accountId: a.id, emails }, "c0"]],
      { config: config({ limits: LIMITS, now: () => now }) }
    );
    const [, result] = response.methodResponses[0] ?? [];
    return result as {
      created: Record<string, { id: string; size: number }>;
      notCreated: Record<string, JmapError>;
    };
  } finally {
    delete a.binding.preparedImports;
  }
};

const both = async (a: Account, emails: Record<string, unknown>) =>
  commit(a, emails, await prepare(a, emails));

const BIG = sized(MAX_BUFFERED + 4 * MIB);

describe("Email/import over the buffered limit", () => {
  it("streams an Upload of 20 MiB alone in the preparation and commits it unread", async () => {
    const { a, counts, inbox } = open();
    // Creations run in the order of their keys: the large one, then two small ones. The large one
    // comes first, as the request's first parse is always taken (ADR 0047); behind others its
    // bound would pass what is left.
    const emails = {
      e1: { blobId: a.recordUpload(BIG), mailboxIds: inbox },
      e2: { blobId: a.recordUpload(small(1)), mailboxIds: inbox },
      e3: { blobId: a.recordUpload(small(2)), mailboxIds: inbox },
    };
    const prepared = await prepare(a, emails);
    expect(counts).toEqual({ beside: 0, bytes: BIG.length, gets: 1, puts: 1 });
    expect(prepared?.written).toContainEqual({
      hash: contentHash(BIG),
      size: BIG.length,
    });
    const { stored } = a.blobs;
    const result = await commit(a, emails, prepared);
    expect(Object.keys(result.created)).toEqual(["e1", "e2", "e3"]);
    expect(result.created.e1?.size).toBe(BIG.length);
    // The commits read and wrote nothing more.
    expect(counts.gets).toBe(1);
    expect(a.blobs.stored).toBe(stored);
    const email = a.store.getEmail(result.created.e1?.id ?? "");
    expect(email).toMatchObject({ blobHash: contentHash(BIG), subject: "big" });
  });

  it("takes a message at maxSizeUpload and refuses one byte over it unread, with maxSize maxSizeUpload", async () => {
    const { a, counts, inbox } = open();
    const at = sized(LIMIT, "at");
    const over = sized(LIMIT + 1, "over");
    const result = await both(a, {
      at: { blobId: a.recordUpload(at), mailboxIds: inbox },
      over: { blobId: a.recordUpload(over), mailboxIds: inbox },
    });
    expect(result.created.at?.size).toBe(LIMIT);
    expect(result.notCreated.over).toMatchObject({
      maxSize: LIMIT,
      type: "tooLarge",
    });
    expect(counts.gets).toBe(1);
  });

  it("keeps the buffered limit as the import limit for a blob access that cannot stream", async () => {
    const { a, inbox } = open();
    const blobs: BlobAccess = a.blobs;
    delete blobs.streamUpload;
    const result = await both(a, {
      big: { blobId: a.recordUpload(BIG), mailboxIds: inbox },
    });
    expect(result.notCreated.big).toMatchObject({
      maxSize: MAX_BUFFERED,
      type: "tooLarge",
    });
  });

  it("prepares one into a Mailbox the request creates, which the commit could not do", async () => {
    const { a, inbox } = open();
    const big = a.recordUpload(BIG);
    const into = { ...inbox, "#m": true };
    const body = {
      methodCalls: [
        [
          "Mailbox/set",
          { accountId: a.id, create: { m: { name: "New" } } },
          "0",
        ],
        [
          "Email/import",
          {
            accountId: a.id,
            emails: {
              big: { blobId: big, mailboxIds: into },
              small: { blobId: a.recordUpload(small(1)), mailboxIds: into },
            },
          },
          "1",
        ],
      ],
      using: USING,
    };
    const plan = planImports(body, a.binding, {
      limits: LIMITS,
      now: () => T0,
    });
    expect(plan?.tasks.map((task) => task.blobIds)).toEqual([[big]]);
    if (plan) {
      a.binding.preparedImports = await prepareImports(plan);
    }
    const response = await request(a, body.methodCalls as Call[], {
      config: config({ limits: LIMITS }),
    });
    delete a.binding.preparedImports;
    const result = response.methodResponses[1]?.[1];
    expect(Object.keys(result?.created as object)).toEqual(["big", "small"]);
  });

  it("answers a rerun of a message an Email holds alreadyExists, without reading it again", async () => {
    const { a, counts, inbox } = open();
    const first = await both(a, {
      big: { blobId: a.recordUpload(BIG), mailboxIds: inbox },
    });
    const existingId = first.created.big?.id;
    expect(counts.gets).toBe(1);
    // A push run again uploads the same bytes as a new Upload; with and without a preparation.
    const emails = { big: { blobId: a.recordUpload(BIG), mailboxIds: inbox } };
    const prepared = await prepare(a, emails);
    expect(prepared?.written).toEqual([]);
    for (const result of [
      await commit(a, emails, prepared),
      await both(a, emails),
    ]) {
      expect(result.notCreated.big).toMatchObject({
        existingId,
        type: "alreadyExists",
      });
    }
    expect(counts).toMatchObject({ gets: 1, puts: 1 });
  });

  it("refuses retryably a planned one left without a task when its holding Email is destroyed before the commit", async () => {
    const { a, counts, inbox } = open();
    const first = await both(a, {
      big: { blobId: a.recordUpload(BIG), mailboxIds: inbox },
    });
    const emails = { big: { blobId: a.recordUpload(BIG), mailboxIds: inbox } };
    const plan = planImports(importBody(a, emails), a.binding, {
      limits: LIMITS,
      now: () => T0,
    });
    // An Email holds the message, so the plan has no task and the request takes no preparation.
    expect(plan?.tasks).toEqual([]);
    await request(a, [
      ["Email/set", { accountId: a.id, destroy: [first.created.big?.id] }, "0"],
    ]);
    const raced = await commit(a, emails, plan ? nothingPrepared(plan) : null);
    expect(raced.notCreated.big).toMatchObject({ type: "rateLimit" });
    expect(counts.gets).toBe(1);
    // The retry writes the hash at zero refs again and revives its row.
    const retried = await both(a, emails);
    expect(Object.keys(retried.created)).toEqual(["big"]);
  });

  it("refuses over quota, unread", async () => {
    const { a, counts, inbox } = open();
    const emails = { big: { blobId: a.recordUpload(BIG), mailboxIds: inbox } };
    a.store.writeSettings({
      ...a.store.settings(),
      quotaSoftBytes: a.store.usedBytes() + MIB,
    });
    const result = await both(a, emails);
    expect(result.notCreated.big).toMatchObject({ type: "overQuota" });
    expect(counts.gets).toBe(0);
  });
});

describe("Email/import refusals of an Upload it could not prepare", () => {
  it("answers rateLimit without a preparation (the lease wait passed), and a retry imports it", async () => {
    const { a, counts, inbox } = open();
    const emails = { big: { blobId: a.recordUpload(BIG), mailboxIds: inbox } };
    const unprepared = await commit(a, emails, LEASE_WAITED_OUT);
    expect(unprepared.notCreated.big).toMatchObject({ type: "rateLimit" });
    expect(counts.gets).toBe(0);
    const retried = await both(a, emails);
    expect(Object.keys(retried.created)).toEqual(["big"]);
  });

  it("answers tooLarge for one whose call names its emails through a result reference, which no preparation plans", async () => {
    const { a, counts, inbox } = open();
    const referenced = a.recordUpload(BIG);
    const literal = a.recordUpload(sized(BIG.length, "literal"));
    const body = {
      methodCalls: [
        [
          "Core/echo",
          { emails: { r: { blobId: referenced, mailboxIds: inbox } } },
          "0",
        ],
        [
          "Email/import",
          {
            "#emails": { name: "Core/echo", path: "/emails", resultOf: "0" },
            accountId: a.id,
          },
          "1",
        ],
        [
          "Email/import",
          {
            accountId: a.id,
            emails: { l: { blobId: literal, mailboxIds: inbox } },
          },
          "2",
        ],
      ] as Call[],
      using: USING,
    };
    // With a preparation for the request's literal creations, and without any.
    const plan = planImports(body, a.binding, {
      limits: LIMITS,
      now: () => T0,
    });
    for (const prepared of [plan ? await prepareImports(plan) : null, null]) {
      if (prepared) {
        a.binding.preparedImports = prepared;
      }
      // oxlint-disable-next-line no-await-in-loop -- one after the other
      const response = await request(a, body.methodCalls, {
        config: config({ limits: LIMITS }),
      });
      delete a.binding.preparedImports;
      expect(response.methodResponses[1]?.[1].notCreated).toEqual({
        r: expect.objectContaining({ maxSize: MAX_BUFFERED, type: "tooLarge" }),
      });
    }
    // Only the literal Upload was read.
    expect(counts.gets).toBe(1);
  });

  it("answers rateLimit when the preparation's deadline passed before it started", async () => {
    const { a, counts, inbox } = open();
    const hung = a.recordUpload(small(1));
    // The hung read comes first, so the deadline passes before the large one starts.
    const emails = {
      e1: { blobId: hung, mailboxIds: inbox },
      e2: { blobId: a.recordUpload(BIG), mailboxIds: inbox },
    };
    const { read } = a.blobs;
    a.blobs.read = (blobId) =>
      blobId === hung
        ? // oxlint-disable-next-line promise/avoid-new -- an R2 read that never settles
          new Promise(() => {})
        : read(blobId);
    const prepared = await prepare(a, emails, 20);
    a.blobs.read = read;
    const result = await commit(a, emails, prepared);
    expect(counts.gets).toBe(0);
    expect(Object.keys(result.created)).toEqual(["e1"]);
    expect(result.notCreated.e2).toMatchObject({ type: "rateLimit" });
  });

  it("answers rateLimit when the record budget stopped the preparation before it started", async () => {
    const { a, counts, inbox } = open();
    const emails: Record<string, unknown> = Object.fromEntries(
      Array.from({ length: 24 }, (_, i) => [
        `e${String(i).padStart(2, "0")}`,
        { blobId: a.recordUpload(large(i)), mailboxIds: inbox },
      ])
    );
    emails.last = { blobId: a.recordUpload(BIG), mailboxIds: inbox };
    const result = await both(a, emails);
    expect(counts.gets).toBe(0);
    expect(result.notCreated.last).toMatchObject({ type: "rateLimit" });
  });

  it("answers tooLarge, naming the deadline, for a message that missed its own deadline, every time", async () => {
    const { a, inbox } = open(() => new StreamDeadlineError(36_777));
    const emails = { big: { blobId: a.recordUpload(BIG), mailboxIds: inbox } };
    for (const attempt of [1, 2]) {
      // oxlint-disable-next-line no-await-in-loop -- a retry after the first answer
      const result = await both(a, emails);
      expect(result.notCreated.big, `attempt ${attempt}`).toEqual({
        description: expect.stringContaining("within 37 s"),
        type: "tooLarge",
      });
    }
  });

  it("answers rateLimit for an R2 fault, and a retry imports it", async () => {
    let failing = true;
    const { a, counts, inbox } = open(() =>
      failing ? new Error("put: We encountered an internal error.") : null
    );
    const emails = { big: { blobId: a.recordUpload(BIG), mailboxIds: inbox } };
    const prepared = await prepare(a, emails);
    // The put may have landed: the write is listed for its cleanup row.
    expect(prepared?.written).toEqual([
      { hash: contentHash(BIG), size: BIG.length },
    ]);
    const failed = await commit(a, emails, prepared);
    expect(failed.notCreated.big).toMatchObject({ type: "rateLimit" });
    failing = false;
    const retried = await both(a, emails);
    expect(Object.keys(retried.created)).toEqual(["big"]);
    expect(counts.gets).toBe(2);
  });

  it("answers invalidProperties on blobId for an Upload that does not match its recorded hash", async () => {
    const { a, inbox } = open();
    const blobId = a.recordUpload(BIG);
    a.blobs.uploads.set(
      blobId,
      new TextEncoder().encode(sized(BIG.length, "changed"))
    );
    const result = await both(a, { big: { blobId, mailboxIds: inbox } });
    expect(result.notCreated.big).toMatchObject({
      properties: ["blobId"],
      type: "invalidProperties",
    });
    expect(a.blobs.messages.has(contentHash(BIG))).toBe(false);
  });

  it("answers rateLimit for a preparation older than 30 minutes", async () => {
    const { a, inbox } = open();
    const emails = { big: { blobId: a.recordUpload(BIG), mailboxIds: inbox } };
    let now = T0;
    const prepared = await prepare(a, emails, undefined, () => now);
    now += 30 * MINUTE;
    const result = await commit(a, emails, prepared, now);
    expect(result.notCreated.big).toMatchObject({ type: "rateLimit" });
  });

  it("answers invalidProperties for a missing or expired Upload", async () => {
    const { a, inbox } = open();
    const gone = a.recordUpload(BIG);
    a.blobs.uploads.delete(gone);
    const expired = a.recordUpload(sized(BIG.length, "expired"));
    const emails = {
      expired: { blobId: expired, mailboxIds: inbox },
      gone: { blobId: gone, mailboxIds: inbox },
    };
    const prepared = await prepare(a, emails);
    a.db.run("DELETE FROM uploads WHERE blobId = ?", expired);
    // The object of an expired Upload is still there until the expiry job deletes it.
    const blobs: BlobAccess = a.blobs;
    blobs.size = (blobId) =>
      Promise.resolve(a.blobs.uploads.get(blobId)?.length ?? null);
    const result = await commit(a, emails, prepared);
    expect(result.notCreated).toEqual({
      expired: expect.objectContaining({ type: "invalidProperties" }),
      gone: expect.objectContaining({ type: "invalidProperties" }),
    });
  });
});

/** An Account holding BIG's object under a refcount-0 row, as a destroyed Email or failed write leaves it. */
const unreferenced = () => {
  const held = open();
  const hash = contentHash(BIG);
  held.a.store.retainUnreferencedBlob(hash, BIG.length, T0 + 60 * MINUTE);
  held.a.blobs.messages.set(hash, new TextEncoder().encode(BIG));
  return { ...held, hash };
};

describe("Email/import of a streamed hash at zero refs", () => {
  it("writes it again in the preparation and revives its row in the commit", async () => {
    const { a, counts, hash, inbox } = unreferenced();
    expect(a.store.blobStatus(hash)).toBe("unreferenced");
    const used = a.store.usedBytes();
    const result = await both(a, {
      big: { blobId: a.recordUpload(BIG), mailboxIds: inbox },
    });
    expect(Object.keys(result.created)).toEqual(["big"]);
    expect(counts.puts).toBe(1);
    expect(a.store.blobStatus(hash)).toBe("referenced");
    // The row was counted when it was kept; reviving it adds nothing but the Upload.
    expect(a.store.usedBytes() - used).toBe(BIG.length);
  });

  it("answers rateLimit when the blob delete job removed it meanwhile, by its row or its record", async () => {
    for (const removal of ["row", "record"] as const) {
      const { a, hash, inbox } = unreferenced();
      const emails = {
        big: { blobId: a.recordUpload(BIG), mailboxIds: inbox },
      };
      // oxlint-disable-next-line no-await-in-loop -- one removal at a time
      const prepared = await prepare(a, emails);
      // The delete job, in the queue between the preparation and the commit.
      migrateAccount(a.db);
      a.binding.revivedDeleted = (message) =>
        revivedDeleted(a.db, a.store, message);
      if (removal === "row") {
        a.db.run("DELETE FROM blobs WHERE hash = ?", hash);
      } else {
        markBlobDeleted(a.db, hash, T0);
      }
      // oxlint-disable-next-line no-await-in-loop -- one removal at a time
      const result = await commit(a, emails, prepared);
      expect(result.notCreated.big, removal).toMatchObject({
        type: "rateLimit",
      });
      expect(result.created ?? {}).toEqual({});
    }
  });
});
