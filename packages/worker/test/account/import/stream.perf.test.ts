// The pull import's streamed messages with real imapflow against the in-process server: a message
// over the grouped bound arrives in partial FETCHes of 5 MiB, each one R2 part of a temporary
// Upload, which the Worker's `streamUpload` turns into the message. The server may misstate the
// size, ignore the range, answer late or for another range, lose the message or stall. Memory is
// sampled every 5 ms and at every chunk the bucket takes or hands out, each time after a
// collection, so the peak is what the pull holds; the bucket keeps nothing it is sent, and the
// server writes views of its message, never copies.
import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";

import { afterEach, expect, test } from "vitest";

import { runImportSlice } from "../../../src/account/import/slice";
import type { SliceDeps, SliceResult } from "../../../src/account/import/slice";
import { imapSource } from "../../../src/account/import/source";
import type { ImportSource } from "../../../src/account/import/source";
import { FakeBucket } from "../../support/fake-bucket";
import type { FakeMessage } from "../../support/fake-imap";
import { nodeConnect } from "../../support/node-sockets";
import { PULL_PASSWORD, pullAccount } from "../../support/pull-account";
import type { PullAccount } from "../../support/pull-account";

const MIB = 1024 * 1024;
const LIMIT = 100_000_000;
/** A 30 MiB message, just short of six whole chunks, so the sixth is the short one that ends it. */
const THIRTY = 30 * MIB - 1000;

let account: PullAccount | null = null;
afterEach(async () => {
  await account?.fake.close();
  account = null;
});

// Node's collector, without --expose-gc on the command line: a test measures the live heap with it.
setFlagsFromString("--expose-gc");
const collect = runInNewContext("gc") as () => void;

const heap = () => {
  const usage = process.memoryUsage();
  return usage.heapUsed + usage.arrayBuffers;
};

/** A message of exactly `size` bytes: a text part, then a base64 attachment filling the rest. */
const attached = (size: number, id = "large"): Buffer => {
  const head = `From: sender@example.org\r\nTo: me@example.org\r\nSubject: ${id}\r\nMessage-ID: <${id}@example.org>\r\nContent-Type: multipart/mixed; boundary="b"\r\n\r\n--b\r\nContent-Type: text/plain\r\n\r\nthe ${id} one\r\n--b\r\nContent-Type: application/pdf\r\nContent-Transfer-Encoding: base64\r\n\r\n`;
  const tail = "\r\n--b--\r\n";
  const bytes = Buffer.alloc(size, `${"JVBE".repeat(19)}\r\n`);
  bytes.write(head, 0, "latin1");
  bytes.write(tail, size - tail.length, "latin1");
  return bytes;
};

/** A message of exactly `size` bytes whose body is one inline HTML part with a link a paragraph. */
const html = (size: number): Buffer => {
  const head = `From: news@example.org\r\nTo: me@example.org\r\nSubject: digest\r\nMessage-ID: <digest@example.org>\r\nMIME-Version: 1.0\r\nContent-Type: text/html; charset=utf-8\r\n\r\n<html><body>\r\n`;
  const tail = "</body></html>\r\n";
  const bytes = Buffer.alloc(
    size,
    '<p>Weekly digest item with <a href="https://example.org/items/12345">a link</a> and some words.</p>\r\n'
  );
  bytes.write(head, 0, "latin1");
  bytes.write(tail, size - tail.length, "latin1");
  return bytes;
};

interface Measured {
  result: SliceResult;
  growth: number;
}

/**
 * Plans the folder in a first slice, then runs one that imports, with the heap sampled every 5 ms
 * and at each chunk the bucket takes or hands out: its result and the peak growth in bytes. With
 * `live`, each sample collects first, so the peak is what the pull holds, not garbage V8 has yet to
 * collect.
 */
const pull = async (
  messages: FakeMessage[],
  overrides: Partial<SliceDeps> = {},
  lent: Buffer[] = [],
  live = false
): Promise<Measured & { account: PullAccount }> => {
  let floor = Number.POSITIVE_INFINITY;
  let rise = 0;
  const sample = () => {
    if (live) {
      collect();
    }
    const now = heap();
    floor = Math.min(floor, now);
    rise = Math.max(rise, now - floor);
  };
  const bucket = new FakeBucket({ keep: false, sample });
  for (const bytes of lent) {
    bucket.lend(bytes);
  }
  account = await pullAccount(messages, { bucket });
  await runImportSlice(account.deps({ maxGroups: 0 }));
  if (live) {
    collect();
  }
  floor = heap();
  rise = 0;
  const sampler = setInterval(sample, 5);
  const result = await runImportSlice(account.deps(overrides));
  clearInterval(sampler);
  sample();
  // Each sample over the lowest one before it: what the previous test left may be freed during this
  // one, and a baseline that still counts it would hide the growth after.
  return { account, growth: rise, result };
};

/** The one Email imported: its size and whether its content is `raw`'s. */
const imported = (target: PullAccount) => {
  const [id] = target.store.listEmailIds();
  const email = id === undefined ? null : target.store.getEmail(id);
  return email;
};

test("a group of 8 MiB is held once, its bodies kept until its commit (ADR 0051)", async () => {
  // 27 bodies of 300 KiB: one group, its bodies kept for a rewrite after the commit.
  const messages = Array.from({ length: 27 }, (_, at) => ({
    raw: attached(300 * 1024, `g${at}`),
    uid: at + 1,
  }));
  const { growth, result } = await pull(
    messages,
    { parses: { bytes: Number.POSITIVE_INFINITY } },
    [],
    true
  );
  console.info(JSON.stringify({ peakGrowthMiB: +(growth / MIB).toFixed(1) }));
  expect(result).toMatchObject({ batches: 1, imported: 27 });
  expect(growth).toBeLessThan(24 * MIB);
}, 120_000);

test("a 30 MiB message streams in 6 partial FETCHes and 6 parts, with bounded heap", async () => {
  const raw = attached(THIRTY);
  const {
    account: target,
    growth,
    result,
  } = await pull([{ raw, uid: 1 }], {}, [raw], true);
  console.info(JSON.stringify({ peakGrowthMiB: +(growth / MIB).toFixed(1) }));
  expect(result).toMatchObject({
    imported: 1,
    outcome: "finished",
    skipped: 0,
  });
  expect(target.fake.partials()).toEqual(
    Array.from({ length: 6 }, (_, at) => `1:${at * 5 * MIB}.${5 * MIB}`)
  );
  expect(target.bucket.counts).toMatchObject({
    aborts: 0,
    bytesRead: raw.length,
    bytesWritten: 2 * raw.length,
    completes: 1,
    gets: 1,
    multiparts: 1,
    parts: 6,
    puts: 1,
  });
  // The create, 6 parts, the completion and the message's put.
  expect(result.puts).toBe(9);
  expect(imported(target)?.size).toBe(raw.length);
  expect(target.bucket.objects.has("acct/a1/up/tmp1")).toBe(true);
  // The temporary Upload ended with the commit, for the upload expiry job.
  expect(target.discarded).toEqual(["utmp1"]);
  expect(target.store.upload("utmp1")).toBeNull();
  // Live, measured on Node 26: 12.5 to 14.7 MiB, the chunk being read, imapflow's literal and
  // the part in flight. With garbage counted the peak was 31 to 78 MiB from run to run, by when V8
  // collected the socket reads and imapflow's literal pieces and concatenation, 10 MiB a chunk,
  // which no bound can pin; the next test, at 100 MB, peaks no higher.
  expect(growth).toBeLessThan(24 * MIB);
}, 120_000);

test("an HTML-heavy message at maxSizeUpload streams with bounded heap", async () => {
  const raw = html(LIMIT);
  const {
    account: target,
    growth,
    result,
  } = await pull([{ raw, uid: 1 }], {}, [raw], true);
  console.info(JSON.stringify({ peakGrowthMiB: +(growth / MIB).toFixed(1) }));
  expect(result).toMatchObject({ imported: 1, outcome: "finished" });
  expect(target.fake.partials()).toHaveLength(Math.ceil(LIMIT / (5 * MIB)));
  expect(target.bucket.counts).toMatchObject({ completes: 1, parts: 20 });
  expect(imported(target)?.size).toBe(LIMIT);
  // Live, measured on Node 26: 12.8 to 16.2 MiB, as at 30 MiB: it does not grow with the message.
  expect(growth).toBeLessThan(24 * MIB);
}, 300_000);

test("a message that declares 10 MiB and sends 30 is taken whole", async () => {
  const raw = attached(THIRTY);
  const { account: target, result } = await pull(
    [{ raw, size: 10 * MIB, uid: 1 }],
    {},
    [raw]
  );
  expect(result).toMatchObject({ imported: 1, outcome: "finished" });
  expect(target.fake.partials()).toHaveLength(6);
  expect(imported(target)?.size).toBe(raw.length);
}, 120_000);

test("a message that declares 30 MiB and sends 10 is taken once its end is confirmed", async () => {
  const raw = attached(10 * MIB);
  const { account: target, result } = await pull(
    [{ raw, size: 30 * MIB, uid: 1 }],
    {},
    [raw]
  );
  expect(result).toMatchObject({ imported: 1, outcome: "finished" });
  // Two whole chunks, a short one of no bytes, then the confirmation at the end.
  expect(target.fake.partials()).toEqual([
    `1:0.${5 * MIB}`,
    `1:${5 * MIB}.${5 * MIB}`,
    `1:${10 * MIB}.${5 * MIB}`,
    `1:${10 * MIB}.${5 * MIB}`,
  ]);
  expect(imported(target)?.size).toBe(raw.length);
}, 120_000);

test("a message that ends short of its size but goes on is refused, not stored truncated", async () => {
  const raw = attached(12 * MIB);
  const { account: target, result } = await pull([{ raw, short: [1], uid: 1 }]);
  expect(result).toMatchObject({
    imported: 0,
    outcome: "finished",
    skipped: 1,
  });
  expect(target.store.getImport("i1")?.skippedMessages).toEqual([
    {
      folder: "INBOX",
      reason: "refused",
      size: 7.5 * MIB,
      subject: "large",
      uid: 1,
    },
  ]);
  expect(target.bucket.counts).toMatchObject({ aborts: 1, completes: 0 });
  expect(target.bucket.openUploads()).toBe(0);
}, 120_000);

test("a server that ignores the partial range is refused at the chunk's bound", async () => {
  const raw = attached(THIRTY);
  const {
    account: target,
    growth,
    result,
  } = await pull(
    [
      { raw, uid: 1, whole: true },
      { raw: attached(1000, "small"), uid: 2 },
    ],
    {},
    [],
    true
  );
  expect(result).toMatchObject({
    imported: 1,
    outcome: "finished",
    skipped: 1,
  });
  expect(target.store.getImport("i1")?.skippedMessages[0]).toMatchObject({
    reason: "tooLarge",
    uid: 1,
  });
  // Its answer ended the session: a new login took the next message.
  expect(target.fake.logins()).toBe(3);
  expect(target.bucket.counts).toMatchObject({ aborts: 1, parts: 0 });
  expect(target.bucket.openUploads()).toBe(0);
  expect(growth).toBeLessThan(24 * MIB);
}, 120_000);

test("answers that come late or for another range are asked again, and the message is intact", async () => {
  const raw = attached(THIRTY);
  const { account: target, result } = await pull(
    [{ late: [0, 4], raw, stale: [2], uid: 1 }],
    {},
    [raw]
  );
  expect(result).toMatchObject({ imported: 1, outcome: "finished" });
  // Each of the three misanswered chunks was asked twice.
  expect(target.fake.partials()).toHaveLength(9);
  expect(target.bucket.counts).toMatchObject({ completes: 1, parts: 6 });
  // The parts hash to the message's bytes: the bucket serves them only for that hash.
  expect(target.bucket.objects.get("acct/a1/up/tmp1")?.bytes).toBe(raw);
  expect(imported(target)?.size).toBe(raw.length);
}, 120_000);

test("a message expunged mid-transfer is skipped and its multipart upload aborted", async () => {
  const raw = attached(THIRTY);
  const { account: target, result } = await pull([
    { goneAfter: 3, raw, uid: 1 },
    { raw: attached(1000, "small"), uid: 2 },
  ]);
  expect(result).toMatchObject({
    imported: 1,
    outcome: "finished",
    skipped: 1,
  });
  expect(target.store.getImport("i1")?.skippedMessages[0]).toMatchObject({
    reason: "expunged",
    size: 15 * MIB,
    uid: 1,
  });
  // Three chunks, then an empty answer asked three times.
  expect(target.fake.partials()).toHaveLength(6);
  expect(target.bucket.counts).toMatchObject({
    aborts: 1,
    completes: 0,
    parts: 3,
  });
  expect(target.bucket.openUploads()).toBe(0);
  expect(target.fake.logins()).toBe(2);
}, 120_000);

test("a message that stalls mid-transfer is skipped as tooSlow, which is progress, and the session dropped", async () => {
  const raw = attached(THIRTY);
  let asked = 0;
  const { account: target, result } = await pull(
    [
      { raw, stallAfter: 2, uid: 1 },
      { raw: attached(1000, "small"), uid: 2 },
    ],
    {
      connect: async () => {
        const source: ImportSource = await imapSource(
          {
            host: "127.0.0.1",
            password: PULL_PASSWORD,
            port: account?.fake.port ?? 0,
            username: "u",
          },
          { connect: nodeConnect, secure: false }
        );
        return {
          ...source,
          chunk: (...args) => {
            asked += 1;
            return source.chunk(...args);
          },
        };
      },
      // Past the transfer's end once the third chunk, which never comes, is asked for.
      now: () => Date.now() + (asked > 2 ? 11 * 60_000 : 0),
    }
  );
  // The message after it waits for the next slice; the skip was progress, so no back-off.
  expect(result).toMatchObject({ imported: 0, outcome: "more", skipped: 1 });
  expect(target.store.getImport("i1")).toMatchObject({ failures: 0 });
  expect(target.store.getImport("i1")?.skippedMessages[0]).toMatchObject({
    reason: "tooSlow",
    size: 10 * MIB,
    uid: 1,
  });
  expect(target.bucket.counts).toMatchObject({ aborts: 1, completes: 0 });
  expect(target.bucket.openUploads()).toBe(0);
  await target.fake.waitForNoConnections();
  expect(await runImportSlice(target.deps())).toMatchObject({
    imported: 1,
    outcome: "finished",
  });
}, 120_000);

test("an Import run again after a canceled one fetches only the bodies the Account does not hold", async () => {
  // A 30 MiB message that streams, then 60 of 200 KB in groups of at most 8 MiB.
  const messages = [
    { raw: attached(THIRTY, "first"), uid: 1 },
    ...Array.from({ length: 60 }, (_, at) => ({
      raw: attached(200_000, `m${at + 2}`),
      uid: at + 2,
    })),
  ];
  const total = messages.reduce((sum, { raw }) => sum + raw.length, 0);
  account = await pullAccount(messages);
  const target = account;
  // The earlier Import plans, stores the large message and one group, and is canceled.
  // Allowances that take every message: the duplicates are counted here, not the parses.
  const all = { bytes: Number.POSITIVE_INFINITY };
  await runImportSlice(target.deps({ maxGroups: 2, parses: all }));
  target.store.updateImport("i1", { status: "canceled" }).unwrap();
  const stored = target.store.listEmailIds().length;
  const lastUid = target.store.getImport("i1")?.progress[0]?.lastUid ?? 0;
  const before = target.fake.bodyBytes();
  target.store
    .createImport({
      credentialExpiresAt: Date.now() + 86_400_000,
      encryptedPassword: "sealed",
      folderMap: null,
      host: "127.0.0.1",
      id: "i2",
      port: target.fake.port,
      username: "u",
    })
    .unwrap();
  const result = await runImportSlice(
    target.deps({ importId: "i2", parses: all })
  );
  const fetched = target.fake.bodyBytes() - before;
  const missing = messages
    .filter(({ uid }) => uid > lastUid)
    .reduce((sum, { raw }) => sum + raw.length, 0);
  console.info(
    JSON.stringify({
      fetchedMiB: +(fetched / MIB).toFixed(1),
      folderMiB: +(total / MIB).toFixed(1),
      stored,
    })
  );
  expect(stored).toBeGreaterThan(1);
  expect(result).toMatchObject({
    duplicates: stored,
    imported: messages.length - stored,
    outcome: "finished",
  });
  // Only the bodies the canceled Import had not stored, 3.6 MiB of the folder's 41.4, where each
  // was fetched again before; the 30 MiB message did not stream again.
  expect(fetched).toBe(missing);
  expect(target.fake.partials()).toHaveLength(6);
}, 120_000);
