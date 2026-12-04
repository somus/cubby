/// <reference types="@cloudflare/vitest-plugin/types" />
/* oxlint-disable no-await-in-loop -- compare sequential operations on the same fixture */
import { DEFAULT_LIMITS } from "@cubby/jmap";
import { durableObjectDb } from "@cubby/sql/durable-object";
import { AccountStore } from "@cubby/store";
import { env, runInDurableObject } from "cloudflare:test";
import { expect, test } from "vitest";

import type { Account } from "../../src/account/account-do";
import { blobAccess } from "../../src/account/blobs";
import { planImports } from "../../src/account/import/prepare";
import { internalContext } from "../../src/contracts";
import type { AccountRpc } from "../../src/contracts";
import type { Env } from "../../src/env";
import { measure, meterObject } from "./perf-meter";
import { seedRequestCollections } from "./request-overhead-fixture";

const bindings = env as unknown as Env;
const marker = "request-overhead-test";
const ctx = internalContext(marker, "request-overhead", "user", "admin");

test("import planning without imports reads no Mailboxes or quota rows", async () => {
  const name = "empty-import-plan";
  const stub = bindings.ACCOUNT.get(bindings.ACCOUNT.idFromName(name));
  await runInDurableObject(stub, async (_object, state) => {
    seedRequestCollections(durableObjectDb(state.storage));
    state.storage.sql.exec("DELETE FROM jobs");
    await state.storage.deleteAlarm();
  });
  const probe = await meterObject(stub);
  for (const body of [
    null,
    { methodCalls: "invalid" },
    { methodCalls: [] },
    { methodCalls: [["Core/echo", {}, "echo"]] },
    { methodCalls: [["Email/import", { accountId: name, emails: {} }, "i"]] },
    {
      methodCalls: [
        ["Email/import", { accountId: "other", emails: { e: {} } }, "i"],
      ],
    },
  ]) {
    const work = await measure(probe, () =>
      runInDurableObject(stub, (_object, state) => {
        const db = durableObjectDb(state.storage);
        expect(
          planImports(
            body,
            {
              accountId: name,
              blobs: blobAccess(bindings.MAIL, name),
              db,
              role: "admin",
              store: new AccountStore(db),
            },
            { limits: DEFAULT_LIMITS, now: Date.now }
          )
        ).toBeNull();
      })
    );
    expect(work).toMatchObject({ returnedRows: 0, rowsRead: 0, statements: 0 });
  }
});

test("requests without imports do constant work with 500 more Mailboxes and Shares", async () => {
  const name = "request-collections";
  const stub = bindings.ACCOUNT.get(
    bindings.ACCOUNT.idFromName(name)
  ) as DurableObjectStub<Account>;
  await runInDurableObject(stub, async (object: Account, state) => {
    const wrapped = object as unknown as { env: Env };
    wrapped.env = { ...wrapped.env, INTERNAL_MARKER: marker };
    state.storage.sql.exec("DELETE FROM jobs");
    await state.storage.deleteAlarm();
  });
  const rpc = stub as unknown as AccountRpc;
  const probe = await meterObject(stub);
  const request = () =>
    rpc.jmap(ctx, {
      methodCalls: [["Core/echo", { value: "unchanged" }, "echo"]],
      using: ["urn:ietf:params:jmap:core"],
    });
  // The first request of an instance reads the Account id, which later ones reuse.
  await request();
  const before = await measure(probe, request);
  const stateBefore = await measure(probe, () => rpc.currentState(ctx));
  await runInDurableObject(stub, (_object, state) => {
    seedRequestCollections(durableObjectDb(state.storage));
  });
  const after = await measure(probe, request);
  const stateAfter = await measure(probe, () => rpc.currentState(ctx));
  expect(after).toEqual(before);
  expect(stateAfter).toEqual(stateBefore);
  expect(after).toMatchObject({ rowsRead: 7, statements: 7 });
  expect(await request()).toMatchObject({
    methodResponses: [["Core/echo", { value: "unchanged" }, "echo"]],
  });
});
