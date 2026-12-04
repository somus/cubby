import { describe, expect, test } from "vitest";

import { ok, setup, tag } from "./helpers";

describe("grants", () => {
  test("grant creates, then patches the Role; revoke removes", () => {
    const { dir, sound, user } = setup();
    const alice = user("alice");
    const bob = user("bob");
    const created = ok(dir.grant(bob.userId, alice.accountId, "reader"));
    expect(created).toMatchObject({
      created: true,
      grant: { implicit: false, role: "reader" },
    });
    const patched = ok(dir.grant(bob.userId, alice.accountId, "admin"));
    expect(patched).toMatchObject({
      created: false,
      grant: { id: created.grant.id, role: "admin" },
    });
    expect(
      dir.listGrantsForUser(bob.userId).map((g) => [g.accountId, g.role])
    ).toEqual([
      [bob.accountId, "admin"],
      [alice.accountId, "admin"],
    ]);
    ok(dir.revoke(bob.userId, alice.accountId));
    expect(tag(dir.revoke(bob.userId, alice.accountId))).toBe("notFound");
    expect(dir.listGrantsForAccount(alice.accountId)).toEqual([
      {
        accountId: alice.accountId,
        id: null,
        implicit: true,
        role: "admin",
        userId: alice.userId,
      },
    ]);
    sound();
  });

  test("the owner's Grant is implicit: never stored, never revoked", () => {
    const { db, dir, user } = setup();
    const alice = user("alice");
    expect(tag(dir.grant(alice.userId, alice.accountId, "reader"))).toBe(
      "conflict:ownerGrant"
    );
    expect(tag(dir.revoke(alice.userId, alice.accountId))).toBe(
      "conflict:ownerGrant"
    );
    expect(db.exec("SELECT count(*) AS n FROM grants")).toEqual([{ n: 0 }]);
  });

  test("unknown Users and Accounts are refused", () => {
    const { dir, user } = setup();
    const alice = user("alice");
    expect(tag(dir.grant("nope", alice.accountId, "reader"))).toBe("notFound");
    expect(tag(dir.grant(alice.userId, "nope", "reader"))).toBe("notFound");
    expect(dir.listGrantsForUser("nope")).toEqual([]);
    expect(dir.listGrantsForAccount("nope")).toEqual([]);
  });

  test("soft caps per Account and per User come from settings", () => {
    const { dir, sound, user } = setup();
    dir.setSetting("grants.maxPerAccount", 2, null);
    dir.setSetting("grants.maxPerUser", 1, null);
    const team = ok(dir.createSharedAccount({ name: "t" }));
    const other = ok(dir.createSharedAccount({ name: "o" }));
    const [a, b, c] = ["a", "b", "c"].map((name) => user(name));
    if (!(a && b && c)) {
      throw new Error("setup");
    }
    ok(dir.grant(a.userId, team.id, "member"));
    ok(dir.grant(b.userId, team.id, "member"));
    expect(tag(dir.grant(c.userId, team.id, "member"))).toBe(
      "conflict:grantCap"
    );
    expect(tag(dir.grant(a.userId, other.id, "member"))).toBe(
      "conflict:grantCap"
    );
    // Changing the Role of an existing Grant is not capped.
    ok(dir.grant(a.userId, team.id, "admin"));
    sound();
  });

  test("undelete restores remembered Grants even past the caps", () => {
    const { dir, sound, user } = setup();
    const team = ok(dir.createSharedAccount({ name: "t" }));
    const a = user("a");
    const b = user("b");
    ok(dir.grant(a.userId, team.id, "member"));
    ok(dir.markAccountDisabled(team.id));
    dir.setSetting("grants.maxPerAccount", 0, null);
    dir.setSetting("grants.maxPerUser", 0, null);
    expect(tag(dir.grant(b.userId, a.accountId, "reader"))).toBe(
      "conflict:grantCap"
    );
    ok(dir.undeleteAccount(team.id));
    expect(dir.listGrantsForAccount(team.id).map((g) => g.userId)).toEqual([
      a.userId,
    ]);
    sound();
  });

  test("the last admin Grant on a Shared Account may be removed", () => {
    const { dir, user } = setup();
    const alice = user("alice");
    const team = ok(dir.createSharedAccount({ name: "t" }));
    ok(dir.grant(alice.userId, team.id, "admin"));
    ok(dir.revoke(alice.userId, team.id));
    expect(dir.listGrantsForAccount(team.id)).toEqual([]);
  });
});
