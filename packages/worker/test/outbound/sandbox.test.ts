import { describe, expect, it } from "vitest";

import {
  alertAllowlist,
  outboundSandboxed,
  sandboxAllows,
  testAllowlist,
} from "../../src/outbound/sandbox";

describe("the outbound sandbox", () => {
  it("is off when unset or empty, and on for own-domains or any other value", () => {
    expect(outboundSandboxed({})).toBe(false);
    expect(outboundSandboxed({ OUTBOUND_RECIPIENT_SCOPE: "" })).toBe(false);
    expect(outboundSandboxed({ OUTBOUND_RECIPIENT_SCOPE: " " })).toBe(false);
    expect(outboundSandboxed({ OUTBOUND_RECIPIENT_SCOPE: "own-domains" })).toBe(
      true
    );
    // A mistyped value fails closed.
    expect(outboundSandboxed({ OUTBOUND_RECIPIENT_SCOPE: "own-domain" })).toBe(
      true
    );
  });

  it("lets through only recipients at one of the Domains, compared without case", () => {
    const domains = new Set(["staging.example"]);
    const none = new Set<string>();
    expect(sandboxAllows(domains, none, "a@staging.example")).toBe(true);
    expect(sandboxAllows(domains, none, "A+tag@Staging.EXAMPLE")).toBe(true);
    expect(sandboxAllows(domains, none, "a@example.com")).toBe(false);
    expect(sandboxAllows(domains, none, "a@mail.staging.example")).toBe(false);
    expect(sandboxAllows(domains, none, "a@staging.example.evil")).toBe(false);
    expect(
      sandboxAllows(domains, none, '"x@staging.example"@evil.example')
    ).toBe(false);
    expect(sandboxAllows(domains, none, "no-at-sign")).toBe(false);
  });

  it("also lets through the exact listed addresses, compared without case", () => {
    const domains = new Set(["staging.example"]);
    const listed = new Set(["tester@gmail.example"]);
    expect(sandboxAllows(domains, listed, "Tester@Gmail.EXAMPLE")).toBe(true);
    expect(sandboxAllows(domains, listed, "a@staging.example")).toBe(true);
    expect(sandboxAllows(domains, listed, "other@gmail.example")).toBe(false);
    expect(sandboxAllows(domains, listed, "tester+x@gmail.example")).toBe(
      false
    );
  });

  it("reads the test allowlist as exact, lowercased addresses, empty when unset", () => {
    expect(testAllowlist({})).toEqual(new Set());
    expect(
      testAllowlist({ OUTBOUND_TEST_RECIPIENTS: " Tester@Gmail.example, ," })
    ).toEqual(new Set(["tester@gmail.example"]));
  });

  it("reads the alert allowlist as exact, lowercased addresses, empty when unset", () => {
    expect(alertAllowlist({})).toEqual(new Set());
    expect(alertAllowlist({ OUTBOUND_ALERT_RECIPIENTS: " , " })).toEqual(
      new Set()
    );
    expect(
      alertAllowlist({
        OUTBOUND_ALERT_RECIPIENTS: " Ops@Example.com,pager@example.net ,",
      })
    ).toEqual(new Set(["ops@example.com", "pager@example.net"]));
  });
});
