import { DirectoryStore, newAppPassword } from "@cubby/directory";
import type { Permission } from "@cubby/model";
import { durableObjectDb } from "@cubby/sql/durable-object";
/// <reference types="@cloudflare/vitest-plugin/types" />
// Grant/get, /changes and /set (`urn:cubby:ext:grants`, ADR 0069) through the real Worker and
// Directory: every member reads an Account's Grants, only its admin changes them, through the admin
// API's Grant routes, and a sharee or a restricted app password without `manage` is refused.
import {
  createExecutionContext,
  env,
  runInDurableObject,
  waitOnExecutionContext,
} from "cloudflare:test";
import { describe, expect, test } from "vitest";

import type { Directory } from "../../src/directory/directory-do";
import type { Env } from "../../src/env";
import worker from "../../src/index";

const bindings = env as unknown as Env;
bindings.INTERNAL_MARKER = "grants-marker";

const CORE = "urn:ietf:params:jmap:core";
const GRANTS = "urn:cubby:ext:grants";
const USING = [CORE, GRANTS];

type Invocation = [string, Record<string, unknown>, string];

interface Login {
  accountId: string;
  auth: string;
  userId: string;
}

/** Runs `seed` on the live Directory's store. */
const inDirectory = <T>(
  seed: (store: DirectoryStore, sql: SqlStorage) => T | Promise<T>
): Promise<T> =>
  runInDurableObject(
    bindings.DIRECTORY.get(bindings.DIRECTORY.idFromName("directory")),
    (object: Directory, state) => {
      (object as unknown as { env: Env }).env.INTERNAL_MARKER =
        bindings.INTERNAL_MARKER;
      return seed(
        new DirectoryStore(durableObjectDb(state.storage)),
        state.storage.sql
      );
    }
  );

let domainMade = false;

/** An app password of `userId`'s, restricted to `allow` when given. */
const password = (userId: string, allow?: Permission[]): Promise<string> =>
  inDirectory(async (store) => {
    const made = await newAppPassword();
    store
      .createAppPassword(userId, "test", made.hash, {
        accountIds: null,
        allow: allow ?? null,
        readOnly: false,
      })
      .unwrap();
    return `Bearer ${made.secret}`;
  });

/** A User on example.com with an app password, their Account placed. */
const user = (address: string, displayName: string): Promise<Login> =>
  inDirectory(async (store) => {
    if (!domainMade) {
      domainMade = true;
      const { id } = store.addDomain("example.com", "zone-grants").unwrap();
      for (const status of ["routing", "routed"] as const) {
        store.recordDomainStep(id, { name: status, status }).unwrap();
      }
    }
    const created = store.createUser({ address, displayName }).unwrap();
    store
      .recordPlacement(created.account.id, {
        at: 1,
        colo: "MRS",
        continent: "EU",
        via: "jmap",
      })
      .unwrap();
    const made = await newAppPassword();
    store.createAppPassword(created.user.id, "test", made.hash).unwrap();
    return {
      accountId: created.account.id,
      auth: `Bearer ${made.secret}`,
      userId: created.user.id,
    };
  });

const fetchWorker = async (path: string, init: RequestInit = {}) => {
  const execution = createExecutionContext();
  const response = await worker.fetch(
    new Request(`https://mail.example.com${path}`, init),
    bindings,
    execution
  );
  await waitOnExecutionContext(execution);
  expect(response.status).toBe(200);
  return response;
};

const jmap = async (
  auth: string,
  methodCalls: Invocation[],
  using = USING
): Promise<Invocation[]> => {
  const response = await fetchWorker("/jmap/api", {
    body: JSON.stringify({ methodCalls, using }),
    headers: { authorization: auth, "content-type": "application/json" },
    method: "POST",
  });
  return ((await response.json()) as { methodResponses: Invocation[] })
    .methodResponses;
};

/** The one response of a one-call request. */
const call = async (
  auth: string,
  name: string,
  args: Record<string, unknown>,
  using = USING
): Promise<[string, Record<string, unknown>]> => {
  const [[answer, result] = ["", {}]] = await jmap(
    auth,
    [[name, args, "0"]],
    using
  );
  return [answer, result];
};

const accountCapabilities = async (auth: string, accountId: string) => {
  const response = await fetchWorker("/.well-known/jmap", {
    headers: { authorization: auth },
  });
  const opened = (await response.json()) as {
    accounts: Record<string, { accountCapabilities: Record<string, unknown> }>;
  };
  return Object.keys(opened.accounts[accountId]?.accountCapabilities ?? {});
};

/** The actions of the Grant writes `userId` made, from the audit log. */
const grantAudit = (userId: string) =>
  inDirectory((_store, sql) =>
    sql
      .exec<{ action: string }>(
        "SELECT action FROM audit WHERE resourceType = 'grants' AND actorUserId = ? ORDER BY id",
        userId
      )
      .toArray()
      .map((row) => row.action)
  );

describe("Grants over JMAP", () => {
  test("members read a Shared Account's Grants; only its admin changes them, audited as /admin/grants", async () => {
    const ada = await user("ada@example.com", "Ada");
    const bob = await user("bob@example.com", "Bob");
    const cid = await user("cid@example.com", "");
    const team = await inDirectory((store) => {
      const account = store.createSharedAccount({ name: "team" }).unwrap();
      store.grant(ada.userId, account.id, "admin").unwrap();
      store.grant(bob.userId, account.id, "reader").unwrap();
      return account.id;
    });

    expect(await accountCapabilities(bob.auth, team)).toContain(GRANTS);
    const [, read] = await call(bob.auth, "Grant/get", { accountId: team });
    expect(read.list).toEqual([
      {
        email: "ada@example.com",
        id: expect.any(String),
        isOwner: false,
        name: "Ada",
        principalId: ada.accountId,
        role: "admin",
      },
      {
        email: "bob@example.com",
        id: expect.any(String),
        isOwner: false,
        name: "Bob",
        principalId: bob.accountId,
        role: "reader",
      },
    ]);
    const bobGrant = String((read.list as { id: string }[])[1]?.id);

    // A member who is not an admin is refused every change.
    const [, refused] = await call(bob.auth, "Grant/set", {
      accountId: team,
      create: { c: { principalId: cid.accountId, role: "member" } },
      destroy: [bobGrant],
    });
    expect(refused.notCreated).toEqual({
      c: expect.objectContaining({ type: "forbidden" }),
    });
    expect(refused.notDestroyed).toEqual({
      [bobGrant]: expect.objectContaining({ type: "forbidden" }),
    });
    expect(refused.newState).toBe(read.state);

    // The admin creates, changes the Role of, and destroys a Grant.
    const [, created] = await call(ada.auth, "Grant/set", {
      accountId: team,
      create: {
        again: { principalId: bob.accountId, role: "member" },
        c: { principalId: cid.accountId, role: "member" },
        nobody: { principalId: "nobody", role: "member" },
        wrong: { principalId: cid.accountId, role: "owner" },
      },
      ifInState: read.state,
    });
    const cidGrant = String(
      (created.created as Record<string, { id: string }>).c?.id
    );
    expect(created.created).toEqual({
      c: {
        email: "cid@example.com",
        id: cidGrant,
        isOwner: false,
        name: "cid@example.com",
      },
    });
    expect(created.notCreated).toEqual({
      again: expect.objectContaining({
        existingId: bobGrant,
        type: "alreadyExists",
      }),
      nobody: expect.objectContaining({
        properties: ["principalId"],
        type: "invalidProperties",
      }),
      wrong: expect.objectContaining({
        properties: ["role"],
        type: "invalidProperties",
      }),
    });
    expect(created.oldState).toBe(read.state);
    expect(created.newState).not.toBe(read.state);
    expect(await accountCapabilities(cid.auth, team)).toContain(GRANTS);

    // Grants keep no history: only the current state's changes are known.
    expect(
      await call(bob.auth, "Grant/changes", {
        accountId: team,
        sinceState: read.state,
      })
    ).toEqual(["error", { type: "cannotCalculateChanges" }]);
    expect(
      await call(bob.auth, "Grant/changes", {
        accountId: team,
        sinceState: created.newState,
      })
    ).toEqual([
      "Grant/changes",
      expect.objectContaining({ created: [], newState: created.newState }),
    ]);
    expect(
      await call(ada.auth, "Grant/set", {
        accountId: team,
        ifInState: read.state,
        update: { [cidGrant]: { role: "admin" } },
      })
    ).toEqual(["error", { type: "stateMismatch" }]);

    const [, changed] = await call(ada.auth, "Grant/set", {
      accountId: team,
      update: {
        [cidGrant]: { role: "admin" },
        [bobGrant]: { principalId: cid.accountId },
        unknown: { role: "reader" },
      },
    });
    expect(changed.updated).toEqual({ [cidGrant]: null });
    expect(changed.notUpdated).toEqual({
      [bobGrant]: expect.objectContaining({ type: "invalidProperties" }),
      unknown: { type: "notFound" },
    });
    const [, destroyed] = await call(ada.auth, "Grant/set", {
      accountId: team,
      destroy: [cidGrant],
    });
    expect(destroyed.destroyed).toEqual([cidGrant]);
    const remaining = await call(bob.auth, "Grant/get", { accountId: team });
    expect(remaining[1].list).toHaveLength(2);

    expect(await grantAudit(ada.userId)).toEqual(["post", "patch", "delete"]);
  });

  test("a Personal Account lists its owner's implicit Grant, which no one changes", async () => {
    const eve = await user("eve@example.com", "Eve");
    const [, read] = await call(eve.auth, "Grant/get", {
      accountId: eve.accountId,
      properties: ["isOwner", "role", "principalId"],
    });
    expect(read.list).toEqual([
      {
        id: "owner",
        isOwner: true,
        principalId: eve.accountId,
        role: "admin",
      },
    ]);
    const [, refused] = await call(eve.auth, "Grant/set", {
      accountId: eve.accountId,
      destroy: ["owner"],
      update: { owner: { role: "reader" } },
    });
    expect(refused.notDestroyed).toEqual({
      owner: expect.objectContaining({ type: "forbidden" }),
    });
    expect(refused.notUpdated).toEqual({
      owner: expect.objectContaining({ type: "forbidden" }),
    });
    // Without the capability in `using`, the methods are unknown.
    expect(
      await call(eve.auth, "Grant/get", { accountId: eve.accountId }, [CORE])
    ).toEqual(["error", { type: "unknownMethod" }]);
  });

  test("a sharee sees no Grants; a restricted app password needs manage to change them", async () => {
    const fay = await user("fay@example.com", "Fay");
    const gus = await user("gus@example.com", "Gus");
    await inDirectory((store) => {
      store
        .setShareEdge(fay.accountId, gus.accountId, {
          kinds: ["Mailbox"],
          subscribed: true,
        })
        .unwrap();
    });
    expect(await accountCapabilities(gus.auth, fay.accountId)).not.toContain(
      GRANTS
    );
    expect(
      await call(gus.auth, "Grant/get", { accountId: fay.accountId })
    ).toEqual(["error", { type: "accountNotSupportedByMethod" }]);
    expect(
      await call(gus.auth, "Grant/get", { accountId: "elsewhere" })
    ).toEqual(["error", { type: "accountNotFound" }]);

    const organiser = await password(fay.userId, ["read", "mail:organise"]);
    const organiserRead = await call(organiser, "Grant/get", {
      accountId: fay.accountId,
    });
    expect(organiserRead[0]).toBe("Grant/get");
    expect(
      await call(organiser, "Grant/set", {
        accountId: fay.accountId,
        create: { c: { principalId: gus.accountId, role: "reader" } },
      })
    ).toEqual([
      "error",
      { description: "this app password lacks manage", type: "forbidden" },
    ]);
    const manager = await password(fay.userId, ["read", "manage"]);
    const [, made] = await call(manager, "Grant/set", {
      accountId: fay.accountId,
      create: { c: { principalId: gus.accountId, role: "reader" } },
    });
    expect(Object.keys(made.created ?? {})).toEqual(["c"]);
  });
});
