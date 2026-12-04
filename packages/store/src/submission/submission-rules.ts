// The submission rules every protocol applies (EmailSubmission/set, SMTP): the SMTP mailbox syntax,
// which Identity a sender names, the header senders, the envelope sender and the recipients. Pure:
// the caller reads the Identities and settings, and maps the tags to its answers (SetErrors, SMTP
// reply codes). The hold parameters are `planHold`'s, the size limit `MAX_SEND_SIZE`.
/* oxlint-disable unicorn/throw-new-error, max-classes-per-file -- the tagged refusals of a submission; TaggedError(tag) is a class factory, not a thrown error */
import type { SenderFields } from "@cubby/model";
import { Result, TaggedError } from "@cubby/result";

/** The most envelope recipients one submission sends to. */
export const MAX_RECIPIENTS = 50;

/** RFC 8621 `forbiddenFrom`: a sender field or the Identity itself may not be sent as. */
class ForbiddenFrom extends TaggedError("forbiddenFrom")<{
  description: string;
}> {}
/** RFC 8621 `forbiddenMailFrom`: the envelope's MAIL FROM may not be used. */
class ForbiddenMailFrom extends TaggedError("forbiddenMailFrom")<{
  description: string;
}> {}
/** RFC 8621 `noRecipients`. */
class NoRecipients extends TaggedError("noRecipients") {}
/** RFC 8621 `invalidRecipients`: the recipients that are not SMTP mailboxes. */
class InvalidRecipients extends TaggedError("invalidRecipients")<{
  description: string;
  invalidRecipients: string[];
}> {}
/** RFC 8621 `tooManyRecipients`: more than `MAX_RECIPIENTS`. */
class TooManyRecipients extends TaggedError("tooManyRecipients")<{
  description: string;
  maxRecipients: number;
}> {}

// SMTP mailbox syntax: dot-atoms and quoted local parts, DNS domains and address literals.
const MAILBOX =
  /^(?:[a-z\d!#$%&'*+\-/=?^_`{|}~]+(?:\.[a-z\d!#$%&'*+\-/=?^_`{|}~]+)*|"(?:[ !#-[\]-~]|\\[ -~])+")@(?:[a-z\d](?:[a-z\d-]*[a-z\d])?(?:\.[a-z\d](?:[a-z\d-]*[a-z\d])?)*|\[[a-z\d:.]+\])$/iu;

/** Whether `email` is an SMTP mailbox (RFC 5321 §4.1.2) of at most 254 characters. */
export const validMailbox = (email: string): boolean =>
  email.length <= 254 && MAILBOX.test(email);

/** Whether `address` is `identity` or a `+tag` subaddress of it, compared case-insensitively. */
export const matchesIdentity = (address: string, identity: string): boolean => {
  const [local, domain] = identity.toLowerCase().split("@");
  const [candidate, candidateDomain] = address.toLowerCase().split("@");
  return (
    validMailbox(address) &&
    domain === candidateDomain &&
    local !== undefined &&
    (candidate === local || candidate?.startsWith(`${local}+`) === true)
  );
};

const forbiddenFrom = (description: string) =>
  Result.err(new ForbiddenFrom({ description }));

/**
 * Whether an Identity may still send: its Address may have moved to another Account or been
 * removed since it was created, and its Domain must be ready. Returns the Domain, lowercased.
 */
export const checkIdentitySendable = (
  identity: string,
  account: {
    addresses: readonly string[];
    sendingDomains: readonly string[];
  }
): Result<string, ForbiddenFrom> => {
  if (!account.addresses.includes(identity.toLowerCase())) {
    return forbiddenFrom(`${identity} is no longer an Address of this Account`);
  }
  const domain = identity.split("@")[1]?.toLowerCase() ?? "";
  return account.sendingDomains.includes(domain)
    ? Result.ok(domain)
    : forbiddenFrom(`${domain} is not ready for sending`);
};

/** JMAP's rule: an envelope mailFrom is the Identity's address or a `+tag` subaddress of it. */
export const checkMailFrom = (
  mailFrom: string,
  identity: string
): Result<void, ForbiddenMailFrom> =>
  matchesIdentity(mailFrom, identity)
    ? Result.ok()
    : Result.err(
        new ForbiddenMailFrom({
          description:
            "envelope mailFrom must be the Identity's address or a +tag subaddress of it",
        })
      );

/**
 * SMTP's rule: MAIL FROM need only be one of `addresses` or a `+tag` subaddress of it, the
 * Addresses of the Accounts the User is member or admin of; it is not what is sent with (the From
 * Identity is, `identityForFrom`). Null is the null reverse path `<>`, allowed once authenticated.
 */
export const checkSmtpMailFrom = (
  mailFrom: string | null,
  addresses: readonly string[]
): Result<void, ForbiddenMailFrom> =>
  mailFrom === null ||
  addresses.some((address) => matchesIdentity(mailFrom, address))
    ? Result.ok()
    : Result.err(
        new ForbiddenMailFrom({
          description:
            "MAIL FROM must be an Address you may send as or a +tag subaddress of it",
        })
      );

const IDENTITY_RULE = "the Identity's address or a +tag subaddress of it";

/**
 * From is exactly one mailbox, at most one Sender, and every one of these and the Resent-From and
 * Resent-Sender mailboxes is `identity` or a `+tag` subaddress of it. Returns the envelope sender
 * (RFC 8621 §7's default; the provider's `from` for SMTP): Sender's mailbox, else From's.
 */
export const checkHeaderSenders = (
  senders: SenderFields,
  identity: string
): Result<string, ForbiddenFrom> => {
  const { from } = senders;
  if (!from || !matchesIdentity(from.email, identity)) {
    return forbiddenFrom(`From must be exactly one mailbox: ${IDENTITY_RULE}`);
  }
  if (senders.sender.length > 1) {
    return forbiddenFrom("at most one Sender field is allowed");
  }
  for (const [name, list] of [
    ["Sender", senders.sender],
    ["Resent-From", senders.resentFrom],
    ["Resent-Sender", senders.resentSender],
  ] as const) {
    if (list.some((box) => !box || !matchesIdentity(box.email, identity))) {
      return forbiddenFrom(
        `${name} must be exactly one mailbox: ${IDENTITY_RULE}`
      );
    }
  }
  return Result.ok((senders.sender[0] ?? from).email);
};

/**
 * SMTP's rule: From picks the Identity among `identities` (an exact address before a `+tag`
 * match), so the Identity the caller passes carries its Account; then `checkHeaderSenders` holds
 * for it. Returns the Identity and the envelope sender.
 */
export const identityForFrom = <T extends { email: string }>(
  senders: SenderFields,
  identities: readonly T[]
): Result<{ identity: T; envelopeFrom: string }, ForbiddenFrom> => {
  const from = senders.from?.email.toLowerCase();
  const identity =
    from === undefined
      ? undefined
      : (identities.find((i) => i.email.toLowerCase() === from) ??
        identities.find((i) => matchesIdentity(from, i.email)));
  if (!identity) {
    return forbiddenFrom(
      "From must be exactly one mailbox: an Identity's address or a +tag subaddress of it"
    );
  }
  return checkHeaderSenders(senders, identity.email).map((envelopeFrom) => ({
    envelopeFrom,
    identity,
  }));
};

/** Lowercases recipients and drops case-insensitive duplicates, keeping the first. */
export const uniqueRecipients = <T extends { email: string }>(
  rcptTo: readonly T[]
): T[] => {
  const seen = new Set<string>();
  return rcptTo.flatMap((a) => {
    const email = a.email.toLowerCase();
    if (seen.has(email)) {
      return [];
    }
    seen.add(email);
    return [{ ...a, email }];
  });
};

/** At least one recipient, and each an SMTP mailbox. */
export const checkRecipients = (
  rcptTo: readonly { email: string }[]
): Result<void, NoRecipients | InvalidRecipients> => {
  if (rcptTo.length === 0) {
    return Result.err(new NoRecipients());
  }
  const invalid = rcptTo
    .filter((a) => !validMailbox(a.email))
    .map((a) => a.email);
  return invalid.length > 0
    ? Result.err(
        new InvalidRecipients({
          description: "invalid envelope recipient addresses",
          invalidRecipients: invalid,
        })
      )
    : Result.ok();
};

/** At most `MAX_RECIPIENTS` recipients. */
export const checkRecipientCount = (
  count: number
): Result<void, TooManyRecipients> =>
  count > MAX_RECIPIENTS
    ? Result.err(
        new TooManyRecipients({
          description: `at most ${MAX_RECIPIENTS} envelope recipients`,
          maxRecipients: MAX_RECIPIENTS,
        })
      )
    : Result.ok();
