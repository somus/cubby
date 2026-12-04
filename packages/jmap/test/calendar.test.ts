import { describe, expect, it } from "vitest";

import { account, call, config, field, ok, request } from "./harness";

type Objects = Record<string, Record<string, unknown>>;

const rights = (writes: boolean, mayDelete: boolean) => ({
  mayDelete,
  mayRSVP: writes,
  mayReadFreeBusy: true,
  mayReadItems: true,
  mayShare: false,
  mayUpdatePrivate: writes,
  mayWriteAll: writes,
  mayWriteOwn: writes,
});

const event = (calendarId: string, extra: Record<string, unknown> = {}) => ({
  calendarIds: { [calendarId]: true },
  duration: "PT1H",
  showWithoutTime: false,
  start: "2024-05-06T10:00:00",
  timeZone: "Etc/UTC",
  title: "Weekly Meeting",
  version: "2.0",
  ...extra,
});

const created = async (
  a: ReturnType<typeof account>,
  object: Record<string, unknown>,
  type = "CalendarEvent"
) => {
  const set = await ok(a, `${type}/set`, { create: { x: object } });
  const id = (set.created as Objects | null)?.x?.id;
  if (typeof id !== "string") {
    throw new TypeError(JSON.stringify(set.notCreated));
  }
  return id;
};

const defaultCalendar = async (a: ReturnType<typeof account>) =>
  String(((await field(a, "Calendar/get", {}, "list")) as Objects[])[0]?.id);

describe("Calendar", () => {
  it("lists the default Calendar with its rights; nothing is shared", async () => {
    const a = account();
    expect(await field(a, "Calendar/get", {}, "list")).toEqual([
      {
        color: null,
        defaultAlertsWithTime: null,
        defaultAlertsWithoutTime: null,
        description: null,
        id: expect.any(String),
        includeInAvailability: "all",
        isDefault: true,
        isSubscribed: true,
        isVisible: true,
        myRights: rights(true, false),
        name: "Calendar",
        shareWith: null,
        sortOrder: 0,
        timeZone: null,
      },
    ]);
    const reader = account("a2", "reader");
    expect(
      await field(reader, "Calendar/get", { properties: ["myRights"] }, "list")
    ).toEqual([{ id: expect.any(String), myRights: rights(false, false) }]);
    expect(
      await call(reader, "Calendar/set", { create: { c: { name: "x" } } })
    ).toMatchObject(["error", { type: "accountReadOnly" }]);
  });

  it("creates with defaults reported, refuses a missing name or a share, updates and destroys", async () => {
    const a = account();
    const set = await ok(a, "Calendar/set", {
      create: {
        bad: { color: "#aabbcc" },
        cal: { color: "#ff0000", name: "Colorful" },
        shared: { name: "S", shareWith: { p: { mayReadItems: true } } },
      },
    });
    expect((set.notCreated as Objects).bad?.type).toBe("invalidProperties");
    expect((set.notCreated as Objects).shared?.type).toBe("forbidden");
    const id = (set.created as Objects).cal?.id as string;
    expect((set.created as Objects).cal).toMatchObject({
      isDefault: false,
      isVisible: true,
      sortOrder: 0,
    });
    const { state } = await ok(a, "Calendar/get", { ids: [] });
    await ok(a, "Calendar/set", {
      update: { [id]: { color: "#00ff00", isDefault: false, name: "Renamed" } },
    });
    expect(
      await field(
        a,
        "Calendar/get",
        { ids: [id], properties: ["name", "color"] },
        "list"
      )
    ).toEqual([{ color: "#00ff00", id, name: "Renamed" }]);
    expect(
      await ok(a, "Calendar/changes", { sinceState: state })
    ).toMatchObject({ updated: [id] });
    const unknown = await ok(a, "Calendar/set", {
      destroy: ["notarealid"],
      update: { notarealid: { name: "x" } },
    });
    expect(unknown).toMatchObject({
      notDestroyed: { notarealid: { type: "notFound" } },
      notUpdated: { notarealid: { type: "notFound" } },
    });
  });

  it("refuses to destroy a Calendar with events unless asked, and then destroys them", async () => {
    const a = account();
    const calendarId = await created(a, { name: "Doomed" }, "Calendar");
    const eventId = await created(a, event(calendarId));
    expect(
      await ok(a, "Calendar/set", { destroy: [calendarId] })
    ).toMatchObject({
      notDestroyed: { [calendarId]: { type: "calendarHasEvent" } },
    });
    expect(
      await ok(a, "Calendar/set", {
        destroy: [calendarId],
        onDestroyRemoveEvents: true,
      })
    ).toMatchObject({
      destroyed: [calendarId],
    });
    expect(await ok(a, "CalendarEvent/get", { ids: [eventId] })).toMatchObject({
      notFound: [eventId],
    });
  });

  it("moves the default with onSuccessSetIsDefault, reporting both", async () => {
    const a = account();
    const first = await defaultCalendar(a);
    const set = await ok(a, "Calendar/set", {
      create: { n: { name: "New" } },
      onSuccessSetIsDefault: "#n",
    });
    expect((set.created as Objects).n).toMatchObject({
      isDefault: true,
      myRights: rights(true, false),
    });
    expect((set.updated as Objects)[first]).toMatchObject({ isDefault: false });
  });
});

describe("CalendarEvent", () => {
  it("creates an event and returns it with JMAP's own properties", async () => {
    const a = account();
    const calendarId = await defaultCalendar(a);
    const set = await ok(a, "CalendarEvent/set", {
      create: {
        e1: event(calendarId, {
          description: null,
          timeZone: "America/New_York",
        }),
      },
    });
    const e1 = (set.created as Objects).e1 ?? {};
    expect(e1).toMatchObject({
      "@type": "Event",
      id: expect.any(String),
      isOrigin: true,
    });
    const [got] = (await field(
      a,
      "CalendarEvent/get",
      { ids: [e1.id] },
      "list"
    )) as Objects[];
    expect(got).toMatchObject({
      calendarIds: { [calendarId]: true },
      duration: "PT1H",
      id: e1.id,
      isDraft: false,
      isOrigin: true,
      start: "2024-05-06T10:00:00",
      timeZone: "America/New_York",
      useDefaultAlerts: false,
    });
    expect(got).not.toHaveProperty("utcStart");
    expect(
      await field(
        a,
        "CalendarEvent/get",
        { ids: [e1.id], properties: ["utcStart", "utcEnd", "title"] },
        "list"
      )
    ).toEqual([
      {
        id: e1.id,
        title: "Weekly Meeting",
        utcEnd: "2024-05-06T15:00:00Z",
        utcStart: "2024-05-06T14:00:00Z",
      },
    ]);
  });

  it("refuses two calendars, a missing one, method and attachments by blobId", async () => {
    const a = account();
    const calendarId = await defaultCalendar(a);
    const other = await created(a, { name: "Other" }, "Calendar");
    const set = await ok(a, "CalendarEvent/set", {
      create: {
        attach: event(calendarId, {
          links: { l: { blobId: "B1", rel: "enclosure" } },
        }),
        method: event(calendarId, { method: "request" }),
        none: event(calendarId, { calendarIds: {} }),
        two: event(calendarId, {
          calendarIds: { [calendarId]: true, [other]: true },
        }),
      },
    });
    expect(set.notCreated).toMatchObject({
      attach: { properties: ["links"], type: "invalidProperties" },
      method: { properties: ["method"] },
      none: { properties: ["calendarIds"] },
      two: { properties: ["calendarIds"] },
    });
  });

  it("patches pointers, keeps state moving, and refuses a prototype path", async () => {
    const a = account();
    const calendarId = await defaultCalendar(a);
    const id = await created(
      a,
      event(calendarId, {
        locations: { room0: { name: "Original Room" } },
        recurrenceOverrides: { "2024-05-27T10:00:00": { title: "last" } },
        recurrenceRule: { count: 4, frequency: "weekly" },
      })
    );
    const { state } = await ok(a, "CalendarEvent/get", { ids: [] });
    const set = await ok(a, "CalendarEvent/set", {
      update: {
        [id]: {
          "locations/room1": { name: "Conference Room 1" },
          "recurrenceOverrides/2024-05-20T10:00:00": { excluded: true },
          start: "2024-05-06T14:30:00",
        },
      },
    });
    expect((set.updated as Objects)[id]).toMatchObject({ sequence: 1 });
    const [got] = (await field(
      a,
      "CalendarEvent/get",
      { ids: [id] },
      "list"
    )) as Objects[];
    expect(got?.locations).toEqual({
      room0: { name: "Original Room" },
      room1: { name: "Conference Room 1" },
    });
    expect(
      await ok(a, "CalendarEvent/changes", { sinceState: state })
    ).toMatchObject({ updated: [id] });
    expect(
      await ok(a, "CalendarEvent/set", {
        update: { [id]: { "keywords/__proto__": true } },
      })
    ).toMatchObject({ notUpdated: { [id]: { type: "invalidPatch" } } });
  });

  it("reads, updates and destroys an occurrence by its synthetic id", async () => {
    const a = account();
    const calendarId = await defaultCalendar(a);
    const id = await created(
      a,
      event(calendarId, {
        participants: {
          p1: { calendarAddress: "mailto:x@example.com", name: "X" },
        },
        recurrenceRule: { frequency: "weekly" },
      })
    );
    const synthetic = `${id}_20240513T100000`;
    const [one] = (await field(
      a,
      "CalendarEvent/get",
      { ids: [synthetic, `${id}_20240514T100000`, "h333333"] },
      "list"
    )) as Objects[];
    expect(one).toMatchObject({
      baseEventId: id,
      id: synthetic,
      recurrenceId: "2024-05-13T10:00:00",
      start: "2024-05-13T10:00:00",
    });
    expect(one).not.toHaveProperty("recurrenceRule");
    expect(
      await field(
        a,
        "CalendarEvent/get",
        { ids: [synthetic], properties: ["recurrenceRule", "start"] },
        "list"
      )
    ).toEqual([
      { id: synthetic, recurrenceRule: null, start: "2024-05-13T10:00:00" },
    ]);
    // Bulwark's probe: an empty patch of an id that cannot exist is notFound.
    expect(
      await ok(a, "CalendarEvent/set", { update: { h333333: {} } })
    ).toMatchObject({
      notUpdated: { h333333: { type: "notFound" } },
    });
    await ok(a, "CalendarEvent/set", {
      update: {
        [synthetic]: {
          "participants/p1/participationStatus": "accepted",
          title: "Special",
        },
      },
    });
    const [base] = (await field(
      a,
      "CalendarEvent/get",
      { ids: [id], properties: ["recurrenceOverrides"] },
      "list"
    )) as Objects[];
    expect(base?.recurrenceOverrides).toEqual({
      "2024-05-13T10:00:00": {
        "participants/p1/participationStatus": "accepted",
        title: "Special",
      },
    });
    await ok(a, "CalendarEvent/set", { destroy: [`${id}_20240520T100000`] });
    const [after] = (await field(
      a,
      "CalendarEvent/get",
      { ids: [id], properties: ["recurrenceOverrides"] },
      "list"
    )) as Objects[];
    expect(after?.recurrenceOverrides).toMatchObject({
      "2024-05-20T10:00:00": { excluded: true },
    });
    expect(
      await ok(a, "CalendarEvent/get", { ids: [`${id}_20240520T100000`] })
    ).toMatchObject({
      notFound: [`${id}_20240520T100000`],
    });
    expect(
      await ok(a, "CalendarEvent/set", {
        update: { [synthetic]: { recurrenceRule: null } },
      })
    ).toMatchObject({
      notUpdated: { [synthetic]: { type: "invalidProperties" } },
    });
    const later = `${id}_20240527T100000`;
    expect(
      await ok(a, "CalendarEvent/set", {
        update: {
          [later]: { "locations/__proto__/name": "x" },
          [synthetic]: { isOrigin: false },
        },
      })
    ).toMatchObject({
      notUpdated: {
        [later]: { type: "invalidPatch" },
        [synthetic]: { properties: ["isOrigin"], type: "invalidProperties" },
      },
    });
  });

  it("sends iTIP through the store: a Bulwark RSVP queues exactly one REPLY", async () => {
    const a = account();
    a.store.writeSettings({
      ...a.store.settings(),
      addresses: ["me@example.org"],
      sendingDomains: ["example.org"],
    });
    a.store.createIdentity({ email: "me@example.org", name: "Me" }).unwrap();
    const calendarId = await defaultCalendar(a);
    const replies = () =>
      a.db
        .exec<{ payloadJson: string }>(
          "SELECT payloadJson FROM jobs WHERE kind = 'send'"
        )
        .map((row) => JSON.parse(row.payloadJson) as Record<string, unknown>);
    // Bulwark's banner import of an invitation: sendSchedulingMessages false.
    const id = await created(
      a,
      event(calendarId, {
        organizerCalendarAddress: "mailto:boss@example.net",
        participants: {
          b: {
            calendarAddress: "mailto:boss@example.net",
            roles: { owner: true },
          },
          m: {
            calendarAddress: "mailto:me@example.org",
            participationStatus: "needs-action",
            roles: { attendee: true },
          },
          u: { calendarAddress: "https://example.net/u" },
        },
      })
    );
    const set = await ok(a, "CalendarEvent/set", {
      sendSchedulingMessages: true,
      update: { [id]: { "participants/m/participationStatus": "accepted" } },
    });
    expect(set.updated).toHaveProperty(id);
    expect(replies()).toMatchObject([
      {
        itip: { method: "REPLY", to: ["boss@example.net"] },
        kind: "itip",
        recipients: ["boss@example.net"],
      },
    ]);
    // At the origin, a participant iMIP cannot reach is noSupportedScheduleMethods.
    const refused = await ok(a, "CalendarEvent/set", {
      create: {
        invite: event(calendarId, {
          organizerCalendarAddress: "mailto:me@example.org",
          participants: { p: { calendarAddress: "https://example.net/p" } },
        }),
      },
      sendSchedulingMessages: true,
    });
    expect(refused.notCreated).toMatchObject({
      invite: { type: "noSupportedScheduleMethods" },
    });
    expect(replies()).toHaveLength(1);
  });

  it("translates utcStart into start in the Calendar's time zone", async () => {
    const a = account();
    const calendarId = await created(
      a,
      { name: "Paris", timeZone: "Europe/Paris" },
      "Calendar"
    );
    const set = await ok(a, "CalendarEvent/set", {
      create: {
        u: {
          calendarIds: { [calendarId]: true },
          title: "x",
          utcEnd: "2024-07-01T09:30:00Z",
          utcStart: "2024-07-01T08:00:00Z",
        },
      },
    });
    expect((set.created as Objects).u).toMatchObject({
      timeZone: "Europe/Paris",
    });
    const [got] = (await field(
      a,
      "CalendarEvent/get",
      { ids: [(set.created as Objects).u?.id] },
      "list"
    )) as Objects[];
    expect(got).toMatchObject({
      duration: "PT1H30M",
      start: "2024-07-01T10:00:00",
      timeZone: "Europe/Paris",
    });
    const id = String((set.created as Objects).u?.id);
    const update = await ok(a, "CalendarEvent/set", {
      update: {
        [id]: { utcStart: "2024-07-01T09:00:00Z" },
      },
    });
    expect(update.updated).toHaveProperty(id);
    expect(
      await ok(a, "CalendarEvent/set", {
        update: {
          [id]: {
            start: "2024-07-01T12:00:00",
            utcStart: "2024-07-01T13:00:00Z",
          },
        },
      })
    ).toMatchObject({
      notUpdated: {
        [id]: { properties: ["utcStart"], type: "invalidProperties" },
      },
    });
    const [moved] = (await field(
      a,
      "CalendarEvent/get",
      { ids: [id], properties: ["start", "duration", "utcStart"] },
      "list"
    )) as Objects[];
    expect(moved).toEqual({
      duration: "PT1H30M",
      id,
      start: "2024-07-01T11:00:00",
      utcStart: "2024-07-01T09:00:00Z",
    });
  });

  it("translates utcStart in the Account's time zone when the Calendar has none", async () => {
    const a = account();
    const calendarId = await created(a, { name: "Plain" }, "Calendar");
    const create = (key: string) =>
      ok(a, "CalendarEvent/set", {
        create: {
          [key]: {
            calendarIds: { [calendarId]: true },
            title: "x",
            utcStart: "2024-07-01T08:00:00Z",
          },
        },
      });
    const plain = await create("u");
    expect((plain.created as Objects).u).toMatchObject({
      timeZone: "Etc/UTC",
    });
    a.store.writeSettings({ ...a.store.settings(), timeZone: "Asia/Kolkata" });
    const set = await create("k");
    expect((set.created as Objects).k).toMatchObject({
      timeZone: "Asia/Kolkata",
    });
    const [got] = (await field(
      a,
      "CalendarEvent/get",
      { ids: [(set.created as Objects).k?.id], properties: ["start"] },
      "list"
    )) as Objects[];
    expect(got).toMatchObject({ start: "2024-07-01T13:30:00" });
  });
});

describe("CalendarEvent/changes for a sharee", () => {
  it("reports a secret event as destroyed, never created or updated", async () => {
    const owner = account();
    const sharee = {
      ...owner,
      binding: { ...owner.binding, subscriber: "u2" },
    };
    const calendarId = await defaultCalendar(owner);
    const { state } = await ok(owner, "CalendarEvent/get", { ids: [] });
    const shown = await created(owner, event(calendarId, { uid: "shown" }));
    const secret = await created(
      owner,
      event(calendarId, { privacy: "secret", uid: "secret" })
    );
    expect(
      await ok(sharee, "CalendarEvent/changes", { sinceState: state })
    ).toMatchObject({ created: [shown], destroyed: [secret], updated: [] });
    expect(
      await ok(owner, "CalendarEvent/changes", { sinceState: state })
    ).toMatchObject({ created: [shown, secret], destroyed: [] });
  });
});

describe("ParticipantIdentity and CalendarEventNotification", () => {
  it("derives identities from Identities and keeps a default per User; refuses edits", async () => {
    const a = account();
    const first = a.store
      .createIdentity({ email: "me@example.org", name: "Me" })
      .unwrap();
    const second = a.store
      .createIdentity({ email: "alias@example.org", name: "Alias" })
      .unwrap();
    expect(await field(a, "ParticipantIdentity/get", {}, "list")).toEqual([
      {
        calendarAddress: "mailto:me@example.org",
        id: first,
        isDefault: true,
        name: "Me",
      },
      {
        calendarAddress: "mailto:alias@example.org",
        id: second,
        isDefault: false,
        name: "Alias",
      },
    ]);
    const set = await ok(a, "ParticipantIdentity/set", {
      onSuccessSetIsDefault: second,
    });
    expect(set.updated).toEqual({
      [first]: { isDefault: false },
      [second]: { isDefault: true },
    });
    expect(
      await ok(a, "ParticipantIdentity/set", {
        create: { c: { calendarAddress: "mailto:x@example.org" } },
      })
    ).toMatchObject({ notCreated: { c: { type: "forbidden" } } });
  });

  it("makes no notification of the owner's own changes", async () => {
    const a = account();
    const response = await request(a, [
      [
        "CalendarEventNotification/query",
        { accountId: a.id, sort: [{ property: "created" }] },
        "q",
      ],
      ["CalendarEventNotification/get", { accountId: a.id, ids: ["n1"] }, "g"],
      [
        "CalendarEventNotification/set",
        { accountId: a.id, destroy: ["n1"] },
        "s",
      ],
    ]);
    expect(
      response.methodResponses.map(([name, args]) => [
        name,
        args.ids ?? args.notFound ?? args.notDestroyed,
      ])
    ).toEqual([
      ["CalendarEventNotification/query", []],
      ["CalendarEventNotification/get", ["n1"]],
      [
        "CalendarEventNotification/set",
        { n1: expect.objectContaining({ type: "notFound" }) },
      ],
    ]);
    // A create beside a destroy is refused too, not dropped.
    expect(
      await ok(a, "CalendarEventNotification/set", {
        create: { c: {} },
        destroy: ["n1"],
        update: { n2: {} },
      })
    ).toMatchObject({
      notCreated: { c: { type: "forbidden" } },
      notDestroyed: { n1: { type: "notFound" } },
      notUpdated: { n2: { type: "forbidden" } },
    });
  });
});

describe("CalendarEvent/parse", () => {
  it("parses an iCalendar blob under either capability, and lists what it cannot", async () => {
    const a = account();
    const blobId = a.recordUpload(
      [
        "BEGIN:VCALENDAR",
        "METHOD:REQUEST",
        "BEGIN:VEVENT",
        "UID:invite@example.com",
        "DTSTART;TZID=Pacific Standard Time:20240610T090000",
        "DURATION:PT1H",
        "SUMMARY:Invite",
        "ORGANIZER:mailto:boss@example.com",
        "END:VEVENT",
        "END:VCALENDAR",
      ].join("\r\n")
    );
    const junk = a.recordUpload("not a calendar");
    const result = await ok(a, "CalendarEvent/parse", {
      blobIds: [blobId, junk, "unotthere"],
      properties: ["id", "title", "start", "timeZone", "method"],
    });
    expect(result).toEqual({
      accountId: a.id,
      notFound: ["unotthere"],
      notParsable: [junk],
      parsed: {
        [blobId]: [
          {
            id: null,
            method: "request",
            start: "2024-06-10T09:00:00",
            timeZone: "America/Los_Angeles",
            title: "Invite",
          },
        ],
      },
    });
    const without = await request(
      a,
      [["CalendarEvent/parse", { accountId: a.id, blobIds: [blobId] }, "p"]],
      { using: ["urn:ietf:params:jmap:core", "urn:ietf:params:jmap:mail"] }
    );
    expect(without.methodResponses[0]?.[1]).toMatchObject({
      type: "unknownMethod",
    });
  });

  it("counts each parsed blob against the Response budget, and stops past it", async () => {
    const a = account();
    const ics = (uid: string) =>
      a.recordUpload(
        [
          "BEGIN:VCALENDAR",
          "BEGIN:VEVENT",
          `UID:${uid}`,
          "DTSTART:20240610T090000Z",
          `SUMMARY:${"x".repeat(2000)}`,
          "END:VEVENT",
          "END:VCALENDAR",
        ].join("\r\n")
      );
    const blobIds = [ics("one"), ics("two")];
    const calls: [string, Record<string, unknown>, string][] = [
      ["CalendarEvent/parse", { accountId: a.id, blobIds }, "p"],
    ];
    const whole = await request(a, calls);
    const bytes = Buffer.byteLength(JSON.stringify(whole.methodResponses));
    const short = await request(a, calls, {
      config: config({ responseBudget: bytes - 1000 }),
    });
    expect(whole.methodResponses[0]?.[0]).toBe("CalendarEvent/parse");
    expect(short.methodResponses[0]).toMatchObject([
      "error",
      { type: "requestTooLarge" },
      "p",
    ]);
  });
});
