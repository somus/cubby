import { describe, expect, test, vi } from "vitest";

import {
  PERFORMANCE_POINT_LIMIT,
  performanceMeter,
} from "../../src/metrics/performance";
import { recordingMetrics } from "../../src/metrics/points";

/** A Db work counter and a clock the test moves by hand. */
const harness = () => {
  const work = { rowsRead: 0, rowsWritten: 0, statements: 0 };
  const clock = { now: 1000 };
  const metrics = recordingMetrics();
  const meter = performanceMeter({
    accountId: "account-1",
    metrics,
    now: () => clock.now,
    version: "version-2",
    work: () => ({ ...work }),
  });
  /** One measured call that runs `statements` statements reading `rows` rows over `ms`. */
  const call = (
    flow: "method" | "delivery" | "alarm",
    reason: string,
    statements: number,
    rows: number,
    ms: number
  ) => {
    const done = meter.measure(flow, reason);
    work.statements += statements;
    work.rowsRead += rows;
    clock.now += ms;
    done();
  };
  return { call, clock, meter, metrics, work };
};

describe("performance meter", () => {
  test("writes one point per method name, adding up repeated calls", () => {
    const { call, meter, metrics } = harness();
    call("method", "Email/query", 3, 120, 5);
    call("method", "Email/get", 2, 20, 1);
    call("method", "Email/get", 4, 30, 2);
    expect(metrics.points).toEqual([]);
    meter.flush();
    expect(metrics.points).toEqual([
      {
        accountId: "account-1",
        count: 1,
        metric: "performance",
        outcome: "method",
        reason: "Email/query",
        rowsRead: 120,
        statements: 3,
        value: 5,
        version: "version-2",
      },
      {
        accountId: "account-1",
        count: 2,
        metric: "performance",
        outcome: "method",
        reason: "Email/get",
        rowsRead: 50,
        statements: 6,
        value: 3,
        version: "version-2",
      },
    ]);
  });

  test("leaves out work done outside a measured call", () => {
    const { call, meter, metrics, work } = harness();
    work.statements += 7;
    work.rowsRead += 700;
    call("delivery", "deliver", 9, 40, 0);
    work.statements += 1;
    meter.flush();
    expect(metrics.points).toEqual([
      expect.objectContaining({ count: 1, rowsRead: 40, statements: 9 }),
    ]);
  });

  test("dates a call from an earlier start when given one", () => {
    const { clock, meter, metrics } = harness();
    const arrived = clock.now;
    clock.now += 30;
    const done = meter.measure("delivery", "deliver", arrived);
    clock.now += 4;
    done();
    meter.flush();
    expect(metrics.points).toEqual([
      expect.objectContaining({ outcome: "delivery", value: 34 }),
    ]);
  });

  test("flushes once: a second flush writes nothing", () => {
    const { call, meter, metrics } = harness();
    call("alarm", "send", 1, 1, 1);
    meter.flush();
    meter.flush();
    expect(metrics.points).toHaveLength(1);
  });

  test("never writes more than its point limit, folding the rest into other", () => {
    const { call, meter, metrics } = harness();
    for (let index = 0; index < PERFORMANCE_POINT_LIMIT + 10; index += 1) {
      call("method", `Kind${index}/get`, 1, 2, 1);
    }
    meter.flush();
    expect(metrics.points).toHaveLength(PERFORMANCE_POINT_LIMIT);
    expect(metrics.points.at(-1)).toMatchObject({
      count: 11,
      reason: "other",
      rowsRead: 22,
      statements: 11,
      value: 11,
    });
    // Exactly at the limit nothing is folded.
    const exact = harness();
    for (let index = 0; index < PERFORMANCE_POINT_LIMIT; index += 1) {
      exact.call("method", `Kind${index}/get`, 1, 2, 1);
    }
    exact.meter.flush();
    expect(exact.metrics.points.map((point) => point.reason)).not.toContain(
      "other"
    );
    expect(exact.metrics.points).toHaveLength(PERFORMANCE_POINT_LIMIT);
  });

  test("a failing meter is logged and never throws into the measured flow", () => {
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    let failing = true;
    const metrics = {
      count: () => {
        throw new Error("dataset gone");
      },
    };
    const meter = performanceMeter({
      metrics,
      now: () => 0,
      version: "v",
      work: () => {
        if (failing) {
          throw new Error("no counters");
        }
        return { rowsRead: 0, rowsWritten: 0, statements: 0 };
      },
    });
    // Starting fails: the end is a no-op.
    expect(() => meter.measure("method", "Email/get")()).not.toThrow();
    // Ending fails.
    failing = false;
    const end = meter.measure("method", "Email/get");
    failing = true;
    expect(end).not.toThrow();
    // Writing fails.
    failing = false;
    meter.measure("method", "Email/get")();
    expect(() => meter.flush()).not.toThrow();
    expect(
      errors.mock.calls.map(([line]) => JSON.parse(String(line)).outcome)
    ).toEqual([
      "performanceMeterFailed",
      "performanceMeterFailed",
      "performanceMeterFailed",
    ]);
    errors.mockRestore();
  });
});
