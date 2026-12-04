// SEARCH from the wire to the store: a parsed command's key tree mapped by `mailboxSearchKey` and
// run by the store's Mailbox search, with the charsets a SEARCH may name and HEADER's decoding.
import { CommandParser, inRanges, resolveSet } from "@cubby/imap";
import type { Command, SequenceSet } from "@cubby/imap";
import { openNodeDb } from "@cubby/sql/node";
import { AccountStore, migrate } from "@cubby/store";
import type { ImapViewer } from "@cubby/store";
import { describe, expect, test } from "vitest";

import { address, record } from "../../../store/test/fixtures";
import { mailboxSearchKey, searchHeaderValues } from "../../src/imap/search";
import type { UidResolver } from "../../src/imap/search";

const OWNER: ImapViewer = { kind: "owner" };

const parse = (line: string): Extract<Command, { name: "SEARCH" }> => {
  const parser = new CommandParser({ appendLimit: 0 });
  parser.markAuthenticated();
  parser.push(new TextEncoder().encode(`${line}\r\n`));
  const event = parser.next();
  if (event?.kind !== "command" || event.command.name !== "SEARCH") {
    throw new Error(`not a SEARCH: ${JSON.stringify(event)}`);
  }
  return event.command;
};

/**
 * Three messages with UIDs 1, 2 and 5 (3 and 4 moved out), so MSN 3 is UID 5. A session's map
 * resolves sets the same way: UIDs as they are, MSNs through the map, `$` from its saved result.
 */
const seed = () => {
  const db = openNodeDb();
  migrate(db);
  const store = new AccountStore(db, {
    now: () => Date.parse("2026-10-25T00:00:00Z"),
  });
  store.initialize("account-1");
  const inbox = store.mailboxIdByRole("inbox");
  const archive = store.mailboxIdByRole("archive");
  const deliver = (n: number, overrides: Parameters<typeof record>[0]) =>
    store
      .deliver(record({ blobHash: `h${n}`, ...overrides }), {
        keywords: [],
        mailboxIds: [inbox],
      })
      .unwrap().emailId;
  deliver(1, {
    from: [address("alice@example.com", "Alice")],
    headerBlock:
      "Subject: =?utf-8?q?Gr=C3=BC=C3=9Fe?=\r\nX-Folded: one\r\n two\r\n",
    subject: "Grüße",
  });
  deliver(2, { subject: "Invoice" });
  for (const n of [3, 4]) {
    store.setMailboxes(deliver(n, {}), [archive], "jmap").unwrap();
  }
  deliver(5, { from: [address("bob@example.com")], subject: "Re: invoice" });
  const map = [1, 2, 5];
  const saved: number[] = [2, 5];
  const uids: UidResolver = (set: SequenceSet, uid: boolean) => {
    if (set.kind === "saved") {
      return saved.map((u) => [u, u] as const);
    }
    if (uid) {
      return resolveSet(set.ranges, 5);
    }
    const msns = resolveSet(set.ranges, map.length);
    return map
      .filter((_, i) => inRanges(msns, i + 1))
      .map((u) => [u, u] as const);
  };
  const run = (line: string) => {
    const key = mailboxSearchKey(parse(line), uids, "account-1");
    return key === null
      ? "BADCHARSET"
      : store
          .mailboxSearch(inbox, OWNER, key, {
            headerValues: searchHeaderValues,
          })
          .unwrap().uids;
  };
  return { run };
};

describe("SEARCH through mailboxSearchKey", () => {
  test("US-ASCII and UTF-8 search alike; any other charset is BADCHARSET", () => {
    const { run } = seed();
    expect(run('A1 SEARCH CHARSET UTF-8 SUBJECT "grÜ"')).toEqual([1]);
    expect(run("A1 SEARCH CHARSET US-ASCII FROM ALICE")).toEqual([1]);
    expect(run("A1 SEARCH FROM bob")).toEqual([5]);
    expect(run("A1 SEARCH CHARSET ISO-8859-1 FROM alice")).toBe("BADCHARSET");
    // A UTF-8 literal, as a client without UTF8=ACCEPT sends 8-bit text.
    expect(run("A1 SEARCH CHARSET UTF-8 SUBJECT {4+}\r\nGrü")).toEqual([1]);
  });

  test("EMAILID and THREADID name the selected Account's objects only", () => {
    const { run } = seed();
    expect(run("A1 SEARCH EMAILID Eaccount-1_2")).toEqual([2]);
    expect(run("A1 SEARCH EMAILID Eaccount-2_2")).toEqual([]);
    expect(run("A1 SEARCH EMAILID Taccount-1_2")).toEqual([]);
    expect(run("A1 SEARCH THREADID Taccount-1_1")).toEqual([1]);
  });

  test("HEADER decodes encoded words and unfolds lines", () => {
    const { run } = seed();
    expect(run('A1 SEARCH HEADER Subject "grüß"')).toEqual([1]);
    expect(run('A1 SEARCH HEADER X-Folded "one two"')).toEqual([1]);
    expect(run('A1 SEARCH HEADER X-Folded ""')).toEqual([1]);
  });

  test("sequence sets, UID sets and $ reach the store as UIDs", () => {
    const { run } = seed();
    expect(run("A1 SEARCH 3")).toEqual([5]);
    expect(run("A1 SEARCH 2:*")).toEqual([2, 5]);
    expect(run("A1 SEARCH UID 2:4")).toEqual([2]);
    expect(run("A1 SEARCH NOT UID $")).toEqual([1]);
    expect(run("A1 SEARCH OR 1 SUBJECT invoice")).toEqual([1, 2, 5]);
  });

  test("ALL and OLD match every message; NEW and RECENT none, as \\Recent is never set", () => {
    const { run } = seed();
    expect(run("A1 SEARCH ALL")).toEqual([1, 2, 5]);
    expect(run("A1 SEARCH OLD")).toEqual([1, 2, 5]);
    expect(run("A1 SEARCH NEW")).toEqual([]);
    expect(run("A1 SEARCH RECENT")).toEqual([]);
    expect(run("A1 SEARCH UNSEEN UNDELETED (SUBJECT invoice)")).toEqual([2, 5]);
  });
});
