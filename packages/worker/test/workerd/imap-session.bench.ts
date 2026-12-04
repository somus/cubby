/// <reference types="@cloudflare/vitest-plugin/types" />
/* oxlint-disable no-console -- the benchmark's extra protocol measurements are its output */
// Full IMAP session formatting and in-memory stream output at a 100k-Mailbox target:
// login through SELECT, all FLAGS, and all stored BODYSTRUCTURE values. The session pages FETCH
// metadata in production-sized 2,000-message Account RPCs. Each step reports the session's writes
// to its transport and their bytes, and the Account's statements and rows read. Opt-in:
// bunx vitest run --config packages/worker/vitest.bench.config.ts imap-session.bench.ts
import { durableObjectDb } from "@cubby/sql/durable-object";
import { env, runInDurableObject } from "cloudflare:test";
import { expect, test } from "vitest";

import {
  resetUpdates,
  seedUpdates,
} from "../../../store/test/workerd/email-update-fixture";
import type { Account } from "../../src/account/account-do";
import { internalContext } from "../../src/contracts";
import type { AccountRpc, AccountSettings } from "../../src/contracts";
import type { Env } from "../../src/env";
import { FakeBucket } from "../support/fake-bucket";
import type { OutputCount } from "../support/imap-client";
import { benchResult } from "./bench-report";
import { openSession, plantStructures } from "./imap-session-fixture";
import { measure, meterObject } from "./perf-meter";

const bindings = env as unknown as Env;
const TOTAL = 100_000;
const MARKER = "imap-session-bench";
const ctx = internalContext(MARKER, "imap-session-bench", "user", "admin");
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
/** Other Durable Objects answer at once; the benchmark measures one Account and its IMAP session. */
const elsewhere = {
  get: () => new Proxy({}, { get: () => () => Promise.resolve() }),
  idFromName: () => ({}),
} as unknown as DurableObjectNamespace;

const r2Operations = (counts: FakeBucket["counts"]): number =>
  counts.gets +
  counts.heads +
  counts.puts +
  counts.deletes +
  counts.multiparts +
  counts.parts +
  counts.completes +
  counts.aborts;

test("IMAP session output over a 100k Mailbox", async () => {
  const accountId = "imap-session-bench";
  const stub = bindings.ACCOUNT.get(
    bindings.ACCOUNT.idFromName(accountId)
  ) as DurableObjectStub<Account>;
  const bucket = new FakeBucket();
  await runInDurableObject(stub, (object) => {
    const wrapped = object as unknown as { env: Env };
    wrapped.env = {
      ...wrapped.env,
      DIRECTORY: elsewhere,
      INTERNAL_MARKER: MARKER,
      MAIL: bucket as unknown as R2Bucket,
      PUSH_HUB: elsewhere,
    };
  });
  const rpc = stub as unknown as AccountRpc;
  await rpc.applySettings(ctx, settings);
  await runInDurableObject(stub, async (_object, state) => {
    const db = durableObjectDb(state.storage);
    seedUpdates(db, TOTAL, 1);
    resetUpdates(db);
    plantStructures(db, TOTAL);
    db.run(
      "UPDATE meta SET value = ? WHERE key IN ('next_email_id', 'next_thread_id')",
      TOTAL + 1
    );
    state.storage.sql.exec("DELETE FROM jobs");
    await state.storage.deleteAlarm();
  });

  const probe = await meterObject(stub);
  const calls = { count: 0 };
  const output: OutputCount = { bytes: 0, writes: 0 };
  /** Runs one step and reports its time, the Account's SQL and the session's writes and bytes. */
  const measured = async (
    name: string,
    run: () => Promise<string[]>
  ): Promise<string[]> => {
    const before = { calls: calls.count, r2: r2Operations(bucket.counts) };
    const { bytes, writes } = output;
    let lines: string[] = [];
    let ms = 0;
    const work = await measure(probe, async () => {
      const start = performance.now();
      lines = await run();
      ms = performance.now() - start;
    });
    benchResult(`${name}, ${TOTAL} Emails`, {
      ms,
      outputBytes: output.bytes - bytes,
      outputWrites: output.writes - writes,
      rowsRead: work.rowsRead,
      statements: work.statements,
    });
    console.log(
      "IMAP_SESSION_BENCH",
      JSON.stringify({
        name,
        r2Ops: r2Operations(bucket.counts) - before.r2,
        responseLines: lines.length,
        rpcCalls: calls.count - before.calls,
      })
    );
    return lines;
  };

  let opened: Awaited<ReturnType<typeof openSession>> | undefined;
  const selected = await measured(
    "IMAP full session through SELECT",
    async () => {
      opened = await openSession({
        accountId,
        bucket: bucket as unknown as R2Bucket,
        calls,
        marker: MARKER,
        output,
        rpc,
      });
      return opened.client.run("a", "SELECT INBOX");
    }
  );
  expect(selected).toContain(`* ${TOTAL} EXISTS`);
  expect(selected.at(-1)).toBe("a OK [READ-WRITE] SELECT completed");

  if (!opened) {
    throw new Error("IMAP session did not open");
  }
  const { client, done } = opened;
  const flags = await measured("IMAP FETCH 1:* (FLAGS)", () =>
    client.run("b", "FETCH 1:* (FLAGS)")
  );
  expect(flags).toHaveLength(TOTAL + 1);
  expect(flags[0]).toMatch(/^\* 1 FETCH \(FLAGS /u);
  expect(flags.at(-1)).toBe("b OK FETCH completed");

  const structures = await measured(
    "IMAP UID FETCH 1:* (BODYSTRUCTURE), internally paged",
    () => client.run("c", "UID FETCH 1:* (BODYSTRUCTURE)")
  );
  expect(structures).toHaveLength(TOTAL + 1);
  expect(structures[0]).toContain("BODYSTRUCTURE");
  expect(structures.at(-1)).toBe("c OK FETCH completed");
  expect(calls.count).toBeGreaterThanOrEqual(100);
  expect(bucket.counts.gets).toBe(0);

  const loggedOut = await client.run("d", "LOGOUT");
  expect(loggedOut.at(-1)).toBe("d OK LOGOUT completed");
  await done;
});
