import { readItip } from "@cubby/calendar";
import { describe, expect, test } from "vitest";

import type { ItipInput } from "../src/calendars/calendar-itip";
import { MAX_ITIP_PER_SENDER } from "../src/calendars/calendar-itip";
import { calendarInvariants } from "../src/invariants/calendar-invariants";
import { setup } from "./helpers";

const OWNER = { owner: true } as const;
const READER = { calendars: null, key: "", owner: true };

interface Message {
  method?: string;
  uid?: string;
  sequence?: number;
  stamp?: string;
  organizer?: string;
  attendees?: string[];
  lines?: string[];
  recurrenceId?: string;
  rrule?: boolean;
}

/** A one-VEVENT iCalendar stream: an organizer, attendees, and any extra lines. */
const ical = ({
  method = "REQUEST",
  uid = "event-1@example.net",
  sequence = 0,
  stamp = "20261001T090000Z",
  organizer = "org@example.net",
  attendees = ["me@example.org"],
  lines = [],
  recurrenceId,
  rrule = false,
}: Message = {}): string =>
  [
    "BEGIN:VCALENDAR",
    "VERSION:2.0",
    "PRODID:-//test//EN",
    `METHOD:${method}`,
    "BEGIN:VEVENT",
    `UID:${uid}`,
    `DTSTAMP:${stamp}`,
    `SEQUENCE:${sequence}`,
    "DTSTART;TZID=Europe/Berlin:20261102T100000",
    "DURATION:PT1H",
    ...(recurrenceId === undefined
      ? []
      : [`RECURRENCE-ID;TZID=Europe/Berlin:${recurrenceId}`]),
    ...(rrule ? ["RRULE:FREQ=WEEKLY;COUNT=5"] : []),
    "SUMMARY:Planning",
    `ORGANIZER;CN=Org:mailto:${organizer}`,
    ...attendees.map(
      (a) => `ATTENDEE;PARTSTAT=NEEDS-ACTION;RSVP=TRUE:mailto:${a}`
    ),
    ...lines,
    "END:VEVENT",
    "END:VCALENDAR",
    "",
  ].join("\r\n");

/** The store's input for a message, as the job builds it once the gate passed. */
const input = (message: Message, extra: Partial<ItipInput> = {}): ItipInput => {
  const read = readItip(ical(message));
  if (!read) {
    throw new Error("not parsable");
  }
  const replying = read.method === "REPLY";
  const sender = (replying ? read.attendees[0] : read.organizer)?.address ?? "";
  return {
    attendee: replying ? sender : null,
    autoAdd: true,
    changedBy: {
      calendarAddress: `mailto:${sender}`,
      email: sender,
      name: sender,
      principalId: null,
    },
    comment: read.comment,
    events: read.events,
    known: true,
    method: read.method as ItipInput["method"],
    organizer: read.organizer?.address ?? "",
    recipients: ["me@example.org"],
    sender,
    sequence: read.sequence,
    stamp: read.stamp,
    uid: read.uid,
    ...extra,
  };
};

const harness = () => {
  const h = setup();
  h.store.createIdentity({ email: "me@example.org", name: "Me" }).unwrap();
  h.sound();
  const apply = (message: Message, extra: Partial<ItipInput> = {}) => {
    const outcome = h.store.applyItip(input(message, extra)).unwrap();
    h.sound();
    return outcome;
  };
  const events = () =>
    [...h.store.getEvents(h.store.listEventIds(OWNER), OWNER).values()].map(
      (record) => record.event
    );
  const notifications = () =>
    [
      ...h.store
        .calendarNotifications(
          READER,
          h.store.calendarNotificationHeads(READER).map((head) => head.id)
        )
        .values(),
    ].toSorted((a, b) => Number(a.id) - Number(b.id));
  return { ...h, apply, events, notifications };
};

const participant = (event: Record<string, unknown>, address: string) =>
  Object.values(
    event.participants as Record<string, Record<string, unknown>>
  ).find((p) => p.calendarAddress === `mailto:${address}`);

const statusOf = (
  event: Record<string, unknown> | undefined,
  address: string
): unknown => participant(event ?? {}, address)?.participationStatus;

describe("received REQUEST", () => {
  test("a new uid from a known sender is added to the default Calendar, alerts stripped", () => {
    const h = harness();
    expect(
      h.apply({
        lines: [
          "BEGIN:VALARM",
          "ACTION:DISPLAY",
          "TRIGGER:-PT15M",
          "END:VALARM",
        ],
      })
    ).toBe("applied");
    const [event] = h.events();
    expect(event).toMatchObject({
      organizerCalendarAddress: "mailto:org@example.net",
      title: "Planning",
      uid: "event-1@example.net",
      useDefaultAlerts: true,
    });
    expect(event?.alerts).toBeUndefined();
    expect(participant(event ?? {}, "me@example.org")).toMatchObject({
      participationStatus: "needs-action",
    });
    expect(h.notifications()).toEqual([
      expect.objectContaining({
        changedBy: expect.objectContaining({ email: "org@example.net" }),
        type: "created",
      }),
    ]);
    h.sound();
  });

  test("a new uid is not added when the sender is not known or the switch is off", () => {
    const h = harness();
    expect(h.apply({}, { autoAdd: false })).toBe("notAdded");
    expect(h.events()).toEqual([]);
    expect(h.notifications()).toEqual([]);
  });

  test("an update keeps the per-user values, privacy and our reply unless SEQUENCE rose", () => {
    const h = harness();
    h.apply({});
    const [id = ""] = h.store.listEventIds(OWNER);
    const record = h.store.getEvents([id], OWNER).get(id);
    if (!record) {
      throw new Error("the invitation was not added");
    }
    const event = structuredClone(record.event);
    Object.assign(participant(event, "me@example.org") as object, {
      participationStatus: "accepted",
    });
    h.store
      .replaceEvent(
        id,
        {
          calendarId: record.calendarId,
          event: { ...event, color: "red", privacy: "private" },
        },
        OWNER
      )
      .unwrap();
    h.sound();
    expect(h.apply({ lines: ["LOCATION:Room 2", "COMMENT:Moved rooms"] })).toBe(
      "applied"
    );
    const [same] = h.events();
    expect(same).toMatchObject({
      color: "red",
      locations: { l1: { "@type": "Location", name: "Room 2" } },
      privacy: "private",
    });
    expect(statusOf(same, "me@example.org")).toBe("accepted");
    expect(h.notifications().at(-1)).toMatchObject({
      comment: "Moved rooms",
      type: "updated",
    });
    expect(h.apply({ sequence: 1, stamp: "20261002T090000Z" })).toBe("applied");
    expect(statusOf(h.events()[0], "me@example.org")).toBe("needs-action");
  });

  test("an organizer replacement is refused and noted, the event unchanged", () => {
    const h = harness();
    h.apply({});
    const before = h.events();
    expect(
      h.apply({
        lines: ["LOCATION:Elsewhere"],
        organizer: "intruder@example.com",
        sequence: 5,
      })
    ).toBe("organizerChanged");
    expect(h.events()).toEqual(before);
    expect(h.notifications().at(-1)).toMatchObject({
      changedBy: {
        email: "intruder@example.com",
        name: "intruder@example.com",
      },
      comment: expect.stringContaining("intruder@example.com"),
      eventPatch: {},
      type: "updated",
    });
    // Noted once a day for each uid and sender.
    h.apply({ organizer: "intruder@example.com", sequence: 6 });
    expect(h.notifications()).toHaveLength(2);
  });

  test("an organizer replacement from a sender not known is refused without a note", () => {
    const h = harness();
    h.apply({});
    expect(
      h.apply(
        { organizer: "intruder@example.com", sequence: 5 },
        { known: false }
      )
    ).toBe("organizerChanged");
    expect(h.notifications()).toHaveLength(1);
  });

  test("a stale SEQUENCE, or an older DTSTAMP at the same SEQUENCE, is discarded", () => {
    const h = harness();
    h.apply({ sequence: 3, stamp: "20261003T090000Z" });
    const before = h.events();
    expect(h.apply({ lines: ["LOCATION:Old"], sequence: 2 })).toBe("stale");
    expect(
      h.apply({
        lines: ["LOCATION:Old"],
        sequence: 3,
        stamp: "20261002T090000Z",
      })
    ).toBe("stale");
    expect(h.events()).toEqual(before);
    expect(h.notifications()).toHaveLength(1);
  });

  test("the same message again changes nothing and notifies no one", () => {
    const h = harness();
    h.apply({});
    expect(h.apply({})).toBe("unchanged");
    expect(h.notifications()).toHaveLength(1);
  });
});

describe("received CANCEL", () => {
  test("an instance CANCEL cancels that occurrence's override; the series stays", () => {
    const h = harness();
    h.apply({ rrule: true });
    expect(
      h.apply({
        method: "CANCEL",
        recurrenceId: "20261109T100000",
        sequence: 1,
      })
    ).toBe("applied");
    const [series] = h.events();
    expect(series?.status).toBeUndefined();
    expect(series?.recurrenceOverrides).toEqual({
      "2026-11-09T10:00:00": { sequence: 1, status: "cancelled" },
    });
    // The occurrence keeps its own SEQUENCE; the series' stays, so its next update applies.
    expect(series?.sequence).toBe(0);
    expect(h.apply({ method: "CANCEL", recurrenceId: "20261109T100000" })).toBe(
      "stale"
    );
    expect(h.apply({ lines: ["LOCATION:Room 3"], sequence: 1 })).toBe(
      "applied"
    );
  });

  test("an occurrence's CANCEL dated before the event's last update does not re-cancel it", () => {
    const h = harness();
    h.apply({ rrule: true });
    h.apply({
      method: "CANCEL",
      recurrenceId: "20261109T100000",
      sequence: 1,
    });
    // The organizer restores the occurrence in a later version of the series.
    expect(
      h.apply({ rrule: true, sequence: 2, stamp: "20261005T090000Z" })
    ).toBe("applied");
    expect(h.events()[0]?.recurrenceOverrides).toBeUndefined();
    expect(
      h.apply({
        method: "CANCEL",
        recurrenceId: "20261109T100000",
        sequence: 1,
      })
    ).toBe("stale");
    expect(h.events()[0]?.recurrenceOverrides).toBeUndefined();
  });

  test("a CANCEL of a time the series does not make adds no occurrence", () => {
    const h = harness();
    h.apply({ rrule: true });
    const before = h.events();
    expect(h.apply({ method: "CANCEL", recurrenceId: "20261110T100000" })).toBe(
      "notOccurrence"
    );
    expect(h.events()).toEqual(before);
  });

  test("a series CANCEL keeps the event as cancelled; one for an unknown uid or from another organizer is dropped", () => {
    const h = harness();
    expect(h.apply({ method: "CANCEL" })).toBe("unknownEvent");
    h.apply({});
    expect(h.apply({ method: "CANCEL", organizer: "other@example.net" })).toBe(
      "notOrganizer"
    );
    expect(h.apply({ method: "CANCEL" })).toBe("applied");
    expect(h.events()[0]?.status).toBe("cancelled");
  });
});

const reply = (partstat: string, extra: Partial<Message> = {}): Message => ({
  attendees: [],
  lines: [`ATTENDEE;PARTSTAT=${partstat}:mailto:guest@example.net`],
  method: "REPLY",
  organizer: "me@example.org",
  ...extra,
});

const organized = () => {
  const h = harness();
  const calendarId = String(h.store.listCalendars()[0]?.id);
  h.store
    .createEvent(
      {
        calendarId,
        event: {
          duration: "PT1H",
          organizerCalendarAddress: "mailto:me@example.org",
          participants: {
            a: {
              "@type": "Participant",
              calendarAddress: "mailto:guest@example.net",
              participationStatus: "needs-action",
              roles: { attendee: true },
            },
            o: {
              "@type": "Participant",
              calendarAddress: "mailto:me@example.org",
              roles: { owner: true },
            },
          },
          recurrenceRule: { "@type": "RecurrenceRule", frequency: "weekly" },
          start: "2026-11-02T10:00:00",
          timeZone: "Europe/Berlin",
          title: "Planning",
          uid: "event-1@example.net",
        },
      },
      OWNER
    )
    .unwrap();
  h.sound();
  return h;
};

describe("received REPLY", () => {
  test("updates only that participant's reply and its schedule values, and bumps no SEQUENCE", () => {
    const h = organized();
    const sequence = h.events()[0]?.sequence;
    expect(h.apply(reply("ACCEPTED"))).toBe("applied");
    const [event] = h.events();
    expect(participant(event ?? {}, "guest@example.net")).toMatchObject({
      participationStatus: "accepted",
      scheduleSequence: 0,
      scheduleUpdated: "2026-10-01T09:00:00Z",
    });
    expect(event?.sequence).toBe(sequence);
    expect(h.apply(reply("DECLINED", { stamp: "20260930T090000Z" }))).toBe(
      "stale"
    );
    h.sound();
  });

  test("an instance REPLY patches that occurrence's override", () => {
    const h = organized();
    expect(
      h.apply(reply("DECLINED", { recurrenceId: "20261109T100000" }))
    ).toBe("applied");
    const [event] = h.events();
    expect(
      participant(event ?? {}, "guest@example.net")?.participationStatus
    ).toBe("needs-action");
    const id = Object.entries(
      (event?.participants ?? {}) as Record<string, Record<string, unknown>>
    ).find(([, p]) => p.calendarAddress === "mailto:guest@example.net")?.[0];
    expect(
      (
        (event?.recurrenceOverrides ?? {}) as Record<
          string,
          Record<string, unknown>
        >
      )["2026-11-09T10:00:00"]?.[`participants/${id}/participationStatus`]
    ).toBe("declined");
  });

  test("a REPLY for a time the series does not make, or for a single event, adds no occurrence", () => {
    const h = organized();
    const before = h.events();
    expect(
      h.apply(reply("DECLINED", { recurrenceId: "20261110T100000" }))
    ).toBe("notOccurrence");
    expect(h.events()).toEqual(before);
    const single = harness();
    single.apply({});
    expect(
      single.apply(
        reply("DECLINED", {
          organizer: "org@example.net",
          recurrenceId: "20261102T100000",
        })
      )
    ).toBe("notOccurrence");
  });

  test("a REPLY answering an older SEQUENCE than the event's is stale", () => {
    const h = organized();
    const [event] = h.events();
    const [id = ""] = h.store.listEventIds(OWNER);
    h.store
      .replaceEvent(
        id,
        {
          calendarId: String(h.store.listCalendars()[0]?.id),
          event: { ...event, title: "Planning, moved" },
        },
        OWNER
      )
      .unwrap();
    h.sound();
    expect(h.events()[0]?.sequence).toBe(1);
    expect(h.apply(reply("ACCEPTED"))).toBe("stale");
    expect(h.apply(reply("ACCEPTED", { sequence: 1 }))).toBe("applied");
  });

  test("an uninvited replier is ignored", () => {
    const h = organized();
    expect(
      h.apply(
        reply("ACCEPTED", {
          lines: ["ATTENDEE;PARTSTAT=ACCEPTED:mailto:stranger@example.net"],
        })
      )
    ).toBe("notInvited");
  });
});

describe("received-event limits", () => {
  test("a received event of 150 participants is sound; the guard holds one with no organizer to 100", () => {
    const h = harness();
    const attendees = Array.from(
      { length: 149 },
      (_, i) => `a${i}@example.net`
    );
    expect(h.apply({ attendees: ["me@example.org", ...attendees] })).toBe(
      "applied"
    );
    expect(calendarInvariants(h.db)).toEqual([]);
    h.db.run(
      `UPDATE calendar_events SET eventJson = json_remove(eventJson, '$.organizerCalendarAddress')`
    );
    expect(calendarInvariants(h.db)).toEqual([
      expect.stringContaining("is invalid"),
    ]);
  });

  test("a received event of 150 participants stays sound once an Identity takes its organizer's address", () => {
    const h = harness();
    const attendees = Array.from(
      { length: 149 },
      (_, i) => `a${i}@example.net`
    );
    expect(h.apply({ attendees: ["me@example.org", ...attendees] })).toBe(
      "applied"
    );
    h.store.createIdentity({ email: "org@example.net", name: "Org" }).unwrap();
    expect(calendarInvariants(h.db)).toEqual([]);
  });
});

describe("daily caps", () => {
  test("the 51st message from one address is refused while another address is still processed", () => {
    const h = harness();
    for (let i = 0; i < MAX_ITIP_PER_SENDER; i += 1) {
      h.apply({ uid: `u${i}@example.net` });
    }
    expect(h.apply({ uid: "late@example.net" })).toBe("capped");
    expect(
      h.apply({ organizer: "colleague@example.net", uid: "other@example.net" })
    ).toBe("applied");
    expect(h.events()).toHaveLength(MAX_ITIP_PER_SENDER + 1);
    h.clock.now += 86_400_000;
    expect(h.apply({ uid: "tomorrow@example.net" })).toBe("applied");
    expect(h.db.exec("SELECT count(*) AS n FROM itip_inbound")).toEqual([
      { n: 2 },
    ]);
  });

  test("a refusal counts against its sender only, so refusals cannot use up the Account's day", () => {
    const h = harness();
    expect(h.apply({}, { autoAdd: false })).toBe("notAdded");
    expect(
      h.db.exec("SELECT key, count FROM itip_inbound ORDER BY key")
    ).toEqual([{ count: 1, key: "org@example.net" }]);
    expect(h.store.itipCapped("org@example.net")).toBe(false);
    h.db.run(
      "UPDATE itip_inbound SET count = ? WHERE key = 'org@example.net'",
      MAX_ITIP_PER_SENDER
    );
    expect(h.store.itipCapped("org@example.net")).toBe(true);
    expect(h.store.itipCapped("colleague@example.net")).toBe(false);
  });
});
