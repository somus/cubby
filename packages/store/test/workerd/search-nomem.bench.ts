// A prefix too broad for SQLite to merge in memory is searched as a whole word (`PREFIX_PAGES`), and
// the Account Durable Object goes on serving. Unguarded, `abc*` over this index failed with
// SQLITE_NOMEM, and inside the transaction IMAP SEARCH then ran in, reset the object (workerd,
// 2026-10-27). Opt-in, as the index it needs takes some 10 s to write.
// Run: bunx vitest run --config packages/store/vitest.bench.config.ts search-nomem
import { env, runInDurableObject } from "cloudflare:test";
import { expect, test } from "vitest";

import type { ImapViewer } from "../../src/imap/mailbox-imap";
import type { AccountDO } from "./worker";

const OWNER: ImapViewer = { kind: "owner" };
/** 80 rows of 250k tokens over 60k terms that all start with "abc": 4.8M postings, 20M positions. */
const ROWS = 80;
const TOKENS = 250_000;

test("a prefix too broad to merge is searched as a whole word", async () => {
  const stub = env.ACCOUNT.get(env.ACCOUNT.idFromName("search-nomem"));
  const inbox = await runInDurableObject(stub, (instance: AccountDO) => {
    instance.store.initialize("search-nomem");
    for (let row = 0; row < ROWS; row += 1) {
      const words: string[] = [];
      for (let i = 0; i < TOKENS; i += 1) {
        words.push(`abc${((i * 7919 + row * 31) % 60_000).toString(36)}`);
      }
      instance.db.run(
        "INSERT INTO fts (rowid, body) VALUES (?, ?)",
        row + 1,
        words.join(" ")
      );
    }
    const id = instance.store.mailboxIdByRole("inbox");
    instance.store.mailboxStates([id], OWNER);
    return id;
  });
  const uids = await runInDurableObject(
    stub,
    (instance: AccountDO) =>
      instance.store
        .mailboxSearch(
          inbox,
          OWNER,
          { kind: "body", value: "abc" },
          { headerValues: () => [] }
        )
        .unwrap().uids
  );
  // No Membership holds those rows, and no token is "abc" itself.
  expect(uids).toEqual([]);
  expect(
    await runInDurableObject(stub, (instance: AccountDO) =>
      instance.store.mailboxIdByRole("inbox")
    )
  ).toBe(inbox);
});
