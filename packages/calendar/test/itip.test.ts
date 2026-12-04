import * as fc from "fast-check";
import { describe, expect, test } from "vitest";

import { parseEvents } from "../src/ical-map";
import { writeICalendar } from "../src/ical-write";
import { describeMessage, schedulingMessages } from "../src/itip";
import type { ItipChange, ItipMessage } from "../src/itip";
import type { JSCalendarEvent } from "../src/jscalendar";
import { Meter } from "../src/rrule";

const NOW = Date.UTC(2026, 9, 23, 12, 0, 0);
const OWN = new Set(["me@example.org", "me2@example.org"]);

const person = (
  email: string,
  extra: Record<string, unknown> = {}
): Record<string, unknown> => ({
  "@type": "Participant",
  calendarAddress: `mailto:${email}`,
  email,
  ...extra,
});

/** An event Bulwark creates: the organizer an owner, the attendees asked to reply. */
const meeting = (
  attendees: string[],
  extra: Record<string, unknown> = {}
): JSCalendarEvent => ({
  "@type": "Event",
  duration: "PT1H",
  organizerCalendarAddress: "mailto:me@example.org",
  participants: {
    o: person("me@example.org", {
      name: "Me",
      participationStatus: "accepted",
      roles: { owner: true },
    }),
    ...Object.fromEntries(
      attendees.map((email, i) => [
        `a${i}`,
        person(email, {
          expectReply: true,
          participationStatus: "needs-action",
          roles: { attendee: true },
        }),
      ])
    ),
  },
  sequence: 0,
  start: "2026-11-02T10:00:00",
  timeZone: "Europe/Berlin",
  title: "Planning",
  uid: "planning@example.org",
  updated: "2026-10-23T12:00:00Z",
  ...extra,
});

const change = (
  before: JSCalendarEvent | null,
  after: JSCalendarEvent | null,
  isOrigin = true
): ItipChange => ({
  after,
  before,
  isOrigin,
  meter: new Meter(20_000),
  own: (address) => OWN.has(address),
});

/** Each message as method, recipients and the RECURRENCE-IDs and EXDATEs it carries. */
const summary = (messages: ItipMessage[]) =>
  messages.map((m) => ({
    method: m.method,
    recipients: m.recipients,
    vevents: m.vevents.map((v) => ({
      attendees: Object.values(
        (v.event.participants ?? {}) as Record<string, { email: string }>
      )
        .map((p) => p.email)
        .toSorted(),
      exdates: v.exdates ?? [],
      recurrenceId: v.event.recurrenceId ?? null,
      sequence: v.event.sequence,
    })),
  }));

/** An invitation received: someone else organizes, the Account attends. */
const received = (status: string, extra: Record<string, unknown> = {}) => ({
  ...meeting([]),
  organizerCalendarAddress: "mailto:boss@example.net",
  participants: {
    b: person("boss@example.net", { roles: { owner: true } }),
    m: person("me@example.org", {
      participationStatus: status,
      roles: { attendee: true },
    }),
  },
  ...extra,
});

describe("which messages a change sends (JMAP Calendars 5.9.2)", () => {
  test("a create at the origin invites everyone but the Account itself, in one REQUEST", () => {
    const messages = schedulingMessages(
      change(
        null,
        meeting(["a@example.net", "b@example.net", "me2@example.org"])
      )
    );
    expect(messages.map((m) => [m.method, m.from, m.recipients])).toEqual([
      [
        "REQUEST",
        "mailto:me@example.org",
        ["mailto:a@example.net", "mailto:b@example.net"],
      ],
    ]);
  });

  test("a participant taken off gets a CANCEL listing only them, the others a REQUEST", () => {
    const before = meeting(["a@example.net", "b@example.net"]);
    const after = meeting(["a@example.net"], { sequence: 1 });
    expect(summary(schedulingMessages(change(before, after)))).toEqual([
      {
        method: "CANCEL",
        recipients: ["mailto:b@example.net"],
        vevents: [
          {
            attendees: ["b@example.net", "me@example.org"],
            exdates: [],
            recurrenceId: null,
            sequence: 1,
          },
        ],
      },
      {
        method: "REQUEST",
        recipients: ["mailto:a@example.net"],
        vevents: [
          {
            attendees: ["a@example.net", "me@example.org"],
            exdates: [],
            recurrenceId: null,
            sequence: 1,
          },
        ],
      },
    ]);
  });

  test("another participant's reply, or a per-user change, sends nothing", () => {
    const before = meeting(["a@example.net"]);
    const after = structuredClone(before);
    (after.participants as Record<string, Record<string, unknown>>).a0 = {
      ...(after.participants as Record<string, Record<string, unknown>>).a0,
      participationStatus: "accepted",
      scheduleSequence: 0,
    };
    after.color = "red";
    after.keywords = { work: true };
    expect(schedulingMessages(change(before, after))).toEqual([]);
  });

  test("a destroy cancels for everyone, its SEQUENCE raised", () => {
    const before = meeting(["a@example.net", "b@example.net"], { sequence: 3 });
    expect(summary(schedulingMessages(change(before, null)))).toEqual([
      {
        method: "CANCEL",
        recipients: ["mailto:a@example.net", "mailto:b@example.net"],
        vevents: [
          {
            attendees: ["a@example.net", "b@example.net", "me@example.org"],
            exdates: [],
            recurrenceId: null,
            sequence: 4,
          },
        ],
      },
    ]);
  });

  test("an instance excluded is cancelled for all, and nothing else is sent", () => {
    const before = meeting(["a@example.net"], {
      recurrenceRule: {
        "@type": "RecurrenceRule",
        count: 5,
        frequency: "weekly",
      },
    });
    const after = {
      ...before,
      recurrenceOverrides: { "2026-11-09T10:00:00": { excluded: true } },
      sequence: 1,
    };
    expect(summary(schedulingMessages(change(before, after)))).toEqual([
      {
        method: "CANCEL",
        recipients: ["mailto:a@example.net"],
        vevents: [
          {
            attendees: ["a@example.net", "me@example.org"],
            exdates: [],
            recurrenceId: "2026-11-09T10:00:00",
            sequence: 1,
          },
        ],
      },
    ]);
  });

  test("an instance-only invitee is sent that instance alone; the series excludes it for one taken off it", () => {
    const series = meeting(["a@example.net"], {
      recurrenceOverrides: {
        "2026-11-09T10:00:00": {
          "participants/a0": null,
          "participants/x": person("x@example.net", {
            roles: { attendee: true },
          }),
        },
      },
      recurrenceRule: {
        "@type": "RecurrenceRule",
        count: 5,
        frequency: "weekly",
      },
    });
    expect(summary(schedulingMessages(change(null, series)))).toEqual([
      {
        method: "REQUEST",
        recipients: ["mailto:a@example.net"],
        vevents: [
          {
            attendees: ["a@example.net", "me@example.org"],
            exdates: ["2026-11-09T10:00:00"],
            recurrenceId: null,
            sequence: 0,
          },
        ],
      },
      {
        method: "REQUEST",
        recipients: ["mailto:x@example.net"],
        vevents: [
          {
            attendees: ["me@example.org", "x@example.net"],
            exdates: [],
            recurrenceId: "2026-11-09T10:00:00",
            sequence: 0,
          },
        ],
      },
    ]);
  });

  test("with hideAttendees each recipient gets a message listing only them", () => {
    const messages = schedulingMessages(
      change(
        null,
        meeting(["a@example.net", "b@example.net"], { hideAttendees: true })
      )
    );
    expect(
      summary(messages).map((m) => [m.recipients, m.vevents[0]?.attendees])
    ).toEqual([
      [["mailto:a@example.net"], ["a@example.net", "me@example.org"]],
      [["mailto:b@example.net"], ["b@example.net", "me@example.org"]],
    ]);
  });

  test("a participant the client schedules itself is not sent to", () => {
    const event = meeting(["a@example.net"]);
    (event.participants as Record<string, unknown>).c = person(
      "c@example.net",
      {
        scheduleAgent: "client",
      }
    );
    expect(schedulingMessages(change(null, event))[0]?.recipients).toEqual([
      "mailto:a@example.net",
    ]);
  });

  test("an RSVP elsewhere sends exactly one REPLY, with only the replying attendee", () => {
    const messages = schedulingMessages(
      change(received("needs-action"), received("accepted"), false)
    );
    expect(summary(messages)).toEqual([
      {
        method: "REPLY",
        recipients: ["mailto:boss@example.net"],
        vevents: [
          {
            attendees: ["me@example.org"],
            exdates: [],
            recurrenceId: null,
            sequence: 0,
          },
        ],
      },
    ]);
    expect(messages[0]?.from).toBe("mailto:me@example.org");
    expect(describeMessage(messages[0] as ItipMessage).subject).toBe(
      "Accepted: Planning"
    );
  });

  test.each(["client", "none"])(
    "no REPLY when the organizer's scheduleAgent is %s (RFC 6638 §7.1)",
    (agent) => {
      const unscheduled = (status: string) => {
        const event = received(status);
        return {
          ...event,
          participants: {
            ...event.participants,
            b: person("boss@example.net", {
              roles: { owner: true },
              scheduleAgent: agent,
            }),
          },
        };
      };
      expect(
        schedulingMessages(
          change(unscheduled("needs-action"), unscheduled("accepted"), false)
        )
      ).toEqual([]);
    }
  );

  test("SCHEDULE-FORCE-SEND=REPLY replies though the status is unchanged, never with needs-action", () => {
    const forced = (status: string) =>
      schedulingMessages({
        ...change(received(status), received(status), false),
        forceReply: true,
      });
    expect(summary(forced("accepted"))).toMatchObject([
      { method: "REPLY", recipients: ["mailto:boss@example.net"] },
    ]);
    expect(forced("needs-action")).toEqual([]);
    expect(
      schedulingMessages(
        change(received("accepted"), received("accepted"), false)
      )
    ).toEqual([]);
  });

  test("the text alternative names the main location, as LOCATION does", () => {
    const event = meeting(["a@example.net"], {
      locations: {
        a: { "@type": "Location", name: "Overflow room" },
        b: { "@type": "Location", name: "Board room" },
      },
      mainLocationId: "b",
    });
    const [message] = schedulingMessages(change(null, event));
    expect(describeMessage(message as ItipMessage).text).toContain(
      "Where: Board room\n"
    );
  });

  test("an RSVP to one instance replies for that recurrence id alone", () => {
    const rule = { "@type": "RecurrenceRule", count: 5, frequency: "weekly" };
    const before = received("accepted", { recurrenceRule: rule });
    const after = received("accepted", {
      recurrenceOverrides: {
        "2026-11-16T10:00:00": {
          "participants/m/participationStatus": "declined",
        },
      },
      recurrenceRule: rule,
    });
    expect(
      summary(schedulingMessages(change(before, after, false))).map((m) =>
        m.vevents.map((v) => v.recurrenceId)
      )
    ).toEqual([["2026-11-16T10:00:00"]]);
  });

  test("elsewhere, a destroy after accepting declines; one never answered sends nothing", () => {
    expect(
      summary(schedulingMessages(change(received("accepted"), null, false)))
    ).toMatchObject([{ method: "REPLY" }]);
    const [reply] = schedulingMessages(
      change(received("accepted"), null, false)
    );
    expect(
      Object.values(reply?.vevents[0]?.event.participants as object)[0]
    ).toMatchObject({ participationStatus: "declined" });
    expect(
      schedulingMessages(change(received("needs-action"), null, false))
    ).toEqual([]);
  });
});

const daily = (extra: Record<string, unknown> = {}) =>
  meeting(
    Array.from({ length: 100 }, (_, i) => `a${i}@example.net`),
    {
      recurrenceRule: {
        "@type": "RecurrenceRule",
        count: 400,
        frequency: "daily",
      },
      ...extra,
    }
  );

const client = (status: string) => {
  const event = received(status);
  (event.participants.m as Record<string, unknown>).scheduleAgent = "client";
  return event;
};

describe("CANCEL (RFC 5546 3.2.5)", () => {
  test("300 instances excluded at once: one CANCEL to the 100, a VEVENT per recurrence id", () => {
    const before = daily();
    const exclusions = Object.fromEntries(
      Array.from({ length: 300 }, (_, i) => [
        new Date(Date.UTC(2026, 10, 2 + i, 10)).toISOString().slice(0, 19),
        { excluded: true },
      ])
    );
    const messages = schedulingMessages(
      change(before, {
        ...before,
        recurrenceOverrides: exclusions,
        sequence: 1,
      })
    );
    expect(
      messages.map((m) => [m.method, m.recipients.length, m.vevents.length])
    ).toEqual([["CANCEL", 100, 300]]);
    expect(new Set(messages[0]?.vevents.map((v) => v.event.status))).toEqual(
      new Set(["cancelled"])
    );
  });

  test("a destroy carries STATUS:CANCELLED; taking a participant off carries no STATUS", () => {
    const before = meeting(["a@example.net", "b@example.net"], {
      status: "confirmed",
    });
    const [destroyed] = schedulingMessages(change(before, null));
    expect(destroyed?.vevents[0]?.event.status).toBe("cancelled");
    const [off] = schedulingMessages(
      change(
        before,
        meeting(["a@example.net"], { sequence: 1, status: "confirmed" })
      )
    );
    expect([off?.method, off?.vevents[0]?.event.status]).toEqual([
      "CANCEL",
      undefined,
    ]);
  });

  test("a destroy tells an invitee of one instance only of that instance", () => {
    const before = meeting(["a@example.net"], {
      recurrenceOverrides: {
        "2026-11-09T10:00:00": {
          "participants/x": person("x@example.net", {
            roles: { attendee: true },
          }),
        },
      },
      recurrenceRule: {
        "@type": "RecurrenceRule",
        count: 5,
        frequency: "weekly",
      },
    });
    expect(
      summary(schedulingMessages(change(before, null))).map((m) => [
        m.recipients,
        m.vevents.map((v) => v.recurrenceId),
      ])
    ).toEqual([
      [["mailto:a@example.net"], [null]],
      [["mailto:x@example.net"], ["2026-11-09T10:00:00"]],
    ]);
  });
});

test("a participant the client schedules sends no REPLY either", () => {
  expect(
    schedulingMessages(
      change(client("needs-action"), client("accepted"), false)
    )
  ).toEqual([]);
});

describe("the iCalendar written (RFC 5545, RFC 5546)", () => {
  test("a REQUEST, line by line", () => {
    const [message] = schedulingMessages(
      change(
        null,
        meeting(["a@example.net"], {
          description: "Agenda; first, second\nthird",
          locations: { l: { "@type": "Location", name: "Room 7" } },
          recurrenceOverrides: { "2026-11-09T10:00:00": { excluded: true } },
          recurrenceRule: {
            "@type": "RecurrenceRule",
            byDay: [{ "@type": "NDay", day: "mo" }],
            frequency: "weekly",
            until: "2026-12-31T10:00:00",
          },
        })
      )
    );
    expect(
      writeICalendar("REQUEST", message?.vevents ?? [], NOW).split("\r\n")
    ).toEqual([
      "BEGIN:VCALENDAR",
      "VERSION:2.0",
      "PRODID:-//cubby//cubby//EN",
      "METHOD:REQUEST",
      "BEGIN:VTIMEZONE",
      "TZID:Europe/Berlin",
      "BEGIN:DAYLIGHT",
      "DTSTART:20250330T020000",
      "TZOFFSETFROM:+0100",
      "TZOFFSETTO:+0200",
      "RRULE:FREQ=YEARLY;BYMONTH=3;BYDAY=-1SU",
      "END:DAYLIGHT",
      "BEGIN:STANDARD",
      "DTSTART:20251026T030000",
      "TZOFFSETFROM:+0200",
      "TZOFFSETTO:+0100",
      "RRULE:FREQ=YEARLY;BYMONTH=10;BYDAY=-1SU",
      "END:STANDARD",
      "END:VTIMEZONE",
      "BEGIN:VEVENT",
      "UID:planning@example.org",
      "DTSTAMP:20261023T120000Z",
      "SEQUENCE:0",
      "DTSTART;TZID=Europe/Berlin:20261102T100000",
      "DTEND;TZID=Europe/Berlin:20261102T110000",
      "RRULE:FREQ=WEEKLY;BYDAY=MO;UNTIL=20261231T090000Z",
      "EXDATE;TZID=Europe/Berlin:20261109T100000",
      "SUMMARY:Planning",
      "DESCRIPTION:Agenda\\; first\\, second\\nthird",
      "LOCATION:Room 7",
      "LAST-MODIFIED:20261023T120000Z",
      "ORGANIZER;CN=Me:mailto:me@example.org",
      "ATTENDEE;ROLE=REQ-PARTICIPANT;PARTSTAT=NEEDS-ACTION;RSVP=TRUE:mailto:a@exam",
      " ple.net",
      "END:VEVENT",
      "END:VCALENDAR",
      "",
    ]);
  });

  test("a CANCEL of an all-day event, and a REPLY", () => {
    const allDay = meeting(["a@example.net"], {
      duration: "P1D",
      showWithoutTime: true,
      start: "2026-11-02T00:00:00",
      timeZone: undefined,
    });
    const [cancel] = schedulingMessages(change(allDay, null));
    expect(
      writeICalendar("CANCEL", cancel?.vevents ?? [], NOW)
        .split("\r\n")
        .filter((line) =>
          /^(?:METHOD|SEQUENCE|DTSTART|DTEND|ATTENDEE)/u.test(line)
        )
    ).toEqual([
      "METHOD:CANCEL",
      "SEQUENCE:1",
      "DTSTART;VALUE=DATE:20261102",
      "DTEND;VALUE=DATE:20261103",
      "ATTENDEE;ROLE=REQ-PARTICIPANT;PARTSTAT=NEEDS-ACTION;RSVP=TRUE:mailto:a@exam",
    ]);
  });

  test("a long non-ASCII title folds at 75 octets, never inside a character", () => {
    const text = writeICalendar(
      "REQUEST",
      [{ event: meeting([], { title: "Überprüfung ".repeat(10) }) }],
      NOW
    );
    for (const line of text.split("\r\n")) {
      expect(new TextEncoder().encode(line).length).toBeLessThanOrEqual(75);
    }
    expect(parseEvents(text)?.[0]?.title).toBe("Überprüfung ".repeat(10));
  });

  test("what the writer writes, the reader reads back", () => {
    const event = meeting(["a@example.net", "b@example.net"], {
      description: "Line one\nLine two, with; punctuation\\",
      locations: { l: { "@type": "Location", name: "Room 7" } },
      priority: 5,
      privacy: "private",
      recurrenceOverrides: {
        "2026-11-09T10:00:00": { excluded: true },
        "2026-11-16T10:00:00": { start: "2026-11-16T14:00:00", title: "Moved" },
        "2026-11-20T10:00:00": {},
      },
      recurrenceRule: {
        "@type": "RecurrenceRule",
        count: 6,
        frequency: "weekly",
      },
      status: "confirmed",
    });
    const [message] = schedulingMessages(change(null, event));
    const [read] =
      parseEvents(writeICalendar("REQUEST", message?.vevents ?? [], NOW)) ?? [];
    expect(read).toMatchObject({
      description: event.description,
      duration: "PT1H",
      organizerCalendarAddress: "mailto:me@example.org",
      priority: 5,
      privacy: "private",
      recurrenceOverrides: {
        "2026-11-09T10:00:00": { excluded: true },
        "2026-11-16T10:00:00": { start: "2026-11-16T14:00:00", title: "Moved" },
        "2026-11-20T10:00:00": {},
      },
      recurrenceRule: { count: 6, frequency: "weekly" },
      sequence: 0,
      start: "2026-11-02T10:00:00",
      status: "confirmed",
      timeZone: "Europe/Berlin",
      title: "Planning",
      uid: "planning@example.org",
    });
    expect(
      Object.values(read?.participants as Record<string, { email: string }>)
        .map((p) => p.email)
        .toSorted()
    ).toEqual(["a@example.net", "b@example.net", "me@example.org"]);
  });
});

/** A random event with participants drawn from own and foreign addresses, and a change of it. */
const ADDRESSES = [
  "me@example.org",
  "me2@example.org",
  "a@example.net",
  "b@example.net",
  "c@example.net",
];
const arbitraryParticipants = fc.dictionary(
  fc.constantFrom("p1", "p2", "p3", "p4"),
  fc.record({
    email: fc.constantFrom(...ADDRESSES),
    participationStatus: fc.constantFrom(
      "needs-action",
      "accepted",
      "declined"
    ),
  })
);
const arbitraryEvent = fc
  .record({
    excluded: fc.boolean(),
    hideAttendees: fc.boolean(),
    organizer: fc.constantFrom(...ADDRESSES),
    override: fc.option(arbitraryParticipants, { nil: undefined }),
    participants: arbitraryParticipants,
    title: fc.constantFrom("A", "B"),
  })
  .map((r): JSCalendarEvent => ({
    ...meeting([]),
    hideAttendees: r.hideAttendees,
    organizerCalendarAddress: `mailto:${r.organizer}`,
    participants: Object.fromEntries(
      Object.entries(r.participants).map(([id, p]) => [id, person(p.email, p)])
    ),
    recurrenceOverrides: {
      ...(r.excluded ? { "2026-11-09T10:00:00": { excluded: true } } : {}),
      ...(r.override
        ? {
            "2026-11-16T10:00:00": {
              participants: Object.fromEntries(
                Object.entries(r.override).map(([id, p]) => [
                  id,
                  person(p.email, p),
                ])
              ),
            },
          }
        : {}),
    },
    recurrenceRule: {
      "@type": "RecurrenceRule",
      count: 4,
      frequency: "weekly",
    },
    title: r.title,
  }));

describe("the matrix's guards", () => {
  test("no message ever goes to an address the Account receives, and every one has a recipient", () => {
    fc.assert(
      fc.property(
        fc.option(arbitraryEvent, { nil: null }),
        fc.option(arbitraryEvent, { nil: null }),
        fc.boolean(),
        (before, after, isOrigin) => {
          for (const message of schedulingMessages(
            change(before, after, isOrigin)
          )) {
            expect(message.recipients.length).toBeGreaterThan(0);
            for (const recipient of message.recipients) {
              expect(OWN.has(recipient.slice(7).toLowerCase())).toBe(false);
            }
          }
        }
      )
    );
  });
});
