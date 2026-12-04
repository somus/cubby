import { parseEvents, readCalendarObject } from "@cubby/calendar";
import type { JSCalendarEvent } from "@cubby/calendar";
import { describe, expect, test } from "vitest";

import { MAX_SCHEDULING_RECIPIENTS_PER_DAY } from "../src/calendars/scheduling";
import { setup } from "./helpers";

const OWNER = { owner: true } as const;

/** A store whose Identity me@example.org may send: its Address the Account's, its Domain ready. */
const scheduling = (ready = true) => {
  const harness = setup();
  const { store } = harness;
  store.writeSettings({
    ...store.settings(),
    addresses: ["me@example.org", "other@example.org"],
    sendingDomains: ready ? ["example.org"] : [],
  });
  store.createIdentity({ email: "me@example.org", name: "Me" }).unwrap();
  const calendarId = String(store.listCalendars()[0]?.id);
  const jobs = () =>
    harness.db
      .exec<{ payloadJson: string }>(
        "SELECT payloadJson FROM jobs WHERE kind = 'send' ORDER BY id"
      )
      .map(
        (row) =>
          JSON.parse(row.payloadJson) as {
            kind: string;
            mailFrom: string;
            recipients: string[];
            itip: { method: string; calendar: string; subject: string };
          }
      );
  return { ...harness, calendarId, jobs };
};

const person = (email: string, extra: Record<string, unknown> = {}) => ({
  "@type": "Participant",
  calendarAddress: `mailto:${email}`,
  roles: { attendee: true },
  ...extra,
});

const invitation = (
  attendees: string[],
  extra: Record<string, unknown> = {}
) => ({
  duration: "PT1H",
  organizerCalendarAddress: "mailto:me@example.org",
  participants: {
    o: person("me@example.org", { roles: { owner: true } }),
    ...Object.fromEntries(attendees.map((a, i) => [`a${i}`, person(a)])),
  },
  start: "2026-11-02T10:00:00",
  timeZone: "Europe/Berlin",
  title: "Planning",
  ...extra,
});

describe("outbound iTIP queued with the event change", () => {
  test("a create with sendSchedulingMessages queues one REQUEST send job in the same transaction", () => {
    const { store, calendarId, jobs, sound } = scheduling();
    sound();
    const created = store
      .createEvent(
        {
          calendarId,
          event: invitation(["a@example.net", "other@example.org"]),
        },
        OWNER,
        undefined,
        true
      )
      .unwrap();
    sound();
    const [job, ...rest] = jobs();
    expect(rest).toEqual([]);
    expect(job).toMatchObject({
      itip: {
        from: { email: "me@example.org", name: "Me" },
        method: "REQUEST",
        subject: "Invitation: Planning",
        to: ["a@example.net"],
      },
      kind: "itip",
      mailFrom: "me@example.org",
      recipients: ["a@example.net"],
    });
    const [event] = parseEvents(job?.itip.calendar ?? "") ?? [];
    expect(event?.uid).toBe(
      store.getEvents([created.id], OWNER).get(created.id)?.event.uid
    );
  });

  test("without sendSchedulingMessages, or for a draft, nothing is queued", () => {
    const { store, calendarId, jobs } = scheduling();
    const { id } = store
      .createEvent({ calendarId, event: invitation(["a@example.net"]) }, OWNER)
      .unwrap();
    store
      .createEvent(
        { calendarId, event: invitation(["b@example.net"]), isDraft: true },
        OWNER,
        undefined,
        true
      )
      .unwrap();
    store.destroyEvent(id, OWNER).unwrap();
    expect(jobs()).toEqual([]);
  });

  test("an update cancels for those taken off; a destroy cancels for all", () => {
    const { store, calendarId, jobs } = scheduling();
    const { id } = store
      .createEvent(
        { calendarId, event: invitation(["a@example.net", "b@example.net"]) },
        OWNER
      )
      .unwrap();
    const stored = store.getEvents([id], OWNER).get(id)?.event ?? {};
    store
      .replaceEvent(
        id,
        { calendarId, event: { ...stored, ...invitation(["a@example.net"]) } },
        OWNER,
        undefined,
        true
      )
      .unwrap();
    store.destroyEvent(id, OWNER, true).unwrap();
    expect(jobs().map((j) => [j.itip.method, j.recipients])).toEqual([
      ["CANCEL", ["b@example.net"]],
      ["REQUEST", ["a@example.net"]],
      ["CANCEL", ["a@example.net"]],
    ]);
  });

  test("a recipient iMIP cannot reach, or a Domain not ready, is noSupportedScheduleMethods and writes nothing", () => {
    const { store, calendarId, jobs } = scheduling();
    const event = invitation(["a@example.net"]);
    (event.participants as Record<string, unknown>).x = {
      "@type": "Participant",
      calendarAddress: "https://example.net/cal/x",
    };
    const refused = store.createEvent(
      { calendarId, event },
      OWNER,
      undefined,
      true
    );
    expect(refused.isErr() && refused.error._tag).toBe(
      "noSupportedScheduleMethods"
    );
    const unready = scheduling(false);
    const notReady = unready.store.createEvent(
      { calendarId: unready.calendarId, event: invitation(["a@example.net"]) },
      OWNER,
      undefined,
      true
    );
    expect(notReady.isErr() && notReady.error._tag).toBe(
      "noSupportedScheduleMethods"
    );
    expect([...jobs(), ...unready.jobs()]).toEqual([]);
    expect(store.listEventIds(OWNER)).toEqual([]);
  });

  test("at the origin the organizer must be given, and replyTo must name the Account's own addresses", () => {
    const { store, calendarId } = scheduling();
    const { organizerCalendarAddress: _, ...noOrganizer } = invitation([
      "a@example.net",
    ]);
    const missing = store.createEvent(
      { calendarId, event: noOrganizer },
      OWNER,
      undefined,
      true
    );
    expect(missing.isErr() && missing.error).toMatchObject({
      _tag: "invalidProperties",
      properties: ["organizerCalendarAddress"],
    });
    const foreign = store.createEvent(
      {
        calendarId,
        event: invitation(["a@example.net"], {
          replyTo: { imip: "mailto:someone@example.net" },
        }),
      },
      OWNER,
      undefined,
      true
    );
    expect(foreign.isErr() && foreign.error).toMatchObject({
      _tag: "invalidProperties",
      properties: ["replyTo"],
    });
  });

  test("RSVPs to 201 distinct organizers in a day: the 201st is rateLimit and changes nothing", () => {
    const { store, calendarId, jobs, clock, db } = scheduling();
    const reply = (n: number) => {
      const organizer = `boss${n}@example.net`;
      const event = {
        duration: "PT1H",
        organizerCalendarAddress: `mailto:${organizer}`,
        participants: {
          b: person(organizer, { roles: { owner: true } }),
          m: person("me@example.org", { participationStatus: "needs-action" }),
        },
        start: "2026-11-02T10:00:00",
        timeZone: "Europe/Berlin",
        title: `Meeting ${n}`,
        uid: `meeting-${n}@example.net`,
      };
      const { id } = store.createEvent({ calendarId, event }, OWNER).unwrap();
      const stored = store.getEvents([id], OWNER).get(id)?.event ?? {};
      const participants = stored.participants as Record<string, object>;
      return store.replaceEvent(
        id,
        {
          calendarId,
          event: {
            ...stored,
            participants: {
              ...participants,
              m: { ...participants.m, participationStatus: "accepted" },
            },
          },
        },
        OWNER,
        undefined,
        true
      );
    };
    for (let n = 1; n <= MAX_SCHEDULING_RECIPIENTS_PER_DAY; n += 1) {
      reply(n).unwrap();
    }
    const refused = reply(MAX_SCHEDULING_RECIPIENTS_PER_DAY + 1);
    expect(refused.isErr() && refused.error._tag).toBe("rateLimit");
    expect(jobs()).toHaveLength(MAX_SCHEDULING_RECIPIENTS_PER_DAY);
    expect(jobs().every((j) => j.itip.method === "REPLY")).toBe(true);
    // The next day counts afresh, and only that day's rows are kept.
    clock.now += 86_400_000;
    reply(MAX_SCHEDULING_RECIPIENTS_PER_DAY + 2).unwrap();
    expect(db.exec("SELECT count(*) AS n FROM itip_sends")).toEqual([{ n: 1 }]);
  });

  test("a change to more than 100 addresses is rateLimit", () => {
    const { store, calendarId, jobs } = scheduling();
    const many = Array.from({ length: 60 }, (_, i) => `a${i}@example.net`);
    const others = Array.from({ length: 60 }, (_, i) => `b${i}@example.net`);
    const { id } = store
      .createEvent({ calendarId, event: invitation(many) }, OWNER)
      .unwrap();
    const stored = store.getEvents([id], OWNER).get(id)?.event ?? {};
    const swapped = store.replaceEvent(
      id,
      { calendarId, event: { ...stored, ...invitation(others) } },
      OWNER,
      undefined,
      true
    );
    expect(swapped.isErr() && swapped.error._tag).toBe("rateLimit");
    expect(jobs()).toEqual([]);
  });

  test("a sharee's own per-user values send nothing; their shared change sends a REQUEST", () => {
    const { store, calendarId, jobs } = scheduling();
    const { id } = store
      .createEvent({ calendarId, event: invitation(["a@example.net"]) }, OWNER)
      .unwrap();
    const sharee = { owner: false, userId: "u2" } as const;
    const theirs = store.getEvents([id], sharee).get(id)?.event ?? {};
    store
      .replaceEvent(
        id,
        {
          calendarId,
          event: { ...theirs, color: "red", keywords: { mine: true } },
        },
        sharee,
        undefined,
        true
      )
      .unwrap();
    expect(jobs()).toEqual([]);
    store
      .replaceEvent(
        id,
        { calendarId, event: { ...theirs, title: "Moved" } },
        sharee,
        undefined,
        true
      )
      .unwrap();
    expect(jobs().map((j) => [j.itip.method, j.recipients])).toEqual([
      ["REQUEST", ["a@example.net"]],
    ]);
  });

  test("a delegate's create on a Personal Account, seeding the owner's copy, sends one REQUEST", () => {
    const { store, calendarId, jobs } = scheduling();
    const delegate = {
      owner: false,
      personalAccount: true,
      userId: "u2",
    } as const;
    store
      .createEvent(
        {
          calendarId,
          event: invitation(["a@example.net"], { color: "blue" }),
        },
        delegate,
        undefined,
        true
      )
      .unwrap();
    expect(jobs().map((j) => [j.itip.method, j.recipients])).toEqual([
      ["REQUEST", ["a@example.net"]],
    ]);
  });

  test("more than 50 recipients go out in jobs of 50", () => {
    const { store, calendarId, jobs } = scheduling();
    const many = Array.from({ length: 99 }, (_, i) => `a${i}@example.net`);
    store
      .createEvent(
        { calendarId, event: invitation(many) },
        OWNER,
        undefined,
        true
      )
      .unwrap();
    expect(jobs().map((j) => j.recipients.length)).toEqual([50, 49]);
  });

  test("hideAttendees: a message each, refused as rateLimit once their iCalendar passes 8 MiB", () => {
    const { store, calendarId, jobs } = scheduling();
    const many = Array.from({ length: 99 }, (_, i) => `a${i}@example.net`);
    store
      .createEvent(
        { calendarId, event: invitation(many, { hideAttendees: true }) },
        OWNER,
        undefined,
        true
      )
      .unwrap();
    expect(jobs()).toHaveLength(99);
    const large = store.createEvent(
      {
        calendarId,
        event: invitation(many, {
          description: "x".repeat(100_000),
          hideAttendees: true,
        }),
      },
      OWNER,
      undefined,
      true
    );
    expect(large.isErr() && large.error._tag).toBe("rateLimit");
    expect(jobs()).toHaveLength(99);
  });
});

/** An invitation from boss@example.net, as the Account's attendee answered it. */
const received = (status: string, organizer = "mailto:boss@example.net") => ({
  "@type": "Event",
  duration: "PT1H",
  organizerCalendarAddress: organizer,
  participants: {
    b: person("boss@example.net", {
      calendarAddress: organizer,
      roles: { owner: true },
    }),
    m: person("me@example.org", { participationStatus: status }),
  },
  sequence: 0,
  start: "2026-11-02T10:00:00",
  timeZone: "Europe/Berlin",
  title: "Planning",
  uid: "boss-1@example.net",
  version: "2.0",
});

const organizerStatus = (
  harness: ReturnType<typeof scheduling>,
  id: string
) => {
  const participants = harness.store.getEvents([id], OWNER).get(id)?.event
    .participants as Record<string, { scheduleStatus?: string[] }> | undefined;
  return participants?.b?.scheduleStatus;
};

/** The resource as a CalDAV PUT writes it: created at `x.ics`, then each status over it. */
const put = (
  harness: ReturnType<typeof scheduling>,
  statuses: string[],
  organizer?: string,
  forceReply = false
) => {
  const { store, calendarId } = harness;
  let id: string | null = null;
  harness.sound();
  for (const status of statuses) {
    const before =
      id === null ? undefined : store.getEvents([id], OWNER).get(id)?.event;
    store
      .writeEventResource(
        calendarId,
        {
          destroy: [],
          href: "x.ics",
          writes: [
            {
              event: received(status, organizer),
              id,
              ...(before ? { before } : {}),
            },
          ],
        },
        { forceReply }
      )
      .unwrap();
    harness.sound();
    id ??= String(store.eventHolder("boss-1@example.net")?.id);
  }
  return id ?? "";
};

describe("a CalDAV write schedules, never refused (ADR 0063)", () => {
  test("an attendee's change of status queues a REPLY to the organizer", () => {
    const harness = scheduling();
    put(harness, ["needs-action", "accepted"]);
    expect(harness.jobs()).toMatchObject([
      {
        itip: { method: "REPLY", subject: "Accepted: Planning" },
        recipients: ["boss@example.net"],
      },
    ]);
  });

  test("an unchanged status sends nothing, unless SCHEDULE-FORCE-SEND=REPLY", () => {
    const harness = scheduling();
    put(harness, ["accepted", "accepted"]);
    expect(harness.jobs()).toHaveLength(1);
    const forced = scheduling();
    put(forced, ["accepted", "accepted"], undefined, true);
    expect(forced.jobs()).toHaveLength(2);
  });

  test.each(["client", "none"])(
    "no REPLY when the organizer's SCHEDULE-AGENT is %s (RFC 6638 §7.1)",
    (agent) => {
      const harness = scheduling();
      const { store, calendarId } = harness;
      const unscheduled = (status: string) => {
        const event = received(status);
        return {
          ...event,
          participants: {
            ...event.participants,
            b: { ...event.participants.b, scheduleAgent: agent },
          },
        };
      };
      let id: string | null = null;
      for (const status of ["needs-action", "accepted"]) {
        const before =
          id === null ? undefined : store.getEvents([id], OWNER).get(id)?.event;
        store
          .writeEventResource(
            calendarId,
            {
              destroy: [],
              href: "x.ics",
              writes: [
                {
                  event: unscheduled(status),
                  id,
                  ...(before ? { before } : {}),
                },
              ],
            },
            { forceReply: false }
          )
          .unwrap();
        id ??= String(store.eventHolder("boss-1@example.net")?.id);
      }
      expect(harness.jobs()).toEqual([]);
      expect(organizerStatus(harness, id ?? "")).toBeUndefined();
    }
  );

  test("a DELETE after accepting declines", () => {
    const harness = scheduling();
    const id = put(harness, ["accepted"]);
    harness.store
      .writeEventResource(
        harness.calendarId,
        { destroy: [id], writes: [] },
        { forceReply: false }
      )
      .unwrap();
    expect(harness.jobs().map((job) => job.itip.subject)).toEqual([
      "Accepted: Planning",
      "Declined: Planning",
    ]);
  });

  test("a plain event and a MOVE send nothing; the Account's own invitation sends its REQUEST", () => {
    const harness = scheduling();
    const { store, calendarId } = harness;
    const moved = put(harness, ["accepted"]);
    const own = {
      ...invitation(["a@example.net"]),
      "@type": "Event",
      uid: "own@example.org",
      version: "2.0",
    };
    const {
      participants: _,
      organizerCalendarAddress: __,
      ...plain
    } = {
      ...own,
      uid: "plain@example.org",
    };
    for (const event of [own, plain]) {
      store
        .writeEventResource(
          calendarId,
          { destroy: [], writes: [{ event, id: null }] },
          { forceReply: false }
        )
        .unwrap();
    }
    const other = store.createCalendar({ name: "Other" }).unwrap();
    store
      .writeEventResource(other, {
        destroy: [],
        writes: [
          {
            event: store.getEvents([moved], OWNER).get(moved)?.event ?? {},
            id: moved,
          },
        ],
      })
      .unwrap();
    expect(harness.jobs().map((job) => job.itip.method)).toEqual([
      "REPLY",
      "REQUEST",
    ]);
  });

  test("a REPLY that cannot go is stored anyway, its organizer marked 5.3, or 3.7 for no mailto:", () => {
    const unready = scheduling(false);
    const id = put(unready, ["needs-action", "accepted"]);
    expect(unready.jobs()).toEqual([]);
    expect(organizerStatus(unready, id)).toEqual(["5.3"]);
    const elsewhere = scheduling();
    const other = put(elsewhere, ["needs-action", "declined"], "urn:x:boss");
    expect(elsewhere.jobs()).toEqual([]);
    expect(organizerStatus(elsewhere, other)).toEqual(["3.7"]);
  });
});

/** A calendar object resource as Apple's Calendar writes one it organizes (iOS 27.2). */
const appleEvent = ({
  alarm = false,
  attendees = ["bob@example.net", "carol@example.net"],
  exdate,
  hour = 10,
  sequence = 0,
  stamp = "20261201T090000Z",
}: {
  alarm?: boolean;
  attendees?: string[];
  exdate?: string;
  hour?: number;
  sequence?: number;
  stamp?: string;
} = {}): JSCalendarEvent => {
  const read = readCalendarObject(
    [
      "BEGIN:VCALENDAR",
      "VERSION:2.0",
      "PRODID:-//Apple Inc.//iPhone OS 27.2//EN",
      "BEGIN:VEVENT",
      "ATTENDEE;CN=Me;CUTYPE=INDIVIDUAL;EMAIL=me@example.org;PARTSTAT=ACCEPTED;ROLE=CHAIR:mailto:me@example.org",
      ...attendees.map(
        (a) =>
          `ATTENDEE;CUTYPE=INDIVIDUAL;EMAIL=${a};PARTSTAT=NEEDS-ACTION;ROLE=REQ-PARTICIPANT;RSVP=TRUE:mailto:${a}`
      ),
      "CREATED:20261201T090000Z",
      `DTSTART;TZID=Europe/Berlin:20261210T${hour}0000`,
      `DTEND;TZID=Europe/Berlin:20261210T${hour + 1}0000`,
      `DTSTAMP:${stamp}`,
      `LAST-MODIFIED:${stamp}`,
      ...(exdate === undefined ? [] : [`EXDATE;TZID=Europe/Berlin:${exdate}`]),
      "ORGANIZER;CN=Me;EMAIL=me@example.org:mailto:me@example.org",
      "RRULE:FREQ=WEEKLY;COUNT=4",
      `SEQUENCE:${sequence}`,
      "SUMMARY:Planning",
      "TRANSP:OPAQUE",
      "UID:apple-1@example.org",
      `X-APPLE-TRAVEL-ADVISORY-BEHAVIOR:${alarm ? "DISABLED" : "AUTOMATIC"}`,
      ...(alarm
        ? [
            "BEGIN:VALARM",
            "ACTION:NONE",
            "TRIGGER;VALUE=DATE-TIME:19760401T005545Z",
            "X-APPLE-DEFAULT-ALARM:TRUE",
            "END:VALARM",
          ]
        : []),
      "END:VEVENT",
      "END:VCALENDAR",
      "",
    ].join("\r\n")
  );
  if (!("events" in read) || read.events[0] === undefined) {
    throw new Error("unreadable");
  }
  return read.events[0];
};

/** The resource a PUT of `event` writes over the row `id`, or a DELETE (null) of it. */
const resourceOf = (
  store: ReturnType<typeof scheduling>["store"],
  event: JSCalendarEvent | null,
  id: string | null
) => {
  if (event === null) {
    return { destroy: id === null ? [] : [id], writes: [] };
  }
  const before =
    id === null ? undefined : store.getEvents([id], OWNER).get(id)?.event;
  return {
    destroy: [],
    href: "apple-1.ics",
    writes: [{ event, id, ...(before ? { before } : {}) }],
  };
};

/** Each PUT of the resource, or its DELETE (null), as its own transaction; returns its id. */
const writes = (
  harness: ReturnType<typeof scheduling>,
  events: (JSCalendarEvent | null)[],
  forceRequest?: ReadonlySet<string>
) => {
  const { store, calendarId } = harness;
  let id: string | null = null;
  for (const event of events) {
    store
      .writeEventResource(
        calendarId,
        resourceOf(store, event, id),
        forceRequest ? { forceRequest } : {}
      )
      .unwrap();
    id ??= String(store.eventHolder("apple-1@example.org")?.id);
  }
  return id ?? "";
};
const sent = (harness: ReturnType<typeof scheduling>) =>
  harness.jobs().map((job) => [job.itip.method, job.recipients]);

describe("a CalDAV write at the origin sends REQUEST and CANCEL (ADR 0063)", () => {
  test("a create invites the attendees, never the organizer's own ATTENDEE line", () => {
    const harness = scheduling();
    writes(harness, [appleEvent()]);
    expect(sent(harness)).toEqual([
      ["REQUEST", ["bob@example.net", "carol@example.net"]],
    ]);
  });

  test("a new time sends a REQUEST at the SEQUENCE the client raised, not raised again", () => {
    const harness = scheduling();
    const id = writes(harness, [
      appleEvent(),
      appleEvent({ hour: 11, sequence: 1 }),
    ]);
    expect(sent(harness).map(([method]) => method)).toEqual([
      "REQUEST",
      "REQUEST",
    ]);
    expect(harness.jobs()[1]?.itip.calendar).toContain("SEQUENCE:1\r\n");
    expect(harness.store.getEvents([id], OWNER).get(id)?.event.sequence).toBe(
      1
    );
  });

  test("an alarm, X-APPLE-*, DTSTAMP and LAST-MODIFIED alone send nothing and raise no SEQUENCE", () => {
    const harness = scheduling();
    const id = writes(harness, [
      appleEvent(),
      appleEvent({ alarm: true, stamp: "20261202T120000Z" }),
    ]);
    expect(sent(harness)).toHaveLength(1);
    expect(harness.store.getEvents([id], OWNER).get(id)?.event.sequence).toBe(
      0
    );
  });

  test("an attendee taken off is sent a CANCEL alone", () => {
    const harness = scheduling();
    writes(harness, [
      appleEvent(),
      appleEvent({ attendees: ["bob@example.net"], sequence: 1 }),
    ]);
    expect(sent(harness)).toEqual([
      ["REQUEST", ["bob@example.net", "carol@example.net"]],
      ["CANCEL", ["carol@example.net"]],
      ["REQUEST", ["bob@example.net"]],
    ]);
  });

  test("a DELETE cancels for all; an EXDATE cancels that instance for all", () => {
    const deleted = scheduling();
    writes(deleted, [appleEvent(), null]);
    expect(sent(deleted)[1]).toEqual([
      "CANCEL",
      ["bob@example.net", "carol@example.net"],
    ]);
    const excluded = scheduling();
    writes(excluded, [
      appleEvent(),
      appleEvent({ exdate: "20261217T100000", sequence: 1 }),
    ]);
    const [, cancel, ...rest] = excluded.jobs();
    expect(rest).toEqual([]);
    expect(cancel?.itip.method).toBe("CANCEL");
    expect(cancel?.recipients).toEqual([
      "bob@example.net",
      "carol@example.net",
    ]);
    expect(cancel?.itip.calendar).toContain(
      "RECURRENCE-ID;TZID=Europe/Berlin:20261217T100000"
    );
  });

  test("SCHEDULE-FORCE-SEND=REQUEST sends that attendee a REQUEST though nothing changed", () => {
    const harness = scheduling();
    writes(
      harness,
      [appleEvent(), appleEvent()],
      new Set(["mailto:carol@example.net"])
    );
    expect(sent(harness)).toEqual([
      ["REQUEST", ["bob@example.net", "carol@example.net"]],
      ["REQUEST", ["carol@example.net"]],
    ]);
  });

  test("recipients that cannot be sent to are marked 5.3 and the write is stored", () => {
    const harness = scheduling(false);
    const id = writes(harness, [appleEvent()]);
    expect(harness.jobs()).toEqual([]);
    const participants = harness.store.getEvents([id], OWNER).get(id)?.event
      .participants as Record<
      string,
      { email?: string; scheduleStatus?: string[] }
    >;
    expect(
      Object.fromEntries(
        Object.values(participants).map((p) => [p.email, p.scheduleStatus])
      )
    ).toEqual({
      "bob@example.net": ["5.3"],
      "carol@example.net": ["5.3"],
      "me@example.org": undefined,
    });
  });
});
