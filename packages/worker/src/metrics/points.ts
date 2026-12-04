import type { FailureClass } from "../outbound/backoff";

/**
 * The outcomes each metric counts. Every value is a fixed machine word,
 * so a data point never carries an address, a subject or any other message content.
 */
export interface MetricOutcomes {
  /** One per inbound message and recipient; `rejected` carries its `DeliveryRejectReason`. */
  deliveries:
    | "stored"
    | "duplicate"
    | "discard"
    | "rejected"
    | "retried"
    | "retryDiscard"
    | "accountDisabled"
    | "blobMissing"
    | "deadLettered";
  deliveryErrors: FailureClass;
  /**
   * Messages entering (`enqueued`) and leaving (`dequeued`) the delivery retry queue, the value being
   * the time the message was first queued, in epoch seconds. Their difference is the queue's depth.
   */
  deliveryQueue: "enqueued" | "dequeued";
  spamBands: "clean" | "suspicious" | "spam";
  sieveActions:
    | "none"
    | "keep"
    | "fileinto"
    | "redirect"
    | "discard"
    | "reject";
  /** One per provider attempt; the reason is `250` or the provider's `E_*` code. */
  sendAttempts: "accepted" | "transient" | "permanent";
  /** One per Email Sending event: `applied` to its Account, the reason its kind; or why not. */
  sendEvents: "applied" | "accountDisabled" | "failed" | "deadLettered";
  /**
   * One per DSN of an SMTP Submission: `filed` into the sending Account's Inbox, or `dropped` past
   * its hard storage limit; the value is the recipients it reports.
   */
  dsns: "filed" | "dropped";
  /**
   * One per Web Push post, the reason being the status class or `error` (the push service could not
   * be reached): `gone` is a 404 or 410, the end of a subscription and no failure. `notPosted` is a
   * post given up before any request, its reason `vapid` (no VAPID key or contact) or `directory`
   * (the key could not be read).
   */
  pushPosts: "delivered" | "failed" | "gone" | "notPosted";
  pushBackgroundFailures: "failure";
  /** An Account call of the hub failed: its full state, or the Emails an email push reads. */
  pushAccountFailures: "currentState" | "emailPush";
  pushAlarmFailures: "failure";
  pushCredentialsRevoked: "revoked";
  hubRegistrationFailures: "reconcile" | "register" | "unregister";
  hubRegistrationsDropped: "unregistered";
  quotaCrossings: "soft" | "hard";
  sqliteFull: "full";
  /**
   * An Account wake that found its store migration unfinished from an earlier wake (`retried`), from
   * two or more (`stuck`, which raises the alert `accountMigrationStuck`: a migration that resets
   * the isolate leaves the Account unavailable), or whose migration failed (`failed`); the reason is
   * the schema version it is stuck at and the value the wakes counted in `meta.migration_wakes`.
   */
  accountMigrations: "retried" | "stuck" | "failed";
  /** Account and Directory backups; the reason says whose (`account` or `directory`). */
  backups: "written" | "skipped" | "restarted" | "abandoned" | "failed";
  blobReconcile: "clean" | "drift" | "failed";
  /**
   * A hash whose delete was in doubt, needed again and missing from R2 when checked (`blob verify`):
   * put back from the replica (`restored`), or with no copy (`missing`).
   */
  blobVerify: "restored" | "missing";
  domainReconcile: "clean" | "degraded" | "failed";
  /** One per job run; the reason is the job kind and the value its duration in ms. */
  jobs: "done" | "failed";
  /**
   * The work of one flow in one Account invocation (`performance.ts`): per JMAP method name in a
   * request (`method`, the reason the method name), per inbound delivery (`delivery`, reason
   * `deliver`) and per job kind in an alarm slice (`alarm`, reason the job kind). The count is the
   * calls, the value their total wall time in ms, with the statements, rows read and Worker version.
   */
  performance: "method" | "delivery" | "alarm";
  queueUnknown: "dropped";
  /**
   * Durable Object calls the edge's wrapper sent more than once (`src/http/rpc.ts`), the reason the
   * method name: `hedged` when a duplicate started at the attempt deadline, `retried` per attempt
   * after a retryable error, `deadline` for a call the total bound failed. `joined` is counted by the
   * called object for an attempt that joined a running or finished execution (`src/rpc-join.ts`).
   */
  rpcCalls: "hedged" | "retried" | "joined" | "deadline";
  /**
   * An Account whose check for a pending point-in-time recovery (its first write or job run on an
   * instance) failed ten times in a row (`stuck`), and every ten after; the value is the count.
   */
  pitrChecks: "stuck";
  /**
   * IMAP logins (`login`) and failed ones (`failure`): the Personal Account id for a login, the transport source as the reason.
   */
  imapLogins: "login" | "failure";
  /** SMTP AUTH logins and failed ones, as `imapLogins`. */
  smtpLogins: "login" | "failure";
  /**
   * One per connection the TLS relay forwards with its certificate's expiry, the value being that
   * expiry in epoch ms: `certExpiringSoon` reads the latest.
   */
  relayCertificate: "reported";
}

export type MetricName = keyof MetricOutcomes;

const METRIC_NAME_SET: Record<MetricName, true> = {
  accountMigrations: true,
  backups: true,
  blobReconcile: true,
  blobVerify: true,
  deliveries: true,
  deliveryErrors: true,
  deliveryQueue: true,
  domainReconcile: true,
  dsns: true,
  hubRegistrationFailures: true,
  hubRegistrationsDropped: true,
  imapLogins: true,
  jobs: true,
  performance: true,
  pitrChecks: true,
  pushAccountFailures: true,
  pushAlarmFailures: true,
  pushBackgroundFailures: true,
  pushCredentialsRevoked: true,
  pushPosts: true,
  queueUnknown: true,
  quotaCrossings: true,
  relayCertificate: true,
  rpcCalls: true,
  sendAttempts: true,
  sendEvents: true,
  sieveActions: true,
  smtpLogins: true,
  spamBands: true,
  sqliteFull: true,
};

/** Every metric name, for templates that read them all. */
export const METRIC_NAMES = Object.keys(METRIC_NAME_SET) as MetricName[];

/** Why a delivery was rejected; never the rejection text, which a Sieve script may write. */
export type DeliveryRejectReason =
  | "unknownRecipient"
  | "mailboxFull"
  | "tooLarge"
  | "sieve";

/** One counted event. Fields left out are written as `""` (blobs) and `0` (value). */
export type MetricPoint = {
  [Name in MetricName]: {
    metric: Name;
    outcome: MetricOutcomes[Name];
    /** An Account id, which is opaque. */
    accountId?: string;
    /**
     * A Domain the server hosts, never a correspondent's: the inbound recipient's (left out for an
     * unknown recipient, whose Domain a zone-wide catch-all may have routed without hosting it) or
     * the sending Domain.
     */
    domain?: string;
    /** A machine code from a fixed vocabulary: a reject reason, reply code, job kind or queue. */
    reason?: string;
    /** How many events this point stands for; 1 when left out. */
    count?: number;
    /**
     * The metric's measure: duration in ms for `jobs`, first-queued epoch seconds for
     * `deliveryQueue`, the wake count for `accountMigrations`, the certificate's expiry in epoch ms
     * for `relayCertificate`.
     */
    value?: number;
    /** The Worker version id (`CF_VERSION_METADATA`), so a deploy can be compared with the last. */
    version?: string;
    /** SQL statements run, for `performance`. */
    statements?: number;
    /** Rows SQLite read, for `performance`. */
    rowsRead?: number;
    /**
     * The colo the request entered Cloudflare at, for `performance` points of JMAP methods: what
     * doctor compares an Account's placement with.
     */
    colo?: string;
  };
}[MetricName];

/** The metrics port: every emission point writes through it, never through the binding itself. */
export interface Metrics {
  count: (point: MetricPoint) => void;
}

/**
 * The Analytics Engine layout of a point, the contract the SQL templates read:
 *
 * | Column | Holds |
 * |---|---|
 * | `index1` | metric name; `performance:<outcome>:<reason>` for `performance` |
 * | `blob1` | Account id, or empty |
 * | `blob2` | Domain, or empty |
 * | `blob3` | outcome |
 * | `blob4` | reason, or empty |
 * | `blob5` | Worker version id, or empty (`performance` only) |
 * | `blob6` | Entry colo of the request, or empty (`performance` only) |
 * | `double1` | count |
 * | `double2` | value, or 0 |
 * | `double3` | SQL statements (`performance` only) |
 * | `double4` | rows read (`performance` only) |
 */
export const dataPoint = (
  point: MetricPoint
): AnalyticsEngineDataPoint & { blobs: string[]; doubles: number[] } => {
  const blobs = [
    point.accountId ?? "",
    point.domain ?? "",
    point.outcome,
    point.reason ?? "",
  ];
  const doubles = [point.count ?? 1, point.value ?? 0];
  // Only `performance` points carry the version and work columns; the others keep four and two.
  if (point.metric === "performance") {
    blobs.push(point.version ?? "", point.colo ?? "");
    doubles.push(point.statements ?? 0, point.rowsRead ?? 0);
    // Analytics Engine samples per index value, so each flow keeps its own budget of stored points
    // instead of a busy flow thinning out the quiet ones that the regression check compares.
    return {
      blobs,
      doubles,
      indexes: [`performance:${point.outcome}:${point.reason ?? ""}`],
    };
  }
  return { blobs, doubles, indexes: [point.metric] };
};

/**
 * Writes to an Analytics Engine dataset. A failed write is logged and never fails the caller. One
 * Worker or Durable Object invocation may write at most 250 points and the rest are dropped
 * silently, so an emission point that repeats per item (send attempts per recipient) writes one
 * point per outcome with its `count`.
 */
export const analyticsMetrics = (dataset: AnalyticsEngineDataset): Metrics => ({
  count: (point) => {
    try {
      dataset.writeDataPoint(dataPoint(point));
    } catch {
      console.error(
        JSON.stringify({
          accountId: point.accountId ?? null,
          metric: point.metric,
          outcome: "metricWriteFailed",
        })
      );
    }
  },
});

/** Counts nothing, for callers with no dataset. */
export const noMetrics: Metrics = {
  count: () => {
    // Nothing is counted.
  },
};

/** Keeps every point, for tests and local inspection. */
export const recordingMetrics = (): Metrics & { points: MetricPoint[] } => {
  const points: MetricPoint[] = [];
  return {
    count: (point) => {
      points.push(point);
    },
    points,
  };
};

/** The Worker's metrics, through the `METRICS` binding. */
export const metricsOf = (env: { METRICS: AnalyticsEngineDataset }): Metrics =>
  analyticsMetrics(env.METRICS);
