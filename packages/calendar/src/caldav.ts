// A CalDAV calendar object resource (RFC 4791 §4.1) to and from the stored JSCalendar Events of
// one uid (ADR 0061): no METHOD, the series with its overrides as RECURRENCE-ID VEVENTs, VALARMs
// from `alerts`, and the `iCalendar` passthrough written back (draft-ietf-calext-jscalendar-icalendar
// §5.1). The writer reads its own lines back and writes every difference as JSPROP (`jsprop.ts`),
// so reading what it wrote gives the stored events again. Same JSON and tzdata, same bytes.
import {
  formatUtc,
  parseDuration,
  parseLocal,
  parseUtc,
  DAY_MS,
} from "./datetime";
import type { Duration } from "./datetime";
import {
  LIMITS,
  occurrenceEvent,
  occurrencesAmong,
  recurs,
  timesOf,
} from "./expand";
import { first, parseICalendar } from "./ical";
import type { ICalComponent } from "./ical";
import { ALARM_TEXT, mapCalendars, storedProblem } from "./ical-map";
import { NotParsableError } from "./ical-reading";
import type { CalendarDataProblem, ReadOptions } from "./ical-reading";
import {
  addressParam,
  attendeeLine,
  CLASSES,
  compact,
  escapeText,
  fold,
  isDate,
  nameParam,
  paramValue,
  PRODID,
  ruleLine,
  timeProperty,
  uriValue,
  zoneSpans,
} from "./ical-write";
import type { TimeForm, VEventInput } from "./ical-write";
import { componentLines, paramParts, propertyLine } from "./jcal";
import type { JSCalendarEvent } from "./jscalendar";
import { isObject } from "./json-checks";
import { residueLines } from "./jsprop";
import { Meter } from "./rrule";
import { isTimeZoneId, toLocal } from "./tz";
import { vtimezoneLines } from "./vtimezone";

/** A PUT's body is read as a client sent it: everything kept, an inline attachment refused. */
const CALDAV: ReadOptions = {
  jsprops: true,
  passthrough: true,
  refuseBinary: true,
};
/** The writer's read-back of its own lines, before any JSPROP. */
const READ_BACK: ReadOptions = { ...CALDAV, jsprops: false };

/** The DTSTAMP of an event that has neither `updated` nor `created`. */
const EPOCH_STAMP = "19700101T000000Z";

type Json = Record<string, unknown>;

const str = (value: unknown): value is string => typeof value === "string";

/** A UTCDateTime as iCalendar's UTC DATE-TIME, or null when it is none. */
const utcValue = (value: unknown): string | null => {
  const ms = parseUtc(value);
  return ms === null ? null : compact(formatUtc(ms));
};

/** One content line, its parameters after its name. */
const line = (name: string, params: readonly string[], value: string): string =>
  `${[name, ...params].join(";")}:${value}`;

/** `params` put after the name of a line a helper wrote. */
const withParams = (
  written: string,
  name: string,
  params: readonly string[]
): string =>
  params.length === 0
    ? written
    : `${name};${params.join(";")}${written.slice(name.length)}`;

/**
 * The parameters kept for a path in the object's `iCalendar.convertedProperties`, those the
 * writer sets itself (`skip`, lowercase) left out.
 */
const convertedOf =
  (owner: Json) =>
  (path: string, skip: readonly string[] = []): string[] => {
    const iCalendar = isObject(owner.iCalendar) ? owner.iCalendar : {};
    const converted = isObject(iCalendar.convertedProperties)
      ? iCalendar.convertedProperties
      : {};
    const entry = Object.hasOwn(converted, path) ? converted[path] : undefined;
    return isObject(entry)
      ? paramParts(entry.parameters, new Set(["value", ...skip]))
      : [];
  };

type Converted = ReturnType<typeof convertedOf>;

/** The jCal properties and components kept in an object's `iCalendar`. */
const passthroughOf = (
  owner: Json
): { properties: unknown[]; components: unknown[] } => {
  const iCalendar = isObject(owner.iCalendar) ? owner.iCalendar : {};
  return {
    components: Array.isArray(iCalendar.components) ? iCalendar.components : [],
    properties: Array.isArray(iCalendar.properties) ? iCalendar.properties : [],
  };
};

/** A jCal property's lowercase name. */
const jcalName = (property: unknown): string =>
  Array.isArray(property) && str(property[0]) ? property[0].toLowerCase() : "";

/** A date's end: DURATION:P0D for none, as a date without an end lasts a day (RFC 5545 §3.6.1). */
const dateEnd = (start: number, days: number, form: TimeForm): string =>
  days === 0
    ? "DURATION:P0D"
    : timeProperty("DTEND", start + days * DAY_MS, form);

/**
 * A timed event's end: DURATION for a series lasting days, which keeps them nominal across a DST
 * change (the draft's remark on `duration`, §3.2); nothing for no length; else DTEND, in
 * `endTimeZone` when it has one.
 */
const timedEnd = (
  event: Json,
  start: number,
  duration: Duration,
  form: TimeForm
): string[] => {
  const endZone = str(event.endTimeZone) ? event.endTimeZone : form.zone;
  const sameZone = endZone === form.zone;
  if (sameZone && duration.days > 0 && recurs(event)) {
    return [`DURATION:${String(event.duration)}`];
  }
  if (sameZone && duration.days === 0 && duration.seconds === 0) {
    return [];
  }
  const { endUtc } = timesOf(start, duration, form.zone);
  return [
    timeProperty("DTEND", toLocal(endUtc, endZone), {
      date: false,
      zone: endZone,
    }),
  ];
};

/** DTSTART and the event's end. */
const timeLines = (
  event: Json,
  form: TimeForm,
  converted: Converted
): string[] => {
  const start = parseLocal(event.start) ?? 0;
  const dtstart = withParams(
    timeProperty("DTSTART", start, form),
    "DTSTART",
    converted("start", ["tzid"])
  );
  const duration = parseDuration(event.duration ?? "PT0S");
  if (duration === null) {
    return [dtstart];
  }
  return form.date
    ? [dtstart, dateEnd(start, duration.days, form)]
    : [dtstart, ...timedEnd(event, start, duration, form)];
};

const GEO_URI = /^geo:(?<a>[+-]?\d+(?:\.\d+)?),(?<b>[+-]?\d+(?:\.\d+)?)$/u;

type Entry = [string, Json];

/** A location's coordinates as a GEO can hold them, or undefined. */
const geoOf = (location: Json) =>
  str(location.coordinates)
    ? GEO_URI.exec(location.coordinates)?.groups
    : undefined;

/** The location LOCATION names: the main one when it has a name, else the first named. */
const placeOf = (
  event: Json,
  locations: readonly Entry[]
): Entry | undefined => {
  const named = locations.filter(([, location]) => str(location.name));
  return named.find(([key]) => key === event.mainLocationId) ?? named[0];
};

/** A JSID unless the key is the one the reader gives the line without it. */
const jsidUnless = (key: string, own: string): string[] =>
  key === own ? [] : [`JSID=${key}`];

/** The location GEO is written for: the named one when it has coordinates, else the first that has. */
const geoPlaceOf = (
  place: Entry | undefined,
  locations: readonly Entry[]
): Entry | undefined =>
  place && geoOf(place[1])
    ? place
    : locations.find(([, location]) => geoOf(location) !== undefined);

/**
 * LOCATION for the main or first named location, and GEO for coordinates a GEO can hold. The
 * reader keys a lone LOCATION `l1`, and a GEO without a JSID joins the LOCATION's location (or is
 * `l1` alone), so a JSID goes only on another key.
 */
const locationLines = (event: Json, converted: Converted): string[] => {
  const locations = Object.entries(
    isObject(event.locations) ? event.locations : {}
  ).filter((entry): entry is Entry => isObject(entry[1]));
  const place = placeOf(event, locations);
  const geoPlace = geoPlaceOf(place, locations);
  const geo = geoPlace && geoOf(geoPlace[1]);
  const lines: string[] = [];
  if (place) {
    const [key, location] = place;
    const params = [
      ...jsidUnless(key, "l1"),
      ...converted(`locations/${key}`, ["jsid"]),
    ];
    lines.push(line("LOCATION", params, escapeText(String(location.name))));
  }
  if (geoPlace && geo) {
    const [key] = geoPlace;
    const params = [
      ...jsidUnless(key, place?.[0] ?? "l1"),
      ...converted(`locations/${key}/coordinates`, ["jsid"]),
    ];
    lines.push(line("GEO", params, `${geo.a};${geo.b}`));
  }
  return lines;
};

/** URL for the first `describedby` link, ATTACH for every other; JSIDs unless the reader's own. */
const linkLines = (event: Json, converted: Converted): string[] => {
  const links = Object.entries(isObject(event.links) ? event.links : {}).filter(
    (entry): entry is [string, Json & { href: string }] =>
      isObject(entry[1]) && str(entry[1].href)
  );
  const url = links.find(([, link]) => link.rel === "describedby");
  const attachments = links.filter((entry) => entry !== url);
  const natural =
    (url === undefined || url[0] === "u1") &&
    attachments.every(([key], i) => key === `k${i + 1}`);
  const jsid = (key: string) => (natural ? [] : [`JSID=${key}`]);
  return [
    ...(url
      ? [
          line(
            "URL",
            [...jsid(url[0]), ...converted(`links/${url[0]}`, ["jsid"])],
            uriValue(url[1].href)
          ),
        ]
      : []),
    ...attachments.map(([key, link]) =>
      line(
        "ATTACH",
        [
          ...jsid(key),
          ...(str(link.contentType)
            ? [`FMTTYPE=${paramValue(link.contentType)}`]
            : []),
          ...(str(link.title) ? [`FILENAME=${paramValue(link.title)}`] : []),
          ...(Number.isSafeInteger(link.size)
            ? [`SIZE=${String(link.size)}`]
            : []),
          ...converted(`links/${key}`, ["jsid", "fmttype", "filename", "size"]),
        ],
        uriValue(link.href)
      )
    ),
  ];
};

const FREE_BUSY: Record<string, string> = {
  busy: "OPAQUE",
  free: "TRANSPARENT",
};

/** A text value escaped, or null when the event has none. */
const textOf = (value: unknown, write: (v: string) => string = escapeText) =>
  str(value) ? write(value) : null;

/** The descriptive and status properties, each when the event has it. */
const describedLines = (event: Json, converted: Converted): string[] => {
  const keywords = Object.keys(isObject(event.keywords) ? event.keywords : {});
  const fields: [string, string, string | null][] = [
    ["SUMMARY", "title", textOf(event.title)],
    ["DESCRIPTION", "description", textOf(event.description)],
    ["COLOR", "color", textOf(event.color)],
    [
      "STATUS",
      "status",
      textOf(event.status, (v) => escapeText(v.toUpperCase())),
    ],
    ["CLASS", "privacy", CLASSES[String(event.privacy)] ?? null],
    [
      "TRANSP",
      "freeBusyStatus",
      FREE_BUSY[String(event.freeBusyStatus)] ?? null,
    ],
    [
      "PRIORITY",
      "priority",
      Number.isInteger(event.priority) ? String(event.priority) : null,
    ],
    ["CREATED", "created", utcValue(event.created)],
    ["LAST-MODIFIED", "updated", utcValue(event.updated)],
  ];
  return [
    ...fields.flatMap(([name, path, value]) =>
      value === null ? [] : [line(name, converted(path), value)]
    ),
    ...locationLines(event, converted),
    ...linkLines(event, converted),
    ...(keywords.length > 0
      ? [`CATEGORIES:${keywords.map(escapeText).join(",")}`]
      : []),
  ];
};

/** The ATTENDEE parameters the reader maps, which a kept parameter never repeats. */
const ATTENDEE_SKIP = [
  "cn",
  "partstat",
  "rsvp",
  "cutype",
  "delegated-to",
  "delegated-from",
  "member",
  "role",
  "jsid",
  "schedule-agent",
  "schedule-status",
];
const ORGANIZER_SKIP = ["cn", "jsid", "schedule-agent", "schedule-status"];

/**
 * A participant's RFC 6638 parameters (§7.1, §7.3), written only over CalDAV: iTIP messages carry
 * neither.
 */
const scheduleParams = (participant: Json | undefined): string[] => {
  const agent = participant?.scheduleAgent;
  const status = participant?.scheduleStatus;
  const statuses = Array.isArray(status)
    ? status.filter((code): code is string => str(code) && code !== "")
    : [];
  return [
    ...(str(agent) && agent !== "server"
      ? [`SCHEDULE-AGENT=${paramValue(agent.toUpperCase())}`]
      : []),
    ...(statuses.length > 0
      ? [`SCHEDULE-STATUS=${statuses.map(paramValue).join(",")}`]
      : []),
  ];
};

/**
 * ORGANIZER and the ATTENDEEs, only when the event has participants (the reader makes one of an
 * ORGANIZER). JSIDs unless the participants are the reader's own `p1`, `p2` and so on in order.
 */
const peopleLines = (event: Json, converted: Converted): string[] => {
  const participants = Object.entries(
    isObject(event.participants) ? event.participants : {}
  ).filter(
    (entry): entry is [string, Json] =>
      isObject(entry[1]) && str(entry[1].calendarAddress)
  );
  if (participants.length === 0) {
    return [];
  }
  const organizer = str(event.organizerCalendarAddress)
    ? event.organizerCalendarAddress
    : null;
  const isOrganizer = (p: Json) =>
    organizer !== null &&
    String(p.calendarAddress).toLowerCase() === organizer.toLowerCase();
  const named = participants.find(([, p]) => isOrganizer(p));
  const ownerOnly = (p: Json) => {
    const roles = isObject(p.roles) ? Object.keys(p.roles) : [];
    return roles.length === 1 && roles[0] === "owner";
  };
  const attendees = participants.filter(
    ([, p]) => !(ownerOnly(p) && isOrganizer(p))
  );
  const order = [
    ...(organizer === null ? [] : [named?.[0] ?? null]),
    ...attendees.map(([key]) => key),
  ].filter((key, i, all) => key === null || all.indexOf(key) === i);
  const natural = order.every((key, i) => key === `p${i + 1}`);
  const jsid = (key: string) => (natural ? [] : [`JSID=${key}`]);
  return [
    ...(organizer === null
      ? []
      : [
          line(
            "ORGANIZER",
            [
              ...(named
                ? [
                    ...nameParam(named[1]),
                    ...scheduleParams(named[1]),
                    ...jsid(named[0]),
                  ]
                : []),
              ...converted("organizerCalendarAddress", ORGANIZER_SKIP),
            ],
            uriValue(organizer)
          ),
        ]),
    ...attendees.map(([key, p]) =>
      attendeeLine(p, [
        ...addressParam("MEMBER", p.memberOf),
        ...scheduleParams(p),
        ...jsid(key),
        ...converted(`participants/${key}`, ATTENDEE_SKIP),
      ])
    ),
  ];
};

/** RELATED-TO for each relation, one per relation type, the id written as `idOf` says. */
const relatedLines = (
  relatedTo: unknown,
  idOf: (key: string) => string
): string[] =>
  Object.entries(isObject(relatedTo) ? relatedTo : {}).flatMap(
    ([key, relation]) => {
      const types =
        isObject(relation) && isObject(relation.relation)
          ? Object.keys(relation.relation).filter((type) => type !== "")
          : [];
      const value = escapeText(idOf(key));
      return types.length === 0
        ? [`RELATED-TO:${value}`]
        : types.map(
            (type) =>
              `RELATED-TO;RELTYPE=${paramValue(type.toUpperCase())}:${value}`
          );
    }
  );

/** An offset trigger's `relativeTo` as RELATED, written only when the alert names it. */
const RELATED: Record<string, string> = {
  end: "RELATED=END",
  start: "RELATED=START",
};

/** An offset trigger's TRIGGER, or null when its offset is none. */
const offsetTrigger = (
  trigger: Json,
  kept: readonly string[]
): string | null => {
  if (!str(trigger.offset) || parseDuration(trigger.offset, true) === null) {
    return null;
  }
  const related = RELATED[String(trigger.relativeTo)];
  return line(
    "TRIGGER",
    [...(related === undefined ? [] : [related]), ...kept],
    trigger.offset
  );
};

/** The TRIGGER of an alert, or null when its trigger is none iCalendar holds. */
const triggerLine = (alert: Json, converted: Converted): string | null => {
  const trigger = isObject(alert.trigger) ? alert.trigger : {};
  const kept = converted("trigger", ["related"]);
  const type = trigger["@type"] ?? "OffsetTrigger";
  if (type === "OffsetTrigger") {
    return offsetTrigger(trigger, kept);
  }
  const when = type === "AbsoluteTrigger" ? utcValue(trigger.when) : null;
  return when === null
    ? null
    : line("TRIGGER", ["VALUE=DATE-TIME", ...kept], when);
};

const ACTIONS: Record<string, string> = { display: "DISPLAY", email: "EMAIL" };

/** The UID an alert's VALARM carries: the one kept in its passthrough, else its id. */
const alarmUid = (alerts: Json, key: string): string => {
  const alert = Object.hasOwn(alerts, key) ? alerts[key] : undefined;
  const kept = isObject(alert)
    ? passthroughOf(alert).properties.find((p) => jcalName(p) === "uid")
    : undefined;
  return Array.isArray(kept) && str(kept[3]) ? kept[3] : key;
};

/** The ACTION an alert's VALARM carries: its own, a kept one, else DISPLAY. */
const alarmAction = (alert: Json, properties: readonly unknown[]): string => {
  const kept = properties.find((p) => jcalName(p) === "action");
  const keptValue = Array.isArray(kept) && str(kept[3]) ? kept[3] : "DISPLAY";
  return ACTIONS[String(alert.action)] ?? keptValue.toUpperCase();
};

/** The DESCRIPTION, and for EMAIL the SUMMARY, an action needs (RFC 5545 §3.6.6) and none kept. */
const alarmTexts = (
  action: string,
  has: (name: string) => boolean
): string[] => [
  ...((action === "DISPLAY" || action === "EMAIL") && !has("description")
    ? [`DESCRIPTION:${ALARM_TEXT}`]
    : []),
  ...(action === "EMAIL" && !has("summary") ? [`SUMMARY:${ALARM_TEXT}`] : []),
];

/**
 * One alert as a VALARM (RFC 5545 §3.6.6, RFC 9074): UID (or JSID beside a kept UID), ACTION,
 * TRIGGER, ACKNOWLEDGED, RELATED-TO naming alarms by UID, the text its action needs, and what it
 * keeps from iCalendar. An alert whose trigger has no iCalendar form is left to JSPROP.
 */
const alarmLines = (key: string, alert: unknown, alerts: Json): string[] => {
  const converted = convertedOf(isObject(alert) ? alert : {});
  const trigger = isObject(alert) ? triggerLine(alert, converted) : null;
  if (!isObject(alert) || trigger === null) {
    return [];
  }
  const { properties, components } = passthroughOf(alert);
  const has = (name: string) => properties.some((p) => jcalName(p) === name);
  const action = alarmAction(alert, properties);
  // An action of the alert's own replaces a kept one.
  const own = ACTIONS[String(alert.action)] !== undefined;
  const acknowledged = utcValue(alert.acknowledged);
  return [
    "BEGIN:VALARM",
    has("uid") ? `JSID:${key}` : `UID:${key}`,
    ...(own || !has("action")
      ? [line("ACTION", converted("action"), action)]
      : []),
    trigger,
    ...(acknowledged === null
      ? []
      : [line("ACKNOWLEDGED", converted("acknowledged"), acknowledged)]),
    ...relatedLines(alert.relatedTo, (id) => alarmUid(alerts, id)),
    ...alarmTexts(action, has),
    ...properties
      .filter((p) => !(own && jcalName(p) === "action"))
      .flatMap((p) => propertyLine(p) ?? []),
    ...components.flatMap(componentLines),
    "END:VALARM",
  ];
};

/** How an event's times are written, and its RECURRENCE-ID's: dates, UTC, a TZID, or floating. */
const formsOf = (event: Json): { form: TimeForm; instance: TimeForm } => {
  const form: TimeForm = {
    date: isDate(event, parseLocal(event.start) ?? 0),
    zone: str(event.timeZone) ? event.timeZone : null,
  };
  const zone = str(event.recurrenceIdTimeZone)
    ? event.recurrenceIdTimeZone
    : form.zone;
  return { form, instance: { date: form.date, zone } };
};

/** RDATE or EXDATE lines of override keys, in the event's form. */
const dateLines = (
  name: string,
  values: readonly string[],
  form: TimeForm
): string[] =>
  values.flatMap((value) => {
    const local = parseLocal(value);
    return local === null ? [] : [timeProperty(name, local, form)];
  });

/** One VEVENT: the event's own lines, its VALARMs and what it keeps from iCalendar. */
const veventLines = (
  event: Json,
  exdates: readonly string[],
  rdates: readonly string[]
): string[] => {
  const converted = convertedOf(event);
  const { form, instance } = formsOf(event);
  const recurrenceId = parseLocal(event.recurrenceId);
  const alerts = isObject(event.alerts) ? event.alerts : {};
  const { properties, components } = passthroughOf(event);
  const stamp =
    utcValue(event.updated) ?? utcValue(event.created) ?? EPOCH_STAMP;
  return [
    "BEGIN:VEVENT",
    line("UID", converted("uid"), escapeText(String(event.uid))),
    `DTSTAMP:${stamp}`,
    ...(Number.isSafeInteger(event.sequence)
      ? [line("SEQUENCE", converted("sequence"), String(event.sequence))]
      : []),
    ...(recurrenceId === null
      ? []
      : [timeProperty("RECURRENCE-ID", recurrenceId, instance)]),
    ...timeLines(event, form, converted),
    ...(isObject(event.recurrenceRule)
      ? [ruleLine(event.recurrenceRule, form)]
      : []),
    ...dateLines("RDATE", rdates, form),
    ...dateLines("EXDATE", exdates, form),
    ...describedLines(event, converted),
    ...peopleLines(event, converted),
    ...relatedLines(event.relatedTo, (key) => key),
    ...properties.flatMap((p) => propertyLine(p) ?? []),
    ...Object.entries(alerts).flatMap(([key, alert]) =>
      alarmLines(key, alert, alerts)
    ),
    ...components.flatMap(componentLines),
    "END:VEVENT",
  ];
};

/** One stored event's VEVENTs: a series with its overrides as instances, or one instance. */
const veventInputs = (event: Json): VEventInput[] => {
  if (event.recurrenceId !== undefined) {
    return [{ event }];
  }
  const overrides = isObject(event.recurrenceOverrides)
    ? event.recurrenceOverrides
    : {};
  const { recurrenceOverrides: _, ...series } = event;
  const keys = Object.keys(overrides).filter((key) => parseLocal(key) !== null);
  const generated = occurrencesAmong(
    series,
    keys,
    new Meter(LIMITS.candidatesPerEvent)
  );
  const excluded = (key: string) => {
    const patch = overrides[key];
    return isObject(patch) && patch.excluded === true;
  };
  const instances = keys.flatMap((key) => {
    const patch = overrides[key];
    const instance =
      !excluded(key) && isObject(patch) && Object.keys(patch).length > 0
        ? occurrenceEvent(event, key)
        : null;
    return instance === null ? [] : [{ event: instance }];
  });
  return [
    {
      event: series,
      exdates: keys.filter(excluded),
      rdates: keys.filter((key) => !(excluded(key) || generated.has(key))),
    },
    ...instances,
  ];
};

/** What lines read back as: the first event a VCALENDAR of them maps to, before any JSPROP. */
const readBack = (lines: readonly string[]): Json => {
  const parsed = parseICalendar(
    ["BEGIN:VCALENDAR", ...lines, "END:VCALENDAR"].join("\r\n")
  );
  try {
    return mapCalendars(parsed ?? [], READ_BACK)[0] ?? {};
  } catch (error) {
    if (error instanceof NotParsableError) {
      return {};
    }
    throw error;
  }
};

/** The VEVENT lines of one stored event's inputs, before any JSPROP. */
const linesOf = (inputs: readonly VEventInput[]): string[] =>
  inputs.flatMap((input) =>
    veventLines(input.event, input.exdates ?? [], input.rdates ?? [])
  );

/**
 * What a client is shown of a stored event as iCalendar lines, its JSPROP left out: what a PUT's
 * merge counts as seen, so a client that drops the JSPROP lines loses nothing they carried.
 */
export const linesEventOf = (event: JSCalendarEvent): Json =>
  readBack(linesOf(veventInputs(event)));

/**
 * The calendar object resource of the stored events of one uid (a series, or the instances of
 * one without it), every line folded at 75 octets and ended with CRLF, with a VTIMEZONE for each
 * TZID. Each event's differences from what its lines read back as go in its first VEVENT as JSPROP.
 */
export const writeCalendarObject = (
  events: readonly JSCalendarEvent[]
): string => {
  const inputs: VEventInput[] = [];
  const vevents: string[] = [];
  for (const event of events) {
    const own = veventInputs(event);
    inputs.push(...own);
    const lines = linesOf(own);
    const jsprops = residueLines(event, readBack(lines));
    // Properties come before the first VEVENT's subcomponents (RFC 5545 §3.6.1).
    const end = lines.indexOf("END:VEVENT");
    const sub = lines.findIndex(
      (l, i) => i > 0 && i < end && l.startsWith("BEGIN:")
    );
    const at = sub === -1 ? end : sub;
    vevents.push(...lines.slice(0, at), ...jsprops, ...lines.slice(at));
  }
  const lines = [
    "BEGIN:VCALENDAR",
    "VERSION:2.0",
    `PRODID:${PRODID}`,
    ...[...zoneSpans(inputs)].flatMap(([zone, span]) =>
      vtimezoneLines(zone, span)
    ),
    ...vevents,
    "END:VCALENDAR",
  ];
  return `${lines.map(fold).join("\r\n")}\r\n`;
};

/** Why a calendar object resource is refused, which a PUT maps to a CalDAV precondition. */
export interface CalendarDataError {
  problem: CalendarDataProblem;
  description: string;
}

/**
 * A SCHEDULE-FORCE-SEND (RFC 6638 §7.2) a client sent: its value, uppercased, on the ORGANIZER or
 * on an ATTENDEE, by its lowercased calendar address.
 */
export interface ForceSend {
  address: string;
  organizer: boolean;
  value: string;
}

export type CalendarObjectRead =
  | { events: JSCalendarEvent[]; forceSend: ForceSend[] }
  | { error: CalendarDataError };

const refused = (
  problem: CalendarDataProblem,
  description: string
): CalendarObjectRead => ({
  error: { description, problem },
});

/** The VEVENTs of one VCALENDAR, or why it is no calendar object resource (RFC 4791 §4.1). */
const resourceProblem = (
  calendar: ICalComponent
): CalendarObjectRead | null => {
  if (first(calendar, "METHOD")) {
    return refused("method", "a calendar object resource has no METHOD");
  }
  const other = calendar.components.find(
    (c) => c.name !== "VEVENT" && c.name !== "VTIMEZONE"
  );
  if (other) {
    return refused("component", `${other.name} is not supported; only VEVENT`);
  }
  const vevents = calendar.components.filter((c) => c.name === "VEVENT");
  if (vevents.length === 0) {
    return refused("component", "a calendar object resource holds a VEVENT");
  }
  const uids = new Set(vevents.map((vevent) => first(vevent, "UID")?.value));
  return uids.size === 1 && !uids.has(undefined)
    ? null
    : refused("uid", "every VEVENT of a resource has one UID");
};

/** Takes every SCHEDULE-FORCE-SEND off the VEVENTs' ORGANIZER and ATTENDEE lines: it is never stored. */
const takeForceSend = (calendar: ICalComponent): ForceSend[] =>
  calendar.components
    .filter((c) => c.name === "VEVENT")
    .flatMap((vevent) => vevent.properties)
    .flatMap((property) => {
      const [value] = property.params["SCHEDULE-FORCE-SEND"] ?? [];
      if (value === undefined) {
        return [];
      }
      Reflect.deleteProperty(property.params, "SCHEDULE-FORCE-SEND");
      return property.name === "ORGANIZER" || property.name === "ATTENDEE"
        ? [
            {
              address: property.value.toLowerCase(),
              organizer: property.name === "ORGANIZER",
              value: value.toUpperCase(),
            },
          ]
        : [];
    });

/**
 * The stored events of one calendar object resource: a series with its instances folded in as
 * overrides, or instances without their series, each a valid Event; or why it is refused. A custom
 * VTIMEZONE that is not one fixed offset is `timeZone` (ADR 0027), an inline BINARY ATTACH
 * `attachment` (ADR 0061).
 */
export const readCalendarObject = (text: string): CalendarObjectRead => {
  const parsed = parseICalendar(text);
  const [calendar, ...more] = parsed ?? [];
  if (!calendar || more.length > 0 || calendar.name !== "VCALENDAR") {
    return refused("syntax", "not one iCalendar object");
  }
  const problem = resourceProblem(calendar);
  if (problem !== null) {
    return problem;
  }
  const forceSend = takeForceSend(calendar);
  try {
    const events = mapCalendars([calendar], CALDAV);
    for (const event of events) {
      const description = storedProblem(event);
      if (description !== null) {
        return refused("event", description);
      }
    }
    return { events, forceSend };
  } catch (error) {
    if (error instanceof NotParsableError) {
      return refused(error.problem, error.message);
    }
    throw error;
  }
};

/**
 * CALDAV:calendar-timezone's value (RFC 4791 §5.2.2): a VCALENDAR holding the zone's VTIMEZONE over
 * `year` and the years beside it, folded with CRLF.
 */
export const writeCalendarTimezone = (zone: string, year: number): string => {
  const lines = [
    "BEGIN:VCALENDAR",
    "VERSION:2.0",
    `PRODID:${PRODID}`,
    ...vtimezoneLines(zone, { first: year, last: year, open: false }),
    "END:VCALENDAR",
  ];
  return `${lines.map(fold).join("\r\n")}\r\n`;
};

/** The IANA zone a calendar-timezone's VTIMEZONE names by its TZID, or null for any other. */
export const readCalendarTimezone = (text: string): string | null => {
  const zone = parseICalendar(text)
    ?.flatMap((calendar) => calendar.components)
    .find((component) => component.name === "VTIMEZONE");
  const tzid = zone ? first(zone, "TZID")?.value : undefined;
  return tzid !== undefined && isTimeZoneId(tzid) ? tzid : null;
};
