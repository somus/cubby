// Outbound iTIP (JMAP Calendars 5.9.2, RFC 6047): the scheduling messages an event change sends,
// queued as `send` jobs in the change's own transaction, so neither goes without the other. A JMAP
// change that cannot send them all, or would pass a cap, writes nothing (`rateLimit`,
// docs/jmap-conformance.md CAL5); a CalDAV write is never refused, and each recipient it cannot send
// to gets a status instead (ADR 0063).
import {
  describeMessage,
  LIMITS,
  mailtoAddress,
  Meter,
  schedulingMessages,
  writeICalendar,
} from "@cubby/calendar";
import type { ItipMessage, JSCalendarEvent } from "@cubby/calendar";
import type { ItipMail } from "@cubby/model";
import {
  InvalidProperties,
  NoSupportedScheduleMethods,
  RateLimit,
  Result,
} from "@cubby/result";
import type { Db } from "@cubby/sql";

import type { AccountSettings } from "../core/account-store";
import type { Tx } from "../core/tx";
import { listIdentityRows } from "../mail/identities";
import type { IdentityView } from "../mail/identities";
import { isOriginOf } from "./calendar-events";

/** The most distinct addresses one change sends to: `maxParticipantsPerEvent` (CAL5). */
const MAX_SCHEDULING_RECIPIENTS = 100;
/** The most distinct addresses an Account sends scheduling messages to a UTC day (Calendars 9.4). */
export const MAX_SCHEDULING_RECIPIENTS_PER_DAY = 200;
/** The most recipients one `send` job carries. */
const RECIPIENTS_PER_JOB = 50;
/**
 * The most send jobs one change queues, and the most characters of iCalendar they carry in all: a
 * `hideAttendees` event of 100 attendees is 100 messages, each with the whole event.
 */
const MAX_SCHEDULING_JOBS = 200;
const MAX_SCHEDULING_CHARS = 8 * 1024 * 1024;

/** An addr-spec Email Sending takes: ASCII, no quoting. */
const ADDR_SPEC = /^[\w.!#$%&'*+/=?^`{|}~-]+@[\w.-]+$/u;

export type ScheduleError =
  | InvalidProperties
  | NoSupportedScheduleMethods
  | RateLimit;

/**
 * How a change schedules: all or nothing, as JMAP's `sendSchedulingMessages`, unless `lenient`, as a
 * CalDAV write is (ADR 0063).
 */
export interface ScheduleMode {
  /** Never refused: what can go is queued, and each recipient that cannot is returned as `Unsent`. */
  lenient?: boolean;
  /** SCHEDULE-FORCE-SEND=REPLY: the own participants reply though their status is unchanged. */
  forceReply?: boolean;
  /** SCHEDULE-FORCE-SEND=REQUEST: these attendees, by lowercased calendar address, are sent a REQUEST. */
  forceRequest?: ReadonlySet<string>;
  /**
   * Nothing goes: in a lenient change every recipient is `Unsent` with `5.3`, as for an app
   * password without `mail:send` (ADR 0065).
   */
  sendNothing?: boolean;
}

/**
 * A recipient a lenient change does not send to, by its lowercased mailbox (or calendar address,
 * when not `mailto:`), and its `scheduleStatus`: `3.7` for an address iMIP cannot take, else `5.3`.
 */
export interface Unsent {
  address: string;
  status: "3.7" | "5.3";
}

/** An event change: the event before (null on a create, or a draft) and after (null on a destroy). */
export interface EventChange {
  before: JSCalendarEvent | null;
  after: JSCalendarEvent | null;
  /** The stored event, unless destroyed: its send jobs carry it to record their outcome. */
  eventId?: string;
}

const unsupported = (description: string) =>
  Result.err(new NoSupportedScheduleMethods({ description }));

const invalid = (property: string, description: string) =>
  Result.err(new InvalidProperties({ description, properties: [property] }));

/**
 * At the origin the organizer, and every `replyTo` address, must be the Account's own: a
 * REQUEST goes out as them (ADR 0027's open item).
 */
const checkOrigin = (
  event: JSCalendarEvent,
  own: ReadonlySet<string>
): Result<void, InvalidProperties> => {
  if (typeof event.organizerCalendarAddress !== "string") {
    return invalid(
      "organizerCalendarAddress",
      "a scheduled event needs an organizerCalendarAddress"
    );
  }
  const { replyTo } = event;
  if (replyTo === undefined) {
    return Result.ok();
  }
  const addresses =
    replyTo !== null && typeof replyTo === "object" && !Array.isArray(replyTo)
      ? Object.values(replyTo)
      : [null];
  return addresses.every((uri) => own.has(mailtoAddress(uri) ?? ""))
    ? Result.ok()
    : invalid("replyTo", "replyTo must name only this Account's addresses");
};

/** The Identity a message goes out as: its Address the Account's, its Domain ready (S6). */
const senderOf = (
  message: ItipMessage,
  identities: readonly IdentityView[],
  settings: AccountSettings
): Result<IdentityView, NoSupportedScheduleMethods> => {
  const address = mailtoAddress(message.from) ?? "";
  const identity = identities.find((i) => i.email.toLowerCase() === address);
  const domain = address.split("@")[1] ?? "";
  if (!(identity && settings.addresses.includes(address))) {
    return unsupported(`${message.from} is no Identity of this Account`);
  }
  return settings.sendingDomains.includes(domain)
    ? Result.ok(identity)
    : unsupported(`${domain} is not ready for sending`);
};

/** A recipient as `Unsent` names it: its mailbox, else its calendar address, lowercased. */
const unsentKey = (uri: string): string =>
  mailtoAddress(uri) ?? uri.toLowerCase();

/** The mailbox of each recipient, and those iMIP cannot send to (5.9.2), with their URIs. */
const mailboxesOf = (
  message: ItipMessage
): { mailboxes: string[]; refused: { uri: string; unsent: Unsent }[] } => {
  const mailboxes: string[] = [];
  const refused: { uri: string; unsent: Unsent }[] = [];
  for (const uri of message.recipients) {
    const address = mailtoAddress(uri);
    if (address !== null && ADDR_SPEC.test(address)) {
      mailboxes.push(address);
    } else {
      const status = address === null ? "3.7" : "5.3";
      refused.push({ unsent: { address: unsentKey(uri), status }, uri });
    }
  }
  return { mailboxes, refused };
};

/**
 * Counts `recipients` against today's distinct scheduling recipients (`itip_sends`): RateLimit past
 * the cap. Rows of other days are dropped first, so the table holds one day.
 */
const countRecipients = (
  db: Db,
  now: number,
  recipients: ReadonlySet<string>
): Result<void, RateLimit> => {
  if (recipients.size > MAX_SCHEDULING_RECIPIENTS) {
    return Result.err(
      new RateLimit({
        description: `a change sends scheduling messages to at most ${MAX_SCHEDULING_RECIPIENTS} addresses`,
      })
    );
  }
  const day = new Date(now).toISOString().slice(0, 10);
  db.run("DELETE FROM itip_sends WHERE day <> ?", day);
  db.run(
    "INSERT OR IGNORE INTO itip_sends (day, recipient) SELECT ?, value FROM json_each(?)",
    day,
    JSON.stringify([...recipients])
  );
  const [row] = db.exec<{ n: number }>(
    "SELECT count(*) AS n FROM itip_sends WHERE day = ?",
    day
  );
  return (row?.n ?? 0) > MAX_SCHEDULING_RECIPIENTS_PER_DAY
    ? Result.err(
        new RateLimit({
          description: `scheduling messages go to at most ${MAX_SCHEDULING_RECIPIENTS_PER_DAY} addresses a day`,
        })
      )
    : Result.ok();
};

/** A message ready to queue: its sender, its mailboxes and its parts written. */
interface Planned {
  method: ItipMessage["method"];
  sender: IdentityView;
  mailboxes: string[];
  calendar: string;
  subject: string;
  text: string;
}

/** The jobs of `planned`, at most 50 recipients each, and the iCalendar characters they hold. */
const jobsOf = (
  planned: readonly Planned[]
): { jobs: number; chars: number } => {
  let jobs = 0;
  let chars = 0;
  for (const plan of planned) {
    const count = Math.ceil(plan.mailboxes.length / RECIPIENTS_PER_JOB);
    jobs += count;
    chars += count * plan.calendar.length;
  }
  return { chars, jobs };
};

/** RateLimit when the change would queue more jobs, or iCalendar characters, than one change may. */
const checkSize = (planned: readonly Planned[]): Result<void, RateLimit> => {
  const { jobs, chars } = jobsOf(planned);
  return jobs > MAX_SCHEDULING_JOBS || chars > MAX_SCHEDULING_CHARS
    ? Result.err(
        new RateLimit({
          description: `a change queues at most ${MAX_SCHEDULING_JOBS} scheduling send jobs, holding at most ${MAX_SCHEDULING_CHARS} characters of iCalendar`,
        })
      )
    : Result.ok();
};

/** One message's `send` jobs, 50 recipients each; no Sent copy is kept (CAL5). */
const queueMessage = (
  db: Db,
  now: number,
  plan: Planned,
  eventId: string | undefined
): void => {
  const { sender, mailboxes } = plan;
  for (let at = 0; at < mailboxes.length; at += RECIPIENTS_PER_JOB) {
    const recipients = mailboxes.slice(at, at + RECIPIENTS_PER_JOB);
    const itip: ItipMail = {
      calendar: plan.calendar,
      from: { email: sender.email, name: sender.name || null },
      method: plan.method,
      subject: plan.subject,
      text: plan.text,
      to: recipients,
    };
    db.run(
      "INSERT INTO jobs (kind, dueAt, payloadJson) VALUES ('send', ?, ?)",
      now,
      JSON.stringify({
        eventId,
        itip,
        kind: "itip",
        mailFrom: sender.email,
        recipients,
      })
    );
  }
};

/** Every recipient of `messages`, unsent with `5.3`. */
const allUnsent = (messages: readonly ItipMessage[]): Unsent[] =>
  messages.flatMap((message) =>
    message.recipients.map((uri) => ({
      address: unsentKey(uri),
      status: "5.3" as const,
    }))
  );

/** The messages planned, and the recipients a lenient change leaves unsent. */
interface Plan {
  planned: Planned[];
  unsent: Unsent[];
}

/**
 * Each message's sender, mailboxes and parts. A message without a sender, or a recipient iMIP
 * cannot take, refuses the change, or in a lenient one leaves those recipients unsent.
 */
const planMessages = (
  messages: readonly ItipMessage[],
  identities: readonly IdentityView[],
  settings: AccountSettings,
  { lenient, now }: { lenient: boolean; now: number }
): Result<Plan, NoSupportedScheduleMethods> => {
  const plan: Plan = { planned: [], unsent: [] };
  for (const message of messages) {
    const sender = senderOf(message, identities, settings);
    const { mailboxes, refused } = mailboxesOf(message);
    const [first] = refused;
    if (!lenient && (sender.isErr() || first)) {
      return sender.isErr()
        ? Result.err(sender.error)
        : unsupported(`${first?.uri} is no address iMIP can send to`);
    }
    if (sender.isErr()) {
      plan.unsent.push(...allUnsent([message]));
    } else {
      plan.unsent.push(...refused.map((r) => r.unsent));
      plan.planned.push({
        calendar: writeICalendar(message.method, message.vevents, now),
        mailboxes,
        method: message.method,
        sender: sender.value,
        ...describeMessage(message),
      });
    }
  }
  return Result.ok(plan);
};

/**
 * Queues the planned messages within the caps; past one, a lenient change queues none and leaves
 * every recipient unsent. The day's count keeps the addresses it took either way.
 */
const queueWithinCaps = (
  db: Db,
  now: number,
  { planned, unsent }: Plan,
  { eventId, lenient }: { eventId: string | undefined; lenient: boolean }
): Result<Unsent[], RateLimit> => {
  const live = planned.filter((plan) => plan.mailboxes.length > 0);
  if (live.length === 0) {
    return Result.ok(unsent);
  }
  const sized = checkSize(live);
  const counted = sized.isErr()
    ? sized
    : countRecipients(db, now, new Set(live.flatMap((plan) => plan.mailboxes)));
  if (counted.isErr()) {
    return lenient
      ? Result.ok([
          ...unsent,
          ...live.flatMap((plan) =>
            plan.mailboxes.map((address) => ({
              address,
              status: "5.3" as const,
            }))
          ),
        ])
      : Result.err(counted.error);
  }
  for (const plan of live) {
    queueMessage(db, now, plan, eventId);
  }
  return Result.ok(unsent);
};

/**
 * Queues the scheduling messages of an event change, in the caller's transaction: REQUEST and
 * CANCEL at the origin, REPLY elsewhere (`schedulingMessages`), never to an address the Account
 * receives. Every message is checked before any is queued; what a lenient change cannot send is
 * returned as `Unsent`, and a JMAP change returns none.
 */
export const scheduleIn = (
  db: Db,
  tx: Tx,
  settings: AccountSettings,
  change: EventChange,
  mode: ScheduleMode = {}
): Result<Unsent[], ScheduleError> => {
  const event = change.after ?? change.before;
  if (event === null) {
    return Result.ok([]);
  }
  const identities = listIdentityRows(db);
  const identityAddresses = new Set(
    identities.map((i) => i.email.toLowerCase())
  );
  const own = new Set([...settings.addresses, ...identityAddresses]);
  const isOrigin = isOriginOf(event, identityAddresses);
  const messages = schedulingMessages({
    ...change,
    forceReply: mode.forceReply === true,
    ...(mode.forceRequest ? { forceRequest: mode.forceRequest } : {}),
    isOrigin,
    meter: new Meter(LIMITS.candidatesPerEvent),
    own: (address) => own.has(address),
  });
  if (messages.length === 0) {
    return Result.ok([]);
  }
  const lenient = mode.lenient === true;
  if (lenient && mode.sendNothing === true) {
    return Result.ok(allUnsent(messages));
  }
  const origin = isOrigin ? checkOrigin(event, own) : Result.ok();
  if (origin.isErr()) {
    return lenient ? Result.ok(allUnsent(messages)) : Result.err(origin.error);
  }
  const plan = planMessages(messages, identities, settings, {
    lenient,
    now: tx.now,
  });
  return plan.isErr()
    ? Result.err(plan.error)
    : queueWithinCaps(db, tx.now, plan.value, {
        eventId: change.eventId,
        lenient,
      });
};

/**
 * The calendar user addresses of the Account (RFC 6638 §2.4.1): each Identity's, oldest first,
 * then each other Address, lowercased and each once: the addresses `scheduleIn` treats as own.
 */
export const calendarUserAddresses = (
  db: Db,
  settings: AccountSettings
): string[] => [
  ...new Set([
    ...listIdentityRows(db).map((i) => i.email.toLowerCase()),
    ...settings.addresses,
  ]),
];
