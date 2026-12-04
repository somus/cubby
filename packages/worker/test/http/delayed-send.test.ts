// Send later in the Session (RFC 8621 §1.3.2, RFC 4865 §3 and erratum 2040).
import { SUBMISSION } from "@cubby/jmap";
import { describe, expect, test } from "vitest";

import { futureReleaseArgs, maxDelayedSend } from "../../src/delayed-send";
import { advertisedCapabilities } from "../../src/http/session";

const NOW = Date.parse("2026-10-21T15:30:00.000Z");
const submission = (settings: Record<string, unknown>, now = NOW) =>
  advertisedCapabilities(settings, "https://mail.example.com", now)
    .accountCapabilities[SUBMISSION];

describe("the outbound.maxDelayedSendSeconds server setting", () => {
  test.each([
    [{}, 2_592_000],
    [{ "outbound.maxDelayedSendSeconds": 0 }, 0],
    [{ "outbound.maxDelayedSendSeconds": 604_800 }, 604_800],
    // A year at most, though validation refuses more.
    [{ "outbound.maxDelayedSendSeconds": 40_000_000 }, 31_536_000],
    [{ "outbound.maxDelayedSendSeconds": -1 }, 2_592_000],
    [{ "outbound.maxDelayedSendSeconds": 1.5 }, 2_592_000],
    [{ "outbound.maxDelayedSendSeconds": "604800" }, 2_592_000],
  ] as [Record<string, unknown>, number][])(
    "reads %j as %d",
    (settings, seconds) => {
      expect(maxDelayedSend(settings)).toBe(seconds);
    }
  );
});

describe("the Submission capability", () => {
  test("advertises FUTURERELEASE with the interval and a release date rounded down to the UTC day", () => {
    expect(submission({})).toEqual({
      maxDelayedSend: 2_592_000,
      submissionExtensions: {
        FUTURERELEASE: ["2592000", "2026-11-20T00:00:00Z"],
      },
    });
    // A client that keeps to the date is never past the limit, which runs from now.
    expect(Date.parse("2026-11-20T00:00:00Z")).toBeLessThanOrEqual(
      NOW + 2_592_000_000
    );
  });

  test("changes only when the UTC day does, so the Session state moves once a day", () => {
    const morning = submission({}, Date.parse("2026-10-21T00:00:00.000Z"));
    expect(submission({}, Date.parse("2026-10-21T23:59:59.999Z"))).toEqual(
      morning
    );
    expect(submission({}, Date.parse("2026-10-22T00:00:00.000Z"))).not.toEqual(
      morning
    );
  });

  test("advertises no delayed send when the setting is 0", () => {
    expect(submission({ "outbound.maxDelayedSendSeconds": 0 })).toEqual({
      maxDelayedSend: 0,
      submissionExtensions: {},
    });
  });

  test("writes the date as RFC 3339 without fractional seconds", () => {
    expect(futureReleaseArgs(1, NOW)).toEqual(["1", "2026-10-21T00:00:01Z"]);
  });
});
