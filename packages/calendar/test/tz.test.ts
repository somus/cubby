import { describe, expect, test } from "vitest";

import {
  formatLocal,
  formatUtc,
  HOUR_MS,
  parseLocal,
  parseUtc,
} from "../src/datetime";
import { intlReads, isTimeZoneId, offsetAt, toLocal, toUtc } from "../src/tz";

const utc = (local: string, zone: string | null) =>
  formatUtc(toUtc(parseLocal(local) ?? 0, zone));

describe("time zones", () => {
  test("IANA names are zones; offsets, unknown names and odd shapes are not", () => {
    expect(isTimeZoneId("America/New_York")).toBe(true);
    expect(isTimeZoneId("Etc/UTC")).toBe(true);
    expect(isTimeZoneId("+05:00")).toBe(false);
    expect(isTimeZoneId("Mars/Olympus_Mons")).toBe(false);
    expect(isTimeZoneId("")).toBe(false);
    expect(isTimeZoneId(42)).toBe(false);
  });

  test("a zone is taken only in Intl's own letter case; links keep theirs", () => {
    expect(isTimeZoneId("europe/paris")).toBe(false);
    expect(isTimeZoneId("EUROPE/PARIS")).toBe(false);
    expect(isTimeZoneId("US/Eastern")).toBe(true);
    expect(offsetAt("US/Eastern", parseUtc("2024-01-15T12:00:00Z") ?? 0)).toBe(
      -5 * HOUR_MS
    );
  });

  test("offsets follow daylight saving", () => {
    expect(
      offsetAt("America/New_York", parseUtc("2024-01-15T12:00:00Z") ?? 0)
    ).toBe(-5 * HOUR_MS);
    expect(
      offsetAt("America/New_York", parseUtc("2024-07-15T12:00:00Z") ?? 0)
    ).toBe(-4 * HOUR_MS);
    // The 2024 spring transition is at 07:00Z.
    expect(
      offsetAt("America/New_York", parseUtc("2024-03-10T06:59:59Z") ?? 0)
    ).toBe(-5 * HOUR_MS);
    expect(
      offsetAt("America/New_York", parseUtc("2024-03-10T07:00:00Z") ?? 0)
    ).toBe(-4 * HOUR_MS);
    expect(offsetAt("Asia/Kolkata", 0)).toBe(5.5 * HOUR_MS);
  });

  test("a gap or overlap takes the offset before the transition (jscalendarbis 1.5.5)", () => {
    expect(utc("2020-11-01T01:30:00", "America/Los_Angeles")).toBe(
      "2020-11-01T08:30:00Z"
    );
    expect(utc("2020-10-04T02:30:00", "Australia/Melbourne")).toBe(
      "2020-10-03T16:30:00Z"
    );
    expect(utc("2024-03-10T02:30:00", "America/New_York")).toBe(
      "2024-03-10T07:30:00Z"
    );
    expect(utc("2024-03-10T03:30:00", "America/New_York")).toBe(
      "2024-03-10T07:30:00Z"
    );
    expect(utc("2024-06-01T12:00:00", null)).toBe("2024-06-01T12:00:00Z");
  });

  test("local and UTC round-trip outside transitions", () => {
    for (const zone of [
      "Europe/Berlin",
      "Pacific/Chatham",
      "America/St_Johns",
      "Asia/Tokyo",
    ]) {
      for (let month = 1; month <= 12; month += 1) {
        const local =
          parseLocal(`2025-${String(month).padStart(2, "0")}-15T12:34:56`) ?? 0;
        expect(formatLocal(toLocal(toUtc(local, zone), zone))).toBe(
          formatLocal(local)
        );
      }
    }
  });

  test("a zone-year is read from Intl once, then from the table", () => {
    offsetAt("Europe/Lisbon", parseUtc("2031-05-01T00:00:00Z") ?? 0);
    const before = intlReads.count;
    for (let day = 1; day < 300; day += 1) {
      offsetAt(
        "Europe/Lisbon",
        (parseUtc("2031-01-01T00:00:00Z") ?? 0) + day * 86_400_000
      );
    }
    expect(intlReads.count).toBe(before);
  });
});
