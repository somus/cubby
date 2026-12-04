import { describe, expect, test } from "vitest";

import { parseLock } from "../src/cpan-lock";

const HASH = "42781e9943a7a215e662c4973b9feafdc019fd16469bdb849a8537ee58956273";

describe("parseLock", () => {
  test("reads CPAN paths and SHA-256s in order, skipping comments", () => {
    expect(
      parseLock(
        `# header\n\nR/RJ/RJBS/Test-Deep-1.205.tar.gz ${HASH}\nE/ET/ETHER/Moose-2.4000.tar.gz ${HASH}\n`
      )
    ).toEqual([
      { pathname: "R/RJ/RJBS/Test-Deep-1.205.tar.gz", sha256: HASH },
      { pathname: "E/ET/ETHER/Moose-2.4000.tar.gz", sha256: HASH },
    ]);
  });

  test.each([
    ["a module name", `Test::Deep ${HASH}`],
    ["a path out of authors/id", `R/RJ/../../x.tar.gz ${HASH}`],
    ["a URL", `https://www.cpan.org/authors/id/R/RJ/RJBS/T.tar.gz ${HASH}`],
    ["a short hash", "R/RJ/RJBS/Test-Deep-1.205.tar.gz abc"],
    ["no hash", "R/RJ/RJBS/Test-Deep-1.205.tar.gz"],
  ])("refuses %s", (_, line) => {
    expect(() => parseLock(line)).toThrow(/expected/u);
  });
});
