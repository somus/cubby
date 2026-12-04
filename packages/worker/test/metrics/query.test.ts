import { afterEach, describe, expect, test, vi } from "vitest";

import type { Env } from "../../src/env";
import { dataPoint, METRIC_NAMES } from "../../src/metrics/points";
import type { MetricPoint } from "../../src/metrics/points";
import {
  alertHourSql,
  headerRefusalsSql,
  analyticsConditions,
  analyticsSql,
  comparisonSql,
  currentAndPrevious,
  datasetName,
  METRIC_VIEWS,
  MetricsQueryError,
  regressedFlows,
  relayCertificateSql,
  retryQueueSql,
  sendEventFlowSql,
  timeRange,
  versionsSql,
  viewSql,
} from "../../src/metrics/query";
import type { MetricsSql } from "../../src/metrics/query";
import {
  SAMPLED_CURRENT,
  SAMPLED_PREVIOUS,
  SAMPLED_ROWS,
} from "./sampled-comparison";

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const NOW = Date.parse("2026-10-14T12:00:00Z");
const free = () => Promise.resolve();

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("time ranges", () => {
  test("default to the last 24 h and accept epoch milliseconds", () => {
    expect(timeRange({}, NOW)).toEqual({ since: NOW - DAY, until: NOW });
    expect(timeRange({ since: String(NOW - HOUR) }, NOW)).toEqual({
      since: NOW - HOUR,
      until: NOW,
    });
    expect(timeRange({ until: String(NOW - DAY) }, NOW)).toEqual({
      since: NOW - 2 * DAY,
      until: NOW - DAY,
    });
  });

  test("are bounded to 31 days within the last 90", () => {
    expect(timeRange({ since: String(NOW - 31 * DAY) }, NOW)).toEqual({
      since: NOW - 31 * DAY,
      until: NOW,
    });
    expect(typeof timeRange({ since: String(NOW - 32 * DAY) }, NOW)).toBe(
      "string"
    );
    expect(
      typeof timeRange(
        { since: String(NOW - 91 * DAY), until: String(NOW - 89 * DAY) },
        NOW
      )
    ).toBe("string");
    expect(
      typeof timeRange({ since: String(NOW), until: String(NOW) }, NOW)
    ).toBe("string");
    expect(typeof timeRange({ since: "yesterday" }, NOW)).toBe("string");
  });
});

/** The column `dataPoint` writes each field of `point` to; the fields' values must differ. */
const layout = <Point extends MetricPoint>(
  point: Point
): Record<keyof Point, string> => {
  const { blobs, doubles } = dataPoint(point);
  const columns: Record<string, string> = {};
  for (const [field, value] of Object.entries(point)) {
    const blob = typeof value === "string" ? blobs.indexOf(value) : -1;
    const double = typeof value === "number" ? doubles.indexOf(value) : -1;
    if (blob !== -1) {
      columns[field] = `blob${blob + 1}`;
    } else if (double !== -1) {
      columns[field] = `double${double + 1}`;
    }
  }
  return columns as Record<keyof Point, string>;
};

/** The blob and double columns each output of `sql`'s SELECT list reads, by its alias. */
const columnsRead = (sql: string): Record<string, string[]> =>
  Object.fromEntries(
    (/^SELECT (?<list>.+?) FROM /u.exec(sql)?.groups?.list ?? "")
      // A comma inside parentheses separates arguments, not outputs.
      .split(/, (?![^(]*\))/u)
      .map((output) => {
        const [expression = "", alias = ""] = output.split(" AS ");
        return [
          alias,
          [...new Set(expression.match(/\b(?:blob|double)\d+\b/gu))].toSorted(),
        ];
      })
  );

describe("view SQL", () => {
  const range = { since: NOW - DAY, until: NOW };

  test("every view is one bounded template over the environment's dataset", () => {
    for (const view of METRIC_VIEWS) {
      const sql = viewSql(view, "cubby_production", range);
      expect(sql).toMatch(/^SELECT .+ FROM cubby_production WHERE /u);
      expect(sql).toContain(
        `timestamp >= toDateTime(${(NOW - DAY) / 1000}) AND timestamp < toDateTime(${NOW / 1000})`
      );
      expect(sql).toMatch(/ LIMIT 1000$/u);
    }
  });

  test("performance reads p50 and p95 time and the mean work per call, per version and flow", () => {
    const point = {
      accountId: "account",
      colo: "MRS",
      count: 1,
      domain: "example.com",
      metric: "performance",
      outcome: "method",
      reason: "Email/get",
      rowsRead: 4,
      statements: 3,
      value: 2,
      version: "version",
    } as const;
    const column = layout(point);
    const perCall = (measure: string) => [column.count, measure].toSorted();
    const sql = viewSql("performance", "cubby_dev", range);
    expect(columnsRead(sql)).toEqual({
      events: [column.count],
      flow: [column.outcome],
      meanRowsRead: perCall(column.rowsRead),
      meanStatements: perCall(column.statements),
      name: [column.reason],
      p50Ms: perCall(column.value),
      p95Ms: perCall(column.value),
      samples: [],
      stored: [],
      version: [column.version],
    });
    expect(dataPoint(point).indexes?.[0]).toMatch(/^performance:/u);
    expect(sql).toContain(
      " AND startsWith(index1, 'performance:') GROUP BY version, flow, name "
    );
  });

  test("jobs adds the latency of the runs", () => {
    const column = layout({
      accountId: "account",
      count: 1,
      domain: "example.com",
      metric: "jobs",
      outcome: "done",
      reason: "expire",
      value: 2,
    });
    const sql = viewSql("jobs", "cubby_dev", range);
    expect(columnsRead(sql)).toEqual({
      avgMs: [column.value],
      events: [column.count],
      maxMs: [column.value],
      outcome: [column.outcome],
      reason: [column.reason],
    });
    expect(sql).toContain(" AND index1 IN ('jobs') GROUP BY reason, outcome ");
  });

  test("summary reads every metric the Worker writes but performance, whose points have their own view", () => {
    const written = METRIC_NAMES.map(
      (metric) =>
        dataPoint({ metric, outcome: "x" } as unknown as MetricPoint)
          .indexes?.[0]
    ).filter((index) => !String(index).startsWith("performance:"));
    const read = /index1 IN \((?<names>[^)]+)\)/u
      .exec(viewSql("summary", "cubby_dev", range))
      ?.groups?.names?.split(", ")
      .map((name) => name.slice(1, -1));
    expect(new Set(read)).toEqual(new Set(written));
  });

  test("refuses anything but a cubby dataset and integer bounds", () => {
    expect(() => viewSql("summary", "cubby_dev; DROP", range)).toThrow();
    expect(() =>
      viewSql("summary", "cubby_dev", { since: 1.5, until: NOW })
    ).toThrow();
  });

  test("the dataset follows the deployment environment", () => {
    expect(datasetName({ ENVIRONMENT: "staging" })).toBe("cubby_staging");
  });
});

describe("the SQL API client", () => {
  const env = {
    CLOUDFLARE_API_TOKEN: "token",
    ENVIRONMENT: "dev",
  } as unknown as Env;

  test("is absent without the token or the account id", () => {
    expect(analyticsSql(env, {}, free)).toBeNull();
    expect(
      analyticsSql(
        { ENVIRONMENT: "dev" } as Env,
        { "cloudflare.accountId": "account" },
        free
      )
    ).toBeNull();
  });

  test("posts the statement as text and returns its rows, taking from the API budget", async () => {
    const take = vi.fn(free);
    const fetchMock = vi.fn((_input: RequestInfo | URL, _init?: RequestInit) =>
      Promise.resolve(Response.json({ data: [{ events: 1 }], meta: [] }))
    );
    vi.stubGlobal("fetch", fetchMock);
    const sql = analyticsSql(env, { "cloudflare.accountId": "a/b" }, take);

    expect(await sql?.("SELECT 1")).toEqual([{ events: 1 }]);
    expect(take).toHaveBeenCalledOnce();
    const [url, init] = fetchMock.mock.calls[0] ?? [];
    expect(String(url)).toBe(
      "https://api.cloudflare.com/client/v4/accounts/a%2Fb/analytics_engine/sql"
    );
    expect(init).toMatchObject({ body: "SELECT 1", method: "POST" });
    expect(new Headers(init?.headers).get("authorization")).toBe(
      "Bearer token"
    );
  });

  test("throws the status and a bounded message on a refusal", async () => {
    vi.stubGlobal("fetch", () =>
      Promise.resolve(new Response("x".repeat(1000), { status: 422 }))
    );
    const sql = analyticsSql(env, { "cloudflare.accountId": "account" }, free);
    const refusal = await sql?.("SELECT 1").catch((error: unknown) => error);
    expect(refusal).toBeInstanceOf(MetricsQueryError);
    expect(refusal).toMatchObject({ status: 422 });
    expect((refusal as Error).message).toHaveLength(300);
  });

  test("gives up after 10 s with a 504", async () => {
    const fetchMock = vi.fn((_input: RequestInfo | URL, init?: RequestInit) =>
      Promise.reject(
        new DOMException("The operation timed out", "TimeoutError")
      ).finally(() => {
        expect(init?.signal).toBeInstanceOf(AbortSignal);
      })
    );
    vi.stubGlobal("fetch", fetchMock);
    const sql = analyticsSql(env, { "cloudflare.accountId": "account" }, free);
    const timedOut = await sql?.("SELECT 1").catch((error: unknown) => error);
    expect(timedOut).toBeInstanceOf(MetricsQueryError);
    expect(timedOut).toMatchObject({
      message: "Analytics Engine did not answer within 10 s",
      status: 504,
    });
    expect(fetchMock).toHaveBeenCalledOnce();
  });

  test("throws a network failure or malformed answer as a query error", async () => {
    const sql = analyticsSql(env, { "cloudflare.accountId": "account" }, free);
    vi.stubGlobal("fetch", () => Promise.reject(new TypeError("fetch failed")));
    expect(await sql?.("SELECT 1").catch((error: unknown) => error)).toEqual(
      new MetricsQueryError(502, "Analytics Engine could not be reached")
    );
    vi.stubGlobal("fetch", () => Promise.resolve(new Response("{")));
    expect(await sql?.("SELECT 1").catch((error: unknown) => error)).toEqual(
      new MetricsQueryError(502, "Analytics Engine answered malformed JSON")
    );
  });
});

/**
 * Answers the hour query with `hour`, the retry queue queries with `queue` and `stale`, the Worker
 * versions query with `versions` and any other with `other` (the regression comparison).
 */
const answering =
  (
    hour: Record<string, unknown>[],
    queue: Record<string, unknown>[] = [],
    stale: Record<string, unknown>[] = [],
    versions: Record<string, unknown>[] = [],
    other?: (sql: string) => Record<string, unknown>[]
  ): MetricsSql =>
  (sql) => {
    if (sql === versionsSql("cubby_dev", NOW)) {
      return Promise.resolve(versions);
    }
    if (sql === alertHourSql("cubby_dev", NOW)) {
      return Promise.resolve(hour);
    }
    if (sql === retryQueueSql("cubby_dev", NOW)) {
      return Promise.resolve(queue);
    }
    if (sql === retryQueueSql("cubby_dev", NOW, NOW - HOUR)) {
      return Promise.resolve(stale);
    }
    if (
      sql === headerRefusalsSql("cubby_dev", NOW) ||
      sql === sendEventFlowSql("cubby_dev", NOW) ||
      sql === relayCertificateSql("cubby_dev", NOW)
    ) {
      return Promise.resolve([]);
    }
    return other
      ? Promise.resolve(other(sql))
      : Promise.reject(new Error(`unexpected SQL ${sql}`));
  };

const activeOf = async (sql: MetricsSql, expectEvents = true) => {
  const conditions = await analyticsConditions(
    sql,
    "cubby_dev",
    NOW,
    expectEvents
  );
  return conditions
    .filter((entry) => entry.active)
    .map((entry) => entry.condition);
};

const row = (metric: string, outcome: string, events: number, reason = "") => ({
  events,
  metric,
  outcome,
  reason,
});

const queue = (enqueued: number, dequeued: number) => [
  { events: enqueued, outcome: "enqueued" },
  { events: dequeued, outcome: "dequeued" },
];

describe("Analytics Engine alert conditions", () => {
  test("a quiet hour raises nothing", async () => {
    expect(await activeOf(answering([]))).toEqual([]);
  });

  test("any send refused for a header in the last 24 hours raises headerNotAllowed", async () => {
    const header =
      (events: number | null): MetricsSql =>
      (sql) =>
        sql === headerRefusalsSql("cubby_dev", NOW)
          ? Promise.resolve([{ events, reason: "E_HEADER_NOT_ALLOWED" }])
          : answering([])(sql);
    expect(await activeOf(header(null))).toEqual([]);
    expect(await activeOf(header(1))).toEqual(["headerNotAllowed"]);
    expect(headerRefusalsSql("cubby_dev", NOW)).toContain(
      "blob4 = 'E_HEADER_NOT_ALLOWED'"
    );
  });

  test("accepted sends with no Email Sending event in the day raise sendEventsSilent, unless events are off", async () => {
    const flow =
      (rows: Record<string, unknown>[]): MetricsSql =>
      (sql) =>
        sql === sendEventFlowSql("cubby_dev", NOW)
          ? Promise.resolve(rows)
          : answering([])(sql);
    const accepted = { events: 3, metric: "sendAttempts" };
    expect(await activeOf(flow([accepted]))).toEqual(["sendEventsSilent"]);
    expect(await activeOf(flow([accepted]), false)).toEqual([]);
    expect(
      await activeOf(flow([accepted, { events: 1, metric: "sendEvents" }]))
    ).toEqual([]);
    expect(await activeOf(flow([]))).toEqual([]);
    expect(sendEventFlowSql("cubby_dev", NOW)).toContain("blob3 = 'applied'");
  });

  test("a relay certificate reported to expire in under 21 days raises certExpiringSoon", async () => {
    const cert =
      (rows: Record<string, unknown>[]): MetricsSql =>
      (sql) =>
        sql === relayCertificateSql("cubby_dev", NOW)
          ? Promise.resolve(rows)
          : answering([])(sql);
    expect(await activeOf(cert([{ expiresAt: NOW + 20 * DAY }]))).toEqual([
      "certExpiringSoon",
    ]);
    expect(await activeOf(cert([{ expiresAt: NOW - DAY }]))).toEqual([
      "certExpiringSoon",
    ]);
    expect(await activeOf(cert([{ expiresAt: NOW + 22 * DAY }]))).toEqual([]);
    expect(await activeOf(cert([]))).toEqual([]);
    expect(relayCertificateSql("cubby_dev", NOW)).toContain(
      "index1 = 'relayCertificate'"
    );
  });

  test("a DSN dropped past the hard storage limit raises dsnDropped", async () => {
    expect(await activeOf(answering([row("dsns", "dropped", 1)]))).toEqual([
      "dsnDropped",
    ]);
    expect(await activeOf(answering([row("dsns", "filed", 1)]))).toEqual([]);
  });

  test("permanent send failures alert above 5 percent of the hour's attempts", async () => {
    expect(
      await activeOf(
        answering([
          row("sendAttempts", "accepted", 19, "250"),
          row("sendAttempts", "permanent", 1, "E_SENDER_NOT_VERIFIED"),
        ])
      )
    ).toEqual([]);
    expect(
      await activeOf(
        answering([
          row("sendAttempts", "accepted", 18, "250"),
          row("sendAttempts", "permanent", 1, "E_SENDER_NOT_VERIFIED"),
          row("sendAttempts", "transient", 1, "E_RATE_LIMIT_EXCEEDED"),
        ])
      )
    ).toEqual([]);
    expect(
      await activeOf(
        answering([
          row("sendAttempts", "accepted", 18, "250"),
          row("sendAttempts", "permanent", 2, "E_SENDER_NOT_VERIFIED"),
        ])
      )
    ).toEqual(["sendPermanentFailures"]);
  });

  test("a rate needs at least 20 attempts or posts in the hour", async () => {
    expect(
      await activeOf(
        answering([
          row("sendAttempts", "accepted", 18, "250"),
          row("sendAttempts", "permanent", 1, "E_SENDER_NOT_VERIFIED"),
          row("pushPosts", "failed", 19, "5xx"),
        ])
      )
    ).toEqual([]);
  });

  test("push post failures alert above 10 percent", async () => {
    expect(
      await activeOf(
        answering([
          row("pushPosts", "delivered", 18, "2xx"),
          row("pushPosts", "failed", 2, "5xx"),
        ])
      )
    ).toEqual([]);
    expect(
      await activeOf(
        answering([
          row("pushPosts", "delivered", 16, "2xx"),
          row("pushPosts", "failed", 4, "error"),
        ])
      )
    ).toEqual(["pushPostFailures"]);
  });

  test("a gone subscription or an unsent post is not a failed post", async () => {
    expect(
      await activeOf(
        answering([
          row("pushPosts", "delivered", 10, "2xx"),
          row("pushPosts", "gone", 10, "4xx"),
          row("pushPosts", "notPosted", 50, "vapid"),
          row("pushPosts", "failed", 2, "5xx"),
        ])
      )
    ).toEqual([]);
    expect(
      await activeOf(
        answering([
          row("pushPosts", "delivered", 10, "2xx"),
          row("pushPosts", "gone", 7, "4xx"),
          row("pushPosts", "failed", 3, "5xx"),
        ])
      )
    ).toEqual(["pushPostFailures"]);
  });

  test("any Account backup or blob reconcile failure, SQLITE_FULL, dead letter, stuck recovery check or stuck migration alerts", async () => {
    expect(
      await activeOf(
        answering([
          row("backups", "failed", 1, "account"),
          // The Directory's backup failure is its own job-state condition.
          row("backups", "failed", 1, "directory"),
          row("blobReconcile", "failed", 1),
          row("blobVerify", "missing", 1),
          row("sqliteFull", "full", 1),
          row("deliveries", "deadLettered", 1),
          row("sendEvents", "deadLettered", 1),
          row("pitrChecks", "stuck", 10),
          row("accountMigrations", "stuck", 3),
          // A wake that found one earlier wake unfinished is a blip, not a loop.
          row("accountMigrations", "retried", 2),
        ])
      )
    ).toEqual([
      "accountBackupFailed",
      "blobReconcileFailed",
      "blobBytesMissing",
      "sqliteFull",
      "deliveryDeadLettered",
      "sendEventDeadLettered",
      "pitrCheckStuck",
      "accountMigrationStuck",
    ]);
    expect(
      await activeOf(answering([row("backups", "failed", 1, "directory")]))
    ).toEqual([]);
  });

  test("the retry queue alerts above 50 messages or with one queued over an hour ago", async () => {
    expect(await activeOf(answering([], queue(80, 30)))).toEqual([]);
    expect(await activeOf(answering([], queue(81, 30)))).toEqual([
      "deliveryRetryBacklog",
    ]);
    expect(await activeOf(answering([], queue(10, 9), queue(4, 4)))).toEqual(
      []
    );
    expect(await activeOf(answering([], queue(10, 9), queue(4, 3)))).toEqual([
      "deliveryRetryBacklog",
    ]);
  });

  test("more dequeues than enqueues read as an empty retry queue", async () => {
    expect(await activeOf(answering([], queue(0, 60), queue(0, 5)))).toEqual(
      []
    );
  });

  test("the retry queue counts messages by when they were first queued, leaving out the last 2 minutes", () => {
    const point = {
      count: 1,
      metric: "deliveryQueue",
      outcome: "enqueued",
      value: 2,
    } as const;
    const column = layout(point);
    const sql = retryQueueSql("cubby_dev", NOW, NOW - HOUR);
    expect(columnsRead(sql)).toEqual({
      events: [column.count],
      outcome: [column.outcome],
    });
    expect(sql).toContain(
      ` FROM cubby_dev WHERE timestamp >= toDateTime(${(NOW - 14 * DAY) / 1000}) AND timestamp < toDateTime(${(NOW - 120_000) / 1000}) `
    );
    expect(sql).toContain(
      ` AND index1 = '${dataPoint(point).indexes?.[0]}' AND ${column.value} < ${(NOW - HOUR) / 1000} GROUP BY outcome `
    );
    expect(sql).toMatch(/ LIMIT 1000$/u);
  });
});

/** One compared flow's measures on one version, as `comparisonSql` answers them. */
const flow = (
  version: string,
  name: string,
  measures: {
    samples?: number;
    stored?: number;
    p95Ms?: number;
    meanRowsRead?: number;
    meanStatements?: number;
  }
) => ({
  events: 500,
  flow: name === "deliver" ? "delivery" : "method",
  meanRowsRead: measures.meanRowsRead ?? 40,
  meanStatements: measures.meanStatements ?? 6,
  name,
  p50Ms: 10,
  p95Ms: measures.p95Ms ?? 80,
  samples: measures.samples ?? 400,
  stored: measures.stored ?? measures.samples ?? 400,
  version,
});
const comparing =
  (rows: Record<string, unknown>[], asked: string[] = []) =>
  (sql: string) => {
    asked.push(sql);
    return rows;
  };

/** A version's span as `versionsSql` answers it, `first` and `last` ms before NOW. */
const span = (version: string, first: number, last: number) => ({
  firstSeen: String((NOW - first) / 1000),
  lastSeen: String((NOW - last) / 1000),
  version,
});

describe("performance regression", () => {
  const MINUTE = 60_000;
  const CURRENT = "6f1c2b9e-0000-4000-8000-000000000002";
  const PREVIOUS = "6f1c2b9e-0000-4000-8000-000000000001";
  /** The current version first seen `age` ago, the previous one from a week ago until then. */
  const versions = (age: number) => [
    {
      firstSeen: String((NOW - age) / 1000),
      lastSeen: String((NOW - MINUTE) / 1000),
      version: CURRENT,
    },
    {
      firstSeen: String((NOW - 6 * DAY) / 1000),
      lastSeen: String((NOW - age + MINUTE) / 1000),
      version: PREVIOUS,
    },
  ];
  test("p95 time up by more than half and 100 ms, or rows read up by a quarter and 10, regresses", () => {
    const before = flow(PREVIOUS, "Email/query", {
      meanRowsRead: 40,
      p95Ms: 200,
    });
    const regressed = (after: Parameters<typeof flow>[2]) =>
      regressedFlows(
        [before, flow(CURRENT, "Email/query", after)],
        CURRENT,
        PREVIOUS
      );
    expect(regressed({ meanRowsRead: 40, p95Ms: 200 })).toEqual([]);
    expect(regressed({ meanRowsRead: 40, p95Ms: 301 })).toEqual([
      "method Email/query",
    ]);
    // Half again, but not 100 ms more.
    expect(
      regressedFlows(
        [
          flow(PREVIOUS, "Email/get", { p95Ms: 20 }),
          flow(CURRENT, "Email/get", { p95Ms: 90 }),
        ],
        CURRENT,
        PREVIOUS
      )
    ).toEqual([]);
    expect(regressed({ meanRowsRead: 50, p95Ms: 200 })).toEqual([]);
    expect(regressed({ meanRowsRead: 51, p95Ms: 200 })).toEqual([
      "method Email/query",
    ]);
    // A quarter more, but fewer than 10 rows more.
    expect(
      regressedFlows(
        [
          flow(PREVIOUS, "Mailbox/get", { meanRowsRead: 4 }),
          flow(CURRENT, "Mailbox/get", { meanRowsRead: 12 }),
        ],
        CURRENT,
        PREVIOUS
      )
    ).toEqual([]);
    // Faster and lighter is no regression.
    expect(regressed({ meanRowsRead: 10, p95Ms: 50 })).toEqual([]);
  });

  test("a flow needs 50 points and 50 stored points on both versions", () => {
    const rows = (current: number, previous: number) => [
      flow(PREVIOUS, "deliver", { samples: previous }),
      flow(CURRENT, "deliver", { meanRowsRead: 400, samples: current }),
    ];
    expect(regressedFlows(rows(49, 400), CURRENT, PREVIOUS)).toEqual([]);
    expect(regressedFlows(rows(400, 49), CURRENT, PREVIOUS)).toEqual([]);
    expect(regressedFlows(rows(50, 50), CURRENT, PREVIOUS)).toEqual([
      "delivery deliver",
    ]);
    // A flow only one version ran is not compared.
    expect(
      regressedFlows([rows(400, 400)[1] ?? {}], CURRENT, PREVIOUS)
    ).toEqual([]);
  });

  test("sampled points weighted up to 50 do not count as 50 stored", () => {
    // Analytics Engine kept 1 point in 15: the estimate passes, the rows behind it do not.
    const rows = (current: number, previous: number) => [
      flow(PREVIOUS, "Email/query", {
        meanRowsRead: 176,
        samples: previous * 15,
        stored: previous,
      }),
      flow(CURRENT, "Email/query", {
        meanRowsRead: 283,
        samples: current * 15,
        stored: current,
      }),
    ];
    expect(regressedFlows(rows(49, 400), CURRENT, PREVIOUS)).toEqual([]);
    expect(regressedFlows(rows(400, 49), CURRENT, PREVIOUS)).toEqual([]);
    expect(regressedFlows(rows(50, 50), CURRENT, PREVIOUS)).toEqual([
      "method Email/query",
    ]);
    // One stored point on one side, however many it stands for, is never a regression.
    expect(
      regressedFlows(
        [
          flow(PREVIOUS, "deliver", {
            meanStatements: 8,
            samples: 1500,
            stored: 1,
          }),
          flow(CURRENT, "deliver", { meanStatements: 10.875, stored: 400 }),
        ],
        CURRENT,
        PREVIOUS
      )
    ).toEqual([]);
    // A row without its stored count is not compared.
    const { stored: _, ...unknown } = flow(PREVIOUS, "deliver", {});
    expect(
      regressedFlows(
        [unknown, flow(CURRENT, "deliver", { meanRowsRead: 400 })],
        CURRENT,
        PREVIOUS
      )
    ).toEqual([]);
  });

  test("the live sampled rows flag nothing, and Email/query once it has the stored rows", () => {
    expect(
      regressedFlows(SAMPLED_ROWS, SAMPLED_CURRENT, SAMPLED_PREVIOUS)
    ).toEqual([]);
    // The same measures with 60 stored points per row, except the previous version's delivery,
    // still resting on its one stored point.
    const enough = SAMPLED_ROWS.map((sampled) =>
      sampled.flow === "delivery" && sampled.version === SAMPLED_PREVIOUS
        ? sampled
        : { ...sampled, samples: "60", stored: "60" }
    );
    expect(regressedFlows(enough, SAMPLED_CURRENT, SAMPLED_PREVIOUS)).toEqual([
      "method Email/query",
    ]);
  });

  test("the alert compares the newest version with the one before it", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const asked: string[] = [];
    const rows = [
      flow(PREVIOUS, "Email/query", { p95Ms: 200 }),
      flow(CURRENT, "Email/query", { p95Ms: 400 }),
    ];
    expect(
      await activeOf(
        answering([], [], [], versions(2 * HOUR), comparing(rows, asked))
      )
    ).toEqual(["performanceRegression"]);
    expect(asked).toEqual([
      comparisonSql(
        "cubby_dev",
        {
          firstSeen: NOW - 2 * HOUR,
          lastSeen: NOW - MINUTE,
          version: CURRENT,
        },
        {
          firstSeen: NOW - 6 * DAY,
          lastSeen: NOW - 2 * HOUR + MINUTE,
          version: PREVIOUS,
        },
        NOW
      ),
    ]);
    expect(JSON.parse(String(warn.mock.calls[0]?.[0]))).toEqual({
      current: CURRENT,
      flows: ["method Email/query"],
      outcome: "performanceRegression",
      previous: PREVIOUS,
    });
    warn.mockRestore();
  });

  test("no regression, a single version or too soon after a deploy raises nothing", async () => {
    const same = [
      flow(PREVIOUS, "Email/query", {}),
      flow(CURRENT, "Email/query", {}),
    ];
    expect(
      await activeOf(answering([], [], [], versions(2 * HOUR), comparing(same)))
    ).toEqual([]);
    expect(
      await activeOf(
        answering([], [], [], versions(2 * HOUR).slice(0, 1), comparing([]))
      )
    ).toEqual([]);
    // 29 minutes after the deploy the comparison is not even asked for.
    const asked: string[] = [];
    expect(
      await activeOf(
        answering([], [], [], versions(29 * MINUTE), comparing([], asked))
      )
    ).toEqual([]);
    expect(asked).toEqual([]);
  });

  test("windows compare the current version since its deploy with the previous one's day before it", () => {
    const sql = comparisonSql(
      "cubby_dev",
      { firstSeen: NOW - 2 * HOUR, lastSeen: NOW, version: CURRENT },
      { firstSeen: NOW - 6 * DAY, lastSeen: NOW, version: PREVIOUS },
      NOW
    );
    expect(sql).toContain(
      `(blob5 = '${CURRENT}' AND timestamp >= toDateTime(${(NOW - 2 * HOUR) / 1000}) AND timestamp < toDateTime(${(NOW - 2 * MINUTE) / 1000}))`
    );
    expect(sql).toContain(
      `(blob5 = '${PREVIOUS}' AND timestamp >= toDateTime(${(NOW - 2 * HOUR - DAY) / 1000}) AND timestamp < toDateTime(${(NOW - 2 * HOUR) / 1000}))`
    );
    expect(sql).toContain(
      "blob4 IN ('Email/get', 'Email/query', 'Email/set', 'Email/changes', 'Mailbox/get')) OR blob3 = 'delivery')"
    );
    // Every per-flow performance index is read.
    expect(sql).toContain("WHERE startsWith(index1, 'performance:') AND");
    expect(
      versionsSql("cubby_dev", NOW).includes(
        "AND startsWith(index1, 'performance:') AND"
      )
    ).toBe(true);
    // The stored points are counted alongside the estimate the floor also checks.
    expect(sql).toContain(
      "SUM(_sample_interval) AS samples, count() AS stored,"
    );
    // A version id that is not one is never put into SQL.
    expect(() =>
      comparisonSql(
        "cubby_dev",
        { firstSeen: NOW - 2 * HOUR, lastSeen: NOW, version: "x' OR 1=1" },
        { firstSeen: NOW - 6 * DAY, lastSeen: NOW, version: PREVIOUS },
        NOW
      )
    ).toThrow();
  });

  test("mean statements up by a quarter and more than 2 regresses too", () => {
    const rows = (after: number) => [
      flow(PREVIOUS, "Email/set", { meanStatements: 8 }),
      flow(CURRENT, "Email/set", { meanStatements: after }),
    ];
    expect(regressedFlows(rows(10), CURRENT, PREVIOUS)).toEqual([]);
    expect(regressedFlows(rows(11), CURRENT, PREVIOUS)).toEqual([
      "method Email/set",
    ]);
  });

  test("current is the newest deployed of the versions still serving", () => {
    // A normal deploy: the previous version stopped when the current one started.
    expect(
      currentAndPrevious(
        [span(PREVIOUS, 6 * DAY, 2 * HOUR), span(CURRENT, 2 * HOUR, MINUTE)],
        NOW
      )?.map((entry) => entry.version)
    ).toEqual([CURRENT, PREVIOUS]);
    // A gradual rollout: both still serve, the newer deploy is current.
    expect(
      currentAndPrevious(
        [span(CURRENT, 2 * HOUR, MINUTE), span(PREVIOUS, 6 * DAY, 2 * MINUTE)],
        NOW
      )?.map((entry) => entry.version)
    ).toEqual([CURRENT, PREVIOUS]);
    // Nothing served in the last 15 minutes: nothing to compare.
    expect(
      currentAndPrevious(
        [
          span(PREVIOUS, 6 * DAY, 2 * HOUR),
          span(CURRENT, 2 * HOUR, 16 * MINUTE),
        ],
        NOW
      )
    ).toBeNull();
  });

  test("a rollback makes the version rolled back to current, and the alert clears", async () => {
    // PREVIOUS (V1) served, CURRENT (V2) was deployed 3 h ago and was bad, and V1 came back.
    const bad = [
      flow(PREVIOUS, "Email/query", { p95Ms: 200 }),
      flow(CURRENT, "Email/query", { p95Ms: 400 }),
    ];
    const rolledBack = (since: number) => [
      span(PREVIOUS, 6 * DAY, MINUTE),
      span(CURRENT, 3 * HOUR, since),
    ];
    expect(
      currentAndPrevious(rolledBack(20 * MINUTE), NOW)?.map(
        (entry) => entry.version
      )
    ).toEqual([PREVIOUS, CURRENT]);
    // 20 minutes after the rollback V1 has not served 30 minutes again: nothing is asked.
    const asked: string[] = [];
    expect(
      await activeOf(
        answering([], [], [], rolledBack(20 * MINUTE), comparing(bad, asked))
      )
    ).toEqual([]);
    expect(asked).toEqual([]);
    // Two hours after it, V1 is compared with V2 and is not worse than it.
    expect(
      await activeOf(
        answering([], [], [], rolledBack(2 * HOUR), comparing(bad, asked))
      )
    ).toEqual([]);
    expect(asked).toHaveLength(1);
    // V1's window starts after V2's last point; V2's is the day before that.
    expect(asked[0]).toContain(
      `(blob5 = '${PREVIOUS}' AND timestamp >= toDateTime(${(NOW - 2 * HOUR + 1000) / 1000})`
    );
    expect(asked[0]).toContain(
      `(blob5 = '${CURRENT}' AND timestamp >= toDateTime(${(NOW - 2 * HOUR + 1000 - DAY) / 1000}) AND timestamp < toDateTime(${(NOW - 2 * HOUR + 1000) / 1000}))`
    );
  });
});
