// Properties: any valid stored event reads back from its CalDAV resource as itself, recurrence,
// overrides, alerts and passthrough included; the writer is deterministic; every line is folded
// within 75 octets; and no text from the event breaks the resource's structure.
import * as fc from "fast-check";
import { describe, expect, test } from "vitest";

import { readCalendarObject, writeCalendarObject } from "../src/caldav";
import { parseICalendar } from "../src/ical";
import { checkEvent, RECEIVED_LIMITS } from "../src/jscalendar";
import type { JSCalendarEvent } from "../src/jscalendar";

const dictionary = <T>(key: fc.Arbitrary<string>, value: fc.Arbitrary<T>) =>
  fc.dictionary(key, value, { maxKeys: 3, noNullPrototype: true });
const text = fc.string({ maxLength: 30, unit: "binary" });
const set = (...values: string[]) =>
  dictionary(fc.constantFrom(...values), fc.constant(true as const));

const pad = (n: number) => String(n).padStart(2, "0");
const local = fc
  .record({
    day: fc.integer({ max: 28, min: 1 }),
    hour: fc.oneof(fc.constant(0), fc.integer({ max: 23, min: 0 })),
    minute: fc.constantFrom(0, 15, 30, 59),
    month: fc.integer({ max: 12, min: 1 }),
    year: fc.integer({ max: 2060, min: 1990 }),
  })
  .map(
    ({ year, month, day, hour, minute }) =>
      `${year}-${pad(month)}-${pad(day)}T${pad(hour)}:${pad(minute)}:00`
  );
const utc = fc
  .date({
    max: new Date("2099-12-31T00:00:00Z"),
    min: new Date("1970-01-01T00:00:00Z"),
    noInvalidDate: true,
  })
  .map((date) => `${date.toISOString().slice(0, 19)}Z`);
const zone = fc.constantFrom(
  "Etc/UTC",
  "Europe/Berlin",
  "America/New_York",
  "Asia/Kolkata",
  "Australia/Lord_Howe"
);
const duration = fc.constantFrom(
  "PT0S",
  "PT30M",
  "PT1H",
  "PT90M",
  "P1D",
  "P2DT3H",
  "P1W",
  "PT1H0M"
);
const address = fc
  .stringMatching(/^[a-z]{1,6}$/u)
  .map((user) => `mailto:${user}@example.com`);

/** Passthrough as a client or another server might leave it: jCal, reproducible or not. */
const jcalProperty = fc.oneof(
  fc.tuple(
    fc.constantFrom(
      "x-apple-travel-advisory-behavior",
      "x-wr-alarmuid",
      "x-foo"
    ),
    fc.constant({}),
    fc.constant("unknown"),
    text
  ),
  fc.tuple(
    fc.constant("x-apple-structured-location"),
    fc.record({ "x-address": text, "x-title": text }),
    fc.constant("uri"),
    fc.constant("geo:37.33,-122.03")
  ),
  fc.tuple(
    fc.constantFrom("comment", "contact"),
    fc.constant({}),
    fc.constant("text"),
    text
  ),
  fc.tuple(
    fc.constant("x-int"),
    fc.constant({}),
    fc.constant("integer"),
    fc.integer()
  )
);
const iCalendar = (name: string) =>
  fc.record(
    {
      "@type": fc.constant("ICalComponent"),
      components: fc.array(
        fc.tuple(
          fc.constantFrom("x-baz", "vlocation"),
          fc.array(jcalProperty, { maxLength: 2 }),
          fc.constant([])
        ),
        { maxLength: 1 }
      ),
      convertedProperties: dictionary(
        fc.constantFrom("title", "participants/p1", "trigger", "locations/l1"),
        fc.record({
          "@type": fc.constant("ICalProperty"),
          name: fc.constantFrom("summary", "attendee", "trigger", "location"),
          parameters: dictionary(
            fc.constantFrom("x-foo", "language", "schedule-status"),
            text
          ),
        })
      ),
      name: fc.constant(name),
      properties: fc.array(jcalProperty, { maxLength: 3 }),
    },
    { requiredKeys: ["name"] }
  );

const trigger = fc.oneof(
  fc.record(
    {
      "@type": fc.constant("OffsetTrigger"),
      offset: fc.constantFrom("-PT15M", "PT0S", "-P1D", "PT5M", "-PT1H30M"),
      relativeTo: fc.constantFrom("start", "end"),
    },
    { requiredKeys: ["offset"] }
  ),
  fc.record({ "@type": fc.constant("AbsoluteTrigger"), when: utc }),
  fc.record({ "@type": fc.constant("x-example.com:trigger"), at: text })
);
const alert = fc.record(
  {
    "@type": fc.constant("Alert"),
    acknowledged: utc,
    action: fc.constantFrom("display", "email", "x-beep"),
    iCalendar: iCalendar("valarm"),
    relatedTo: dictionary(
      fc.constantFrom("a1", "a2", "elsewhere"),
      fc.record(
        { "@type": fc.constant("Relation"), relation: set("snooze", "parent") },
        { requiredKeys: [] }
      )
    ),
    trigger,
  },
  { requiredKeys: ["trigger"] }
);
const participant = fc.record(
  {
    "@type": fc.constant("Participant"),
    calendarAddress: address,
    delegatedTo: set("mailto:d@example.com"),
    description: text,
    email: fc.constantFrom("x@example.com"),
    expectReply: fc.boolean(),
    kind: fc.constantFrom(
      "individual",
      "group",
      "location",
      "resource",
      "x-robot"
    ),
    memberOf: set("mailto:team@example.com"),
    name: text,
    participationStatus: fc.constantFrom(
      "needs-action",
      "accepted",
      "declined",
      "tentative"
    ),
    roles: set("owner", "attendee", "optional", "chair", "informational"),
  },
  { requiredKeys: ["calendarAddress"] }
);
const location = fc.record(
  {
    "@type": fc.constant("Location"),
    coordinates: fc.constantFrom(
      "geo:48.85,2.29",
      "geo:+1.5,-2",
      "geo:1,2;u=40"
    ),
    name: text,
  },
  { requiredKeys: ["name"] }
);
const link = fc.record(
  {
    "@type": fc.constant("Link"),
    contentType: fc.constantFrom("application/pdf", "text/plain"),
    href: fc.constantFrom(
      "https://example.com/a.pdf",
      "https://example.com/?a=1,2;b"
    ),
    rel: fc.constantFrom("describedby", "enclosure", "alternate"),
    size: fc.nat(),
    title: text,
  },
  { requiredKeys: ["href"] }
);
const rule = fc.record(
  {
    "@type": fc.constant("RecurrenceRule"),
    byDay: fc.array(
      fc.record(
        {
          day: fc.constantFrom("mo", "we", "fr"),
          nthOfPeriod: fc.constantFrom(1, -1),
        },
        { requiredKeys: ["day"] }
      ),
      { maxLength: 2, minLength: 1 }
    ),
    count: fc.integer({ max: 20, min: 1 }),
    frequency: fc.constantFrom("daily", "weekly", "monthly", "yearly"),
    interval: fc.integer({ max: 3, min: 1 }),
    until: local,
  },
  { requiredKeys: ["frequency"] }
);
const patch = fc.oneof(
  fc.constant({ excluded: true }),
  fc.constant({}),
  fc.record(
    {
      duration,
      "example.com:moved": fc.boolean(),
      start: local,
      title: text,
    },
    { requiredKeys: [] }
  )
);

const base = {
  "@type": fc.constant("Event"),
  alerts: dictionary(fc.constantFrom("a1", "a2", "B3-x"), alert),
  color: fc.constantFrom("red", "#40e0d0", "Turquoise"),
  created: utc,
  description: text,
  duration,
  endTimeZone: zone,
  // A protocol layer drops a top-level null before the store sees it.
  "example.com:vendor": fc.jsonValue({ maxDepth: 2 }).filter((v) => v !== null),
  freeBusyStatus: fc.constantFrom("busy", "free"),
  iCalendar: iCalendar("vevent"),
  keywords: set("work", "a,b", "x;y", "back\\slash", ""),
  links: dictionary(fc.constantFrom("u1", "k1", "k2", "doc"), link),
  locations: dictionary(fc.constantFrom("l1", "l2", "room"), location),
  participants: dictionary(
    fc.constantFrom("p1", "p2", "chair", "p3"),
    participant
  ),
  priority: fc.integer({ max: 9, min: 0 }),
  privacy: fc.constantFrom("public", "private", "secret"),
  relatedTo: dictionary(
    fc.constantFrom("parent@example.com", "x,y"),
    fc.record(
      { "@type": fc.constant("Relation"), relation: set("parent", "child") },
      { requiredKeys: [] }
    )
  ),
  sequence: fc.nat({ max: 1000 }),
  showWithoutTime: fc.boolean(),
  start: local,
  status: fc.constantFrom("confirmed", "tentative", "cancelled"),
  timeZone: zone,
  title: text,
  uid: fc.oneof(
    fc.uuid(),
    text.filter((each) => each !== "")
  ),
  updated: utc,
  version: fc.constant("2.0"),
};
const REQUIRED = ["@type", "uid", "version", "start"] as const;

const series = fc
  .record(
    {
      ...base,
      organizer: fc.boolean(),
      recurrenceOverrides: fc.dictionary(local, patch, {
        maxKeys: 3,
        noNullPrototype: true,
      }),
      recurrenceRule: rule,
    },
    { requiredKeys: [...REQUIRED] }
  )
  .map(({ organizer, ...event }): JSCalendarEvent => {
    const [first] = Object.values(event.participants ?? {});
    return organizer && first
      ? { ...event, organizerCalendarAddress: first.calendarAddress }
      : event;
  });
const instance = fc
  .record(
    { ...base, recurrenceId: local, recurrenceIdTimeZone: zone },
    { requiredKeys: [...REQUIRED, "recurrenceId" as const] }
  )
  .map((event): JSCalendarEvent => event);

/** An event as the store holds it: JSON, so no `-0` or undefined member, and valid. */
const stored = (event: JSCalendarEvent): JSCalendarEvent =>
  // oxlint-disable-next-line unicorn/prefer-structured-clone -- the JSON round trip is the point
  JSON.parse(JSON.stringify(event)) as JSCalendarEvent;
const valid = (event: JSCalendarEvent) =>
  checkEvent(event, RECEIVED_LIMITS) === null;

describe("the CalDAV resource of a stored event", () => {
  test("reads back as the event: a series with its overrides, alerts and passthrough", () => {
    fc.assert(
      fc.property(series.map(stored).filter(valid), (event) => {
        const written = writeCalendarObject([event]);
        expect(readCalendarObject(written)).toEqual({
          events: [event],
          forceSend: [],
        });
      }),
      { numRuns: 400 }
    );
  });

  test("reads back as the event: instances without their series", () => {
    fc.assert(
      fc.property(
        fc.array(instance.map(stored).filter(valid), {
          maxLength: 3,
          minLength: 1,
        }),
        (instances) => {
          const events = instances.map((event, i) => ({
            ...event,
            recurrenceId: `2030-01-${pad(i + 1)}T10:00:00`,
            uid: "one@example.com",
          }));
          fc.pre(events.every(valid));
          const read = readCalendarObject(writeCalendarObject(events));
          expect(read).toEqual({ events, forceSend: [] });
        }
      ),
      { numRuns: 200 }
    );
  });

  test("is the same bytes each time, folded within 75 octets, one component tree", () => {
    const encoder = new TextEncoder();
    fc.assert(
      fc.property(series.map(stored).filter(valid), (event) => {
        const written = writeCalendarObject([event]);
        expect(writeCalendarObject([structuredClone(event)])).toBe(written);
        expect(written.endsWith("\r\n")).toBe(true);
        for (const line of written.slice(0, -2).split("\r\n")) {
          expect(encoder.encode(line).length).toBeLessThanOrEqual(75);
        }
        const tree = parseICalendar(written);
        expect(tree?.map((c) => c.name)).toEqual(["VCALENDAR"]);
      }),
      { numRuns: 200 }
    );
  });
});
