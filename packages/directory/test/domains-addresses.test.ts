import { describe, expect, test } from "vitest";

import { ok, setup, tag } from "./helpers";

describe("domains", () => {
  test("addDomain stores punycode and refuses duplicates", () => {
    const { dir } = setup();
    const added = ok(dir.addDomain("Bücher.example", "z1"));
    expect(added).toMatchObject({
      name: "xn--bcher-kva.example",
      status: "planned",
      zoneId: "z1",
    });
    expect(tag(dir.addDomain("xn--bcher-kva.example", "z1"))).toBe(
      "conflict:duplicateDomain"
    );
    expect(tag(dir.addDomain("not a host", "z1"))).toBe("invalidArguments");
    expect(ok(dir.findDomain("BÜCHER.example")).id).toBe(added.id);
  });

  test("steps follow the state machine and record results", () => {
    const { clock, dir } = setup();
    const { id } = ok(dir.addDomain("example.com", "z"));
    expect(tag(dir.recordDomainStep(id, { name: "x", status: "ready" }))).toBe(
      "invalidArguments"
    );
    ok(dir.recordDomainStep(id, { name: "routingDns", status: "routing" }));
    const failed = ok(
      dir.recordDomainStep(id, {
        error: "timeout",
        name: "routingPoll",
        status: "routing",
      })
    );
    expect(failed).toMatchObject({ lastError: "timeout", status: "routing" });
    expect(failed.stepResults.routingPoll).toEqual({
      at: clock.now,
      error: "timeout",
      ok: false,
    });
    ok(
      dir.recordDomainStep(id, {
        detail: { rule: "r1" },
        name: "catchAll",
        status: "routed",
      })
    );
    const sending = ok(
      dir.setDomainSending(id, {
        dkimSelector: "cf2024-1",
        returnPathDomain: "cf-bounce.example.com",
        sendingSubdomainId: "s",
      })
    );
    expect(sending).toMatchObject({
      dkimSelector: "cf2024-1",
      eventSubscriptionId: null,
      sendingSubdomainId: "s",
    });
    expect(
      ok(dir.setDomainSending(id, { eventSubscriptionId: "e" }))
    ).toMatchObject({ dkimSelector: "cf2024-1", eventSubscriptionId: "e" });
    expect(
      ok(dir.setDomainCreatedRecords(id, [{ id: "r", type: "MX" }]))
        .createdRecords
    ).toEqual([{ id: "r", type: "MX" }]);
    ok(
      dir.recordDomainStep(id, { name: "sendingSubdomain", status: "sending" })
    );
    ok(dir.recordDomainStep(id, { name: "ready", status: "ready" }));
    const drift = ok(dir.recordDomainCheck(id, "MX changed"));
    expect(drift).toMatchObject({
      lastCheckedAt: clock.now,
      lastError: "MX changed",
      status: "degraded",
      statusBeforeDegraded: "ready",
    });
    expect(ok(dir.recordDomainCheck(id, null))).toMatchObject({
      lastError: null,
      status: "ready",
      statusBeforeDegraded: null,
    });
    ok(dir.recordDomainStep(id, { name: "ready", status: "ready" }));
    expect(dir.listDomains().map((d) => d.status)).toEqual(["ready"]);
  });

  test("degraded remembers the status it came from and is judged by it", () => {
    const { dir, domain, sound } = setup();
    const team = ok(dir.createSharedAccount({ name: "t" })).id;
    // A Domain still routing cannot degrade, so it never takes Addresses.
    const routing = domain("routing.com", "routing");
    expect(ok(dir.recordDomainCheck(routing, "no MX"))).toMatchObject({
      lastError: "no MX",
      status: "routing",
      statusBeforeDegraded: null,
    });
    expect(
      tag(dir.recordDomainStep(routing, { name: "x", status: "degraded" }))
    ).toBe("invalidArguments");
    expect(tag(dir.addAddress("a@routing.com", team))).toBe(
      "conflict:domainNotRouted"
    );
    // Degraded from routed: Addresses still work; it cannot jump to ready, only resume to sending.
    const routed = domain("routed.com", "routed");
    ok(dir.recordDomainCheck(routed, "catch-all rule changed"));
    ok(dir.addAddress("a@routed.com", team));
    expect(
      tag(dir.recordDomainStep(routed, { name: "ready", status: "ready" }))
    ).toBe("invalidArguments");
    expect(
      ok(
        dir.recordDomainStep(routed, {
          name: "sendingSubdomain",
          status: "sending",
        })
      )
    ).toMatchObject({
      status: "sending",
      statusBeforeDegraded: null,
    });
    // Degraded from ready may return to ready through a step.
    const ready = domain("ready.com", "ready");
    ok(dir.recordDomainCheck(ready, "DKIM missing"));
    ok(dir.recordDomainCheck(ready, "DKIM still missing"));
    expect(ok(dir.getDomain(ready)).statusBeforeDegraded).toBe("ready");
    expect(
      ok(dir.recordDomainStep(ready, { name: "ready", status: "ready" })).status
    ).toBe("ready");
    sound();
  });

  test("a step recorded with an error keeps the current status", () => {
    const { dir } = setup();
    const { id } = ok(dir.addDomain("example.com", "z"));
    ok(dir.recordDomainStep(id, { name: "routingDns", status: "routing" }));
    const failed = ok(
      dir.recordDomainStep(id, {
        error: "2008",
        name: "catchAll",
        status: "routed",
      })
    );
    expect(failed).toMatchObject({ lastError: "2008", status: "routing" });
    expect(failed.stepResults.catchAll).toMatchObject({
      error: "2008",
      ok: false,
    });
  });

  test("removal needs the removing status and no Addresses", () => {
    const { dir, domain, user } = setup();
    const id = domain();
    user("alice");
    expect(tag(dir.removeDomain(id))).toBe("conflict:domainInUse");
    ok(dir.recordDomainStep(id, { name: "teardown", status: "removing" }));
    expect(
      tag(
        dir.addAddress(
          "bob@example.com",
          ok(dir.createSharedAccount({ name: "t" })).id
        )
      )
    ).toBe("conflict:domainNotRouted");
    expect(tag(dir.removeDomain(id))).toBe("conflict:domainInUse");
    const empty = domain("empty.com");
    ok(dir.recordDomainStep(empty, { name: "teardown", status: "removing" }));
    ok(dir.removeDomain(empty));
    expect(tag(dir.getDomain(empty))).toBe("notFound");
  });

  test("the Catch-all receives unknown local parts unless its Account is deleted", () => {
    const { dir, domain, sound, user } = setup();
    const id = domain();
    const alice = user("alice");
    const team = ok(dir.createSharedAccount({ name: "t" }));
    expect(tag(dir.resolveRecipient("nobody@example.com"))).toBe("notFound");
    expect(tag(dir.setCatchAll(id, "nope"))).toBe("notFound");
    ok(dir.setCatchAll(id, team.id));
    expect(ok(dir.resolveRecipient("Nobody+x@Example.com"))).toMatchObject({
      accountId: team.id,
      catchAll: true,
    });
    expect(ok(dir.resolveRecipient("alice+tag@example.com"))).toMatchObject({
      accountId: alice.accountId,
      catchAll: false,
      settings: {},
      usageBytes: 0,
    });
    ok(dir.markAccountDisabled(team.id));
    expect(tag(dir.resolveRecipient("nobody@example.com"))).toBe("notFound");
    expect(tag(dir.setCatchAll(id, team.id))).toBe("conflict:accountDisabled");
    ok(dir.setCatchAll(id, null));
    sound();
  });
});

describe("addresses", () => {
  test("addAddress normalizes and is unique server-wide", () => {
    const { dir, sound, user } = setup();
    const alice = user("alice");
    expect(tag(dir.addAddress("al+x@example.com", alice.accountId))).toBe(
      "invalidArguments"
    );
    expect(tag(dir.createUser({ address: "bob+x@example.com" }))).toBe(
      "invalidArguments"
    );
    const added = ok(dir.addAddress("Al@EXAMPLE.com", alice.accountId));
    expect(added).toMatchObject({
      accountId: alice.accountId,
      address: "al@example.com",
      localPart: "al",
    });
    expect(tag(dir.addAddress("al@example.com", alice.accountId))).toBe(
      "conflict:duplicateAddress"
    );
    expect(tag(dir.addAddress("x@example.com", "nope"))).toBe("notFound");
    expect(ok(dir.getAddress("AL@example.com")).address).toBe("al@example.com");
    // Admin lookups take the stored Address exactly; only recipients and login names drop a tag.
    expect(tag(dir.getAddress("al+x@example.com"))).toBe("notFound");
    expect(tag(dir.removeAddress("al+x@example.com"))).toBe("notFound");
    expect(ok(dir.resolveRecipient("AL+x@example.com")).accountId).toBe(
      alice.accountId
    );
    expect(dir.listAddresses({ domainId: added.domainId })).toHaveLength(2);
    expect(dir.listAddresses()).toHaveLength(2);
    sound();
  });

  test("a Personal Account keeps its last Address and the primary re-points", () => {
    const { db, dir, sound, user } = setup();
    const alice = user("alice");
    const team = ok(dir.createSharedAccount({ name: "t" }));
    expect(tag(dir.removeAddress("alice@example.com"))).toBe(
      "conflict:lastAddress"
    );
    expect(tag(dir.moveAddress("alice@example.com", team.id))).toBe(
      "conflict:lastAddress"
    );
    ok(dir.addAddress("a2@example.com", alice.accountId));
    const moved = ok(dir.moveAddress("alice@example.com", team.id));
    expect(moved.fromAccountId).toBe(alice.accountId);
    expect(moved.address.accountId).toBe(team.id);
    expect(ok(dir.getUser(alice.userId)).primaryAddress).toBe("a2@example.com");
    sound();
    ok(dir.removeAddress("alice@example.com"));
    expect(tag(dir.removeAddress("alice@example.com"))).toBe("notFound");
    expect(
      db.exec(
        "SELECT count(*) AS n FROM addresses WHERE accountId = ?",
        team.id
      )
    ).toEqual([{ n: 0 }]);
    sound();
  });

  test("moving to the same Account is a no-op and a deleted target is refused", () => {
    const { dir, user } = setup();
    const alice = user("alice");
    const team = ok(dir.createSharedAccount({ name: "t" }));
    ok(dir.addAddress("a2@example.com", alice.accountId));
    expect(
      ok(dir.moveAddress("a2@example.com", alice.accountId)).fromAccountId
    ).toBe(alice.accountId);
    ok(dir.markAccountDisabled(team.id));
    expect(tag(dir.moveAddress("a2@example.com", team.id))).toBe(
      "conflict:accountDisabled"
    );
    expect(tag(dir.addAddress("a3@example.com", team.id))).toBe(
      "conflict:accountDisabled"
    );
    expect(tag(dir.moveAddress("a2@example.com", "nope"))).toBe("notFound");
  });
});
