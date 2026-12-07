/* oxlint-disable no-await-in-loop, unicorn/no-await-expression-member -- requests in these tests are ordered, with concise assertions */
import {
  DirectoryStore,
  hashSecret,
  migrate,
  newAppPassword,
  newSessionToken,
} from "@cubby/directory";
import { openNodeDb } from "@cubby/sql/node";
import { afterEach, describe, expect, test, vi } from "vitest";

import { handleAdmin } from "../../src/admin/service";
import type { InternalContext, VerifiedCaller } from "../../src/contracts";
import type { Env } from "../../src/env";
import { app } from "../../src/http/app";

const ORIGIN = "https://mail.example.test";
const databases: ReturnType<typeof openNodeDb>[] = [];

afterEach(() => {
  for (const db of databases.splice(0)) {
    db.close();
  }
});

/** The real HTTP app over a real DirectoryStore: an Operator and two ordinary Users, Alice and Bob. */
const fixture = () => {
  const db = openNodeDb();
  databases.push(db);
  migrate(db);
  const store = new DirectoryStore(db);
  const domain = store.addDomain("example.test", "zone").unwrap();
  db.run("UPDATE domains SET status = 'ready' WHERE id = ?", domain.id);
  const operator = store
    .createUser({ address: "operator@example.test", isOperator: true })
    .unwrap();
  const alice = store.createUser({ address: "alice@example.test" }).unwrap();
  const bob = store.createUser({ address: "bob@example.test" }).unwrap();
  const verifyCredential = async (
    _ctx: InternalContext,
    secret: string
  ): Promise<VerifiedCaller | null> => {
    const verified = store.verifyCredential(await hashSecret(secret));
    if (verified.isErr()) {
      return null;
    }
    const { kind, roles, user } = verified.value;
    return {
      accounts: {},
      displayName: user.displayName,
      isOperator: user.isOperator,
      kind,
      personalAddresses: store
        .listAddresses({ accountId: user.personalAccountId })
        .map((row) => row.address),
      primaryAddress: user.primaryAddress,
      principalId: user.personalAccountId,
      roles,
      sessionState: "state",
      userId: user.id,
    };
  };
  const env = {
    ACCOUNT: {
      get: () => ({ jmap: () => Promise.resolve({ methodResponses: [] }) }),
      idFromName: (name: string) => name,
    },
    AUTH_LIMIT: { limit: () => Promise.resolve({ success: true }) },
    BOOTSTRAP_TOKEN: "bootstrap",
    DIRECTORY: {
      get: () => ({
        admin: (
          ctx: InternalContext,
          request: Parameters<typeof handleAdmin>[3]
        ) => handleAdmin(store, env, ctx, request, db),
        verifyCredential,
      }),
      idFromName: (name: string) => name,
    },
    ENVIRONMENT: "dev",
    INTERNAL_MARKER: "test-marker",
  } as unknown as Env;
  const executionContext = {
    passThroughOnException: vi.fn(),
    waitUntil: vi.fn(),
  } as unknown as ExecutionContext;
  /** Sends a request as the CLI does: a string body is typed JSON, and there is no Origin. */
  const request = (
    path: string,
    authorization: string,
    init: {
      body?: string | Blob;
      headers?: Record<string, string>;
      method?: string;
    } = {}
  ) =>
    app.fetch(
      new Request(`${ORIGIN}${path}`, {
        ...(init.body === undefined ? {} : { body: init.body }),
        headers: {
          authorization,
          ...(typeof init.body === "string" && {
            "content-type": "application/json",
          }),
          ...init.headers,
        },
        method: init.method ?? "GET",
      }),
      env,
      executionContext
    );
  const appPassword = async (userId: string, label = "client") => {
    const issued = await newAppPassword();
    const row = store.createAppPassword(userId, label, issued.hash).unwrap();
    return { id: row.id, secret: issued.secret };
  };
  const sessionToken = async (userId: string) => {
    const issued = await newSessionToken();
    store.createSessionToken(userId, issued.hash).unwrap();
    return issued.secret;
  };
  return {
    alice,
    appPassword,
    bob,
    operator,
    request,
    sessionToken,
    store,
  };
};

const bearer = (secret: string) => `Bearer ${secret}`;
const basic = (address: string, secret: string) =>
  `Basic ${btoa(`${address}:${secret}`)}`;

describe("the account API's self resources", () => {
  test("an app password reaches neither self alias through /admin, by Basic or Bearer", async () => {
    const h = fixture();
    const original = await h.appPassword(h.alice.user.id);
    for (const authorization of [
      bearer(original.secret),
      basic(h.alice.user.primaryAddress, original.secret),
    ]) {
      const minted = await h.request(
        "/admin/self-app-passwords",
        authorization,
        {
          body: JSON.stringify({ label: "replacement" }),
          method: "POST",
        }
      );
      expect(minted.status).toBe(404);
      for (const path of [
        "/admin/self-app-passwords",
        `/admin/self-app-passwords/${original.id}`,
        "/admin/self-external-identity",
      ]) {
        expect((await h.request(path, authorization)).status).toBe(404);
      }
      const revoked = await h.request(
        `/admin/self-app-passwords/${original.id}`,
        authorization,
        { method: "DELETE" }
      );
      expect(revoked.status).toBe(404);
      // The session-only route refuses the app password too.
      const account = await h.request("/account/app-passwords", authorization, {
        body: JSON.stringify({ label: "replacement" }),
        method: "POST",
      });
      expect(account.status).toBe(403);
    }
    // Nothing was minted, so revoking the stolen password leaves no replacement behind.
    expect(h.store.listAppPasswords(h.alice.user.id)).toHaveLength(1);
    h.store.revokeAppPassword(original.id).unwrap();
    expect(h.store.listAppPasswords(h.alice.user.id)).toHaveLength(0);
    expect(
      h.store.verifyCredential(await hashSecret(original.secret)).isErr()
    ).toBe(true);
  });

  test("no encoded, cased or padded spelling of a self alias mints anything", async () => {
    const h = fixture();
    const alice = bearer((await h.appPassword(h.alice.user.id)).secret);
    const operator = bearer((await h.appPassword(h.operator.user.id)).secret);
    const paths = [
      "/admin/%73elf-app-passwords",
      "/admin/self%2Dapp-passwords",
      "/admin/Self-app-passwords",
      "/admin/SELF-APP-PASSWORDS",
      "/admin//self-app-passwords",
      "/admin/self-app-passwords/",
      "/%61dmin/self-app-passwords",
      "/admin/self-external-identity/",
    ];
    for (const authorization of [alice, operator]) {
      for (const path of paths) {
        const response = await h.request(path, authorization, {
          body: JSON.stringify({ label: "replacement" }),
          method: "POST",
        });
        expect([403, 404], path).toContain(response.status);
      }
    }
    expect(h.store.listAppPasswords(h.alice.user.id)).toHaveLength(1);
    expect(h.store.listAppPasswords(h.operator.user.id)).toHaveLength(1);
  });

  test("an Operator's app password reaches no self alias either", async () => {
    const h = fixture();
    const operator = await h.appPassword(h.operator.user.id);
    const minted = await h.request(
      "/admin/self-app-passwords",
      bearer(operator.secret),
      { body: JSON.stringify({ label: "replacement" }), method: "POST" }
    );
    expect(minted.status).toBe(404);
    expect(h.store.listAppPasswords(h.operator.user.id)).toHaveLength(1);
  });

  test("a session token lists, creates and revokes its own app passwords through /account", async () => {
    const h = fixture();
    const token = bearer(await h.sessionToken(h.alice.user.id));
    const created = await h.request("/account/app-passwords", token, {
      body: JSON.stringify({ label: "phone" }),
      method: "POST",
    });
    expect(created.status).toBe(201);
    const { id, secret } = (await created.json()) as {
      id: string;
      secret: string;
    };
    expect(typeof secret).toBe("string");
    const listed = (await (
      await h.request("/account/app-passwords", token)
    ).json()) as { id: string }[];
    expect(listed.map((row) => row.id)).toEqual([id]);
    const identity = await h.request("/account/external-identity", token);
    expect(await identity.json()).toEqual({
      externalIdentity: "alice@example.test",
    });
    const revoked = await h.request(`/account/app-passwords/${id}`, token, {
      method: "DELETE",
    });
    expect(revoked.status).toBeLessThan(300);
    expect(h.store.listAppPasswords(h.alice.user.id)).toHaveLength(0);
  });

  test("an Operator still mints, lists and revokes any User's app passwords", async () => {
    const h = fixture();
    const operator = bearer((await h.appPassword(h.operator.user.id)).secret);
    const created = await h.request("/admin/app-passwords", operator, {
      body: JSON.stringify({ label: "agent", userId: h.bob.user.id }),
      method: "POST",
    });
    expect(created.status).toBe(201);
    const { id } = (await created.json()) as { id: string };
    const listed = (await (
      await h.request(`/admin/app-passwords?userId=${h.bob.user.id}`, operator)
    ).json()) as { id: string }[];
    expect(listed.map((row) => row.id)).toEqual([id]);
    const revoked = await h.request(`/admin/app-passwords/${id}`, operator, {
      method: "DELETE",
    });
    expect(revoked.status).toBeLessThan(300);
    expect(h.store.listAppPasswords(h.bob.user.id)).toHaveLength(0);
  });

  test("an ordinary User cannot mint through the Operator route", async () => {
    const h = fixture();
    const alice = bearer((await h.appPassword(h.alice.user.id)).secret);
    const created = await h.request("/admin/app-passwords", alice, {
      body: JSON.stringify({ label: "agent", userId: h.alice.user.id }),
      method: "POST",
    });
    expect(created.status).toBe(403);
    expect(h.store.listAppPasswords(h.alice.user.id)).toHaveLength(1);
  });
});

describe("Address reads", () => {
  test("an Account admin reads an Address against its own Account, never a decoy accountId", async () => {
    const h = fixture();
    const alice = bearer((await h.appPassword(h.alice.user.id)).secret);
    const bobAddress = `/admin/addresses/${encodeURIComponent(h.bob.user.primaryAddress)}`;
    const missing = `/admin/addresses/${encodeURIComponent("nobody@example.test")}`;
    const answers = await Promise.all(
      [
        bobAddress,
        `${bobAddress}?accountId=${h.alice.account.id}`,
        missing,
        `${missing}?accountId=${h.alice.account.id}`,
      ].map(async (path) => {
        const response = await h.request(path, alice);
        return { body: await response.json(), status: response.status };
      })
    );
    // Another Account's Address and one that does not exist get the same answer.
    for (const answer of answers) {
      expect(answer).toEqual(answers[0]);
    }
    expect(answers[0]?.status).toBe(403);
    const own = await h.request(
      `/admin/addresses/${encodeURIComponent(h.alice.user.primaryAddress)}`,
      alice
    );
    expect(own.status).toBe(200);
    expect(await own.json()).toMatchObject({
      accountId: h.alice.account.id,
      address: h.alice.user.primaryAddress,
    });
  });

  test("an Address list stays scoped to an Account the caller administers", async () => {
    const h = fixture();
    const alice = bearer((await h.appPassword(h.alice.user.id)).secret);
    const own = await h.request(
      `/admin/addresses?accountId=${h.alice.account.id}`,
      alice
    );
    expect(
      ((await own.json()) as { address: string }[]).map((row) => row.address)
    ).toEqual([h.alice.user.primaryAddress]);
    expect(
      (await h.request(`/admin/addresses?accountId=${h.bob.account.id}`, alice))
        .status
    ).toBe(403);
    expect((await h.request("/admin/addresses", alice)).status).toBe(403);
  });

  test("an Operator reads any Address", async () => {
    const h = fixture();
    const operator = bearer((await h.appPassword(h.operator.user.id)).secret);
    const response = await h.request(
      `/admin/addresses/${encodeURIComponent(h.bob.user.primaryAddress)}`,
      operator
    );
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      accountId: h.bob.account.id,
    });
  });
});

/** A text/plain form whose field name absorbs the `=` into a dummy string, leaving valid JSON. */
const formBody = (value: Record<string, unknown>) =>
  `${JSON.stringify(value).slice(0, -1)},"dummy":"="}\r\n`;

describe("admin and account writes from browsers", () => {
  test("a form-shaped body is refused as text/plain, with no type, and from a foreign Origin", async () => {
    const h = fixture();
    const password = (await h.appPassword(h.alice.user.id)).secret;
    const authorization = basic(h.alice.user.primaryAddress, password);
    const grant = {
      accountId: h.alice.account.id,
      role: "admin",
      userId: h.bob.user.id,
    };
    const body = formBody(grant);
    expect(JSON.parse(body)).toMatchObject(grant);
    const attempts: [Record<string, string>, number][] = [
      [{ "content-type": "text/plain" }, 400],
      [{ "content-type": "application/x-www-form-urlencoded" }, 400],
      [{ "content-type": "multipart/form-data; boundary=x" }, 400],
      [{ "content-type": "application/jsonx" }, 400],
      [
        {
          "content-type": "text/plain",
          origin: "https://attacker.example",
          "sec-fetch-mode": "navigate",
          "sec-fetch-site": "cross-site",
        },
        403,
      ],
      [
        {
          "content-type": "application/json",
          origin: "https://attacker.example",
        },
        403,
      ],
      [
        { "content-type": "application/json", "sec-fetch-site": "cross-site" },
        403,
      ],
      [
        { "content-type": "application/json", "sec-fetch-site": "same-site" },
        403,
      ],
      [{ "content-type": "application/json", origin: "null" }, 403],
    ];
    for (const [headers, status] of attempts) {
      const response = await h.request("/admin/grants", authorization, {
        body,
        headers,
        method: "POST",
      });
      expect(response.status, JSON.stringify(headers)).toBe(status);
    }
    // No Content-Type at all: the Request carries the body untyped.
    const untyped = await h.request("/admin/grants", authorization, {
      body: new Blob([body]),
      method: "POST",
    });
    expect(untyped.status).toBe(400);
    expect(
      h.store
        .listGrantsForUser(h.bob.user.id)
        .some((row) => row.accountId === h.alice.account.id)
    ).toBe(false);
  });

  test("text/plain and foreign-origin answers say why", async () => {
    const h = fixture();
    const authorization = bearer((await h.appPassword(h.alice.user.id)).secret);
    const plain = await h.request("/admin/grants", authorization, {
      body: "{}",
      headers: { "content-type": "text/plain" },
      method: "POST",
    });
    expect(plain.status).toBe(400);
    // The edge's problems have the dispatch's shape: no `details` when there are none.
    expect(await plain.json()).toEqual({
      code: "notJSON",
      message: "The request content type is not application/json",
    });
    const foreign = await h.request("/admin/grants", authorization, {
      body: "{}",
      headers: { origin: "https://attacker.example" },
      method: "POST",
    });
    expect(foreign.status).toBe(403);
    expect(await foreign.json()).toEqual({
      code: "forbidden",
      message: "Cross-origin writes are refused",
    });
  });

  test("a body-less form post with no fields reaches no action", async () => {
    const h = fixture();
    const operator = basic(
      h.operator.user.primaryAddress,
      (await h.appPassword(h.operator.user.id)).secret
    );
    const hold = await h.request(
      `/admin/accounts/${h.alice.account.id}/hold`,
      operator,
      { body: "", headers: { "content-type": "text/plain" }, method: "POST" }
    );
    expect(hold.status).toBe(400);
    expect(h.store.getAccount(h.alice.account.id).unwrap().hold).toBe(false);
  });

  test("the account API refuses the same writes", async () => {
    const h = fixture();
    const token = bearer(await h.sessionToken(h.alice.user.id));
    for (const [headers, status, code] of [
      [{ "content-type": "text/plain" }, 400, "notJSON"],
      [
        {
          "content-type": "application/json",
          origin: "https://attacker.example",
        },
        403,
        "forbidden",
      ],
    ] as const) {
      const response = await h.request("/account/app-passwords", token, {
        body: JSON.stringify({ label: "phone" }),
        headers,
        method: "POST",
      });
      expect(response.status).toBe(status);
      expect(await response.json()).toMatchObject({ code });
    }
    expect(h.store.listAppPasswords(h.alice.user.id)).toHaveLength(0);
  });

  test("PATCH and DELETE from a foreign Origin are refused too", async () => {
    const h = fixture();
    const operator = bearer((await h.appPassword(h.operator.user.id)).secret);
    const grant = h.store
      .listGrantsForAccount(h.alice.account.id)
      .find((row) => row.userId === h.alice.user.id);
    const foreign = { origin: "https://attacker.example" };
    const patched = await h.request(`/admin/grants/${grant?.id}`, operator, {
      body: JSON.stringify({ role: "reader" }),
      headers: foreign,
      method: "PATCH",
    });
    expect(patched.status).toBe(403);
    const deleted = await h.request(`/admin/users/${h.bob.user.id}`, operator, {
      headers: foreign,
      method: "DELETE",
    });
    expect(deleted.status).toBe(403);
    expect(h.store.getUser(h.bob.user.id).unwrap().disabled).toBe(false);
    expect(
      h.store
        .listGrantsForAccount(h.alice.account.id)
        .find((row) => row.userId === h.alice.user.id)?.role
    ).toBe("admin");
  });

  test("setup and dev seed refuse a foreign Origin before the token is examined", async () => {
    const h = fixture();
    for (const path of ["/admin/setup", "/admin/dev/seed"]) {
      const foreign = await h.request(path, "Bearer bootstrap", {
        body: "{}",
        headers: { origin: "https://attacker.example" },
        method: "POST",
      });
      expect(foreign.status, path).toBe(403);
      // Without an Origin the request reaches the route (setup has already run here).
      const cli = await h.request(path, "Bearer bootstrap", {
        body: "{}",
        method: "POST",
      });
      expect(cli.status, path).not.toBe(403);
    }
  });

  test("a write a person typed into the browser (Sec-Fetch-Site: none) is accepted", async () => {
    const h = fixture();
    const authorization = bearer((await h.appPassword(h.alice.user.id)).secret);
    const response = await h.request("/admin/grants", authorization, {
      body: JSON.stringify({
        accountId: h.alice.account.id,
        role: "reader",
        userId: h.bob.user.id,
      }),
      headers: { "sec-fetch-site": "none" },
      method: "POST",
    });
    expect(response.status).toBe(201);
  });

  test("CLI-style JSON without an Origin, and same-origin browser writes, are accepted", async () => {
    const h = fixture();
    const authorization = basic(
      h.alice.user.primaryAddress,
      (await h.appPassword(h.alice.user.id)).secret
    );
    const cli = await h.request("/admin/grants", authorization, {
      body: JSON.stringify({
        accountId: h.alice.account.id,
        role: "reader",
        userId: h.bob.user.id,
      }),
      headers: { "content-type": "application/json; charset=utf-8" },
      method: "POST",
    });
    expect(cli.status).toBe(201);
    const token = bearer(await h.sessionToken(h.alice.user.id));
    const sameOrigin = await h.request("/account/app-passwords", token, {
      body: JSON.stringify({ label: "phone" }),
      headers: { origin: ORIGIN, "sec-fetch-site": "same-origin" },
      method: "POST",
    });
    expect(sameOrigin.status).toBe(201);
    // A DELETE carries no body and no type, as the CLI sends it.
    const { id } = (await sameOrigin.json()) as { id: string };
    const revoked = await h.request(`/account/app-passwords/${id}`, token, {
      method: "DELETE",
    });
    expect(revoked.status).toBeLessThan(300);
    // Reads stay open to a foreign Origin: a browser cannot read the answer without CORS.
    const read = await h.request(
      `/admin/addresses?accountId=${h.alice.account.id}`,
      authorization,
      { headers: { origin: "https://attacker.example" } }
    );
    expect(read.status).toBe(200);
  });
});
