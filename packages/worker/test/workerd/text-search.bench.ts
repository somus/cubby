/// <reference types="@cloudflare/vitest-plugin/types" />
/* oxlint-disable no-await-in-loop -- sequential local measurements; times are output, never assertions */
// Email/query full-text search at target scale: a common prefix, a rare word and a phrase, and
// the searches Bulwark sends, with their totals.
// Run: bunx vitest run --config packages/worker/vitest.bench.config.ts text-search
import { durableObjectDb } from "@cubby/sql/durable-object";
import { AccountStore } from "@cubby/store";
import { env, runInDurableObject } from "cloudflare:test";
import { expect, test } from "vitest";

import type { Env } from "../../src/env";
import { benchResult, benchSizes } from "./bench-report";
import { queryMailbox, seedMailboxAccount } from "./mailbox-query-fixture";
import { measure, meterObject } from "./perf-meter";
import { seedTextAccount, TEXT_QUERIES } from "./text-search-fixture";

const bindings = env as unknown as Env;

const and = (...conditions: unknown[]) => ({ conditions, operator: "AND" });

/**
 * The searches Bulwark 1.16.0 sends (`searchEmails` and `advancedSearchEmails` in its JMAP client):
 * a text filter, alone or ANDed with `inMailbox`, a second text condition or the Trash and Junk
 * exclusion, sorted by receivedAt descending, 50 from position 0, always with `calculateTotal`.
 * The fixture's Archive holds 90% of the Emails over all dates; its Inbox, the oldest 1,000.
 */
const bulwarkFilters = (stub: DurableObjectStub) =>
  runInDurableObject(stub, (_instance, state) => {
    const store = new AccountStore(durableObjectDb(state.storage));
    const common = { text: TEXT_QUERIES["common prefix"] };
    return {
      "common prefix": common,
      "common prefix and from": and(common, { from: "sender" }),
      "common prefix in Archive": and(
        { inMailbox: store.mailboxIdByRole("archive") },
        common
      ),
      "common prefix in Inbox": and(
        { inMailbox: store.mailboxIdByRole("inbox") },
        common
      ),
      "common prefix outside Trash and Junk": and(common, {
        inMailboxOtherThan: [
          store.mailboxIdByRole("trash"),
          store.mailboxIdByRole("junk"),
        ],
      }),
      "rare word": { text: TEXT_QUERIES["rare word"] },
    };
  });

test.each(benchSizes([250_000]))(
  "Email/query text search with %i Emails",
  async (total) => {
    const stub = bindings.ACCOUNT.get(
      bindings.ACCOUNT.idFromName(`text-search-bench-${total}`)
    );
    await seedMailboxAccount(stub, total, "mailbox-plan");
    await seedTextAccount(stub, total);
    const probe = await meterObject(stub);
    const cases = [
      ...Object.entries(TEXT_QUERIES).map(([name, text]) => ({
        args: { filter: { text } },
        name,
      })),
      ...Object.entries(await bulwarkFilters(stub)).map(([name, filter]) => ({
        args: { calculateTotal: true, filter, position: 0 },
        name: `${name} with total`,
      })),
    ];
    for (const { args, name } of cases) {
      for (let run = 0; run < 5; run += 1) {
        let ms = 0;
        const work = await measure(probe, () =>
          runInDurableObject(stub, async (_instance, state) => {
            const start = performance.now();
            const result = await queryMailbox(durableObjectDb(state.storage), {
              ...args,
              limit: 50,
              sort: [{ isAscending: false, property: "receivedAt" }],
            });
            ms = performance.now() - start;
            expect((result as { ids: string[] }).ids.length).toBeGreaterThan(0);
          })
        );
        benchResult(`Email/query text ${name}, ${total} Emails`, {
          ms,
          rowsRead: work.rowsRead,
          statements: work.statements,
        });
      }
    }
  }
);
