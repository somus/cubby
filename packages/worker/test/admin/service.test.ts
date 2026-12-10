/* oxlint-disable no-await-in-loop, unicorn/no-await-expression-member -- admin writes in these tests are ordered requests */
import type { DeliveryRecord } from "@cubby/model";
import { openNodeDb as openStoreDb } from "@cubby/sql/node";
import {
  ACCOUNT_SETTING_DEFAULTS,
  AccountStore,
  LATEST_SCHEMA_VERSION as STORE_SCHEMA_VERSION,
  migrate as storeMigrate,
} from "@cubby/store";
import { afterEach, describe, expect, test, vi } from "vitest";

import { deliverMessage } from "../../src/account/delivery";
import { meta, migrateAccount } from "../../src/account/persistence";
import { handleAdmin } from "../../src/admin/service";
import type { AdminRequest } from "../../src/admin/types";
import type { InternalContext } from "../../src/contracts";
import { pendingEffects } from "../../src/directory/outbox";
import { settingsSnapshot } from "../../src/directory/settings";
import type { Env } from "../../src/env";
import { SCHEMA_VERSIONS } from "../../src/schema-versions";
import {
  anonymous,
  bootstrap,
  cleanUp,
  cloudflareEnv,
  configureCloudflare,
  deferred,
  env,
  makeDomainReady,
  setup,
  stubCloudflare,
} from "./support";

afterEach(cleanUp);

describe("admin bootstrap", () => {
  test("creates the first Operator on a planned Domain without falsifying provisioning state", async () => {
    const { result, store } = await bootstrap();

    expect(result.appPassword).toMatch(/^[a-z2-7]{8}(?:-[a-z2-7]{8}){3}$/u);
    expect(result.domain.status).toBe("planned");
    expect(result.domainPlan).toMatchObject({ deferred: true });
    expect(result.account).toMatchObject({ locationHint: null });
    expect(store.getSetting("placement.defaultLocationHint")).toBeUndefined();
    expect(store.getSetting("canonicalHost")).toBe("mail.example.com");
    expect(store.getSetting("vapid.publicKey")).toEqual(expect.any(String));
    expect(store.getSetting("vapid.privateJwk")).toMatchObject({
      crv: "P-256",
      kty: "EC",
    });
    expect(store.listAudit()).toEqual([
      expect.objectContaining({
        action: "post",
        actorUserId: result.user.id,
        resourceType: "setup",
      }),
    ]);
  });

  test("keeps Account placement independent of the Directory hint and preserves explicit defaults", async () => {
    const { ctx, db, result, store } = await bootstrap();
    makeDomainReady(store, result.domain.id);
    const created = await handleAdmin(
      store,
      env,
      ctx,
      {
        body: { address: "unhinted@example.com" },
        method: "POST",
        resource: "users",
      },
      db
    );
    expect(created).toMatchObject({
      body: { account: { locationHint: null } },
      status: 201,
    });

    const patched = await handleAdmin(
      store,
      env,
      ctx,
      {
        body: { "placement.defaultLocationHint": "weur" },
        method: "PATCH",
        resource: "settings",
      },
      db
    );
    expect(patched.status).toBe(200);
    const placed = await handleAdmin(
      store,
      env,
      ctx,
      {
        body: { address: "placed@example.com" },
        method: "POST",
        resource: "users",
      },
      db
    );
    expect(placed).toMatchObject({
      body: { account: { locationHint: "weur" } },
      status: 201,
    });
  });

  test("refuses a second setup", async () => {
    const { db, store } = await bootstrap();
    const response = await handleAdmin(
      store,
      env,
      anonymous,
      {
        body: {},
        method: "POST",
        resource: "setup",
      },
      db
    );
    expect(response).toMatchObject({
      body: { code: "alreadySetup" },
      status: 409,
    });
  });

  test("serializes concurrent setup attempts", async () => {
    const { db, store } = setup();
    const request = {
      body: {
        accessAudience: "audience",
        accessCertsUrl: "https://access.example/certs",
        address: "operator@example.com",
        canonicalHost: "mail.example.com",
        domain: "example.com",
      },
      method: "POST",
      resource: "setup",
    } as const;

    const responses = await Promise.all([
      handleAdmin(store, env, anonymous, request, db),
      handleAdmin(store, env, anonymous, request, db),
    ]);

    expect(responses.map(({ status }) => status).toSorted()).toEqual([
      201, 409,
    ]);
    expect(store.listUsers()).toHaveLength(1);
  });
});

describe("admin authorization and writes", () => {
  test("requires an Operator for server-wide resources", async () => {
    const { db, result, store } = await bootstrap();
    const response = await handleAdmin(
      store,
      env,
      {
        ...anonymous,
        requestId: "reader",
        userId: "missing",
      },
      { method: "GET", resource: "users" },
      db
    );
    expect(response).toMatchObject({
      body: { code: "unauthorized" },
      status: 401,
    });

    const listed = await handleAdmin(
      store,
      env,
      {
        ...anonymous,
        requestId: "operator",
        userId: result.user.id,
      },
      { method: "GET", resource: "users" },
      db
    );
    expect(listed).toMatchObject({ status: 200 });
    expect(listed.body).toEqual([
      expect.objectContaining({ isOperator: true }),
    ]);
  });

  test("keeps write-only settings out of responses and audit snapshots", async () => {
    const { ctx, db, store } = await bootstrap();
    const patched = await handleAdmin(
      store,
      env,
      ctx,
      {
        body: {
          "spam.dqsResolver": "https://top-secret.example/dns-query",
          "spam.suspicious": 4,
        },
        method: "PATCH",
        resource: "settings",
      },
      db
    );
    expect(patched.status).toBe(200);
    expect(JSON.stringify(patched.body)).not.toContain("top-secret");

    const listed = await handleAdmin(
      store,
      env,
      ctx,
      {
        method: "GET",
        resource: "settings",
      },
      db
    );
    const serialized = JSON.stringify(listed.body);
    expect(serialized).not.toContain("top-secret");
    expect(serialized).not.toContain("privateJwk");
    expect(JSON.stringify(store.listAudit())).not.toContain("top-secret");
    expect(store.getSetting("spam.dqsResolver")).toBe(
      "https://top-secret.example/dns-query"
    );
  });

  test("refuses the DQS key as a setting", async () => {
    const { ctx, db, store } = await bootstrap();
    for (const key of ["spam.dqsKey", "dqs.key"]) {
      expect(
        await handleAdmin(
          store,
          env,
          ctx,
          {
            body: { [key]: "dqskey123" },
            method: "PATCH",
            resource: "settings",
          },
          db
        )
      ).toMatchObject({
        body: {
          code: "unknownSetting",
          message: `${key} is not a setting; set the DQS_KEY Worker secret instead`,
        },
        status: 400,
      });
      expect(store.getSetting(key)).toBeUndefined();
    }
  });

  test("redacts the alert webhook in PATCH, GET and audit snapshots", async () => {
    const { ctx, db, store } = await bootstrap();
    for (const [key, secret] of [
      ["alertWebhookUrl", "https://hooks.example/first-secret"],
      ["alertWebhookUrl", "https://hooks.example/second-secret"],
    ] as const) {
      const patched = await handleAdmin(
        store,
        env,
        ctx,
        {
          body: { [key]: secret },
          method: "PATCH",
          resource: "settings",
        },
        db
      );
      expect(patched.status).toBe(200);
      expect(JSON.stringify(patched.body)).not.toContain("secret");
    }
    const listed = await handleAdmin(
      store,
      env,
      ctx,
      {
        method: "GET",
        resource: "settings",
      },
      db
    );
    expect(JSON.stringify(listed.body)).not.toContain("secret");
    const audit = store.listAudit({ resourceType: "settings" });
    expect(audit).toHaveLength(2);
    expect(JSON.stringify(audit)).not.toContain("secret");
    expect(audit[0]).toMatchObject({
      after: { alertWebhookUrl: "[write-only]" },
      before: { alertWebhookUrl: "[write-only]" },
    });
    expect(store.getSetting("alertWebhookUrl")).toBe(
      "https://hooks.example/second-secret"
    );
  });

  test("Account snapshots carry the canonical host and are re-pushed when it changes", async () => {
    const { ctx, db, result, store } = await bootstrap();
    expect(settingsSnapshot(store, result.account.id)?.canonicalHost).toBe(
      "mail.example.com"
    );
    const shared = await handleAdmin(
      store,
      env,
      ctx,
      {
        body: { name: "team" },
        method: "POST",
        resource: "accounts",
      },
      db
    );
    db.run("DELETE FROM do_outbox");
    await handleAdmin(
      store,
      env,
      ctx,
      {
        body: { canonicalHost: "https://jmap.example.com/" },
        method: "PATCH",
        resource: "settings",
      },
      db
    );
    expect(
      pendingEffects(db)
        .map((row) => row.kind === "settings" && row.accountId)
        .toSorted()
    ).toEqual(
      [result.account.id, (shared.body as { id: string }).id].toSorted()
    );
    expect(settingsSnapshot(store, result.account.id)?.canonicalHost).toBe(
      "jmap.example.com"
    );
  });

  test("validates creation hints and stores a User override", async () => {
    const { ctx, db, result, store } = await bootstrap();
    makeDomainReady(store, result.domain.id);

    const created = await handleAdmin(
      store,
      env,
      ctx,
      {
        body: { address: "placed@example.com", locationHint: "apac-ne" },
        method: "POST",
        resource: "users",
      },
      db
    );
    expect(created).toMatchObject({
      body: { account: { locationHint: "apac-ne" } },
      status: 201,
    });

    const rejected = await Promise.all(
      [
        {
          body: { address: "invalid@example.com", locationHint: "moon-1" },
          method: "POST",
          resource: "users",
        },
        {
          body: { locationHint: "moon-1", name: "invalid" },
          method: "POST",
          resource: "accounts",
        },
        {
          body: { "placement.defaultLocationHint": "moon-1" },
          method: "PATCH",
          resource: "settings",
        },
      ].map((request) => handleAdmin(store, env, ctx, request, db))
    );
    for (const response of rejected) {
      expect(response).toMatchObject({
        body: { code: "invalidArguments" },
        status: 400,
      });
    }
  });

  test("replays idempotent creates and audits the write once", async () => {
    const { ctx, db, result, store } = await bootstrap();
    makeDomainReady(store, result.domain.id);
    const request = {
      body: { address: "alice@example.com", displayName: "Alice" },
      idempotencyKey: "same-request",
      method: "POST",
      resource: "users",
    } as const;
    const first = await handleAdmin(store, env, ctx, request, db);
    const second = await handleAdmin(store, env, ctx, request, db);

    expect(first.status).toBe(201);
    // The replay carries no side-effect metadata: the effects are already durable in the outbox.
    expect(second).toEqual({ body: first.body, status: 201 });
    expect(store.listUsers()).toHaveLength(2);
    expect(store.listAudit({ resourceType: "users" })).toHaveLength(1);
    const alice = (first.body as { account: { id: string } }).account.id;
    expect(
      pendingEffects(db).filter(
        (row) => "accountId" in row && row.accountId === alice
      )
    ).toEqual([
      expect.objectContaining({ accountId: alice, kind: "settings" }),
    ]);
  });

  test("records side effects in the write's transaction exactly once, even on replay", async () => {
    const { ctx, db, result, store } = await bootstrap();
    makeDomainReady(store, result.domain.id);
    const team = (
      await handleAdmin(
        store,
        env,
        ctx,
        { body: { name: "team" }, method: "POST", resource: "accounts" },
        db
      )
    ).body as { id: string };
    await handleAdmin(
      store,
      env,
      ctx,
      {
        body: { accountId: result.account.id, address: "moved@example.com" },
        method: "POST",
        resource: "addresses",
      },
      db
    );
    db.run("DELETE FROM do_outbox");
    const move = {
      action: "move",
      body: { accountId: team.id },
      id: "moved@example.com",
      idempotencyKey: "move-once",
      method: "POST",
      resource: "addresses",
    } as const;
    expect((await handleAdmin(store, env, ctx, move, db)).status).toBe(200);
    expect((await handleAdmin(store, env, ctx, move, db)).status).toBe(200);
    expect(pendingEffects(db)).toEqual([
      expect.objectContaining({ accountId: team.id, kind: "settings" }),
      expect.objectContaining({
        accountId: result.account.id,
        kind: "settings",
      }),
      expect.objectContaining({
        accountId: result.account.id,
        address: "moved@example.com",
        kind: "removeIdentities",
      }),
      // The Shared Account it moved to may make it its first Identity (ADR 0067).
      expect.objectContaining({
        accountId: team.id,
        address: "moved@example.com",
        kind: "startIdentity",
      }),
    ]);
    // A write that fails rolls its effects back with it.
    const refused = await handleAdmin(
      store,
      env,
      ctx,
      {
        body: { accountId: "missing", role: "member", userId: result.user.id },
        method: "POST",
        resource: "grants",
      },
      db
    );
    expect(refused.status).toBeGreaterThanOrEqual(400);
    expect(pendingEffects(db)).toHaveLength(4);
  });

  test("a role change queues no newGrant, and an undelete queues one per restored Grant", async () => {
    const { ctx, db, result, store } = await bootstrap();
    makeDomainReady(store, result.domain.id);
    const call = (request: AdminRequest) =>
      handleAdmin(store, env, ctx, request, db);
    const team = (
      await call({
        body: { name: "team" },
        method: "POST",
        resource: "accounts",
      })
    ).body as { id: string };
    const guest = (
      await call({
        body: { address: "guest@example.com" },
        method: "POST",
        resource: "users",
      })
    ).body as { user: { id: string } };
    const grant = (role: string) =>
      call({
        body: { accountId: team.id, role, userId: guest.user.id },
        method: "POST",
        resource: "grants",
      });
    expect((await grant("reader")).status).toBe(201);
    const newGrants = () =>
      pendingEffects(db).filter((row) => row.kind === "newGrant");
    expect(newGrants()).toEqual([
      expect.objectContaining({ accountId: team.id, userId: guest.user.id }),
    ]);
    db.run("DELETE FROM do_outbox");

    // A role change creates no Grant: 200, not 201.
    expect((await grant("member")).status).toBe(200);
    expect(newGrants()).toEqual([]);

    expect(
      (await call({ id: team.id, method: "DELETE", resource: "accounts" }))
        .status
    ).toBe(200);
    expect(pendingEffects(db)).toContainEqual(
      expect.objectContaining({
        accountId: team.id,
        kind: "revokeGrant",
        userId: guest.user.id,
      })
    );
    db.run("DELETE FROM do_outbox");
    expect(
      (
        await call({
          action: "undelete",
          id: team.id,
          method: "POST",
          resource: "accounts",
        })
      ).status
    ).toBe(200);
    expect(newGrants()).toEqual([
      expect.objectContaining({ accountId: team.id, userId: guest.user.id }),
    ]);
  });

  test("queues affected Accounts and revoked Grants as Directory side effects", async () => {
    const { ctx, db, result, store } = await bootstrap();
    makeDomainReady(store, result.domain.id);
    const userResponse = await handleAdmin(
      store,
      env,
      ctx,
      {
        body: { address: "alice@example.com" },
        method: "POST",
        resource: "users",
      },
      db
    );
    const alice = userResponse.body as { user: { id: string } };
    const accountResponse = await handleAdmin(
      store,
      env,
      ctx,
      {
        body: { name: "team" },
        method: "POST",
        resource: "accounts",
      },
      db
    );
    const account = accountResponse.body as { id: string };
    const granted = await handleAdmin(
      store,
      env,
      ctx,
      {
        body: { accountId: account.id, role: "member", userId: alice.user.id },
        method: "POST",
        resource: "grants",
      },
      db
    );
    expect(pendingEffects(db)).toContainEqual(
      expect.objectContaining({ accountId: account.id, kind: "settings" })
    );
    const grant = granted.body as { id: string };

    db.run("DELETE FROM do_outbox");
    const revoked = await handleAdmin(
      store,
      env,
      ctx,
      {
        body: { accountId: account.id, userId: alice.user.id },
        id: grant.id,
        method: "DELETE",
        resource: "grants",
      },
      db
    );
    expect(revoked.status).toBe(200);
    expect(pendingEffects(db)).toEqual([
      expect.objectContaining({ accountId: account.id, kind: "settings" }),
      expect.objectContaining({
        accountId: account.id,
        kind: "revokeGrant",
        userId: alice.user.id,
      }),
    ]);
  });

  test("binds Grant mutations to the persisted Grant target", async () => {
    const { ctx, db, result, store } = await bootstrap();
    makeDomainReady(store, result.domain.id);
    const userResponse = await handleAdmin(
      store,
      env,
      ctx,
      {
        body: { address: "alice@example.com" },
        method: "POST",
        resource: "users",
      },
      db
    );
    const alice = userResponse.body as { user: { id: string } };
    const accountResponse = await handleAdmin(
      store,
      env,
      ctx,
      {
        body: { name: "team" },
        method: "POST",
        resource: "accounts",
      },
      db
    );
    const account = accountResponse.body as { id: string };
    const grantResponse = await handleAdmin(
      store,
      env,
      ctx,
      {
        body: { accountId: account.id, role: "member", userId: alice.user.id },
        method: "POST",
        resource: "grants",
      },
      db
    );
    const grant = grantResponse.body as { id: string };

    const patchResponse = await handleAdmin(
      store,
      env,
      ctx,
      {
        body: {
          accountId: result.account.id,
          role: "admin",
          userId: alice.user.id,
        },
        id: grant.id,
        method: "PATCH",
        resource: "grants",
      },
      db
    );
    const deleteResponse = await handleAdmin(
      store,
      env,
      ctx,
      {
        body: {
          accountId: result.account.id,
          role: "admin",
          userId: alice.user.id,
        },
        id: grant.id,
        method: "DELETE",
        resource: "grants",
      },
      db
    );
    for (const response of [patchResponse, deleteResponse]) {
      expect(response).toMatchObject({
        body: { code: "grantTargetMismatch" },
        status: 409,
      });
    }
    expect(store.listGrantsForAccount(account.id)).toHaveLength(1);
  });

  test("limits Account admins to validated Account settings", async () => {
    const { ctx, db, result, store } = await bootstrap();
    makeDomainReady(store, result.domain.id);
    const userResponse = await handleAdmin(
      store,
      env,
      ctx,
      {
        body: { address: "alice@example.com" },
        method: "POST",
        resource: "users",
      },
      db
    );
    const alice = userResponse.body as { user: { id: string } };
    const accountResponse = await handleAdmin(
      store,
      env,
      ctx,
      {
        body: { name: "team" },
        method: "POST",
        resource: "accounts",
      },
      db
    );
    const account = accountResponse.body as { id: string };
    const grantResponse = await handleAdmin(
      store,
      env,
      ctx,
      {
        body: { accountId: account.id, role: "admin", userId: alice.user.id },
        method: "POST",
        resource: "grants",
      },
      db
    );
    expect(grantResponse.status).toBe(201);
    store.setSetting("outbound.undoWindowMaximumSeconds", 30, ctx.userId);
    const accountAdmin = { ...ctx, userId: alice.user.id };

    const unknown = await handleAdmin(
      store,
      env,
      accountAdmin,
      {
        body: { locationHint: "weur" },
        id: account.id,
        method: "PATCH",
        resource: "accounts",
      },
      db
    );
    expect(unknown).toMatchObject({
      body: { code: "forbidden" },
      status: 403,
    });
    const invalidThresholds = await handleAdmin(
      store,
      env,
      accountAdmin,
      {
        body: { spamThresholds: { spam: 5, suspicious: 5 } },
        id: account.id,
        method: "PATCH",
        resource: "accounts",
      },
      db
    );
    expect(invalidThresholds).toMatchObject({
      body: { code: "forbidden" },
      status: 403,
    });
    const excessiveUndo = await handleAdmin(
      store,
      env,
      accountAdmin,
      {
        body: { undoWindowSeconds: 31 },
        id: account.id,
        method: "PATCH",
        resource: "accounts",
      },
      db
    );
    expect(excessiveUndo).toMatchObject({
      body: { code: "forbidden" },
      status: 403,
    });
  });

  test("validates Operator Account settings patches against the typed schema", async () => {
    const { ctx, db, result, store } = await bootstrap();
    const accountId = result.account.id;
    const patchAccount = (body: Record<string, unknown>) =>
      handleAdmin(
        store,
        env,
        ctx,
        {
          body,
          id: accountId,
          method: "PATCH",
          resource: "accounts",
        },
        db
      );
    for (const [body, code, message] of [
      [{ quotaSoft: 1 }, "unknownSetting", "quotaSoft"],
      [{ hold: true }, "reservedSetting", "hold"],
      [{ unsuspendSeq: 9 }, "reservedSetting", "unsuspendSeq"],
      [{ createdAt: 0 }, "reservedSetting", "createdAt"],
      [{ quotaSoftBytes: -1 }, "invalidArguments", "quotaSoftBytes"],
      [{ shareLimit: 1.5 }, "invalidArguments", "shareLimit"],
      [{ burstPerMinute: 0 }, "invalidArguments", "burstPerMinute"],
      [{ trashRetentionDays: "30" }, "invalidArguments", "trashRetentionDays"],
      [
        { quotaHardBytes: 1000, quotaSoftBytes: 2000 },
        "invalidArguments",
        "quotaHardBytes",
      ],
      [{ undoWindowSeconds: 301 }, "invalidArguments", "undoWindowSeconds"],
      [
        { spamThresholds: { spam: 3, suspicious: 4 } },
        "invalidArguments",
        "spam thresholds",
      ],
      [{ displayName: 7 }, "invalidArguments", "displayName"],
      [{ timeZone: "Europe/Atlantis" }, "invalidArguments", "timeZone"],
    ] as const) {
      const response = await patchAccount(body);
      expect(response, JSON.stringify(body)).toMatchObject({
        body: { code, message: expect.stringContaining(message) },
        status: 400,
      });
    }
    expect(store.listAudit({ resourceType: "accounts" })).toEqual([]);

    const valid = await patchAccount({
      burstPerMinute: 5,
      quotaHardBytes: 3000,
      quotaSoftBytes: 2000,
      timeZone: "Europe/Berlin",
      trashRetentionDays: 0,
      undoWindowSeconds: 300,
    });
    expect(valid.status).toBe(200);
    // Lowering the soft limit alone stays valid against the stored hard limit; raising it above is refused.
    expect((await patchAccount({ quotaSoftBytes: 2500 })).status).toBe(200);
    expect((await patchAccount({ quotaSoftBytes: 3001 })).status).toBe(400);
    // A null removes the override so the server value applies again.
    expect((await patchAccount({ burstPerMinute: null })).status).toBe(200);
    expect(settingsSnapshot(store, accountId)).toMatchObject({
      burstPerMinute: 20,
      quotaHardBytes: 3000,
      quotaSoftBytes: 2500,
      timeZone: "Europe/Berlin",
      trashRetentionDays: 0,
      undoWindowSeconds: 300,
    });
    expect((await patchAccount({ timeZone: null })).status).toBe(200);
    expect(settingsSnapshot(store, accountId)).not.toHaveProperty("timeZone");
  });

  test("validates server settings patches, including hard >= soft and the undo maximum", async () => {
    const { ctx, db, result, store } = await bootstrap();
    const patchSettings = (body: Record<string, unknown>) =>
      handleAdmin(
        store,
        env,
        ctx,
        {
          body,
          method: "PATCH",
          resource: "settings",
        },
        db
      );
    store.setSetting("quota.softBytes", 4_000_000_000, ctx.userId);
    for (const [body, code, message] of [
      [{ "quota.hardBytes": 3_000_000_000 }, "invalidArguments", "hardBytes"],
      [
        { "quota.hardBytes": 2000, "quota.softBytes": 3000 },
        "invalidArguments",
        "hardBytes",
      ],
      [{ "outbound.undoWindowSeconds": 301 }, "invalidArguments", "undo"],
      [
        {
          "outbound.undoWindowMaximumSeconds": 60,
          "outbound.undoWindowSeconds": 90,
        },
        "invalidArguments",
        "undo",
      ],
      [{ "outbound.burstPerMinute": 0 }, "invalidArguments", "burstPerMinute"],
      [{ "shares.limit": -1 }, "invalidArguments", "shares.limit"],
      [{ "quota.freePlan": "yes" }, "invalidArguments", "quota.freePlan"],
      [{ "spam.suspicious": 7 }, "invalidArguments", "spam thresholds"],
      [{ maxSizeUpload: 0 }, "invalidArguments", "maxSizeUpload"],
      // Send later holds mail a year at most.
      [
        { "outbound.maxDelayedSendSeconds": 31_536_001 },
        "invalidArguments",
        "outbound.maxDelayedSendSeconds must be an integer from 0 to 31536000",
      ],
      [
        { "outbound.maxDelayedSendSeconds": 1.5 },
        "invalidArguments",
        "outbound.maxDelayedSendSeconds",
      ],
      [{ maxSizeUploadBytes: 1000 }, "unknownSetting", "use maxSizeUpload"],
      [{ "outbound.budgetPerDays": 10 }, "unknownSetting", "budgetPerDays"],
      [{ "push.vapidSubject": 1 }, "invalidArguments", "push.vapidSubject"],
      [
        { "push.vapidSubject": "ops@example.com" },
        "invalidArguments",
        "mailto: or https:",
      ],
      [
        { "push.vapidSubject": "http://example.com" },
        "invalidArguments",
        "mailto: or https:",
      ],
      [{ "push.vapidSubjects": "x" }, "unknownSetting", "vapidSubjects"],
      [
        { "principals.visibility": "everyone" },
        "invalidArguments",
        "all, domain or none",
      ],
      [{ "principals.visible": "all" }, "unknownSetting", "principals.visible"],
      [
        { "availability.default": "everyone" },
        "invalidArguments",
        "none, domain or all",
      ],
      [{ "availability.defaults": "all" }, "unknownSetting", "availability"],
      [
        { "mail.host": "https://mail.example.com" },
        "invalidArguments",
        "mail.host must be a host name",
      ],
      [{ "mail.host": "localhost" }, "invalidArguments", "a host name"],
      [{ "mail.host": "192.0.2.10" }, "invalidArguments", "a host name"],
      [{ "mail.host": "[2001:db8::1]" }, "invalidArguments", "a host name"],
      [{ "mail.hosts": "mail.example.com" }, "unknownSetting", "mail.hosts"],
      // RFC 8620 §7.3: the server's minimum ping must not be above 30.
      [
        { "push.minPingSeconds": 31 },
        "invalidArguments",
        "push.minPingSeconds must be an integer from 1 to 30",
      ],
      [{ "push.minPingSeconds": 0 }, "invalidArguments", "from 1 to 30"],
      // Before, any string was stored and the webhook post followed it anywhere.
      [
        { alertWebhookUrl: "http://hooks.example/alert" },
        "invalidArguments",
        "https: URL without credentials",
      ],
      [
        { alertWebhookUrl: "https://user:pass@hooks.example/alert" },
        "invalidArguments",
        "https: URL without credentials",
      ],
      [{ alertWebhookUrl: 7 }, "invalidArguments", "alertWebhookUrl"],
      // Before, any resolver value was stored and DQS silently stayed off.
      [{ "spam.dqsResolver": 7 }, "invalidArguments", "spam.dqsResolver"],
      [
        { "spam.dqsResolver": "http://resolver.example/dns-query" },
        "invalidArguments",
        "https: DoH URL without credentials",
      ],
      [
        { "spam.dqsResolver": "garbage" },
        "invalidArguments",
        "https: DoH URL without credentials",
      ],
      [
        { "spam.dqsResolver": "https://user:pass@resolver.example/dns-query" },
        "invalidArguments",
        "spam.dqsResolver",
      ],
    ] as const) {
      const response = await patchSettings(body);
      expect(response, JSON.stringify(body)).toMatchObject({
        body: { code, message: expect.stringContaining(message) },
        status: 400,
      });
    }
    expect(store.getSetting("quota.hardBytes")).toBeUndefined();

    const valid = await patchSettings({
      "outbound.undoWindowMaximumSeconds": 120,
      "outbound.undoWindowSeconds": 60,
      "quota.hardBytes": 4_400_000_000,
      "spam.dqsResolver": "dqs.example",
      "spam.spam": 8,
      "spam.suspicious": 4,
    });
    expect(valid.status).toBe(200);
    expect((await patchSettings({ "push.minPingSeconds": 30 })).status).toBe(
      200
    );
    // 0 turns send later off; every Account's snapshot carries it.
    expect(
      (await patchSettings({ "outbound.maxDelayedSendSeconds": 0 })).status
    ).toBe(200);
    expect(settingsSnapshot(store, result.account.id)).toMatchObject({
      maxDelayedSendSeconds: 0,
    });
    for (const subject of [
      "mailto:ops@example.com",
      "https://mail.example.com",
    ]) {
      expect(
        (await patchSettings({ "push.vapidSubject": subject })).status
      ).toBe(200);
      expect(store.getSetting("push.vapidSubject")).toBe(subject);
    }
    for (const visibility of ["all", "domain", "none"]) {
      expect(
        (await patchSettings({ "principals.visibility": visibility })).status
      ).toBe(200);
    }
    for (const value of ["none", "domain", "all"]) {
      expect(
        (await patchSettings({ "availability.default": value })).status
      ).toBe(200);
    }
    expect(
      (await patchSettings({ "mail.host": "imap.example.com" })).status
    ).toBe(200);
    expect(
      (await patchSettings({ alertWebhookUrl: "https://hooks.example/alert" }))
        .status
    ).toBe(200);
    // Removing a value is always allowed; its default applies.
    expect((await patchSettings({ "quota.hardBytes": null })).status).toBe(200);
  });

  test("spam weights are validated server settings that reach the delivery score", async () => {
    const { ctx, db, result, store } = await bootstrap();
    const patchSettings = (body: Record<string, unknown>) =>
      handleAdmin(
        store,
        env,
        ctx,
        {
          body: body as never,
          method: "PATCH",
          resource: "settings",
        },
        db
      );
    for (const [body, code, message] of [
      [{ "spam.weights.dqsHt": 3 }, "unknownSetting", "spam.weights.dqsHt"],
      [{ "spam.weights.urlMax": -1 }, "invalidArguments", "at least 0"],
      [{ "spam.weights.urlMaxDomains": 2.5 }, "invalidArguments", "integer"],
      [{ "spam.weights.dqsHit": "3" }, "invalidArguments", "finite"],
    ] as const) {
      expect(await patchSettings(body), JSON.stringify(body)).toMatchObject({
        body: { code, message: expect.stringContaining(message) },
        status: 400,
      });
    }
    const accountId = result.account.id;
    const defaults = settingsSnapshot(store, accountId);
    expect(defaults).not.toHaveProperty("spamWeights");
    expect(
      (
        await patchSettings({
          "spam.dqsResolver": "https://doh.example/dns-query",
          "spam.weights.contact": -2,
          "spam.weights.executableAttachment": 7,
        })
      ).status
    ).toBe(200);
    // Written around validation: the snapshot clamps it into its bound.
    store.setSetting("spam.weights.headerMax", -5, ctx.userId);
    const snapshot = settingsSnapshot(store, accountId);
    expect(snapshot).not.toHaveProperty("dqsKey");
    expect(snapshot).toMatchObject({
      dqsResolver: "https://doh.example/dns-query",
      spamWeights: { contact: -2, executableAttachment: 7, headerMax: 0 },
    });

    const accountDb = openStoreDb();
    try {
      storeMigrate(accountDb);
      migrateAccount(accountDb);
      const account = new AccountStore(accountDb);
      account.initialize(accountId);
      const attachment = {
        charset: null,
        cid: null,
        disposition: "attachment",
        encoding: "base64" as const,
        language: null,
        length: 10,
        location: null,
        name: "setup.exe",
        offset: 0,
        partId: "2",
        size: 10,
        subParts: null,
        type: "application/octet-stream",
      };
      const record: DeliveryRecord = {
        attachmentNames: ["setup.exe"],
        attachmentParts: ["2"],
        auth: null,
        bcc: [],
        blobHash: "hash1",
        bodyStructure: {
          ...attachment,
          disposition: null,
          name: null,
          partId: null,
          subParts: [attachment],
          type: "multipart/mixed",
        },
        cc: [],
        envelopeFrom: "sender@example.net",
        envelopeTo: "operator@example.com",
        from: [{ email: "sender@example.net", name: null }],
        ftsText: "",
        hasAttachment: true,
        headerBlock:
          "Date: Tue, 13 Oct 2026 12:00:00 +0000\r\nFrom: sender@example.net\r\nMessage-ID: <m@example.net>\r\n",
        headerTruncated: false,
        htmlBodyParts: [],
        inReplyTo: [],
        links: [],
        messageId: ["m@example.net"],
        preview: "",
        receivedAt: "2026-10-13T12:00:00Z",
        references: [],
        replyTo: [],
        sentAt: "2026-10-13T12:00:00Z",
        size: 100,
        subject: "invoice",
        textBodyParts: [],
        to: [{ email: "operator@example.com", name: null }],
      };
      const deliver = (settings: typeof snapshot, blobHash: string) => {
        if (!settings) {
          throw new Error("no snapshot");
        }
        return deliverMessage(
          accountDb,
          account,
          { ...record, blobHash },
          {
            mailFrom: "sender@example.net",
            rcptTo: "operator@example.com",
            retry: false,
          },
          settings,
          Date.parse("2026-10-13T12:00:00Z")
        );
      };
      // The default 3 points for an executable is clean; the Operator's 7 is spam.
      expect(deliver(defaults, "hash1")).toMatchObject({ spamBand: "clean" });
      expect(deliver(snapshot, "hash2")).toMatchObject({ spamBand: "spam" });
    } finally {
      accountDb.close();
    }
  });

  test("settings snapshots clamp stored values and merged layers into their bounds", async () => {
    const { ctx, result, store } = await bootstrap();
    const accountId = result.account.id;
    expect(settingsSnapshot(store, accountId)).toMatchObject({
      ...ACCOUNT_SETTING_DEFAULTS,
      createdAt: expect.any(Number),
    });
    // Written around validation, as rows from before it existed would be.
    store.setSetting("outbound.undoWindowSeconds", 900, ctx.userId);
    store.setSetting("quota.hardBytes", 1_000_000_000, ctx.userId);
    store.setSetting("spam.spam", 6, ctx.userId);
    expect(
      store
        .setAccountSettings(accountId, {
          burstPerMinute: 0,
          quotaSoftBytes: 2_000_000_000,
          shareLimit: 10.7,
          spamThresholds: { suspicious: 7 },
          trashRetentionDays: -3,
        })
        .isOk()
    ).toBe(true);
    expect(settingsSnapshot(store, accountId)).toMatchObject({
      burstPerMinute: 1,
      quotaHardBytes: 2_000_000_000,
      quotaSoftBytes: 2_000_000_000,
      shareLimit: 10,
      spamThresholds: { spam: 6, suspicious: 6 },
      trashRetentionDays: 0,
      undoWindowSeconds: 300,
    });
    store.setSetting("outbound.undoWindowMaximumSeconds", 45, ctx.userId);
    expect(settingsSnapshot(store, accountId)?.undoWindowSeconds).toBe(45);
    store.setSetting("quota.freePlan", true, ctx.userId);
    expect(settingsSnapshot(store, accountId)).toMatchObject({
      quotaHardBytes: 800_000_000,
      quotaSoftBytes: 800_000_000,
    });
  });

  test("authorizes trace downloads for Operators only and never runs an action on GET", async () => {
    const { ctx, db, result, store } = await bootstrap();
    makeDomainReady(store, result.domain.id);
    const alice = (
      await handleAdmin(
        store,
        env,
        ctx,
        {
          body: { address: "alice@example.com" },
          method: "POST",
          resource: "users",
        },
        db
      )
    ).body as { user: { id: string } };
    const account = (
      await handleAdmin(
        store,
        env,
        ctx,
        {
          body: { name: "team" },
          method: "POST",
          resource: "accounts",
        },
        db
      )
    ).body as { id: string };
    await handleAdmin(
      store,
      env,
      ctx,
      {
        body: { accountId: account.id, role: "admin", userId: alice.user.id },
        method: "POST",
        resource: "grants",
      },
      db
    );
    const accountAdmin = { ...ctx, userId: alice.user.id };
    const get = (caller: InternalContext, action: string, date?: string) =>
      handleAdmin(
        store,
        env,
        caller,
        {
          action,
          id: account.id,
          method: "GET",
          resource: "accounts",
          ...(date ? { query: { date } } : {}),
        },
        db
      );

    expect(await get(ctx, "trace", "2026-10-13")).toEqual({
      body: { accountId: account.id, date: "2026-10-13" },
      status: 200,
    });
    expect((await get(ctx, "trace", "13/10/2026")).status).toBe(400);
    expect((await get(accountAdmin, "trace")).status).toBe(403);
    // An Account admin may GET the Account, but a GET never reaches a write action.
    expect((await get(accountAdmin, "hold")).status).toBe(405);
    expect(store.getAccount(account.id).unwrap().hold).toBe(false);
  });

  test("queues every Grant revoked by a soft-delete", async () => {
    const { ctx, db, result, store } = await bootstrap();
    makeDomainReady(store, result.domain.id);
    const userResponse = await handleAdmin(
      store,
      env,
      ctx,
      {
        body: { address: "alice@example.com" },
        method: "POST",
        resource: "users",
      },
      db
    );
    const alice = userResponse.body as { user: { id: string } };
    const accountResponse = await handleAdmin(
      store,
      env,
      ctx,
      {
        body: { name: "team" },
        method: "POST",
        resource: "accounts",
      },
      db
    );
    const account = accountResponse.body as { id: string };
    await handleAdmin(
      store,
      env,
      ctx,
      {
        body: { accountId: account.id, role: "member", userId: alice.user.id },
        method: "POST",
        resource: "grants",
      },
      db
    );

    const deleted = await handleAdmin(
      store,
      env,
      ctx,
      { id: account.id, method: "DELETE", resource: "accounts" },
      db
    );

    expect(deleted.status).toBe(200);
    expect(pendingEffects(db)).toContainEqual(
      expect.objectContaining({
        accountId: account.id,
        kind: "revokeGrant",
        userId: alice.user.id,
      })
    );
  });

  test("unsuspend raises unsuspendSeq, clears the suspension and pushes it", async () => {
    const { ctx, db, result, store } = await bootstrap();
    const accountId = result.account.id;
    store
      .setAccountSettings(accountId, {
        sendingSuspended: true,
        suspendedAt: 1,
        suspensionReason: "complaint",
      })
      .unwrap();
    expect(settingsSnapshot(store, accountId)).toMatchObject({
      createdAt: store.getAccount(accountId).unwrap().createdAt,
      maxDelayedSendSeconds: 2_592_000,
      maxSizeUpload: 100_000_000,
      newAccountBudgetPerDay: 100,
      outboundBudgetPerDay: 500,
      sendingSuspended: true,
      unsuspendSeq: 0,
    });

    const unsuspend = () =>
      handleAdmin(
        store,
        env,
        ctx,
        {
          action: "unsuspend",
          body: { revokeAppPasswords: true },
          id: accountId,
          method: "POST",
          resource: "accounts",
        },
        db
      );
    expect((await unsuspend()).status).toBe(200);
    expect(store.getAccount(accountId).unwrap().settings).toEqual({
      sendingSuspended: false,
      unsuspendSeq: 1,
    });
    expect(settingsSnapshot(store, accountId)).toMatchObject({
      sendingSuspended: false,
      unsuspendSeq: 1,
    });
    expect(pendingEffects(db)).toContainEqual(
      expect.objectContaining({ accountId, kind: "settings" })
    );
    expect(
      store.listAudit({ action: "unsuspend", resourceId: accountId })
    ).toHaveLength(1);
    await unsuspend();
    expect(store.getAccount(accountId).unwrap().settings.unsuspendSeq).toBe(2);
  });

  test("suspend latches sending suspended, keeps an earlier suspension's reason and pushes it", async () => {
    const { ctx, db, result, store } = await bootstrap();
    const accountId = result.account.id;
    const post = (action: string) =>
      handleAdmin(
        store,
        env,
        ctx,
        { action, id: accountId, method: "POST", resource: "accounts" },
        db
      );
    expect((await post("suspend")).status).toBe(200);
    const suspended = store.getAccount(accountId).unwrap().settings;
    expect(suspended).toMatchObject({
      sendingSuspended: true,
      suspensionReason: "operator",
    });
    expect(settingsSnapshot(store, accountId)).toMatchObject({
      sendingSuspended: true,
      unsuspendSeq: 0,
    });
    expect(pendingEffects(db)).toContainEqual(
      expect.objectContaining({ accountId, kind: "settings" })
    );
    expect(
      store.listAudit({ action: "suspend", resourceId: accountId })
    ).toEqual([expect.objectContaining({ actorUserId: ctx.userId })]);

    // A second suspend answers the Account as it is.
    expect((await post("suspend")).status).toBe(200);
    expect(store.getAccount(accountId).unwrap().settings).toEqual(suspended);

    // Only an unsuspend lifts it, raising the sequence the Account compares.
    expect((await post("unsuspend")).status).toBe(200);
    expect(settingsSnapshot(store, accountId)).toMatchObject({
      sendingSuspended: false,
      unsuspendSeq: 1,
    });
  });

  test("rejects disabled callers and self-service external identity writes", async () => {
    const { ctx, db, result, store } = await bootstrap();
    const identityRead = await handleAdmin(
      store,
      env,
      ctx,
      {
        method: "GET",
        resource: "self-external-identity",
      },
      db
    );
    expect(identityRead).toMatchObject({
      body: { externalIdentity: "operator@example.com" },
      status: 200,
    });
    const identityWrite = await handleAdmin(
      store,
      env,
      ctx,
      {
        body: { externalIdentity: "other@example.com" },
        method: "PATCH",
        resource: "self-external-identity",
      },
      db
    );
    expect(identityWrite).toMatchObject({
      body: { code: "forbidden" },
      status: 403,
    });

    expect(store.deleteUser(result.user.id).isOk()).toBe(true);
    const disabled = await handleAdmin(
      store,
      env,
      ctx,
      {
        method: "GET",
        resource: "users",
      },
      db
    );
    expect(disabled).toMatchObject({
      body: { code: "unauthorized" },
      status: 401,
    });
  });

  test("queues removed address identities", async () => {
    const { ctx, db, result, store } = await bootstrap();
    makeDomainReady(store, result.domain.id);
    const accountResponse = await handleAdmin(
      store,
      env,
      ctx,
      {
        body: { name: "team" },
        method: "POST",
        resource: "accounts",
      },
      db
    );
    const account = accountResponse.body as { id: string };
    const created = await handleAdmin(
      store,
      env,
      ctx,
      {
        body: { accountId: account.id, address: "team@example.com" },
        method: "POST",
        resource: "addresses",
      },
      db
    );
    expect(created.status).toBe(201);

    const removed = await handleAdmin(
      store,
      env,
      ctx,
      { id: "team@example.com", method: "DELETE", resource: "addresses" },
      db
    );
    expect(removed.status).toBe(200);
    expect(pendingEffects(db)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ accountId: account.id, kind: "settings" }),
        expect.objectContaining({
          accountId: account.id,
          address: "team@example.com",
          kind: "removeIdentities",
        }),
      ])
    );
  });

  test("an Account's admins add, move and delete its Addresses, on Domains already set up", async () => {
    const { ctx, db, result, store } = await bootstrap();
    makeDomainReady(store, result.domain.id);
    const as = (userId: string, request: AdminRequest) =>
      handleAdmin(store, env, { ...ctx, userId }, request, db);
    const operator = (request: AdminRequest) => as(result.user.id, request);
    const user = async (address: string) =>
      (
        (
          await operator({
            body: { address },
            method: "POST",
            resource: "users",
          })
        ).body as { user: { id: string } }
      ).user.id;
    const shared = async (name: string) =>
      (
        (
          await operator({
            body: { name },
            method: "POST",
            resource: "accounts",
          })
        ).body as { id: string }
      ).id;
    const grant = (accountId: string, userId: string, role: string) =>
      operator({
        body: { accountId, role, userId },
        method: "POST",
        resource: "grants",
      });
    const create = (userId: string, accountId: string, address: string) =>
      as(userId, {
        body: { accountId, address },
        method: "POST",
        resource: "addresses",
      });
    const move = (userId: string, address: string, accountId: string) =>
      as(userId, {
        action: "move",
        body: { accountId },
        id: address,
        method: "POST",
        resource: "addresses",
      });
    const remove = (userId: string, address: string) =>
      as(userId, { id: address, method: "DELETE", resource: "addresses" });
    const forbidden = { body: { code: "forbidden" }, status: 403 };

    const alice = await user("alice@example.com");
    const bob = await user("bob@example.com");
    const team = await shared("team");
    const sales = await shared("sales");
    const other = await shared("other");
    await grant(team, alice, "admin");
    await grant(sales, alice, "admin");
    await grant(team, bob, "member");
    db.run("DELETE FROM do_outbox");

    // A Shared Account's first Address, added by its admin, still makes its first Identity (ADR 0067).
    expect(await create(alice, team, "team@example.com")).toMatchObject({
      status: 201,
    });
    expect(pendingEffects(db)).toContainEqual(
      expect.objectContaining({
        accountId: team,
        address: "team@example.com",
        kind: "startIdentity",
      })
    );
    expect(store.listAudit({ resourceId: "team@example.com" })).toMatchObject([
      { action: "post", actorUserId: alice, resourceType: "addresses" },
    ]);
    // A member, or an admin of another Account, is refused.
    expect(await create(bob, team, "bob-team@example.com")).toMatchObject(
      forbidden
    );
    expect(await create(alice, other, "x@example.com")).toMatchObject(
      forbidden
    );
    // Only on a Domain the Operator set up, refused as the Operator is refused.
    const unknownDomain = await create(alice, team, "team@elsewhere.test");
    expect(unknownDomain).toEqual(
      await create(result.user.id, team, "team@elsewhere.test")
    );
    expect(unknownDomain).toMatchObject({
      body: { code: "notFound" },
      status: 404,
    });

    // A move needs the admin of both Accounts.
    expect(await move(alice, "team@example.com", sales)).toMatchObject({
      body: { fromAccountId: team },
      status: 200,
    });
    expect(await move(alice, "team@example.com", other)).toMatchObject(
      forbidden
    );
    expect(await create(result.user.id, other, "o@example.com")).toMatchObject({
      status: 201,
    });
    expect(await move(alice, "o@example.com", team)).toMatchObject(forbidden);
    expect(await move(bob, "team@example.com", team)).toMatchObject(forbidden);
    expect(
      store.listAudit({ action: "move", resourceId: "team@example.com" })
    ).toMatchObject([{ actorUserId: alice }]);

    // Delete, on their own Account only.
    expect(await remove(bob, "team@example.com")).toMatchObject(forbidden);
    expect(await remove(alice, "o@example.com")).toMatchObject(forbidden);
    expect(await remove(alice, "team@example.com")).toMatchObject({
      status: 200,
    });
    expect(
      store.listAudit({ action: "delete", resourceId: "team@example.com" })
    ).toMatchObject([{ actorUserId: alice }]);
    expect(store.getAddress("o@example.com").isOk()).toBe(true);
    // A Personal Account keeps its last Address, for its owner as for the Operator.
    expect(await remove(alice, "alice@example.com")).toMatchObject({
      body: { code: "lastAddress" },
      status: 409,
    });

    // Its Primary Address is the owner's sign-in name: another admin of it may not move or
    // remove it, though they may an alias; the owner and the Operator may.
    const alicePersonal = store.getUser(alice).unwrap().personalAccountId;
    await grant(alicePersonal, bob, "admin");
    await grant(team, bob, "admin");
    expect(
      await create(alice, alicePersonal, "alias@example.com")
    ).toMatchObject({ status: 201 });
    const primaryRefused = {
      body: {
        code: "forbidden",
        message:
          "Only the owner or an Operator may move or remove a Primary Address",
      },
      status: 403,
    };
    expect(await remove(bob, "alice@example.com")).toMatchObject(
      primaryRefused
    );
    expect(await move(bob, "alice@example.com", team)).toMatchObject(
      primaryRefused
    );
    expect(await move(bob, "alias@example.com", team)).toMatchObject({
      status: 200,
    });
    expect(
      await create(alice, alicePersonal, "alias2@example.com")
    ).toMatchObject({ status: 201 });
    expect(await move(alice, "alice@example.com", team)).toMatchObject({
      status: 200,
    });
    expect(store.getUser(alice).unwrap().primaryAddress).toBe(
      "alias2@example.com"
    );
    expect(await remove(bob, "alias2@example.com")).toMatchObject(
      primaryRefused
    );
    expect(await remove(result.user.id, "alice@example.com")).toMatchObject({
      status: 200,
    });
  });

  test("coalesces concurrent idempotent actions", async () => {
    const { promise: gate, release } = deferred<null>();
    const { db, ctx, store } = await bootstrap();
    configureCloudflare(store, ctx.userId ?? "");
    let calls = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        calls += 1;
        await gate;
        return Response.json({ result: [], success: true });
      })
    );
    const request = {
      body: {},
      idempotencyKey: "probe-once",
      method: "POST",
      resource: "check-token",
    } as const;

    const first = handleAdmin(store, cloudflareEnv, ctx, request, db);
    const second = handleAdmin(store, cloudflareEnv, ctx, request, db);
    await Promise.resolve();
    release(null);
    const responses = await Promise.all([first, second]);
    const once = calls;
    expect(once).toBeGreaterThan(0);
    expect(responses[1]).toEqual(responses[0]);
    // A third call replays the stored response without probing again.
    expect(await handleAdmin(store, cloudflareEnv, ctx, request, db)).toEqual(
      responses[0]
    );
    // One probe's worth of calls: the second request joined the first.
    const probe = await handleAdmin(
      store,
      cloudflareEnv,
      ctx,
      { body: {}, method: "POST", resource: "check-token" },
      db
    );
    expect(probe.status).toBe(responses[0]?.status);
    expect(calls).toBe(2 * once);
  });

  test("rejects idempotency for one-time app-password secrets", async () => {
    const { ctx, db, result, store } = await bootstrap();
    const response = await handleAdmin(
      store,
      env,
      ctx,
      {
        body: { label: "phone", userId: result.user.id },
        idempotencyKey: "secret-response",
        method: "POST",
        resource: "app-passwords",
      },
      db
    );

    expect(response).toMatchObject({
      body: { code: "idempotencyNotSupported" },
      status: 400,
    });
    expect(store.listAppPasswords(result.user.id)).toHaveLength(1);
  });

  test("creates and lists an app password restricted by allow, and refuses one that cannot be", async () => {
    const { ctx, db, result, store } = await bootstrap();
    const create = (body: Record<string, unknown>) =>
      handleAdmin(
        store,
        env,
        ctx,
        {
          body: { label: "agent", userId: result.user.id, ...body },
          method: "POST",
          resource: "app-passwords",
        },
        db
      );
    const created = await create({ allow: ["mail:organise", "read"] });
    expect(created).toMatchObject({
      body: { allow: ["mail:organise", "read"], readOnly: false },
      status: 201,
    });
    for (const body of [
      { allow: ["mail:organise"] },
      { allow: ["read", "mail:everything"] },
      { allow: ["read"], readOnly: true },
      { allow: "read" },
    ]) {
      // oxlint-disable-next-line no-await-in-loop -- one create after another
      expect(await create(body), JSON.stringify(body)).toMatchObject({
        body: { code: "invalidArguments" },
        status: 400,
      });
    }
    const listed = await handleAdmin(
      store,
      env,
      ctx,
      {
        method: "GET",
        query: { userId: result.user.id },
        resource: "app-passwords",
      },
      db
    );
    // Both may be made in the same millisecond, when the list orders them by their random ids.
    expect(
      (listed.body as { label: string; allow: unknown }[]).map(
        ({ allow, label }) => ({ allow, label })
      )
    ).toEqual(
      expect.arrayContaining([
        { allow: null, label: "bootstrap" },
        { allow: ["mail:organise", "read"], label: "agent" },
      ])
    );
    expect(listed.body).toHaveLength(2);
  });
});

const versioned = (id: string) =>
  ({
    ...env,
    CF_VERSION_METADATA: { id, tag: "", timestamp: "" },
    ENVIRONMENT: "production",
  }) as unknown as Env;

const seedRequest = (body: unknown) => ({
  body,
  method: "POST",
  resource: "dev-seed",
});

describe("release and local-development routes", () => {
  test("records the running build's schema versions and lists them oldest first", async () => {
    const { db, store, ctx } = await bootstrap();
    const missing = await handleAdmin(
      store,
      env,
      ctx,
      { method: "GET", resource: "worker-versions" },
      db
    );
    expect(missing.status).toBe(503);

    const first = await handleAdmin(
      store,
      versioned("v-one"),
      ctx,
      {
        body: { version: "other" },
        method: "POST",
        resource: "worker-versions",
      },
      db
    );
    expect(first).toMatchObject({
      body: {
        recordedAt: expect.any(Number),
        schemaVersions: SCHEMA_VERSIONS,
        version: "v-one",
      },
      status: 200,
    });
    const again = await handleAdmin(
      store,
      versioned("v-one"),
      ctx,
      {
        body: { version: "v-one" },
        method: "POST",
        resource: "worker-versions",
      },
      db
    );
    expect(again.body).toEqual(first.body);
    vi.useFakeTimers({ now: Date.now() + 1000 });
    try {
      await handleAdmin(
        store,
        versioned("v-two"),
        ctx,
        {
          body: { version: "v-two" },
          method: "POST",
          resource: "worker-versions",
        },
        db
      );
    } finally {
      vi.useRealTimers();
    }
    const listed = await handleAdmin(
      store,
      versioned("v-two"),
      ctx,
      { method: "GET", resource: "worker-versions" },
      db
    );
    expect(listed.body).toEqual({
      currentVersion: "v-two",
      versions: [
        first.body,
        {
          recordedAt: expect.any(Number),
          schemaVersions: SCHEMA_VERSIONS,
          version: "v-two",
        },
      ],
    });
    expect(store.listAudit({ resourceType: "worker-versions" })).toHaveLength(
      2
    );
  });

  test("the audit list refuses a since or until that is not integer epoch milliseconds", async () => {
    const { db, store, ctx } = await bootstrap();
    const audit = (query: Record<string, string>) =>
      handleAdmin(
        store,
        env,
        ctx,
        { method: "GET", query, resource: "audit" },
        db
      );
    for (const query of [{ since: "yesterday" }, { until: "1.5" }]) {
      expect(await audit(query)).toEqual({
        body: {
          code: "invalidArguments",
          message: "since and until must be integer epoch milliseconds",
        },
        status: 400,
      });
    }
    expect(
      await audit({ since: "0", until: String(Date.now() + 1) })
    ).toMatchObject({
      body: [{ resourceType: "setup" }],
      status: 200,
    });
  });

  test("a method a resource route does not take is 405, as on an action route", async () => {
    const { db, store, ctx } = await bootstrap();
    for (const request of [
      { method: "PUT", resource: "users" },
      { method: "DELETE", resource: "worker-versions" },
    ]) {
      expect(
        await handleAdmin(store, versioned("v"), ctx, request, db)
      ).toEqual({
        body: {
          code: "invalidMethod",
          message: `Unsupported method ${request.method}`,
        },
        status: 405,
      });
    }
  });

  test("worker versions and the account-level token check are Operator-only", async () => {
    const { db, store, ctx } = await bootstrap();
    const member = await handleAdmin(
      store,
      env,
      ctx,
      {
        body: { address: "member@example.com" },
        method: "POST",
        resource: "users",
      },
      db
    );
    // The first Domain is still planned; let the second User be created.
    makeDomainReady(store, store.listDomains()[0]?.id ?? "");
    const created =
      member.status === 201
        ? member
        : await handleAdmin(
            store,
            env,
            ctx,
            {
              body: { address: "member@example.com" },
              method: "POST",
              resource: "users",
            },
            db
          );
    const memberCtx = {
      ...ctx,
      userId: (created.body as { user: { id: string } }).user.id,
    };
    for (const request of [
      { method: "GET", resource: "worker-versions" },
      { body: {}, method: "POST", resource: "worker-versions" },
      { body: {}, method: "POST", resource: "check-token" },
    ]) {
      expect(
        (await handleAdmin(store, versioned("v"), memberCtx, request, db))
          .status
      ).toBe(403);
    }
  });

  test("checks the Cloudflare token without a Domain, as the per-Domain route does", async () => {
    const { db, store, ctx, result } = await bootstrap();
    configureCloudflare(store, ctx.userId ?? "");
    stubCloudflare();
    const account = await handleAdmin(
      store,
      cloudflareEnv,
      ctx,
      { body: {}, method: "POST", resource: "check-token" },
      db
    );
    const perDomain = await handleAdmin(
      store,
      cloudflareEnv,
      ctx,
      {
        action: "check-token",
        body: {},
        id: result.domain.id,
        method: "POST",
        resource: "domains",
      },
      db
    );
    expect(account.status).toBe(200);
    expect(account.body).toEqual(perDomain.body);
    expect(account.body).toHaveProperty("missing");
  });

  test("a Directory restore names an object other than the live one, and export is no route", async () => {
    const { db, store, ctx, result } = await bootstrap();
    const jmap = vi.fn();
    const accountEnv = {
      ...env,
      ACCOUNT: { get: () => ({ jmap }), idFromName: (name: string) => name },
    } as unknown as Env;
    const restore = (body: unknown, method = "POST") =>
      handleAdmin(
        store,
        accountEnv,
        ctx,
        { body, id: "restore", method, resource: "directory" },
        db
      );
    expect(await restore({ from: "2026-10-01" })).toMatchObject({
      body: { code: "invalidArguments" },
      status: 400,
    });
    for (const method of ["POST", "DELETE"]) {
      // oxlint-disable-next-line no-await-in-loop -- one method after the other
      expect(
        await restore({ from: "2026-10-01", into: "directory" }, method)
      ).toMatchObject({ body: { code: "liveDirectory" }, status: 409 });
    }
    // Export is the CLI's walk over JMAP; the server has no export route.
    const exported = await handleAdmin(
      store,
      accountEnv,
      ctx,
      {
        action: "export",
        body: { format: "mbox" },
        id: result.account.id,
        method: "POST",
        resource: "accounts",
      },
      db
    );
    expect(exported.status).toBe(404);
    expect(jmap).not.toHaveBeenCalled();
  });

  test("reads, cancels and destructions on an Account never used are answered without creating its object", async () => {
    const { db, store, ctx, result } = await bootstrap();
    const get = vi.fn();
    const accountEnv = {
      ...env,
      ACCOUNT: { get, idFromName: (name: string) => name },
    } as unknown as Env;
    expect(store.getAccount(result.account.id).unwrap().placement).toBeNull();
    const status = await handleAdmin(
      store,
      accountEnv,
      ctx,
      {
        action: "import/status",
        body: {},
        id: result.account.id,
        method: "POST",
        resource: "accounts",
      },
      db
    );
    expect(status).toEqual({ body: { imports: [] }, status: 200 });
    const shares = await handleAdmin(
      store,
      accountEnv,
      ctx,
      {
        method: "GET",
        query: { accountId: result.account.id },
        resource: "shares",
      },
      db
    );
    expect(shares.status).toBe(200);
    expect(JSON.stringify(shares.body)).toContain('"list":[]');
    // One share, as the list and the delete, needs the Account named.
    for (const method of ["GET", "DELETE"]) {
      expect(
        await handleAdmin(
          store,
          accountEnv,
          ctx,
          { id: "s1", method, resource: "shares" },
          db
        )
      ).toEqual({
        body: { code: "invalidArguments", message: "accountId is required" },
        status: 400,
      });
    }
    // Nothing to cancel or destroy either: answered here too.
    const cancel = await handleAdmin(
      store,
      accountEnv,
      ctx,
      {
        action: "import/cancel",
        body: { importId: "i1" },
        id: result.account.id,
        method: "POST",
        resource: "accounts",
      },
      db
    );
    expect(cancel.status).toBe(404);
    const destroyed = await handleAdmin(
      store,
      accountEnv,
      ctx,
      {
        id: "s1",
        method: "DELETE",
        query: { accountId: result.account.id },
        resource: "shares",
      },
      db
    );
    expect(destroyed).toEqual({
      body: { code: "notFound", message: "No such share" },
      status: 404,
    });
    expect(store.listAudit({ resourceType: "shares" })).toEqual([]);
    expect(get).not.toHaveBeenCalled();
  });

  test("a share delete is audited when the Account destroyed it and 404 when it did not", async () => {
    const { db, store, ctx, result } = await bootstrap();
    store
      .recordPlacement(result.account.id, {
        at: 1,
        colo: null,
        continent: null,
        via: "jmap",
      })
      .unwrap();
    const answers = [
      { destroyed: ["s1"], notDestroyed: null },
      { destroyed: [], notDestroyed: { s2: { type: "notFound" } } },
    ];
    const accountEnv = {
      ...env,
      ACCOUNT: {
        get: () => ({
          jmap: () =>
            Promise.resolve({
              methodResponses: [["Share/set", answers.shift(), "admin"]],
            }),
        }),
        idFromName: (name: string) => name,
      },
    } as unknown as Env;
    const destroy = (id: string) =>
      handleAdmin(
        store,
        accountEnv,
        ctx,
        {
          id,
          method: "DELETE",
          query: { accountId: result.account.id },
          resource: "shares",
        },
        db
      );

    expect(await destroy("s1")).toMatchObject({
      body: {
        methodResponses: [["Share/set", { destroyed: ["s1"] }, "admin"]],
      },
      status: 200,
    });
    expect(await destroy("s2")).toEqual({
      body: { code: "notFound", message: "No such share" },
      status: 404,
    });
    expect(store.listAudit({ resourceType: "shares" })).toEqual([
      expect.objectContaining({ resourceId: "s1" }),
    ]);
  });

  test("import start, status and cancel call the Account's Import methods and audit no password", async () => {
    const { db, store, ctx, result } = await bootstrap();
    const calls: unknown[] = [];
    const answers: unknown[] = [
      {
        methodResponses: [
          [
            "Import/set",
            {
              created: {
                start: {
                  host: "imap.example.com",
                  id: "i1",
                  status: "queued",
                  username: "alice",
                },
              },
            },
            "admin",
          ],
        ],
      },
      {
        methodResponses: [
          [
            "Import/set",
            {
              notCreated: {
                start: {
                  description: "the Account already has an Import",
                  existingId: "i1",
                  type: "alreadyExists",
                },
              },
            },
            "admin",
          ],
        ],
      },
      {
        methodResponses: [
          [
            "Import/set",
            {
              notCreated: {
                start: {
                  description: "Gmail needs an app password",
                  type: "unsupportedProvider",
                },
              },
            },
            "admin",
          ],
        ],
      },
      {
        methodResponses: [
          ["Import/get", { list: [{ id: "i1", status: "running" }] }, "admin"],
        ],
      },
      {
        methodResponses: [["Import/set", { updated: { i1: null } }, "admin"]],
      },
      {
        methodResponses: [
          ["Import/set", { notUpdated: { i2: { type: "notFound" } } }, "admin"],
        ],
      },
    ];
    const contexts: InternalContext[] = [];
    const accountEnv = {
      ...env,
      ACCOUNT: {
        get: () => ({
          jmap: (callContext: InternalContext, body: unknown) => {
            contexts.push(callContext);
            calls.push(body);
            // The Account's first use records its placement, as its object does on creation.
            store
              .recordPlacement(result.account.id, {
                at: 1,
                colo: null,
                continent: null,
                via: callContext.via ?? "unrecorded",
              })
              .unwrap();
            return Promise.resolve(answers.shift());
          },
        }),
        idFromName: (name: string) => name,
      },
    } as unknown as Env;
    const post = (action: string, body: Record<string, unknown>) =>
      handleAdmin(
        store,
        accountEnv,
        ctx,
        {
          action,
          body,
          id: result.account.id,
          method: "POST",
          resource: "accounts",
        },
        db
      );
    const start = {
      extra: "dropped",
      host: "imap.example.com",
      password: "secret",
      username: "alice",
    };
    expect(await post("import/start", start)).toEqual({
      body: {
        host: "imap.example.com",
        id: "i1",
        status: "queued",
        username: "alice",
      },
      status: 201,
    });
    expect(calls[0]).toMatchObject({
      methodCalls: [
        [
          "Import/set",
          {
            accountId: result.account.id,
            create: {
              start: {
                host: "imap.example.com",
                password: "secret",
                username: "alice",
              },
            },
          },
          "admin",
        ],
      ],
    });
    expect(JSON.stringify(calls[0])).not.toContain("dropped");
    // Starting an Import on an Account never used is its first use, from the Directory.
    expect(contexts[0]?.via).toBe("admin");
    expect(store.getAccount(result.account.id).unwrap().placement?.via).toBe(
      "admin"
    );
    expect(await post("import/start", start)).toMatchObject({
      body: { code: "alreadyExists", details: { existingId: "i1" } },
      status: 409,
    });
    // A refusal with nothing to add has no `details`.
    expect(await post("import/start", start)).toEqual({
      body: {
        code: "unsupportedProvider",
        message: "Gmail needs an app password",
      },
      status: 400,
    });
    expect(await post("import/status", {})).toEqual({
      body: { imports: [{ id: "i1", status: "running" }] },
      status: 200,
    });
    expect(await post("import/cancel", { importId: "i1" })).toEqual({
      body: { importId: "i1", status: "canceled" },
      status: 200,
    });
    expect(await post("import/cancel", { importId: "i2" })).toMatchObject({
      status: 404,
    });
    expect(await post("import/cancel", {})).toMatchObject({ status: 400 });
    const audit = [
      ...store.listAudit({ action: "import/start" }),
      ...store.listAudit({ action: "import/cancel" }),
    ];
    expect(audit).toHaveLength(2);
    expect(JSON.stringify(audit)).not.toContain("secret");
  });

  test("an Import start on an Account never used and unhinted hints it from the Operator's entry colo", async () => {
    const { db, store, ctx, result } = await bootstrap();
    const create = async (body: Record<string, unknown>) =>
      (
        (await handleAdmin(
          store,
          env,
          ctx,
          {
            body,
            method: "POST",
            resource: "accounts",
          },
          db
        )) as { body: { id: string } }
      ).body.id;
    const unmapped = await create({ name: "unmapped" });
    const placed = await create({ name: "placed" });
    store
      .recordPlacement(placed, {
        at: 1,
        colo: "NRT",
        continent: "AS",
        via: "jmap",
      })
      .unwrap();
    const hinted = await create({ locationHint: "apac-ne", name: "hinted" });
    store.setSetting("placement.defaultLocationHint", "eeur", ctx.userId);
    const defaulted = await create({ name: "defaulted" });
    const gets: { name: string; hint: unknown }[] = [];
    const accountEnv = {
      ...env,
      ACCOUNT: {
        get: (name: string, options?: { locationHint?: string }) => {
          gets.push({ hint: options?.locationHint, name });
          return {
            jmap: () =>
              Promise.resolve({
                methodResponses: [
                  ["Import/set", { created: { start: { id: "i1" } } }, "admin"],
                ],
              }),
          };
        },
        idFromName: (name: string) => name,
      },
    } as unknown as Env;
    const start = (accountId: string, colo: string) =>
      handleAdmin(
        store,
        accountEnv,
        { ...ctx, entry: { colo, continent: null } },
        {
          action: "import/start",
          body: { host: "imap.example.com", password: "p", username: "u" },
          id: accountId,
          method: "POST",
          resource: "accounts",
        },
        db
      );
    const hintOf = (accountId: string) =>
      store.getAccount(accountId).unwrap().locationHint;

    expect((await start(result.account.id, "MRS")).status).toBe(201);
    expect((await start(unmapped, "ZZZ")).status).toBe(201);
    expect((await start(placed, "MRS")).status).toBe(201);
    expect((await start(hinted, "MRS")).status).toBe(201);
    expect((await start(defaulted, "MRS")).status).toBe(201);
    expect(gets).toEqual([
      { hint: "weur", name: result.account.id },
      { hint: undefined, name: unmapped },
      { hint: undefined, name: placed },
      { hint: "apac-ne", name: hinted },
      { hint: "eeur", name: defaulted },
    ]);
    expect(
      [result.account.id, unmapped, placed, hinted, defaulted].map(hintOf)
    ).toEqual(["weur", null, null, "apac-ne", "eeur"]);
  });

  test("an Import start the object check refuses never reaches the Account, hints it or places it", async () => {
    const { db, store, ctx, result } = await bootstrap();
    const get = vi.fn();
    const accountEnv = {
      ...env,
      ACCOUNT: { get, idFromName: (name: string) => name },
    } as unknown as Env;
    const start = (body: Record<string, unknown>) =>
      handleAdmin(
        store,
        accountEnv,
        { ...ctx, entry: { colo: "MRS", continent: null } },
        {
          action: "import/start",
          body,
          id: result.account.id,
          method: "POST",
          resource: "accounts",
        },
        db
      );

    // The message is one line naming the properties, though the validator's text is several.
    expect(await start({ password: "p" })).toEqual({
      body: {
        code: "invalidProperties",
        details: { properties: ["host", "username"] },
        message: "Invalid import: host, username",
      },
      status: 400,
    });
    expect(
      await start({ host: "127.0.0.1", password: "p", username: "u" })
    ).toMatchObject({
      body: {
        code: "invalidProperties",
        details: { properties: ["host"] },
        message: expect.stringMatching(/^Invalid import: host \(.+\)$/u),
      },
      status: 400,
    });
    expect(
      await start({
        host: "imap.example.com",
        password: "p",
        port: 143,
        username: "u",
      })
    ).toMatchObject({
      body: { code: "invalidProperties", details: { properties: ["port"] } },
      status: 400,
    });
    expect(get).not.toHaveBeenCalled();
    expect(store.getAccount(result.account.id).unwrap()).toMatchObject({
      locationHint: null,
      placement: null,
    });
    expect(store.listAudit({ action: "import/start" })).toEqual([]);
  });

  test("settings report a read-only deployment.environment", async () => {
    const { db, store, ctx } = await bootstrap();
    const production = { ...env, ENVIRONMENT: "production" } as Env;
    const listed = await handleAdmin(
      store,
      production,
      ctx,
      { method: "GET", resource: "settings" },
      db
    );
    expect(listed.body).toMatchObject({
      canonicalHost: "mail.example.com",
      "deployment.environment": "production",
    });
    expect(listed.body).not.toHaveProperty("vapid.privateJwk");
    const patched = await handleAdmin(
      store,
      production,
      ctx,
      {
        body: { "deployment.environment": "dev" },
        method: "PATCH",
        resource: "settings",
      },
      db
    );
    expect(patched).toMatchObject({
      body: { code: "readOnlySetting" },
      status: 400,
    });
    expect(store.getSetting("deployment.environment")).toBeUndefined();
  });

  test("settings report DIRECTORY_LOCATION_HINT read-only, as set or null", async () => {
    const { db, store, ctx } = await bootstrap();
    const read = async (worker: Env) =>
      (
        await handleAdmin(
          store,
          worker,
          ctx,
          { method: "GET", resource: "settings" },
          db
        )
      ).body;
    expect(await read(env)).toMatchObject({
      "deployment.directoryLocationHint": null,
    });
    const hinted = { ...env, DIRECTORY_LOCATION_HINT: "weur" } as Env;
    expect(await read(hinted)).toMatchObject({
      "deployment.directoryLocationHint": "weur",
    });
    const patched = await handleAdmin(
      store,
      hinted,
      ctx,
      {
        body: { "deployment.directoryLocationHint": "apac" },
        method: "PATCH",
        resource: "settings",
      },
      db
    );
    expect(patched).toMatchObject({
      body: { code: "readOnlySetting" },
      status: 400,
    });
  });

  test("settings report the outbound sandbox read-only, and only while it is on", async () => {
    const { db, store, ctx } = await bootstrap();
    const read = async (worker: Env) =>
      (
        await handleAdmin(
          store,
          worker,
          ctx,
          { method: "GET", resource: "settings" },
          db
        )
      ).body;
    expect(await read(env)).not.toHaveProperty(
      "deployment.outboundRecipientScope"
    );
    const staging = {
      ...env,
      ENVIRONMENT: "staging",
      OUTBOUND_RECIPIENT_SCOPE: "own-domains",
    } as Env;
    expect(await read(staging)).toMatchObject({
      "deployment.outboundAlertAllowlist": false,
      "deployment.outboundRecipientScope": "own-domains",
      "deployment.outboundTestAllowlist": false,
    });
    // Whether alert mail has an allowlist, never its addresses.
    const listed = await read({
      ...staging,
      OUTBOUND_ALERT_RECIPIENTS: "owner@elsewhere.example",
    } as Env);
    expect(listed).toMatchObject({ "deployment.outboundAlertAllowlist": true });
    expect(JSON.stringify(listed)).not.toContain("elsewhere");
    const tested = await read({
      ...staging,
      OUTBOUND_TEST_RECIPIENTS: "tester@elsewhere.example",
    } as Env);
    expect(tested).toMatchObject({
      "deployment.outboundAlertAllowlist": false,
      "deployment.outboundTestAllowlist": true,
    });
    expect(JSON.stringify(tested)).not.toContain("elsewhere");
    expect(await read(env)).not.toHaveProperty(
      "deployment.outboundAlertAllowlist"
    );
    expect(
      await read({
        ...env,
        OUTBOUND_TEST_RECIPIENTS: "tester@elsewhere.example",
      } as Env)
    ).not.toHaveProperty("deployment.outboundTestAllowlist");
    const patched = await handleAdmin(
      store,
      staging,
      ctx,
      {
        body: { "deployment.outboundRecipientScope": "" },
        method: "PATCH",
        resource: "settings",
      },
      db
    );
    expect(patched).toMatchObject({
      body: { code: "readOnlySetting" },
      status: 400,
    });
  });
});

describe("dev seed", () => {
  const dev = { ...env, ENVIRONMENT: "dev" } as Env;
  const fixture = {
    account: { displayName: "Support", name: "support" },
    setup: {
      accessAudience: "local-dev",
      accessCertsUrl:
        "https://example.cloudflareaccess.com/cdn-cgi/access/certs",
      address: "operator@example.test",
      canonicalHost: "localhost:8787",
      displayName: "Local Operator",
      domain: "example.test",
    },
    users: [
      { address: "ada@example.test", displayName: "Ada" },
      { address: "lin@example.test", displayName: "Lin" },
    ],
  };

  test("bootstraps a ready Domain, two Users and a Shared Account at once", async () => {
    const { db, store } = setup();
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const response = await handleAdmin(
      store,
      dev,
      anonymous,
      seedRequest(fixture),
      db
    );
    expect(response.status).toBe(200);
    const body = response.body as {
      appPassword: string;
      account: { id: string; kind: string };
      domain: { status: string };
      users: { user: { primaryAddress: string } }[];
    };
    expect(body.appPassword).toEqual(expect.any(String));
    expect(body.domain.status).toBe("ready");
    expect(body.account).toMatchObject({ kind: "shared", name: "support" });
    expect(body.users.map((entry) => entry.user.primaryAddress)).toEqual([
      "ada@example.test",
      "lin@example.test",
    ]);
    expect(store.listUsers()).toHaveLength(3);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(
      pendingEffects(db).filter((row) => row.kind === "settings")
    ).toHaveLength(4);

    const replay = await handleAdmin(
      store,
      dev,
      anonymous,
      seedRequest(fixture),
      db
    );
    expect(replay.status).toBe(409);
  });

  test("is refused in deployed environments and after setup", async () => {
    const { db, store } = setup();
    const staging = await handleAdmin(
      store,
      { ...env, ENVIRONMENT: "staging" } as Env,
      anonymous,
      seedRequest(fixture),
      db
    );
    expect(staging.status).toBe(403);
    expect(store.listUsers()).toHaveLength(0);
    const { db: setUpDb, store: setUpStore, ctx } = await bootstrap();
    expect(
      (
        await handleAdmin(
          setUpStore,
          dev,
          anonymous,
          seedRequest(fixture),
          setUpDb
        )
      ).status
    ).toBe(409);
    // A User never reaches the seed, even with a valid credential.
    expect(
      (await handleAdmin(setUpStore, dev, ctx, seedRequest(fixture), setUpDb))
        .status
    ).toBe(409);
  });

  test("rolls everything back when one fixture row fails", async () => {
    const { db, store } = setup();
    const response = await handleAdmin(
      store,
      dev,
      anonymous,
      seedRequest({
        ...fixture,
        users: [
          { address: "ada@example.test" },
          { address: "lin@elsewhere.test" },
        ],
      }),
      db
    );
    expect(response.status).toBe(404);
    expect(store.listUsers()).toHaveLength(0);
    expect(store.listDomains()).toHaveLength(0);
    expect(store.getSetting("setup.complete")).toBeUndefined();
    expect(pendingEffects(db)).toHaveLength(0);
  });
});

test("the Account schema version counts the store and the Worker's own migrations", () => {
  const db = openStoreDb();
  try {
    storeMigrate(db);
    migrateAccount(db);
    expect(SCHEMA_VERSIONS.Account).toBe(
      STORE_SCHEMA_VERSION + Number(meta(db, "do_schema_version"))
    );
    expect(SCHEMA_VERSIONS.Directory).toBeGreaterThan(1);
  } finally {
    db.close();
  }
});

describe("metrics views", () => {
  const SQL_URL =
    "https://api.cloudflare.com/client/v4/accounts/account/analytics_engine/sql";
  const metricsEnv = {
    ...cloudflareEnv,
    ENVIRONMENT: "dev",
  } as unknown as Env;

  /** Stubs the Analytics Engine SQL API; `answer` sees each statement and returns its rows or a Response. */
  const stubSql = (
    answer: (sql: string) => Record<string, unknown>[] | Response = () => []
  ) => {
    const statements: string[] = [];
    const fetchMock = vi.fn(
      (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
        expect(String(input)).toBe(SQL_URL);
        expect(new Headers(init?.headers).get("authorization")).toBe(
          "Bearer token"
        );
        const sql = String(init?.body);
        statements.push(sql);
        const rows = answer(sql);
        return Promise.resolve(
          rows instanceof Response ? rows : Response.json({ data: rows })
        );
      }
    );
    vi.stubGlobal("fetch", fetchMock);
    return { fetchMock, statements };
  };

  const view = (
    state: Awaited<ReturnType<typeof bootstrap>>,
    query: Record<string, string>,
    options: {
      env?: Env;
      userId?: string;
      localAlerts?: string[];
      /** What the alert job's last evaluation found. */
      found?: string[];
    } = {}
  ) =>
    handleAdmin(
      state.store,
      options.env ?? metricsEnv,
      options.userId ? { ...state.ctx, userId: options.userId } : state.ctx,
      { method: "GET", query, resource: "metrics" },
      state.db,
      {
        confirmedAlerts: (found) =>
          Promise.resolve(
            found.filter(
              (condition) =>
                condition !== "deliveryRetryBacklog" ||
                (options.found ?? []).includes(condition)
            )
          ),
        localAlerts: () => Promise.resolve(options.localAlerts ?? []),
      }
    );

  test("is Operator only", async () => {
    const state = await bootstrap();
    configureCloudflare(state.store, state.ctx.userId as string);
    const { fetchMock } = stubSql();
    makeDomainReady(state.store, state.result.domain.id);
    const created = await handleAdmin(
      state.store,
      env,
      state.ctx,
      {
        body: { address: "alice@example.com" },
        method: "POST",
        resource: "users",
      },
      state.db
    );
    const alice = created.body as { user: { id: string } };

    expect(
      await view(state, { view: "summary" }, { userId: alice.user.id })
    ).toMatchObject({ body: { code: "forbidden" }, status: 403 });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  test("answers 501 naming the configuration when the SQL API is not configured", async () => {
    const state = await bootstrap();
    const { fetchMock } = stubSql();

    // The token alone is not enough: the account id setting is needed too.
    expect(await view(state, {})).toMatchObject({
      body: { code: "metricsNotConfigured" },
      status: 501,
    });
    configureCloudflare(state.store, state.ctx.userId as string);
    expect(
      await view(state, {}, { env: { ...env, ENVIRONMENT: "dev" } })
    ).toMatchObject({ status: 501 });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  test("runs the view's SQL template over the range and answers numeric rows", async () => {
    const state = await bootstrap();
    configureCloudflare(state.store, state.ctx.userId as string);
    const { statements } = stubSql(() => [
      { domain: "example.com", events: "3", outcome: "stored", reason: "" },
    ]);
    const until = Math.floor(Date.now() / 86_400_000) * 86_400_000;
    const since = until - 86_400_000;

    const response = await view(state, {
      since: String(since),
      until: String(until),
      view: "deliveries",
    });

    expect(response).toEqual({
      body: {
        rows: [
          { domain: "example.com", events: 3, outcome: "stored", reason: "" },
        ],
        since,
        until,
        view: "deliveries",
      },
      status: 200,
    });
    expect(statements).toEqual([
      `SELECT blob2 AS domain, blob3 AS outcome, blob4 AS reason, SUM(_sample_interval * double1) AS events FROM cubby_dev WHERE timestamp >= toDateTime(${since / 1000}) AND timestamp < toDateTime(${until / 1000}) AND index1 IN ('deliveries', 'deliveryErrors') GROUP BY domain, outcome, reason ORDER BY events DESC LIMIT 1000`,
    ]);
  });

  test("refuses unknown views and unbounded or malformed ranges before querying", async () => {
    const state = await bootstrap();
    configureCloudflare(state.store, state.ctx.userId as string);
    const { fetchMock } = stubSql();
    const now = Date.now();

    for (const query of [
      { view: "summary' OR 1=1 --" },
      { view: "alerts2" },
      { since: "1; DROP TABLE x", view: "summary" },
      { since: String(now), until: String(now - 1) },
      { since: String(now - 40 * 86_400_000), until: String(now) },
      {
        since: String(now - 100 * 86_400_000),
        until: String(now - 95 * 86_400_000),
      },
      { since: "1.5" },
    ]) {
      expect(await view(state, query)).toMatchObject({
        body: { code: "invalidArguments" },
        status: 400,
      });
    }
    expect(fetchMock).not.toHaveBeenCalled();
  });

  test("answers 502 when the SQL API refuses the query", async () => {
    const state = await bootstrap();
    configureCloudflare(state.store, state.ctx.userId as string);
    stubSql(() => new Response("authentication error", { status: 403 }));

    expect(await view(state, { view: "jobs" })).toMatchObject({
      body: {
        code: "metricsQueryFailed",
        message: "Analytics Engine answered 403: authentication error",
      },
      status: 502,
    });
  });

  test("lets a fault of its own code fail the request instead of reporting a query failure", async () => {
    const state = await bootstrap();
    configureCloudflare(state.store, state.ctx.userId as string);
    const { fetchMock } = stubSql();

    // No such dataset name can reach the SQL: the template refuses it, a code fault.
    await expect(
      view(
        state,
        { view: "jobs" },
        { env: { ...metricsEnv, ENVIRONMENT: "QA-1" } as unknown as Env }
      )
    ).rejects.toThrow("Refusing an SQL table outside the cubby datasets");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  test("the alerts view raises the retry backlog only when the alert job's last evaluation found it too", async () => {
    const state = await bootstrap();
    configureCloudflare(state.store, state.ctx.userId as string);
    stubSql((sql) =>
      sql.includes("index1 = 'deliveryQueue'")
        ? [{ events: 60, outcome: "enqueued" }]
        : []
    );
    const active = async (found: string[]) => {
      const response = await view(state, { view: "alerts" }, { found });
      return (
        response.body as { alerts: { active: boolean; condition: string }[] }
      ).alerts
        .filter((alert) => alert.active)
        .map((alert) => alert.condition);
    };

    expect(await active([])).toEqual([]);
    expect(await active(["deliveryRetryBacklog"])).toEqual([
      "deliveryRetryBacklog",
    ]);
  });

  test("the alerts view evaluates the Analytics Engine and Directory conditions", async () => {
    const state = await bootstrap();
    configureCloudflare(state.store, state.ctx.userId as string);
    // The send-event flow query sees the events too, so sendEventsSilent stays off.
    stubSql((sql) =>
      sql.includes("index1 = 'deliveryQueue'") || sql.includes("'applied'")
        ? []
        : [
            {
              events: 19,
              metric: "sendAttempts",
              outcome: "accepted",
              reason: "250",
            },
            {
              events: 1,
              metric: "sendAttempts",
              outcome: "permanent",
              reason: "E_SENDER_NOT_VERIFIED",
            },
            { events: 1, metric: "sqliteFull", outcome: "full", reason: "" },
          ]
    );

    const response = await view(
      state,
      { view: "alerts" },
      { localAlerts: ["postDeploySweepFailed"] }
    );

    expect(response.status).toBe(200);
    const body = response.body as {
      alerts: { active: boolean; condition: string }[];
      analytics: string;
    };
    expect(body.analytics).toBe("ok");
    expect(
      body.alerts
        .filter((alert) => alert.active)
        .map((alert) => alert.condition)
    ).toEqual(["sqliteFull", "postDeploySweepFailed"]);
    expect(body.alerts.map((alert) => alert.condition)).toContain(
      "sendPermanentFailures"
    );
  });

  test("the alerts view still reports the Directory's conditions without Analytics Engine", async () => {
    const state = await bootstrap();
    const { fetchMock } = stubSql();

    expect(
      await view(
        state,
        { view: "alerts" },
        { localAlerts: ["domain:example.com"] }
      )
    ).toMatchObject({
      body: {
        alerts: [{ active: true, condition: "domain:example.com" }],
        analytics: "notConfigured",
      },
      status: 200,
    });
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
