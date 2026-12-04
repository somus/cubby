/// <reference types="@cloudflare/vitest-plugin/types" />
// In workerd: attempts of one edge call that reach a real Account join one execution. Counted by
// the Account's performance points, one per execution.
import { env, runInDurableObject } from "cloudflare:test";
import { expect, test, vi } from "vitest";

import type { Account } from "../../src/account/account-do";
import { internalContext } from "../../src/contracts";
import type { AccountRpc, AccountSettings } from "../../src/contracts";
import type { Env } from "../../src/env";

const bindings = env as unknown as Env;
const marker = "rpc-join-marker";
const settings: AccountSettings = {
  addresses: ["owner@example.org"],
  burstPerMinute: 20,
  disabled: false,
  hold: false,
  junkRetentionDays: 30,
  outboundBudgetPerDay: 500,
  quotaHardBytes: 10_000_000,
  quotaSoftBytes: 9_000_000,
  sendingDomains: ["example.org"],
  sendingSuspended: false,
  shareLimit: 100,
  spamThresholds: { spam: 6, suspicious: 3.5 },
  traceUntil: null,
  trashRetentionDays: 30,
  undoWindowSeconds: 0,
};

const instance = async (name: string) => {
  const stub = bindings.ACCOUNT.get(
    bindings.ACCOUNT.idFromName(name)
  ) as DurableObjectStub<Account>;
  await runInDurableObject(stub, (object: Account) => {
    const wrapped = object as unknown as { env: Env };
    wrapped.env = { ...wrapped.env, INTERNAL_MARKER: marker };
  });
  const rpc = stub as unknown as AccountRpc;
  await rpc.applySettings(internalContext(marker, "setup"), settings);
  return rpc;
};

/** This Account's points of `index`, from a spy on the METRICS binding every object shares. */
const points = (
  writes: {
    mock: { calls: [event?: AnalyticsEngineDataPoint | undefined][] };
  },
  name: string,
  index: string
) =>
  writes.mock.calls
    .map(([point]) => point ?? {})
    .filter(
      (point) =>
        point.indexes?.[0] === index &&
        (point.blobs?.[0] === name || index === "rpcCalls")
    );

test("a hedge and a retry of one read join its single execution and get its result", async () => {
  const name = "rpc-join-account";
  const rpc = await instance(name);
  const ctx = {
    ...internalContext(marker, "edge-request", "user", "admin"),
    callId: "call-1",
  };
  const body = {
    methodCalls: [["Mailbox/get", { accountId: name }, "a"]],
    using: ["urn:ietf:params:jmap:core", "urn:ietf:params:jmap:mail"],
  };
  const writes = vi.spyOn(bindings.METRICS, "writeDataPoint");
  try {
    const [first, hedge] = await Promise.all([
      rpc.jmap(ctx, body),
      rpc.jmap(ctx, body),
    ]);
    // A retry whose first reply was lost arrives after the execution finished.
    const retry = await rpc.jmap(ctx, body);
    expect(hedge).toEqual(first);
    expect(retry).toEqual(first);
    const executions = points(writes, name, "performance:method:Mailbox/get");
    expect(executions.map((point) => point.doubles?.[0])).toEqual([1]);
    expect(
      points(writes, name, "rpcCalls").map((point) => [
        point.blobs?.[2],
        point.blobs?.[3],
      ])
    ).toEqual([
      ["joined", "jmap"],
      ["joined", "jmap"],
    ]);
    // Another call of the same request runs again.
    await rpc.jmap({ ...ctx, callId: "call-2" }, body);
    expect(points(writes, name, "performance:method:Mailbox/get")).toHaveLength(
      2
    );
  } finally {
    writes.mockRestore();
  }
});

test("a write carrying a callId is never joined", async () => {
  const name = "rpc-join-write";
  const rpc = await instance(name);
  const ctx = {
    ...internalContext(marker, "edge-request", "user", "admin"),
    callId: "call-1",
  };
  const body = {
    methodCalls: [
      ["Mailbox/set", { accountId: name, create: { m: { name: "M" } } }, "a"],
    ],
    using: ["urn:ietf:params:jmap:core", "urn:ietf:params:jmap:mail"],
  };
  const first = (await rpc.jmap(ctx, body)) as {
    methodResponses: [string, { created?: Record<string, unknown> }][];
  };
  const second = (await rpc.jmap(ctx, body)) as typeof first;
  expect(Object.keys(first.methodResponses[0]?.[1].created ?? {})).toEqual([
    "m",
  ]);
  // Executed again: the name is now taken, or a second Mailbox exists; either way not the same reply.
  expect(second).not.toEqual(first);
});
