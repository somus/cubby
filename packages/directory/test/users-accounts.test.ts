import { describe, expect, test } from "vitest";

import { migrate } from "../src/migrations";
import { DAY, ok, setup, tag } from "./helpers";

describe("users", () => {
  test("createUser makes the Personal Account and Primary Address atomically", () => {
    const { dir, domain, sound } = setup();
    domain();
    const { account, user } = ok(
      dir.createUser({
        address: "Alice@Example.com",
        displayName: "Alice",
        isOperator: true,
        kind: "agent",
      })
    );
    expect(user).toMatchObject({
      disabled: false,
      externalIdentity: "alice@example.com",
      isOperator: true,
      kind: "agent",
      personalAccountId: account.id,
      primaryAddress: "alice@example.com",
    });
    expect(user.id).toMatch(/^[a-z2-7]{26}$/u);
    expect(account).toMatchObject({
      displayName: "Alice",
      kind: "personal",
      ownerUserId: user.id,
    });
    expect(
      dir.listAddresses({ accountId: account.id }).map((a) => a.address)
    ).toEqual(["alice@example.com"]);
    expect(ok(dir.findUserByExternalIdentity("ALICE@example.com")).id).toBe(
      user.id
    );
    sound();
  });

  test("a failed createUser leaves nothing behind", () => {
    const { db, dir, domain, user } = setup();
    user("alice");
    expect(tag(dir.createUser({ address: "alice@example.com" }))).toBe(
      "conflict:duplicateAddress"
    );
    expect(
      tag(
        dir.createUser({
          address: "bob@example.com",
          externalIdentity: "Alice@Example.com",
        })
      )
    ).toBe("conflict:duplicateExternalIdentity");
    expect(tag(dir.createUser({ address: "bob@nowhere.com" }))).toBe(
      "notFound"
    );
    domain("planned.com", "planned");
    expect(tag(dir.createUser({ address: "bob@planned.com" }))).toBe(
      "conflict:domainNotRouted"
    );
    expect(tag(dir.createUser({ address: "jürgen@example.com" }))).toBe(
      "invalidArguments"
    );
    expect(db.exec("SELECT count(*) AS n FROM users")).toEqual([{ n: 1 }]);
    expect(db.exec("SELECT count(*) AS n FROM accounts")).toEqual([{ n: 1 }]);
  });

  test("updateUser patches fields and keeps external identities unique", () => {
    const { dir, user } = setup();
    const a = user("alice");
    user("bob");
    expect(
      ok(
        dir.updateUser(a.userId, {
          displayName: "A",
          externalIdentity: "A@IdP.com",
          isOperator: true,
        })
      )
    ).toMatchObject({
      displayName: "A",
      externalIdentity: "a@idp.com",
      isOperator: true,
    });
    expect(
      tag(dir.updateUser(a.userId, { externalIdentity: "bob@example.com" }))
    ).toBe("conflict:duplicateExternalIdentity");
    expect(tag(dir.updateUser("nope", {}))).toBe("notFound");
  });

  test("deleteUser disables the Personal Account, removes Grants and undelete restores them", () => {
    const { clock, db, dir, sound, user } = setup();
    const alice = user("alice");
    const bob = user("bob");
    const team = ok(dir.createSharedAccount({ name: "support" }));
    ok(dir.grant(alice.userId, team.id, "member"));
    ok(dir.grant(bob.userId, alice.accountId, "reader"));
    ok(
      dir.putShareToken({
        accountId: alice.accountId,
        expiresAt: clock.now + 30 * DAY,
        shareId: "s1",
        token: "t1",
      })
    );
    ok(
      dir.recordOutbound({
        accountId: alice.accountId,
        providerMessageId: "m1",
        recipient: "x@y.z",
        submissionId: "sub",
      })
    );
    ok(dir.createSessionToken(alice.userId, "h".repeat(64)));

    const deleted = ok(dir.deleteUser(alice.userId));
    expect(deleted).toMatchObject({
      disabled: true,
      eraseAfter: clock.now + 30 * DAY,
    });
    expect(db.exec("SELECT count(*) AS n FROM grants")).toEqual([{ n: 0 }]);
    expect(db.exec("SELECT count(*) AS n FROM share_tokens")).toEqual([
      { n: 1 },
    ]);
    expect(tag(dir.resolveShareToken("t1"))).toBe("notFound");
    expect(db.exec("SELECT count(*) AS n FROM outbound")).toEqual([{ n: 0 }]);
    expect(db.exec("SELECT count(*) AS n FROM session_tokens")).toEqual([
      { n: 0 },
    ]);
    expect(tag(dir.resolveRecipient("alice@example.com"))).toBe("notFound");
    expect(tag(dir.findUserByExternalIdentity("alice@example.com"))).toBe(
      "notFound"
    );
    expect(ok(dir.getUser(alice.userId)).disabled).toBe(true);
    expect(tag(dir.deleteUser(alice.userId))).toBe("conflict:accountDisabled");
    expect(tag(dir.grant(bob.userId, alice.accountId, "admin"))).toBe(
      "conflict:accountDisabled"
    );
    sound();

    clock.now += 10 * DAY;
    ok(dir.undeleteAccount(alice.accountId));
    expect(
      dir
        .listGrantsForUser(alice.userId)
        .map((g) => [g.accountId, g.role, g.implicit])
    ).toEqual([
      [alice.accountId, "admin", true],
      [team.id, "member", false],
    ]);
    expect(
      dir.listGrantsForAccount(alice.accountId).map((g) => [g.userId, g.role])
    ).toEqual([
      [alice.userId, "admin"],
      [bob.userId, "reader"],
    ]);
    expect(ok(dir.resolveRecipient("alice@example.com")).accountId).toBe(
      alice.accountId
    );
    expect(ok(dir.resolveShareToken("t1")).shareId).toBe("s1");
    sound();
  });

  test("a Grant whose other side is still deleted returns with that side", () => {
    const { dir, sound, user } = setup();
    const alice = user("alice");
    const team = ok(dir.createSharedAccount({ name: "support" }));
    ok(dir.grant(alice.userId, team.id, "admin"));
    ok(dir.markAccountDisabled(team.id));
    ok(dir.deleteUser(alice.userId));
    ok(dir.undeleteAccount(team.id));
    expect(dir.listGrantsForAccount(team.id)).toEqual([]);
    ok(dir.undeleteAccount(alice.accountId));
    expect(dir.listGrantsForAccount(team.id).map((g) => g.userId)).toEqual([
      alice.userId,
    ]);
    sound();
  });
});

describe("accounts", () => {
  test("Shared Accounts: create, settings merge, display name, hold, trace", () => {
    const { clock, dir } = setup();
    dir.setSetting("placement.defaultLocationHint", "weur", null);
    const team = ok(
      dir.createSharedAccount({ displayName: "Support", name: "support" })
    );
    expect(team).toMatchObject({
      kind: "shared",
      locationHint: "weur",
      ownerUserId: null,
    });
    expect(
      ok(dir.createSharedAccount({ locationHint: "enam", name: "x" }))
        .locationHint
    ).toBe("enam");
    expect(tag(dir.createSharedAccount({ name: " " }))).toBe(
      "invalidArguments"
    );
    expect(ok(dir.setAccountSettings(team.id, { quota: 5, undo: 10 }))).toEqual(
      { quota: 5, undo: 10 }
    );
    expect(
      ok(dir.setAccountSettings(team.id, { quota: null, share: 3 }))
    ).toEqual({ share: 3, undo: 10 });
    expect(ok(dir.setAccountDisplayName(team.id, "Help")).displayName).toBe(
      "Help"
    );
    expect(ok(dir.setHold(team.id, true)).hold).toBe(true);
    expect(ok(dir.setTrace(team.id, clock.now + DAY)).traceUntil).toBe(
      clock.now + DAY
    );
    expect(tag(dir.setTrace(team.id, clock.now + DAY + 1))).toBe(
      "invalidArguments"
    );
    expect(tag(dir.setHold("nope", true))).toBe("notFound");
  });

  test("a Personal Account is only deleted with its User", () => {
    const { dir, user } = setup();
    const alice = user("alice");
    expect(tag(dir.markAccountDisabled(alice.accountId))).toBe(
      "conflict:personalAccount"
    );
  });

  test("usage snapshots ignore stale updates", () => {
    const { dir } = setup();
    const team = ok(dir.createSharedAccount({ name: "t" }));
    ok(dir.updateUsage(team.id, 100, 5));
    ok(dir.updateUsage(team.id, 50, 4));
    expect(ok(dir.getAccount(team.id))).toMatchObject({
      usageBytes: 100,
      usageUpdatedAt: 5,
    });
    expect(tag(dir.updateUsage("nope", 1, 1))).toBe("notFound");
  });

  test("erasure waits for eraseAfter and hold, then removes the User and Account", () => {
    const { clock, db, dir, sound, user } = setup();
    const alice = user("alice");
    ok(dir.createAppPassword(alice.userId, "phone", "a".repeat(64)));
    ok(
      dir.putShareToken({
        accountId: alice.accountId,
        expiresAt: clock.now + 10 * DAY,
        shareId: "s1",
        token: "t1",
      })
    );
    ok(dir.deleteUser(alice.userId, { eraseAfterMs: DAY }));
    expect(dir.dueErasures()).toEqual([]);
    expect(dir.hasDueErasure()).toBe(false);
    expect(tag(dir.eraseAccount(alice.accountId))).toBe("forbidden");
    clock.now += DAY;
    ok(dir.setHold(alice.accountId, true));
    expect(dir.dueErasures()).toEqual([]);
    expect(dir.hasDueErasure()).toBe(false);
    ok(dir.setHold(alice.accountId, false));
    expect(dir.dueErasures()).toEqual([alice.accountId]);
    expect(dir.hasDueErasure()).toBe(true);
    expect(tag(dir.undeleteAccount(alice.accountId))).toBe("forbidden");
    expect(tag(dir.eraseAccount(alice.accountId))).toBe("forbidden");
    ok(dir.beginErasure(alice.accountId));
    ok(dir.eraseAccount(alice.accountId));
    for (const table of [
      "users",
      "accounts",
      "addresses",
      "app_passwords",
      "share_tokens",
    ]) {
      expect(db.exec(`SELECT count(*) AS n FROM ${table}`)).toEqual([{ n: 0 }]);
    }
    sound();
  });

  test("once erasure began, hold and undelete are refused and erasure finishes", () => {
    const { clock, dir, sound } = setup();
    const team = ok(dir.createSharedAccount({ name: "t" }));
    ok(dir.markAccountDisabled(team.id, { eraseAfterMs: DAY }));
    expect(tag(dir.beginErasure(team.id))).toBe("forbidden");
    clock.now += DAY;
    ok(dir.setHold(team.id, true));
    expect(tag(dir.beginErasure(team.id))).toBe("forbidden");
    ok(dir.setHold(team.id, false));
    expect(ok(dir.beginErasure(team.id)).erasing).toBe(true);
    ok(dir.beginErasure(team.id));
    expect(tag(dir.setHold(team.id, true))).toBe("conflict:accountErasing");
    expect(tag(dir.undeleteAccount(team.id))).toBe("conflict:accountErasing");
    // A resumed job still finds it.
    expect(dir.dueErasures()).toEqual([team.id]);
    expect(dir.hasDueErasure()).toBe(true);
    sound();
    ok(dir.eraseAccount(team.id));
    expect(tag(dir.getAccount(team.id))).toBe("notFound");
    sound();
  });

  test("eraseAccount proceeds when a hold was set after erasure began", () => {
    const { clock, db, dir } = setup();
    const team = ok(dir.createSharedAccount({ name: "t" }));
    ok(dir.markAccountDisabled(team.id, { eraseAfterMs: 0 }));
    clock.now += 1;
    ok(dir.beginErasure(team.id));
    // A hold written behind the store's back (for example a restored row) does not stop it.
    db.run("UPDATE accounts SET hold = 1 WHERE id = ?", team.id);
    ok(dir.eraseAccount(team.id));
  });

  test("a held Account can be undeleted after its window", () => {
    const { clock, dir } = setup();
    const team = ok(dir.createSharedAccount({ name: "t" }));
    ok(dir.markAccountDisabled(team.id, { eraseAfterMs: 0 }));
    ok(dir.setHold(team.id, true));
    clock.now += DAY;
    expect(ok(dir.undeleteAccount(team.id)).disabled).toBe(false);
    expect(tag(dir.undeleteAccount(team.id))).toBe(
      "conflict:accountNotDeleted"
    );
  });

  test("the erasure delay comes from settings and a negative override is refused", () => {
    const { clock, dir } = setup();
    dir.setSetting("retention.erasureDays", 2, null);
    const team = ok(dir.createSharedAccount({ name: "t" }));
    expect(tag(dir.markAccountDisabled(team.id, { eraseAfterMs: -1 }))).toBe(
      "invalidArguments"
    );
    expect(ok(dir.markAccountDisabled(team.id)).eraseAfter).toBe(
      clock.now + 2 * DAY
    );
  });
});

describe("placement", () => {
  test("a new Account is unplaced until its first use is recorded, once", () => {
    const { clock, dir, user } = setup();
    const alice = user("alice");
    const team = ok(dir.createSharedAccount({ name: "team" }));
    for (const id of [alice.accountId, team.id]) {
      expect(ok(dir.getAccount(id))).toMatchObject({
        generation: 0,
        placement: null,
      });
    }
    const first = { at: clock.now, colo: "MRS", continent: "AS", via: "jmap" };
    expect(ok(dir.recordPlacement(alice.accountId, first)).placement).toEqual(
      first
    );
    // A later use, from anywhere, leaves the first record.
    expect(
      ok(
        dir.recordPlacement(alice.accountId, {
          at: clock.now + 1,
          colo: "SIN",
          continent: "AS",
          via: "delivery",
        })
      ).placement
    ).toEqual(first);
    expect(tag(dir.recordPlacement("nope", first))).toBe("notFound");
  });

  test("a move repoints the generation, hint and placement, never backwards", () => {
    const { clock, dir, user } = setup();
    const { accountId } = user("bob");
    const moved = {
      at: clock.now,
      colo: null,
      continent: null,
      locationHint: "weur",
      via: "move",
    };
    expect(ok(dir.repointAccount(accountId, 2, moved))).toMatchObject({
      generation: 2,
      locationHint: "weur",
      placement: { at: clock.now, colo: null, continent: null, via: "move" },
    });
    // A repeat of the same repoint changes nothing.
    expect(ok(dir.repointAccount(accountId, 2, moved)).generation).toBe(2);
    expect(tag(dir.repointAccount(accountId, 1, moved))).toBe(
      "conflict:staleGeneration"
    );
  });

  test("only an unplaced Account takes a new hint", () => {
    const { clock, dir, user } = setup();
    const { accountId } = user("carol");
    expect(ok(dir.setUnplacedHint(accountId, "apac")).locationHint).toBe(
      "apac"
    );
    ok(
      dir.recordPlacement(accountId, {
        at: clock.now,
        colo: null,
        continent: null,
        via: "delivery",
      })
    );
    expect(tag(dir.setUnplacedHint(accountId, "weur"))).toBe(
      "conflict:accountPlaced"
    );
  });

  test("v2 counts Accounts created before placement tracking as placed", () => {
    const { db, dir, user } = setup();
    const { accountId } = user("dave");
    // Back to v1: the placement columns, the v3 and v4 indexes, v5's share_edges and the scope
    // columns of v6 and v7 did not exist, and v4 had not yet dropped accounts_erase.
    for (const column of ["readOnly", "accountIdsJson", "allowJson"]) {
      db.run(`ALTER TABLE app_passwords DROP COLUMN ${column}`);
    }
    db.run("DROP TABLE share_edges");
    for (const index of [
      "accounts_suspended",
      "domains_degraded",
      "users_operators",
      "accounts_erasing",
      "accounts_due",
      "domains_routing",
    ]) {
      db.run(`DROP INDEX ${index}`);
    }
    db.run(
      "CREATE INDEX accounts_erase ON accounts (eraseAfter) WHERE disabled = 1"
    );
    for (const column of [
      "generation",
      "placedAt",
      "placedColo",
      "placedContinent",
      "placedVia",
    ]) {
      db.run(`ALTER TABLE accounts DROP COLUMN ${column}`);
    }
    db.run("UPDATE meta SET value = 1 WHERE key = 'schema_version'");
    migrate(db);
    const account = ok(dir.getAccount(accountId));
    expect(account.generation).toBe(0);
    expect(account.placement).toEqual({
      at: account.createdAt,
      colo: null,
      continent: null,
      via: "unrecorded",
    });
  });
});
