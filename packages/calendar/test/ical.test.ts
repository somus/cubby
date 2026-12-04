import { describe, expect, test } from "vitest";

import { parseEvents } from "../src/ical-map";

const ics = (...lines: string[]) =>
  [
    "BEGIN:VCALENDAR",
    "VERSION:2.0",
    "PRODID:-//Test//EN",
    ...lines,
    "END:VCALENDAR",
  ].join("\r\n");

describe("iCalendar to JSCalendar", () => {
  test("an Outlook invitation: a Windows zone, a rule, an exception, an instance and an alarm", () => {
    const [event, ...rest] =
      parseEvents(
        ics(
          "METHOD:REQUEST",
          "BEGIN:VTIMEZONE",
          "TZID:W. Europe Standard Time",
          "BEGIN:STANDARD",
          "TZOFFSETTO:+0100",
          "END:STANDARD",
          "BEGIN:DAYLIGHT",
          "TZOFFSETTO:+0200",
          "END:DAYLIGHT",
          "END:VTIMEZONE",
          "BEGIN:VEVENT",
          "UID:abc@example.com",
          "DTSTAMP:20240101T120000Z",
          "DTSTART;TZID=W. Europe Standard Time:20240108T090000",
          "DTEND;TZID=W. Europe Standard Time:20240108T093000",
          "SUMMARY:Standup\\, daily",
          "LOCATION:Room 1",
          "RRULE:FREQ=WEEKLY;BYDAY=MO,WE;UNTIL=20240229T230000Z",
          "EXDATE;TZID=W. Europe Standard Time:20240110T090000",
          'ORGANIZER;CN="Boss, The":mailto:boss@example.com',
          "ATTENDEE;CN=Me;PARTSTAT=NEEDS-ACTION;RSVP=TRUE;ROLE=REQ-PARTICIPANT:mailto:me@example.org",
          "BEGIN:VALARM",
          "ACTION:DISPLAY",
          "TRIGGER:-PT15M",
          "END:VALARM",
          "END:VEVENT",
          "BEGIN:VEVENT",
          "UID:abc@example.com",
          "DTSTAMP:20240101T120000Z",
          "RECURRENCE-ID;TZID=W. Europe Standard Time:20240115T090000",
          "DTSTART;TZID=W. Europe Standard Time:20240115T100000",
          "DTEND;TZID=W. Europe Standard Time:20240115T103000",
          "SUMMARY:Standup\\, moved",
          "END:VEVENT"
        )
      ) ?? [];
    expect(rest).toEqual([]);
    expect(event).toMatchObject({
      "@type": "Event",
      alerts: {
        a1: {
          action: "display",
          trigger: { "@type": "OffsetTrigger", offset: "-PT15M" },
        },
      },
      duration: "PT30M",
      locations: { l1: { name: "Room 1" } },
      method: "request",
      organizerCalendarAddress: "mailto:boss@example.com",
      recurrenceOverrides: {
        "2024-01-10T09:00:00": { excluded: true },
        "2024-01-15T09:00:00": {
          start: "2024-01-15T10:00:00",
          title: "Standup, moved",
        },
      },
      recurrenceRule: {
        byDay: [{ day: "mo" }, { day: "we" }],
        frequency: "weekly",
        until: "2024-03-01T00:00:00",
      },
      start: "2024-01-08T09:00:00",
      timeZone: "Europe/Berlin",
      title: "Standup, daily",
      uid: "abc@example.com",
      updated: "2024-01-01T12:00:00Z",
      version: "2.0",
    });
    expect(event?.participants).toEqual({
      p1: {
        "@type": "Participant",
        calendarAddress: "mailto:boss@example.com",
        email: "boss@example.com",
        name: "Boss, The",
        roles: { owner: true },
      },
      p2: {
        "@type": "Participant",
        calendarAddress: "mailto:me@example.org",
        email: "me@example.org",
        expectReply: true,
        name: "Me",
        participationStatus: "needs-action",
        roles: { attendee: true },
      },
    });
  });

  test("ATTENDEE roles are RFC 8984 roles: an attendee unless copied for information", () => {
    const [event] =
      parseEvents(
        ics(
          "BEGIN:VEVENT",
          "UID:roles@example.com",
          "DTSTAMP:20240101T120000Z",
          "DTSTART:20240108T090000Z",
          "ORGANIZER:mailto:boss@example.com",
          "ATTENDEE:mailto:a@example.org",
          "ATTENDEE;ROLE=OPT-PARTICIPANT:mailto:b@example.org",
          "ATTENDEE;ROLE=CHAIR:mailto:c@example.org",
          "ATTENDEE;ROLE=NON-PARTICIPANT:mailto:d@example.org",
          "END:VEVENT"
        )
      ) ?? [];
    const roles = Object.values(
      (event?.participants ?? {}) as Record<string, { roles?: unknown }>
    ).map((participant) => participant.roles);
    expect(roles).toEqual([
      { owner: true },
      { attendee: true },
      { attendee: true, optional: true },
      { attendee: true, chair: true },
      { informational: true },
    ]);
  });

  test("an all-day event, a vendor-prefixed zone and a fixed-offset VTIMEZONE", () => {
    const events =
      parseEvents(
        ics(
          "BEGIN:VTIMEZONE",
          "TZID:Fixed",
          "BEGIN:STANDARD",
          "TZOFFSETTO:+0530",
          "END:STANDARD",
          "END:VTIMEZONE",
          "BEGIN:VTIMEZONE",
          "TZID:Plus3",
          "BEGIN:STANDARD",
          "TZOFFSETTO:+0300",
          "END:STANDARD",
          "END:VTIMEZONE",
          "BEGIN:VEVENT",
          "UID:holiday",
          "DTSTART;VALUE=DATE:20241225",
          "SUMMARY:Holiday",
          "END:VEVENT",
          "BEGIN:VEVENT",
          "UID:mozilla",
          "DTSTART;TZID=/mozilla.org/20050126_1/Europe/Lisbon:20240301T100000",
          "DURATION:PT2H",
          "END:VEVENT",
          "BEGIN:VEVENT",
          "UID:plus3",
          "DTSTART;TZID=Plus3:20240301T100000",
          "END:VEVENT"
        )
      ) ?? [];
    expect(
      events.map((e) => [
        e.uid,
        e.start,
        e.timeZone,
        e.duration,
        e.showWithoutTime,
      ])
    ).toEqual([
      ["holiday", "2024-12-25T00:00:00", undefined, "P1D", true],
      ["mozilla", "2024-03-01T10:00:00", "Europe/Lisbon", "PT2H", undefined],
      ["plus3", "2024-03-01T10:00:00", "Etc/GMT-3", undefined, undefined],
    ]);
  });

  test.each([
    ["not iCalendar", "hello"],
    ["a BEGIN without END", "BEGIN:VCALENDAR\r\nBEGIN:VEVENT\r\nEND:VCALENDAR"],
    [
      "an unknown zone",
      ics(
        "BEGIN:VEVENT",
        "UID:x",
        "DTSTART;TZID=Nowhere:20240101T100000",
        "END:VEVENT"
      ),
    ],
    [
      "a zone of a half-hour fixed offset",
      ics(
        "BEGIN:VTIMEZONE",
        "TZID:Fixed",
        "BEGIN:STANDARD",
        "TZOFFSETTO:+0530",
        "END:STANDARD",
        "END:VTIMEZONE",
        "BEGIN:VEVENT",
        "UID:x",
        "DTSTART;TZID=Fixed:20240101T100000",
        "END:VEVENT"
      ),
    ],
    [
      "a date out of range",
      ics("BEGIN:VEVENT", "UID:x", "DTSTART:18000101T000000Z", "END:VEVENT"),
    ],
    ["a VEVENT without DTSTART", ics("BEGIN:VEVENT", "UID:x", "END:VEVENT")],
  ])("%s is not parsable", (_, source) => {
    expect(parseEvents(source)).toBeNull();
  });
});
