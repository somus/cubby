import { openNodeDb } from "@cubby/sql/node";
// Per-User `isSubscribed` (RFC 8621 §2; ADR 0015,
// docs/adr/0015-per-user-mailbox-state-and-buffered-limits.md).
import { describe, expect, test } from "vitest";

import { EVERY_USER } from "../src/core/change-tracking";
import type { StateView } from "../src/core/change-tracking";
import { LATEST_SCHEMA_VERSION, migrate } from "../src/core/migrations";
import { verifyInvariants } from "../src/invariants/invariants";
import { AccountStore } from "../src/store";
import { DAY, position, setup } from "./helpers";

const subscribed = (
  store: AccountStore,
  subscriber: string | null,
  sharedAccount = false
) =>
  Object.fromEntries(
    store
      .listMailboxes(subscriber, sharedAccount)
      .map((m) => [m.name, m.isSubscribed])
  );

const state = (store: AccountStore, s: StateView = EVERY_USER) =>
  store.changePosition("Mailbox", s).unwrap();

describe("per-User subscriptions", () => {
  test("the owner reads the Mailbox row, true by default; another User reads false until they set it", () => {
    const { store, sound } = setup();
    store.createMailbox("Work").unwrap();
    sound();
    expect(Object.values(subscribed(store, null)).every(Boolean)).toBe(true);
    expect(Object.values(subscribed(store, "user-b")).some(Boolean)).toBe(
      false
    );
  });

  test("on a Shared Account a Grant holder reads true until they unsubscribe", () => {
    const { store, sound, db } = setup();
    const work = store.createMailbox("Work").unwrap();
    sound();
    expect(
      Object.values(subscribed(store, "user-b", true)).every(Boolean)
    ).toBe(true);
    expect(db.exec("SELECT * FROM mailbox_subscriptions")).toEqual([]);
    // Subscribing to that default writes nothing; an unsubscribe writes their row.
    const before = state(store, "user-b");
    store
      .updateMailbox(
        work,
        { isSubscribed: true },
        "user-b",
        null,
        undefined,
        true
      )
      .unwrap();
    expect(state(store, "user-b")).toEqual(before);
    store
      .updateMailbox(
        work,
        { isSubscribed: false },
        "user-b",
        null,
        undefined,
        true
      )
      .unwrap();
    sound();
    // A Mailbox made later, by anyone, is subscribed for them; their explicit unsubscribe stays.
    store.createMailbox("Later").unwrap();
    sound();
    store.createMailbox("Theirs", null, {}, "user-c").unwrap();
    sound();
    expect(subscribed(store, "user-b", true)).toMatchObject({
      Inbox: true,
      Later: true,
      Theirs: true,
      Work: false,
    });
  });

  test("on a Shared Account a sharee without a row is unsubscribed, where a Grant holder is subscribed", () => {
    const { store, sound, clock, db } = setup();
    const work = store.createMailbox("Work").unwrap();
    sound();
    store
      .setMailboxShares(work, [{ letters: "lr", principalId: "p-s" }], {
        actor: {
          credential: null,
          principalId: "account-1",
          role: "admin",
          userId: "user-owner",
        },
        targets: new Map([["p-s", { userId: "user-s" }]]),
      })
      .unwrap();
    sound();
    // The share subscribes them (ADR 0031); with that row forgotten they are at the default.
    clock.now += 10;
    expect(store.forgetSubscriber("user-s", clock.now)).toBe(1);
    sound();
    const access = store.shareAccess("p-s", "user-s");
    const shared = () =>
      store.shareeMailboxes(access).find((m) => m.id === work)?.isSubscribed;
    expect(shared()).toBe(false);
    expect(subscribed(store, "user-s", true).Work).toBe(true);
    // An unsubscribe from that default writes nothing; a subscribe writes their row.
    const before = state(store, "user-s");
    store
      .updateMailbox(
        work,
        { isSubscribed: false },
        "user-s",
        "p-s",
        undefined,
        true
      )
      .unwrap();
    expect(state(store, "user-s")).toEqual(before);
    store
      .updateMailbox(
        work,
        { isSubscribed: true },
        "user-s",
        "p-s",
        undefined,
        true
      )
      .unwrap();
    sound();
    expect(shared()).toBe(true);
    expect(
      db.exec("SELECT userId, isSubscribed FROM mailbox_subscriptions")
    ).toEqual([{ isSubscribed: 1, userId: "user-s" }]);
  });

  test("two Users' values are independent, and each change is one Mailbox updated Change", () => {
    const { store, sound, counter, db, role } = setup();
    const inbox = role("inbox");
    const changes = () =>
      db.exec(
        "SELECT type, objectId, op FROM (SELECT changeId, type, objectId, op, subscriber FROM changes UNION ALL SELECT changeId, type, objectId, op, subscriber FROM own_changes) WHERE changeId = ?",
        counter()
      );
    store.updateMailbox(inbox, { isSubscribed: true }, "user-a").unwrap();
    sound();
    expect(changes()).toEqual([
      { objectId: inbox, op: "updated", type: "Mailbox" },
    ]);
    store.updateMailbox(inbox, { isSubscribed: false }, null).unwrap();
    sound();
    expect(subscribed(store, "user-a").Inbox).toBe(true);
    expect(subscribed(store, "user-b").Inbox).toBe(false);
    expect(subscribed(store, null).Inbox).toBe(false);
    // Setting the value a User already has, explicitly or by default, writes nothing.
    const before = counter();
    store.updateMailbox(inbox, { isSubscribed: true }, "user-a").unwrap();
    store.updateMailbox(inbox, { isSubscribed: false }, "user-b").unwrap();
    expect(counter()).toBe(before);
    expect(
      db.exec(
        "SELECT count(*) AS n FROM mailbox_subscriptions WHERE userId = 'user-b'"
      )
    ).toEqual([{ n: 0 }]);
  });

  test("a subscription update leaves the owner's column alone, and a combined patch writes both", () => {
    const { store, sound } = setup();
    const id = store.createMailbox("Work").unwrap();
    sound();
    store
      .updateMailbox(id, { isSubscribed: false, name: "Play" }, "user-b")
      .unwrap();
    sound();
    expect(store.listMailboxes(null).find((m) => m.id === id)).toMatchObject({
      isSubscribed: true,
      name: "Play",
    });
    store.updateMailbox(id, { isSubscribed: true }, "user-b").unwrap();
    expect(subscribed(store, "user-b").Play).toBe(true);
  });

  test("a Mailbox another User creates is theirs subscribed (or as asked) and the owner's at the default", () => {
    const { store, sound } = setup();
    store.createMailbox("Mine", null, {}, "user-b").unwrap();
    sound();
    store
      .createMailbox("Muted", null, { isSubscribed: false }, "user-b")
      .unwrap();
    sound();
    expect(subscribed(store, "user-b")).toMatchObject({
      Mine: true,
      Muted: false,
    });
    expect(subscribed(store, null)).toMatchObject({ Mine: true, Muted: true });
    expect(subscribed(store, "user-c")).toMatchObject({
      Mine: false,
      Muted: false,
    });
  });

  test("destroying a Mailbox deletes its subscriptions", () => {
    const { store, sound, db } = setup();
    const id = store.createMailbox("Gone", null, {}, "user-b").unwrap();
    sound();
    store.destroyMailbox(id, false).unwrap();
    sound();
    expect(db.exec("SELECT * FROM mailbox_subscriptions")).toEqual([]);
  });

  test("forgetSubscriber deletes a User's rows older than its time, with a Change only they see", () => {
    const { store, sound, counter, clock, role } = setup();
    const inbox = role("inbox");
    const work = store.createMailbox("Work", null, {}, "user-b").unwrap();
    sound();
    store.updateMailbox(inbox, { isSubscribed: true }, "user-c").unwrap();
    sound();
    const revokedAt = clock.now + 1;
    clock.now += 10;
    // Written after the revoke (a late write, or one under a newer Grant): kept by that forget.
    store.updateMailbox(inbox, { isSubscribed: true }, "user-b").unwrap();
    sound();
    const users: StateView[] = [null, "user-b", "user-c", EVERY_USER];
    const before = users.map((s) => state(store, s));
    const bState = state(store, "user-b");
    expect(store.forgetSubscriber("user-b", revokedAt)).toBe(1);
    sound();
    const [owner, b, c, shared] = users.map((s) => state(store, s));
    expect(b).toEqual(position(counter()));
    expect([owner, c, shared]).toEqual([before[0], before[2], before[3]]);
    expect(
      store.changesSince("Mailbox", bState, 10, "user-b").unwrap()
    ).toMatchObject({
      updated: [work],
    });
    expect(subscribed(store, "user-b")).toMatchObject({
      Inbox: true,
      Work: false,
    });
    expect(store.forgetSubscriber("user-b", clock.now + 1)).toBe(1);
    expect(subscribed(store, "user-b").Inbox).toBe(false);
    expect(subscribed(store, "user-c").Inbox).toBe(true);
    const unchanged = counter();
    expect(store.forgetSubscriber("user-unknown", clock.now + 1)).toBe(0);
    expect(counter()).toBe(unchanged);
    expect(store.listMailboxes(null).find((m) => m.id === work)).toMatchObject({
      isSubscribed: true,
    });
    sound();
  });

  test("a subscription row for a missing Mailbox breaks an invariant", () => {
    const { db } = setup();
    db.run(
      "INSERT INTO mailbox_subscriptions (userId, mailboxId, isSubscribed, updatedAt) VALUES ('user-b', 999, 1, 0)"
    );
    expect(verifyInvariants(db)).toContain(
      "tree: subscription user-b/999 is dangling"
    );
  });
});

test("v9 keeps the owner's column values and gives other Users the default", () => {
  const db = openNodeDb();
  expect(migrate(db, 8)).toBe(8);
  const store = new AccountStore(db);
  store.initialize("account-1");
  const id = store
    .createMailbox("Quiet", null, { isSubscribed: false })
    .unwrap();
  migrate(db);
  const after = new AccountStore(db);
  expect(after.listMailboxes(null).find((m) => m.id === id)?.isSubscribed).toBe(
    false
  );
  expect(
    after.listMailboxes(null).filter((m) => m.isSubscribed).length
  ).toBeGreaterThan(0);
  expect(after.listMailboxes("user-b").some((m) => m.isSubscribed)).toBe(false);
  expect(db.exec("SELECT * FROM mailbox_subscriptions")).toEqual([]);
  expect(verifyInvariants(db)).toEqual([]);
});

describe("per-User Mailbox states", () => {
  test("a User's subscription change moves only their Mailbox state, and only their /changes list it", () => {
    const { store, sound, counter, db, role } = setup();
    const inbox = role("inbox");
    const [owner, a, b, shared] = (
      [null, "user-a", "user-b", EVERY_USER] as StateView[]
    ).map((s) => state(store, s));
    store.updateMailbox(inbox, { isSubscribed: true }, "user-a").unwrap();
    sound();
    expect(state(store, "user-a")).toEqual(position(counter()));
    expect([state(store, null), state(store, "user-b"), state(store)]).toEqual([
      owner,
      b,
      shared,
    ]);
    expect(
      store.changesSince("Mailbox", a ?? position(0), 10, "user-a").unwrap()
    ).toMatchObject({
      created: [],
      destroyed: [],
      hasMore: false,
      next: position(counter()),
      updated: [inbox],
    });
    expect(
      store.changesSince("Mailbox", b ?? position(0), 10, "user-b").unwrap()
    ).toMatchObject({
      created: [],
      destroyed: [],
      next: b,
      updated: [],
    });
    expect(
      store.changesSince("Mailbox", owner ?? position(0), 10, null).unwrap()
    ).toMatchObject({
      next: owner,
      updated: [],
    });
    expect(
      db.exec(
        "SELECT subscriber FROM (SELECT changeId, type, objectId, op, subscriber FROM changes UNION ALL SELECT changeId, type, objectId, op, subscriber FROM own_changes) WHERE changeId = ?",
        counter()
      )
    ).toEqual([{ subscriber: "user-a" }]);
  });

  test("the owner's subscription change is theirs alone too", () => {
    const { store, sound, counter, role } = setup();
    const b = state(store, "user-b");
    store.updateMailbox(role("junk"), { isSubscribed: false }, null).unwrap();
    sound();
    expect(state(store, null)).toEqual(position(counter()));
    expect(state(store, "user-b")).toEqual(b);
    expect(
      store.changesSince("Mailbox", b, 10, "user-b").unwrap().updated
    ).toEqual([]);
  });

  test("a rename, alone or with a subscription, and a counter change move every User's state", () => {
    const { store, sound, counter, db, deliver, role } = setup();
    const work = store.createMailbox("Work").unwrap();
    sound();
    const users = [null, "user-a", "user-b"];
    const before = users.map((s) => state(store, s));
    store
      .updateMailbox(work, { isSubscribed: true, name: "Play" }, "user-a")
      .unwrap();
    sound();
    expect(
      db.exec(
        "SELECT subscriber FROM (SELECT changeId, type, objectId, op, subscriber FROM changes UNION ALL SELECT changeId, type, objectId, op, subscriber FROM own_changes) WHERE changeId = ?",
        counter()
      )
    ).toEqual([{ subscriber: null }]);
    for (const [i, s] of users.entries()) {
      expect(state(store, s)).toEqual(position(counter()));
      expect(
        store.changesSince("Mailbox", before[i] ?? position(0), 10, s).unwrap()
          .updated
      ).toEqual([work]);
    }
    store.updateMailbox(work, { isSubscribed: false }, "user-b").unwrap();
    deliver({}, [role("inbox")]);
    for (const s of users) {
      expect(state(store, s)).toEqual(position(counter()));
    }
  });

  test("paging counts only the rows a User sees", () => {
    const { store, sound, clock, role } = setup();
    const ids = ["A", "B", "C"].map((n) => {
      const id = store.createMailbox(n, null, {}, "user-a").unwrap();
      sound();
      return id;
    });
    const a = state(store, "user-a");
    const b = state(store, "user-b");
    // One change id with three rows only user-a sees, between two of other Users.
    store
      .updateMailbox(role("inbox"), { isSubscribed: true }, "user-b")
      .unwrap();
    sound();
    clock.now += 10;
    expect(store.forgetSubscriber("user-a", clock.now)).toBe(3);
    sound();
    store
      .updateMailbox(role("junk"), { isSubscribed: true }, "user-c")
      .unwrap();
    sound();
    const first = store.changesSince("Mailbox", a, 2, "user-a").unwrap();
    expect(first).toMatchObject({
      hasMore: true,
      updated: ids.slice(0, 2),
    });
    expect(first.next).toEqual(position(expect.any(Number), 2));
    const rest = store
      .changesSince("Mailbox", first.next, 2, "user-a")
      .unwrap();
    expect(rest).toMatchObject({
      hasMore: false,
      next: state(store, "user-a"),
      updated: ids.slice(2),
    });
    // A paging state claiming more of user-a's rows than they have cannot be calculated.
    expect(
      store
        .changesSince("Mailbox", { ...first.next, offset: 4 }, 2, "user-a")
        .isErr()
    ).toBe(true);
    expect(
      store.changesSince("Mailbox", b, 1, "user-b").unwrap()
    ).toMatchObject({
      hasMore: false,
      next: state(store, "user-b"),
      updated: [role("inbox")],
    });
  });

  test("pruning keeps each User's state and refuses states before its floor alike", () => {
    const { store, sound, clock, counter, deliver, role } = setup({
      historyMaxAgeMs: DAY,
    });
    const early = [null, "user-a", "user-b"].map((s) => state(store, s));
    store
      .updateMailbox(role("inbox"), { isSubscribed: true }, "user-a")
      .unwrap();
    sound();
    const aState = state(store, "user-a");
    clock.now += 2 * DAY;
    deliver({}, [role("archive")]);
    // An Email change only: the Mailbox counters move every User's state.
    const later = counter();
    clock.now += 2 * DAY;
    expect(store.pruneHistory()).toBe(later);
    sound();
    expect(state(store, "user-a")).toEqual(position(later));
    for (const [i, s] of [null, "user-a", "user-b"].entries()) {
      expect(
        store.changesSince("Mailbox", early[i] ?? position(0), 10, s).isErr()
      ).toBe(true);
    }
    expect(store.changesSince("Mailbox", aState, 10, "user-a").isErr()).toBe(
      true
    );
    // A User's last own Change pruned with nothing shared after it keeps their state.
    store
      .updateMailbox(role("junk"), { isSubscribed: true }, "user-b")
      .unwrap();
    sound();
    const bState = state(store, "user-b");
    clock.now += 2 * DAY;
    store.createIdentity({ email: "a@example.org" }).unwrap();
    sound();
    clock.now += 2 * DAY;
    store.pruneHistory();
    sound();
    expect(state(store, "user-b")).toEqual(bState);
    expect(state(store, "user-a")).toEqual(position(later));
    expect(
      store.changesSince("Mailbox", bState, 10, "user-b").unwrap()
    ).toMatchObject({
      next: bState,
      updated: [],
    });
  });

  test("a scoped Change past its Subscriber's state breaks an invariant", () => {
    const { store, db, role } = setup();
    store
      .updateMailbox(role("inbox"), { isSubscribed: true }, "user-a")
      .unwrap();
    db.run("UPDATE mailbox_states SET changeId = changeId - 1");
    db.run("UPDATE changes SET subscriber = 'user-a' WHERE type = 'Email'");
    expect(verifyInvariants(db).join("\n")).toMatch(
      /Mailbox state .* is below/u
    );
  });
});

test("v10 keeps every earlier Change visible to every User", () => {
  const db = openNodeDb();
  expect(migrate(db, 9)).toBe(9);
  const store = new AccountStore(db);
  store.initialize("account-1");
  const before = store.changePosition("Mailbox").unwrap();
  store.createMailbox("Work").unwrap();
  migrate(db);
  const after = new AccountStore(db);
  expect(after.changePosition("Mailbox", "user-b").unwrap()).not.toEqual(
    before
  );
  expect(
    after.changesSince("Mailbox", before, 10, "user-b").unwrap().created
  ).toHaveLength(1);
  expect(migrate(db)).toBe(LATEST_SCHEMA_VERSION);
  expect(verifyInvariants(db)).toEqual([]);
});
