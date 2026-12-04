/* oxlint-disable no-await-in-loop, no-use-before-define -- the checks run one after another, and helpers follow their first caller */
// `cubby doctor`: every check of a deployment's health, each recorded as a problem or a warning,
// and the placement report.
import { Result } from "@cubby/result";
import { z } from "zod";

import type { AdminClient, CliProblem } from "./client";
import { bucketName, HEALTHY_INFRA_STATUSES, R2_LOCATIONS } from "./infra";
import type { InfrastructureReport } from "./infra";
import { location, text } from "./schemas";
import type { Environment } from "./schemas";

/** How far back `doctor` lists the Object share changes the audit log holds (ADR 0031). */
const RECENT_SHARES_MS = 7 * 86_400_000;

/** The conditions the server's alert job evaluates, in its order. */
const ALERT_CONDITIONS = [
  "deliveryRetryBacklog: delivery retry depth > 50 or oldest > 1 hour, two evaluations in a row",
  "sendPermanentFailures: send permanent failures > 5% of at least 20 attempts in the hour",
  "pushPostFailures: push post failures > 10% of at least 20 posts in the hour",
  "accountBackupFailed: any Account backup failure in the hour",
  "blobReconcileFailed: any blob reconcile failure in the hour",
  "blobBytesMissing: an Email's message object found missing after a blob delete that timed out, with no replica copy, in the hour",
  "sqliteFull: any SQLITE_FULL in the hour",
  "deliveryDeadLettered: any delivery dead-lettered in the hour",
  "sendEventDeadLettered: any send event dead-lettered in the hour",
  "performanceRegression: the serving Worker version's p95 time per call > 1.5x and +100 ms, or mean rows read or statements per call > 1.25x and +10 rows or +2 statements, of the previous version's for Email/get, Email/query, Email/set, Email/changes, Mailbox/get or delivery, with 50 points stored on each, 30 minutes after the deploy or rollback, two evaluations in a row",
  "pitrCheckStuck: an Account's check for a pending point-in-time recovery failed 10 times in a row, in the hour",
  "accountMigrationStuck: an Account woke with its migration still pending after two wakes or more, in the hour: it resets or fails every wake",
  "headerNotAllowed: any send Email Sending refused for a header (E_HEADER_NOT_ALLOWED) in the last 24 hours, as the header canary watches for",
  "sendEventsSilent: recipients accepted in the last 24 hours (up to an hour ago) and no Email Sending event applied, while outbound.events is on: the event subscription is off or broken, and SMTP DSNs after acceptance stop",
  "dsnDropped: any SMTP DSN dropped past an Account's hard storage limit in the hour",
  "certExpiringSoon: the TLS relay's certificate expires in under 21 days, as the latest relayed connection in the hour reports it: certbot renews at 30 days, so its renewal or the relay's reload has failed",
  "metricsUnavailable: the Analytics Engine query failed, two evaluations in a row",
  "directoryMaintenanceFailed: the Directory's maintenance pass failed",
  "postDeploySweepFailed: the post-deploy sweep failed",
  "directoryBackupFailed: the Directory backup failed",
  "adminSideEffectsFailing: an admin side effect failed 3 or more times",
  "mailHostUnreachable:<port>:<reason>: mail.host failed two probes in a row on 993 (imap.enabled) or 465 (smtp.enabled): timeout, badGreeting or connectFailed (DNS, TCP or TLS, an expired or invalid certificate among them)",
  "pitrRecoveryStalled:<id>: a point-in-time recovery that may be armed is unanswered after 10 attempts",
  "domain:<name>: any degraded Domain",
  "suspended:<id>: any outbound suspension",
];

const unexpected: CliProblem = {
  code: "operationFailed",
  message: "The check failed unexpectedly",
  status: 500,
};

/** Runs one doctor check; a thrown fault becomes a problem so the other checks still run. */
const attempt = async <T>(
  check: () => Promise<Result<T, CliProblem>>
): Promise<Result<T, CliProblem>> => {
  try {
    return await check();
  } catch {
    return Result.err(unexpected);
  }
};

const describeProblem = (error: CliProblem) =>
  `${error.code}: ${error.message}`;

const alertsView = z
  .object({
    alerts: z.array(
      z.object({ active: z.boolean(), condition: text }).passthrough()
    ),
    analytics: z.enum(["ok", "notConfigured", "failed"]).optional(),
    message: z.string().optional(),
  })
  .passthrough();

/**
 * Active alerts and a failed Analytics Engine query are problems; an unconfigured Analytics Engine,
 * whose conditions the server could not evaluate, is a warning.
 */
const checkAlerts = (
  value: unknown,
  problems: string[],
  warnings: string[]
): void => {
  const view = alertsView.safeParse(value);
  if (!view.success) {
    problems.push("metrics: malformed alerts view");
    return;
  }
  for (const alert of view.data.alerts.filter((entry) => entry.active)) {
    problems.push(`alert active: ${alert.condition}`);
  }
  if (view.data.analytics === undefined) {
    warnings.push(
      "metrics unavailable: the server did not report its Analytics Engine state"
    );
  } else if (view.data.analytics === "notConfigured") {
    warnings.push(
      "metrics unavailable: Analytics Engine is not configured, so its alert conditions were not evaluated"
    );
  } else if (view.data.analytics === "failed") {
    problems.push(
      `metrics: ${view.data.message ?? "Analytics Engine query failed"}`
    );
  }
};

/** One Account in `GET /admin/placement`. */
const placedAccount = z
  .object({
    drift: z.boolean(),
    entry: z
      .object({
        colo: z.string(),
        region: z.string().nullable(),
        requests: z.number(),
        share: z.number(),
      })
      .nullable(),
    id: z.string(),
    name: z.string(),
    observed: z
      .union([
        z.literal("notObserved"),
        z.object({ colo: z.string(), invocations: z.number() }),
      ])
      .nullable(),
    placedRegion: z.string().nullable(),
    placedRegionFrom: z.string().nullable(),
    suggestion: z.string().optional(),
  })
  .passthrough();

const placementView = z.object({
  accounts: z.array(placedAccount),
  entryColos: z.string(),
  observed: z.string(),
});

/** The placement report's Accounts and sources, with a warning for each Account that drifted. */
const placementDetail = (
  report: Result<unknown, CliProblem>,
  warnings: string[]
) => {
  const view = placementView.safeParse(report.isOk() ? report.value : null);
  if (view.success) {
    warnings.push(...driftWarnings(view.data.accounts));
    return {
      accounts: view.data.accounts,
      entryColos: view.data.entryColos,
      observed: view.data.observed,
    };
  }
  if (report.isErr() && report.error.status !== 404) {
    warnings.push(
      `placement: the report is unavailable (${describeProblem(report.error)})`
    );
  }
  return { accounts: null, entryColos: "unavailable", observed: "unavailable" };
};

/** Accounts per recorded hint, and those with none. */
const countHints = (rows: { locationHint: string | null }[]) => {
  const byHint: Record<string, number> = {};
  let unhinted = 0;
  for (const { locationHint } of rows) {
    if (locationHint === null) {
      unhinted += 1;
    } else {
      byHint[locationHint] = (byHint[locationHint] ?? 0) + 1;
    }
  }
  return { byHint, unhinted };
};

/** A warning for each Account whose region differs from where most of its requests enter. */
const driftWarnings = (accounts: z.infer<typeof placedAccount>[]): string[] =>
  accounts
    .filter((row) => row.drift)
    .map((row) => {
      const runs =
        row.observed !== null && row.observed !== "notObserved"
          ? `runs at ${row.observed.colo}`
          : "was created";
      const share = Math.round((row.entry?.share ?? 0) * 100);
      return `placement: Account ${row.name} (${row.id}) ${runs} in ${row.placedRegion}, but ${share}% of its requests enter at ${row.entry?.colo} (${row.entry?.region}); consider \`${row.suggestion}\``;
    });

/**
 * Counts recorded hints and, from `GET /admin/placement`, where each Account's object runs and
 * where its users enter Cloudflare. An Account whose region differs from where most of its
 * requests enter is a warning with the move that would fix it; it never makes doctor unhealthy.
 */
const placementReport = (
  settings: Result<unknown, CliProblem>,
  accounts: Result<unknown, CliProblem>,
  report: Result<unknown, CliProblem>,
  warnings: string[]
) => {
  const defaults = z
    .object({ "placement.defaultLocationHint": location.nullish() })
    .safeParse(settings.isOk() ? settings.value : null);
  const rows = z
    .array(z.object({ locationHint: location.nullable() }))
    .safeParse(accounts.isOk() ? accounts.value : null);
  if (!(defaults.success && rows.success)) {
    return null;
  }
  return {
    accountHints: countHints(rows.data),
    defaultLocationHint: defaults.data["placement.defaultLocationHint"] ?? null,
    ...placementDetail(report, warnings),
  };
};

/**
 * What a production server's settings must not say. The outbound sandbox refuses every recipient
 * outside the Domains: right for staging, an outage in production. Without a valid
 * `DIRECTORY_LOCATION_HINT`, the Directory's first call, a cron tick minutes after the first deploy,
 * fixes its region for good wherever that call came from.
 */
const productionChecks = (settings: Record<string, unknown>) => ({
  problems:
    settings["deployment.outboundRecipientScope"] === undefined
      ? []
      : [
          "the outbound sandbox is on in production (OUTBOUND_RECIPIENT_SCOPE is set): every recipient outside the Domains is refused",
        ],
  warnings: location.safeParse(settings["deployment.directoryLocationHint"])
    .success
    ? []
    : [
        "production has no valid DIRECTORY_LOCATION_HINT: a new Directory is placed near its first call, whatever region you meant",
      ],
});

/**
 * A warning when the environment's bucket sits in another R2 location than the Directory's hint: every
 * R2 read and write then crosses regions, and a bucket cannot move. Cloudflare reports `APAC`, the hint is `apac`.
 */
const bucketLocationWarnings = (
  settings: Result<unknown, CliProblem>,
  report: InfrastructureReport
): string[] => {
  const hint = location.safeParse(
    settings.isOk()
      ? (settings.value as Record<string, unknown>)[
          "deployment.directoryLocationHint"
        ]
      : null
  );
  const expected = hint.success ? R2_LOCATIONS[hint.data] : undefined;
  const bucket = report.resources.find(
    (resource) =>
      resource.kind === "r2-bucket" &&
      resource.name === bucketName(report.environment)
  );
  if (
    expected === undefined ||
    bucket?.location === undefined ||
    bucket.location.toLowerCase() === expected
  ) {
    return [];
  }
  return [
    `bucket ${bucket.name} is in ${bucket.location}, not ${expected.toUpperCase()} with the Directory (DIRECTORY_LOCATION_HINT ${hint.data}): every R2 read and write crosses regions, and a bucket's location is fixed at creation`,
  ];
};

/**
 * Collects every observation; `problems` make the report unhealthy and `warnings` do not. Zero Domains is
 * healthy; a `routed` Domain (receiving only) and Analytics Engine not being configured are warnings.
 */
/* oxlint-disable complexity -- each independent check records its own outcome */
// fallow-ignore-next-line complexity -- each independent check records its own outcome; moved from commands.ts
export const doctor = async (
  client: AdminClient,
  environment: Environment | undefined,
  infrastructure: () => Promise<Result<InfrastructureReport, CliProblem>>
) => {
  const problems: string[] = [];
  const warnings: string[] = [];

  const settings = await attempt(() =>
    client.request({ method: "GET", path: "/admin/settings" })
  );
  const reported = z
    .object({ "deployment.environment": z.string() })
    .safeParse(settings.isOk() ? settings.value : null);
  if (settings.isErr()) {
    problems.push(`settings: ${describeProblem(settings.error)}`);
  } else if (!reported.success) {
    warnings.push("server does not report deployment.environment");
  } else if (
    environment !== undefined &&
    reported.data["deployment.environment"] !== environment
  ) {
    problems.push(
      `server reports environment ${reported.data["deployment.environment"]}, not ${environment}`
    );
  }
  if (
    reported.success &&
    reported.data["deployment.environment"] === "production" &&
    settings.isOk()
  ) {
    const production = productionChecks(
      settings.value as Record<string, unknown>
    );
    problems.push(...production.problems);
    warnings.push(...production.warnings);
  }

  const token = await attempt(() =>
    client.request({ body: {}, method: "POST", path: "/admin/check-token" })
  );
  const tokenCheck = z
    .object({
      missing: z.array(z.string()).optional(),
      ok: z.boolean(),
      sendingEnabled: z.boolean(),
    })
    .passthrough()
    .safeParse(token.isOk() ? token.value : null);
  if (token.isErr()) {
    problems.push(`check-token: ${describeProblem(token.error)}`);
  } else if (tokenCheck.success) {
    if (!tokenCheck.data.ok) {
      problems.push(
        `check-token: missing permissions ${(tokenCheck.data.missing ?? []).join(", ") || "(unspecified)"}`
      );
    }
    if (!tokenCheck.data.sendingEnabled) {
      problems.push("check-token: enable Email Sending in the dashboard");
    }
  } else {
    problems.push("check-token: malformed response");
  }

  const domainSchema = z
    .object({ id: text, name: text, status: text })
    .passthrough();
  const domains = await attempt(() =>
    client.request({ method: "GET", path: "/admin/domains" })
  );
  const domainRows = z
    .array(domainSchema)
    .safeParse(domains.isOk() ? domains.value : null);
  const domainChecks: unknown[] = [];
  if (domains.isErr()) {
    problems.push(`domains: ${describeProblem(domains.error)}`);
  } else if (domainRows.success) {
    for (const domain of domainRows.data) {
      const checked = await attempt(() =>
        client.request({
          body: {},
          method: "POST",
          path: `/admin/domains/${encodeURIComponent(domain.id)}/check`,
        })
      );
      const row = domainSchema.safeParse(checked.isOk() ? checked.value : null);
      let status = "failed";
      if (checked.isErr()) {
        problems.push(
          `domain ${domain.name}: ${describeProblem(checked.error)}`
        );
      } else if (row.success) {
        ({ status } = row.data);
        if (status === "routed") {
          warnings.push(
            `domain ${domain.name} is routed: receiving works, sending setup is incomplete`
          );
        } else if (status !== "ready") {
          problems.push(`domain ${domain.name} is ${status}`);
        }
        // The check's warnings (the .well-known/jmap placeholder) never degrade the Domain.
        const checkWarnings = z
          .object({ warnings: z.array(z.string()) })
          .safeParse(checked.value);
        for (const warning of checkWarnings.success
          ? checkWarnings.data.warnings
          : []) {
          warnings.push(`domain ${domain.name}: ${warning}`);
        }
      } else {
        problems.push(`domain ${domain.name}: malformed check response`);
      }
      domainChecks.push({
        check: checked.isOk() ? checked.value : checked.error,
        domain: domain.name,
        status,
      });
    }
  } else {
    problems.push("domains: malformed list");
  }

  const accounts = await attempt(() =>
    client.request({ method: "GET", path: "/admin/accounts" })
  );
  const accountRows = z
    .array(
      z
        .object({
          settings: z
            .object({ sendingSuspended: z.boolean().optional() })
            .passthrough()
            .optional(),
        })
        .passthrough()
    )
    .safeParse(accounts.isOk() ? accounts.value : null);
  const suspended = accountRows.success
    ? accountRows.data.filter((entry) => entry.settings?.sendingSuspended)
    : [];
  if (accounts.isErr()) {
    problems.push(`accounts: ${describeProblem(accounts.error)}`);
  } else if (!accountRows.success) {
    problems.push("accounts: malformed list");
  } else if (suspended.length > 0) {
    problems.push(`${suspended.length} Account(s) have sending suspended`);
  }

  const placed = await attempt(() =>
    client.request({ method: "GET", path: "/admin/placement" })
  );

  const metrics = await attempt(() =>
    client.request({
      method: "GET",
      path: "/admin/metrics",
      query: { view: "alerts" },
    })
  );
  if (metrics.isErr()) {
    problems.push(`metrics: ${describeProblem(metrics.error)}`);
  } else {
    checkAlerts(metrics.value, problems, warnings);
  }

  // Object shares made in the last 7 days (ADR 0031): a stolen credential may have shared data out.
  const shares = await attempt(() =>
    client.request({
      method: "GET",
      path: "/admin/audit",
      query: {
        action: "share",
        resourceType: "objectShare",
        since: String(Date.now() - RECENT_SHARES_MS),
      },
    })
  );
  const recentShares = z
    .array(z.unknown())
    .safeParse(shares.isOk() ? shares.value : null);
  const shareRows = recentShares.success ? recentShares.data : [];
  if (shares.isErr()) {
    problems.push(`recent shares: ${describeProblem(shares.error)}`);
  } else if (recentShares.success && recentShares.data.length > 0) {
    warnings.push(
      `${recentShares.data.length} Object share change(s) in the last 7 days: check recentShares`
    );
  }

  const infra = await attempt(infrastructure);
  if (infra.isErr()) {
    problems.push(`infrastructure: ${describeProblem(infra.error)}`);
  } else {
    for (const resource of infra.value.resources) {
      if (!HEALTHY_INFRA_STATUSES.includes(resource.status)) {
        problems.push(
          `${resource.kind} ${resource.name} is ${resource.status}${resource.detail ? ` (${resource.detail})` : ""}`
        );
      }
    }
    warnings.push(...bucketLocationWarnings(settings, infra.value));
  }

  return {
    alertConditions: ALERT_CONDITIONS,
    alerts: metrics.isOk() ? metrics.value : metrics.error,
    domains: domains.isErr() ? domains.error : domainChecks,
    environment: environment ?? null,
    healthy: problems.length === 0,
    infrastructure: infra.isOk() ? infra.value : infra.error,
    placement: placementReport(settings, accounts, placed, warnings),
    problems,
    recentShares: shares.isErr() ? shares.error : shareRows,
    suspendedAccounts: accounts.isErr() ? accounts.error : suspended,
    tokenCheck: token.isOk() ? token.value : token.error,
    warnings,
  };
};
/* oxlint-enable complexity */
