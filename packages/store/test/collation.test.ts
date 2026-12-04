import { openNodeDb } from "@cubby/sql/node";
import * as fc from "fast-check";
import { expect, test } from "vitest";

import { LATEST_SCHEMA_VERSION, migrate } from "../src/core/migrations";
import type { ChangeType } from "../src/core/migrations";
import {
  addressSortKey,
  normalizeSubject,
  sortKey,
  unicodeCasemap,
} from "../src/core/subject";
import { verifyInvariants } from "../src/invariants/invariants";
import { AccountStore } from "../src/store";
import { record } from "./fixtures";
import { ownSeenTables } from "./own-seen-tables";

test("i;unicode-casemap titlecases, then decomposes with NFKD (RFC 5051 §2)", () => {
  // The RFC's own example: U+01C4 titlecases to U+01C5, which NFKD writes as D, z, U+030C.
  expect(unicodeCasemap("\u01C4")).toBe("Dz\u030C");
  expect(unicodeCasemap("\u01C4")).toBe("Dž".normalize("NFKD"));
  // All three case forms of the digraph share one key.
  expect(unicodeCasemap("\u01C6")).toBe(unicodeCasemap("\u01C4"));
  expect(unicodeCasemap("\u01C5")).toBe(unicodeCasemap("\u01C4"));
  // Uppercase when there is no titlecase mapping, NFKD for compatibility forms, no trim.
  // Simple mappings only: ß and the ﬁ ligature have none, and NFKD splits the ligature.
  expect(unicodeCasemap(" straße ﬁ ")).toBe(" STRAßE fi ");
  expect(unicodeCasemap("Ωμέγα")).toBe("ΩΜΕ\u0301ΓΑ");
});

test("ASCII text maps as the table maps it", () => {
  // A non-ASCII character sends the whole string through the table.
  fc.assert(
    fc.property(fc.string({ unit: "binary-ascii" }), (text) => {
      expect(unicodeCasemap(`${text}é`)).toBe(`${unicodeCasemap(text)}É`);
    })
  );
});

test("stored keys sort a name before punctuation the old lowercase keys put first", () => {
  // Lowercase keys put "_" (0x5F) before "a"; casemap keys put "A" (0x41) before "_".
  expect("_x".toLowerCase() < "apple".toLowerCase()).toBe(true);
  expect(sortKey("apple") < sortKey("_x")).toBe(true);
  expect(addressSortKey([{ email: "zed@example.com", name: " \t" }])).toBe(
    "ZED@EXAMPLE.COM"
  );
  expect(addressSortKey([{ email: "zed@example.com", name: "ǆemal" }])).toBe(
    "Dz\u030CEMAL"
  );
});

test("migration v5 recomputes the sort keys of existing Emails", () => {
  const db = openNodeDb();
  expect(migrate(db, 4)).toBe(4);
  ownSeenTables(db);
  const store = new AccountStore(db);
  store.initialize("a");
  store.deliver(
    record({
      from: [{ email: "ann@example.com", name: "ǆemal" }],
      subject: " Ǆ subject ",
      to: [{ email: "bob@example.com", name: null }],
    }),
    { keywords: [], mailboxIds: [store.mailboxIdByRole("inbox")] }
  );
  // The keys a v4 store wrote: lowercase, NFKD, trimmed.
  db.run(
    "UPDATE emails SET subjectSortKey = 'ǆ subject', fromSortKey = 'ǆemal', toSortKey = 'bob@example.com'"
  );
  expect(verifyInvariants(db)).not.toEqual([]);
  expect(migrate(db)).toBe(LATEST_SCHEMA_VERSION);
  expect(
    db.exec("SELECT subjectSortKey, fromSortKey, toSortKey FROM emails")
  ).toEqual([
    {
      fromSortKey: "Dz\u030CEMAL",
      subjectSortKey: " Dz\u030C SUBJECT ",
      toSortKey: "BOB@EXAMPLE.COM",
    },
  ]);
  expect(verifyInvariants(db)).toEqual([]);
});

const inboxOf = (store: AccountStore) => ({
  keywords: [],
  mailboxIds: [store.mailboxIdByRole("inbox")],
});

test("the threading key folds with i;unicode-casemap, so final sigma threads with capital sigma", () => {
  expect(normalizeSubject("Re: [list] ς ")).toBe(normalizeSubject("Σ"));
  expect(normalizeSubject("Fwd: Ǆ")).toBe(normalizeSubject("ǆ"));
  const db = openNodeDb();
  migrate(db);
  const store = new AccountStore(db);
  store.initialize("a");
  const parent = store
    .deliver(
      record({
        blobHash: "parent",
        messageId: ["parent@example.org"],
        subject: "Σ",
      }),
      inboxOf(store)
    )
    .unwrap();
  const reply = store
    .deliver(
      record({
        blobHash: "reply",
        inReplyTo: ["parent@example.org"],
        messageId: ["reply@example.org"],
        subject: "Re: ς",
      }),
      inboxOf(store)
    )
    .unwrap();
  expect(reply.threadId).toBe(parent.threadId);
});

test("migration v5 recomputes the threading key and keeps every thread id", () => {
  const db = openNodeDb();
  expect(migrate(db, 4)).toBe(4);
  ownSeenTables(db);
  const store = new AccountStore(db);
  store.initialize("a");
  const deliver = (overrides: Parameters<typeof record>[0]) =>
    store.deliver(record(overrides), inboxOf(store)).unwrap();
  // Two Threads that the v4 key (NFKC, then lowercase) kept apart and the new key would join.
  const upper = deliver({
    blobHash: "upper",
    messageId: ["upper@example.org"],
    subject: "Σ",
  });
  db.run("UPDATE emails SET normalizedSubject = 'σ'");
  const lower = deliver({
    blobHash: "lower",
    messageId: ["lower@example.org"],
    subject: "ς",
  });
  db.run("UPDATE emails SET normalizedSubject = 'ς' WHERE subject = 'ς'");
  expect(upper.threadId).not.toBe(lower.threadId);
  const before = db.exec("SELECT id, threadId FROM emails ORDER BY id");
  expect(migrate(db)).toBe(LATEST_SCHEMA_VERSION);
  expect(db.exec("SELECT id, threadId FROM emails ORDER BY id")).toEqual(
    before
  );
  expect(db.exec("SELECT DISTINCT normalizedSubject FROM emails")).toEqual([
    { normalizedSubject: "Σ" },
  ]);
  expect(verifyInvariants(db)).toEqual([]);
  // A later reply is placed by the new key: it joins the Thread it cites.
  const reply = deliver({
    blobHash: "reply",
    inReplyTo: ["lower@example.org"],
    subject: "Re: σ",
  });
  expect(reply.threadId).toBe(lower.threadId);
});

test("migration v5 moves the affected query states past a floor and keeps /changes valid", () => {
  const db = openNodeDb();
  expect(migrate(db, 4)).toBe(4);
  ownSeenTables(db);
  const store = new AccountStore(db);
  store.initialize("a");
  store.deliver(record({ subject: "apple" }), inboxOf(store));
  const state = (type: ChangeType) => store.changePosition(type).unwrap();
  const old = {
    Email: state("Email"),
    Identity: state("Identity"),
    Mailbox: state("Mailbox"),
  };
  expect(store.checkQueryFloor("Email", old.Email.changeId).isOk()).toBe(true);
  migrate(db);
  expect(state("Email")).not.toEqual(old.Email);
  expect(state("Mailbox")).not.toEqual(old.Mailbox);
  expect(state("Identity")).toEqual(old.Identity);
  for (const type of ["Email", "Mailbox", "SieveScript", "Quota"] as const) {
    expect(store.checkQueryFloor(type, old.Email.changeId).isErr()).toBe(true);
    expect(store.checkQueryFloor(type, state(type).changeId).isOk()).toBe(true);
  }
  expect(store.checkQueryFloor("Share", old.Email.changeId).isOk()).toBe(true);
  // The Change log stays valid: nothing changed since the old state.
  expect(store.changesSince("Email", old.Email).unwrap()).toMatchObject({
    created: [],
    destroyed: [],
    next: state("Email"),
    updated: [],
  });
  expect(verifyInvariants(db)).toEqual([]);
});

test("a store migrated from empty starts without a query floor", () => {
  const db = openNodeDb();
  migrate(db);
  expect(
    db.exec("SELECT key FROM meta WHERE key LIKE 'query_floor_%'")
  ).toEqual([]);
  expect(
    db.exec("SELECT value FROM meta WHERE key = 'change_counter'")
  ).toEqual([{ value: 0 }]);
});
