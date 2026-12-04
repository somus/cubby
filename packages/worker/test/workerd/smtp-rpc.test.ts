/// <reference types="@cloudflare/vitest-plugin/types" />
// Account.smtp through the Durable Object: a session of another deploy is answered stale, and MIME
// it put for a submit is discarded; a discard holds MIME no submit took for the blob job.
import { durableObjectDb } from "@cubby/sql/durable-object";
import { env, runInDurableObject } from "cloudflare:test";
import { expect, test } from "vitest";

import type { Account } from "../../src/account/account-do";
import { internalContext } from "../../src/contracts";
import type { AccountRpc } from "../../src/contracts";
import type { Env } from "../../src/env";
import { SMTP_CONTRACT } from "../../src/smtp/ops";
import type { SmtpOp } from "../../src/smtp/ops";

const bindings = env as unknown as Env;
const MARKER = "smtp-rpc-marker";
bindings.INTERNAL_MARKER = MARKER;
const ctx = { ...internalContext(MARKER, "smtp-rpc", "user", "admin") };

const account = async (name: string) => {
  const stub = bindings.ACCOUNT.get(
    bindings.ACCOUNT.idFromName(name)
  ) as DurableObjectStub<Account>;
  const rpc = stub as unknown as AccountRpc;
  await rpc.applySettings(ctx, {
    addresses: ["me@example.org"],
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
  });
  const held = (hash: string) =>
    runInDurableObject(stub, (_object, state) =>
      durableObjectDb(state.storage).exec<{ refcount: number }>(
        "SELECT refcount FROM blobs WHERE hash = ?",
        hash
      )
    );
  return { held, rpc };
};

test("a submit of another contract version is answered stale and its MIME discarded", async () => {
  const { held, rpc } = await account("smtp-rpc-stale");
  const op = {
    contract: SMTP_CONTRACT + 1,
    mimeHash: "stale-mime",
    op: "submit",
    size: 100,
  } as unknown as SmtpOp;
  expect(await rpc.smtp(ctx, op)).toEqual({ stale: true });
  expect(await held("stale-mime")).toEqual([{ refcount: 0 }]);
  expect(
    await rpc.smtp(ctx, { contract: 0, op: "preflight" } as SmtpOp)
  ).toEqual({ stale: true });
});

test("a discard holds MIME no submit took for the blob job", async () => {
  const { held, rpc } = await account("smtp-rpc-discard");
  expect(
    await rpc.smtp(ctx, {
      contract: SMTP_CONTRACT,
      mimeHash: "orphan-mime",
      op: "discard",
      size: 100,
    })
  ).toEqual({ discarded: true });
  expect(await held("orphan-mime")).toEqual([{ refcount: 0 }]);
});
