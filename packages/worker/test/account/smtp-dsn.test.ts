// An SMTP Submission's DSNs (RFC 3464): which outcomes each NOTIFY gets told, once per recipient and
// action, filed into the sending Account's Inbox with the message or its header returned, never for
// a null reverse path, with the storage limits and the events-off fallback.
import { parseAllowance } from "@cubby/jmap";
import { scanMessage } from "@cubby/mime";
import { CommandParser } from "@cubby/smtp";
import { openNodeDb } from "@cubby/sql/node";
import { AccountStore, migrate } from "@cubby/store";
import { afterEach, describe, expect, test, vi } from "vitest";

import { blobAccess } from "../../src/account/blobs";
import { runJobs } from "../../src/account/jobs";
import type { JobContext } from "../../src/account/jobs";
import { migrateAccount } from "../../src/account/persistence";
import type { Job } from "../../src/account/persistence";
import { updateSendEvent } from "../../src/account/send-job";
import { smtpSubmit } from "../../src/account/smtp";
import { smtpDsnJob } from "../../src/account/smtp-dsn";
import { cancelHeldSends, suspendSending } from "../../src/account/suspension";
import type {
  AccountSettings,
  InternalContext,
  SendEvent,
} from "../../src/contracts";
import type { Metrics } from "../../src/metrics/points";
import { SMTP_CONTRACT } from "../../src/smtp/ops";
import type { SmtpParameters } from "../../src/smtp/ops";
import { mailSmtpParameters, rcptSmtpParameters } from "../../src/smtp/params";
import { FakeBucket } from "../support/fake-bucket";

const NOW = Date.parse("2026-10-25T12:00:00Z");

const SETTINGS: AccountSettings = {
  addresses: ["support@two.test"],
  burstPerMinute: 50,
  canonicalHost: "mail.two.test",
  disabled: false,
  hold: false,
  junkRetentionDays: 30,
  outboundBudgetPerDay: 500,
  quotaHardBytes: 10_000_000,
  quotaSoftBytes: 9_000_000,
  sendingDomains: ["two.test"],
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

const SENT =
  "From: support@two.test\r\nTo: a@example.net\r\nSubject: café\r\n\r\nhello\r\n";

const opened: ReturnType<typeof openNodeDb>[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const db of opened.splice(0)) {
    db.close();
  }
});

interface Rcpt {
  email: string;
  parameters: SmtpParameters;
}

const setup = async (settings: Partial<AccountSettings> = {}) => {
  const db = openNodeDb();
  opened.push(db);
  migrate(db);
  migrateAccount(db);
  const clock = { now: NOW };
  vi.spyOn(Date, "now").mockImplementation(() => clock.now);
  const store = new AccountStore(db, { now: () => clock.now });
  store.initialize("account-1");
  store.writeSettings({ ...SETTINGS, ...settings });
  const identityId = store
    .createIdentity({ email: "support@two.test" })
    .unwrap();
  const bucket = new FakeBucket();
  const blobs = blobAccess(bucket as unknown as R2Bucket, "account-1");
  const sent = await blobs.storeMessage(new TextEncoder().encode(SENT));
  const counted: { outcome: string; value: number | undefined }[] = [];
  const metrics = {
    count: (point: { metric: string; outcome: string; value?: number }) => {
      if (point.metric === "dsns") {
        counted.push({ outcome: point.outcome, value: point.value });
      }
    },
  } as unknown as Metrics;
  const submit = async (
    rcptTo: Rcpt[],
    mailParameters: SmtpParameters = null,
    mailFrom: string | null = "support@two.test"
  ): Promise<string> => {
    const result = await smtpSubmit(
      {
        createdBy: null,
        ctx: OWNER,
        db,
        directory: {
          releaseSends: () => Promise.resolve(),
          reserveSends: () => Promise.resolve({ day: "2026-10-25", ok: true }),
        },
        marker: "marker",
        now: clock.now,
        settings: store.settings() as AccountSettings,
        store,
      },
      {
        contract: SMTP_CONTRACT,
        envelopeFrom: "support@two.test",
        identityId,
        mailFrom,
        mailParameters,
        messageId: null,
        mimeHash: sent.hash,
        op: "submit",
        rcptTo,
        size: sent.size,
        submitKey: `key-${crypto.randomUUID()}`,
      }
    );
    if (!("submissionId" in result)) {
      throw new Error("refused");
    }
    return result.submissionId;
  };
  const delivered: string[] = [];
  /** A job context of this Account sending through `send`. */
  const jobContext = (send: JobContext["send"]): JobContext => ({
    accountId: "account-1",
    backupKey: btoa("x".repeat(32)),
    blobs,
    bucket: bucket as unknown as R2Bucket,
    db,
    delivered: (emailId) => delivered.push(emailId),
    directory: {
      recordOutbounds: () => Promise.resolve(),
      releaseSends: () => Promise.resolve(),
    } as unknown as JobContext["directory"],
    internal: OWNER,
    metrics,
    now: clock.now,
    reachAccount: () => {
      throw new Error("no other Account");
    },
    send,
    sendMime: new Map(),
    settings: store.settings() as AccountSettings,
    store,
    waitUntil: () => {},
  });
  /** Runs the due jobs twice: the send job, then the DSN job it queued. */
  const run = async (
    send: JobContext["send"] = (_from, recipient) =>
      Promise.resolve({ messageId: `<p-${recipient}>` })
  ) => {
    await runJobs(jobContext(send));
    await runJobs(jobContext(send));
  };
  /** Every DSN filed, as text, oldest first. */
  const dsns = (): Promise<string[]> => {
    const rows = db.exec<{ blobHash: string }>(
      "SELECT blobHash FROM emails ORDER BY id"
    );
    return Promise.all(
      rows.map(async ({ blobHash }) =>
        new TextDecoder().decode(
          (await blobs.read(`b${blobHash}`)) ?? new Uint8Array()
        )
      )
    );
  };
  const event = (
    id: string,
    kind: SendEvent["kind"],
    recipient: string,
    detail: string | null = null
  ) => {
    clock.now += 1000;
    updateSendEvent(
      db,
      store,
      {
        at: clock.now,
        detail,
        kind,
        providerMessageId: `<p-${recipient}>`,
        recipient,
      },
      id
    );
  };
  return {
    blobs,
    clock,
    counted,
    db,
    delivered,
    dsns,
    event,
    jobContext,
    run,
    store,
    submit,
  };
};

/** Fails every send permanently with `code`. */
const refusing =
  (code: string): JobContext["send"] =>
  () =>
    Promise.reject(Object.assign(new Error("refused"), { code }));

const actions = (dsn: string): string[] =>
  [...dsn.matchAll(/^Action: (?<a>\w+)/gmu)].map((m) => m.groups?.a ?? "");

describe("an SMTP Submission's DSNs", () => {
  test("a failure is told to NOTIFY absent and FAILURE, never to NEVER or SUCCESS alone, in one DSN", async () => {
    const h = await setup();
    await h.submit([
      { email: "absent@example.net", parameters: null },
      { email: "failure@example.net", parameters: { NOTIFY: "FAILURE" } },
      { email: "never@example.net", parameters: { NOTIFY: "NEVER" } },
      { email: "success@example.net", parameters: { NOTIFY: "SUCCESS" } },
    ]);
    await h.run(refusing("E_CONTENT_TOO_LARGE"));
    const [dsn, ...more] = await h.dsns();
    expect(more).toEqual([]);
    expect(dsn).toContain("Subject: Delivery Status Notification (Failure)");
    expect(dsn).toContain(
      'From: "Mail Delivery System" <mailer-daemon@two.test>'
    );
    expect(dsn).toContain("To: <support@two.test>");
    expect(dsn).toContain("Reporting-MTA: dns; mail.two.test");
    expect(dsn).toContain("Arrival-Date: Sun, 25 Oct 2026 12:00:00 +0000");
    expect(
      [...(dsn ?? "").matchAll(/^Final-Recipient: rfc822; (?<r>\S+)/gmu)].map(
        (m) => m.groups?.r
      )
    ).toEqual(["absent@example.net", "failure@example.net"]);
    expect(dsn).toContain("Status: 5.3.4");
    expect(dsn).toContain(
      "Diagnostic-Code: X-cubby; 552 5.3.4 Message too big (E_CONTENT_TOO_LARGE)"
    );
    expect(h.counted).toEqual([{ outcome: "filed", value: 2 }]);
  });

  test("files into the Inbox without Sieve, as new mail, and parses back as a delivery-status report", async () => {
    const h = await setup();
    await h.submit([{ email: "a@example.net", parameters: null }]);
    await h.run(refusing("E_HEADER_NOT_ALLOWED"));
    const [email] = h.db.exec<{ id: number }>("SELECT id FROM emails");
    const view = h.store.getEmail(String(email?.id));
    expect(view?.mailboxIds).toEqual([h.store.mailboxIdByRole("inbox")]);
    const [dsn = ""] = await h.dsns();
    const { root } = scanMessage(new TextEncoder().encode(dsn));
    expect(root.subParts?.map((part) => part.type)).toEqual([
      "text/plain",
      "message/delivery-status",
      "text/rfc822-headers",
    ]);
    expect(dsn).toContain("Auto-Submitted: auto-replied");
  });

  test("a delivery is relayed at the delivered event for SUCCESS only, once however often it repeats", async () => {
    const h = await setup();
    const id = await h.submit([
      { email: "s@example.net", parameters: { NOTIFY: "SUCCESS" } },
      { email: "f@example.net", parameters: null },
    ]);
    await h.run();
    expect(await h.dsns()).toEqual([]);
    h.event(id, "delivered", "s@example.net", "250 2.0.0 Ok: queued as X1");
    h.event(id, "delivered", "f@example.net");
    await h.run();
    h.event(id, "delivered", "s@example.net", "250 2.0.0 Ok: queued as X1");
    await h.run();
    const [dsn, ...more] = await h.dsns();
    expect(more).toEqual([]);
    expect(actions(dsn ?? "")).toEqual(["relayed"]);
    expect(dsn).toContain("Subject: Delivery Status Notification (Success)");
    expect(dsn).toContain("Diagnostic-Code: smtp; 250 2.0.0 Ok: queued as X1");
  });

  test("a deferral is delayed once and only when asked; the bounce after it is failed", async () => {
    const h = await setup();
    const id = await h.submit([
      { email: "d@example.net", parameters: { NOTIFY: "DELAY,FAILURE" } },
      { email: "f@example.net", parameters: { NOTIFY: "FAILURE" } },
    ]);
    await h.run();
    h.event(id, "deferred", "d@example.net");
    h.event(id, "deferred", "f@example.net");
    await h.run();
    h.event(id, "deferred", "d@example.net", "421 4.4.2 Timed out");
    await h.run();
    h.event(id, "bounced", "d@example.net", "550 5.1.1 No such user");
    await h.run();
    const filed = await h.dsns();
    expect(filed.map(actions)).toEqual([["delayed"], ["failed"]]);
    expect(filed[0]).toContain("Status: 4.0.0");
    expect(filed[0]).toContain(
      "Diagnostic-Code: X-cubby; 451 4.0.0 Delivery deferred, retrying"
    );
    expect(filed[1]).toContain("Status: 5.1.1");
    expect(filed[1]).toContain("Diagnostic-Code: smtp; 550 5.1.1 No such user");
  });

  test("a retry the provider asks for is delayed when DELAY was asked", async () => {
    const h = await setup();
    await h.submit([
      { email: "d@example.net", parameters: { NOTIFY: "DELAY" } },
    ]);
    await h.run(refusing("E_RATE_LIMIT_EXCEEDED"));
    const [dsn] = await h.dsns();
    expect(actions(dsn ?? "")).toEqual(["delayed"]);
    expect(dsn).toContain("Status: 4.7.0");
  });

  test("with events off, SUCCESS is relayed when Email Sending accepts the recipient", async () => {
    const h = await setup({ outboundEvents: false });
    await h.submit([
      { email: "s@example.net", parameters: { NOTIFY: "SUCCESS" } },
    ]);
    await h.run();
    const [dsn] = await h.dsns();
    expect(actions(dsn ?? "")).toEqual(["relayed"]);
    expect(dsn).toContain("Status: 2.0.0");
  });

  test("a null reverse path never gets one, whatever the outcome", async () => {
    const h = await setup();
    await h.submit(
      [{ email: "a@example.net", parameters: { NOTIFY: "FAILURE" } }],
      null,
      null
    );
    await h.run(refusing("E_CONTENT_TOO_LARGE"));
    expect(await h.dsns()).toEqual([]);
    expect(h.db.exec("SELECT 1 FROM jobs WHERE kind = 'smtp dsn'")).toEqual([]);
  });

  test("echoes ENVID and ORCPT xtext-decoded, and honours NOTIFY, from the SMTP parser's own output", async () => {
    const h = await setup();
    const parser = new CommandParser();
    parser.push(
      new TextEncoder().encode(
        [
          "MAIL FROM:<support@two.test> RET=FULL ENVID=QQ+2B314+3D159",
          "RCPT TO:<a@example.net> NOTIFY=FAILURE,DELAY ORCPT=RFC822;A+2Btag@example.net",
          "RCPT TO:<b@example.net> NOTIFY=SUCCESS",
          "",
        ].join("\r\n")
      )
    );
    const commands = [parser.next(), parser.next(), parser.next()].map(
      (event) => (event?.kind === "command" ? event.command : null)
    );
    const [mail, ...rcpts] = commands;
    if (mail?.verb !== "MAIL") {
      throw new Error("no MAIL");
    }
    await h.submit(
      rcpts.map((rcpt) => {
        if (rcpt?.verb !== "RCPT") {
          throw new Error("no RCPT");
        }
        return {
          email: rcpt.to,
          parameters: rcptSmtpParameters(rcpt.parameters),
        };
      }),
      mailSmtpParameters(mail.parameters)
    );
    await h.run(refusing("E_RATE_LIMIT_EXCEEDED"));
    const [dsn] = await h.dsns();
    expect(actions(dsn ?? "")).toEqual(["delayed"]);
    expect(dsn).toContain("Original-Envelope-Id: QQ+314=159");
    expect(dsn).toContain("Original-Recipient: RFC822;A+tag@example.net");
    expect(dsn).toContain("Final-Recipient: rfc822; a@example.net");
  });

  test("RET=FULL returns the whole message, HDRS and the default its header", async () => {
    const h = await setup();
    await h.submit([{ email: "a@example.net", parameters: null }], {
      RET: "FULL",
    });
    await h.submit([{ email: "b@example.net", parameters: null }], {
      RET: "HDRS",
    });
    await h.run(refusing("E_CONTENT_TOO_LARGE"));
    const [full, hdrs] = await h.dsns();
    expect(full).toContain(
      "Content-Type: message/rfc822\r\nContent-Transfer-Encoding: 8bit\r\n\r\nFrom: support@two.test"
    );
    expect(full).toContain("hello");
    expect(hdrs).toContain("Content-Type: text/rfc822-headers");
    expect(hdrs).not.toContain("hello");
  });

  test("past the soft limit RET=FULL returns the header; past the hard limit the DSN is dropped and counted", async () => {
    const h = await setup();
    const used = h.store.usedBytes();
    h.store.writeSettings({
      ...(h.store.settings() as AccountSettings),
      quotaHardBytes: used + 20_000,
      quotaSoftBytes: used + 10,
    });
    await h.submit([{ email: "a@example.net", parameters: null }], {
      RET: "FULL",
    });
    await h.run(refusing("E_CONTENT_TOO_LARGE"));
    const [soft] = await h.dsns();
    expect(soft).toContain("Content-Type: text/rfc822-headers");
    h.store.writeSettings({
      ...(h.store.settings() as AccountSettings),
      quotaHardBytes: h.store.usedBytes() + 10,
    });
    const id = await h.submit([{ email: "b@example.net", parameters: null }]);
    await h.run(refusing("E_CONTENT_TOO_LARGE"));
    expect(await h.dsns()).toHaveLength(1);
    expect(h.counted).toEqual([
      { outcome: "filed", value: 1 },
      { outcome: "dropped", value: 1 },
    ]);
    // Dropped is told: no retry files it later.
    expect(
      h.store.getSubmission(id)?.deliveryStatus["b@example.net"]
    ).toMatchObject({ reported: ["failed"] });
  });

  test("files as new mail for email push, and returns the whole message only in the first DSN", async () => {
    const h = await setup();
    const id = await h.submit(
      [
        { email: "a@example.net", parameters: { NOTIFY: "SUCCESS" } },
        { email: "b@example.net", parameters: null },
      ],
      { RET: "FULL" }
    );
    await h.run((_from, recipient) =>
      recipient === "b@example.net"
        ? Promise.reject(
            Object.assign(new Error("x"), { code: "E_CONTENT_TOO_LARGE" })
          )
        : Promise.resolve({ messageId: `<p-${recipient}>` })
    );
    h.event(id, "delivered", "a@example.net");
    await h.run();
    const [first, second] = await h.dsns();
    expect(first).toContain("Content-Type: message/rfc822");
    expect(second).toContain("Content-Type: text/rfc822-headers");
    expect(second).not.toContain("hello");
    expect(h.delivered).toEqual(
      h.db
        .exec<{ id: number }>("SELECT id FROM emails ORDER BY id")
        .map((row) => String(row.id))
    );
  });

  test("runs again at once when a report came due while its DSN was built", async () => {
    const h = await setup();
    const id = await h.submit([
      { email: "a@example.net", parameters: null },
      { email: "b@example.net", parameters: null },
    ]);
    const failed = {
      delivered: "no",
      displayed: "unknown",
      smtpReply: "550 5.7.1 Recipient suppressed (E_RECIPIENT_SUPPRESSED)",
    };
    h.store
      .updateSubmission(id, { deliveryStatus: { "a@example.net": failed } })
      .unwrap();
    const context = h.jobContext(() => Promise.reject(new Error("no send")));
    const storeMessage = context.blobs.storeMessage.bind(context.blobs);
    context.blobs = {
      ...context.blobs,
      storeMessage: (raw, options) => {
        h.store
          .updateSubmission(id, {
            deliveryStatus: {
              "a@example.net": failed,
              "b@example.net": failed,
            },
          })
          .unwrap();
        return storeMessage(raw, options);
      },
    };
    const [job] = h.db.exec<Job>("SELECT * FROM jobs WHERE kind = 'smtp dsn'");
    expect(job && (await smtpDsnJob(context, job, parseAllowance()))).toBe(0);
    expect(
      job &&
        (await smtpDsnJob(
          h.jobContext(() => Promise.reject(new Error("no"))),
          job,
          parseAllowance()
        ))
    ).toBeNull();
    const filed = await h.dsns();
    expect(filed.map(actions)).toEqual([["failed"], ["failed"]]);
  });

  test("a revoked Grant's cancel says the sender's access was revoked", async () => {
    const h = await setup();
    const { id } = h.store
      .createSubmission({
        createdBy: "user-2",
        emailId: null,
        envelope: {
          mailFrom: { email: "support@two.test", parameters: null },
          rcptTo: [{ email: "a@example.net", parameters: null }],
        },
        holdUntil: h.clock.now + 3_600_000,
        identityId: h.store.listIdentities()[0]?.id ?? "",
        mimeHash: "held",
        mimeSize: 10,
        origin: "smtp",
        recipients: ["a@example.net"],
        threadId: null,
        undoWindowSeconds: 0,
      })
      .unwrap();
    cancelHeldSends(h.db, h.store, "user-2", h.clock.now + 1, h.clock.now);
    expect(h.store.getSubmission(id)?.deliveryStatus).toMatchObject({
      "a@example.net": {
        delivered: "no",
        smtpReply: "550 5.7.1 Sending access revoked (E_SENDING_REVOKED)",
      },
    });
  });

  test("a suspension fails the recipients not yet sent, and the DSN says so", async () => {
    const h = await setup();
    await h.submit([{ email: "a@example.net", parameters: null }]);
    suspendSending(h.db, h.store, "outboundRisk", h.clock.now);
    await h.run(refusing("E_CONTENT_TOO_LARGE"));
    const [dsn] = await h.dsns();
    expect(dsn).toContain(
      "Diagnostic-Code: X-cubby; 550 5.7.1 Sending suspended (E_SENDING_SUSPENDED)"
    );
  });
});
