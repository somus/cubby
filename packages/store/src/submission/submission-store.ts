// The AccountStore's EmailSubmissions: create, the Email effects, updates, DSN bookkeeping and
// destroy.
import type { DeliveryRecord } from "@cubby/model";
import {
  CannotUnsend,
  Forbidden,
  ForbiddenToSend,
  InvalidProperties,
  InvalidRecipients,
  NotFound,
  OverQuota,
  Panic,
  RateLimit,
  Result,
  TooManyRecipients,
} from "@cubby/result";

import {
  ACCOUNT_SETTING_DEFAULTS,
  isUnsignedInt,
  readSettings,
  usedBytes,
} from "../core/account-store";
import type { AccountSettings } from "../core/account-store";
import { blobStatus } from "../core/blob-store";
import { DAY_MS } from "../core/context";
import type { StoreContext } from "../core/context";
import { parseId } from "../core/object-ids";
import { mutate } from "../core/transaction";
import { readMeta } from "../core/tx";
import type { Tx } from "../core/tx";
import { destroyBudget, destroySpent } from "../mail/destroy-budget";
import type { DestroyBudget } from "../mail/destroy-budget";
import { createEmailIn, deliverIn, updateEmailIn } from "../mail/email-store";
import type { DeliveryPlacement, EmailPatch } from "../mail/email-store";
import { emailRow } from "../mail/lookups";
import type { EmailRow } from "../mail/lookups";
import { protectedEmails, protection } from "../mail/protection-store";
import { getEmail } from "../mail/read-store";
import { BLOB_GRACE_MS, destroyEmailIn } from "../mail/write-steps";
import {
  SMTP_DSN_JOB,
  awaitsEvents,
  dueDsnReports,
  keepReported,
  reportsDsns,
} from "./dsn-reports";
import type { DsnReport, DsnStatus } from "./dsn-reports";
import { countRecentRecipients } from "./outbound-store";
import {
  HeldQuotaExceeded,
  MAX_HELD_SUBMISSIONS,
  submissionSendAt,
} from "./submission-hold";

/** How long an SMTP Submission's `submitKey` answers a retry of the same message with it. */
const SUBMIT_KEY_WINDOW_MS = 15 * 60_000;

/** How long a finalized SMTP Submission is kept after its last reportable event (`settledAt`). */
const SMTP_SUBMISSION_RETENTION_MS = 7 * DAY_MS;

/** For the server's own Email updates: no Email is protected from them (`protectEmail`). */
export const UNGUARDED = (): ReadonlyMap<number, number> => new Map();

const NEW_ACCOUNT_MS = 7 * 86_400_000;

/**
 * The daily recipient budget in force at `now`: the new-Account budget until the Account is 7 days
 * old, then the normal one. Computed at each use, so the switch needs no settings push. Without a
 * creation time (no settings push yet) the Account is treated as new. Without a new-Account budget
 * the default one applies, never above the normal budget.
 */
export const effectiveSendBudget = (
  settings: Pick<
    AccountSettings,
    "createdAt" | "newAccountBudgetPerDay" | "outboundBudgetPerDay"
  >,
  now: number
): number =>
  settings.createdAt === undefined || now - settings.createdAt < NEW_ACCOUNT_MS
    ? (settings.newAccountBudgetPerDay ??
      Math.min(
        settings.outboundBudgetPerDay,
        ACCOUNT_SETTING_DEFAULTS.newAccountBudgetPerDay
      ))
    : settings.outboundBudgetPerDay;

export type UndoStatus = "pending" | "final" | "canceled";

/**
 * The protocol a Submission came through. A JMAP one sends an Email of the Account and its failure
 * stores the draft again; an SMTP one has no Email (the client stores its own Sent copy), JMAP does
 * not show it, and its failure effect is a DSN (`SubmissionFailureEffects`).
 */
export type SubmissionOrigin = "jmap" | "smtp";

export interface SubmissionInput {
  origin: SubmissionOrigin;
  /** The Email sent; null exactly for an SMTP Submission. */
  emailId: string | null;
  identityId: string;
  /** The Email's Thread; null exactly for an SMTP Submission. */
  threadId: string | null;
  /** As the client gave it, parameters included (RFC 8621 §7, RFC 3461's for an SMTP DSN). */
  envelope: Record<string, unknown>;
  recipients: readonly string[];
  reservationDay?: string | null;
  /**
   * When a FUTURERELEASE hold ends (epoch ms), or null. A held Submission is `pending` until it is
   * released and uses its budgets and Directory reservation only then.
   */
  holdUntil: number | null;
  /** The undo window; 0 for SMTP, where nothing can be undone. */
  undoWindowSeconds: number;
  /** The User who submits, for a revoked Grant to cancel what they held; null for the owner. */
  createdBy?: string | null;
  deliveryStatus?: Record<string, unknown>;
  providerIds?: Record<string, string>;
  mimeHash: string;
  mimeSize: number;
  /** Applied to the Email when the Submission is created (RFC 8621 §7.5), as member-level edits. */
  onSuccessUpdateEmail?: DeferredEmailPatch | null;
  onSuccessDestroyEmail?: boolean;
  /** The request's, which onSuccessDestroyEmail charges; one of its own without. */
  destroyBudget?: DestroyBudget | undefined;
  replacement?: { record: DeliveryRecord; placement: DeliveryPlacement };
  /**
   * SMTP only: the client's retry of the same message within `SUBMIT_KEY_WINDOW_MS` is answered
   * with the Submission that holds this key, and creates nothing.
   */
  submitKey?: string | null;
  /** SMTP only: the client's Message-ID, without angle brackets, for reply threading. */
  messageId?: string | null;
  /**
   * SMTP only, a Shared Account's (ADR 0068): the sent message parsed, its blob `mimeHash`, filed
   * in the Sent Mailbox as a read Email when the Submission is made.
   */
  sentCopy?: DeliveryRecord | null;
}

/**
 * What ending a Submission leaves for the caller to do, per origin, when no recipient took it (every
 * one failed, or a suspension or revoked Grant canceled it). JMAP takes back the create's onSuccess
 * effects and stores a destroyed draft again (`revert`). SMTP's outcomes are DSNs (ADR 0037), which
 * the store queues itself as recipients settle (`dueDsnReports`).
 */
export type SubmissionFailureEffects =
  | { origin: "jmap"; revert: SubmissionRevert }
  | { origin: "smtp"; submissionId: string };

/**
 * One set-valued Email property edit kept for later: a whole replacement when the client sent
 * the full property, else member additions and removals. Applied against the state at that time.
 */
export interface DeferredSetEdit {
  replace?: readonly string[];
  add?: readonly string[];
  remove?: readonly string[];
}

/** An `onSuccessUpdateEmail` patch as member-level edits (RFC 8621 §7.5). */
export interface DeferredEmailPatch {
  keywords?: DeferredSetEdit;
  mailboxIds?: DeferredSetEdit;
}

/** What `onSuccessUpdateEmail` and `onSuccessDestroyEmail` ask of a Submission's Email. */
export interface SubmissionEmailEffects {
  updateEmail?: DeferredEmailPatch | null;
  destroyEmail?: boolean;
  /** What the destroy may spend: the request's when it has one (`destroyEffectIn`). */
  budget?: DestroyBudget | undefined;
}

/**
 * Which Email the effects touched: its id when it was updated or destroyed, else null, and the
 * refusal when an update could not be applied.
 */
export interface SubmissionEmailOutcome {
  updated: string | null;
  /**
   * With `updated`: the Mailboxes the Email kept when the label rules left a different set than the
   * update asked for (adding Trash or Junk), for the implicit Email/set's `updated` entry.
   */
  placed?: string[];
  destroyed: string | null;
  notUpdated: {
    emailId: string;
    error: NotFound | InvalidProperties | Forbidden;
  } | null;
  /**
   * The Email onSuccessDestroyEmail left in place: a protected share notice (`protectEmail`), refused
   * as Email/set destroy refuses it, for the implicit Email/set's `notDestroyed`.
   */
  notDestroyed?: { emailId: string; error: Forbidden | RateLimit };
}

/** A Submission just created, with what its onSuccess effects did to the Email. */
export interface SubmissionCreated {
  id: string;
  email: SubmissionEmailOutcome;
  /** An SMTP retry: `id` is the Submission that holds the `submitKey`, and nothing was written. */
  duplicate?: true;
}

/** The draft a send destroyed through onSuccessDestroyEmail, for an undo or a failed send to store again. */
export interface DestroyedDraft {
  blobHash: string;
  keywords: string[];
  mailboxIds: string[];
  receivedAt: string;
}

/**
 * What taking back a create's onSuccess effects did (docs/jmap-conformance.md item S8): nothing to
 * take back; the patched properties restored; left alone because the Email changed since, is gone
 * or refused the restore; or a destroyed draft the caller must store again.
 */
export type SubmissionRevert =
  | { kind: "none" }
  | { kind: "restored"; emailId: string }
  | { kind: "skipped"; emailId: string; reason: "changed" | "gone" | "refused" }
  | { kind: "recreate"; emailId: string; draft: DestroyedDraft };

export interface SubmissionPatch {
  deliveryStatus?: Record<string, unknown>;
  providerIds?: Record<string, string>;
  undoStatus?: UndoStatus;
  started?: boolean;
}

export interface SubmissionView {
  id: string;
  origin: SubmissionOrigin;
  emailId: string | null;
  identityId: string;
  threadId: string | null;
  envelope: Record<string, unknown>;
  mimeHash: string;
  mimeSize: number;
  sendAt: number;
  createdAt: number;
  undoStatus: UndoStatus;
  /** A FUTURERELEASE hold was asked for. */
  held: boolean;
  /** Its budgets and Directory reservation are taken; false while a held Submission waits. */
  reserved: boolean;
  createdBy: string | null;
  onSuccessDestroyEmail: boolean;
  onSuccessUpdateEmail: DeferredEmailPatch | null;
  recipients: string[];
  reservationDay: string | null;
  reservationReleased: boolean;
  deliveryStatus: Record<string, unknown>;
  providerIds: Record<string, string>;
  started: boolean;
  finalized: boolean;
  /** Finalized with every recipient failed permanently; it no longer blocks resubmission. */
  failed: boolean;
  onSuccessApplied: boolean;
  createdChange: number;
  updatedChange: number;
  /** SMTP: the client's Message-ID, without angle brackets. */
  messageId: string | null;
  /** SMTP: the last reportable event of a finalized Submission, from which retention counts. */
  settledAt: number | null;
}

/** An Email's set-valued properties an onSuccess update patched, as member lists. */
interface PatchedProperties {
  keywords?: string[];
  mailboxIds?: string[];
}

/** `submissions.revertJson`: what undo needs to take back a create's onSuccess effects. */
interface RevertRecord {
  emailId: string;
  before?: PatchedProperties;
  after?: PatchedProperties;
  destroyed?: DestroyedDraft;
}

const PATCHABLE = ["keywords", "mailboxIds"] as const;

const patchedProperties = (
  view: { keywords: readonly string[]; mailboxIds: readonly string[] },
  patch: DeferredEmailPatch
): PatchedProperties =>
  Object.fromEntries(
    PATCHABLE.filter((key) => patch[key] !== undefined).map((key) => [
      key,
      view[key].toSorted(),
    ])
  );

/** A Submission's Change; JMAP never learns of an SMTP one, so it records none. */
const recordSubmission = (
  tx: Tx,
  origin: SubmissionOrigin,
  id: number | string,
  kind: "created" | "updated" | "destroyed"
): void => {
  if (origin === "jmap") {
    tx.record("EmailSubmission", id, kind);
  }
};

/** An SMTP create's `submitKey` and `messageId` columns. */
const smtpKeys = (input: SubmissionInput): [string | null, string | null] => [
  input.submitKey ?? null,
  input.messageId ?? null,
];

/** An SMTP Submission's retention starts at `now` (`settledAt`); null keeps any other's. */
const settledAt = (origin: SubmissionOrigin, now: number): number | null =>
  origin === "smtp" ? now : null;

/**
 * A finalized SMTP Submission's retention starts again at every change of its deliveryStatus, a
 * late event; null keeps `settledAt`.
 */
const resettled = (
  current: Pick<SubmissionView, "origin" | "finalized" | "deliveryStatus">,
  deliveryStatus: Record<string, unknown>,
  now: number
): number | null =>
  current.finalized &&
  JSON.stringify(deliveryStatus) !== JSON.stringify(current.deliveryStatus)
    ? settledAt(current.origin, now)
    : null;

/**
 * A force-canceled Submission's deliveryStatus: for SMTP with a `reply`, each recipient neither
 * accepted nor failed fails with it, keeping what was reported of it; else unchanged.
 */
const failUnsent = (
  submission: Pick<
    SubmissionView,
    "origin" | "recipients" | "providerIds" | "deliveryStatus"
  >,
  reply: string | undefined
): Record<string, unknown> => {
  const status = { ...submission.deliveryStatus };
  if (submission.origin !== "smtp" || reply === undefined) {
    return status;
  }
  for (const recipient of submission.recipients) {
    const entry = status[recipient] as DsnStatus | undefined;
    if (!submission.providerIds[recipient] && entry?.delivered !== "no") {
      status[recipient] = {
        delivered: "no",
        displayed: "unknown",
        smtpReply: reply,
        ...(entry?.reported ? { reported: entry.reported } : {}),
      };
    }
  }
  return status;
};

/** A Submission's failure effects: the JMAP revert, or the Submission an SMTP DSN will report. */
const failureEffects = (
  submission: Pick<SubmissionView, "id" | "origin">,
  revert: SubmissionRevert
): SubmissionFailureEffects =>
  submission.origin === "jmap"
    ? { origin: "jmap", revert }
    : { origin: "smtp", submissionId: submission.id };

/**
 * Whether a new Submission is held, when it is released, whether it can be undone until then, and
 * its reservation day: none for a held one, which reserves at release.
 */
const submissionTiming = (
  input: SubmissionInput,
  now: number
): {
  held: boolean;
  reservationDay: string | null;
  sendAt: number;
  undoStatus: UndoStatus;
} => {
  const held = input.holdUntil !== null;
  return {
    held,
    reservationDay: held ? null : (input.reservationDay ?? null),
    sendAt: submissionSendAt(input.holdUntil, input.undoWindowSeconds, now),
    undoStatus: held || input.undoWindowSeconds > 0 ? "pending" : "final",
  };
};

/** A create's sizes, times and reservation day are in range. */
const wellFormedNumbers = (input: SubmissionInput): boolean =>
  isUnsignedInt(input.mimeSize) &&
  input.mimeHash.length > 0 &&
  isUnsignedInt(input.undoWindowSeconds) &&
  (input.holdUntil === null || Number.isSafeInteger(input.holdUntil)) &&
  (input.reservationDay === undefined ||
    input.reservationDay === null ||
    /^\d{4}-\d{2}-\d{2}$/u.test(input.reservationDay));

/**
 * Only an SMTP Submission has no Email and Thread, and it has none of JMAP's onSuccess effects or
 * Share-link replacement.
 */
const fitsOrigin = (input: SubmissionInput): boolean => {
  const jmap = input.origin === "jmap";
  const noJmapEffects =
    input.replacement === undefined &&
    !input.onSuccessUpdateEmail &&
    input.onSuccessDestroyEmail !== true;
  const noSmtpKeys = !input.submitKey && !input.messageId;
  return (
    (jmap || input.origin === "smtp") &&
    (input.emailId === null) !== jmap &&
    (input.threadId === null) !== jmap &&
    (jmap ? noSmtpKeys : noJmapEffects)
  );
};

/**
 * A create's own shape, before the store is read: the origin's rules (only an SMTP Submission has
 * no Email, and it has no onSuccess effects or replacement), 1 to 50 well-formed recipients, and its
 * numbers. The recipients lowercased and deduplicated.
 */
const submissionShape = (
  input: SubmissionInput
): Result<
  string[],
  InvalidProperties | InvalidRecipients | TooManyRecipients
> => {
  if (!fitsOrigin(input)) {
    return Result.err(new InvalidProperties({ properties: ["origin"] }));
  }
  const recipients = [
    ...new Set(input.recipients.map((recipient) => recipient.toLowerCase())),
  ];
  if (recipients.length > 50) {
    return Result.err(
      new TooManyRecipients({
        description: "at most 50 recipients are allowed",
      })
    );
  }
  if (
    recipients.length === 0 ||
    recipients.some((recipient) => !/^[^\r\n]+@[^\r\n]+$/u.test(recipient))
  ) {
    return Result.err(
      new InvalidRecipients({ description: "invalid envelope recipients" })
    );
  }
  return wellFormedNumbers(input)
    ? Result.ok(recipients)
    : Result.err(new InvalidProperties({ properties: ["submission"] }));
};

export type CreateSubmissionError =
  | ForbiddenToSend
  | HeldQuotaExceeded
  | InvalidProperties
  | InvalidRecipients
  | NotFound
  | OverQuota
  | RateLimit
  | TooManyRecipients;

/** Applies one deferred set edit to the current members. */
const applySetEdit = (
  current: readonly string[],
  edit: DeferredSetEdit
): Set<string> => {
  const next = new Set(edit.replace ?? current);
  for (const member of edit.add ?? []) {
    next.add(member);
  }
  for (const member of edit.remove ?? []) {
    next.delete(member);
  }
  return next;
};

const sameMembers = (a: ReadonlySet<string>, b: readonly string[]): boolean =>
  a.size === new Set(b).size && b.every((member) => a.has(member));

/**
 * The Mailboxes an update kept, when the label rules left a different set than it asked for
 * (adding Trash or Junk); else null.
 */
export const collapsed = (
  requested: readonly string[] | undefined,
  kept: string[] | null
): string[] | null =>
  requested !== undefined &&
  kept !== null &&
  !sameMembers(new Set(kept), requested)
    ? kept
    : null;

interface SubmissionRow {
  id: number;
  origin: SubmissionOrigin;
  emailId: number | null;
  identityId: number;
  threadId: number | null;
  createdAt: number;
  held: number;
  reserved: number;
  createdBy: string | null;
  envelopeJson: string;
  recipientsJson: string;
  reservationDay: string | null;
  reservationReleased: number;
  sendAt: number;
  undoStatus: UndoStatus;
  deliveryStatusJson: string;
  providerIdsJson: string;
  mimeHash: string;
  mimeSize: number;
  started: number;
  finalized: number;
  failed: number;
  onSuccessUpdateEmailJson: string | null;
  onSuccessDestroyEmail: number;
  onSuccessApplied: number;
  revertJson: string | null;
  createdChange: number;
  updatedChange: number;
  messageId: string | null;
  settledAt: number | null;
}

const submissionFromRow = (row: SubmissionRow): SubmissionView => ({
  createdAt: row.createdAt,
  createdBy: row.createdBy,
  createdChange: row.createdChange,
  deliveryStatus: JSON.parse(row.deliveryStatusJson) as Record<string, unknown>,
  emailId: row.emailId === null ? null : String(row.emailId),
  envelope: JSON.parse(row.envelopeJson) as Record<string, unknown>,
  failed: row.failed === 1,
  finalized: row.finalized === 1,
  held: row.held === 1,
  id: String(row.id),
  identityId: String(row.identityId),
  messageId: row.messageId,
  mimeHash: row.mimeHash,
  mimeSize: row.mimeSize,
  onSuccessApplied: row.onSuccessApplied === 1,
  onSuccessDestroyEmail: row.onSuccessDestroyEmail === 1,
  onSuccessUpdateEmail:
    row.onSuccessUpdateEmailJson === null
      ? null
      : (JSON.parse(row.onSuccessUpdateEmailJson) as DeferredEmailPatch),
  origin: row.origin,
  providerIds: JSON.parse(row.providerIdsJson) as Record<string, string>,
  recipients: JSON.parse(row.recipientsJson) as string[],
  reservationDay: row.reservationDay,
  reservationReleased: row.reservationReleased === 1,
  reserved: row.reserved === 1,
  sendAt: row.sendAt,
  settledAt: row.settledAt,
  started: row.started === 1,
  threadId: row.threadId === null ? null : String(row.threadId),
  undoStatus: row.undoStatus,
  updatedChange: row.updatedChange,
});

export const listSubmissions = (ctx: StoreContext): SubmissionView[] =>
  ctx.db
    .exec<SubmissionRow>(
      `SELECT s.*, b.size AS mimeSize FROM submissions s
         JOIN submission_blobs b ON b.hash = s.mimeHash ORDER BY s.id`
    )
    .map((row) => submissionFromRow(row));

export const getSubmission = (
  ctx: StoreContext,
  id: string
): SubmissionView | null => {
  const parsed = parseId(id);
  if (parsed === null) {
    return null;
  }
  const [row] = ctx.db.exec<SubmissionRow>(
    `SELECT s.*, b.size AS mimeSize FROM submissions s
       JOIN submission_blobs b ON b.hash = s.mimeHash WHERE s.id = ?`,
    parsed
  );
  return row ? submissionFromRow(row) : null;
};

export const emailForMessageId = (
  ctx: StoreContext,
  messageId: string
): string | null => {
  const own = ctx.db.exec<{ id: number }>(
    "SELECT id FROM emails WHERE messageId = ? LIMIT 2",
    messageId
  );
  if (own.length > 0) {
    return own.length === 1 ? String(own[0]?.id) : null;
  }
  const sent = ctx.db.exec<{ emailId: number }>(
    `SELECT DISTINCT s.emailId FROM thread_refs r
       JOIN emails e ON e.threadId = r.threadId
       JOIN submissions s ON s.emailId = e.id
       WHERE r.messageId = ?
         AND EXISTS (SELECT 1 FROM json_each(s.providerIdsJson) p WHERE p.value IN (?, ?))
       LIMIT 2`,
    messageId,
    messageId,
    `<${messageId}>`
  );
  return sent.length === 1 ? String(sent[0]?.emailId) : null;
};

export const recordSentThreadRef = (
  ctx: StoreContext,
  messageId: string,
  submission: Pick<SubmissionView, "threadId" | "messageId">
): void => {
  if (submission.threadId === null) {
    if (submission.messageId !== null) {
      ctx.db.run(
        "INSERT OR IGNORE INTO thread_refs(messageId, threadId) SELECT ?, threadId FROM thread_refs WHERE messageId = ?",
        messageId,
        submission.messageId
      );
    }
    return;
  }
  if (
    ctx.db.exec(
      "SELECT 1 FROM threads WHERE id = ?",
      Number(submission.threadId)
    ).length > 0
  ) {
    ctx.db.run(
      "INSERT OR IGNORE INTO thread_refs(messageId, threadId) VALUES (?, ?)",
      messageId,
      Number(submission.threadId)
    );
  }
};

/**
 * In a create's transaction: the Submission holding an SMTP create's `submitKey` within the
 * window, else null, with an older holder's key cleared so the new Submission can take it.
 */
const takeSubmitKey = (
  ctx: StoreContext,
  input: SubmissionInput,
  now: number
): string | null => {
  if (input.origin !== "smtp" || !input.submitKey) {
    return null;
  }
  const [row] = ctx.db.exec<{ id: number; createdAt: number }>(
    "SELECT id, createdAt FROM submissions WHERE submitKey = ?",
    input.submitKey
  );
  if (!row) {
    return null;
  }
  if (row.createdAt > now - SUBMIT_KEY_WINDOW_MS) {
    return String(row.id);
  }
  ctx.db.run("UPDATE submissions SET submitKey = NULL WHERE id = ?", row.id);
  return null;
};

/** A JMAP Submission's Email, or any Submission's Identity, that does not exist. */
const missingReference = (
  ctx: StoreContext,
  input: SubmissionInput
): NotFound | null => {
  const emailId = input.emailId === null ? null : parseId(input.emailId);
  if (
    input.origin === "jmap" &&
    (emailId === null || !emailRow(ctx, emailId))
  ) {
    return new NotFound({ description: `Email ${input.emailId} not found` });
  }
  const identityId = parseId(input.identityId);
  return identityId === null ||
    ctx.db.exec("SELECT 1 FROM identities WHERE id = ?", identityId).length ===
      0
    ? new NotFound({ description: `Identity ${input.identityId} not found` })
    : null;
};

/** The Directory cache flag or the `meta` marker; either suspends sending. */
export const sendingSuspended = (ctx: StoreContext): boolean =>
  readSettings(ctx).sendingSuspended ||
  readMeta(ctx.db, "sending_suspended") === 1;

export const checkSendBudget = (
  ctx: StoreContext,
  count: number,
  now: number = ctx.now(),
  rolling = true
): Result<void, RateLimit> => {
  const settings = readSettings(ctx);
  const windows = [
    {
      label: "daily recipient budget",
      limit: effectiveSendBudget(settings, now),
      windowMs: DAY_MS,
    },
    {
      label: "recipient burst limit",
      limit: settings.burstPerMinute,
      windowMs: 60_000,
    },
  ];
  for (const { label, limit, windowMs } of windows) {
    const excess = rolling
      ? countRecentRecipients(ctx, windowMs, now) + count - limit
      : count - limit;
    if (excess <= 0) {
      continue;
    }
    if (count > limit) {
      return Result.err(
        new RateLimit({
          description: `Account ${label} of ${limit} is below this submission's ${count} recipients`,
        })
      );
    }
    // The excess-th oldest row in the window is the last one that must age out.
    const [row] = ctx.db.exec<{ at: number }>(
      "SELECT at FROM send_log WHERE at > ? AND at <= ? ORDER BY at LIMIT 1 OFFSET ?",
      now - windowMs,
      now,
      excess - 1
    );
    const retryAt = new Date((row?.at ?? now) + windowMs).toISOString();
    return Result.err(
      new RateLimit({
        description: `Account ${label} of ${limit} exceeded; retry after ${retryAt}`,
      })
    );
  }
  return Result.ok();
};

/**
 * Refuses a held Submission past the per-user quota on held mail (RFC 4865 §6): the Account has
 * `MAX_HELD_SUBMISSIONS` waiting, or the held MIME would take it past its soft storage limit.
 */
const checkHeldQuota = (
  ctx: StoreContext,
  mimeSize: number
): Result<void, HeldQuotaExceeded> => {
  const [held] = ctx.db.exec<{ n: number }>(
    `SELECT count(*) AS n FROM (SELECT 1 FROM submissions
       WHERE held = 1 AND undoStatus = 'pending' LIMIT ?)`,
    MAX_HELD_SUBMISSIONS
  );
  if ((held?.n ?? 0) >= MAX_HELD_SUBMISSIONS) {
    return Result.err(
      new HeldQuotaExceeded({
        description: `at most ${MAX_HELD_SUBMISSIONS} held Submissions may wait to be sent`,
      })
    );
  }
  if (usedBytes(ctx) + mimeSize > readSettings(ctx).quotaSoftBytes) {
    return Result.err(
      new HeldQuotaExceeded({
        description: "storage quota exceeded; held mail counts against it",
      })
    );
  }
  return Result.ok();
};

/**
 * A held Submission's quota (`checkHeldQuota`); an SMTP one's MIME, which counts against the
 * quota unless the Account already holds it, is refused past the hard limit.
 */
const checkQuota = (
  ctx: StoreContext,
  input: SubmissionInput
): Result<void, HeldQuotaExceeded | OverQuota> => {
  if (input.holdUntil !== null) {
    return checkHeldQuota(ctx, input.mimeSize);
  }
  // MIME a content root already holds is counted once (`retainSubmissionBlob`).
  return input.origin === "smtp" &&
    usedBytes(ctx) + input.mimeSize > readSettings(ctx).quotaHardBytes &&
    blobStatus(ctx, input.mimeHash) === null
    ? Result.err(
        new OverQuota({ description: "the Account's storage is full" })
      )
    : Result.ok();
};

/** Checks what a create may refuse before it writes anything; the lowercased recipients. */
const validateSubmission = (
  ctx: StoreContext,
  tx: Tx,
  input: SubmissionInput
): Result<string[], CreateSubmissionError> => {
  const shape = submissionShape(input);
  if (shape.isErr()) {
    return shape;
  }
  const missing = missingReference(ctx, input);
  if (missing) {
    return Result.err(missing);
  }
  if (sendingSuspended(ctx)) {
    return Result.err(
      new ForbiddenToSend({
        description: "sending is suspended for this Account",
      })
    );
  }
  // Canceled and fully failed Submissions do not block a new one (index submissions_email_active).
  if (
    input.emailId !== null &&
    ctx.db.exec(
      "SELECT 1 FROM submissions WHERE emailId = ? AND undoStatus <> 'canceled' AND failed = 0",
      Number(input.emailId)
    ).length > 0
  ) {
    return Result.err(
      new InvalidProperties({
        description: "the Email has already been submitted",
        properties: ["emailId"],
      })
    );
  }
  const held = input.holdUntil !== null;
  const budget = checkSendBudget(ctx, shape.value.length, tx.now, !held);
  if (budget.isErr()) {
    return budget;
  }
  const quota = checkQuota(ctx, input);
  return quota.isErr() ? quota : shape;
};

/**
 * The Email and Thread a JMAP Submission sends: the draft, or the rewritten Email that replaces
 * it (Share links), delivered here and the draft destroyed.
 */
const submittedEmail = (
  ctx: StoreContext,
  tx: Tx,
  input: SubmissionInput
): Result<
  { emailId: number; threadId: number },
  InvalidProperties | NotFound
> => {
  const originalEmail = Number(input.emailId);
  let emailId = originalEmail;
  let threadId = parseId(input.threadId ?? "");
  if (input.replacement) {
    const delivered = deliverIn(
      ctx,
      tx,
      input.replacement.record,
      input.replacement.placement
    );
    if (delivered.isErr()) {
      return Result.err(delivered.error);
    }
    if (!delivered.value.created) {
      return Result.err(
        new InvalidProperties({
          description: "rewritten Email already exists",
          properties: ["replacement"],
        })
      );
    }
    emailId = Number(delivered.value.emailId);
    threadId = Number(delivered.value.threadId);
    const old = emailRow(ctx, originalEmail);
    if (!old) {
      throw new Panic({
        message: "submission replacement lost its source Email",
      });
    }
    destroyEmailIn(ctx, tx, old, destroyBudget(1));
  }
  const email = emailRow(ctx, emailId);
  if (!email || threadId === null || email.threadId !== threadId) {
    return Result.err(new InvalidProperties({ properties: ["threadId"] }));
  }
  return Result.ok({ emailId, threadId });
};

/** Counts a Submission's final MIME against the quota the first time the Account holds it. */
const retainSubmissionBlob = (
  ctx: StoreContext,
  tx: Tx,
  hash: string,
  size: number
): void => {
  const [mime] = ctx.db.exec<{ refcount: number }>(
    "SELECT refcount FROM submission_blobs WHERE hash = ?",
    hash
  );
  if (mime) {
    ctx.db.run(
      "UPDATE submission_blobs SET refcount = refcount + 1, deleteAfter = NULL WHERE hash = ?",
      hash
    );
    return;
  }
  ctx.db.run(
    "INSERT INTO submission_blobs (hash, size, refcount, deleteAfter) VALUES (?, ?, 1, NULL)",
    hash,
    size
  );
  if (
    ctx.db.exec("SELECT 1 FROM blobs WHERE hash = ?", hash).length === 0 &&
    ctx.db.exec("SELECT 1 FROM sieve_blobs WHERE hash = ?", hash).length === 0
  ) {
    tx.usedBytesDelta += size;
  }
};

/** The `send_log` rows the budgets count, one per recipient of a reserved Submission. */
const logSends = (
  ctx: StoreContext,
  tx: Tx,
  id: number,
  recipients: readonly string[]
): void => {
  for (const recipient of recipients) {
    ctx.db.run(
      "INSERT INTO send_log (recipient, at, submissionId) VALUES (?, ?, ?)",
      recipient,
      tx.now,
      id
    );
  }
};

/**
 * Writes a valid Submission's row, its `send_log` rows unless it is held, and its `send` job;
 * its id.
 */
const insertSubmission = (
  ctx: StoreContext,
  tx: Tx,
  input: SubmissionInput,
  recipients: readonly string[],
  sent: { emailId: number | null; threadId: number | null }
): number => {
  const { held, reservationDay, sendAt, undoStatus } = submissionTiming(
    input,
    tx.now
  );
  const updateEmail = input.onSuccessUpdateEmail ?? null;
  // An SMTP Submission records no Change (`recordSubmission`), so it takes no change id.
  const change =
    input.origin === "jmap"
      ? tx.changeId()
      : readMeta(ctx.db, "change_counter");
  const [inserted] = ctx.db.exec<{ id: number }>(
    `INSERT INTO submissions
          (origin, emailId, identityId, threadId, envelopeJson, recipientsJson, reservationDay,
           reservationReleased, sendAt, createdAt, undoStatus, held, reserved, createdBy,
           deliveryStatusJson, providerIdsJson, mimeHash, started, finalized, onSuccessUpdateEmailJson,
           onSuccessDestroyEmail, onSuccessApplied, createdChange, updatedChange, submitKey, messageId)
         VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 0, ?, ?, 0, ?, ?, ?, ?) RETURNING id`,
    input.origin,
    sent.emailId,
    Number(input.identityId),
    sent.threadId,
    JSON.stringify(input.envelope),
    JSON.stringify(recipients),
    reservationDay,
    sendAt,
    tx.now,
    undoStatus,
    Number(held),
    Number(!held),
    input.createdBy ?? null,
    JSON.stringify(input.deliveryStatus ?? {}),
    JSON.stringify(input.providerIds ?? {}),
    input.mimeHash,
    updateEmail ? JSON.stringify(updateEmail) : null,
    Number(input.onSuccessDestroyEmail === true),
    change,
    change,
    ...smtpKeys(input)
  );
  if (!inserted) {
    throw new Panic({ message: "submission insert returned no id" });
  }
  const { id } = inserted;
  if (!held) {
    logSends(ctx, tx, id, recipients);
  }
  ctx.db.run(
    "INSERT INTO jobs (kind, dueAt, payloadJson) VALUES ('send', ?, ?)",
    sendAt,
    JSON.stringify({ submissionId: String(id) })
  );
  recordSubmission(tx, input.origin, id, "created");
  return id;
};

/**
 * onSuccessDestroyEmail: destroys the Email, charging `budget`, but a protected share notice,
 * which stays, and one past the budget, each reported as Email/set destroy would refuse it.
 */
const destroyEffectIn = (
  ctx: StoreContext,
  tx: Tx,
  email: EmailRow,
  outcome: SubmissionEmailOutcome,
  budget: DestroyBudget
): { applied: boolean; changed: boolean; outcome: SubmissionEmailOutcome } => {
  const emailId = String(email.id);
  const allowed = protection(email.id, protectedEmails(ctx));
  if (allowed.isErr()) {
    outcome.notDestroyed = { emailId, error: allowed.error };
    return { applied: true, changed: false, outcome };
  }
  if (destroySpent(budget)) {
    outcome.notDestroyed = {
      emailId,
      error: new RateLimit({
        description: "this request destroyed all it may; destroy it again",
      }),
    };
    return { applied: true, changed: false, outcome };
  }
  destroyEmailIn(ctx, tx, email, budget);
  outcome.destroyed = emailId;
  return { applied: true, changed: true, outcome };
};

const mailboxExists = (ctx: StoreContext, mailboxId: string): boolean => {
  const n = parseId(mailboxId);
  return (
    n !== null &&
    ctx.db.exec("SELECT 1 FROM mailboxes WHERE id = ?", n).length > 0
  );
};

/**
 * Turns a deferred patch into an EmailPatch against the Email as it is now. Mailbox ids that
 * no longer exist are skipped; a replacement left with none leaves Memberships alone.
 */
export const resolveDeferredPatch = (
  ctx: StoreContext,
  emailId: string,
  deferred: DeferredEmailPatch
): EmailPatch => {
  const view = getEmail(ctx, emailId);
  if (!view) {
    return {};
  }
  const patch: { -readonly [K in keyof EmailPatch]: EmailPatch[K] } = {};
  if (deferred.keywords) {
    const next = applySetEdit(view.keywords, deferred.keywords);
    patch.addKeywords = [...next].filter((k) => !view.keywords.includes(k));
    patch.removeKeywords = view.keywords.filter((k) => !next.has(k));
  }
  if (deferred.mailboxIds) {
    const exists = (mailboxId: string): boolean =>
      mailboxExists(ctx, mailboxId);
    const { add = [], remove = [], replace } = deferred.mailboxIds;
    const edit: DeferredSetEdit = { add: add.filter(exists), remove };
    if (replace !== undefined) {
      edit.replace = replace.filter(exists);
    }
    if (edit.replace?.length !== 0) {
      const next = applySetEdit(view.mailboxIds, edit);
      if (next.size > 0 && !sameMembers(next, view.mailboxIds)) {
        patch.mailboxIds = [...next];
      }
    }
  }
  return patch;
};

/**
 * onSuccessUpdateEmail: updates the Email as the system, all or nothing as Email/set would: a
 * patch naming a protected share notice's Mailboxes is refused whole, `forbidden`, while one of
 * its Keywords alone applies. `applied` is false when the update was refused.
 */
const updateEffectIn = (
  ctx: StoreContext,
  tx: Tx,
  email: EmailRow,
  deferred: DeferredEmailPatch,
  outcome: SubmissionEmailOutcome
): { applied: boolean; changed: boolean; outcome: SubmissionEmailOutcome } => {
  const emailId = String(email.id);
  const placement = (): string =>
    JSON.stringify(
      [getEmail(ctx, emailId)].map((view) => [
        view?.keywords.toSorted(),
        view?.mailboxIds.toSorted(),
      ])
    );
  const before = placement();
  const patch = resolveDeferredPatch(ctx, emailId, deferred);
  // Guarded as Email/set is: a protected share notice refuses a patch naming its Mailboxes whole.
  const updated = updateEmailIn(ctx, tx, emailId, patch, null, "system", () =>
    protectedEmails(ctx)
  );
  if (updated.isErr()) {
    if (updated.error._tag === "modified") {
      throw new Panic({
        message: "an update with no unchangedSince was refused",
      });
    }
    outcome.notUpdated = { emailId, error: updated.error };
    return { applied: false, changed: false, outcome };
  }
  outcome.updated = emailId;
  const placed = collapsed(patch.mailboxIds, updated.value.mailboxIds);
  if (placed) {
    outcome.placed = placed;
  }
  return { applied: true, changed: placement() !== before, outcome };
};

/**
 * Applies onSuccess effects to a Submission's Email in the caller's transaction. Destroy wins
 * over update. `applied` is false only when an update was refused; `changed` is whether the
 * update moved the Email's keywords or Mailboxes. A successful update reports the Email as
 * updated even when it changed nothing, as Email/set would.
 */
export const applyEmailEffectsIn = (
  ctx: StoreContext,
  tx: Tx,
  emailId: string | null,
  effects: SubmissionEmailEffects
): { applied: boolean; changed: boolean; outcome: SubmissionEmailOutcome } => {
  const outcome: SubmissionEmailOutcome = {
    destroyed: null,
    notUpdated: null,
    updated: null,
  };
  // An SMTP Submission has no Email for effects to touch.
  if (emailId === null) {
    return { applied: !effects.updateEmail, changed: false, outcome };
  }
  const id = parseId(emailId);
  const email = id === null ? undefined : emailRow(ctx, id);
  if (!email) {
    if (effects.updateEmail) {
      outcome.notUpdated = {
        emailId,
        error: new NotFound({ description: `Email ${emailId} not found` }),
      };
    }
    return { applied: !effects.updateEmail, changed: false, outcome };
  }
  if (effects.destroyEmail) {
    return destroyEffectIn(
      ctx,
      tx,
      email,
      outcome,
      effects.budget ?? destroyBudget(1)
    );
  }
  if (!effects.updateEmail) {
    return { applied: true, changed: false, outcome };
  }
  return updateEffectIn(ctx, tx, email, effects.updateEmail, outcome);
};

/**
 * Applies a create's onSuccess effects and records how to take them back: the patched properties
 * before and after an update, or the draft a destroy removed. A destroy is recorded for every
 * send, undoable or not, since a send every recipient refused or a suspension stores it again.
 */
const applyCreateEffectsIn = (
  ctx: StoreContext,
  tx: Tx,
  submissionId: number,
  emailId: string,
  effects: SubmissionEmailEffects
): SubmissionEmailOutcome => {
  const before = getEmail(ctx, emailId);
  const applied = applyEmailEffectsIn(ctx, tx, emailId, effects);
  let revert: RevertRecord | null = null;
  if (before && applied.outcome.destroyed) {
    revert = {
      destroyed: {
        blobHash: before.blobHash,
        keywords: before.keywords,
        mailboxIds: before.mailboxIds,
        receivedAt: before.receivedAt,
      },
      emailId,
    };
  } else if (before && applied.changed && effects.updateEmail) {
    const after = getEmail(ctx, emailId);
    if (after) {
      revert = {
        after: patchedProperties(after, effects.updateEmail),
        before: patchedProperties(before, effects.updateEmail),
        emailId,
      };
    }
  }
  ctx.db.run(
    "UPDATE submissions SET onSuccessApplied = 1, revertJson = ? WHERE id = ?",
    revert ? JSON.stringify(revert) : null,
    submissionId
  );
  return applied.outcome;
};

/**
 * A Shared Account's Sent copy of an SMTP Submission (ADR 0068): a new Email of the submitted
 * bytes in the Sent Mailbox, `$seen` for every User, through the store's create path. The
 * Submission's blob row already holds the bytes, so the copy adds no usage. None without a Sent
 * Mailbox.
 */
const fileSentCopyIn = (
  ctx: StoreContext,
  tx: Tx,
  record: DeliveryRecord
): void => {
  const [sent] = ctx.db.exec<{ id: number }>(
    "SELECT id FROM mailboxes WHERE role = ?",
    "sent"
  );
  if (sent) {
    // Its only refusals, an unparseable receivedAt or a Mailbox gone, come before any write.
    createEmailIn(ctx, tx, record, {
      keywords: ["$seen"],
      mailboxIds: [String(sent.id)],
    });
  }
};

/**
 * Records a Submission and enqueues its send at `sendAt`: the end of a FUTURERELEASE hold or of
 * the undo window. One that is neither held nor undoable is `final` at once. A held one takes no
 * `send_log` rows and no Directory reservation: the send job takes both at release.
 */
const createSubmissionIn = (
  ctx: StoreContext,
  tx: Tx,
  input: SubmissionInput
): Result<SubmissionCreated, CreateSubmissionError> => {
  const valid = validateSubmission(ctx, tx, input);
  if (valid.isErr()) {
    return valid;
  }
  const sent =
    input.origin === "jmap"
      ? submittedEmail(ctx, tx, input)
      : Result.ok({ emailId: null, threadId: null });
  if (sent.isErr()) {
    return Result.err(sent.error);
  }
  retainSubmissionBlob(ctx, tx, input.mimeHash, input.mimeSize);
  const id = insertSubmission(ctx, tx, input, valid.value, sent.value);
  if (input.origin === "smtp" && input.sentCopy?.blobHash === input.mimeHash) {
    fileSentCopyIn(ctx, tx, input.sentCopy);
  }
  const updateEmail = input.onSuccessUpdateEmail ?? null;
  const destroyEmail = input.onSuccessDestroyEmail === true;
  const { emailId } = sent.value;
  const email =
    emailId !== null && (updateEmail || destroyEmail)
      ? applyCreateEffectsIn(ctx, tx, id, String(emailId), {
          budget: input.destroyBudget,
          destroyEmail,
          updateEmail,
        })
      : { destroyed: null, notUpdated: null, updated: null };
  return Result.ok({ email, id: String(id) });
};

export const createSubmission = (
  ctx: StoreContext,
  input: SubmissionInput
): Result<SubmissionCreated, CreateSubmissionError> =>
  mutate(ctx, (tx) => {
    // Before any check: the retry of a committed message is answered with it, even when its own
    // send_log rows now leave no budget. Two racing submits serialise here.
    const holder = takeSubmitKey(ctx, input, tx.now);
    return holder === null
      ? createSubmissionIn(ctx, tx, input)
      : Result.ok({
          duplicate: true as const,
          email: { destroyed: null, notUpdated: null, updated: null },
          id: holder,
        });
  });

export const submissionByKey = (
  ctx: StoreContext,
  submitKey: string,
  now: number = ctx.now()
): string | null => {
  const [row] = ctx.db.exec<{ id: number }>(
    "SELECT id FROM submissions WHERE submitKey = ? AND createdAt > ?",
    submitKey,
    now - SUBMIT_KEY_WINDOW_MS
  );
  return row ? String(row.id) : null;
};

export const heldSubmissionsBy = (
  ctx: StoreContext,
  createdBy: string,
  before: number
): string[] =>
  ctx.db
    .exec<{ id: number }>(
      `SELECT id FROM submissions
         WHERE createdBy = ? AND held = 1 AND undoStatus = 'pending' AND createdAt < ?
         ORDER BY id`,
      createdBy,
      before
    )
    .map((row) => String(row.id));

export const reserveHeldSubmission = (
  ctx: StoreContext,
  id: string,
  day: string | null
): Result<void, CannotUnsend> =>
  mutate(ctx, (tx): Result<void, CannotUnsend> => {
    const current = getSubmission(ctx, id);
    if (current?.reserved) {
      return Result.ok();
    }
    if (current?.undoStatus !== "pending" || current.finalized) {
      return Result.err(
        new CannotUnsend({
          description: `Submission ${id} is gone, canceled or ended`,
        })
      );
    }
    logSends(ctx, tx, Number(id), current.recipients);
    ctx.db.run(
      "UPDATE submissions SET reserved = 1, reservationDay = ? WHERE id = ?",
      day,
      Number(id)
    );
    return Result.ok();
  });

/**
 * Takes back a create's onSuccess effects in the caller's transaction, at most once. An update is
 * restored only while the patched properties still hold what it set, so a later client edit is
 * never overwritten; Mailboxes destroyed since are left out. A destroyed draft is returned for the
 * caller to store again, since that needs its parsed message.
 */
const revertCreateEffectsIn = (
  ctx: StoreContext,
  tx: Tx,
  submissionId: string
): SubmissionRevert => {
  const [row] = ctx.db.exec<{ revertJson: string | null }>(
    "SELECT revertJson FROM submissions WHERE id = ?",
    Number(submissionId)
  );
  if (!row?.revertJson) {
    return { kind: "none" };
  }
  ctx.db.run(
    "UPDATE submissions SET revertJson = NULL WHERE id = ?",
    Number(submissionId)
  );
  const record = JSON.parse(row.revertJson) as RevertRecord;
  const { emailId } = record;
  if (record.destroyed) {
    return { draft: record.destroyed, emailId, kind: "recreate" };
  }
  const view = getEmail(ctx, emailId);
  if (!(view && record.before && record.after)) {
    return { emailId, kind: "skipped", reason: "gone" };
  }
  const { before, after } = record;
  if (
    PATCHABLE.some((key) => {
      const set = after[key];
      return set !== undefined && !sameMembers(new Set(set), view[key]);
    })
  ) {
    return { emailId, kind: "skipped", reason: "changed" };
  }
  const patch: { -readonly [K in keyof EmailPatch]: EmailPatch[K] } = {};
  if (before.keywords) {
    const wanted = new Set(before.keywords);
    patch.addKeywords = before.keywords.filter(
      (keyword) => !view.keywords.includes(keyword)
    );
    patch.removeKeywords = view.keywords.filter(
      (keyword) => !wanted.has(keyword)
    );
  }
  if (before.mailboxIds) {
    const existing = before.mailboxIds.filter((id) => mailboxExists(ctx, id));
    if (existing.length === 0) {
      return { emailId, kind: "skipped", reason: "gone" };
    }
    patch.mailboxIds = existing;
  }
  return updateEmailIn(
    ctx,
    tx,
    emailId,
    patch,
    null,
    "system",
    UNGUARDED
  ).isErr()
    ? { emailId, kind: "skipped", reason: "refused" }
    : { emailId, kind: "restored" };
};

export const applySubmissionEmailEffects = (
  ctx: StoreContext,
  emailId: string,
  effects: SubmissionEmailEffects
): SubmissionEmailOutcome =>
  mutate(ctx, (tx) =>
    Result.ok(applyEmailEffectsIn(ctx, tx, emailId, effects).outcome)
  ).unwrap();

/**
 * Queues the `smtp dsn` job for an SMTP Submission with a report due (`dueDsnReports`), unless
 * one is queued: the job reads what is due when it runs.
 */
const queueDsnIn = (
  ctx: StoreContext,
  tx: Tx,
  submission: Pick<
    SubmissionView,
    "id" | "origin" | "envelope" | "deliveryStatus"
  >
): void => {
  // JMAP Submissions, the common case, read no settings; nor does an SMTP one with no recipient
  // waiting on events, the only ones `outbound.events` decides for.
  const due =
    reportsDsns(submission) &&
    (dueDsnReports(submission, true).length > 0 ||
      (awaitsEvents(submission.deliveryStatus) &&
        readSettings(ctx).outboundEvents === false &&
        dueDsnReports(submission, false).length > 0));
  if (!due) {
    return;
  }
  ctx.db.run(
    `INSERT INTO jobs (kind, dueAt, payloadJson) SELECT ?, ?, ?
       WHERE NOT EXISTS (SELECT 1 FROM jobs WHERE kind = ? AND json_extract(payloadJson, '$.submissionId') = ?)`,
    SMTP_DSN_JOB,
    tx.now,
    JSON.stringify({ submissionId: submission.id }),
    SMTP_DSN_JOB,
    submission.id
  );
};

export const updateSubmission = (
  ctx: StoreContext,
  id: string,
  patch: SubmissionPatch
): Result<void, NotFound | InvalidProperties> =>
  mutate(ctx, (tx): Result<void, NotFound | InvalidProperties> => {
    const current = getSubmission(ctx, id);
    if (!current) {
      return Result.err(
        new NotFound({ description: `Submission ${id} not found` })
      );
    }
    if (patch.undoStatus === "canceled") {
      return Result.err(new InvalidProperties({ properties: ["undoStatus"] }));
    }
    const next = {
      deliveryStatus: keepReported(current, patch.deliveryStatus),
      providerIds: patch.providerIds ?? current.providerIds,
      started: patch.started ?? current.started,
      undoStatus: patch.undoStatus ?? current.undoStatus,
    };
    if (
      JSON.stringify(next) ===
      JSON.stringify({
        deliveryStatus: current.deliveryStatus,
        providerIds: current.providerIds,
        started: current.started,
        undoStatus: current.undoStatus,
      })
    ) {
      return Result.ok();
    }
    ctx.db.run(
      `UPDATE submissions SET deliveryStatusJson = ?, providerIdsJson = ?, started = ?, undoStatus = ?,
         settledAt = coalesce(?, settledAt) WHERE id = ?`,
      JSON.stringify(next.deliveryStatus),
      JSON.stringify(next.providerIds),
      Number(next.started),
      next.undoStatus,
      resettled(current, next.deliveryStatus, tx.now),
      Number(id)
    );
    queueDsnIn(ctx, tx, { ...current, deliveryStatus: next.deliveryStatus });
    recordSubmission(tx, current.origin, id, "updated");
    return Result.ok();
  });

export const markSubmissionStarted = (
  ctx: StoreContext,
  id: string
): Result<void, NotFound | CannotUnsend> =>
  mutate(ctx, (tx): Result<void, NotFound | CannotUnsend> => {
    const current = getSubmission(ctx, id);
    if (!current) {
      return Result.err(
        new NotFound({ description: `Submission ${id} not found` })
      );
    }
    if (current.undoStatus === "canceled") {
      return Result.err(
        new CannotUnsend({ description: "the Submission was canceled" })
      );
    }
    if (!current.started) {
      ctx.db.run("UPDATE submissions SET started = 1 WHERE id = ?", Number(id));
      recordSubmission(tx, current.origin, id, "updated");
    }
    return Result.ok();
  });

export const cancelSubmission = (
  ctx: StoreContext,
  id: string,
  effects: SubmissionEmailEffects = {}
): Result<
  SubmissionEmailOutcome & { revert: SubmissionRevert },
  NotFound | CannotUnsend
> =>
  mutate(
    ctx,
    (
      tx
    ): Result<
      SubmissionEmailOutcome & { revert: SubmissionRevert },
      NotFound | CannotUnsend
    > => {
      const current = getSubmission(ctx, id);
      if (!current) {
        return Result.err(
          new NotFound({ description: `Submission ${id} not found` })
        );
      }
      if (current.started || current.undoStatus !== "pending") {
        return Result.err(
          new CannotUnsend({
            description: "the Submission can no longer be canceled",
          })
        );
      }
      ctx.db.run(
        "UPDATE submissions SET undoStatus = 'canceled' WHERE id = ?",
        Number(id)
      );
      ctx.db.run(
        "DELETE FROM jobs WHERE kind = 'send' AND json_extract(payloadJson, '$.submissionId') = ?",
        id
      );
      ctx.db.run("DELETE FROM send_log WHERE submissionId = ?", Number(id));
      const revert = revertCreateEffectsIn(ctx, tx, id);
      if (revert.kind === "restored" || revert.kind === "recreate") {
        ctx.db.run(
          "UPDATE submissions SET onSuccessApplied = 0 WHERE id = ?",
          Number(id)
        );
      }
      recordSubmission(tx, current.origin, id, "updated");
      return Result.ok({
        ...applyEmailEffectsIn(ctx, tx, current.emailId, effects).outcome,
        revert,
      });
    }
  );

export const forceCancelSubmission = (
  ctx: StoreContext,
  id: string,
  unsentReply?: string
): Result<SubmissionFailureEffects, NotFound> =>
  mutate(ctx, (tx): Result<SubmissionFailureEffects, NotFound> => {
    const current = getSubmission(ctx, id);
    if (!current) {
      return Result.err(
        new NotFound({ description: `Submission ${id} not found` })
      );
    }
    if (current.finalized || current.undoStatus === "canceled") {
      return Result.ok(failureEffects(current, { kind: "none" }));
    }
    const deliveryStatus = failUnsent(current, unsentReply);
    // A recipient already took it: it ends `final` (RFC 8621 §7), not canceled, and not failed.
    ctx.db.run(
      `UPDATE submissions SET finalized = 1, settledAt = ?, deliveryStatusJson = ?,
           undoStatus = CASE WHEN providerIdsJson <> '{}' THEN 'final' ELSE 'canceled' END
         WHERE id = ?`,
      settledAt(current.origin, tx.now),
      JSON.stringify(deliveryStatus),
      Number(id)
    );
    const revert =
      Object.keys(current.providerIds).length === 0
        ? revertCreateEffectsIn(ctx, tx, id)
        : ({ kind: "none" } as const);
    ctx.db.run(
      "UPDATE submissions SET revertJson = NULL, onSuccessApplied = ? WHERE id = ?",
      Number(
        current.onSuccessApplied &&
          revert.kind !== "restored" &&
          revert.kind !== "recreate"
      ),
      Number(id)
    );
    ctx.db.run(
      "DELETE FROM jobs WHERE kind = 'send' AND json_extract(payloadJson, '$.submissionId') = ?",
      id
    );
    const accepted = new Set(
      Object.keys(current.providerIds).map((value) => value.toLowerCase())
    );
    for (const row of ctx.db.exec<{ recipient: string }>(
      "SELECT recipient FROM send_log WHERE submissionId = ?",
      Number(id)
    )) {
      if (!accepted.has(row.recipient.toLowerCase())) {
        ctx.db.run(
          "DELETE FROM send_log WHERE submissionId = ? AND recipient = ?",
          Number(id),
          row.recipient
        );
      }
    }
    queueDsnIn(ctx, tx, { ...current, deliveryStatus });
    recordSubmission(tx, current.origin, id, "updated");
    return Result.ok(failureEffects(current, revert));
  });

export const markSubmissionReservationReleased = (
  ctx: StoreContext,
  id: string
): Result<void, NotFound> =>
  mutate(ctx, (): Result<void, NotFound> => {
    const current = getSubmission(ctx, id);
    if (!current) {
      return Result.err(
        new NotFound({ description: `Submission ${id} not found` })
      );
    }
    if (!current.reservationReleased) {
      ctx.db.run(
        "UPDATE submissions SET reservationReleased = 1 WHERE id = ?",
        Number(id)
      );
    }
    return Result.ok();
  });

export const finalizeSubmission = (
  ctx: StoreContext,
  id: string,
  accepted: boolean
): Result<SubmissionFailureEffects, NotFound | InvalidProperties> =>
  mutate(
    ctx,
    (tx): Result<SubmissionFailureEffects, NotFound | InvalidProperties> => {
      const current = getSubmission(ctx, id);
      if (!current) {
        return Result.err(
          new NotFound({ description: `Submission ${id} not found` })
        );
      }
      if (current.finalized) {
        return Result.ok(failureEffects(current, { kind: "none" }));
      }
      if (current.undoStatus === "canceled") {
        return Result.err(
          new InvalidProperties({ properties: ["undoStatus"] })
        );
      }
      let revert: SubmissionRevert = { kind: "none" };
      let onSuccessApplied: boolean;
      if (current.onSuccessApplied) {
        if (!accepted) {
          revert = revertCreateEffectsIn(ctx, tx, id);
        }
        onSuccessApplied =
          revert.kind !== "restored" && revert.kind !== "recreate";
      } else {
        onSuccessApplied =
          accepted &&
          applyEmailEffectsIn(ctx, tx, current.emailId, {
            destroyEmail: current.onSuccessDestroyEmail === true,
            updateEmail: current.onSuccessUpdateEmail ?? null,
          }).applied;
      }
      ctx.db.run(
        `UPDATE submissions SET undoStatus = 'final', started = 1, finalized = 1, failed = ?,
         onSuccessApplied = ?, revertJson = NULL, settledAt = ? WHERE id = ?`,
        Number(!accepted),
        Number(onSuccessApplied),
        settledAt(current.origin, tx.now),
        Number(id)
      );
      queueDsnIn(ctx, tx, current);
      recordSubmission(tx, current.origin, id, "updated");
      return Result.ok(failureEffects(current, revert));
    }
  );

export const recordDsnReported = (
  ctx: StoreContext,
  id: string,
  reports: readonly { recipient: string; action: DsnReport }[]
): void => {
  // One statement, so no transaction of its own; it records no Change, as for any SMTP update.
  const current = getSubmission(ctx, id);
  if (!current) {
    return;
  }
  const status = { ...current.deliveryStatus } as Record<string, DsnStatus>;
  for (const { recipient, action } of reports) {
    const entry = status[recipient];
    if (entry) {
      status[recipient] = {
        ...entry,
        reported: [...(entry.reported ?? []), action],
      };
    }
  }
  ctx.db.run(
    "UPDATE submissions SET deliveryStatusJson = ? WHERE id = ?",
    JSON.stringify(status),
    Number(id)
  );
};

/** Deletes an inactive Submission's row and releases what it held, in the caller's transaction. */
const destroySubmissionIn = (
  ctx: StoreContext,
  tx: Tx,
  current: Pick<
    SubmissionView,
    "id" | "origin" | "mimeHash" | "reservationReleased"
  >
): void => {
  const { id } = current;
  ctx.db.run("DELETE FROM submissions WHERE id = ?", Number(id));
  if (current.reservationReleased) {
    // Already released through the Submission; a queued release job would release it again
    // from the values it carries.
    ctx.db.run(
      "DELETE FROM jobs WHERE kind = 'release reservation' AND json_extract(payloadJson, '$.submissionId') = ?",
      id
    );
  }
  ctx.db.run(
    "UPDATE send_log SET submissionId = NULL WHERE submissionId = ?",
    Number(id)
  );
  ctx.db.run(
    `UPDATE submission_blobs SET refcount = refcount - 1,
         deleteAfter = CASE WHEN refcount = 1 THEN ? ELSE deleteAfter END
       WHERE hash = ?`,
    tx.now + BLOB_GRACE_MS,
    current.mimeHash
  );
  recordSubmission(tx, current.origin, id, "destroyed");
};

export const destroySubmission = (
  ctx: StoreContext,
  id: string,
  effects: SubmissionEmailEffects = {}
): Result<SubmissionEmailOutcome, NotFound | Forbidden> =>
  mutate(ctx, (tx): Result<SubmissionEmailOutcome, NotFound | Forbidden> => {
    const current = getSubmission(ctx, id);
    if (!current) {
      return Result.err(
        new NotFound({ description: `Submission ${id} not found` })
      );
    }
    if (current.undoStatus !== "canceled" && !current.finalized) {
      return Result.err(
        new Forbidden({
          description: "an active Submission cannot be destroyed",
        })
      );
    }
    destroySubmissionIn(ctx, tx, current);
    return Result.ok(
      applyEmailEffectsIn(ctx, tx, current.emailId, effects).outcome
    );
  });

export const pruneSmtpSubmissions = (
  ctx: StoreContext,
  now: number = ctx.now(),
  limit = 500
): number =>
  mutate(ctx, (tx): Result<number, never> => {
    ctx.db.run(
      "UPDATE submissions SET submitKey = NULL WHERE submitKey IS NOT NULL AND createdAt <= ?",
      now - SUBMIT_KEY_WINDOW_MS
    );
    const due = ctx.db.exec<{
      id: number;
      mimeHash: string;
      reservationReleased: number;
    }>(
      `SELECT id, mimeHash, reservationReleased FROM submissions
         WHERE origin = 'smtp' AND finalized = 1 AND settledAt < ?
         ORDER BY settledAt LIMIT ?`,
      now - SMTP_SUBMISSION_RETENTION_MS,
      limit
    );
    for (const row of due) {
      destroySubmissionIn(ctx, tx, {
        id: String(row.id),
        mimeHash: row.mimeHash,
        origin: "smtp",
        // Their queued release jobs go below, in one search of the jobs.
        reservationReleased: false,
      });
    }
    const released = due
      .filter((row) => row.reservationReleased === 1)
      .map((row) => String(row.id));
    if (released.length > 0) {
      ctx.db.run(
        `DELETE FROM jobs WHERE kind = 'release reservation'
           AND json_extract(payloadJson, '$.submissionId') IN (SELECT value FROM json_each(?))`,
        JSON.stringify(released)
      );
    }
    return Result.ok(due.length);
  }).unwrap();
