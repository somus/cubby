import { describe, expect, test } from "vitest";

import { dsnEnvelope, dueDsnReports } from "../src/submission/dsn-reports";

const FAILED = { delivered: "no", smtpReply: "550 5.7.1 Recipient suppressed" };
const ACCEPTED = {
  delivered: "queued",
  smtpReply: "250 2.0.0 Accepted for delivery",
};
const DEFERRED = {
  delivered: "queued",
  smtpReply: "451 4.0.0 Delivery deferred, retrying",
};
const DELIVERED = { delivered: "yes", smtpReply: "250 2.0.0 Delivered" };

/** The action due for one recipient with `notify` (null: no NOTIFY) in `status`. */
const due = (
  notify: string | null,
  status: Record<string, unknown>,
  { eventsOn = true, nullReversePath = false } = {}
) =>
  dueDsnReports(
    {
      deliveryStatus: { "a@example.net": status },
      envelope: {
        mailFrom: { email: "me@one.test", parameters: null },
        ...(nullReversePath ? { nullReversePath: true } : {}),
        rcptTo: [
          {
            email: "A@example.net",
            parameters: notify === null ? null : { notify },
          },
        ],
      },
      origin: "smtp",
    },
    eventsOn
  ).map((report) => report.action);

/** The actions and ORCPTs due for a stored envelope and deliveryStatus. */
const stored = (
  envelope: Record<string, unknown>,
  deliveryStatus?: Record<string, unknown>
) =>
  dueDsnReports(
    {
      deliveryStatus: deliveryStatus ?? { "a@example.net": FAILED },
      envelope,
      origin: "smtp",
    },
    true
  ).map((r) => [r.action, r.orcpt]);

describe("dueDsnReports", () => {
  test.each([
    [null, [["failed"], [], []]],
    ["NEVER", [[], [], []]],
    ["FAILURE", [["failed"], [], []]],
    ["SUCCESS", [[], ["relayed"], []]],
    ["DELAY", [[], [], ["delayed"]]],
    ["success,failure,delay", [["failed"], ["relayed"], ["delayed"]]],
  ])(
    "NOTIFY=%s reports [failure, delivery, deferral] as %j",
    (notify, expected) => {
      expect([
        due(notify, FAILED),
        due(notify, DELIVERED),
        due(notify, DEFERRED),
      ]).toEqual(expected);
    }
  );

  test("an acceptance by Email Sending is relayed only when no event will follow", () => {
    expect(due("SUCCESS", ACCEPTED)).toEqual([]);
    expect(due("SUCCESS", ACCEPTED, { eventsOn: false })).toEqual(["relayed"]);
    expect(due(null, ACCEPTED, { eventsOn: false })).toEqual([]);
  });

  test("an action reported is not due again, and a delay is not news once an outcome was told", () => {
    expect(due("FAILURE", { ...FAILED, reported: ["failed"] })).toEqual([]);
    expect(due("DELAY", { ...DEFERRED, reported: ["delayed"] })).toEqual([]);
    expect(due("DELAY,FAILURE", { ...FAILED, reported: ["delayed"] })).toEqual([
      "failed",
    ]);
    expect(
      due("DELAY,SUCCESS", { ...DEFERRED, reported: ["relayed"] })
    ).toEqual([]);
    // A late bounce after the delivery was told.
    expect(
      due("SUCCESS,FAILURE", { ...FAILED, reported: ["relayed"] })
    ).toEqual(["failed"]);
  });

  test("a null reverse path and a JMAP Submission never get one", () => {
    expect(due(null, FAILED, { nullReversePath: true })).toEqual([]);
    expect(
      dueDsnReports(
        {
          deliveryStatus: { "a@example.net": FAILED },
          envelope: { mailFrom: { email: "me@one.test" }, rcptTo: [] },
          origin: "jmap",
        },
        true
      )
    ).toEqual([]);
  });

  test("echoes ORCPT, and reads RET and ENVID in any case", () => {
    const [report] = dueDsnReports(
      {
        deliveryStatus: { "a@example.net": FAILED },
        envelope: {
          mailFrom: { email: "me@one.test" },
          rcptTo: [
            {
              email: "a@example.net",
              parameters: { ORCPT: "rfc822;A+b@example.net" },
            },
          ],
        },
        origin: "smtp",
      },
      true
    );
    expect(report?.orcpt).toBe("rfc822;A+b@example.net");
    expect(
      dsnEnvelope({ mailFrom: { parameters: { envid: "x=1", ret: "full" } } })
    ).toEqual({ envid: "x=1", ret: "FULL" });
    expect(dsnEnvelope({ mailFrom: { parameters: null } })).toEqual({
      envid: null,
      ret: "HDRS",
    });
  });

  test("a malformed stored value is read as absent and never throws", () => {
    // packages/smtp's own shapes, stored without the conversion.
    expect(
      stored({
        rcptTo: [
          {
            email: "a@example.net",
            parameters: {
              NOTIFY: ["SUCCESS"],
              ORCPT: { address: "a@x", type: "rfc822" },
            },
          },
        ],
      })
    ).toEqual([["failed", null]]);
    expect(stored({ rcptTo: "nonsense" })).toEqual([["failed", null]]);
    expect(stored({ rcptTo: [null, { email: 7 }] })).toEqual([
      ["failed", null],
    ]);
    expect(
      stored({}, { "a@example.net": { delivered: "queued" }, b: 3, c: null })
    ).toEqual([]);
    expect(
      dsnEnvelope({ mailFrom: { parameters: { ENVID: 5, RET: ["FULL"] } } })
    ).toEqual({ envid: null, ret: "HDRS" });
  });
});
