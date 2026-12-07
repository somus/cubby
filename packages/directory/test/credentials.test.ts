import { describe, expect, test } from "vitest";

import { hashSecret, newAppPassword } from "../src/crypto";
import { DAY, HOUR, ok, setup, tag } from "./helpers";

const H1 = "1".repeat(64);
const H2 = "2".repeat(64);

describe("app passwords", () => {
  test("verifyCredential returns the User, Grants and Roles", async () => {
    const { dir, user } = setup();
    const alice = user("alice");
    const team = ok(dir.createSharedAccount({ name: "t" }));
    ok(dir.grant(alice.userId, team.id, "reader"));
    const issued = await newAppPassword();
    const created = ok(
      dir.createAppPassword(alice.userId, "phone", issued.hash)
    );
    expect(created).toMatchObject({ label: "phone", lastUsedAt: null });
    const verified = ok(
      dir.verifyCredential(await hashSecret(issued.secret.toUpperCase()))
    );
    expect(verified.kind).toBe("appPassword");
    expect(verified.user.id).toBe(alice.userId);
    expect(verified.roles).toEqual({
      [alice.accountId]: "admin",
      [team.id]: "reader",
    });
    expect(verified.grants).toHaveLength(2);
    expect(tag(dir.createAppPassword("nope", "x", H2))).toBe("notFound");
  });

  test("a scope makes Roles a reader's and keeps only its Accounts", () => {
    const { dir, user, sound } = setup();
    const alice = user("alice");
    const bob = user("bob");
    const team = ok(dir.createSharedAccount({ name: "t" }));
    const other = ok(dir.createSharedAccount({ name: "o" }));
    ok(dir.grant(alice.userId, team.id, "member"));
    ok(dir.grant(alice.userId, other.id, "admin"));
    const BOOK = { kinds: ["AddressBook"], subscribed: true };
    ok(dir.setShareEdge(bob.accountId, alice.accountId, BOOK));
    const readOnly = ok(
      dir.createAppPassword(alice.userId, "agent", H1, {
        accountIds: null,
        readOnly: true,
      })
    );
    expect(readOnly).toMatchObject({ accountIds: null, readOnly: true });
    const limited = ok(
      dir.createAppPassword(alice.userId, "team", H2, {
        accountIds: [team.id, bob.accountId, team.id],
        readOnly: false,
      })
    );
    expect(limited.accountIds).toEqual([bob.accountId, team.id].toSorted());
    sound();

    const ro = ok(dir.verifyCredential(H1));
    expect(ro.scope).toEqual({ accountIds: null, allow: null, readOnly: true });
    expect(ro.roles).toEqual({
      [alice.accountId]: "reader",
      [other.id]: "reader",
      [team.id]: "reader",
    });
    expect(ro.grants.map((grant) => grant.role)).toEqual([
      "reader",
      "reader",
      "reader",
    ]);
    expect(ro.shares).toEqual({ [bob.accountId]: BOOK });

    const lim = ok(dir.verifyCredential(H2));
    expect(lim.roles).toEqual({ [team.id]: "member" });
    expect(lim.grants).toHaveLength(1);
    expect(lim.shares).toEqual({ [bob.accountId]: BOOK });

    // A Grant given after creation is not added; one taken away is gone from the scope too.
    const later = ok(dir.createSharedAccount({ name: "later" }));
    ok(dir.grant(alice.userId, later.id, "member"));
    ok(dir.revoke(alice.userId, team.id));
    expect(ok(dir.verifyCredential(H2)).roles).toEqual({});

    expect(
      dir
        .listAppPasswords(alice.userId)
        .map((p) => ({
          accountIds: p.accountIds,
          label: p.label,
          readOnly: p.readOnly,
        }))
        .toSorted((a, b) => a.label.localeCompare(b.label))
    ).toEqual([
      { accountIds: null, label: "agent", readOnly: true },
      { accountIds: limited.accountIds, label: "team", readOnly: false },
    ]);
  });

  test("allow is stored sorted, and the password keeps its Roles for each route to cap", () => {
    const { dir, user, sound } = setup();
    const alice = user("alice");
    const team = ok(dir.createSharedAccount({ name: "t" }));
    ok(dir.grant(alice.userId, team.id, "member"));
    const created = ok(
      dir.createAppPassword(alice.userId, "agent", H1, {
        accountIds: null,
        allow: ["mail:send", "read", "mail:organise", "read"],
        readOnly: false,
      })
    );
    const allow = ["mail:organise", "mail:send", "read"];
    expect(created).toMatchObject({ allow, readOnly: false });
    sound();
    const verified = ok(dir.verifyCredential(H1));
    expect(verified.scope).toEqual({
      accountIds: null,
      allow,
      readOnly: false,
    });
    expect(verified.roles).toEqual({
      [alice.accountId]: "admin",
      [team.id]: "member",
    });
    expect(dir.listAppPasswords(alice.userId)[0]).toMatchObject({
      allow,
      readOnly: false,
    });
  });

  test("allow names known Permissions, read among them unless mail:send alone, and never with readOnly", () => {
    const { dir, user } = setup();
    const alice = user("alice");
    const create = (allow: string[], readOnly = false) =>
      tag(
        dir.createAppPassword(alice.userId, "x", H1, {
          accountIds: null,
          allow,
          readOnly,
        })
      );
    expect(create(["read", "mail:everything"])).toBe("invalidArguments");
    expect(create([])).toBe("invalidArguments");
    expect(create(["mail:organise"])).toBe("invalidArguments");
    expect(create(["mail:send", "mail:compose"])).toBe("invalidArguments");
    expect(create(["read"], true)).toBe("invalidArguments");
    expect(create(["mail:send"], true)).toBe("invalidArguments");
    expect(dir.listAppPasswords(alice.userId)).toEqual([]);
    expect(create(["read"])).toBe("ok");
  });

  test("mail:send alone is the one allow without read, stored as it is", () => {
    const { dir, user } = setup();
    const alice = user("alice");
    const refused = dir.createAppPassword(alice.userId, "x", H2, {
      accountIds: null,
      allow: ["mail:compose", "mail:send"],
      readOnly: false,
    });
    expect(refused.isErr() && refused.error.description).toBe(
      "allow must include read, unless it is mail:send alone"
    );
    ok(
      dir.createAppPassword(alice.userId, "relay", H1, {
        accountIds: null,
        allow: ["mail:send", "mail:send"],
        readOnly: false,
      })
    );
    expect(ok(dir.verifyCredential(H1)).scope).toEqual({
      accountIds: null,
      allow: ["mail:send"],
      readOnly: false,
    });
    expect(dir.listAppPasswords(alice.userId)[0]).toMatchObject({
      allow: ["mail:send"],
    });
  });

  test("a stored Permission this build does not know grants nothing", () => {
    const { db, dir, user } = setup();
    const alice = user("alice");
    ok(
      dir.createAppPassword(alice.userId, "agent", H1, {
        accountIds: null,
        allow: ["read"],
        readOnly: false,
      })
    );
    const stored = (json: string) => {
      db.run("UPDATE app_passwords SET allowJson = ?", json);
      return ok(dir.verifyCredential(H1));
    };
    const later = stored('["mail:everything","read"]');
    expect(later.scope?.allow).toEqual(["read"]);
    expect(later.roles).toEqual({ [alice.accountId]: "admin" });
    expect(stored("{").scope?.allow).toEqual([]);
    expect(stored('"read"').scope?.allow).toEqual([]);
    expect(dir.listAppPasswords(alice.userId)[0]?.allow).toEqual([]);
  });

  test("an unscoped password and a session token carry no scope", () => {
    const { dir, user } = setup();
    const alice = user("alice");
    ok(dir.createAppPassword(alice.userId, "phone", H1));
    ok(dir.createSessionToken(alice.userId, H2));
    expect(ok(dir.verifyCredential(H1)).scope).toBeNull();
    expect(ok(dir.verifyCredential(H2)).scope).toBeNull();
    expect(dir.listAppPasswords(alice.userId)[0]).toMatchObject({
      accountIds: null,
      allow: null,
      readOnly: false,
    });
  });

  test("a scope names only Accounts its User reaches", () => {
    const { dir, user } = setup();
    const alice = user("alice");
    const bob = user("bob");
    const scope = (accountIds: string[]) =>
      tag(
        dir.createAppPassword(alice.userId, "x", H1, {
          accountIds,
          readOnly: false,
        })
      );
    expect(scope([bob.accountId])).toBe("invalidArguments");
    expect(scope([])).toBe("invalidArguments");
    expect(scope(Array.from({ length: 101 }, (_, i) => `a${i}`))).toBe(
      "invalidArguments"
    );
    expect(dir.listAppPasswords(alice.userId)).toEqual([]);
    expect(scope([alice.accountId])).toBe("ok");
  });

  test("last-used is stamped at most hourly", () => {
    const { clock, dir, user } = setup();
    const alice = user("alice");
    const { id } = ok(dir.createAppPassword(alice.userId, "phone", H1));
    const lastUsed = () =>
      dir.listAppPasswords(alice.userId).find((p) => p.id === id)?.lastUsedAt;
    const first = clock.now;
    ok(dir.verifyCredential(H1));
    expect(lastUsed()).toBe(first);
    clock.now += HOUR - 1;
    ok(dir.verifyCredential(H1));
    expect(lastUsed()).toBe(first);
    clock.now += 1;
    ok(dir.verifyCredential(H1));
    expect(lastUsed()).toBe(clock.now);
  });

  test("Basic auth needs an Address of the Personal Account as the username", () => {
    const { dir, user } = setup();
    const alice = user("alice");
    const bob = user("bob");
    ok(dir.addAddress("al@example.com", alice.accountId));
    ok(dir.createAppPassword(alice.userId, "phone", H1));
    ok(dir.createSessionToken(alice.userId, H2));
    expect(
      ok(dir.verifyCredential(H1, { basicUsername: "Alice@example.com" })).user
        .id
    ).toBe(alice.userId);
    expect(
      ok(dir.verifyCredential(H1, { basicUsername: "al+x@example.com" })).user
        .id
    ).toBe(alice.userId);
    expect(
      tag(dir.verifyCredential(H1, { basicUsername: "bob@example.com" }))
    ).toBe("notFound");
    expect(
      tag(dir.verifyCredential(H1, { basicUsername: "zed@example.com" }))
    ).toBe("notFound");
    // Session tokens are Bearer only.
    expect(
      tag(dir.verifyCredential(H2, { basicUsername: "alice@example.com" }))
    ).toBe("notFound");
    expect(bob.userId).not.toBe(alice.userId);
  });

  test("revocation and User deletion stop the password", () => {
    const { dir, user } = setup();
    const alice = user("alice");
    const bob = user("bob");
    const { id } = ok(dir.createAppPassword(alice.userId, "a", H1));
    ok(dir.createAppPassword(bob.userId, "b", H2));
    expect(tag(dir.revokeAppPassword(id, bob.userId))).toBe("notFound");
    ok(dir.revokeAppPassword(id, alice.userId));
    expect(tag(dir.verifyCredential(H1))).toBe("notFound");
    expect(tag(dir.revokeAppPassword(id))).toBe("notFound");
    ok(dir.deleteUser(bob.userId));
    expect(tag(dir.verifyCredential(H2))).toBe("notFound");
    // App passwords survive the soft delete and work again after undelete.
    ok(dir.undeleteAccount(bob.accountId));
    expect(ok(dir.verifyCredential(H2)).user.id).toBe(bob.userId);
  });
});

describe("revoking app passwords of an Account's grantees", () => {
  test("covers every User with a Grant and the owner of a Personal Account", () => {
    const { dir, user } = setup();
    const alice = user("alice");
    const bob = user("bob");
    const cat = user("cat");
    const team = ok(dir.createSharedAccount({ name: "t" }));
    ok(dir.grant(bob.userId, alice.accountId, "reader"));
    ok(dir.grant(cat.userId, team.id, "member"));
    for (const [i, u] of [alice, alice, bob, cat].entries()) {
      ok(dir.createAppPassword(u.userId, "p", String(i).repeat(64)));
    }
    expect(ok(dir.revokeAppPasswordsForAccountGrantees(alice.accountId))).toBe(
      3
    );
    expect(dir.listAppPasswords(cat.userId)).toHaveLength(1);
    expect(ok(dir.revokeAppPasswordsForAccountGrantees(team.id))).toBe(1);
    expect(ok(dir.revokeAppPasswordsForAccountGrantees(team.id))).toBe(0);
    expect(tag(dir.revokeAppPasswordsForAccountGrantees("nope"))).toBe(
      "notFound"
    );
  });
});

describe("session tokens", () => {
  test("30-day idle expiry, renewed on use at most hourly; logout deletes", () => {
    const { clock, dir, user } = setup();
    const alice = user("alice");
    expect(ok(dir.createSessionToken(alice.userId, H1)).expiresAt).toBe(
      clock.now + 30 * DAY
    );
    clock.now += 29 * DAY;
    expect(ok(dir.verifyCredential(H1)).kind).toBe("sessionToken");
    clock.now += 29 * DAY;
    ok(dir.verifyCredential(H1));
    clock.now += 30 * DAY;
    expect(tag(dir.verifyCredential(H1))).toBe("notFound");
    ok(dir.createSessionToken(alice.userId, H2));
    dir.deleteSessionToken(H2);
    expect(tag(dir.verifyCredential(H2))).toBe("notFound");
  });

  test("a deleted User gets no session token, app password or ws ticket", () => {
    const { dir, user } = setup();
    const alice = user("alice");
    ok(dir.deleteUser(alice.userId));
    expect(tag(dir.createSessionToken(alice.userId, H1))).toBe(
      "conflict:accountDisabled"
    );
    expect(tag(dir.createAppPassword(alice.userId, "p", H1))).toBe(
      "conflict:accountDisabled"
    );
    expect(tag(dir.createWsTicket(alice.userId, "t"))).toBe(
      "conflict:accountDisabled"
    );
    expect(tag(dir.createAppPassword("nope", "p", H1))).toBe("notFound");
    expect(tag(dir.createSessionToken("nope", H1))).toBe("notFound");
  });
});

describe("ws tickets and share tokens", () => {
  test("a ws ticket works once within 60 s", () => {
    const { clock, dir, user } = setup();
    const alice = user("alice");
    ok(dir.createWsTicket(alice.userId, "t1"));
    expect(ok(dir.consumeWsTicket("t1"))).toEqual({ userId: alice.userId });
    expect(tag(dir.consumeWsTicket("t1"))).toBe("notFound");
    ok(dir.createWsTicket(alice.userId, "t2"));
    clock.now += 60_000;
    expect(tag(dir.consumeWsTicket("t2"))).toBe("notFound");
    expect(tag(dir.createWsTicket("nope", "t3"))).toBe("notFound");
  });

  test("a Share has one token: a new post replaces the token and expiry", () => {
    const { clock, db, dir, user } = setup();
    const alice = user("alice");
    const share = {
      accountId: alice.accountId,
      expiresAt: clock.now + 1000,
      shareId: "s1",
      token: "old",
    };
    ok(dir.putShareToken(share));
    ok(
      dir.putShareToken({ ...share, expiresAt: clock.now + 9000, token: "new" })
    );
    expect(tag(dir.resolveShareToken("old"))).toBe("notFound");
    expect(ok(dir.resolveShareToken("new")).expiresAt).toBe(clock.now + 9000);
    expect(db.exec("SELECT count(*) AS n FROM share_tokens")).toEqual([
      { n: 1 },
    ]);
  });

  test("share tokens resolve until expiry and follow updates and deletes", () => {
    const { clock, dir, user } = setup();
    const alice = user("alice");
    const share = {
      accountId: alice.accountId,
      expiresAt: clock.now + 1000,
      shareId: "s1",
      token: "tok",
    };
    ok(dir.putShareToken(share));
    expect(ok(dir.resolveShareToken("tok"))).toEqual({
      ...share,
      generation: 0,
      locationHint: null,
      placed: false,
    });
    ok(dir.putShareToken({ ...share, expiresAt: clock.now + 5000 }));
    clock.now += 2000;
    expect(ok(dir.resolveShareToken("tok")).expiresAt).toBe(
      share.expiresAt + 4000
    );
    dir.deleteShareToken("tok");
    expect(tag(dir.resolveShareToken("tok"))).toBe("notFound");
    expect(tag(dir.putShareToken({ ...share, accountId: "nope" }))).toBe(
      "notFound"
    );
  });
});
