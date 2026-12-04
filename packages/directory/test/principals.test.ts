import { describe, expect, test, vi } from "vitest";

import { ok, setup } from "./helpers";
import type { Setup } from "./helpers";

/** alice and bob on example.com, carol on other.org, a Shared Account `team`. */
const world = () => {
  const s = setup();
  const alice = s.user("alice");
  const bob = s.user("bob");
  s.domain("other.org");
  const carol = ok(
    s.dir.createUser({ address: "carol@other.org", displayName: "Carol" })
  );
  const team = ok(
    s.dir.createSharedAccount({ displayName: "Team", name: "team" })
  );
  return {
    ...s,
    alice,
    bob,
    carol: { accountId: carol.account.id, userId: carol.user.id },
    team: team.id,
  };
};

const visibleTo = (dir: Setup["dir"], userId: string): string[] =>
  dir.visiblePrincipals(userId).map((p) => p.email);

describe("Principal visibility", () => {
  test("domain, the default: Users on the viewer's Domains, and those the viewer reaches", () => {
    const { alice, bob, carol, dir } = world();
    expect(visibleTo(dir, alice.userId)).toEqual([
      "alice@example.com",
      "bob@example.com",
    ]);
    expect(visibleTo(dir, carol.userId)).toEqual(["carol@other.org"]);
    // A Grant on carol's Personal Account makes her visible to bob, and only to bob.
    ok(dir.grant(bob.userId, carol.accountId, "reader"));
    expect(visibleTo(dir, bob.userId)).toEqual([
      "alice@example.com",
      "bob@example.com",
      "carol@other.org",
    ]);
    expect(visibleTo(dir, alice.userId)).toEqual([
      "alice@example.com",
      "bob@example.com",
    ]);
  });

  test("an Address on another Domain widens the viewer's Domains", () => {
    const { carol, dir, domain, alice } = world();
    domain("other.org");
    ok(dir.addAddress("alice@other.org", alice.accountId));
    expect(visibleTo(dir, alice.userId)).toEqual([
      "alice@example.com",
      "bob@example.com",
      "carol@other.org",
    ]);
    // Visibility follows the other User's Primary Address only, so it need not be mutual.
    expect(visibleTo(dir, carol.userId)).toEqual(["carol@other.org"]);
  });

  test("all lists every User; none only the viewer and the Users they reach", () => {
    const { alice, bob, carol, dir, team } = world();
    dir.setSetting("principals.visibility", "all", null);
    expect(visibleTo(dir, carol.userId)).toEqual([
      "alice@example.com",
      "bob@example.com",
      "carol@other.org",
    ]);
    dir.setSetting("principals.visibility", "none", null);
    expect(visibleTo(dir, alice.userId)).toEqual(["alice@example.com"]);
    // A Shared Account has no owner, so a Grant on it reaches no Principal.
    ok(dir.grant(alice.userId, team, "admin"));
    ok(dir.grant(alice.userId, bob.accountId, "reader"));
    expect(visibleTo(dir, alice.userId)).toEqual([
      "alice@example.com",
      "bob@example.com",
    ]);
  });

  test("a Principal is named by its Personal Account id, with the display name or the Address", () => {
    const { alice, carol, dir } = world();
    dir.setSetting("principals.visibility", "all", null);
    expect(dir.visiblePrincipals(alice.userId)).toContainEqual({
      accountName: "Carol",
      email: "carol@other.org",
      id: carol.accountId,
      name: "Carol",
      sameDomain: false,
      timeZone: null,
    });
    expect(dir.visiblePrincipals(alice.userId)[0]).toMatchObject({
      id: alice.accountId,
      name: "alice@example.com",
      sameDomain: true,
    });
  });

  test("a deleted User is no Principal and sees none", () => {
    const { alice, bob, dir } = world();
    ok(dir.deleteUser(bob.userId));
    expect(visibleTo(dir, alice.userId)).toEqual(["alice@example.com"]);
    expect(visibleTo(dir, bob.userId)).toEqual([]);
  });
});

describe("share targets", () => {
  test("resolves only requested visible Principals under each visibility policy", () => {
    const { alice, bob, carol, dir, team } = world();
    const ids = [
      bob.accountId,
      carol.accountId,
      team,
      "missing",
      bob.accountId,
    ];
    expect(dir.shareTargets(alice.userId, ids)).toEqual({
      [bob.accountId]: bob.userId,
    });
    dir.setSetting("principals.visibility", "none", null);
    expect(dir.shareTargets(alice.userId, ids)).toEqual({});
    ok(dir.grant(alice.userId, carol.accountId, "reader"));
    expect(dir.shareTargets(alice.userId, ids)).toEqual({
      [carol.accountId]: carol.userId,
    });
    dir.setSetting("principals.visibility", "all", null);
    expect(dir.shareTargets(alice.userId, ids)).toEqual({
      [bob.accountId]: bob.userId,
      [carol.accountId]: carol.userId,
    });
    ok(dir.deleteUser(bob.userId));
    expect(dir.shareTargets(alice.userId, ids)).toEqual({
      [carol.accountId]: carol.userId,
    });
    expect(dir.shareTargets(bob.userId, ids)).toEqual({});
    expect(dir.shareTargets("missing", ids)).toEqual({});
    expect(dir.shareTargets(alice.userId, [])).toEqual({});
  });

  test("resolves 500 targets with constant SQL work", () => {
    const { db, dir, user } = setup();
    const users = Array.from({ length: 500 }, (_, i) => user(`user${i}`));
    const statements = vi.spyOn(db, "exec");
    try {
      expect(
        dir.shareTargets(
          users[0]?.userId ?? "",
          users.map((entry) => entry.accountId)
        )
      ).toEqual(
        Object.fromEntries(
          users.map((entry) => [entry.accountId, entry.userId])
        )
      );
      expect(statements.mock.calls.length).toBeLessThanOrEqual(3);
    } finally {
      statements.mockRestore();
    }
  });
});

describe("ACL identifiers", () => {
  test("map both ways for a visible Principal", () => {
    const { alice, bob, dir } = world();
    ok(dir.addAddress("robert@example.com", bob.accountId));
    expect(
      dir.visiblePrincipals(alice.userId).find((p) => p.id === bob.accountId)
        ?.email
    ).toBe("bob@example.com");
    for (const identifier of [
      "bob@example.com",
      "BOB@Example.COM",
      "bob+tag@example.com",
      "robert@example.com",
      // Full-width letters fold to ASCII under NFKC.
      "ｂｏｂ@example.com",
    ]) {
      expect(dir.principalOfAclIdentifier(alice.userId, identifier)).toBe(
        bob.accountId
      );
    }
  });

  test("an invisible, unknown, shared, negative or anyone identifier is unknown", () => {
    const { alice, carol, dir, team } = world();
    ok(dir.addAddress("support@example.com", team));
    expect(dir.visiblePrincipals(alice.userId).map((p) => p.id)).not.toContain(
      carol.accountId
    );
    for (const identifier of [
      "carol@other.org",
      "nobody@example.com",
      "support@example.com",
      "-alice@example.com",
      "anyone",
    ]) {
      expect(dir.principalOfAclIdentifier(alice.userId, identifier)).toBeNull();
    }
  });

  test("SETACL's target is a visible User by their Primary Address alone", () => {
    const { alice, bob, dir } = world();
    ok(dir.addAddress("robert@example.com", bob.accountId));
    const target = { principalId: bob.accountId, userId: bob.userId };
    expect(dir.aclTarget(alice.userId, "BOB@Example.COM")).toEqual(target);
    expect(dir.aclTarget(alice.userId, "ｂｏｂ@example.com")).toEqual(target);
    for (const identifier of [
      "bob+tag@example.com",
      "robert@example.com",
      "carol@other.org",
      "-bob@example.com",
      "anyone",
    ]) {
      expect(dir.aclTarget(alice.userId, identifier)).toBeNull();
    }
  });
});

describe("IMAP account names", () => {
  test("another User's Personal Account by its owner's identifier, a Shared Account by its oldest Address", () => {
    const { alice, bob, dir, team } = world();
    ok(dir.grant(alice.userId, team, "reader"));
    ok(
      dir.setShareEdge(bob.accountId, alice.accountId, {
        kinds: ["Mailbox"],
        subscribed: true,
      })
    );
    const names = () =>
      dir
        .imapAccountNames(alice.userId)
        .toSorted((a, b) => a.kind.localeCompare(b.kind));
    expect(names()).toEqual([
      {
        accountId: bob.accountId,
        address: "bob@example.com",
        kind: "personal",
        name: expect.any(String),
      },
      { accountId: team, address: null, kind: "shared", name: "team" },
    ]);
    ok(dir.addAddress("Team@example.com", team));
    expect(names()[1]?.address).toBe("team@example.com");
    // Their own Personal Account is the Personal namespace, never listed here.
    ok(dir.grant(bob.userId, alice.accountId, "reader"));
    expect(dir.imapAccountNames(bob.userId).map((n) => n.accountId)).toEqual([
      alice.accountId,
    ]);
  });
});
