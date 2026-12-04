import { openNodeDb } from "@cubby/sql/node";
import { describe, expect, test } from "vitest";

import { MAX_EVENTS } from "../src/calendars/calendar-events";
import { eventQueryHits } from "../src/calendars/calendar-query";
import { MAX_CALENDARS } from "../src/calendars/calendars";
import type { CHANGE_TYPES } from "../src/core/migrations";
import { migrate } from "../src/core/migrations";
import { verifyInvariants } from "../src/invariants/invariants";
import { AccountStore } from "../src/store";
import { setup } from "./helpers";

const OWNER = { owner: true } as const;
const SHAREE = { owner: false, userId: "sharee" } as const;

const changesAt = (
  db: ReturnType<typeof setup>["db"],
  changeId: number,
  type: string
) =>
  db.exec(
    "SELECT objectId, op FROM changes WHERE type = ? AND changeId = ? ORDER BY objectId",
    type,
    changeId
  );

const event = (extra: Record<string, unknown> = {}) => ({
  duration: "PT1H",
  start: "2026-10-05T09:00:00",
  timeZone: "Europe/Berlin",
  title: "Planning",
  ...extra,
});

describe("calendars", () => {
  test("a new Account gets one default Calendar, created with its Mailboxes", () => {
    const { store, db, counter } = setup();
    const [calendar] = store.listCalendars();
    expect(store.listCalendars()).toEqual([
      {
        color: null,
        defaultAlertsWithTime: null,
        defaultAlertsWithoutTime: null,
        description: null,
        id: calendar?.id,
        includeInAvailability: "all",
        isDefault: true,
        isSubscribed: true,
        isVisible: true,
        name: "Calendar",
        sortOrder: 0,
        timeZone: null,
      },
    ]);
    expect(changesAt(db, counter(), "Calendar")).toEqual([
      { objectId: calendar?.id, op: "created" },
    ]);
  });

  test("migration v20 gives an existing Account its Calendar and four states, without a Change", () => {
    const db = openNodeDb();
    migrate(db, 19);
    const store = new AccountStore(db);
    store.initialize("account-1");
    const [counter] = db.exec<{ value: number }>(
      "SELECT value FROM meta WHERE key = 'change_counter'"
    );
    const before = counter?.value;
    migrate(db);
    expect(store.listCalendars().map((c) => [c.name, c.isDefault])).toEqual([
      ["Calendar", true],
    ]);
    for (const type of [
      "Calendar",
      "CalendarEvent",
      "CalendarEventNotification",
      "ParticipantIdentity",
    ]) {
      expect(
        store.changePosition(type as (typeof CHANGE_TYPES)[number]).unwrap()
          .changeId
      ).toBe(before);
    }
    expect(verifyInvariants(db)).toEqual([]);
  });

  test("create, update, set the default and destroy", () => {
    const { store, sound, db, counter } = setup();
    const id = store
      .createCalendar({
        color: "#ff0000",
        defaultAlertsWithTime: { a1: { trigger: { offset: "-PT15M" } } },
        name: "Work",
        timeZone: "Europe/Berlin",
      })
      .unwrap();
    sound();
    expect(store.getCalendar(id)).toMatchObject({
      color: "#ff0000",
      name: "Work",
      timeZone: "Europe/Berlin",
    });
    const before = counter();
    store.updateCalendar(id, { name: "Work" }).unwrap();
    expect(counter()).toBe(before);
    sound();
    store.updateCalendar(id, { isVisible: false, sortOrder: 2 }).unwrap();
    sound();
    expect(changesAt(db, counter(), "Calendar")).toEqual([
      { objectId: id, op: "updated" },
    ]);
    const [first] = store.listCalendars();
    expect(store.setDefaultCalendar(id).unwrap().toSorted()).toEqual(
      [first?.id, id].toSorted()
    );
    sound();
    expect(store.destroyCalendar(id, false, OWNER)).toMatchObject({
      error: { _tag: "forbidden" },
    });
    store.setDefaultCalendar(first?.id ?? "").unwrap();
    sound();
    store.destroyCalendar(id, false, OWNER).unwrap();
    sound();
    expect(store.getCalendar(id)).toBeNull();
  });

  test.each([
    [{ name: "" }, "name"],
    [{ color: "bluish", name: "x" }, "color"],
    [
      { includeInAvailability: "some" as "all", name: "x" },
      "includeInAvailability",
    ],
    [{ name: "x", timeZone: "Nowhere/Land" }, "timeZone"],
    [
      {
        defaultAlertsWithTime: {
          a: {
            trigger: {
              "@type": "AbsoluteTrigger",
              when: "2026-01-01T00:00:00Z",
            },
          },
        },
        name: "x",
      },
      "defaultAlertsWithTime",
    ],
    [
      {
        defaultAlertsWithoutTime: { __proto__x: {}, constructor: {} },
        name: "x",
      },
      "defaultAlertsWithoutTime",
    ],
  ])("%j is invalid at %s", (input, property) => {
    const { store } = setup();
    expect(store.createCalendar(input)).toMatchObject({
      error: { _tag: "invalidProperties", properties: [property] },
    });
  });

  test("default alert ids are unique across the Account's Calendars", () => {
    const { store } = setup();
    store
      .createCalendar({
        defaultAlertsWithTime: { same: { trigger: { offset: "-PT5M" } } },
        name: "A",
      })
      .unwrap();
    expect(
      store.createCalendar({
        defaultAlertsWithoutTime: { same: { trigger: { offset: "PT9H" } } },
        name: "B",
      })
    ).toMatchObject({ error: { _tag: "invalidProperties" } });
  });

  test(`an Account holds at most ${MAX_CALENDARS} Calendars`, () => {
    const { store } = setup();
    for (let i = 1; i < MAX_CALENDARS; i += 1) {
      store.createCalendar({ name: `C${i}` }).unwrap();
    }
    expect(store.createCalendar({ name: "one too many" })).toMatchObject({
      error: { _tag: "overQuota" },
    });
  });
});

const defaultCalendar = (store: AccountStore) =>
  store.listCalendars()[0]?.id ?? "";

describe("calendar events", () => {
  test("a create gets the server-set properties and a Change", () => {
    const { store, sound, db, counter, clock } = setup();
    const created = store
      .createEvent(
        { calendarId: defaultCalendar(store), event: event() },
        OWNER
      )
      .unwrap();
    sound();
    expect(created.set).toMatchObject({
      "@type": "Event",
      created: "2026-10-01T00:00:00Z",
      updated: "2026-10-01T00:00:00Z",
      version: "2.0",
    });
    expect(String(created.set.uid)).toMatch(/^urn:uuid:/u);
    expect(changesAt(db, counter(), "CalendarEvent")).toEqual([
      { objectId: created.id, op: "created" },
    ]);
    clock.now += 60_000;
    const record = store.getEvents([created.id], OWNER).get(created.id);
    expect(record?.event).toMatchObject({ ...event(), ...created.set });
  });

  test("a batch answers each creation as if made alone, in one Change, and writes the counts once", () => {
    const { store, sound, db, counter } = setup();
    const calendarId = defaultCalendar(store);
    const recurrence = { recurrenceId: "2026-10-12T09:00:00", uid: "u1" };
    const results = store.createEvents(
      [
        { calendarId, event: event({ uid: "u1" }) },
        { calendarId, event: event({ uid: "u1" }) },
        { calendarId, event: event(recurrence) },
        {
          calendarId,
          event: event({
            ...recurrence,
            privacy: "private",
            recurrenceId: "2026-10-19T09:00:00",
          }),
        },
        { calendarId: "999", event: event({ uid: "u2" }) },
      ],
      OWNER
    );
    sound();
    const [first, , second] = results.map((r) => (r.isOk() ? r.value.id : ""));
    expect(results).toMatchObject([
      { value: { id: first } },
      { error: { _tag: "alreadyExists", existingId: first } },
      { value: { id: second } },
      { error: { _tag: "invalidProperties", properties: ["privacy"] } },
      { error: { _tag: "invalidProperties", properties: ["calendarIds"] } },
    ]);
    expect(changesAt(db, counter(), "CalendarEvent")).toEqual([
      { objectId: first, op: "created" },
      { objectId: second, op: "created" },
    ]);
    expect(
      db.exec("SELECT value FROM meta WHERE key = 'calendar_event_count'")
    ).toEqual([{ value: 2 }]);
  });

  test("a uid is one event per recurrenceId; privacy is one per uid", () => {
    const { store } = setup();
    const calendarId = defaultCalendar(store);
    const first = store
      .createEvent({ calendarId, event: event({ uid: "u1" }) }, OWNER)
      .unwrap();
    expect(
      store.createEvent({ calendarId, event: event({ uid: "u1" }) }, OWNER)
    ).toMatchObject({
      error: { _tag: "alreadyExists", existingId: first.id },
    });
    store
      .createEvent(
        {
          calendarId,
          event: event({ recurrenceId: "2026-10-12T09:00:00", uid: "u1" }),
        },
        OWNER
      )
      .unwrap();
    expect(
      store.createEvent(
        {
          calendarId,
          event: event({
            privacy: "private",
            recurrenceId: "2026-10-19T09:00:00",
            uid: "u1",
          }),
        },
        OWNER
      )
    ).toMatchObject({
      error: { _tag: "invalidProperties", properties: ["privacy"] },
    });
  });

  test("a sharee cannot set privacy, sees a private event's metadata only and no secret one", () => {
    const { store } = setup();
    const calendarId = defaultCalendar(store);
    expect(
      store.createEvent(
        { calendarId, event: event({ privacy: "private" }) },
        SHAREE
      )
    ).toMatchObject({
      error: { _tag: "invalidProperties", properties: ["privacy"] },
    });
    const hidden = store
      .createEvent({ calendarId, event: event({ privacy: "private" }) }, OWNER)
      .unwrap();
    const secret = store
      .createEvent({ calendarId, event: event({ privacy: "secret" }) }, OWNER)
      .unwrap();
    const seen = store.getEvents([hidden.id, secret.id], SHAREE);
    expect([...seen.keys()]).toEqual([hidden.id]);
    expect(seen.get(hidden.id)?.event.title).toBeUndefined();
    expect(store.listEventIds(SHAREE)).toEqual([hidden.id]);
    expect(store.destroyEvent(hidden.id, SHAREE)).toMatchObject({
      error: { _tag: "forbidden" },
    });
    expect(store.destroyEvent(secret.id, SHAREE)).toMatchObject({
      error: { _tag: "notFound" },
    });
  });

  test("a secret event does not count toward a sharee's read budget", () => {
    const { store } = setup();
    const calendarId = defaultCalendar(store);
    const secret = store
      .createEvent(
        {
          calendarId,
          event: event({ description: "x".repeat(4096), privacy: "secret" }),
        },
        OWNER
      )
      .unwrap();
    expect(store.getEventsWithin([secret.id], OWNER, 1024)).toMatchObject({
      error: { _tag: "tooLarge" },
    });
    expect(store.getEventsWithin([secret.id], SHAREE, 1024).unwrap()).toEqual(
      new Map()
    );
  });

  test("a sharee learns no secret event's id, nor removes events they could not destroy", () => {
    const { store } = setup();
    const work = store.createCalendar({ name: "Work" }).unwrap();
    const secret = store
      .createEvent(
        { calendarId: work, event: event({ privacy: "secret", uid: "s1" }) },
        OWNER
      )
      .unwrap();
    const taken = store.createEvent(
      { calendarId: work, event: event({ uid: "s1" }) },
      SHAREE
    );
    expect(taken).toMatchObject({
      error: { _tag: "invalidProperties", properties: ["uid"] },
    });
    expect(JSON.stringify(taken)).not.toContain(`"${secret.id}"`);
    expect(store.secretEventIds([secret.id, "999"])).toEqual(
      new Set([secret.id])
    );
    expect(store.destroyCalendar(work, true, SHAREE)).toMatchObject({
      error: { _tag: "calendarHasEvent" },
    });
    store.destroyCalendar(work, true, OWNER).unwrap();
  });

  test("a change at the origin raises sequence unless only per-user properties changed", () => {
    const { store, clock } = setup();
    const calendarId = defaultCalendar(store);
    const { id } = store
      .createEvent({ calendarId, event: event() }, OWNER)
      .unwrap();
    const current = () => store.getEvents([id], OWNER).get(id)?.event ?? {};
    clock.now += 1000;
    expect(
      store
        .replaceEvent(
          id,
          { calendarId, event: { ...current(), keywords: { a: true } } },
          OWNER
        )
        .unwrap()
    ).toEqual({ updated: "2026-10-01T00:00:01Z" });
    expect(
      store
        .replaceEvent(
          id,
          { calendarId, event: { ...current(), title: "Moved" } },
          OWNER
        )
        .unwrap()
    ).toMatchObject({ sequence: 1 });
    expect(
      store
        .replaceEvent(
          id,
          { calendarId, event: { ...current(), sequence: 7, title: "Again" } },
          OWNER
        )
        .unwrap()
    ).not.toHaveProperty("sequence");
    expect(current().sequence).toBe(7);
  });

  test("a draft can become final, never again a draft; a uid is fixed", () => {
    const { store } = setup();
    const calendarId = defaultCalendar(store);
    const { id } = store
      .createEvent({ calendarId, event: event(), isDraft: true }, OWNER)
      .unwrap();
    const current = () => store.getEvents([id], OWNER).get(id);
    store
      .replaceEvent(
        id,
        { calendarId, event: current()?.event, isDraft: false },
        OWNER
      )
      .unwrap();
    expect(current()?.isDraft).toBe(false);
    expect(
      store.replaceEvent(
        id,
        { calendarId, event: current()?.event, isDraft: true },
        OWNER
      )
    ).toMatchObject({
      error: { properties: ["isDraft"] },
    });
    expect(
      store.replaceEvent(
        id,
        { calendarId, event: { ...current()?.event, uid: "other" } },
        OWNER
      )
    ).toMatchObject({ error: { properties: ["uid"] } });
  });

  test("an event moving Calendars, destroyed, or in a destroyed Calendar leaves a removal record", () => {
    const { store, sound, db, counter } = setup();
    const home = defaultCalendar(store);
    const work = store.createCalendar({ name: "Work" }).unwrap();
    sound();
    const { id } = store
      .createEvent({ calendarId: home, event: event() }, OWNER)
      .unwrap();
    sound();
    const moved = () => store.getEvents([id], OWNER).get(id)?.event;
    store
      .replaceEvent(id, { calendarId: work, event: moved() }, OWNER)
      .unwrap();
    sound();
    const removals = () =>
      db.exec(
        "SELECT calendarId, eventId, changeId FROM calendar_event_removals ORDER BY changeId"
      );
    expect(removals()).toEqual([
      { calendarId: Number(home), changeId: counter(), eventId: Number(id) },
    ]);
    const other = store
      .createEvent({ calendarId: work, event: event() }, OWNER)
      .unwrap();
    sound();
    expect(store.destroyCalendar(work, false, OWNER)).toMatchObject({
      error: { _tag: "calendarHasEvent" },
    });
    store.destroyCalendar(work, true, OWNER).unwrap();
    sound();
    expect(removals().slice(1)).toEqual(
      [id, other.id].map((eventId) => ({
        calendarId: Number(work),
        changeId: counter(),
        eventId: Number(eventId),
      }))
    );
    expect(changesAt(db, counter(), "CalendarEvent")).toEqual(
      [id, other.id]
        .map((objectId) => ({ objectId, op: "destroyed" }))
        .toSorted((a, b) => a.objectId.localeCompare(b.objectId))
    );
    expect(store.listEventIds(OWNER)).toEqual([]);
  });

  test("invalid events are refused with the properties at fault", () => {
    const { store } = setup();
    const calendarId = defaultCalendar(store);
    expect(
      store.createEvent(
        { calendarId, event: event({ start: "tomorrow" }) },
        OWNER
      )
    ).toMatchObject({
      error: { _tag: "invalidProperties", properties: ["start"] },
    });
    expect(
      store.createEvent({ calendarId: "999", event: event() }, OWNER)
    ).toMatchObject({
      error: { _tag: "invalidProperties", properties: ["calendarIds"] },
    });
    expect(
      store.createEvent(
        { calendarId, event: event({ description: "x".repeat(300 * 1024) }) },
        OWNER
      )
    ).toMatchObject({ error: { _tag: "tooLarge" } });
  });

  test("the envelope bounds a rule; an open rule leaves it open", () => {
    const { store, db } = setup();
    const calendarId = defaultCalendar(store);
    const weekly = store
      .createEvent(
        {
          calendarId,
          event: event({ recurrenceRule: { count: 3, frequency: "weekly" } }),
        },
        OWNER
      )
      .unwrap();
    const forever = store
      .createEvent(
        {
          calendarId,
          event: event({ recurrenceRule: { frequency: "weekly" } }),
        },
        OWNER
      )
      .unwrap();
    const spans = db.exec<{ id: number; spanEnd: number | null }>(
      "SELECT id, spanEnd FROM calendar_events ORDER BY id"
    );
    expect(spans.map((r) => [String(r.id), r.spanEnd === null])).toEqual([
      [weekly.id, false],
      [forever.id, true],
    ]);
  });

  test(`an Account holds at most ${MAX_EVENTS} events, counted in meta`, () => {
    const { store, db } = setup();
    db.run(
      "UPDATE meta SET value = ? WHERE key = 'calendar_event_count'",
      MAX_EVENTS
    );
    expect(
      store.createEvent(
        { calendarId: defaultCalendar(store), event: event() },
        OWNER
      )
    ).toMatchObject({
      error: { _tag: "overQuota" },
    });
  });
});

describe("participant identities", () => {
  test("one per Identity, the lowest the default until a User picks another, per User", () => {
    const { store, sound, db, counter } = setup();
    const a = store
      .createIdentity({ email: "Ann@example.com", name: "Ann" })
      .unwrap();
    sound();
    const b = store
      .createIdentity({ email: "b@example.com", name: "B" })
      .unwrap();
    sound();
    expect(store.listParticipantIdentities(null)).toEqual([
      {
        calendarAddress: "mailto:Ann@example.com",
        id: a,
        isDefault: true,
        name: "Ann",
      },
      {
        calendarAddress: "mailto:b@example.com",
        id: b,
        isDefault: false,
        name: "B",
      },
    ]);
    expect(
      store.setDefaultParticipantIdentity("user-2", b).unwrap().toSorted()
    ).toEqual([a, b].toSorted());
    sound();
    expect(changesAt(db, counter(), "ParticipantIdentity").length).toBe(2);
    expect(
      store.listParticipantIdentities("user-2").find((p) => p.isDefault)?.id
    ).toBe(b);
    expect(
      store.listParticipantIdentities(null).find((p) => p.isDefault)?.id
    ).toBe(a);
    store.destroyIdentity(b).unwrap();
    sound();
    expect(
      store.listParticipantIdentities("user-2").find((p) => p.isDefault)?.id
    ).toBe(a);
    expect(store.setDefaultParticipantIdentity(null, "999")).toMatchObject({
      error: { _tag: "notFound" },
    });
  });
});

describe("calendar event query", () => {
  test("a sharee's search never reads a private event's hidden text, nor finds a secret one", () => {
    const { store, db } = setup();
    const calendarId = defaultCalendar(store);
    const hidden = store
      .createEvent(
        { calendarId, event: event({ privacy: "private", title: "Surgery" }) },
        OWNER
      )
      .unwrap();
    store
      .createEvent(
        { calendarId, event: event({ privacy: "secret", uid: "s" }) },
        OWNER
      )
      .unwrap();
    const ask = (owner: boolean, filter: Record<string, unknown> | null) =>
      eventQueryHits(db, {
        expand: false,
        filter,
        sort: [],
        timeZone: "Etc/UTC",
        viewer: owner ? { owner: true } : { owner: false, userId: "sharee" },
      });
    expect(ask(true, { title: "surgery" })).toEqual([
      { id: hidden.id, recurrenceId: null },
    ]);
    expect(ask(false, { title: "surgery" })).toEqual([]);
    expect(ask(false, null)).toEqual([{ id: hidden.id, recurrenceId: null }]);
  });

  test("a text filter of more words than a statement binds still checks every word", () => {
    const { store, db } = setup();
    const calendarId = defaultCalendar(store);
    const words = Array.from({ length: 150 }, (_, i) => `word${i}`);
    const create = (uid: string, description: string) =>
      store
        .createEvent({ calendarId, event: event({ description, uid }) }, OWNER)
        .unwrap();
    const all = create("all", words.join(" "));
    // Lacks only the last word, one the statement has no room to bind.
    create("most", words.slice(0, -1).join(" "));
    for (const owner of [true, false]) {
      expect(
        eventQueryHits(db, {
          expand: false,
          filter: { description: words.join(" ") },
          sort: [],
          timeZone: "Etc/UTC",
          viewer: owner ? { owner: true } : { owner: false, userId: "sharee" },
        })
      ).toEqual([{ id: all.id, recurrenceId: null }]);
    }
  });

  test("an event too costly to expand stands for its start alone, and the query goes on", () => {
    const { store, db } = setup();
    const calendarId = defaultCalendar(store);
    // Its envelope cannot close at write, and its later occurrences cost more than its share.
    const costly = store
      .createEvent(
        {
          calendarId,
          event: event({
            recurrenceRule: { count: 1e9, frequency: "secondly" },
            uid: "costly",
          }),
        },
        OWNER
      )
      .unwrap();
    const weekly = store
      .createEvent(
        {
          calendarId,
          event: event({
            recurrenceRule: { count: 10, frequency: "weekly" },
            uid: "weekly",
          }),
        },
        OWNER
      )
      .unwrap();
    const window = (after: string, before: string) =>
      eventQueryHits(db, {
        expand: true,
        filter: { after: Date.parse(after), before: Date.parse(before) },
        sort: [],
        timeZone: "Etc/UTC",
        viewer: OWNER,
      });
    expect(window("2026-10-12T00:00:00Z", "2026-10-13T00:00:00Z")).toEqual([
      { id: weekly.id, recurrenceId: "2026-10-12T09:00:00" },
    ]);
    // A window it can afford has its occurrences: the expansion stops at the window's end.
    expect(window("2026-10-05T07:00:00Z", "2026-10-05T07:00:02Z")).toEqual([
      { id: costly.id, recurrenceId: "2026-10-05T09:00:00" },
      { id: costly.id, recurrenceId: "2026-10-05T09:00:01" },
      { id: weekly.id, recurrenceId: "2026-10-05T09:00:00" },
    ]);
  });

  test("boolean operators stop at a decisive condition before a costly recurrence condition", () => {
    const { store, db } = setup();
    const calendarId = defaultCalendar(store);
    for (let i = 0; i < 10; i += 1) {
      store
        .createEvent(
          {
            calendarId,
            event: event({
              recurrenceRule: { count: 1e9, frequency: "secondly" },
              uid: `costly-${i}`,
            }),
          },
          OWNER
        )
        .unwrap();
    }
    for (const [operator, decisive, expected] of [
      ["OR", {}, 10],
      ["AND", { uid: "missing" }, 0],
      ["NOT", {}, 0],
    ] as const) {
      const found = eventQueryHits(db, {
        expand: false,
        filter: {
          conditions: [
            decisive,
            {
              after: Date.parse("2026-10-12T00:00:00Z"),
              before: Date.parse("2026-10-13T00:00:00Z"),
            },
          ],
          operator,
        },
        sort: [],
        timeZone: "Etc/UTC",
        viewer: OWNER,
      });
      if (typeof found === "string") {
        throw new TypeError(`${operator} query stopped with ${found}`);
      }
      expect(found).toHaveLength(expected);
    }
  });
});
