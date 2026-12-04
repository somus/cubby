import { afterEach, describe, expect, test, vi } from "vitest";

import { analyticsMetrics, dataPoint } from "../../src/metrics/points";

afterEach(() => {
  vi.restoreAllMocks();
});

describe("metric data points", () => {
  test("lay out the metric, Account, Domain, outcome, reason, count and value", () => {
    expect(
      dataPoint({
        accountId: "account-1",
        domain: "example.com",
        metric: "jobs",
        outcome: "done",
        reason: "backup",
        value: 42,
      })
    ).toEqual({
      blobs: ["account-1", "example.com", "done", "backup"],
      doubles: [1, 42],
      indexes: ["jobs"],
    });
  });

  test("write empty blobs, a count of 1 and a value of 0 for what is left out", () => {
    expect(dataPoint({ metric: "sqliteFull", outcome: "full" })).toEqual({
      blobs: ["", "", "full", ""],
      doubles: [1, 0],
      indexes: ["sqliteFull"],
    });
    expect(
      dataPoint({
        count: 3,
        metric: "pushCredentialsRevoked",
        outcome: "revoked",
      }).doubles
    ).toEqual([3, 0]);
  });

  test("carry the Worker version, statements, rows read and entry colo for performance only", () => {
    expect(
      dataPoint({
        accountId: "account-1",
        colo: "MRS",
        count: 2,
        metric: "performance",
        outcome: "method",
        reason: "Email/get",
        rowsRead: 40,
        statements: 6,
        value: 12,
        version: "v-1",
      })
    ).toEqual({
      blobs: ["account-1", "", "method", "Email/get", "v-1", "MRS"],
      doubles: [2, 12, 6, 40],
      // Analytics Engine samples per index, so each flow has its own.
      indexes: ["performance:method:Email/get"],
    });
    expect(dataPoint({ metric: "performance", outcome: "delivery" })).toEqual({
      blobs: ["", "", "delivery", "", "", ""],
      doubles: [1, 0, 0, 0],
      indexes: ["performance:delivery:"],
    });
  });
});

describe("Analytics Engine metrics", () => {
  test("write each point to the dataset", () => {
    const writeDataPoint = vi.fn();
    analyticsMetrics({ writeDataPoint }).count({
      accountId: "account-1",
      metric: "quotaCrossings",
      outcome: "soft",
    });
    expect(writeDataPoint).toHaveBeenCalledWith({
      blobs: ["account-1", "", "soft", ""],
      doubles: [1, 0],
      indexes: ["quotaCrossings"],
    });
  });

  test("log a failed write and never throw it at the caller", () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const metrics = analyticsMetrics({
      writeDataPoint: () => {
        throw new Error("binding unavailable");
      },
    });
    expect(() =>
      metrics.count({ metric: "pushPosts", outcome: "failed" })
    ).not.toThrow();
    expect(JSON.parse(String(error.mock.calls[0]?.[0]))).toEqual({
      accountId: null,
      metric: "pushPosts",
      outcome: "metricWriteFailed",
    });
  });
});
