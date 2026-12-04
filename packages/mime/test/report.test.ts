import { describe, expect, it } from "vitest";

import { scanMessage } from "../src/index";
import { buildReport, findReport, reportGroups } from "../src/report";
import { utf8 } from "./fixtures/build";

const text = (b: Uint8Array): string => new TextDecoder().decode(b);

/** A DSN-shaped report (RFC 3464): one per-message group and two per-recipient groups. */
const dsn = (extra: Partial<Parameters<typeof buildReport>[0]> = {}) =>
  buildReport({
    boundary: "b0undary",
    groups: [
      [["Reporting-MTA", "dns; mx.example.com"]],
      [
        ["Final-Recipient", "rfc822; a@example.org"],
        ["Action", "failed"],
        ["Status", "5.1.1"],
      ],
      [
        ["Final-Recipient", "rfc822; b@example.org"],
        ["Action", "delayed"],
        ["Status", "4.4.1"],
      ],
    ],
    header: ["From: postmaster@example.com", "To: <x@example.net>"],
    reportType: "delivery-status",
    text: "Two recipients could not be reached.\n",
    ...extra,
  });

describe("buildReport", () => {
  it("writes the three components of RFC 6522 in order, the report-type naming the second", () => {
    const raw = dsn({ returnedHeader: utf8("Subject: hi\nFrom: x@y\n") });
    const { root } = scanMessage(raw);
    expect(root.type).toBe("multipart/report");
    expect(root.subParts?.map((p) => [p.type, p.encoding])).toEqual([
      ["text/plain", "7bit"],
      ["message/delivery-status", "7bit"],
      ["text/rfc822-headers", "7bit"],
    ]);
    expect(text(raw)).toContain(
      'Content-Type: multipart/report; report-type=delivery-status;\r\n boundary="b0undary"'
    );
    // Line breaks become CRLF in every 7bit part.
    expect(text(raw)).toContain(
      "Content-Transfer-Encoding: 7bit\r\n\r\nSubject: hi\r\nFrom: x@y\r\n"
    );
    expect(text(raw)).not.toMatch(/[^\r]\n/u);
  });

  it("separates the report's groups with a blank line, and reads them back", () => {
    const raw = dsn();
    const found = findReport(raw, ["delivery-status"]);
    expect(found?.human?.type).toBe("text/plain");
    expect(found?.returned).toBeNull();
    const groups = found ? reportGroups(raw, found.report, 64 * 1024) : null;
    expect(groups?.map((g) => g.map((f) => [f.name, f.value]))).toEqual([
      [["reporting-mta", "dns; mx.example.com"]],
      [
        ["final-recipient", "rfc822; a@example.org"],
        ["action", "failed"],
        ["status", "5.1.1"],
      ],
      [
        ["final-recipient", "rfc822; b@example.org"],
        ["action", "delayed"],
        ["status", "4.4.1"],
      ],
    ]);
  });

  it("base64-encodes text that is not 7-bit, or that holds a boundary line", () => {
    for (const body of ["Lu à ¡hola!", "before\n--b0undary\nafter"]) {
      const raw = dsn({ text: body });
      const [human] = scanMessage(raw).root.subParts ?? [];
      expect(human?.encoding).toBe("base64");
      const found = findReport(raw, ["delivery-status"]);
      expect(found?.report.type).toBe("message/delivery-status");
    }
    const raw = dsn({ returnedHeader: utf8("Subject: café\r\n") });
    expect(scanMessage(raw).root.subParts?.[2]?.encoding).toBe("base64");
  });

  it("keeps a value with line breaks or controls on its own line", () => {
    const raw = buildReport({
      boundary: "b",
      groups: [[["Final-Recipient", "rfc822; a@x\r\nBcc: evil@x\u0000é"]]],
      header: [],
      reportType: "disposition-notification",
      text: "",
    });
    const found = findReport(raw, ["disposition-notification"]);
    const groups = found ? reportGroups(raw, found.report, 1024) : null;
    expect(groups?.map((g) => g.map((f) => [f.name, f.value]))).toEqual([
      [["final-recipient", "rfc822; a@xBcc: evil@x"]],
    ]);
  });
});

describe("findReport", () => {
  it("is null for a message that is not a report of a type asked for", () => {
    expect(findReport(utf8("Subject: x\r\n\r\nhello\r\n"), ["x"])).toBeNull();
    expect(findReport(dsn(), ["disposition-notification"])).toBeNull();
    const noReport = utf8(
      [
        "Content-Type: multipart/report; report-type=delivery-status; boundary=b",
        "",
        "--b",
        "Content-Type: text/plain",
        "",
        "no machine part",
        "--b--",
        "",
      ].join("\r\n")
    );
    expect(findReport(noReport, ["delivery-status"])).toBeNull();
  });

  it("reads no report that decodes past its cap", () => {
    const raw = dsn();
    const found = findReport(raw, ["delivery-status"]);
    expect(found && reportGroups(raw, found.report, 10)).toBeNull();
  });
});
