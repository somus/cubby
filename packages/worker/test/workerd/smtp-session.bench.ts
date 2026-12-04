/// <reference types="@cloudflare/vitest-plugin/types" />
/* oxlint-disable no-await-in-loop, no-console -- one ordered SMTP conversation; measurements are output */
// Opt-in SMTP submission measurements at the recipient limit, the accepted message-size limit and
// an adversarial input near the isolate's DATA-memory budget. Each case reports the session's
// writes to its transport and their bytes, and the Account's statements and rows read. Run with:
// bunx vitest run --config packages/worker/vitest.bench.config.ts smtp-session
import { durableObjectDb } from "@cubby/sql/durable-object";
import { AccountStore } from "@cubby/store";
import { env, runInDurableObject } from "cloudflare:test";
import { expect, test } from "vitest";

import type { Account } from "../../src/account/account-do";
import { internalContext } from "../../src/contracts";
import type { AccountRpc, AccountSettings } from "../../src/contracts";
import type { Env } from "../../src/env";
import { SMTP_SIZE } from "../../src/smtp/prepare";
import type { OutputCount } from "../support/imap-client";
import { benchResult } from "./bench-report";
import { measure, meterBucket, meterObject } from "./perf-meter";
import type { Work } from "./perf-meter";
import { openSmtpSession } from "./smtp-session-fixture";

const bindings = env as unknown as Env;
const MARKER = "smtp-session-bench";
const ctx = internalContext(MARKER, "smtp-session-bench", "user", "admin");
const settings: AccountSettings = {
  addresses: ["me@example.org"],
  burstPerMinute: 100,
  disabled: false,
  hold: false,
  junkRetentionDays: 30,
  outboundBudgetPerDay: 500,
  quotaHardBytes: 100_000_000_000,
  quotaSoftBytes: 90_000_000_000,
  sendingDomains: ["example.org"],
  sendingSuspended: false,
  shareLimit: 100,
  spamThresholds: { spam: 6, suspicious: 3.5 },
  traceUntil: null,
  trashRetentionDays: 30,
  undoWindowSeconds: 0,
};

/** A Directory whose send reservation always fits. */
const reserving = {
  get: () =>
    new Proxy(
      {},
      {
        get: (_target, method) => () =>
          Promise.resolve(
            method === "reserveSends"
              ? { day: "2100-01-01", ok: true }
              : undefined
          ),
      }
    ),
  idFromName: () => ({}),
} as unknown as DurableObjectNamespace;

const setup = async (name: string) => {
  const stub = bindings.ACCOUNT.get(
    bindings.ACCOUNT.idFromName(name)
  ) as DurableObjectStub<Account>;
  const probe = await meterObject(stub);
  await runInDurableObject(stub, (object: Account, state) => {
    const wrapped = object as unknown as { env: Env };
    wrapped.env = {
      ...wrapped.env,
      DIRECTORY: reserving,
      INTERNAL_MARKER: MARKER,
    };
    // Sending belongs to the send-job benchmarks; keep this measurement at submission time.
    state.storage.setAlarm = () => Promise.resolve();
  });
  const rpc = stub as unknown as AccountRpc;
  await rpc.applySettings(ctx, settings);
  await runInDurableObject(stub, (_object, state) => {
    new AccountStore(durableObjectDb(state.storage))
      .createIdentity({ email: "me@example.org" })
      .unwrap();
  });
  const calls = { count: 0 };
  const output: OutputCount = { bytes: 0, writes: 0 };
  const session = await openSmtpSession({
    accountId: name,
    bucket: meterBucket(bindings.MAIL, probe),
    calls,
    marker: MARKER,
    output,
    rpc,
  });
  return { ...session, calls, output, probe, stub };
};

const envelope = (recipients: number, size?: number): string =>
  `MAIL FROM:<me@example.org>${size === undefined ? "" : ` SIZE=${size}`}\r\n${Array.from(
    { length: recipients },
    (_, i) => `RCPT TO:<r${i}@example.net>\r\n`
  ).join("")}DATA\r\n`;

/** Exactly `size` message bytes plus the DATA terminator, with every body line below 64 KiB. */
const messageWire = (size: number, id: string): Uint8Array => {
  const header = new TextEncoder().encode(
    `From: me@example.org\r\nTo: r0@example.net\r\nSubject: ${id}\r\nMessage-ID: <${id}@example.org>\r\n\r\n`
  );
  if (header.length + 2 > size) {
    throw new Error(`message size ${size} is too small for its headers`);
  }
  const wire = new Uint8Array(size + 3);
  wire.fill(0x78, header.length, size - 2);
  wire.set(header);
  for (let at = header.length + 1022; at + 1 < size - 2; at += 1024) {
    wire[at] = 0x0d;
    wire[at + 1] = 0x0a;
  }
  wire.set([0x0d, 0x0a, 0x2e, 0x0d, 0x0a], size - 2);
  return wire;
};

type Opened = Awaited<ReturnType<typeof setup>>;

const readEnvelopeReplies = async (
  opened: Opened,
  recipients: number
): Promise<void> => {
  expect(await opened.client.reply()).toBe("250 2.1.0 Sender OK");
  for (let i = 0; i < recipients; i += 1) {
    expect(await opened.client.reply()).toBe("250 2.1.5 Recipient OK");
  }
  expect(await opened.client.reply()).toBe(
    "354 End data with <CR><LF>.<CR><LF>"
  );
};

/** The session's RPCs and writes so far, for `report` to count a step from. */
const mark = (opened: Opened) => ({
  calls: opened.calls.count,
  ...opened.output,
});

/** A step's time, the Account's SQL and the session's writes and bytes since `from`. */
const report = (
  opened: Opened,
  from: ReturnType<typeof mark>,
  name: string,
  detail: Record<string, unknown>,
  ms: number,
  work: Work
): void => {
  console.log(
    "SMTP_SESSION_BENCH",
    JSON.stringify({
      ...detail,
      ms,
      r2Bytes: work.r2Bytes,
      r2Ops: work.r2Ops,
      rpcCalls: opened.calls.count - from.calls,
    })
  );
  benchResult(name, {
    ms,
    outputBytes: opened.output.bytes - from.bytes,
    outputWrites: opened.output.writes - from.writes,
    rowsRead: work.rowsRead,
    statements: work.statements,
  });
};

const latestRecipients = (opened: Opened): Promise<number> =>
  runInDurableObject(opened.stub, (_object, state) => {
    const [submission] = state.storage.sql
      .exec<{ envelopeJson: string }>(
        "SELECT envelopeJson FROM submissions ORDER BY id DESC LIMIT 1"
      )
      .toArray();
    return (
      (JSON.parse(submission?.envelopeJson ?? "{}") as { rcptTo?: unknown[] })
        .rcptTo?.length ?? 0
    );
  });

const submit = async (
  opened: Opened,
  recipients: number,
  wire: Uint8Array
): Promise<number> => {
  const start = performance.now();
  opened.client.write(envelope(recipients, wire.length - 3));
  await readEnvelopeReplies(opened, recipients);
  opened.client.write(wire);
  expect(await opened.client.reply()).toMatch(
    /^250 2\.0\.0 Ok: queued as \d+$/u
  );
  return performance.now() - start;
};

test("SMTP session at the 50-recipient limit", async () => {
  const opened = await setup("smtp-bench-50-recipients");
  const from = mark(opened);
  let ms = 0;
  const messageBytes = 512;
  const wire = messageWire(messageBytes, "smtp-fifty");
  const work = await measure(opened.probe, async () => {
    ms = await submit(opened, 50, wire);
  });
  expect(await latestRecipients(opened)).toBe(50);
  report(
    opened,
    from,
    "SMTP session: 50 pipelined recipients",
    {
      case: "50 recipients, pipelined",
      protocolReplies: 53,
    },
    ms,
    work
  );
  expect(await opened.client.send("QUIT")).toBe("221 2.0.0 Bye");
  await opened.done;
});

test("SMTP session accepts DATA just below its advertised SIZE", async () => {
  const opened = await setup("smtp-bench-max-data");
  const from = mark(opened);
  let ms = 0;
  const messageBytes = SMTP_SIZE - 1;
  const wire = messageWire(messageBytes, "smtp-max");
  const work = await measure(opened.probe, async () => {
    ms = await submit(opened, 1, wire);
  });
  expect(await latestRecipients(opened)).toBe(1);
  report(
    opened,
    from,
    "SMTP session: accepted DATA at the SIZE limit",
    {
      case: "accepted near-maximum DATA",
      inputBytes: messageBytes,
      protocolReplies: 4,
    },
    ms,
    work
  );
  expect(work.r2Ops).toBe(1);
  expect(await opened.client.send("QUIT")).toBe("221 2.0.0 Bye");
  await opened.done;
});

test("SMTP session refuses and drains an oversized 23 MiB DATA", async () => {
  const opened = await setup("smtp-bench-23-mib");
  const from = mark(opened);
  let ms = 0;
  const messageBytes = 23 * 1024 * 1024;
  const wire = messageWire(messageBytes, "smtp-oversized");
  const work = await measure(opened.probe, async () => {
    const start = performance.now();
    // Omitting SIZE exercises DATA itself rather than MAIL's declared-size refusal.
    opened.client.write(envelope(1));
    await readEnvelopeReplies(opened, 1);
    opened.client.write(wire);
    expect(await opened.client.reply()).toBe("552 5.3.4 Message too big");
    ms = performance.now() - start;
  });
  report(
    opened,
    from,
    "SMTP session: refused and drained oversized 23 MiB DATA",
    {
      case: "refused and drained 23 MiB DATA",
      inputBytes: messageBytes,
      protocolReplies: 4,
    },
    ms,
    work
  );
  expect(work.r2Ops).toBe(0);
  expect(await opened.client.send("QUIT")).toBe("221 2.0.0 Bye");
  await opened.done;
});
