/* oxlint-disable unicorn/throw-new-error, max-classes-per-file -- this module defines every tagged protocol error; TaggedError(tag) is a class factory, not a thrown error */
// The one module that imports better-result directly (ADR 0010).
// Protocol errors are Results with tagged errors; platform faults throw.
import { TaggedError } from "better-result";

export { Panic, Result, TaggedError } from "better-result";

/** JMAP SetError and method-level errors the server can return (RFC 8620 §5.3, RFC 8621). */
export class NotFound extends TaggedError("notFound")<{
  description?: string;
}> {}
export class Forbidden extends TaggedError("forbidden")<{
  description?: string;
}> {}
export class OverQuota extends TaggedError("overQuota")<{
  description?: string;
}> {}
export class RateLimit extends TaggedError("rateLimit")<{
  description?: string;
}> {}
export class InvalidProperties extends TaggedError("invalidProperties")<{
  properties: string[];
  description?: string;
}> {}
/** RFC 8620 §5.4 alreadyExists: a duplicate of an existing record, named by `existingId`. */
export class AlreadyExists extends TaggedError("alreadyExists")<{
  existingId: string;
  description?: string;
}> {}
export class MailboxHasChild extends TaggedError("mailboxHasChild")<{
  description?: string;
}> {}
export class MailboxHasEmail extends TaggedError("mailboxHasEmail")<{
  description?: string;
}> {}
/** RFC 9610 §2.3: a destroyed Address book still holds cards and `onDestroyRemoveContents` was false. */
export class AddressBookHasContents extends TaggedError(
  "addressBookHasContents"
)<{
  description?: string;
}> {}
/** JMAP Calendars 4.3: a destroyed Calendar still holds events and `onDestroyRemoveEvents` was false. */
export class CalendarHasEvent extends TaggedError("calendarHasEvent")<{
  description?: string;
}> {}
/** JMAP Calendars 5.9.2: a scheduling message cannot be sent to or from an address of the change. */
export class NoSupportedScheduleMethods extends TaggedError(
  "noSupportedScheduleMethods"
)<{
  description?: string;
}> {}
/** RFC 8620 §5.3 tooLarge: the object is larger than the server allows. */
export class TooLarge extends TaggedError("tooLarge")<{
  description?: string;
}> {}
export class CannotCalculateChanges extends TaggedError(
  "cannotCalculateChanges"
)<{
  description?: string;
}> {}
/** RFC 9661 invalidSieve: the first error's position in a Sieve script. */
export class InvalidSieve extends TaggedError("invalidSieve")<{
  line: number;
  column: number;
  description: string;
}> {}
export class SieveIsActive extends TaggedError("sieveIsActive")<{
  description?: string;
}> {}
/** RFC 8620 §5.3 singleton: creating or destroying a singleton object, such as the VacationResponse. */
export class Singleton extends TaggedError("singleton")<{
  description?: string;
}> {}
export class TooManyRecipients extends TaggedError("tooManyRecipients")<{
  description?: string;
}> {}
export class ForbiddenToSend extends TaggedError("forbiddenToSend")<{
  description?: string;
}> {}
export class CannotUnsend extends TaggedError("cannotUnsend")<{
  description?: string;
}> {}
export class InvalidRecipients extends TaggedError("invalidRecipients")<{
  description?: string;
}> {}

/** A write refused because it conflicts with existing state (admin API 409). */
export class Conflict extends TaggedError("conflict")<{
  reason: string;
  description?: string;
}> {}

/**
 * An Email update refused because the viewer's MODSEQ of it passed the update's `unchangedSince`
 * (RFC 7162 §3.1.3, IMAP STORE UNCHANGEDSINCE and its MODIFIED response); `modseq` is that MODSEQ.
 */
export class Modified extends TaggedError("modified")<{
  description: string;
  modseq: number;
}> {}

/** A valid request the server does not carry out, IMAP's `[CANNOT]` (RFC 5530): COPY across Accounts. */
export class Cannot extends TaggedError("cannot")<{
  description: string;
}> {}

/**
 * A valid request refused because carrying it out would pass a server limit, IMAP's `[LIMIT]`
 * (RFC 5530): a SEARCH whose substring scan would read more rows than its cap.
 */
export class Limit extends TaggedError("limit")<{
  description: string;
}> {}

/** RFC 8620 method-level `invalidArguments`: an argument is of the wrong type or out of range. */
export class InvalidArguments extends TaggedError("invalidArguments")<{
  description?: string;
}> {}
