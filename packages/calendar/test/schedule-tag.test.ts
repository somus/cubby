import { describe, expect, test } from "vitest";

import { REPLY_FIELDS } from "../src/itip";
import type { JSCalendarEvent } from "../src/jscalendar";
import {
  scheduleTagOf,
  withScheduleStatus,
  withStoredReplies,
} from "../src/schedule-tag";

const person = (email: string, extra: Record<string, unknown> = {}) => ({
  "@type": "Participant",
  calendarAddress: `mailto:${email}`,
  ...extra,
});

const meeting = (
  status: string,
  extra: Record<string, unknown> = {}
): JSCalendarEvent => ({
  "@type": "Event",
  duration: "PT1H",
  organizerCalendarAddress: "mailto:me@example.org",
  participants: {
    a: person("a@example.net", {
      participationStatus: status,
      roles: { attendee: true },
      scheduleSequence: 1,
    }),
    o: person("me@example.org", { roles: { owner: true } }),
  },
  start: "2026-12-10T10:00:00",
  timeZone: "Europe/Berlin",
  title: "Planning",
  uid: "tag@example.org",
  updated: "2026-12-01T09:00:00Z",
  ...extra,
});

describe("the Schedule-Tag (RFC 6638 §3.2.10)", () => {
  test("a reply moves nothing; any other change moves the tag", () => {
    const tag = scheduleTagOf([meeting("needs-action")]);
    expect(tag).toMatch(/^"[0-9a-f]{16}"$/u);
    const replied = meeting("accepted");
    (replied.participants as Record<string, Record<string, unknown>>).a = {
      ...(replied.participants as Record<string, Record<string, unknown>>).a,
      participationStatus: "accepted",
      scheduleStatus: ["2.0"],
      scheduleUpdated: "2026-12-02T09:00:00Z",
    };
    expect(scheduleTagOf([replied])).toBe(tag);
    expect(
      scheduleTagOf([meeting("needs-action", { title: "Other" })])
    ).not.toBe(tag);
    expect(
      scheduleTagOf([
        meeting("needs-action", { updated: "2026-12-02T09:00:00Z" }),
      ])
    ).not.toBe(tag);
  });

  test("an override's reply, by pointer or whole, moves nothing", () => {
    const at = "2026-12-17T10:00:00";
    const series = (patch: Record<string, unknown>) =>
      meeting("accepted", {
        recurrenceOverrides: { [at]: patch },
        recurrenceRule: { "@type": "RecurrenceRule", frequency: "weekly" },
      });
    const tag = scheduleTagOf([series({ title: "Moved" })]);
    expect(
      scheduleTagOf([
        series({
          "participants/a/participationStatus": "declined",
          title: "Moved",
        }),
      ])
    ).toBe(tag);
    expect(scheduleTagOf([series({ title: "Moved again" })])).not.toBe(tag);
  });

  test("an event without participants has none", () => {
    const {
      participants: _,
      organizerCalendarAddress: __,
      ...plain
    } = meeting("accepted");
    expect(scheduleTagOf([plain])).toBeNull();
  });
});

describe("the replies a PUT keeps", () => {
  const stored = meeting("accepted", {
    participants: {
      a: person("a@example.net", {
        participationStatus: "accepted",
        scheduleStatus: ["2.0"],
      }),
      o: person("me@example.org", { roles: { owner: true } }),
    },
  });
  const incoming = meeting("needs-action", {
    participants: {
      a: person("a@example.net", {
        participationStatus: "needs-action",
        scheduleStatus: ["5.1"],
      }),
      n: person("new@example.net", { scheduleStatus: ["2.0"] }),
      o: person("me@example.org", { roles: { owner: true } }),
    },
  });

  test("scheduleStatus is always the server's", () => {
    const kept = withStoredReplies(
      stored,
      incoming,
      () => new Set(["scheduleStatus"])
    );
    expect(kept.participants).toMatchObject({
      a: { participationStatus: "needs-action", scheduleStatus: ["2.0"] },
    });
    expect((kept.participants as Record<string, object>).n).not.toHaveProperty(
      "scheduleStatus"
    );
  });

  test("after a matching If-Schedule-Tag-Match, another participant's reply is the stored one", () => {
    const kept = withStoredReplies(stored, incoming, () => REPLY_FIELDS);
    expect(kept.participants).toMatchObject({
      a: { participationStatus: "accepted", scheduleStatus: ["2.0"] },
    });
  });

  test("a reply to one instance, held by pointer, is kept by pointer while that instance stays", () => {
    const at = "2026-12-17T10:00:00";
    const rule = { "@type": "RecurrenceRule", frequency: "weekly" };
    const series = meeting("needs-action", {
      recurrenceOverrides: {
        [at]: { "participants/a/participationStatus": "accepted" },
      },
      recurrenceRule: rule,
    });
    const stale = meeting("needs-action", { recurrenceRule: rule });
    expect(
      withStoredReplies(series, stale, () => REPLY_FIELDS).recurrenceOverrides
    ).toEqual({ [at]: { "participants/a/participationStatus": "accepted" } });
    const moved = meeting("needs-action", {
      recurrenceRule: rule,
      start: "2026-12-10T11:00:00",
    });
    expect(
      withStoredReplies(series, moved, () => REPLY_FIELDS)
    ).not.toHaveProperty("recurrenceOverrides");
  });

  test("an ignored SCHEDULE-FORCE-SEND marks its participant 2.3", () => {
    const marked = withScheduleStatus(
      incoming,
      new Set(["mailto:new@example.net"]),
      ["2.3"]
    );
    expect(marked.participants).toMatchObject({
      a: { scheduleStatus: ["5.1"] },
      n: { scheduleStatus: ["2.3"] },
    });
  });
});
