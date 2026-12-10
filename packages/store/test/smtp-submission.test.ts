// SMTP Submissions in the store: the `submitKey` that answers a client's retry, the client's
// Message-ID, the hard quota, and the 7-day retention after the last reportable event.
import { describe, expect, test } from "vitest";

import type { SubmissionInput } from "../src/submission/submission-store";
import { record } from "./fixtures";
import { DAY, setup } from "./helpers";

const MINUTE = 60_000;

const context = () => {
  const harness = setup();
  const identityId = harness.store
    .createIdentity({ email: "me@example.test" })
    .unwrap();
  harness.sound();
  let made = 0;
  const input = (overrides: Partial<SubmissionInput> = {}): SubmissionInput => {
    made += 1;
    return {
      emailId: null,
      envelope: { mailFrom: { email: "me@example.test", parameters: null } },
      holdUntil: null,
      identityId,
      messageId: `m${made}@client.example`,
      mimeHash: `smtp-${made}`,
      mimeSize: 100,
      origin: "smtp",
      recipients: ["a@example.net", "b@example.net"],
      threadId: null,
      undoWindowSeconds: 0,
      ...overrides,
    };
  };
  const count = (sql: string) =>
    harness.db.exec<{ n: number }>(`SELECT count(*) AS n FROM ${sql}`)[0]?.n;
  return { ...harness, count, identityId, input };
};

describe("an SMTP Submission's submitKey", () => {
  test("answers a retry within 15 minutes with the first Submission, writing nothing", () => {
    const { clock, count, input, sound, store } = context();
    const first = store.createSubmission(input({ submitKey: "k" })).unwrap();
    expect(first.duplicate).toBeUndefined();
    clock.now += 14 * MINUTE;
    expect(store.submissionByKey("k")).toBe(first.id);
    // Its own send_log rows would leave no burst budget for a second send.
    store.writeSettings({ ...store.settings(), burstPerMinute: 2 });
    const retry = store.createSubmission(input({ submitKey: "k" })).unwrap();
    sound();
    expect(retry).toMatchObject({ duplicate: true, id: first.id });
    expect(count("submissions")).toBe(1);
    expect(count("jobs WHERE kind = 'send'")).toBe(1);
    expect(count("send_log")).toBe(2);
    expect(store.getSubmission(first.id)?.messageId).toBe("m1@client.example");
  });

  test("is a new Submission after 15 minutes, and the old holder's key is cleared", () => {
    const { clock, db, input, sound, store } = context();
    const first = store.createSubmission(input({ submitKey: "k" })).unwrap();
    sound();
    clock.now += 15 * MINUTE;
    expect(store.submissionByKey("k")).toBeNull();
    const second = store.createSubmission(input({ submitKey: "k" })).unwrap();
    sound();
    expect(second.duplicate).toBeUndefined();
    expect(second.id).not.toBe(first.id);
    expect(
      db.exec("SELECT id, submitKey FROM submissions ORDER BY id")
    ).toEqual([
      { id: Number(first.id), submitKey: null },
      { id: Number(second.id), submitKey: "k" },
    ]);
  });

  test("is SMTP's only: a JMAP Submission with one is refused", () => {
    const { input, store } = context();
    expect(
      store.createSubmission(
        input({ emailId: "1", origin: "jmap", submitKey: "k", threadId: "1" })
      )
    ).toMatchObject({ error: { _tag: "invalidProperties" } });
  });
});

describe("an SMTP Submission's quota", () => {
  test("is refused past the hard limit, as its MIME counts against it", () => {
    const { input, store } = context();
    store.writeSettings({
      ...store.settings(),
      quotaHardBytes: store.usedBytes() + 99,
      quotaSoftBytes: 0,
    });
    expect(store.createSubmission(input())).toMatchObject({
      error: { _tag: "overQuota" },
    });
  });

  test("counts MIME the Account already holds once", () => {
    const { input, sound, store } = context();
    store.createSubmission(input({ mimeHash: "same" })).unwrap();
    sound();
    store.writeSettings({
      ...store.settings(),
      quotaHardBytes: store.usedBytes() + 50,
    });
    expect(store.createSubmission(input({ mimeHash: "same" })).isOk()).toBe(
      true
    );
  });
});

describe("SMTP retention", () => {
  test("destroys a finalized Submission 7 days after its last reportable event", () => {
    const { clock, db, input, sound, store } = context();
    const { id } = store.createSubmission(input({ submitKey: "k" })).unwrap();
    expect(store.getSubmission(id)?.settledAt).toBeNull();
    store.finalizeSubmission(id, true).unwrap();
    expect(store.getSubmission(id)?.settledAt).toBe(clock.now);
    // A late event, such as a bounce, moves the start of the 7 days.
    clock.now += 3 * DAY;
    store
      .updateSubmission(id, {
        deliveryStatus: {
          "a@example.net": { delivered: "no", smtpReply: "554 5.0.0 Bounced" },
        },
      })
      .unwrap();
    expect(store.getSubmission(id)?.settledAt).toBe(clock.now);
    clock.now += 7 * DAY - 1;
    expect(store.pruneSmtpSubmissions()).toBe(0);
    // Past the key's window the prune already cleared it.
    expect(store.submissionByKey("k", 0)).toBeNull();
    clock.now += 2;
    expect(store.pruneSmtpSubmissions()).toBe(1);
    sound();
    expect(store.getSubmission(id)).toBeNull();
    expect(
      db.exec("SELECT refcount, deleteAfter FROM submission_blobs")
    ).toEqual([{ deleteAfter: clock.now + 7 * DAY, refcount: 0 }]);
  });

  test("destroys a force-canceled Submission (a suspension or revoked Grant) 7 days after", () => {
    const { clock, db, input, sound, store } = context();
    const { id } = store.createSubmission(input()).unwrap();
    sound();
    store.forceCancelSubmission(id).unwrap();
    sound();
    expect(store.getSubmission(id)?.settledAt).toBe(clock.now);
    clock.now += 7 * DAY + 1;
    expect(store.pruneSmtpSubmissions()).toBe(1);
    sound();
    expect(db.exec("SELECT refcount FROM submission_blobs")).toEqual([
      { refcount: 0 },
    ]);
  });

  test("removes the queued release of a reservation the Submission already released", () => {
    const { clock, db, input, sound, store } = context();
    const { id } = store.createSubmission(input()).unwrap();
    sound();
    store.finalizeSubmission(id, false).unwrap();
    sound();
    db.run(
      "UPDATE submissions SET reservationReleased = 1 WHERE id = ?",
      Number(id)
    );
    for (const submissionId of [id, "999"]) {
      db.run(
        "INSERT INTO jobs (kind, dueAt, payloadJson) VALUES ('release reservation', 0, ?)",
        JSON.stringify({ count: 2, domain: "example.test", submissionId })
      );
    }
    clock.now += 8 * DAY;
    expect(store.pruneSmtpSubmissions()).toBe(1);
    expect(
      db.exec(
        "SELECT json_extract(payloadJson, '$.submissionId') AS id FROM jobs WHERE kind = 'release reservation'"
      )
    ).toEqual([{ id: "999" }]);
  });

  test("keeps an unfinalized SMTP Submission, and prunes at most the limit per run", () => {
    const { clock, count, input, sound, store } = context();
    const pending = store.createSubmission(input()).unwrap().id;
    sound();
    for (let i = 0; i < 3; i += 1) {
      const { id } = store.createSubmission(input()).unwrap();
      sound();
      store.finalizeSubmission(id, false).unwrap();
      sound();
    }
    clock.now += 8 * DAY;
    expect(store.pruneSmtpSubmissions(clock.now, 2)).toBe(2);
    sound();
    expect(store.pruneSmtpSubmissions(clock.now, 2)).toBe(1);
    sound();
    expect(count("submissions")).toBe(1);
    expect(store.getSubmission(pending)).not.toBeNull();
  });
});

describe("an MDN sent over SMTP", () => {
  test("counts once against the hourly cap MDN/send shares", () => {
    const { db, store } = context();
    expect(store.recordSmtpMdn("1").isOk()).toBe(true);
    expect(store.recordSmtpMdn("1").isOk()).toBe(true);
    expect(db.exec("SELECT submissionId FROM smtp_mdn_sent")).toEqual([
      { submissionId: 1 },
    ]);
    for (let i = 0; i < 49; i += 1) {
      db.run(
        "INSERT INTO mdn_sent (emailId, at) VALUES (?, ?)",
        100 + i,
        Date.parse("2026-10-01T00:00:00.000Z")
      );
    }
    expect(store.recordSmtpMdn("2")).toMatchObject({
      error: { _tag: "rateLimit" },
    });
  });
});

describe("an SMTP Submission's DSN job", () => {
  const FAILED = {
    delivered: "no",
    displayed: "unknown",
    smtpReply: "550 5.7.1 Recipient suppressed",
  };
  const ACCEPTED = {
    delivered: "queued",
    displayed: "unknown",
    smtpReply: "250 2.0.0 Accepted for delivery",
  };
  const DSN_JOBS = "jobs WHERE kind = 'smtp dsn'";

  test("is queued once per Submission by the updates that settle a recipient, and keeps what was reported", () => {
    const { count, input, sound, store } = context();
    const { id } = store.createSubmission(input()).unwrap();
    store
      .updateSubmission(id, { deliveryStatus: { "a@example.net": ACCEPTED } })
      .unwrap();
    expect(count(DSN_JOBS)).toBe(0);
    store
      .updateSubmission(id, { deliveryStatus: { "a@example.net": FAILED } })
      .unwrap();
    store
      .updateSubmission(id, {
        deliveryStatus: { "a@example.net": FAILED, "b@example.net": FAILED },
      })
      .unwrap();
    expect(count(DSN_JOBS)).toBe(1);
    store.recordDsnReported(id, [
      { action: "failed", recipient: "a@example.net" },
    ]);
    // The send job and the events write whole entries without `reported`; the store keeps it.
    store
      .updateSubmission(id, {
        deliveryStatus: {
          "a@example.net": { ...FAILED, smtpReply: "554 5.0.0 Bounced" },
          "b@example.net": FAILED,
        },
      })
      .unwrap();
    sound();
    expect(store.getSubmission(id)?.deliveryStatus["a@example.net"]).toEqual({
      ...FAILED,
      reported: ["failed"],
      smtpReply: "554 5.0.0 Bounced",
    });
  });

  test("is never queued for a null reverse path or a NOTIFY=NEVER recipient", () => {
    const { count, input, store } = context();
    const nullPath = store
      .createSubmission(
        input({
          envelope: {
            mailFrom: { email: "me@example.test", parameters: null },
            nullReversePath: true,
          },
        })
      )
      .unwrap();
    const never = store
      .createSubmission(
        input({
          envelope: {
            mailFrom: { email: "me@example.test", parameters: null },
            rcptTo: [
              { email: "a@example.net", parameters: { NOTIFY: "NEVER" } },
            ],
          },
          recipients: ["a@example.net"],
        })
      )
      .unwrap();
    for (const { id } of [nullPath, never]) {
      store
        .updateSubmission(id, { deliveryStatus: { "a@example.net": FAILED } })
        .unwrap();
    }
    expect(count(DSN_JOBS)).toBe(0);
  });

  test("a forced cancel fails the recipients not yet accepted with its reply and queues their DSN", () => {
    const { count, input, sound, store } = context();
    const { id } = store.createSubmission(input()).unwrap();
    store
      .updateSubmission(id, {
        deliveryStatus: { "a@example.net": ACCEPTED },
        providerIds: { "a@example.net": "<p>" },
      })
      .unwrap();
    store.forceCancelSubmission(id, "550 5.7.1 Sending suspended").unwrap();
    sound();
    expect(store.getSubmission(id)?.deliveryStatus).toEqual({
      "a@example.net": ACCEPTED,
      "b@example.net": {
        delivered: "no",
        displayed: "unknown",
        smtpReply: "550 5.7.1 Sending suspended",
      },
    });
    expect(count(DSN_JOBS)).toBe(1);
  });
});

/** The Emails in the Mailbox `sent`. */
const sentEmails = (db: ReturnType<typeof context>["db"], sent: string) =>
  db
    .exec<{ emailId: number }>(
      "SELECT emailId FROM memberships WHERE mailboxId = ?",
      Number(sent)
    )
    .map((row) => String(row.emailId));

describe("a Shared Account's Sent copy (ADR 0068)", () => {
  test("is a read Email of the Submission's blob in Sent, counted once, made with the Submission", () => {
    const { count, db, input, role, sound, store } = context();
    const used = store.usedBytes();
    const sentCopy = record({ blobHash: "smtp-copy", size: 100 });
    const made = store
      .createSubmission(
        input({ mimeHash: "smtp-copy", sentCopy, submitKey: "k" })
      )
      .unwrap();
    sound();
    const [email = ""] = sentEmails(db, role("sent"));
    expect(store.getEmail(email)).toMatchObject({
      blobHash: "smtp-copy",
      keywords: ["$seen"],
      mailboxIds: [role("sent")],
    });
    expect(store.usedBytes()).toBe(used + 100);
    // A retry answered by its submitKey files no second copy.
    expect(
      store
        .createSubmission(
          input({ mimeHash: "smtp-copy", sentCopy, submitKey: "k" })
        )
        .unwrap()
    ).toMatchObject({ duplicate: true, id: made.id });
    expect(count("emails")).toBe(1);
    // The Submission's retention ends; the copy keeps its blob.
    store.finalizeSubmission(made.id, true).unwrap();
    store.pruneSmtpSubmissions(Number.MAX_SAFE_INTEGER);
    sound();
    expect(count("submissions")).toBe(0);
    expect(store.getEmail(email)?.blobHash).toBe("smtp-copy");
    expect(db.exec("SELECT refcount FROM blobs")).toEqual([{ refcount: 1 }]);
    expect(store.usedBytes()).toBe(used + 100);
  });

  test("is not filed for a refused Submission, nor for a record of other bytes", () => {
    const { count, input, store } = context();
    const hard = store.settings().quotaHardBytes;
    store.writeSettings({
      ...store.settings(),
      quotaHardBytes: store.usedBytes() + 99,
      quotaSoftBytes: 0,
    });
    expect(
      store.createSubmission(
        input({ mimeHash: "a", sentCopy: record({ blobHash: "a", size: 100 }) })
      )
    ).toMatchObject({ error: { _tag: "overQuota" } });
    store.writeSettings({ ...store.settings(), quotaHardBytes: hard });
    store
      .createSubmission(
        input({ mimeHash: "b", sentCopy: record({ blobHash: "c", size: 100 }) })
      )
      .unwrap();
    expect(count("emails")).toBe(0);
  });
});
