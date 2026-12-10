// The Account's side of `smtp(ctx, op)`: what the store owns of an SMTP send, re-checked here
// although the session checked the header (the From Identity, `identityForFrom`) and assembled the
// MIME: the Identity and its Domain, suspension, the budgets and the Directory reservation, the
// hard quota and the submitKey. The session's bytes are trusted as the JMAP edge's Role headers are
// (ADR 0001); the contract version catches a session of another deploy.
import type { BlobAccess } from "@cubby/jmap";
import { parseDelivery } from "@cubby/mime";
import type { DeliveryRecord } from "@cubby/model";
import {
  checkIdentitySendable,
  checkSmtpMailFrom,
  effectiveSendBudget,
  matchesIdentity,
  MAX_RECIPIENTS,
  MAX_SEND_SIZE,
  uniqueRecipients,
  validMailbox,
} from "@cubby/store";
import type { AccountStore, Db } from "@cubby/store";

import type {
  AccountSettings,
  DirectoryRpc,
  InternalContext,
} from "../contracts";
import { hashAddress } from "../inbound/common";
import { NO_SEND_PERMISSION } from "../smtp/ops";
import type {
  SmtpOp,
  SmtpPreflightResult,
  SmtpRefusal,
  SmtpRefusalKind,
  SmtpSubmitResult,
} from "../smtp/ops";
import { recentlyDeleted } from "./blob-holds";
import { DAY, HOUR } from "./persistence";
import { sendingSuspended } from "./suspension";

type PreflightOp = Extract<SmtpOp, { op: "preflight" }>;
type SubmitOp = Extract<SmtpOp, { op: "submit" }>;

/** Each refusal's SMTP reply (RFC 5321 §4.2, RFC 3463). */
const SMTP_REPLIES: Readonly<Record<SmtpRefusalKind, string>> = {
  budget: "451 4.7.0",
  domainNotReady: "451 4.3.5",
  forbidden: "550 5.7.1",
  forbiddenFrom: "550 5.7.1",
  invalid: "554 5.5.4",
  overQuota: "452 4.2.2",
  suspended: "550 5.7.1",
  tooManyRecipients: "554 5.5.3",
};

const refuse = (
  refused: SmtpRefusalKind,
  description: string
): SmtpRefusal => ({
  description,
  refused,
  reply: SMTP_REPLIES[refused],
});

/**
 * Why the caller may not send as the Account, or null. Only a member or admin sends (ADR 0001): a
 * Grant of either role, its owner's implicit one included. A reader, a read-only app password
 * (ADR 0056), or a caller reaching it by Object shares alone, never does; a restricted one without
 * mail:send (ADR 0065) is told it lacks the Permission, as the session's MAIL tells it.
 */
const sendRefusal = (ctx: InternalContext): SmtpRefusal | null => {
  if (ctx.readOnly === true || ctx.allow?.includes("mail:send") === false) {
    return refuse("forbidden", NO_SEND_PERMISSION);
  }
  return ctx.role === "member" || ctx.role === "admin"
    ? null
    : refuse("forbidden", "you may not send as this Account");
};

const SUSPENDED = "sending is suspended for this Account";
const BUDGET_SPENT = "recipient budget reached";

/** Recipients the rolling day budget and the per-minute burst both still have room for. */
const remainingBudget = (
  store: AccountStore,
  settings: AccountSettings,
  now: number
): number =>
  Math.max(
    0,
    Math.min(
      effectiveSendBudget(settings, now) -
        store.countRecentRecipients(DAY, now),
      settings.burstPerMinute - store.countRecentRecipients(60_000, now)
    )
  );

/** At MAIL, or for From's Account at the end of DATA: may the caller send from here, and how much. */
export const smtpPreflight = (
  store: AccountStore,
  db: Db,
  settings: AccountSettings,
  ctx: InternalContext,
  op: PreflightOp,
  now: number
): SmtpPreflightResult => {
  const refused = sendRefusal(ctx);
  if (refused !== null) {
    return refused;
  }
  if (op.mailFrom !== undefined) {
    const mailFrom = checkSmtpMailFrom(op.mailFrom, settings.addresses);
    if (mailFrom.isErr()) {
      return refuse("forbidden", mailFrom.error.description);
    }
  }
  if (settings.disabled || sendingSuspended(db, settings)) {
    return refuse("suspended", SUSPENDED);
  }
  const remaining = remainingBudget(store, settings, now);
  const budget = remaining === 0 ? store.checkSendBudget(1, now) : null;
  return {
    identities: store.listIdentities().map((identity) => ({
      email: identity.email,
      id: identity.id,
      ready: checkIdentitySendable(identity.email, settings).isOk(),
    })),
    remaining,
    retry:
      budget?.isErr() === true
        ? (budget.error.description ?? BUDGET_SPENT)
        : null,
  };
};

/**
 * ESMTP parameters as the envelope keeps them: null, or strings (or null) by keyword. The DSN rules
 * read them as such (the worker README's "SMTP submission's parameters").
 */
const stringParameters = (parameters: unknown): boolean =>
  parameters === null ||
  (typeof parameters === "object" &&
    !Array.isArray(parameters) &&
    Object.values(parameters).every(
      (value) => value === null || typeof value === "string"
    ));

/**
 * A submit's own shape: 1 to 50 SMTP mailboxes with string parameters, a size up to the send limit,
 * a hash and a key.
 */
const wellFormed = (op: SubmitOp): boolean =>
  op.rcptTo.length > 0 &&
  op.rcptTo.length <= MAX_RECIPIENTS &&
  op.rcptTo.every(
    (rcpt) => validMailbox(rcpt.email) && stringParameters(rcpt.parameters)
  ) &&
  stringParameters(op.mailParameters) &&
  Number.isSafeInteger(op.size) &&
  op.size > 0 &&
  op.size <= MAX_SEND_SIZE &&
  op.mimeHash.length > 0 &&
  op.submitKey.length > 0;

/** The Identity is still this Account's to send as, and its Domain ready: that Domain. */
const sendingDomain = (
  store: AccountStore,
  settings: AccountSettings,
  op: SubmitOp
): string | SmtpRefusal => {
  const identity = store.getIdentity(op.identityId);
  if (!identity || !matchesIdentity(op.envelopeFrom, identity.email)) {
    return refuse(
      "forbiddenFrom",
      "From must be exactly one mailbox: an Identity's address or a +tag subaddress of it"
    );
  }
  const sendable = checkIdentitySendable(identity.email, settings);
  if (sendable.isOk()) {
    return sendable.value;
  }
  // Domain readiness flaps with DNS, so it is a temporary refusal; a moved Address is not.
  return settings.addresses.includes(identity.email.toLowerCase())
    ? refuse("domainNotReady", sendable.error.description)
    : refuse("forbiddenFrom", sendable.error.description);
};

/** The budgets' refusal of `count` recipients, or null when they fit now. */
const budgetRefusal = (
  store: AccountStore,
  settings: AccountSettings,
  count: number,
  now: number
): SmtpRefusal | null => {
  const budget = store.checkSendBudget(count, now);
  if (budget.isOk()) {
    return null;
  }
  const ceiling = Math.min(
    effectiveSendBudget(settings, now),
    settings.burstPerMinute
  );
  return refuse(
    count > ceiling ? "tooManyRecipients" : "budget",
    budget.error.description ?? BUDGET_SPENT
  );
};

/** `createSubmission`'s refusals as SMTP's. */
const CREATE_REFUSALS: Readonly<Record<string, SmtpRefusalKind>> = {
  forbiddenToSend: "suspended",
  notFound: "forbiddenFrom",
  overQuota: "overQuota",
  rateLimit: "budget",
};

export interface SmtpSubmitDeps {
  store: AccountStore;
  db: Db;
  settings: AccountSettings;
  ctx: InternalContext;
  directory: Pick<DirectoryRpc, "reserveSends" | "releaseSends">;
  now: number;
  /** Who submits, for a revoked Grant; null for the owner. */
  createdBy: string | null;
  /** The key the log's address HMAC is keyed with (`INTERNAL_MARKER`), as delivery logs do. */
  marker: string;
  /** A Shared Account's Sent copy (`sentCopyOf`), filed with the Submission; else null. */
  sentCopy?: DeliveryRecord | null;
}

/** What a submit checks before it reserves: its recipients and sending Domain, or the answer. */
const checkSubmit = (
  deps: SmtpSubmitDeps,
  op: SubmitOp
):
  | { domain: string; rcptTo: SubmitOp["rcptTo"] }
  | SmtpRefusal
  | { duplicate: true; submissionId: string } => {
  const { store, db, settings, now } = deps;
  const refused = sendRefusal(deps.ctx);
  if (refused !== null) {
    return refused;
  }
  if (!wellFormed(op)) {
    return refuse("invalid", "invalid submission");
  }
  // A retry of a committed message is answered as committed, before the checks a later
  // suspension or budget would fail, and before it takes a reservation; createSubmission checks
  // again in its transaction.
  const holder = store.submissionByKey(op.submitKey, now);
  if (holder !== null) {
    return { duplicate: true, submissionId: holder };
  }
  if (settings.disabled || sendingSuspended(db, settings)) {
    return refuse("suspended", SUSPENDED);
  }
  const domain = sendingDomain(store, settings, op);
  if (typeof domain !== "string") {
    return domain;
  }
  const rcptTo = uniqueRecipients(op.rcptTo);
  return (
    budgetRefusal(store, settings, rcptTo.length, now) ?? { domain, rcptTo }
  );
};

/** `createSubmission` with origin smtp, its refusals as SMTP's. */
const createSmtpSubmission = (
  deps: SmtpSubmitDeps,
  op: SubmitOp,
  rcptTo: SubmitOp["rcptTo"],
  reservationDay: string
): SmtpSubmitResult => {
  const result = deps.store.createSubmission({
    createdBy: deps.createdBy,
    emailId: null,
    envelope: {
      mailFrom: { email: op.envelopeFrom, parameters: op.mailParameters },
      rcptTo,
      ...(op.mailFrom === null ? { nullReversePath: true } : {}),
    },
    holdUntil: null,
    identityId: op.identityId,
    messageId: op.messageId,
    mimeHash: op.mimeHash,
    mimeSize: op.size,
    origin: "smtp",
    recipients: rcptTo.map((rcpt) => rcpt.email),
    reservationDay,
    sentCopy: deps.sentCopy ?? null,
    submitKey: op.submitKey,
    threadId: null,
    undoWindowSeconds: 0,
  });
  if (result.isErr()) {
    const { error } = result;
    return refuse(
      CREATE_REFUSALS[error._tag] ?? "invalid",
      ("description" in error ? error.description : undefined) ??
        "invalid submission"
    );
  }
  const { id, duplicate } = result.value;
  return { duplicate: duplicate === true, submissionId: id };
};

/**
 * The checks before anything is reserved, then the reservation and `createSubmission`; a refusal,
 * the committed Submission, or the one a submit with the same key committed. A reservation not
 * followed by a new Submission is released.
 */
const commitSubmit = async (
  deps: SmtpSubmitDeps,
  op: SubmitOp
): Promise<SmtpSubmitResult> => {
  const checked = checkSubmit(deps, op);
  if (!("domain" in checked)) {
    return checked;
  }
  const { domain, rcptTo } = checked;
  const { ctx, directory } = deps;
  const reservation = await directory.reserveSends(ctx, domain, rcptTo.length);
  if (!reservation.ok) {
    return refuse(
      "budget",
      `${reservation.scope} recipient limit; retry in ${reservation.retryAfter}s`
    );
  }
  let result: SmtpSubmitResult | null = null;
  try {
    result = createSmtpSubmission(deps, op, rcptTo, reservation.day);
    if ("submissionId" in result && !result.duplicate) {
      // The client's MAIL FROM is logged as an HMAC, never stored or sent: the envelope is From's
      // Identity.
      console.log(
        JSON.stringify({
          mailFrom:
            op.mailFrom === null
              ? null
              : await hashAddress(op.mailFrom.toLowerCase(), deps.marker),
          outcome: "smtpSubmitted",
          requestId: ctx.requestId,
          submissionId: result.submissionId,
        })
      );
    }
    return result;
  } finally {
    if (!(result && "submissionId" in result && !result.duplicate)) {
      await directory.releaseSends(ctx, domain, rcptTo.length, reservation.day);
    }
  }
};

/**
 * A Shared Account's Sent copy of a submit (ADR 0068): the MIME the session put under this
 * Account's prefix, read and parsed before the queue, so `createSubmission` files it in the
 * Submission's transaction. Null for any other Account, for a submit refused on its face, and for
 * bytes not found, which leave the send without a copy.
 */
export const sentCopyOf = async (
  blobs: Pick<BlobAccess, "read">,
  ctx: InternalContext,
  op: SubmitOp,
  now: number
): Promise<DeliveryRecord | null> => {
  if (
    ctx.sharedAccount !== true ||
    sendRefusal(ctx) !== null ||
    !wellFormed(op)
  ) {
    return null;
  }
  const raw = await blobs.read(`b${op.mimeHash}`);
  return raw?.byteLength === op.size
    ? parseDelivery(
        raw,
        { from: null, to: null },
        op.mimeHash,
        new Date(now).toISOString(),
        { trustAuth: false }
      )
    : null;
};

/** Holds MIME no Submission took as an unreferenced blob for an hour, so the blob job deletes it. */
export const discardMime = (
  store: AccountStore,
  mimeHash: string,
  size: number,
  now: number
): void => {
  if (
    mimeHash.length > 0 &&
    Number.isSafeInteger(size) &&
    size >= 0 &&
    store.blobStatus(mimeHash) === null
  ) {
    store.retainUnreferencedBlob(mimeHash, size, now + HOUR);
  }
};

/**
 * One SMTP submit. MIME the session put that no new Submission took, after a refusal, a duplicate or
 * a fault, is discarded (`discardMime`). A committed hash the blob delete job removed within the day
 * answers `repairBlob`.
 */
export const smtpSubmit = async (
  deps: SmtpSubmitDeps,
  op: SubmitOp
): Promise<SmtpSubmitResult> => {
  let result: SmtpSubmitResult | null = null;
  try {
    result = await commitSubmit(deps, op);
  } finally {
    if (!(result && "submissionId" in result && !result.duplicate)) {
      discardMime(deps.store, op.mimeHash, op.size, deps.now);
    }
  }
  return "submissionId" in result &&
    recentlyDeleted(deps.db, op.mimeHash, deps.now)
    ? { ...result, repairBlob: true }
    : result;
};
