import { describe, expect, test } from "vitest";

import { idempotencyFingerprint } from "../src/crypto";
import { DAY, ok, setup, tag } from "./helpers";

/** One reservation against one ceiling, through `reserveSends`. */
const reserveSend = (
  dir: ReturnType<typeof setup>["dir"],
  scope: "domain" | "server",
  key: string,
  count: number,
  limit: number
) =>
  dir
    .reserveSends([{ count, key, limit, scope }])
    .map(({ counts, day }) => ({ count: counts[0] ?? 0, day }));

describe("outbound and send counters", () => {
  test("outbound rows resolve to the Account for 14 days", () => {
    const { clock, dir, user } = setup();
    const alice = user("alice");
    for (const recipient of ["B@x.com", "a@x.com"]) {
      ok(
        dir.recordOutbound({
          accountId: alice.accountId,
          providerMessageId: "m1",
          recipient,
          submissionId: "s1",
        })
      );
    }
    expect(ok(dir.resolveOutbound("m1"))).toEqual({
      accountId: alice.accountId,
      generation: 0,
      locationHint: null,
      placed: false,
      recipients: ["a@x.com", "b@x.com"],
      submissionId: "s1",
    });
    expect(
      tag(
        dir.recordOutbound({
          accountId: "nope",
          providerMessageId: "m",
          recipient: "r",
          submissionId: "s",
        })
      )
    ).toBe("notFound");
    clock.now += 14 * DAY;
    expect(tag(dir.resolveOutbound("m1"))).toBe("notFound");
  });

  test("an outbound row of a deleted Account resolves to nothing", () => {
    const { db, dir, user } = setup();
    const alice = user("alice");
    ok(
      dir.recordOutbound({
        accountId: alice.accountId,
        providerMessageId: "m1",
        recipient: "a@x.com",
        submissionId: "s1",
      })
    );
    // A row that outlived the soft delete, as recordOutbound refuses a deleted Account.
    db.run("UPDATE accounts SET disabled = 1 WHERE id = ?", alice.accountId);
    expect(tag(dir.resolveOutbound("m1"))).toBe("notFound");
  });

  test("reservations count against the day's ceiling and release on cancel", () => {
    const { clock, dir } = setup();
    expect(ok(reserveSend(dir, "domain", "example.com", 3, 5))).toEqual({
      count: 3,
      day: "2026-10-01",
    });
    expect(tag(reserveSend(dir, "domain", "example.com", 3, 5))).toBe(
      "rateLimit"
    );
    expect(tag(reserveSend(dir, "domain", "example.com", 0, 5))).toBe(
      "invalidArguments"
    );
    ok(reserveSend(dir, "server", "server", 3, 5));
    ok(dir.releaseSend("domain", "example.com", "2026-10-01", 2));
    expect(ok(reserveSend(dir, "domain", "example.com", 4, 5)).count).toBe(5);
    ok(dir.releaseSend("domain", "example.com", "2026-10-01", 99));
    expect(ok(reserveSend(dir, "domain", "example.com", 5, 5)).count).toBe(5);
    clock.now += DAY;
    expect(ok(reserveSend(dir, "domain", "example.com", 5, 5))).toEqual({
      count: 5,
      day: "2026-10-02",
    });
  });
});

describe("batch reservations", () => {
  test("reserve every counter or none, naming the first ceiling hit", () => {
    const { db, dir } = setup();
    ok(reserveSend(dir, "server", "server", 8, 10));
    const domain = {
      count: 3,
      key: "example.com",
      limit: 5,
      scope: "domain" as const,
    };
    const server = {
      count: 3,
      key: "server",
      limit: 10,
      scope: "server" as const,
    };
    const failed = dir.reserveSends([domain, server]);
    expect(tag(failed)).toBe("rateLimit");
    expect(failed.isErr() && failed.error.description).toBe(
      "server server allows 10 recipients per day"
    );
    // The domain counter was not left reserved.
    expect(
      db.exec("SELECT scope, count FROM send_counters ORDER BY scope")
    ).toEqual([{ count: 8, scope: "server" }]);
    expect(ok(dir.reserveSends([domain, { ...server, count: 2 }]))).toEqual({
      counts: [3, 10],
      day: "2026-10-01",
    });
    expect(tag(dir.reserveSends([domain, { ...server, count: 0 }]))).toBe(
      "invalidArguments"
    );
    // Two items on one counter add up within the batch.
    expect(tag(dir.reserveSends([domain, domain]))).toBe("rateLimit");
  });

  test("release refuses a count that is not a positive integer", () => {
    const { dir } = setup();
    ok(reserveSend(dir, "domain", "d", 3, 5));
    for (const count of [0, -1, 1.5, Number.NaN]) {
      expect(tag(dir.releaseSend("domain", "d", "2026-10-01", count))).toBe(
        "invalidArguments"
      );
    }
    ok(dir.releaseSend("domain", "d", "2026-10-01", 1));
    expect(ok(reserveSend(dir, "domain", "d", 3, 5)).count).toBe(5);
  });
});

describe("settings, audit and idempotency", () => {
  test("settings round-trip JSON and record who wrote them", () => {
    const { clock, dir } = setup();
    expect(dir.getSetting("spam.thresholds")).toBeUndefined();
    dir.setSetting("spam.thresholds", { junk: 6, reject: 15 }, "op");
    expect(dir.getSetting("spam.thresholds")).toEqual({ junk: 6, reject: 15 });
    expect(dir.listSettings()).toEqual([
      {
        key: "spam.thresholds",
        updatedAt: clock.now,
        updatedBy: "op",
        value: { junk: 6, reject: 15 },
      },
    ]);
    dir.setSetting("spam.thresholds", null, "op");
    expect(dir.listSettings()).toEqual([]);
  });

  test("audit lists newest first with filters and paging", () => {
    const { clock, dir } = setup();
    for (const [i, action] of ["create", "patch", "delete"].entries()) {
      clock.now += 1000;
      dir.appendAudit({
        action,
        actorUserId: i === 0 ? "op1" : "op2",
        after: { i },
        clientIp: "203.0.113.1",
        requestId: `r${i}`,
        resourceId: "u1",
        resourceType: "users",
      });
    }
    const all = dir.listAudit();
    expect(all.map((r) => r.action)).toEqual(["delete", "patch", "create"]);
    expect(all[2]).toMatchObject({
      actorUserId: "op1",
      after: { i: 0 },
      before: undefined,
      requestId: "r0",
    });
    expect(dir.listAudit({ actorUserId: "op2" })).toHaveLength(2);
    expect(
      dir.listAudit({
        action: "patch",
        resourceId: "u1",
        resourceType: "users",
      })
    ).toHaveLength(1);
    expect(
      dir.listAudit({ since: clock.now - 1000, until: clock.now })
    ).toHaveLength(1);
    const page = dir.listAudit({ limit: 1 });
    expect(dir.listAudit({ beforeId: page[0]?.id, limit: 1 })[0]?.action).toBe(
      "patch"
    );
  });

  test("withAudit commits the write and its audit row together", () => {
    const { dir, domain } = setup();
    domain();
    const context = {
      action: "create",
      actorUserId: "op",
      clientIp: "203.0.113.1",
      requestId: "r1",
      resourceId: "",
      resourceType: "users",
    };
    const created = ok(
      dir.withAudit(context, () =>
        dir.createUser({ address: "alice@example.com" }).map(({ user }) => ({
          after: { address: user.primaryAddress },
          resourceId: user.id,
          value: user,
        }))
      )
    );
    expect(dir.listAudit()).toEqual([
      expect.objectContaining({
        action: "create",
        actorUserId: "op",
        after: { address: "alice@example.com" },
        before: undefined,
        clientIp: "203.0.113.1",
        requestId: "r1",
        resourceId: created.id,
        resourceType: "users",
      }),
    ]);
  });

  test("withAudit writes nothing when the write fails or throws", () => {
    const { db, dir, user } = setup();
    const alice = user("alice");
    const context = {
      action: "patch",
      actorUserId: "op",
      resourceId: alice.accountId,
      resourceType: "accounts",
    };
    // An Err from a later step rolls back an earlier successful write too.
    const failed = dir.withAudit(context, () => {
      ok(dir.setAccountDisplayName(alice.accountId, "Renamed"));
      return dir
        .removeAddress("alice@example.com")
        .map(() => ({ value: null }));
    });
    expect(tag(failed)).toBe("conflict:lastAddress");
    expect(ok(dir.getAccount(alice.accountId)).displayName).not.toBe("Renamed");
    expect(() =>
      dir.withAudit(context, () => {
        ok(dir.setAccountDisplayName(alice.accountId, "Renamed"));
        throw new Error("boom");
      })
    ).toThrow("boom");
    expect(ok(dir.getAccount(alice.accountId)).displayName).not.toBe("Renamed");
    expect(db.exec("SELECT count(*) AS n FROM audit")).toEqual([{ n: 0 }]);
  });

  test("idempotency keeps the first response for 24 h per actor", () => {
    const { clock, dir } = setup();
    const F = "POST /admin/users abc";
    expect(
      ok(dir.putIdempotent("op", "k", F, { body: "{}", status: 201 }))
    ).toEqual({
      body: "{}",
      status: 201,
    });
    expect(
      ok(dir.putIdempotent("op", "k", F, { body: "{2}", status: 409 }))
    ).toEqual({
      body: "{}",
      status: 201,
    });
    expect(ok(dir.getIdempotent("op", "k", F))).toEqual({
      body: "{}",
      status: 201,
    });
    expect(ok(dir.getIdempotent("other", "k", F))).toBeNull();
    clock.now += DAY;
    expect(ok(dir.getIdempotent("op", "k", F))).toBeNull();
    expect(
      ok(
        dir.putIdempotent("op", "k", "PATCH /x y", { body: "{3}", status: 200 })
      )
    ).toEqual({
      body: "{3}",
      status: 200,
    });
  });

  test("a key reused for a different request is a Conflict", async () => {
    const { dir } = setup();
    const first = await idempotencyFingerprint(
      "post",
      "/admin/users",
      '{"a":1}'
    );
    const other = await idempotencyFingerprint(
      "POST",
      "/admin/users",
      '{"a":2}'
    );
    expect(first).toBe(
      await idempotencyFingerprint("POST", "/admin/users", '{"a":1}')
    );
    expect(first).not.toBe(other);
    ok(dir.putIdempotent("op", "k", first, { body: "{}", status: 201 }));
    expect(tag(dir.getIdempotent("op", "k", other))).toBe(
      "conflict:idempotencyMismatch"
    );
    expect(
      tag(dir.putIdempotent("op", "k", other, { body: "{}", status: 201 }))
    ).toBe("conflict:idempotencyMismatch");
  });
});

describe("worker versions", () => {
  test("record the schema version per Worker version for the rollback gate", () => {
    const { clock, dir } = setup();
    expect(ok(dir.recordWorkerVersion("v-1", 1))).toEqual({
      deployedAt: clock.now,
      schemaVersion: 1,
      workerVersionId: "v-1",
    });
    clock.now += 1000;
    expect(ok(dir.recordWorkerVersion("v-1", 1)).deployedAt).toBe(
      clock.now - 1000
    );
    expect(tag(dir.recordWorkerVersion("v-1", 2))).toBe(
      "conflict:workerVersionSchema"
    );
    expect(tag(dir.recordWorkerVersion("v-2", -1))).toBe("invalidArguments");
    expect(ok(dir.getWorkerVersion("v-1")).schemaVersion).toBe(1);
    expect(tag(dir.getWorkerVersion("v-9"))).toBe("notFound");
  });
});

describe("pruneExpired", () => {
  test("deletes expired rows and audit older than a year", () => {
    const { clock, dir, user } = setup();
    const alice = user("alice");
    ok(dir.createSessionToken(alice.userId, "1".repeat(64)));
    ok(dir.createWsTicket(alice.userId, "t"));
    ok(
      dir.putShareToken({
        accountId: alice.accountId,
        expiresAt: clock.now + DAY,
        shareId: "s",
        token: "x",
      })
    );
    ok(
      dir.recordOutbound({
        accountId: alice.accountId,
        providerMessageId: "m",
        recipient: "r",
        submissionId: "s",
      })
    );
    ok(dir.putIdempotent("op", "k", "f", { body: "", status: 200 }));
    dir.appendAudit({
      action: "a",
      actorUserId: null,
      resourceId: "r",
      resourceType: "t",
    });
    ok(reserveSend(dir, "server", "server", 1, 10));
    expect(dir.pruneExpired()).toEqual({
      audit: 0,
      idempotencyKeys: 0,
      outbound: 0,
      sendCounters: 0,
      sessionTokens: 0,
      shareTokens: 0,
      wsTickets: 0,
    });
    clock.now += 366 * DAY;
    expect(dir.pruneExpired()).toEqual({
      audit: 1,
      idempotencyKeys: 1,
      outbound: 1,
      sendCounters: 1,
      sessionTokens: 1,
      shareTokens: 1,
      wsTickets: 1,
    });
  });
});
