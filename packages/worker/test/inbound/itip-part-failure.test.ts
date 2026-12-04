import type * as Mime from "@cubby/mime";
import { expect, it, vi } from "vitest";

import { inboundRecord } from "../../src/inbound/common";

vi.mock("@cubby/mime", async (actual) => ({
  ...(await actual<typeof Mime>()),
  itipPart: () => {
    throw new Error("a part the scheduling reader cannot read");
  },
}));

it("delivers a message whose scheduling object cannot be read, without it and with a warning", () => {
  const { record, warnings } = inboundRecord(
    new TextEncoder().encode(
      "From: org@example.net\r\nTo: me@example.org\r\nContent-Type: text/calendar; method=REQUEST\r\n\r\nBEGIN:VCALENDAR\r\n"
    ),
    { from: "org@example.net", to: "me@example.org" },
    "hash",
    "2026-10-24T12:00:00Z"
  );
  expect(record.calendar).toBeUndefined();
  expect(record.from).toEqual([{ email: "org@example.net", name: null }]);
  expect(warnings).toContain("itip part failed");
});
