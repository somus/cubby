import { describe, expect, it } from "vitest";

import { account, call, field, ok } from "./harness";

type Objects = Record<string, Record<string, unknown>>;
type Account = ReturnType<typeof account>;

const create = async (
  a: Account,
  events: Record<string, Record<string, unknown>>
) => {
  const calendarId = String(
    ((await field(a, "Calendar/get", {}, "list")) as Objects[])[0]?.id
  );
  const set = await ok(a, "CalendarEvent/set", {
    create: Object.fromEntries(
      Object.entries(events).map(([key, extra]) => [
        key,
        {
          calendarIds: { [calendarId]: true },
          duration: "PT1H",
          timeZone: "Etc/UTC",
          ...extra,
        },
      ])
    ),
  });
  expect(set.notCreated).toBeNull();
  return {
    calendarId,
    ids: Object.fromEntries(
      Object.entries(set.created as Objects).map(([key, value]) => [
        key,
        String(value.id),
      ])
    ),
  };
};

const query = async (a: Account, args: Record<string, unknown>) => {
  const result = await ok(a, "CalendarEvent/query", args);
  return result.ids as string[];
};

describe("CalendarEvent/query", () => {
  it("filters by calendar, time range, uid and text, and sorts by start", async () => {
    const a = account();
    const { calendarId, ids } = await create(a, {
      first: { start: "2024-03-01T09:00:00", title: "Budget review" },
      second: {
        description: "quarterly numbers",
        start: "2024-03-02T10:00:00",
        title: "Planning",
        uid: "u-2",
      },
      tokyo: {
        start: "2024-03-02T08:00:00",
        timeZone: "Asia/Tokyo",
        title: "Early",
      },
    });
    expect(
      await query(a, {
        filter: { inCalendar: calendarId },
        sort: [{ property: "start" }],
      })
    ).toEqual([ids.first, ids.tokyo, ids.second]);
    expect(
      await query(a, {
        filter: {
          after: "2024-03-01T00:00:00",
          before: "2024-03-02T00:00:00",
          inCalendar: calendarId,
        },
      })
    ).toEqual([ids.first, ids.tokyo]);
    expect(await query(a, { filter: { uid: "u-2" } })).toEqual([ids.second]);
    expect(await query(a, { filter: { text: "quarter" } })).toEqual([
      ids.second,
    ]);
    expect(await query(a, { filter: { title: "quarter" } })).toEqual([]);
    expect(
      await query(a, {
        filter: {
          conditions: [{ title: "budget" }, { title: "early" }],
          operator: "OR",
        },
        sort: [{ isAscending: false, property: "start" }],
      })
    ).toEqual([ids.tokyo, ids.first]);
    expect(
      await call(a, "CalendarEvent/query", { filter: { colour: "red" } })
    ).toMatchObject(["error", { type: "unsupportedFilter" }]);
    expect(
      await call(a, "CalendarEvent/query", { sort: [{ property: "title" }] })
    ).toMatchObject(["error", { type: "unsupportedSort" }]);
  });

  it("expands recurrences into synthetic ids that CalendarEvent/get resolves", async () => {
    const a = account();
    const { calendarId, ids } = await create(a, {
      rec: {
        recurrenceRule: { count: 5, frequency: "weekly" },
        start: "2024-04-01T09:00:00",
        title: "Weekly Standup",
      },
    });
    const master = ids.rec;
    expect(await query(a, { filter: { inCalendar: calendarId } })).toEqual([
      master,
    ]);
    const expanded = await ok(a, "CalendarEvent/query", {
      expandRecurrences: true,
      filter: {
        after: "2024-04-01T00:00:00",
        before: "2024-04-22T00:00:00",
        inCalendar: calendarId,
      },
    });
    expect(expanded.ids).toEqual([
      `${master}_20240401T090000`,
      `${master}_20240408T090000`,
      `${master}_20240415T090000`,
    ]);
    expect(expanded.canCalculateChanges).toBe(false);
    const list = (await field(
      a,
      "CalendarEvent/get",
      { ids: expanded.ids, properties: ["baseEventId", "start"] },
      "list"
    )) as Objects[];
    expect(list.map((e) => [e.baseEventId, e.start])).toEqual([
      [master, "2024-04-01T09:00:00"],
      [master, "2024-04-08T09:00:00"],
      [master, "2024-04-15T09:00:00"],
    ]);
    await ok(a, "CalendarEvent/set", {
      update: {
        [String(master)]: {
          recurrenceOverrides: { "2024-04-08T09:00:00": { excluded: true } },
        },
      },
    });
    expect(
      await query(a, {
        expandRecurrences: true,
        filter: { after: "2024-04-08T00:00:00", before: "2024-04-09T00:00:00" },
      })
    ).toEqual([]);
  });

  it("gets every listed occurrence of long counted series, each series stepped once", async () => {
    const a = account();
    // A counted rule is stepped from its start: two years of daily steps for each id would spend
    // the call's meter within the first three dozen of them.
    await create(
      a,
      Object.fromEntries(
        [4, 5, 6].map((day) => [
          `daily${day}`,
          {
            duration: "PT15M",
            recurrenceRule: { count: 2000, frequency: "daily" },
            start: `2024-11-0${day}T09:00:00`,
            timeZone: "Europe/Berlin",
          },
        ])
      )
    );
    const listed = await query(a, {
      expandRecurrences: true,
      filter: { after: "2026-09-28T00:00:00", before: "2026-12-13T23:59:59" },
      limit: 1000,
      timeZone: "Europe/Berlin",
    });
    expect(listed).toHaveLength(231);
    const got = await ok(a, "CalendarEvent/get", {
      ids: listed,
      properties: ["id"],
    });
    expect((got.list as Objects[]).map((e) => e.id)).toEqual(listed);
    expect(got.notFound).toEqual([]);
  });

  it("expands Bulwark's widest free-scroll month view, 784 days", async () => {
    const a = account();
    const { ids } = await create(a, {
      weekly: {
        recurrenceRule: { frequency: "weekly" },
        start: "2025-01-06T09:00:00",
      },
    });
    // October 2026's six-week grid, Mon 28 Sep to Sun 8 Nov, grown 365 days a side to whole weeks.
    const listed = await query(a, {
      expandRecurrences: true,
      filter: { after: "2025-09-22T00:00:00", before: "2027-11-14T23:59:59" },
      limit: 1000,
      timeZone: "Europe/Berlin",
    });
    expect(listed).toHaveLength(112);
    expect(listed[0]).toContain(ids.weekly);
  });

  it("refuses an expansion without both bounds, past 800 days, or past its limits", async () => {
    const a = account();
    await create(a, {
      busy: {
        recurrenceRule: { frequency: "minutely" },
        start: "2024-01-01T00:00:00",
      },
    });
    expect(
      await call(a, "CalendarEvent/query", {
        expandRecurrences: true,
        filter: { after: "2024-01-01T00:00:00" },
      })
    ).toMatchObject(["error", { type: "invalidArguments" }]);
    expect(
      await call(a, "CalendarEvent/query", {
        expandRecurrences: true,
        filter: { after: "2024-01-01T00:00:00", before: "2026-03-11T00:00:01" },
      })
    ).toMatchObject(["error", { type: "expandDurationTooLarge" }]);
    // A minutely rule passes 1,000 instances of the event in its first day.
    expect(
      await call(a, "CalendarEvent/query", {
        expandRecurrences: true,
        filter: { after: "2024-01-01T00:00:00", before: "2026-03-11T00:00:00" },
      })
    ).toMatchObject(["error", { type: "invalidArguments" }]);
    expect(
      await call(a, "CalendarEvent/query", {
        expandRecurrences: true,
        filter: { after: "2024-01-01T00:00:00", before: "2024-01-02T00:00:00" },
      })
    ).toMatchObject(["error", { type: "invalidArguments" }]);
  });

  it("refuses an expansion past its rule candidates as cannotCalculateOccurrences", async () => {
    const a = account();
    // Each event spends its 20,000-candidate share before reaching the window: 12 spend the 200,000.
    await create(
      a,
      Object.fromEntries(
        Array.from({ length: 12 }, (_, i) => [
          `busy${i}`,
          {
            recurrenceRule: { count: 1e9, frequency: "secondly" },
            start: "2024-01-01T00:00:00",
          },
        ])
      )
    );
    expect(
      await call(a, "CalendarEvent/query", {
        expandRecurrences: true,
        filter: { after: "2026-01-01T00:00:00", before: "2028-03-11T00:00:00" },
      })
    ).toMatchObject(["error", { type: "cannotCalculateOccurrences" }]);
  });

  it("refuses an expansion past 10,000 instances in the shape Bulwark expands on the client for", async () => {
    const a = account();
    // 14 daily series make some 11,000 occurrences in 784 days, each fewer than 1,000.
    const { ids } = await create(a, {
      ...Object.fromEntries(
        Array.from({ length: 14 }, (_, i) => [
          `daily${i}`,
          {
            recurrenceRule: { frequency: "daily" },
            start: `2025-01-0${(i % 7) + 1}T${String(8 + i).padStart(2, "0")}:00:00`,
          },
        ])
      ),
      once: { start: "2026-10-15T09:00:00" },
    });
    // Bulwark's fetchEvents: the expanded query, then on the refusal the same query unexpanded.
    const args = {
      filter: { after: "2025-09-22T00:00:00", before: "2027-11-14T23:59:59" },
      limit: 1000,
      position: 0,
      timeZone: "Europe/Berlin",
    };
    const [name, refusal] = await call(a, "CalendarEvent/query", {
      ...args,
      expandRecurrences: true,
    });
    expect(name).toBe("error");
    expect(refusal).toMatchObject({ type: "invalidArguments" });
    expect(String(refusal.description)).toMatch(
      /expanded recurrences exceeds/iu
    );
    const listed = await query(a, args);
    expect(listed.toSorted()).toEqual(Object.values(ids).toSorted());
    const got = await ok(a, "CalendarEvent/get", {
      ids: listed,
      properties: ["id", "recurrenceRule"],
      timeZone: "Europe/Berlin",
    });
    expect(
      (got.list as Objects[]).filter((e) => e.recurrenceRule !== undefined)
    ).toHaveLength(14);
  });

  it("runs a queryChanges' query only once an event changed, so a refused one answers only then", async () => {
    const a = account();
    const { ids } = await create(
      a,
      Object.fromEntries(
        Array.from({ length: 12 }, (_, i) => [
          `busy${i}`,
          {
            recurrenceRule: { count: 1e9, frequency: "secondly" },
            start: "2024-01-01T00:00:00",
          },
        ])
      )
    );
    const { queryState } = await ok(a, "CalendarEvent/query", {});
    const refused = {
      filter: { after: "2030-01-01T00:00:00", before: "2030-01-02T00:00:00" },
      sinceQueryState: queryState,
    };
    expect(await call(a, "CalendarEvent/query", refused)).toMatchObject([
      "error",
      { type: "cannotCalculateOccurrences" },
    ]);
    expect(await ok(a, "CalendarEvent/queryChanges", refused)).toMatchObject({
      added: [],
      removed: [],
    });
    await ok(a, "CalendarEvent/set", {
      update: { [String(ids.busy0)]: { title: "Changed" } },
    });
    expect(await call(a, "CalendarEvent/queryChanges", refused)).toMatchObject([
      "error",
      { type: "cannotCalculateOccurrences" },
    ]);
  });

  it("follows a query that does not expand with queryChanges, and pages by up to 1,000", async () => {
    const a = account();
    const { calendarId, ids } = await create(a, {
      one: { start: "2024-01-15T09:00:00" },
    });
    const args = {
      filter: { inCalendar: calendarId },
      sort: [{ isAscending: true, property: "start" }],
    };
    const first = await ok(a, "CalendarEvent/query", { ...args, limit: 5000 });
    expect(first).toMatchObject({ canCalculateChanges: true, limit: 1000 });
    const { ids: added } = await create(a, {
      two: { start: "2025-06-01T10:00:00" },
    });
    await ok(a, "CalendarEvent/set", { destroy: [ids.one] });
    const changes = await ok(a, "CalendarEvent/queryChanges", {
      ...args,
      sinceQueryState: first.queryState,
    });
    expect(changes).toMatchObject({
      added: [{ id: added.two, index: 0 }],
      removed: expect.arrayContaining([ids.one]),
    });
  });
});
