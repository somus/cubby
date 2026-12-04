/// <reference types="@cloudflare/vitest-plugin/types" />
// One JMAP call, one Account request (ADR 0049): what the edge keeps consistent across them.
import { parseDelivery } from "@cubby/mime";
import { durableObjectDb } from "@cubby/sql/durable-object";
import { AccountStore } from "@cubby/store";
import { env, runInDurableObject } from "cloudflare:test";
import { expect, test } from "vitest";

import type { Account } from "../../src/account/account-do";
import { internalContext } from "../../src/contracts";
import type {
  AccountRpc,
  AccountSettings,
  VerifiedCaller,
} from "../../src/contracts";
import type { Env } from "../../src/env";
import { runJmap } from "../../src/http/jmap";
import { seedMailboxAccount } from "./mailbox-query-fixture";
import { quietAccount } from "./request-overhead-fixture";

const bindings = env as unknown as Env;
const MARKER = "edge-calls-marker";
const ctx = internalContext(MARKER, "edge-calls", "user", "admin");
const USING = ["urn:ietf:params:jmap:core", "urn:ietf:params:jmap:mail"];

const settings: AccountSettings = {
  addresses: ["me@example.org"],
  burstPerMinute: 20,
  disabled: false,
  hold: false,
  junkRetentionDays: 30,
  outboundBudgetPerDay: 500,
  quotaHardBytes: 10_000_000_000,
  quotaSoftBytes: 9_000_000_000,
  sendingDomains: ["example.org"],
  sendingSuspended: false,
  shareLimit: 100,
  spamThresholds: { spam: 6, suspicious: 3.5 },
  traceUntil: null,
  trashRetentionDays: 30,
  undoWindowSeconds: 0,
};

/** An empty Account, its Inbox, and a way to deliver into it outside any request. */
const account = async (name: string) => {
  const stub = bindings.ACCOUNT.get(
    bindings.ACCOUNT.idFromName(name)
  ) as DurableObjectStub<Account>;
  await seedMailboxAccount(stub, 0, name);
  await quietAccount(stub, MARKER);
  const rpc = stub as unknown as AccountRpc;
  await rpc.applySettings(ctx, settings);
  const inbox = await runInDurableObject(stub, (_object, state) =>
    new AccountStore(durableObjectDb(state.storage)).mailboxIdByRole("inbox")
  );
  const deliver = (subject: string) =>
    runInDurableObject(stub, (_object, state) =>
      String(
        new AccountStore(durableObjectDb(state.storage))
          .deliver(
            parseDelivery(
              new TextEncoder().encode(
                `From: a@example.net\r\nTo: me@example.org\r\nSubject: ${subject}\r\n\r\nhello`
              ),
              { from: "a@example.net", to: "me@example.org" },
              `edge-calls-${subject}`,
              new Date().toISOString()
            ),
            { keywords: [], mailboxIds: [String(inbox)] }
          )
          .unwrap().emailId
      )
    );
  return { deliver, inbox: String(inbox), rpc };
};

const caller = (accountId: string): VerifiedCaller => ({
  accounts: { [accountId]: { isPersonal: true, isShared: false, name: "a" } },
  displayName: "",
  isOperator: false,
  kind: "appPassword",
  primaryAddress: "me@example.org",
  principalId: accountId,
  roles: { [accountId]: "admin" },
  sessionState: "edge-calls",
  userId: "user",
});

/** Runs a Request through the edge; `between` runs after each Account call has answered. */
const run = async (
  accountId: string,
  methodCalls: [string, Record<string, unknown>, string][],
  between: (call: number) => Promise<void> = () => Promise.resolve()
) => {
  let calls = 0;
  const edgeEnv = {
    ...bindings,
    ACCOUNT: {
      get: (...args: Parameters<DurableObjectNamespace["get"]>) => {
        const made = bindings.ACCOUNT.get(...args) as unknown as AccountRpc;
        return {
          jmap: async (...params: Parameters<AccountRpc["jmap"]>) => {
            const reply = await made.jmap(...params);
            calls += 1;
            await between(calls);
            return reply;
          },
        };
      },
      idFromName: (id: string) => bindings.ACCOUNT.idFromName(id),
    },
    INTERNAL_MARKER: MARKER,
  } as unknown as Env;
  const result = await runJmap(
    {
      methodCalls: methodCalls.map(([name, args, id]) => [
        name,
        { accountId, ...args },
        id,
      ]),
      using: USING,
    },
    edgeEnv,
    ctx,
    caller(accountId),
    () => Promise.reject(new Error("no push methods here"))
  );
  return result.unwrap().methodResponses;
};

test("a delivery between two calls leaves the /get state where the Request's view began", async () => {
  const name = "edge-calls-state";
  const mail = await account(name);
  const before = await mail.deliver("before");
  let delivered = "";
  const responses = await run(
    name,
    [
      ["Email/query", { filter: { inMailbox: mail.inbox } }, "q"],
      [
        "Email/get",
        {
          "#ids": { name: "Email/query", path: "/ids", resultOf: "q" },
          properties: ["id"],
        },
        "g",
      ],
      ["Mailbox/get", { ids: [mail.inbox] }, "m"],
    ],
    async (call) => {
      if (call === 1) {
        delivered = await mail.deliver("between");
      }
    }
  );
  const [query, get, mailboxes] = responses.map(([, args]) => args);
  expect(query?.ids).toEqual([before]);
  // As the query left it, so the delivery is still a change after it.
  const state = get?.state as string;
  expect(mailboxes?.state).toBe(state);
  const [[, changes]] = (await run(name, [
    ["Email/changes", { sinceState: state }, "c"],
  ])) as [[string, Record<string, unknown>, string]];
  expect(changes.created).toContain(delivered);
  // With nothing between the calls, the states are the Account's own.
  const again = await run(name, [
    ["Email/query", { filter: { inMailbox: mail.inbox } }, "q"],
    ["Email/get", { ids: [delivered], properties: ["id"] }, "g"],
  ]);
  expect(again[1]?.[1].state).toBe(changes.newState);
});

test("an edge call gets back only the creation ids it added, and its marks", async () => {
  const name = "edge-calls-ids";
  const mail = await account(name);
  const reply = (await mail.rpc.jmap(
    ctx,
    {
      createdIds: { draft: "M0", other: "M9" },
      methodCalls: [
        [
          "Mailbox/set",
          { accountId: name, create: { box: { name: "New" } } },
          "s",
        ],
      ],
      using: USING,
    },
    { edgeCall: true }
  )) as {
    createdIds: Record<string, string>;
    marks: { start: { counter: number }; end: { counter: number } };
  };
  expect(Object.keys(reply.createdIds)).toEqual(["box"]);
  expect(reply.marks.end.counter).toBeGreaterThan(reply.marks.start.counter);
});
