import { QUEUE_RETENTION_SECONDS } from "@cubby/model";

import type { Env } from "../env";
import { withTimeout } from "../timeout";
import { METRIC_NAMES } from "./points";
import type { MetricName } from "./points";

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
/** Analytics Engine keeps three months; a view reads at most 31 days of it, ending in the last 90. */
const MAX_RANGE = 31 * DAY;
const MAX_LOOKBACK = 90 * DAY;
const DEFAULT_RANGE = DAY;
const ROW_LIMIT = 1000;
/** A stalled SQL API fails the query instead of holding the alert job or the admin request. */
const QUERY_TIMEOUT_MS = 10_000;
/** Points this recent are left out of the retry queue's depth: ingestion may still lag. */
const QUEUE_SETTLE_MS = 2 * 60_000;
/** `certExpiringSoon` is raised while the relay's certificate expires sooner than this. */
const CERT_WARNING_MS = 21 * DAY;
/** Fewer attempts or posts in the hour than this never raise a failure-rate condition. */
const MIN_RATE_VOLUME = 20;
/** Queues keep a message at most their retention, so older queue points cannot still be in the queue. */
const QUEUE_LOOKBACK = QUEUE_RETENTION_SECONDS * 1000;
/** How far back the regression check looks for the current and previous Worker versions. */
const VERSION_LOOKBACK = 7 * DAY;
/** Each version's comparison window spans at most this. */
const COMPARISON_WINDOW = DAY;
/** The current version is compared only once it has served this long. */
const MIN_POST_DEPLOY_MS = 30 * 60_000;
/**
 * A version seen within this of the latest point is still serving. The current version is the
 * newest deployed of those serving, and nothing is compared when no point is this recent.
 */
const SERVING_MS = 15 * 60_000;
/** A flow is compared only with at least this many points on each version, as estimated. */
const MIN_PERFORMANCE_SAMPLES = 50;
/**
 * A flow is compared only with at least this many points Analytics Engine actually stored on each
 * version. Once it samples, `samples` is an estimate (each stored row weighted by its
 * `_sample_interval`), so two stored rows at interval 15 read as 30 points and one as 15. At 50 the
 * p95 rests on at least the top 3 rows rather than on the single largest, and a mean's standard
 * error is about a seventh of the rows' spread, well inside the 1.25 factor for a flow whose work
 * varies with its arguments.
 */
const MIN_STORED_ROWS = 50;
/** A p95 time per call regresses past this factor of the previous version's and this many ms more. */
const P95_FACTOR = 1.5;
const P95_MIN_MS = 100;
/**
 * Mean rows read or statements per call regress past this factor of the previous version's and
 * this many more.
 */
const WORK_FACTOR = 1.25;
const ROWS_MIN = 10;
const STATEMENTS_MIN = 2;
/**
 * The JMAP methods the regression check compares; deliveries are too. Alarm job kinds are not:
 * their time and work follow the data each run finds (a backup's size, the uploads expiring), not
 * the code.
 */
const COMPARED_METHODS = [
  "Email/get",
  "Email/query",
  "Email/set",
  "Email/changes",
  "Mailbox/get",
] as const;
/** A Worker version id as read back from the dataset (a UUID); any other value is skipped. */
const VERSION_ID = /^[A-Za-z0-9-]{1,64}$/u;

/** Runs one SQL statement against the Analytics Engine SQL API and returns its rows. */
export type MetricsSql = (sql: string) => Promise<Record<string, unknown>[]>;

/** A failed SQL API call: a platform fault, so it throws (ADR 0010). */
export class MetricsQueryError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.status = status;
    this.name = "MetricsQueryError";
  }
}

/** A network failure, timeout or unparseable answer of the SQL API, as a `MetricsQueryError`. */
const queryError = (error: unknown): MetricsQueryError => {
  if (error instanceof MetricsQueryError) {
    return error;
  }
  if (error instanceof Error && error.name === "TimeoutError") {
    return new MetricsQueryError(
      504,
      `Analytics Engine did not answer within ${QUERY_TIMEOUT_MS / 1000} s`
    );
  }
  return new MetricsQueryError(
    502,
    error instanceof SyntaxError
      ? "Analytics Engine answered malformed JSON"
      : "Analytics Engine could not be reached"
  );
};

/**
 * The SQL API of the account's Analytics Engine, authorized by `CLOUDFLARE_API_TOKEN` (which then
 * needs Account Analytics Read) for the `cloudflare.accountId` setting. Null when either is missing,
 * as in local dev.
 */
export const analyticsSql = (
  env: Env,
  settings: Record<string, unknown>,
  take: () => Promise<void>
): MetricsSql | null => {
  const token = env.CLOUDFLARE_API_TOKEN;
  const accountId = settings["cloudflare.accountId"];
  if (!token || typeof accountId !== "string" || accountId === "") {
    return null;
  }
  const url = `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(accountId)}/analytics_engine/sql`;
  return async (sql) => {
    await take();
    try {
      return await withTimeout(QUERY_TIMEOUT_MS, async (signal) => {
        const response = await fetch(url, {
          body: sql,
          headers: {
            authorization: `Bearer ${token}`,
            "content-type": "text/plain",
          },
          method: "POST",
          signal,
        });
        if (!response.ok) {
          // The SQL API answers errors as plain text; keep a bounded excerpt, never the token.
          const body = await response.text();
          const text = body.trim().slice(0, 300);
          throw new MetricsQueryError(
            response.status,
            text ||
              `Analytics Engine query failed with status ${response.status}`
          );
        }
        const body = (await response.json()) as { data?: unknown };
        if (!Array.isArray(body.data)) {
          throw new MetricsQueryError(
            502,
            "Analytics Engine answered without rows"
          );
        }
        return body.data as Record<string, unknown>[];
      });
    } catch (error) {
      throw queryError(error);
    }
  };
};

/** The environment's dataset; `wrangler.jsonc` binds `METRICS` to the same name. */
export const datasetName = (env: Pick<Env, "ENVIRONMENT">): string =>
  `cubby_${env.ENVIRONMENT}`;

/** The dataset as an SQL table name, checked so that nothing but a dataset name reaches the SQL. */
const table = (dataset: string): string => {
  if (!/^cubby_[a-z]+$/u.test(dataset)) {
    throw new Error("Refusing an SQL table outside the cubby datasets");
  }
  return dataset;
};

/**
 * A string literal for SQL. Only the module's own constant words (method names among them) and
 * Worker version ids read back from the dataset reach it, never request input.
 */
const literal = (word: string): string => {
  if (!/^[A-Za-z0-9 /:-]+$/u.test(word)) {
    throw new Error("Refusing an SQL literal outside the fixed vocabulary");
  }
  return `'${word}'`;
};

/** Epoch seconds for SQL, from a validated epoch-millisecond integer. */
const seconds = (ms: number): number => {
  if (!Number.isSafeInteger(ms)) {
    throw new TypeError("Refusing a non-integer SQL time bound");
  }
  return Math.floor(ms / 1000);
};

const time = (ms: number): string => `toDateTime(${seconds(ms)})`;

/** The `performance` points, indexed per flow and name (`performance:method:Email/get`, see `dataPoint`). */
const PERFORMANCE_POINTS = `startsWith(index1, ${literal("performance:")})`;

/** Data point columns by name (see `dataPoint` in `points.ts`). */
const COLUMNS = {
  accountId: "blob1",
  domain: "blob2",
  metric: "index1",
  outcome: "blob3",
  reason: "blob4",
} as const;
type Column = keyof typeof COLUMNS;

interface Template {
  metrics: readonly MetricName[];
  columns: readonly Column[];
  /**
   * Adds `avgMs` and `maxMs` of the point values. `maxMs` is the largest value among the stored
   * points, so once Analytics Engine samples it can miss the true maximum.
   */
  latency?: true;
}

/**
 * One SQL template per view. `summary` counts every metric by outcome; it
 * names the current metrics, so the snake_case points of earlier deploys are left out, except
 * `performance`, whose points are indexed per flow and read by their own view.
 */
const VIEWS = {
  backups: {
    columns: ["metric", "reason", "outcome", "accountId"],
    metrics: ["backups", "blobReconcile"],
  },
  deliveries: {
    columns: ["domain", "outcome", "reason"],
    metrics: ["deliveries", "deliveryErrors"],
  },
  domainReconcile: {
    columns: ["domain", "outcome"],
    metrics: ["domainReconcile"],
  },
  jobs: { columns: ["reason", "outcome"], latency: true, metrics: ["jobs"] },
  push: {
    columns: ["metric", "outcome", "reason"],
    metrics: [
      "pushPosts",
      "pushBackgroundFailures",
      "pushAccountFailures",
      "pushAlarmFailures",
      "pushCredentialsRevoked",
      "hubRegistrationFailures",
      "hubRegistrationsDropped",
    ],
  },
  quota: { columns: ["accountId", "outcome"], metrics: ["quotaCrossings"] },
  sendAttempts: {
    columns: ["domain", "outcome", "reason"],
    metrics: ["sendAttempts"],
  },
  spamBands: { columns: ["domain", "outcome"], metrics: ["spamBands"] },
  sqliteFull: { columns: ["accountId"], metrics: ["sqliteFull"] },
  summary: {
    columns: ["metric", "outcome"],
    metrics: METRIC_NAMES.filter((name) => name !== "performance"),
  },
} as const satisfies Record<string, Template>;

/** The view of `performance` points, whose SQL is its own (`performanceSql`). */
const PERFORMANCE_VIEW = "performance";

export type MetricView = keyof typeof VIEWS | typeof PERFORMANCE_VIEW;

export const METRIC_VIEWS = [
  ...Object.keys(VIEWS),
  PERFORMANCE_VIEW,
] as MetricView[];

export const isMetricView = (view: string): view is MetricView =>
  Object.hasOwn(VIEWS, view) || view === PERFORMANCE_VIEW;

export interface TimeRange {
  since: number;
  until: number;
}

/**
 * `since` and `until` are epoch milliseconds, as in the audit list. The default is the last 24 h; a
 * range may span at most 31 days and start at most 90 days ago. A string names what is wrong.
 */
const bound = (value: string | undefined, fallback: number): number =>
  value === undefined || value === "" ? fallback : Number(value);

export const timeRange = (
  query: { since?: string; until?: string },
  now: number
): TimeRange | string => {
  const until = bound(query.until, now);
  const since = bound(query.since, until - DEFAULT_RANGE);
  if (!(Number.isSafeInteger(since) && Number.isSafeInteger(until))) {
    return "since and until must be integer epoch milliseconds";
  }
  if (since >= until) {
    return "since must be before until";
  }
  if (until - since > MAX_RANGE) {
    return "a metrics range spans at most 31 days";
  }
  if (since < now - MAX_LOOKBACK) {
    return "metrics are kept for 90 days; since is too early";
  }
  return { since, until };
};

/**
 * The measures of `performance` points. A point stands for one flow's calls in one invocation, so
 * its per-call time is `double2 / double1`; the percentiles are over the stored points, each
 * weighted by its sample interval, and the means are per call. `samples` estimates the points
 * written, `stored` counts those Analytics Engine kept.
 */
const PERFORMANCE_MEASURES = [
  "SUM(_sample_interval * double1) AS events",
  "SUM(_sample_interval) AS samples",
  "count() AS stored",
  "quantileExactWeighted(0.5)(double2 / double1, _sample_interval) AS p50Ms",
  "quantileExactWeighted(0.95)(double2 / double1, _sample_interval) AS p95Ms",
  "SUM(_sample_interval * double3) / SUM(_sample_interval * double1) AS meanStatements",
  "SUM(_sample_interval * double4) / SUM(_sample_interval * double1) AS meanRowsRead",
];

/**
 * The `performance` view: per Worker version, flow (`method`, `delivery`, `alarm`) and name (the
 * method or job kind), the calls, the points written and stored, p50 and p95 time per call, and the mean statements
 * and rows read per call.
 */
const performanceSql = (dataset: string, range: TimeRange): string =>
  [
    `SELECT blob5 AS version, blob3 AS flow, blob4 AS name, ${PERFORMANCE_MEASURES.join(", ")}`,
    `FROM ${table(dataset)}`,
    `WHERE timestamp >= ${time(range.since)} AND timestamp < ${time(range.until)}`,
    `AND ${PERFORMANCE_POINTS}`,
    "GROUP BY version, flow, name",
    "ORDER BY events DESC",
    `LIMIT ${ROW_LIMIT}`,
  ].join(" ");

/** The SQL of one view. Every part is a constant except the integer time bounds. */
export const viewSql = (
  view: MetricView,
  dataset: string,
  range: TimeRange
): string => {
  if (view === PERFORMANCE_VIEW) {
    return performanceSql(dataset, range);
  }
  const template: Template = VIEWS[view];
  const selected = template.columns.map(
    (column) => `${COLUMNS[column]} AS ${column}`
  );
  const measures = [
    // `events`, never `count`: that is an aggregate function in Analytics Engine SQL, and its
    // documented examples never use it as an alias.
    "SUM(_sample_interval * double1) AS events",
    ...(template.latency
      ? [
          "SUM(_sample_interval * double2) / SUM(_sample_interval) AS avgMs",
          "MAX(double2) AS maxMs",
        ]
      : []),
  ];
  const filters = [
    `timestamp >= ${time(range.since)}`,
    `timestamp < ${time(range.until)}`,
    `index1 IN (${template.metrics.map(literal).join(", ")})`,
  ];
  return [
    `SELECT ${[...selected, ...measures].join(", ")}`,
    `FROM ${table(dataset)}`,
    `WHERE ${filters.join(" AND ")}`,
    `GROUP BY ${template.columns.join(", ")}`,
    "ORDER BY events DESC",
    `LIMIT ${ROW_LIMIT}`,
  ].join(" ");
};

const MEASURES = new Set([
  "events",
  "avgMs",
  "maxMs",
  "samples",
  "stored",
  "p50Ms",
  "p95Ms",
  "meanStatements",
  "meanRowsRead",
]);

/** Rows with their measures as numbers; the SQL API answers 64-bit sums as strings. */
const numeric = (rows: Record<string, unknown>[]): Record<string, unknown>[] =>
  rows.map((row) =>
    Object.fromEntries(
      Object.entries(row).map(([key, value]) => [
        key,
        MEASURES.has(key) ? Number(value) : value,
      ])
    )
  );

/** Runs one view over a validated range. */
export const queryView = async (
  sql: MetricsSql,
  dataset: string,
  view: MetricView,
  range: TimeRange
): Promise<{
  view: MetricView;
  since: number;
  until: number;
  rows: Record<string, unknown>[];
}> => ({
  rows: numeric(await sql(viewSql(view, dataset, range))),
  since: range.since,
  until: range.until,
  view,
});

/** The Analytics Engine alert conditions, in the order `doctor` prints them. */
const ANALYTICS_CONDITIONS = [
  "deliveryRetryBacklog",
  "sendPermanentFailures",
  "pushPostFailures",
  "accountBackupFailed",
  "blobReconcileFailed",
  "blobBytesMissing",
  "sqliteFull",
  "deliveryDeadLettered",
  "sendEventDeadLettered",
  "performanceRegression",
  "pitrCheckStuck",
  "accountMigrationStuck",
  "headerNotAllowed",
  "sendEventsSilent",
  "dsnDropped",
  "certExpiringSoon",
] as const;

type AnalyticsCondition = (typeof ANALYTICS_CONDITIONS)[number];

const ALERT_METRICS: readonly MetricName[] = [
  "sendAttempts",
  "pushPosts",
  "sqliteFull",
  "backups",
  "blobReconcile",
  "blobVerify",
  "deliveries",
  "sendEvents",
  "pitrChecks",
  "dsns",
  "accountMigrations",
];

/** The last hour's counts of the metrics the alerts read. */
export const alertHourSql = (dataset: string, now: number): string =>
  [
    "SELECT index1 AS metric, blob3 AS outcome, blob4 AS reason,",
    "SUM(_sample_interval * double1) AS events",
    `FROM ${table(dataset)}`,
    `WHERE timestamp >= ${time(now - HOUR)}`,
    `AND index1 IN (${ALERT_METRICS.map(literal).join(", ")})`,
    "GROUP BY metric, outcome, reason",
    `LIMIT ${ROW_LIMIT}`,
  ].join(" ");

/**
 * The last 24 hours' sends Email Sending refused for a header (`E_HEADER_NOT_ALLOWED`): the header
 * canary (`cubby account canary-headers`) runs daily, so a refusal stays visible until the next.
 */
export const headerRefusalsSql = (dataset: string, now: number): string =>
  [
    "SELECT blob4 AS reason, SUM(_sample_interval * double1) AS events",
    `FROM ${table(dataset)}`,
    `WHERE timestamp >= ${time(now - DAY)}`,
    `AND index1 = ${literal("sendAttempts")}`,
    `AND blob3 = ${literal("permanent")}`,
    // A constant; `literal` admits no underscore.
    "AND blob4 = 'E_HEADER_NOT_ALLOWED'",
    "GROUP BY reason",
  ].join(" ");

/**
 * The delivery retry queue by `enqueued` and `dequeued` points over the queue's retention, leaving
 * out the last `QUEUE_SETTLE_MS`, which Analytics Engine may not have ingested on both sides yet;
 * with `queuedBefore`, only messages first queued before that time.
 */
export const retryQueueSql = (
  dataset: string,
  now: number,
  queuedBefore?: number
): string =>
  [
    "SELECT blob3 AS outcome, SUM(_sample_interval * double1) AS events",
    `FROM ${table(dataset)}`,
    `WHERE timestamp >= ${time(now - QUEUE_LOOKBACK)}`,
    `AND timestamp < ${time(now - QUEUE_SETTLE_MS)}`,
    `AND index1 = ${literal("deliveryQueue")}`,
    ...(queuedBefore === undefined
      ? []
      : [`AND double2 < ${seconds(queuedBefore)}`]),
    "GROUP BY outcome",
    `LIMIT ${ROW_LIMIT}`,
  ].join(" ");

/**
 * The Worker versions that wrote `performance` points in the last 7 days, the latest seen first,
 * with when each was first and last seen in epoch seconds.
 */
export const versionsSql = (dataset: string, now: number): string =>
  [
    "SELECT blob5 AS version,",
    "toUnixTimestamp(MIN(timestamp)) AS firstSeen,",
    "toUnixTimestamp(MAX(timestamp)) AS lastSeen",
    `FROM ${table(dataset)}`,
    `WHERE timestamp >= ${time(now - VERSION_LOOKBACK)}`,
    `AND ${PERFORMANCE_POINTS}`,
    "AND blob5 != ''",
    "GROUP BY version",
    "ORDER BY lastSeen DESC",
    "LIMIT 10",
  ].join(" ");

export interface VersionSpan {
  version: string;
  /** Epoch ms of the version's first and last points in the lookback. */
  firstSeen: number;
  lastSeen: number;
}

/**
 * When the current version began serving after the previous one: its first point after a deploy,
 * or after a rollback to a version that served before, the previous version's last point.
 */
const servingSince = (current: VersionSpan, previous: VersionSpan): number =>
  current.firstSeen > previous.firstSeen
    ? current.firstSeen
    : previous.lastSeen + 1000;

/**
 * The comparable windows of two versions: the current one's since it began serving, at most the
 * last 24 h and leaving out the last `QUEUE_SETTLE_MS` that may not be ingested yet; the previous
 * one's 24 h up to then, or up to its own last point if it stopped serving before.
 */
const comparisonWindows = (
  current: VersionSpan,
  previous: VersionSpan,
  now: number
): { current: TimeRange; previous: TimeRange } => {
  const since = servingSince(current, previous);
  const previousEnd = Math.min(previous.lastSeen + 1000, since);
  return {
    current: {
      since: Math.max(since, now - COMPARISON_WINDOW),
      until: now - QUEUE_SETTLE_MS,
    },
    previous: { since: previousEnd - COMPARISON_WINDOW, until: previousEnd },
  };
};

/** The compared flows of two versions over their windows (`comparisonWindows`). */
export const comparisonSql = (
  dataset: string,
  current: VersionSpan,
  previous: VersionSpan,
  now: number
): string => {
  const windows = comparisonWindows(current, previous, now);
  const side = (span: VersionSpan, range: TimeRange) =>
    `(blob5 = ${literal(span.version)} AND timestamp >= ${time(range.since)} AND timestamp < ${time(range.until)})`;
  return [
    `SELECT blob5 AS version, blob3 AS flow, blob4 AS name, ${PERFORMANCE_MEASURES.join(", ")}`,
    `FROM ${table(dataset)}`,
    `WHERE ${PERFORMANCE_POINTS}`,
    `AND ((blob3 = ${literal("method")} AND blob4 IN (${COMPARED_METHODS.map(literal).join(", ")}))`,
    `OR blob3 = ${literal("delivery")})`,
    `AND (${side(current, windows.current)} OR ${side(previous, windows.previous)})`,
    "GROUP BY version, flow, name",
    `LIMIT ${ROW_LIMIT}`,
  ].join(" ");
};

/**
 * The current version and the previous one, from `versionsSql` rows. The current one is the newest
 * deployed (latest first point) of those still serving, so a rollback makes the version rolled back
 * to current again; the previous one is the latest seen of the others. Null with fewer than two
 * versions, or when none has served within `SERVING_MS` of `now`.
 */
export const currentAndPrevious = (
  rows: Record<string, unknown>[],
  now: number
): [VersionSpan, VersionSpan] | null => {
  const spans = rows
    .map((row) => ({
      firstSeen: Number(row.firstSeen) * 1000,
      lastSeen: Number(row.lastSeen) * 1000,
      version: String(row.version ?? ""),
    }))
    .filter(
      (span) =>
        VERSION_ID.test(span.version) &&
        Number.isSafeInteger(span.firstSeen) &&
        Number.isSafeInteger(span.lastSeen)
    );
  const latest = Math.max(...spans.map((span) => span.lastSeen));
  if (spans.length < 2 || latest < now - SERVING_MS) {
    return null;
  }
  const [current] = spans
    .filter((span) => span.lastSeen >= latest - SERVING_MS)
    .toSorted((a, b) => b.firstSeen - a.firstSeen);
  const [previous] = spans
    .filter((span) => span !== current)
    .toSorted((a, b) => b.lastSeen - a.lastSeen || b.firstSeen - a.firstSeen);
  return current && previous ? [current, previous] : null;
};

/** Whether `after` is over `factor` times `before` and more than `floor` above it. */
const worse = (
  after: number,
  before: number,
  factor: number,
  floor: number
): boolean => after > before * factor && after - before > floor;

/**
 * Whether one version's row of a flow has enough points to compare: as estimated, and as stored, so
 * a few stored rows that sampling weights up are not read as many. A missing measure is not enough.
 */
const comparable = (row: Record<string, unknown>): boolean =>
  Number(row.samples) >= MIN_PERFORMANCE_SAMPLES &&
  Number(row.stored) >= MIN_STORED_ROWS;

/**
 * The flows (`flow name`) whose current version is worse than the previous: p95 time per call up
 * by more than half and by more than 100 ms, mean rows read per call up by more than a quarter and
 * by more than 10, or mean statements per call up by more than a quarter and by more than 2. A flow
 * needs `MIN_PERFORMANCE_SAMPLES` points and `MIN_STORED_ROWS` stored rows on both versions.
 */
export const regressedFlows = (
  rows: Record<string, unknown>[],
  current: string,
  previous: string
): string[] => {
  const byFlow = new Map<
    string,
    Partial<Record<"current" | "previous", Record<string, unknown>>>
  >();
  for (const row of rows) {
    let side: "current" | "previous" | null = null;
    if (row.version === current) {
      side = "current";
    } else if (row.version === previous) {
      side = "previous";
    }
    if (side) {
      const key = `${String(row.flow)} ${String(row.name)}`;
      byFlow.set(key, { ...byFlow.get(key), [side]: row });
    }
  }
  return [...byFlow]
    .filter(([, sides]) => {
      const { current: after, previous: before } = sides;
      if (!(after && before && comparable(after) && comparable(before))) {
        return false;
      }
      return (
        worse(
          Number(after.p95Ms),
          Number(before.p95Ms),
          P95_FACTOR,
          P95_MIN_MS
        ) ||
        worse(
          Number(after.meanRowsRead),
          Number(before.meanRowsRead),
          WORK_FACTOR,
          ROWS_MIN
        ) ||
        worse(
          Number(after.meanStatements),
          Number(before.meanStatements),
          WORK_FACTOR,
          STATEMENTS_MIN
        )
      );
    })
    .map(([flow]) => flow)
    .toSorted();
};

/**
 * Whether the current Worker version regressed a compared flow against the previous one
 * (`currentAndPrevious`, `regressedFlows`). Nothing is compared until the current version has
 * served 30 minutes since it took over. The flows found are logged, so the alert says which.
 */
const performanceRegression = async (
  sql: MetricsSql,
  dataset: string,
  now: number
): Promise<boolean> => {
  const versions = currentAndPrevious(
    await sql(versionsSql(dataset, now)),
    now
  );
  if (!versions) {
    return false;
  }
  const [current, previous] = versions;
  if (now - servingSince(current, previous) < MIN_POST_DEPLOY_MS) {
    return false;
  }
  const flows = regressedFlows(
    await sql(comparisonSql(dataset, current, previous, now)),
    current.version,
    previous.version
  );
  if (flows.length > 0) {
    console.warn(
      JSON.stringify({
        current: current.version,
        flows,
        outcome: "performanceRegression",
        previous: previous.version,
      })
    );
  }
  return flows.length > 0;
};

const sumOf = (
  rows: Record<string, unknown>[],
  match: (row: Record<string, unknown>) => boolean
): number =>
  rows.filter(match).reduce((total, row) => total + Number(row.events ?? 0), 0);

/**
 * Whether Email Sending's events are flowing: recipients accepted between 24 hours and an hour ago
 * (an event takes minutes to come), and the events applied in the last 24 hours.
 */
export const sendEventFlowSql = (dataset: string, now: number): string =>
  [
    "SELECT index1 AS metric, SUM(_sample_interval * double1) AS events",
    `FROM ${table(dataset)}`,
    `WHERE timestamp >= ${time(now - DAY)}`,
    `AND ((index1 = ${literal("sendAttempts")} AND blob3 = ${literal("accepted")}`,
    `AND timestamp < ${time(now - HOUR)})`,
    `OR (index1 = ${literal("sendEvents")} AND blob3 = ${literal("applied")}))`,
    "GROUP BY metric",
  ].join(" ");

/**
 * The latest certificate expiry the TLS relay reported in the last hour, in epoch ms: the latest
 * certificate is the one expiring last, so the maximum, and a group so no point means no row
 * (Analytics Engine refused `ORDER BY timestamp` on a query not selecting it, 2026-11-28). The alert
 * job's own probe of `mail.host` (`mail-host-probe.ts`) makes at least two relayed connections every
 * 5 minutes, so the hour has one while the relay is up.
 */
export const relayCertificateSql = (dataset: string, now: number): string =>
  [
    "SELECT MAX(double2) AS expiresAt",
    `FROM ${table(dataset)}`,
    `WHERE timestamp >= ${time(now - HOUR)}`,
    `AND index1 = ${literal("relayCertificate")}`,
    "GROUP BY index1",
  ].join(" ");

/** Whether the relay's latest reported certificate expires within `CERT_WARNING_MS`; false with none. */
const certExpiring = (rows: Record<string, unknown>[], now: number): boolean =>
  rows.length > 0 && Number(rows[0]?.expiresAt) - now < CERT_WARNING_MS;

/**
 * Enqueued minus dequeued, at least 0. Both sides are sampled estimates, and redelivery or a lost
 * point skews them, so a surplus of dequeues is read as an empty queue. The depth is derived
 * because neither Queues nor the Directory records it. A redelivery after an ack writes a second
 * `dequeued` point, and a crash between `DELIVERY_RETRY.send` and its `enqueued` point loses one;
 * either hides a backlog until those points leave the 14-day queue retention.
 */
const depthOf = (rows: Record<string, unknown>[]): number =>
  Math.max(
    0,
    sumOf(rows, (row) => row.outcome === "enqueued") -
      sumOf(rows, (row) => row.outcome === "dequeued")
  );

/** The share of `total` that `part` is, or 0 below `MIN_RATE_VOLUME`, too few to judge a rate by. */
const rate = (part: number, total: number): number =>
  total < MIN_RATE_VOLUME ? 0 : part / total;

/**
 * Evaluates every Analytics Engine condition: retry depth above 50 or a message queued over an hour
 * ago still there; permanent send failures above 5 percent of the hour's attempts; push post
 * failures above 10 percent of the hour's posts, a gone subscription not being a failure; and any
 * Account backup or blob reconcile failure, `SQLITE_FULL` or dead-lettered message in the hour. A
 * rate needs at least `MIN_RATE_VOLUME` attempts or posts in the hour. `performanceRegression` is a
 * compared flow that the serving Worker version made slower or heavier than the previous one.
 * `accountMigrationStuck` is an Account wake finding its migration pending after two wakes or more.
 * `headerNotAllowed` is any send refused for a header in the last 24 hours. `sendEventsSilent`,
 * when the Operator expects events (`outbound.events`), is recipients accepted in the last day with
 * no Email Sending event applied: the subscription is off or broken, and SMTP DSNs past acceptance
 * stop. `dsnDropped` is any SMTP DSN dropped past an Account's hard storage limit in the hour.
 * `certExpiringSoon` is the TLS relay's certificate, as the latest relayed connection in the hour
 * reports it, expiring in under 21 days. The alert job raises `deliveryRetryBacklog` and
 * `performanceRegression` only when two evaluations in a row find them (`CONFIRMED_CONDITIONS`).
 */
export const analyticsConditions = async (
  sql: MetricsSql,
  dataset: string,
  now: number,
  expectEvents: boolean
): Promise<{ condition: AnalyticsCondition; active: boolean }[]> => {
  const [hour, queue, stale, regressed, headers, flow, cert] =
    await Promise.all([
      sql(alertHourSql(dataset, now)),
      sql(retryQueueSql(dataset, now)),
      sql(retryQueueSql(dataset, now, now - HOUR)),
      performanceRegression(sql, dataset, now),
      sql(headerRefusalsSql(dataset, now)),
      expectEvents ? sql(sendEventFlowSql(dataset, now)) : Promise.resolve([]),
      sql(relayCertificateSql(dataset, now)),
    ]);
  const count = (metric: MetricName, outcome?: string, reason?: string) =>
    sumOf(
      hour,
      (row) =>
        row.metric === metric &&
        (outcome === undefined || row.outcome === outcome) &&
        (reason === undefined || row.reason === reason)
    );
  const pushFailures = count("pushPosts", "failed");
  const posts =
    count("pushPosts", "delivered") + pushFailures + count("pushPosts", "gone");
  const active: Record<AnalyticsCondition, boolean> = {
    accountBackupFailed: count("backups", "failed", "account") > 0,
    accountMigrationStuck: count("accountMigrations", "stuck") > 0,
    blobBytesMissing: count("blobVerify", "missing") > 0,
    blobReconcileFailed: count("blobReconcile", "failed") > 0,
    certExpiringSoon: certExpiring(cert, now),
    deliveryDeadLettered: count("deliveries", "deadLettered") > 0,
    deliveryRetryBacklog: depthOf(queue) > 50 || depthOf(stale) > 0,
    dsnDropped: count("dsns", "dropped") > 0,
    headerNotAllowed:
      sumOf(headers, (row) => row.reason === "E_HEADER_NOT_ALLOWED") > 0,
    performanceRegression: regressed,
    pitrCheckStuck: count("pitrChecks", "stuck") > 0,
    pushPostFailures: rate(pushFailures, posts) > 0.1,
    sendEventDeadLettered: count("sendEvents", "deadLettered") > 0,
    sendEventsSilent:
      sumOf(flow, (row) => row.metric === "sendAttempts") > 0 &&
      sumOf(flow, (row) => row.metric === "sendEvents") === 0,
    sendPermanentFailures:
      rate(count("sendAttempts", "permanent"), count("sendAttempts")) > 0.05,
    sqliteFull: count("sqliteFull") > 0,
  };
  return ANALYTICS_CONDITIONS.map((condition) => ({
    active: active[condition],
    condition,
  }));
};
