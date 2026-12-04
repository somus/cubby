import { ADDRESS_LIST_CAP, readSenderFields } from "@cubby/mime";
import type { MailAddress } from "@cubby/model";
import { Result } from "@cubby/result";
import {
  ACCOUNT_SETTING_DEFAULTS,
  checkHeaderSenders,
  checkIdentitySendable,
  checkMailFrom,
  checkRecipients,
  HOLD_PARAMETERS,
  planHold,
  uniqueRecipients,
} from "@cubby/store";
import type { AccountSettings, EmailView, IdentityView } from "@cubby/store";
import { z } from "zod";

import { fromTagged, jmapError } from "../core/errors";
import type { JmapError } from "../core/errors";
import type { Args, MethodContext } from "../core/types";
import { IdRef, invalidObject, resolveId } from "./common";

export const LINK_ATTACHMENTS = "urn:cubby:ext:linkLargeAttachments";

const Address = z.strictObject({
  email: z.string(),
  parameters: z.record(z.string(), z.string().nullable()).nullable().optional(),
});
export const SubmissionEnvelope = z.strictObject({
  mailFrom: Address,
  rcptTo: z.array(Address),
});
const Create = z.strictObject({
  emailId: IdRef,
  envelope: SubmissionEnvelope.nullable().optional(),
  identityId: IdRef,
  [LINK_ATTACHMENTS]: z.boolean().optional(),
  // Server-set (RFC 8621 §7), but meli 0.8.x always sends "final". Either value the server could
  // set itself is ignored and the server sets its own; "canceled" or anything else is refused.
  undoStatus: z.enum(["pending", "final"]).optional(),
});
type EnvelopeValue = z.infer<typeof SubmissionEnvelope>;

interface MessageAddresses {
  toJson: string;
  ccJson: string;
  bccJson: string;
}

const validateRecipients = (
  envelope: EnvelopeValue
): Result<void, JmapError> => {
  const recipients = checkRecipients(envelope.rcptTo);
  if (recipients.isErr()) {
    const { error } = recipients;
    return Result.err(
      error._tag === "invalidRecipients"
        ? jmapError("invalidRecipients", error.description, {
            invalidRecipients: error.invalidRecipients,
          })
        : fromTagged(error)
    );
  }
  // FUTURERELEASE's HOLDFOR and HOLDUNTIL are the only parameters: Email Sending takes none.
  const unsupported = [
    ...Object.keys(envelope.mailFrom.parameters ?? {}).filter(
      (name) => !HOLD_PARAMETERS.has(name.toLowerCase())
    ),
    ...envelope.rcptTo.flatMap((a) => Object.keys(a.parameters ?? {})),
  ];
  if (unsupported.length > 0) {
    return Result.err(
      jmapError(
        "invalidProperties",
        `SMTP parameter ${unsupported[0]} is not supported; only HOLDFOR or HOLDUNTIL on mailFrom`,
        { properties: ["envelope"] }
      )
    );
  }
  return Result.ok();
};

/** When the envelope's FUTURERELEASE hold ends, or null; a refused hold as Bulwark reads it. */
const holdOf = (
  envelope: EnvelopeValue,
  now: number,
  settings: AccountSettings
): Result<number | null, JmapError> => {
  const hold = planHold(
    envelope.mailFrom.parameters,
    now,
    settings.maxDelayedSendSeconds ??
      ACCOUNT_SETTING_DEFAULTS.maxDelayedSendSeconds
  );
  // Bulwark learns a lower limit from the description (docs/jmap-conformance.md item S3).
  return hold.isErr()
    ? Result.err(
        jmapError("invalidProperties", hold.error.description, {
          properties: ["envelope"],
        })
      )
    : Result.ok(hold.value);
};

export interface ValidSubmission {
  email: EmailView;
  identity: IdentityView;
  /** Recipients lowercased and deduplicated. A defaulted mailFrom is filled from the headers. */
  envelope: EnvelopeValue;
  domain: string;
  defaultEnvelope: boolean;
  linkAttachments: boolean;
  /** When a FUTURERELEASE hold ends (epoch ms); null when the send is not held. */
  holdUntil: number | null;
}

/** Checks one create object against the store; the headers are checked by validateSubmissionHeaders. */
export const validateSubmission = (
  ctx: MethodContext,
  raw: Args
): Result<ValidSubmission, JmapError> => {
  const parsed = Create.safeParse(raw);
  if (!parsed.success) {
    return Result.err(invalidObject(parsed.error));
  }
  const object = parsed.data;
  const emailId = resolveId(ctx, object.emailId);
  const identityId = resolveId(ctx, object.identityId);
  const email = emailId === null ? null : ctx.store.getEmail(emailId);
  const identity =
    identityId === null ? null : ctx.store.getIdentity(identityId);
  if (!(email && identity)) {
    return Result.err(jmapError("notFound", "Email or Identity not found"));
  }
  const settings = ctx.store.settings();
  const sendable = checkIdentitySendable(identity.email, settings);
  if (sendable.isErr()) {
    return Result.err(fromTagged(sendable.error));
  }
  const domain = sendable.value;
  let envelope: EnvelopeValue;
  if (object.envelope) {
    const mailFrom = checkMailFrom(
      object.envelope.mailFrom.email,
      identity.email
    );
    if (mailFrom.isErr()) {
      return Result.err(fromTagged(mailFrom.error));
    }
    envelope = {
      mailFrom: object.envelope.mailFrom,
      rcptTo: uniqueRecipients(object.envelope.rcptTo),
    };
  } else {
    const [row] = ctx.db.exec<MessageAddresses>(
      "SELECT toJson, ccJson, bccJson FROM emails WHERE id = ?",
      Number(email.id)
    );
    if (!row) {
      return Result.err(jmapError("notFound"));
    }
    const recipients = [row.toJson, row.ccJson, row.bccJson].flatMap(
      (s) => JSON.parse(s) as MailAddress[]
    );
    envelope = {
      mailFrom: { email: "", parameters: null },
      rcptTo: uniqueRecipients(
        recipients.map((a) => ({ email: a.email, parameters: null }))
      ),
    };
  }
  const hold = validateRecipients(envelope).andThen(() =>
    holdOf(envelope, ctx.now(), settings)
  );
  if (hold.isErr()) {
    return hold;
  }
  if (
    settings.sendingSuspended ||
    ctx.db.exec(
      "SELECT 1 FROM meta WHERE key = 'sending_suspended' AND value = 1"
    ).length > 0
  ) {
    return Result.err(
      jmapError("forbiddenToSend", "sending is suspended for this Account")
    );
  }
  return Result.ok({
    defaultEnvelope: !object.envelope,
    domain,
    email,
    envelope,
    holdUntil: hold.value,
    identity,
    linkAttachments: object[LINK_ATTACHMENTS] === true,
  });
};

const invalidEmail = (property: string, description: string) =>
  Result.err(
    jmapError("invalidEmail", description, { properties: [property] })
  );

/**
 * Checks the stored message's raw From, Sender, Resent-From and Resent-Sender fields: From is
 * exactly one field holding exactly one mailbox, at most one Sender, and every one of these
 * mailboxes is the Identity's address or a +tag subaddress. With no envelope given, mailFrom
 * becomes the Sender, else the From (RFC 8621 §7). A header past the parser's budget is
 * refused with invalidEmail: the fields after the cut would be sent but were never checked.
 */
export const validateSubmissionHeaders = (
  submission: ValidSubmission,
  source: Uint8Array
): Result<void, JmapError> => {
  const read = readSenderFields(source, {
    recipientsFromHeader: submission.defaultEnvelope,
  });
  if (read.isErr()) {
    const { error } = read;
    switch (error._tag) {
      case "headerTruncated": {
        return invalidEmail(
          "headers",
          "the header has more fields or bytes than the server reads, so it cannot be checked"
        );
      }
      case "overlongRecipients": {
        return invalidEmail(
          error.field,
          `${error.field} is longer than the ${ADDRESS_LIST_CAP} characters the server reads; give an envelope or shorten it`
        );
      }
      default: {
        return Result.err(
          jmapError("forbiddenFrom", "exactly one From field is required")
        );
      }
    }
  }
  const senders = checkHeaderSenders(read.value, submission.identity.email);
  if (senders.isErr()) {
    return Result.err(fromTagged(senders.error));
  }
  if (submission.defaultEnvelope) {
    submission.envelope.mailFrom.email = senders.value;
  }
  return Result.ok();
};
