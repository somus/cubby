/// <reference types="@cloudflare/vitest-plugin/types" />
/* oxlint-disable no-await-in-loop -- the flow is one ordered conversation with the Worker */
// Per-User isSubscribed through the real Worker (ADR 0015,
// docs/adr/0015-per-user-mailbox-state-and-buffered-limits.md): the Worker tells the Account which
// caller owns it, a Grant holder keeps their own subscriptions, and removing the Grant forgets
// them.
import {
  createExecutionContext,
  env,
  runInDurableObject,
  waitOnExecutionContext,
} from "cloudflare:test";
import { describe, expect, test, vi } from "vitest";

import type { Account } from "../../src/account/account-do";
import { internalContext } from "../../src/contracts";
import type { AccountRpc, InternalContext } from "../../src/contracts";
import type { OutboxHandlers } from "../../src/directory/outbox";
import type { Env } from "../../src/env";
import worker from "../../src/index";

const bindings = env as unknown as Env;
bindings.INTERNAL_MARKER = "subscriptions-marker";
bindings.BOOTSTRAP_TOKEN = "subscriptions-bootstrap";

const ORIGIN = "https://localhost:8787";
const USING = ["urn:ietf:params:jmap:core", "urn:ietf:params:jmap:mail"];

type Invocation = [string, Record<string, unknown>, string];
type Auth = Record<string, string>;

const fetchWorker = async (
  path: string,
  init: RequestInit = {}
): Promise<Response> => {
  const execution = createExecutionContext();
  const response = await worker.fetch(
    new Request(`${ORIGIN}${path}`, init),
    bindings,
    execution
  );
  await waitOnExecutionContext(execution);
  return response;
};

const admin = async (
  auth: Auth,
  method: string,
  path: string,
  body?: unknown
): Promise<Record<string, unknown>> => {
  const response = await fetchWorker(`/admin/${path}`, {
    headers: { ...auth, "content-type": "application/json" },
    method,
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const value = (await response.json()) as Record<string, unknown>;
  expect(response.ok, JSON.stringify(value)).toBe(true);
  return value;
};

const jmap = async (
  auth: Auth,
  methodCalls: Invocation[]
): Promise<Invocation[]> => {
  const response = await fetchWorker("/jmap/api", {
    body: JSON.stringify({ methodCalls, using: USING }),
    headers: { ...auth, "content-type": "application/json" },
    method: "POST",
  });
  expect(response.status).toBe(200);
  const body = (await response.json()) as { methodResponses: Invocation[] };
  return body.methodResponses;
};

/** The arguments of the only response, which must be `name`. */
const only = async (
  auth: Auth,
  name: string,
  args: Record<string, unknown>
): Promise<Record<string, unknown>> => {
  const [response] = await jmap(auth, [[name, args, "c"]]);
  expect(response?.[0]).toBe(name);
  return response?.[1] ?? {};
};

/** Mailbox role to isSubscribed, as `auth` sees the Account. */
const subscriptions = async (
  auth: Auth,
  accountId: string
): Promise<Record<string, boolean>> => {
  const args = await only(auth, "Mailbox/get", {
    accountId,
    properties: ["role", "isSubscribed"],
  });
  return Object.fromEntries(
    (args.list as { role: string; isSubscribed: boolean }[]).map((m) => [
      m.role,
      m.isSubscribed,
    ])
  );
};

const account = (accountId: string) =>
  bindings.ACCOUNT.get(
    bindings.ACCOUNT.idFromName(accountId)
  ) as unknown as AccountRpc;

const internal = (userId: string | null): InternalContext =>
  internalContext(bindings.INTERNAL_MARKER, "subscriptions-test", userId);

const accountSql = (accountId: string, sql: string, ...params: SqlValue[]) =>
  runInDurableObject(
    bindings.ACCOUNT.get(
      bindings.ACCOUNT.idFromName(accountId)
    ) as DurableObjectStub<Account>,
    (_object, state) => {
      state.storage.sql.exec(sql, ...params);
    }
  );

const rows = (accountId: string) =>
  runInDurableObject(
    bindings.ACCOUNT.get(
      bindings.ACCOUNT.idFromName(accountId)
    ) as DurableObjectStub<Account>,
    (_object, state) =>
      state.storage.sql
        .exec("SELECT userId, isSubscribed FROM mailbox_subscriptions")
        .toArray()
  );

/** The rows, once at most `count` remain or after about four seconds. */
const waitForRows = async (accountId: string, count: number) => {
  let left = await rows(accountId);
  for (let attempt = 0; attempt < 200 && left.length > count; attempt += 1) {
    await scheduler.wait(20);
    left = await rows(accountId);
  }
  return left;
};

type SqlValue = string | number | null;

describe("per-User subscriptions through the Worker", () => {
  test("the owner and a reader Grant holder keep their own isSubscribed, and a removed Grant forgets the reader's", async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const seeded = await fetchWorker("/admin/dev/seed", {
      body: JSON.stringify({
        setup: {
          accessAudience: "local-dev",
          accessCertsUrl:
            "https://example.cloudflareaccess.com/cdn-cgi/access/certs",
          address: "owner@example.test",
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
    const { appPassword, operator } = (await seeded.json()) as {
      appPassword: string;
      operator: { account: { id: string } };
    };
    const accountId = operator.account.id;
    const owner = { authorization: `Bearer ${appPassword}` };

    const created = (await admin(owner, "POST", "users", {
      address: "guest@example.test",
    })) as { user: { id: string } };
    const guestId = created.user.id;
    const grant = (await admin(owner, "POST", "grants", {
      accountId,
      role: "reader",
      userId: guestId,
    })) as { id?: string };
    const password = (await admin(owner, "POST", "app-passwords", {
      label: "test",
      userId: guestId,
    })) as { secret: string };
    const guest = { authorization: `Bearer ${password.secret}` };

    expect(Object.values(await subscriptions(owner, accountId))).not.toContain(
      false
    );
    // A Grant holder is subscribed by default too.
    expect(Object.values(await subscriptions(guest, accountId))).not.toContain(
      false
    );

    const found = await only(guest, "Mailbox/query", {
      accountId,
      filter: { role: "inbox" },
    });
    const [inbox = ""] = found.ids as string[];
    const junkFound = await only(guest, "Mailbox/query", {
      accountId,
      filter: { role: "junk" },
    });
    const [junk = ""] = junkFound.ids as string[];
    const set = await only(guest, "Mailbox/set", {
      accountId,
      update: { [inbox]: { isSubscribed: false } },
    });
    expect(set.updated).toEqual({ [inbox]: null });
    await only(owner, "Mailbox/set", {
      accountId,
      update: { [junk]: { isSubscribed: false } },
    });
    expect(await subscriptions(guest, accountId)).toMatchObject({
      inbox: false,
      junk: true,
    });
    expect(await subscriptions(owner, accountId)).toMatchObject({
      inbox: true,
      junk: false,
    });
    expect(await rows(accountId)).toEqual([
      { isSubscribed: 0, userId: guestId },
    ]);

    await admin(
      owner,
      "DELETE",
      `grants/${grant.id ?? `${guestId}:${accountId}`}`
    );
    expect(await waitForRows(accountId, 0)).toEqual([]);
    expect(await subscriptions(owner, accountId)).toMatchObject({
      junk: false,
    });

    // A write the revoked reader made through a cached credential, after the revoke's forget ran.
    await accountSql(
      accountId,
      "INSERT INTO mailbox_subscriptions (userId, mailboxId, isSubscribed, updatedAt) VALUES (?, ?, 0, ?)",
      guestId,
      Number(inbox),
      Date.now()
    );
    await scheduler.wait(2);
    // A new Grant starts from the defaults: its forget removes what was written before it.
    await admin(owner, "POST", "grants", {
      accountId,
      role: "reader",
      userId: guestId,
    });
    expect(await waitForRows(accountId, 0)).toEqual([]);

    // Under the new Grant the reader unsubscribes again; then an older revoke row and the Grant's own
    // forget are retried late. Neither deletes the new row.
    const subscribe = await account(accountId).jmap(
      { ...internal(guestId), role: "reader" },
      {
        methodCalls: [
          [
            "Mailbox/set",
            { accountId, update: { [inbox]: { isSubscribed: false } } },
            "s",
          ],
        ],
        using: USING,
      }
    );
    expect(subscribe).toMatchObject({
      methodResponses: [["Mailbox/set", { updated: { [inbox]: null } }, "s"]],
    });
    await runInDurableObject(
      bindings.DIRECTORY.get(bindings.DIRECTORY.idFromName("directory")),
      async (object) => {
        const handlers = (
          object as unknown as {
            outboxHandlers: (ctx: InternalContext) => OutboxHandlers;
          }
        ).outboxHandlers(internal(null));
        // Even with a time after the row, a revoke whose Grant exists again forgets nothing.
        await handlers.revokeGrant(accountId, guestId, Date.now() + 60_000);
        await handlers.newGrant(accountId, guestId, Date.now() - 60_000);
      }
    );
    expect(await rows(accountId)).toEqual([
      { isSubscribed: 0, userId: guestId },
    ]);
  });
});
