import * as fc from "fast-check";
import { describe, expect, test } from "vitest";

import { formatLocal, parseLocal } from "../src/datetime";
import { Meter, readRule, ruleStarts } from "../src/rrule";
import type { Rule } from "../src/rrule";

const rule = (raw: Record<string, unknown>): Rule => {
  const read = readRule(raw);
  if (typeof read === "string") {
    throw new TypeError(read);
  }
  return read;
};

/** The first `n` start times, as LocalDateTimes. */
const starts = (
  start: string,
  raw: Record<string, unknown>,
  n = 20,
  from = start
): string[] => {
  const out: string[] = [];
  for (const time of ruleStarts(
    parseLocal(start) ?? 0,
    rule(raw),
    parseLocal(from) ?? 0,
    new Meter(200_000)
  )) {
    out.push(formatLocal(time));
    if (out.length >= n) {
      break;
    }
  }
  return out;
};

/** An optional byX list of one to four distinct values. */
const list = (min: number, max: number, negative: boolean) =>
  fc.option(
    fc.uniqueArray(
      fc
        .integer({ max, min: negative ? -max : min })
        .filter((n) => n !== 0 || min === 0),
      { maxLength: 4, minLength: 1 }
    ),
    { nil: undefined }
  );

const days = (...values: string[]) => values.map((v) => `${v}T09:00:00`);

// The examples of RFC 5545 §3.8.5.3, with their DTSTART as the event's start.
describe("RFC 5545 examples", () => {
  test("daily for 10 occurrences", () => {
    expect(
      starts("1997-09-02T09:00:00", { count: 10, frequency: "daily" })
    ).toEqual(
      days(
        ...Array.from(
          { length: 10 },
          (_, i) => `1997-09-${String(2 + i).padStart(2, "0")}`
        )
      )
    );
  });

  test("every 10 days, 5 occurrences", () => {
    expect(
      starts("1997-09-02T09:00:00", {
        count: 5,
        frequency: "daily",
        interval: 10,
      })
    ).toEqual(
      days("1997-09-02", "1997-09-12", "1997-09-22", "1997-10-02", "1997-10-12")
    );
  });

  test("weekly on Tuesday and Thursday for five weeks", () => {
    expect(
      starts("1997-09-02T09:00:00", {
        byDay: [{ day: "tu" }, { day: "th" }],
        firstDayOfWeek: "su",
        frequency: "weekly",
        until: "1997-10-07T00:00:00",
      })
    ).toEqual(
      days(
        "1997-09-02",
        "1997-09-04",
        "1997-09-09",
        "1997-09-11",
        "1997-09-16",
        "1997-09-18",
        "1997-09-23",
        "1997-09-25",
        "1997-09-30",
        "1997-10-02"
      )
    );
  });

  test("monthly on the first Friday for 10 occurrences", () => {
    expect(
      starts("1997-09-05T09:00:00", {
        byDay: [{ day: "fr", nthOfPeriod: 1 }],
        count: 10,
        frequency: "monthly",
      })
    ).toEqual(
      days(
        "1997-09-05",
        "1997-10-03",
        "1997-11-07",
        "1997-12-05",
        "1998-01-02",
        "1998-02-06",
        "1998-03-06",
        "1998-04-03",
        "1998-05-01",
        "1998-06-05"
      )
    );
  });

  test("every other month on the first and last Sunday", () => {
    expect(
      starts("1997-09-07T09:00:00", {
        byDay: [
          { day: "su", nthOfPeriod: 1 },
          { day: "su", nthOfPeriod: -1 },
        ],
        count: 10,
        frequency: "monthly",
        interval: 2,
      })
    ).toEqual(
      days(
        "1997-09-07",
        "1997-09-28",
        "1997-11-02",
        "1997-11-30",
        "1998-01-04",
        "1998-01-25",
        "1998-03-01",
        "1998-03-29",
        "1998-05-03",
        "1998-05-31"
      )
    );
  });

  test("monthly on the second-to-last Monday", () => {
    expect(
      starts("1997-09-22T09:00:00", {
        byDay: [{ day: "mo", nthOfPeriod: -2 }],
        count: 6,
        frequency: "monthly",
      })
    ).toEqual(
      days(
        "1997-09-22",
        "1997-10-20",
        "1997-11-17",
        "1997-12-22",
        "1998-01-19",
        "1998-02-16"
      )
    );
  });

  test("monthly on the third-to-last day", () => {
    expect(
      starts(
        "1997-09-28T09:00:00",
        { byMonthDay: [-3], frequency: "monthly" },
        6
      )
    ).toEqual(
      days(
        "1997-09-28",
        "1997-10-29",
        "1997-11-28",
        "1997-12-29",
        "1998-01-29",
        "1998-02-26"
      )
    );
  });

  test("yearly in June and July", () => {
    expect(
      starts("1997-06-10T09:00:00", {
        byMonth: ["6", "7"],
        count: 4,
        frequency: "yearly",
      })
    ).toEqual(days("1997-06-10", "1997-07-10", "1998-06-10", "1998-07-10"));
  });

  test("every 20th Monday of the year", () => {
    expect(
      starts(
        "1997-05-19T09:00:00",
        { byDay: [{ day: "mo", nthOfPeriod: 20 }], frequency: "yearly" },
        3
      )
    ).toEqual(days("1997-05-19", "1998-05-18", "1999-05-17"));
  });

  test("Monday of week 20", () => {
    expect(
      starts(
        "1997-05-12T09:00:00",
        { byDay: [{ day: "mo" }], byWeekNo: [20], frequency: "yearly" },
        3
      )
    ).toEqual(days("1997-05-12", "1998-05-11", "1999-05-17"));
  });

  test("every Friday the 13th", () => {
    expect(
      starts(
        "1997-09-02T09:00:00",
        { byDay: [{ day: "fr" }], byMonthDay: [13], frequency: "monthly" },
        6
      )
    ).toEqual(
      days(
        "1997-09-02",
        "1998-02-13",
        "1998-03-13",
        "1998-11-13",
        "1999-08-13",
        "2000-10-13"
      )
    );
  });

  test("the last work day of the month", () => {
    expect(
      starts(
        "1997-09-29T09:00:00",
        {
          byDay: ["mo", "tu", "we", "th", "fr"].map((day) => ({ day })),
          bySetPosition: [-1],
          frequency: "monthly",
        },
        6
      )
    ).toEqual(
      days(
        "1997-09-29",
        "1997-09-30",
        "1997-10-31",
        "1997-11-28",
        "1997-12-31",
        "1998-01-30"
      )
    );
  });

  test("the third Tuesday, Wednesday or Thursday", () => {
    expect(
      starts("1997-09-04T09:00:00", {
        byDay: [{ day: "tu" }, { day: "we" }, { day: "th" }],
        bySetPosition: [3],
        count: 3,
        frequency: "monthly",
      })
    ).toEqual(days("1997-09-04", "1997-10-07", "1997-11-06"));
  });

  test("every three hours", () => {
    expect(
      starts("1997-09-02T09:00:00", {
        frequency: "hourly",
        interval: 3,
        until: "1997-09-02T17:00:00",
      })
    ).toEqual([
      "1997-09-02T09:00:00",
      "1997-09-02T12:00:00",
      "1997-09-02T15:00:00",
    ]);
  });

  test("every 15 minutes, 6 times", () => {
    expect(
      starts("1997-09-02T09:00:00", {
        count: 6,
        frequency: "minutely",
        interval: 15,
      })
    ).toEqual(
      ["09:00", "09:15", "09:30", "09:45", "10:00", "10:15"].map(
        (t) => `1997-09-02T${t}:00`
      )
    );
  });

  test("the week start changes which weeks an interval keeps", () => {
    const byDay = [{ day: "tu" }, { day: "su" }];
    const raw = { byDay, count: 4, frequency: "weekly", interval: 2 };
    expect(
      starts("1997-08-05T09:00:00", { ...raw, firstDayOfWeek: "mo" })
    ).toEqual(days("1997-08-05", "1997-08-10", "1997-08-19", "1997-08-24"));
    expect(
      starts("1997-08-05T09:00:00", { ...raw, firstDayOfWeek: "su" })
    ).toEqual(days("1997-08-05", "1997-08-17", "1997-08-19", "1997-08-31"));
  });

  test("an invalid date is left out", () => {
    expect(
      starts("2007-01-15T09:00:00", {
        byMonthDay: [15, 30],
        count: 5,
        frequency: "monthly",
      })
    ).toEqual(
      days("2007-01-15", "2007-01-30", "2007-02-15", "2007-03-15", "2007-03-30")
    );
  });

  test("US presidential election day", () => {
    expect(
      starts(
        "1996-11-05T09:00:00",
        {
          byDay: [{ day: "tu" }],
          byMonth: ["11"],
          byMonthDay: [2, 3, 4, 5, 6, 7, 8],
          frequency: "yearly",
          interval: 4,
        },
        3
      )
    ).toEqual(days("1996-11-05", "2000-11-07", "2004-11-02"));
  });
});

// RFC 7529 §4.1's SKIP, which JSCalendar's `skip` maps.
describe("skip", () => {
  test("forward moves 29 February to 1 March", () => {
    expect(
      starts("2012-02-29T09:00:00", { frequency: "yearly", skip: "forward" }, 5)
    ).toEqual(
      days("2012-02-29", "2013-03-01", "2014-03-01", "2015-03-01", "2016-02-29")
    );
  });

  test("backward moves the 31st to the month's last day", () => {
    expect(
      starts(
        "2025-01-31T09:00:00",
        { byMonthDay: [31], frequency: "monthly", skip: "backward" },
        4
      )
    ).toEqual(days("2025-01-31", "2025-02-28", "2025-03-31", "2025-04-30"));
  });

  test("omit leaves the missing dates out", () => {
    expect(starts("2012-02-29T09:00:00", { frequency: "yearly" }, 3)).toEqual(
      days("2012-02-29", "2016-02-29", "2020-02-29")
    );
  });
});

describe("limits", () => {
  test("a rule without count starts near `from` rather than at its start", () => {
    const meter = new Meter(200_000);
    const out = [];
    for (const t of ruleStarts(
      parseLocal("1900-01-01T00:00:00") ?? 0,
      rule({ frequency: "secondly" }),
      parseLocal("2100-06-01T00:00:00") ?? 0,
      meter
    )) {
      out.push(formatLocal(t));
      if (out.length === 3) {
        break;
      }
    }
    expect(out).toContain("2100-06-01T00:00:00");
    expect(meter.spent).toBeLessThan(100_000);
  });

  test("a rule that matches nothing stops at the meter or the last date", () => {
    const meter = new Meter(50_000);
    const out = [
      ...ruleStarts(
        parseLocal("2025-01-01T00:00:00") ?? 0,
        rule({ byMonth: ["2"], byMonthDay: [30], frequency: "secondly" }),
        parseLocal("2025-01-01T00:00:00") ?? 0,
        meter
      ),
    ];
    expect(out).toEqual([parseLocal("2025-01-01T00:00:00")]);
    expect(meter.exhausted).toBe(true);
  });

  test("count and until together are invalid", () => {
    expect(
      readRule({ count: 2, frequency: "daily", until: "2025-01-01T00:00:00" })
    ).toBeTypeOf("string");
    expect(readRule({ frequency: "daily", rscale: "hebrew" })).toBeTypeOf(
      "string"
    );
    expect(readRule({ frequency: "daily", interval: 0 })).toBeTypeOf("string");
    expect(
      readRule({ byDay: [{ day: "mo", nthOfPeriod: 0 }], frequency: "monthly" })
    ).toBeTypeOf("string");
  });

  test("any rule ends within its meter, in order, without repeats", () => {
    const frequency = fc.constantFrom(
      "yearly",
      "monthly",
      "weekly",
      "daily",
      "hourly",
      "minutely",
      "secondly"
    );
    fc.assert(
      fc.property(
        fc.record(
          {
            byDay: fc.option(
              fc.array(
                fc.record({
                  day: fc.constantFrom(
                    "mo",
                    "tu",
                    "we",
                    "th",
                    "fr",
                    "sa",
                    "su"
                  ),
                  nthOfPeriod: fc.option(fc.integer({ max: 5, min: 1 }), {
                    nil: undefined,
                  }),
                }),
                { maxLength: 3, minLength: 1 }
              ),
              { nil: undefined }
            ),
            byHour: list(0, 23, false),
            byMonthDay: list(1, 31, true),
            bySetPosition: list(1, 5, true),
            count: fc.option(fc.integer({ max: 50, min: 1 }), {
              nil: undefined,
            }),
            frequency,
            interval: fc.integer({ max: 5, min: 1 }),
            skip: fc.constantFrom("omit", "forward", "backward"),
          },
          { requiredKeys: ["frequency"] }
        ),
        (raw) => {
          const clean = Object.fromEntries(
            Object.entries(raw).filter(([, v]) => v !== undefined)
          );
          const read = readRule(clean);
          if (typeof read === "string") {
            return;
          }
          const meter = new Meter(20_000);
          let last = -Infinity;
          let n = 0;
          for (const t of ruleStarts(
            parseLocal("2025-03-30T01:30:00") ?? 0,
            read,
            0,
            meter
          )) {
            expect(t).toBeGreaterThan(last);
            last = t;
            n += 1;
            if (n > 500) {
              break;
            }
          }
          expect(meter.spent).toBeLessThanOrEqual(20_000 + 2000);
        }
      ),
      { numRuns: 300 }
    );
  });
});
