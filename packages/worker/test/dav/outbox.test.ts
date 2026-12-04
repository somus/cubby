import { describe, expect, test } from "vitest";

import { answerFreeBusy, readFreeBusyRequest } from "../../src/dav/outbox";
import type { FreeBusyRequest, RecipientBusy } from "../../src/dav/outbox";

/** RFC 6638 Appendix B.5's request. */
const B5 = [
  "BEGIN:VCALENDAR",
  "VERSION:2.0",
  "PRODID:-//Example Corp.//CalDAV Client//EN",
  "METHOD:REQUEST",
  "BEGIN:VFREEBUSY",
  "UID:4FD3AD926350",
  "DTSTAMP:20090602T190420Z",
  "DTSTART:20090602T000000Z",
  "DTEND:20090604T000000Z",
  'ORGANIZER;CN="Cyrus Daboo":mailto:cyrus@example.com',
  'ATTENDEE;CN="Wilfredo Sanchez Vega":mailto:wilfredo@example.com',
  'ATTENDEE;CN="Bernard Desruisseaux":mailto:bernard@example.net',
  "ATTENDEE:mailto:WILFREDO@example.com",
  "ATTENDEE:urn:uuid:mike",
  "END:VFREEBUSY",
  "END:VCALENDAR",
  "",
].join("\r\n");

describe("an Outbox free/busy request (RFC 6638 §5)", () => {
  test("Appendix B.5 is answered once per ATTENDEE, a REPLY for each found, 3.7 for the rest", async () => {
    const read = readFreeBusyRequest(B5) as FreeBusyRequest;
    expect(read).toMatchObject({
      uid: "4FD3AD926350",
      utcEnd: Date.UTC(2009, 5, 4),
      utcStart: Date.UTC(2009, 5, 2),
    });
    const busy: Record<string, RecipientBusy> = {
      "bernard@example.net": "forbidden",
      "wilfredo@example.com": [
        {
          busyStatus: "confirmed",
          utcEnd: Date.UTC(2009, 5, 2, 12),
          utcStart: Date.UTC(2009, 5, 2, 11),
        },
        {
          busyStatus: "tentative",
          utcEnd: Date.UTC(2009, 5, 3, 18),
          utcStart: Date.UTC(2009, 5, 3, 17),
        },
      ],
    };
    const xml = await answerFreeBusy(
      read,
      ["cyrus@example.com"],
      (address) => Promise.resolve(busy[address] ?? "unknown"),
      Date.UTC(2009, 5, 2, 20, 7, 33)
    );
    expect(xml.match(/<C:response>/gu)).toHaveLength(3);
    expect(xml).toContain(
      [
        "METHOD:REPLY",
        "BEGIN:VFREEBUSY",
        "UID:4FD3AD926350",
        "DTSTAMP:20090602T200733Z",
        "DTSTART:20090602T000000Z",
        "DTEND:20090604T000000Z",
        "ORGANIZER:mailto:cyrus@example.com",
        "ATTENDEE:mailto:wilfredo@example.com",
        "FREEBUSY;FBTYPE=BUSY:20090602T110000Z/20090602T120000Z",
        "FREEBUSY;FBTYPE=BUSY-TENTATIVE:20090603T170000Z/20090603T180000Z",
        "END:VFREEBUSY",
      ].join("&#13;\n")
    );
    expect(xml).toContain(
      "<D:href>mailto:bernard@example.net</D:href></C:recipient><C:request-status>3.8;No authority</C:request-status></C:response>"
    );
    expect(xml).toContain(
      "<D:href>urn:uuid:mike</D:href></C:recipient><C:request-status>3.7;Invalid calendar user</C:request-status>"
    );
  });

  test("refuses another METHOD, no ATTENDEE, a floating DTSTART, and a window past 62 days", () => {
    const variant = (from: string, to: string) =>
      readFreeBusyRequest(B5.replace(from, to));
    expect(variant("METHOD:REQUEST", "METHOD:PUBLISH")).toHaveProperty(
      "invalid"
    );
    expect(
      variant("DTSTART:20090602T000000Z", "DTSTART:20090602T000000")
    ).toHaveProperty("invalid");
    expect(
      readFreeBusyRequest(B5.replaceAll(/ATTENDEE[^\r]*\r\n/gu, ""))
    ).toHaveProperty("invalid");
    expect(variant("DTEND:20090604T000000Z", "DTEND:20090904T000000Z")).toEqual(
      { tooLarge: true }
    );
  });
});
