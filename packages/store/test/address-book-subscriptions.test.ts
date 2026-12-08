// Each User's own `isSubscribed` of an Address book (docs/jmap-conformance.md K2), kept apart from
// the owner's row as ADR 0015 keeps a Mailbox's.
import { describe, expect, test } from "vitest";

import { EVERY_USER } from "../src/core/change-tracking";
import type { StateView } from "../src/core/change-tracking";
import { verifyInvariants } from "../src/invariants/invariants";
import type { AccountStore } from "../src/store";
import { setup } from "./helpers";

const subscribed = (
  store: AccountStore,
  userId: string | null,
  sharedAccount = false
) =>
  Object.fromEntries(
    store
      .listAddressBooks(userId, sharedAccount)
      .map((book) => [book.name, book.isSubscribed])
  );

const state = (store: AccountStore, view: StateView) =>
  store.changePosition("AddressBook", view).unwrap().changeId;

describe("a User's own Address book subscription", () => {
  test("the owner reads the row; on another User's Personal Account a Grant holder is unsubscribed until they subscribe", () => {
    const { store, sound } = setup();
    const team = store.createAddressBook({ name: "Team" }).unwrap();
    sound();
    expect(subscribed(store, null)).toEqual({ Contacts: true, Team: true });
    expect(subscribed(store, "user-b")).toEqual({
      Contacts: false,
      Team: false,
    });
    store.updateAddressBook(team, { isSubscribed: true }, "user-b").unwrap();
    sound();
    expect(subscribed(store, "user-b")).toEqual({
      Contacts: false,
      Team: true,
    });
    expect(subscribed(store, null)).toEqual({ Contacts: true, Team: true });
  });

  test("on a Shared Account two Grant holders each keep their own, a book made later too", () => {
    const { store, sound, db, clock } = setup();
    const team = store.createAddressBook({ name: "Team" }).unwrap();
    sound();
    expect(subscribed(store, "user-b", true)).toEqual({
      Contacts: true,
      Team: true,
    });
    // Subscribing to that default writes nothing; an unsubscribe writes their own row.
    const before = state(store, "user-b");
    store
      .updateAddressBook(team, { isSubscribed: true }, "user-b", true)
      .unwrap();
    expect(state(store, "user-b")).toBe(before);
    expect(db.exec("SELECT 1 FROM address_book_subscriptions")).toEqual([]);
    store
      .updateAddressBook(team, { isSubscribed: false }, "user-b", true)
      .unwrap();
    sound();
    store.createAddressBook({ name: "Later" }).unwrap();
    sound();
    store.createAddressBook({ name: "Theirs" }, undefined, "user-c").unwrap();
    sound();
    expect(subscribed(store, "user-b", true)).toEqual({
      Contacts: true,
      Later: true,
      Team: false,
      Theirs: true,
    });
    expect(subscribed(store, "user-c", true)).toEqual({
      Contacts: true,
      Later: true,
      Team: true,
      Theirs: true,
    });
    expect(subscribed(store, null).Team).toBe(true);
    // A new Grant forgets their own value and starts from the default again.
    store.forgetSubscriber("user-b", clock.now + 1);
    sound();
    expect(subscribed(store, "user-b", true).Team).toBe(true);
  });

  test("a User's change moves only their AddressBook state, and only their /changes list it", () => {
    const { store, sound } = setup();
    const team = store.createAddressBook({ name: "Team" }).unwrap();
    sound();
    const views: StateView[] = [null, "user-b", "user-c", EVERY_USER];
    const before = views.map((view) => state(store, view));
    const from = store.changePosition("AddressBook", "user-b").unwrap();
    store.updateAddressBook(team, { isSubscribed: true }, "user-b").unwrap();
    sound();
    const after = views.map((view) => state(store, view));
    expect(after[1]).toBeGreaterThan(before[1] ?? 0);
    expect([after[0], after[2], after[3]]).toEqual([
      before[0],
      before[2],
      before[3],
    ]);
    expect(
      store.changesSince("AddressBook", from, 10, "user-b").unwrap().updated
    ).toEqual([team]);
    const c = store.changePosition("AddressBook", "user-c").unwrap();
    expect(
      store.changesSince("AddressBook", c, 10, "user-c").unwrap().updated
    ).toEqual([]);
  });

  test("a User's patch leaves the owner's value alone, and a combined patch writes both", () => {
    const { store, sound } = setup();
    const team = store.createAddressBook({ name: "Team" }).unwrap();
    sound();
    store
      .updateAddressBook(
        team,
        { isSubscribed: false, name: "Crew" },
        "user-b",
        true
      )
      .unwrap();
    sound();
    expect(store.getAddressBook(team)).toMatchObject({
      isSubscribed: true,
      name: "Crew",
    });
    expect(store.getAddressBook(team, "user-b", true)?.isSubscribed).toBe(
      false
    );
  });

  test("a book another User creates is theirs subscribed (or as asked), and the owner's at the default", () => {
    const { store, sound } = setup();
    store.createAddressBook({ name: "Mine" }, undefined, "user-b").unwrap();
    sound();
    store
      .createAddressBook(
        { isSubscribed: false, name: "Muted" },
        undefined,
        "user-b"
      )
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

  test("a sharee keeps their own value, which the share's removal leaves for a Grant they may hold", () => {
    const { store, sound } = setup();
    const team = store.createAddressBook({ name: "Team" }).unwrap();
    sound();
    const actor = {
      credential: null,
      principalId: "account-1",
      role: "admin" as const,
      userId: "user-owner",
    };
    const share = (letters: string) =>
      store
        .setAddressBookShares(team, [{ letters, principalId: "p-s" }], {
          actor,
          targets: new Map([["p-s", { userId: "user-s" }]]),
        })
        .unwrap();
    share("lr");
    sound();
    const access = () => store.shareAccess("p-s", "user-s");
    expect(
      store.shareeAddressBooks(access()).map((book) => book.isSubscribed)
    ).toEqual([true]);
    store
      .subscribeAddressBook(
        team,
        { principalId: "p-s", userId: "user-s" },
        false
      )
      .unwrap();
    sound();
    expect(
      store.shareeAddressBooks(access()).map((book) => book.isSubscribed)
    ).toEqual([false]);
    share("");
    sound();
    expect(store.shareeAddressBooks(access())).toEqual([]);
    expect(subscribed(store, "user-s", true).Team).toBe(false);
  });

  test("destroying a book deletes every User's subscription to it", () => {
    const { store, sound, db } = setup();
    const gone = store
      .createAddressBook({ name: "Gone" }, undefined, "user-b")
      .unwrap();
    sound();
    store
      .updateAddressBook(gone, { isSubscribed: false }, "user-c", true)
      .unwrap();
    sound();
    store.destroyAddressBook(gone, false).unwrap();
    sound();
    expect(db.exec("SELECT * FROM address_book_subscriptions")).toEqual([]);
  });

  test("a subscription row for a missing book breaks an invariant", () => {
    const { db } = setup();
    db.run(
      "INSERT INTO address_book_subscriptions (bookId, userId, isSubscribed, updatedAt) VALUES (999, 'user-b', 1, 0)"
    );
    expect(verifyInvariants(db)).toContain(
      "sharing: subscription user-b/book 999 is dangling"
    );
  });
});
