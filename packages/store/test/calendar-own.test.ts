// Calendar Own state: each User's per-user Calendar and event values (JMAP Calendars 4.3, 5.4), kept
// apart from the owner's shared rows as ADR 0015 keeps `isSubscribed`.
import { describe, expect, test } from "vitest";

import { MAX_OWN_EVENT_BYTES } from "../src/calendars/calendar-events";
import type { EventViewer } from "../src/calendars/calendar-events";
import { eventQueryHits } from "../src/calendars/calendar-query";
import { EVERY_USER } from "../src/core/change-tracking";
import type { StateView } from "../src/core/change-tracking";
import type { AccountStore } from "../src/store";
import { DAY, position, setup } from "./helpers";

const OWNER = { owner: true } as const;
const as = (userId: string): EventViewer => ({ owner: false, userId });

const state = (store: AccountStore, type: string, view: StateView) =>
  store.changePosition(type, view).unwrap().changeId;

const event = (extra: Record<string, unknown> = {}) => ({
  duration: "PT1H",
  start: "2026-10-05T09:00:00",
  timeZone: "Europe/Berlin",
  title: "Planning",
  ...extra,
});

const ALERT = {
  "@type": "Alert",
  trigger: { "@type": "OffsetTrigger", offset: "-PT15M" },
};

describe("a User's own Calendar values", () => {
  test("inherit the owner's name, color and time zone, and default the rest", () => {
    const { store, sound } = setup();
    const id = store
      .createCalendar({
        color: "red",
        includeInAvailability: "attending",
        name: "Team",
        sortOrder: 4,
        timeZone: "Europe/Berlin",
      })
      .unwrap();
    sound();
    expect(store.getCalendar(id, "user-b")).toMatchObject({
      color: "red",
      defaultAlertsWithTime: null,
      includeInAvailability: "none",
      isSubscribed: false,
      isVisible: true,
      name: "Team",
      sortOrder: 0,
      timeZone: "Europe/Berlin",
    });
    expect(store.getCalendar(id)).toMatchObject({
      includeInAvailability: "attending",
      isSubscribed: true,
      sortOrder: 4,
    });
  });

  test("are theirs alone, moving only their Calendar state, and outlive the owner's later changes", () => {
    const { store, sound, db } = setup();
    const id = store.createCalendar({ name: "Team" }).unwrap();
    sound();
    const shared = state(store, "Calendar", EVERY_USER);
    store
      .updateCalendar(
        id,
        { color: null, isSubscribed: true, name: "Mine", sortOrder: 2 },
        "user-b"
      )
      .unwrap();
    sound();
    expect(state(store, "Calendar", EVERY_USER)).toBe(shared);
    expect(state(store, "Calendar", null)).toBe(shared);
    expect(state(store, "Calendar", "user-c")).toBe(shared);
    expect(state(store, "Calendar", "user-b")).toBeGreaterThan(shared);
    expect(
      store.changesSince("Calendar", position(shared), 50, "user-b").unwrap()
        .updated
    ).toEqual([id]);
    expect(
      store.changesSince("Calendar", position(shared), 50, null).unwrap()
        .updated
    ).toEqual([]);
    store.updateCalendar(id, { color: "blue", name: "Renamed" }).unwrap();
    sound();
    expect(store.getCalendar(id, "user-b")).toMatchObject({
      color: null,
      isSubscribed: true,
      name: "Mine",
      sortOrder: 2,
    });
    expect(store.getCalendar(id, "user-c")).toMatchObject({
      color: "blue",
      name: "Renamed",
    });
    expect(db.exec("SELECT json FROM calendar_user_state")).toEqual([
      {
        json: JSON.stringify({
          color: null,
          isSubscribed: true,
          name: "Mine",
          sortOrder: 2,
        }),
      },
    ]);
  });

  test("leave the description shared: a User's change of it is every User's", () => {
    const { store, sound } = setup();
    const id = store.createCalendar({ name: "Team" }).unwrap();
    sound();
    const shared = state(store, "Calendar", EVERY_USER);
    store
      .updateCalendar(id, { description: "Rota", isVisible: false }, "user-b")
      .unwrap();
    sound();
    expect(state(store, "Calendar", EVERY_USER)).toBeGreaterThan(shared);
    expect(store.getCalendar(id)?.description).toBe("Rota");
    expect(store.getCalendar(id)?.isVisible).toBe(true);
    expect(store.getCalendar(id, "user-b")?.isVisible).toBe(false);
  });

  test("of a Calendar a User creates: the row has its name, they are subscribed and keep the rest", () => {
    const { store, sound } = setup();
    const id = store
      .createCalendar(
        {
          defaultAlertsWithTime: { a1: ALERT },
          name: "Mine",
          sortOrder: 3,
        },
        "user-b"
      )
      .unwrap();
    sound();
    expect(store.getCalendar(id, "user-b")).toMatchObject({
      defaultAlertsWithTime: { a1: ALERT },
      isSubscribed: true,
      name: "Mine",
      sortOrder: 3,
    });
    expect(store.getCalendar(id)).toMatchObject({
      defaultAlertsWithTime: null,
      isSubscribed: true,
      name: "Mine",
      sortOrder: 0,
    });
    expect(store.getCalendar(id, "user-c")?.isSubscribed).toBe(false);
  });

  test("on a Shared Account a Grant holder is subscribed until they unsubscribe, to a Calendar made later too", () => {
    const { store, sound, db, clock } = setup();
    const team = store.createCalendar({ name: "Team" }).unwrap();
    sound();
    const subscribed = (userId: string, sharedAccount: boolean) =>
      Object.fromEntries(
        store
          .listCalendars(userId, sharedAccount)
          .map((c) => [c.name, c.isSubscribed])
      );
    expect(subscribed("user-b", true)).toEqual({ Calendar: true, Team: true });
    expect(subscribed("user-b", false)).toEqual({
      Calendar: false,
      Team: false,
    });
    expect(store.getCalendar(team, "user-b", true)?.isSubscribed).toBe(true);
    // Subscribing to that default writes nothing; an unsubscribe writes their own value.
    const before = state(store, "Calendar", "user-b");
    store
      .updateCalendar(team, { isSubscribed: true }, "user-b", false, true)
      .unwrap();
    expect(state(store, "Calendar", "user-b")).toBe(before);
    expect(db.exec("SELECT 1 FROM calendar_user_state")).toEqual([]);
    store
      .updateCalendar(team, { isSubscribed: false }, "user-b", false, true)
      .unwrap();
    sound();
    store.createCalendar({ name: "Later" }).unwrap();
    sound();
    store.createCalendar({ name: "Theirs" }, "user-c").unwrap();
    sound();
    expect(subscribed("user-b", true)).toEqual({
      Calendar: true,
      Later: true,
      Team: false,
      Theirs: true,
    });
    // A new Grant forgets their own values and starts from the default again.
    store.forgetCalendarState("user-b", clock.now + 1);
    sound();
    expect(subscribed("user-b", true).Team).toBe(true);
  });

  test("of a Shared Account's admin: name, color and time zone are every User's, unless they hold their own", () => {
    const { store, sound } = setup();
    const id = store.createCalendar({ name: "Team" }).unwrap();
    sound();
    store
      .updateCalendar(
        id,
        { color: "red", name: "Support", sortOrder: 3 },
        "admin",
        true
      )
      .unwrap();
    sound();
    expect(store.getCalendar(id, "member")).toMatchObject({
      color: "red",
      name: "Support",
      sortOrder: 0,
    });
    expect(store.getCalendar(id, "admin")?.sortOrder).toBe(3);
    // A name of their own stays theirs.
    store.updateCalendar(id, { name: "Mine" }, "member").unwrap();
    sound();
    store.updateCalendar(id, { name: "Mine too" }, "member", true).unwrap();
    sound();
    expect(store.getCalendar(id, "member")?.name).toBe("Mine too");
    expect(store.getCalendar(id, "admin")?.name).toBe("Support");
  });

  test("keep default alert ids unique across the Calendars as the User has them", () => {
    const { store, sound } = setup();
    const [home] = store.listCalendars();
    const other = store.createCalendar({ name: "Other" }).unwrap();
    sound();
    store
      .updateCalendar(String(home?.id), {
        defaultAlertsWithTime: { a1: ALERT },
      })
      .unwrap();
    sound();
    // The owner's alert id is not user-b's.
    store
      .updateCalendar(other, { defaultAlertsWithTime: { a1: ALERT } }, "user-b")
      .unwrap();
    sound();
    store
      .updateCalendar(
        String(home?.id),
        { defaultAlertsWithoutTime: { a2: ALERT } },
        "user-b"
      )
      .unwrap();
    sound();
    expect(
      store
        .updateCalendar(
          other,
          { defaultAlertsWithoutTime: { a2: ALERT } },
          "user-b"
        )
        .isErr()
    ).toBe(true);
  });

  test("go with the Calendar", () => {
    const { store, sound, db } = setup();
    const id = store.createCalendar({ name: "Team" }).unwrap();
    sound();
    store.updateCalendar(id, { isSubscribed: true }, "user-b").unwrap();
    sound();
    const created = store
      .createEvent(
        { calendarId: id, event: event({ color: "red" }) },
        as("user-b")
      )
      .unwrap();
    sound();
    expect(
      store.getEvents([created.id], as("user-b")).get(created.id)?.event.color
    ).toBe("red");
    store.destroyCalendar(id, true, OWNER).unwrap();
    sound();
    expect(db.exec("SELECT 1 FROM calendar_user_state")).toEqual([]);
    expect(db.exec("SELECT 1 FROM calendar_event_user")).toEqual([]);
  });
});

describe("a User's own event values", () => {
  test("of an event a sharee creates are theirs: the row and every other User start from the defaults", () => {
    const { store, sound, db } = setup();
    const calendarId = String(store.listCalendars()[0]?.id);
    const created = store
      .createEvent(
        {
          calendarId,
          event: event({
            alerts: { a: ALERT },
            freeBusyStatus: "free",
            keywords: { work: true },
          }),
        },
        as("user-b")
      )
      .unwrap();
    sound();
    const seen = (viewer: EventViewer) =>
      store.getEvents([created.id], viewer).get(created.id)?.event;
    expect(seen(as("user-b"))).toMatchObject({
      alerts: { a: ALERT },
      freeBusyStatus: "free",
      keywords: { work: true },
    });
    for (const other of [OWNER, as("user-c")]) {
      expect(seen(other)?.alerts).toBeUndefined();
      expect(seen(other)?.keywords).toBeUndefined();
      expect(seen(other)?.title).toBe("Planning");
    }
    expect(
      db.exec<{ eventJson: string }>("SELECT eventJson FROM calendar_events")[0]
        ?.eventJson
    ).not.toContain("alerts");
  });

  test("of an event a delegate creates in a Personal Account are the owner's copy too", () => {
    const { store, sound } = setup();
    const calendarId = String(store.listCalendars()[0]?.id);
    const delegate = {
      owner: false,
      personalAccount: true,
      userId: "user-b",
    } as const;
    const created = store
      .createEvent(
        {
          calendarId,
          event: event({ alerts: { a: ALERT }, freeBusyStatus: "free" }),
        },
        delegate
      )
      .unwrap();
    sound();
    const seen = (viewer: EventViewer) =>
      store.getEvents([created.id], viewer).get(created.id)?.event;
    for (const who of [OWNER, delegate]) {
      expect(seen(who)).toMatchObject({
        alerts: { a: ALERT },
        freeBusyStatus: "free",
      });
    }
    expect(seen(as("user-c"))?.alerts).toBeUndefined();
  });

  test("a sharee's per-user change leaves the row and its sequence, and moves only their state", () => {
    const { store, sound, db } = setup();
    const calendarId = String(store.listCalendars()[0]?.id);
    const created = store
      .createEvent(
        { calendarId, event: event({ color: "red", keywords: { a: true } }) },
        OWNER
      )
      .unwrap();
    sound();
    const row = () =>
      db.exec("SELECT eventJson, updatedChange FROM calendar_events");
    const before = row();
    const shared = state(store, "CalendarEvent", EVERY_USER);
    const mine = store.getEvents([created.id], as("user-b")).get(created.id);
    // A sharee does not see the owner's per-user values.
    expect(mine?.event.color).toBeUndefined();
    store
      .replaceEvent(
        created.id,
        {
          calendarId,
          event: {
            ...mine?.event,
            alerts: { x: ALERT },
            keywords: { b: true },
          },
        },
        as("user-b")
      )
      .unwrap();
    sound();
    expect(row()).toEqual(before);
    expect(state(store, "CalendarEvent", EVERY_USER)).toBe(shared);
    expect(state(store, "CalendarEvent", null)).toBe(shared);
    expect(
      store
        .changesSince("CalendarEvent", position(shared), 50, "user-b")
        .unwrap().updated
    ).toEqual([created.id]);
    expect(
      store.getEvents([created.id], as("user-b")).get(created.id)?.event
    ).toMatchObject({ alerts: { x: ALERT }, keywords: { b: true } });
    expect(
      store.getEvents([created.id], OWNER).get(created.id)?.event
    ).toMatchObject({
      color: "red",
      keywords: { a: true },
    });
  });

  test("a sharee's change to anything else is the row's, keeping the owner's per-user values there", () => {
    const { store, sound } = setup();
    const calendarId = String(store.listCalendars()[0]?.id);
    const created = store
      .createEvent(
        { calendarId, event: event({ alerts: { o: ALERT }, color: "red" }) },
        OWNER
      )
      .unwrap();
    sound();
    const mine = store.getEvents([created.id], as("user-b")).get(created.id);
    store
      .replaceEvent(
        created.id,
        {
          calendarId,
          event: { ...mine?.event, color: "blue", title: "Moved" },
        },
        as("user-b")
      )
      .unwrap();
    sound();
    expect(
      store.getEvents([created.id], OWNER).get(created.id)?.event
    ).toMatchObject({
      alerts: { o: ALERT },
      color: "red",
      sequence: 1,
      title: "Moved",
    });
    expect(
      store.getEvents([created.id], as("user-b")).get(created.id)?.event
    ).toMatchObject({ color: "blue", title: "Moved" });
    expect(
      store.getEvents([created.id], as("user-b")).get(created.id)?.event.alerts
    ).toBeUndefined();
  });

  test("a sharee changes nothing of a private event, their per-user values included (5.7)", () => {
    const { store, sound } = setup();
    const calendarId = String(store.listCalendars()[0]?.id);
    const created = store
      .createEvent({ calendarId, event: event({ privacy: "private" }) }, OWNER)
      .unwrap();
    sound();
    const mine = store.getEvents([created.id], as("user-b")).get(created.id);
    expect(mine?.event.title).toBeUndefined();
    const refused = store.replaceEvent(
      created.id,
      { calendarId, event: { ...mine?.event, keywords: { mine: true } } },
      as("user-b")
    );
    expect(refused.isErr() && refused.error._tag).toBe("forbidden");
  });

  test("a sharee's own override applies while the shared event makes its occurrence", () => {
    const { store, sound, db } = setup();
    const calendarId = String(store.listCalendars()[0]?.id);
    const created = store
      .createEvent(
        {
          calendarId,
          event: event({ recurrenceRule: { count: 3, frequency: "weekly" } }),
        },
        OWNER
      )
      .unwrap();
    sound();
    const mine = store.getEvents([created.id], as("user-b")).get(created.id);
    store
      .replaceEvent(
        created.id,
        {
          calendarId,
          event: {
            ...mine?.event,
            recurrenceOverrides: {
              "2026-10-12T09:00:00": { alerts: { a: ALERT } },
            },
          },
        },
        as("user-b")
      )
      .unwrap();
    sound();
    const overrides = () =>
      store.getEvents([created.id], as("user-b")).get(created.id)?.event
        .recurrenceOverrides;
    expect(overrides()).toEqual({
      "2026-10-12T09:00:00": { alerts: { a: ALERT } },
    });
    // The row gains no override of theirs.
    expect(
      store.getEvents([created.id], OWNER).get(created.id)?.event
        .recurrenceOverrides
    ).toBeUndefined();
    // The owner moves the series an hour: 2026-10-12T09:00 is no occurrence, so their alert does
    // not bring it back as a fourth.
    const owned = store.getEvents([created.id], OWNER).get(created.id)?.event;
    store
      .replaceEvent(
        created.id,
        { calendarId, event: { ...owned, start: "2026-10-05T10:00:00" } },
        OWNER
      )
      .unwrap();
    sound();
    expect(overrides()).toEqual({});
    const hits = eventQueryHits(db, {
      expand: true,
      filter: { after: Date.UTC(2026, 9, 1), before: Date.UTC(2026, 10, 1) },
      sort: [],
      timeZone: "Etc/UTC",
      viewer: as("user-b"),
    });
    expect(hits).toHaveLength(3);
  });

  test("a sharee's own values of an event are at most MAX_OWN_EVENT_BYTES", () => {
    const { store, sound } = setup();
    const calendarId = String(store.listCalendars()[0]?.id);
    const created = store
      .createEvent({ calendarId, event: event() }, OWNER)
      .unwrap();
    sound();
    const mine = store.getEvents([created.id], as("user-b")).get(created.id);
    const keywords = Object.fromEntries(
      Array.from({ length: 400 }, (_, i) => [`keyword-number-${i}`, true])
    );
    const refused = store.replaceEvent(
      created.id,
      { calendarId, event: { ...mine?.event, keywords } },
      as("user-b")
    );
    expect(refused.isErr() && refused.error._tag).toBe("tooLarge");
    const made = store.createEvent(
      { calendarId, event: event({ keywords, uid: "big" }) },
      as("user-b")
    );
    expect(made.isErr() && made.error._tag).toBe("tooLarge");
    expect(MAX_OWN_EVENT_BYTES).toBe(4096);
  });

  test("a sharee's shared change keeps the row's updated when they did not change it", () => {
    const { store, sound, db } = setup();
    const calendarId = String(store.listCalendars()[0]?.id);
    // Not at the origin: the server sets no `updated` (5.9).
    const created = store
      .createEvent(
        {
          calendarId,
          event: event({
            organizerCalendarAddress: "mailto:boss@elsewhere.example",
            updated: "2026-09-01T00:00:00Z",
          }),
        },
        OWNER
      )
      .unwrap();
    sound();
    const mine = store.getEvents([created.id], as("user-b")).get(created.id);
    store
      .replaceEvent(
        created.id,
        {
          calendarId,
          event: {
            ...mine?.event,
            color: "red",
            updated: "2030-01-01T00:00:00Z",
          },
        },
        as("user-b")
      )
      .unwrap();
    sound();
    const seen = store.getEvents([created.id], as("user-b")).get(created.id);
    store
      .replaceEvent(
        created.id,
        { calendarId, event: { ...seen?.event, title: "Moved" } },
        as("user-b")
      )
      .unwrap();
    sound();
    expect(
      JSON.parse(
        db.exec<{ eventJson: string }>(
          "SELECT eventJson FROM calendar_events"
        )[0]?.eventJson ?? "{}"
      )
    ).toMatchObject({ title: "Moved", updated: "2026-09-01T00:00:00Z" });
  });

  test("updated is the sharee's own when they set it with per-user values alone, and the later of the two is read", () => {
    const { store, db, sound, clock } = setup();
    const calendarId = String(store.listCalendars()[0]?.id);
    const created = store
      .createEvent({ calendarId, event: event() }, OWNER)
      .unwrap();
    sound();
    clock.now += DAY;
    const other = store
      .createEvent({ calendarId, event: event({ uid: "later" }) }, OWNER)
      .unwrap();
    sound();
    const mine = store.getEvents([created.id], as("user-b")).get(created.id);
    store
      .replaceEvent(
        created.id,
        {
          calendarId,
          event: {
            ...mine?.event,
            color: "red",
            updated: "2030-01-01T00:00:00Z",
          },
        },
        as("user-b")
      )
      .unwrap();
    sound();
    expect(
      store.getEvents([created.id], as("user-b")).get(created.id)?.event.updated
    ).toBe("2030-01-01T00:00:00Z");
    expect(
      store.getEvents([created.id], OWNER).get(created.id)?.event.updated
    ).not.toBe("2030-01-01T00:00:00Z");
    const sorted = (viewer: EventViewer) =>
      eventQueryHits(db, {
        expand: false,
        filter: null,
        sort: [{ isAscending: false, property: "updated" }],
        timeZone: "Etc/UTC",
        viewer,
      });
    expect(sorted(OWNER)).toEqual([
      { id: other.id, recurrenceId: null },
      { id: created.id, recurrenceId: null },
    ]);
    expect(sorted(as("user-b"))).toEqual([
      { id: created.id, recurrenceId: null },
      { id: other.id, recurrenceId: null },
    ]);
  });

  test("go with the event", () => {
    const { store, sound, db } = setup();
    const calendarId = String(store.listCalendars()[0]?.id);
    const created = store
      .createEvent({ calendarId, event: event({ color: "red" }) }, as("user-b"))
      .unwrap();
    sound();
    store.destroyEvent(created.id, OWNER).unwrap();
    sound();
    expect(db.exec("SELECT 1 FROM calendar_event_user")).toEqual([]);
  });
});

describe("forgetCalendarState", () => {
  test("forgets what a User wrote before a Grant change, with a floor on their event state", () => {
    const { store, sound, clock, db } = setup();
    const calendarId = String(store.listCalendars()[0]?.id);
    const created = store
      .createEvent({ calendarId, event: event({ color: "red" }) }, as("user-b"))
      .unwrap();
    sound();
    store.updateCalendar(calendarId, { name: "Old" }, "user-b").unwrap();
    sound();
    const old = state(store, "CalendarEvent", "user-b");
    clock.now += DAY;
    const later = store
      .createEvent(
        { calendarId, event: event({ color: "blue", uid: "later" }) },
        as("user-b")
      )
      .unwrap();
    sound();
    store.forgetCalendarState("user-b", clock.now);
    sound();
    expect(store.getCalendar(calendarId, "user-b")?.name).toBe("Calendar");
    expect(
      store.getEvents([created.id], as("user-b")).get(created.id)?.event.color
    ).toBeUndefined();
    expect(
      store.getEvents([later.id], as("user-b")).get(later.id)?.event.color
    ).toBe("blue");
    expect(
      store.changesSince("CalendarEvent", position(old), 50, "user-b").isErr()
    ).toBe(true);
    expect(
      store.changesSince("CalendarEvent", position(old), 50, null).isOk()
    ).toBe(true);
    // Nothing left to forget writes nothing.
    const counter = db.exec(
      "SELECT value FROM meta WHERE key = 'change_counter'"
    );
    store.forgetCalendarState("user-b", clock.now - DAY);
    expect(
      db.exec("SELECT value FROM meta WHERE key = 'change_counter'")
    ).toEqual(counter);
  });
});
