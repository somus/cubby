// Received scheduling messages (RFC 5546 over iMIP, ADR 0032): the policy that applies a REPLY,
// CANCEL or REQUEST that passed the authentication gate to the Account's events, in one transaction
// with the daily caps and a CalendarEventNotification for each change. Nothing is ever sent back.
import {
  canonical,
  formatUtc,
  isObject,
  isOccurrence,
  LIMITS,
  mailtoAddress,
  Meter,
  ownValuesOf,
  parseUtc,
  sharedValuesOf,
  withOwnValues,
} from "@cubby/calendar";
import type { JSCalendarEvent } from "@cubby/calendar";
import { Result } from "@cubby/result";
import type { Db } from "@cubby/sql";

import type { QuotaCheck, Tx } from "../core/tx";
import {
  createEventIn,
  eventsWithUid,
  originChecker,
  replaceReceivedIn,
} from "./calendar-events";
import type { EventWriteError, ReceivedRow } from "./calendar-events";
import { addCalendarNotificationIn } from "./calendar-notifications";
import type { NotificationAuthor } from "./calendar-notifications";

/** The most messages processed a UTC day from one sender address, and for the Account in all. */
export const MAX_ITIP_PER_SENDER = 50;
const MAX_ITIP_PER_ACCOUNT = 500;

/** A received message the gate let through, as the policy reads it. */
export interface ItipInput {
  method: "REQUEST" | "CANCEL" | "REPLY";
  uid: string;
  sequence: number;
  /** DTSTAMP, epoch ms. */
  stamp: number;
  /** The ORGANIZER's address, lowercased. */
  organizer: string;
  /** A REPLY's one ATTENDEE, lowercased; null for the other methods. */
  attendee: string | null;
  /** The Account's addresses the message reached, lowercased: the participants a REQUEST keeps. */
  recipients: readonly string[];
  /** The VEVENTs as Events: a series with its overrides, or instances alone. */
  events: readonly JSCalendarEvent[];
  comment: string | null;
  /** The From address, lowercased: the cap's key and the notification's author. */
  sender: string;
  changedBy: NotificationAuthor;
  /** Whether the sender is a known sender: a refused organizer change is noted only for one. */
  known: boolean;
  /** Whether a REQUEST for a new uid is added: a known sender, and the Account's switch on. */
  autoAdd: boolean;
}

/** What processing did, for the job's log. */
export type ItipOutcome =
  | "applied"
  | "unchanged"
  | "capped"
  | "stale"
  | "unknownEvent"
  | "notOrganizer"
  | "organizerChanged"
  | "notInvited"
  | "notAdded"
  | "notOccurrence"
  | "instanceOfSeries";

/** One row's change: the event before and after, written together at the end. */
interface Staged {
  row: ReceivedRow;
  before: JSCalendarEvent;
  after: JSCalendarEvent;
  origin: boolean;
}

interface Context {
  db: Db;
  input: ItipInput;
  rows: readonly ReceivedRow[];
  staged: Map<number, Staged>;
  origin: (event: JSCalendarEvent) => boolean;
  /** Whether a refused organizer change was noted. */
  noted: boolean;
}

const dayOf = (now: number): string => new Date(now).toISOString().slice(0, 10);

/**
 * Whether today's caps (`itip_inbound`) stop a message from `sender`: 50 processed from that
 * address, or 500 that changed the Account's events in all.
 */
export const itipCappedIn = (db: Db, now: number, sender: string): boolean => {
  const counts = new Map(
    db
      .exec<{ key: string; count: number }>(
        "SELECT key, count FROM itip_inbound WHERE day = ? AND key IN (?, '')",
        dayOf(now),
        sender
      )
      .map((row) => [row.key, row.count])
  );
  return (
    (counts.get(sender) ?? 0) >= MAX_ITIP_PER_SENDER ||
    (counts.get("") ?? 0) >= MAX_ITIP_PER_ACCOUNT
  );
};

/**
 * Counts a processed message against its sender, and against the Account's total only when it
 * changed something, so refusals cannot use up the Account's day. Other days' rows go first.
 */
const countProcessed = (
  db: Db,
  now: number,
  sender: string,
  changed: boolean
): void => {
  const day = dayOf(now);
  db.run("DELETE FROM itip_inbound WHERE day <> ?", day);
  db.run(
    `INSERT INTO itip_inbound (day, key, count) VALUES (?, ?, 1)${changed ? ", (?, '', 1)" : ""}
     ON CONFLICT (day, key) DO UPDATE SET count = count + 1`,
    day,
    sender,
    ...(changed ? [day] : [])
  );
};

/** The row's event as staged so far, else as stored. */
const current = (ctx: Context, row: ReceivedRow): JSCalendarEvent =>
  structuredClone(
    ctx.staged.get(row.id)?.after ??
      (JSON.parse(row.eventJson) as JSCalendarEvent)
  );

const stage = (
  ctx: Context,
  row: ReceivedRow,
  after: JSCalendarEvent
): void => {
  const before =
    ctx.staged.get(row.id)?.before ??
    (JSON.parse(row.eventJson) as JSCalendarEvent);
  ctx.staged.set(row.id, { after, before, origin: ctx.origin(before), row });
};

/**
 * Where a message's event applies: the row with its recurrence id, else, for an instance, the
 * series that holds it as an override (`override` its recurrence id), when the series makes that
 * occurrence; a recurrence id it does not make would add one.
 */
const targetOf = (
  ctx: Context,
  event: JSCalendarEvent
): { row: ReceivedRow; override: string | null } | ItipOutcome => {
  const recurrenceId =
    typeof event.recurrenceId === "string" ? event.recurrenceId : null;
  const own = ctx.rows.find((row) => row.recurrenceId === recurrenceId);
  if (own) {
    return { override: null, row: own };
  }
  const series = ctx.rows.find((row) => row.recurrenceId === null);
  if (!series || recurrenceId === null) {
    return "unknownEvent";
  }
  const meter = new Meter(LIMITS.candidatesPerEvent);
  return isOccurrence(current(ctx, series), recurrenceId, meter) === true
    ? { override: recurrenceId, row: series }
    : "notOccurrence";
};

/** A stored sequence, 0 when there is none. */
const sequenceOf = (value: unknown): number =>
  typeof value === "number" ? value : 0;

/** Whether (sequence, stamp) is older than what is stored (RFC 5546 2.1.5). */
const older = (
  input: Pick<ItipInput, "sequence" | "stamp">,
  sequence: unknown,
  updated: unknown
): boolean => {
  const stored = typeof sequence === "number" ? sequence : -1;
  return (
    input.sequence < stored ||
    (input.sequence === stored && input.stamp < (parseUtc(updated) ?? 0))
  );
};

type Participants = Record<string, Record<string, unknown>>;

const participantsOf = (value: unknown): Participants =>
  isObject(value) ? (value as Participants) : {};

/** The id of the participant at `address`, or null. */
const participantAt = (
  participants: Participants,
  address: string
): string | null =>
  Object.entries(participants).find(
    ([, participant]) => mailtoAddress(participant.calendarAddress) === address
  )?.[0] ?? null;

const overridesOf = (event: JSCalendarEvent): Record<string, unknown> => {
  if (!isObject(event.recurrenceOverrides)) {
    event.recurrenceOverrides = {};
  }
  return event.recurrenceOverrides as Record<string, unknown>;
};

const overrideOf = (
  event: JSCalendarEvent,
  key: string
): Record<string, unknown> => {
  const overrides = overridesOf(event);
  const patch = overrides[key];
  const out = isObject(patch) ? patch : {};
  overrides[key] = out;
  return out;
};

/**
 * A participant's values in an override: inside a whole `participants` it sets, else through
 * pointers, over the series' own.
 */
const overrideParticipant = (
  patch: Record<string, unknown>,
  id: string,
  base: Record<string, unknown>
): Record<string, unknown> => {
  const whole = participantsOf(patch.participants)[id];
  if (whole) {
    return whole;
  }
  const prefix = `participants/${id}/`;
  return {
    ...base,
    ...Object.fromEntries(
      Object.entries(patch)
        .filter(([pointer]) => pointer.startsWith(prefix))
        .map(([pointer, value]) => [pointer.slice(prefix.length), value])
    ),
  };
};

/** Sets a participant's values in an override, where the override keeps that participant. */
const setInOverride = (
  patch: Record<string, unknown>,
  id: string,
  values: Record<string, unknown>
): void => {
  const whole = participantsOf(patch.participants)[id];
  if (whole) {
    Object.assign(whole, values);
    return;
  }
  for (const [name, value] of Object.entries(values)) {
    patch[`participants/${id}/${name}`] = value;
  }
};

/** What a REPLY sets on its participant: the status sent, and the SEQUENCE and DTSTAMP answered. */
const replyValues = (
  input: ItipInput,
  sent: Record<string, unknown> | undefined
): Record<string, unknown> => ({
  participationStatus: sent?.participationStatus ?? "needs-action",
  scheduleSequence: input.sequence,
  ...(input.stamp > 0 ? { scheduleUpdated: formatUtc(input.stamp) } : {}),
});

/**
 * Sets a REPLY's values on the stored participant `id`, in the series or in one occurrence's
 * override, unless older than the reply stored there.
 */
const applyReply = (
  ctx: Context,
  stored: JSCalendarEvent,
  override: string | null,
  id: string,
  values: Record<string, unknown>
): ItipOutcome | null => {
  const base = participantsOf(stored.participants)[id] ?? {};
  const patch = override === null ? null : overrideOf(stored, override);
  const now = patch === null ? base : overrideParticipant(patch, id, base);
  const answered = sequenceOf(patch?.sequence ?? stored.sequence);
  if (
    ctx.input.sequence < answered ||
    older(ctx.input, now.scheduleSequence, now.scheduleUpdated)
  ) {
    return "stale";
  }
  if (patch === null) {
    Object.assign(base, values);
  } else {
    setInOverride(patch, id, values);
  }
  return null;
};

/**
 * A REPLY: on an event this Account organizes, the replying participant's status, with the
 * SEQUENCE and DTSTAMP it answered, unless older than the reply stored; an uninvited replier is
 * ignored (RFC 5546 3.2.3).
 */
const reply = (ctx: Context, event: JSCalendarEvent): ItipOutcome | null => {
  const attendee = ctx.input.attendee ?? "";
  const target = targetOf(ctx, event);
  if (typeof target === "string") {
    return target;
  }
  const stored = current(ctx, target.row);
  if (!ctx.origin(stored)) {
    return "notOrganizer";
  }
  const id = participantAt(participantsOf(stored.participants), attendee);
  const given = participantsOf(event.participants);
  const sent = participantAt(given, attendee);
  if (id === null || sent === null) {
    return "notInvited";
  }
  const values = replyValues(ctx.input, given[sent]);
  const refused = applyReply(ctx, stored, target.override, id, values);
  if (refused === null) {
    stage(ctx, target.row, stored);
  }
  return refused;
};

/** Whether the stored event is one this organizer sent, and not the Account's own. */
const fromOrganizer = (ctx: Context, stored: JSCalendarEvent): boolean =>
  !ctx.origin(stored) &&
  mailtoAddress(stored.organizerCalendarAddress) === ctx.input.organizer;

/**
 * A CANCEL from the event's organizer, no older than the series' or the occurrence's own
 * SEQUENCE: the series, or the one occurrence it makes, becomes cancelled. The event stays for
 * its owner to delete.
 */
const cancel = (ctx: Context, event: JSCalendarEvent): ItipOutcome | null => {
  const target = targetOf(ctx, event);
  if (typeof target === "string") {
    return target;
  }
  const stored = current(ctx, target.row);
  if (!fromOrganizer(ctx, stored)) {
    return "notOrganizer";
  }
  // An occurrence keeps its own SEQUENCE, as Google and Outlook send one, and the series' stays.
  const changed =
    target.override === null ? stored : overrideOf(stored, target.override);
  // An occurrence's CANCEL dated before its (or the event's) last update is a replay: an occurrence
  // the organizer restored since stays restored.
  const replayed =
    target.override !== null &&
    ctx.input.stamp < (parseUtc(changed.updated ?? stored.updated) ?? 0);
  if (replayed || ctx.input.sequence < sequenceOf(changed.sequence)) {
    return "stale";
  }
  changed.sequence = ctx.input.sequence;
  changed.status = "cancelled";
  stage(ctx, target.row, stored);
  return null;
};

/** Each of the Account's own participants in `after` keeps the reply it had in `stored`. */
const keepReplies = (
  recipients: readonly string[],
  stored: JSCalendarEvent,
  after: JSCalendarEvent
): void => {
  const before = participantsOf(stored.participants);
  for (const participant of Object.values(participantsOf(after.participants))) {
    const address = mailtoAddress(participant.calendarAddress) ?? "";
    const kept = participantAt(before, address);
    if (recipients.includes(address) && kept !== null) {
      participant.participationStatus = before[kept]?.participationStatus;
    }
  }
};

/**
 * The organizer's new version over the stored one: its shared properties, the stored per-user ones,
 * `privacy` and `created` (JMAP Calendars 5.4, 5.7), and the replies of the Account's own participants unless
 * the SEQUENCE rose (RFC 5546 2.1.5).
 */
const updated = (
  ctx: Context,
  stored: JSCalendarEvent,
  event: JSCalendarEvent
): JSCalendarEvent => {
  const after = withOwnValues(sharedValuesOf(event), ownValuesOf(stored));
  // The time the Account first stored it, when the organizer sends none.
  after.created ??= stored.created;
  if (stored.privacy === undefined) {
    Reflect.deleteProperty(after, "privacy");
  } else {
    after.privacy = stored.privacy;
  }
  if (ctx.input.sequence <= sequenceOf(stored.sequence)) {
    keepReplies(ctx.input.recipients, stored, after);
  }
  return after;
};

/**
 * A REQUEST for an event the Account holds: from its organizer only (a new organizer is refused
 * and noted, RFC 5546 6.1.3), no older than what is stored. An instance of a series held whole is
 * left to the client.
 */
const request = (ctx: Context, event: JSCalendarEvent): ItipOutcome | null => {
  const target = targetOf(ctx, event);
  if (typeof target === "string") {
    return target;
  }
  if (target.override !== null) {
    return "instanceOfSeries";
  }
  const stored = current(ctx, target.row);
  if (ctx.origin(stored)) {
    return "notOrganizer";
  }
  if (!fromOrganizer(ctx, stored)) {
    return "organizerChanged";
  }
  if (older(ctx.input, stored.sequence ?? 0, stored.updated)) {
    return "stale";
  }
  stage(ctx, target.row, updated(ctx, stored, event));
  return null;
};

/** A CalendarEventNotification of a received change, for every User who reads the Calendar. */
const notifyReceived = (
  ctx: Context,
  tx: Tx,
  row: Pick<ReceivedRow, "id" | "calendarId" | "isDraft">,
  before: JSCalendarEvent,
  after: JSCalendarEvent | null,
  comment: string | null = ctx.input.comment
): void => {
  addCalendarNotificationIn(ctx.db, tx, {
    after: after === null ? null : sharedValuesOf(after),
    authorKey: `mailto:${ctx.input.sender}`,
    calendarId: row.calendarId,
    changedBy: ctx.input.changedBy,
    comment,
    event: sharedValuesOf(before),
    eventId: row.id,
    isDraft: row.isDraft === 1,
    type: after === null ? "created" : "updated",
  });
};

/** Writes each staged change that changes anything but `updated`, with its notification. */
const writeStaged = (
  ctx: Context,
  tx: Tx,
  quota: QuotaCheck
): Result<boolean, EventWriteError> => {
  let wrote = false;
  for (const { row, before, after, origin } of ctx.staged.values()) {
    if (
      canonical({ ...after, updated: null }) ===
      canonical({ ...before, updated: null })
    ) {
      continue;
    }
    const replaced = replaceReceivedIn(ctx.db, tx, row, after, origin, quota);
    if (replaced.isErr()) {
      return Result.err(replaced.error);
    }
    notifyReceived(ctx, tx, row, before, after);
    wrote = true;
  }
  return Result.ok(wrote);
};

/**
 * A refused organizer change from a known sender, noted for the event's readers with nothing
 * changed, at most once a day for each uid and sender. The author is named by their address, not
 * by a display name they chose.
 */
const noteOrganizerChange = (ctx: Context, tx: Tx): void => {
  const row = ctx.rows.find((r) => r.recurrenceId === null) ?? ctx.rows[0];
  const { known, organizer, sender, uid } = ctx.input;
  if (
    !(row && known) ||
    ctx.db.run(
      "INSERT OR IGNORE INTO itip_inbound (day, key, count) VALUES (?, ?, 1)",
      dayOf(tx.now),
      `organizer ${sender} ${uid}`
    ).changes === 0
  ) {
    return;
  }
  const event = JSON.parse(row.eventJson) as JSCalendarEvent;
  addCalendarNotificationIn(ctx.db, tx, {
    after: sharedValuesOf(event),
    authorKey: `mailto:${sender}`,
    calendarId: row.calendarId,
    // The sender as they are, never with the stored organizer's name beside their address.
    changedBy: { ...ctx.input.changedBy, name: sender },
    comment: `Not applied: ${organizer} sent this as a new organizer`,
    event: sharedValuesOf(event),
    eventId: row.id,
    isDraft: row.isDraft === 1,
    type: "updated",
  });
  ctx.noted = true;
};

/** Alerts stripped and the Calendar's defaults asked for (JMAP Calendars 9.4), at any depth. */
const withoutAlerts = (event: JSCalendarEvent): JSCalendarEvent => {
  const { alerts: _, ...rest } = event;
  if (isObject(rest.recurrenceOverrides)) {
    rest.recurrenceOverrides = Object.fromEntries(
      Object.entries(rest.recurrenceOverrides).map(([key, patch]) => [
        key,
        isObject(patch)
          ? Object.fromEntries(
              Object.entries(patch).filter(
                ([pointer]) => pointer.split("/")[0] !== "alerts"
              )
            )
          : patch,
      ])
    );
  }
  return { ...rest, useDefaultAlerts: true };
};

/**
 * A REQUEST for a new uid, from a known sender with the Account's switch on: each event, alerts
 * stripped, into the default Calendar, not a draft, each reply as sent.
 */
const add = (
  ctx: Context,
  tx: Tx,
  quota: QuotaCheck
): Result<ItipOutcome, EventWriteError> => {
  if (!ctx.input.autoAdd) {
    return Result.ok("notAdded");
  }
  const [calendar] = ctx.db.exec<{ id: number }>(
    "SELECT id FROM calendars WHERE isDefault = 1"
  );
  for (const given of ctx.input.events) {
    const event = withoutAlerts(given);
    const created = createEventIn(
      ctx.db,
      tx,
      { calendarId: String(calendar?.id), event, isDraft: false },
      { owner: true },
      quota
    );
    if (created.isErr()) {
      return Result.err(created.error);
    }
    const { id, set } = created.value;
    notifyReceived(
      ctx,
      tx,
      { calendarId: Number(calendar?.id), id: Number(id), isDraft: 0 },
      { ...event, ...set },
      null
    );
  }
  return Result.ok("applied");
};

const POLICY = { CANCEL: cancel, REPLY: reply, REQUEST: request };

/** The policy for one message past the caps: its outcome, every event of it or none written. */
const decide = (
  ctx: Context,
  tx: Tx,
  quota: QuotaCheck
): Result<ItipOutcome, EventWriteError> => {
  if (ctx.rows.length === 0) {
    return ctx.input.method === "REQUEST"
      ? add(ctx, tx, quota)
      : Result.ok("unknownEvent");
  }
  for (const event of ctx.input.events) {
    const refused = POLICY[ctx.input.method](ctx, event);
    if (refused === "organizerChanged") {
      noteOrganizerChange(ctx, tx);
    }
    if (refused !== null) {
      return Result.ok(refused);
    }
  }
  const wrote = writeStaged(ctx, tx, quota);
  if (wrote.isErr()) {
    return Result.err(wrote.error);
  }
  return Result.ok(wrote.value ? "applied" : "unchanged");
};

/**
 * Applies a received message to the Account's events (ADR 0032), within today's caps, every event
 * of it or none: REPLY and CANCEL only to an event held, a REQUEST to one held or, from a known
 * sender, as a new one. Each change makes a CalendarEventNotification. The message counts against
 * its sender, and against the Account's total when it changed or noted something.
 */
export const applyItipIn = (
  db: Db,
  tx: Tx,
  input: ItipInput,
  quota: QuotaCheck
): Result<ItipOutcome, EventWriteError> => {
  if (itipCappedIn(db, tx.now, input.sender)) {
    return Result.ok("capped");
  }
  const ctx: Context = {
    db,
    input,
    noted: false,
    origin: originChecker(db),
    rows: eventsWithUid(db, input.uid),
    staged: new Map(),
  };
  const outcome = decide(ctx, tx, quota);
  if (outcome.isOk()) {
    countProcessed(
      db,
      tx.now,
      input.sender,
      outcome.value === "applied" || ctx.noted
    );
  }
  return outcome;
};
