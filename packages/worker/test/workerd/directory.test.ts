/* oxlint-disable no-await-in-loop, unicorn/no-await-expression-member -- guard checks are ordered inside the real DO */
/// <reference types="@cloudflare/vitest-plugin/types" />
import {
  DirectoryStore,
  LATEST_SCHEMA_VERSION,
  migrate,
  newAppPassword,
  newSessionToken,
} from "@cubby/directory";
import type { Db } from "@cubby/directory";
import { durableObjectDb } from "@cubby/sql/durable-object";
import { env, evictDurableObject, runInDurableObject } from "cloudflare:test";
import { describe, expect, test, vi } from "vitest";

import { INTERNAL_HEADER, internalContext } from "../../src/contracts";
import type { PushDirectoryRpc } from "../../src/contracts";
import type { Directory } from "../../src/directory/directory-do";
import { settingsSnapshot } from "../../src/directory/settings";
import type { Env } from "../../src/env";

const bindings = env as unknown as Env;
const marker = "test-internal-marker";
const context = internalContext(marker, "directory-test");

const alertMail = (to: string) => ({
  from: "alerts@staging.example",
  subject: "s",
  text: "t",
  to,
});

const instance = async (name: string) => {
  // Only the live Directory answers: each test's object is the one DIRECTORY_NAME names.
  bindings.DIRECTORY_NAME = name;
  const stub = bindings.DIRECTORY.get(bindings.DIRECTORY.idFromName(name));
  await runInDurableObject(stub, (object: Directory) => {
    // Inject the test-only secret without changing production Wrangler bindings.
    (object as unknown as { env: Env }).env.INTERNAL_MARKER = marker;
  });
  return stub as unknown as PushDirectoryRpc & {
    fetch: (request: Request) => Promise<Response>;
  };
};

describe("Directory RPC in workerd", () => {
  test("rearms the alarm promptly while a bounded reconciliation batch remains", async () => {
    const name = "job-continuation";
    const rpc = await instance(name);
    const stub = bindings.DIRECTORY.get(bindings.DIRECTORY.idFromName(name));
    await runInDurableObject(stub, (object: Directory, state) => {
      // Only the live Directory runs jobs: this object is the one DIRECTORY_NAME names.
      (object as unknown as { env: Env }).env.DIRECTORY_NAME = name;
      const store = new DirectoryStore(durableObjectDb(state.storage));
      for (let i = 0; i < 9; i += 1) {
        store.addDomain(`domain${i}.com`, "zone").unwrap();
      }
    });
    const started = Date.now();
    await rpc.runScheduled(context, started);
    await runInDurableObject(stub, async (_object, state) => {
      expect(await state.storage.getAlarm()).toBeLessThan(started + 10_000);
      expect(await state.storage.get("jobs.reconcileCursor")).toBe(8);
    });
    await rpc.runScheduled(context, started + 1000);
    await runInDurableObject(stub, async (object: Directory, state) => {
      expect(await state.storage.get("jobs.reconcileCursor")).toBe(0);
      delete (object as unknown as { env: Partial<Env> }).env.DIRECTORY_NAME;
    });
  });
  test("names every Domain for the outbound sandbox, and keeps alert mail inside it and its allowlist", async () => {
    const name = "outbound-sandbox";
    await instance(name);
    const stub = bindings.DIRECTORY.get(bindings.DIRECTORY.idFromName(name));
    await runInDurableObject(stub, async (object: Directory, state) => {
      const store = new DirectoryStore(durableObjectDb(state.storage));
      store.addDomain("staging.example", "zone").unwrap();
      store.addDomain("Second.Example", "zone").unwrap();
      expect((await object.sandboxDomains(context)).toSorted()).toEqual([
        "second.example",
        "staging.example",
      ]);
      const sent: string[] = [];
      const objectEnv = (object as unknown as { env: Env }).env;
      const { SEND } = objectEnv;
      objectEnv.SEND = {
        send: (message: { to: string }) => {
          sent.push(message.to);
          return Promise.resolve({ messageId: "id" });
        },
      } as unknown as SendEmail;
      const logged = vi.spyOn(console, "error").mockImplementation(() => {});
      try {
        const services = (
          object as unknown as {
            jobServices: (ctx: typeof context) => {
              sendMail: (mail: {
                from: string;
                subject: string;
                text: string;
                to: string;
              }) => Promise<void>;
            };
          }
        ).jobServices(context);
        objectEnv.OUTBOUND_RECIPIENT_SCOPE = "own-domains";
        await services.sendMail(alertMail("owner@elsewhere.example"));
        await services.sendMail(alertMail("ops@second.example"));
        expect(sent).toEqual(["ops@second.example"]);
        // Without an allowlist the drop is logged at error level, naming the missing binding.
        expect(logged).toHaveBeenCalledOnce();
        expect(String(logged.mock.calls[0]?.[0])).toContain(
          "OUTBOUND_ALERT_RECIPIENTS is not set"
        );

        // With one, alert mail also goes to its exact addresses, matched after lowercasing.
        sent.length = 0;
        objectEnv.OUTBOUND_ALERT_RECIPIENTS =
          " Owner@Elsewhere.example , pager@other.example";
        for (const to of [
          "owner@elsewhere.example",
          "OWNER@elsewhere.EXAMPLE",
          "pager@other.example",
          // Not listed: another address, a subaddress, another domain, a superdomain.
          "someone@elsewhere.example",
          "owner+alerts@elsewhere.example",
          "owner@other.example",
          "owner@elsewhere.example.evil",
          "owner@example",
        ]) {
          await services.sendMail(alertMail(to));
        }
        expect(sent).toEqual([
          "owner@elsewhere.example",
          "OWNER@elsewhere.EXAMPLE",
          "pager@other.example",
        ]);
        expect(logged).toHaveBeenCalledTimes(6);
        expect(String(logged.mock.calls[5]?.[0])).toContain(
          "not in OUTBOUND_ALERT_RECIPIENTS"
        );

        // The test allowlist reaches alert mail too.
        sent.length = 0;
        objectEnv.OUTBOUND_TEST_RECIPIENTS = "tester@other.example";
        await services.sendMail(alertMail("tester@other.example"));
        expect(sent).toEqual(["tester@other.example"]);

        sent.length = 0;
        delete objectEnv.OUTBOUND_ALERT_RECIPIENTS;
        delete objectEnv.OUTBOUND_TEST_RECIPIENTS;
        delete objectEnv.OUTBOUND_RECIPIENT_SCOPE;
        await services.sendMail(alertMail("owner@elsewhere.example"));
        expect(sent).toEqual(["owner@elsewhere.example"]);
      } finally {
        objectEnv.SEND = SEND;
        delete objectEnv.OUTBOUND_ALERT_RECIPIENTS;
        delete objectEnv.OUTBOUND_TEST_RECIPIENTS;
        delete objectEnv.OUTBOUND_RECIPIENT_SCOPE;
        logged.mockRestore();
      }
    });
  });
  test("failed migrations serve 503 and retry on the next wake", async () => {
    const name = "migration-failure";
    await instance(name);
    const stub = bindings.DIRECTORY.get(bindings.DIRECTORY.idFromName(name));
    await runInDurableObject(stub, (_object, state) => {
      state.storage.sql.exec(
        "UPDATE meta SET value = 0 WHERE key = 'schema_version'"
      );
    });
    await evictDurableObject(stub);
    const failed = await instance(name);
    const request = new Request("https://internal/", {
      headers: { [INTERNAL_HEADER]: JSON.stringify(context) },
    });
    const response = await failed.fetch(request);
    expect(response.status).toBe(503);
    await response.text();
    await runInDurableObject(stub, (_object, state) => {
      state.storage.sql.exec(
        "UPDATE meta SET value = ? WHERE key = 'schema_version'",
        LATEST_SCHEMA_VERSION
      );
    });
    await evictDurableObject(stub);
    const recovered = await instance(name);
    expect(await recovered.serverSettings(context)).toEqual({});
  });
  test("rejects a forged marker on every RPC entry point and fetch", async () => {
    const remote = await instance("marker-check");
    const bad = internalContext("forged", "external");
    await runInDurableObject(
      bindings.DIRECTORY.get(bindings.DIRECTORY.idFromName("marker-check")),
      async (rpc: Directory) => {
        const calls: (() => Promise<unknown>)[] = [
          () => rpc.verifyCredential(bad, "secret"),
          () => rpc.resolveRecipient(bad, "a@example.com"),
          () => rpc.loginExternal(bad, "a@example.com"),
          () => rpc.logout(bad, "secret"),
          () => rpc.createWsTicket(bad, "user"),
          () => rpc.consumeWsTicket(bad, "ticket"),
          () => rpc.resolvePushCaller(bad, "app:id"),
          () => rpc.resolveShareToken(bad, "token"),
          () =>
            rpc.putShareToken(bad, {
              accountId: "a",
              expiresAt: 1,
              shareId: "s",
              token: "token",
            }),
          () => rpc.deleteShareToken(bad, "token"),
          () =>
            rpc.putShareTokens(bad, [
              { accountId: "a", expiresAt: 1, shareId: "s", token: "token" },
            ]),
          () =>
            rpc.recordOutbounds(bad, [
              {
                accountId: "a",
                providerMessageId: "p",
                recipient: "a@example.com",
                submissionId: "s",
              },
            ]),
          () => rpc.resolveOutbound(bad, "p"),
          () => rpc.reserveSends(bad, "example.com", 1),
          () => rpc.releaseSends(bad, "example.com", 1),
          () => rpc.reportSuspension(bad, "a", "complaint"),
          () => rpc.updateUsage(bad, "a", 1, 1),
          () => rpc.accountSettings(bad, "a"),
          () => rpc.sandboxDomains(bad),
          () => rpc.vapid(bad),
          () => rpc.serverSettings(bad),
          () => rpc.runScheduled(bad, Date.now()),
          () => rpc.admin(bad, { method: "GET", resource: "users" }),
        ];
        for (const call of calls) {
          await expect(Promise.resolve().then(call)).rejects.toThrow(
            "Invalid internal marker"
          );
        }
      }
    );
    expect((await remote.fetch(new Request("https://internal/"))).status).toBe(
      403
    );
    expect(
      (
        await remote.fetch(
          new Request("https://internal/", {
            headers: { [INTERNAL_HEADER]: JSON.stringify(context) },
          })
        )
      ).status
    ).toBe(404);
  });

  test("records outbound rows and Share tokens in bulk, all or nothing, and refuses malformed or oversized input", async () => {
    const name = "bulk-rows";
    await instance(name);
    const stub = bindings.DIRECTORY.get(bindings.DIRECTORY.idFromName(name));
    // Called on the object, so a refusal rejects here rather than as a remote error.
    await runInDurableObject(stub, async (rpc: Directory, state) => {
      const store = new DirectoryStore(durableObjectDb(state.storage));
      const domain = store.addDomain("example.com", "zone").unwrap();
      for (const status of ["routing", "routed"] as const) {
        store.recordDomainStep(domain.id, { name: status, status }).unwrap();
      }
      const accountId = store
        .createUser({ address: "owner@example.com" })
        .unwrap().account.id;
      const outbound = (recipient: string, account = accountId) => ({
        accountId: account,
        providerMessageId: "<bulk@mx.example>",
        recipient,
        submissionId: "s1",
      });
      await rpc.recordOutbounds(context, [
        outbound("One@example.net"),
        outbound("two@example.net"),
      ]);
      expect(await rpc.resolveOutbound(context, "<bulk@mx.example>")).toEqual({
        accountId,
        // The answer says how to reach the Account: here, one never used.
        object: { unplaced: true },
        recipients: ["one@example.net", "two@example.net"],
        submissionId: "s1",
      });
      // A row the Directory refuses rolls the whole call back.
      await expect(
        Promise.resolve().then(() =>
          rpc.recordOutbounds(context, [
            {
              ...outbound("three@example.net"),
              providerMessageId: "<other@mx>",
            },
            outbound("four@example.net", "unknown-account"),
          ])
        )
      ).rejects.toThrow();
      expect(await rpc.resolveOutbound(context, "<other@mx>")).toBeNull();
      await expect(
        Promise.resolve().then(() =>
          rpc.recordOutbounds(context, [
            { ...outbound("x@example.net"), extra: 1 },
          ] as never)
        )
      ).rejects.toThrow("Invalid outbound rows");
      await expect(
        Promise.resolve().then(() =>
          rpc.recordOutbounds(
            context,
            Array.from({ length: 101 }, (_, index) =>
              outbound(`r${index}@example.net`)
            )
          )
        )
      ).rejects.toThrow("Invalid outbound rows");

      const expiresAt = Date.now() + 86_400_000;
      await rpc.putShareTokens(context, [
        { accountId, expiresAt, shareId: "share-1", token: "token-1" },
        { accountId, expiresAt, shareId: "share-2", token: "token-2" },
      ]);
      expect(await rpc.resolveShareToken(context, "token-2")).toEqual({
        accountId,
        expiresAt,
        object: { unplaced: true },
        shareId: "share-2",
        token: "token-2",
      });
      await expect(
        Promise.resolve().then(() =>
          rpc.putShareTokens(context, [
            {
              accountId,
              expiresAt: "soon",
              shareId: "share-3",
              token: "token-3",
            },
          ] as never)
        )
      ).rejects.toThrow("Invalid Share token rows");
      expect(await rpc.resolveShareToken(context, "token-3")).toBeNull();
    });
  });

  test("keeps the newer usage snapshot when an older one arrives after it", async () => {
    const name = "usage-order";
    const rpc = await instance(name);
    const stub = bindings.DIRECTORY.get(bindings.DIRECTORY.idFromName(name));
    const accountId = await runInDurableObject(stub, (_object, state) => {
      const store = new DirectoryStore(durableObjectDb(state.storage));
      const domain = store.addDomain("example.com", "zone").unwrap();
      for (const status of ["routing", "routed"] as const) {
        store.recordDomainStep(domain.id, { name: status, status }).unwrap();
      }
      return store.createUser({ address: "owner@example.com" }).unwrap().account
        .id;
    });
    await rpc.updateUsage(context, accountId, 200, 2000);
    await rpc.updateUsage(context, accountId, 100, 1000);
    await runInDurableObject(stub, (_object, state) => {
      const store = new DirectoryStore(durableObjectDb(state.storage));
      expect(store.getAccount(accountId).unwrap()).toMatchObject({
        usageBytes: 200,
        usageUpdatedAt: 2000,
      });
    });
  });

  test("takes a usage post for an Account erased since as a no-op", async () => {
    const rpc = await instance("usage-erased");
    await expect(
      rpc.updateUsage(context, "erased", 100, 1000)
    ).resolves.toBeUndefined();
  });

  test("records an Account's suspension once, audited with no actor, and pushes it", async () => {
    const name = "suspension";
    const rpc = await instance(name);
    const stub = bindings.DIRECTORY.get(bindings.DIRECTORY.idFromName(name));
    const accountId = await runInDurableObject(stub, (_object, state) => {
      const store = new DirectoryStore(durableObjectDb(state.storage));
      const domain = store.addDomain("example.com", "zone").unwrap();
      for (const status of ["routing", "routed"] as const) {
        store.recordDomainStep(domain.id, { name: status, status }).unwrap();
      }
      return store.createUser({ address: "owner@example.com" }).unwrap().account
        .id;
    });
    await rpc.reportSuspension(context, accountId, "complaint");
    await rpc.reportSuspension(context, accountId, "complaint");
    await rpc.reportSuspension(context, "unknown-account", "complaint");
    expect(await rpc.accountSettings(context, accountId)).toMatchObject({
      sendingSuspended: true,
      unsuspendSeq: 0,
    });
    await runInDurableObject(stub, async (_object, state) => {
      const db = durableObjectDb(state.storage);
      const store = new DirectoryStore(db);
      expect(store.getAccount(accountId).unwrap().settings).toMatchObject({
        sendingSuspended: true,
        suspensionReason: "complaint",
      });
      expect(store.listAudit({ action: "suspend" })).toEqual([
        expect.objectContaining({
          actorUserId: null,
          resourceId: accountId,
          resourceType: "accounts",
        }),
      ]);
      // The settings push is in the outbox (drained, or pending a retry).
      expect(
        db.exec<{ n: number }>(
          "SELECT count(*) AS n FROM do_outbox WHERE kind = 'settings'"
        )[0]?.n
      ).toBeLessThanOrEqual(1);
      expect(await state.storage.get("jobs.alertAt")).toBe(0);
      expect(await state.storage.getAlarm()).toBeLessThan(Date.now() + 2000);
    });
  });

  test("migrates SQLite and verifies hashed credentials through real RPC", async () => {
    const name = "credentials";
    const rpc = await instance(name);
    const secret = await runInDurableObject(
      bindings.DIRECTORY.get(bindings.DIRECTORY.idFromName(name)),
      async (_object, state) => {
        const db = durableObjectDb(state.storage);
        migrate(db);
        const store = new DirectoryStore(db);
        const domain = store.addDomain("example.com", "zone").unwrap();
        for (const status of ["routing", "routed"] as const) {
          store.recordDomainStep(domain.id, { name: status, status }).unwrap();
        }
        const created = store
          .createUser({ address: "owner@example.com" })
          .unwrap();
        store.addAddress("alias@example.com", created.account.id).unwrap();
        const password = await newAppPassword();
        store
          .createAppPassword(created.user.id, "test", password.hash)
          .unwrap();
        return password.secret;
      }
    );
    expect(await rpc.verifyCredential(context, secret)).toMatchObject({
      kind: "appPassword",
      personalAddresses: expect.arrayContaining([
        "owner@example.com",
        "alias@example.com",
      ]),
      primaryAddress: "owner@example.com",
    });
    expect(await rpc.verifyCredential(context, "wrong")).toBeNull();
    // Session state hashes the advertised capability set, including the VAPID key.
    const states = [
      (await rpc.verifyCredential(context, secret))?.sessionState,
    ];
    for (const [key, value] of [
      ["vapid.publicKey", "key-one"],
      ["vapid.publicKey", "key-two"],
      ["maxSizeUpload", 200_000_000],
    ] as const) {
      await runInDurableObject(
        bindings.DIRECTORY.get(bindings.DIRECTORY.idFromName(name)),
        (_object, state) => {
          new DirectoryStore(durableObjectDb(state.storage)).setSetting(
            key,
            value,
            null
          );
        }
      );
      states.push((await rpc.verifyCredential(context, secret))?.sessionState);
    }
    expect(new Set(states).size).toBe(4);
    expect(
      await rpc.resolveRecipient(context, "alias+tag@example.com")
    ).toMatchObject({ catchAll: false, found: true });
  });

  test("resolves push callers by credential identity and keeps it through a ticket", async () => {
    const name = "push-caller";
    const rpc = await instance(name);
    const stub = bindings.DIRECTORY.get(bindings.DIRECTORY.idFromName(name));
    const fixture = await runInDurableObject(stub, async (_object, state) => {
      const store = new DirectoryStore(durableObjectDb(state.storage));
      const domain = store.addDomain("example.com", "zone").unwrap();
      for (const status of ["routing", "routed"] as const) {
        store.recordDomainStep(domain.id, { name: status, status }).unwrap();
      }
      const owner = store.createUser({ address: "owner@example.com" }).unwrap();
      const other = store.createUser({ address: "other@example.com" }).unwrap();
      const password = await newAppPassword();
      const view = store
        .createAppPassword(owner.user.id, "push", password.hash)
        .unwrap();
      const session = await newSessionToken();
      store.createSessionToken(owner.user.id, session.hash).unwrap();
      return {
        accountId: owner.account.id,
        appPasswordId: view.id,
        otherUserId: other.user.id,
        password: password.secret,
        session: session.secret,
        userId: owner.user.id,
      };
    });
    const asUser = { ...context, userId: fixture.userId };
    const byPassword = await rpc.verifyCredential(context, fixture.password);
    const bySession = await rpc.verifyCredential(context, fixture.session);
    const passwordId = byPassword?.credentialId;
    const sessionId = bySession?.credentialId;
    expect(passwordId).toBe(`app:${fixture.appPasswordId}`);
    expect(sessionId).toMatch(/^session:[0-9a-f]{64}$/u);
    // The id is neither the secret nor the stored lookup hash.
    expect(sessionId).not.toContain(fixture.session);

    const caller = await rpc.resolvePushCaller(asUser, passwordId);
    // Who the caller is, exactly as the credential itself verifies over HTTP.
    const identity = {
      accounts: {
        [fixture.accountId]: {
          isPersonal: true,
          isShared: false,
          name: expect.any(String),
        },
      },
      displayName: expect.any(String),
      isOperator: false,
      personalAddresses: ["owner@example.com"],
      primaryAddress: "owner@example.com",
    };
    const reach = {
      // Never used yet: the hub registers with it only after a first use places it.
      objects: { [fixture.accountId]: { unplaced: true } },
      personalAccountId: fixture.accountId,
      roles: { [fixture.accountId]: "admin" },
      sessionState: byPassword?.sessionState,
      shares: {},
    };
    expect(byPassword).toMatchObject({
      ...identity,
      credentialLabel: "push",
      kind: "appPassword",
    });
    expect(caller).toEqual({
      ...reach,
      identity: { ...identity, credentialLabel: "push", kind: "appPassword" },
    });
    // Without a credential the caller is the User's own, as a session token's.
    const own = { ...reach, identity: { ...identity, kind: "sessionToken" } };
    expect(bySession).toMatchObject({ ...identity, kind: "sessionToken" });
    expect(await rpc.resolvePushCaller(asUser, sessionId)).toEqual(own);
    expect(await rpc.resolvePushCaller(asUser)).toEqual(own);
    expect(
      await rpc.resolvePushCaller(
        { ...context, userId: fixture.otherUserId },
        passwordId
      )
    ).toBeNull();
    expect(await rpc.resolvePushCaller(asUser, "app:unknown")).toBeNull();
    expect(await rpc.resolvePushCaller(asUser, "other:id")).toBeNull();
    expect(await rpc.resolvePushCaller(context)).toBeNull();

    const ticket = await rpc.createWsTicket(asUser, fixture.userId, sessionId);
    expect(await rpc.consumeWsTicket(context, ticket)).toEqual({
      credentialId: sessionId,
      userId: fixture.userId,
    });
    expect(await rpc.consumeWsTicket(context, ticket)).toBeNull();
    const plain = await rpc.createWsTicket(asUser, fixture.userId);
    expect(await rpc.consumeWsTicket(context, plain)).toEqual({
      userId: fixture.userId,
    });

    // Revocation and expiry end the credential's push identity without renewing anything.
    await runInDurableObject(stub, (_object, state) => {
      state.storage.sql.exec("DELETE FROM app_passwords");
      state.storage.sql.exec("UPDATE session_tokens SET expiresAt = 1");
    });
    expect(await rpc.resolvePushCaller(asUser, passwordId)).toBeNull();
    expect(await rpc.resolvePushCaller(asUser, sessionId)).toBeNull();
    await runInDurableObject(stub, (_object, state) => {
      const store = new DirectoryStore(durableObjectDb(state.storage));
      store.deleteUser(fixture.userId).unwrap();
    });
    expect(await rpc.resolvePushCaller(asUser)).toBeNull();
  });

  test("releases send reservations on the UTC day they were reserved on", async () => {
    const name = "send-counters";
    const rpc = await instance(name);
    const reserved = await rpc.reserveSends(context, "example.com", 3);
    expect(reserved).toEqual({
      day: new Date().toISOString().slice(0, 10),
      ok: true,
    });
    const counts = () =>
      runInDurableObject(
        bindings.DIRECTORY.get(bindings.DIRECTORY.idFromName(name)),
        (_object, state) =>
          state.storage.sql
            .exec<{ scope: string; count: number }>(
              "SELECT scope, count FROM send_counters ORDER BY scope"
            )
            .toArray()
            .map((row) => `${row.scope}:${row.count}`)
      );
    // A release for another day leaves today's counters alone.
    await rpc.releaseSends(context, "example.com", 2, "2000-01-01");
    expect(await counts()).toEqual(["domain:3", "server:3"]);
    if (reserved.ok) {
      await rpc.releaseSends(context, "example.com", 2, reserved.day);
    }
    expect(await counts()).toEqual(["domain:1", "server:1"]);
    await rpc.releaseSends(context, "example.com", 1);
    expect(await counts()).toEqual(["domain:0", "server:0"]);
  });

  test("recipient lookup reads only the quota settings and matches the snapshot's quota", async () => {
    const name = "recipient-quota";
    await instance(name);
    const stub = bindings.DIRECTORY.get(bindings.DIRECTORY.idFromName(name));
    const accountId = await runInDurableObject(stub, (_object, state) => {
      const store = new DirectoryStore(durableObjectDb(state.storage));
      const domain = store.addDomain("example.com", "zone").unwrap();
      for (const status of ["routing", "routed"] as const) {
        store.recordDomainStep(domain.id, { name: status, status }).unwrap();
      }
      return store.createUser({ address: "owner@example.com" }).unwrap().account
        .id;
    });
    const cases: [
      Record<string, number | boolean | null>,
      Record<string, number | null>,
      number,
    ][] = [
      [{}, {}, 5_500_000_000],
      [{ "quota.freePlan": true }, {}, 550_000_000],
      [{ "quota.hardBytes": 3_000_000_000 }, {}, 5_000_000_000],
      [
        { "quota.hardBytes": 3_000_000_000, "quota.softBytes": 1_000_000_000 },
        {},
        3_000_000_000,
      ],
      [
        { "quota.hardBytes": 7_000_000_000 },
        { quotaHardBytes: 6_000_000_000 },
        6_000_000_000,
      ],
      [{}, { quotaSoftBytes: 9_000_000_000 }, 8_000_000_000],
      [
        { "quota.freePlan": true },
        { quotaSoftBytes: 9_000_000_000 },
        800_000_000,
      ],
      [{}, { quotaHardBytes: 1000, quotaSoftBytes: 2000 }, 2000],
      [{}, { quotaSoftBytes: 1234.9 }, 1357],
      [{}, { quotaHardBytes: -5, quotaSoftBytes: 100 }, 100],
    ];
    const serverKeys = ["quota.freePlan", "quota.hardBytes", "quota.softBytes"];
    for (const [server, account, expected] of cases) {
      const result = await runInDurableObject(
        stub,
        async (object: Directory, state) => {
          const store = new DirectoryStore(durableObjectDb(state.storage));
          for (const key of serverKeys) {
            store.setSetting(key, server[key] ?? null, null);
          }
          store
            .setAccountSettings(accountId, {
              quotaHardBytes: null,
              quotaSoftBytes: null,
              ...account,
            })
            .unwrap();
          const { db } = object as unknown as { db: Db };
          const spies = [
            vi.spyOn(db, "exec"),
            vi.spyOn(db, "iterate"),
            vi.spyOn(db, "run"),
          ];
          const found = await object.resolveRecipient(
            context,
            "owner@example.com"
          );
          const statements = spies.reduce(
            (sum, spy) => sum + spy.mock.calls.length,
            0
          );
          for (const spy of spies) {
            spy.mockRestore();
          }
          return {
            found,
            snapshot: settingsSnapshot(store, accountId)?.quotaHardBytes,
            statements,
          };
        }
      );
      expect(result.found).toMatchObject({ quotaHardBytes: expected });
      expect(result.snapshot).toBe(expected);
      // The address and Account rows, then at most the free-plan flag and both server limits.
      expect(result.statements).toBeLessThanOrEqual(5);
    }
  });
});
