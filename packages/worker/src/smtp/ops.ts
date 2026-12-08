// The one RPC an SMTP session makes into the Account: `Account.smtp(ctx, op)`, a `preflight` at
// MAIL and one `submit` at the end of DATA. Every op carries the contract version; an Account built
// for another answers `{ stale: true }`, and the session answers `421 4.3.0` and closes. Every
// refusal is a typed `SmtpRefusal` carrying the reply the session answers with.

/**
 * The version of `SmtpOp` and `SmtpResult`. Raise it with any change to either, so a session of the
 * previous deploy ends instead of misreading.
 */
export const SMTP_CONTRACT = 1;

/**
 * The refusal of an app password that is read only (ADR 0056) or restricted without mail:send
 * (ADR 0065), at MAIL and in the Account.
 */
export const NO_SEND_PERMISSION = "This app password may not send mail";

/** An ESMTP parameter list as the client sent it (RFC 5321 §4.1.2), values xtext-decoded. */
export type SmtpParameters = Record<string, string | null> | null;

export type SmtpOp = { contract: number } & (
  | {
      op: "preflight";
      /**
       * At MAIL, the client's MAIL FROM, which must be one of this Account's Addresses or a `+tag`
       * of one (`checkSmtpMailFrom`). Absent for `<>` and for From's Account at the end of DATA.
       */
      mailFrom?: string;
    }
  | {
      op: "submit";
      /** The Identity From names (`identityForFrom`), of this Account. */
      identityId: string;
      /** Sender's mailbox, else From's: the envelope sender handed to Email Sending. */
      envelopeFrom: string;
      /** The client's MAIL FROM, logged with the Submission id, never sent; null for `<>`. */
      mailFrom: string | null;
      mailParameters: SmtpParameters;
      rcptTo: { email: string; parameters: SmtpParameters }[];
      /** The final MIME the session assembled and put under this Account's prefix. */
      mimeHash: string;
      size: number;
      /** The client's Message-ID, without angle brackets, or null when assembly added one. */
      messageId: string | null;
      /** The session's retry key (`submitKey` in `src/smtp/prepare.ts`). */
      submitKey: string;
    }
  | {
      /**
       * MIME the session put that no submit took, as on its error path after a failed or
       * unanswered submit: held as an unreferenced blob for an hour, so the blob job deletes it
       * unless a Submission holds it. Idempotent.
       */
      op: "discard";
      mimeHash: string;
      size: number;
    }
);

/**
 * Why an op is refused: `forbidden`, the caller is not
 * member or admin of this Account, or MAIL FROM is not one of its Addresses; `forbiddenFrom`, the
 * Identity or its Address is gone or does not match the envelope sender; `suspended`, sending is
 * suspended or the Account disabled; `domainNotReady`; `budget`, a rolling budget or a Directory
 * ceiling has no room now; `tooManyRecipients`, more than any budget can ever hold; `overQuota`,
 * past the hard storage limit; `invalid`, a malformed submit.
 */
export type SmtpRefusalKind =
  | "forbidden"
  | "forbiddenFrom"
  | "suspended"
  | "domainNotReady"
  | "budget"
  | "tooManyRecipients"
  | "overQuota"
  | "invalid";

export interface SmtpRefusal {
  refused: SmtpRefusalKind;
  description: string;
  /** The reply code and enhanced status code the session answers with, before the description. */
  reply: string;
}

export interface SmtpPreflight {
  /** This Account's Identities, each with whether its Domain is ready for sending. */
  identities: { id: string; email: string; ready: boolean }[];
  /** Recipients the rolling day and burst budgets have room for now. */
  remaining: number;
  /** With `remaining` 0: the budget's description, naming when it frees. */
  retry: string | null;
}

export type SmtpPreflightResult = SmtpPreflight | SmtpRefusal;

/**
 * A committed Submission, or the one an earlier submit with the same key committed. `repairBlob`:
 * the blob delete job removed an object of this hash within the day, perhaps after the session's
 * put, so the session puts the same bytes again before it answers (as inbound delivery does).
 */
export type SmtpSubmitResult =
  | { submissionId: string; duplicate: boolean; repairBlob?: true }
  | SmtpRefusal;

export type SmtpResult =
  | { stale: true }
  | SmtpPreflightResult
  | SmtpSubmitResult
  | { discarded: true };

export const smtpWrites = (op: unknown): boolean =>
  (op as { op?: string } | null)?.op === "submit";
