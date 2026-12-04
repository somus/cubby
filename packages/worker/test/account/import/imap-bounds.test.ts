/* oxlint-disable no-await-in-loop -- refusal retries must be consecutive */
// The pull import with real imapflow against an in-process server that misbehaves on small input:
// an oversized or literal-heavy greeting, refused or trickling logins, a FETCH on a lost connection
// and a LOGOUT never answered.
// The large cases are in oversize.perf.test.ts.
import { afterEach, expect, test } from "vitest";

import { runImportSlice } from "../../../src/account/import/slice";
import type { SliceDeps, SliceResult } from "../../../src/account/import/slice";
import { imapSource } from "../../../src/account/import/source";
import type { ImportSource } from "../../../src/account/import/source";
import type { FakeOptions } from "../../support/fake-imap";
import { nodeConnect } from "../../support/node-sockets";
import {
  PULL_PASSWORD as PASSWORD,
  pullAccount,
} from "../../support/pull-account";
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

/** An Account with one Import against the fake server, and a slice's deps for it. */
const setup = async (options: FakeOptions = {}) => {
  account = await pullAccount([], options);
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

test("a large greeting is refused before it can be parsed", async () => {
  const { deps } = await setup({ greetingBytes: MIB });
  const { growth, result } = await measured(deps());
  expect(result).toMatchObject({ outcome: "retry" });
  expect(growth).toBeLessThan(32 * MIB);
});

// Each `x {1}` marker costs 7 bytes of framing, so 40,000 of them pass the 256 KiB framing bound.
test("a greeting split across more literals than its framing allows is refused", async () => {
  const { deps } = await setup({ greetingLiterals: 40_000 });
  const { growth, result } = await measured(deps());
  expect(result).toMatchObject({ outcome: "retry" });
  expect(growth).toBeLessThan(32 * MIB);
});

test("zero-byte literals count toward the greeting's framing bound", async () => {
  const { deps } = await setup({
    greetingLiteralSize: 0,
    greetingLiterals: 40_000,
  });
  const { growth, result } = await measured(deps());
  expect(result).toMatchObject({ outcome: "retry" });
  expect(growth).toBeLessThan(32 * MIB);
});

test("a refused login shows the server's own words, never the password", async () => {
  const encoded = Buffer.from(PASSWORD).toString("base64");
  const { deps, store } = await setup({
    refuseLogin: `[ALERT] Application-specific password required (you sent P4SS-WORD and ${encoded})\u0007`,
  });
  expect(await runImportSlice(deps())).toMatchObject({ outcome: "retry" });
  const description = store.getImport("i1")?.error?.description ?? "";
  expect(store.getImport("i1")?.error?.type).toBe("serverError");
  expect(description).toContain(
    "[ALERT] Application-specific password required"
  );
  expect(description).not.toContain(PASSWORD);
  expect(description).not.toContain("P4SS-WORD");
  expect(description).not.toContain(encoded);
  expect(description).not.toContain("\u0007");
});

test("coded transient login refusals never count toward the code-less cap", async () => {
  const { deps, store } = await setup({
    refuseLogin: "[UNAVAILABLE] authentication backend is down",
  });
  for (let attempt = 0; attempt < 5; attempt += 1) {
    expect(await runImportSlice(deps())).toMatchObject({ outcome: "retry" });
  }
  expect(store.getImport("i1")).toMatchObject({
    error: { type: "serverError" },
    status: "running",
  });
  expect(store.importCredential("i1")).toBe("sealed");
});

test("a login refused by a NO without a tag never counts toward the code-less cap", async () => {
  const { deps, store } = await setup({
    refuseLogin: "[UNAVAILABLE] temporary backend failure",
    untaggedRefusal: true,
  });
  for (let attempt = 0; attempt < 5; attempt += 1) {
    expect(await runImportSlice(deps())).toMatchObject({ outcome: "retry" });
  }
  expect(store.getImport("i1")).toMatchObject({
    error: { type: "serverError" },
    status: "running",
  });
  expect(store.importCredential("i1")).toBe("sealed");
});

test("a login that trickles forever is closed at the login deadline", async () => {
  const { fake } = await setup({ ignoreLogin: true });
  await expect(
    imapSource(
      {
        host: "127.0.0.1",
        password: PASSWORD,
        port: fake.port,
        username: "u",
      },
      { connect: nodeConnect, connectTimeout: 50, secure: false }
    )
  ).rejects.toThrow("deadline");
  await fake.waitForNoConnections();
  expect(fake.connections()).toBe(0);
});

test("a metadata FETCH on a lost connection rejects, so no message reads as expunged", async () => {
  const { fake } = await setup({ count: 3 });
  const source = await imapSource(
    { host: "127.0.0.1", password: PASSWORD, port: fake.port, username: "u" },
    { connect: nodeConnect, secure: false }
  );
  await source.open("INBOX");
  source.abort();
  // imapflow 2.5.8 resolved an empty list here, which `entriesOf` skips whole as expunged.
  await expect(source.describe([1, 2, 3])).rejects.toMatchObject({
    code: "NoConnection",
  });
});

test("a LOGOUT never answered closes the connection at its deadline", async () => {
  const { fake } = await setup({ ignoreLogout: true });
  const source = await imapSource(
    { host: "127.0.0.1", password: PASSWORD, port: fake.port, username: "u" },
    { connect: nodeConnect, logoutTimeout: 50, secure: false }
  );
  await source.close();
  await fake.waitForNoConnections();
  expect(fake.connections()).toBe(0);
}, 20_000);

/** A message of `bytes` past its header: over the metadata bounds, within a body's. */
const large = (uid: number, bytes: number) => ({
  raw: Buffer.concat([
    Buffer.from(`Subject: Large ${uid}\r\n\r\n`),
    Buffer.alloc(bytes, 97),
  ]),
  uid,
});

test("a body FETCH ended early drains within its own bounds, not the next command's", async () => {
  account = await pullAccount([large(1, MIB), large(2, MIB), large(3, MIB)]);
  const source = await imapSource(
    {
      host: "127.0.0.1",
      password: PASSWORD,
      port: account.fake.port,
      username: "u",
    },
    { connect: nodeConnect, secure: false }
  );
  await source.open("INBOX");
  const iterator = source.bodies([1, 2, 3])[Symbol.asyncIterator]();
  const first = await iterator.next();
  expect(first.value?.uid).toBe(1);
  // As the group fetch ends it once a budget fills, with the rest of the set still arriving.
  await iterator.return?.();
  const facts = await source.describe([1, 2, 3]);
  expect(facts.map((fact) => fact.uid)).toEqual([1, 2, 3]);
  await source.close();
});

// Seen against Gmail (2026-11-02): a slice whose parse allowance ran out mid-group left its FETCH
// arriving, and the next slice on the turn's login failed its EXAMINE with that body's size.
test("the next slice on a shared login is not failed by the last one's unread bodies", async () => {
  const messages = Array.from({ length: 12 }, (_, at) =>
    large(at + 1, 0.6 * MIB)
  );
  account = await pullAccount(messages, { bodyPause: 100 });
  const { deps, store } = account;
  const login = deps().connect;
  // The turn's one login, as `sharedSession` in runner.ts keeps it between slices.
  let live: ImportSource | null = null;
  const connect: SliceDeps["connect"] = async (view, signal) => {
    live ??= { ...(await login(view, signal)), close: () => Promise.resolve() };
    return live;
  };
  const first = await runImportSlice(deps({ connect }));
  expect(first).toMatchObject({ outcome: "more" });
  expect(first.imported).toBeLessThan(messages.length);
  expect(await runImportSlice(deps({ connect }))).toMatchObject({
    outcome: "more",
  });
  expect(store.getImport("i1")?.error).toBeNull();
});
