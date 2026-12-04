// The AccountStore's MDNs: the checks and the queue of MDN/send and SMTP's MDN record.
import {
  Forbidden,
  ForbiddenToSend,
  InvalidProperties,
  NotFound,
  Panic,
  RateLimit,
  Result,
} from "@cubby/result";

import type { StoreContext } from "../core/context";
import { mutate } from "../core/transaction";
import { updateEmailIn } from "../mail/email-store";
import type { EmailUpdateError } from "../mail/email-store";
import { getEmail, mailboxIdByRole } from "../mail/read-store";
import type { EmailView } from "../mail/read-store";
import { MDN_HOURLY_CAP, MDN_SENT_KEYWORD, MdnAlreadySent } from "./mdn-policy";
import {
  UNGUARDED,
  checkSendBudget,
  collapsed,
  resolveDeferredPatch,
  sendingSuspended,
} from "./submission-store";
import type {
  DeferredEmailPatch,
  SubmissionEmailOutcome,
} from "./submission-store";

export const HOUR_MS = 3_600_000;

/** Why an MDN may not be sent for an Email now (`checkMdn`). */
export type MdnRefusal =
  | Forbidden
  | ForbiddenToSend
  | MdnAlreadySent
  | NotFound
  | RateLimit;

export type MdnQueueError = MdnRefusal | InvalidProperties;

/** An MDN for `queueMdn` to queue. */
export interface MdnInput {
  emailId: string;
  /** The MDN/send call's onSuccessUpdateEmail for it, which must set `$mdnsent`. */
  updateEmail: DeferredEmailPatch;
  /** The one Disposition-Notification-To address, counted against the send budget. */
  recipient: string;
  /** The `send` job's payload, reserved already; the worker's to read. */
  sendJob: Readonly<Record<string, unknown>>;
}

/**
 * A refusal of an update without `unchangedSince` and without a guard (`UNGUARDED`), which is never
 * `Modified` or `Forbidden`.
 */
export const unconditional = <T>(
  result: Result<T, EmailUpdateError>
): Result<T, NotFound | InvalidProperties> =>
  result.mapError((refused) => {
    if (refused._tag === "modified" || refused._tag === "forbidden") {
      throw new Panic({
        message: "an unguarded update with no unchangedSince was refused",
      });
    }
    return refused;
  });

/** MDNs sent in the hour before `now`, by MDN/send and over SMTP: ADR 0023's hourly cap counts both. */
const mdnsLastHour = (ctx: StoreContext, now: number): number => {
  const [sent] = ctx.db.exec<{ n: number }>(
    `SELECT (SELECT count(*) FROM mdn_sent WHERE at > ?)
         + (SELECT count(*) FROM smtp_mdn_sent WHERE at > ?) AS n`,
    now - HOUR_MS,
    now - HOUR_MS
  );
  return sent?.n ?? 0;
};

/** Why `checkMdn` refuses an Email it found, short of the send budget; null when it does not. */
const mdnRefusal = (
  ctx: StoreContext,
  email: EmailView,
  now: number
): MdnRefusal | null => {
  if (
    email.keywords.includes(MDN_SENT_KEYWORD) ||
    ctx.db.exec("SELECT 1 FROM mdn_sent WHERE emailId = ?", Number(email.id))
      .length > 0
  ) {
    return new MdnAlreadySent({
      description: "an MDN was already sent for this Email",
    });
  }
  const junk = mailboxIdByRole(ctx, "junk");
  if (email.keywords.includes("$junk") || email.mailboxIds.includes(junk)) {
    return new Forbidden({ description: "no MDN is sent for junk mail" });
  }
  if (sendingSuspended(ctx)) {
    return new ForbiddenToSend({
      description: "sending is suspended for this Account",
    });
  }
  return mdnsLastHour(ctx, now) >= MDN_HOURLY_CAP
    ? new RateLimit({ description: `at most ${MDN_HOURLY_CAP} MDNs an hour` })
    : null;
};

export const checkMdn = (
  ctx: StoreContext,
  emailId: string,
  now: number = ctx.now()
): Result<EmailView, MdnRefusal> => {
  const email = getEmail(ctx, emailId);
  if (!email) {
    return Result.err(
      new NotFound({ description: `Email ${emailId} not found` })
    );
  }
  const refused = mdnRefusal(ctx, email, now);
  return refused
    ? Result.err(refused)
    : checkSendBudget(ctx, 1, now).map(() => email);
};

export const recordSmtpMdn = (
  ctx: StoreContext,
  submissionId: string
): Result<void, RateLimit> =>
  mutate(ctx, (tx): Result<void, RateLimit> => {
    if (
      ctx.db.exec(
        "SELECT 1 FROM smtp_mdn_sent WHERE submissionId = ?",
        Number(submissionId)
      ).length > 0
    ) {
      return Result.ok();
    }
    if (mdnsLastHour(ctx, tx.now) >= MDN_HOURLY_CAP) {
      return Result.err(
        new RateLimit({
          description: `at most ${MDN_HOURLY_CAP} MDNs an hour`,
        })
      );
    }
    ctx.db.run(
      "INSERT INTO smtp_mdn_sent (submissionId, at) VALUES (?, ?)",
      Number(submissionId),
      tx.now
    );
    return Result.ok();
  });

export const queueMdn = (
  ctx: StoreContext,
  input: MdnInput
): Result<SubmissionEmailOutcome, MdnQueueError> =>
  mutate(ctx, (tx): Result<SubmissionEmailOutcome, MdnQueueError> => {
    const allowed = checkMdn(ctx, input.emailId, tx.now);
    if (allowed.isErr()) {
      return Result.err(allowed.error);
    }
    const email = allowed.value;
    const patch = resolveDeferredPatch(ctx, email.id, input.updateEmail);
    // checkMdn found no `$mdnsent`, so the update sets it only by adding it.
    if (!patch.addKeywords?.some((k) => k.toLowerCase() === MDN_SENT_KEYWORD)) {
      return Result.err(
        new InvalidProperties({
          description: `onSuccessUpdateEmail must set ${MDN_SENT_KEYWORD}`,
          properties: ["onSuccessUpdateEmail"],
        })
      );
    }
    // Like onSuccessUpdateEmail, it writes the shared Keywords (ADR 0024).
    const updated = unconditional(
      updateEmailIn(ctx, tx, email.id, patch, null, "jmap", UNGUARDED)
    );
    if (updated.isErr()) {
      return Result.err(updated.error);
    }
    ctx.db.run(
      "INSERT INTO send_log (recipient, at, submissionId) VALUES (?, ?, NULL)",
      input.recipient.toLowerCase(),
      tx.now
    );
    ctx.db.run(
      "INSERT INTO mdn_sent (emailId, at) VALUES (?, ?)",
      Number(email.id),
      tx.now
    );
    ctx.db.run(
      "INSERT INTO jobs (kind, dueAt, payloadJson) VALUES ('send', ?, ?)",
      tx.now,
      JSON.stringify(input.sendJob)
    );
    const outcome: SubmissionEmailOutcome = {
      destroyed: null,
      notUpdated: null,
      updated: email.id,
    };
    const placed = collapsed(patch.mailboxIds, updated.value.mailboxIds);
    if (placed) {
      outcome.placed = placed;
    }
    return Result.ok(outcome);
  });
