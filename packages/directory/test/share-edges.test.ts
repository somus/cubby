import { describe, expect, test } from "vitest";

import { DAY, ok, setup, tag } from "./helpers";

const BOOK = { kinds: ["AddressBook"], subscribed: true };

describe("share edges", () => {
  test("record a sharee's reach, which their credential and Principals then carry", () => {
    const { dir, user, domain, sound } = setup();
    const alice = user("alice");
    domain("other.org");
    const carol = ok(
      dir.createUser({ address: "carol@other.org", displayName: "Carol" })
    );
    const before = ok(
      dir.setShareEdge(alice.accountId, carol.account.id, BOOK)
    );
    expect(before).toEqual({ before: null, userId: carol.user.id });
    sound();
    expect(dir.shareEdgesForUser(carol.user.id)).toEqual({
      [alice.accountId]: BOOK,
    });
    expect(dir.shareEdgesForAccount(alice.accountId)).toEqual([
      { principalId: carol.account.id, userId: carol.user.id },
    ]);
    // Carol on another Domain sees Alice, who shares with her, and Alice sees Carol.
    expect(dir.visiblePrincipals(carol.user.id).map((p) => p.email)).toEqual([
      "alice@example.com",
      "carol@other.org",
    ]);
    expect(dir.visiblePrincipals(alice.userId).map((p) => p.email)).toContain(
      "carol@other.org"
    );
    const updated = ok(
      dir.setShareEdge(alice.accountId, carol.account.id, {
        ...BOOK,
        subscribed: false,
      })
    );
    expect(updated.before).toEqual(BOOK);
    ok(dir.setShareEdge(alice.accountId, carol.account.id, null));
    expect(dir.shareEdgesForUser(carol.user.id)).toEqual({});
    expect(tag(dir.setShareEdge(alice.accountId, "nobody", BOOK))).toBe(
      "notFound"
    );
  });

  test("go with a deleted sharee, and lists where they reached first", () => {
    const { dir, user, sound } = setup();
    const alice = user("alice");
    const bob = user("bob");
    ok(dir.setShareEdge(alice.accountId, bob.accountId, BOOK));
    expect(dir.shareEdgeAccountsOf(bob.userId)).toEqual([alice.accountId]);
    ok(dir.deleteUser(bob.userId));
    sound();
    expect(dir.shareEdgeAccountsOf(bob.userId)).toEqual([]);
    // A share edge job that drains before the owner's Account forgets Bob makes none again.
    expect(tag(dir.setShareEdge(alice.accountId, bob.accountId, BOOK))).toBe(
      "notFound"
    );
    sound();
    expect(dir.shareEdgeAccountsOf(bob.userId)).toEqual([]);
  });

  test("an edge to a deleted Account is not reached", () => {
    const { dir, user } = setup();
    const alice = user("alice");
    const bob = user("bob");
    ok(dir.setShareEdge(alice.accountId, bob.accountId, BOOK));
    ok(dir.deleteUser(alice.userId));
    expect(dir.shareEdgesForUser(bob.userId)).toEqual({});
  });

  test("recent shares are read from the audit log of the Accounts a User administers", () => {
    const { dir, user, clock } = setup();
    const alice = user("alice");
    const bob = user("bob");
    dir.appendAudit({
      action: "share",
      actorUserId: alice.userId,
      after: { principalId: bob.accountId, rights: "lr" },
      resourceId: alice.accountId,
      resourceType: "objectShare",
    });
    expect(dir.recentShares(alice.userId, clock.now - DAY)).toEqual([
      {
        accountId: alice.accountId,
        change: { principalId: bob.accountId, rights: "lr" },
        time: clock.now,
      },
    ]);
    expect(dir.recentShares(bob.userId, clock.now - DAY)).toEqual([]);
    expect(dir.recentShares(alice.userId, clock.now + 1)).toEqual([]);
  });
});
