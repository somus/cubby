import PostalMime from "postal-mime";
import { describe, expect, it } from "vitest";

import { assembleOutgoing, messageBounds } from "../src/assemble";
import { meterHeaders } from "../src/headers";
import type { HeaderMeter } from "../src/headers";
import { buildItip, itipPart } from "../src/itip";
import { parseDelivery, partText } from "../src/parse";
import { meterDecoders } from "../src/part";
import type { DecoderMeter } from "../src/part";

const CALENDAR = [
  "BEGIN:VCALENDAR",
  "VERSION:2.0",
  "PRODID:-//cubby//cubby//EN",
  "METHOD:REQUEST",
  "BEGIN:VEVENT",
  "UID:planning@example.org",
  "DTSTAMP:20261023T120000Z",
  "DTSTART;TZID=Europe/Berlin:20261102T100000",
  "SUMMARY:Planning",
  "ORGANIZER:mailto:me@example.org",
  "ATTENDEE;PARTSTAT=NEEDS-ACTION;RSVP=TRUE:mailto:a@example.net",
  "END:VEVENT",
  "END:VCALENDAR",
  "",
].join("\r\n");

const build = (calendar: string, subject = "Invitation: Planning") =>
  buildItip({
    boundary: "itip-test",
    calendar,
    from: { email: "me@example.org", name: "Me Myself" },
    method: "REQUEST",
    subject,
    text: "Planning\n\nWhen: 2026-11-02 10:00 (Europe/Berlin)\n",
    to: ["a@example.net", "b@example.net"],
  });

/** The message as Email Sending gets it: assembled with a Message-ID and Date. */
const sent = (raw: Uint8Array) => {
  const { headerEnd, bodyStart } = messageBounds(raw);
  return assembleOutgoing(raw.subarray(0, headerEnd), raw.subarray(bodyStart), {
    messageId: "itip@example.org",
  }).raw;
};

describe("an iMIP message (RFC 6047)", () => {
  it("is multipart/alternative of text/plain and text/calendar with the METHOD as its method parameter", async () => {
    const raw = sent(build(CALENDAR));
    const text = new TextDecoder().decode(raw);
    expect(text).toContain(
      'Content-Type: multipart/alternative;\r\n boundary="itip-test"'
    );
    expect(text).toContain(
      "Content-Type: text/calendar; method=REQUEST; charset=UTF-8\r\nContent-Transfer-Encoding: 7bit"
    );
    const record = parseDelivery(
      raw,
      { from: "me@example.org", to: "a@example.net" },
      "hash",
      "2026-10-23T12:00:00Z"
    );
    expect(record.bodyStructure.type).toBe("multipart/alternative");
    const [plain, calendar] = record.bodyStructure.subParts ?? [];
    expect([
      plain?.type,
      calendar?.type,
      calendar?.charset?.toLowerCase(),
    ]).toEqual(["text/plain", "text/calendar", "utf-8"]);
    expect(partText(raw, calendar as NonNullable<typeof calendar>)).toBe(
      CALENDAR
    );
    expect(record.from).toEqual([
      { email: "me@example.org", name: "Me Myself" },
    ]);
    expect(record.to.map((a) => a.email)).toEqual([
      "a@example.net",
      "b@example.net",
    ]);
    expect(record.messageId).toEqual(["itip@example.org"]);
    // A second, independent parser reads the method and the calendar the same way.
    const parsed = await PostalMime.parse(raw);
    expect(parsed.attachments).toMatchObject([
      { method: "REQUEST", mimeType: "text/calendar" },
    ]);
    expect(
      new TextDecoder().decode(parsed.attachments[0]?.content as Uint8Array)
    ).toBe(CALENDAR.replaceAll("\r\n", "\n"));
    expect(parsed.text).toContain("When: 2026-11-02 10:00 (Europe/Berlin)");
  });

  it("goes base64 when the calendar is not ASCII, and encodes a non-ASCII subject", async () => {
    const calendar = CALENDAR.replace(
      "SUMMARY:Planning",
      "SUMMARY:Überprüfung"
    );
    const raw = sent(build(calendar, "Invitation: Überprüfung"));
    const text = new TextDecoder().decode(raw);
    expect(text).toContain(
      "Content-Type: text/calendar; method=REQUEST; charset=UTF-8\r\nContent-Transfer-Encoding: base64"
    );
    expect(text).toContain("Subject: =?UTF-8?B?");
    const parsed = await PostalMime.parse(raw);
    expect(parsed.subject).toBe("Invitation: Überprüfung");
    expect(
      new TextDecoder().decode(parsed.attachments[0]?.content as Uint8Array)
    ).toContain("SUMMARY:Überprüfung");
  });
});

const received = (raw: Uint8Array) =>
  itipPart(
    raw,
    parseDelivery(
      raw,
      { from: "org@example.net", to: "me@example.org" },
      "hash",
      "2026-10-23T12:00:00Z"
    ).bodyStructure
  );
const message = (parts: string) =>
  new TextEncoder().encode(
    `From: org@example.net\r\nTo: me@example.org\r\nSubject: s\r\nContent-Type: multipart/mixed; boundary="b"\r\n\r\n${parts}--b--\r\n`
  );

describe("a received scheduling object", () => {
  it("is the first text/calendar part with a method parameter, decoded", () => {
    expect(received(sent(build(CALENDAR)))).toEqual({
      method: "REQUEST",
      text: CALENDAR,
    });
    const base64 = Buffer.from(CALENDAR).toString("base64");
    expect(
      received(
        message(
          `--b\r\nContent-Type: text/calendar\r\n\r\nBEGIN:VCALENDAR\r\n--b\r\nContent-Type: text/calendar; METHOD="reply"\r\nContent-Transfer-Encoding: base64\r\n\r\n${base64}\r\n`
        )
      )
    ).toEqual({ method: "REPLY", text: CALENDAR });
  });

  it("is absent without a method, past 256 KiB, or without a text/calendar part, which reads no part headers and decodes nothing", () => {
    expect(
      received(
        message(`--b\r\nContent-Type: text/calendar\r\n\r\n${CALENDAR}\r\n`)
      )
    ).toBeUndefined();
    expect(
      received(
        message(
          `--b\r\nContent-Type: text/calendar; method=REQUEST\r\n\r\n${"X".repeat(256 * 1024 + 1)}\r\n`
        )
      )
    ).toBeUndefined();
    const ordinary = message(
      `--b\r\nContent-Type: text/plain\r\n\r\nhello\r\n--b\r\nContent-Type: application/pdf\r\nContent-Transfer-Encoding: base64\r\n\r\n${"JVBE".repeat(1000)}\r\n`
    );
    const { bodyStructure } = parseDelivery(
      ordinary,
      { from: "a@example.net", to: "me@example.org" },
      "hash",
      "2026-10-23T12:00:00Z"
    );
    const headers: HeaderMeter = { read: 0, scanned: 0 };
    const decoders: DecoderMeter = { input: 0, walked: 0, work: 0 };
    meterHeaders(headers);
    meterDecoders(decoders);
    try {
      expect(itipPart(ordinary, bodyStructure)).toBeUndefined();
    } finally {
      meterHeaders(null);
      meterDecoders(null);
    }
    expect([headers.scanned, decoders.input]).toEqual([0, 0]);
  });
});
