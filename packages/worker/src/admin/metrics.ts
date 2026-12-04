import {
  analyticsConditions,
  isMetricView,
  METRIC_VIEWS,
  MetricsQueryError,
  queryView,
  timeRange,
} from "../metrics/query";
import type { MetricsSql } from "../metrics/query";
import { problem } from "./http";
import type { AdminResponse, AdminServices } from "./types";

const NOT_CONFIGURED = problem(
  501,
  "metricsNotConfigured",
  "Metrics need the CLOUDFLARE_API_TOKEN secret (with Account Analytics Read) and the cloudflare.accountId setting"
);

/**
 * A failed SQL API call, a platform fault the view reports. Any other error is a code fault and is
 * thrown on, so the request fails as a 500.
 */
const queryFailed = (error: unknown): AdminResponse => {
  if (!(error instanceof MetricsQueryError)) {
    throw error;
  }
  return problem(
    502,
    "metricsQueryFailed",
    `Analytics Engine answered ${error.status}: ${error.message}`
  );
};

const alertsView = async (
  sql: MetricsSql | null,
  dataset: string,
  services: AdminServices,
  now: number,
  expectEvents: boolean
): Promise<AdminResponse> => {
  const active = await services.localAlerts();
  const local = active.map((condition) => ({ active: true, condition }));
  if (!sql) {
    return {
      body: { alerts: local, analytics: "notConfigured", evaluatedAt: now },
      status: 200,
    };
  }
  try {
    const analytics = await analyticsConditions(
      sql,
      dataset,
      now,
      expectEvents
    );
    const confirmed = await services.confirmedAlerts(
      analytics.filter((entry) => entry.active).map((entry) => entry.condition)
    );
    return {
      body: {
        alerts: [
          ...analytics.map(({ condition }) => ({
            active: confirmed.includes(condition),
            condition,
          })),
          ...local,
        ],
        analytics: "ok",
        evaluatedAt: now,
      },
      status: 200,
    };
  } catch (error) {
    const failed = queryFailed(error).body as { message: string };
    return {
      body: {
        alerts: local,
        analytics: "failed",
        evaluatedAt: now,
        message: failed.message,
      },
      status: 200,
    };
  }
};

/**
 * `GET /admin/metrics?view=<view>&since=<ms>&until=<ms>`, Operator only.
 * `view` defaults to `summary`. `view=alerts` evaluates the alert conditions as the 5-minute job
 * does: the Directory's own conditions always, and Analytics Engine's when it is configured, a
 * condition that needs two evaluations in a row being active only when the job's last one found it.
 */
export const metricsView = async (
  sql: MetricsSql | null,
  dataset: string,
  query: Record<string, string>,
  services: AdminServices,
  now: number,
  expectEvents: boolean
): Promise<AdminResponse> => {
  const view = query.view ?? "summary";
  if (view === "alerts") {
    return alertsView(sql, dataset, services, now, expectEvents);
  }
  if (!isMetricView(view)) {
    return problem(
      400,
      "invalidArguments",
      `Unknown metrics view ${JSON.stringify(view)}; views are ${[...METRIC_VIEWS, "alerts"].join(", ")}`
    );
  }
  const range = timeRange(query, now);
  if (typeof range === "string") {
    return problem(400, "invalidArguments", range);
  }
  if (!sql) {
    return NOT_CONFIGURED;
  }
  try {
    return { body: await queryView(sql, dataset, view, range), status: 200 };
  } catch (error) {
    return queryFailed(error);
  }
};
