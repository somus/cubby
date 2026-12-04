import { describe, expect, test } from "vitest";

import { readItip } from "../src/itip-received";
import { checkEvent } from "../src/jscalendar";

const stream = (vevents: string[][], method = "REQUEST"): string =>
  [
    "BEGIN:VCALENDAR",
    "VERSION:2.0",
    "PRODID:-//test//EN",
    `METHOD:${method}`,
    ...vevents.flatMap((lines) => ["BEGIN:VEVENT", ...lines, "END:VEVENT"]),
    "END:VCALENDAR",
    "",
  ].join("\r\n");

const vevent = (extra: string[] = [], uid = "u1@example.net") => [
  `UID:${uid}`,
  "DTSTAMP:20261001T090000Z",
  "SEQUENCE:2",
  "DTSTART:20261102T100000Z",
  "DURATION:PT1H",
  "ORGANIZER;CN=Org:mailto:Org@Example.net",
  ...extra,
];

const attendees = (n: number) =>
  Array.from(
    { length: n },
    (_, i) =>
      `ATTENDEE;PARTSTAT=NEEDS-ACTION;RSVP=TRUE:mailto:a${i}@example.net`
  );

describe("readItip", () => {
  test("reads the method, uid, SEQUENCE, DTSTAMP, parties and COMMENT", () => {
    const read = readItip(
      stream(
        [
          vevent([
            "ATTENDEE;CN=Me:mailto:me@example.org",
            "COMMENT:See you\\, then",
          ]),
        ],
        "request"
      )
    );
    expect(read).toMatchObject({
      attendees: [{ address: "me@example.org", name: "Me", sentBy: false }],
      comment: "See you, then",
      method: "REQUEST",
      organizer: { address: "org@example.net", name: "Org", sentBy: false },
      sequence: 2,
      stamp: Date.parse("2026-10-01T09:00:00Z"),
      uid: "u1@example.net",
    });
    expect(read?.events[0]?.method).toBeUndefined();
  });

  test("marks a SENT-BY on the organizer or an attendee", () => {
    const read = readItip(
      stream([
        [
          ...vevent().filter((line) => !line.startsWith("ORGANIZER")),
          'ORGANIZER;SENT-BY="mailto:assistant@example.net":mailto:org@example.net',
          'ATTENDEE;SENT-BY="mailto:x@example.net":mailto:me@example.org',
        ],
      ])
    );
    expect(read?.organizer?.sentBy).toBe(true);
    expect(read?.attendees[0]?.sentBy).toBe(true);
  });

  test("is null for VEVENTs of two uids, no METHOD, or nothing iCalendar", () => {
    expect(
      readItip(stream([vevent(), vevent([], "u2@example.net")]))
    ).toBeNull();
    expect(
      readItip(stream([vevent()]).replace("METHOD:REQUEST\r\n", ""))
    ).toBeNull();
    expect(readItip("hello")).toBeNull();
  });

  test("takes up to 500 participants, the received limit, and no more", () => {
    const read = readItip(stream([vevent(attendees(499))]));
    expect(Object.keys(read?.events[0]?.participants ?? {})).toHaveLength(500);
    // An event the Account organized would keep the origin limits.
    expect(checkEvent(read?.events[0])).not.toBeNull();
    expect(readItip(stream([vevent(attendees(500))]))).toBeNull();
  });
});
