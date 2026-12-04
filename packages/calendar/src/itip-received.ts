// A received iTIP message (RFC 5546) as inbound iMIP processing reads it (ADR 0032): its method,
// the one UID its VEVENTs share, the SEQUENCE and DTSTAMP that order it (2.1.5), who organizes and
// who attends, and the events as `parseEvents` maps them.
import { all, first, parseICalendar, unescapeText } from "./ical";
import type { ICalComponent, ICalProperty } from "./ical";
import { eventsOfCalendars } from "./ical-map";
import { mailtoAddress } from "./itip";
import type { JSCalendarEvent } from "./jscalendar";

/** An ORGANIZER or ATTENDEE: its `mailto:` address lowercased, its CN, and whether it has a SENT-BY. */
export interface ItipParty {
  address: string | null;
  name: string | null;
  sentBy: boolean;
}

export interface ReceivedItip {
  /** Upper case. */
  method: string;
  uid: string;
  /** The series' SEQUENCE, else the first VEVENT's; 0 when absent. */
  sequence: number;
  /** The same VEVENT's DTSTAMP, epoch ms; 0 when absent. */
  stamp: number;
  /** The ORGANIZER every VEVENT names; null when one names none or another. */
  organizer: ItipParty | null;
  /** The ATTENDEEs of every VEVENT, one per address. */
  attendees: ItipParty[];
  comment: string | null;
  /** The VEVENTs as Events, without `method`. */
  events: JSCalendarEvent[];
}

const STAMP =
  /^(?<y>\d{4})(?<mo>\d{2})(?<d>\d{2})T(?<h>\d{2})(?<mi>\d{2})(?<s>\d{2})Z$/u;

const stampOf = (vevent: ICalComponent): number => {
  const g = STAMP.exec(first(vevent, "DTSTAMP")?.value ?? "")?.groups;
  return g
    ? Date.UTC(
        Number(g.y),
        Number(g.mo) - 1,
        Number(g.d),
        Number(g.h),
        Number(g.mi),
        Number(g.s)
      )
    : 0;
};

const partyOf = (property: ICalProperty): ItipParty => ({
  address: mailtoAddress(property.value),
  name: property.params.CN?.[0] ?? null,
  sentBy: property.params["SENT-BY"] !== undefined,
});

/** The one ORGANIZER all VEVENTs name, or null. */
const organizerOf = (vevents: readonly ICalComponent[]): ItipParty | null => {
  const organizers = vevents.map((vevent) => first(vevent, "ORGANIZER"));
  const [head] = organizers;
  if (
    !head ||
    organizers.some((o) => o?.value.toLowerCase() !== head.value.toLowerCase())
  ) {
    return null;
  }
  return {
    ...partyOf(head),
    sentBy: organizers.some((o) => o?.params["SENT-BY"] !== undefined),
  };
};

/** The ATTENDEEs of all VEVENTs, one per address, SENT-BY if any instance names one. */
const attendeesOf = (vevents: readonly ICalComponent[]): ItipParty[] => {
  const out = new Map<string, ItipParty>();
  for (const property of vevents.flatMap((vevent) => all(vevent, "ATTENDEE"))) {
    const party = partyOf(property);
    const key = property.value.toLowerCase();
    const known = out.get(key);
    out.set(
      key,
      known ? { ...known, sentBy: known.sentBy || party.sentBy } : party
    );
  }
  return [...out.values()];
};

/**
 * The scheduling message in an iCalendar stream, or null when it is not one: not a single
 * VCALENDAR with a METHOD and VEVENTs, VEVENTs of more than one UID, or events `parseEvents` would
 * not map.
 */
export const readItip = (text: string): ReceivedItip | null => {
  const calendars =
    parseICalendar(text)?.filter((c) => c.name === "VCALENDAR") ?? [];
  const [calendar] = calendars;
  const method = calendar ? first(calendar, "METHOD")?.value : undefined;
  const vevents = calendar?.components.filter((c) => c.name === "VEVENT") ?? [];
  const uids = new Set(vevents.map((vevent) => first(vevent, "UID")?.value));
  const [uid] = uids;
  if (
    calendars.length !== 1 ||
    method === undefined ||
    uids.size !== 1 ||
    uid === undefined
  ) {
    return null;
  }
  // An invitation keeps only what maps: its sender's other properties and JSPROPs stay out.
  const events = eventsOfCalendars(calendars, {
    jsprops: false,
    passthrough: false,
    refuseBinary: false,
  });
  const series =
    vevents.find((vevent) => !first(vevent, "RECURRENCE-ID")) ?? vevents[0];
  if (!(events && series)) {
    return null;
  }
  const sequence = Number(first(series, "SEQUENCE")?.value ?? 0);
  const comment = first(series, "COMMENT")?.value;
  return {
    attendees: attendeesOf(vevents),
    comment: comment === undefined ? null : unescapeText(comment),
    events: events.map((event) =>
      Object.fromEntries(
        Object.entries(event).filter(([name]) => name !== "method")
      )
    ),
    method: method.toUpperCase(),
    organizer: organizerOf(vevents),
    sequence: Number.isSafeInteger(sequence) && sequence >= 0 ? sequence : 0,
    stamp: stampOf(series),
    uid: unescapeText(uid),
  };
};
