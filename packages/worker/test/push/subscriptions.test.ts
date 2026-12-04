/* oxlint-disable unicorn/no-await-expression-member -- direct Result unwrapping keeps protocol assertions concise. */
import { describe, expect, test, vi } from "vitest";

import { PushSubscriptions } from "../../src/push/subscriptions";
import type {
  Subscription,
  SubscriptionStore,
} from "../../src/push/subscriptions";

const NOW = Date.UTC(2026, 0, 2, 3, 4, 5);
const DAY = 24 * 60 * 60 * 1000;
/** A caller of Account A1, with a Request that does not name the emailpush capability. */
const SCOPE = { accounts: new Set(["A1"]), emailPush: false };

const fixture = (rows: Subscription[] = [], limit = 16) => {
  const data = new Map(rows.map((row) => [row.id, row]));
  const store: SubscriptionStore = {
    delete: (id) => {
      data.delete(id);
    },
    get: (id) => data.get(id),
    list: () => [...data.values()],
    put: (row) => data.set(row.id, row),
  };
  const hooks = {
    changed: vi.fn(() => Promise.resolve()),
    verify: vi.fn((_subscription: Subscription) => Promise.resolve()),
  };
  return {
    data,
    hooks,
    service: new PushSubscriptions(store, hooks, limit),
  };
};

const row = (overrides: Partial<Subscription> = {}): Subscription => ({
  createdAt: NOW - DAY,
  credentialId: "credential-a",
  deviceClientId: "device-a",
  emailPush: null,
  expires: NOW + DAY,
  id: "Pone",
  keys: { auth: "private-auth", p256dh: "private-key" },
  types: ["Email"],
  url: "https://push.example.com/private-token",
  verificationCode: "verify-secret",
  verified: true,
  ...overrides,
});

const createArgs = (overrides: Record<string, unknown> = {}) => ({
  create: {
    clientCreationId: {
      deviceClientId: "device-a",
      url: "https://push.example.com/messages",
      ...overrides,
    },
  },
});

const base64url = (bytes: Uint8Array): string => {
  let binary = "";
  for (const byte of bytes) {
    binary += String.fromCodePoint(byte);
  }
  return btoa(binary)
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replaceAll("=", "");
};

const webPushKeys = async () => {
  const pair = (await crypto.subtle.generateKey(
    { name: "ECDH", namedCurve: "P-256" },
    true,
    ["deriveBits"]
  )) as CryptoKeyPair;
  return {
    auth: base64url(crypto.getRandomValues(new Uint8Array(16))),
    p256dh: base64url(
      new Uint8Array(
        (await crypto.subtle.exportKey("raw", pair.publicKey)) as ArrayBuffer
      )
    ),
  };
};

describe("PushSubscriptions", () => {
  test("scopes get to the creating credential and keeps private fields hidden", async () => {
    const own = row();
    const other = row({ credentialId: "credential-b", id: "Pother" });
    const { service } = fixture([own, other]);

    const result = await service.execute(
      "PushSubscription/get",
      { ids: [own.id, other.id] },
      "credential-a",
      NOW,
      SCOPE
    );

    expect(result.unwrap()).toEqual({
      list: [
        {
          deviceClientId: "device-a",
          expires: "2026-01-03T03:04:05Z",
          id: "Pone",
          types: ["Email"],
          verificationCode: "verify-secret",
        },
      ],
      notFound: ["Pother"],
    });
    expect(JSON.stringify(result.unwrap())).not.toContain("private-");
  });

  test("rejects requests for URL or keys and unknown get properties", async () => {
    const { service } = fixture([row()]);

    const privateResult = await service.execute(
      "PushSubscription/get",
      { properties: ["url"] },
      "credential-a",
      NOW,
      SCOPE
    );
    const unknownResult = await service.execute(
      "PushSubscription/get",
      { properties: ["madeUp"] },
      "credential-a",
      NOW,
      SCOPE
    );

    expect(privateResult.isErr() && privateResult.error.type).toBe("forbidden");
    expect(unknownResult.isErr() && unknownResult.error.type).toBe(
      "invalidArguments"
    );
  });

  test("creates unverified subscriptions, caps lifetime, and verifies exactly once", async () => {
    const { data, hooks, service } = fixture();

    const created = (
      await service.execute(
        "PushSubscription/set",
        createArgs({ expires: "2030-01-01T00:00:00Z", types: null }),
        "credential-a",
        NOW,
        SCOPE
      )
    ).unwrap();
    const createdResult = (
      created.created as Record<string, Record<string, unknown>>
    ).clientCreationId;
    const id = createdResult?.id as string;
    const saved = data.get(id);

    expect(saved).toMatchObject({
      credentialId: "credential-a",
      expires: NOW + 7 * DAY,
      types: null,
      verified: false,
    });
    expect(createdResult).toMatchObject({
      expires: "2026-01-09T03:04:05Z",
      id,
      keys: null,
    });
    expect(hooks.verify).toHaveBeenCalledOnce();
    expect(hooks.verify).toHaveBeenCalledWith(saved);

    const beforeVerification = (
      await service.execute(
        "PushSubscription/get",
        { ids: [id], properties: ["verificationCode"] },
        "credential-a",
        NOW,
        SCOPE
      )
    ).unwrap();
    expect(beforeVerification.list).toEqual([{ id, verificationCode: null }]);

    const updated = (
      await service.execute(
        "PushSubscription/set",
        { update: { [id]: { verificationCode: saved?.verificationCode } } },
        "credential-a",
        NOW,
        SCOPE
      )
    ).unwrap();
    expect(updated.notUpdated).toBeNull();
    expect((updated.updated as Record<string, unknown>)[id]).toBeNull();
    expect(data.get(id)?.verified).toBe(true);
    expect(hooks.verify).toHaveBeenCalledOnce();
  });

  test("rejects an incorrect verification code without changing the row", async () => {
    const unverified = row({ createdAt: NOW - 1000, verified: false });
    const { data, hooks, service } = fixture([unverified]);

    const result = (
      await service.execute(
        "PushSubscription/set",
        { update: { Pone: { verificationCode: "wrong" } } },
        "credential-a",
        NOW,
        SCOPE
      )
    ).unwrap();

    expect(result.notUpdated).toEqual({
      Pone: {
        properties: ["verificationCode"],
        type: "invalidProperties",
      },
    });
    expect(data.get("Pone")?.verified).toBe(false);
    expect(hooks.verify).not.toHaveBeenCalled();
    expect(hooks.changed).not.toHaveBeenCalled();
  });

  test("prunes expired and 24-hour-old unverified subscriptions", async () => {
    const { data, hooks, service } = fixture([
      row({ expires: NOW, id: "Pexpired" }),
      row({ createdAt: NOW - DAY, id: "Punverified", verified: false }),
      row({ createdAt: NOW - DAY + 1, id: "Plive", verified: false }),
    ]);

    const result = await service.execute(
      "PushSubscription/get",
      {},
      "credential-a",
      NOW,
      SCOPE
    );

    expect(
      (result.unwrap().list as Record<string, unknown>[]).map((item) => item.id)
    ).toEqual(["Plive"]);
    expect([...data.keys()]).toEqual(["Plive"]);
    expect(hooks.changed).toHaveBeenCalledOnce();
  });

  test("enforces the hub-wide limit across credentials", async () => {
    const { hooks, service } = fixture(
      [row({ credentialId: "credential-b" })],
      1
    );

    const result = (
      await service.execute(
        "PushSubscription/set",
        createArgs(),
        "credential-a",
        NOW,
        SCOPE
      )
    ).unwrap();

    expect(result.notCreated).toEqual({
      clientCreationId: { type: "overQuota" },
    });
    expect(hooks.verify).not.toHaveBeenCalled();
  });

  test("rechecks capacity after asynchronous key validation", async () => {
    const keys = await webPushKeys();
    const { data, hooks, service } = fixture([], 1);

    const [first, second] = await Promise.all([
      service.execute(
        "PushSubscription/set",
        createArgs({ keys, url: "https://push-one.example.com" }),
        "credential-a",
        NOW,
        SCOPE
      ),
      service.execute(
        "PushSubscription/set",
        createArgs({ keys, url: "https://push-two.example.com" }),
        "credential-b",
        NOW,
        SCOPE
      ),
    ]);

    const outcomes = [first.unwrap(), second.unwrap()];
    expect(data.size).toBe(1);
    expect(hooks.verify).toHaveBeenCalledOnce();
    expect(
      outcomes.filter(
        (outcome) =>
          (outcome.notCreated as Record<string, { type: string }> | null)
            ?.clientCreationId?.type === "overQuota"
      )
    ).toHaveLength(1);
  });

  test("validates endpoints and Web Push key material", async () => {
    const { service } = fixture();

    const result = (
      await service.execute(
        "PushSubscription/set",
        {
          create: {
            credentials: {
              deviceClientId: "device",
              url: "https://user:password@push.example.com",
            },
            keys: {
              deviceClientId: "device",
              keys: { auth: "not-base64url!", p256dh: "short" },
              url: "https://push.example.com",
            },
            local: {
              deviceClientId: "device",
              url: "https://127.0.0.1/push",
            },
          },
        },
        "credential-a",
        NOW,
        SCOPE
      )
    ).unwrap();

    expect(result.notCreated).toEqual({
      credentials: { properties: ["url"], type: "invalidProperties" },
      keys: { properties: ["keys"], type: "invalidProperties" },
      local: { properties: ["url"], type: "invalidProperties" },
    });
  });

  test("reports willDestroy and strict notFound errors", async () => {
    const { data, service } = fixture([
      row(),
      row({ credentialId: "credential-b", id: "PotherCredential" }),
    ]);

    const result = (
      await service.execute(
        "PushSubscription/set",
        {
          destroy: ["Pone", "Pmissing"],
          update: {
            Pone: { types: null },
            PotherCredential: { types: null },
          },
        },
        "credential-a",
        NOW,
        SCOPE
      )
    ).unwrap();

    expect(result.notUpdated).toEqual({
      Pone: { type: "willDestroy" },
      PotherCredential: { type: "notFound" },
    });
    expect(result.destroyed).toEqual(["Pone"]);
    expect(result.notDestroyed).toEqual({ Pmissing: { type: "notFound" } });
    expect([...data.keys()]).toEqual(["PotherCredential"]);
  });

  test("resolves creation references within the same set call", async () => {
    const { data, service } = fixture();

    const result = (
      await service.execute(
        "PushSubscription/set",
        {
          ...createArgs(),
          destroy: ["#clientCreationId"],
          update: { "#clientCreationId": { types: ["Mailbox"] } },
        },
        "credential-a",
        NOW,
        SCOPE
      )
    ).unwrap();
    const id = (result.created as Record<string, { id: string }>)
      .clientCreationId?.id;

    expect(result.notUpdated).toEqual({
      "#clientCreationId": { type: "willDestroy" },
    });
    expect(result.destroyed).toEqual([id]);
    expect(data.size).toBe(0);
  });

  test("rejects immutable updates and non-UTC expiry values", async () => {
    const { service } = fixture([row()]);

    const result = (
      await service.execute(
        "PushSubscription/set",
        {
          update: {
            Pone: {
              expires: "2026-01-04T03:04:05+00:00",
              url: "https://replacement.example.com",
            },
          },
        },
        "credential-a",
        NOW,
        SCOPE
      )
    ).unwrap();

    expect(result.notUpdated).toEqual({
      Pone: {
        properties: ["url", "expires"],
        type: "invalidProperties",
      },
    });
  });

  test("rejects patching an element inside the types array", async () => {
    const { data, service } = fixture([row()]);

    const result = (
      await service.execute(
        "PushSubscription/set",
        { update: { Pone: { "types/0": "Mailbox" } } },
        "credential-a",
        NOW,
        SCOPE
      )
    ).unwrap();

    expect(result.notUpdated).toEqual({
      Pone: { type: "invalidPatch" },
    });
    expect(data.get("Pone")?.types).toEqual(["Email"]);
  });

  test("keeps a stored row when the verification platform call throws", async () => {
    const { data, hooks, service } = fixture();
    hooks.verify.mockRejectedValueOnce(new Error("push service unavailable"));

    await expect(
      service.execute(
        "PushSubscription/set",
        createArgs(),
        "credential-a",
        NOW,
        SCOPE
      )
    ).rejects.toThrow("push service unavailable");

    expect(data.size).toBe(1);
    expect([...data.values()][0]?.verified).toBe(false);
    expect(hooks.changed).toHaveBeenCalledOnce();
  });
});

describe("PushSubscription emailPush (draft-ietf-jmap-emailpush-03 §4)", () => {
  const EMAIL_PUSH = { accounts: new Set(["A1"]), emailPush: true };
  /** What Bulwark 1.17.1 sends for an Inbox-only subscription (`createPushSubscription`). */
  const bulwark = {
    A1: {
      filter: {
        conditions: [{ notKeyword: "$junk" }, { inMailbox: "1" }],
        operator: "AND",
      },
      properties: ["id", "threadId"],
      urgency: "high",
    },
  };
  const create = async (
    emailPush: unknown,
    scope = EMAIL_PUSH,
    extra: Record<string, unknown> = {}
  ) => {
    const { data, service } = fixture();
    const result = (
      await service.execute(
        "PushSubscription/set",
        createArgs({ emailPush, types: ["EmailDelivery"], ...extra }),
        "credential-a",
        NOW,
        scope
      )
    ).unwrap() as {
      created?: Record<string, Record<string, unknown>>;
      notCreated?: Record<string, Record<string, unknown>>;
    };
    return { data, result, service };
  };

  test("stores Bulwark's config, returns it from get, and echoes only defaults filled in", async () => {
    const { data, result, service } = await create(bulwark);

    expect(result.created?.clientCreationId).not.toHaveProperty("emailPush");
    const [stored] = [...data.values()];
    expect(stored?.emailPush).toEqual(bulwark);
    const got = (
      await service.execute(
        "PushSubscription/get",
        { properties: ["id", "emailPush"] },
        "credential-a",
        NOW,
        EMAIL_PUSH
      )
    ).unwrap() as { list: Record<string, unknown>[] };
    expect(got.list).toEqual([{ emailPush: bulwark, id: stored?.id }]);

    const defaults = await create({ A1: { properties: ["receivedAt"] } });
    expect(defaults.result.created?.clientCreationId?.emailPush).toEqual({
      A1: { filter: null, properties: ["receivedAt"], urgency: "normal" },
    });
  });

  test("refuses a malformed config as invalidProperties and another User's Account as forbidden", async () => {
    const refused = await Promise.all(
      [
        { A1: { filter: { madeUp: true }, properties: ["id"] } },
        { A1: { filter: { text: "in ".repeat(65) }, properties: ["id"] } },
        { A1: { properties: ["madeUp"] } },
        { A1: { properties: ["id", "id"] } },
        { A1: { properties: ["id"], urgency: "urgent" } },
        { A1: { filter: null } },
        { A1: { extra: 1, properties: ["id"] } },
        ["A1"],
      ].map(async (invalid) => (await create(invalid)).result.notCreated)
    );
    for (const notCreated of refused) {
      expect(notCreated?.clientCreationId).toEqual({
        properties: ["emailPush"],
        type: "invalidProperties",
      });
    }
    const { data, result } = await create({ B2: { properties: ["id"] } });
    expect(result.notCreated?.clientCreationId?.type).toBe("forbidden");
    expect(data.size).toBe(0);
  });

  test("without keys a subscription asks only which Email arrived, never its content", async () => {
    const content = { A1: { properties: ["id", "subject"] } };
    const keyless = await create(content);
    expect(keyless.result.notCreated?.clientCreationId).toEqual({
      properties: ["emailPush"],
      type: "invalidProperties",
    });
    const keyed = await create(
      { A1: { properties: ["from", "subject", "preview", "id"] } },
      EMAIL_PUSH,
      { keys: await webPushKeys() }
    );
    expect(keyed.result.created?.clientCreationId?.id).toEqual(
      expect.any(String)
    );

    // `keys` cannot change, so an update is checked against the row's.
    const { service } = fixture([row(), row({ id: "Pbare", keys: null })]);
    const update = (id: string, patch: Record<string, unknown>) =>
      service.execute(
        "PushSubscription/set",
        { update: { [id]: patch } },
        "credential-a",
        NOW,
        EMAIL_PUSH
      );
    expect(
      (await update("Pbare", { emailPush: content })).unwrap().notUpdated
    ).toEqual({
      Pbare: { properties: ["emailPush"], type: "invalidProperties" },
    });
    expect(
      (await update("Pone", { emailPush: content })).unwrap().updated
    ).toEqual({
      Pone: {
        emailPush: { A1: { ...content.A1, filter: null, urgency: "normal" } },
      },
    });
    expect((await update("Pbare", { keys: null })).unwrap().notUpdated).toEqual(
      { Pbare: { properties: ["keys"], type: "invalidProperties" } }
    );
  });

  test("is no property unless the Request names the capability", async () => {
    const { result } = await create(bulwark, SCOPE);
    expect(result.notCreated?.clientCreationId).toEqual({
      properties: ["emailPush"],
      type: "invalidProperties",
    });
    const { service } = fixture([row({ emailPush: bulwark })]);
    const listed = (
      await service.execute(
        "PushSubscription/get",
        {},
        "credential-a",
        NOW,
        SCOPE
      )
    ).unwrap() as { list: Record<string, unknown>[] };
    expect(listed.list[0]).not.toHaveProperty("emailPush");
    const named = await service.execute(
      "PushSubscription/get",
      { properties: ["emailPush"] },
      "credential-a",
      NOW,
      SCOPE
    );
    expect(named.isErr() && named.error.type).toBe("invalidArguments");
  });

  test("an update replaces emailPush or clears it with null", async () => {
    const { data, service } = fixture([row()]);
    const update = (emailPush: unknown) =>
      service.execute(
        "PushSubscription/set",
        { update: { Pone: { emailPush } } },
        "credential-a",
        NOW,
        EMAIL_PUSH
      );

    expect((await update(bulwark)).unwrap().updated).toEqual({ Pone: null });
    expect(data.get("Pone")?.emailPush).toEqual(bulwark);
    expect(
      (await update({ B2: { properties: ["id"] } })).unwrap().notUpdated
    ).toEqual({
      Pone: {
        description: "emailPush names an Account the caller cannot reach",
        type: "forbidden",
      },
    });
    expect((await update(null)).unwrap().updated).toEqual({ Pone: null });
    expect(data.get("Pone")?.emailPush).toBeNull();
  });
});
