import { readFileSync } from "node:fs";
import path from "node:path";

import { LATEST_SCHEMA_VERSION } from "@cubby/store";
import { describe, expect, it } from "vitest";

import {
  MIGRATION_WORK,
  OVER_BUDGET,
  workOf,
} from "../../store/test/workerd/migration-budget";
import { collect, compare } from "../scripts/bench-results";
import type { Baseline } from "../scripts/bench-results";

const line = (name: string, ms: number, rowsRead?: number) =>
  `BENCH_RESULT ${JSON.stringify({ ms, name, rowsRead, statements: 3 })}`;

const session = (outputWrites: number) =>
  `BENCH_RESULT ${JSON.stringify({ ms: 5, name: "s", outputBytes: 900, outputWrites })}`;

describe("bench results", () => {
  it("takes the median time and the largest count of repeated runs", () => {
    const output = [
      "noise",
      line("a", 30, 10),
      line("a", 10, 12),
      line("a", 20, 10),
    ].join("\n");
    expect(collect(output)).toEqual({
      a: { ms: 20, rowsRead: 12, statements: 3 },
    });
  });

  it("fails on counts above 5%, and only warns on slower times", () => {
    const baseline = {
      emails: "250000",
      results: {
        gone: { ms: 1 },
        grew: { ms: 100, rowsRead: 100, statements: 3 },
        same: { ms: 100, rowsRead: 100, statements: 3 },
        slow: { ms: 100, rowsRead: 100 },
      },
    };
    const results = collect(
      [
        line("grew", 100, 106),
        line("same", 104, 105),
        line("slow", 150, 100),
        line("new", 1),
      ].join("\n")
    );
    expect(compare(baseline, results)).toEqual({
      regressions: [
        "gone: in the baseline but not measured",
        "grew: rowsRead 106, baseline 100",
      ],
      warnings: [
        "slow: 150 ms, baseline 100 ms",
        "new: not in the baseline (--update adds it)",
      ],
    });
  });

  it("keeps and compares a session's writes and bytes as counts", () => {
    const results = collect([session(40), session(60)].join("\n"));
    expect(results).toEqual({
      s: { ms: 5, outputBytes: 900, outputWrites: 60 },
    });
    expect(
      compare(
        {
          emails: "250000",
          results: { s: { ms: 5, outputBytes: 900, outputWrites: 50 } },
        },
        results
      ).regressions
    ).toEqual(["s: outputWrites 60, baseline 50"]);
  });

  it("keeps and compares R2 operations as a count", () => {
    const results = collect(
      `BENCH_RESULT ${JSON.stringify({ ms: 5, name: "r", r2Ops: 3 })}`
    );
    expect(
      compare(
        { emails: "250000", results: { r: { ms: 5, r2Ops: 2 } } },
        results
      ).regressions
    ).toEqual(["r: r2Ops 3, baseline 2"]);
  });

  // A new migration runs the store's migrations bench, which holds it to its budget (ADR 0052),
  // and its counts join the baseline, within the same budget.
  it("has every store migration from v5 on in the baseline, within its budget", () => {
    const baseline = JSON.parse(
      readFileSync(
        path.join(import.meta.dirname, "../bench-baseline.json"),
        "utf-8"
      )
    ) as Baseline;
    const versions = Array.from(
      { length: LATEST_SCHEMA_VERSION - 4 },
      (_, i) => i + 5
    );
    const entry = (version: number) =>
      baseline.results[
        `store migration v${version}, ${baseline.emails} Emails`
      ];
    expect(versions.filter((version) => !entry(version))).toEqual([]);
    expect(
      versions.filter((version) => {
        const {
          rowsRead = 0,
          rowsWritten = 0,
          statements = 0,
        } = entry(version) ?? {};
        return (
          !OVER_BUDGET.has(version) &&
          workOf({ rowsRead, rowsWritten, statements }) > MIGRATION_WORK
        );
      })
    ).toEqual([]);
  });
});
