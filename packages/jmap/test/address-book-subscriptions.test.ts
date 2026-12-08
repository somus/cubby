// Each User's own AddressBook `isSubscribed` (docs/jmap-conformance.md K2), as Mailboxes (M8) and
// Calendars (CAL2) keep theirs.
import type { Role } from "@cubby/model";
import { describe, expect, it } from "vitest";

import { account, ok } from "./harness";

type Account = ReturnType<typeof account>;

/** Another User on the same Account store, with their own Role. */
const as = (
  a: Account,
  subscriber: string | null,
  role: Role,
  sharedAccount = false
): Account => ({
  ...a,
  binding: { ...a.binding, role, sharedAccount, subscriber },
});

/** Book name to `isSubscribed`, as `a` has them. */
const subscribed = async (a: Account) => {
  const { list } = await ok(a, "AddressBook/get", {
    properties: ["name", "isSubscribed"],
  });
  return Object.fromEntries(
    (list as { name: string; isSubscribed: boolean }[]).map((b) => [
      b.name,
      b.isSubscribed,
    ])
  );
};

const state = async (a: Account) => {
  const got = await ok(a, "AddressBook/get", { ids: [] });
  return got.state as string;
};

describe("a User's own AddressBook isSubscribed", () => {
  it("on a Shared Account each Grant holder keeps their own, a book made later too, and setting the default writes nothing", async () => {
    const team = account("t1");
    const admin = as(team, "user-a", "admin", true);
    const member = as(team, "user-m", "member", true);
    const made = await ok(admin, "AddressBook/set", {
      create: { b: { name: "Team" } },
    });
    const id = String((made.created as Record<string, { id: string }>).b?.id);
    expect(await subscribed(member)).toEqual({ Contacts: true, Team: true });
    const before = await state(member);
    const same = await ok(member, "AddressBook/set", {
      update: { [id]: { isSubscribed: true } },
    });
    expect(same.newState).toBe(before);
    const adminState = await state(admin);
    const changed = await ok(member, "AddressBook/set", {
      update: { [id]: { isSubscribed: false } },
    });
    expect(changed.newState).not.toBe(before);
    expect(await state(admin)).toBe(adminState);
    const { updated } = await ok(member, "AddressBook/changes", {
      sinceState: before,
    });
    expect(updated).toEqual([id]);
    const unmoved = await ok(admin, "AddressBook/changes", {
      sinceState: adminState,
    });
    expect(unmoved.updated).toEqual([]);
    await ok(admin, "AddressBook/set", { create: { c: { name: "Later" } } });
    expect(await subscribed(member)).toEqual({
      Contacts: true,
      Later: true,
      Team: false,
    });
    expect(await subscribed(admin)).toEqual({
      Contacts: true,
      Later: true,
      Team: true,
    });
  });

  it("on another User's Personal Account a Grant holder starts unsubscribed, and a reader sets their own", async () => {
    const owner = account("p1");
    const reader = as(owner, "user-r", "reader");
    const member = as(owner, "user-m", "member");
    expect(await subscribed(reader)).toEqual({ Contacts: false });
    const [book] = owner.store.listAddressBooks();
    const set = await ok(reader, "AddressBook/set", {
      update: { [String(book?.id)]: { isSubscribed: true } },
    });
    expect(set.updated).toEqual({ [String(book?.id)]: null });
    expect(await subscribed(reader)).toEqual({ Contacts: true });
    expect(await subscribed(member)).toEqual({ Contacts: false });
    expect(await subscribed(owner)).toEqual({ Contacts: true });
    // A book a Grant holder makes is subscribed for them, and the owner keeps their default.
    await ok(member, "AddressBook/set", { create: { m: { name: "Mine" } } });
    expect(await subscribed(member)).toEqual({ Contacts: false, Mine: true });
    expect(await subscribed(owner)).toEqual({ Contacts: true, Mine: true });
    expect(await subscribed(reader)).toEqual({ Contacts: true, Mine: false });
  });

  it("the owner's change is their own and leaves every Grant holder's", async () => {
    const owner = account("p2");
    const member = as(owner, "user-m", "member");
    const [book] = owner.store.listAddressBooks();
    const id = String(book?.id);
    await ok(member, "AddressBook/set", {
      update: { [id]: { isSubscribed: true } },
    });
    await ok(owner, "AddressBook/set", {
      update: { [id]: { isSubscribed: false } },
    });
    expect(await subscribed(owner)).toEqual({ Contacts: false });
    expect(await subscribed(member)).toEqual({ Contacts: true });
  });
});
