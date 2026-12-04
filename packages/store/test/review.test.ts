import { openNodeDb } from "@cubby/sql/node";
// Regression tests for the store review: idle-type states, sliced Mailbox destroy, the `all` rule,
// paging-state validation and argument hardening.
import { describe, expect, test } from "vitest";

import { InvariantTracker } from "../src/invariants/invariants";
import { destroyBudget } from "../src/mail/destroy-budget";
import { record } from "./fixtures";
import { DAY, position, setup } from "./helpers";

describe("idle change types", () => {
  test("the current state of an untouched type stays valid after pruning passes it", () => {
    const { store, deliver, clock, meta, sound } = setup();
    deliver();
    deliver();
    clock.now += 31 * DAY;
    deliver();
    store.pruneHistory();
    sound();
    expect(meta("oldest_change")).toBeGreaterThan(2);
    for (const type of ["Identity", "Mailbox"]) {
      const state = store.changePosition(type).unwrap();
      expect(store.changesSince(type, state).unwrap()).toEqual({
        created: [],
        destroyed: [],
        hasMore: false,
        next: state,
        updated: [],
      });
    }
  });
});

describe("destroyMailbox", () => {
  test("a Mailbox of 1,200 Emails goes at once; its job removes the rest in slices of 250", () => {
    const { store, role, db } = setup();
    const label = store.createMailbox("Bulk").unwrap();
    for (let i = 0; i < 1200; i += 1) {
      const mailboxIds = i % 2 === 0 ? [label] : [label, role("inbox")];
      store
        .deliver(record({ blobHash: `bulk-${i}`, subject: `s${i}` }), {
          keywords: [],
          mailboxIds,
        })
        .unwrap();
    }
    const tracker = new InvariantTracker(db);
    expect(tracker.check()).toEqual([]);
    const left = () =>
      db.exec<{ n: number }>(
        "SELECT count(*) AS n FROM memberships WHERE mailboxId = ?",
        Number(label)
      )[0]?.n;
    const before = store.changePosition("Email").unwrap();
    expect(store.destroyMailbox(label, true).isOk()).toBe(true);
    expect(tracker.check()).toEqual([]);
    expect(store.listMailboxes().some((m) => m.id === label)).toBe(false);
    expect(left()).toBe(950);
    // Each slice is a Change of its own Emails, so a client follows the removal through /changes.
    const first = store.changesSince("Email", before).unwrap();
    expect(first.updated.length + first.destroyed.length).toBe(250);
    const [job] = db.exec<{ payloadJson: string }>(
      "SELECT payloadJson FROM jobs WHERE kind = 'mailbox destroy'"
    );
    expect(JSON.parse(job?.payloadJson ?? "{}")).toEqual({
      mailboxId: Number(label),
    });
    const sizes: number[] = [];
    while (store.removeDestroyedMailbox(Number(label), destroyBudget())) {
      expect(tracker.check()).toEqual([]);
      sizes.push(left() ?? 0);
    }
    expect(sizes).toEqual([700, 450, 200]);
    expect(left()).toBe(0);
    expect(store.listEmailIds()).toHaveLength(600);
    expect(
      store.listMailboxes().find((m) => m.role === "inbox")?.totalEmails
    ).toBe(600);
  });

  test("a Mailbox of one slice is destroyed with its Emails at once and queues no job", () => {
    const { store, deliver, sound, db } = setup();
    const label = store.createMailbox("Small").unwrap();
    sound();
    for (let i = 0; i < 250; i += 1) {
      deliver({}, [label]);
    }
    expect(store.destroyMailbox(label, true).isOk()).toBe(true);
    sound();
    expect(store.listEmailIds()).toHaveLength(0);
    expect(
      db.exec("SELECT 1 FROM jobs WHERE kind = 'mailbox destroy'")
    ).toEqual([]);
  });

  test("a User's own $seen on an Email the job has yet to reach counts in no destroyed Mailbox", () => {
    const { store, role, deliver, sound, db } = setup();
    const label = store.createMailbox("Bulk").unwrap();
    sound();
    const ids: string[] = [];
    for (let i = 0; i < 300; i += 1) {
      ids.push(deliver({}, [label, role("inbox")]));
    }
    store.destroyMailbox(label, true).unwrap();
    sound();
    store
      .setKeywords(ids.at(-1) as string, ["$seen"], [], "jmap", "a")
      .unwrap();
    sound();
    expect(
      db.exec("SELECT 1 FROM seen_counts WHERE mailboxId = ?", Number(label))
    ).toEqual([]);
    expect(store.removeDestroyedMailbox(Number(label), destroyBudget())).toBe(
      false
    );
    sound();
  });

  test("an Email the job has yet to reach leaves the destroyed Mailbox when it is moved", () => {
    const { store, role, db, deliver, sound } = setup();
    const label = store.createMailbox("Bulk").unwrap();
    sound();
    const ids: string[] = [];
    for (let i = 0; i < 501; i += 1) {
      ids.push(deliver({}, [label, role("inbox")]));
    }
    store.destroyMailbox(label, true).unwrap();
    sound();
    const pending = ids.at(-1) as string;
    // Email/get still names the destroyed Mailbox until the job reaches the Email.
    expect(store.getEmail(pending)?.mailboxIds.toSorted()).toEqual(
      [label, role("inbox")].toSorted()
    );
    // A full set read back from Email/get, moved to the Archive: the destroyed Mailbox is left.
    const moved = store.updateEmail(
      pending,
      { mailboxIds: [label, role("archive")] },
      "jmap"
    );
    expect(moved.isOk()).toBe(true);
    sound();
    expect(store.getEmail(pending)?.mailboxIds).toEqual([role("archive")]);
    // One destroyed before the job reaches it leaves a Tombstone in the destroyed Mailbox too.
    store.destroyEmail(ids.at(-2) as string);
    sound();
    expect(store.removeDestroyedMailbox(Number(label), destroyBudget())).toBe(
      false
    );
    sound();
    expect(
      db.exec("SELECT 1 FROM memberships WHERE mailboxId = ?", Number(label))
    ).toEqual([]);
  });

  test("with onDestroyRemoveEmails, an Email in no other Mailbox is destroyed; others just leave", () => {
    const { store, role, deliver, sound, db } = setup();
    const label = store.createMailbox("Work").unwrap();
    sound();
    const onlyLabel = deliver({}, [label]);
    const alsoInbox = deliver({}, [label, role("inbox")]);
    expect(store.destroyMailbox(label, true).isOk()).toBe(true);
    sound();
    expect(store.getEmail(onlyLabel)).toBeNull();
    expect(store.getEmail(alsoInbox)?.mailboxIds).toEqual([role("inbox")]);
    expect(
      db.exec(
        "SELECT emailId FROM tombstones WHERE emailId = ?",
        Number(onlyLabel)
      )
    ).toHaveLength(1);
  });

  test("without onDestroyRemoveEmails, a non-empty Mailbox is refused and nothing changes", () => {
    const { store, role, deliver, counter, sound } = setup();
    const label = store.createMailbox("Work").unwrap();
    sound();
    const id = deliver({}, [label, role("inbox")]);
    const at = counter();
    expect(store.destroyMailbox(label, false)).toMatchObject({
      error: { _tag: "mailboxHasEmail" },
    });
    expect(counter()).toBe(at);
    expect(store.getEmail(id)?.mailboxIds).toContain(label);
    sound();
  });
});

describe("changesSince arguments", () => {
  test("a paging state claiming more rows than its change id has is refused", () => {
    const { store } = setup();
    // initialize wrote six Mailbox rows in change 1.
    expect(store.changesSince("Mailbox", position(1, 6)).isOk()).toBe(true);
    expect(store.changesSince("Mailbox", position(1, 7))).toMatchObject({
      error: { _tag: "cannotCalculateChanges" },
    });
  });

  test("maxChanges must be a positive integer", () => {
    const { store } = setup();
    for (const maxChanges of [
      0,
      -1,
      1.5,
      Number.NaN,
      Number.POSITIVE_INFINITY,
    ]) {
      expect(
        store.changesSince("Email", position(0), maxChanges)
      ).toMatchObject({
        error: { _tag: "invalidArguments" },
      });
    }
    expect(store.changesSince("Email", position(0), 10_000).isOk()).toBe(true);
  });

  test("an unknown type is an error Result, not a throw", () => {
    const { store } = setup();
    expect(store.changePosition("Nope")).toMatchObject({
      error: { _tag: "invalidArguments" },
    });
    expect(store.changesSince("Nope", position(0))).toMatchObject({
      error: { _tag: "invalidArguments" },
    });
  });
});

describe("Db transactions", () => {
  test("a callback that returns a thenable is refused and rolled back", () => {
    const db = openNodeDb();
    db.run("CREATE TABLE t (v INTEGER)");
    expect(() =>
      db.transaction(() => {
        db.run("INSERT INTO t VALUES (1)");
        return Promise.resolve();
      })
    ).toThrow(/thenable/u);
    expect(db.exec("SELECT v FROM t")).toEqual([]);
  });
});
