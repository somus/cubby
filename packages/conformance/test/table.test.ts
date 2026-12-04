import { describe, expect, test } from "vitest";

import {
  compareMode,
  expectedFor,
  formatTable,
  parseTable,
  untriaged,
  updateMode,
  updateOverrides,
} from "../src/table";
import type { ActualResult, Expectation, ExpectedTable } from "../src/table";

const COMMIT = "0f2c117dc5f3621bfa50cb0b8b4d4ac87a4154be";

const actual = (entries: Record<string, ActualResult["status"]>) =>
  new Map<string, ActualResult>(
    Object.entries(entries).map(([id, status]) => [
      id,
      {
        required: true,
        status,
        ...(status === "pass" ? {} : { error: `${id} broke` }),
      },
    ])
  );

const expected: Record<string, Expectation> = {
  "core/a": "pass",
  "core/b": { reason: "(c) suite", result: "fail" },
  "core/c": { reason: "(b) missing", result: "skip" },
};

describe("compareMode", () => {
  test("matching results have no differences", () => {
    expect(
      compareMode(
        expected,
        actual({ "core/a": "pass", "core/b": "fail", "core/c": "skip" })
      )
    ).toEqual([]);
  });

  test("a newly failing and a newly passing test both differ", () => {
    expect(
      compareMode(
        expected,
        actual({ "core/a": "fail", "core/b": "pass", "core/c": "skip" })
      )
    ).toEqual([
      {
        actual: "fail",
        error: "core/a broke",
        expected: "pass",
        testId: "core/a",
      },
      { actual: "pass", expected: "fail", testId: "core/b" },
    ]);
  });

  test("new and missing test ids differ unless the run was filtered", () => {
    const run = actual({ "core/a": "pass", "core/d": "pass" });
    expect(
      compareMode(expected, run).map(({ testId, expected: want }) => [
        testId,
        want,
      ])
    ).toEqual([
      ["core/b", "fail"],
      ["core/c", "skip"],
      ["core/d", "absent"],
    ]);
    expect(compareMode(expected, run, true)).toEqual([
      { actual: "pass", expected: "absent", testId: "core/d" },
    ]);
  });
});

const failingWith = (failures: string[]) =>
  new Map<string, ActualResult>([
    ["t/a", { error: "e", failures, required: true, status: "fail" }],
  ]);

describe("failing assertions", () => {
  const pinned: Record<string, Expectation> = {
    "t/a": { failing: ["x", "y"], reason: "(d) design", result: "fail" },
  };

  test("the same failed assertions, in any order, match", () => {
    expect(compareMode(pinned, failingWith(["y", "x"]))).toEqual([]);
  });

  test("a new or a no longer failed assertion is a difference", () => {
    expect(compareMode(pinned, failingWith(["x", "z"]))).toEqual([
      {
        actual: "fail",
        error: "e",
        expected: "fail",
        newlyFailing: ["z"],
        noLongerFailing: ["y"],
        testId: "t/a",
      },
    ]);
  });

  test("a suite that reports no assertions compares outcomes only", () => {
    expect(compareMode(pinned, actual({ "t/a": "fail" }))).toEqual([]);
  });

  test("update pins assertions, and marks a changed set untriaged", () => {
    const unpinned: Record<string, Expectation> = {
      "t/a": { reason: "(d) design", result: "fail" },
    };
    expect(updateMode(unpinned, failingWith(["y", "x"]))).toEqual({
      "t/a": { failing: ["x", "y"], reason: "(d) design", result: "fail" },
    });
    expect(updateMode(pinned, failingWith(["x", "y"]))).toEqual(pinned);
    const changed = updateMode(pinned, failingWith(["x", "z"]))["t/a"];
    expect(changed).toEqual({
      failing: ["x", "z"],
      reason:
        "UNTRIAGED: the failed assertions changed (now failing: z; no longer failing: y); the reason was: (d) design",
      result: "fail",
    });
  });

  test("failing is only for failures and is formatted one per line, sorted", () => {
    const table: ExpectedTable = {
      commit: COMMIT,
      modes: {
        basic: { "t/a": { failing: ["b", "a"], reason: "r", result: "fail" } },
      },
      suite: "x",
    };
    expect(formatTable(table)).toContain(
      '"failing": [\n          "a",\n          "b"\n        ]'
    );
    expect(() =>
      parseTable(
        JSON.stringify({
          ...table,
          modes: {
            basic: { "t/a": { failing: ["a"], reason: "r", result: "skip" } },
          },
        })
      )
    ).toThrow(/t\/a/u);
  });
});

describe("updateMode", () => {
  test("keeps reasons for unchanged outcomes and marks new non-passes", () => {
    const next = updateMode(
      expected,
      actual({ "core/a": "fail", "core/b": "fail", "core/c": "pass" })
    );
    expect(next).toEqual({
      "core/a": { reason: "UNTRIAGED: core/a broke", result: "fail" },
      "core/b": { reason: "(c) suite", result: "fail" },
      "core/c": "pass",
    });
    const table: ExpectedTable = {
      commit: COMMIT,
      modes: { basic: next },
      suite: "x",
    };
    expect(untriaged(table)).toEqual(["basic core/a"]);
  });
});

describe("parseTable and formatTable", () => {
  test("round-trip with sorted ids", () => {
    const table: ExpectedTable = {
      commit: COMMIT,
      modes: {
        bearer: Object.fromEntries([
          ["z/b", "pass"],
          ["a/a", "pass"],
        ]),
      },
      suite: "https://example.test/suite",
    };
    const text = formatTable(table);
    expect(text.indexOf("a/a")).toBeLessThan(text.indexOf("z/b"));
    expect(parseTable(text)).toEqual(table);
  });

  test("a non-pass needs a reason", () => {
    expect(() =>
      parseTable(
        JSON.stringify({
          commit: COMMIT,
          modes: { basic: { "core/a": { reason: " ", result: "fail" } } },
          suite: "x",
        })
      )
    ).toThrow(/core\/a/u);
  });
});

describe("per-target overrides", () => {
  const table: ExpectedTable = {
    commit: COMMIT,
    modes: { basic: expected },
    suite: "https://example.com/suite",
    targets: {
      staging: {
        basic: {
          "core/a": { reason: "(c) no relay on staging", result: "skip" },
          "core/b": { reason: "(c) staging passes it", result: "pass" },
        },
      },
    },
  };

  test("apply on their target only, over the mode's pins", () => {
    expect(expectedFor(table, "local", "basic")).toEqual(expected);
    expect(expectedFor(table, "staging", "basic")).toEqual({
      "core/a": { reason: "(c) no relay on staging", result: "skip" },
      "core/b": "pass",
      "core/c": expected["core/c"],
    });
    expect(
      compareMode(
        expectedFor(table, "staging", "basic"),
        actual({ "core/a": "skip", "core/b": "pass", "core/c": "skip" })
      )
    ).toEqual([]);
  });

  test("need a reason, a pass included, and round-trip sorted", () => {
    const text = formatTable(table);
    expect(parseTable(text)).toEqual(table);
    expect(text.indexOf('"core/a"', text.indexOf('"targets"'))).toBeLessThan(
      text.indexOf('"core/b"', text.indexOf('"targets"'))
    );
    const bad = JSON.parse(text) as {
      targets: { staging: { basic: Record<string, unknown> } };
    };
    bad.targets.staging.basic["core/b"] = { result: "pass" };
    expect(() => parseTable(JSON.stringify(bad))).toThrow(/core\/b/u);
  });

  test("update writes only what differs from the pins and keeps a still-true reason", () => {
    const next = updateOverrides(
      expected,
      table.targets?.staging?.basic ?? {},
      actual({ "core/a": "skip", "core/b": "fail", "core/c": "skip" })
    );
    expect(next).toEqual({
      "core/a": { reason: "(c) no relay on staging", result: "skip" },
    });
    const changed = updateOverrides(
      expected,
      {},
      actual({ "core/a": "fail", "core/b": "fail", "core/c": "skip" })
    );
    expect(changed["core/a"]).toMatchObject({
      reason: "UNTRIAGED: core/a broke",
      result: "fail",
    });
    expect(
      untriaged({ ...table, targets: { staging: { basic: changed } } })
    ).toEqual(["staging basic core/a"]);
  });
});
