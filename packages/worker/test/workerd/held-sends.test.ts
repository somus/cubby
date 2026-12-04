/// <reference types="@cloudflare/vitest-plugin/types" />
/* oxlint-disable no-await-in-loop -- the flow is one ordered conversation with the Worker */
// A revoked Grant cancels the held sends its User made (ADR 0022): the Directory's revokeGrant
// asks the Account, which cancels that User's alone, and nothing when the Grant exists again.
import { parseDelivery } from "@cubby/mime";
import { durableObjectDb } from "@cubby/sql/durable-object";
import { AccountStore } from "@cubby/store";
import {
  createExecutionContext,
  env,
  runInDurableObject,
  waitOnExecutionContext,
} from "cloudflare:test";
import { expect, test, vi } from "vitest";

import type { Account } from "../../src/account/account-do";
import { internalContext } from "../../src/contracts";
import type { OutboxHandlers } from "../../src/directory/outbox";
import type { Env } from "../../src/env";
import worker from "../../src/index";

const bindings = env as unknown as Env;
bindings.INTERNAL_MARKER = "held-sends-marker";
bindings.BOOTSTRAP_TOKEN = "held-sends-bootstrap";

const ORIGIN = "https://localhost:8787";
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

const accountStub = (accountId: string) =>
  bindings.ACCOUNT.get(
    bindings.ACCOUNT.idFromName(accountId)
  ) as DurableObjectStub<Account>;

/** A draft held for a day, made by `createdBy` (null for the owner); its Submission id. */
const holdDraft = (accountId: string, createdBy: string | null, n: number) =>
  runInDurableObject(accountStub(accountId), (_object, state) => {
    const store = new AccountStore(durableObjectDb(state.storage));
    const raw = new TextEncoder().encode(
      `From: owner@example.test\r\nTo: to@example.net\r\nSubject: held ${n}\r\n\r\nhello`
    );
    const delivered = store
      .deliver(
        parseDelivery(
          raw,
          { from: "owner@example.test", to: "owner@example.test" },
          `held-${n}`,
          new Date().toISOString()
        ),
        { keywords: ["$draft"], mailboxIds: [store.mailboxIdByRole("drafts")] }
      )
      .unwrap();
    const identityId =
      store.listIdentities()[0]?.id ??
      store.createIdentity({ email: "owner@example.test" }).unwrap();
    return store
      .createSubmission({
        createdBy,
        emailId: delivered.emailId,
        envelope: { mailFrom: { email: "owner@example.test" } },
        holdUntil: Date.now() + 86_400_000,
        identityId,
        mimeHash: `held-mime-${n}`,
        mimeSize: raw.byteLength,
        origin: "jmap",
        recipients: ["to@example.net"],
        threadId: delivered.threadId,
        undoWindowSeconds: 0,
      })
      .unwrap().id;
  });

const statuses = (accountId: string) =>
  runInDurableObject(accountStub(accountId), (_object, state) =>
    Object.fromEntries(
      state.storage.sql
        .exec<{ id: number; undoStatus: string }>(
          "SELECT id, undoStatus FROM submissions"
        )
        .toArray()
        .map((row) => [String(row.id), row.undoStatus])
    )
  );

test("a revoked Grant cancels that User's held sends, and none while the Grant exists again", async () => {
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
  // Placed by a first use, so the Directory reaches its object.
  await fetchWorker("/.well-known/jmap", { headers: owner });

  const guestId = (
    (await admin(owner, "POST", "users", {
      address: "guest@example.test",
    })) as { user: { id: string } }
  ).user.id;
  const grant = (await admin(owner, "POST", "grants", {
    accountId,
    role: "member",
    userId: guestId,
  })) as { id?: string };
  const guests = [
    await holdDraft(accountId, guestId, 1),
    await holdDraft(accountId, guestId, 2),
  ];
  const owners = await holdDraft(accountId, null, 3);

  // A revoke row retried while the Grant exists again cancels nothing.
  await runInDurableObject(
    bindings.DIRECTORY.get(bindings.DIRECTORY.idFromName("directory")),
    async (object) => {
      const handlers = (
        object as unknown as {
          outboxHandlers: (
            ctx: ReturnType<typeof internalContext>
          ) => OutboxHandlers;
        }
      ).outboxHandlers(
        internalContext(bindings.INTERNAL_MARKER, "held-sends-test", null)
      );
      await handlers.revokeGrant(accountId, guestId, Date.now() + 60_000);
    }
  );
  expect(Object.values(await statuses(accountId))).toEqual([
    "pending",
    "pending",
    "pending",
  ]);

  await admin(
    owner,
    "DELETE",
    `grants/${grant.id ?? `${guestId}:${accountId}`}`
  );
  let now = await statuses(accountId);
  for (
    let attempt = 0;
    attempt < 200 && now[guests[0] ?? ""] === "pending";
    attempt += 1
  ) {
    await scheduler.wait(20);
    now = await statuses(accountId);
  }
  expect(now).toEqual({
    [guests[0] ?? ""]: "canceled",
    [guests[1] ?? ""]: "canceled",
    [owners]: "pending",
  });
  // Their send jobs are gone; the owner's stays.
  const jobs = await runInDurableObject(
    accountStub(accountId),
    (_object, state) =>
      state.storage.sql
        .exec<{ payloadJson: string }>(
          "SELECT payloadJson FROM jobs WHERE kind = 'send'"
        )
        .toArray()
  );
  expect(jobs).toEqual([
    { payloadJson: JSON.stringify({ submissionId: owners }) },
  ]);
});
