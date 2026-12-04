// Golden round trips: what Apple Calendar, Thunderbird and Google Calendar write over CalDAV, and
// RFC 5545's examples, read as stored events and written back. The written resource must hold the
// same properties and parameters as the source (compared as iCalendar, not bytes), read back as
// the same events, and need no JSPROP: a client's own data maps both ways.
import { describe, expect, test } from "vitest";

import { readCalendarObject, writeCalendarObject } from "../src/caldav";
import { first, parseICalendar, unescapeText } from "../src/ical";
import type { ICalComponent, ICalProperty } from "../src/ical";
import { splitUnescaped } from "../src/jcal";
import type { JSCalendarEvent } from "../src/jscalendar";
import {
  APPLE_IOS_ALL_DAY,
  APPLE_IOS_MEETING,
  APPLE_MACOS,
  GOOGLE_ALL_DAY,
  GOOGLE_ORPHAN,
  RFC5545_ANNIVERSARY,
  RFC5545_ATTENDEES_AND_ALARMS,
  RFC5545_CONFERENCE,
  THUNDERBIRD_FLOATING,
  THUNDERBIRD_SERIES,
} from "./caldav-fixtures";

/** Properties whose value is TEXT: compared unescaped. */
const TEXT = new Set([
  "SUMMARY",
  "DESCRIPTION",
  "LOCATION",
  "COMMENT",
  "UID",
  "RELATED-TO",
  "STATUS",
]);
/** Properties whose values a client may list on one line or several. */
const LISTS = new Set(["EXDATE", "RDATE", "CATEGORIES"]);

/**
 * The parameters a property means: VALUE goes (the value's form says it), and so do JSID and the
 * defaults RFC 5545 gives (ROLE=REQ-PARTICIPANT, RSVP=FALSE).
 */
const meantParams = (property: ICalProperty): string =>
  Object.entries(property.params)
    .filter(
      ([name, values]) =>
        name !== "VALUE" &&
        name !== "JSID" &&
        !(name === "ROLE" && values[0] === "REQ-PARTICIPANT") &&
        !(name === "RSVP" && values[0] === "FALSE")
    )
    .map(([name, values]) => `${name}=${values.join(",")}`)
    .toSorted()
    .join(";");

/** One property as the strings it means: one per value of a list, a rule's parts in order. */
const meanings = (property: ICalProperty): string[] => {
  const params = meantParams(property);
  let values = [property.value];
  if (LISTS.has(property.name)) {
    values = splitUnescaped(property.value, ",");
  }
  if (property.name === "RRULE") {
    values = [property.value.split(";").toSorted().join(";")];
  }
  if (TEXT.has(property.name) || property.name === "CATEGORIES") {
    values = values.map(unescapeText);
  }
  return values.map((value) => `${property.name};${params}:${value}`);
};

const nextDay = (date: string): string => {
  const day = new Date(
    Date.UTC(
      Number(date.slice(0, 4)),
      Number(date.slice(4, 6)) - 1,
      Number(date.slice(6, 8)) + 1
    )
  );
  return day.toISOString().slice(0, 10).replaceAll("-", "");
};

/** A component's properties as meant: DTSTAMP by name only, a date's default end spelled out. */
const propertiesOf = (
  component: ICalComponent,
  source?: ICalComponent
): string[] => {
  const out = component.properties.flatMap((property) =>
    property.name === "DTSTAMP" ? ["DTSTAMP"] : meanings(property)
  );
  const start = first(component, "DTSTART");
  if (
    component.name === "VEVENT" &&
    start?.value.length === 8 &&
    !first(component, "DTEND") &&
    !first(component, "DURATION")
  ) {
    out.push(`DTEND;:${nextDay(start.value)}`);
  }
  // An alarm without a UID gets its id as one (RFC 9074); the source had none.
  return source && component.name === "VALARM" && !first(source, "UID")
    ? out.filter((p) => !p.startsWith("UID;"))
    : out.toSorted();
};

/** A component's id among its siblings: a VEVENT's UID and RECURRENCE-ID, a VTIMEZONE's TZID. */
const idOf = (component: ICalComponent, i: number): string => {
  if (component.name === "VEVENT") {
    return `${first(component, "UID")?.value}@${first(component, "RECURRENCE-ID")?.value ?? ""}`;
  }
  return component.name === "VTIMEZONE"
    ? (first(component, "TZID")?.value ?? "")
    : String(i);
};

/** Each component by a path of ids; a VTIMEZONE's own components are Cubby's (not compared). */
const flatten = (
  components: readonly ICalComponent[],
  path: string,
  out: Map<string, ICalComponent>
): Map<string, ICalComponent> => {
  for (const [i, component] of components.entries()) {
    const at = `${path}/${component.name}[${idOf(component, i)}]`;
    out.set(at, component);
    if (component.name !== "VTIMEZONE") {
      flatten(component.components, at, out);
    }
  }
  return out;
};

/**
 * One component's differences as `- lost` and `+ gained` lines. The writer states `updated` as
 * LAST-MODIFIED too, so one equal to a source's DTSTAMP is what a source with no LAST-MODIFIED
 * meant.
 */
const componentDifferences = (
  path: string,
  from: ICalComponent,
  to: ICalComponent
): string[] => {
  if (from.name === "VTIMEZONE" || from.name === "VCALENDAR") {
    return [];
  }
  const before = propertiesOf(from);
  const implied =
    first(from, "LAST-MODIFIED") === undefined
      ? `LAST-MODIFIED;:${first(from, "DTSTAMP")?.value}`
      : null;
  const after = propertiesOf(to, from).filter((meant) => meant !== implied);
  return [
    ...before
      .filter((meant) => !after.includes(meant))
      .map((lost) => `- ${path} ${lost}`),
    ...after
      .filter((meant) => !before.includes(meant))
      .map((gained) => `+ ${path} ${gained}`),
  ];
};

/** The differences between two resources, component by component. */
const differences = (source: string, written: string): string[] => {
  const a = flatten(parseICalendar(source) ?? [], "", new Map());
  const b = flatten(parseICalendar(written) ?? [], "", new Map());
  return [...new Set([...a.keys(), ...b.keys()])].flatMap((path) => {
    const from = a.get(path);
    const to = b.get(path);
    if (!(from && to)) {
      return [`${from ? "-" : "+"} ${path}`];
    }
    return componentDifferences(path, from, to);
  });
};

const eventsOf = (text: string): JSCalendarEvent[] => {
  const read = readCalendarObject(text);
  if (!("events" in read)) {
    throw new Error(`refused: ${read.error.description}`);
  }
  return read.events;
};

const GOLDEN: [string, string][] = [
  ["Apple Calendar on macOS: a series with a moved instance", APPLE_MACOS],
  ["Apple Calendar on iOS: a meeting with a snoozed alarm", APPLE_IOS_MEETING],
  ["Apple Calendar on iOS: a yearly all-day event", APPLE_IOS_ALL_DAY],
  ["Thunderbird: a monthly series", THUNDERBIRD_SERIES],
  ["Thunderbird: a floating event", THUNDERBIRD_FLOATING],
  ["Google Calendar: an instance without its series", GOOGLE_ORPHAN],
  ["Google Calendar: a two-day all-day event", GOOGLE_ALL_DAY],
  ["RFC 5545 §4: a conference", RFC5545_CONFERENCE],
  ["RFC 5545 §3.6.1: an anniversary", RFC5545_ANNIVERSARY],
  ["RFC 5545: attendees, GEO and alarms", RFC5545_ATTENDEES_AND_ALARMS],
];

describe("golden round trips", () => {
  test.each(GOLDEN)(
    "%s: written back with the same properties",
    (_, source) => {
      const written = writeCalendarObject(eventsOf(source));
      expect(differences(source, written)).toEqual([]);
    }
  );

  test.each(GOLDEN)(
    "%s: reads back as the same events, with no JSPROP",
    (_, source) => {
      const events = eventsOf(source);
      const written = writeCalendarObject(events);
      expect(written).not.toContain("JSPROP");
      expect(eventsOf(written)).toEqual(events);
    }
  );
});
