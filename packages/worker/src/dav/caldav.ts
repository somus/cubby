// What the CalDAV routes add to CardDAV's (ADR 0061), kept apart from the router: a Calendar's
// sync token, what of a calendar-query's filter Cubby answers and how a resource meets its
// prop-filters, free-busy-query's VFREEBUSY, and an Outbox POST's VFREEBUSY REPLY.
import { parseICalendar, PRODID, unescapeText } from "@cubby/calendar";
import type { ICalProperty } from "@cubby/calendar";
import type { CalendarPropFilter, CompFilter, TextMatch } from "@cubby/dav";
import type { BusyPeriod } from "@cubby/store";

import type { DavCalendarPosition, DavFreeBusy } from "./ops";

/**
 * A Calendar's sync token: its own URL with the position in the query, so a token names its
 * collection (ADR 0061). Only the path is read back, so the host does not matter.
 */
export const calendarSyncToken = (
  calendarHref: string,
  position: DavCalendarPosition
): string => {
  const params = new URLSearchParams({
    sync: `${position.epoch}-${position.changeId}`,
  });
  if (position.eventId !== null) {
    params.set("event", String(position.eventId));
  }
  if (position.listedAfter !== undefined) {
    params.set(
      "listed",
      `${position.listedAfter.change}-${position.listedAfter.id}`
    );
  }
  return `https://cubby.invalid${calendarHref}?${params.toString()}`;
};

const COUNTER = /^\d{1,15}$/u;

/** Two counters joined by a dash, or null. */
const pairOf = (text: string | null): [number, number] | null => {
  const parts = (text ?? "").split("-");
  return parts.length === 2 && parts.every((n) => COUNTER.test(n))
    ? [Number(parts[0]), Number(parts[1])]
    : null;
};

/** The position a token holds, or null for one of another Calendar or malformed. */
export const calendarPositionOf = (
  token: string,
  calendarHref: string
): DavCalendarPosition | null => {
  let url: URL;
  try {
    url = new URL(token);
  } catch {
    return null;
  }
  const sync = pairOf(url.searchParams.get("sync"));
  const event = url.searchParams.get("event");
  const listed = url.searchParams.get("listed");
  const after = listed === null ? null : pairOf(listed);
  if (
    url.pathname !== calendarHref ||
    sync === null ||
    (event !== null && !COUNTER.test(event)) ||
    (listed !== null && after === null)
  ) {
    return null;
  }
  return {
    changeId: sync[1],
    epoch: sync[0],
    eventId: event === null ? null : Number(event),
    ...(after === null
      ? {}
      : { listedAfter: { change: after[0], id: after[1] } }),
  };
};

/**
 * What a calendar-query's VCALENDAR comp-filter asks of the events (RFC 4791 §9.7): nothing can
 * match, or the VEVENTs with an occurrence in a time range and meeting prop-filters; or the part
 * Cubby does not answer (`CALDAV:supported-filter`): a filter below VEVENT or a time range on a
 * property. Only VEVENT is stored, so a filter on another component matches nothing, unless it asks
 * that the component be absent.
 */
export type EventFilter =
  | { none: true }
  | {
      after: number | null;
      before: number | null;
      propFilters: readonly CalendarPropFilter[];
    }
  | { unsupported: string };

const ms = (utc: string | null | undefined): number | null =>
  utc === null || utc === undefined ? null : Date.parse(utc);

/** What one comp-filter in VCALENDAR asks of the events; null for another component asked absent. */
const componentFilterOf = (comp: CompFilter): EventFilter | null => {
  if (comp.name !== "VEVENT") {
    return comp.isNotDefined ? null : { none: true };
  }
  if (comp.isNotDefined) {
    return { none: true };
  }
  if (comp.compFilters.length > 0) {
    return { unsupported: "a comp-filter below VEVENT" };
  }
  if (comp.propFilters.some((p) => p.timeRange !== null)) {
    return { unsupported: "a time-range on a property" };
  }
  const range = comp.timeRange;
  return {
    after: ms(range?.start),
    before: ms(range?.end),
    propFilters: comp.propFilters,
  };
};

export const eventFilterOf = (calendar: CompFilter): EventFilter => {
  if (calendar.isNotDefined) {
    return { none: true };
  }
  if (calendar.timeRange !== null) {
    return { unsupported: "a time-range on VCALENDAR" };
  }
  if (calendar.propFilters.length > 0) {
    return { unsupported: "a prop-filter on VCALENDAR" };
  }
  let found: EventFilter = { after: null, before: null, propFilters: [] };
  for (const comp of calendar.compFilters) {
    const filter = componentFilterOf(comp);
    if (filter !== null && !("after" in filter)) {
      return filter;
    }
    found = filter ?? found;
  }
  return found;
};

/** A text-match on one value (RFC 4791 §9.7.5): a substring, ASCII case folded unless `i;octet`. */
const textMatches = (match: TextMatch, value: string): boolean => {
  const fold = (text: string) =>
    match.collation === "i;octet"
      ? text
      : text.replaceAll(/[A-Z]/gu, (c) => c.toLowerCase());
  return fold(value).includes(fold(match.value)) !== match.negate;
};

/**
 * Whether a VEVENT of the resource's iCalendar meets every prop-filter: a property is defined, is
 * not, or has a value its text-match meets, compared on the unescaped text Cubby writes.
 */
export const meetsPropFilters = (
  ics: string,
  propFilters: readonly CalendarPropFilter[]
): boolean => {
  if (propFilters.length === 0) {
    return true;
  }
  const vevents = (parseICalendar(ics) ?? [])
    .flatMap((calendar) => calendar.components)
    .filter((component) => component.name === "VEVENT");
  return vevents.some((vevent) =>
    propFilters.every((filter) => {
      const values = vevent.properties
        .filter((p) => p.name === filter.name)
        .map((p) => unescapeText(p.value));
      if (filter.isNotDefined) {
        return values.length === 0;
      }
      const { textMatch } = filter;
      return textMatch === null
        ? values.length > 0
        : values.some((value) => textMatches(textMatch, value));
    })
  );
};

const FBTYPE: Record<string, string> = {
  confirmed: "BUSY",
  tentative: "BUSY-TENTATIVE",
  unavailable: "BUSY-UNAVAILABLE",
};

/** An epoch time as iCalendar's UTC DATE-TIME. */
const utc = (time: number): string =>
  new Date(time).toISOString().replaceAll(/[-:]|\.\d{3}/gu, "");

/** One FREEBUSY line of a busy period. */
const freeBusyLine = (start: number, end: number, status: string): string =>
  `FREEBUSY;FBTYPE=${FBTYPE[status] ?? "BUSY"}:${utc(start)}/${utc(end)}`;

/** A VCALENDAR of `lines`, ended with CRLF. */
const vcalendar = (lines: readonly string[]): string =>
  `${["BEGIN:VCALENDAR", "VERSION:2.0", `PRODID:${PRODID}`, ...lines, "END:VCALENDAR"].join("\r\n")}\r\n`;

/** free-busy-query's answer (RFC 4791 §7.10): one VFREEBUSY of the window's busy periods. */
export const writeFreeBusy = (
  window: { after: number; before: number },
  { periods }: DavFreeBusy,
  now: number
): string =>
  vcalendar([
    "BEGIN:VFREEBUSY",
    `DTSTAMP:${utc(now)}`,
    `DTSTART:${utc(window.after)}`,
    `DTEND:${utc(window.before)}`,
    ...periods.map((p) => freeBusyLine(p.start, p.end, p.status)),
    "END:VFREEBUSY",
  ]);

/**
 * One ATTENDEE's answer to an Outbox POST (RFC 6638 §5, RFC 5546 §3.3.2): a VFREEBUSY REPLY of the
 * request's UID, window and ORGANIZER, naming that ATTENDEE, with its busy periods.
 */
export const writeFreeBusyReply = (
  request: {
    uid: string | null;
    organizer: ICalProperty;
    utcStart: number;
    utcEnd: number;
  },
  attendee: ICalProperty,
  periods: readonly BusyPeriod[],
  now: number
): string =>
  vcalendar([
    "METHOD:REPLY",
    "BEGIN:VFREEBUSY",
    ...(request.uid === null ? [] : [`UID:${request.uid}`]),
    `DTSTAMP:${utc(now)}`,
    `DTSTART:${utc(request.utcStart)}`,
    `DTEND:${utc(request.utcEnd)}`,
    `ORGANIZER:${request.organizer.value}`,
    `ATTENDEE:${attendee.value}`,
    ...periods.map((p) => freeBusyLine(p.utcStart, p.utcEnd, p.busyStatus)),
    "END:VFREEBUSY",
  ]);
