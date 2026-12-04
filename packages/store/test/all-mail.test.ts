import type { Db } from "@cubby/sql";
import { openNodeDb } from "@cubby/sql/node";
// Migration v8 drops the All Mail Mailbox (role `all`) a v7 store kept every Email outside Trash and
// Junk in (ADR 0011).
import { expect, test } from "vitest";

import { LATEST_SCHEMA_VERSION, migrate } from "../src/core/migrations";
import { verifyInvariants } from "../src/invariants/invariants";
import { AccountStore } from "../src/store";
import { record } from "./fixtures";
import { position } from "./helpers";
import { ownSeenTables } from "./own-seen-tables";

const T0 = Date.parse("2026-10-01T00:00:00.000Z");

const counter = (db: Db) =>
  Number(
    db.exec<{ value: number }>(
      "SELECT value FROM meta WHERE key = 'change_counter'"
    )[0]?.value
  );

/** Commits one raw change as a v7 store would have: the next change id, its rows and type states. */
const commitRaw = (
  db: Db,
  rows: [type: string, objectId: number, op: string][]
): number => {
  const changeId = counter(db) + 1;
  for (const [type, objectId, op] of rows) {
    db.run(
      "INSERT INTO changes (changeId, type, objectId, op, at) VALUES (?, ?, ?, ?, ?)",
      changeId,
      type,
      String(objectId),
      op,
      T0
    );
    db.run(
      "UPDATE meta SET value = ? WHERE key = ?",
      changeId,
      `state_${type}`
    );
  }
  db.run("UPDATE meta SET value = ? WHERE key = 'change_counter'", changeId);
  return changeId;
};

type Deliver = (
  mailboxIds: string[],
  keywords?: string[],
  overrides?: Parameters<typeof record>[0]
) => string;
type Role = (name: Parameters<AccountStore["mailboxIdByRole"]>[0]) => string;

/** The default v7 Emails; `allOnly` and `allOnlySeen` left Work and stayed in `all` alone. */
const defaultSeed = (deliver: Deliver, role: Role, work: string) => {
  const e = {
    allOnly: deliver([work]),
    allOnlySeen: deliver([work], ["$seen"]),
    inbox: deliver([role("inbox")]),
    inboxAndWork: deliver([role("inbox"), work]),
    junk: deliver([role("junk")]),
    trash: deliver([role("trash")]),
    work: deliver([work]),
  };
  return { allOnly: [e.allOnly, e.allOnlySeen], e };
};

/**
 * Builds a v7 store with the `all` Mailbox: Emails are placed by today's store, then given the `all`
 * Membership v7 placement added (every Email outside Trash and Junk), and the seed's `allOnly`
 * Emails lose their other Memberships, as archiving did in v7. Counters are recounted, as v7 kept them.
 */
const v7Store = <
  E extends Record<string, string> = ReturnType<typeof defaultSeed>["e"],
>(
  seed: (
    deliver: Deliver,
    role: Role,
    work: string
  ) => { allOnly: string[]; e: E } = defaultSeed as never
) => {
  const db = openNodeDb();
  expect(migrate(db, 7)).toBe(7);
  ownSeenTables(db);
  const store = new AccountStore(db, { now: () => T0 });
  store.initialize("a");
  const changeId = counter(db) + 1;
  const [all] = db.exec<{ id: number }>(
    `INSERT INTO mailboxes (name, role, sortOrder, isSubscribed, uidValidity, uidNext, createdChange, updatedChange)
     VALUES ('All Mail', 'all', 7, 1, ?, 1, ?, ?) RETURNING id`,
    changeId,
    changeId,
    changeId
  );
  const allId = all?.id ?? 0;
  commitRaw(db, [["Mailbox", allId, "created"]]);
  const role: Role = (name) => store.mailboxIdByRole(name);
  const work = store.createMailbox("Work").unwrap();
  let n = 0;
  const deliver: Deliver = (mailboxIds, keywords = [], overrides = {}) => {
    n += 1;
    return store
      .deliver(
        record({
          blobHash: `h${n}`,
          messageId: [`m${n}@example.com`],
          ...overrides,
        }),
        { keywords, mailboxIds }
      )
      .unwrap().emailId;
  };
  const { allOnly, e } = seed(deliver, role, work);
  // v7 placement: `all` joined every Email outside Trash and Junk, in Email id order.
  db.run(
    `INSERT INTO memberships (emailId, mailboxId, uid, deleted, addedChange)
     SELECT e.id, ?, row_number() OVER (ORDER BY e.id), 0, e.createdChange FROM emails e
     WHERE NOT EXISTS (SELECT 1 FROM memberships m JOIN mailboxes mb ON mb.id = m.mailboxId
                       WHERE m.emailId = e.id AND mb.role IN ('trash', 'junk'))`,
    allId
  );
  db.run(
    "UPDATE mailboxes SET uidNext = (SELECT count(*) + 1 FROM memberships WHERE mailboxId = ?) WHERE id = ?",
    allId,
    allId
  );
  for (const id of allOnly) {
    db.run(
      "INSERT INTO tombstones (mailboxId, uid, emailId, changeId) SELECT mailboxId, uid, emailId, ? FROM memberships WHERE emailId = ? AND mailboxId <> ?",
      counter(db) + 1,
      Number(id),
      allId
    );
    db.run(
      "DELETE FROM memberships WHERE emailId = ? AND mailboxId <> ?",
      Number(id),
      allId
    );
  }
  if (allOnly.length > 0) {
    commitRaw(
      db,
      allOnly.map((id): [string, number, string] => [
        "Email",
        Number(id),
        "updated",
      ])
    );
  }
  db.run(
    `UPDATE mailboxes SET
       totalEmails = (SELECT count(*) FROM memberships m WHERE m.mailboxId = mailboxes.id),
       unreadEmails = (SELECT count(*) FROM memberships m WHERE m.mailboxId = mailboxes.id
         AND NOT EXISTS (SELECT 1 FROM keywords k WHERE k.emailId = m.emailId AND k.keyword IN ('$seen', '$draft'))),
       totalThreads = (SELECT count(DISTINCT e.threadId) FROM memberships m JOIN emails e ON e.id = m.emailId
         WHERE m.mailboxId = mailboxes.id),
       unreadThreads = (SELECT count(DISTINCT e.threadId) FROM memberships m JOIN emails e ON e.id = m.emailId
         WHERE m.mailboxId = mailboxes.id
         AND NOT EXISTS (SELECT 1 FROM keywords k WHERE k.emailId = m.emailId AND k.keyword IN ('$seen', '$draft')))`
  );
  return { all: String(allId), db, e, role, store, work };
};

const sorted = (ids: readonly string[]) => [...ids].toSorted();

test("v8 maps Emails only in All to Archive, drops every All Membership and destroys All", () => {
  const { all, db, e, role, store, work } = v7Store();
  const old = {
    Email: store.changePosition("Email").unwrap(),
    Mailbox: store.changePosition("Mailbox").unwrap(),
    Thread: store.changePosition("Thread").unwrap(),
  };
  const archiveUidNext = store
    .listMailboxes()
    .find((m) => m.id === role("archive"))?.uidNext;
  const allMembers = db.exec<{ emailId: number; uid: number }>(
    "SELECT emailId, uid FROM memberships WHERE mailboxId = ? ORDER BY emailId",
    Number(all)
  );
  expect(allMembers).toHaveLength(5);

  expect(migrate(db)).toBe(LATEST_SCHEMA_VERSION);
  expect(verifyInvariants(db)).toEqual([]);

  expect(store.listMailboxes().map((m) => m.role)).toEqual([
    "inbox",
    "drafts",
    "sent",
    "trash",
    "junk",
    "archive",
    null,
  ]);
  const placed = (id: string) => sorted(store.getEmail(id)?.mailboxIds ?? []);
  expect(placed(e.inbox)).toEqual([role("inbox")]);
  expect(placed(e.allOnly)).toEqual([role("archive")]);
  expect(placed(e.allOnlySeen)).toEqual([role("archive")]);
  expect(placed(e.trash)).toEqual([role("trash")]);
  expect(placed(e.junk)).toEqual([role("junk")]);
  expect(placed(e.work)).toEqual([work]);
  expect(placed(e.inboxAndWork)).toEqual(sorted([role("inbox"), work]));

  // Archive's new Memberships take fresh uids in Email id order, and its counters are recounted.
  expect(
    db.exec(
      "SELECT emailId, uid FROM memberships WHERE mailboxId = ? ORDER BY uid",
      Number(role("archive"))
    )
  ).toEqual([
    { emailId: Number(e.allOnly), uid: archiveUidNext },
    { emailId: Number(e.allOnlySeen), uid: (archiveUidNext ?? 0) + 1 },
  ]);
  expect(
    store.listMailboxes().find((m) => m.id === role("archive"))
  ).toMatchObject({
    totalEmails: 2,
    uidNext: (archiveUidNext ?? 0) + 2,
    unreadEmails: 1,
  });

  // Every removed All Membership has a Tombstone at the migration's change id.
  const changeId = counter(db);
  expect(
    db.exec(
      "SELECT emailId, uid FROM tombstones WHERE mailboxId = ? AND changeId = ? ORDER BY emailId",
      Number(all),
      changeId
    )
  ).toEqual(allMembers);

  // State strings advance, and /changes from the old states names exactly what moved.
  expect(store.changePosition("Email").unwrap()).toEqual(position(changeId));
  expect(store.changePosition("Mailbox").unwrap()).toEqual(position(changeId));
  expect(store.changePosition("Thread").unwrap()).toEqual(old.Thread);
  expect(store.changesSince("Email", old.Email).unwrap()).toMatchObject({
    created: [],
    destroyed: [],
    next: position(changeId),
  });
  expect(
    sorted(store.changesSince("Email", old.Email).unwrap().updated)
  ).toEqual(
    sorted([e.inbox, e.allOnly, e.allOnlySeen, e.work, e.inboxAndWork])
  );
  expect(store.changesSince("Mailbox", old.Mailbox).unwrap()).toMatchObject({
    created: [],
    destroyed: [all],
    updated: [role("archive")],
  });
  expect(store.getEmail(e.allOnly)?.updatedChange).toBe(changeId);
});

test("v8 is idempotent: a store without All, or migrated again, is left alone", () => {
  const { db } = v7Store();
  migrate(db);
  const at = counter(db);
  const rows = db.exec("SELECT count(*) AS n FROM changes");
  db.run("UPDATE meta SET value = 7 WHERE key = 'schema_version'");
  expect(migrate(db)).toBe(LATEST_SCHEMA_VERSION);
  expect(counter(db)).toBe(at);
  expect(db.exec("SELECT count(*) AS n FROM changes")).toEqual(rows);
  expect(verifyInvariants(db)).toEqual([]);

  const fresh = openNodeDb();
  migrate(fresh);
  new AccountStore(fresh).initialize("a");
  expect(counter(fresh)).toBe(1);
});

test("v8 gives an Account without an Archive one, adopting a top-level Archive folder", () => {
  const adopt = v7Store();
  adopt.db.run("DELETE FROM mailboxes WHERE role = 'archive'");
  const folder = adopt.store.createMailbox("Archive").unwrap();
  const before = adopt.store.changePosition("Mailbox").unwrap();
  migrate(adopt.db);
  expect(verifyInvariants(adopt.db)).toEqual([]);
  expect(adopt.store.mailboxIdByRole("archive")).toBe(folder);
  expect(adopt.store.getEmail(adopt.e.allOnly)?.mailboxIds).toEqual([folder]);
  expect(
    adopt.store.changesSince("Mailbox", before).unwrap().updated
  ).toContain(folder);

  const create = v7Store();
  create.db.run("DELETE FROM mailboxes WHERE role = 'archive'");
  const old = create.store.changePosition("Mailbox").unwrap();
  migrate(create.db);
  expect(verifyInvariants(create.db)).toEqual([]);
  const archive = create.store.mailboxIdByRole("archive");
  expect(create.store.getEmail(create.e.allOnly)?.mailboxIds).toEqual([
    archive,
  ]);
  expect(create.store.changesSince("Mailbox", old).unwrap()).toMatchObject({
    created: [archive],
    destroyed: [create.all],
  });
});

test("v8 maps All out of what a pending send's undo would put back", () => {
  const { all, db, e, role } = v7Store();
  const revert = {
    after: { mailboxIds: [all, role("sent")] },
    before: { mailboxIds: sorted([all, role("drafts")]) },
    emailId: e.inbox,
  };
  const destroyed = {
    destroyed: {
      blobHash: "h1",
      keywords: [],
      mailboxIds: [all],
      receivedAt: "2026-10-01T00:00:00Z",
    },
    emailId: e.allOnly,
  };
  for (const json of [revert, destroyed]) {
    db.run(
      `INSERT INTO submissions (emailId, identityId, threadId, envelopeJson, recipientsJson, sendAt,
         undoStatus, deliveryStatusJson, providerIdsJson, mimeHash, createdChange, updatedChange, revertJson)
       VALUES (?, 1, 1, '{}', '[]', 0, 'pending', '{}', '{}', 'h', 1, 1, ?)`,
      Number(json.emailId),
      JSON.stringify(json)
    );
  }
  migrate(db);
  expect(
    db
      .exec<{ revertJson: string }>(
        "SELECT revertJson FROM submissions ORDER BY id"
      )
      .map((row) => JSON.parse(row.revertJson))
  ).toEqual([
    {
      ...revert,
      after: { mailboxIds: [role("sent")] },
      before: { mailboxIds: [role("drafts")] },
    },
    {
      ...destroyed,
      destroyed: { ...destroyed.destroyed, mailboxIds: [role("archive")] },
    },
  ]);
});

/** A queued restore draft job's payload. */
const restoreDraftJob = (mailboxIds: string[], emailId: string) => ({
  draft: {
    blobHash: "h1",
    keywords: ["$draft"],
    mailboxIds,
    receivedAt: "2026-10-01T00:00:00Z",
  },
  emailId,
  submissionId: "1",
});

test("v8 maps All out of the drafts queued restore draft jobs would store again", () => {
  const { all, db, e, role } = v7Store();
  const jobs = [
    restoreDraftJob([all], e.allOnly),
    restoreDraftJob(sorted([all, role("drafts")]), e.inbox),
  ];
  for (const payload of jobs) {
    db.run(
      "INSERT INTO jobs (kind, dueAt, payloadJson) VALUES ('restore draft', 0, ?)",
      JSON.stringify(payload)
    );
  }
  db.run(
    "INSERT INTO jobs (kind, dueAt, payloadJson) VALUES ('auto-empty', 0, ?)",
    JSON.stringify({ mailboxIds: [all] })
  );
  migrate(db);
  expect(
    db
      .exec<{ payloadJson: string }>("SELECT payloadJson FROM jobs ORDER BY id")
      .map((row) => JSON.parse(row.payloadJson))
  ).toEqual([
    restoreDraftJob([role("archive")], e.allOnly),
    restoreDraftJob([role("drafts")], e.inbox),
    { mailboxIds: [all] },
  ]);
});

test("v8 recounts Archive's Threads when a Thread sibling is already there", () => {
  const { db, e, role, store } = v7Store((deliver, roleOf) => {
    const archived = deliver([roleOf("archive")], [], {
      messageId: ["p@x"],
      subject: "Plans",
    });
    const reply = deliver([roleOf("inbox")], [], {
      inReplyTo: ["p@x"],
      messageId: ["r@x"],
      subject: "Re: Plans",
    });
    const read = deliver([roleOf("inbox")], ["$seen"], {
      inReplyTo: ["p@x"],
      messageId: ["s@x"],
      subject: "Re: Plans",
    });
    return { allOnly: [reply, read], e: { archived, read, reply } };
  });
  // Read in SQL: the store's reads need the latest schema.
  expect(
    db.exec(
      "SELECT DISTINCT threadId FROM emails WHERE id IN (?, ?)",
      Number(e.reply),
      Number(e.archived)
    )
  ).toHaveLength(1);
  migrate(db);
  expect(verifyInvariants(db)).toEqual([]);
  expect(
    store.listMailboxes().find((m) => m.id === role("archive"))
  ).toMatchObject({
    totalEmails: 3,
    totalThreads: 1,
    unreadEmails: 2,
    unreadThreads: 1,
  });
});

test("v8 on an Account with no Emails moves only the Mailbox state", () => {
  const { all, db, store } = v7Store(() => ({ allOnly: [], e: {} }));
  const old = {
    Email: store.changePosition("Email").unwrap(),
    Mailbox: store.changePosition("Mailbox").unwrap(),
  };
  migrate(db);
  expect(verifyInvariants(db)).toEqual([]);
  expect(store.changePosition("Email").unwrap()).toEqual(old.Email);
  expect(store.changesSince("Mailbox", old.Mailbox).unwrap()).toMatchObject({
    created: [],
    destroyed: [all],
    updated: [],
  });
});

test("pruning right after a v8 change over the row cap refuses the states before it", () => {
  const { db, store } = v7Store();
  const old = store.changePosition("Email").unwrap();
  migrate(db);
  const cut = counter(db);
  const v8Rows = db.exec<{ n: number }>(
    "SELECT count(*) AS n FROM changes WHERE changeId = ?",
    cut
  )[0]?.n;
  const capped = new AccountStore(db, {
    historyMaxRows: (v8Rows ?? 0) - 1,
    now: () => T0,
  });
  expect(capped.pruneHistory()).toBe(cut);
  expect(verifyInvariants(db)).toEqual([]);
  expect(capped.changesSince("Email", old)).toMatchObject({
    error: { _tag: "cannotCalculateChanges" },
  });
  expect(capped.changesSince("Email", position(cut)).unwrap()).toMatchObject({
    created: [],
    destroyed: [],
    updated: [],
  });
});
