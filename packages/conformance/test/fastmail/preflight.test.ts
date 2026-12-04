import { describe, expect, test } from "vitest";

import { chooseFamily, slowRequestProblem } from "../../src/fastmail/preflight";
import type { FamilyProbe } from "../../src/fastmail/preflight";
import { progressLine } from "../../src/progress";

const ORIGIN = "https://mail.staging.example";

const v6 = (fields: Partial<FamilyProbe> = {}): FamilyProbe => ({
  addresses: 2,
  family: "inet6",
  seconds: 0.1,
  ...fields,
});
const v4 = (fields: Partial<FamilyProbe> = {}): FamilyProbe => ({
  addresses: 2,
  family: "inet",
  seconds: 0.1,
  ...fields,
});
const deadV6 = v6({ error: "connect: timeout", seconds: 10 });

describe("chooseFamily", () => {
  test("keeps the system's order while IPv6 connects", () => {
    expect(chooseFamily(ORIGIN, [v6(), v4()])).toBe("any");
  });

  test("moves to IPv4 when the host's IPv6 addresses do not connect", () => {
    expect(chooseFamily(ORIGIN, [deadV6, v4()])).toBe("inet");
  });

  test("keeps the system's order for a host with no IPv6 address", () => {
    expect(chooseFamily(ORIGIN, [v6({ addresses: 0 }), v4()])).toBe("any");
  });

  test("throws, naming both families, when neither connects", () => {
    expect(() =>
      chooseFamily(ORIGIN, [deadV6, v4({ error: "connect: refused" })])
    ).toThrow(
      `cannot connect to ${ORIGIN} over IPv6 (connect: timeout) or IPv4 (connect: refused)`
    );
  });
});

describe("slowRequestProblem", () => {
  test("lets a request within the limit through", () => {
    expect(slowRequestProblem(ORIGIN, "any", [v6(), v4()], 10)).toBeUndefined();
  });

  test("names IPv6 when the system's order used it", () => {
    const problem = slowRequestProblem(ORIGIN, "any", [v6(), v4()], 121.4);
    expect(problem).toContain("took 121.4 s over IPv6");
    expect(problem).toContain("networksetup -setv6off");
    expect(problem).toContain("curl -6");
  });

  test("names IPv4 when the run already moved to it", () => {
    const problem = slowRequestProblem(ORIGIN, "inet", [deadV6, v4()], 30);
    expect(problem).toContain("over IPv4");
    expect(problem).toContain("curl -4");
  });

  test("names IPv4 for a host with no IPv6 address", () => {
    expect(
      slowRequestProblem(ORIGIN, "any", [v6({ addresses: 0 }), v4()], 30)
    ).toContain("over IPv4");
  });
});

describe("progressLine", () => {
  test("counts, names and times a passing test", () => {
    expect(
      progressLine(
        "[fastmail basic staging]",
        12,
        166,
        "Email/get/basic",
        { required: true, status: "pass" },
        4.4
      )
    ).toBe("[fastmail basic staging] 12/166 Email/get/basic: pass (4 s)");
  });

  test("adds the first line of a failure's error", () => {
    expect(
      progressLine(
        "[fastmail bearer]",
        3,
        166,
        "Blob/copy/basic",
        {
          error: "timed out after 180 s\nmore",
          required: true,
          status: "fail",
        },
        180
      )
    ).toBe(
      "[fastmail bearer] 3/166 Blob/copy/basic: fail timed out after 180 s (180 s)"
    );
  });
});
