/* oxlint-disable no-await-in-loop -- refusal retries must be consecutive */
// The pull import with real imapflow against an in-process server that misbehaves at size: an
// understated RFC822.SIZE before a huge literal, an enormous SEARCH line and a folder of 300k
// messages. The small misbehaviours (greetings, logins, LOGOUT) are in imap-bounds.test.ts.
import { afterEach, expect, test } from "vitest";

import {
  runImportSlice,
  SEARCH_WINDOW,
} from "../../../src/account/import/slice";
import type { SliceDeps, SliceResult } from "../../../src/account/import/slice";
import type { FakeMessage, FakeOptions } from "../../support/fake-imap";
import { pullAccount } from "../../support/pull-account";
import type { PullAccount } from "../../support/pull-account";

const MIB = 1024 * 1024;

let account: PullAccount | null = null;
afterEach(async () => {
  await account?.fake.close();
  account = null;
});

const heap = () => {
  const usage = process.memoryUsage();
  return usage.heapUsed + usage.arrayBuffers;
};

const raw = (uid: number) =>
  Buffer.from(
    `From: a@fake.test\r\nTo: b@fake.test\r\nSubject: Message ${uid}\r\nMessage-ID: <m${uid}@fake.test>\r\n\r\nBody ${uid}\r\n`
  );

/** An Account with one Import against the fake server, and a slice's deps for it. */
const setup = async (messages: FakeMessage[], options: FakeOptions = {}) => {
  account = await pullAccount(messages, options);
  return account;
};

/** Runs one slice, sampling the heap every 5 ms: its result and the peak growth in bytes. */
const measured = async (
  deps: SliceDeps
): Promise<{ result: SliceResult; growth: number }> => {
  const before = heap();
  let peak = before;
  const sampler = setInterval(() => {
    peak = Math.max(peak, heap());
  }, 5);
  const result = await runImportSlice(deps);
  clearInterval(sampler);
  return { growth: Math.max(peak, heap()) - before, result };
};

test("a literal far over the declared size is refused unbuffered and its message skipped", async () => {
  const { deps, fake, store } = await setup([
    { raw: raw(1), uid: 1 },
    // Declares 100 bytes, then announces 900 MB and streams junk.
    { announce: 900_000_000, raw: raw(2), size: 100, uid: 2 },
    { raw: raw(3), uid: 3 },
  ]);
  const { growth, result } = await measured(deps());
  expect(result).toMatchObject({
    imported: 2,
    outcome: "finished",
    skipped: 1,
  });
  expect(store.getImport("i1")?.skippedMessages).toEqual([
    {
      folder: "INBOX",
      reason: "tooLarge",
      size: 100,
      subject: "Message 2",
      uid: 2,
    },
  ]);
  // Nothing near the announced 900 MB was held: well within a 128 MB isolate.
  expect(growth).toBeLessThan(48 * MIB);
  // The first login, then a new one after each connection the oversized literal ended.
  expect(fake.logins()).toBeGreaterThanOrEqual(2);
}, 60_000);

test("a group its byte budget stopped ends its FETCH, so the next group follows on the same login", async () => {
  const big = Buffer.concat([raw(1), Buffer.alloc(9 * MIB, "x")]);
  const { deps, fake } = await setup([
    { raw: big, uid: 1 },
    { raw: raw(2), uid: 2 },
    { raw: raw(3), uid: 3 },
    { raw: raw(4), uid: 4 },
  ]);
  // A FETCH left open would hold imapflow's session until this deadline.
  const result = await runImportSlice(deps({ deadline: Date.now() + 20_000 }));
  expect(result).toMatchObject({
    imported: 4,
    outcome: "finished",
    skipped: 0,
  });
  expect(fake.logins()).toBe(1);
}, 60_000);

test("a folder of 300k messages is searched window by window, in bounded memory", async () => {
  const { deps, fake, store } = await setup([], { count: 300_000 });
  // The first slice plans; the second reads one group of the first window.
  await runImportSlice(deps({ maxGroups: 0 }));
  const { growth, result } = await measured(deps({ maxGroups: 1 }));
  expect(result).toMatchObject({ batches: 1, imported: 50, outcome: "more" });
  expect(fake.searches()).toEqual([`1:${SEARCH_WINDOW}`]);
  expect(fake.longestSearch()).toBeLessThan(256 * 1024);
  expect(store.getImport("i1")?.progress[0]).toMatchObject({
    lastUid: 50,
    total: 300_000,
  });
  expect(growth).toBeLessThan(32 * MIB);
}, 60_000);

test("a SEARCH line over the line bound is refused unparsed and fails the Import", async () => {
  const { deps, store } = await setup([{ raw: raw(1), uid: 1 }], {
    searchLine: 16 * MIB,
  });
  const { growth, result } = await measured(deps());
  expect(result).toMatchObject({ outcome: "failed" });
  expect(store.getImport("i1")).toMatchObject({
    error: { type: "folderTooLarge" },
    status: "failed",
  });
  expect(growth).toBeLessThan(32 * MIB);
}, 60_000);

test("many bounded SEARCH responses share one command budget", async () => {
  const { deps, fake, store } = await setup([{ raw: raw(1), uid: 1 }], {
    searchResponses: { count: 4, lineBytes: 240 * 1024 },
  });
  const { growth, result } = await measured(deps());
  expect(result).toMatchObject({ outcome: "failed" });
  expect(store.getImport("i1")).toMatchObject({
    error: { type: "folderTooLarge" },
    status: "failed",
  });
  expect(fake.longestSearch()).toBeLessThan(256 * 1024);
  expect(growth).toBeLessThan(96 * MIB);
}, 60_000);
