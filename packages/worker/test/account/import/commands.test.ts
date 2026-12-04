// The IMAP commands one pull-import slice issues, counted with real imapflow against the
// in-process server: a provider that throttles commands, not bytes, bounds the Import by them. A
// UID set of 50 costs one metadata FETCH, and its bodies one FETCH per group of at most 8 MiB; a
// message over 8 MiB costs one partial FETCH per 5 MiB chunk.
import { afterEach, expect, test } from "vitest";

import { runImportSlice } from "../../../src/account/import/slice";
import type { FakeMessage, FakeOptions } from "../../support/fake-imap";
import { pullAccount } from "../../support/pull-account";
import type { PullAccount } from "../../support/pull-account";

const MIB = 1024 * 1024;

let account: PullAccount | null = null;
afterEach(async () => {
  await account?.fake.close();
  account = null;
});

/** A message of exactly `size` bytes with its own Subject and Message-ID. */
const sized = (uid: number, size: number): FakeMessage => {
  const raw = Buffer.alloc(size, "line\r\n");
  raw.write(
    `From: a@fake.test\r\nSubject: m${uid}\r\nMessage-ID: <m${uid}@fake.test>\r\n\r\n`,
    0,
    "latin1"
  );
  return { raw, uid };
};

/** A command by kind: its verb, or which FETCH a UID FETCH is. */
const kindOf = (command: string): string => {
  if (!command.startsWith("UID FETCH")) {
    return command.replace(/^UID /u, "").split(" ")[0] ?? "";
  }
  if (command.includes("BODY.PEEK[]<")) {
    return "partial";
  }
  return command.includes("BODY.PEEK[]") ? "bodies" : "metadata";
};

/** Plans the folder in a first slice, then imports in a second: that slice's commands by kind. */
const importSlice = async (
  messages: FakeMessage[],
  options: FakeOptions = {}
): Promise<string[]> => {
  account = await pullAccount(messages, options);
  await runImportSlice(account.deps({ maxGroups: 0 }));
  const planned = account.fake.commands().length;
  // An allowance that takes every message: a slice's parses are slice.test.ts's to count.
  expect(
    await runImportSlice(
      account.deps({ parses: { bytes: Number.POSITIVE_INFINITY } })
    )
  ).toMatchObject({
    imported: messages.length || (options.count ?? 0),
    outcome: "finished",
  });
  return account.fake.commands().slice(planned).map(kindOf);
};

/** The slice's commands before its FETCHes: the login, the folder's open and its SEARCH. */
const AROUND = ["AUTHENTICATE", "LIST", "LIST", "LSUB", "EXAMINE", "SEARCH"];

test("120 small messages cost one metadata FETCH and one body FETCH per UID set of 50", async () => {
  expect(await importSlice([], { count: 120 })).toEqual([
    ...AROUND,
    ...Array.from({ length: 3 }, () => ["metadata", "bodies"]).flat(),
    "LOGOUT",
  ]);
});

test("60 messages of 300 KiB fetch their bodies in groups of at most 8 MiB", async () => {
  const messages = Array.from({ length: 60 }, (_, at) =>
    sized(at + 1, 300 * 1024)
  );
  expect(await importSlice(messages)).toEqual([
    ...AROUND,
    // 27 and 23 bodies, then the last 10.
    "metadata",
    "bodies",
    "bodies",
    "metadata",
    "bodies",
    "LOGOUT",
  ]);
});

test("a 12 MiB message costs one metadata FETCH and three partial FETCHes", async () => {
  expect(await importSlice([sized(1, 12 * MIB)])).toEqual([
    ...AROUND,
    "metadata",
    "partial",
    "partial",
    "partial",
    "LOGOUT",
  ]);
});
