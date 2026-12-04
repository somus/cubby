/* oxlint-disable unicorn/no-await-expression-member, unicorn/consistent-function-scoping -- concise request assertions and case-local fixtures */
import { CORE, MAIL, RESPONSE_BUDGET } from "@cubby/jmap";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { afterEach, describe, expect, test, vi } from "vitest";

import type {
  InternalContext,
  PushContext,
  VerifiedCaller,
} from "../../src/contracts";
import type { Env } from "../../src/env";
import { app } from "../../src/http/app";
import { MAX_JSON_VALUES } from "../../src/http/jmap";
import { TOTAL_DEADLINE_MS } from "../../src/http/rpc-call";
import { serverSettings } from "../../src/http/server-settings";

afterEach(() => vi.unstubAllGlobals());

const caller: VerifiedCaller = {
  accounts: {
    a: { isPersonal: true, isShared: false, name: "Personal" },
    b: { isPersonal: false, isShared: true, name: "Team" },
  },
  credentialId: "app:credential",
  displayName: "Owner",
  isOperator: false,
  kind: "appPassword",
  personalAddresses: ["owner@example.com", "alias@example.com"],
  primaryAddress: "owner@example.com",
  principalId: "a",
  roles: { a: "admin", b: "reader" },
  sessionState: "state",
  userId: "user",
};

const harness = (verified: VerifiedCaller | null = caller) => {
  const calls: { id: string; ctx: InternalContext; body: unknown }[] = [];
  const verifyCredential = vi.fn(() => Promise.resolve(verified));
  const rpc = {
    admin: vi.fn(() => Promise.resolve({ body: { ok: true }, status: 200 })),
    consumeWsTicket: vi.fn(() => Promise.resolve({ userId: "user" })),
    createWsTicket: vi.fn(() => Promise.resolve("ticket")),
    listPrincipals: vi.fn(() =>
      Promise.resolve([
        {
          accountName: "Personal",
          email: "owner@example.com",
          id: "a",
          name: "Owner",
          sameDomain: true,
          timeZone: null,
        },
        {
          accountName: "Zed's",
          email: "zed@example.com",
          id: "z",
          name: "Zed",
          sameDomain: true,
          timeZone: null,
        },
      ])
    ),
    loginExternal: vi.fn(() =>
      Promise.resolve({ token: "session", userId: "user" })
    ),
    logout: vi.fn(() => Promise.resolve()),
    principalRoute: vi.fn(() => Promise.resolve({})),
    sandboxDomains: vi.fn(() => Promise.resolve(["discovery.example.com"])),
    serverSettings: vi.fn((): Promise<Record<string, unknown>> =>
      Promise.resolve({ canonicalHost: "api.example.com" })
    ),
    verifyCredential,
  };
  const push = vi.fn((_request: Request) =>
    Promise.resolve(new Response("push"))
  );
  const pushMethod = vi.fn(
    (_ctx: PushContext, name: string, args: Record<string, unknown>) =>
      Promise.resolve(
        name === "PushSubscription/set"
          ? { args: { created: { new: { id: "sub-1" } }, echo: args }, name }
          : { args: { echo: args, list: [] }, name }
      )
  );
  const env = {
    ACCOUNT: {
      get: (id: string) => ({
        availability: () => Promise.resolve([]),
        jmap: (
          ctx: InternalContext,
          body: { methodCalls: [string, Record<string, unknown>, string][] }
        ) => {
          calls.push({ body, ctx, id });
          return Promise.resolve({
            createdIds: {},
            methodResponses: body.methodCalls.map(([name, args, tag]) => [
              name,
              { ...args, ids: [id] },
              tag,
            ]),
            sessionState: "account-state",
          });
        },
      }),
      idFromName: (id: string) => id,
    },
    AUTH_LIMIT: { limit: vi.fn(() => Promise.resolve({ success: true })) },
    BOOTSTRAP_TOKEN: "bootstrap",
    DIRECTORY: { get: () => rpc, idFromName: (id: string) => id },
    INTERNAL_MARKER: "private-marker",
    PUSH_HUB: {
      get: () => ({ fetch: push, pushMethod }),
      idFromName: (id: string) => id,
    },
  } as unknown as Env;
  const ctx = {
    passThroughOnException: vi.fn(),
    waitUntil: vi.fn(),
  } as unknown as ExecutionContext;
  const request = (path: string, init: RequestInit = {}) =>
    app.fetch(
      new Request(`https://discovery.example.com${path}`, {
        ...init,
        headers: {
          authorization: "Bearer test-secret",
          ...(path === "/jmap/api" && { "content-type": "application/json" }),
          ...Object.fromEntries(new Headers(init.headers)),
        },
      }),
      env,
      ctx
    );
  return { app, calls, ctx, env, push, pushMethod, request, rpc };
};

describe("HTTP credentials and Session", () => {
  test("returns the canonical Session on a discovery host with CORS", async () => {
    const h = harness();
    const response = await h.request("/.well-known/jmap");
    expect(response.status).toBe(200);
    expect(response.headers.get("access-control-allow-origin")).toBe("*");
    expect(await response.json()).toMatchObject({
      accounts: { a: { isReadOnly: false }, b: { isReadOnly: true } },
      apiUrl: "https://api.example.com/jmap/api",
      state: "state",
      username: caller.primaryAddress,
    });
  });
  test("lists a reader's Account writable when one of their Mailbox shares there writes (ADR 0057)", async () => {
    const h = harness({
      ...caller,
      accounts: {
        ...caller.accounts,
        c: { isPersonal: false, isShared: true, name: "Desk" },
      },
      roles: { a: "admin", b: "reader", c: "reader" },
      shares: {
        b: { kinds: ["Mailbox"], subscribed: true },
        c: { kinds: ["Mailbox", "Mailbox:write"], subscribed: true },
      },
    });
    expect(await (await h.request("/.well-known/jmap")).json()).toMatchObject({
      accounts: {
        a: { isReadOnly: false },
        b: { isReadOnly: true },
        c: { isReadOnly: false },
      },
    });
  });
  test("advertises Sieve and Mail sharing only on the Accounts where the caller is admin", async () => {
    const h = harness({
      ...caller,
      accounts: {
        ...caller.accounts,
        c: { isPersonal: false, isShared: true, name: "Desk" },
      },
      roles: { a: "admin", b: "reader", c: "member" },
    });
    const session = (await (await h.request("/.well-known/jmap")).json()) as {
      accounts: Record<
        string,
        { accountCapabilities: Record<string, unknown> }
      >;
      capabilities: Record<string, unknown>;
      primaryAccounts: Record<string, string>;
    };
    const sieve = "urn:ietf:params:jmap:sieve";
    const share = "urn:ietf:params:jmap:mail:share";
    const advertised = (id: string) =>
      Object.keys(session.accounts[id]?.accountCapabilities ?? {});
    expect(advertised("a")).toContain(sieve);
    expect(advertised("b")).not.toContain(sieve);
    expect(advertised("c")).not.toContain(sieve);
    // Only an admin holds mayShare on a Mailbox (ADR 0033).
    expect(advertised("a")).toContain(share);
    expect(advertised("c")).not.toContain(share);
    // Everything else but the Principal capabilities (tested below), VacationResponse included, is
    // the same for every Role.
    expect(advertised("b")).toEqual(
      advertised("a").filter(
        (n) =>
          n !== sieve &&
          n !== share &&
          !n.startsWith("urn:ietf:params:jmap:principals")
      )
    );
    expect(advertised("c")).toEqual(advertised("b"));
    expect(advertised("c")).toContain("urn:ietf:params:jmap:vacationresponse");
    // MDN/parse is a read, so even a reader's Account has MDN; MDN/send refuses a reader.
    expect(advertised("b")).toContain("urn:ietf:params:jmap:mdn");
    expect(session.capabilities["urn:ietf:params:jmap:mdn"]).toEqual({});
    // The server still implements it, for the Personal Account its owner administers.
    expect(session.capabilities).toHaveProperty([sieve]);
    expect(session.primaryAccounts[sieve]).toBe("a");
    // enotify's one method (ADR 0026).
    expect(session.accounts.a?.accountCapabilities[sieve]).toMatchObject({
      notificationMethods: ["mailto"],
      sieveExtensions: expect.arrayContaining([
        "duplicate",
        "enotify",
        "vacation-seconds",
      ]),
    });
    // Contacts is on every Account; only a reader may not create an Address book (RFC 9610 §1.4.1).
    const contacts = "urn:ietf:params:jmap:contacts";
    const contactsOf = (id: string) =>
      session.accounts[id]?.accountCapabilities[contacts];
    expect(session.capabilities[contacts]).toEqual({});
    expect(contactsOf("a")).toEqual({
      maxAddressBooksPerCard: 16,
      mayCreateAddressBook: true,
    });
    expect(contactsOf("c")).toEqual(contactsOf("a"));
    expect(contactsOf("b")).toEqual({
      maxAddressBooksPerCard: 16,
      mayCreateAddressBook: false,
    });
    expect(session.primaryAccounts[contacts]).toBe("a");
    // Calendars likewise (JMAP Calendars §1.5.1).
    const calendars = "urn:ietf:params:jmap:calendars";
    const calendarsOf = (id: string) =>
      session.accounts[id]?.accountCapabilities[calendars];
    const limits = {
      maxCalendarsPerEvent: 1,
      maxDateTime: "2199-12-31T23:59:59Z",
      maxExpandedQueryDuration: "P800D",
      maxParticipantsPerEvent: 100,
      minDateTime: "1900-01-01T00:00:00Z",
    };
    expect(session.capabilities[calendars]).toEqual({});
    expect(calendarsOf("a")).toEqual({ ...limits, mayCreateCalendar: true });
    expect(calendarsOf("b")).toEqual({ ...limits, mayCreateCalendar: false });
  });
  test("advertises Principals: the caller's Principal on their own Account, and every Personal Account's owner", async () => {
    const h = harness({
      ...caller,
      accounts: {
        ...caller.accounts,
        p: { isPersonal: false, isShared: false, name: "Bob" },
      },
      roles: { ...caller.roles, p: "member" },
    });
    const session = (await (await h.request("/.well-known/jmap")).json()) as {
      accounts: Record<
        string,
        { accountCapabilities: Record<string, unknown> }
      >;
      capabilities: Record<string, unknown>;
      primaryAccounts: Record<string, string>;
    };
    const principals = "urn:ietf:params:jmap:principals";
    const owner = "urn:ietf:params:jmap:principals:owner";
    expect(session.capabilities[principals]).toEqual({});
    // RFC 9670 §1.5.2: owner is an account capability only.
    expect(session.capabilities).not.toHaveProperty([owner]);
    expect(session.primaryAccounts[principals]).toBe("a");
    const of = (id: string) => session.accounts[id]?.accountCapabilities ?? {};
    expect(of("a")[principals]).toEqual({ currentUserPrincipalId: "a" });
    expect(of("a")[owner]).toEqual({
      accountIdForPrincipal: "a",
      principalId: "a",
    });
    // Another User's Personal Account names its owner, whose Principal id is that Account's id.
    expect(of("p")).not.toHaveProperty([principals]);
    expect(of("p")[owner]).toEqual({
      accountIdForPrincipal: "a",
      principalId: "p",
    });
    // A Shared Account has no owner.
    expect(of("b")).not.toHaveProperty([principals]);
    expect(of("b")).not.toHaveProperty([owner]);
  });
  test("advertises exactly the collations the sorts implement", async () => {
    const h = harness();
    const session = (await (await h.request("/.well-known/jmap")).json()) as {
      capabilities: Record<string, { collationAlgorithms?: string[] }>;
    };
    expect(session.capabilities[CORE]?.collationAlgorithms).toEqual([
      "i;ascii-casemap",
      "i;unicode-casemap",
    ]);
  });
  test("advertises the WebSocket URL and the VAPID key only when one exists", async () => {
    const h = harness();
    const without = (await (await h.request("/.well-known/jmap")).json()) as {
      capabilities: Record<string, unknown>;
    };
    expect(without.capabilities["urn:ietf:params:jmap:websocket"]).toEqual({
      supportsPush: true,
      url: "wss://api.example.com/jmap/ws",
    });
    expect(without.capabilities).not.toHaveProperty(
      "urn:ietf:params:jmap:webpush-vapid"
    );
    // A new isolate's view: the first one keeps its copy of the settings for the TTL.
    const keyed = harness();
    keyed.rpc.serverSettings.mockResolvedValueOnce({
      canonicalHost: "api.example.com",
      "vapid.publicKey": "BPublicKey",
    });
    const withKey = (await (
      await keyed.request("/.well-known/jmap")
    ).json()) as {
      capabilities: Record<string, unknown>;
    };
    expect(withKey.capabilities["urn:ietf:params:jmap:webpush-vapid"]).toEqual({
      applicationServerKey: "BPublicKey",
    });
  });
  test("caches by canonical secret and checks the Basic username even on a cache hit", async () => {
    const h = harness();
    await h.request("/.well-known/jmap");
    const basic = (username: string) => ({
      headers: { authorization: `Basic ${btoa(`${username}:TEST-SECRET`)}` },
    });
    expect(
      (await h.request("/.well-known/jmap", basic("alias@example.com"))).status
    ).toBe(200);
    expect(
      (await h.request("/.well-known/jmap", basic("stranger@example.com")))
        .status
    ).toBe(401);
    expect(h.rpc.verifyCredential).toHaveBeenCalledTimes(1);
    expect(h.rpc.verifyCredential).toHaveBeenCalledWith(
      expect.objectContaining({ marker: "private-marker", userId: null }),
      "testsecret"
    );
  });
  test("a warm Session makes no Directory call within the 60 s TTL", async () => {
    const h = harness();
    const start = Date.now();
    const now = vi.spyOn(Date, "now").mockReturnValue(start);
    expect((await h.request("/.well-known/jmap")).status).toBe(200);
    const directoryCalls = () =>
      h.rpc.verifyCredential.mock.calls.length +
      h.rpc.serverSettings.mock.calls.length;
    expect(directoryCalls()).toBe(2);
    now.mockReturnValue(start + 59_999);
    for (let index = 0; index < 3; index += 1) {
      // oxlint-disable-next-line no-await-in-loop -- one warm request after another
      expect((await h.request("/.well-known/jmap")).status).toBe(200);
    }
    expect(directoryCalls()).toBe(2);
    // Past the TTL the credential and the settings are each read once more.
    now.mockReturnValue(start + 60_001);
    expect((await h.request("/.well-known/jmap")).status).toBe(200);
    expect(h.rpc.verifyCredential).toHaveBeenCalledTimes(2);
    expect(h.rpc.serverSettings).toHaveBeenCalledTimes(2);
    now.mockRestore();
  });
  test("an Account granted since the caller was cached is reached at once, and one never reached asks the Directory once in 5 s", async () => {
    const h = harness();
    const start = Date.now();
    const now = vi.spyOn(Date, "now").mockReturnValue(start);
    const get = async (accountId: string) => {
      const response = await h.request("/jmap/api", {
        body: JSON.stringify({
          methodCalls: [["Mailbox/get", { accountId }, "0"]],
          using: [CORE, MAIL],
        }),
        method: "POST",
      });
      const body: { methodResponses: [string, { type?: string }][] } =
        await response.json();
      return body.methodResponses[0]?.[1].type ?? "ok";
    };
    expect(await get("a")).toBe("ok");
    // What the Directory answered in this request is not asked again.
    expect(await get("c")).toBe("accountNotFound");
    expect(h.rpc.verifyCredential).toHaveBeenCalledTimes(1);

    // The Grant is made 10 s on, well inside the 60 s the caller is kept.
    now.mockReturnValue(start + 10_000);
    h.rpc.verifyCredential.mockResolvedValue({
      ...caller,
      roles: { ...caller.roles, c: "reader" },
    });
    expect(await get("c")).toBe("ok");
    expect(h.calls.at(-1)).toMatchObject({ ctx: { role: "reader" }, id: "c" });
    expect(h.rpc.verifyCredential).toHaveBeenCalledTimes(2);
    // The answer is cached: the Account is reached again with no Directory call.
    expect(await get("c")).toBe("ok");
    expect(h.rpc.verifyCredential).toHaveBeenCalledTimes(2);

    // An Account never reached: no call inside 5 s of the last answer, then one, then none.
    now.mockReturnValue(start + 14_000);
    expect(await get("zzz")).toBe("accountNotFound");
    expect(h.rpc.verifyCredential).toHaveBeenCalledTimes(2);
    now.mockReturnValue(start + 15_001);
    expect(await get("zzz")).toBe("accountNotFound");
    expect(await get("zzz")).toBe("accountNotFound");
    expect(h.rpc.verifyCredential).toHaveBeenCalledTimes(3);
    now.mockRestore();
  });
  test("an admin write through the isolate drops its copies of settings and credentials", async () => {
    const h = harness();
    await h.request("/.well-known/jmap");
    await h.request("/admin/settings");
    await h.request("/.well-known/jmap");
    // A read changes nothing.
    expect(h.rpc.serverSettings).toHaveBeenCalledTimes(1);
    expect(
      (
        await h.request("/admin/settings", {
          body: JSON.stringify({ maxSizeUpload: 1 }),
          headers: { "content-type": "application/json" },
          method: "PATCH",
        })
      ).status
    ).toBe(200);
    await h.request("/.well-known/jmap");
    expect(h.rpc.serverSettings).toHaveBeenCalledTimes(2);
    // The credential is verified again after the write.
    expect(h.rpc.verifyCredential).toHaveBeenCalledTimes(2);
  });
  test("a failed Directory call's 503 logs workerd's flags, the method, its attempts and the colo", async () => {
    const h = harness();
    const consoleError = vi
      .spyOn(console, "error")
      .mockImplementation(() => {});
    h.rpc.serverSettings.mockRejectedValueOnce(
      Object.assign(new Error("Too many requests queued"), {
        overloaded: true,
        retryable: true,
      })
    );
    const request = new Request(
      "https://discovery.example.com/.well-known/jmap",
      {
        headers: { authorization: "Bearer test-secret" },
      }
    );
    Object.defineProperty(request, "cf", { value: { colo: "MRS" } });
    const response = await h.app.fetch(request, h.env, h.ctx);
    expect(response.status).toBe(503);
    expect(response.headers.get("retry-after")).toBe("1");
    const logged = consoleError.mock.calls
      .map(([line]) => JSON.parse(String(line)) as Record<string, unknown>)
      .find((entry) => entry.outcome === "requestFailed");
    expect(logged).toEqual({
      colo: "MRS",
      durableObjectReset: null,
      faultMessage: "Too many requests queued",
      faultName: "Error",
      outcome: "requestFailed",
      overloaded: true,
      remote: null,
      requestId: expect.any(String),
      retryable: true,
      rpcAttempts: 1,
      rpcMethod: "serverSettings",
    });
    expect(JSON.stringify(logged)).not.toContain("test-secret");
  });
  test("a Directory call that never answers is a 503 after the total bound, logged with its attempts", async () => {
    vi.useFakeTimers();
    try {
      const h = harness();
      const consoleError = vi
        .spyOn(console, "error")
        .mockImplementation(() => {});
      // oxlint-disable-next-line promise/avoid-new -- a call that never answers
      h.rpc.serverSettings.mockImplementation(() => new Promise(() => {}));
      const pending = h.request("/.well-known/jmap");
      await vi.waitFor(() =>
        expect(h.rpc.serverSettings).toHaveBeenCalledOnce()
      );
      await vi.advanceTimersByTimeAsync(TOTAL_DEADLINE_MS);
      const response = await pending;
      expect(response.status).toBe(503);
      expect(response.headers.get("retry-after")).toBe("1");
      expect(h.rpc.serverSettings).toHaveBeenCalledTimes(2);
      const logged = consoleError.mock.calls
        .map(([line]) => JSON.parse(String(line)) as Record<string, unknown>)
        .find((entry) => entry.outcome === "requestFailed");
      expect(logged).toMatchObject({
        faultName: "RpcDeadlineError",
        retryable: true,
        rpcAttempts: 2,
        rpcMethod: "serverSettings",
      });
    } finally {
      vi.useRealTimers();
    }
  });
  test("the Session asks the Directory for only the settings it reads", async () => {
    const h = harness();
    h.rpc.serverSettings.mockResolvedValue({
      canonicalHost: "api.example.com",
    });
    expect((await h.request("/.well-known/jmap")).status).toBe(200);
    expect(h.rpc.serverSettings).toHaveBeenCalledWith(expect.anything(), [
      "availability.default",
      "canonicalHost",
      "maxSizeUpload",
      "outbound.maxDelayedSendSeconds",
      "vapid.publicKey",
      "sharing.objects",
      "imap.enabled",
      "smtp.enabled",
      "mail.host",
    ]);
    const kept = await serverSettings(h.env, {} as InternalContext);
    expect(kept).toEqual({ canonicalHost: "api.example.com" });
  });
  test("the Session advertises the Operator's longest delayed send", async () => {
    const h = harness();
    // The edge keeps only the keys it asks the Directory for.
    h.rpc.serverSettings.mockResolvedValue({
      "outbound.maxDelayedSendSeconds": 3600,
    });
    const session = (await (await h.request("/.well-known/jmap")).json()) as {
      accounts: Record<
        string,
        { accountCapabilities: Record<string, { maxDelayedSend?: number }> }
      >;
    };
    expect(
      session.accounts.a?.accountCapabilities["urn:ietf:params:jmap:submission"]
        ?.maxDelayedSend
    ).toBe(3600);
  });
  test("Access login reads its settings from the Directory every time", async () => {
    const h = harness();
    const login = () =>
      h.request("/auth/login", {
        headers: { "Cf-Access-Jwt-Assertion": "assertion" },
        method: "POST",
      });
    expect((await login()).status).toBe(503);
    expect((await login()).status).toBe(503);
    expect(h.rpc.serverSettings).toHaveBeenCalledTimes(2);
    expect(h.rpc.serverSettings).toHaveBeenLastCalledWith(expect.anything(), [
      "accessAudience",
      "accessCertsUrl",
    ]);
  });
  test("a settings read in flight during an admin write is not kept", async () => {
    const h = harness();
    let answer: (settings: Record<string, unknown>) => void = () => {};
    h.rpc.serverSettings.mockImplementationOnce(
      () =>
        // oxlint-disable-next-line promise/avoid-new -- answered by the test after the write
        new Promise((resolve) => {
          answer = resolve;
        })
    );
    const session = h.request("/.well-known/jmap");
    await vi.waitFor(() => expect(h.rpc.serverSettings).toHaveBeenCalled());
    await h.request("/admin/settings", {
      body: JSON.stringify({ maxSizeUpload: 1 }),
      headers: { "content-type": "application/json" },
      method: "PATCH",
    });
    answer({ canonicalHost: "stale.example.com" });
    expect((await session).status).toBe(200);
    await h.request("/.well-known/jmap");
    expect(h.rpc.serverSettings).toHaveBeenCalledTimes(2);
  });
  test("a credential verified while an admin write clears the cache is not kept", async () => {
    const h = harness();
    let answer: (verified: VerifiedCaller) => void = () => {};
    h.rpc.verifyCredential.mockImplementationOnce(
      () =>
        // oxlint-disable-next-line promise/avoid-new -- answered by the test after the write
        new Promise((resolve) => {
          answer = resolve;
        })
    );
    const first = h.request("/.well-known/jmap", {
      headers: { authorization: "Bearer first-secret" },
    });
    await vi.waitFor(() => expect(h.rpc.verifyCredential).toHaveBeenCalled());
    await h.request("/admin/users/u", {
      body: JSON.stringify({ disabled: true }),
      headers: { "content-type": "application/json" },
      method: "PATCH",
    });
    answer(caller);
    expect((await first).status).toBe(200);
    await h.request("/.well-known/jmap", {
      headers: { authorization: "Bearer first-secret" },
    });
    // The admin request's own, then the first and the one after the write.
    expect(h.rpc.verifyCredential).toHaveBeenCalledTimes(3);
  });
  test("a User's account write drops only that User's cached credentials, not the settings", async () => {
    const h = harness({ ...caller, kind: "sessionToken" });
    const bySecret = (...args: unknown[]): Promise<VerifiedCaller | null> =>
      Promise.resolve({
        ...caller,
        kind: "sessionToken",
        userId: args[1] === "othersecret" ? "other" : "user",
      });
    h.rpc.verifyCredential.mockImplementation(bySecret);
    const as = (secret: string) => ({
      headers: { authorization: `Bearer ${secret}` },
    });
    await h.request("/.well-known/jmap", as("mysecret"));
    await h.request("/.well-known/jmap", as("othersecret"));
    expect(h.rpc.verifyCredential).toHaveBeenCalledTimes(2);
    const deleted = await h.request("/account/app-passwords/p1", {
      ...as("mysecret"),
      method: "DELETE",
    });
    expect(deleted.status).toBe(200);
    await h.request("/.well-known/jmap", as("othersecret"));
    expect(h.rpc.verifyCredential).toHaveBeenCalledTimes(2);
    await h.request("/.well-known/jmap", as("mysecret"));
    expect(h.rpc.verifyCredential).toHaveBeenCalledTimes(3);
    expect(h.rpc.serverSettings).toHaveBeenCalledTimes(1);
  });
  test.each([
    ["/admin/setup", "production"],
    ["/admin/dev/seed", "dev"],
  ])("%s drops the isolate's cached settings", async (path, environment) => {
    const h = harness();
    (h.env as { ENVIRONMENT: string }).ENVIRONMENT = environment;
    await h.request("/.well-known/jmap");
    const response = await h.request(path, {
      body: JSON.stringify({}),
      headers: {
        authorization: "Bearer bootstrap",
        "content-type": "application/json",
      },
      method: "POST",
    });
    expect(response.status).toBe(200);
    await h.request("/.well-known/jmap");
    expect(h.rpc.serverSettings).toHaveBeenCalledTimes(2);
  });
  test("an admin write whose reply is lost still drops the isolate's cached settings", async () => {
    const h = harness();
    vi.spyOn(console, "error").mockImplementation(() => {});
    await h.request("/.well-known/jmap");
    h.rpc.admin.mockRejectedValueOnce(new Error("Network connection lost."));
    const response = await h.request("/admin/settings", {
      body: JSON.stringify({ maxSizeUpload: 1 }),
      headers: { "content-type": "application/json" },
      method: "PATCH",
    });
    expect(response.status).toBe(503);
    await h.request("/.well-known/jmap");
    expect(h.rpc.serverSettings).toHaveBeenCalledTimes(2);
  });
  test("accepts a +tag Basic username by the Directory's login name rule", async () => {
    const h = harness();
    const basic = (username: string) => ({
      headers: { authorization: `Basic ${btoa(`${username}:TEST-SECRET`)}` },
    });
    // Before the shared rule the edge refused a tag the Directory strips, so this was a 401.
    expect(
      (await h.request("/.well-known/jmap", basic("Owner+phone@Example.com")))
        .status
    ).toBe(200);
    // A cache hit still checks the name: a tagged stranger is refused.
    expect(
      (
        await h.request(
          "/.well-known/jmap",
          basic("stranger+phone@example.com")
        )
      ).status
    ).toBe(401);
    expect(h.rpc.verifyCredential).toHaveBeenCalledTimes(1);
  });
  test("rejects session tokens over Basic", async () => {
    const h = harness({ ...caller, kind: "sessionToken" });
    expect(
      (
        await h.request("/.well-known/jmap", {
          headers: {
            authorization: `Basic ${btoa("owner@example.com:secret")}`,
          },
        })
      ).status
    ).toBe(401);
  });
  test("401 advertises both schemes and only failed authentication consumes the limiter", async () => {
    const h = harness(null);
    const response = await h.request("/jmap/api", { method: "POST" });
    expect(response.status).toBe(401);
    expect(response.headers.get("www-authenticate")).toBe(
      'Basic realm="cubby", Bearer realm="cubby"'
    );
    expect(h.env.AUTH_LIMIT.limit).toHaveBeenCalledTimes(1);
    vi.mocked(h.env.AUTH_LIMIT.limit).mockResolvedValue({ success: false });
    expect((await h.request("/jmap/api", { method: "POST" })).status).toBe(429);
  });
  test("a browser client can read a 401 and a 429's Retry-After across origins", async () => {
    const h = harness(null);
    const denied = await h.request("/jmap/api", { method: "POST" });
    expect(denied.status).toBe(401);
    expect(denied.headers.get("access-control-allow-origin")).toBe("*");
    vi.mocked(h.env.AUTH_LIMIT.limit).mockResolvedValue({ success: false });
    for (const path of ["/jmap/api", "/.well-known/jmap"]) {
      // oxlint-disable-next-line no-await-in-loop -- one limited request per endpoint, in order
      const limited = await h.request(path, { method: "POST" });
      expect(limited.status).toBe(429);
      expect(limited.headers.get("retry-after")).toBe("60");
      expect(limited.headers.get("access-control-allow-origin")).toBe("*");
      expect(limited.headers.get("access-control-expose-headers")).toBe(
        "Retry-After"
      );
    }
  });
  test("preflight requires no credential and exposes only specified headers", async () => {
    const h = harness(null);
    const response = await h.request("/jmap/api", { method: "OPTIONS" });
    expect(response.status).toBe(204);
    expect(h.rpc.verifyCredential).not.toHaveBeenCalled();
    expect(response.headers.get("access-control-allow-headers")).toContain(
      "Authorization"
    );
  });
  test("own account management requires a session token", async () => {
    const h = harness();
    expect((await h.request("/account/app-passwords")).status).toBe(403);
    const session = harness({ ...caller, kind: "sessionToken" });
    expect((await session.request("/account/app-passwords")).status).toBe(200);
    expect(session.rpc.admin).toHaveBeenCalledWith(
      expect.objectContaining({ userId: "user" }),
      expect.objectContaining({ resource: "self-app-passwords" })
    );
  });
  test("logout evicts the local credential entry", async () => {
    const h = harness({ ...caller, kind: "sessionToken" });
    await h.request("/.well-known/jmap");
    expect((await h.request("/auth/logout", { method: "POST" })).status).toBe(
      204
    );
    await h.request("/.well-known/jmap");
    expect(h.rpc.verifyCredential).toHaveBeenCalledTimes(2);
  });
  test.each([false, true])(
    "logout cannot restore an in-flight credential, including a lost reply (%s)",
    async (lostReply) => {
      const sessionCaller = { ...caller, kind: "sessionToken" as const };
      const h = harness(sessionCaller);
      let answer: (verified: VerifiedCaller) => void = () => {};
      h.rpc.verifyCredential.mockImplementationOnce(
        () =>
          // oxlint-disable-next-line promise/avoid-new -- return the old verification after logout
          new Promise((resolve) => {
            answer = resolve;
          })
      );
      const first = h.request("/.well-known/jmap");
      await vi.waitFor(() =>
        expect(h.rpc.verifyCredential).toHaveBeenCalledOnce()
      );
      if (lostReply) {
        vi.spyOn(console, "error").mockImplementation(() => {});
        h.rpc.logout.mockRejectedValueOnce(
          new Error("Network connection lost.")
        );
      }
      expect((await h.request("/auth/logout", { method: "POST" })).status).toBe(
        lostReply ? 503 : 204
      );
      h.rpc.verifyCredential.mockResolvedValue(null);
      answer(sessionCaller);
      expect((await first).status).toBe(200);
      expect((await h.request("/.well-known/jmap")).status).toBe(401);
      expect(h.rpc.verifyCredential).toHaveBeenCalledTimes(3);
    }
  );
  test("bootstrap bypasses ordinary authentication only with a Bearer bootstrap token", async () => {
    const h = harness(null);
    expect(
      (
        await h.request("/admin/setup", {
          body: "{}",
          headers: {
            authorization: "bootstrap",
            "content-type": "application/json",
          },
          method: "POST",
        })
      ).status
    ).toBe(401);
    expect(
      (
        await h.request("/admin/setup", {
          body: "{}",
          headers: {
            authorization: "Bearer bootstrap",
            "content-type": "application/json",
          },
          method: "POST",
        })
      ).status
    ).toBe(200);
    expect(h.rpc.verifyCredential).not.toHaveBeenCalled();
  });
  test("admin and account writes bound a body's JSON values as the JMAP API does", async () => {
    const values = `{"list":[${Array.from({ length: MAX_JSON_VALUES + 1 }, () => "0").join(",")}]}`;
    const bootstrap = harness(null);
    const setup = await bootstrap.request("/admin/setup", {
      body: values,
      headers: {
        authorization: "Bearer bootstrap",
        "content-type": "application/json",
      },
      method: "POST",
    });
    expect(setup.status).toBe(413);
    expect(await setup.json()).toMatchObject({
      limit: "maxSizeRequest",
      type: "urn:ietf:params:jmap:error:limit",
    });
    const session = harness({ ...caller, kind: "sessionToken" });
    const own = await session.request("/account/app-passwords", {
      body: values,
      headers: { "content-type": "application/json" },
      method: "POST",
    });
    expect(own.status).toBe(413);
    expect(bootstrap.rpc.admin).not.toHaveBeenCalled();
    expect(session.rpc.admin).not.toHaveBeenCalled();
  });
  test("dev seed takes only the bootstrap token and only in dev", async () => {
    const h = harness(null);
    const seed = (authorization: string) =>
      h.request("/admin/dev/seed", {
        body: JSON.stringify({ setup: {} }),
        headers: { authorization, "content-type": "application/json" },
        method: "POST",
      });
    expect((await seed("Bearer bootstrap")).status).toBe(403);
    expect(h.rpc.admin).not.toHaveBeenCalled();
    h.env.ENVIRONMENT = "dev";
    expect((await seed("Bearer wrong")).status).toBe(401);
    expect((await seed("Bearer bootstrap")).status).toBe(200);
    expect(h.rpc.admin).toHaveBeenCalledWith(
      expect.objectContaining({ userId: null }),
      { body: { setup: {} }, method: "POST", resource: "dev-seed" }
    );
    expect(h.rpc.verifyCredential).not.toHaveBeenCalled();
  });
  test("creates the Directory with DIRECTORY_LOCATION_HINT from setup and every other call", async () => {
    const h = harness();
    h.env.DIRECTORY_LOCATION_HINT = "weur";
    const get = vi.spyOn(h.env.DIRECTORY, "get");
    await h.request("/.well-known/jmap");
    await h.request("/admin/setup", {
      body: JSON.stringify({ directoryLocationHint: "apac" }),
      headers: {
        authorization: "Bearer bootstrap",
        "content-type": "application/json",
      },
      method: "POST",
    });
    expect(h.rpc.admin).toHaveBeenCalled();
    expect(get.mock.calls).not.toHaveLength(0);
    for (const call of get.mock.calls) {
      expect(call).toEqual(["directory", { locationHint: "weur" }]);
    }
  });
});

describe("Thunderbird autoconfig", () => {
  const fetchConfig = (
    h: ReturnType<typeof harness>,
    host = "discovery.example.com",
    address = "owner@example.com"
  ) =>
    h.app.fetch(
      new Request(
        `https://${host}/.well-known/autoconfig/mail/config-v1.1.xml?emailaddress=${encodeURIComponent(address)}`
      ),
      h.env,
      h.ctx
    );
  const withSettings = (settings: Record<string, unknown>) => {
    const h = harness(null);
    h.rpc.serverSettings.mockResolvedValue({
      canonicalHost: "api.example.com",
      ...settings,
    });
    return h;
  };

  test("advertises IMAP on 993 and submission on 465 at the mail host, without credentials", async () => {
    const h = withSettings({
      "imap.enabled": true,
      "mail.host": "imap.example.net",
      "smtp.enabled": true,
    });
    const response = await fetchConfig(h);
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe(
      "application/xml; charset=utf-8"
    );
    const body = await response.text();
    expect(body).toContain('<emailProvider id="discovery.example.com">');
    expect(body).toContain(`<incomingServer type="imap">
      <hostname>imap.example.net</hostname>
      <port>993</port>
      <socketType>SSL</socketType>
      <username>%EMAILADDRESS%</username>
      <authentication>password-cleartext</authentication>`);
    expect(body).toContain(`<outgoingServer type="smtp">
      <hostname>imap.example.net</hostname>
      <port>465</port>
      <socketType>SSL</socketType>`);
    expect(h.rpc.verifyCredential).not.toHaveBeenCalled();
    // The answer names no address, so it is the same for any.
    expect(
      await (await fetchConfig(h, undefined, "nobody@x.test")).text()
    ).toBe(body);
  });

  test("advertises only the services that are on", async () => {
    const host = { "mail.host": "imap.example.net" };
    const imapOnly = await (
      await fetchConfig(withSettings({ ...host, "imap.enabled": true }))
    ).text();
    expect(imapOnly).toContain("<hostname>imap.example.net</hostname>");
    expect(imapOnly).toContain('<incomingServer type="imap">');
    expect(imapOnly).not.toContain("outgoingServer");
    const smtpOnly = await (
      await fetchConfig(withSettings({ ...host, "smtp.enabled": true }))
    ).text();
    expect(smtpOnly).toContain('<outgoingServer type="smtp">');
    expect(smtpOnly).not.toContain("incomingServer");
  });

  test("escapes the values it writes into the XML", async () => {
    const body = await (
      await fetchConfig(
        withSettings({ "imap.enabled": true, "mail.host": "a&b<c>'d\".test" })
      )
    ).text();
    expect(body).toContain(
      "<hostname>a&amp;b&lt;c&gt;&apos;d&quot;.test</hostname>"
    );
  });

  test("answers 404 while mail.host is unset, even with both services on", async () => {
    // The switches also gate the bridge, so they alone advertise nothing (ADR 0045).
    const bridgeOnly = withSettings({
      "imap.enabled": true,
      "smtp.enabled": true,
    });
    expect((await fetchConfig(bridgeOnly)).status).toBe(404);
  });

  test("answers 404 when neither service is on, or for a host that is not a Domain", async () => {
    expect(
      (await fetchConfig(withSettings({ "mail.host": "imap.example.net" })))
        .status
    ).toBe(404);
    const on = withSettings({
      "imap.enabled": true,
      "mail.host": "imap.example.net",
      "smtp.enabled": true,
    });
    expect((await fetchConfig(on, "other.example.org")).status).toBe(404);
    expect(on.rpc.sandboxDomains).toHaveBeenCalledOnce();
  });
});

describe("JMAP routing", () => {
  test("sends each call on an Account alone, its references resolved, and replaces untrusted internal headers", async () => {
    const h = harness();
    const body = {
      methodCalls: [
        ["Email/query", { accountId: "a" }, "q"],
        [
          "Email/get",
          {
            "#ids": { name: "Email/query", path: "/ids", resultOf: "q" },
            accountId: "a",
          },
          "g",
        ],
      ],
      using: [CORE, MAIL],
    };
    const response = await h.request("/jmap/api", {
      body: JSON.stringify(body),
      headers: { "x-cubby-internal": "evil" },
      method: "POST",
    });
    expect(response.status).toBe(200);
    const ctx = expect.objectContaining({
      marker: "private-marker",
      role: "admin",
      userId: "user",
    });
    // Reads that name no creation id are sent without the map.
    expect(h.calls).toEqual([
      {
        body: { methodCalls: [body.methodCalls[0]], using: body.using },
        ctx,
        id: "a",
      },
      {
        body: {
          methodCalls: [["Email/get", { accountId: "a", ids: ["a"] }, "g"]],
          using: body.using,
        },
        ctx,
        id: "a",
      },
    ]);
  });
  test("preserves execution order and same-Account result references across interleaved calls", async () => {
    const h = harness();
    const body = {
      methodCalls: [
        ["Email/query", { accountId: "a" }, "a1"],
        ["Email/query", { accountId: "b" }, "b1"],
        [
          "Email/get",
          {
            "#ids": { name: "Email/query", path: "/ids", resultOf: "a1" },
            accountId: "a",
          },
          "a2",
        ],
      ],
      using: [CORE, MAIL],
    };
    await h.request("/jmap/api", {
      body: JSON.stringify(body),
      method: "POST",
    });
    expect(h.calls.map(({ id }) => id)).toEqual(["a", "b", "a"]);
    expect(h.calls[2]?.body).toMatchObject({
      methodCalls: [["Email/get", { accountId: "a", ids: ["a"] }, "a2"]],
    });
    expect(h.calls[1]?.ctx.role).toBe("reader");
  });
  test("denies inaccessible Accounts without touching their DO and resolves cross-Account references", async () => {
    const h = harness();
    const response = await h.request("/jmap/api", {
      body: JSON.stringify({
        methodCalls: [
          ["Email/query", { accountId: "a" }, "a1"],
          [
            "Email/get",
            {
              "#ids": { name: "Email/query", path: "/ids", resultOf: "a1" },
              accountId: "b",
            },
            "b1",
          ],
          ["Email/get", { accountId: "unknown" }, "x"],
        ],
        using: [CORE, MAIL],
      }),
      method: "POST",
    });
    expect(await response.json()).toMatchObject({
      methodResponses: [
        ["Email/query", expect.any(Object), "a1"],
        ["Email/get", { accountId: "b" }, "b1"],
        ["error", { type: "accountNotFound" }, "x"],
      ],
    });
    expect(h.calls.map(({ id }) => id)).toEqual(["a", "b"]);
    expect(h.calls[1]?.body).toMatchObject({
      methodCalls: [["Email/get", { accountId: "b", ids: ["a"] }, "b1"]],
    });
  });
  test("routes on a resolved #accountId and authorizes the resolved Account", async () => {
    const h = harness();
    const response = await h.request("/jmap/api", {
      body: JSON.stringify({
        methodCalls: [
          ["Core/echo", { target: "b", unknown: "nobody" }, "echo"],
          ["Mailbox/get", { accountId: "a" }, "m"],
          [
            "Email/get",
            {
              "#accountId": {
                name: "Mailbox/get",
                path: "/accountId",
                resultOf: "m",
              },
            },
            "same",
          ],
          [
            "Email/get",
            {
              "#accountId": {
                name: "Core/echo",
                path: "/target",
                resultOf: "echo",
              },
            },
            "routed",
          ],
          [
            "Email/get",
            {
              "#accountId": {
                name: "Core/echo",
                path: "/unknown",
                resultOf: "echo",
              },
            },
            "denied",
          ],
        ],
        using: [CORE, MAIL],
      }),
      method: "POST",
    });
    expect(await response.json()).toMatchObject({
      methodResponses: [
        ["Core/echo", expect.any(Object), "echo"],
        ["Mailbox/get", expect.any(Object), "m"],
        ["Email/get", { accountId: "a" }, "same"],
        ["Email/get", { accountId: "b" }, "routed"],
        ["error", { type: "accountNotFound" }, "denied"],
      ],
    });
    expect(h.calls.map(({ id }) => id)).toEqual(["a", "a", "b"]);
    expect(h.calls[2]?.ctx.role).toBe("reader");
    // Only the Personal Account is the caller's own (per-User Mailbox subscriptions, ADR 0015).
    expect(h.calls.map(({ ctx }) => ctx.ownsAccount)).toEqual([
      true,
      true,
      false,
    ]);
  });
  test("feeds Email/get on one Account into Blob/copy on another with the caller's Role map", async () => {
    const h = harness({ ...caller, roles: { a: "reader", b: "member" } });
    const response = await h.request("/jmap/api", {
      body: JSON.stringify({
        methodCalls: [
          ["Email/get", { accountId: "a", ids: ["e1"] }, "g"],
          [
            "Blob/copy",
            {
              "#blobIds": { name: "Email/get", path: "/ids", resultOf: "g" },
              accountId: "b",
              fromAccountId: "a",
            },
            "c",
          ],
        ],
        using: [CORE, MAIL, "urn:ietf:params:jmap:blob"],
      }),
      method: "POST",
    });
    expect(response.status).toBe(200);
    expect(h.calls.map(({ id }) => id)).toEqual(["a", "b"]);
    expect(h.calls[1]).toMatchObject({
      body: {
        methodCalls: [
          [
            "Blob/copy",
            { accountId: "b", blobIds: ["a"], fromAccountId: "a" },
            "c",
          ],
        ],
      },
      ctx: { role: "member", roles: { a: "reader", b: "member" } },
    });
  });
  test("rejects copies from unreachable Accounts and into read-only ones at the edge", async () => {
    const h = harness();
    const response = await h.request("/jmap/api", {
      body: JSON.stringify({
        methodCalls: [
          [
            "Blob/copy",
            { accountId: "a", blobIds: ["x"], fromAccountId: "elsewhere" },
            "from",
          ],
          [
            "Email/copy",
            { accountId: "b", create: {}, fromAccountId: "a" },
            "readonly",
          ],
        ],
        using: [CORE, MAIL, "urn:ietf:params:jmap:blob"],
      }),
      method: "POST",
    });
    expect(await response.json()).toMatchObject({
      methodResponses: [
        ["error", { type: "fromAccountNotFound" }, "from"],
        ["error", { type: "accountReadOnly" }, "readonly"],
      ],
    });
    expect(h.calls).toHaveLength(0);
  });
  test("rejects malformed JSON, unsupported capabilities, and excessive requests", async () => {
    const h = harness();
    expect(
      (await h.request("/jmap/api", { body: "{", method: "POST" })).status
    ).toBe(400);
    expect(
      (
        await h.request("/jmap/api", {
          body: JSON.stringify({ methodCalls: [], using: ["unknown"] }),
          method: "POST",
        })
      ).status
    ).toBe(400);
    expect(
      (
        await h.request("/jmap/api", {
          body: "{}",
          headers: { "content-length": "10000001" },
          method: "POST",
        })
      ).status
    ).toBe(413);
    expect(h.calls).toHaveLength(0);
  });
  test("answers every request-level error as an RFC 8620 §3.6.1 problem", async () => {
    const h = harness();
    const post = (body: string, headers: Record<string, string> = {}) =>
      h.request("/jmap/api", {
        body,
        headers: { "content-type": "application/json", ...headers },
        method: "POST",
      });
    const cases: [Response, string, number][] = [
      [await post("{"), "notJSON", 400],
      [await post("{}"), "notRequest", 400],
      [
        await post(JSON.stringify({ methodCalls: [], using: ["urn:unknown"] })),
        "unknownCapability",
        400,
      ],
      [
        await post(
          JSON.stringify({
            methodCalls: Array.from({ length: 100 }, (_, index) => [
              "Core/echo",
              {},
              `c${index}`,
            ]),
            using: ["urn:ietf:params:jmap:core"],
          })
        ),
        "limit",
        400,
      ],
      [await post("{}", { "content-length": "10000001" }), "limit", 413],
    ];
    for (const [response, type, status] of cases) {
      expect(response.status).toBe(status);
      expect(response.headers.get("content-type")).toBe(
        "application/problem+json"
      );
      expect(response.headers.get("access-control-allow-origin")).toBe("*");
      // oxlint-disable-next-line no-await-in-loop -- each body is read once, in order
      expect(await response.json()).toMatchObject({
        detail: expect.any(String),
        status,
        type: `urn:ietf:params:jmap:error:${type}`,
      });
    }
    expect(h.calls).toHaveLength(0);
  });
  test("answers a non-JSON content type with the notJSON problem and accepts parameters", async () => {
    const h = harness();
    const body = JSON.stringify({
      methodCalls: [["Core/echo", { hello: true }, "c"]],
      using: ["urn:ietf:params:jmap:core"],
    });
    const post = (type: string) =>
      h.request("/jmap/api", {
        body,
        headers: { "content-type": type },
        method: "POST",
      });
    const refused = await Promise.all(
      ["text/plain", "application/jsonx", ""].map(post)
    );
    for (const response of refused) {
      expect(response.status).toBe(400);
      expect(response.headers.get("content-type")).toBe(
        "application/problem+json"
      );
    }
    expect(
      await Promise.all(refused.map((response) => response.json()))
    ).toStrictEqual(
      Array.from({ length: 3 }, () =>
        expect.objectContaining({
          status: 400,
          type: "urn:ietf:params:jmap:error:notJSON",
        })
      )
    );
    const accepted = await Promise.all(
      ["application/json; charset=utf-8", "Application/JSON;charset=UTF-8"].map(
        post
      )
    );
    expect(accepted.map((response) => response.status)).toStrictEqual([
      200, 200,
    ]);
  });
  test("forwards push with an internal context and strips external secrets", async () => {
    const h = harness();
    await h.request("/jmap/eventsource", {
      headers: { "x-cubby-internal": '{"marker":"forged","userId":"x"}' },
    });
    const sent = h.push.mock.calls[0]?.[0] as unknown as Request;
    expect(sent.headers.get("authorization")).toBeNull();
    expect(JSON.parse(sent.headers.get("x-cubby-internal") ?? "null")).toEqual({
      credentialId: "app:credential",
      entry: { colo: null, continent: null },
      marker: "private-marker",
      personalAccountId: "a",
      requestId: expect.any(String),
      role: null,
      roles: caller.roles,
      sessionState: "state",
      userId: "user",
    });
    await h.request("/jmap/ws?ticket=once");
    expect(h.rpc.consumeWsTicket).toHaveBeenCalledWith(
      expect.any(Object),
      "once"
    );
  });
  test("keeps the issuing credential through a WebSocket ticket", async () => {
    const h = harness();
    const issued = await h.request("/jmap/ws-ticket", { method: "POST" });
    expect(await issued.json()).toEqual({ ticket: "ticket" });
    expect(h.rpc.createWsTicket).toHaveBeenCalledWith(
      expect.objectContaining({ userId: "user" }),
      "user",
      "app:credential"
    );
    h.rpc.consumeWsTicket.mockResolvedValueOnce({
      credentialId: "app:credential",
      userId: "user",
    } as { userId: string });
    await h.app.fetch(
      new Request("https://discovery.example.com/jmap/ws?ticket=once", {
        headers: { upgrade: "websocket" },
      }),
      h.env,
      h.ctx
    );
    const sent = h.push.mock.calls[0]?.[0] as unknown as Request;
    expect(new URL(sent.url).searchParams.has("ticket")).toBe(false);
    const forwarded = JSON.parse(
      sent.headers.get("x-cubby-internal") ?? "null"
    ) as PushContext;
    expect(forwarded).toMatchObject({
      credentialId: "app:credential",
      userId: "user",
    });
    // Roles come from the hub's Directory lookup, which also checks the credential is still live.
    expect(forwarded.roles).toBeUndefined();
  });
});

describe("browser requests that carry only ambient credentials", () => {
  const OWN = "https://discovery.example.com";
  const FOREIGN = "https://attacker.example";
  const upgrade = (
    h: ReturnType<typeof harness>,
    path: string,
    origin?: string
  ) =>
    h.request(path, {
      headers: {
        authorization: `Basic ${btoa("owner@example.com:secret")}`,
        upgrade: "websocket",
        ...(origin === undefined ? {} : { origin }),
      },
    });

  test("a ticketless WebSocket from another origin is refused before authentication", async () => {
    const h = harness();
    const response = await upgrade(h, "/jmap/ws", FOREIGN);
    expect(response.status).toBe(403);
    expect(response.headers.get("content-type")).toBe(
      "application/problem+json"
    );
    expect(h.rpc.verifyCredential).not.toHaveBeenCalled();
    expect(h.push).not.toHaveBeenCalled();
  });

  test("a ticketless WebSocket with no Origin or its own reaches the hub", async () => {
    const h = harness();
    expect((await upgrade(h, "/jmap/ws")).status).toBe(200);
    expect((await upgrade(h, "/jmap/ws", OWN)).status).toBe(200);
    expect(h.push).toHaveBeenCalledTimes(2);
  });

  test("a ticket WebSocket from another origin reaches the hub: that is the browser path", async () => {
    const h = harness();
    expect((await upgrade(h, "/jmap/ws?ticket=once", FOREIGN)).status).toBe(
      200
    );
    expect(h.rpc.consumeWsTicket).toHaveBeenCalledWith(
      expect.any(Object),
      "once"
    );
    expect(h.push).toHaveBeenCalledTimes(1);
  });

  const posts: [string, RequestInit][] = [
    [
      "/jmap/api",
      {
        body: JSON.stringify({ methodCalls: [], using: [CORE] }),
        method: "POST",
      },
    ],
    [
      "/jmap/upload/a",
      {
        body: "hello",
        headers: { "content-length": "5", "content-type": "text/plain" },
        method: "POST",
      },
    ],
    ["/jmap/ws-ticket", { method: "POST" }],
  ];

  const withMode = (modes: (string | undefined)[]) =>
    posts.flatMap(([path, init]) =>
      modes.map((mode) => [path, String(mode), init, mode] as const)
    );

  test.each(withMode(["navigate", "no-cors", "websocket"]))(
    "%s refuses Sec-Fetch-Mode %s before authentication",
    async (path, _label, init, mode) => {
      const h = harness();
      const response = await h.request(path, {
        ...init,
        headers: {
          ...(init.headers as Record<string, string>),
          "sec-fetch-mode": mode ?? "",
        },
      });
      expect(response.status).toBe(403);
      expect(response.headers.get("access-control-allow-origin")).toBe("*");
      expect(h.rpc.verifyCredential).not.toHaveBeenCalled();
    }
  );

  test.each(withMode(["cors", "same-origin", undefined]))(
    "%s accepts Sec-Fetch-Mode %s",
    async (path, _label, init, mode) => {
      const h = harness();
      const response = await h.request(path, {
        ...init,
        headers: {
          ...(init.headers as Record<string, string>),
          ...(mode === undefined ? {} : { "sec-fetch-mode": mode }),
        },
      });
      expect(response.status).not.toBe(403);
      expect(h.rpc.verifyCredential).toHaveBeenCalled();
    }
  );

  test("a download opened as a link is not refused", async () => {
    const h = harness();
    await h.request("/jmap/download/a/blob/name", {
      headers: { "sec-fetch-mode": "navigate", "sec-fetch-site": "cross-site" },
    });
    expect(h.rpc.verifyCredential).toHaveBeenCalled();
  });

  test("a ticket's answer cannot be read with credentials from another site", async () => {
    const h = harness();
    const response = await h.request("/jmap/ws-ticket", {
      headers: { origin: FOREIGN, "sec-fetch-mode": "cors" },
      method: "POST",
    });
    // A credentialed CORS read needs Allow-Credentials and a named origin; the wildcard has neither.
    expect(response.headers.get("access-control-allow-origin")).toBe("*");
    expect(response.headers.get("access-control-allow-credentials")).toBeNull();
    // Cached Basic credentials are not Bearer, so they never mint a ticket.
    const basic = await h.request("/jmap/ws-ticket", {
      headers: { authorization: `Basic ${btoa("owner@example.com:secret")}` },
      method: "POST",
    });
    expect(basic.status).toBe(403);
  });
});

describe("PushSubscription methods", () => {
  test("go to the User's hub in call order with references and creation ids", async () => {
    const h = harness();
    const response = await h.request("/jmap/api", {
      body: JSON.stringify({
        methodCalls: [
          ["Email/get", { accountId: "a", ids: ["e1"] }, "first"],
          [
            "PushSubscription/set",
            {
              create: {
                new: {
                  "#deviceClientId": {
                    name: "Email/get",
                    path: "/ids/0",
                    resultOf: "first",
                  },
                  url: "https://push.example/endpoint",
                },
              },
            },
            "create",
          ],
          ["PushSubscription/get", { ids: ["#new"] }, "get"],
          ["Email/get", { accountId: "a" }, "last"],
        ],
        using: [CORE, MAIL],
      }),
      method: "POST",
    });
    const body = (await response.json()) as {
      methodResponses: [string, Record<string, unknown>, string][];
    };
    expect(body.methodResponses.map(([name, , id]) => [name, id])).toEqual([
      ["Email/get", "first"],
      ["PushSubscription/set", "create"],
      ["PushSubscription/get", "get"],
      ["Email/get", "last"],
    ]);
    expect(h.calls.map((call) => call.body)).toHaveLength(2);
    expect(h.pushMethod).toHaveBeenCalledTimes(2);
    const [setCall, getCall] = h.pushMethod.mock.calls;
    expect(setCall?.[0]).toMatchObject({
      credentialId: "app:credential",
      marker: "private-marker",
      roles: caller.roles,
      sessionState: "state",
      userId: "user",
    });
    expect(setCall?.[1]).toBe("PushSubscription/set");
    // A reference inside a create object is the hub's to reject; only top-level ones resolve here.
    expect(getCall?.[2]).toEqual({ ids: ["sub-1"] });
  });
  test("resolves top-level references from Accounts and requires JMAP Core", async () => {
    const h = harness();
    await h.request("/jmap/api", {
      body: JSON.stringify({
        methodCalls: [
          ["Email/get", { accountId: "a", ids: ["e1"] }, "first"],
          [
            "PushSubscription/get",
            { "#ids": { name: "Email/get", path: "/ids", resultOf: "first" } },
            "get",
          ],
        ],
        using: [CORE, MAIL],
      }),
      method: "POST",
    });
    expect(h.pushMethod.mock.calls[0]?.[2]).toEqual({ ids: ["a"] });
    const response = await h.request("/jmap/api", {
      body: JSON.stringify({
        methodCalls: [["PushSubscription/get", {}, "get"]],
        using: [MAIL],
      }),
      method: "POST",
    });
    expect(await response.json()).toMatchObject({
      methodResponses: [["error", { type: "unknownMethod" }, "get"]],
    });
    expect(h.pushMethod).toHaveBeenCalledTimes(1);
  });
  test("never sends a push method to an Account, even with an accountId", async () => {
    const h = harness();
    await h.request("/jmap/api", {
      body: JSON.stringify({
        methodCalls: [
          ["Email/get", { accountId: "a" }, "first"],
          ["PushSubscription/get", { accountId: "a" }, "get"],
        ],
        using: [CORE, MAIL],
      }),
      method: "POST",
    });
    expect(h.calls).toHaveLength(1);
    expect(h.calls[0]?.body).toMatchObject({
      methodCalls: [["Email/get", { accountId: "a" }, "first"]],
    });
    expect(h.pushMethod).toHaveBeenCalledTimes(1);
  });
});

describe("Principal methods", () => {
  const PRINCIPALS = "urn:ietf:params:jmap:principals";
  const call = async (
    h: ReturnType<typeof harness>,
    methodCalls: [string, Record<string, unknown>, string][],
    using = [CORE, PRINCIPALS]
  ) => {
    const response = await h.request("/jmap/api", {
      body: JSON.stringify({ methodCalls, using }),
      method: "POST",
    });
    return (
      (await response.json()) as {
        methodResponses: [string, Record<string, unknown>, string][];
      }
    ).methodResponses;
  };

  test("are answered at the edge from one Directory list, never by an Account", async () => {
    const h = harness();
    const responses = await call(h, [
      ["Principal/query", { accountId: "a" }, "q"],
      [
        "Principal/get",
        {
          "#ids": { name: "Principal/query", path: "/ids", resultOf: "q" },
          accountId: "a",
        },
        "g",
      ],
      // ShareNotifications are the Personal Account's own records (ADR 0031): it answers them.
      ["ShareNotification/query", { accountId: "a" }, "n"],
    ]);
    expect(responses.map(([name]) => name)).toEqual([
      "Principal/query",
      "Principal/get",
      "ShareNotification/query",
    ]);
    expect(responses[0]?.[1]).toMatchObject({ ids: ["a", "z"], position: 0 });
    expect(responses[1]?.[1].list).toEqual([
      {
        // The caller reaches their own Personal Account, so their Principal lists it.
        accounts: {
          a: expect.objectContaining({
            accountCapabilities: expect.objectContaining({
              [PRINCIPALS]: { currentUserPrincipalId: "a" },
            }),
            isPersonal: true,
            isReadOnly: false,
            name: "Personal",
          }),
        },
        capabilities: {
          "urn:ietf:params:jmap:calendars": {
            accountId: "a",
            calendarAddress: "mailto:owner@example.com",
            mayGetAvailability: true,
            mayShareWith: false,
          },
        },
        description: null,
        email: "owner@example.com",
        id: "a",
        name: "Owner",
        timeZone: null,
        type: "individual",
      },
      expect.objectContaining({
        accounts: null,
        capabilities: {
          "urn:ietf:params:jmap:calendars": expect.objectContaining({
            accountId: null,
          }),
        },
        id: "z",
      }),
    ]);
    expect(h.calls).toHaveLength(1);
    expect(h.calls[0]?.body).toMatchObject({
      methodCalls: [["ShareNotification/query", { accountId: "a" }, "n"]],
    });
    // A second request in the isolate's 60 s reads no Directory list.
    await call(h, [["Principal/get", { accountId: "a", ids: ["z"] }, "g"]]);
    expect(h.rpc.listPrincipals).toHaveBeenCalledTimes(1);
    expect(h.rpc.listPrincipals).toHaveBeenCalledWith(
      expect.anything(),
      "user"
    );
  });

  test("run only on the caller's Personal Account, and only with the capability in using", async () => {
    const h = harness();
    expect(
      await call(h, [
        ["Principal/get", { accountId: "b", ids: null }, "shared"],
        ["Principal/get", { accountId: "elsewhere", ids: null }, "foreign"],
        // Its own capability, or Calendars', must be in `using` too.
        ["Principal/getAvailability", { accountId: "a", id: "z" }, "using"],
      ])
    ).toEqual([
      ["error", { type: "accountNotSupportedByMethod" }, "shared"],
      ["error", { type: "accountNotFound" }, "foreign"],
      ["error", { type: "unknownMethod" }, "using"],
    ]);
    expect(
      await call(h, [["Principal/get", { accountId: "a" }, "g"]], [CORE, MAIL])
    ).toEqual([["error", { type: "unknownMethod" }, "g"]]);
    expect(h.calls).toHaveLength(0);
  });

  test("availability asks the Directory when the cached caller still calls the Account unplaced", async () => {
    const h = harness({
      ...caller,
      objects: { a: { unplaced: true } },
      userId: "stale",
    });
    const responses = await call(
      h,
      [
        [
          "Principal/getAvailability",
          {
            accountId: "a",
            id: "a",
            utcEnd: "2026-10-06T00:00:00Z",
            utcStart: "2026-10-05T00:00:00Z",
          },
          "own",
        ],
      ],
      [CORE, PRINCIPALS, "urn:ietf:params:jmap:calendars"]
    );
    expect(responses).toEqual([
      ["Principal/getAvailability", { list: [] }, "own"],
    ]);
    expect(h.rpc.principalRoute).toHaveBeenCalledWith(expect.anything(), "a");
  });

  test("availability is limited to 600 calls a User an hour in an isolate", async () => {
    const h = harness({ ...caller, userId: "limited" });
    const using = [
      CORE,
      PRINCIPALS,
      "urn:ietf:params:jmap:principals:availability",
    ];
    const ask = (count: number) =>
      call(
        h,
        Array.from(
          { length: count },
          (_, i): [string, Record<string, unknown>, string] => [
            "Principal/getAvailability",
            {
              accountId: "a",
              id: "z",
              utcEnd: "2026-10-06T00:00:00Z",
              utcStart: "2026-10-05T00:00:00Z",
            },
            String(i),
          ]
        ),
        using
      );
    const answers = await Promise.all(
      Array.from({ length: 40 }, () => ask(15))
    );
    expect(answers.flat().map(([name]) => name)).toEqual(
      Array.from({ length: 600 }, () => "Principal/getAvailability")
    );
    expect((await ask(1))[0]?.[1]).toMatchObject({ type: "rateLimit" });
    // A call refused before any Account is asked costs nothing.
    const [[, unknown]] = (await call(
      h,
      [
        [
          "Principal/getAvailability",
          {
            accountId: "a",
            id: "nobody",
            utcEnd: "2026-10-06T00:00:00Z",
            utcStart: "2026-10-05T00:00:00Z",
          },
          "n",
        ],
      ],
      using
    )) as [[string, Record<string, unknown>, string]];
    expect(unknown).toEqual({ type: "notFound" });
  });

  test("keep Account calls around them in order", async () => {
    const h = harness();
    const responses = await call(
      h,
      [
        ["Email/get", { accountId: "a" }, "before"],
        ["Principal/get", { accountId: "a", ids: ["a"] }, "p"],
        ["Email/get", { accountId: "a" }, "after"],
      ],
      [CORE, MAIL, PRINCIPALS]
    );
    expect(responses.map((response) => response[2])).toEqual([
      "before",
      "p",
      "after",
    ]);
    expect(h.calls).toHaveLength(2);
  });

  test("refuse every change, and follow only their own state", async () => {
    const h = harness();
    const [[, got]] = (await call(h, [
      ["Principal/get", { accountId: "a", ids: [] }, "g"],
    ])) as [[string, { state: string }, string]];
    const responses = await call(h, [
      [
        "Principal/set",
        {
          accountId: "a",
          create: { new: { name: "Me" } },
          destroy: ["z"],
          update: { a: { name: "Me" } },
        },
        "set",
      ],
      ["Principal/changes", { accountId: "a", sinceState: got.state }, "now"],
      ["Principal/changes", { accountId: "a", sinceState: "old" }, "old"],
      [
        "Principal/queryChanges",
        { accountId: "a", calculateTotal: true, sinceQueryState: got.state },
        "qc",
      ],
    ]);
    const forbidden = expect.objectContaining({ type: "forbidden" });
    expect(responses[0]?.[1]).toMatchObject({
      created: null,
      notCreated: { new: forbidden },
      notDestroyed: { z: forbidden },
      notUpdated: { a: forbidden },
      oldState: got.state,
    });
    expect(responses[1]?.[1]).toMatchObject({
      created: [],
      destroyed: [],
      newState: got.state,
      updated: [],
    });
    expect(responses[2]).toEqual([
      "error",
      { type: "cannotCalculateChanges" },
      "old",
    ]);
    expect(responses[3]?.[1]).toMatchObject({
      added: [],
      removed: [],
      total: 2,
    });
  });
});

describe("Account refusals and request problems at the edge", () => {
  const refusing = (
    h: ReturnType<typeof harness>,
    reply: (id: string) => Promise<unknown>
  ) =>
    vi.spyOn(h.env.ACCOUNT, "get").mockImplementation(
      (id) =>
        ({
          jmap: (
            _ctx: InternalContext,
            body: { methodCalls: [string, unknown, string][] }
          ) =>
            String(id) === "a"
              ? Promise.resolve({
                  createdIds: {},
                  methodResponses: body.methodCalls.map(([name, , tag]) => [
                    name,
                    {},
                    tag,
                  ]),
                })
              : reply(String(id)),
        }) as unknown as DurableObjectStub
    );
  const post = (
    h: ReturnType<typeof harness>,
    methodCalls: [string, Record<string, unknown>, string][]
  ) =>
    h.request("/jmap/api", {
      body: JSON.stringify({ methodCalls, using: [CORE, MAIL] }),
      method: "POST",
    });

  test.each([["410 Account disabled", "accountNotFound"]])(
    "a DO refusal %s answers each of its calls with %s",
    async (message, type) => {
      const h = harness();
      refusing(h, () => Promise.reject(new Error(message)));
      vi.spyOn(console, "error").mockImplementation(() => {});
      const single = await post(h, [
        ["Core/echo", { hello: true }, "echo"],
        ["Email/get", { accountId: "b" }, "b1"],
        ["Email/query", { accountId: "b" }, "b2"],
      ]);
      expect(single.status).toBe(200);
      expect(await single.json()).toMatchObject({
        methodResponses: [
          ["Core/echo", { hello: true }, "echo"],
          ["error", { type }, "b1"],
          ["error", { type }, "b2"],
        ],
      });
      const multi = await post(h, [
        ["Email/get", { accountId: "a" }, "a1"],
        ["Email/get", { accountId: "b" }, "b1"],
      ]);
      expect(await multi.json()).toMatchObject({
        methodResponses: [
          ["Email/get", {}, "a1"],
          ["error", { type }, "b1"],
        ],
      });
    }
  );

  test.each([
    [
      "503 accountMoving: the Account is moving; retry shortly",
      "serverUnavailable",
    ],
    ["409 Account is on hold", "serverUnavailable"],
    ["507 overQuota: the Account's storage is full", "overQuota"],
  ])(
    "a refusal %s after a call has run answers each call %s, keeping the answers before it",
    async (message, type) => {
      const h = harness();
      const consoleError = vi
        .spyOn(console, "error")
        .mockImplementation(() => {});
      const reply = vi.fn(() => Promise.reject(new Error(message)));
      refusing(h, reply);
      const response = await post(h, [
        ["Email/get", { accountId: "a" }, "a1"],
        ["Email/set", { accountId: "b" }, "b1"],
        ["Email/get", { accountId: "b" }, "b2"],
      ]);
      expect(response.status).toBe(200);
      // Refused before any work: a write is no unknown outcome, and the next call is still sent.
      expect(await response.json()).toMatchObject({
        methodResponses: [
          ["Email/get", {}, "a1"],
          ["error", { type }, "b1"],
          ["error", { type }, "b2"],
        ],
      });
      expect(reply).toHaveBeenCalledTimes(2);
      const outcomes = consoleError.mock.calls.map(
        ([line]) => (JSON.parse(String(line)) as { outcome: string }).outcome
      );
      expect(outcomes).toEqual(["accountCallRefused", "accountCallRefused"]);
    }
  );

  test("a request-level problem from the DO is the Request's problem while no call has run, else that call's serverFail", async () => {
    const h = harness();
    const problem = {
      detail: "unsupported capabilities: x",
      status: 400,
      type: "urn:ietf:params:jmap:error:unknownCapability",
    };
    refusing(h, () => Promise.resolve(problem));
    const first = await post(h, [["Email/get", { accountId: "b" }, "b1"]]);
    expect(first.status).toBe(400);
    expect(first.headers.get("content-type")).toBe("application/problem+json");
    expect(await first.json()).toEqual(problem);
    const later = await post(h, [
      ["Email/set", { accountId: "a" }, "a1"],
      ["Email/get", { accountId: "b" }, "b1"],
      ["Email/get", { accountId: "a" }, "a2"],
    ]);
    expect(later.status).toBe(200);
    expect(await later.json()).toMatchObject({
      methodResponses: [
        ["Email/set", {}, "a1"],
        ["error", { description: problem.detail, type: "serverFail" }, "b1"],
        ["Email/get", {}, "a2"],
      ],
    });
  });

  test.each([
    ["single", [["Email/get", { accountId: "b" }, "b1"]]],
    [
      "multi",
      [
        ["Email/get", { accountId: "a" }, "a1"],
        ["Email/get", { accountId: "b" }, "b1"],
      ],
    ],
  ] as [string, [string, Record<string, unknown>, string][]][])(
    "an internal marker mismatch is a logged serverUnavailable, not a client 403, on the %s-Account path",
    async (_path, calls) => {
      const h = harness();
      const consoleError = vi
        .spyOn(console, "error")
        .mockImplementation(() => {});
      refusing(h, () => Promise.reject(new Error("Invalid internal marker")));
      const response = await post(h, calls);
      expect(response.status).toBe(200);
      const { methodResponses } = await response.json<{
        methodResponses: unknown[];
      }>();
      expect(methodResponses.at(-1)).toEqual([
        "error",
        { type: "serverUnavailable" },
        "b1",
      ]);
      expect(consoleError).toHaveBeenCalledWith(
        expect.stringContaining('"outcome":"accountCallFailed"')
      );
    }
  );

  test("any other status-coded DO fault keeps its status; an unknown fault is serverUnavailable", async () => {
    const h = harness();
    vi.spyOn(console, "error").mockImplementation(() => {});
    refusing(h, () => Promise.reject(new Error("409 Account is on hold")));
    const held = await post(h, [["Email/get", { accountId: "b" }, "b1"]]);
    expect(held.status).toBe(409);
    expect(held.headers.get("access-control-allow-origin")).toBe("*");
    expect(await held.json()).toEqual({
      detail: "Account is on hold",
      status: 409,
      type: "about:blank",
    });
    refusing(h, () => Promise.reject(new Error("storage exploded")));
    const failed = await post(h, [["Email/get", { accountId: "b" }, "b1"]]);
    expect(failed.status).toBe(200);
    expect(await failed.json()).toMatchObject({
      methodResponses: [["error", { type: "serverUnavailable" }, "b1"]],
    });
  });

  test("an unknown fault logs its name and a truncated message with the requestId", async () => {
    const h = harness();
    const consoleError = vi
      .spyOn(console, "error")
      .mockImplementation(() => {});
    const fault = new TypeError(`Network connection lost. ${"x".repeat(500)}`);
    refusing(h, () => Promise.reject(fault));
    const response = await post(h, [["Email/get", { accountId: "b" }, "b1"]]);
    expect(response.status).toBe(200);
    const logged = consoleError.mock.calls
      .map(([line]) => JSON.parse(String(line)) as Record<string, unknown>)
      .find((entry) => entry.outcome === "accountCallFailed");
    expect(logged).toMatchObject({
      accountId: "b",
      error: "TypeError",
      requestId: expect.any(String),
      write: false,
    });
    expect(String(logged?.message)).toMatch(/^Network connection lost\. x+$/u);
    expect(String(logged?.message).length).toBeLessThanOrEqual(200);
    expect(JSON.stringify(logged)).not.toContain("Email/get");
  });
});

describe("mixed JMAP protocol consistency", () => {
  test("bounds result-reference fan-out across Accounts by the response budget", async () => {
    const h = harness();
    // A call on a second Account keeps the request at the edge.
    const methodCalls: [string, Record<string, unknown>, string][] = [
      ["Email/get", { accountId: "b", ids: [] }, "other"],
      ["Core/echo", { text: "x".repeat(2048) }, "0"],
    ];
    for (let i = 1; i < 14; i += 1) {
      const ref = { name: "Core/echo", path: "", resultOf: String(i - 1) };
      methodCalls.push(["Core/echo", { "#a": ref, "#b": ref }, String(i)]);
    }
    const ref = { name: "Core/echo", path: "", resultOf: "11" };
    methodCalls.push([
      "Email/get",
      { "#a": ref, "#b": ref, accountId: "a", ids: [] },
      "routed",
    ]);
    const response = await h.request("/jmap/api", {
      body: JSON.stringify({ methodCalls, using: [CORE, MAIL] }),
      method: "POST",
    });
    const text = await response.text();
    expect(text.length).toBeLessThanOrEqual(RESPONSE_BUDGET);
    const { methodResponses } = JSON.parse(text) as {
      methodResponses: [string, Record<string, unknown>, string][];
    };
    expect(
      methodResponses.map(([name, args]) =>
        name === "error" ? args.type : name
      )
    ).toEqual([
      "Email/get",
      ...Array.from({ length: 12 }, () => "Core/echo"),
      "requestTooLarge",
      "invalidResultReference",
      "requestTooLarge",
    ]);
    expect(h.calls.map((call) => call.id)).toEqual(["b"]);
  });

  test("answers requestTooLarge without calling an Account once the responses spent the budget", async () => {
    const h = harness();
    vi.spyOn(h.env.ACCOUNT, "get").mockImplementation(
      (id) =>
        ({
          jmap: (
            _ctx: InternalContext,
            body: { methodCalls: [string, Record<string, unknown>, string][] }
          ) => {
            h.calls.push({ body, ctx: _ctx, id: String(id) });
            return Promise.resolve({
              createdIds: {},
              methodResponses: body.methodCalls.map(([name, , tag]) => [
                name,
                { text: "x".repeat(RESPONSE_BUDGET) },
                tag,
              ]),
              sessionState: "account-state",
            });
          },
        }) as unknown as ReturnType<Env["ACCOUNT"]["get"]>
    );
    const response = await h.request("/jmap/api", {
      body: JSON.stringify({
        methodCalls: [
          ["Email/get", { accountId: "a", ids: [] }, "big"],
          ["Email/get", { accountId: "b", ids: [] }, "late"],
          ["Core/echo", {}, "echo"],
        ],
        using: [CORE, MAIL],
      }),
      method: "POST",
    });
    const { methodResponses } = (await response.json()) as {
      methodResponses: [string, Record<string, unknown>, string][];
    };
    expect(
      methodResponses.map(([name, args, id]) => [name, args.type, id])
    ).toEqual([
      ["Email/get", undefined, "big"],
      ["error", "requestTooLarge", "late"],
      ["error", "requestTooLarge", "echo"],
    ]);
    expect(h.calls.map((call) => call.id)).toEqual(["a"]);
  });

  test("counts non-ASCII fan-out at the edge in UTF-8 bytes", async () => {
    const h = harness();
    const methodCalls: [string, Record<string, unknown>, string][] = [
      ["Email/get", { accountId: "b", ids: [] }, "other"],
      ["Core/echo", { text: "漢".repeat(2048) }, "0"],
    ];
    for (let i = 1; i < 14; i += 1) {
      const ref = { name: "Core/echo", path: "", resultOf: String(i - 1) };
      methodCalls.push(["Core/echo", { "#a": ref, "#b": ref }, String(i)]);
    }
    // A call on a second Account keeps the request at the edge.
    methodCalls.push(["Email/get", { accountId: "a", ids: [] }, "routed"]);
    const response = await h.request("/jmap/api", {
      body: JSON.stringify({ methodCalls, using: [CORE, MAIL] }),
      method: "POST",
    });
    const bytes = new Uint8Array(await response.arrayBuffer());
    expect(bytes.length).toBeLessThanOrEqual(RESPONSE_BUDGET);
    const { methodResponses } = JSON.parse(new TextDecoder().decode(bytes)) as {
      methodResponses: [string, Record<string, unknown>, string][];
    };
    expect(
      methodResponses.map(([name, args]) =>
        name === "error" ? args.type : name
      )
    ).toEqual([
      "Email/get",
      ...Array.from({ length: 11 }, () => "Core/echo"),
      "requestTooLarge",
      ...Array.from({ length: 2 }, () => "invalidResultReference"),
      "Email/get",
    ]);
  });

  test("replaces an edge echo that would pass the budget", async () => {
    const h = harness();
    // The Account's response leaves 498 bytes of the budget: its tuple adds 31 bytes of JSON, and
    // the brackets of methodResponses and the comma after the tuple add 2 more.
    const text = "x".repeat(RESPONSE_BUDGET - 531);
    vi.spyOn(h.env.ACCOUNT, "get").mockImplementation(
      () =>
        ({
          jmap: () =>
            Promise.resolve({
              createdIds: {},
              methodResponses: [["Email/get", { text }, "big"]],
              sessionState: "account-state",
            }),
        }) as unknown as ReturnType<Env["ACCOUNT"]["get"]>
    );
    const response = await h.request("/jmap/api", {
      body: JSON.stringify({
        methodCalls: [
          ["Email/get", { accountId: "a", ids: [] }, "big"],
          ["Core/echo", { pad: "y".repeat(400) }, "fits"],
          ["Core/echo", { pad: "y".repeat(1000) }, "echo"],
          ["Email/get", { accountId: "b", ids: [] }, "late"],
        ],
        using: [CORE, MAIL],
      }),
      method: "POST",
    });
    const { methodResponses } = (await response.json()) as {
      methodResponses: [string, Record<string, unknown>, string][];
    };
    expect(
      methodResponses.map(([name, args, id]) => [name, args.type, id])
    ).toEqual([
      ["Email/get", undefined, "big"],
      ["Core/echo", undefined, "fits"],
      ["error", "requestTooLarge", "echo"],
      ["error", "requestTooLarge", "late"],
    ]);
  });

  test("keeps edge-generated errors in same-Account result history", async () => {
    const h = harness();
    await h.request("/jmap/api", {
      body: JSON.stringify({
        methodCalls: [
          ["Email/get", { "#ids": {}, accountId: "a", ids: [] }, "bad"],
          ["Email/get", { accountId: "b", ids: [] }, "other"],
          [
            "Email/get",
            {
              "#ids": { name: "error", path: "/type", resultOf: "bad" },
              accountId: "a",
            },
            "ref",
          ],
        ],
        using: [CORE, MAIL],
      }),
      method: "POST",
    });
    expect(h.calls[1]?.body).toMatchObject({
      methodCalls: [
        ["Email/get", { accountId: "a", ids: "invalidArguments" }, "ref"],
      ],
    });
  });
  test("carries creation IDs between Accounts and returns the request-wide map", async () => {
    const h = harness({ ...caller, roles: { a: "admin", b: "member" } });
    const received: unknown[] = [];
    vi.spyOn(h.env.ACCOUNT, "get").mockImplementation(
      (id) =>
        ({
          jmap: (_ctx: InternalContext, body: unknown) => {
            received.push(body);
            return Promise.resolve({
              createdIds: { [String(id)]: `created-${String(id)}` },
              methodResponses: [],
            });
          },
        }) as unknown as DurableObjectStub
    );
    const response = await h.request("/jmap/api", {
      body: JSON.stringify({
        createdIds: { previous: "existing" },
        methodCalls: [
          ["Email/set", { accountId: "a", create: {} }, "a"],
          [
            "Email/copy",
            { accountId: "b", create: {}, fromAccountId: "a" },
            "b",
          ],
        ],
        using: [CORE, MAIL],
      }),
      method: "POST",
    });
    expect(received[1]).toMatchObject({
      createdIds: { a: "created-a", previous: "existing" },
    });
    expect(await response.json()).toMatchObject({
      createdIds: { a: "created-a", b: "created-b", previous: "existing" },
    });
  });
  test("makes plain-method results available to each Account", async () => {
    const h = harness();
    const response = await h.request("/jmap/api", {
      body: JSON.stringify({
        methodCalls: [
          ["Core/echo", { ids: ["email"] }, "echo"],
          [
            "Email/get",
            {
              "#ids": { name: "Core/echo", path: "/ids", resultOf: "echo" },
              accountId: "a",
            },
            "a",
          ],
          ["Email/get", { accountId: "b" }, "b"],
        ],
        using: [CORE, MAIL],
      }),
      method: "POST",
    });
    expect(response.status).toBe(200);
    expect(h.calls[0]?.body).toMatchObject({
      methodCalls: [["Email/get", { accountId: "a", ids: ["email"] }, "a"]],
    });
  });
  test("uses invalidArguments for conflicting arguments and unknownMethod before Account validation", async () => {
    const h = harness();
    const response = await h.request("/jmap/api", {
      body: JSON.stringify({
        methodCalls: [
          ["Core/echo", { ids: ["email"] }, "echo"],
          [
            "Email/get",
            {
              "#ids": { name: "Core/echo", path: "/ids", resultOf: "echo" },
              accountId: "a",
              ids: [],
            },
            "a",
          ],
          ["Unknown/method", {}, "unknown"],
        ],
        using: [CORE, MAIL],
      }),
      method: "POST",
    });
    const result = (await response.json()) as { methodResponses: unknown[] };
    expect(result.methodResponses.slice(1)).toEqual([
      ["error", { type: "invalidArguments" }, "a"],
      ["error", { type: "unknownMethod" }, "unknown"],
    ]);
    expect(h.calls).toHaveLength(0);
  });
});

describe("Cloudflare Access login", () => {
  test("validates the assertion before linking the external identity", async () => {
    const h = harness();
    const { privateKey, publicKey } = await generateKeyPair("RS256");
    const jwk = await exportJWK(publicKey);
    const issuer = "https://team.cloudflareaccess.com";
    h.rpc.serverSettings.mockResolvedValue({
      accessAudience: "client",
      accessCertsUrl: `${issuer}/cdn-cgi/access/certs`,
    });
    vi.stubGlobal(
      "fetch",
      vi.fn(() =>
        Promise.resolve(
          Response.json({ keys: [{ ...jwk, alg: "RS256", kid: "key" }] })
        )
      )
    );
    const assertion = await new SignJWT({ email: "owner@example.com" })
      .setProtectedHeader({ alg: "RS256", kid: "key" })
      .setIssuer(issuer)
      .setAudience("client")
      .setExpirationTime("5m")
      .sign(privateKey);
    const response = await h.request("/auth/login", {
      headers: { "Cf-Access-Jwt-Assertion": assertion },
      method: "POST",
    });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ token: "session", userId: "user" });
    expect(h.rpc.loginExternal).toHaveBeenCalledWith(
      expect.objectContaining({ marker: "private-marker" }),
      "owner@example.com"
    );
  });
  test("rejects an assertion issued for another Access application", async () => {
    const h = harness();
    const { privateKey, publicKey } = await generateKeyPair("RS256");
    const jwk = await exportJWK(publicKey);
    const issuer = "https://other.cloudflareaccess.com";
    h.rpc.serverSettings.mockResolvedValue({
      accessAudience: "client",
      accessCertsUrl: `${issuer}/cdn-cgi/access/certs`,
    });
    vi.stubGlobal(
      "fetch",
      vi.fn(() =>
        Promise.resolve(
          Response.json({ keys: [{ ...jwk, alg: "RS256", kid: "key" }] })
        )
      )
    );
    const assertion = await new SignJWT({ email: "owner@example.com" })
      .setProtectedHeader({ alg: "RS256", kid: "key" })
      .setIssuer(issuer)
      .setAudience("wrong")
      .setExpirationTime("5m")
      .sign(privateKey);
    const response = await h.request("/auth/login", {
      headers: { "Cf-Access-Jwt-Assertion": assertion },
      method: "POST",
    });
    expect(response.status).toBe(401);
    expect(h.rpc.loginExternal).not.toHaveBeenCalled();
  });
});
