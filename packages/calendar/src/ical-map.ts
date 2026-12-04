// iCalendar VEVENTs as JSCalendar 2.0 Events (draft-ietf-calext-jscalendar-icalendar): for
// CalendarEvent/parse (ADR 0027), received iTIP (ADR 0032) and CalDAV (ADR 0061). A series'
// RECURRENCE-ID instances become its overrides; an instance without its series stays an event of its
// own. A TZID is an IANA name, a Windows name, an IANA name at the end of a vendor prefix, or a
// VTIMEZONE of one fixed offset; any other makes the stream not parsable (ADR 0027). With
// `passthrough`, what does not map is kept in the event's and each alert's `iCalendar` property
// (§5.1): properties and components in jCal form, and the parameters of mapped properties in
// `convertedProperties`; with `jsprops`, JSPROP lines (§4.2.5, `jsprop.ts`) apply.
import { isColor } from "./color";
import {
  formatDuration,
  formatLocal,
  formatUtc,
  inRange,
  parseDuration,
} from "./datetime";
import { WINDOWS_ZONES } from "./generated/windows-zones";
import { first, parseICalendar, unescapeText } from "./ical";
import type { ICalComponent, ICalProperty } from "./ical";
import { NotParsableError, Reading } from "./ical-reading";
import type { ReadOptions } from "./ical-reading";
import { jcalComponent, splitUnescaped } from "./jcal";
import { checkEvent, RECEIVED_LIMITS } from "./jscalendar";
import type { JSCalendarEvent } from "./jscalendar";
import { ID, isObject } from "./json-checks";
import { applyJsprop, JspropError } from "./jsprop";
import { toLocal, toUtc, isTimeZoneId } from "./tz";

/** The most events one stream yields. */
const MAX_EVENTS = 1000;

/** CalendarEvent/parse: everything kept, an inline attachment dropped. */
const PARSE: ReadOptions = {
  jsprops: true,
  passthrough: true,
  refuseBinary: false,
};

const DATE = /^(?<y>\d{4})(?<mo>\d{2})(?<d>\d{2})$/u;
const DATE_TIME =
  /^(?<y>\d{4})(?<mo>\d{2})(?<d>\d{2})T(?<h>\d{2})(?<mi>\d{2})(?<s>\d{2})(?<z>Z?)$/u;

/** A date or date-time value: local milliseconds, whether it is a date, and whether it is UTC. */
interface Moment {
  local: number;
  date: boolean;
  utc: boolean;
}

const momentOf = (value: string): Moment => {
  const date = DATE.exec(value)?.groups;
  if (date) {
    return {
      date: true,
      local: Date.UTC(Number(date.y), Number(date.mo) - 1, Number(date.d)),
      utc: false,
    };
  }
  const g = DATE_TIME.exec(value)?.groups;
  if (!g) {
    throw new NotParsableError("syntax", `bad date-time ${value}`);
  }
  const local = Date.UTC(
    Number(g.y),
    Number(g.mo) - 1,
    Number(g.d),
    Number(g.h),
    Number(g.mi),
    Number(g.s)
  );
  if (!inRange(local)) {
    throw new NotParsableError("syntax", `date-time ${value} out of range`);
  }
  return { date: false, local, utc: g.z === "Z" };
};

/** A fixed-offset VTIMEZONE's zone: Etc/GMT with the sign inverted, as tzdata names them. */
const fixedZone = (component: ICalComponent | undefined): string | null => {
  const parts = component?.components ?? [];
  const offsets = new Set(
    parts.map((part) => first(part, "TZOFFSETTO")?.value)
  );
  const [offset] = [...offsets];
  const match =
    offsets.size === 1
      ? /^(?<sign>[+-])(?<h>\d{2})00$/u.exec(offset ?? "")?.groups
      : undefined;
  if (!match) {
    return null;
  }
  const hours = Number(match.h);
  if (hours === 0) {
    return "Etc/UTC";
  }
  return `Etc/GMT${match.sign === "+" ? "-" : "+"}${hours}`;
};

/** The IANA zone a TZID names, or null when Cubby cannot tell it. */
const resolveZone = (
  tzid: string,
  zones: ReadonlyMap<string, ICalComponent>
): string | null => {
  if (isTimeZoneId(tzid)) {
    return tzid;
  }
  const windows = WINDOWS_ZONES.get(tzid);
  if (windows !== undefined) {
    return windows;
  }
  const segments = tzid.split("/");
  for (let i = 1; i < segments.length; i += 1) {
    const suffix = segments.slice(i).join("/");
    if (suffix.includes("/") && isTimeZoneId(suffix)) {
      return suffix;
    }
  }
  return fixedZone(zones.get(tzid));
};

/** How one VCALENDAR's VTIMEZONEs resolve. */
type Zones = (tzid: string) => string;

/** A date or date-time property: its local time in the zone it names (null: floating or a date). */
const timeOf = (
  property: ICalProperty,
  zones: Zones
): Moment & { zone: string | null } => {
  const moment = momentOf(property.value);
  if (moment.date) {
    return { ...moment, zone: null };
  }
  if (moment.utc) {
    return { ...moment, zone: "Etc/UTC" };
  }
  const tzid = property.params.TZID?.[0];
  return { ...moment, zone: tzid === undefined ? null : zones(tzid) };
};

/** A time in `zone` (null: floating), expressed in `target`'s local time. */
const inZone = (
  time: { local: number; zone: string | null },
  target: string | null
): number =>
  time.zone === target || time.zone === null || target === null
    ? time.local
    : toLocal(toUtc(time.local, time.zone), target);

/**
 * The keys of one JSCalendar map: a JSID where it is a free Id (§2.1.4), else the first free
 * `<prefix><n>`.
 */
const keysFor = (
  wanted: readonly (string | undefined)[]
): ((prefix: string, asked?: string) => string) => {
  const claimed = new Set(
    wanted.filter((key): key is string => key !== undefined && ID.test(key))
  );
  const given = new Set<string>();
  return (prefix, asked) => {
    if (asked !== undefined && claimed.has(asked) && !given.has(asked)) {
      given.add(asked);
      return asked;
    }
    let n = 1;
    while (claimed.has(`${prefix}${n}`) || given.has(`${prefix}${n}`)) {
      n += 1;
    }
    given.add(`${prefix}${n}`);
    return `${prefix}${n}`;
  };
};

const jsid = (property: ICalProperty | undefined): string | undefined =>
  property?.params.JSID?.[0];

const WEEKDAYS = new Set(["MO", "TU", "WE", "TH", "FR", "SA", "SU"]);
const ints = (value: string) => value.split(",").map(Number);

/** A BYDAY entry as an NDay. */
const nDayOf = (entry: string): Record<string, unknown> => {
  const match = /^(?<n>[+-]?\d{1,2})?(?<day>[A-Z]{2})$/u.exec(
    entry.toUpperCase()
  )?.groups;
  if (!(match && WEEKDAYS.has(match.day ?? ""))) {
    throw new NotParsableError("syntax", `bad BYDAY ${entry}`);
  }
  const day = (match.day ?? "").toLowerCase();
  return match.n === undefined
    ? { day }
    : { day, nthOfPeriod: Number(match.n) };
};

const lower = (v: string) => v.toLowerCase();

/** Each RECUR part a RecurrenceRule member comes from, and how (`until` is the caller's). */
const RULE_PARTS: [string, string, (v: string) => unknown][] = [
  ["FREQ", "frequency", lower],
  ["INTERVAL", "interval", Number],
  ["COUNT", "count", Number],
  ["WKST", "firstDayOfWeek", lower],
  ["RSCALE", "rscale", lower],
  ["SKIP", "skip", lower],
  ["BYDAY", "byDay", (v) => v.split(",").map(nDayOf)],
  ["BYMONTHDAY", "byMonthDay", ints],
  ["BYYEARDAY", "byYearDay", ints],
  ["BYWEEKNO", "byWeekNo", ints],
  ["BYHOUR", "byHour", ints],
  ["BYMINUTE", "byMinute", ints],
  ["BYSECOND", "bySecond", ints],
  ["BYSETPOS", "bySetPosition", ints],
  ["BYMONTH", "byMonth", (v) => v.split(",")],
];

/** RFC 5545 §3.3.10 RECUR as a RecurrenceRule (jscalendarbis 3.3.3), `until` in the event's zone. */
const ruleOf = (
  value: string,
  zone: string | null
): Record<string, unknown> => {
  const parts = new Map(
    value.split(";").map((part) => {
      const [key = "", ...rest] = part.split("=");
      return [key.toUpperCase(), rest.join("=")];
    })
  );
  const rule: Record<string, unknown> = { "@type": "RecurrenceRule" };
  for (const [key, name, read] of RULE_PARTS) {
    const part = parts.get(key);
    if (part !== undefined) {
      rule[name] = read(part);
    }
  }
  const until = parts.get("UNTIL");
  if (until !== undefined) {
    const moment = momentOf(until);
    rule.until = formatLocal(
      moment.utc && zone !== null ? toLocal(moment.local, zone) : moment.local
    );
  }
  return rule;
};

// REQ-PARTICIPANT, the default, adds no role beyond "attendee" (RFC 8984 §4.4.6 has no "required").
const ROLES: Record<string, string> = {
  CHAIR: "chair",
  "NON-PARTICIPANT": "informational",
  "OPT-PARTICIPANT": "optional",
};
const KINDS: Record<string, string> = {
  GROUP: "group",
  INDIVIDUAL: "individual",
  RESOURCE: "resource",
  ROOM: "location",
};

const mailto = (address: string): string | undefined =>
  /^mailto:/iu.test(address) ? address.slice(7) : undefined;

const addresses = (values: string[] | undefined) =>
  values === undefined
    ? undefined
    : Object.fromEntries(values.map((v) => [v, true]));

/** Each ATTENDEE or ORGANIZER parameter a Participant property comes from, and how. */
const PARAMETERS: [string, string, (values: string[]) => unknown][] = [
  ["CN", "name", (v) => v[0]],
  ["PARTSTAT", "participationStatus", (v) => v[0]?.toLowerCase()],
  [
    "RSVP",
    "expectReply",
    (v) => (v[0]?.toUpperCase() === "TRUE" ? true : undefined),
  ],
  ["CUTYPE", "kind", (v) => KINDS[v[0]?.toUpperCase() ?? ""]],
  ["DELEGATED-TO", "delegatedTo", addresses],
  ["DELEGATED-FROM", "delegatedFrom", addresses],
  ["MEMBER", "memberOf", addresses],
  // RFC 6638 §7.1: SERVER, the default, is left out as RSVP=FALSE is.
  [
    "SCHEDULE-AGENT",
    "scheduleAgent",
    (v) => {
      const agent = v[0]?.toLowerCase();
      return agent === "server" ? undefined : agent;
    },
  ],
  // RFC 6638 §7.3; a PUT keeps the server's own instead (ADR 0063).
  ["SCHEDULE-STATUS", "scheduleStatus", (v) => [...v]],
];

/** The parameters an ATTENDEE maps; an ORGANIZER maps its CN and the scheduling ones. */
const ATTENDEE_PARAMS = [
  ...PARAMETERS.map(([parameter]) => parameter),
  "ROLE",
  "JSID",
];
const ORGANIZER_PARAMS = ["CN", "SCHEDULE-AGENT", "SCHEDULE-STATUS", "JSID"];

/** The roles of an ORGANIZER (owner) or an ATTENDEE, who attends unless only copied for information. */
const rolesOf = (
  property: ICalProperty,
  owner: boolean
): Record<string, true> => {
  const role = ROLES[property.params.ROLE?.[0]?.toUpperCase() ?? ""];
  return {
    ...(owner ? { owner: true } : {}),
    ...(!owner && role !== "informational" ? { attendee: true } : {}),
    ...(role === undefined ? {} : { [role]: true }),
  };
};

/** An ATTENDEE or ORGANIZER as a Participant. */
const participantOf = (
  property: ICalProperty,
  owner: boolean
): Record<string, unknown> => {
  const out: Record<string, unknown> = {
    "@type": "Participant",
    calendarAddress: property.value,
  };
  const email = mailto(property.value);
  if (email !== undefined) {
    out.email = email;
  }
  // An ORGANIZER line names who organizes: its CN, and how RFC 6638 schedules them.
  for (const [parameter, name, read] of owner
    ? PARAMETERS.filter(([p]) => ORGANIZER_PARAMS.includes(p))
    : PARAMETERS) {
    const values = property.params[parameter];
    const value = values === undefined ? undefined : read(values);
    if (value !== undefined) {
      out[name] = value;
    }
  }
  const roles = rolesOf(property, owner);
  return Object.keys(roles).length > 0 ? { ...out, roles } : out;
};

/**
 * ORGANIZER and ATTENDEEs as `participants`, the organizer an owner, merged when it attends; each
 * keyed by its JSID, else `p<n>`. The ORGANIZER's other parameters are kept for
 * `organizerCalendarAddress`, an ATTENDEE's for its participant.
 */
const participantsOf = (reading: Reading): Record<string, unknown> => {
  const organizer = reading.peek("ORGANIZER");
  const attendees = reading.peekAll("ATTENDEE");
  const nextKey = keysFor([jsid(organizer), ...attendees.map(jsid)]);
  const out: Record<string, Record<string, unknown>> = {};
  const byAddress = new Map<string, string>();
  const add = (property: ICalProperty, owner: boolean): string => {
    const address = property.value.toLowerCase();
    const existing = byAddress.get(address);
    const participant = participantOf(property, owner);
    if (existing !== undefined) {
      const known = out[existing] ?? {};
      out[existing] = {
        ...participant,
        ...known,
        roles: {
          ...(isObject(known.roles) ? known.roles : {}),
          ...(isObject(participant.roles) ? participant.roles : {}),
        },
      };
      return existing;
    }
    const id = nextKey("p", jsid(property));
    byAddress.set(address, id);
    out[id] = participant;
    return id;
  };
  if (organizer) {
    add(organizer, true);
    reading.take(organizer, "organizerCalendarAddress", ORGANIZER_PARAMS);
  }
  for (const attendee of attendees) {
    const id = add(attendee, false);
    reading.take(attendee, `participants/${id}`, ATTENDEE_PARAMS);
  }
  return out;
};

/** A Relation of RELATED-TO lines' RELTYPEs, merged with one already read. */
const relationOf = (
  properties: readonly ICalProperty[],
  known: unknown
): Record<string, unknown> => {
  const relation = {
    ...(isObject(known) && isObject(known.relation) ? known.relation : {}),
  };
  for (const property of properties) {
    for (const type of property.params.RELTYPE ?? []) {
      relation[type.toLowerCase()] = true;
    }
  }
  return Object.keys(relation).length > 0
    ? { "@type": "Relation", relation }
    : { "@type": "Relation" };
};

/** RELATED-TO lines as `relatedTo`, each value mapped by `idOf` (an alert's UID to its id). */
const relatedOf = (
  reading: Reading,
  idOf: (value: string) => string = (value) => value
): Record<string, unknown> | undefined => {
  const out = new Map<string, Record<string, unknown>>();
  for (const property of reading.peekAll("RELATED-TO")) {
    reading.take(property, undefined, ["RELTYPE"]);
    const id = idOf(unescapeText(property.value));
    out.set(id, relationOf([property], out.get(id)));
  }
  return out.size === 0 ? undefined : Object.fromEntries(out);
};

/** Applies JSPROP lines in order, a malformed one refusing the stream. */
const applyAll = (
  target: Record<string, unknown>,
  jsprops: readonly ICalProperty[]
): void => {
  try {
    for (const property of jsprops) {
      applyJsprop(target, property);
    }
  } catch (error) {
    if (error instanceof JspropError) {
      throw new NotParsableError("syntax", error.message);
    }
    throw error;
  }
};

/** The trigger of a VALARM, or null when it has none Cubby reads. */
const triggerOf = (reading: Reading): Record<string, unknown> | null => {
  const trigger = reading.peek("TRIGGER");
  if (!trigger) {
    return null;
  }
  if (trigger.params.VALUE?.[0]?.toUpperCase() === "DATE-TIME") {
    reading.take(trigger, "trigger");
    return {
      "@type": "AbsoluteTrigger",
      when: formatUtc(momentOf(trigger.value).local),
    };
  }
  if (!parseDuration(trigger.value, true)) {
    return null;
  }
  reading.take(trigger, "trigger", ["RELATED"]);
  const related = trigger.params.RELATED?.[0]?.toUpperCase();
  return {
    "@type": "OffsetTrigger",
    offset: trigger.value,
    ...(related === "END" ? { relativeTo: "end" } : {}),
    ...(related === "START" ? { relativeTo: "start" } : {}),
  };
};

const utcOf = (value: string) => formatUtc(momentOf(value).local);

const ACTIONS: Record<string, string> = { DISPLAY: "display", EMAIL: "email" };

/** The DESCRIPTION, and for EMAIL the SUMMARY, the CalDAV writer gives an alarm that has none. */
export const ALARM_TEXT = "Reminder";

/** One VALARM read: its UID, the id it asks for, and the Alert without its relations. */
interface Alarm {
  reading: Reading;
  uid: string | undefined;
  wanted: string | undefined;
  alert: Record<string, unknown>;
}

/**
 * ACTION when DISPLAY or EMAIL, taken with the DESCRIPTION (and for EMAIL the SUMMARY) of
 * `ALARM_TEXT` the CalDAV writer adds for it; any other ACTION is left for the passthrough.
 */
const actionOf = (reading: Reading): string | undefined => {
  const line = reading.peek("ACTION");
  const action = ACTIONS[line?.value.toUpperCase() ?? ""];
  if (!line || action === undefined) {
    return undefined;
  }
  reading.take(line, "action");
  const texts =
    action === "email" ? ["DESCRIPTION", "SUMMARY"] : ["DESCRIPTION"];
  for (const text of texts.map((name) => reading.peek(name))) {
    if (text?.value === ALARM_TEXT && Object.keys(text.params).length === 0) {
      reading.take(text);
    }
  }
  return action;
};

/**
 * A VALARM as an Alert (§2.2.2): TRIGGER, ACTION when DISPLAY or EMAIL, ACKNOWLEDGED; any other
 * ACTION, and what else it holds, kept. Null when it has no trigger Cubby reads, or when its
 * ACTION is NONE (RFC 9074 §7): that alarm never fires, so it stays as it came instead of
 * becoming an Alert, whose action defaults to display.
 */
const alarmOf = (alarm: ICalComponent, options: ReadOptions): Alarm | null => {
  const reading = new Reading(alarm, options);
  if (reading.peek("ACTION")?.value.toUpperCase() === "NONE") {
    return null;
  }
  const trigger = triggerOf(reading);
  if (trigger === null) {
    return null;
  }
  const action = actionOf(reading);
  const acknowledged = reading.takeFirst("ACKNOWLEDGED", "acknowledged");
  const uid = reading.peek("UID");
  return {
    alert: {
      "@type": "Alert",
      trigger,
      ...(action === undefined ? {} : { action }),
      ...(acknowledged && { acknowledged: utcOf(acknowledged.value) }),
    },
    reading,
    uid: uid && unescapeText(uid.value),
    wanted: reading.takeFirst("JSID")?.value ?? uid?.value,
  };
};

/** The VALARMs Cubby reads, and the subcomponents it keeps as they came. */
const alarmsOf = (
  component: ICalComponent,
  options: ReadOptions
): { alarms: Alarm[]; unread: ICalComponent[] } => {
  const alarms: Alarm[] = [];
  const unread: ICalComponent[] = [];
  for (const sub of component.components) {
    const alarm = sub.name === "VALARM" ? alarmOf(sub, options) : null;
    if (alarm) {
      alarms.push(alarm);
    } else {
      unread.push(sub);
    }
  }
  return { alarms, unread };
};

/**
 * Each alarm's id (its JSID, else its UID when that is a free Id, else `a<n>`), its UID taken
 * when it is the id, and each UID's id for RELATED-TO.
 */
const alarmIds = (
  alarms: readonly Alarm[]
): { ids: string[]; byUid: Map<string, string> } => {
  const nextKey = keysFor(alarms.map((alarm) => alarm.wanted));
  const ids = alarms.map((alarm) => nextKey("a", alarm.wanted));
  const byUid = new Map<string, string>();
  for (const [i, alarm] of alarms.entries()) {
    const id = ids[i] ?? "";
    const uid = alarm.reading.peek("UID");
    if (uid && alarm.uid === id) {
      alarm.reading.take(uid);
    }
    if (alarm.uid !== undefined && !byUid.has(alarm.uid)) {
      byUid.set(alarm.uid, id);
    }
  }
  return { byUid, ids };
};

/** One alarm's Alert: its relations, what it keeps, and its JSPROP lines applied (§4.2.5). */
const alertOf = (
  alarm: Alarm,
  byUid: ReadonlyMap<string, string>,
  options: ReadOptions
): Record<string, unknown> => {
  const { reading } = alarm;
  const relatedTo = relatedOf(reading, (uid) => byUid.get(uid) ?? uid);
  const jsprops = options.jsprops ? reading.peekAll("JSPROP") : [];
  for (const property of jsprops) {
    reading.take(property);
  }
  const iCalendar = reading.passthrough(
    "valarm",
    reading.component.components.map(jcalComponent)
  );
  const alert = {
    ...alarm.alert,
    ...(relatedTo && { relatedTo }),
    ...(iCalendar && { iCalendar }),
  };
  applyAll(alert, jsprops);
  return alert;
};

/** The VALARMs as `alerts`, keyed by JSID or UID (§2.2.2), and those Cubby cannot read. */
const alertsOf = (
  component: ICalComponent,
  options: ReadOptions
): { alerts: Record<string, unknown> | undefined; unread: ICalComponent[] } => {
  const { alarms, unread } = alarmsOf(component, options);
  if (alarms.length === 0) {
    return { alerts: undefined, unread };
  }
  const { ids, byUid } = alarmIds(alarms);
  return {
    alerts: Object.fromEntries(
      alarms.map((alarm, i) => [ids[i] ?? "", alertOf(alarm, byUid, options)])
    ),
    unread,
  };
};

const PRIVACY: Record<string, string> = {
  CONFIDENTIAL: "secret",
  PRIVATE: "private",
  PUBLIC: "public",
};
const FREE_BUSY: Record<string, string> = {
  OPAQUE: "busy",
  TRANSPARENT: "free",
};

const boundedInt =
  (max: number) =>
  (value: string): number | undefined => {
    const n = Number(value);
    return /^\d+$/u.test(value) && Number.isSafeInteger(n) && n <= max
      ? n
      : undefined;
  };

/** The first property of a name, taken when `read` maps its value. */
const mapped = <T>(
  reading: Reading,
  name: string,
  path: string,
  read: (value: string) => T | undefined
): T | undefined => {
  const property = reading.peek(name);
  const value = property === undefined ? undefined : read(property.value);
  if (property !== undefined && value !== undefined) {
    reading.take(property, path);
  }
  return value;
};

const GEO = /^(?<a>[+-]?\d+(?:\.\d+)?);(?<b>[+-]?\d+(?:\.\d+)?)$/u;

const coordinate = (part: string | undefined) =>
  (part ?? "").replace(/^\+/u, "");

/** GEO's "lat;lon" as a geo URI, a leading plus left out (§2.3.19); undefined when malformed. */
const geoUri = (value: string): string | undefined => {
  const geo = GEO.exec(value)?.groups;
  return geo && `geo:${coordinate(geo.a)},${coordinate(geo.b)}`;
};

/** LOCATION as a Location with its name, keyed by its JSID or `l1`. */
const placeOf = (
  reading: Reading,
  location: ICalProperty,
  key: string
): Record<string, unknown> => {
  reading.take(location, `locations/${key}`, ["JSID"]);
  return { "@type": "Location", name: unescapeText(location.value) };
};

/** GEO's coordinates on the Location its JSID names, or without one the LOCATION's (§2.3.19). */
const addGeo = (
  reading: Reading,
  out: Record<string, Record<string, unknown>>,
  geo: ICalProperty,
  key: {
    location: string | undefined;
    nextKey: (prefix: string, asked?: string) => string;
  }
): void => {
  const coordinates = geoUri(geo.value);
  if (coordinates === undefined) {
    return;
  }
  const joins = jsid(geo) === undefined || jsid(geo) === key.location;
  const at = (joins && key.location) || key.nextKey("l", jsid(geo));
  reading.take(geo, `locations/${at}/coordinates`, ["JSID"]);
  out[at] = { "@type": "Location", ...out[at], coordinates };
};

/** LOCATION and GEO as `locations`: one Location unless the GEO's JSID names another. */
const locationsOf = (reading: Reading): Record<string, unknown> | undefined => {
  const location = reading.peek("LOCATION");
  const geo = reading.peek("GEO");
  const nextKey = keysFor([jsid(location), jsid(geo)]);
  const key = location && nextKey("l", jsid(location));
  const out: Record<string, Record<string, unknown>> = location && key
    ? { [key]: placeOf(reading, location, key) }
    : {};
  if (geo) {
    addGeo(reading, out, geo, { location: key, nextKey });
  }
  return Object.keys(out).length === 0 ? undefined : out;
};

/** An ATTACH by URI as a Link (rel `enclosure`), FMTTYPE, FILENAME and SIZE mapped (§2.3.3). */
const attachmentOf = (
  reading: Reading,
  attachment: ICalProperty,
  key: string
): Record<string, unknown> => {
  const size = attachment.params.SIZE?.[0];
  const sized = size !== undefined && /^\d{1,15}$/u.test(size);
  reading.take(attachment, `links/${key}`, [
    "JSID",
    "FMTTYPE",
    "FILENAME",
    ...(sized ? ["SIZE"] : []),
  ]);
  const type = attachment.params.FMTTYPE?.[0];
  const title = attachment.params.FILENAME?.[0];
  return {
    "@type": "Link",
    href: attachment.value,
    rel: "enclosure",
    ...(type === undefined ? {} : { contentType: type }),
    ...(title === undefined ? {} : { title }),
    ...(sized ? { size: Number(size) } : {}),
  };
};

/** URL (rel `describedby`) and each ATTACH by URI (rel `enclosure`) as `links` (§2.3.3, §2.3.43). */
const linksOf = (reading: Reading): Record<string, unknown> | undefined => {
  const url = reading.peek("URL");
  const attachments = reading
    .peekAll("ATTACH")
    .filter((property) => !reading.binary(property));
  const nextKey = keysFor([jsid(url), ...attachments.map(jsid)]);
  const out: Record<string, unknown> = {};
  if (url) {
    const key = nextKey("u", jsid(url));
    reading.take(url, `links/${key}`, ["JSID"]);
    out[key] = { "@type": "Link", href: url.value, rel: "describedby" };
  }
  for (const attachment of attachments) {
    const key = nextKey("k", jsid(attachment));
    out[key] = attachmentOf(reading, attachment, key);
  }
  return Object.keys(out).length === 0 ? undefined : out;
};

/** The descriptive properties of a VEVENT, each mapped if present. */
const described = (reading: Reading): Record<string, unknown> => {
  const categories = reading
    .peekAll("CATEGORIES")
    .flatMap((property) =>
      splitUnescaped(reading.take(property).value, ",").map(unescapeText)
    );
  return {
    color: mapped(reading, "COLOR", "color", (v) =>
      isColor(v) ? v : undefined
    ),
    description: reading.text("DESCRIPTION", "description"),
    keywords:
      categories.length === 0
        ? undefined
        : Object.fromEntries(categories.map((c) => [c, true])),
    links: linksOf(reading),
    locations: locationsOf(reading),
    relatedTo: relatedOf(reading),
    title: reading.text("SUMMARY", "title"),
  };
};

/** The scheduling and status properties of a VEVENT, each mapped if present. */
const scheduling = (reading: Reading): Record<string, unknown> => {
  const participants = participantsOf(reading);
  const scheduled = Object.keys(participants).length > 0;
  const stamp = reading.takeFirst("DTSTAMP");
  const modified = reading.takeFirst("LAST-MODIFIED", "updated");
  return {
    created: mapped(reading, "CREATED", "created", utcOf),
    freeBusyStatus: mapped(
      reading,
      "TRANSP",
      "freeBusyStatus",
      (v) => FREE_BUSY[v.toUpperCase()]
    ),
    organizerCalendarAddress: scheduled
      ? first(reading.component, "ORGANIZER")?.value
      : undefined,
    participants: scheduled ? participants : undefined,
    priority: mapped(reading, "PRIORITY", "priority", boundedInt(9)),
    privacy: mapped(
      reading,
      "CLASS",
      "privacy",
      (v) => PRIVACY[v.toUpperCase()]
    ),
    sequence: mapped(
      reading,
      "SEQUENCE",
      "sequence",
      boundedInt(Number.MAX_SAFE_INTEGER)
    ),
    status: mapped(reading, "STATUS", "status", lower),
    updated:
      (modified && utcOf(modified.value)) ?? (stamp && utcOf(stamp.value)),
  };
};

/** How long an event lasts from its DTEND, and the end's own zone when it differs. */
const untilEnd = (
  start: ReturnType<typeof timeOf>,
  end: ReturnType<typeof timeOf>
): { ms: number; endTimeZone?: string } => {
  if (start.zone === null || end.zone === null) {
    return { ms: end.local - start.local };
  }
  const ms = toUtc(end.local, end.zone) - toUtc(start.local, start.zone);
  return end.zone === start.zone ? { ms } : { endTimeZone: end.zone, ms };
};

/** Whether a duration is zero, JSCalendar's default, which an Event leaves out. */
const isZero = (duration: string): boolean => {
  const parsed = parseDuration(duration);
  return parsed !== null && parsed.days === 0 && parsed.seconds === 0;
};

/**
 * A VEVENT's duration: DURATION, else from DTEND, else a day for an all-day event; a zero one is
 * left out.
 */
const lengthOf = (
  reading: Reading,
  zones: Zones,
  start: ReturnType<typeof timeOf>
): Record<string, unknown> => {
  const durationLine = reading.peek("DURATION");
  const dtend = reading.peek("DTEND");
  if (durationLine && parseDuration(durationLine.value)) {
    reading.take(durationLine);
    if (dtend) {
      reading.take(dtend);
    }
    return isZero(durationLine.value) ? {} : { duration: durationLine.value };
  }
  if (dtend) {
    reading.take(dtend);
    const { ms, endTimeZone } = untilEnd(start, timeOf(dtend, zones));
    return {
      ...(ms > 0 ? { duration: formatDuration(ms) } : {}),
      ...(endTimeZone === undefined ? {} : { endTimeZone }),
    };
  }
  return start.date ? { duration: "P1D" } : {};
};

/** A VEVENT's start, time zone and duration (DTEND or DURATION). */
const timing = (reading: Reading, zones: Zones): Record<string, unknown> => {
  const dtstart = reading.takeFirst("DTSTART", "start", ["TZID"]);
  if (!dtstart) {
    throw new NotParsableError("syntax", "a VEVENT without DTSTART");
  }
  const start = timeOf(dtstart, zones);
  return {
    start: formatLocal(start.local),
    ...(start.date ? { showWithoutTime: true } : {}),
    ...(start.zone === null ? {} : { timeZone: start.zone }),
    ...lengthOf(reading, zones, start),
  };
};

/** EXDATE and RDATE values as override keys, in the series' zone. */
const dateList = (
  reading: Reading,
  name: string,
  zones: Zones,
  zone: string | null
): string[] =>
  reading.peekAll(name).flatMap((property) =>
    reading
      .take(property)
      .value.split(",")
      .map((value) => {
        const [startPart = ""] = value.split("/");
        const time = timeOf({ ...property, value: startPart }, zones);
        return formatLocal(inZone(time, zone));
      })
  );

/** A VEVENT's RRULE, RDATE and EXDATE as `recurrenceRule` and `recurrenceOverrides`. */
const recurrenceOf = (
  reading: Reading,
  zones: Zones,
  zone: string | null
): Record<string, unknown> => {
  const rrule = reading.takeFirst("RRULE")?.value;
  const overrides: Record<string, unknown> = {};
  for (const key of dateList(reading, "RDATE", zones, zone)) {
    overrides[key] = {};
  }
  for (const key of dateList(reading, "EXDATE", zones, zone)) {
    overrides[key] = { excluded: true };
  }
  return {
    ...(rrule === undefined ? {} : { recurrenceRule: ruleOf(rrule, zone) }),
    ...(Object.keys(overrides).length === 0
      ? {}
      : { recurrenceOverrides: overrides }),
  };
};

/** A RECURRENCE-ID instance's `recurrenceId` and its zone, in the series' zone. */
const instanceOf = (
  reading: Reading,
  zones: Zones,
  zone: string | null
): Record<string, unknown> => {
  const recurrenceId = reading.takeFirst("RECURRENCE-ID");
  if (!recurrenceId) {
    return {};
  }
  return {
    recurrenceId: formatLocal(inZone(timeOf(recurrenceId, zones), zone)),
    ...(zone === null ? {} : { recurrenceIdTimeZone: zone }),
  };
};

/** One VEVENT read: the Event, its rule and dates included, and its JSPROP lines. */
interface Read {
  event: JSCalendarEvent;
  jsprops: ICalProperty[];
}

/** One VEVENT as an Event; the instances are the caller's. */
const eventOf = (
  component: ICalComponent,
  zones: Zones,
  method: string | undefined,
  options: ReadOptions
): Read => {
  const reading = new Reading(component, options);
  const times = timing(reading, zones);
  const zone = typeof times.timeZone === "string" ? times.timeZone : null;
  const uid = reading.text("UID");
  const fields = {
    ...times,
    ...described(reading),
    ...scheduling(reading),
    ...recurrenceOf(reading, zones, zone),
    ...instanceOf(reading, zones, zone),
  };
  const { alerts, unread } = alertsOf(component, options);
  const jsprops = options.jsprops ? reading.peekAll("JSPROP") : [];
  for (const property of jsprops) {
    reading.take(property);
  }
  const iCalendar = reading.passthrough("vevent", unread.map(jcalComponent));
  return {
    event: {
      "@type": "Event",
      uid: uid ?? `urn:uuid:${crypto.randomUUID()}`,
      version: "2.0",
      ...Object.fromEntries(
        Object.entries({ ...fields, alerts, iCalendar }).filter(
          ([, value]) => value !== undefined
        )
      ),
      ...(method === undefined ? {} : { method: method.toLowerCase() }),
    },
    jsprops,
  };
};

/** Properties an instance's override never carries: the series' own (jscalendarbis 3.3.4). */
const SERIES = new Set([
  "@type",
  "uid",
  "version",
  "method",
  "recurrenceId",
  "recurrenceIdTimeZone",
  "recurrenceRule",
  "recurrenceOverrides",
  "privacy",
  "prodId",
  "organizerCalendarAddress",
  "sentBy",
]);

/** An instance as an override of its series: each top-level property that differs. */
const overrideOf = (
  series: JSCalendarEvent,
  instance: JSCalendarEvent
): Record<string, unknown> => {
  const patch: Record<string, unknown> = {};
  const names = new Set([...Object.keys(series), ...Object.keys(instance)]);
  for (const name of names) {
    if (
      SERIES.has(name) ||
      (name === "start" && instance.start === instance.recurrenceId)
    ) {
      continue;
    }
    if (JSON.stringify(series[name]) !== JSON.stringify(instance[name])) {
      patch[name] = instance[name] ?? null;
    }
  }
  return patch;
};

/**
 * The VCALENDAR's VEVENTs grouped by uid into series, with their instances folded in: an
 * instance's JSPROP lines apply before it folds, a series' after.
 */
const eventsOf = (
  calendar: ICalComponent,
  zones: Zones,
  options: ReadOptions
): JSCalendarEvent[] => {
  const method = first(calendar, "METHOD")?.value;
  const vevents = calendar.components.filter((c) => c.name === "VEVENT");
  if (vevents.length > MAX_EVENTS) {
    throw new NotParsableError("syntax", "too many events");
  }
  const reads = vevents.map((vevent) =>
    eventOf(vevent, zones, method, options)
  );
  const series = new Map(
    reads
      .filter((r) => r.event.recurrenceId === undefined)
      .map((r) => [String(r.event.uid), r])
  );
  const out = [...series.values()];
  for (const instance of reads.filter(
    (r) => r.event.recurrenceId !== undefined
  )) {
    const base = series.get(String(instance.event.uid));
    if (!base) {
      out.push(instance);
      continue;
    }
    applyAll(instance.event, instance.jsprops);
    // One map per series, filled in place: a copy per instance is quadratic in a long series.
    const overrides = isObject(base.event.recurrenceOverrides)
      ? base.event.recurrenceOverrides
      : {};
    overrides[String(instance.event.recurrenceId)] = overrideOf(
      base.event,
      instance.event
    );
    base.event.recurrenceOverrides = overrides;
  }
  for (const read of out) {
    applyAll(read.event, read.jsprops);
  }
  return out.map((read) => read.event);
};

/**
 * The events of parsed VCALENDARs, unchecked, or the NotParsableError of the first that Cubby
 * cannot map.
 */
export const mapCalendars = (
  calendars: readonly ICalComponent[],
  options: ReadOptions
): JSCalendarEvent[] =>
  calendars.flatMap((calendar) => {
    const vtimezones = new Map(
      calendar.components
        .filter((c) => c.name === "VTIMEZONE")
        .map((c) => [first(c, "TZID")?.value ?? "", c])
    );
    const zones: Zones = (tzid) => {
      const zone = resolveZone(tzid, vtimezones);
      if (zone === null) {
        throw new NotParsableError("timeZone", `unknown time zone ${tzid}`);
      }
      return zone;
    };
    return eventsOf(calendar, zones, options);
  });

/** An event's problem as Cubby would store it, without the scheduling `method`; null when valid. */
export const storedProblem = (event: JSCalendarEvent): string | null => {
  const { method: _, ...stored } = event;
  return checkEvent(stored, RECEIVED_LIMITS)?.description ?? null;
};

/**
 * The events of parsed VCALENDARs, as `parseEvents` maps them, or null. They are checked as events
 * received from another organizer (`RECEIVED_LIMITS`); the store checks an event the Account
 * organizes against its own limits when it is written. Received iTIP reads them without the
 * passthrough (`options`), so an invitation keeps only what maps.
 */
export const eventsOfCalendars = (
  calendars: readonly ICalComponent[],
  options: ReadOptions = PARSE
): JSCalendarEvent[] | null => {
  if (calendars.length === 0) {
    return null;
  }
  try {
    const out = mapCalendars(calendars, options);
    return out.every((event) => storedProblem(event) === null) ? out : null;
  } catch (error) {
    if (error instanceof NotParsableError) {
      return null;
    }
    throw error;
  }
};

/**
 * The events of an iCalendar stream as JSCalendar Events, `method` set from its METHOD, or null
 * when it is not one Cubby can map: not iCalendar, a date out of range, a time zone it cannot
 * tell, or an event the result would not be valid as.
 */
export const parseEvents = (source: string): JSCalendarEvent[] | null =>
  eventsOfCalendars(
    parseICalendar(source)?.filter((c) => c.name === "VCALENDAR") ?? []
  );
