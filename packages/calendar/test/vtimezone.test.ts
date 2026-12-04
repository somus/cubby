import { describe, expect, test } from "vitest";

import { parseEvents } from "../src/ical-map";
import { writeICalendar } from "../src/ical-write";
import { offsetAt } from "../src/tz";
import { vtimezoneLines } from "../src/vtimezone";

const HOUR = 3_600_000;
const WEEKDAYS = ["SU", "MO", "TU", "WE", "TH", "FR", "SA"];

const offsetMs = (value: string): number => {
  const match = /^(?<sign>[+-])(?<h>\d\d)(?<m>\d\d)(?<s>\d\d)?$/u.exec(value);
  const g = match?.groups ?? {};
  const ms = (Number(g.h) * 3600 + Number(g.m) * 60 + Number(g.s ?? 0)) * 1000;
  return g.sign === "-" ? -ms : ms;
};

const localMs = (value: string): number =>
  Date.UTC(
    Number(value.slice(0, 4)),
    Number(value.slice(4, 6)) - 1,
    Number(value.slice(6, 8)),
    Number(value.slice(9, 11)),
    Number(value.slice(11, 13)),
    Number(value.slice(13, 15))
  );

/** The day of `year`'s month a BYDAY like `2SU` or `-1SU` names. */
const dayOf = (year: number, month: number, byDay: string): number => {
  const { n, d } = /^(?<n>-?\d)(?<d>[A-Z]{2})$/u.exec(byDay)?.groups ?? {};
  const weekday = WEEKDAYS.indexOf(d ?? "");
  const length = new Date(Date.UTC(year, month + 1, 0)).getUTCDate();
  if (Number(n) > 0) {
    const first = new Date(Date.UTC(year, month, 1)).getUTCDay();
    return 1 + ((weekday - first + 7) % 7) + (Number(n) - 1) * 7;
  }
  const last = new Date(Date.UTC(year, month, length)).getUTCDay();
  return length - ((last - weekday + 7) % 7);
};

interface Onset {
  at: number;
  to: number;
}

/** One observance's onsets: DTSTART, its RDATEs, and a yearly RRULE's up to the year of `until`. */
/** The onsets a yearly `BYMONTH=..;BYDAY=..` rule adds after `first`, to the year of `until`. */
const ruleOnsets = (
  rrule: string,
  first: number,
  until: number,
  shift: Onset
): Onset[] => {
  const { m, d } =
    /BYMONTH=(?<m>\d+);BYDAY=(?<d>\S+)$/u.exec(rrule)?.groups ?? {};
  const out: Onset[] = [];
  const month = Number(m) - 1;
  for (
    let year = new Date(first).getUTCFullYear() + 1;
    year <= new Date(until).getUTCFullYear();
    year += 1
  ) {
    const at = Date.UTC(year, month, dayOf(year, month, String(d)));
    out.push({ at: at + (first % 86_400_000) - shift.at, to: shift.to });
  }
  return out;
};

/** One observance's onsets: DTSTART, its RDATEs and its RRULE's. */
const onsetsOf = (fields: Record<string, string>, until: number): Onset[] => {
  const from = offsetMs(fields.TZOFFSETFROM ?? "");
  const to = offsetMs(fields.TZOFFSETTO ?? "");
  const starts = [fields.DTSTART, ...(fields.RDATE?.split(",") ?? [])]
    .filter((v): v is string => typeof v === "string")
    .map(localMs);
  return [
    ...starts.map((start) => ({ at: start - from, to })),
    ...(fields.RRULE === undefined
      ? []
      : ruleOnsets(fields.RRULE, starts[0] ?? 0, until, { at: from, to })),
  ];
};

/**
 * A VTIMEZONE read the way a receiving calendar reads it, independently of the writer: every
 * observance's onsets, and the offset at an instant the one of the latest onset not after it.
 */
const reader = (lines: string[], until: number) => {
  const onsets: Onset[] = [];
  let fields: Record<string, string> = {};
  for (const line of lines) {
    const colon = line.indexOf(":");
    const name = line.slice(0, colon);
    const value = line.slice(colon + 1);
    if (name === "BEGIN") {
      fields = {};
    } else if (name === "END" && value !== "VTIMEZONE") {
      onsets.push(...onsetsOf(fields, until));
    } else {
      fields[name] = value;
    }
  }
  onsets.sort((a, b) => a.at - b.at);
  return (at: number): number | undefined =>
    onsets.findLast((onset) => onset.at <= at)?.to;
};

/** Every 6 hours of the UTC years `first` to `last`, the VTIMEZONE's offset equals the engine's. */
const agrees = (zone: string, first: number, last: number, open = false) => {
  const end = Date.UTC(last + 1, 0, 1);
  const offset = reader(vtimezoneLines(zone, { first, last, open }), end);
  const wrong: string[] = [];
  for (let at = Date.UTC(first, 0, 1); at < end; at += 6 * HOUR) {
    if (offset(at) !== offsetAt(zone, at)) {
      wrong.push(new Date(at).toISOString());
    }
  }
  return wrong;
};

describe("VTIMEZONE from the engine's time zones (RFC 5545 3.6.5)", () => {
  test("a zone without changes is one STANDARD", () => {
    expect(
      vtimezoneLines("Asia/Kolkata", { first: 2026, last: 2026, open: true })
    ).toEqual([
      "BEGIN:VTIMEZONE",
      "TZID:Asia/Kolkata",
      "BEGIN:STANDARD",
      "DTSTART:20250101T000000",
      "TZOFFSETFROM:+0530",
      "TZOFFSETTO:+0530",
      "END:STANDARD",
      "END:VTIMEZONE",
    ]);
  });

  test("a DST zone of steady rules is a DAYLIGHT and a STANDARD, each with a yearly RRULE", () => {
    expect(
      vtimezoneLines("America/New_York", {
        first: 2026,
        last: 2026,
        open: true,
      })
    ).toEqual([
      "BEGIN:VTIMEZONE",
      "TZID:America/New_York",
      "BEGIN:DAYLIGHT",
      "DTSTART:20250309T020000",
      "TZOFFSETFROM:-0500",
      "TZOFFSETTO:-0400",
      "RRULE:FREQ=YEARLY;BYMONTH=3;BYDAY=2SU",
      "END:DAYLIGHT",
      "BEGIN:STANDARD",
      "DTSTART:20251102T020000",
      "TZOFFSETFROM:-0400",
      "TZOFFSETTO:-0500",
      "RRULE:FREQ=YEARLY;BYMONTH=11;BYDAY=1SU",
      "END:STANDARD",
      "END:VTIMEZONE",
    ]);
  });

  test("across a change of rules, each change is written explicitly", () => {
    // The United States moved DST in 2007: no one yearly rule makes 2005 to 2008.
    expect(
      vtimezoneLines("America/New_York", {
        first: 2006,
        last: 2007,
        open: false,
      })
    ).toEqual([
      "BEGIN:VTIMEZONE",
      "TZID:America/New_York",
      "BEGIN:STANDARD",
      "DTSTART:20050101T000000",
      "TZOFFSETFROM:-0500",
      "TZOFFSETTO:-0500",
      "END:STANDARD",
      "BEGIN:DAYLIGHT",
      "DTSTART:20050403T020000",
      "TZOFFSETFROM:-0500",
      "TZOFFSETTO:-0400",
      "RDATE:20060402T020000,20070311T020000,20080309T020000",
      "END:DAYLIGHT",
      "BEGIN:STANDARD",
      "DTSTART:20051030T020000",
      "TZOFFSETFROM:-0400",
      "TZOFFSETTO:-0500",
      "RDATE:20061029T020000,20071104T020000,20081102T020000",
      "END:STANDARD",
      "END:VTIMEZONE",
    ]);
  });

  test("a receiver reading it gets the engine's offset at every hour of the span", () => {
    for (const [zone, first, last, open] of [
      ["Europe/Berlin", 2026, 2026, true],
      ["America/New_York", 2004, 2010, false],
      ["Australia/Sydney", 2025, 2027, true],
      ["America/Sao_Paulo", 2017, 2021, false],
      ["Asia/Tehran", 2020, 2024, false],
      ["Europe/Moscow", 2010, 2015, false],
      ["Africa/Casablanca", 2018, 2021, false],
      ["Pacific/Chatham", 2026, 2027, true],
      ["Asia/Kathmandu", 2026, 2026, true],
    ] as const) {
      expect([zone, agrees(zone, first, last, open)]).toEqual([zone, []]);
    }
  });

  test("a written event's VTIMEZONE does not change what the reader reads", () => {
    const text = writeICalendar(
      "REQUEST",
      [
        {
          event: {
            duration: "PT1H",
            recurrenceRule: { frequency: "weekly" },
            start: "2026-11-02T10:00:00",
            timeZone: "America/New_York",
            title: "Weekly",
            uid: "weekly@example.org",
          },
        },
      ],
      Date.UTC(2026, 9, 23)
    );
    expect(text).toContain("BEGIN:VTIMEZONE\r\nTZID:America/New_York\r\n");
    expect(parseEvents(text)?.[0]).toMatchObject({
      start: "2026-11-02T10:00:00",
      timeZone: "America/New_York",
    });
  });
});
