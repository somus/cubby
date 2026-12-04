// Methods over a stored message at MAX_STREAMED (25 MiB) through the real blob access
// (`blobAccess`) over a bucket that keeps nothing it is sent: Email/copy, Email/parse, Blob/copy
// and Email/get part headers. The heap grows by the stream's chunks, the parser's retained text and
// the record, never by the message. The pipeline runs on microtasks, where no timer fires, so the
// heap is sampled by the bucket at every chunk it hands out or takes in, and right after each
// record's build (`deliveryParser.end()`, HTML conversion included), whose transient allocations
// are still in the heap then, as garbage. Garbage is counted: the collector runs once before each
// flow, never during it, so the flow starts with an empty young generation and its garbage stays
// until V8 collects it. Garbage left from setup or the flow before would take part of that room and
// bring the flow's first scavenge sooner: a flow leaving 25 MiB of garbage then measured 14 MiB in
// the full suite and 33 MiB alone (Node 26, 2026-10-23).
import { createHash } from "node:crypto";
import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";

import { base32 } from "@cubby/directory";
import {
  CAPABILITIES,
  DEFAULT_LIMITS,
  handleRequest,
  METHODS,
} from "@cubby/jmap";
import type { AccountBinding } from "@cubby/jmap";
import { parseDelivery } from "@cubby/mime";
import { openNodeDb } from "@cubby/sql/node";
import { AccountStore, migrate } from "@cubby/store";
import { describe, expect, test } from "vitest";

import { blobAccess } from "../../src/account/blobs";
import { FakeBucket } from "../support/fake-bucket";
import { htmlMessage } from "../support/html-message";

const MIB = 1024 * 1024;
const LIMIT = 25 * MIB;
const LIMITS = { ...DEFAULT_LIMITS, maxSizeUpload: 100_000_000 };
const USING = [
  "urn:ietf:params:jmap:core",
  "urn:ietf:params:jmap:mail",
  "urn:ietf:params:jmap:blob",
];

// Node's collector, without --expose-gc on the command line.
setFlagsFromString("--expose-gc");
const collect = runInNewContext("gc") as () => void;

const heap = () => {
  const usage = process.memoryUsage();
  return usage.heapUsed + usage.arrayBuffers;
};

/** A message of exactly `size` bytes: a short text part and a base64 attachment filling the rest. */
const attachmentMessage = (size: number): Uint8Array => {
  const head = new TextEncoder().encode(
    `From: a@example.org\r\nSubject: attachment\r\nContent-Type: multipart/mixed; boundary="b"\r\n\r\n--b\r\nContent-Type: text/plain\r\n\r\nhello\r\n--b\r\nContent-Type: application/pdf\r\nContent-Transfer-Encoding: base64\r\n\r\n`
  );
  const tail = new TextEncoder().encode("\r\n--b--\r\n");
  const bytes = Buffer.alloc(size, `${"JVBE".repeat(19)}\r\n`);
  bytes.set(head, 0);
  bytes.set(tail, size - tail.length);
  return new Uint8Array(bytes.buffer, bytes.byteOffset, size);
};

/**
 * A source Account whose message `raw` is stored under its hash in a counted bucket that keeps
 * nothing it is sent, and an empty target Account. The source's Email row is built from a stand-in
 * of a few bytes, so no copy of `raw` is parsed before the measurement.
 */
const twoAccounts = (raw: Uint8Array, sample: () => void) => {
  const bucket = new FakeBucket({ keep: false, sample });
  const hash = base32(createHash("sha256").update(raw).digest());
  bucket.set(`acct/src/${hash}`, raw);
  const dbs: ReturnType<typeof openNodeDb>[] = [];
  const binding = (accountId: string): AccountBinding => {
    const db = openNodeDb();
    dbs.push(db);
    migrate(db);
    const store = new AccountStore(db);
    store.initialize(accountId);
    return {
      accountId,
      blobs: blobAccess(bucket as unknown as R2Bucket, accountId),
      db,
      role: "admin",
      store,
    };
  };
  const source = binding("src");
  const target = binding("dst");
  const stored = source.store.deliver(
    parseDelivery(
      new TextEncoder().encode("Subject: stand-in\r\n\r\nx"),
      { from: null, to: null },
      hash,
      new Date().toISOString()
    ),
    { keywords: [], mailboxIds: [source.store.mailboxIdByRole("inbox")] }
  );
  return {
    bucket,
    close: () => {
      for (const db of dbs) {
        db.close();
      }
    },
    emailId: stored.unwrap().emailId,
    hash,
    source,
    target,
  };
};

/** One method call on `on`, with both Accounts known; its response arguments. */
const call = async (
  bindings: AccountBinding[],
  on: AccountBinding,
  method: string,
  args: Record<string, unknown>
) => {
  const response = await handleRequest(
    JSON.stringify({
      methodCalls: [[method, { accountId: on.accountId, ...args }, "0"]],
      using: USING,
    }),
    {
      account: (id) => bindings.find((b) => b.accountId === id) ?? null,
      sessionState: "s",
    },
    {
      capabilities: CAPABILITIES,
      limits: LIMITS,
      methods: METHODS,
      now: Date.now,
    }
  );
  const [[name, result] = ["", {}]] = response.unwrap().methodResponses;
  expect(name).toBe(method);
  return result as Record<string, unknown>;
};

/**
 * Runs `flow` with the heap sampled at every chunk the bucket moves and once after: the peak growth
 * over the heap before it, garbage included, in MiB.
 */
const measured = async (
  raw: Uint8Array,
  flow: (accounts: ReturnType<typeof twoAccounts>) => Promise<void>
) => {
  let peak = 0;
  const sample = (): void => {
    peak = Math.max(peak, heap());
  };
  const accounts = twoAccounts(raw, sample);
  const { streamMessage } = accounts.target.blobs ?? {};
  if (streamMessage && accounts.target.blobs) {
    accounts.target.blobs.streamMessage = async (...args) => {
      const streamed = await streamMessage(...args);
      // Right after the record's build, before anything can collect its garbage.
      sample();
      return streamed;
    };
  }
  collect();
  const before = heap();
  peak = before;
  await flow(accounts);
  sample();
  accounts.close();
  return { counts: accounts.bucket.counts, growth: (peak - before) / MIB };
};

const report = (name: string, growth: number) => {
  console.info(JSON.stringify({ name, peakGrowthMiB: +growth.toFixed(1) }));
};

const copy = (raw: Uint8Array) =>
  measured(raw, async ({ emailId, source, target }) => {
    const result = await call([target, source], target, "Email/copy", {
      create: {
        c: {
          id: emailId,
          mailboxIds: { [target.store.mailboxIdByRole("inbox")]: true },
        },
      },
      fromAccountId: "src",
    });
    expect(result.created).toMatchObject({ c: { size: raw.length } });
  });

describe("heap of the streamed methods at MAX_STREAMED", () => {
  test("Email/copy of an HTML-heavy message and of one with an attachment", async () => {
    const html = await copy(htmlMessage(LIMIT));
    report("Email/copy, HTML", html.growth);
    expect(html.counts).toMatchObject({
      bytesRead: LIMIT,
      bytesWritten: LIMIT,
      gets: 1,
      puts: 1,
    });
    const attached = await copy(attachmentMessage(LIMIT));
    report("Email/copy, attachment", attached.growth);
    // Measured on Node 26 with garbage counted (ADR 0015,
    // docs/adr/0015-per-user-mailbox-state-and-buffered-limits.md).
    // A held copy of the message alone would be 25 MiB, and the buffered copy held two.
    expect(html.growth).toBeLessThan(72);
    expect(attached.growth).toBeLessThan(16);
  }, 300_000);

  test("Email/parse of an HTML-heavy message, its HTML body value read in a range", async () => {
    const raw = htmlMessage(LIMIT);
    const { counts, growth } = await measured(raw, async ({ hash, source }) => {
      const result = await call([source], source, "Email/parse", {
        blobIds: [`b${hash}`],
        fetchHTMLBodyValues: true,
        maxBodyValueBytes: 4096,
        properties: ["subject", "bodyValues", "htmlBody"],
      });
      expect(result.parsed).toMatchObject({
        [`b${hash}`]: { subject: "digest" },
      });
    });
    report("Email/parse, HTML", growth);
    // The message once, then the value's first range.
    expect(counts.gets).toBe(2);
    expect(counts.bytesRead).toBeLessThan(LIMIT + 64 * 1024);
    expect(growth).toBeLessThan(72);
  }, 300_000);

  test("Blob/copy and Email/get part headers of a message with an attachment", async () => {
    const raw = attachmentMessage(LIMIT);
    const blob = await measured(raw, async ({ hash, source, target }) => {
      const result = await call([target, source], target, "Blob/copy", {
        blobIds: [`b${hash}`],
        fromAccountId: "src",
      });
      expect(Object.keys(result.copied as object)).toEqual([`b${hash}`]);
    });
    report("Blob/copy", blob.growth);
    expect(blob.counts).toMatchObject({
      bytesRead: LIMIT,
      bytesWritten: LIMIT,
    });
    expect(blob.growth).toBeLessThan(16);

    // The target's row needs the message's structure: parsed once before the measurement. The
    // bucket serves the target the same bytes, uncopied.
    let peak = 0;
    const { bucket, close, hash, target } = twoAccounts(raw, () => {
      peak = Math.max(peak, heap());
    });
    bucket.set(`acct/dst/${hash}`, raw);
    const { emailId } = target.store
      .deliver(
        parseDelivery(
          raw,
          { from: null, to: null },
          hash,
          new Date().toISOString()
        ),
        { keywords: [], mailboxIds: [target.store.mailboxIdByRole("inbox")] }
      )
      .unwrap();
    collect();
    const before = heap();
    peak = before;
    const result = await call([target], target, "Email/get", {
      bodyProperties: ["partId", "type", "headers"],
      ids: [emailId],
      properties: ["bodyStructure"],
    });
    const growth = (Math.max(peak, heap()) - before) / MIB;
    report("Email/get part headers", growth);
    expect(JSON.stringify(result.list)).toContain("Content-Transfer-Encoding");
    // The header and the text part, then the close delimiter; never the attachment.
    expect(bucket.counts.bytesRead).toBeLessThan(1024);
    expect(growth).toBeLessThan(8);
    close();
  }, 300_000);
});
