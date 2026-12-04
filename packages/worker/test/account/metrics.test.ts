import { describe, expect, test } from "vitest";

import { quotaCrossings, storageFull } from "../../src/account/metrics";

const limits = { quotaHardBytes: 110, quotaSoftBytes: 100 };

describe("Account metrics", () => {
  test("a usage rise is counted once per limit it passes", () => {
    expect(quotaCrossings(limits, 90, 100)).toEqual([]);
    expect(quotaCrossings(limits, 90, 101)).toEqual(["soft"]);
    expect(quotaCrossings(limits, 100, 111)).toEqual(["soft", "hard"]);
    expect(quotaCrossings(limits, 105, 111)).toEqual(["hard"]);
    // Staying above a limit, or falling back below it, crosses nothing.
    expect(quotaCrossings(limits, 101, 105)).toEqual([]);
    expect(quotaCrossings(limits, 120, 90)).toEqual([]);
  });

  test("SQLITE_FULL is recognised by its code or SQLite's message", () => {
    expect(
      storageFull(new Error("SQLITE_FULL: database or disk is full"))
    ).toBe(true);
    expect(storageFull(new Error("database or disk is full"))).toBe(true);
    expect(storageFull(new Error("SQLITE_BUSY"))).toBe(false);
    expect(storageFull("SQLITE_FULL")).toBe(false);
  });
});
