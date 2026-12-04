// Email/import of an HTML-heavy message at the import limit (MAX_STREAMED, 25 MiB) through the real streamed
// preparation (`blobAccess(...).streamUpload`) over a bucket that keeps nothing it is sent: the heap
// grows by the stream's chunks, the parser's retained text and the record, never by the message.
// The pipeline runs on microtasks, where no timer fires, so the heap is sampled by the bucket at
// every chunk it hands out or takes in, and once more as soon as the primitive returns its record,
// whose build (`deliveryParser.end()`, HTML conversion included) runs after the last chunk; its
// transient allocations are still in the heap then, as garbage. Garbage is counted: the test runs
// without --expose-gc.
import { createHash } from "node:crypto";

import { base32 } from "@cubby/directory";
import {
  CAPABILITIES,
  DEFAULT_LIMITS,
  handleRequest,
  MAX_STREAMED,
  METHODS,
} from "@cubby/jmap";
import type { Limits } from "@cubby/jmap";
import { openNodeDb } from "@cubby/sql/node";
import { AccountStore, migrate } from "@cubby/store";
import { expect, test } from "vitest";

import { blobAccess } from "../../../src/account/blobs";
import {
  planImports,
  prepareImports,
  retainedBytes,
} from "../../../src/account/import/prepare";
import { FakeBucket } from "../../support/fake-bucket";
import { htmlMessage } from "../../support/html-message";

const MIB = 1024 * 1024;
// The import limit: maxSizeUpload, 100 MB here, up to MAX_STREAMED (ADR 0047).
const LIMIT = MAX_STREAMED;
const LIMITS: Limits = { ...DEFAULT_LIMITS, maxSizeUpload: 100_000_000 };

const heap = () => {
  const usage = process.memoryUsage();
  return usage.heapUsed + usage.arrayBuffers;
};

test("imports an HTML-heavy message at the import limit with bounded heap", async () => {
  const db = openNodeDb();
  migrate(db);
  const store = new AccountStore(db);
  store.initialize("a1");
  let before = 0;
  let peak = 0;
  const sample = (): void => {
    peak = Math.max(peak, heap());
  };
  const bucket = new FakeBucket({ keep: false, sample });
  const raw = htmlMessage(LIMIT);
  const sha256 = base32(createHash("sha256").update(raw).digest());
  bucket.set("acct/a1/up/big", raw);
  store.recordUpload({ blobId: "ubig", sha256, size: LIMIT }).unwrap();
  const blobs = blobAccess(bucket as unknown as R2Bucket, "a1");
  const { streamUpload } = blobs;
  if (!streamUpload) {
    throw new Error("blobAccess did not provide streamUpload");
  }
  blobs.streamUpload = async (...args) => {
    const streamed = await streamUpload(...args);
    // Right after the record's build, before anything can collect its garbage.
    sample();
    return streamed;
  };
  const binding = {
    accountId: "a1",
    blobs,
    db,
    role: "admin" as const,
    store,
  };
  const body = {
    methodCalls: [
      [
        "Email/import",
        {
          accountId: "a1",
          emails: {
            m: {
              blobId: "ubig",
              mailboxIds: { [store.mailboxIdByRole("inbox")]: true },
            },
          },
        },
        "0",
      ],
    ],
    using: ["urn:ietf:params:jmap:core", "urn:ietf:params:jmap:mail"],
  };

  before = heap();
  peak = before;
  const plan = planImports(body, binding, { limits: LIMITS, now: Date.now });
  const prepared = plan ? await prepareImports(plan) : null;
  const record = prepared?.take("ubig")?.record;
  const response = await handleRequest(
    JSON.stringify(body),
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
      now: Date.now,
    }
  );
  sample();
  const growth = peak - before;
  const [, result] = response.unwrap().methodResponses[0] ?? [];
  const retained = record ? retainedBytes(record) : 0;
  console.info(
    JSON.stringify({
      peakGrowthMiB: +(growth / MIB).toFixed(1),
      recordRetainedMiB: +(retained / MIB).toFixed(2),
    })
  );

  expect(result?.created).toMatchObject({ m: { size: LIMIT } });
  expect(bucket.counts).toMatchObject({
    bytesRead: LIMIT,
    bytesWritten: LIMIT,
    gets: 1,
    puts: 1,
  });
  expect(record?.links.length).toBeGreaterThan(0);
  // The record is what the preparation keeps for the commit: within the 16 MiB record budget.
  expect(retained).toBeLessThan(16 * MIB);
  // One message at the limit, against a 128 MB isolate. The peak sampled at every chunk and after
  // the record's build, garbage included, measured on Node 26: 53.3 MiB at 100 MB, 55.1 MiB at
  // 200 MB and 50.7 MiB at 30 MB; a held copy of the message alone would be 95 MiB.
  expect(growth).toBeLessThan(72 * MIB);
  db.close();
}, 300_000);
