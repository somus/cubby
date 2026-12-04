// Opt-in: bunx vitest run --config packages/store/vitest.bench.config.ts thread-merge
import { env, runInDurableObject } from "cloudflare:test";
import { expect, test } from "vitest";

import { AccountStore } from "../../src/store";
import { benchResult } from "./bench-report";
import { observe } from "./email-update-fixture";
import { mergeDelivery, seedThreadMerge } from "./thread-merge-fixture";
import type { AccountDO } from "./worker";

const TOTAL = 250_000;

// A delivery citing one Email of each of 50 Threads of 5k: the merge rewrites 245k Emails' Thread,
// and moves the pair counts of 49 Threads (ADR 0029).
test("deliver merging 50 Threads at 250k", async () => {
  await runInDurableObject(
    env.ACCOUNT.get(env.ACCOUNT.idFromName("thread-merge-bench")),
    (instance: AccountDO, state) => {
      instance.store.initialize("thread-merge-bench");
      seedThreadMerge(instance.db, TOTAL);
      const measured = observe(state.storage);
      const store = new AccountStore(measured.db);
      const start = performance.now();
      const delivered = store
        .deliver(mergeDelivery(TOTAL), {
          inbound: true,
          keywords: [],
          mailboxIds: [store.mailboxIdByRole("inbox")],
        })
        .unwrap();
      const ms = performance.now() - start;
      expect(delivered.threadId).toBe("1");
      const { rowsRead, statements } = measured.counts();
      benchResult(`deliver merging 50 Threads, ${TOTAL} Emails`, {
        ms: Math.round(ms),
        rowsRead,
        statements,
      });
    }
  );
});
