/// <reference types="@cloudflare/vitest-plugin/types" />
/* oxlint-disable no-await-in-loop, unicorn/no-await-expression-member -- the flow is one ordered conversation with the Worker */
// Account placement through the real Worker (ADR 0013, docs/adr/0013-durable-object-placement.md):
// nothing the Directory does creates an Account's Durable Object, and the first use from the edge
// records where it came from, once.
import {
  createExecutionContext,
  env,
  listDurableObjectIds,
  runInDurableObject,
  waitOnExecutionContext,
} from "cloudflare:test";
import { describe, expect, test } from "vitest";

import { internalContext } from "../../src/contracts";
import type { AccountRpc } from "../../src/contracts";
import type { Env } from "../../src/env";
import worker from "../../src/index";
import { runDirectoryAlarm } from "./alarms";

const bindings = env as unknown as Env;
bindings.INTERNAL_MARKER = "placement-marker";
bindings.BOOTSTRAP_TOKEN = "placement-bootstrap";
// An Import start seals its password with it.
bindings.BACKUP_KEY = btoa(String.fromCodePoint(...new Uint8Array(32).fill(7)));

const ORIGIN = "https://localhost:8787";
const USING = ["urn:ietf:params:jmap:core", "urn:ietf:params:jmap:mail"];

const fetchWorker = async (
  path: string,
  init: RequestInit & { cf?: Record<string, string> } = {}
): Promise<Response> => {
  const execution = createExecutionContext();
  const response = await worker.fetch(
    new Request(`${ORIGIN}${path}`, init) as Parameters<typeof worker.fetch>[0],
    bindings,
    execution
  );
  await waitOnExecutionContext(execution);
  return response;
};

/** Whether the Account's Durable Object exists: one created and written by any call. */
const objectExists = async (accountId: string): Promise<boolean> => {
  const wanted = bindings.ACCOUNT.idFromName(accountId);
  return (await listDurableObjectIds(bindings.ACCOUNT)).some((id) =>
    id.equals(wanted)
  );
};

interface Placement {
  at: number;
  colo: string | null;
  continent: string | null;
  via: string;
}

const directoryStub = () =>
  bindings.DIRECTORY.get(bindings.DIRECTORY.idFromName("directory"));

let operator = "";

const admin = async (
  method: string,
  path: string,
  body?: unknown
): Promise<{ status: number; body: Record<string, unknown> }> => {
  const response = await fetchWorker(path, {
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    headers: {
      authorization: `Bearer ${operator}`,
      "content-type": "application/json",
    },
    method,
  });
  return {
    body: (await response.json()) as Record<string, unknown>,
    status: response.status,
  };
};

const placementOf = async (accountId: string): Promise<Placement | null> => {
  const { body } = await admin("GET", `/admin/accounts/${accountId}`);
  return body.placement as Placement | null;
};

/** A User with an app password; the User's Personal Account is never used by this. */
const newUser = async (local: string) => {
  const created = await admin("POST", "/admin/users", {
    address: `${local}@example.test`,
  });
  expect(created.status).toBe(201);
  const { account, user } = created.body as {
    account: { id: string };
    user: { id: string };
  };
  const password = await admin("POST", "/admin/app-passwords", {
    label: "placement",
    userId: user.id,
  });
  expect(password.status).toBe(201);
  return {
    accountId: account.id,
    auth: `Bearer ${(password.body as { secret: string }).secret}`,
  };
};

const mailboxGet = (auth: string, accountId: string, colo: string) =>
  fetchWorker("/jmap/api", {
    body: JSON.stringify({
      methodCalls: [["Mailbox/get", { accountId, ids: null }, "m"]],
      using: USING,
    }),
    cf: { colo, continent: "EU" },
    headers: { authorization: auth, "content-type": "application/json" },
    method: "POST",
  });

/** Creates one User under a fixed Idempotency-Key, so a second call is a replay. */
const createAda = () =>
  fetchWorker("/admin/users", {
    body: JSON.stringify({
      address: "ada@example.test",
      displayName: "Ada Lovelace",
    }),
    headers: {
      authorization: `Bearer ${operator}`,
      "content-type": "application/json",
      "idempotency-key": "create-ada",
    },
    method: "POST",
  });

/** The Identities of an Account as a User with a Grant there sees them, a JMAP use of it. */
const identitiesOf = async (auth: string, accountId: string) => {
  const response = await fetchWorker("/jmap/api", {
    body: JSON.stringify({
      methodCalls: [["Identity/get", { accountId }, "i"]],
      using: [...USING, "urn:ietf:params:jmap:submission"],
    }),
    cf: { colo: "CDG", continent: "EU" },
    headers: { authorization: auth, "content-type": "application/json" },
    method: "POST",
  });
  const { methodResponses } = (await response.json()) as {
    methodResponses: [string, { list: { email: string; name: string }[] }][];
  };
  return methodResponses[0]?.[1].list.map(({ email, name }) => ({
    email,
    name,
  }));
};

/** A Shared Account and a new User with a member Grant on it. */
const sharedWithMember = async (name: string, local: string) => {
  const shared = await admin("POST", "/admin/accounts", { name });
  expect(shared.status).toBe(201);
  const accountId = (shared.body as { id: string }).id;
  const member = await newUser(local);
  const users = (await admin("GET", "/admin/users")).body as unknown as {
    id: string;
    personalAccountId: string;
  }[];
  const grant = await admin("POST", "/admin/grants", {
    accountId,
    role: "member",
    userId: users.find((row) => row.personalAccountId === member.accountId)?.id,
  });
  expect(grant.status).toBe(201);
  return { accountId, member };
};

describe("Account placement", () => {
  test("setup, admin creation and Directory jobs create no Account object", async () => {
    const seeded = await fetchWorker("/admin/dev/seed", {
      body: JSON.stringify({
        setup: {
          accessAudience: "local-dev",
          accessCertsUrl:
            "https://example.cloudflareaccess.com/cdn-cgi/access/certs",
          address: "operator@example.test",
          canonicalHost: "localhost:8787",
          domain: "example.test",
        },
      }),
      headers: {
        authorization: `Bearer ${bindings.BOOTSTRAP_TOKEN}`,
        "content-type": "application/json",
      },
      method: "POST",
    });
    expect(seeded.status).toBe(200);
    const body = (await seeded.json()) as {
      appPassword: string;
      operator: { account: { id: string } };
    };
    operator = body.appPassword;
    const user = await newUser("lazy");
    const shared = await admin("POST", "/admin/accounts", { name: "team" });
    expect(shared.status).toBe(201);
    const sharedId = (shared.body as { id: string }).id;
    const grant = await admin("POST", "/admin/grants", {
      accountId: sharedId,
      role: "member",
      userId: (
        (await admin("GET", "/admin/users")).body as unknown as {
          id: string;
          personalAccountId: string;
        }[]
      ).find((row) => row.personalAccountId === user.accountId)?.id,
    });
    expect(grant.status).toBe(201);
    // A settings change (pushes), a new deployment version (the post-deploy sweep) and an erasure.
    const settings = await admin("PATCH", "/admin/settings", {
      "deployment.version": "placement-test",
      "outbound.newAccountBudgetPerDay": 50,
    });
    expect(settings.status).toBe(200);
    const erased = await newUser("erased");
    const users = (await admin("GET", "/admin/users")).body as unknown as {
      id: string;
      personalAccountId: string;
    }[];
    const erasedUser = users.find(
      (row) => row.personalAccountId === erased.accountId
    );
    expect(
      (
        await admin("DELETE", `/admin/users/${erasedUser?.id}`, {
          eraseAfterMs: 0,
        })
      ).status
    ).toBeLessThan(300);
    // Every Directory job: the outbox's settings pushes and Grant effects, the sweep, erasure.
    for (let run = 0; run < 3; run += 1) {
      await runDirectoryAlarm(directoryStub());
    }
    // The erased User's row is gone, and no object was made to empty.
    expect(
      (await admin("GET", `/admin/accounts/${erased.accountId}`)).status
    ).toBe(404);
    expect(await objectExists(erased.accountId)).toBe(false);
    const ids = [body.operator.account.id, user.accountId, sharedId];
    for (const id of ids) {
      expect(await objectExists(id)).toBe(false);
      expect(await placementOf(id)).toBeNull();
    }
    // The admin API answers an unused Account's reads without creating it.
    const imports = await admin(
      "POST",
      `/admin/accounts/${user.accountId}/import/status`,
      {}
    );
    expect(imports).toEqual({ body: { imports: [] }, status: 200 });
    expect(await objectExists(user.accountId)).toBe(false);
  });

  test("a Session places the caller's Accounts and records it once", async () => {
    const user = await newUser("session");
    const session = await fetchWorker("/.well-known/jmap", {
      cf: { colo: "MRS", continent: "AS" },
      headers: { authorization: user.auth },
    });
    expect(session.status).toBe(200);
    expect(await objectExists(user.accountId)).toBe(true);
    const placed = await placementOf(user.accountId);
    expect(placed).toMatchObject({
      colo: "MRS",
      continent: "AS",
      via: "login",
    });
    // Later uses, from anywhere, keep the first record.
    expect((await mailboxGet(user.auth, user.accountId, "SIN")).status).toBe(
      200
    );
    expect(await placementOf(user.accountId)).toEqual(placed);
  });

  test("a JMAP request is a first use, and the Account starts with its settings", async () => {
    const user = await newUser("jmap");
    const response = await mailboxGet(user.auth, user.accountId, "CDG");
    expect(response.status).toBe(200);
    const { methodResponses } = (await response.json()) as {
      methodResponses: [string, { list: { role: string | null }[] }][];
    };
    expect(methodResponses[0]?.[1].list.map((box) => box.role)).toContain(
      "inbox"
    );
    expect(await placementOf(user.accountId)).toMatchObject({
      colo: "CDG",
      continent: "EU",
      via: "jmap",
    });
    // The settings came with the first use: the Account knows its Address.
    const settings = await runInDurableObject(
      bindings.ACCOUNT.get(bindings.ACCOUNT.idFromName(user.accountId)),
      (_object, state) =>
        state.storage.sql
          .exec<{ value: string }>(
            "SELECT value FROM meta WHERE key = 'settings_json'"
          )
          .one().value
    );
    expect(JSON.parse(settings)).toMatchObject({
      addresses: ["jmap@example.test"],
    });
  });

  test("a User created twice under one Idempotency-Key starts with one Identity, its own", async () => {
    const first = await createAda();
    expect(first.status).toBe(201);
    const created = (await first.json()) as {
      account: { id: string };
      user: { id: string };
    };
    expect(await (await createAda()).json()).toEqual(created);
    const password = await admin("POST", "/admin/app-passwords", {
      label: "placement",
      userId: created.user.id,
    });
    const auth = `Bearer ${(password.body as { secret: string }).secret}`;
    const identities = async (colo: string) => {
      const response = await fetchWorker("/jmap/api", {
        body: JSON.stringify({
          methodCalls: [
            ["Identity/get", { accountId: created.account.id }, "i"],
          ],
          using: [...USING, "urn:ietf:params:jmap:submission"],
        }),
        cf: { colo, continent: "EU" },
        headers: { authorization: auth, "content-type": "application/json" },
        method: "POST",
      });
      const { methodResponses } = (await response.json()) as {
        methodResponses: [string, { list: unknown[] }][];
      };
      return methodResponses[0]?.[1].list;
    };
    const expected = [
      expect.objectContaining({
        email: "ada@example.test",
        mayDelete: true,
        name: "Ada Lovelace",
      }),
    ];
    expect(await identities("CDG")).toEqual(expected);
    expect(await identities("SIN")).toEqual(expected);
  });

  test("a push connection places the Accounts before its hub needs them", async () => {
    const user = await newUser("push");
    const response = await fetchWorker("/jmap/ws", {
      cf: { colo: "AMS", continent: "EU" },
      headers: { authorization: user.auth },
    });
    // No WebSocket upgrade here: the hub refuses the request, after the placement.
    await response.body?.cancel();
    expect(await placementOf(user.accountId)).toMatchObject({
      colo: "AMS",
      via: "eventSource",
    });
  });

  test("an inbound delivery is a first use", async () => {
    const user = await newUser("mail");
    const raw = new TextEncoder().encode(
      [
        "From: Sender <sender@example.net>",
        "To: mail@example.test",
        "Subject: First",
        "Message-ID: <placement-1@example.net>",
        "",
        "Hello.",
        "",
      ].join("\r\n")
    );
    const rejects: string[] = [];
    const execution = createExecutionContext();
    await worker.email(
      {
        from: "sender@example.net",
        headers: new Headers(),
        raw: new Blob([raw]).stream(),
        rawSize: raw.byteLength,
        setReject: (reason: string) => rejects.push(reason),
        to: "mail@example.test",
      } as unknown as ForwardableEmailMessage,
      bindings,
      execution
    );
    await waitOnExecutionContext(execution);
    expect(rejects).toEqual([]);
    expect(await placementOf(user.accountId)).toMatchObject({
      colo: null,
      via: "delivery",
    });
    // The owner's later sign-in does not change where it was placed.
    await fetchWorker("/.well-known/jmap", {
      cf: { colo: "BOM", continent: "AS" },
      headers: { authorization: user.auth },
    });
    expect(await placementOf(user.accountId)).toMatchObject({
      via: "delivery",
    });
  });
  test("Grant and Address removals and the admin Share routes create no object; a copy source is placed by the copy", async () => {
    const owner = await newUser("copier");
    const other = await newUser("revoked");
    const shared = await admin("POST", "/admin/accounts", { name: "pool" });
    const sharedId = (shared.body as { id: string }).id;
    const users = (await admin("GET", "/admin/users")).body as unknown as {
      id: string;
      personalAccountId: string;
    }[];
    const userOf = (accountId: string) =>
      users.find((row) => row.personalAccountId === accountId)?.id;
    for (const accountId of [owner.accountId, other.accountId]) {
      const granted = await admin("POST", "/admin/grants", {
        accountId: sharedId,
        role: "member",
        userId: userOf(accountId),
      });
      expect(granted.status).toBe(201);
    }
    // A revoked Grant (hub drop, unregister, forgetUser) and a removed Address (its Identities).
    const grants = (await admin("GET", `/admin/grants?accountId=${sharedId}`))
      .body as unknown as { id: string; userId: string }[];
    const revoked = grants.find(
      (row) => row.userId === userOf(other.accountId)
    );
    expect(
      (
        await admin("DELETE", `/admin/grants/${revoked?.id}`, {
          accountId: sharedId,
          userId: userOf(other.accountId),
        })
      ).status
    ).toBeLessThan(300);
    expect(
      (
        await admin("POST", "/admin/addresses", {
          accountId: other.accountId,
          address: "spare@example.test",
        })
      ).status
    ).toBe(201);
    expect(
      (
        await admin(
          "DELETE",
          `/admin/addresses/${encodeURIComponent("spare@example.test")}`
        )
      ).status
    ).toBeLessThan(300);
    for (let run = 0; run < 3; run += 1) {
      await runDirectoryAlarm(directoryStub());
    }
    // The admin Share routes on an Account never used answer from the Directory.
    const list = await admin("GET", `/admin/shares?accountId=${sharedId}`);
    expect(list.status).toBe(200);
    expect(list.body.methodResponses).toMatchObject([
      ["Share/get", { list: [] }, "admin"],
    ]);
    const one = await admin("GET", `/admin/shares/S1?accountId=${sharedId}`);
    expect(one.body.methodResponses).toMatchObject([
      ["Share/get", { list: [], notFound: ["S1"] }, "admin"],
    ]);
    const gone = await admin(
      "DELETE",
      `/admin/shares/S1?accountId=${sharedId}`
    );
    expect(gone).toMatchObject({
      body: { code: "notFound", message: "No such share" },
      status: 404,
    });
    for (const id of [sharedId, other.accountId]) {
      expect(await objectExists(id)).toBe(false);
      expect(await placementOf(id)).toBeNull();
    }
    // An Email/copy from the unused Shared Account is its first use: it exists once placed.
    const inbox = await mailboxGet(owner.auth, owner.accountId, "LHR");
    const { methodResponses } = (await inbox.json()) as {
      methodResponses: [string, { list: { id: string; role: string }[] }][];
    };
    const inboxId = methodResponses[0]?.[1].list.find(
      (box) => box.role === "inbox"
    )?.id;
    const copy = await fetchWorker("/jmap/api", {
      body: JSON.stringify({
        methodCalls: [
          [
            "Email/copy",
            {
              accountId: owner.accountId,
              create: {
                c: { id: "M1", mailboxIds: { [inboxId ?? ""]: true } },
              },
              fromAccountId: sharedId,
            },
            "c",
          ],
        ],
        using: USING,
      }),
      cf: { colo: "LHR", continent: "EU" },
      headers: {
        authorization: owner.auth,
        "content-type": "application/json",
      },
      method: "POST",
    });
    expect(copy.status).toBe(200);
    const copied = (await copy.json()) as {
      methodResponses: [string, { notCreated?: Record<string, unknown> }][];
    };
    expect(copied.methodResponses[0]?.[1].notCreated).toHaveProperty("c");
    expect(await objectExists(sharedId)).toBe(true);
    expect(await placementOf(sharedId)).toMatchObject({
      colo: null,
      via: "jmap",
    });
  });
  test("an admin Import start is a first use made from the Directory, so it records no colo", async () => {
    const user = await newUser("imported");
    const response = await fetchWorker(
      `/admin/accounts/${user.accountId}/import/start`,
      {
        body: JSON.stringify({
          host: "imap.example.net",
          password: "secret",
          port: 993,
          username: "imported",
        }),
        cf: { colo: "SIN", continent: "AS" },
        headers: {
          authorization: `Bearer ${operator}`,
          "content-type": "application/json",
        },
        method: "POST",
      }
    );
    expect(response.status).toBe(201);
    expect(await placementOf(user.accountId)).toMatchObject({
      colo: null,
      continent: null,
      via: "admin",
    });
  });

  test("a Shared Account first used after its Addresses were added starts with the first as its Identity", async () => {
    const { accountId, member } = await sharedWithMember(
      "Support Desk",
      "desk-member"
    );
    for (const address of ["support@example.test", "help@example.test"]) {
      expect(
        (await admin("POST", "/admin/addresses", { accountId, address })).status
      ).toBe(201);
    }
    // The outbox drains while the Account is unused: its rows reach no object.
    await runDirectoryAlarm(directoryStub());
    expect(await objectExists(accountId)).toBe(false);
    const expected = [{ email: "support@example.test", name: "Support Desk" }];
    expect(await identitiesOf(member.auth, accountId)).toEqual(expected);
    await runDirectoryAlarm(directoryStub());
    expect(await identitiesOf(member.auth, accountId)).toEqual(expected);
  });

  test("an Address added to a used Shared Account with no Identity makes one, once", async () => {
    const { accountId, member } = await sharedWithMember(
      "Sales",
      "sales-member"
    );
    // Used before it has an Address: it starts with no Identity.
    expect(await identitiesOf(member.auth, accountId)).toEqual([]);
    expect(
      (
        await admin("POST", "/admin/addresses", {
          accountId,
          address: "sales@example.test",
        })
      ).status
    ).toBe(201);
    await runDirectoryAlarm(directoryStub());
    const expected = [{ email: "sales@example.test", name: "Sales" }];
    expect(await identitiesOf(member.auth, accountId)).toEqual(expected);
    // An outbox row retried after the Account committed it adds none.
    const account = bindings.ACCOUNT.get(
      bindings.ACCOUNT.idFromName(accountId)
    ) as unknown as AccountRpc;
    await account.startIdentity(
      internalContext(bindings.INTERNAL_MARKER, "retried-row", null),
      { email: "sales@example.test", name: "Sales" }
    );
    // Nor does a second Address.
    expect(
      (
        await admin("POST", "/admin/addresses", {
          accountId,
          address: "orders@example.test",
        })
      ).status
    ).toBe(201);
    await runDirectoryAlarm(directoryStub());
    expect(await identitiesOf(member.auth, accountId)).toEqual(expected);
  });

  test("an Address added to a used Personal Account makes no Identity", async () => {
    const user = await newUser("personal-alias");
    const owner = [{ email: "personal-alias@example.test", name: "" }];
    expect(await identitiesOf(user.auth, user.accountId)).toEqual(owner);
    expect(
      (
        await admin("POST", "/admin/addresses", {
          accountId: user.accountId,
          address: "alias@example.test",
        })
      ).status
    ).toBe(201);
    await runDirectoryAlarm(directoryStub());
    expect(await identitiesOf(user.auth, user.accountId)).toEqual(owner);
  });
});
