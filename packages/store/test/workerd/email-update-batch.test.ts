import { env, runInDurableObject } from "cloudflare:test";
import { expect, test } from "vitest";

import type { EmailPatch } from "../../src/mail/email-store";
import { AccountStore } from "../../src/store";
import { observe, resetUpdates, seedUpdates } from "./email-update-fixture";
import type { AccountDO } from "./worker";

test("500 updates read a shared Thread's counts once and commit partial successes together", async () => {
  await runInDurableObject(
    env.ACCOUNT.get(env.ACCOUNT.idFromName("email-update-counts")),
    (instance: AccountDO, state) => {
      instance.store.initialize("email-update-counts");
      seedUpdates(instance.db, 10_000, 10_000);
      const updates: [string, EmailPatch][] = Array.from(
        { length: 500 },
        (_, i) => [String(i + 1), { addKeywords: ["$seen"] }]
      );
      const baseline = observe(state.storage);
      const individual = new AccountStore(baseline.db);
      const expected = updates.map(([id, patch]) =>
        individual.updateEmail(id, patch, "jmap")
      );
      const before = baseline.counts();
      resetUpdates(instance.db);

      const measured = observe(state.storage);
      const store = new AccountStore(measured.db);
      const results = store.updateEmails(updates, "jmap");
      const after = measured.counts();
      expect(results).toEqual(expected);
      // One read of the pair's counts per transaction, never a recount of the 10k Thread (ADR 0029).
      expect(before.contributions).toBe(500);
      expect(after.contributions).toBe(1);
      expect(after.transactions).toBe(1);
      expect(after.rowsRead).toBeLessThan(10_000);
      expect(after.statements).toBeLessThan(before.statements / 2);
      expect(
        store.listMailboxes().find((m) => m.role === "inbox")
      ).toMatchObject({
        totalEmails: 10_000,
        totalThreads: 1,
        unreadEmails: 9500,
        unreadThreads: 1,
      });

      resetUpdates(instance.db);
      const mixed = store.updateEmails(
        [
          ["1", { addKeywords: ["$seen"] }],
          ["2", { addKeywords: ["$seen"], mailboxIds: ["999"] }],
          ["3", { addKeywords: ["$seen"] }],
        ],
        "jmap"
      );
      expect(mixed.map((r) => r.isOk())).toEqual([true, false, true]);
      expect(store.getEmail("2")?.keywords).toEqual([]);
      expect(
        instance.db.exec(
          "SELECT DISTINCT changeId FROM changes WHERE type = 'Email'"
        )
      ).toEqual([{ changeId: 2 }]);
    }
  );
});

test("a real SQLite failure after the first update rolls the batch back", async () => {
  await runInDurableObject(
    env.ACCOUNT.get(env.ACCOUNT.idFromName("email-update-fault")),
    (instance: AccountDO) => {
      instance.store.initialize("email-update-fault");
      seedUpdates(instance.db, 3, 3);
      instance.db
        .run(`CREATE TRIGGER fail_second BEFORE INSERT ON keywords WHEN NEW.emailId = 2
        BEGIN SELECT RAISE(ABORT, 'simulated storage fault'); END`);
      const before = instance.store.changePosition("Email").unwrap();
      expect(() =>
        instance.store.updateEmails(
          [
            ["1", { addKeywords: ["$seen"] }],
            ["2", { addKeywords: ["$seen"] }],
            ["3", { addKeywords: ["$seen"] }],
          ],
          "jmap"
        )
      ).toThrow("simulated storage fault");
      expect(instance.db.exec("SELECT * FROM keywords")).toEqual([]);
      expect(instance.store.changePosition("Email").unwrap()).toEqual(before);
      expect(
        instance.store.listMailboxes().find((m) => m.role === "inbox")
          ?.unreadEmails
      ).toBe(3);
    }
  );
});

const measureDestroys = (batch: boolean) =>
  runInDurableObject(
    env.ACCOUNT.get(env.ACCOUNT.idFromName(`email-destroy-counts-${batch}`)),
    (instance: AccountDO, state) => {
      instance.store.initialize("email-destroy-counts");
      seedUpdates(instance.db, 10_000, 10_000);
      const measured = observe(state.storage);
      const store = new AccountStore(measured.db);
      const ids = Array.from({ length: 500 }, (_, i) => String(i + 1));
      const results = batch
        ? store.destroyEmailBatch(ids)
        : ids.map((id) => store.destroyEmail(id));
      const counts = measured.counts();
      expect(results.every((r) => r.isOk())).toBe(true);
      expect(
        store.listMailboxes().find((m) => m.role === "inbox")
      ).toMatchObject({
        totalEmails: 9500,
        totalThreads: 1,
        unreadEmails: 9500,
        unreadThreads: 1,
      });
      expect(instance.db.exec("SELECT count(*) AS n FROM tombstones")).toEqual([
        { n: 500 },
      ]);
      return counts;
    }
  );
test("500 destroys share one read of the pair's counts and preserve Thread and Mailbox totals", async () => {
  const baseline = await measureDestroys(false);
  const batch = await measureDestroys(true);
  expect(baseline.transactions).toBe(500);
  expect(batch.transactions).toBe(1);
  expect(batch.contributions).toBe(1);
  expect(batch.rowsRead).toBeLessThan(10_000);
  expect(batch.statements).toBeLessThan(baseline.statements * 0.6);
});
