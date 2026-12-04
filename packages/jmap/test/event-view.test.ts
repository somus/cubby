import { LIMITS } from "@cubby/calendar";
import { describe, expect, it } from "vitest";

import { callMeter, hasOccurrence } from "../src/calendars/event-view";

// A rule whose far occurrences cost a whole meter each to look for.
const secondly = {
  "@type": "Event",
  duration: "PT1H",
  recurrenceRule: { count: 1e9, frequency: "secondly" },
  start: "2026-01-01T00:00:00",
  timeZone: "Europe/Paris",
  uid: "x",
};

describe("synthetic ids", () => {
  it("share one meter across a call: once it is spent, later ids cost almost nothing", () => {
    const meter = callMeter();
    const ids = Array.from(
      { length: 500 },
      (_, i) => `2199-06-01T00:00:${String(i % 60).padStart(2, "0")}`
    );
    const found = ids.map((id) => hasOccurrence(secondly, id, meter));
    expect(found.every((f) => !f)).toBe(true);
    // One meter's worth, plus one step per id after it ran out.
    expect(meter.spent).toBeLessThan(LIMITS.candidatesPerQuery + 1000);
  });
});
