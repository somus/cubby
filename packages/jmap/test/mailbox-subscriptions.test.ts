// Per-User isSubscribed (RFC 8621 §2; ADR 0015,
// docs/adr/0015-per-user-mailbox-state-and-buffered-limits.md).
import type { Role } from "@cubby/model";
import { describe, expect, it } from "vitest";

import { account, call, ok } from "./harness";

type Account = ReturnType<typeof account>;

/** A Shared Account, where a Grant holder without a value of their own is subscribed (M8). */
const team = (id: string): Account => {
  const a = account(id);
  return { ...a, binding: { ...a.binding, sharedAccount: true } };
};

/** Another User on the same Account store, with their own Role. */
const as = (a: Account, subscriber: string | null, role: Role): Account => ({
  ...a,
  binding: { ...a.binding, role, subscriber },
});

const subscriptions = async (a: Account) => {
  const { list } = await ok(a, "Mailbox/get", {
    ids: null,
    properties: ["name", "isSubscribed"],
  });
  return Object.fromEntries(
    (list as { name: string; isSubscribed: boolean }[]).map((m) => [
      m.name,
      m.isSubscribed,
    ])
  );
};

const subscribedNames = async (a: Account, isSubscribed: boolean) => {
  const { ids } = await ok(a, "Mailbox/query", { filter: { isSubscribed } });
  const { list } = await ok(a, "Mailbox/get", { ids, properties: ["name"] });
  return (list as { name: string }[]).map((m) => m.name).toSorted();
};

const mailboxState = async (a: Account) => {
  const got = await ok(a, "Mailbox/get", { ids: [] });
  return got.state as string;
};

describe("per-User isSubscribed", () => {
  it("two Users with opposite subscriptions do not affect each other in get, query and changes", async () => {
    const shared = team("s1");
    const alice = as(shared, "user-a", "member");
    const bob = as(shared, "user-b", "member");
    const inbox = shared.role("inbox");
    expect(Object.values(await subscriptions(alice)).every(Boolean)).toBe(true);

    const { state: before } = await ok(bob, "Mailbox/get", { ids: [] });
    const { state: aliceBefore } = await ok(alice, "Mailbox/get", { ids: [] });
    const set = await ok(alice, "Mailbox/set", {
      update: { [inbox]: { isSubscribed: false } },
    });
    expect(set.updated).toEqual({ [inbox]: null });
    expect(set.oldState).toBe(aliceBefore);
    expect(set.newState).not.toBe(aliceBefore);

    expect(await subscriptions(alice)).toMatchObject({ Inbox: false });
    expect(await subscriptions(bob)).toMatchObject({ Inbox: true });
    expect(await subscribedNames(alice, false)).toEqual(["Inbox"]);
    expect(await subscribedNames(bob, false)).toEqual([]);
    expect(await subscribedNames(bob, true)).toContain("Inbox");

    // Only Alice's Mailbox state moves (RFC 8620 §5.1); Bob has nothing to refetch.
    expect(await ok(bob, "Mailbox/get", { ids: [] })).toMatchObject({
      state: before,
    });
    expect(await ok(alice, "Mailbox/get", { ids: [] })).toMatchObject({
      state: set.newState,
    });
    expect(
      await ok(bob, "Mailbox/changes", { sinceState: before })
    ).toMatchObject({
      created: [],
      destroyed: [],
      newState: before,
      updated: [],
    });
    expect(
      await ok(alice, "Mailbox/changes", { sinceState: aliceBefore })
    ).toMatchObject({
      created: [],
      destroyed: [],
      newState: set.newState,
      updated: [inbox],
    });
    const { queryState: bobQueryState } = await ok(bob, "Mailbox/query", {});
    expect(bobQueryState).toBe(before);

    const { queryState } = await ok(bob, "Mailbox/query", {
      filter: { isSubscribed: false },
    });
    await ok(bob, "Mailbox/set", {
      update: { [inbox]: { isSubscribed: false } },
    });
    await ok(alice, "Mailbox/set", {
      update: { [inbox]: { isSubscribed: true } },
    });
    const aliceView = await ok(alice, "Mailbox/queryChanges", {
      filter: { isSubscribed: false },
      sinceQueryState: queryState,
    });
    expect(aliceView).toMatchObject({ added: [], removed: [inbox] });
    const bobView = await ok(bob, "Mailbox/queryChanges", {
      filter: { isSubscribed: false },
      sinceQueryState: queryState,
    });
    expect(bobView).toMatchObject({
      added: [{ id: inbox, index: 0 }],
      removed: [inbox],
    });
  });

  it("the owner keeps true by default and their own value, apart from other Users", async () => {
    const owner = account("p1");
    const guest = as(owner, "user-g", "member");
    expect(Object.values(await subscriptions(owner)).every(Boolean)).toBe(true);
    await ok(guest, "Mailbox/set", {
      update: { [owner.role("junk")]: { isSubscribed: true } },
    });
    await ok(owner, "Mailbox/set", {
      update: { [owner.role("junk")]: { isSubscribed: false } },
    });
    expect(await subscriptions(owner)).toMatchObject({ Junk: false });
    expect(await subscriptions(guest)).toMatchObject({ Junk: true });
  });

  it("a Mailbox a User creates is subscribed for them, and for the owner, but not for others", async () => {
    const owner = account("p2");
    const member = as(owner, "user-m", "member");
    const other = as(owner, "user-o", "member");
    const set = await ok(member, "Mailbox/set", {
      create: {
        a: { name: "Mine" },
        b: { isSubscribed: false, name: "Quiet" },
      },
    });
    expect(set.created).toMatchObject({
      a: { isSubscribed: true },
      b: { isSubscribed: false },
    });
    expect(await subscriptions(member)).toMatchObject({
      Mine: true,
      Quiet: false,
    });
    expect(await subscriptions(owner)).toMatchObject({
      Mine: true,
      Quiet: true,
    });
    expect(await subscriptions(other)).toMatchObject({
      Mine: false,
      Quiet: false,
    });
  });

  it("a reader sets their own isSubscribed and nothing else", async () => {
    const shared = team("s2");
    const reader = as(shared, "user-r", "reader");
    const inbox = shared.role("inbox");
    const work = shared.store.createMailbox("Work").unwrap();
    const set = await ok(reader, "Mailbox/set", {
      update: {
        [inbox]: { isSubscribed: false },
        // Repeating unchanged values is allowed (RFC 8620 §5.3).
        [work]: { isSubscribed: false, name: "Work", sortOrder: 0 },
      },
    });
    expect(set.updated).toEqual({ [inbox]: null, [work]: null });
    expect(await subscriptions(reader)).toMatchObject({
      Inbox: false,
      Work: false,
    });

    const refused = await ok(reader, "Mailbox/set", {
      update: {
        [inbox]: { isSubscribed: true, sortOrder: 4 },
        [work]: { name: "Play" },
      },
    });
    expect(refused.notUpdated).toMatchObject({
      [inbox]: { type: "forbidden" },
      [work]: { type: "forbidden" },
    });
    expect(await subscriptions(reader)).toMatchObject({ Inbox: false });

    const errors = await Promise.all(
      [
        { create: { x: { name: "X" } } },
        { destroy: [work], update: { [inbox]: { isSubscribed: true } } },
      ].map(async (args) => {
        const [, error] = await call(reader, "Mailbox/set", args);
        return error.type;
      })
    );
    expect(errors).toEqual(["accountReadOnly", "accountReadOnly"]);
  });

  it("a reader may repeat the role, and send sortOrder null where sortOrder is already 0", async () => {
    const shared = team("s3");
    const reader = as(shared, "user-r", "reader");
    const inbox = shared.role("inbox");
    const zero = shared.store.createMailbox("Zero").unwrap();
    const sorted = shared.store
      .createMailbox("Sorted", null, { sortOrder: 5 })
      .unwrap();
    const set = await ok(reader, "Mailbox/set", {
      update: {
        [inbox]: { isSubscribed: false, role: "inbox" },
        [zero]: { isSubscribed: false, sortOrder: null },
        // null resets sortOrder to 0 (RFC 8620 §5.3), a change a reader may not make.
        [sorted]: { isSubscribed: false, sortOrder: null },
      },
    });
    expect(set.updated).toEqual({ [inbox]: null, [zero]: null });
    expect(set.notUpdated).toMatchObject({ [sorted]: { type: "forbidden" } });
    expect(await subscriptions(reader)).toMatchObject({
      Inbox: false,
      Sorted: true,
      Zero: false,
    });
  });

  it("a delegate's subscription on a Personal Account leaves the owner's column untouched", async () => {
    const owner = account("p3");
    const delegate = as(owner, "user-d", "member");
    const inbox = owner.role("inbox");
    const column = () =>
      owner.db.exec<{ isSubscribed: number }>(
        "SELECT isSubscribed FROM mailboxes WHERE id = ?",
        Number(inbox)
      );
    await ok(delegate, "Mailbox/set", {
      update: { [inbox]: { isSubscribed: true } },
    });
    await ok(delegate, "Mailbox/set", {
      update: { [inbox]: { isSubscribed: false } },
    });
    expect(column()).toEqual([{ isSubscribed: 1 }]);
    expect(await subscriptions(owner)).toMatchObject({ Inbox: true });
  });

  it("a subscription change moves only its User's state, and a rename moves everyone's", async () => {
    const owner = account("p4");
    const delegate = as(owner, "user-d", "member");
    const inbox = owner.role("inbox");
    const work = owner.store.createMailbox("Work").unwrap();
    const [ownerBefore, delegateBefore] = [
      await mailboxState(owner),
      await mailboxState(delegate),
    ];

    // The owner's own value is theirs alone, like any other User's.
    await ok(owner, "Mailbox/set", {
      update: { [inbox]: { isSubscribed: false } },
    });
    expect(await mailboxState(delegate)).toBe(delegateBefore);
    // The delegate's ifInState still holds, and their own change leaves the owner's state.
    const ownerToggled = await mailboxState(owner);
    const set = await ok(delegate, "Mailbox/set", {
      ifInState: delegateBefore,
      update: { [work]: { isSubscribed: true } },
    });
    expect(set.updated).toEqual({ [work]: null });
    expect(await mailboxState(owner)).toBe(ownerToggled);
    expect(
      await ok(owner, "Mailbox/changes", { sinceState: ownerBefore })
    ).toMatchObject({ updated: [inbox] });

    const delegateToggled = await mailboxState(delegate);
    await ok(delegate, "Mailbox/set", {
      update: { [work]: { name: "Play" } },
    });
    const renamed = await mailboxState(owner);
    expect(await mailboxState(delegate)).toBe(renamed);
    const changes = await Promise.all([
      ok(owner, "Mailbox/changes", { sinceState: ownerToggled }),
      ok(delegate, "Mailbox/changes", { sinceState: delegateToggled }),
    ]);
    for (const change of changes) {
      expect(change).toMatchObject({ newState: renamed, updated: [work] });
    }
  });

  it("Mailbox/queryChanges with an isSubscribed filter sees only the caller's own subscription changes", async () => {
    const shared = team("s5");
    const alice = as(shared, "user-a", "member");
    const bob = as(shared, "user-b", "member");
    const inbox = shared.role("inbox");
    const filter = { isSubscribed: false };
    const [aliceQuery, bobQuery] = await Promise.all([
      ok(alice, "Mailbox/query", { filter }),
      ok(bob, "Mailbox/query", { filter }),
    ]);
    await ok(alice, "Mailbox/set", {
      update: { [inbox]: { isSubscribed: false } },
    });
    const [aliceView, bobView] = await Promise.all([
      ok(alice, "Mailbox/queryChanges", {
        filter,
        sinceQueryState: aliceQuery.queryState,
      }),
      ok(bob, "Mailbox/queryChanges", {
        filter,
        sinceQueryState: bobQuery.queryState,
      }),
    ]);
    expect(aliceView).toMatchObject({
      added: [{ id: inbox, index: 0 }],
      removed: [inbox],
    });
    expect(aliceView.newQueryState).not.toBe(aliceQuery.queryState);
    expect(bobView).toMatchObject({
      added: [],
      newQueryState: bobQuery.queryState,
      removed: [],
    });
  });
});
