import { mimeBuilder } from "@cubby/jmap";
import type { BlobAccess } from "@cubby/jmap";
import {
  assembleOutgoing,
  buildItip,
  buildMdn,
  messageBounds,
  parseMessageIds,
  splitHeaderFields,
} from "@cubby/mime";
import type { MdnMessage } from "@cubby/mime";
import type { ItipMail } from "@cubby/model";
import type {
  AccountStore,
  Db,
  DestroyedDraft,
  SubmissionFailureEffects,
} from "@cubby/store";

import { indexContactDomain } from "./contacts";
import { enqueue } from "./persistence";

/**
 * Settles what ending a JMAP Submission without a user undo (every recipient failed, a suspension or
 * a revoked Grant) took back of its create's onSuccess effects, in the caller's transaction: an
 * update left because the Email changed since is logged, and a destroyed draft gets a
 * `restore draft` job, which stores it again as user undo does. An SMTP Submission's effects are
 * SMTP's to settle (`SubmissionFailureEffects`).
 */
export const settleRevert = (
  db: Db,
  submissionId: string,
  effects: SubmissionFailureEffects,
  now: number
): void => {
  if (effects.origin !== "jmap") {
    return;
  }
  const { revert } = effects;
  if (revert.kind === "skipped") {
    console.warn(
      JSON.stringify({
        emailId: revert.emailId,
        outcome: "submissionUndoLeftEmail",
        reason: revert.reason,
        submissionId,
      })
    );
  } else if (revert.kind === "recreate") {
    enqueue(db, "restore draft", now, {
      draft: revert.draft,
      emailId: revert.emailId,
      submissionId,
    } satisfies RestoreDraftPayload);
  }
};

/** A `restore draft` job: the draft a Submission's onSuccessDestroyEmail removed. */
export interface RestoreDraftPayload {
  draft: DestroyedDraft;
  emailId: string;
  submissionId: string;
}

export interface DeliveryStatus {
  delivered: "queued" | "yes" | "no";
  displayed: "unknown";
  smtpReply: string;
}

export interface SendPayload {
  submissionId?: string;
  kind?: "itip" | "mdn" | "notify" | "redirect" | "vacation";
  /**
   * A Sieve notification's owner, the Account's Primary Address: assembly puts
   * `Auto-Submitted: auto-notified; owner-email="<owner>"` first (RFC 5436 §2.7.1).
   */
  notifyOwner?: string;
  mailFrom: string;
  recipients: string[];
  blobHash?: string;
  /** Assembled system MIME, stored and held before the first provider attempt. */
  finalMimeHash?: string;
  email?: Record<string, unknown>;
  /** RFC 5230 :mime response entity, with Content-* fields and its encoded body. */
  mimeEntity?: string;
  /** An MDN to build (MDN/send). */
  mdn?: MdnMessage;
  /** An iMIP message to build, queued with the event change that makes it. */
  itip?: ItipMail;
  /** The event an iMIP message is about, unless the change destroyed it. */
  eventId?: string;
  /** The message an MDN answers, whose header it may return. */
  originalHash?: string;
  redirectServer?: string;
  providerIds?: Record<string, string>;
  /**
   * Accepted recipients whose acceptance bookkeeping committed. A recipient with a provider id but
   * not listed here is replayed before the job sends, skips or finishes.
   */
  recorded?: string[];
  statuses?: Record<string, DeliveryStatus>;
  /** Attempts made per recipient; a retryable failure on attempt n waits `SEND_BACKOFF[n - 1]`. */
  attempts?: Record<string, number>;
  /** Earliest time each retrying recipient may be attempted again (epoch ms). */
  nextAt?: Record<string, number>;
  reserved?: boolean;
  /** UTC day of the Directory reservation of a system send, for release on suspension. */
  reservationDay?: string;
  /** `finish` queued the release of the unaccepted recipients; a suspension must not queue it again. */
  reservationReleased?: boolean;
  riskScored?: boolean;
}

/**
 * Each send outcome code as RFC 8621 §7's synthetic `smtpReply`: a reply code, an enhanced status
 * code (RFC 3463), then text. Email Sending is no SMTP conversation of ours to quote.
 */
const SEND_REPLIES = {
  E_CONTENT_TOO_LARGE: "552 5.3.4 Message too big",
  E_DAILY_LIMIT_EXCEEDED: "451 4.7.0 Daily sending limit exceeded",
  E_HEADER_NOT_ALLOWED: "554 5.6.0 Header not allowed",
  E_INTERNAL_SERVER_ERROR: "451 4.3.0 Sending provider error",
  // An SMTP-sent MDN past ADR 0023's hourly cap, which MDN/send shares.
  E_MDN_LIMIT_EXCEEDED: "554 5.7.1 Hourly limit on read receipts reached",
  E_RATE_LIMIT_EXCEEDED: "451 4.7.0 Sending rate limit exceeded",
  // Local refusals, made before any provider attempt.
  E_RECIPIENT_OUTSIDE_SANDBOX:
    "550 5.7.1 Recipient outside the outbound sandbox",
  E_RECIPIENT_SUPPRESSED: "550 5.7.1 Recipient suppressed",
  E_RELEASE_EXPIRED:
    "554 5.4.7 Delivery time expired: not released within a day of its send time",
  E_SENDER_NOT_VERIFIED: "550 5.7.1 Sender not verified",
  // A revoked Grant canceled the held SMTP Submission its User made, which its DSN tells.
  E_SENDING_REVOKED: "550 5.7.1 Sending access revoked",
  // A suspension canceled an SMTP Submission's send, which its DSN tells.
  E_SENDING_SUSPENDED: "550 5.7.1 Sending suspended",
} as const;
export type SendCode = keyof typeof SEND_REPLIES;

/** A retryable code's reply once the failure is final (`delivered` "no"): class 5, not 4. */
const FINAL_REPLIES: Partial<Record<SendCode, string>> = {
  E_DAILY_LIMIT_EXCEEDED:
    "554 5.4.7 Delivery time expired: daily sending limit exceeded",
  E_INTERNAL_SERVER_ERROR: "554 5.3.0 Sending provider error",
  E_RATE_LIMIT_EXCEEDED:
    "554 5.4.7 Delivery time expired: sending rate limit exceeded",
};

/**
 * A send outcome's `smtpReply`, `final` when no retry follows; its text ends with the code, which
 * runbooks and logs name.
 */
export const sendReply = (code: SendCode, final: boolean): string =>
  `${(final ? FINAL_REPLIES[code] : undefined) ?? SEND_REPLIES[code]} (${code})`;

/** A recipient's reply once Email Sending accepted it, before any event. */
const ACCEPTED_REPLY = "250 2.0.0 Accepted for delivery";

/**
 * Whether a reply is one Cubby wrote rather than a remote server's or the provider's text: a send
 * outcome code's (it ends with the code), the acceptance's, or an event's when it carried no text.
 */
export const syntheticReply = (
  reply: string,
  eventReplies: readonly string[]
): boolean =>
  /\(E_[A-Z_]+\)$/u.test(reply) ||
  reply === ACCEPTED_REPLY ||
  eventReplies.includes(reply);

const RETRY_CODES = new Set<SendCode>([
  "E_RATE_LIMIT_EXCEEDED",
  "E_DAILY_LIMIT_EXCEEDED",
  "E_INTERNAL_SERVER_ERROR",
]);
const PERMANENT_CODES = new Set<SendCode>([
  "E_RECIPIENT_SUPPRESSED",
  "E_SENDER_NOT_VERIFIED",
  "E_CONTENT_TOO_LARGE",
  "E_HEADER_NOT_ALLOWED",
]);
export const SEND_BACKOFF = [
  60_000, 300_000, 1_800_000, 7_200_000, 21_600_000,
] as const;

/** Provider descriptions may contain addresses or content; only known machine codes are retained. */
const sendErrorCode = (error: unknown): SendCode => {
  const code =
    error !== null && typeof error === "object" && "code" in error
      ? error.code
      : null;
  return (
    [...RETRY_CODES, ...PERMANENT_CODES].find((known) => known === code) ??
    "E_INTERNAL_SERVER_ERROR"
  );
};

export interface SendHooks {
  send: (
    mailFrom: string,
    recipient: string,
    raw: Uint8Array
  ) => Promise<{ messageId: string }>;
  suppressed: (recipient: string) => boolean;
  /**
   * The outbound sandbox (`src/outbound/sandbox.ts`): true for a recipient outside the Directory's
   * Domains, refused without a send. Absent when the sandbox is off, as in production.
   */
  outsideSandbox?: (recipient: string) => boolean;
  /** Called synchronously after each recipient, before the next network attempt. */
  checkpoint: (payload: SendPayload) => void;
  /** Called after the checkpoint that recorded the provider id; see `recordAcceptance`. */
  accepted: (recipient: string, providerId: string) => void;
  /** A permanent failure the provider returned; never called for a locally suppressed recipient. */
  failed: (recipient: string, code: string) => void;
  /** Every provider attempt, with its reply code (`250` or an `E_*` code), for the metrics. */
  attempted: (
    outcome: "accepted" | "transient" | "permanent",
    code: string
  ) => void;
}

/** The most of a stored message read for the header a report returns: the stored header cap. */
const HEADER_READ = 256 * 1024;

/**
 * A stored message's header, as an MDN or DSN returns it, or null when it is gone: one ranged read,
 * cut at the blank line, or at the last whole line of a header longer than the read.
 */
export const storedHeader = async (
  blobs: BlobAccess,
  hash: string
): Promise<Uint8Array | null> => {
  const prefix = await blobs.readRange(hash, 0, HEADER_READ);
  if (!prefix) {
    return null;
  }
  const { headerEnd } = messageBounds(prefix);
  return prefix.subarray(
    0,
    headerEnd < prefix.length ? headerEnd : prefix.lastIndexOf(0x0a) + 1
  );
};

/**
 * An MDN's bytes (RFC 8098), with the original's header as its third component when asked and the
 * original is still stored.
 */
const mdnMime = async (
  mdn: MdnMessage,
  originalHash: string | undefined,
  blobs: BlobAccess
): Promise<Uint8Array> => {
  const originalHeader =
    mdn.includeOriginalMessage && originalHash
      ? await storedHeader(blobs, originalHash)
      : null;
  const { includeOriginalMessage: _, ...message } = mdn;
  return buildMdn({
    ...message,
    boundary: `mdn-${crypto.randomUUID()}`,
    originalHeader,
  });
};

/**
 * The message a system send assembles: an MDN or iMIP message built, a vacation reply's Email built,
 * or a stored message (a redirect's). Throws when the stored message is missing or the Email does
 * not build.
 */
const systemMime = async (
  payload: SendPayload,
  blobs: BlobAccess
): Promise<Uint8Array> => {
  if (payload.mdn) {
    return mdnMime(payload.mdn, payload.originalHash, blobs);
  }
  if (payload.itip) {
    return buildItip({
      ...payload.itip,
      boundary: `itip-${crypto.randomUUID()}`,
    });
  }
  if (payload.email) {
    const built = await mimeBuilder.build(payload.email, blobs);
    if (built.isErr()) {
      throw new Error("Invalid system send MIME");
    }
    return built.value;
  }
  const stored = payload.blobHash
    ? await blobs.read(`b${payload.blobHash}`)
    : null;
  if (stored === null) {
    throw new Error("Send MIME is missing");
  }
  return stored;
};

export const prepareSend = async (
  payload: SendPayload,
  blobs: BlobAccess
): Promise<Uint8Array> => {
  if (payload.finalMimeHash) {
    const stored = await blobs.read(`b${payload.finalMimeHash}`);
    if (stored === null) {
      throw new Error("Send MIME is missing");
    }
    return stored;
  }
  const raw = await systemMime(payload, blobs);
  const { headerEnd, bodyStart } = messageBounds(raw);
  let headers = raw.subarray(0, headerEnd);
  let body = raw.subarray(bodyStart);
  if (payload.mimeEntity !== undefined && payload.kind === "vacation") {
    const encoder = new TextEncoder();
    const decoder = new TextDecoder();
    const entity = encoder.encode(payload.mimeEntity);
    const bounds = messageBounds(entity);
    const outer = splitHeaderFields(decoder.decode(headers)).filter(
      (field) => field.name !== null && !field.name.startsWith("content-")
    );
    const inner = splitHeaderFields(
      decoder.decode(entity.subarray(0, bounds.headerEnd))
    ).filter((field) => field.name?.startsWith("content-"));
    headers = encoder.encode(
      [...outer, ...inner]
        .map((field) => `${field.raw.replace(/\r?\n$/u, "")}\r\n`)
        .join("")
    );
    body = entity.subarray(bounds.bodyStart);
  }
  // The redirect loop marker goes first. It is added by assembly, not to the bytes it reads,
  // so the stored header block is read as the parser read it (a leading byte order mark). A
  // notification's Auto-Submitted goes first too, as a trace field would.
  const leadingFields: string[] = [];
  if (payload.kind === "redirect") {
    leadingFields.push("X-Cubby-Redirect: cubby");
  } else if (payload.notifyOwner !== undefined) {
    leadingFields.push(
      `Auto-Submitted: auto-notified; owner-email="${payload.notifyOwner}"`
    );
  }
  return assembleOutgoing(headers, body, {
    leadingFields,
    messageId: `${crypto.randomUUID()}@${payload.mailFrom.split("@")[1] ?? "cubby.invalid"}`,
  }).raw;
};

/** One accepted recipient's provider id, for the Directory's outbound routing table. */
export interface OutboundRecord {
  providerMessageId: string;
  recipient: string;
  submissionId: string;
}

/** Rows per `record outbound` job, so a long Directory outage cannot grow one payload unbounded. */
const OUTBOUND_RECORD_ROWS = 500;

/**
 * Queues one outbound record durably, in the caller's transaction: appended to a queued
 * `record outbound` job with room, else a new job due now. The runner reads each job's row just
 * before running it, so a `record outbound` job later in the same slice posts these rows too.
 */
const queueOutboundRecord = (
  db: Db,
  now: number,
  row: OutboundRecord
): void => {
  const [pending] = db.exec<{ id: number; payloadJson: string }>(
    "SELECT id, payloadJson FROM jobs WHERE kind = 'record outbound' AND json_array_length(payloadJson, '$.rows') < ? ORDER BY id LIMIT 1",
    OUTBOUND_RECORD_ROWS
  );
  if (!pending) {
    enqueue(db, "record outbound", now, { rows: [row] });
    return;
  }
  const { rows } = JSON.parse(pending.payloadJson) as {
    rows: OutboundRecord[];
  };
  db.run(
    "UPDATE jobs SET payloadJson = ? WHERE id = ?",
    JSON.stringify({ rows: [...rows, row] }),
    pending.id
  );
};

/**
 * The bookkeeping of one accepted recipient, in one transaction with marking it recorded in the
 * send job (`jobId`; null when the caller deletes the job in the same transaction): the contact,
 * the thread link of a Submission's provider id, the `sent` event the bounce rate counts, and the
 * durable outbound record. It runs once per recipient: right after the checkpoint that saved the
 * provider id, or, when that failed, replayed from the saved provider id (`replayAcceptances`).
 */
export const recordAcceptance = (
  db: Db,
  store: AccountStore,
  payload: SendPayload,
  jobId: number | null,
  recipient: string,
  providerId: string,
  now: number
): void => {
  const recorded = [...(payload.recorded ?? []), recipient];
  db.transaction(() => {
    store.recordContact(recipient, now);
    indexContactDomain(db, recipient);
    const submission = payload.submissionId
      ? store.getSubmission(payload.submissionId)
      : null;
    const [messageId] = parseMessageIds(providerId);
    if (submission && messageId) {
      store.recordSentThreadRef(messageId, submission);
    }
    // When it was sent: the bounce rate counts bounces only for sends since the last unsuspend.
    db.run(
      "INSERT OR IGNORE INTO do_send_events(providerId, recipient, kind, at, eventId) VALUES (?, ?, 'sent', ?, ?)",
      providerId,
      recipient.toLowerCase(),
      now,
      payload.eventId ?? null
    );
    // Durable, so a Directory fault cannot lose the route every later event needs.
    queueOutboundRecord(db, now, {
      providerMessageId: providerId,
      recipient,
      submissionId: payload.submissionId ?? "",
    });
    if (jobId !== null) {
      db.run(
        "UPDATE jobs SET payloadJson = ? WHERE id = ?",
        JSON.stringify({ ...payload, recorded }),
        jobId
      );
    }
  });
  payload.recorded = recorded;
};

/** Records every accepted recipient whose bookkeeping did not commit, each in its own transaction. */
export const replayAcceptances = (
  db: Db,
  store: AccountStore,
  payload: SendPayload,
  jobId: number | null,
  now: number
): void => {
  // A Submission's job payload holds only its id until the first checkpoint.
  for (const [recipient, providerId] of Object.entries(
    payload.providerIds ?? {}
  )) {
    if (providerId && !payload.recorded?.includes(recipient)) {
      recordAcceptance(db, store, payload, jobId, recipient, providerId, now);
    }
  }
};

const settled = (payload: SendPayload, recipient: string): boolean =>
  Boolean(payload.providerIds?.[recipient]) ||
  payload.statuses?.[recipient]?.delivered === "no";

/** Recipients that are neither accepted nor permanently failed. */
export const unsettledRecipients = (payload: SendPayload): string[] =>
  payload.recipients.filter((recipient) => !settled(payload, recipient));

type SendProgress = Required<
  Pick<SendPayload, "providerIds" | "statuses" | "attempts" | "nextAt">
>;

/** One recipient's outcome is durable before another provider call can begin. */
const sendRecipient = async (
  payload: SendPayload & SendProgress,
  recipient: string,
  raw: Uint8Array,
  hooks: SendHooks
): Promise<void> => {
  const { providerIds, statuses, attempts, nextAt } = payload;
  const outside = hooks.outsideSandbox?.(recipient) === true;
  if (outside || hooks.suppressed(recipient)) {
    statuses[recipient] = {
      delivered: "no",
      displayed: "unknown",
      smtpReply: sendReply(
        outside ? "E_RECIPIENT_OUTSIDE_SANDBOX" : "E_RECIPIENT_SUPPRESSED",
        true
      ),
    };
    // A local skip is not a provider outcome: `failed` is not called, so it neither extends the
    // suppression nor counts toward the rejections trigger. Its `send_log` row stays, so it still
    // uses rate limits and budget, and it never becomes a contact, so it scores as first-time.
    hooks.checkpoint(payload);
    return;
  }
  const attempt = (attempts[recipient] ?? 0) + 1;
  attempts[recipient] = attempt;
  let result: { messageId: string };
  try {
    // Ordered sends make the durable per-recipient checkpoint the boundary between attempts.
    result = await hooks.send(payload.mailFrom, recipient, raw);
  } catch (error) {
    const code = sendErrorCode(error);
    const delay = RETRY_CODES.has(code) ? SEND_BACKOFF[attempt - 1] : undefined;
    statuses[recipient] = {
      delivered: delay === undefined ? "no" : "queued",
      displayed: "unknown",
      smtpReply: sendReply(code, delay === undefined),
    };
    if (delay === undefined) {
      hooks.attempted("permanent", code);
      hooks.failed(recipient, code);
    } else {
      hooks.attempted("transient", code);
      nextAt[recipient] = Date.now() + delay;
    }
    hooks.checkpoint(payload);
    return;
  }
  hooks.attempted("accepted", "250");
  providerIds[recipient] = result.messageId;
  statuses[recipient] = {
    delivered: "queued",
    displayed: "unknown",
    smtpReply: ACCEPTED_REPLY,
  };
  hooks.checkpoint(payload);
  hooks.accepted(recipient, result.messageId);
};

/**
 * One pass over the recipients due at `now`. Each recipient keeps its own schedule: a retryable
 * failure on attempt n (n = 1 to 5) is retried after `SEND_BACKOFF[n - 1]`, and the sixth failure
 * is permanent. Returns the delay until the earliest pending recipient, or null when every
 * recipient is accepted or permanently failed. After at least one due recipient, yields at the
 * alarm's deadline, only between checkpoints; an in-flight SEND is never timed out.
 */
export const sendRecipients = async (
  payload: SendPayload,
  raw: Uint8Array,
  hooks: SendHooks,
  now: number,
  deadline = Number.POSITIVE_INFINITY
): Promise<number | null> => {
  const progress = Object.assign(payload, {
    attempts: payload.attempts ?? {},
    nextAt: payload.nextAt ?? {},
    providerIds: payload.providerIds ?? {},
    statuses: payload.statuses ?? {},
  });
  let progressed = false;
  for (const recipient of payload.recipients) {
    if (
      settled(payload, recipient) ||
      (progress.nextAt[recipient] ?? 0) > now
    ) {
      continue;
    }
    // Always make progress even when preparing MIME or scoring already spent the slice's budget.
    if (progressed && Date.now() >= deadline) {
      break;
    }
    progressed = true;
    // oxlint-disable-next-line no-await-in-loop -- checkpoint before the next recipient
    await sendRecipient(progress, recipient, raw, hooks);
  }
  const pending = unsettledRecipients(payload);
  if (pending.length === 0) {
    return null;
  }
  const earliest = Math.min(
    ...pending.map((recipient) => progress.nextAt[recipient] ?? now)
  );
  return Math.max(0, earliest - Date.now());
};
