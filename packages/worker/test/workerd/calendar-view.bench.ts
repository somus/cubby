/// <reference types="@cloudflare/vitest-plugin/types" />
/* oxlint-disable no-await-in-loop, no-console -- sequential local measurements; times are output, never assertions */
// Bulwark Lite 1.16.0's calendar refresh at realistic sizes (ADR 0027): on every Calendar or
// CalendarEvent StateChange it re-runs fetchEvents for the visible range, an expanded
// CalendarEvent/query paged by 1,000 until a short page, CalendarEvent/get of the ids in slices
// of maxObjectsInGet, then CalendarEvent/get of the base events of the occurrences. Its contact
// panel asks for the next year's first 500 occurrences, and its search for text, newest first.
// Each case counts statements, rows read and returned, returned bytes, the expansion meter's
// candidates and the event JSON parsed; the time is output only.
// Run: bunx vitest run --config packages/worker/vitest.bench.config.ts calendar-view
import { DEFAULT_LIMITS, METHODS } from "@cubby/jmap";
import type { MethodContext } from "@cubby/jmap";
import { durableObjectDb } from "@cubby/sql/durable-object";
import { AccountStore } from "@cubby/store";
import { env, runInDurableObject } from "cloudflare:test";
import { expect, test } from "vitest";

import { Meter } from "../../../calendar/src/rrule";
import type { Env } from "../../src/env";
import { benchResult } from "./bench-report";
import { measure, meterObject } from "./perf-meter";
import type { Probe, Work } from "./perf-meter";

const bindings = env as unknown as Env;
/** Events in the Account; fixed, as BENCH_EMAILS counts Emails and the limit is 50,000 events. */
const SIZES = [500, 2000, 10_000];
const DAY = 86_400_000;
/** "Now" for the fixture: events spread four years back and one ahead of it. */
const NOW = Date.UTC(2026, 9, 15, 12);
const FIRST = NOW - 4 * 365 * DAY;
const SPAN_DAYS = 5 * 365;
const ZONE = "Europe/Berlin";
const ZONES = [ZONE, ZONE, "America/New_York", "Asia/Tokyo", "Etc/UTC"];
/** The query and call meters' limit (LIMITS.candidatesPerQuery); an event's own share is smaller. */
const CALL_METER = 200_000;
/** CalendarEvent/get's properties as Bulwark asks for them (`es` in its client). */
const PROPERTIES = [
  "id",
  "@type",
  "uid",
  "calendarIds",
  "title",
  "description",
  "descriptionContentType",
  "created",
  "updated",
  "sequence",
  "start",
  "duration",
  "timeZone",
  "showWithoutTime",
  "utcStart",
  "utcEnd",
  "status",
  "freeBusyStatus",
  "privacy",
  "color",
  "keywords",
  "categories",
  "locale",
  "replyTo",
  "organizerCalendarAddress",
  "participants",
  "mayInviteSelf",
  "mayInviteOthers",
  "hideAttendees",
  "recurrenceId",
  "recurrenceIdTimeZone",
  "recurrenceRule",
  "recurrenceOverrides",
  "excludedRecurrenceRule",
  "useDefaultAlerts",
  "alerts",
  "locations",
  "virtualLocations",
  "links",
  "relatedTo",
  "isDraft",
  "isOrigin",
  "baseEventId",
];
/** Bulwark's RECURRENCE_BASE_PROPERTIES: what it hydrates each occurrence's base event with. */
const BASE_PROPERTIES = [
  "id",
  "recurrenceRule",
  "excludedRecurrenceRule",
  "recurrenceOverrides",
  "showWithoutTime",
  "timeZone",
  "duration",
];

/** A deterministic number in [0, 1) for event `i` and stream `k`. */
const rand = (i: number, k: number): number => {
  const x = Math.sin((i + 1) * 12.9898 + (k + 1) * 78.233) * 43_758.5453;
  return x - Math.floor(x);
};

const local = (ms: number): string => new Date(ms).toISOString().slice(0, 19);
const dayOf = (ms: number): string => local(ms).slice(0, 10);

/** What every event of the fixture has: a title, an hour, a location and two participants. */
const baseEvent = (i: number, day: number) => ({
  description: `Notes ${i}: review the plan, the open items and the next steps for the team.`,
  duration: rand(i, 3) < 0.7 ? "PT1H" : "PT30M",
  locations: { l1: { name: `Room ${i % 40}` } },
  participants: {
    p1: {
      calendarAddress: `mailto:person${i % 300}@example.com`,
      name: `Person ${i % 300}`,
      roles: { attendee: true },
    },
    p2: {
      calendarAddress: "mailto:me@example.org",
      name: "Me",
      roles: { owner: true },
    },
  },
  start: `${dayOf(day)}T${String(8 + Math.floor(rand(i, 2) * 10)).padStart(2, "0")}:00:00`,
  timeZone: ZONES[i % ZONES.length],
  title: `Meeting ${i}`,
  uid: `real-${i}`,
});

type Base = ReturnType<typeof baseEvent>;

/** A single event: a tenth all day and floating, a twentieth floating. */
const singleEvent = (base: Base, kind: number, day: number) => {
  const { timeZone: _, ...floating } = base;
  if (kind % 10 === 0) {
    return {
      ...floating,
      duration: "P1D",
      showWithoutTime: true,
      start: `${dayOf(day)}T00:00:00`,
    };
  }
  return kind % 20 === 1 ? floating : base;
};

/**
 * A series that ends: weekly until one to twelve months on, daily with a count, or weekly with a
 * moved, an excluded and a renamed instance.
 */
const endedSeries = (base: Base, i: number, kind: number, day: number) => {
  if (kind < 90) {
    const months = 1 + Math.floor(rand(i, 4) * 12);
    return {
      ...base,
      recurrenceRule: {
        frequency: "weekly",
        until: local(day + months * 30 * DAY),
        ...(kind % 2 === 0 ? { byDay: [{ day: "mo" }, { day: "we" }] } : {}),
      },
    };
  }
  if (kind < 94) {
    return {
      ...base,
      recurrenceRule: {
        count: 5 + Math.floor(rand(i, 5) * 25),
        frequency: "daily",
      },
    };
  }
  const time = base.start.slice(10);
  const week = (n: number) => `${dayOf(day + n * 7 * DAY)}${time}`;
  return {
    ...base,
    recurrenceOverrides: {
      [week(2)]: { start: `${dayOf(day + 15 * DAY)}${time}` },
      [week(3)]: { excluded: true },
      [week(5)]: { title: `Moved ${i}` },
    },
    recurrenceRule: {
      frequency: "weekly",
      until: local(day + (90 + Math.floor(rand(i, 6) * 90)) * DAY),
    },
  };
};

/** A series without end: monthly, a yearly floating birthday, a weekday standup or weekly. */
const openSeries = (base: Base, i: number, kind: number, day: number) => {
  if (kind === 96) {
    return { ...base, recurrenceRule: { frequency: "monthly" } };
  }
  if (kind === 97) {
    const { timeZone: _, ...floating } = base;
    return {
      ...floating,
      duration: "P1D",
      recurrenceRule: { frequency: "yearly" },
      showWithoutTime: true,
      start: `${dayOf(day)}T00:00:00`,
      title: `Birthday ${i}`,
    };
  }
  if (i % 500 === 98) {
    return {
      ...base,
      duration: "PT15M",
      recurrenceRule: {
        byDay: ["mo", "tu", "we", "th", "fr"].map((d) => ({ day: d })),
        frequency: "weekly",
      },
      title: `Standup ${i}`,
    };
  }
  return {
    ...base,
    recurrenceRule: { frequency: "weekly", interval: kind === 98 ? 2 : 1 },
  };
};

/**
 * Event `i` of a realistic calendar: four years of history and one ahead. 80% single events, 16%
 * series that end and 4% without end (one in 500 a weekday standup).
 */
const realisticEvent = (i: number) => {
  const day = FIRST + Math.floor(rand(i, 1) * SPAN_DAYS) * DAY;
  const base = baseEvent(i, day);
  const kind = i % 100;
  if (kind < 80) {
    return singleEvent(base, kind, day);
  }
  return kind < 96
    ? endedSeries(base, i, kind, day)
    : openSeries(base, i, kind, day);
};

interface Extra {
  candidates: number;
  parses: number;
  parsedBytes: number;
}

/** Counts the expansion meter's candidates and the JSON parsed while `flow` runs. */
const counting = async <T>(
  flow: () => Promise<T>
): Promise<{ extra: Extra; result: T }> => {
  const extra: Extra = { candidates: 0, parsedBytes: 0, parses: 0 };
  const { spend: original } = Meter.prototype;
  const { parse } = JSON;
  Meter.prototype.spend = function spend(this: Meter, n = 1) {
    if (this.limit === CALL_METER) {
      extra.candidates += n;
    }
    return original.call(this, n);
  };
  JSON.parse = ((text: string, reviver?: never) => {
    extra.parses += 1;
    extra.parsedBytes += text.length;
    return parse(text, reviver);
  }) as typeof JSON.parse;
  try {
    return { extra, result: await flow() };
  } finally {
    Meter.prototype.spend = original;
    JSON.parse = parse;
  }
};

type Responses = Record<string, unknown>;

const seed = (stub: DurableObjectStub, events: number): Promise<string> =>
  runInDurableObject(stub, (_object, state) => {
    const store = new AccountStore(durableObjectDb(state.storage));
    const calendarId = String(store.listCalendars()[0]?.id);
    for (let i = 0; i < events; i += 1) {
      store
        .createEvent({ calendarId, event: realisticEvent(i) }, { owner: true })
        .unwrap();
    }
    return calendarId;
  });

/** One method call inside the object, as the owner. */
const callIn = (
  stub: DurableObjectStub,
  accountId: string,
  method: string,
  args: object
): Promise<Responses> =>
  runInDurableObject(stub, async (_object, state) => {
    const db = durableObjectDb(state.storage);
    const entry = METHODS.get(method);
    if (entry?.kind !== "account") {
      throw new Error(`${method} must be an Account method`);
    }
    const ctx: MethodContext = {
      account: () => null,
      accountId,
      createdIds: new Map(),
      db,
      emit: () => {
        throw new Error(`${method} must not emit`);
      },
      limits: DEFAULT_LIMITS,
      now: Date.now,
      responseBudget: {
        remaining: 16 * 1024 * 1024,
        size: (value) => JSON.stringify(value).length,
      },
      role: "member",
      store: new AccountStore(db),
    };
    const result = await entry.handler({ accountId, ...args }, ctx);
    if (result.isErr()) {
      return { error: result.error };
    }
    return result.value as Responses;
  });

/** One phase's work, summed over its calls: statements, rows, the meters and the time. */
type Tally = Work & Extra & { calls: number; ms: number };

/** Runs one call under every meter and adds its work to `tally`. */
const step = async (
  probe: Probe,
  tally: Tally,
  run: () => Promise<Responses>
): Promise<Responses> => {
  let out: Responses = {};
  const started = performance.now();
  const { extra, result: work } = await counting(() =>
    measure(probe, async () => {
      out = await run();
    })
  );
  tally.ms += performance.now() - started;
  tally.calls += 1;
  for (const [key, value] of Object.entries({ ...work, ...extra }) as [
    keyof (Work & Extra),
    number,
  ][]) {
    tally[key] =
      key === "largestRowSet"
        ? Math.max(tally[key], value)
        : tally[key] + value;
  }
  if (out.error) {
    console.log(`refused: ${JSON.stringify(out.error)}`);
  }
  return out;
};

const emptyTally = (): Tally => ({
  calls: 0,
  candidates: 0,
  headerBytesScanned: 0,
  largestRowSet: 0,
  ms: 0,
  parsedBytes: 0,
  parses: 0,
  r2Bytes: 0,
  r2Ops: 0,
  returnedBytes: 0,
  returnedRows: 0,
  rowsRead: 0,
  rowsWritten: 0,
  statements: 0,
});

/** Reports one phase as a bench case, named without its result sizes so the name stays put. */
const report = (name: string, size: number, tally: Tally): void => {
  console.log(
    `${size} events | ${name}: ${JSON.stringify({ ...tally, ms: Math.round(tally.ms) })}`
  );
  benchResult(`calendar ${name}, ${size} events`, {
    ms: tally.ms,
    rowsRead: tally.rowsRead,
    statements: tally.statements,
  });
};

interface View {
  probe: Probe;
  size: number;
  call: (method: string, args: object) => Promise<Responses>;
  name: string;
}

/** Whether Bulwark answers the refusal by querying again unexpanded and expanding on the client. */
const fallsBack = (page: Responses): boolean =>
  /expanded recurrences exceeds/iu.test(
    (page.error as { description?: string } | undefined)?.description ?? ""
  );

/**
 * The expanded query, one page of `limit`, or pages of 1,000 until a short one when none is given.
 * Refused as past the instance limits, it starts over unexpanded, counted in `fallback`, and its
 * ids are base events.
 */
const queryIds = async (
  { probe, call }: View,
  tallies: { query: Tally; fallback: Tally },
  filter: { after: string; before: string },
  options: { sort?: object[]; limit?: number }
): Promise<{ ids: string[]; expanded: boolean }> => {
  const ids: string[] = [];
  const limit = options.limit ?? 1000;
  const base = { filter, limit, sort: options.sort, timeZone: ZONE };
  let expanded = true;
  for (let position = 0; ;) {
    const args = { ...base, expandRecurrences: expanded, position };
    const page = await step(
      probe,
      expanded ? tallies.query : tallies.fallback,
      () => call("CalendarEvent/query", args)
    );
    // Only an expanded query is refused so; Bulwark starts over from the first page.
    if (fallsBack(page)) {
      expanded = false;
      ids.length = 0;
      position = 0;
      continue;
    }
    const found = (page.ids as string[] | undefined) ?? [];
    ids.push(...found);
    if (options.limit !== undefined || found.length < limit) {
      return { expanded, ids };
    }
    position += found.length;
  }
};

/** CalendarEvent/get of `ids` in slices of 500, with `properties`. */
const getAll = async (
  { probe, call }: View,
  tally: Tally,
  ids: readonly string[],
  properties: readonly string[]
): Promise<Responses[]> => {
  const lists: Responses[] = [];
  for (let at = 0; at < ids.length; at += 500) {
    const got = await step(probe, tally, () =>
      call("CalendarEvent/get", {
        ids: ids.slice(at, at + 500),
        properties,
        timeZone: ZONE,
      })
    );
    lists.push(...(got.list as Responses[]));
  }
  return lists;
};

/**
 * Bulwark's fetchEvents: the query paged by 1,000 until a short page, the ids fetched in slices of
 * 500, then the base events of the occurrences; each phase reported on its own.
 */
const fetchEvents = async (
  view: View,
  filter: { after: string; before: string },
  options: { sort?: object[]; limit?: number } = {}
) => {
  const phases = {
    fallback: emptyTally(),
    get: emptyTally(),
    hydrate: emptyTally(),
    query: emptyTally(),
  };
  const { ids, expanded } = await queryIds(view, phases, filter, options);
  const events = await getAll(view, phases.get, ids, PROPERTIES);
  const bases = new Set(events.map((event) => String(event.baseEventId ?? "")));
  bases.delete("");
  await getAll(view, phases.hydrate, [...bases], BASE_PROPERTIES);
  for (const [phase, tally] of Object.entries(phases)) {
    if (tally.calls > 0) {
      report(`${view.name}: ${phase}`, view.size, tally);
    }
  }
  return expanded ? `${ids.length} occurrences` : `${ids.length} base events`;
};

test("Bulwark's calendar refresh at realistic sizes", async () => {
  for (const size of SIZES) {
    const accountId = `bench-calendar-${size}`;
    const stub = bindings.ACCOUNT.get(bindings.ACCOUNT.idFromName(accountId));
    const probe = await meterObject(stub);
    await seed(stub, size);
    const call = (method: string, args: object) =>
      callIn(stub, accountId, method, args);
    const view = (name: string): View => ({ call, name, probe, size });
    // Free scroll (Bulwark's default) shows the month grid and 30 days after: Mon 28 Sep to Sun 13
    // Dec 2026 for October.
    const month = await fetchEvents(view("month view"), {
      after: "2026-09-28T00:00:00",
      before: "2026-12-13T23:59:59",
    });
    // The same window grown twice after: 30, 60, 120 and 240 days.
    const scrolled = await fetchEvents(
      view("month view scrolled 240 days on"),
      { after: "2026-09-28T00:00:00", before: "2027-07-11T23:59:59" }
    );
    // Grown to Bulwark 1.17.1's cap, 365 days a side and out to whole weeks: 784 days.
    const widest = await fetchEvents(view("month view scrolled to the cap"), {
      after: "2025-09-22T00:00:00",
      before: "2027-11-14T23:59:59",
    });
    // The contact panel: the next year's first 500 occurrences, ascending.
    const upcoming = await fetchEvents(
      view("upcoming year, first 500"),
      { after: local(NOW), before: local(NOW + 365 * DAY) },
      { limit: 500, sort: [{ isAscending: true, property: "start" }] }
    );
    const search = emptyTally();
    await step(probe, search, () =>
      call("CalendarEvent/query", {
        filter: { text: "room 12" },
        limit: 50,
        sort: [{ isAscending: false, property: "start" }],
        timeZone: ZONE,
      })
    );
    report("search 'room 12', newest first, 50", size, search);
    console.log(
      `${size} events | month ${month}, scrolled ${scrolled}, widest ${widest}, upcoming ${upcoming}`
    );
    expect(month).toMatch(/^[1-9]\d* occurrences$/u);
  }
});

/**
 * Three daily series with a count of 2,000, begun in November 2024: a counted rule is stepped from
 * its start, so a get that checked each of the month's 231 ids on its own spent its one meter and
 * answered 140 notFound. It walks each series once.
 */
test("Bulwark's month view over three long counted series", async () => {
  const accountId = "bench-calendar-counted";
  const stub = bindings.ACCOUNT.get(bindings.ACCOUNT.idFromName(accountId));
  const probe = await meterObject(stub);
  await runInDurableObject(stub, (_object, state) => {
    const store = new AccountStore(durableObjectDb(state.storage));
    const calendarId = String(store.listCalendars()[0]?.id);
    for (let i = 0; i < 3; i += 1) {
      store
        .createEvent(
          {
            calendarId,
            event: {
              duration: "PT15M",
              recurrenceRule: { count: 2000, frequency: "daily" },
              start: `2024-11-0${4 + i}T09:00:00`,
              timeZone: ZONE,
              title: `Daily ${i}`,
              uid: `counted-${i}`,
            },
          },
          { owner: true }
        )
        .unwrap();
    }
  });
  const call = (method: string, args: object) =>
    callIn(stub, accountId, method, args);
  const query = emptyTally();
  const page = await step(probe, query, () =>
    call("CalendarEvent/query", {
      expandRecurrences: true,
      filter: { after: "2026-09-28T00:00:00", before: "2026-12-13T23:59:59" },
      limit: 1000,
      timeZone: ZONE,
    })
  );
  report("counted series: month query", 3, query);
  const ids = page.ids as string[];
  const get = emptyTally();
  const got = await step(probe, get, () =>
    call("CalendarEvent/get", { ids, properties: PROPERTIES, timeZone: ZONE })
  );
  report("counted series: get of the month's ids", 3, get);
  expect(ids).toHaveLength(231);
  expect(got.notFound).toEqual([]);
});
