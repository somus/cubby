// How a failed SEARCH ends a pull-import slice, with real imapflow against the in-process server:
// a NO is a server error and a dropped connection a lost one, both retried, and a line over the
// session's bound fails the Import with `folderTooLarge`.
import { afterEach, expect, test } from "vitest";

import { runImportSlice } from "../../../src/account/import/slice";
import type { FakeOptions } from "../../support/fake-imap";
import { pullAccount } from "../../support/pull-account";
import type { PullAccount } from "../../support/pull-account";

let account: PullAccount | null = null;
afterEach(async () => {
  await account?.fake.close();
  account = null;
});

const searchFailing = async (options: FakeOptions) => {
  account = await pullAccount([], { count: 3, ...options });
  const result = await runImportSlice(account.deps());
  return { error: account.store.getImport("i1")?.error, result };
};

test("a SEARCH answered NO is a server error, retried", async () => {
  const { error, result } = await searchFailing({ searchFails: "refuse" });
  expect(result).toMatchObject({ outcome: "retry" });
  expect(error).toMatchObject({ type: "serverError" });
});

test("a connection dropped during a SEARCH is a lost connection, retried", async () => {
  const { error, result } = await searchFailing({ searchFails: "drop" });
  expect(result).toMatchObject({ outcome: "retry" });
  expect(error).toMatchObject({ type: "connectionFailed" });
});

test("a SEARCH line over the line bound fails the Import with folderTooLarge", async () => {
  const { error, result } = await searchFailing({ searchLine: 512 * 1024 });
  expect(result).toMatchObject({ outcome: "failed" });
  expect(error).toMatchObject({ type: "folderTooLarge" });
});
