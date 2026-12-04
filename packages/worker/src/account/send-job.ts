/* oxlint-disable no-await-in-loop -- recipients are sent one at a time, each checkpointed before the next */
// The `send` job: a queued EmailSubmission's outbound pipeline (envelope and ownership checks, spam
// scoring, the reservation, MIME preparation, delivery per recipient), and the Email Sending events
// that settle it afterwards.
import { bodyOverSendLimit, takeParse } from "@cubby/jmap";
import type { BlobAccess, ParseAllowance } from "@cubby/jmap";
import {
  isMdnMessage,
  messageBounds,
  parseDelivery,
  readSenderFields,
  scanMessage,
} from "@cubby/mime";
import { score } from "@cubby/spam";
import {
  checkHeaderSenders,
  effectiveSendBudget,
  MAX_SEND_SIZE,
  RELEASE_GRACE_MS,
} from "@cubby/store";
import type { AccountStore, Db, SubmissionView } from "@cubby/store";

import type { SendEvent } from "../contracts";
import { sha256Base32 } from "../encoding";
import type { MetricOutcomes } from "../metrics/points";
import { sandboxAllows } from "../outbound/sandbox";
import { holdBlob, releaseBlobHold } from "./blob-holds";
import type { JobContext } from "./jobs";
import { DAY, enqueue, HOUR, MAX_RETRY_AFTER, WAITS } from "./persistence";
import type { Job } from "./persistence";
import {
  prepareSend,
  recordAcceptance,
  replayAcceptances,
  SEND_BACKOFF,
  sendRecipients,
  sendReply,
  settleRevert,
  unsettledRecipients,
} from "./send";
import type { DeliveryStatus, SendCode, SendPayload } from "./send";
import { spamInputs } from "./spam-inputs";
import {
  cancelPendingSends,
  evaluateSuspension,
  queueSubmissionRelease,
  sendingSuspended,
  suspensionFloor,
  suspensionLatched,
} from "./suspension";

/**
 * The events that settle a recipient's deliveryStatus. A complaint is a feedback report about mail
 * already delivered, with no SMTP reply, so it leaves the status alone.
 */
type StatusEvent = Exclude<SendEvent["kind"], "complaint">;

const EVENT_DELIVERED: Record<StatusEvent, DeliveryStatus["delivered"]> = {
  bounced: "no",
  deferred: "queued",
  delivered: "yes",
  failed: "no",
  rejected: "no",
};

/** An Email Sending event as RFC 8621 §7's synthetic `smtpReply`. */
const EVENT_REPLY: Record<StatusEvent, string> = {
  bounced: "554 5.0.0 Bounced",
  deferred: "451 4.0.0 Delivery deferred, retrying",
  delivered: "250 2.0.0 Delivered",
  failed: "554 5.3.0 Delivery failed",
  rejected: "554 5.7.1 Rejected by the sending provider's policy",
};

/**
 * The scheduleStatus (RFC 6638 §3.2.9) a final failure event sets on an iMIP recipient's participant:
 * a provider policy refusal is the sandbox's 5.3, scheduling with that recipient not allowed; a
 * bounce is 5.2, no way found to deliver, not to retry without correcting the address; a provider
 * failure is 5.1, delivery could not be completed and may be tried again.
 */
const EVENT_SCHEDULE_STATUS: Partial<Record<SendEvent["kind"], string>> = {
  bounced: "5.2",
  failed: "5.1",
  rejected: "5.3",
};

/** The event replies written when the provider gave no text. */
export const SYNTHETIC_EVENT_REPLIES: readonly string[] =
  Object.values(EVENT_REPLY);

/** The most characters of `smtpReply`, after an SMTP reply line's 512 octets (RFC 5321 §4.5.3.1.5). */
const MAX_REPLY = 512;

/**
 * A reply code, an enhanced status code of the same class (RFC 3463) and text: how a provider's
 * reply starts.
 */
const REPLY_CODES = /^(?<reply>[245])\d{2} \k<reply>\.\d{1,3}\.\d{1,3} \S/u;

/**
 * A multi-line reply as one line (RFC 8621 §7): each "NNN-" becomes "NNN ", a later line drops the
 * codes it repeats from the first, and every run of line breaks, control and format characters (such
 * as bidi overrides) and spaces is one space.
 */
const oneLine = (text: string): string => {
  const [first = "", ...rest] = text
    .trim()
    .split(/\r?\n/u)
    .map((line) => line.replace(/^(?<code>\d{3})-/u, "$<code> "));
  const codes = /^\d{3} (?:\d\.\d{1,3}\.\d{1,3} )?/u.exec(first)?.[0] ?? "";
  return [
    first,
    ...rest.map((line) =>
      codes !== "" && line.startsWith(codes) ? line.slice(codes.length) : line
    ),
  ]
    .join(" ")
    .replaceAll(/[\p{Cc}\p{Cf}\s]+/gu, " ")
    .trim();
};

/**
 * An event's `smtpReply`: the provider's text when it gave one, as given when it starts with reply
 * and enhanced codes of the event's class, else after the event's codes; else the event's synthetic
 * reply. A `failed` event's text is the provider's own, not a remote server's reply, so it keeps the
 * synthetic one.
 */
const eventReply = (kind: StatusEvent, detail: string | null): string => {
  const generic = EVENT_REPLY[kind];
  const text = kind === "failed" || detail === null ? "" : oneLine(detail);
  if (text === "") {
    return generic;
  }
  const reply =
    REPLY_CODES.exec(text)?.groups?.reply === generic[0]
      ? text
      : `${generic.split(" ", 2).join(" ")} ${text}`;
  return [...reply].slice(0, MAX_REPLY).join("");
};

const envelopeSender = (envelope: Record<string, unknown>): string => {
  const sender = envelope.mailFrom;
  if (
    sender !== null &&
    typeof sender === "object" &&
    "email" in sender &&
    typeof sender.email === "string"
  ) {
    return sender.email;
  }
  throw new Error("Submission envelope has no mailFrom");
};

/** The address, or the address with its `+tag` removed, is one of the Account's Addresses. */
const ownsAddress = (
  addresses: readonly string[],
  address: string
): boolean => {
  const lower = address.toLowerCase();
  const at = lower.lastIndexOf("@");
  const plus = lower.indexOf("+");
  return (
    addresses.includes(lower) ||
    (plus !== -1 &&
      plus < at &&
      addresses.includes(`${lower.slice(0, plus)}${lower.slice(at)}`))
  );
};

/**
 * A final failure of an accepted iMIP message shows on its recipient's participants, as a sandbox
 * refusal does (`noteSandboxRefusals`): the `sent` row names the event. Advisory in the same way: an
 * error rolls back only this write.
 */
const noteImipFailure = (
  db: Db,
  store: AccountStore,
  event: SendEvent,
  recipient: string
): void => {
  const status = EVENT_SCHEDULE_STATUS[event.kind];
  if (status === undefined) {
    return;
  }
  const eventId = db.exec<{ eventId: string | null }>(
    "SELECT eventId FROM do_send_events WHERE providerId = ? AND recipient = ? AND kind = 'sent'",
    event.providerMessageId,
    recipient
  )[0]?.eventId;
  if (eventId) {
    store.setScheduleStatus(eventId, [recipient], [status]);
  }
};

/**
 * Applies one Email Sending event. The Directory's outbound row already proved that the provider id
 * belongs to this Account, so suppression, risk and suspension apply even when the Submission has
 * been destroyed (or for a system send, `submissionId` ""). Only the deliveryStatus update needs the
 * Submission, and only when the event's provider id matches the one recorded for that recipient,
 * compared case-insensitively.
 */
export const updateSendEvent = (
  db: Db,
  store: AccountStore,
  event: SendEvent,
  submissionId: string
): void => {
  const recipient = event.recipient.toLowerCase();
  const submission =
    submissionId === "" ? null : store.getSubmission(submissionId);
  const key = submission
    ? Object.keys(submission.providerIds).find(
        (candidate) =>
          candidate.toLowerCase() === recipient &&
          submission.providerIds[candidate] === event.providerMessageId
      )
    : undefined;
  // fallow-ignore-next-line complexity -- one event's effects in one transaction, moved from account/jobs.ts
  db.transaction(() => {
    const inserted = db.run(
      "INSERT OR IGNORE INTO do_send_events(providerId, recipient, kind, at) VALUES (?, ?, ?, ?)",
      event.providerMessageId,
      recipient,
      event.kind,
      event.at
    );
    if (inserted.changes === 0) {
      return;
    }
    if (submission && key !== undefined && event.kind !== "complaint") {
      const latest =
        db.exec<{ at: number }>(
          "SELECT max(at) AS at FROM do_send_events WHERE providerId = ? AND recipient = ? AND kind NOT IN ('sent', 'complaint')",
          event.providerMessageId,
          recipient
        )[0]?.at ?? event.at;
      if (event.at >= latest) {
        store
          .updateSubmission(submission.id, {
            deliveryStatus: {
              ...submission.deliveryStatus,
              [key]: {
                delivered: EVENT_DELIVERED[event.kind],
                displayed: "unknown",
                smtpReply: eventReply(event.kind, event.detail),
              },
            },
          })
          .unwrap();
      }
    }
    noteImipFailure(db, store, event, recipient);
    // An event dated before the last unsuspend still suppresses, but adds no risk to the new period.
    const counts = event.at >= suspensionFloor(db, event.at);
    if (event.kind === "complaint") {
      store.suppressRecipient(recipient, "complaint", null);
      if (counts) {
        store.addOutboundRisk(10, event.at);
      }
    } else if (event.kind === "bounced" && counts) {
      store.addOutboundRisk(3, event.at);
    }
    evaluateSuspension(db, store, event.at);
  });
};

/**
 * Scores the message's risk once, parsing it within the alarm's allowance (ADR 0050): false when
 * the allowance cannot take it, and the job waits, reserved and cached, for the next alarm.
 */
const scoreOutbound = async (
  context: JobContext,
  payload: SendPayload,
  raw: Uint8Array,
  jobId: number,
  parses: ParseAllowance
): Promise<boolean> => {
  if (payload.riskScored) {
    return true;
  }
  if (takeParse(parses, raw.byteLength, false) === null) {
    return false;
  }
  const { db, store, now, settings } = context;
  const record = parseDelivery(
    raw,
    { from: payload.mailFrom, to: null },
    payload.blobHash ?? "system",
    new Date(now).toISOString(),
    { trustAuth: false }
  );
  // ZIP listings and DQS link answers are read before the transaction opens.
  const inputs = await spamInputs(
    record,
    "outbound",
    (offset, length) => Promise.resolve(raw.subarray(offset, offset + length)),
    context.dqs ?? null,
    context.internal.requestId
  );
  db.transaction(() => {
    const scored = score(record, {
      archiveEntries: inputs.archiveEntries,
      bayes: null,
      contacts: { domains: () => [], has: () => false },
      dqs: inputs.dqs,
      ownDomains: settings.sendingDomains,
      weights: {
        ...settings.spamWeights,
        authFail: 0,
        contact: 0,
        dkimAligned: 0,
        headerAnomaly: 0,
      },
    });
    const firstTime = payload.recipients.filter(
      (recipient) => !store.hasContact(recipient)
    ).length;
    const recentNew = store.countContactsSince(now - HOUR);
    store.addOutboundRisk(
      Math.max(0, scored.score - 4) + (recentNew + firstTime > 20 ? 2 : 0),
      now
    );
    payload.riskScored = true;
    db.run(
      "UPDATE jobs SET payloadJson = ? WHERE id = ?",
      JSON.stringify(payload),
      jobId
    );
  });
  evaluateSuspension(db, store, now);
  return true;
};

/**
 * A vacation reply, a redirect or a held Submission counts against the Account budget and
 * reserves Directory counters when it first runs: a held Submission at its release (ADR 0022).
 * Returns a delay when a ceiling refuses it, else null once reserved. A held Submission refused
 * waits unstarted, so it can still be canceled.
 */
const reserveAtRun = async (
  context: JobContext,
  payload: SendPayload,
  jobId: number,
  domain: string,
  submission: SubmissionView | null
): Promise<number | null> => {
  const { db, store, now, settings, directory, internal } = context;
  if (
    store.countRecentRecipients(DAY, now) + payload.recipients.length >
      effectiveSendBudget(settings, now) ||
    store.countRecentRecipients(60_000, now) + payload.recipients.length >
      settings.burstPerMinute
  ) {
    return 60_000;
  }
  const reservation = await directory.reserveSends(
    internal,
    domain,
    payload.recipients.length
  );
  if (!reservation.ok) {
    return Math.min(
      MAX_RETRY_AFTER,
      Math.max(1000, reservation.retryAfter * 1000)
    );
  }
  if (submission) {
    // The job runs in the Account's operation queue, so nothing canceled it since it was read.
    store.reserveHeldSubmission(submission.id, reservation.day).unwrap();
    return null;
  }
  db.transaction(() => {
    payload.reserved = true;
    payload.reservationDay = reservation.day;
    for (const recipient of payload.recipients) {
      store.recordSend(recipient, now);
    }
    db.run(
      "UPDATE jobs SET payloadJson = ? WHERE id = ?",
      JSON.stringify(payload),
      jobId
    );
  });
  return null;
};

/**
 * A send job's attempts, written as one point per outcome and reply code with its count: a slice
 * of 16 send jobs to 50 recipients each would otherwise pass Analytics Engine's 250 points per
 * invocation.
 */
const sendAttempts = (context: JobContext, domain: string) => {
  const attempts = new Map<string, number>();
  return {
    add: (outcome: MetricOutcomes["sendAttempts"], code: string): void => {
      const key = `${outcome} ${code}`;
      attempts.set(key, (attempts.get(key) ?? 0) + 1);
    },
    flush: (): void => {
      for (const [key, count] of attempts) {
        const [outcome, code] = key.split(" ") as [
          MetricOutcomes["sendAttempts"],
          string,
        ];
        context.metrics.count({
          accountId: context.accountId,
          count,
          domain,
          metric: "sendAttempts",
          outcome,
          reason: code,
        });
      }
    },
  };
};

/**
 * Whether a Sieve redirect is certainly over the send limit: its stored message's body alone is,
 * judged from R2 `head` and the first 64 KiB, since assembly sends the body unchanged. Such a
 * redirect is never read whole (up to 25 MiB) only to be refused after assembly.
 */
const redirectTooLarge = async (
  payload: SendPayload,
  blobs: BlobAccess
): Promise<boolean> => {
  if (payload.kind !== "redirect" || !payload.blobHash) {
    return false;
  }
  const size = await blobs.size?.(`b${payload.blobHash}`);
  return (
    typeof size === "number" &&
    (await bodyOverSendLimit(blobs, payload.blobHash, size))
  );
};

/**
 * The bytes to send, or the code a send that cannot go fails with. A redirect over the send limit
 * fails as an assembled one would, without reading it whole. A missing or unbuildable MIME throws,
 * so it is retried on the send schedule, then fails what is unsettled.
 */
const sendableMime = async (
  payload: SendPayload,
  blobs: BlobAccess,
  attempts: number
): Promise<Uint8Array | SendCode> => {
  if (!payload.finalMimeHash && (await redirectTooLarge(payload, blobs))) {
    return "E_CONTENT_TOO_LARGE";
  }
  let raw: Uint8Array;
  try {
    raw = await prepareSend(payload, blobs);
  } catch (error) {
    if (attempts >= SEND_BACKOFF.length) {
      return "E_INTERNAL_SERVER_ERROR";
    }
    throw error;
  }
  return raw.byteLength > MAX_SEND_SIZE ? "E_CONTENT_TOO_LARGE" : raw;
};

/**
 * Pin the final bytes before SEND; a crash before the commit has not sent anything yet. Pinning
 * keeps the Message-ID, Date, boundaries and a vacation's MIME identical on every attempt, also
 * after an eviction. The pinned MIME, like a redirect's held source (up to 25 MiB) before it, is a
 * counted blob until an hour after the job ends.
 */
const persistSystemMime = async (
  context: JobContext,
  jobId: number,
  payload: SendPayload,
  raw: Uint8Array
): Promise<void> => {
  const { db, store } = context;
  const hash = await sha256Base32(raw);
  // Register cleanup before R2 I/O, including a put that succeeds just before an eviction.
  store.retainUnreferencedBlob(hash, raw.byteLength, Date.now() + HOUR);
  await context.blobs.storeMessage(raw);
  payload.finalMimeHash = hash;
  delete payload.email;
  delete payload.itip;
  delete payload.mdn;
  delete payload.mimeEntity;
  db.transaction(() => {
    // A redirect held its source; from now on only the assembled copy is needed. releaseBlobHold's
    // own transaction nests here as a savepoint, so a failed commit keeps the source held.
    releaseBlobHold(db, store, jobId, Date.now());
    holdBlob(db, jobId, hash, raw.byteLength);
    db.run(
      "UPDATE jobs SET payloadJson = ? WHERE id = ?",
      JSON.stringify(payload),
      jobId
    );
  });
};

/** Reuse one job's bytes; every system-send cache entry already has durable backing. */
const jobMime = async (
  context: JobContext,
  job: Job,
  payload: SendPayload
): Promise<Uint8Array | SendCode> => {
  const cached = context.sendMime.get(job.id);
  // Drop the previous message before reading another one, even when many jobs alternate.
  context.sendMime.clear();
  const raw =
    cached ?? (await sendableMime(payload, context.blobs, job.attempts));
  if (typeof raw === "string") {
    return raw;
  }
  if (!payload.submissionId && !payload.finalMimeHash) {
    await persistSystemMime(context, job.id, payload, raw);
  }
  context.sendMime.set(job.id, raw);
  return raw;
};

/**
 * Reserves a send not yet reserved (`reserveAtRun`), then marks a Submission started: only now, so a
 * held Submission waiting for its budgets stays cancelable. A delay when a ceiling refuses it.
 */
const reserveAndStart = async (
  context: JobContext,
  payload: SendPayload,
  jobId: number,
  domain: string,
  submission: SubmissionView | null
): Promise<number | null> => {
  if (submission ? !submission.reserved : !payload.reserved) {
    const wait = await reserveAtRun(
      context,
      payload,
      jobId,
      domain,
      submission
    );
    if (wait !== null) {
      return wait;
    }
  }
  if (submission) {
    context.store.markSubmissionStarted(submission.id).unwrap();
  }
  return null;
};

/** How long a held Submission waits for its Domain to be ready again before trying once more. */
const DOMAIN_RETRY_MS = 15 * 60_000;

/** The sender's Domain is not ready for sending, though its Address is still the Account's. */
const domainUnready = (
  settings: JobContext["settings"],
  submission: SubmissionView,
  domain: string | undefined
): boolean =>
  domain !== undefined &&
  !settings.sendingDomains.includes(domain) &&
  ownsAddress(settings.addresses, envelopeSender(submission.envelope));

/**
 * The checks a Submission meets when it is released, before it reserves anything (ADR 0022): a
 * held one more than a day past its send time fails, and so does one whose Identity is gone; a held
 * one whose Domain is not ready waits, within that day, and gets the delay. Null when it may go on.
 */
const releaseRefusal = (
  context: JobContext,
  submission: SubmissionView | null,
  domain: string | undefined
): SendCode | number | null => {
  if (!submission || submission.started) {
    return null;
  }
  const { settings, store, now } = context;
  const waiting = submission.held && !submission.reserved;
  const late = now - submission.sendAt;
  if (waiting && late >= RELEASE_GRACE_MS) {
    return "E_RELEASE_EXPIRED";
  }
  // Destroying an Identity revokes sending as it, though its Address stays with the Account.
  if (!store.getIdentity(submission.identityId)) {
    return "E_SENDER_NOT_VERIFIED";
  }
  // Domain readiness can flap with DNS; the Address itself must still be the Account's.
  return waiting && domainUnready(settings, submission, domain)
    ? Math.min(DOMAIN_RETRY_MS, RELEASE_GRACE_MS - late)
    : null;
};

/**
 * What the Account checks of an SMTP Submission's own bytes where the job reads them, since the
 * session that checked them is outside it: From and Sender name its Identity (else
 * `E_SENDER_NOT_VERIFIED`), and an MDN counts against ADR 0023's hourly cap shared with MDN/send
 * (else `E_MDN_LIMIT_EXCEEDED`). Null when it may go.
 */
const smtpRefusal = (
  store: AccountStore,
  submission: SubmissionView,
  raw: Uint8Array
): SendCode | null => {
  const identity = store.getIdentity(submission.identityId);
  // The top-level header decides both checks, so its block is scanned once and the body never.
  const scanned = scanMessage(raw.subarray(0, messageBounds(raw).bodyStart));
  const senders = readSenderFields(scanned, { recipientsFromHeader: false });
  if (
    !identity ||
    senders.isErr() ||
    checkHeaderSenders(senders.value, identity.email).isErr()
  ) {
    return "E_SENDER_NOT_VERIFIED";
  }
  return isMdnMessage(scanned) && store.recordSmtpMdn(submission.id).isErr()
    ? "E_MDN_LIMIT_EXCEEDED"
    : null;
};

/**
 * The job's message once its checks passed and its risk is scored: its refusal, or null when the
 * score waits for the next alarm's allowance (`scoreOutbound`).
 */
const scoredMime = async (
  context: JobContext,
  job: Job,
  payload: SendPayload,
  submission: SubmissionView | null,
  parses: ParseAllowance
): Promise<Uint8Array | SendCode | null> => {
  const raw = await jobMime(context, job, payload);
  if (typeof raw === "string") {
    return raw;
  }
  const refused =
    submission?.origin === "smtp"
      ? smtpRefusal(context.store, submission, raw)
      : null;
  if (refused !== null) {
    return refused;
  }
  return (await scoreOutbound(context, payload, raw, job.id, parses))
    ? raw
    : null;
};

/**
 * The outbound sandbox's check, true for a recipient outside the Directory's Domains and the test
 * allowlist; null when the sandbox is off.
 */
const outsideSandboxOf = async (
  context: JobContext
): Promise<((recipient: string) => boolean) | null> => {
  const names = await context.sandboxDomains?.();
  if (!names) {
    return null;
  }
  const sandbox = new Set(names.map((name) => name.toLowerCase()));
  const addresses = context.sandboxAddresses ?? new Set<string>();
  return (recipient) => !sandboxAllows(sandbox, addresses, recipient);
};

/** The recipients whose status is the sandbox's refusal. */
const sandboxRefused = (payload: SendPayload): string[] => {
  const reply = sendReply("E_RECIPIENT_OUTSIDE_SANDBOX", true);
  return payload.recipients.filter(
    (recipient) => payload.statuses?.[recipient]?.smtpReply === reply
  );
};

/**
 * An iMIP recipient whose status is the sandbox's refusal shows on its participant as iTIP's 5.3,
 * scheduling with that recipient not allowed (RFC 6638 §3.2.9). Every run marks them again, so a
 * refusal whose marking an earlier run lost is still marked; a value already set writes nothing.
 * The status is advisory: any error the write returns (InvalidProperties, TooLarge, OverQuota) is
 * ignored. Its transaction rolls back, so nothing is half-written, and the job goes on.
 */
const noteSandboxRefusals = (
  store: AccountStore,
  payload: SendPayload
): void => {
  if (payload.eventId === undefined) {
    return;
  }
  const refused = sandboxRefused(payload);
  if (refused.length > 0) {
    store.setScheduleStatus(payload.eventId, refused, ["5.3"]);
  }
};

// fallow-ignore-next-line complexity -- the outbound pipeline in order, moved from account/jobs.ts
export const jobSend = async (
  context: JobContext,
  job: Job,
  deadline: number,
  parses: ParseAllowance
): Promise<number | null | typeof WAITS> => {
  const { db, store, now, settings } = context;
  if (sendingSuspended(db, settings)) {
    cancelPendingSends(db, store, now);
    context.sendMime.clear();
    return null;
  }
  const payload = JSON.parse(job.payloadJson) as SendPayload;
  const submission = payload.submissionId
    ? store.getSubmission(payload.submissionId)
    : null;
  if (payload.submissionId) {
    if (!submission || submission.undoStatus === "canceled") {
      return null;
    }
    payload.mailFrom = envelopeSender(submission.envelope);
    payload.recipients = submission.recipients;
    payload.blobHash = submission.mimeHash;
    payload.providerIds = submission.providerIds;
    payload.statuses = submission.deliveryStatus as Record<
      string,
      DeliveryStatus
    >;
  }
  // Acceptances whose bookkeeping failed after their provider id was saved, before anything else.
  replayAcceptances(db, store, payload, job.id, now);
  const domain = payload.mailFrom.split("@")[1]?.toLowerCase();
  const checkpoint = (next: SendPayload): void => {
    db.transaction(() => {
      db.run(
        "UPDATE jobs SET payloadJson = ? WHERE id = ?",
        JSON.stringify(next),
        job.id
      );
      if (submission) {
        store
          .updateSubmission(submission.id, {
            deliveryStatus: next.statuses ?? {},
            providerIds: next.providerIds ?? {},
            // Relayed to a recipient, it can no longer be recalled (RFC 8621 §7).
            ...(Object.keys(next.providerIds ?? {}).length > 0
              ? { undoStatus: "final" as const }
              : {}),
          })
          .unwrap();
      }
    });
  };
  /**
   * Ends the job: finalizes the Submission and queues the release of the Directory reservation for
   * every recipient that was never accepted (permanent failures, suppressed recipients).
   */
  const finish = (): null => {
    const unaccepted = payload.recipients.filter(
      (recipient) => !payload.providerIds?.[recipient]
    ).length;
    db.transaction(() => {
      if (submission) {
        settleRevert(
          db,
          submission.id,
          store
            .finalizeSubmission(
              submission.id,
              Object.keys(payload.providerIds ?? {}).length > 0
            )
            .unwrap(),
          now
        );
        const finalized = store.getSubmission(submission.id);
        if (finalized) {
          queueSubmissionRelease(db, finalized, now);
        }
      } else if (
        payload.reserved &&
        !payload.reservationReleased &&
        domain &&
        unaccepted > 0
      ) {
        enqueue(db, "release reservation", now, {
          count: unaccepted,
          domain,
          ...(payload.reservationDay ? { day: payload.reservationDay } : {}),
        });
        // The job stays until the runner deletes it; a suspension latched meanwhile must skip it.
        payload.reservationReleased = true;
        db.run(
          "UPDATE jobs SET payloadJson = ? WHERE id = ?",
          JSON.stringify(payload),
          job.id
        );
      }
    });
    return null;
  };
  /** Fails only the recipients still unsettled; accepted ones keep their status. */
  const fail = (code: SendCode): null => {
    payload.statuses ??= {};
    for (const recipient of unsettledRecipients(payload)) {
      payload.statuses[recipient] = {
        delivered: "no",
        displayed: "unknown",
        smtpReply: sendReply(code, true),
      };
    }
    checkpoint(payload);
    return finish();
  };
  const refused = releaseRefusal(context, submission, domain);
  if (refused !== null) {
    return typeof refused === "number" ? refused : fail(refused);
  }
  if (
    !domain ||
    !settings.sendingDomains.includes(domain) ||
    // A Submission's sender may have moved to another Account since it was created, and a system
    // send (vacation reply, redirect) must never use an address the Account does not own.
    !ownsAddress(settings.addresses, payload.mailFrom)
  ) {
    return fail("E_SENDER_NOT_VERIFIED");
  }
  const wait = await reserveAndStart(
    context,
    payload,
    job.id,
    domain,
    submission
  );
  if (wait !== null) {
    return wait;
  }
  const raw = await scoredMime(context, job, payload, submission, parses);
  if (raw === null) {
    return WAITS;
  }
  if (typeof raw === "string") {
    return fail(raw);
  }
  // Read before any send, so a Directory fault fails the run and the job retries; nothing is sent.
  const outsideSandbox = await outsideSandboxOf(context);
  if (suspensionLatched(db)) {
    context.sendMime.clear();
    return null;
  }
  const attempts = sendAttempts(context, domain);
  let retry: number | null;
  try {
    retry = await sendRecipients(
      payload,
      raw,
      {
        accepted: (recipient, providerId) =>
          recordAcceptance(
            db,
            store,
            payload,
            job.id,
            recipient,
            providerId,
            now
          ),
        attempted: attempts.add,
        checkpoint,
        failed: (recipient, code) => {
          if (code === "E_RECIPIENT_SUPPRESSED") {
            const existing = store.getSuppressedRecipient(recipient);
            if (existing?.until !== null) {
              store.suppressRecipient(recipient, code, now + 7 * DAY);
            }
            db.run(
              "INSERT OR IGNORE INTO do_send_events(providerId, recipient, kind, at) VALUES (?, ?, 'suppressed', ?)",
              `job:${job.id}`,
              recipient.toLowerCase(),
              now
            );
          }
        },
        ...(outsideSandbox === null ? {} : { outsideSandbox }),
        send: context.send,
        suppressed: (recipient) =>
          store.getSuppressedRecipient(recipient) !== null,
      },
      now,
      deadline
    );
  } finally {
    attempts.flush();
  }
  noteSandboxRefusals(store, payload);
  if (retry === null) {
    finish();
  }
  evaluateSuspension(db, store, now);
  return retry;
};
