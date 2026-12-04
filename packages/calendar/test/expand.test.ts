import * as fc from "fast-check";
import { describe, expect, test } from "vitest";

import { formatUtc, parseUtc } from "../src/datetime";
import {
  envelopeOf,
  eventOccurrences,
  isOccurrence,
  LIMITS,
  occurrenceEvent,
  occurrences,
  startUtcOf,
} from "../src/expand";
import { checkEvent } from "../src/jscalendar";
import { Meter } from "../src/rrule";
import { eventText, keepParticipants, privateView } from "../src/views";

const event = (extra: Record<string, unknown> = {}) => ({
  "@type": "Event",
  duration: "PT1H",
  start: "2024-04-01T09:00:00",
  timeZone: "Europe/Berlin",
  title: "Standup",
  uid: "u1",
  version: "2.0",
  ...extra,
});

const window = (after: string, before: string) => ({
  after: parseUtc(after) ?? 0,
  before: parseUtc(before) ?? 0,
});

const ids = (found: ReturnType<typeof occurrences>) =>
  typeof found === "string"
    ? found
    : found.map((o) => [o.recurrenceId, formatUtc(o.startUtc)]);

describe("occurrences", () => {
  test("an event that does not recur is its one occurrence", () => {
    expect(
      ids(
        occurrences(
          event(),
          window("2024-04-01T00:00:00Z", "2024-04-02T00:00:00Z"),
          null,
          new Meter(1000)
        )
      )
    ).toEqual([[null, "2024-04-01T07:00:00Z"]]);
    expect(
      ids(
        occurrences(
          event(),
          window("2024-04-02T00:00:00Z", "2024-04-03T00:00:00Z"),
          null,
          new Meter(1000)
        )
      )
    ).toEqual([]);
  });

  test("a weekly rule keeps its local time across a DST change, less exclusions, plus additions", () => {
    const weekly = event({
      recurrenceOverrides: {
        "2024-03-20T12:00:00": { title: "Extra" },
        "2024-04-08T09:00:00": { excluded: true },
        "2024-04-15T09:00:00": { start: "2024-04-15T11:00:00" },
      },
      recurrenceRule: { count: 4, frequency: "weekly" },
      start: "2024-03-18T09:00:00",
    });
    expect(
      ids(
        occurrences(
          weekly,
          window("2024-03-01T00:00:00Z", "2024-05-01T00:00:00Z"),
          null,
          new Meter(10_000)
        )
      )
    ).toEqual([
      ["2024-03-18T09:00:00", "2024-03-18T08:00:00Z"],
      ["2024-03-20T12:00:00", "2024-03-20T11:00:00Z"],
      ["2024-03-25T09:00:00", "2024-03-25T08:00:00Z"],
      // Summer time from 31 March: the same 09:00 is an hour earlier in UTC.
      ["2024-04-01T09:00:00", "2024-04-01T07:00:00Z"],
      // Past the rule's count, so an added occurrence, moved to 11:00.
      ["2024-04-15T09:00:00", "2024-04-15T09:00:00Z"],
    ]);
  });

  test("a rule that steps finer than a skipped day keeps the starts after it", () => {
    // Apia skipped 2011-12-30: its local hours move a day forward, and 2011-12-31's hours follow at
    // the same instants, a day's step back in UTC.
    const found = occurrences(
      event({
        recurrenceRule: { "@type": "RecurrenceRule", frequency: "hourly" },
        start: "2011-12-29T22:00:00",
        timeZone: "Pacific/Apia",
      }),
      window("2011-12-30T10:00:00Z", "2011-12-30T12:00:00Z"),
      null,
      new Meter(1000)
    );
    expect(ids(found)).toEqual([
      ["2011-12-30T00:00:00", "2011-12-30T10:00:00Z"],
      ["2011-12-31T00:00:00", "2011-12-30T10:00:00Z"],
      ["2011-12-30T01:00:00", "2011-12-30T11:00:00Z"],
      ["2011-12-31T01:00:00", "2011-12-30T11:00:00Z"],
    ]);
  });

  test("a floating event is read in the zone it is asked in", () => {
    const floating = event({ timeZone: undefined });
    const [one] = occurrences(
      floating,
      window("2024-04-01T00:00:00Z", "2024-04-02T00:00:00Z"),
      "Asia/Tokyo",
      new Meter(100)
    ) as { startUtc: number }[];
    expect(formatUtc(one?.startUtc ?? 0)).toBe("2024-04-01T00:00:00Z");
  });

  test("past the per-event limit or the meter, the expansion says so", () => {
    const daily = event({ recurrenceRule: { frequency: "secondly" } });
    const wide = window("2024-04-01T00:00:00Z", "2024-04-02T00:00:00Z");
    expect(occurrences(daily, wide, null, new Meter(1_000_000), 1000)).toBe(
      "tooMany"
    );
    expect(occurrences(daily, wide, null, new Meter(500), 100_000)).toBe(
      "exhausted"
    );
  });

  test("an event past its share of the query's meter stands for its start alone", () => {
    // Every second of every year is a candidate; the last of each year is its occurrence.
    const costly = event({
      recurrenceRule: {
        byHour: Array.from({ length: 24 }, (_, i) => i),
        byMinute: Array.from({ length: 60 }, (_, i) => i),
        bySecond: Array.from({ length: 60 }, (_, i) => i),
        bySetPosition: [-1],
        frequency: "yearly",
      },
    });
    const meter = new Meter(LIMITS.candidatesPerQuery);
    expect(
      ids(
        eventOccurrences(
          costly,
          window("2024-04-01T00:00:00Z", "2024-04-02T00:00:00Z"),
          null,
          meter
        )
      )
    ).toEqual([["2024-04-01T09:00:00", "2024-04-01T07:00:00Z"]]);
    expect(meter.spent).toBeLessThanOrEqual(LIMITS.candidatesPerEvent + 1);
    expect(meter.exhausted).toBe(false);
    // The query's own meter, once spent, still stops the query.
    const spent = new Meter(10);
    expect(
      eventOccurrences(
        costly,
        window("2024-04-01T00:00:00Z", "2024-04-02T00:00:00Z"),
        null,
        spent
      )
    ).toBe("exhausted");
  });

  test("an override with a null timeZone is floating, read in the zone asked", () => {
    const weekly = event({
      recurrenceOverrides: { "2024-04-08T09:00:00": { timeZone: null } },
      recurrenceRule: { count: 2, frequency: "weekly" },
    });
    expect(
      ids(
        occurrences(
          weekly,
          window("2024-04-08T00:00:00Z", "2024-04-09T00:00:00Z"),
          "Asia/Tokyo",
          new Meter(1000)
        )
      )
    ).toEqual([["2024-04-08T09:00:00", "2024-04-08T00:00:00Z"]]);
  });
});

describe("one occurrence", () => {
  const weekly = event({
    recurrenceOverrides: {
      "2024-04-08T09:00:00": { start: "2024-04-08T10:00:00", title: "Moved" },
    },
    recurrenceRule: { frequency: "weekly" },
  });

  test("a recurrence id names an occurrence the rule or an override makes", () => {
    expect(isOccurrence(weekly, "2024-04-15T09:00:00", new Meter(1000))).toBe(
      true
    );
    expect(isOccurrence(weekly, "2024-04-08T09:00:00", new Meter(1000))).toBe(
      true
    );
    expect(isOccurrence(weekly, "2024-04-16T09:00:00", new Meter(1000))).toBe(
      false
    );
    expect(isOccurrence(event(), "2024-04-01T09:00:00", new Meter(1000))).toBe(
      false
    );
  });

  test("an occurrence is the base with its override, without rule or overrides", () => {
    expect(occurrenceEvent(weekly, "2024-04-08T09:00:00")).toEqual({
      ...event(),
      recurrenceId: "2024-04-08T09:00:00",
      recurrenceIdTimeZone: "Europe/Berlin",
      start: "2024-04-08T10:00:00",
      title: "Moved",
    });
  });
});

describe("envelopes", () => {
  test("a rule without end leaves the envelope open; count and until close it", () => {
    expect(
      envelopeOf(
        event({ recurrenceRule: { frequency: "daily" } }),
        new Meter(1000)
      ).end
    ).toBeNull();
    const counted = envelopeOf(
      event({ recurrenceRule: { count: 3, frequency: "daily" } }),
      new Meter(1000)
    );
    expect(formatUtc(counted.end ?? 0)).toBe("2024-04-05T08:00:00Z");
    expect(formatUtc(counted.start)).toBe("2024-03-30T07:00:00Z");
    const until = envelopeOf(
      event({
        recurrenceRule: { frequency: "daily", until: "2024-04-10T00:00:00" },
      }),
      new Meter(1000)
    );
    expect(formatUtc(until.end ?? 0)).toBe("2024-04-11T23:00:00Z");
  });

  test("a count past the meter leaves the end open", () => {
    expect(
      envelopeOf(
        event({ recurrenceRule: { count: 1_000_000, frequency: "secondly" } }),
        new Meter(1000)
      ).end
    ).toBeNull();
  });

  test("the start sort key reads a floating event as UTC", () => {
    expect(formatUtc(startUtcOf(event({ timeZone: undefined })))).toBe(
      "2024-04-01T09:00:00Z"
    );
  });
});

describe("validation", () => {
  test("a valid event has no problem", () => {
    expect(
      checkEvent(event({ recurrenceRule: { frequency: "weekly" } }))
    ).toBeNull();
  });

  test.each([
    [{ start: "2024-04-01" }, "start"],
    [{ start: "1850-01-01T00:00:00" }, "start"],
    [{ timeZone: "Mars/Base" }, "timeZone"],
    [{ duration: "1 hour" }, "duration"],
    [{ recurrenceRules: [{ frequency: "daily" }] }, "recurrenceRules"],
    [{ method: "request" }, "method"],
    [{ Title: "x" }, "Title"],
    [{ version: "1.0" }, "version"],
    [{ keywords: { __proto__x: true, constructor: true } }, "keywords"],
    [{ links: { a: { blobId: "B1", rel: "enclosure" } } }, "links"],
    [
      { recurrenceOverrides: { "2024-04-08T09:00:00": { uid: "other" } } },
      "recurrenceOverrides",
    ],
    [
      {
        recurrenceOverrides: {
          "2024-04-08T09:00:00": { excluded: true, title: "x" },
        },
      },
      "recurrenceOverrides",
    ],
    [
      {
        recurrenceOverrides: {
          "2024-04-08T09:00:00": { "locations/a/name": "x" },
        },
      },
      "recurrenceOverrides",
    ],
    [
      {
        recurrenceId: "2024-04-08T09:00:00",
        recurrenceRule: { frequency: "daily" },
      },
      "recurrenceId",
    ],
    [{ endTimeZone: "Europe/Paris", timeZone: undefined }, "endTimeZone"],
    [{ color: "not-a-color" }, "color"],
  ])("%j is invalid at %s", (extra, property) => {
    const clean = Object.fromEntries(
      Object.entries(event(extra)).filter(([, v]) => v !== undefined)
    );
    expect(checkEvent(clean)?.properties).toContain(property);
  });

  test("unknown and vendor properties are kept, an override's pointer must have a parent", () => {
    expect(
      checkEvent(event({ "example.com:x": { any: 1 }, futureThing: [1] }))
    ).toBeNull();
    expect(
      checkEvent(
        event({
          locations: { a: { name: "Room" } },
          recurrenceOverrides: {
            "2024-04-08T09:00:00": { "locations/a/name": "Hall" },
          },
        })
      )
    ).toBeNull();
  });
});

describe("views", () => {
  const scheduled = event({
    participants: {
      boss: {
        calendarAddress: "mailto:b@example.com",
        name: "Boss",
        roles: { owner: true },
      },
      me: {
        calendarAddress: "mailto:me@example.com",
        email: "me@example.com",
        name: "Me",
      },
    },
    privacy: "private",
    recurrenceOverrides: {
      "2024-04-08T09:00:00": {
        "participants/me/participationStatus": "declined",
        title: "Secret plan",
      },
    },
    recurrenceRule: { frequency: "weekly" },
  });

  test("a private event shows only time and metadata to a sharee", () => {
    const seen = privateView(scheduled);
    expect(seen.title).toBeUndefined();
    expect(seen.participants).toBeUndefined();
    expect(seen.recurrenceOverrides).toEqual({ "2024-04-08T09:00:00": {} });
    expect(seen.start).toBe("2024-04-01T09:00:00");
  });

  test("participants left out go from the base and the overrides", () => {
    const owners = keepParticipants(
      scheduled,
      (p) => (p.roles as { owner?: boolean } | undefined)?.owner === true
    );
    expect(Object.keys(owners.participants as object)).toEqual(["boss"]);
    expect(owners.recurrenceOverrides).toEqual({
      "2024-04-08T09:00:00": { title: "Secret plan" },
    });
  });

  test("search text includes the overrides'", () => {
    const text = eventText(scheduled);
    expect(text.title).toEqual(["Standup", "Secret plan"]);
    expect(text.owner).toEqual(["Boss"]);
    expect(text.participant).toContain("me@example.com");
  });
});

const weekday = fc.constantFrom("mo", "tu", "we", "th", "fr", "sa", "su");

/** One to `maxLength` distinct integers from `min` to `max`, never 0 unless `min` is. */
const ints = (min: number, max: number, maxLength: number) =>
  fc.uniqueArray(
    fc.integer({ max, min }).filter((n) => n !== 0 || min === 0),
    { maxLength, minLength: 1 }
  );

/** `arb`'s value one time in `1 + absent`, else undefined: an optional member, mostly left out. */
const sometimes = <T>(arb: fc.Arbitrary<T>, absent = 2) =>
  fc.oneof(
    // oxlint-disable-next-line unicorn/no-useless-undefined -- an absent member is the value
    { arbitrary: fc.constant(undefined), weight: absent },
    { arbitrary: arb, weight: 1 }
  );

describe("days made from a rule's lists", () => {
  // A rule with bySetPosition takes the literal path, every day of each period filtered; keeping
  // positions 1 to 400 keeps every candidate of a period that has at most 400 (one time a day).
  test("are the days filtered from every day of the period", () => {
    fc.assert(
      fc.property(
        fc.record({
          byDay: sometimes(
            fc.array(fc.record({ day: weekday }), {
              maxLength: 3,
              minLength: 1,
            })
          ),
          byHour: sometimes(ints(0, 23, 1)),
          byMonth: sometimes(
            fc.uniqueArray(fc.integer({ max: 12, min: 1 }).map(String), {
              maxLength: 3,
              minLength: 1,
            }),
            4
          ),
          byMonthDay: sometimes(ints(-31, 31, 3), 4),
          count: sometimes(fc.integer({ max: 200, min: 1 })),
          firstDayOfWeek: weekday,
          // Weekly and monthly twice as often as yearly, whose one day a year a window often misses.
          frequency: fc.constantFrom(
            "yearly",
            "monthly",
            "monthly",
            "weekly",
            "weekly"
          ),
          interval: fc.integer({ max: 2, min: 1 }),
          skip: fc.constantFrom("omit", "forward", "backward"),
        }),
        fc.date({
          max: new Date("2028-12-31T00:00:00Z"),
          min: new Date("2020-01-01T00:00:00Z"),
          noInvalidDate: true,
        }),
        fc.option(
          fc.constantFrom(
            "Europe/Berlin",
            "America/New_York",
            "Australia/Lord_Howe",
            "Asia/Kolkata"
          ),
          { nil: undefined }
        ),
        fc.integer({ max: 900, min: 0 }),
        fc.integer({ max: 400, min: 60 }),
        (raw, start, timeZone, offset, length) => {
          const recurrenceRule = Object.fromEntries(
            Object.entries(raw).filter(([, v]) => v !== undefined)
          );
          const base = event({
            recurrenceRule,
            start: formatUtc(start.getTime()).slice(0, 19),
            timeZone,
          });
          const literal = {
            ...base,
            recurrenceRule: {
              ...recurrenceRule,
              bySetPosition: Array.from({ length: 400 }, (_, i) => i + 1),
            },
          };
          // From two days before the start, so most windows hold occurrences.
          const from = start.getTime() + (offset - 2) * 86_400_000;
          const span = { after: from, before: from + length * 86_400_000 };
          const listed = new Meter(10_000_000);
          const filtered = new Meter(10_000_000);
          const made = occurrences(base, span, "America/Sao_Paulo", listed);
          expect(made).toEqual(
            occurrences(literal, span, "America/Sao_Paulo", filtered)
          );
          expect(listed.spent).toBeLessThanOrEqual(filtered.spent);
        }
      ),
      { numRuns: 500 }
    );
  });
});
