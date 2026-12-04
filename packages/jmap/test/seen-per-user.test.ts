// Per-User `$seen` over JMAP (RFC 8621 §2, §10.4; ADR 0024): the owner and two Users of one Account,
// each with their own `$seen` and Email state.
import type { Role } from "@cubby/model";
import { describe, expect, it } from "vitest";

import { account, call, field, ok, query } from "./harness";

type Account = ReturnType<typeof account>;

/** Another User on the same Account store, with their own Role. */
const as = (a: Account, subscriber: string | null, role: Role): Account => ({
  ...a,
  binding: { ...a.binding, role, subscriber },
});

const keywords = async (a: Account, id: string) => {
  const { list } = await ok(a, "Email/get", {
    ids: [id],
    properties: ["keywords"],
  });
  return (list as { keywords: Record<string, true> }[])[0]?.keywords;
};

const inboxCounts = async (a: Account) => {
  const { list } = await ok(a, "Mailbox/get", {
    ids: [a.role("inbox")],
    properties: ["unreadEmails", "unreadThreads"],
  });
  return (list as { unreadEmails: number; unreadThreads: number }[])[0];
};

const emailState = (a: Account) =>
  field(a, "Email/get", { ids: [] }, "state") as Promise<string>;

describe("per-User $seen", () => {
  it("one User's $seen is theirs alone: Email/get, Email/query, Mailbox/get and the states", async () => {
    const shared = account("s1");
    const alice = as(shared, "user-a", "member");
    const bob = as(shared, "user-b", "member");
    const id = shared.deliver({ subject: "hello" });
    const other = shared.deliver({ subject: "other" });
    const owner = await emailState(shared);
    const bobBefore = await emailState(bob);

    const set = await ok(alice, "Email/set", {
      ifInState: await emailState(alice),
      update: { [id]: { "keywords/$seen": true } },
    });
    expect(set.updated).toEqual({ [id]: null });
    expect(set.newState).not.toBe(set.oldState);

    expect(await keywords(alice, id)).toEqual({ $seen: true });
    expect(await keywords(bob, id)).toEqual({});
    expect(await keywords(shared, id)).toEqual({});
    expect(await inboxCounts(alice)).toEqual({
      id: shared.role("inbox"),
      unreadEmails: 1,
      unreadThreads: 1,
    });
    expect(await inboxCounts(bob)).toMatchObject({ unreadEmails: 2 });
    const unread = { filter: { notKeyword: "$seen" } };
    expect(await query(alice, unread)).toEqual([other]);
    const bobs = await query(bob, unread);
    expect(bobs.toSorted()).toEqual([id, other].toSorted());

    // Only Alice's states moved, and only her /changes list the Email.
    expect(await emailState(bob)).toBe(bobBefore);
    expect(await emailState(shared)).toBe(owner);
    const changes = await ok(alice, "Email/changes", { sinceState: owner });
    expect(changes.updated).toEqual([id]);
    expect(
      await field(bob, "Email/changes", { sinceState: bobBefore }, "updated")
    ).toEqual([]);
    const queryChanges = await ok(alice, "Email/queryChanges", {
      ...unread,
      sinceQueryState: owner,
    });
    expect(queryChanges.removed).toEqual([id]);

    // A stale ifInState is Alice's, not the shared one.
    const [name, error] = await call(alice, "Email/set", {
      ifInState: owner,
      update: { [id]: { "keywords/$seen": null } },
    });
    expect([name, error.type]).toEqual(["error", "stateMismatch"]);
  });

  it("the owner writes the shared $seen, which a User without their own follows", async () => {
    const personal = account("p1");
    const delegate = as(personal, "user-d", "member");
    const id = personal.deliver({ subject: "hello" });
    await ok(personal, "Email/set", {
      update: { [id]: { keywords: { $flagged: true, $seen: true } } },
    });
    expect(await keywords(delegate, id)).toEqual({
      $flagged: true,
      $seen: true,
    });
    // The delegate's own value stays theirs, and their other Keywords are shared.
    await ok(delegate, "Email/set", {
      update: { [id]: { keywords: { $answered: true } } },
    });
    expect(await keywords(delegate, id)).toEqual({ $answered: true });
    expect(await keywords(personal, id)).toEqual({
      $answered: true,
      $seen: true,
    });
  });

  it("Email/copy takes the caller's own $seen from the source, as the target's shared one", async () => {
    const source = account("s1");
    const alice = as(source, "user-a", "member");
    const target = as(account("p1"), "user-a", "member");
    const id = await source.deliverRaw(
      "From: a@example.org\r\nSubject: hi\r\nMessage-ID: <hi@example.org>\r\n\r\nbody"
    );
    await ok(alice, "Email/set", {
      update: { [id]: { "keywords/$seen": true } },
    });
    const copied = await ok([target, alice], "Email/copy", {
      create: { c: { id, mailboxIds: { [target.role("inbox")]: true } } },
      fromAccountId: source.id,
    });
    const created =
      (copied.created as Record<string, { id: string }>).c?.id ?? "";
    expect(await keywords(as(target, null, "admin"), created)).toEqual({
      $seen: true,
    });
  });

  it("a reader may set their own $seen and nothing else", async () => {
    const shared = account("s1");
    const reader = as(shared, "user-r", "reader");
    const id = shared.deliver({ subject: "hello" });
    const { list } = await ok(reader, "Mailbox/get", {
      ids: [shared.role("inbox")],
      properties: ["myRights"],
    });
    expect(
      (list as { myRights: Record<string, boolean> }[])[0]?.myRights
    ).toMatchObject({
      mayAddItems: false,
      maySetKeywords: false,
      maySetSeen: true,
    });

    const set = await ok(reader, "Email/set", {
      update: {
        [id]: { "keywords/$seen": true },
      },
    });
    expect(set.updated).toEqual({ [id]: null });
    expect(await keywords(reader, id)).toEqual({ $seen: true });
    const refused = await ok(reader, "Email/set", {
      update: { [id]: { "keywords/$flagged": true, "keywords/$seen": null } },
    });
    expect(refused.notUpdated).toMatchObject({ [id]: { type: "forbidden" } });
    expect(await keywords(reader, id)).toEqual({ $seen: true });
    const moved = await ok(reader, "Email/set", {
      update: { [id]: { mailboxIds: { [shared.role("archive")]: true } } },
    });
    expect(moved.notUpdated).toMatchObject({ [id]: { type: "forbidden" } });
    const [name, error] = await call(reader, "Email/set", { destroy: [id] });
    expect([name, error.type]).toEqual(["error", "accountReadOnly"]);
  });
});
