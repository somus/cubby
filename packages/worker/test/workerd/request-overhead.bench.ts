/// <reference types="@cloudflare/vitest-plugin/types" />
/* oxlint-disable no-await-in-loop -- sequential local measurements; time is output, never an assertion */
// Full Account requests, including state snapshots and post-operation work.
import { durableObjectDb } from "@cubby/sql/durable-object";
import { env, runInDurableObject } from "cloudflare:test";
import { expect, test } from "vitest";

import type { Account } from "../../src/account/account-do";
import { internalContext } from "../../src/contracts";
import type { AccountRpc } from "../../src/contracts";
import type { Env } from "../../src/env";
import { benchResult, benchSizes } from "./bench-report";
import { seedMailboxAccount } from "./mailbox-query-fixture";
import { measure, meterObject } from "./perf-meter";
import {
  quietAccount,
  seedRequestCollections,
} from "./request-overhead-fixture";

const bindings = env as unknown as Env;
const marker = "request-overhead-bench";
const ctx = internalContext(marker, "request-overhead", "user", "admin");

test.each(
  benchSizes([250_000]).flatMap((total) =>
    [false, true].map((collections) => ({ collections, total }))
  )
)(
  "Account request work with $total Emails (extra collections: $collections)",
  async ({ collections, total }) => {
    const name = `request-overhead-${total}-${collections}`;
    const stub = bindings.ACCOUNT.get(
      bindings.ACCOUNT.idFromName(name)
    ) as DurableObjectStub<Account>;
    await seedMailboxAccount(stub, total, name);
    await quietAccount(stub, marker);
    const rpc = stub as unknown as AccountRpc;
    const current = await rpc.currentState(ctx);
    const since = current.changed.Email;
    const probe = await meterObject(stub);
    if (collections) {
      await runInDurableObject(stub, (_object, state) => {
        seedRequestCollections(durableObjectDb(state.storage));
      });
    }
    for (const method of ["Email/queryChanges", "Mailbox/set"]) {
      for (let run = 0; run < 3; run += 1) {
        const args =
          method === "Email/queryChanges"
            ? { sinceQueryState: since }
            : { update: { 1: { sortOrder: 40 + run } } };
        let ms = 0;
        const work = await measure(probe, async () => {
          const start = performance.now();
          const result = await rpc.jmap(ctx, {
            methodCalls: [[method, { accountId: name, ...args }, "call"]],
            using: ["urn:ietf:params:jmap:core", "urn:ietf:params:jmap:mail"],
          });
          ms = performance.now() - start;
          expect(result).toMatchObject({
            methodResponses: [
              [
                method,
                method === "Email/queryChanges"
                  ? { added: [], removed: [] }
                  : { notUpdated: null, updated: { 1: null } },
                "call",
              ],
            ],
          });
        });
        benchResult(
          `Account ${method}, ${total} Emails${collections ? ", 500 extra Mailboxes and Shares" : ""}`,
          {
            ms,
            rowsRead: work.rowsRead,
            statements: work.statements,
          }
        );
      }
    }
  }
);
