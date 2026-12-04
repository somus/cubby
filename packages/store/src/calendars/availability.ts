// Principal/getAvailability's busy time (JMAP Calendars §2.2, docs/jmap-conformance.md FB1 to FB4): the
// Account owner's events in the Calendars the viewer may read free/busy on, expanded under one
// meter, then merged and split into BusyPeriods. No event data leaves: a period carries times and
// a status only (docs/jmap-conformance.md item FB1).
import {
  ENVELOPE_SLACK_MS,
  isObject,
  LIMITS,
  mailtoAddress,
  Meter,
  occurrenceEvent,
  occurrences,
  toUtc,
} from "@cubby/calendar";
import type { JSCalendarEvent, Window } from "@cubby/calendar";
import type { Db } from "@cubby/sql";

import { listIdentityRows } from "../mail/identities";
import { calendarRights, union } from "../sharing/rights";
import type { Letters } from "../sharing/rights";
import { timeZoneSetting } from "./calendars";

/** JMAP Calendars §2.2 `busyStatus`, in the order an overlap takes: confirmed wins. */
const BUSY_STATUSES = ["tentative", "unavailable", "confirmed"] as const;
export type BusyStatus = (typeof BUSY_STATUSES)[number];

/** One BusyPeriod as epoch milliseconds, `event` always null. */
export interface BusyPeriod {
  utcStart: number;
  utcEnd: number;
  busyStatus: BusyStatus;
}

export interface AvailabilityQuery {
  window: Window;
  /**
   * The letters the viewer holds on every Calendar: their Role's, and `0` when the Operator's
   * default lets them read free/busy (`availability.default`).
   */
  held: Letters;
  /** The viewer's Principal, whose Calendar shares add their letters; null for none. */
  principalId: string | null;
  /** An event uid whose busy time is left out (`X-CALENDARSERVER-MASK-UID`); null or absent for none. */
  maskUid?: string | null;
}

/** Why no list: the viewer may read no Calendar's free/busy, or the window passes the limits. */
export type AvailabilityRefusal = "forbidden" | "tooLarge";

interface CalendarRow {
  id: number;
  isSubscribed: number;
  includeInAvailability: string;
  timeZone: string | null;
}

/**
 * The owner's reply to the event: the `participationStatus` of the first participant whose address
 * is one of their Identities', or null when none is theirs.
 */
const ownReply = (
  event: JSCalendarEvent,
  own: ReadonlySet<string>
): unknown => {
  const participants = isObject(event.participants)
    ? Object.values(event.participants)
    : [];
  const mine = participants.find(
    (participant) =>
      isObject(participant) &&
      own.has(mailtoAddress(participant.calendarAddress) ?? "")
  );
  return isObject(mine) ? (mine.participationStatus ?? "needs-action") : null;
};

/** §2.2's `busyStatus` of a busy event from its status and the owner's reply. */
const statusOf = (status: unknown, reply: unknown): BusyStatus => {
  if (status === "confirmed" && reply === "accepted") {
    return "confirmed";
  }
  return status === "tentative" || reply === "tentative"
    ? "tentative"
    : "unavailable";
};

/**
 * The busy status of one occurrence as the owner has it, or null when it is not busy time: free,
 * cancelled, or, in an `attending` Calendar, not accepted or tentative by them (§2.2).
 */
const busyStatusOf = (
  event: JSCalendarEvent,
  attendingOnly: boolean,
  own: ReadonlySet<string>
): BusyStatus | null => {
  const status = event.status ?? "confirmed";
  if (status === "cancelled" || (event.freeBusyStatus ?? "busy") !== "busy") {
    return null;
  }
  const reply = ownReply(event, own);
  const attending = reply === "accepted" || reply === "tentative";
  return attendingOnly && !attending ? null : statusOf(status, reply);
};

/**
 * Merges and splits periods so none overlap and two that touch differ in status, an overlap taking
 * the stronger status (confirmed > unavailable > tentative). Each is cut to the window first.
 */
export const mergeBusy = (
  periods: readonly BusyPeriod[],
  window: Window
): BusyPeriod[] => {
  const edges: { at: number; rank: number; step: 1 | -1 }[] = [];
  for (const period of periods) {
    const start = Math.max(period.utcStart, window.after);
    const end = Math.min(period.utcEnd, window.before);
    if (end > start) {
      const rank = BUSY_STATUSES.indexOf(period.busyStatus);
      edges.push({ at: start, rank, step: 1 }, { at: end, rank, step: -1 });
    }
  }
  edges.sort((a, b) => a.at - b.at);
  // Sweep the edges in time order: each span between two edges takes the strongest status open.
  const open = BUSY_STATUSES.map(() => 0);
  const out: BusyPeriod[] = [];
  for (const [index, edge] of edges.entries()) {
    open[edge.rank] = (open[edge.rank] ?? 0) + edge.step;
    const next = edges[index + 1];
    const busyStatus = BUSY_STATUSES[open.findLastIndex((count) => count > 0)];
    if (next && next.at > edge.at && busyStatus !== undefined) {
      const last = out.at(-1);
      if (last?.utcEnd === edge.at && last.busyStatus === busyStatus) {
        last.utcEnd = next.at;
      } else {
        out.push({ busyStatus, utcEnd: next.at, utcStart: edge.at });
      }
    }
  }
  return out;
};

/** The Calendars whose events count: readable for free/busy by the viewer, the owner's choice. */
const relevantCalendars = (
  db: Db,
  query: AvailabilityQuery
): Map<number, CalendarRow> | "forbidden" => {
  const calendars = db.exec<CalendarRow>(
    "SELECT id, isSubscribed, includeInAvailability, timeZone FROM calendars"
  );
  // A Role or the default reads every Calendar; only a viewer without one needs their shares.
  const everywhere = calendarRights(query.held, false).mayReadFreeBusy;
  const shared = new Map(
    everywhere || query.principalId === null
      ? []
      : db
          .exec<{ objectId: number; rights: Letters }>(
            "SELECT objectId, rights FROM object_shares WHERE principalId = ? AND kind = 'Calendar'",
            query.principalId
          )
          .map((row) => [row.objectId, row.rights])
  );
  const readable = calendars.filter(
    (calendar) =>
      calendarRights(union(query.held, shared.get(calendar.id) ?? ""), false)
        .mayReadFreeBusy
  );
  // Forbidden only to a viewer whose shares give nothing here; a Role or the default is no refusal.
  if (readable.length === 0 && !everywhere) {
    return "forbidden";
  }
  // §2.2: the Principal is subscribed, and includes the Calendar in their availability.
  return new Map(
    readable
      .filter(
        (calendar) =>
          calendar.isSubscribed === 1 &&
          calendar.includeInAvailability !== "none"
      )
      .map((calendar) => [calendar.id, calendar])
  );
};

interface EventRow {
  calendarId: number;
  startUtc: number;
  spanEnd: number | null;
  eventJson: string;
}

interface Scan {
  /** The Account's time zone, read at the first floating time in a Calendar without a zone. */
  accountZone: () => string | null;
  meter: Meter;
  own: ReadonlySet<string>;
  window: Window;
}

/**
 * An event too dense to expand within its share of the call (over 1,000 occurrences in the window,
 * or its share of the meter) is one busy period from its start to the end of its last occurrence,
 * as the store bounds it, cut to the window, with its base's status: busy rather than unknown, and
 * the rest of the answer still exact (docs/jmap-conformance.md FB4).
 */
const spanBusy = (
  row: EventRow,
  event: JSCalendarEvent,
  zone: string | null,
  scan: Scan & { attendingOnly: boolean }
): BusyPeriod[] => {
  const busyStatus = busyStatusOf(event, scan.attendingOnly, scan.own);
  // The store keeps a floating event's times as UTC: they are local times of the Calendar's zone.
  const floating = typeof event.timeZone === "string" ? null : zone;
  const end =
    row.spanEnd === null
      ? scan.window.before
      : toUtc(row.spanEnd - ENVELOPE_SLACK_MS, floating);
  return busyStatus === null
    ? []
    : [{ busyStatus, utcEnd: end, utcStart: toUtc(row.startUtc, floating) }];
};

/** Whether the event, or an occurrence an override makes floating, has a time with no zone. */
const floats = (event: JSCalendarEvent): boolean =>
  typeof event.timeZone !== "string" ||
  (isObject(event.recurrenceOverrides) &&
    Object.values(event.recurrenceOverrides).some(
      (patch) => isObject(patch) && patch.timeZone === null
    ));

/**
 * One event's busy occurrences in the window, each with its override's status, free/busy and
 * participants, expanded within its share of the call's meter as a query's are; "tooLarge" only
 * once the call's meter itself is spent.
 */
const eventBusy = (
  row: EventRow,
  calendar: CalendarRow | undefined,
  scan: Scan
): BusyPeriod[] | "tooLarge" => {
  const event = JSON.parse(row.eventJson) as JSCalendarEvent;
  const attendingOnly = calendar?.includeInAvailability === "attending";
  const share = new Meter(
    Math.min(LIMITS.candidatesPerEvent, scan.meter.limit - scan.meter.spent)
  );
  const zone =
    calendar?.timeZone ?? (floats(event) ? scan.accountZone() : null);
  const found = occurrences(event, scan.window, zone, share);
  scan.meter.spend(share.spent);
  if (scan.meter.exhausted) {
    return "tooLarge";
  }
  if (typeof found === "string") {
    return spanBusy(row, event, zone, { ...scan, attendingOnly });
  }
  const overrides = isObject(event.recurrenceOverrides)
    ? event.recurrenceOverrides
    : {};
  return found.flatMap((occurrence) => {
    const { recurrenceId } = occurrence;
    const one =
      recurrenceId !== null && Object.hasOwn(overrides, recurrenceId)
        ? occurrenceEvent(event, recurrenceId)
        : event;
    const busyStatus =
      one === null ? null : busyStatusOf(one, attendingOnly, scan.own);
    return busyStatus === null
      ? []
      : [
          {
            busyStatus,
            utcEnd: occurrence.endUtc,
            utcStart: occurrence.startUtc,
          },
        ];
  });
};

/**
 * The owner's busy time in the window as the viewer may see it (JMAP Calendars §2.2): events not
 * secret, busy and not cancelled, in Calendars the owner is subscribed to and includes in their
 * availability, on which the viewer holds `mayReadFreeBusy`. "forbidden" when only their shares
 * could give it and give it on no Calendar; "tooLarge" past the call's meter or 10,000 periods
 * (ADR 0027), never a partial list. Floating times are read in their Calendar's time zone, else
 * the Account's.
 */
export const busyPeriods = (
  db: Db,
  query: AvailabilityQuery
): BusyPeriod[] | AvailabilityRefusal => {
  const calendars = relevantCalendars(db, query);
  if (calendars === "forbidden") {
    return calendars;
  }
  if (calendars.size === 0) {
    return [];
  }
  const own = new Set(
    listIdentityRows(db).map((identity) => identity.email.toLowerCase())
  );
  const { window } = query;
  // `+calendarId`: the envelope's index narrows by time, as CalendarEvent/query's does.
  const rows = db.iterate<EventRow>(
    `SELECT calendarId, startUtc, spanEnd, eventJson FROM calendar_events
     WHERE +calendarId IN (SELECT value FROM json_each(?)) AND privacy <> 'secret'
       AND spanStart < ? AND (spanEnd IS NULL OR spanEnd > ?) AND uid IS NOT ?`,
    JSON.stringify([...calendars.keys()]),
    window.before,
    window.after,
    query.maskUid ?? null
  );
  const meter = new Meter(LIMITS.candidatesPerQuery);
  let fallback: string | null | undefined;
  const accountZone = () => {
    fallback ??= timeZoneSetting(db);
    return fallback;
  };
  const periods: BusyPeriod[] = [];
  for (const row of rows) {
    const found = eventBusy(row, calendars.get(row.calendarId), {
      accountZone,
      meter,
      own,
      window,
    });
    if (
      found === "tooLarge" ||
      periods.length + found.length > LIMITS.instancesPerQuery
    ) {
      return "tooLarge";
    }
    periods.push(...found);
  }
  return mergeBusy(periods, window);
};
