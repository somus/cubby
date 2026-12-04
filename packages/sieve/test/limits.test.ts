/* oxlint-disable no-template-curly-in-string, unicorn/consistent-function-scoping -- Sieve scripts use ${...} variables; scenario helpers stay beside their cases */
import { describe, expect, it } from "vitest";

import { LIMITS } from "../src/index";
import { evaluateMatch } from "../src/match";
import { runScript } from "./helpers";

describe("resource bounds", () => {
  it("counts every test and match attempt", () => {
    const result = runScript(
      'if header :is ["subject", "from"] ["a", "b", "c"] { discard; }'
    );
    // One step for the test, then one per value and key pair.
    expect(result.steps).toBe(1 + 2 * 3);
  });

  it("aborts with the implicit keep when the step budget runs out", () => {
    const tests = Array.from(
      { length: 400 },
      () =>
        'header :is ["subject", "from", "to", "date"] ["1", "2", "3", "4", "5", "6", "7", "8"]'
    ).join(", ");
    const result = runScript(
      `require "fileinto"; fileinto "Lists"; if anyof (${tests}) { discard; }`
    );
    expect(result).toMatchObject({
      aborted: true,
      actions: [],
      implicitKeep: true,
      keywords: [],
    });
    expect(result.errors[0]?.message).toContain("step budget");
    expect(result.steps).toBeGreaterThan(LIMITS.maxSteps);
  });

  it("matches multi-star patterns in linear work, so later actions still run", () => {
    const record = {
      headerBlock: `Subject: ${"a".repeat(100)}${"b".repeat(100)}\r\n`,
    };
    const result = runScript(
      'require "fileinto"; if header :matches "subject" "*a*b*c*" { discard; } fileinto "Lists";',
      { record }
    );
    expect(result.aborted).toBe(false);
    expect(result.actions).toMatchObject([
      { mailbox: "Lists", type: "fileinto" },
    ]);
    expect(result.steps).toBeLessThan(500);
    const many = runScript(
      'if header :matches "subject" "*a*a*a*a*a*a*b" { discard; }',
      {
        record: { headerBlock: `Subject: ${"a".repeat(5000)}\r\n` },
      }
    );
    expect(many.aborted).toBe(false);
    expect(many.implicitKeep).toBe(true);
  });

  it("prepares a wildcard key once across many values", () => {
    let reads = 0;
    const keys = [""];
    Object.defineProperty(keys, 0, {
      get: () => {
        reads += 1;
        return `${"a".repeat(1024)}*`;
      },
    });
    const outcome = evaluateMatch(
      {
        comparator: "i;ascii-casemap",
        matchType: { type: "matches" },
      },
      Array.from({ length: 100 }, (_, i) => `value-${i}`),
      keys,
      { charge: () => null }
    );
    expect(outcome.matched).toBe(false);
    expect(reads).toBe(1);
  });

  it("keeps shortest-first captures with the two-pointer matcher", () => {
    const record = { headerBlock: "Subject: x-a-b-c\r\n" };
    const result = runScript(
      'require ["fileinto", "variables"]; if header :matches "subject" "*-*-*" { fileinto "${1}|${2}|${3}"; }',
      { mailboxes: [], record }
    );
    expect(result.actions).toMatchObject([{ mailbox: "x|a|b-c" }]);
  });

  it("charges a scan once per value, not once per key", () => {
    const ftsText = "z".repeat(256 * 1024);
    const keys = Array.from({ length: 200 }, (_, i) => `"k${i}"`).join(", ");
    const result = runScript(
      `require "body"; if body :contains [${keys}] { discard; }`,
      { record: { ftsText } }
    );
    expect(result.aborted).toBe(false);
    expect(result.steps).toBe(1 + 64 + 200);
  });

  it("caps the raw body scan at 1 MB, so a 30 MB message with four keys does not abort", () => {
    const head = "Subject: big\r\n\r\n";
    const raw = new Uint8Array(30 * 1024 * 1024).fill(0x79);
    raw.set(Array.from(head, (c) => c.codePointAt(0) ?? 0));
    raw.set([0x6e, 0x65, 0x65, 0x64, 0x6c, 0x65], 100);
    const result = runScript(
      'require "body"; if body :raw :contains ["a", "b", "c", "needle"] { discard; }',
      { raw }
    );
    expect(result.aborted).toBe(false);
    expect(result.implicitKeep).toBe(false);
    // Steps count the characters scanned, so this bounds the work without a clock.
    expect(result.steps).toBeLessThanOrEqual(1 + 256 + 4);
  });

  it("allows 64 actions and aborts on the 65th", () => {
    const fileinto = (n: number): string =>
      Array.from({ length: n }, (_, i) => `fileinto :create "box${i}";`).join(
        "\n"
      );
    const ok = runScript(`require ["fileinto", "mailbox"];\n${fileinto(64)}`);
    expect(ok.aborted).toBe(false);
    expect(ok.actions).toHaveLength(64);
    const over = runScript(`require ["fileinto", "mailbox"];\n${fileinto(65)}`);
    expect(over).toMatchObject({
      aborted: true,
      actions: [],
      implicitKeep: true,
    });
    expect(over.errors[0]).toMatchObject({
      line: 66,
      message: "more than 64 actions",
    });
  });

  it("allows 4 redirects and records the 5th as an error", () => {
    const redirects = (n: number): string =>
      Array.from({ length: n }, (_, i) => `redirect "r${i}@example.net";`).join(
        "\n"
      );
    expect(runScript(redirects(4)).actions).toHaveLength(4);
    const over = runScript(redirects(5));
    expect(over).toMatchObject({
      aborted: true,
      actions: [],
      implicitKeep: true,
    });
    expect(over.errors[0]).toMatchObject({
      column: 1,
      line: 5,
      message: "more than 4 redirects",
    });
  });

  it("aborts on a redirect address that is invalid after expansion", () => {
    const result = runScript(
      'require "variables"; set "a" "nobody"; redirect "${a}";'
    );
    expect(result.aborted).toBe(true);
    expect(result.errors[0]?.message).toContain("invalid redirect address");
  });
});
