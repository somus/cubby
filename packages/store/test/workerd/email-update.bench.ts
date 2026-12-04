// Opt-in: bunx vitest run --config packages/store/vitest.bench.config.ts email-update.bench.ts
import { env, runInDurableObject } from "cloudflare:test";
import { expect, test } from "vitest";

import type { EmailPatch } from "../../src/mail/email-store";
import { AccountStore } from "../../src/store";
import { benchResult } from "./bench-report";
import { observe, resetUpdates, seedUpdates } from "./email-update-fixture";
import type { AccountDO } from "./worker";

const TOTAL = 250_000;

test.each([
  { mixed: false, name: "one-10k-thread", threadSize: 10_000 },
  { mixed: false, name: "500-short-threads", threadSize: 10 },
  { mixed: true, name: "mixed-valid-invalid", threadSize: 10_000 },
])("500 Email updates: $name", async ({ name, threadSize, mixed }) => {
  await runInDurableObject(
    env.ACCOUNT.get(env.ACCOUNT.idFromName(`email-update-bench-${name}`)),
    (instance: AccountDO, state) => {
      instance.store.initialize(name);
      seedUpdates(instance.db, TOTAL, threadSize);
      const updates: [string, EmailPatch][] = Array.from(
        { length: 500 },
        (_, i) => [
          String(threadSize === 10 ? i * threadSize + 1 : i + 1),
          {
            addKeywords: ["$seen"],
            ...(mixed && i % 5 === 2 ? { mailboxIds: ["999999"] } : {}),
          },
        ]
      );
      for (const mode of ["individual", "batch"] as const) {
        resetUpdates(instance.db);
        const measured = observe(state.storage);
        const store = new AccountStore(measured.db);
        const start = performance.now();
        // Include the JMAP loop's current-Email reads, but not method state reads or Account wrappers.
        const results =
          mode === "individual"
            ? updates.map(([id, patch]) => {
                store.getEmail(id);
                return store.updateEmail(id, patch, "jmap");
              })
            : store.updateEmails(
                (function* results() {
                  for (const update of updates) {
                    store.getEmail(update[0]);
                    yield update;
                  }
                })(),
                "jmap"
              );
        const ms = performance.now() - start;
        expect(results.filter((r) => r.isOk())).toHaveLength(mixed ? 400 : 500);
        const counts = measured.counts();
        console.log(
          "EMAIL_UPDATE_WORKERD",
          JSON.stringify({ mode, ms, name, ...counts })
        );
        benchResult(`500 Email updates, ${name}, ${mode}`, {
          ms,
          rowsRead: counts.rowsRead,
          statements: counts.statements,
        });
      }
    }
  );
});
