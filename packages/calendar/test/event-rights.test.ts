import { describe, expect, it } from "vitest";

import { rsvpOnly, writesAsOwner } from "../src/event-rights";
import type { JSCalendarEvent } from "../src/jscalendar";

const ME = new Set(["mailto:me@example.com"]);

const event = (extra: JSCalendarEvent = {}): JSCalendarEvent => ({
  "@type": "Event",
  participants: {
    boss: {
      calendarAddress: "mailto:boss@example.com",
      participationStatus: "accepted",
      roles: { attendee: true, owner: true },
    },
    me: {
      calendarAddress: "mailto:ME@example.com",
      participationStatus: "needs-action",
      roles: { attendee: true },
    },
  },
  start: "2024-05-06T10:00:00",
  title: "Meeting",
  uid: "u1",
  ...extra,
});

const withParticipant = (
  base: JSCalendarEvent,
  id: string,
  patch: Record<string, unknown>
): JSCalendarEvent => ({
  ...base,
  participants: {
    ...(base.participants as Record<string, unknown>),
    [id]: {
      ...(base.participants as Record<string, Record<string, unknown>>)[id],
      ...patch,
    },
  },
});

describe("writesAsOwner", () => {
  it("is the owner's or no one's event, matching addresses without case", () => {
    expect(writesAsOwner(event(), ME)).toBe(false);
    expect(
      writesAsOwner(
        withParticipant(event(), "me", { roles: { owner: true } }),
        ME
      )
    ).toBe(true);
    expect(writesAsOwner({ title: "No one's" }, ME)).toBe(true);
    expect(
      writesAsOwner(
        { participants: { a: { calendarAddress: "mailto:x@example.com" } } },
        ME
      )
    ).toBe(true);
  });
});

describe("rsvpOnly", () => {
  it("allows the User's own reply and nothing of anyone else", () => {
    const before = event();
    expect(
      rsvpOnly(
        before,
        withParticipant(before, "me", {
          expectReply: false,
          participationStatus: "accepted",
          scheduleSequence: 1,
          scheduleUpdated: "2024-05-01T00:00:00Z",
        }),
        ME
      )
    ).toBe(true);
    expect(
      rsvpOnly(
        before,
        withParticipant(before, "boss", { participationStatus: "declined" }),
        ME
      )
    ).toBe(false);
    expect(
      rsvpOnly(
        before,
        withParticipant(before, "me", { roles: { owner: true } }),
        ME
      )
    ).toBe(false);
    expect(rsvpOnly(before, { ...before, title: "Mine" }, ME)).toBe(false);
    // `updated` is the server's to set.
    expect(
      rsvpOnly(before, { ...before, updated: "2024-05-01T00:00:00Z" }, ME)
    ).toBe(true);
  });

  it("adds a participant only as mayInviteSelf or mayInviteOthers allows, without roles", () => {
    const before = event();
    const self = withParticipant(
      {
        ...before,
        participants: {
          boss: (before.participants as Record<string, unknown>).boss,
        },
      },
      "me2",
      { calendarAddress: "mailto:me@example.com" }
    );
    const noMe = {
      ...before,
      participants: {
        boss: (before.participants as Record<string, unknown>).boss,
      },
    };
    expect(rsvpOnly(noMe, self, ME)).toBe(false);
    expect(
      rsvpOnly(
        { ...noMe, mayInviteSelf: true },
        { ...self, mayInviteSelf: true },
        ME
      )
    ).toBe(true);
    const guest = withParticipant(before, "guest", {
      calendarAddress: "mailto:guest@example.com",
    });
    expect(rsvpOnly(before, guest, ME)).toBe(false);
    expect(
      rsvpOnly(
        { ...before, mayInviteOthers: true },
        { ...guest, mayInviteOthers: true },
        ME
      )
    ).toBe(true);
    expect(
      rsvpOnly(
        { ...before, mayInviteOthers: true },
        {
          ...withParticipant(before, "guest", {
            calendarAddress: "mailto:guest@example.com",
            roles: { owner: true },
          }),
          mayInviteOthers: true,
        },
        ME
      )
    ).toBe(false);
  });

  it("allows an occurrence's own reply, and no override that adds an occurrence", () => {
    const before = event({
      recurrenceRule: {
        "@type": "RecurrenceRule",
        count: 3,
        frequency: "weekly",
      },
      timeZone: "Etc/UTC",
    });
    const reply = (key: string, pointer: string) => ({
      ...before,
      recurrenceOverrides: { [key]: { [pointer]: "accepted" } },
    });
    expect(
      rsvpOnly(
        before,
        reply("2024-05-13T10:00:00", "participants/me/participationStatus"),
        ME
      )
    ).toBe(true);
    expect(
      rsvpOnly(
        before,
        reply("2024-05-13T10:00:00", "participants/boss/participationStatus"),
        ME
      )
    ).toBe(false);
    expect(
      rsvpOnly(
        before,
        reply("2024-05-14T10:00:00", "participants/me/participationStatus"),
        ME
      )
    ).toBe(false);
    expect(rsvpOnly(before, reply("2024-05-13T10:00:00", "title"), ME)).toBe(
      false
    );
  });
});
