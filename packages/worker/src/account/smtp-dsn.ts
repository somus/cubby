// The `smtp dsn` job: an SMTP Submission's due DSN (RFC 3464), filed into the Inbox of the Account
// that sent it, without Sieve or spam scoring (ADR 0037). The store queues it from every
// change that settles a recipient and says what is due (`dueDsnReports`); the commit that files the
// DSN records what it reported, so no action is told twice.
import { takeParse } from "@cubby/jmap";
import type { ParseAllowance } from "@cubby/jmap";
import { buildDsn, parseDelivery } from "@cubby/mime";
import type { DsnRecipient } from "@cubby/mime";
import { dsnEnvelope, dueDsnReports } from "@cubby/store";
import type { DsnStatus, DueReport, SubmissionView } from "@cubby/store";

import { sha256Base32 } from "../encoding";
import type { JobContext } from "./jobs";
import { HOUR, WAITS } from "./persistence";
import type { Job } from "./persistence";
import { storedHeader, syntheticReply } from "./send";
import { SYNTHETIC_EVENT_REPLIES } from "./send-job";

const REPLY = /^\d{3} (?<status>[245]\.\d{1,3}\.\d{1,3})\b/u;

/** RFC 3463's class of each action. */
const CLASS = { delayed: "4", failed: "5", relayed: "2" } as const;

const PHRASE = {
  delayed: "delivery is delayed; the mail system is still trying",
  failed: "could not be delivered",
  relayed: "was handed on for delivery",
} as const;

/** A recipient's group: Status from its reply when the class fits the action, else X.0.0. */
const recipientFields = (report: DueReport): DsnRecipient => {
  const { smtpReply } = report.status;
  const status = REPLY.exec(smtpReply)?.groups?.status;
  const cls = CLASS[report.action];
  return {
    action: report.action,
    // Only a remote server's or the provider's text is `smtp`; a reply Cubby wrote is its own.
    diagnosticCode: REPLY.test(smtpReply)
      ? {
          text: smtpReply,
          type: syntheticReply(smtpReply, SYNTHETIC_EVENT_REPLIES)
            ? "X-cubby"
            : "smtp",
        }
      : null,
    finalRecipient: report.recipient,
    originalRecipient: report.orcpt,
    remoteMta: null,
    status: status?.startsWith(cls) ? status : `${cls}.0.0`,
  };
};

const subjectOf = (reports: readonly DueReport[]): string => {
  const actions = new Set(reports.map((report) => report.action));
  if (actions.has("failed")) {
    return "Delivery Status Notification (Failure)";
  }
  return actions.has("delayed")
    ? "Delivery Status Notification (Delay)"
    : "Delivery Status Notification (Success)";
};

/**
 * What the DSN returns (RFC 3461 §4.3): RET=FULL the whole message while it fits within the soft
 * storage limit, else its header; nothing once the MIME is gone.
 */
const returnedPart = async (
  context: JobContext,
  submission: SubmissionView,
  full: boolean
): Promise<{ kind: "message" | "headers"; bytes: Uint8Array } | null> => {
  const bytes = full
    ? await context.blobs.read(`b${submission.mimeHash}`)
    : await storedHeader(context.blobs, submission.mimeHash);
  return bytes ? { bytes, kind: full ? "message" : "headers" } : null;
};

const sender = (submission: SubmissionView): string =>
  (submission.envelope as { mailFrom: { email: string } }).mailFrom.email;

const buildFor = async (
  context: JobContext,
  submission: SubmissionView,
  due: readonly DueReport[]
): Promise<Uint8Array> => {
  const { settings, store, now } = context;
  const to = sender(submission);
  const domain = to.slice(to.lastIndexOf("@") + 1);
  const { envid, ret } = dsnEnvelope(submission.envelope);
  // The whole message goes back in a Submission's first DSN only; later ones return its header.
  const first = Object.values(submission.deliveryStatus).every(
    (entry) => !(entry as DsnStatus).reported?.length
  );
  const full =
    ret === "FULL" &&
    first &&
    store.usedBytes() + submission.mimeSize <= settings.quotaSoftBytes;
  const host = settings.canonicalHost ?? domain;
  return buildDsn({
    arrivalDate: new Date(submission.createdAt),
    boundary: `dsn-${crypto.randomUUID()}`,
    date: new Date(now),
    envelopeId: envid,
    from: { email: `mailer-daemon@${domain}`, name: "Mail Delivery System" },
    messageId: `${crypto.randomUUID()}@${domain}`,
    recipients: due.map(recipientFields),
    reportingMta: host,
    returned: await returnedPart(context, submission, full),
    subject: subjectOf(due),
    textBody: [
      `This is the mail system at ${host}.`,
      "",
      `Your message submitted ${new Date(submission.createdAt).toUTCString()}:`,
      "",
      ...due.map(
        (report) =>
          `<${report.recipient}>: ${PHRASE[report.action]}. ${report.status.smtpReply}`
      ),
      "",
    ].join("\n"),
    to,
  });
};

/**
 * Runs again now when a report came due while this one was built (the job queued nothing new, as
 * it was still queued itself), else is done.
 */
const stillDue = (context: JobContext, submissionId: string): 0 | null => {
  const submission = context.store.getSubmission(submissionId);
  return submission &&
    dueDsnReports(submission, context.settings.outboundEvents !== false)
      .length > 0
    ? 0
    : null;
};

export const smtpDsnJob = async (
  context: JobContext,
  job: Job,
  parses: ParseAllowance
): Promise<0 | null | typeof WAITS> => {
  const { db, store, settings, now, metrics, accountId } = context;
  const { submissionId } = JSON.parse(job.payloadJson) as {
    submissionId: string;
  };
  const submission = store.getSubmission(submissionId);
  const due = submission
    ? dueDsnReports(submission, settings.outboundEvents !== false)
    : [];
  if (!submission || due.length === 0) {
    return null;
  }
  const raw = await buildFor(context, submission, due);
  // Parsed and stored within the alarm's allowance (ADR 0050); else the job waits in its place.
  if (takeParse(parses, raw.byteLength, true) === null) {
    return WAITS;
  }
  const count = (outcome: "filed" | "dropped") => {
    metrics.count({ accountId, metric: "dsns", outcome, value: due.length });
    console.log(
      JSON.stringify({
        accountId,
        outcome: outcome === "filed" ? "dsnFiled" : "dsnDropped",
        recipients: due.length,
        requestId: context.internal.requestId,
        submissionId,
      })
    );
  };
  if (store.usedBytes() + raw.byteLength > settings.quotaHardBytes) {
    store.recordDsnReported(submissionId, due);
    count("dropped");
    return stillDue(context, submissionId);
  }
  // As inbound delivery: the R2 write comes first (ADR 0005), its cleanup registered before it.
  const hash = await sha256Base32(raw);
  store.retainUnreferencedBlob(hash, raw.byteLength, Date.now() + HOUR);
  await context.blobs.storeMessage(raw);
  const record = parseDelivery(
    raw,
    { from: null, to: sender(submission) },
    hash,
    new Date(now).toISOString(),
    { trustAuth: false }
  );
  const filed = db.transaction(() => {
    const outcome = store
      .deliver(record, {
        clampKeywords: true,
        inbound: true,
        keywords: [],
        mailboxIds: [store.mailboxIdByRole("inbox")],
      })
      .unwrap();
    store.recordDsnReported(submissionId, due);
    return outcome;
  });
  if (filed.created) {
    context.delivered?.(filed.emailId);
  }
  count("filed");
  return stillDue(context, submissionId);
};
