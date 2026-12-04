// Held Submissions (FUTURERELEASE, RFC 4865), shared by every protocol that submits: when a
// Submission is released and how many may wait (ADR 0022,
// docs/adr/0022-held-submissions-reserve-at-release.md).
/* oxlint-disable unicorn/throw-new-error, max-classes-per-file -- the two tagged refusals of a hold; TaggedError(tag) is a class factory, not a thrown error */
import { Result, TaggedError } from "@cubby/result";

/** The most held Submissions an Account may have waiting (RFC 4865 §6 per-user quota). */
export const MAX_HELD_SUBMISSIONS = 100;

/**
 * How long after its send time a held Submission may still be released. A later one (its Account
 * disabled meanwhile, its Domain unready all day) fails, so held mail never leaves in a burst long
 * after it was due.
 */
export const RELEASE_GRACE_MS = 86_400_000;

/** The longest hold the Operator setting `outbound.maxDelayedSendSeconds` takes when unset: 30 days. */
export const DEFAULT_MAX_DELAYED_SEND_SECONDS = 2_592_000;
/** The longest hold the Operator may allow: a year. 0 turns delayed send off. */
export const MAX_DELAYED_SEND_SECONDS = 31_536_000;

/**
 * A hold parameter refused: two of them, a malformed value, or a hold past the maximum. JMAP answers
 * `invalidProperties` on the envelope; SMTP will answer 501 5.5.4 (RFC 4865 §4.2).
 */
class InvalidHold extends TaggedError("invalidHold")<{
  description: string;
}> {}

/** The FUTURERELEASE MAIL FROM parameters, lowercased (RFC 4865 §3). */
export const HOLD_PARAMETERS: ReadonlySet<string> = new Set([
  "holdfor",
  "holduntil",
]);
/** RFC 4865 §3 future-release-integer: 1 to 999999999 seconds. */
const INTERVAL = /^[1-9]\d{0,8}$/u;
/** RFC 3339 §5.6 date-time, which erratum 2040 makes RFC 4865's future-release-date-time. */
const DATE_TIME =
  /^(?<year>\d{4})-(?<month>\d{2})-(?<day>\d{2})[Tt](?<hour>\d{2}):(?<minute>\d{2}):(?<second>\d{2})(?<fraction>\.\d+)?(?:[Zz]|(?<sign>[+-])(?<offsetHour>\d{2}):(?<offsetMinute>\d{2}))$/u;

/** An RFC 3339 date-time as epoch ms, rounded up to the next ms; null when it names no instant. */
const parseDateTime = (value: string): number | null => {
  const parts = DATE_TIME.exec(value)?.groups;
  if (!parts) {
    return null;
  }
  const {
    year = "",
    month = "",
    day = "",
    hour = "",
    minute = "",
    second = "",
    fraction = "",
    sign,
    offsetHour = "00",
    offsetMinute = "00",
  } = parts;
  const utc = Date.UTC(
    Number(year),
    Number(month) - 1,
    Number(day),
    Number(hour),
    Number(minute),
    Number(second)
  );
  // Date.UTC rolls 30 February over into March and a year below 100 into the 1900s: a time that
  // moved names no instant.
  const named = new Date(utc)
    .toISOString()
    .startsWith(`${year}-${month}-${day}T${hour}:${minute}:${second}`);
  if (!named || Number(offsetHour) > 23 || Number(offsetMinute) > 59) {
    return null;
  }
  const offset = (Number(offsetHour) * 60 + Number(offsetMinute)) * 60_000;
  return (
    utc +
    Math.ceil(Number(`0${fraction}`) * 1000) +
    (sign === "-" ? offset : -offset)
  );
};

/**
 * Reads a FUTURERELEASE hold from MAIL FROM parameters (RFC 4865 §3), names compared without case:
 * HOLDFOR seconds or a HOLDUNTIL date-time, at most one, at most `maxSeconds` ahead. Returns when
 * the hold ends (epoch ms), or null for no hold or a HOLDUNTIL already past, which is released at
 * once. Other parameters are the caller's to accept or refuse. With `maxSeconds` 0 delayed send is
 * off and any hold is refused.
 */
export const planHold = (
  params: Readonly<Record<string, string | null>> | null | undefined,
  now: number,
  maxSeconds: number
): Result<number | null, InvalidHold> => {
  const holds = Object.entries(params ?? {}).filter(([name]) =>
    HOLD_PARAMETERS.has(name.toLowerCase())
  );
  const [hold, ...others] = holds;
  if (!hold) {
    return Result.ok(null);
  }
  const refuse = (description: string) =>
    Result.err(new InvalidHold({ description }));
  if (maxSeconds === 0) {
    return refuse("FUTURERELEASE is not offered: maxDelayedSend is 0");
  }
  if (others.length > 0) {
    return refuse("only one of HOLDFOR and HOLDUNTIL may be given");
  }
  const [name, value] = hold;
  const exceeds = `Requested hold time exceeds maximum of ${maxSeconds} seconds`;
  if (name.toLowerCase() === "holdfor") {
    if (value === null || !INTERVAL.test(value)) {
      return refuse(
        "HOLDFOR must be a whole number of seconds from 1 to 999999999"
      );
    }
    const seconds = Number(value);
    return seconds > maxSeconds
      ? refuse(exceeds)
      : Result.ok(now + seconds * 1000);
  }
  const until = value === null ? null : parseDateTime(value);
  if (until === null) {
    return refuse("HOLDUNTIL must be an RFC 3339 date-time");
  }
  if (until > now + maxSeconds * 1000) {
    return refuse(exceeds);
  }
  return Result.ok(until > now ? until : null);
};

/**
 * The time the Submission is released: the hold, but never inside the undo window, which runs from
 * creation. With no hold it is the end of the undo window.
 */
export const submissionSendAt = (
  holdUntil: number | null,
  undoWindowSeconds: number,
  now: number
): number => Math.max(holdUntil ?? 0, now + undoWindowSeconds * 1000);

/**
 * A held Submission refused for the per-user quota on held mail: too many waiting, or the Account
 * past its soft storage limit. JMAP answers `overQuota`; SMTP will answer 552 5.7.16 (RFC 4865 §6).
 */
export class HeldQuotaExceeded extends TaggedError("heldQuotaExceeded")<{
  description: string;
}> {}
