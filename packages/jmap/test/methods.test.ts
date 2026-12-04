import { describe, expect, test } from "vitest";

import { isReadOnly, isReadOnlyMethod, METHODS } from "../src/index";

describe("read-only methods", () => {
  test("every registered method the budget treats as read-only carries the flag, and no other", () => {
    for (const name of METHODS.keys()) {
      expect([name, isReadOnlyMethod(name)]).toEqual([name, isReadOnly(name)]);
    }
  });

  test("Import reads may be repeated, while Import/set remains a write", () => {
    expect(isReadOnlyMethod("Import/get")).toBe(true);
    expect(isReadOnlyMethod("Import/changes")).toBe(true);
    expect(isReadOnlyMethod("Import/set")).toBe(false);
  });

  test("an unknown or unregistered name counts as a write", () => {
    expect(isReadOnlyMethod("Nope/get")).toBe(false);
    expect(isReadOnlyMethod("Share/uploadUrl")).toBe(false);
    expect(isReadOnlyMethod("Email/set")).toBe(false);
    expect(isReadOnlyMethod("Core/echo")).toBe(true);
  });
});
