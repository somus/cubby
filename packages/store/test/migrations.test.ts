import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import type { SqlValue } from "@cubby/sql";
import { openNodeDb } from "@cubby/sql/node";
import { expect, test } from "vitest";

import { cardQueryIds } from "../src/contacts/card-query";
import type { CardFilter, CardSort } from "../src/contacts/card-query";
import {
  CHANGE_TYPES,
  LATEST_SCHEMA_VERSION,
  migrate,
  schemaVersion,
} from "../src/core/migrations";
import { verifyInvariants } from "../src/invariants/invariants";
import { AccountStore } from "../src/store";
import { record } from "./fixtures";
import { setup } from "./helpers";
import { ownSeenTables } from "./own-seen-tables";

test("migrate is idempotent and records the version", () => {
  const db = openNodeDb();
  expect(schemaVersion(db)).toBe(0);
  expect(migrate(db)).toBe(LATEST_SCHEMA_VERSION);
  const tables = () => db.exec("SELECT name FROM sqlite_master ORDER BY name");
  const before = tables();
  expect(migrate(db)).toBe(LATEST_SCHEMA_VERSION);
  expect(tables()).toEqual(before);
  expect(schemaVersion(db)).toBe(LATEST_SCHEMA_VERSION);
  for (const type of CHANGE_TYPES) {
    expect(
      db.exec("SELECT value FROM meta WHERE key = ?", `state_${type}`)
    ).toEqual([{ value: 0 }]);
  }
});

test("migration versions run one after another, with no gap a later one could skip", () => {
  // applyMigrations skips every version at or below the store's, so a version added below one a
  // store already ran would never run there.
  const db = openNodeDb();
  for (let version = 1; version <= LATEST_SCHEMA_VERSION; version += 1) {
    expect([version, migrate(db, version)]).toEqual([version, version]);
  }
});

test("v3 upgrades v2 submissions and contacts in place", () => {
  const db = openNodeDb();
  expect(migrate(db, 2)).toBe(2);
  db.run(
    "INSERT INTO contacts (address, firstSeen) VALUES ('friend@example.test', 5)"
  );
  const insert = (finalized: number, undoStatus: string, providerIds: string) =>
    db.run(
      `INSERT INTO submissions (emailId, identityId, threadId, envelopeJson, recipientsJson,
         sendAt, undoStatus, deliveryStatusJson, providerIdsJson, mimeHash, finalized,
         createdChange, updatedChange)
       VALUES (?, 1, 1, '{}', '[]', 0, ?, '{}', ?, 'h', ?, 1, 1)`,
      Math.floor(Math.random() * 1e9),
      undoStatus,
      providerIds,
      finalized
    );
  insert(1, "final", "{}");
  insert(1, "final", '{"a@example.test":"p"}');
  insert(0, "final", "{}");
  insert(1, "canceled", "{}");
  expect(migrate(db, 3)).toBe(3);
  expect(
    db.exec("SELECT failed FROM submissions ORDER BY id").map((r) => r)
  ).toEqual([{ failed: 1 }, { failed: 0 }, { failed: 0 }, { failed: 0 }]);
  expect(db.exec("SELECT * FROM contacts")).toEqual([
    {
      address: "friend@example.test",
      domain: "example.test",
      firstSeen: 5,
      lastSeen: 5,
      source: "sent",
    },
  ]);
  const indexes = db
    .exec<{ name: string }>(
      "SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'submissions' ORDER BY name"
    )
    .map((r) => r.name);
  expect(indexes).toContain("submissions_email_active");
  expect(indexes).not.toContain("submissions_email");
});

test("v1 creates the mail tables and the full-text index", () => {
  const db = openNodeDb();
  migrate(db);
  const names = new Set(
    db
      .exec<{ name: string }>("SELECT name FROM sqlite_master")
      .map((r) => r.name)
  );
  for (const table of [
    "meta",
    "mailboxes",
    "emails",
    "memberships",
    "keywords",
    "threads",
    "thread_refs",
    "changes",
    "tombstones",
    "blobs",
    "held_emails",
    "uploads",
    "jobs",
    "identities",
    "bayes_tokens",
    "sieve_scripts",
    "sieve_blobs",
    "vacation",
    "vacation_replied",
    "submissions",
    "submission_blobs",
    "send_log",
    "suppressed_recipients",
    "outbound_risk",
    "shares",
    "contacts",
    "fts",
  ]) {
    expect(names).toContain(table);
  }
});

test("sort-key indexes are composite and bayes_tokens is indexed by updatedAt", () => {
  const db = openNodeDb();
  migrate(db);
  const columns = (index: string) =>
    db
      .exec<{ name: string }>(
        "SELECT name FROM pragma_index_info(?) ORDER BY seqno",
        index
      )
      .map((r) => r.name);
  expect(columns("emails_subject_sort")).toEqual([
    "subjectSortKey",
    "receivedAt",
    "id",
  ]);
  expect(columns("emails_from_sort")).toEqual([
    "fromSortKey",
    "receivedAt",
    "id",
  ]);
  expect(columns("emails_to_sort")).toEqual(["toSortKey", "receivedAt", "id"]);
  expect(columns("bayes_tokens_updated")).toEqual(["updatedAt"]);
  expect(
    db.exec(
      "SELECT key, value FROM meta WHERE key IN ('bayes_spam_docs', 'bayes_ham_docs') ORDER BY key"
    )
  ).toEqual([
    { key: "bayes_ham_docs", value: 0 },
    { key: "bayes_spam_docs", value: 0 },
  ]);
});

test("v12 finds jobs by kind in id order without a scan, and runs again on a store moved back", () => {
  const db = openNodeDb();
  migrate(db);
  db.run("UPDATE meta SET value = 11 WHERE key = 'schema_version'");
  expect(migrate(db)).toBe(LATEST_SCHEMA_VERSION);
  const plan = db
    .exec<{ detail: string }>(
      "EXPLAIN QUERY PLAN SELECT id FROM jobs WHERE kind = 'record outbound' ORDER BY id LIMIT 1"
    )
    .map((r) => r.detail);
  expect(plan).toEqual(["SEARCH jobs USING COVERING INDEX jobs_kind (kind=?)"]);
});

test("v13 starts the Tombstone floor at oldest_change, which bounded Tombstones before, and runs again on a store moved back", () => {
  const db = openNodeDb();
  migrate(db, 12);
  db.run("UPDATE meta SET value = 5 WHERE key = 'oldest_change'");
  expect(migrate(db)).toBe(LATEST_SCHEMA_VERSION);
  db.run("UPDATE meta SET value = 12 WHERE key = 'schema_version'");
  expect(migrate(db)).toBe(LATEST_SCHEMA_VERSION);
  expect(
    db.exec("SELECT value FROM meta WHERE key = 'tombstone_floor'")
  ).toEqual([{ value: 5 }]);
  expect(
    db.exec(
      "SELECT name FROM pragma_table_info('emails') WHERE name = 'firstThreadId'"
    )
  ).toEqual([{ name: "firstThreadId" }]);
});

test("v14 rebuilds submissions with a nullable Email, keeps rows, ids and the id mark, and runs again on a store moved back", () => {
  const db = openNodeDb();
  migrate(db, 13);
  const insert = (id: number, emailId: number) =>
    db.run(
      `INSERT INTO submissions (id, emailId, identityId, threadId, envelopeJson, recipientsJson,
         reservationDay, sendAt, undoStatus, deliveryStatusJson, providerIdsJson, mimeHash,
         createdChange, updatedChange, revertJson)
       VALUES (?, ?, 1, 1, '{}', '["a@example.net"]', '2026-10-20', 5000, 'pending', '{}', '{}',
         'm', 1, 1, '{"emailId":"1"}')`,
      id,
      emailId
    );
  insert(3, 1);
  insert(7, 2);
  // Submission 9 was destroyed: its id stays given.
  insert(9, 3);
  db.run("DELETE FROM submissions WHERE id = 9");
  expect(migrate(db)).toBe(LATEST_SCHEMA_VERSION);
  const rows = () =>
    db.exec(
      "SELECT id, emailId, origin, createdAt, held, reserved, createdBy, reservationDay, revertJson FROM submissions ORDER BY id"
    );
  const expected = [3, 7].map((id) => ({
    createdAt: 5000,
    createdBy: null,
    emailId: id === 3 ? 1 : 2,
    held: 0,
    id,
    origin: "jmap",
    reservationDay: "2026-10-20",
    reserved: 1,
    revertJson: '{"emailId":"1"}',
  }));
  expect(rows()).toEqual(expected);
  expect(
    db.exec(
      "SELECT name, seq FROM sqlite_sequence WHERE name LIKE 'submissions%'"
    )
  ).toEqual([{ name: "submissions", seq: 9 }]);
  db.run("UPDATE meta SET value = 13 WHERE key = 'schema_version'");
  expect(migrate(db)).toBe(LATEST_SCHEMA_VERSION);
  expect(rows()).toEqual(expected);
  expect(
    db
      .exec<{ name: string }>(
        "SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'submissions' ORDER BY name"
      )
      .map((row) => row.name)
  ).toEqual([
    "submissions_email_active",
    "submissions_email_id",
    "submissions_held",
    "submissions_message_id",
    "submissions_send_at",
    "submissions_settled",
    "submissions_submit_key",
  ]);
  // An SMTP Submission has no Email; a JMAP one must have one.
  db.run(
    `INSERT INTO submissions (origin, identityId, envelopeJson, recipientsJson, sendAt, createdAt,
       undoStatus, deliveryStatusJson, providerIdsJson, mimeHash, createdChange, updatedChange)
     VALUES ('smtp', 1, '{}', '[]', 1, 1, 'final', '{}', '{}', 'm', 1, 1)`
  );
  expect(() =>
    db.run(
      `INSERT INTO submissions (origin, identityId, envelopeJson, recipientsJson, sendAt, createdAt,
         undoStatus, deliveryStatusJson, providerIdsJson, mimeHash, createdChange, updatedChange)
       VALUES ('jmap', 1, '{}', '[]', 1, 1, 'final', '{}', '{}', 'm', 1, 1)`
    )
  ).toThrow(/CHECK/u);
  expect(db.exec("SELECT max(id) AS id FROM submissions")).toEqual([
    { id: 10 },
  ]);
});

test("the full-text index matches accent-folded words and address parts", () => {
  const db = openNodeDb();
  migrate(db);
  const store = new AccountStore(db);
  store.initialize("a");
  const delivered = store.deliver(
    record({
      from: [{ email: "jose@example.com", name: "José" }],
      ftsText: "Le café est fermé",
      subject: "Résumé",
    }),
    { keywords: [], mailboxIds: [store.mailboxIdByRole("inbox")] }
  );
  expect(delivered.isOk()).toBe(true);
  const match = (q: string) =>
    db.exec<{ rowid: number }>("SELECT rowid FROM fts WHERE fts MATCH ?", q)
      .length;
  expect(match("cafe")).toBe(1);
  expect(match("resume")).toBe(1);
  expect(match('"from":jose')).toBe(1);
  expect(match('"from":example')).toBe(1);
  expect(match('"jose@example.com"')).toBe(1);
  const id = store.listEmailIds()[0] ?? "";
  store.destroyEmail(id);
  // Its rows stay, listed in `stale_fts`, until the purge job deletes them (ADR 0046).
  expect(match("cafe")).toBe(1);
  expect(store.purgeStaleFts()).toBe(false);
  expect(match("cafe")).toBe(0);
  expect(db.exec("SELECT rowid FROM stale_fts")).toEqual([]);
});

test("a reopened store keeps its data, migrates as a no-op and stays sound", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "cubby-migrate-"));
  const file = path.join(dir, "account.sqlite");
  try {
    const first = openNodeDb(file);
    migrate(first);
    const store = new AccountStore(first);
    store.initialize("a");
    store.deliver(record(), {
      keywords: [],
      mailboxIds: [store.mailboxIdByRole("inbox")],
    });
    first.close();

    const second = openNodeDb(file);
    expect(migrate(second)).toBe(LATEST_SCHEMA_VERSION);
    expect(verifyInvariants(second)).toEqual([]);
    expect(new AccountStore(second).listEmailIds()).toEqual(["1"]);
    second.close();
  } finally {
    rmSync(dir, { force: true, recursive: true });
  }
});

test("v6 keys vacation replies by sender and handle, keeping earlier rows under the bare handle ''", () => {
  const db = openNodeDb();
  expect(migrate(db, 4)).toBe(4);
  db.run(
    "INSERT INTO vacation_replied (address, repliedAt) VALUES ('a@example.test', 5)"
  );
  migrate(db);
  expect(db.exec("SELECT * FROM vacation_replied")).toEqual([
    { address: "a@example.test", handle: "", repliedAt: 5 },
  ]);
  const store = new AccountStore(db, { now: () => 10 });
  store.recordVacationReply("A@example.test", "trip");
  store.recordVacationReply("a@example.test", "trip", 11);
  expect(db.exec("SELECT * FROM vacation_replied ORDER BY handle")).toEqual([
    { address: "a@example.test", handle: "", repliedAt: 5 },
    { address: "a@example.test", handle: ":trip", repliedAt: 11 },
  ]);
});

test("v16 adds the own $seen tables empty, copies no Keyword, keeps the store sound, and runs again on a store moved back", () => {
  const db = openNodeDb();
  migrate(db);
  const store = new AccountStore(db);
  store.initialize("a");
  store.deliver(record(), {
    keywords: ["$seen"],
    mailboxIds: [store.mailboxIdByRole("inbox")],
  });
  // The store as v14 left it: this build's store writes only into the latest schema.
  const tables = ["seen_viewers", "user_seen", "seen_counts", "email_states"];
  for (const table of tables) {
    db.run(`DROP TABLE ${table}`);
  }
  db.run("UPDATE meta SET value = 14 WHERE key = 'schema_version'");
  expect(migrate(db)).toBe(LATEST_SCHEMA_VERSION);
  const counts = () =>
    tables.map(
      (table) =>
        db.exec<{ n: number }>(`SELECT count(*) AS n FROM ${table}`)[0]?.n
    );
  expect(counts()).toEqual([0, 0, 0, 0]);
  expect(
    db.exec("SELECT emailId, keyword FROM keywords ORDER BY emailId")
  ).toEqual([{ emailId: 1, keyword: "$seen" }]);
  expect(verifyInvariants(db)).toEqual([]);
  db.run("INSERT INTO seen_viewers (userId) VALUES ('u')");
  db.run("UPDATE meta SET value = 14 WHERE key = 'schema_version'");
  expect(migrate(db)).toBe(LATEST_SCHEMA_VERSION);
  expect(counts()).toEqual([1, 0, 0, 0]);
  // One current viewer id per User; a retired one may share the User, and ids are never reused.
  expect(() =>
    db.run("INSERT INTO seen_viewers (userId) VALUES ('u')")
  ).toThrow(/UNIQUE/u);
  db.run("UPDATE seen_viewers SET retired = 1");
  db.run("INSERT INTO seen_viewers (userId) VALUES ('u')");
  db.run("DELETE FROM seen_viewers WHERE viewerId = 2");
  db.run("INSERT INTO seen_viewers (userId) VALUES ('u')");
  expect(
    db.exec("SELECT viewerId, retired FROM seen_viewers ORDER BY viewerId")
  ).toEqual([
    { retired: 1, viewerId: 1 },
    { retired: 0, viewerId: 3 },
  ]);
});

test("v22 extends emails_received to cover threadId, and runs again when its marker moves back", () => {
  const db = openNodeDb();
  expect(migrate(db, 21)).toBe(21);
  const columns = () =>
    db
      .exec<{ name: string }>("PRAGMA index_info(emails_received)")
      .map((column) => column.name);
  expect(columns()).toEqual(["receivedAt"]);
  expect(migrate(db)).toBe(LATEST_SCHEMA_VERSION);
  expect(columns()).toEqual(["receivedAt", "id", "threadId"]);
  db.run("UPDATE meta SET value = 21 WHERE key = 'schema_version'");
  expect(migrate(db)).toBe(LATEST_SCHEMA_VERSION);
  expect(columns()).toEqual(["receivedAt", "id", "threadId"]);
});

test("v33 adds the SMTP submission columns and their indexes, adds smtp_mdn_sent, keeps rows, and runs again on a store moved back", () => {
  const db = openNodeDb();
  expect(migrate(db, 32)).toBe(32);
  db.run(
    `INSERT INTO submissions (origin, identityId, envelopeJson, recipientsJson, sendAt, createdAt,
       undoStatus, deliveryStatusJson, providerIdsJson, mimeHash, createdChange, updatedChange)
     VALUES ('smtp', 1, '{}', '[]', 1, 1, 'final', '{}', '{}', 'm', 1, 1)`
  );
  const shape = () => ({
    indexes: db
      .exec<{ name: string }>(
        "SELECT name FROM sqlite_master WHERE type = 'index' AND name IN ('submissions_submit_key', 'submissions_message_id', 'submissions_settled') ORDER BY name"
      )
      .map((row) => row.name),
    mdn: db.exec(
      "SELECT name FROM sqlite_master WHERE name LIKE 'smtp_mdn_sent%' ORDER BY name"
    ),
    rows: db.exec(
      "SELECT id, submitKey, messageId, settledAt FROM submissions"
    ),
  });
  const expected = {
    indexes: [
      "submissions_message_id",
      "submissions_settled",
      "submissions_submit_key",
    ],
    mdn: [{ name: "smtp_mdn_sent" }, { name: "smtp_mdn_sent_at" }],
    rows: [{ id: 1, messageId: null, settledAt: null, submitKey: null }],
  };
  expect(migrate(db)).toBe(LATEST_SCHEMA_VERSION);
  expect(shape()).toEqual(expected);
  db.run("UPDATE meta SET value = 32 WHERE key = 'schema_version'");
  expect(migrate(db)).toBe(LATEST_SCHEMA_VERSION);
  expect(shape()).toEqual(expected);
});

test("v24 orders an ascending name sort by its index, filtered or not, with no sort step, and leaves a date range its own index", () => {
  const db = openNodeDb();
  expect(migrate(db)).toBe(LATEST_SCHEMA_VERSION);
  let plans: string[] = [];
  const explaining = {
    ...db,
    iterate: <T>(sql: string, ...params: SqlValue[]): Iterable<T> => {
      plans.push(
        db
          .exec<{ detail: string }>(`EXPLAIN QUERY PLAN ${sql}`, ...params)
          .map((row) => row.detail)
          .join("; ")
      );
      return [];
    },
  };
  const plan = (filter: CardFilter | null, property: CardSort["property"]) => {
    plans = [];
    expect([
      ...cardQueryIds(explaining, filter, [{ isAscending: true, property }]),
    ]).toEqual([]);
    expect(plans).toHaveLength(1);
    return plans[0] ?? "";
  };
  for (const [property, index] of [
    ["name/given", "cards_given"],
    ["name/surname", "cards_surname"],
    ["name/surname2", "cards_surname2"],
  ] as const) {
    for (const filter of [null, { inAddressBook: "1" }]) {
      const detail = plan(filter, property);
      expect(detail).toContain(`USING COVERING INDEX ${index}`);
      expect(detail).not.toContain("TEMP B-TREE");
    }
    expect(plan({ updatedAfter: 1 }, property)).toContain(
      "USING INDEX cards_updated"
    );
  }
});

/** Every fourth Email a draft, every fifth of the rest read for every User. */
const keywordsOf = (i: number): string[] => {
  if (i % 4 === 0) {
    return ["$draft"];
  }
  return i % 5 === 0 ? ["$seen"] : [];
};

test("v23 backfills the pair counts the writes keep, with own rows, drafts, two Mailboxes and a retired viewer id", () => {
  const { db, role, store, clock } = setup();
  const work = store.createMailbox("Work").unwrap();
  const ids = Array.from(
    { length: 12 },
    (_, i) =>
      store
        .deliver(
          record({
            blobHash: `h${i}`,
            inReplyTo: i % 3 === 0 ? [] : [`m${i - 1}@x`],
            messageId: [`m${i}@x`],
            subject: "S",
          }),
          {
            keywords: keywordsOf(i),
            mailboxIds: i % 2 === 0 ? [role("inbox")] : [role("inbox"), work],
          }
        )
        .unwrap().emailId
  );
  for (const [n, id] of ids.entries()) {
    const odd = n % 2 === 1;
    store.setKeywords(
      id,
      odd ? ["$seen"] : [],
      odd ? [] : ["$seen"],
      "jmap",
      "u"
    );
    if (n % 3 === 0) {
      store.setKeywords(id, ["$seen"], [], "jmap", "v");
    }
  }
  // "v" is retired: their rows wait for the GC and are never counted.
  store.forgetSeen("v", clock.now + 1);
  store.setKeywords(ids[0] ?? "", [], ["$draft"], "jmap");
  store.setKeywords(ids[1] ?? "", ["$draft"], [], "jmap");
  expect(verifyInvariants(db)).toEqual([]);
  const counts = () => [
    db.exec("SELECT * FROM thread_counts ORDER BY 1, 2"),
    db.exec(
      `SELECT c.* FROM seen_thread_counts c JOIN seen_viewers v ON v.viewerId = c.viewerId
       WHERE v.retired = 0 ORDER BY 1, 2, 3`
    ),
  ];
  const live = counts();
  expect(live[1]).not.toEqual([]);
  // A store whose marker moved back, with counts that drifted, is backfilled again.
  db.run("UPDATE thread_counts SET emails = emails + 5");
  db.run("UPDATE meta SET value = 22 WHERE key = 'schema_version'");
  expect(migrate(db)).toBe(LATEST_SCHEMA_VERSION);
  expect(counts()).toEqual(live);
  expect(verifyInvariants(db)).toEqual([]);
});

test("v30 moves one Subscriber's Changes to their own log, which /changes still reads, and runs again on a store moved back", () => {
  const db = openNodeDb();
  expect(migrate(db, 29)).toBe(29);
  ownSeenTables(db);
  const store = new AccountStore(db);
  store.initialize("a");
  const id = store
    .deliver(record(), {
      keywords: [],
      mailboxIds: [store.mailboxIdByRole("inbox")],
    })
    .unwrap().emailId;
  const [mark] = db.exec<{ n: number }>(
    "SELECT value AS n FROM meta WHERE key = 'change_counter'"
  );
  const since = Number(mark?.n ?? 0);
  // A v29 store's own Change: a row of `changes` with its Subscriber.
  db.run(
    "INSERT INTO changes (changeId, type, objectId, op, at, subscriber) VALUES (?, 'Email', ?, 'updated', 0, 'u')",
    since + 1,
    id
  );
  db.run(
    "INSERT INTO email_states (subscriber, changeId, floorChange) VALUES ('u', ?, 0)",
    since + 1
  );
  db.run("UPDATE meta SET value = ? WHERE key = 'change_counter'", since + 1);
  expect(migrate(db)).toBe(LATEST_SCHEMA_VERSION);
  expect(
    db.exec("SELECT count(*) AS n FROM changes WHERE subscriber IS NOT NULL")
  ).toEqual([{ n: 0 }]);
  expect(db.exec("SELECT subscriber FROM own_changes")).toEqual([
    { subscriber: "u" },
  ]);
  const position = { changeId: since, epoch: 1, offset: null };
  const epoch = Number(
    db.exec<{ v: number }>("SELECT value AS v FROM meta WHERE key = 'epoch'")[0]
      ?.v
  );
  expect(
    store.changesSince("Email", { ...position, epoch }, 50, "u").unwrap()
      .updated
  ).toEqual([id]);
  expect(
    store.changesSince("Email", { ...position, epoch }, 50, null).unwrap()
      .updated
  ).toEqual([]);
  db.run("UPDATE meta SET value = 29 WHERE key = 'schema_version'");
  expect(migrate(db)).toBe(LATEST_SCHEMA_VERSION);
  expect(db.exec("SELECT count(*) AS n FROM own_changes")).toEqual([{ n: 1 }]);
  expect(verifyInvariants(db)).toEqual([]);
});

test("own Changes keep their own cap: a Subscriber whose oldest go gets a floor, the shared history keeps its length", () => {
  const db = openNodeDb();
  migrate(db);
  const store = new AccountStore(db, { ownChangeMaxRows: 2 });
  store.initialize("a");
  const inbox = store.mailboxIdByRole("inbox");
  const ids = [1, 2, 3].map(
    (n) =>
      store
        .deliver(record({ blobHash: `h${n}`, messageId: [`m${n}@x`] }), {
          keywords: [],
          mailboxIds: [inbox],
        })
        .unwrap().emailId
  );
  const epoch = Number(
    db.exec<{ v: number }>("SELECT value AS v FROM meta WHERE key = 'epoch'")[0]
      ?.v
  );
  const counter = () =>
    Number(
      db.exec<{ v: number }>(
        "SELECT value AS v FROM meta WHERE key = 'change_counter'"
      )[0]?.v
    );
  const before = { changeId: counter(), epoch, offset: null };
  for (const id of ids) {
    store.updateEmail(id, { addKeywords: ["$seen"] }, "jmap", "u").unwrap();
  }
  store.pruneHistory();
  expect(db.exec("SELECT count(*) AS n FROM own_changes")).toEqual([{ n: 2 }]);
  // Their earlier state is refused; the owner's, with no own Change cut, is still answered.
  expect(store.changesSince("Email", before, 50, "u").isErr()).toBe(true);
  expect(store.changesSince("Email", before, 50, null).isOk()).toBe(true);
  expect(verifyInvariants(db)).toEqual([]);
});

test("a paging state inside a change id the own cap cut is refused, never paged past shared rows", () => {
  const db = openNodeDb();
  migrate(db);
  const store = new AccountStore(db, { ownChangeMaxRows: 0 });
  store.initialize("a");
  const inbox = store.mailboxIdByRole("inbox");
  const ids = [1, 2, 3].map(
    (n) =>
      store
        .deliver(record({ blobHash: `h${n}`, messageId: [`m${n}@x`] }), {
          keywords: [],
          mailboxIds: [inbox],
        })
        .unwrap().emailId
  );
  const meta = (key: string) =>
    Number(
      db.exec<{ v: number }>(
        "SELECT value AS v FROM meta WHERE key = ?",
        key
      )[0]?.v
    );
  // One transaction writes a shared Change of one Email and an own Change of each of the others.
  store
    .updateEmails(
      [
        [ids[0] ?? "", { addKeywords: ["$flagged"] }],
        [ids[1] ?? "", { addKeywords: ["$seen"] }],
        [ids[2] ?? "", { addKeywords: ["$seen"] }],
      ],
      "jmap",
      "u",
      ids
    )
    .map((result) => result.unwrap());
  const changeId = meta("change_counter");
  const before = { changeId: changeId - 1, epoch: meta("epoch"), offset: null };
  const first = store.changesSince("Email", before, 1, "u").unwrap();
  expect(first.next).toMatchObject({ changeId, offset: 1 });
  // The own cap cuts that change id's own rows, as a prune at that moment would.
  store.pruneHistory();
  expect(db.exec("SELECT count(*) AS n FROM own_changes")).toEqual([{ n: 0 }]);
  expect(store.changesSince("Email", first.next, 1, "u").isErr()).toBe(true);
});
