// JSCalendar Events written as an iCalendar (RFC 5545) scheduling object for iTIP (RFC 5546): the
// inverse of `ical-map.ts` for the properties a scheduling message carries. A TZID is the event's
// IANA name, which the reader takes back, with a VTIMEZONE of that zone (`vtimezone.ts`) for the
// receivers that need one. No VALARM: alerts are per user.
import {
  DAY_MS,
  formatLocal,
  formatUtc,
  parseDuration,
  parseLocal,
} from "./datetime";
import { timesOf } from "./expand";
import type { JSCalendarEvent } from "./jscalendar";
import { isObject } from "./json-checks";
import { toLocal, toUtc } from "./tz";
import { vtimezoneLines } from "./vtimezone";
import type { ZoneSpan } from "./vtimezone";

export type ItipMethod = "REQUEST" | "CANCEL" | "REPLY";

/**
 * One VEVENT: a series without its `recurrenceOverrides`, its excluded and added times given as
 * `exdates` and `rdates` (LocalDateTimes in its zone), or one instance with its `recurrenceId`.
 */
export interface VEventInput {
  event: JSCalendarEvent;
  exdates?: readonly string[];
  rdates?: readonly string[];
}

export const PRODID = "-//cubby//cubby//EN";

/** RFC 5545 §3.1: lines of at most 75 octets. */
const FOLD_OCTETS = 75;
// oxlint-disable-next-line no-control-regex -- control characters are what it removes
const CONTROLS = /[\u0000-\u001F\u007F]/gu;

/** §3.3.11 TEXT: backslash, semicolon and comma escaped, every line break `\n`, no controls. */
export const escapeText = (value: string): string =>
  value
    .split(/\r\n|\r|\n/u)
    .map((line) =>
      line
        .replaceAll(CONTROLS, "")
        .replaceAll("\\", "\\\\")
        .replaceAll(";", "\\;")
        .replaceAll(",", "\\,")
    )
    .join("\\n");

/** §3.2 param-value: quoted when it holds `:`, `;` or `,`; DQUOTE and controls cannot appear. */
export const paramValue = (value: string): string => {
  const clean = value.replaceAll(CONTROLS, "").replaceAll('"', "");
  return /[:;,]/u.test(clean) ? `"${clean}"` : clean;
};

/** A URI value (a calendar address) on one line. */
export const uriValue = (value: string): string =>
  value.replaceAll(CONTROLS, "");

/** The octets a code point takes in UTF-8; a lone surrogate is written as U+FFFD, three. */
const utf8Size = (point: number): number => {
  if (point < 0x80) {
    return 1;
  }
  if (point < 0x8_00) {
    return 2;
  }
  return point < 0x1_00_00 ? 3 : 4;
};

/** One content line folded at 75 octets, never inside a UTF-8 sequence. */
export const fold = (line: string): string => {
  const out: string[] = [];
  let current = "";
  let octets = 0;
  for (const char of line) {
    const size = utf8Size(char.codePointAt(0) ?? 0);
    if (octets + size > FOLD_OCTETS) {
      out.push(current);
      current = " ";
      octets = 1;
    }
    current += char;
    octets += size;
  }
  out.push(current);
  return out.join("\r\n");
};

/** `YYYY-MM-DDTHH:MM:SS` as iCalendar's `YYYYMMDDTHHMMSS`. */
export const compact = (local: string): string =>
  local.replaceAll(/[-:]/gu, "");

/** How an event's times are written: as dates, in UTC, in a TZID, or floating. */
export interface TimeForm {
  date: boolean;
  zone: string | null;
}

/** A date or date-time property, `local` milliseconds in the form's zone. */
export const timeProperty = (
  name: string,
  local: number,
  form: TimeForm
): string => {
  const value = compact(formatLocal(local));
  if (form.date) {
    return `${name};VALUE=DATE:${value.slice(0, 8)}`;
  }
  if (form.zone === "Etc/UTC") {
    return `${name}:${value}Z`;
  }
  return form.zone === null
    ? `${name}:${value}`
    : `${name};TZID=${paramValue(form.zone)}:${value}`;
};

/** Whether the event is all-day: shown without time, starting at midnight, lasting whole days. */
export const isDate = (event: JSCalendarEvent, start: number): boolean => {
  const duration = parseDuration(event.duration ?? "PT0S");
  return (
    event.showWithoutTime === true &&
    start % DAY_MS === 0 &&
    duration !== null &&
    duration.seconds === 0
  );
};

/** DTSTART and DTEND, the end in `endTimeZone` when it has one. */
const times = (event: JSCalendarEvent, form: TimeForm): string[] => {
  const start = parseLocal(event.start) ?? 0;
  const lines = [timeProperty("DTSTART", start, form)];
  const duration = parseDuration(event.duration);
  if (duration === null) {
    return lines;
  }
  if (form.date) {
    // A date with no DTEND is one day long (5545 3.6.1); P0D says no more.
    return duration.days === 0
      ? lines
      : [...lines, timeProperty("DTEND", start + duration.days * DAY_MS, form)];
  }
  const endZone =
    typeof event.endTimeZone === "string" ? event.endTimeZone : form.zone;
  const { endUtc } = timesOf(start, duration, form.zone);
  return [
    ...lines,
    timeProperty("DTEND", toLocal(endUtc, endZone), {
      date: false,
      zone: endZone,
    }),
  ];
};

/** Each RecurrenceRule member and the RECUR part it writes (jscalendarbis 3.3.3, §3.3.10). */
const RULE_PARTS: [string, string, (value: unknown) => string][] = [
  ["frequency", "FREQ", (v) => String(v).toUpperCase()],
  ["interval", "INTERVAL", String],
  ["count", "COUNT", String],
  ["firstDayOfWeek", "WKST", (v) => String(v).toUpperCase()],
  [
    "byDay",
    "BYDAY",
    (v) =>
      (Array.isArray(v) ? v : [])
        .map((d: Record<string, unknown>) =>
          `${d.nthOfPeriod ?? ""}${String(d.day)}`.toUpperCase()
        )
        .join(","),
  ],
  ["byMonthDay", "BYMONTHDAY", String],
  ["byMonth", "BYMONTH", String],
  ["byYearDay", "BYYEARDAY", String],
  ["byWeekNo", "BYWEEKNO", String],
  ["byHour", "BYHOUR", String],
  ["byMinute", "BYMINUTE", String],
  ["bySecond", "BYSECOND", String],
  ["bySetPosition", "BYSETPOS", String],
];

/** UNTIL: a date for an all-day event, local when floating, else UTC (§3.3.10). */
const untilValue = (until: number, form: TimeForm): string => {
  if (form.date) {
    return compact(formatLocal(until)).slice(0, 8);
  }
  return form.zone === null
    ? compact(formatLocal(until))
    : compact(formatUtc(toUtc(until, form.zone)));
};

/** RRULE; UNTIL in UTC when the start has a zone (§3.3.10), as a date for an all-day event. */
export const ruleLine = (
  rule: Record<string, unknown>,
  form: TimeForm
): string => {
  const parts = RULE_PARTS.flatMap(([member, part, write]) =>
    rule[member] === undefined ? [] : [`${part}=${write(rule[member])}`]
  );
  // Gregorian and omit are the defaults; SKIP needs RSCALE (RFC 7529 4.1).
  if (typeof rule.skip === "string" && rule.skip !== "omit") {
    parts.push("RSCALE=GREGORIAN", `SKIP=${rule.skip.toUpperCase()}`);
  }
  const until = parseLocal(rule.until);
  if (until !== null) {
    parts.push(`UNTIL=${untilValue(until, form)}`);
  }
  return `RRULE:${parts.join(";")}`;
};

const ROLES: Record<string, string> = {
  chair: "CHAIR",
  informational: "NON-PARTICIPANT",
  optional: "OPT-PARTICIPANT",
};
const KINDS: Record<string, string> = {
  group: "GROUP",
  individual: "INDIVIDUAL",
  location: "ROOM",
  resource: "RESOURCE",
};

/** A participant's CN, from its name. */
export const nameParam = (participant: Record<string, unknown>): string[] =>
  typeof participant.name === "string" && participant.name !== ""
    ? [`CN=${paramValue(participant.name)}`]
    : [];

/** The calendar addresses of a delegation set, as one parameter. */
export const addressParam = (name: string, value: unknown): string[] =>
  isObject(value) && Object.keys(value).length > 0
    ? [
        `${name}=${Object.keys(value)
          .map((address) => `"${uriValue(address).replaceAll('"', "")}"`)
          .join(",")}`,
      ]
    : [];

/** A Participant as an ATTENDEE (the inverse of `ical-map.ts` PARAMETERS). */
export const attendeeLine = (
  participant: Record<string, unknown>,
  extra: readonly string[] = []
): string => {
  const roles = isObject(participant.roles) ? participant.roles : {};
  const role =
    Object.keys(ROLES).find((name) => roles[name] === true) ?? "required";
  const kind = KINDS[String(participant.kind)];
  const status = participant.participationStatus;
  const params = [
    ...nameParam(participant),
    `ROLE=${ROLES[role] ?? "REQ-PARTICIPANT"}`,
    ...(typeof status === "string"
      ? [`PARTSTAT=${paramValue(status.toUpperCase())}`]
      : []),
    ...(participant.expectReply === true ? ["RSVP=TRUE"] : []),
    ...(kind === undefined ? [] : [`CUTYPE=${kind}`]),
    ...addressParam("DELEGATED-TO", participant.delegatedTo),
    ...addressParam("DELEGATED-FROM", participant.delegatedFrom),
    ...extra,
  ];
  return `ATTENDEE;${params.join(";")}:${uriValue(String(participant.calendarAddress))}`;
};

/** Whether a participant is only the owner, written as ORGANIZER and not as an ATTENDEE. */
const ownerOnly = (participant: Record<string, unknown>): boolean => {
  const roles = isObject(participant.roles)
    ? Object.keys(participant.roles)
    : [];
  return roles.length === 1 && roles[0] === "owner";
};

/** ORGANIZER, named after the participant with its address, and the ATTENDEEs. */
const people = (event: JSCalendarEvent): string[] => {
  const participants = (
    isObject(event.participants) ? Object.values(event.participants) : []
  ).filter(
    (p): p is Record<string, unknown> =>
      isObject(p) && typeof p.calendarAddress === "string"
  );
  const organizer =
    typeof event.organizerCalendarAddress === "string"
      ? event.organizerCalendarAddress
      : null;
  const named = participants.find(
    (p) =>
      organizer !== null &&
      String(p.calendarAddress).toLowerCase() === organizer.toLowerCase()
  );
  return [
    ...(organizer === null
      ? []
      : [
          `${["ORGANIZER", ...(named ? nameParam(named) : [])].join(
            ";"
          )}:${uriValue(organizer)}`,
        ]),
    ...participants
      .filter(
        (p) =>
          !(
            ownerOnly(p) &&
            organizer !== null &&
            String(p.calendarAddress).toLowerCase() === organizer.toLowerCase()
          )
      )
      .map((p) => attendeeLine(p)),
  ];
};

export const CLASSES: Record<string, string> = {
  private: "PRIVATE",
  public: "PUBLIC",
  secret: "CONFIDENTIAL",
};

/** The event's location name: its main one, else the first named. */
export const locationOf = (event: JSCalendarEvent): string | null => {
  if (!isObject(event.locations)) {
    return null;
  }
  const main =
    typeof event.mainLocationId === "string"
      ? event.locations[event.mainLocationId]
      : undefined;
  const named = [main, ...Object.values(event.locations)].find(
    (location) => isObject(location) && typeof location.name === "string"
  );
  return isObject(named) ? String(named.name) : null;
};

/** The descriptive and status properties, each when the event has it. */
const described = (event: JSCalendarEvent): string[] => {
  const location = locationOf(event);
  const fields: [string, unknown, (value: string) => string][] = [
    ["DESCRIPTION", event.description, escapeText],
    ["LOCATION", location, escapeText],
    ["STATUS", event.status, (v) => paramValue(v.toUpperCase())],
    ["CLASS", CLASSES[String(event.privacy)], String],
    ["CREATED", event.created, compact],
    ["LAST-MODIFIED", event.updated, compact],
  ];
  return [
    `SUMMARY:${escapeText(typeof event.title === "string" ? event.title : "")}`,
    ...fields.flatMap(([name, value, write]) =>
      typeof value === "string" ? [`${name}:${write(value)}`] : []
    ),
    ...(typeof event.priority === "number"
      ? [`PRIORITY:${event.priority}`]
      : []),
  ];
};

/** One VEVENT's content lines. */
const veventLines = (input: VEventInput, dtstamp: string): string[] => {
  const { event } = input;
  const start = parseLocal(event.start) ?? 0;
  const form: TimeForm = {
    date: isDate(event, start),
    zone: typeof event.timeZone === "string" ? event.timeZone : null,
  };
  const recurrenceId = parseLocal(event.recurrenceId);
  const instanceForm: TimeForm = {
    date: form.date,
    zone:
      typeof event.recurrenceIdTimeZone === "string"
        ? event.recurrenceIdTimeZone
        : form.zone,
  };
  const dates = (name: string, values: readonly string[] = []) =>
    values.flatMap((value) => {
      const local = parseLocal(value);
      return local === null ? [] : [timeProperty(name, local, form)];
    });
  return [
    "BEGIN:VEVENT",
    `UID:${escapeText(String(event.uid))}`,
    `DTSTAMP:${dtstamp}`,
    `SEQUENCE:${Number(event.sequence ?? 0)}`,
    ...(recurrenceId === null
      ? []
      : [timeProperty("RECURRENCE-ID", recurrenceId, instanceForm)]),
    ...times(event, form),
    ...(isObject(event.recurrenceRule)
      ? [ruleLine(event.recurrenceRule, form)]
      : []),
    ...dates("RDATE", input.rdates),
    ...dates("EXDATE", input.exdates),
    ...described(event),
    ...people(event),
    "END:VEVENT",
  ];
};

/** The year of a LocalDateTime, or null. */
const yearOf = (value: unknown): number | null => {
  const local = parseLocal(value);
  return local === null ? null : new Date(local).getUTCFullYear();
};

/** The zones a VEVENT names in a TZID: none for an all-day one, which is written as dates. */
const tzidsOf = (event: JSCalendarEvent): string[] => {
  if (isDate(event, parseLocal(event.start) ?? 0)) {
    return [];
  }
  return [event.timeZone, event.endTimeZone, event.recurrenceIdTimeZone].filter(
    (zone): zone is string => typeof zone === "string" && zone !== "Etc/UTC"
  );
};

/** The years one VEVENT's times fall in: its start, its end, its dates and its rule's end. */
const spanOf = ({
  event,
  exdates = [],
  rdates = [],
}: VEventInput): ZoneSpan => {
  const rule = isObject(event.recurrenceRule) ? event.recurrenceRule : null;
  const days = parseDuration(event.duration)?.days ?? 0;
  const end = (parseLocal(event.start) ?? 0) + days * DAY_MS;
  const years = [
    yearOf(event.start),
    new Date(end).getUTCFullYear() + 1,
    yearOf(event.recurrenceId),
    yearOf(rule?.until),
    ...[...exdates, ...rdates].map(yearOf),
  ].filter((year): year is number => year !== null);
  return {
    first: Math.min(...years),
    last: Math.max(...years),
    open: rule !== null && rule.until === undefined,
  };
};

/** Each zone the VEVENTs name, with the years their times fall in (`vtimezoneLines`). */
export const zoneSpans = (
  vevents: readonly VEventInput[]
): Map<string, ZoneSpan> => {
  const spans = new Map<string, ZoneSpan>();
  for (const input of vevents) {
    const span = spanOf(input);
    for (const zone of tzidsOf(input.event)) {
      const known = spans.get(zone) ?? span;
      spans.set(zone, {
        first: Math.min(known.first, span.first),
        last: Math.max(known.last, span.last),
        open: known.open || span.open,
      });
    }
  }
  return spans;
};

/**
 * An iCalendar object of `method` holding the VEVENTs, every line folded and ended with CRLF.
 * `now` is the DTSTAMP (§3.8.7.2, the time the message was made).
 */
export const writeICalendar = (
  method: ItipMethod,
  vevents: readonly VEventInput[],
  now: number
): string => {
  const dtstamp = compact(formatUtc(now));
  const lines = [
    "BEGIN:VCALENDAR",
    "VERSION:2.0",
    `PRODID:${PRODID}`,
    `METHOD:${method}`,
    ...[...zoneSpans(vevents)].flatMap(([zone, span]) =>
      vtimezoneLines(zone, span)
    ),
    ...vevents.flatMap((input) => veventLines(input, dtstamp)),
    "END:VCALENDAR",
  ];
  return `${lines.map(fold).join("\r\n")}\r\n`;
};
