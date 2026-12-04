import { describe, expect, it } from "vitest";

import { LIMITS } from "../src/index";
import type { VacationLookup } from "../src/index";
import { compileError, runScript } from "./helpers";

const windowOf = (source: string): number | undefined => {
  const lookups: VacationLookup[] = [];
  runScript(source, {
    seen: (lookup) => {
      lookups.push(lookup);
      return false;
    },
  });
  return lookups[0]?.seconds;
};

describe("vacation-seconds (RFC 6131)", () => {
  it("holds the RFC's half-hour meeting example to the hourly minimum", () => {
    expect(
      windowOf(`require ["vacation-seconds"];
vacation :addresses ["roadrunner@acme.example.com"] :seconds 1800 "I am in a meeting, and do not have access to email.";`)
    ).toBe(LIMITS.vacationSecondsMin);
  });

  it("implies vacation, and clamps to between an hour and 30 days", () => {
    expect(
      windowOf('require "vacation-seconds"; vacation :seconds 0 "x";')
    ).toBe(3600);
    expect(
      windowOf('require "vacation-seconds"; vacation :seconds 7200 "x";')
    ).toBe(7200);
    expect(
      windowOf('require "vacation-seconds"; vacation :seconds 2147483647 "x";')
    ).toBe(30 * 86_400);
    // :days still works under vacation-seconds alone.
    expect(windowOf('require "vacation-seconds"; vacation :days 2 "x";')).toBe(
      2 * 86_400
    );
  });

  it("refuses :days with :seconds, and :seconds without the capability", () => {
    expect(
      compileError(
        'require "vacation-seconds"; vacation :days 1 :seconds 60 "x";'
      ).description
    ).toContain(":seconds conflicts with :days");
    expect(
      compileError('require "vacation"; vacation :seconds 60 "x";').description
    ).toContain('requires "vacation-seconds"');
  });

  it("names the window in seconds when it is not whole days", () => {
    const result = runScript(
      'require "vacation-seconds"; vacation :seconds 5400 "x";',
      { seen: () => true }
    );
    expect(result.warnings.map((w) => w.message)).toEqual([
      "vacation skipped: coyote@desert.example.org already received a reply within 5400 seconds",
    ]);
  });
});
