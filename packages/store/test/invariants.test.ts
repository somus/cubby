// The new invariant checks report corruption that the store itself never writes.
import { describe, expect, test } from "vitest";

import { EVERY_ID, runWhole, windowEnd } from "../src/core/windows";
import {
  INVARIANT_PAGES,
  InvariantTracker,
  verifyInvariants,
} from "../src/invariants/invariants";
import { recountThreadCounts } from "../src/mail/thread-counts";
import { address, record } from "./fixtures";
import { setup } from "./helpers";

type TestDb = Parameters<typeof verifyInvariants>[0];

/** What `INVARIANT_PAGES` report a window of two keys at a time, as a restore's finish runs them. */
const paged = (db: TestDb): string[] =>
  INVARIANT_PAGES.flatMap((step) => {
    if (!step.keys) {
      return step.check(db, EVERY_ID, null);
    }
    const keys = { ...step.keys, size: 2 };
    const out: string[] = [];
    let after = keys.first;
    let upTo = after;
    while (upTo !== keys.last) {
      upTo = windowEnd(db, keys, after);
      out.push(...step.check(db, [after, upTo], null));
      after = upTo;
    }
    return out;
  });

/**
 * Violations as a set to compare: in order, with the full-text counts, which each window reports
 * apart, summed into one.
 */
const asSet = (violations: string[]): string[] => {
  const fts = violations
    .filter((v) => v.startsWith("fts:"))
    .reduce((sum, v) => sum + Number(/\d+/u.exec(v)?.[0]), 0);
  return [
    ...violations.filter((v) => !v.startsWith("fts:")).toSorted(),
    ...(fts > 0 ? [`fts: ${fts}`] : []),
  ];
};

/**
 * A rule's violations. The paged checks find the rule broken exactly when these do, and find the
 * same violations a window of two keys at a time as all at once.
 */
const matching = (db: TestDb, prefix: string) => {
  const found = verifyInvariants(db).filter((v) => v.startsWith(prefix));
  if (prefix !== "sort:") {
    const windows = paged(db);
    expect(windows.some((v) => v.startsWith(prefix))).toBe(found.length > 0);
    expect(asSet(windows)).toEqual(asSet(runWhole(db, INVARIANT_PAGES, null)));
  }
  return found;
};

describe("Mailbox tree invariant", () => {
  test("reports a missing parent, a cycle and nesting deeper than 10", () => {
    const { store, db } = setup();
    const a = Number(store.createMailbox("A").unwrap());
    const b = Number(store.createMailbox("B", String(a)).unwrap());
    expect(matching(db, "tree:")).toEqual([]);
    db.run("UPDATE mailboxes SET parentId = ? WHERE id = ?", b, a);
    expect(matching(db, "tree:").length).toBeGreaterThan(0);
    // The parentId foreign key prevents this through SQL, so switch enforcement off to plant it.
    db.run("PRAGMA foreign_keys = OFF");
    db.run("UPDATE mailboxes SET parentId = 999 WHERE id = ?", a);
    expect(matching(db, "tree:")).toContain(
      `tree: Mailbox ${a} has missing parent 999`
    );

    const fresh = setup();
    let parent: number | null = null;
    for (let depth = 1; depth <= 11; depth += 1) {
      const [row]: { id: number }[] = fresh.db.exec<{ id: number }>(
        "INSERT INTO mailboxes (parentId, name, uidValidity, createdChange, updatedChange) VALUES (?, ?, 1, 1, 1) RETURNING id",
        parent,
        `L${depth}`
      );
      parent = row?.id ?? null;
    }
    expect(matching(fresh.db, "tree:")).toContain(
      `tree: Mailbox ${parent} is in a cycle or deeper than 10`
    );
  });

  test("reports blank, non-NFC and over-long names, and misplaced or renamed role Mailboxes", () => {
    const { store, db, role } = setup();
    const a = store.createMailbox("A").unwrap();
    db.run("UPDATE mailboxes SET name = ? WHERE id = ?", "Café", Number(a));
    expect(matching(db, "tree:")).toHaveLength(1);
    db.run(
      "UPDATE mailboxes SET name = ? WHERE id = ?",
      "x".repeat(201),
      Number(a)
    );
    expect(matching(db, "tree:")).toHaveLength(1);
    db.run("UPDATE mailboxes SET name = 'A' WHERE id = ?", Number(a));
    db.run(
      "UPDATE mailboxes SET name = 'Mail' WHERE id = ?",
      Number(role("inbox"))
    );
    db.run(
      "UPDATE mailboxes SET parentId = ? WHERE id = ?",
      Number(a),
      Number(role("trash"))
    );
    expect(matching(db, "tree:")).toEqual([
      "tree: role Mailbox inbox is not top-level Inbox",
      "tree: role Mailbox trash is not top-level Trash",
    ]);
  });

  test("reports duplicate sibling names when the unique index is missing", () => {
    const { store, db } = setup();
    store.createMailbox("Same").unwrap();
    db.run("DROP INDEX mailboxes_sibling_name");
    db.run(
      "INSERT INTO mailboxes (name, uidValidity, createdChange, updatedChange) VALUES ('Same', 1, 1, 1)"
    );
    expect(matching(db, "tree:")).toEqual([
      'tree: sibling name "Same" is not unique',
    ]);
  });
});

describe("sort key invariant", () => {
  test("reports stored keys that differ from the computed ones", () => {
    const { db, deliver } = setup();
    const id = deliver({ subject: "Hello" });
    expect(matching(db, "sort:")).toEqual([]);
    db.run(
      "UPDATE emails SET subjectSortKey = 'Hello' WHERE id = ?",
      Number(id)
    );
    expect(matching(db, "sort:")).toEqual([
      `sort: Email ${id} has stale sort or threading keys`,
    ]);
  });
});

describe("Identity id invariant", () => {
  test("the tracker reports an Identity id that is reused", () => {
    const { store, db } = setup();
    const tracker = new InvariantTracker(db);
    store.createIdentity({ email: "a@example.org" }).unwrap();
    expect(tracker.check()).toEqual([]);
    const b = store.createIdentity({ email: "b@example.org" }).unwrap();
    expect(tracker.check()).toEqual([]);
    store.destroyIdentity(b).unwrap();
    expect(tracker.check()).toEqual([]);
    // Recreate the destroyed id directly, bypassing AUTOINCREMENT.
    db.run(
      "INSERT INTO identities (id, email, createdChange, updatedChange) VALUES (?, 'c@example.org', 1, 1)",
      Number(b)
    );
    expect(tracker.check().filter((v) => v.startsWith("identity:"))).toEqual([
      `identity: id ${b} was reused or went back`,
    ]);
  });
});

describe("EmailDelivery state invariant", () => {
  test("reports state_EmailDelivery above state_Email", () => {
    const { store, db, role } = setup();
    expect(
      store
        .deliver(record({ blobHash: "delivery-invariant" }), {
          inbound: true,
          keywords: [],
          mailboxIds: [role("inbox")],
        })
        .isOk()
    ).toBe(true);
    expect(matching(db, "3:")).toEqual([]);
    const email = store.changePosition("Email").unwrap().changeId;
    db.run(
      "INSERT OR REPLACE INTO meta (key, value) VALUES ('state_EmailDelivery', ?)",
      email + 1
    );
    expect(matching(db, "3:")).toEqual([
      `3: state_EmailDelivery ${email + 1} is above state_Email ${email}`,
    ]);
  });
});

describe("Tombstone floor invariant", () => {
  test("reports a Tombstone below the floor, a floor that goes back, and a Tombstone gone above it", () => {
    const { store, db, deliver, role, sound, counter } = setup();
    const id = deliver();
    store.setMailboxes(id, [role("archive")], "jmap");
    sound();
    const at = counter();
    const tracker = new InvariantTracker(db);
    const floor = (value: number) =>
      db.run("UPDATE meta SET value = ? WHERE key = 'tombstone_floor'", value);

    floor(at + 1);
    expect(tracker.check()).toEqual([
      `4: Tombstone ${role("inbox")}/1 has change id ${at}`,
    ]);
    // A floor that goes back takes the empty Mailboxes' HIGHESTMODSEQ with it (invariant 3).
    const fours = () => tracker.check().filter((v) => v.startsWith("4:"));
    floor(1);
    expect(fours()).toEqual([
      `4: tombstone_floor went back from ${at + 1} to 1`,
    ]);
    db.run("DELETE FROM tombstones");
    expect(fours()).toEqual([
      `4: Tombstone ${role("inbox")}:1 at change ${at} went, above the floor 1`,
    ]);
    floor(at + 2);
    expect(matching(db, "4:")).toEqual([
      `4: tombstone_floor ${at + 2} is above the counter ${at}`,
    ]);
  });
});

const threadIdOf = (
  db: Parameters<typeof verifyInvariants>[0],
  emailId: string
): number =>
  db.exec<{ threadId: number }>(
    "SELECT threadId FROM emails WHERE id = ?",
    Number(emailId)
  )[0]?.threadId ?? 0;

/** A User "u" with viewer id 1 and their own `$seen` of `emailId`, planted as the store would. */
const plant = (
  db: Parameters<typeof verifyInvariants>[0],
  emailId: string,
  seen: number,
  changeId: number
) => {
  db.run(
    "INSERT OR IGNORE INTO seen_viewers (viewerId, userId) VALUES (1, 'u')"
  );
  db.run(
    "INSERT INTO user_seen (emailId, viewerId, seen, changeId) VALUES (?, 1, ?, ?)",
    Number(emailId),
    seen,
    changeId
  );
};

describe("own $seen invariants", () => {
  test("reports counters that miss a viewer's own $seen, and dangling rows and counts", () => {
    const { db, deliver, role, counter } = setup();
    const id = deliver();
    expect(verifyInvariants(db)).toEqual([]);
    const pair = `${threadIdOf(db, id)}/${role("inbox")}`;
    // Read for "u" alone; their counters still show it unread.
    plant(db, id, 1, counter());
    expect(matching(db, "5:")).toEqual([
      `5: Mailbox ${role("inbox")} unread counters 1/1 for viewer 1 but recount 0/0`,
      `5: viewer thread counts lack recount ${pair}/1:-1`,
    ]);
    db.run(
      "INSERT INTO seen_counts (viewerId, mailboxId, unreadEmails, unreadThreads) VALUES (1, ?, -1, -1)",
      Number(role("inbox"))
    );
    db.run(
      "INSERT INTO seen_thread_counts (threadId, mailboxId, viewerId, adjustment) VALUES (?, ?, 1, -1)",
      threadIdOf(db, id),
      Number(role("inbox"))
    );
    expect(matching(db, "5:")).toEqual([]);
    db.run(
      "INSERT INTO user_seen (emailId, viewerId, seen, changeId) VALUES (999, 1, 1, 1), (?, 7, 1, 1)",
      Number(id)
    );
    db.run(
      "INSERT INTO seen_counts (viewerId, mailboxId) VALUES (1, 999), (7, ?)",
      Number(role("inbox"))
    );
    db.run("DROP INDEX seen_viewers_current");
    db.run("INSERT INTO seen_viewers (userId) VALUES ('u')");
    expect(matching(db, "6:")).toEqual([
      `6: own $seen ${id}/7 is dangling`,
      "6: own $seen 999/1 is dangling",
      "6: seen counts 1/999 are dangling",
      `6: seen counts 7/${role("inbox")} are dangling`,
      '6: User "u" has more than one current viewer id',
    ]);
  });

  test("reports pair counts that drift from a recount, and a retired viewer id's that dangle", () => {
    const { db, deliver, role, store } = setup();
    const id = deliver();
    const inbox = Number(role("inbox"));
    const thread = threadIdOf(db, id);
    store.setKeywords(id, ["$seen"], [], "jmap", "u");
    expect(verifyInvariants(db)).toEqual([]);
    db.run("UPDATE thread_counts SET unread = 0");
    db.run("UPDATE seen_thread_counts SET adjustment = -2");
    db.run(
      "INSERT INTO thread_counts (threadId, mailboxId, emails, unread) VALUES (999, ?, 1, 1)",
      inbox
    );
    db.run(
      "INSERT INTO seen_thread_counts (threadId, mailboxId, viewerId, adjustment) VALUES (?, ?, 7, 1)",
      thread,
      inbox
    );
    expect(matching(db, "5: thread")).toEqual([
      `5: thread counts ${thread}/${inbox}:1/0 but recount differs`,
      `5: thread counts 999/${inbox}:1/1 but recount differs`,
      `5: thread counts lack recount ${thread}/${inbox}:1/1`,
    ]);
    expect(matching(db, "5: viewer thread")).toEqual([
      `5: viewer thread counts ${thread}/${inbox}/1:-2 but recount differs`,
      `5: viewer thread counts lack recount ${thread}/${inbox}/1:-1`,
    ]);
    expect(matching(db, "6: viewer thread")).toEqual([
      "6: viewer thread counts of viewer 7 are dangling",
    ]);
  });

  test("reports own changes and states outside the counter, a missing highestChange and a floor above its state", () => {
    const { db, deliver, role, counter } = setup();
    const id = deliver();
    const at = counter();
    plant(db, id, 1, at + 5);
    db.run(
      "INSERT INTO seen_counts (viewerId, mailboxId, unreadEmails, unreadThreads) VALUES (1, ?, -1, -1)",
      Number(role("inbox"))
    );
    db.run(
      "INSERT INTO own_changes (changeId, type, objectId, op, at, subscriber) VALUES (?, 'Email', ?, 'updated', 0, 'u')",
      at,
      id
    );
    db.run(
      "INSERT INTO email_states (subscriber, changeId, floorChange) VALUES ('u', ?, ?)",
      at - 1,
      at
    );
    expect(matching(db, "3:")).toEqual([
      `3: Email state ${at - 1} of "u" is below its Changes (max ${at})`,
      `3: Email floor ${at} of "u" is above its state ${at - 1}`,
      `3: own $seen of Email ${id} for viewer 1 has change id ${at + 5} or a value outside 0 and 1`,
      `3: highestChange 0 of viewer 1 in Mailbox ${role("inbox")} is below Email ${id}'s own change ${at + 5}`,
    ]);
  });

  test("reports an own Change before oldest_change and an own floor past the counter", () => {
    const { db, counter } = setup();
    const at = counter();
    db.run("UPDATE meta SET value = ? WHERE key = 'oldest_change'", at);
    db.run(
      "INSERT INTO own_changes (changeId, type, objectId, op, at, subscriber) VALUES (?, 'Email', '1', 'updated', 0, 'u')",
      at - 1
    );
    db.run(
      "INSERT INTO own_change_floors (subscriber, type, floor) VALUES ('u', 'Email', ?)",
      at + 1
    );
    expect(matching(db, "3: own")).toEqual([
      `3: own Changes start at ${at - 1}, before oldest ${at}`,
      `3: own Email floor ${at + 1} of "u" is past the counter ${at}`,
    ]);
  });

  test("the tracker reports a MODSEQ, a highestChange or an own Email state that goes back", () => {
    const { db, deliver, role, counter } = setup();
    const id = deliver();
    const at = counter();
    plant(db, id, 1, at);
    db.run(
      "INSERT INTO seen_counts (viewerId, mailboxId, highestChange) VALUES (1, ?, ?)",
      Number(role("inbox")),
      at
    );
    db.run(
      "INSERT INTO email_states (subscriber, changeId, floorChange) VALUES ('u', ?, 0)",
      at
    );
    const tracker = new InvariantTracker(db);
    db.run("UPDATE user_seen SET changeId = 0");
    db.run("UPDATE emails SET updatedChange = 0");
    db.run("UPDATE seen_counts SET highestChange = 0");
    db.run("UPDATE email_states SET changeId = 0");
    expect(tracker.check().filter((v) => /went/u.test(v))).toEqual([
      `3: MODSEQ of u:${id} went back from ${at} to 0`,
      `3: HIGHESTMODSEQ of :${role("inbox")} went back from ${at} to 0`,
      `3: HIGHESTMODSEQ of u:${role("inbox")} went back from ${at} to 0`,
      `3: highestChange of 1:${role("inbox")} went back from ${at} to 0`,
      '3: Email state of "u" went back or went',
    ]);
  });
});

describe("first Thread invariant", () => {
  test("reports an Email whose first Thread changes or was never issued", () => {
    const { db, deliver } = setup();
    const id = Number(deliver());
    const tracker = new InvariantTracker(db);
    const [{ threadId } = { threadId: 0 }] = db.exec<{ threadId: number }>(
      "SELECT threadId FROM emails WHERE id = ?",
      id
    );
    const first = (value: number) =>
      db.run("UPDATE emails SET firstThreadId = ? WHERE id = ?", value, id);

    first(threadId);
    expect(tracker.check()).toEqual([]);
    first(threadId + 1);
    expect(tracker.check()).toEqual([
      `9: Email ${id} has first Thread ${threadId + 1}, never issued`,
      `9: Email ${id} first Thread changed from ${threadId} to ${threadId + 1}`,
    ]);
  });

  test("a Thread a Restore re-created can win a later merge, putting an Email back in its first Thread", () => {
    const { store, deliver, db } = setup();
    const threadOf = (id: string) => Number(store.getEmail(id)?.threadId);
    for (const n of [1, 2, 3]) {
      deliver({
        inReplyTo: n === 1 ? [] : [`x${n - 1}@x`],
        messageId: [`x${n}@x`],
        subject: "Topic",
      });
    }
    const y1 = deliver({
      from: [address("b@y")],
      messageId: ["y1@x"],
      subject: "Topic",
      to: [address("c@y")],
    });
    const y2 = deliver({
      inReplyTo: ["y1@x"],
      messageId: ["y2@x"],
      subject: "Re: Topic",
    });
    const t2 = threadOf(y1);
    // The three x Emails outnumber y1 and y2, so their Thread absorbs T2.
    deliver({ references: ["x3@x", "y2@x"], subject: "Re: Topic" });
    expect(store.getEmail(y2)?.firstThreadId).toBe(String(t2));

    // A dump that read y1 before that merge and y2 after it: the Restore's repair re-creates T2
    // for y1, points y1's Message-ID at it and recounts the Inbox's Threads.
    db.run(
      "UPDATE emails SET threadId = ?, firstThreadId = NULL WHERE id = ?",
      t2,
      Number(y1)
    );
    db.run("INSERT INTO threads (id, createdChange) VALUES (?, 1)", t2);
    db.run("UPDATE thread_refs SET threadId = ? WHERE messageId = 'y1@x'", t2);
    db.run(
      "UPDATE mailboxes SET totalThreads = totalThreads + 1, unreadThreads = unreadThreads + 1 WHERE role = 'inbox'"
    );
    recountThreadCounts(db);
    // Replies to y1 grow T2 past the other Thread, so T2 survives the next merge.
    for (const n of [1, 2, 3, 4, 5, 6]) {
      deliver({
        inReplyTo: ["y1@x"],
        messageId: [`r${n}@x`],
        subject: "Re: Topic",
      });
    }
    deliver({ references: ["x3@x", "r6@x"], subject: "Re: Topic" });
    expect(threadOf(y2)).toBe(t2);
    expect(store.getEmail(y2)?.firstThreadId).toBe(String(t2));
    expect(matching(db, "9:")).toEqual([]);
  });
});

/** A hidden owner Email of `x@corp` and a sharee's create of the same Message-ID and bytes. */
const shared = () => {
  const s = setup();
  const inbox = s.role("inbox");
  const hidden = s.store.createMailbox("Hidden").unwrap();
  s.sound();
  s.deliver({ blobHash: "x", messageId: ["x@corp"], size: 70 }, [hidden]);
  const copy = s.store
    .deliver(record({ blobHash: "x", messageId: ["x@corp"], size: 70 }), {
      keywords: [],
      mailboxIds: [inbox],
      sharee: { readable: [Number(inbox)], userId: "user-s" },
    })
    .unwrap();
  s.sound();
  return { ...s, copy };
};

describe("sharee-created Emails (ADR 0057 slice 5)", () => {
  test("reports a hidden Email's Message-ID taken over by a sharee's create", () => {
    const { copy, db } = shared();
    // What the create wrote before slice 5's fix: its own Message-ID's row repointed.
    db.run(
      "UPDATE thread_refs SET threadId = ? WHERE messageId = 'x@corp'",
      Number(copy.threadId)
    );
    expect(matching(db, "9:")).toEqual([
      expect.stringContaining("<x@corp> is in Thread"),
    ]);
  });

  test("reports usage without a shadow blob's charge", () => {
    const { db } = shared();
    db.run("UPDATE share_blobs SET charge = 0");
    expect(matching(db, "7:")).toEqual([expect.stringContaining("used_bytes")]);
  });

  test("reports a shadow blob's refcount off its sharee Emails, live and held, and one missing", () => {
    const { copy, db, sound, store } = shared();
    store.writeSettings({ ...store.settings(), hold: true });
    store.destroyEmail(copy.emailId).unwrap();
    sound();
    // The held sharee Email still counts.
    db.run("UPDATE share_blobs SET refcount = 0, deleteAfter = 1");
    expect(matching(db, "7:")).toEqual([
      expect.stringContaining(
        "7: shadow blob x refcount 0, 1 sharee references"
      ),
    ]);
    db.run("DELETE FROM share_blobs");
    expect(matching(db, "7:")).toEqual([
      expect.stringContaining("used_bytes"),
      "7: held sharee Emails of x have no shadow blob",
    ]);
  });

  test("reports a live sharee Email without its shadow blob, in its window of Emails", () => {
    const { copy, db } = shared();
    db.run("DELETE FROM share_blobs");
    expect(matching(db, "7:")).toEqual([
      `7: sharee Email ${copy.emailId} has no shadow blob`,
      expect.stringContaining("used_bytes"),
    ]);
    const emailBlobs = INVARIANT_PAGES.find(
      (page) => page.name === "emailBlobShadows"
    );
    const id = Number(copy.emailId);
    expect(emailBlobs?.check(db, [id - 1, id], null)).toEqual([
      `7: sharee Email ${copy.emailId} has no shadow blob`,
    ]);
    expect(emailBlobs?.check(db, [id, id + 1], null)).toEqual([]);
  });
});
