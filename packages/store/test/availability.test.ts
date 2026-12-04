// Principal/getAvailability's busy time (JMAP Calendars §2.2): which events count, which status each
// takes, how periods merge and split, who may read them, and the limits.
import { describe, expect, test } from "vitest";

import { busyPeriods, mergeBusy } from "../src/calendars/availability";
import type {
  AvailabilityQuery,
  BusyPeriod,
} from "../src/calendars/availability";
import {
  calendarLetters,
  roleLetters,
  shareLetters,
} from "../src/sharing/rights";
import type { AccountStore } from "../src/store";
import { setup } from "./helpers";

const OWNER = { owner: true } as const;
const T = (time: string) => Date.parse(`2026-10-05T${time}:00Z`);
const DAY_WINDOW = { after: T("00:00"), before: T("23:59") };

/** A reader's letters: what a Grant holder of any Role has on every Calendar. */
const asReader = (window = DAY_WINDOW): AvailabilityQuery => ({
  held: roleLetters("reader"),
  principalId: null,
  window,
});

const period = (
  from: string,
  to: string,
  busyStatus: BusyPeriod["busyStatus"]
): BusyPeriod => ({ busyStatus, utcEnd: T(to), utcStart: T(from) });

/** Adds an event, at 09:00 UTC for an hour unless `extra` says otherwise; `floating` drops its zone. */
const add = (
  store: AccountStore,
  calendarId: string,
  extra: Record<string, unknown>,
  floating = false
) =>
  store
    .createEvent(
      {
        calendarId,
        event: {
          duration: "PT1H",
          start: "2026-10-05T09:00:00",
          title: "Busy",
          ...(floating ? {} : { timeZone: "Etc/UTC" }),
          ...extra,
        },
      },
      OWNER
    )
    .unwrap().id;

const me = (participationStatus?: string) => ({
  calendarAddress: "mailto:Me@Example.com",
  ...(participationStatus === undefined ? {} : { participationStatus }),
  roles: { attendee: true },
});

/** The event's participants: the owner alone, with their reply. */
const participants = (status?: string) => ({
  participants: { a: me(status) },
});

const withCalendar = (input: Record<string, unknown> = {}) => {
  const { store, db } = setup();
  store.createIdentity({ email: "me@example.com", name: "Me" }).unwrap();
  const calendarId = store.createCalendar({ name: "Work", ...input }).unwrap();
  return { calendarId, db, store };
};

describe("busy time", () => {
  test("counts busy events that are not cancelled, secret or free, cut to the window", () => {
    const { store, db, calendarId } = withCalendar();
    add(store, calendarId, { duration: "PT2H", start: "2026-10-04T23:00:00" });
    add(store, calendarId, {
      start: "2026-10-05T10:00:00",
      status: "cancelled",
    });
    add(store, calendarId, { privacy: "secret", start: "2026-10-05T12:00:00" });
    add(store, calendarId, {
      freeBusyStatus: "free",
      start: "2026-10-05T14:00:00",
    });
    add(store, calendarId, {
      privacy: "private",
      start: "2026-10-05T16:00:00",
    });
    expect(busyPeriods(db, asReader())).toEqual([
      period("00:00", "01:00", "unavailable"),
      period("16:00", "17:00", "unavailable"),
    ]);
  });

  test("takes its status from the event's status and the owner's own reply", () => {
    const { store, db, calendarId } = withCalendar();
    add(store, calendarId, {
      ...participants("accepted"),
      start: "2026-10-05T08:00:00",
    });
    add(store, calendarId, {
      ...participants("tentative"),
      start: "2026-10-05T10:00:00",
    });
    add(store, calendarId, {
      ...participants("accepted"),
      start: "2026-10-05T12:00:00",
      status: "tentative",
    });
    add(store, calendarId, { ...participants(), start: "2026-10-05T14:00:00" });
    add(store, calendarId, { start: "2026-10-05T16:00:00" });
    expect(busyPeriods(db, asReader())).toEqual([
      period("08:00", "09:00", "confirmed"),
      period("10:00", "11:00", "tentative"),
      period("12:00", "13:00", "tentative"),
      period("14:00", "15:00", "unavailable"),
      period("16:00", "17:00", "unavailable"),
    ]);
  });

  test("in an attending Calendar, counts only what the owner accepted or holds tentatively", () => {
    const { store, db, calendarId } = withCalendar({
      includeInAvailability: "attending",
    });
    add(store, calendarId, { participants: { a: me("accepted") } });
    add(store, calendarId, {
      participants: { a: me("declined") },
      start: "2026-10-05T11:00:00",
    });
    add(store, calendarId, {
      participants: { a: me("tentative") },
      start: "2026-10-05T13:00:00",
    });
    add(store, calendarId, { start: "2026-10-05T15:00:00" });
    expect(busyPeriods(db, asReader())).toEqual([
      period("09:00", "10:00", "confirmed"),
      period("13:00", "14:00", "tentative"),
    ]);
  });

  test("leaves out Calendars the owner is not subscribed to or keeps out of their availability", () => {
    const { store, db, calendarId } = withCalendar({ isSubscribed: false });
    add(store, calendarId, {});
    const hidden = store
      .createCalendar({ includeInAvailability: "none", name: "Hidden" })
      .unwrap();
    add(store, hidden, {});
    expect(busyPeriods(db, asReader())).toEqual([]);
  });

  test("expands recurring events with their overrides, and reads floating times in the Calendar's zone", () => {
    const { store, db, calendarId } = withCalendar({
      timeZone: "Europe/Berlin",
    });
    add(store, calendarId, {
      recurrenceOverrides: {
        "2026-10-06T09:00:00": { status: "cancelled" },
        "2026-10-07T09:00:00": { start: "2026-10-07T15:00:00" },
      },
      recurrenceRule: { count: 4, frequency: "daily" },
      start: "2026-10-05T09:00:00",
    });
    add(store, calendarId, { start: "2026-10-05T18:00:00" }, true);
    const week = { after: T("00:00"), before: T("00:00") + 7 * 86_400_000 };
    expect(busyPeriods(db, asReader(week))).toEqual([
      period("09:00", "10:00", "unavailable"),
      // 18:00 floating in Berlin (UTC+2 in October).
      period("16:00", "17:00", "unavailable"),
      {
        busyStatus: "unavailable",
        utcEnd: Date.parse("2026-10-07T16:00:00Z"),
        utcStart: Date.parse("2026-10-07T15:00:00Z"),
      },
      {
        busyStatus: "unavailable",
        utcEnd: Date.parse("2026-10-08T10:00:00Z"),
        utcStart: Date.parse("2026-10-08T09:00:00Z"),
      },
    ]);
  });

  test("counts an event past its occurrences as busy over its span, the rest still exact", () => {
    const { store, db, calendarId } = withCalendar();
    // 1,440 occurrences in the day, past an event's 1,000: busy from 00:00 to the window's end.
    add(store, calendarId, {
      duration: "PT1M",
      recurrenceRule: { frequency: "minutely" },
      start: "2026-10-05T00:00:00",
      status: "tentative",
    });
    // Every minute until 18:00, ending in the window: busy until its last occurrence ends.
    add(store, calendarId, {
      duration: "PT1M",
      recurrenceRule: {
        frequency: "minutely",
        until: "2026-10-05T18:00:00",
      },
      start: "2026-10-04T00:00:00",
    });
    add(store, calendarId, { start: "2026-10-05T20:00:00" });
    expect(busyPeriods(db, asReader())).toEqual([
      period("00:00", "18:01", "unavailable"),
      period("18:01", "20:00", "tentative"),
      period("20:00", "21:00", "unavailable"),
      period("21:00", "23:59", "tentative"),
    ]);
  });

  test("a floating event busy over its span is read in its Calendar's time zone", () => {
    const { store, db, calendarId } = withCalendar({
      timeZone: "Europe/Berlin",
    });
    // Every minute from 03:00 to 21:20 in Berlin (UTC+2 in October), past an event's occurrences.
    add(
      store,
      calendarId,
      {
        duration: "PT1M",
        recurrenceRule: { count: 1100, frequency: "minutely" },
        start: "2026-10-05T03:00:00",
      },
      true
    );
    expect(busyPeriods(db, asReader())).toEqual([
      period("01:00", "19:20", "unavailable"),
    ]);
  });

  test("a floating event in a Calendar without a zone is read in the Account's, else as UTC", () => {
    const { store, db, calendarId } = withCalendar();
    add(store, calendarId, { start: "2026-10-05T18:00:00" }, true);
    expect(busyPeriods(db, asReader())).toEqual([
      period("18:00", "19:00", "unavailable"),
    ]);
    store.writeSettings({ ...store.settings(), timeZone: "Europe/Berlin" });
    // 18:00 in Berlin (UTC+2 in October).
    expect(busyPeriods(db, asReader())).toEqual([
      period("16:00", "17:00", "unavailable"),
    ]);
    // A Calendar's own zone wins: 12:00 in New York (UTC-4 in October).
    const zoned = store
      .createCalendar({ name: "Travel", timeZone: "America/New_York" })
      .unwrap();
    add(store, zoned, { start: "2026-10-05T12:00:00" }, true);
    expect(busyPeriods(db, asReader())).toEqual([
      period("16:00", "17:00", "unavailable"),
    ]);
  });

  test("is tooLarge once the call's meter is spent, never a partial list", () => {
    const { store, db, calendarId } = withCalendar();
    // Each secondly event spends its share, 20,000 rule candidates, before the window: ten spend
    // the call's 200,000.
    for (let i = 0; i < 10; i += 1) {
      add(store, calendarId, {
        duration: "PT1S",
        recurrenceRule: { frequency: "secondly" },
        start: "2026-10-01T00:00:00",
      });
    }
    expect(busyPeriods(db, asReader())).toBe("tooLarge");
  });
});

describe("who may read it", () => {
  test("without a Role or the default, only the Calendars shared with the viewer", () => {
    const { store, db, calendarId } = withCalendar();
    const other = store.createCalendar({ name: "Private" }).unwrap();
    add(store, calendarId, {});
    add(store, other, { start: "2026-10-05T12:00:00" });
    const query = { held: "", principalId: "p-b", window: DAY_WINDOW };
    expect(busyPeriods(db, query)).toBe("forbidden");
    db.run(
      `INSERT INTO object_shares (kind, objectId, principalId, userId, rights, createdAt, changeId)
       VALUES ('Calendar', ?, 'p-b', 'user-b', ?, 0, 0)`,
      Number(calendarId),
      shareLetters("Calendar", calendarLetters({ mayReadFreeBusy: true }))
    );
    expect(busyPeriods(db, query)).toEqual([
      period("09:00", "10:00", "unavailable"),
    ]);
    // A Grant on an Account with no Calendar it reads is free, not refused.
    db.run("DELETE FROM calendar_events");
    db.run("DELETE FROM calendars");
    expect(busyPeriods(db, asReader())).toEqual([]);
    expect(busyPeriods(db, query)).toBe("forbidden");
  });

  test("the Operator's default reads every Calendar", () => {
    const { store, db, calendarId } = withCalendar();
    const other = store.createCalendar({ name: "Private" }).unwrap();
    add(store, calendarId, {});
    add(store, other, { start: "2026-10-05T12:00:00" });
    const query = { held: "0", principalId: "p-b", window: DAY_WINDOW };
    expect(busyPeriods(db, query)).toEqual([
      period("09:00", "10:00", "unavailable"),
      period("12:00", "13:00", "unavailable"),
    ]);
  });
});

describe("merging", () => {
  test("splits overlaps by the stronger status and joins what touches with the same one", () => {
    expect(
      mergeBusy(
        [
          period("09:00", "12:00", "tentative"),
          period("10:00", "11:00", "confirmed"),
          period("10:30", "13:00", "unavailable"),
          period("13:00", "14:00", "unavailable"),
          period("15:00", "16:00", "confirmed"),
          period("15:00", "15:00", "confirmed"),
        ],
        DAY_WINDOW
      )
    ).toEqual([
      period("09:00", "10:00", "tentative"),
      period("10:00", "11:00", "confirmed"),
      period("11:00", "14:00", "unavailable"),
      period("15:00", "16:00", "confirmed"),
    ]);
  });
});
