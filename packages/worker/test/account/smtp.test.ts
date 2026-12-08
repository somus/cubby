// The Account's side of an SMTP send: preflight and submit refuse with typed reasons, a submitKey
// answers a retry with the first Submission, the From Identity is the envelope sender, and the send
// job sends an SMTP Submission as it sends a JMAP one, sandbox included.
import type { BlobAccess } from "@cubby/jmap";
import { openNodeDb } from "@cubby/sql/node";
import { AccountStore, MAX_SEND_SIZE, migrate } from "@cubby/store";
import { afterEach, describe, expect, test, vi } from "vitest";

import { record } from "../../../store/test/fixtures";
import { markBlobDeleted } from "../../src/account/blob-holds";
import { runJobs } from "../../src/account/jobs";
import type { JobContext } from "../../src/account/jobs";
import { migrateAccount, seedJobs } from "../../src/account/persistence";
import { smtpPreflight, smtpSubmit } from "../../src/account/smtp";
import type { SmtpSubmitDeps } from "../../src/account/smtp";
import { suspendSending } from "../../src/account/suspension";
import type {
  AccountSettings,
  DirectoryRpc,
  InternalContext,
} from "../../src/contracts";
import { noMetrics } from "../../src/metrics/points";
import { SMTP_CONTRACT } from "../../src/smtp/ops";
import type { SmtpOp } from "../../src/smtp/ops";
import { FakeBucket } from "../support/fake-bucket";

const NOW = Date.parse("2026-10-25T12:00:00Z");
const MINUTE = 60_000;
const DAY = 86_400_000;

/** A two-Domain Account: the User's own address on one, a role address on the other. */
const SETTINGS: AccountSettings = {
  addresses: ["me@one.test", "support@two.test"],
  burstPerMinute: 20,
  disabled: false,
  hold: false,
  junkRetentionDays: 30,
  outboundBudgetPerDay: 500,
  quotaHardBytes: 10_000_000,
  quotaSoftBytes: 9_000_000,
  sendingDomains: ["one.test", "two.test"],
  sendingSuspended: false,
  shareLimit: 100,
  spamThresholds: { spam: 6, suspicious: 3.5 },
  traceUntil: null,
  trashRetentionDays: 30,
  undoWindowSeconds: 0,
};

const OWNER: InternalContext = {
  marker: "marker",
  ownsAccount: true,
  requestId: "request-1",
  role: "admin",
  userId: "user-1",
};
/** A member of a Shared Account, which no User owns. */
const MEMBER: InternalContext = {
  ...OWNER,
  ownsAccount: false,
  role: "member",
  sharedAccount: true,
  userId: "user-2",
};

const opened: ReturnType<typeof openNodeDb>[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const db of opened.splice(0)) {
    db.close();
  }
});

const setup = (settings: AccountSettings = SETTINGS) => {
  const db = openNodeDb();
  opened.push(db);
  migrate(db);
  migrateAccount(db);
  const clock = { now: NOW };
  vi.spyOn(Date, "now").mockImplementation(() => clock.now);
  const store = new AccountStore(db, { now: () => clock.now });
  store.initialize("account-1");
  store.writeSettings(settings);
  const me = store.createIdentity({ email: "me@one.test" }).unwrap();
  const support = store.createIdentity({ email: "support@two.test" }).unwrap();
  const reserveSends = vi.fn(
    (
      _ctx: InternalContext,
      _domain: string,
      _count: number
    ): ReturnType<DirectoryRpc["reserveSends"]> =>
      Promise.resolve({ day: "2026-10-25", ok: true })
  );
  const releaseSends = vi.fn(() => Promise.resolve());
  const deps = (
    ctx: InternalContext = OWNER,
    current: AccountSettings = store.settings() as AccountSettings
  ): SmtpSubmitDeps => ({
    createdBy: ctx.ownsAccount === true ? null : ctx.userId,
    ctx,
    db,
    directory: { releaseSends, reserveSends },
    marker: "marker",
    now: clock.now,
    settings: current,
    store,
  });
  const submit = (
    overrides: Partial<Extract<SmtpOp, { op: "submit" }>> = {},
    ctx: InternalContext = OWNER,
    current?: AccountSettings
  ) =>
    smtpSubmit(deps(ctx, current), {
      contract: SMTP_CONTRACT,
      envelopeFrom: "support@two.test",
      identityId: support,
      mailFrom: "me@one.test",
      mailParameters: { RET: "HDRS" },
      messageId: "client-1@one.test",
      mimeHash: "final-mime",
      op: "submit",
      rcptTo: [
        { email: "a@example.net", parameters: { NOTIFY: "FAILURE" } },
        { email: "B@example.net", parameters: null },
      ],
      size: 100,
      submitKey: "key-1",
      ...overrides,
    });
  const preflight = (
    ctx: InternalContext = OWNER,
    mailFrom?: string,
    current: AccountSettings = store.settings() as AccountSettings
  ) =>
    smtpPreflight(
      store,
      db,
      current,
      ctx,
      {
        contract: SMTP_CONTRACT,
        op: "preflight",
        ...(mailFrom === undefined ? {} : { mailFrom }),
      },
      clock.now
    );
  const count = (sql: string) =>
    db.exec<{ n: number }>(`SELECT count(*) AS n FROM ${sql}`)[0]?.n;
  return {
    clock,
    count,
    db,
    me,
    preflight,
    releaseSends,
    reserveSends,
    store,
    submit,
    support,
  };
};

describe("smtp preflight", () => {
  test("answers the Identities with their readiness and the recipients the budgets have room for", () => {
    const { me, preflight, store, support } = setup();
    store.writeSettings({
      ...SETTINGS,
      sendingDomains: ["one.test"],
    });
    expect(preflight(OWNER, "me+tag@one.test")).toEqual({
      identities: [
        { email: "me@one.test", id: me, ready: true },
        { email: "support@two.test", id: support, ready: false },
      ],
      remaining: 20,
      retry: null,
    });
  });

  test("refuses a reader, an app password without mail:send, a MAIL FROM that is not one of the Account's Addresses, a suspension and a disabled Account", () => {
    const { db, preflight, store } = setup();
    expect(preflight({ ...OWNER, ownsAccount: false, role: "reader" })).toEqual(
      {
        description: "you may not send as this Account",
        refused: "forbidden",
        reply: "550 5.7.1",
      }
    );
    for (const scope of [
      { allow: ["read", "mail:compose"] as const },
      { readOnly: true as const },
    ]) {
      expect(preflight({ ...OWNER, ...scope })).toEqual({
        description: "This app password may not send mail",
        refused: "forbidden",
        reply: "550 5.7.1",
      });
    }
    expect(
      preflight({ ...MEMBER, access: "shares", role: null })
    ).toMatchObject({ refused: "forbidden" });
    expect(preflight(OWNER, "someone@else.test")).toMatchObject({
      refused: "forbidden",
    });
    expect(
      preflight(OWNER, undefined, { ...SETTINGS, disabled: true })
    ).toMatchObject({ refused: "suspended" });
    suspendSending(db, store, "outboundRisk", NOW);
    expect(preflight()).toMatchObject({ refused: "suspended" });
  });

  test("answers no room, and when it frees, once the burst is spent", async () => {
    const { clock, preflight, submit } = setup();
    expect(
      await submit({
        rcptTo: Array.from({ length: 20 }, (_, i) => ({
          email: `r${i}@example.net`,
          parameters: null,
        })),
      })
    ).toMatchObject({ duplicate: false });
    expect(preflight()).toMatchObject({
      remaining: 0,
      retry: `Account recipient burst limit of 20 exceeded; retry after ${new Date(clock.now + MINUTE).toISOString()}`,
    });
  });
});

describe("smtp submit", () => {
  test("commits a Submission with the From Identity as envelope sender and reserves on its Domain (E1)", async () => {
    const { count, reserveSends, releaseSends, store, submit, support } =
      setup();
    const result = await submit();
    expect(result).toMatchObject({ duplicate: false });
    const id = "submissionId" in result ? result.submissionId : "";
    expect(store.getSubmission(id)).toMatchObject({
      createdBy: null,
      emailId: null,
      envelope: {
        mailFrom: { email: "support@two.test", parameters: { RET: "HDRS" } },
        rcptTo: [
          { email: "a@example.net", parameters: { NOTIFY: "FAILURE" } },
          { email: "b@example.net", parameters: null },
        ],
      },
      identityId: support,
      messageId: "client-1@one.test",
      origin: "smtp",
      recipients: ["a@example.net", "b@example.net"],
      reservationDay: "2026-10-25",
      undoStatus: "final",
    });
    expect(reserveSends).toHaveBeenCalledExactlyOnceWith(OWNER, "two.test", 2);
    expect(releaseSends).not.toHaveBeenCalled();
    expect(count("jobs WHERE kind = 'send'")).toBe(1);
  });

  test("sends a Shared Account member's message as the Shared Account's Identity", async () => {
    const { store, submit, support } = setup();
    const result = await submit({}, MEMBER);
    const id = "submissionId" in result ? result.submissionId : "";
    expect(store.getSubmission(id)).toMatchObject({
      createdBy: "user-2",
      envelope: { mailFrom: { email: "support@two.test" } },
      identityId: support,
    });
  });

  test("takes the null reverse path, still sending as the From Identity", async () => {
    const { store, submit } = setup();
    const result = await submit({ mailFrom: null });
    const id = "submissionId" in result ? result.submissionId : "";
    expect(store.getSubmission(id)?.envelope).toMatchObject({
      mailFrom: { email: "support@two.test" },
      nullReversePath: true,
    });
  });

  test("answers a retry with the same key with the first Submission and takes no second reservation", async () => {
    const { clock, count, releaseSends, reserveSends, submit } = setup();
    const first = await submit();
    clock.now += 14 * MINUTE;
    expect(await submit()).toEqual({
      duplicate: true,
      submissionId: "submissionId" in first ? first.submissionId : "",
    });
    expect(reserveSends).toHaveBeenCalledOnce();
    expect(releaseSends).not.toHaveBeenCalled();
    expect(count("submissions")).toBe(1);
    expect(count("jobs WHERE kind = 'send'")).toBe(1);
    clock.now += MINUTE;
    const later = await submit();
    expect(later).toMatchObject({ duplicate: false });
    expect(count("submissions")).toBe(2);
  });

  test("answers a retry of a committed message as committed, even once sending is suspended", async () => {
    const { db, store, submit } = setup();
    const first = await submit();
    suspendSending(db, store, "outboundRisk", NOW);
    expect(await submit()).toEqual({
      duplicate: true,
      submissionId: "submissionId" in first ? first.submissionId : "",
    });
  });

  test("two racing submits with one key make one Submission and release the second reservation", async () => {
    const { count, releaseSends, reserveSends, submit } = setup();
    // Both start before either commits: each passes the pre-check and reserves, and the second
    // meets the key in createSubmission's transaction.
    const racing = [submit(), submit()];
    const [first, second] = await Promise.all(racing);
    expect(first).toMatchObject({ duplicate: false });
    expect(second).toEqual({
      duplicate: true,
      submissionId: first && "submissionId" in first ? first.submissionId : "",
    });
    expect(reserveSends).toHaveBeenCalledTimes(2);
    expect(releaseSends).toHaveBeenCalledExactlyOnceWith(
      OWNER,
      "two.test",
      2,
      "2026-10-25"
    );
    expect(count("submissions")).toBe(1);
    expect(count("jobs WHERE kind = 'send'")).toBe(1);
  });

  test("refuses each reason with its kind, reserving nothing or releasing what it reserved", async () => {
    const { db, me, releaseSends, reserveSends, store, submit } = setup();
    const refused = async (kind: string, ...args: Parameters<typeof submit>) =>
      expect(await submit(...args)).toMatchObject({ refused: kind });
    await refused(
      "forbidden",
      {},
      { ...OWNER, ownsAccount: false, role: "reader" }
    );
    await refused("suspended", {}, OWNER, { ...SETTINGS, disabled: true });
    await refused("suspended", {}, OWNER, {
      ...SETTINGS,
      sendingSuspended: true,
    });
    await refused("invalid", { rcptTo: [] });
    await refused("invalid", {
      rcptTo: [{ email: "nobody", parameters: null }],
    });
    await refused("forbiddenFrom", { identityId: "999" });
    // The envelope sender the session read from the header must be the Identity's.
    await refused("forbiddenFrom", { envelopeFrom: "me@one.test" });
    await refused("domainNotReady", {}, OWNER, {
      ...SETTINGS,
      sendingDomains: ["one.test"],
    });
    // The role address moved to another Account since the Identity was made.
    await refused("forbiddenFrom", {}, OWNER, {
      ...SETTINGS,
      addresses: ["me@one.test"],
    });
    store.writeSettings({ ...SETTINGS, burstPerMinute: 1 });
    await refused(
      "tooManyRecipients",
      {},
      OWNER,
      store.settings() as AccountSettings
    );
    store.writeSettings(SETTINGS);
    expect(reserveSends).not.toHaveBeenCalled();
    reserveSends.mockResolvedValueOnce({
      ok: false,
      retryAfter: 30,
      scope: "domain",
    } as never);
    expect(await submit()).toEqual({
      description: "domain recipient limit; retry in 30s",
      refused: "budget",
      reply: "451 4.7.0",
    });
    expect(releaseSends).not.toHaveBeenCalled();
    store.writeSettings({
      ...SETTINGS,
      quotaHardBytes: store.usedBytes() + 50,
    });
    expect(
      await submit(
        { mimeHash: "new-mime" },
        OWNER,
        store.settings() as AccountSettings
      )
    ).toMatchObject({ refused: "overQuota", reply: "452 4.2.2" });
    expect(releaseSends).toHaveBeenCalledExactlyOnceWith(
      OWNER,
      "two.test",
      2,
      "2026-10-25"
    );
    store.writeSettings(SETTINGS);
    suspendSending(db, store, "outboundRisk", NOW);
    await refused("suspended", { envelopeFrom: "me@one.test", identityId: me });
    // MIME no Submission took is held an hour, so the blob job deletes it.
    expect(
      db.exec(
        "SELECT refcount, deleteAfter FROM blobs WHERE hash = 'final-mime'"
      )
    ).toEqual([{ deleteAfter: NOW + 3_600_000, refcount: 0 }]);
  });

  test("refuses ESMTP parameters that are not strings, which the DSN rules read", async () => {
    const { submit } = setup();
    expect(
      await submit({
        rcptTo: [
          {
            email: "a@example.net",
            parameters: { NOTIFY: ["SUCCESS"] } as unknown as Record<
              string,
              string
            >,
          },
        ],
      })
    ).toMatchObject({ refused: "invalid" });
    expect(
      await submit({
        mailParameters: { RET: 1 } as unknown as Record<string, string>,
        submitKey: "k2",
      })
    ).toMatchObject({ refused: "invalid" });
  });

  test("refuses MIME over the send limit", async () => {
    const { submit } = setup();
    expect(await submit({ size: MAX_SEND_SIZE + 1 })).toMatchObject({
      refused: "invalid",
    });
  });

  test("discards the MIME when the submit fails with a fault, not only a refusal", async () => {
    const { db, reserveSends, submit } = setup();
    reserveSends.mockRejectedValueOnce(new Error("Directory unreachable"));
    await expect(submit()).rejects.toThrow("Directory unreachable");
    expect(
      db.exec("SELECT deleteAfter FROM blobs WHERE hash = 'final-mime'")
    ).toEqual([{ deleteAfter: NOW + 3_600_000 }]);
  });

  test("asks the session to put the MIME again when the blob job deleted its hash within the day", async () => {
    const { db, submit } = setup();
    markBlobDeleted(db, "final-mime", NOW - 1000);
    expect(await submit()).toMatchObject({
      duplicate: false,
      repairBlob: true,
    });
    expect(await submit({ mimeHash: "fresh", submitKey: "k2" })).toEqual({
      duplicate: false,
      submissionId: "2",
    });
  });

  test("refuses a submission the rolling budget has no room for now", async () => {
    const { reserveSends, submit } = setup();
    // Twenty recipients spend the burst of 20 a minute; two more fit only after it.
    await submit({
      rcptTo: Array.from({ length: 20 }, (_, i) => ({
        email: `r${i}@example.net`,
        parameters: null,
      })),
      submitKey: "k1",
    });
    expect(await submit({ submitKey: "k2" })).toMatchObject({
      refused: "budget",
      reply: "451 4.7.0",
    });
    expect(reserveSends).toHaveBeenCalledOnce();
  });
});

/** A job run of the harness Account, sending through `send`. */
const SENT =
  "From: support@two.test\r\nTo: a@example.net\r\nSubject: hi\r\n\r\nhello\r\n";

const context = (
  harness: ReturnType<typeof setup>,
  send: JobContext["send"],
  overrides: Partial<JobContext> = {},
  message = SENT
): JobContext => {
  const blobs: BlobAccess = {
    read: () => Promise.resolve(new TextEncoder().encode(message)),
    readRange: () => Promise.resolve(null),
    storeMessage: () => Promise.reject(new Error("not stored here")),
  };
  return {
    accountId: "account-1",
    backupKey: btoa("x".repeat(32)),
    blobs,
    bucket: new FakeBucket() as unknown as R2Bucket,
    db: harness.db,
    directory: {
      recordOutbounds: () => Promise.resolve(),
      releaseSends: () => Promise.resolve(),
    } as unknown as DirectoryRpc,
    internal: OWNER,
    metrics: noMetrics,
    now: harness.clock.now,
    reachAccount: () => {
      throw new Error("no other Account in this test");
    },
    send,
    sendMime: new Map(),
    settings: harness.store.settings() as AccountSettings,
    store: harness.store,
    waitUntil: () => {},
    ...overrides,
  };
};

describe("an SMTP Submission's send job", () => {
  test("sends as the From Identity, and the sandbox still refuses an outside recipient", async () => {
    const harness = setup();
    const result = await harness.submit({
      mailFrom: null,
      rcptTo: [
        { email: "near@two.test", parameters: null },
        { email: "far@example.net", parameters: null },
      ],
    });
    const id = "submissionId" in result ? result.submissionId : "";
    const send = vi.fn((_from: string, recipient: string) =>
      Promise.resolve({ messageId: `<p-${recipient}>` })
    );
    await runJobs(
      context(harness, send, {
        sandboxDomains: () => Promise.resolve(["one.test", "two.test"]),
      })
    );
    expect(send.mock.calls.map((call) => [call[0], call[1]])).toEqual([
      ["support@two.test", "near@two.test"],
    ]);
    expect(harness.store.getSubmission(id)).toMatchObject({
      deliveryStatus: {
        "far@example.net": {
          delivered: "no",
          smtpReply:
            "550 5.7.1 Recipient outside the outbound sandbox (E_RECIPIENT_OUTSIDE_SANDBOX)",
        },
        "near@two.test": { delivered: "queued" },
      },
      finalized: true,
      settledAt: NOW,
    });
  });

  test("fails without a send when the bytes' From is not the Submission's Identity", async () => {
    const harness = setup();
    const result = await harness.submit();
    const id = "submissionId" in result ? result.submissionId : "";
    const send = vi.fn(() => Promise.resolve({ messageId: "<p>" }));
    await runJobs(
      context(
        harness,
        send,
        {},
        "From: me@one.test\r\nTo: a@example.net\r\nSubject: hi\r\n\r\nhello\r\n"
      )
    );
    expect(send).not.toHaveBeenCalled();
    expect(harness.store.getSubmission(id)).toMatchObject({
      deliveryStatus: {
        "a@example.net": {
          delivered: "no",
          smtpReply: "550 5.7.1 Sender not verified (E_SENDER_NOT_VERIFIED)",
        },
      },
      finalized: true,
    });
  });

  test("counts an MDN against the hourly cap MDN/send shares, and fails it past the cap", async () => {
    const harness = setup();
    const mdn =
      "From: support@two.test\r\nTo: a@example.net\r\nSubject: Read\r\nContent-Type: multipart/report; report-type=disposition-notification; boundary=b\r\n\r\n--b\r\nContent-Type: text/plain\r\n\r\nRead.\r\n--b--\r\n";
    const send = vi.fn((_from: string, recipient: string) =>
      Promise.resolve({ messageId: `<p-${recipient}>` })
    );
    const first = await harness.submit({
      rcptTo: [{ email: "a@example.net", parameters: null }],
    });
    await runJobs(context(harness, send, {}, mdn));
    expect(send).toHaveBeenCalledOnce();
    const firstId = "submissionId" in first ? first.submissionId : "";
    expect(harness.db.exec("SELECT submissionId FROM smtp_mdn_sent")).toEqual([
      { submissionId: Number(firstId) },
    ]);
    for (let i = 0; i < 49; i += 1) {
      harness.db.run(
        "INSERT INTO mdn_sent (emailId, at) VALUES (?, ?)",
        1000 + i,
        NOW
      );
    }
    const capped = await harness.submit({
      rcptTo: [{ email: "b@example.net", parameters: null }],
      submitKey: "k2",
    });
    await runJobs(context(harness, send, {}, mdn));
    expect(send).toHaveBeenCalledOnce();
    const cappedId = "submissionId" in capped ? capped.submissionId : "";
    expect(harness.store.getSubmission(cappedId)?.deliveryStatus).toEqual({
      "b@example.net": {
        delivered: "no",
        displayed: "unknown",
        smtpReply:
          "554 5.7.1 Hourly limit on read receipts reached (E_MDN_LIMIT_EXCEEDED)",
      },
    });
  });

  test("a prune that met its limit runs again in a minute", async () => {
    const harness = setup();
    for (let i = 0; i < 501; i += 1) {
      harness.db.run(
        "INSERT INTO submission_blobs (hash, size, refcount, deleteAfter) VALUES (?, 10, 1, NULL)",
        `old-${i}`
      );
      harness.db.run(
        `INSERT INTO submissions (origin, identityId, envelopeJson, recipientsJson, sendAt, createdAt,
           undoStatus, deliveryStatusJson, providerIdsJson, mimeHash, finalized, started,
           createdChange, updatedChange, settledAt)
         VALUES ('smtp', ?, '{}', '[]', 1, 1, 'final', '{}', '{}', ?, 1, 1, 0, 0, 1)`,
        Number(harness.me),
        `old-${i}`
      );
    }
    harness.db.run("DELETE FROM jobs");
    seedJobs(harness.db, NOW - DAY);
    harness.db.run("DELETE FROM jobs WHERE kind <> 'submission prune'");
    await runJobs(context(harness, () => Promise.reject(new Error("no send"))));
    expect(
      harness.db.exec("SELECT dueAt FROM jobs WHERE kind = 'submission prune'")
    ).toEqual([{ dueAt: NOW + 60_000 }]);
    expect(harness.db.exec("SELECT count(*) AS n FROM submissions")).toEqual([
      { n: 1 },
    ]);
  });

  test("is destroyed by the daily prune 7 days after its last reportable event", async () => {
    const harness = setup();
    const result = await harness.submit();
    const id = "submissionId" in result ? result.submissionId : "";
    harness.store.finalizeSubmission(id, true).unwrap();
    harness.db.run("DELETE FROM jobs");
    seedJobs(harness.db, NOW);
    harness.clock.now = NOW + 8 * DAY;
    await runJobs(
      context(harness, () => Promise.reject(new Error("no send")), {
        bucket: new FakeBucket() as unknown as R2Bucket,
      })
    );
    expect(harness.store.getSubmission(id)).toBeNull();
    expect(
      harness.db.exec("SELECT dueAt FROM jobs WHERE kind = 'submission prune'")
    ).toEqual([{ dueAt: harness.clock.now + DAY }]);
  });
});

const accept = async (harness: ReturnType<typeof setup>) => {
  await harness.submit({
    rcptTo: [{ email: "a@example.net", parameters: null }],
  });
  await runJobs(
    context(harness, (_from, recipient) =>
      Promise.resolve({ messageId: `<p-${recipient}>` })
    )
  );
};
/** The client's own Sent copy: an APPEND, or an Email/import (a `clientCopy` deliver). */
const storeSentCopy = (
  harness: ReturnType<typeof setup>,
  via: "append" | "import",
  messageId = "client-1@one.test"
): string => {
  const sent = harness.store.mailboxIdByRole("sent");
  const copy = record({
    blobHash: "sent-copy",
    messageId: [messageId],
    subject: "hi",
  });
  return via === "append"
    ? harness.store
        .appendIn(
          copy,
          sent,
          { deleted: false, keywords: ["$seen"] },
          { kind: "owner" },
          "lrswipkxte"
        )
        .unwrap().threadId
    : harness.store
        .deliver(copy, {
          clientCopy: true,
          keywords: ["$seen"],
          mailboxIds: [sent],
        })
        .unwrap().threadId;
};
/** The recipient's reply, which cites the provider's Message-ID, through inbound delivery. */
const deliverReply = (harness: ReturnType<typeof setup>): string =>
  harness.store
    .deliver(
      record({
        blobHash: "reply",
        inReplyTo: ["p-a@example.net"],
        messageId: ["reply-1@example.net"],
        references: ["p-a@example.net"],
        subject: "Re: hi",
      }),
      {
        inbound: true,
        keywords: [],
        mailboxIds: [harness.store.mailboxIdByRole("inbox")],
      }
    )
    .unwrap().threadId;

describe("reply threading of an SMTP Submission", () => {
  test.each(["append", "import"] as const)(
    "a reply joins the Sent copy's Thread when the copy arrives after acceptance (%s)",
    async (via) => {
      const harness = setup();
      await accept(harness);
      const threadId = storeSentCopy(harness, via);
      expect(deliverReply(harness)).toBe(threadId);
    }
  );

  test("a reply joins the Sent copy's Thread when the copy was APPENDed before acceptance", async () => {
    const harness = setup();
    const threadId = storeSentCopy(harness, "append");
    await accept(harness);
    expect(
      harness.db.exec(
        "SELECT threadId FROM thread_refs WHERE messageId = 'p-a@example.net'"
      )
    ).toEqual([{ threadId: Number(threadId) }]);
    expect(deliverReply(harness)).toBe(threadId);
  });

  test("links nothing to a copy whose Message-ID is not the Submission's, in either order", async () => {
    const before = setup();
    const early = storeSentCopy(before, "append", "other@one.test");
    await accept(before);
    const after = setup();
    await accept(after);
    const late = storeSentCopy(after, "append", "other@one.test");
    for (const [harness, threadId] of [
      [before, early],
      [after, late],
    ] as const) {
      expect(
        harness.db.exec(
          "SELECT 1 FROM thread_refs WHERE messageId = 'p-a@example.net'"
        )
      ).toEqual([]);
      expect(deliverReply(harness)).not.toBe(threadId);
    }
  });
});
