import { describe, expect, it } from "vitest";

import { buildDsn, parseDelivery, scanMessage } from "../src/index";
import type { DsnSpec } from "../src/index";
import { findReport, reportGroups } from "../src/report";
import { utf8 } from "./fixtures/build";

const text = (b: Uint8Array): string => new TextDecoder().decode(b);

const ORIGINAL = utf8(
  "From: me@one.test\r\nTo: a@example.net\r\nSubject: café\r\n\r\nhello\r\n"
);

const spec = (extra: Partial<DsnSpec> = {}): DsnSpec => ({
  arrivalDate: new Date("2026-10-25T12:00:00Z"),
  boundary: "dsn-b",
  date: new Date("2026-10-25T12:05:00Z"),
  envelopeId: "QQ314159+x",
  from: { email: "mailer-daemon@one.test", name: "Mail Delivery System" },
  messageId: "dsn-1@one.test",
  recipients: [
    {
      action: "failed",
      diagnosticCode: { text: "550 5.1.1 No such user", type: "smtp" },
      finalRecipient: "a@example.net",
      originalRecipient: "rfc822;A+tag@example.net",
      remoteMta: null,
      status: "5.1.1",
    },
    {
      action: "relayed",
      diagnosticCode: null,
      finalRecipient: "b@example.net",
      originalRecipient: null,
      remoteMta: "mx.example.net",
      status: "2.0.0",
    },
  ],
  reportingMta: "mail.one.test",
  returned: { bytes: ORIGINAL, kind: "headers" },
  subject: "Delivery Status Notification (Failure)",
  textBody: "One recipient could not be reached.\n",
  to: "me@one.test",
  ...extra,
});

const fields = (raw: Uint8Array) => {
  const found = findReport(raw, ["delivery-status"]);
  return found
    ? reportGroups(raw, found.report, 64 * 1024)?.map((g) =>
        g.map((f) => [f.name, f.value])
      )
    : null;
};

/** The Content-Transfer-Encoding a DSN returning `bytes` whole labels them with. */
const label = (bytes: Uint8Array) =>
  /message\/rfc822\r\nContent-Transfer-Encoding: (?<cte>\w+)/u.exec(
    text(buildDsn(spec({ returned: { bytes, kind: "message" } })))
  )?.groups?.cte;

describe("buildDsn", () => {
  it("writes RFC 3464's per-message and per-recipient fields in its order, read back through the report reader", () => {
    expect(fields(buildDsn(spec()))).toEqual([
      [
        ["original-envelope-id", "QQ314159+x"],
        ["reporting-mta", "dns; mail.one.test"],
        ["arrival-date", "Sun, 25 Oct 2026 12:00:00 +0000"],
      ],
      [
        ["original-recipient", "rfc822;A+tag@example.net"],
        ["final-recipient", "rfc822; a@example.net"],
        ["action", "failed"],
        ["status", "5.1.1"],
        ["diagnostic-code", "smtp; 550 5.1.1 No such user"],
      ],
      [
        ["final-recipient", "rfc822; b@example.net"],
        ["action", "relayed"],
        ["status", "2.0.0"],
        ["remote-mta", "dns; mx.example.net"],
      ],
    ]);
  });

  it("parses back as a delivered message: its header, the report type and the returned header", () => {
    const raw = buildDsn(spec());
    const record = parseDelivery(
      raw,
      { from: null, to: "me@one.test" },
      "hash",
      "2026-10-25T12:05:00.000Z",
      { trustAuth: false }
    );
    expect(record.subject).toBe("Delivery Status Notification (Failure)");
    expect(record.from).toEqual([
      { email: "mailer-daemon@one.test", name: "Mail Delivery System" },
    ]);
    expect(record.messageId).toEqual(["dsn-1@one.test"]);
    expect(text(raw)).toContain("Auto-Submitted: auto-replied\r\n");
    const { root } = scanMessage(raw);
    expect(root.subParts?.map((p) => p.type)).toEqual([
      "text/plain",
      "message/delivery-status",
      "text/rfc822-headers",
    ]);
  });

  it("returns the whole message for RET=FULL as message/rfc822, 8bit when it is", () => {
    const raw = buildDsn(
      spec({ returned: { bytes: ORIGINAL, kind: "message" } })
    );
    const found = findReport(raw, ["delivery-status"]);
    expect([found?.returned?.type, found?.returned?.encoding]).toEqual([
      "message/rfc822",
      "8bit",
    ]);
    expect(text(raw)).toContain(text(ORIGINAL));
    // The multipart takes its strongest part's encoding (RFC 2045 §6.4).
    expect(text(raw)).toContain(
      'boundary="dsn-b"\r\nContent-Transfer-Encoding: 8bit\r\n'
    );
    expect(text(buildDsn(spec()))).not.toContain(
      'boundary="dsn-b"\r\nContent-Transfer-Encoding'
    );
  });

  it("labels a returned message with a line past 998 octets binary, and an ASCII one 7bit", () => {
    expect(label(utf8(`Subject: x\r\n\r\n${"a".repeat(1200)}\r\n`))).toBe(
      "binary"
    );
    expect(label(utf8("Subject: x\r\n\r\nhi\r\n"))).toBe("7bit");
  });

  it("leaves out the third component and the optional fields when absent", () => {
    const raw = buildDsn(spec({ envelopeId: null, returned: null }));
    expect(findReport(raw, ["delivery-status"])?.returned).toBeNull();
    expect(fields(raw)?.[0]?.map(([name]) => name)).toEqual([
      "reporting-mta",
      "arrival-date",
    ]);
  });
});
