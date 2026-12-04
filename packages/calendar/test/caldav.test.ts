import { describe, expect, test } from "vitest";

import { readCalendarObject, writeCalendarObject } from "../src/caldav";
import { parseEvents } from "../src/ical-map";
import { readItip } from "../src/itip-received";
import type { JSCalendarEvent } from "../src/jscalendar";

const ics = (...lines: string[]) =>
  [
    "BEGIN:VCALENDAR",
    "VERSION:2.0",
    "PRODID:-//Test//EN",
    ...lines,
    "END:VCALENDAR",
  ].join("\r\n");

const vevent = (...lines: string[]) => [
  "BEGIN:VEVENT",
  "UID:x@example.com",
  "DTSTAMP:20240101T120000Z",
  "DTSTART:20240108T090000Z",
  ...lines,
  "END:VEVENT",
];

const eventOf = (text: string): JSCalendarEvent => {
  const read = readCalendarObject(text);
  if (!("events" in read)) {
    throw new Error(read.error.description);
  }
  const [event] = read.events;
  if (!event) {
    throw new Error("no event");
  }
  return event;
};

const problemOf = (text: string) => {
  const read = readCalendarObject(text);
  return "error" in read ? read.error.problem : null;
};

describe("reading a calendar object resource", () => {
  test("keeps unknown properties, parameters and components as the draft's Figure 90 does", () => {
    const event = eventOf(
      ics(
        ...vevent(
          "SUMMARY;X-FOO=bar:test",
          "X-BAR:bam",
          "BEGIN:X-BAZ",
          "UID:507A08F9-81D8-4D16-9480-D6D75E977943",
          "END:X-BAZ"
        )
      )
    );
    expect(event.title).toBe("test");
    expect(event.iCalendar).toEqual({
      "@type": "ICalComponent",
      components: [
        [
          "x-baz",
          [["uid", {}, "text", "507A08F9-81D8-4D16-9480-D6D75E977943"]],
          [],
        ],
      ],
      convertedProperties: {
        title: {
          "@type": "ICalProperty",
          name: "summary",
          parameters: { "x-foo": "bar" },
        },
      },
      name: "vevent",
      properties: [["x-bar", {}, "unknown", "bam"]],
    });
  });

  test("Apple's ACTION:NONE VALARM is no Alert, and is written back as it came", () => {
    // iOS 27.2 Calendar sends this with an occurrence it moves (staging, 2026-12-03).
    const event = eventOf(
      ics(
        ...vevent(
          "BEGIN:VALARM",
          "X-WR-ALARMUID:5E5B3F0E-0000-4000-8000-000000000001",
          "UID:5E5B3F0E-0000-4000-8000-000000000001",
          "TRIGGER;VALUE=DATE-TIME:19760401T005545Z",
          "ACTION:NONE",
          "END:VALARM"
        )
      )
    );
    expect(event.alerts).toBeUndefined();
    expect(writeCalendarObject([event])).toContain(
      "TRIGGER;VALUE=DATE-TIME:19760401T005545Z\r\nACTION:NONE\r\n"
    );
  });

  test("a VALARM: keyed by its UID, AUDIO kept, a snooze related to the alarm it snoozes", () => {
    const event = eventOf(
      ics(
        ...vevent(
          "BEGIN:VALARM",
          "UID:8297C37D-BA2D-4476-91AE-C1EAA364F8E1",
          "TRIGGER;RELATED=END:-PT15M",
          "ACTION:AUDIO",
          "ACKNOWLEDGED:20210302T151514Z",
          "END:VALARM",
          "BEGIN:VALARM",
          "UID:DE7B5C34-83FF-47FE-BE9E-FF41AE6DD097",
          "TRIGGER;VALUE=DATE-TIME:20210302T152000Z",
          "RELATED-TO;RELTYPE=SNOOZE:8297C37D-BA2D-4476-91AE-C1EAA364F8E1",
          "DESCRIPTION:Event reminder",
          "ACTION:DISPLAY",
          "END:VALARM"
        )
      )
    );
    expect(event.alerts).toEqual({
      "8297C37D-BA2D-4476-91AE-C1EAA364F8E1": {
        "@type": "Alert",
        acknowledged: "2021-03-02T15:15:14Z",
        iCalendar: {
          "@type": "ICalComponent",
          name: "valarm",
          properties: [["action", {}, "text", "AUDIO"]],
        },
        trigger: {
          "@type": "OffsetTrigger",
          offset: "-PT15M",
          relativeTo: "end",
        },
      },
      "DE7B5C34-83FF-47FE-BE9E-FF41AE6DD097": {
        "@type": "Alert",
        action: "display",
        iCalendar: {
          "@type": "ICalComponent",
          name: "valarm",
          properties: [["description", {}, "text", "Event reminder"]],
        },
        relatedTo: {
          "8297C37D-BA2D-4476-91AE-C1EAA364F8E1": {
            "@type": "Relation",
            relation: { snooze: true },
          },
        },
        trigger: { "@type": "AbsoluteTrigger", when: "2021-03-02T15:20:00Z" },
      },
    });
  });

  test("ATTACH by URI is a link, GEO a location's coordinates, TRANSP OPAQUE busy", () => {
    const event = eventOf(
      ics(
        ...vevent(
          "ATTACH;FMTTYPE=application/pdf;FILENAME=a.pdf;SIZE=1234:https://example.com/a.pdf",
          "LOCATION:Room 1",
          "GEO:+37.386013;-122.082932",
          "TRANSP:OPAQUE"
        )
      )
    );
    expect(event).toMatchObject({
      freeBusyStatus: "busy",
      links: {
        k1: {
          "@type": "Link",
          contentType: "application/pdf",
          href: "https://example.com/a.pdf",
          rel: "enclosure",
          size: 1234,
          title: "a.pdf",
        },
      },
      locations: {
        l1: {
          "@type": "Location",
          coordinates: "geo:37.386013,-122.082932",
          name: "Room 1",
        },
      },
    });
  });

  test.each([
    ["not iCalendar", "hello", "syntax"],
    ["two VCALENDARs", `${ics(...vevent())}\r\n${ics(...vevent())}`, "syntax"],
    ["a METHOD", ics("METHOD:REQUEST", ...vevent()), "method"],
    [
      "two UIDs",
      ics(
        ...vevent(),
        ...vevent().map((l) => l.replace("x@example.com", "y@example.com"))
      ),
      "uid",
    ],
    ["a VTODO", ics("BEGIN:VTODO", "UID:t", "END:VTODO"), "component"],
    ["no VEVENT", ics(), "component"],
    ["a bad date", ics(...vevent("DTEND:2024-01-08")), "syntax"],
    [
      "a JSPROP that is no JSON",
      ics(...vevent('JSPROP;JSPTR="x":{')),
      "syntax",
    ],
    [
      "a JSPROP at a prototype",
      ics(...vevent('JSPROP;JSPTR="__proto__/x":1')),
      "syntax",
    ],
    [
      "an inline BINARY attachment",
      ics(
        ...vevent("ATTACH;ENCODING=BASE64;VALUE=BINARY;FMTTYPE=text/plain:aGk=")
      ),
      "attachment",
    ],
    [
      "an event Cubby cannot store",
      ics(
        "BEGIN:VEVENT",
        `UID:${"u".repeat(2000)}`,
        "DTSTART:20240108T090000Z",
        "END:VEVENT"
      ),
      "event",
    ],
  ])("%s is refused", (_, text, problem) => {
    expect(problemOf(text)).toBe(problem);
  });

  test("a custom VTIMEZONE with DST rules is refused as a time zone; one fixed offset is read", () => {
    const custom = [
      "BEGIN:VTIMEZONE",
      "TZID:Customized Time Zone",
      "BEGIN:STANDARD",
      "DTSTART:16010101T030000",
      "TZOFFSETFROM:+0200",
      "TZOFFSETTO:+0100",
      "RRULE:FREQ=YEARLY;BYDAY=-1SU;BYMONTH=10",
      "END:STANDARD",
      "BEGIN:DAYLIGHT",
      "DTSTART:16010101T020000",
      "TZOFFSETFROM:+0100",
      "TZOFFSETTO:+0200",
      "RRULE:FREQ=YEARLY;BYDAY=-1SU;BYMONTH=3",
      "END:DAYLIGHT",
      "END:VTIMEZONE",
    ];
    const read = readCalendarObject(
      ics(
        ...custom,
        "BEGIN:VEVENT",
        "UID:z",
        "DTSTART;TZID=Customized Time Zone:20240108T090000",
        "END:VEVENT"
      )
    );
    expect(read).toEqual({
      error: {
        description: "unknown time zone Customized Time Zone",
        problem: "timeZone",
      },
    });
    const fixed = eventOf(
      ics(
        "BEGIN:VTIMEZONE",
        "TZID:GMT+0300",
        "BEGIN:STANDARD",
        "DTSTART:16010101T000000",
        "TZOFFSETFROM:+0300",
        "TZOFFSETTO:+0300",
        "END:STANDARD",
        "END:VTIMEZONE",
        "BEGIN:VEVENT",
        "UID:z",
        "DTSTART;TZID=GMT+0300:20240108T090000",
        "END:VEVENT"
      )
    );
    expect(fixed.timeZone).toBe("Etc/GMT-3");
  });

  test("CalendarEvent/parse drops an inline attachment and keeps the rest; received iTIP keeps only what maps", () => {
    const text = ics(
      "METHOD:REQUEST",
      ...vevent(
        "ATTACH;VALUE=BINARY;ENCODING=BASE64:aGk=",
        "ORGANIZER:mailto:o@example.com",
        "X-MICROSOFT-CDO-BUSYSTATUS:BUSY"
      )
    );
    const [parsed] = parseEvents(text) ?? [];
    expect(parsed?.links).toBeUndefined();
    expect(parsed?.iCalendar).toEqual({
      "@type": "ICalComponent",
      name: "vevent",
      properties: [["x-microsoft-cdo-busystatus", {}, "unknown", "BUSY"]],
    });
    expect(readItip(text)?.events[0]?.iCalendar).toBeUndefined();
  });

  test("what is lossy: an RDATE period keeps its start, a RECURRENCE-ID range is dropped", () => {
    const event = eventOf(
      ics(
        ...vevent(
          "RRULE:FREQ=DAILY;COUNT=3",
          "RDATE;VALUE=PERIOD:20240120T090000Z/PT3H"
        ),
        "BEGIN:VEVENT",
        "UID:x@example.com",
        "RECURRENCE-ID;RANGE=THISANDFUTURE:20240109T090000Z",
        "DTSTART:20240109T100000Z",
        "END:VEVENT"
      )
    );
    expect(event.recurrenceOverrides).toEqual({
      "2024-01-09T09:00:00": { start: "2024-01-09T10:00:00", updated: null },
      "2024-01-20T09:00:00": {},
    });
  });
});

describe("JSPROP", () => {
  const stored: JSCalendarEvent = {
    "@type": "Event",
    duration: "PT90M",
    start: "2024-01-08T09:00:00",
    timeZone: "Europe/Berlin",
    title: "Tab\there",
    uid: "j@example.com",
    updated: "2024-01-01T00:00:00Z",
    version: "2.0",
  };

  test("restores what iCalendar cannot hold, while the client leaves its property alone", () => {
    const written = writeCalendarObject([stored]);
    expect(written).toContain('JSPROP;JSPTR="title";X-CUBBY-WAS=');
    expect(written).toContain('JSPROP;JSPTR="duration";X-CUBBY-WAS=');
    expect(eventOf(written)).toEqual(stored);
  });

  test("gives way to a client that changes the property it came from", () => {
    const edited = writeCalendarObject([stored])
      .replace("SUMMARY:Tabhere", "SUMMARY:Renamed")
      .replace(
        "DTEND;TZID=Europe/Berlin:20240108T103000",
        "DTEND;TZID=Europe/Berlin:20240108T110000"
      );
    expect(eventOf(edited)).toMatchObject({
      duration: "PT2H",
      title: "Renamed",
    });
  });

  test("a plain JSPROP only adds: it never replaces what the lines map to", () => {
    const event = eventOf(
      ics(
        ...vevent(
          "SUMMARY:Kept",
          'JSPROP;JSPTR="title":"Lost"',
          'JSPROP;JSPTR="x.example:a":1'
        )
      )
    );
    expect(event).toMatchObject({ title: "Kept", "x.example:a": 1 });
  });
});

describe("writing a calendar object resource", () => {
  test("no METHOD, a VTIMEZONE for each zone, an email alarm with its text", () => {
    const written = writeCalendarObject([
      {
        "@type": "Event",
        alerts: {
          a1: {
            "@type": "Alert",
            action: "email",
            trigger: { offset: "-PT5M" },
          },
        },
        duration: "PT1H",
        endTimeZone: "America/New_York",
        start: "2026-03-02T09:00:00",
        timeZone: "Europe/Berlin",
        uid: "w@example.com",
        updated: "2026-01-01T00:00:00Z",
        version: "2.0",
      },
    ]);
    expect(written).not.toContain("METHOD");
    expect(written).toContain("TZID:Europe/Berlin\r\n");
    expect(written).toContain("TZID:America/New_York\r\n");
    expect(written).toContain(
      "DTEND;TZID=America/New_York:20260302T040000\r\n"
    );
    expect(written).toContain(
      "BEGIN:VALARM\r\nUID:a1\r\nACTION:EMAIL\r\nTRIGGER:-PT5M\r\nDESCRIPTION:Reminder\r\nSUMMARY:Reminder\r\n"
    );
  });
});

/** An invitation whose ORGANIZER and ATTENDEE lines carry the given parameters. */
const scheduled = (organizer: string, attendee: string) =>
  ics(
    ...vevent(
      `ORGANIZER;CN=Boss;${organizer}:mailto:boss@example.net`,
      `ATTENDEE;PARTSTAT=ACCEPTED;${attendee}:mailto:me@example.org`
    )
  );

describe("RFC 6638's parameters", () => {
  test("SCHEDULE-AGENT and SCHEDULE-STATUS map both ways, SERVER left out as the default", () => {
    const event = eventOf(
      scheduled(
        "SCHEDULE-STATUS=2.0",
        "SCHEDULE-AGENT=CLIENT;SCHEDULE-STATUS=3.7,5.1"
      )
    );
    expect(event.participants).toMatchObject({
      p1: { scheduleStatus: ["2.0"] },
      p2: { scheduleAgent: "client", scheduleStatus: ["3.7", "5.1"] },
    });
    expect(event.iCalendar).toBeUndefined();
    const written = writeCalendarObject([event]).replaceAll("\r\n ", "");
    expect(written).toContain(
      "ORGANIZER;CN=Boss;SCHEDULE-STATUS=2.0:mailto:boss@example.net\r\n"
    );
    expect(written).toMatch(
      /ATTENDEE;[^\r]*;SCHEDULE-AGENT=CLIENT;SCHEDULE-STATUS=3\.7,5\.1:mailto:me@example\.org/u
    );
    expect(written).not.toContain("JSPROP");
    expect(
      eventOf(scheduled("SCHEDULE-AGENT=SERVER", "SCHEDULE-AGENT=SERVER"))
        .participants
    ).not.toMatchObject({ p2: { scheduleAgent: expect.anything() } });
  });

  test("SCHEDULE-FORCE-SEND is taken off and never stored", () => {
    const read = readCalendarObject(
      scheduled("SCHEDULE-FORCE-SEND=reply", "SCHEDULE-FORCE-SEND=REQUEST")
    );
    if (!("events" in read)) {
      throw new Error(read.error.description);
    }
    expect(read.forceSend).toEqual([
      { address: "mailto:boss@example.net", organizer: true, value: "REPLY" },
      { address: "mailto:me@example.org", organizer: false, value: "REQUEST" },
    ]);
    expect(JSON.stringify(read.events)).not.toMatch(/force/iu);
  });
});
