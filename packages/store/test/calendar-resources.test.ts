// Calendar events as CalDAV resources (ADR 0061): the rows of one uid as one resource, named by
// the href they share or their lowest id, a Calendar's members and changes in (change, row) order,
// the name a row takes when it joins its uid or moves, and the name a removal record keeps.
import { describe, expect, test } from "vitest";

import { calendarInvariants } from "../src/invariants/calendar-invariants";
import { setup } from "./helpers";

const OWNER = { owner: true } as const;

const series = (uid: string) => ({
  duration: "PT1H",
  recurrenceRule: { frequency: "daily" },
  start: "2026-10-02T10:00:00",
  timeZone: "Europe/Paris",
  uid,
});

const instance = (uid: string) => ({
  duration: "PT1H",
  recurrenceId: "2026-10-03T10:00:00",
  start: "2026-10-03T11:00:00",
  timeZone: "Europe/Paris",
  uid,
});

describe("events as CalDAV resources", () => {
  test("the rows of a uid are one resource: a new row takes its name, and it is found by name or lowest id", () => {
    const { store, db } = setup();
    const calendar = String(store.listCalendars()[0]?.id);
    const named = store
      .writeEventResource(calendar, {
        destroy: [],
        href: "one.ics",
        writes: [{ event: series("one"), id: null }],
      })
      .unwrap();
    expect(named).toBeUndefined();
    // A received instance of the same uid joins the resource under its name.
    const joined = store
      .createEvent({ calendarId: calendar, event: instance("one") }, OWNER)
      .unwrap().id;
    const plain = store
      .createEvent({ calendarId: calendar, event: series("two") }, OWNER)
      .unwrap().id;
    expect(calendarInvariants(db)).toEqual([]);
    const [one] = store.calendarObjects(calendar, [{ href: "one.ics" }]);
    expect(one).toMatchObject({ href: "one.ics", uid: "one" });
    expect(one?.ids).toHaveLength(2);
    expect(one?.ids).toContain(Number(joined));
    expect(store.calendarObjects(calendar, [{ id: Number(plain) }])).toEqual([
      expect.objectContaining({ href: null, id: Number(plain), uid: "two" }),
    ]);
    // A row that is not its uid's lowest names nothing.
    expect(store.calendarObjects(calendar, [{ id: Number(joined) }])).toEqual(
      []
    );
    expect(store.eventHolder("one")).toMatchObject({ href: "one.ics" });

    const members = store.calendarMembers(calendar, { change: 0, id: 0 }, 10);
    expect(members.map((m) => m.href ?? m.id)).toEqual([
      "one.ics",
      Number(plain),
    ]);
    const [first] = members;
    const page = store.calendarMembers(
      calendar,
      { change: first?.change ?? 0, id: first?.at ?? 0 },
      10
    );
    expect(page.map((m) => m.id)).toEqual([Number(plain)]);
  });

  test("a Calendar's changes name what changed and what left by the name it had; a moved row takes none", () => {
    const { store, meta } = setup();
    const calendar = String(store.listCalendars()[0]?.id);
    const other = store.createCalendar({ name: "Other" }).unwrap();
    store
      .writeEventResource(calendar, {
        destroy: [],
        href: "gone.ics",
        writes: [{ event: series("gone"), id: null }],
      })
      .unwrap();
    const moving = store
      .createEvent({ calendarId: calendar, event: series("moving") }, OWNER)
      .unwrap().id;
    const since = { changeId: meta("change_counter"), eventId: null };
    const [gone] = store.calendarObjects(calendar, [{ href: "gone.ics" }]);
    store
      .writeEventResource(calendar, {
        destroy: (gone?.ids ?? []).map(String),
        writes: [],
      })
      .unwrap();
    store
      .replaceEvent(
        moving,
        {
          calendarId: other,
          event: store.getEvents([moving], OWNER).get(moving)?.event,
        },
        OWNER
      )
      .unwrap();
    const changes = store.calendarChangesSince(calendar, since, 10).unwrap();
    expect(changes.changed).toEqual([]);
    expect(changes.removed.map((r) => r.href ?? r.id)).toEqual([
      "gone.ics",
      Number(moving),
    ]);
    expect(changes.more).toBe(false);
    expect(
      store.calendarChangesSince(other, since, 10).unwrap().changed
    ).toEqual([expect.objectContaining({ href: null, id: Number(moving) })]);
    expect(store.calendarChanges().get(Number(calendar))).toBeGreaterThan(
      since.changeId
    );
    expect(
      store
        .calendarChangesSince(
          calendar,
          { changeId: meta("change_counter") + 1, eventId: null },
          10
        )
        .isErr()
    ).toBe(true);
  });

  test("a resource write is all or nothing", () => {
    const { store } = setup();
    const calendar = String(store.listCalendars()[0]?.id);
    const refused = store.writeEventResource(calendar, {
      destroy: [],
      href: "two.ics",
      writes: [
        { event: series("pair"), id: null },
        { event: { ...series("pair"), title: 7 }, id: null },
      ],
    });
    expect(refused.isErr()).toBe(true);
    expect(store.eventHolder("pair")).toBeNull();
  });
});
