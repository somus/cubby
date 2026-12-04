import { QUEUE_RETENTION_SECONDS, REPLICA_EXPIRY_DAYS } from "@cubby/model";
import { Result } from "@cubby/result";

const API_ROOT = "https://api.cloudflare.com/client/v4";
const DAY_SECONDS = 86_400;
const DEFAULT_TIMEOUT_MS = 30_000;

interface InfrastructureOptions {
  env: string;
  accountId: string;
  token: string;
  accessApplicationId: string;
  accessAudience?: string;
  apply: boolean;
  fetch?: typeof fetch;
  /** The R2 `locationHint` for creating the environment's bucket; a bucket's location is fixed at creation. */
  locationHint?: string;
  /** The replica bucket (`MAIL_REPLICA`), created at `REPLICA_LOCATION` with its expiry rule. */
  replicaBucket?: string;
  timeoutMs?: number;
}

interface InfrastructureError {
  code: string;
  message: string;
  status: number;
}

/**
 * `server-jobs` marks retention that R2 lifecycle rules cannot express and the Account jobs perform;
 * it is informational. `error` records a check that failed while the rest of the report continued.
 */
type InfrastructureResourceStatus =
  | "created"
  | "missing"
  | "ready"
  | "updated"
  | "drift"
  | "unsupported"
  | "server-jobs"
  | "error";

interface InfrastructureResource {
  kind:
    | "access-application"
    | "account-retention"
    | "analytics-engine"
    | "queue"
    | "r2-bucket"
    | "r2-lifecycle";
  name: string;
  status: InfrastructureResourceStatus;
  detail?: string;
  /** A bucket's location as Cloudflare reports it (`APAC`, `WEUR`, ...). */
  location?: string;
}

export interface InfrastructureReport {
  apply: boolean;
  environment: string;
  resources: InfrastructureResource[];
}

/**
 * The R2 location of each Durable Object location hint that has one: R2 offers apac, eeur, enam, weur,
 * wnam and oc, and nothing in sam, afr or me.
 */
export const R2_LOCATIONS: Partial<Record<string, string>> = {
  apac: "apac",
  "apac-ne": "apac",
  "apac-se": "apac",
  eeur: "eeur",
  enam: "enam",
  oc: "oc",
  weur: "weur",
  wnam: "wnam",
};

/** Statuses that need no Operator action. */
export const HEALTHY_INFRA_STATUSES: readonly InfrastructureResourceStatus[] = [
  "ready",
  "server-jobs",
];

interface ApiErrorInfo {
  code?: number | string;
  message?: string;
}

interface ApiEnvelope<T> {
  errors?: ApiErrorInfo[];
  result?: T;
  result_info?: {
    page?: number;
    total_pages?: number;
  };
  success?: boolean;
}

type SuccessfulApiEnvelope<T> = ApiEnvelope<T> & { result: T };

interface AgeCondition {
  condition?: { maxAge?: number; type?: string };
}

interface LifecycleRule {
  id: string;
  conditions: { prefix: string };
  enabled: boolean;
  deleteObjectsTransition?: AgeCondition;
  abortMultipartUploadsTransition?: AgeCondition;
  [key: string]: unknown;
}

interface Queue {
  consumers?: { dead_letter_queue?: string }[];
  queue_id?: string;
  queue_name?: string;
  settings?: { message_retention_period?: number };
}

/**
 * R2 prefix rules match only from the bucket root, so only literal root prefixes are managed here.
 * Per-Account `acct/<id>/up|trace|backup/` retention is done by Account jobs on the server.
 */
const primaryLifecycleRules: LifecycleRule[] = [
  {
    conditions: { prefix: "directory/backup/" },
    deleteObjectsTransition: {
      condition: { maxAge: 90 * DAY_SECONDS, type: "Age" },
    },
    enabled: true,
    id: "cubby-directory-backup-retention",
  },
  {
    abortMultipartUploadsTransition: {
      condition: { maxAge: DAY_SECONDS, type: "Age" },
    },
    conditions: { prefix: "" },
    enabled: true,
    id: "cubby-abort-multipart",
  },
];

interface LifecyclePlan {
  rules: LifecycleRule[];
  /** What a drift needs, as the report says it. */
  drift: string;
}

const PRIMARY_LIFECYCLE: LifecyclePlan = {
  drift:
    "the directory/backup/ retention and abort-multipart rules need to be created or updated",
  rules: primaryLifecycleRules,
};

/**
 * The replica's one rule: every object is deleted `REPLICA_EXPIRY_DAYS` after its upload. The blob
 * delete copies an object again once its copy is older than `REPLICA_FRESH_DAYS` (ADR 0041).
 */
const REPLICA_LIFECYCLE: LifecyclePlan = {
  drift: `the ${REPLICA_EXPIRY_DAYS}-day expiry rule needs to be created or updated`,
  rules: [
    {
      conditions: { prefix: "" },
      deleteObjectsTransition: {
        condition: { maxAge: REPLICA_EXPIRY_DAYS * DAY_SECONDS, type: "Age" },
      },
      enabled: true,
      id: "cubby-replica-expiry",
    },
  ],
};

/**
 * Where `setup infra` creates the replica: another R2 region than the primary's `weur`, still in
 * Europe. A bucket's location is fixed when its name is first created.
 */
const REPLICA_LOCATION = "eeur";

const ACCOUNT_RETENTION = [
  ["up", "24 hours"],
  ["trace", "7 days"],
  ["backup", "90 days"],
] as const;

const apiError = (
  envelope: ApiEnvelope<unknown> | undefined,
  response: Response
): InfrastructureError => {
  const first = envelope?.errors?.[0];
  return {
    code:
      first?.code === undefined ? "cloudflare_api_error" : String(first.code),
    message:
      first?.message ??
      (response.statusText ||
        `Cloudflare API request failed with status ${response.status}`),
    status: response.status,
  };
};

const thrown = (error: unknown, timeoutMs: number): InfrastructureError =>
  error instanceof Error &&
  (error.name === "TimeoutError" || error.name === "AbortError")
    ? {
        code: "timeout",
        message: `Cloudflare API gave no response within ${Math.round(timeoutMs / 1000)} s`,
        status: 504,
      }
    : {
        code: "network_error",
        message: "Could not reach the Cloudflare API",
        status: 502,
      };

/** Fetches with a timeout; faults become errors so one failed check never aborts the report. */
const send = async (
  options: InfrastructureOptions,
  url: string,
  init: RequestInit = {}
): Promise<Result<Response, InfrastructureError>> => {
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  try {
    return Result.ok(
      await (options.fetch ?? fetch)(url, {
        ...init,
        redirect: "error",
        signal: AbortSignal.timeout(timeoutMs),
      })
    );
  } catch (error) {
    return Result.err(thrown(error, timeoutMs));
  }
};

/** Reads a Cloudflare envelope; HTML or text bodies (such as a 5xx page) become a readable error. */
const readEnvelope = async <T>(
  response: Response
): Promise<Result<ApiEnvelope<T>, InfrastructureError>> => {
  let text: string;
  try {
    text = await response.text();
  } catch {
    return Result.err({
      code: "invalid_response",
      message: "Cloudflare API response body could not be read",
      status: response.status,
    });
  }
  try {
    return Result.ok(JSON.parse(text) as ApiEnvelope<T>);
  } catch {
    return Result.err({
      code: "invalid_response",
      message: `Cloudflare API returned a non-JSON response (HTTP ${response.status})`,
      status: response.ok ? 502 : response.status,
    });
  }
};

const apiEnvelopeRequest = async <T>(
  options: InfrastructureOptions,
  path: string,
  init?: RequestInit
): Promise<Result<SuccessfulApiEnvelope<T>, InfrastructureError>> => {
  const headers = new Headers(init?.headers);
  headers.set("Authorization", `Bearer ${options.token}`);
  if (init?.body !== undefined) {
    headers.set("Content-Type", "application/json");
  }
  const response = await send(options, `${API_ROOT}${path}`, {
    ...init,
    headers,
  });
  if (response.isErr()) {
    return response;
  }
  const envelope = await readEnvelope<T>(response.value);
  if (envelope.isErr()) {
    return envelope;
  }
  if (
    !response.value.ok ||
    envelope.value.success === false ||
    envelope.value.result === undefined
  ) {
    return Result.err(apiError(envelope.value, response.value));
  }
  return Result.ok({ ...envelope.value, result: envelope.value.result });
};

const apiRequest = async <T>(
  options: InfrastructureOptions,
  path: string,
  init?: RequestInit
): Promise<Result<T, InfrastructureError>> => {
  const envelope = await apiEnvelopeRequest<T>(options, path, init);
  return envelope.isErr() ? envelope : Result.ok(envelope.value.result);
};

const sameAge = (
  actual: AgeCondition | undefined,
  expected: AgeCondition | undefined
): boolean =>
  expected === undefined
    ? actual === undefined
    : actual?.condition?.type === "Age" &&
      actual.condition.maxAge === expected.condition?.maxAge;

const sameLifecycleRule = (
  actual: LifecycleRule | undefined,
  expected: LifecycleRule
): boolean =>
  actual?.enabled === expected.enabled &&
  (actual.conditions?.prefix ?? "") === expected.conditions.prefix &&
  sameAge(actual.deleteObjectsTransition, expected.deleteObjectsTransition) &&
  sameAge(
    actual.abortMultipartUploadsTransition,
    expected.abortMultipartUploadsTransition
  );

const bucketPath = (accountId: string, bucketName: string): string =>
  `/accounts/${encodeURIComponent(accountId)}/r2/buckets/${encodeURIComponent(bucketName)}`;

const failed = (
  kind: InfrastructureResource["kind"],
  name: string,
  error: InfrastructureError
): InfrastructureResource => ({
  detail: `${error.code}: ${error.message}`,
  kind,
  name,
  status: "error",
});

type BucketState = "created" | "missing" | "ready" | "error";

interface Bucket {
  location?: string;
}

const located = (bucket: Bucket | undefined): { location?: string } =>
  bucket?.location === undefined ? {} : { location: bucket.location };

/** Checks a bucket and reports its location; with `apply`, creates a missing one at `locationHint`. */
const ensureBucket = async (
  options: InfrastructureOptions,
  bucketName: string,
  resources: InfrastructureResource[],
  locationHint?: string
): Promise<BucketState> => {
  const response = await send(
    options,
    `${API_ROOT}${bucketPath(options.accountId, bucketName)}`,
    { headers: { Authorization: `Bearer ${options.token}` } }
  );
  if (response.isErr()) {
    resources.push(failed("r2-bucket", bucketName, response.error));
    return "error";
  }
  if (response.value.status !== 404) {
    const envelope = await readEnvelope<Bucket>(response.value);
    if (envelope.isErr()) {
      resources.push(failed("r2-bucket", bucketName, envelope.error));
      return "error";
    }
    if (!response.value.ok || envelope.value.success === false) {
      resources.push(
        failed(
          "r2-bucket",
          bucketName,
          apiError(envelope.value, response.value)
        )
      );
      return "error";
    }
    resources.push({
      kind: "r2-bucket",
      name: bucketName,
      status: "ready",
      ...located(envelope.value.result),
    });
    return "ready";
  }
  if (!options.apply) {
    resources.push({ kind: "r2-bucket", name: bucketName, status: "missing" });
    return "missing";
  }
  const created = await apiRequest<Bucket>(
    options,
    `/accounts/${encodeURIComponent(options.accountId)}/r2/buckets`,
    {
      body: JSON.stringify({ locationHint, name: bucketName }),
      method: "POST",
    }
  );
  if (created.isErr()) {
    resources.push(failed("r2-bucket", bucketName, created.error));
    return "error";
  }
  resources.push({
    kind: "r2-bucket",
    name: bucketName,
    status: "created",
    ...located(created.value),
  });
  return "created";
};

const ensureLifecycle = async (
  options: InfrastructureOptions,
  bucketName: string,
  bucketState: BucketState,
  resources: InfrastructureResource[],
  plan: LifecyclePlan
): Promise<void> => {
  if (bucketState === "error") {
    resources.push({
      detail: "not checked because the bucket check failed",
      kind: "r2-lifecycle",
      name: bucketName,
      status: "error",
    });
    return;
  }
  let existingRules: LifecycleRule[] = [];
  if (bucketState === "ready") {
    const lifecycle = await apiRequest<{ rules?: LifecycleRule[] }>(
      options,
      `${bucketPath(options.accountId, bucketName)}/lifecycle`
    );
    if (lifecycle.isErr()) {
      resources.push(failed("r2-lifecycle", bucketName, lifecycle.error));
      return;
    }
    existingRules = lifecycle.value.rules ?? [];
  }
  const lifecycleMatches = plan.rules.every((expected) =>
    sameLifecycleRule(
      existingRules.find((actual) => actual.id === expected.id),
      expected
    )
  );
  if (lifecycleMatches) {
    resources.push({ kind: "r2-lifecycle", name: bucketName, status: "ready" });
    return;
  }
  if (!options.apply) {
    resources.push({
      detail: plan.drift,
      kind: "r2-lifecycle",
      name: bucketName,
      status: "drift",
    });
    return;
  }
  const preservedRules = existingRules.filter(
    (rule) => !plan.rules.some((managed) => managed.id === rule.id)
  );
  const updated = await apiRequest<unknown>(
    options,
    `${bucketPath(options.accountId, bucketName)}/lifecycle`,
    {
      body: JSON.stringify({
        rules: [...preservedRules, ...plan.rules],
      }),
      method: "PUT",
    }
  );
  resources.push(
    updated.isErr()
      ? failed("r2-lifecycle", bucketName, updated.error)
      : { kind: "r2-lifecycle", name: bucketName, status: "updated" }
  );
};

/**
 * Sets a queue's message retention. The create call takes no settings, so a new queue is updated
 * right after it is created.
 */
const setRetention = (
  options: InfrastructureOptions,
  queueId: string
): Promise<Result<Queue, InfrastructureError>> =>
  apiRequest<Queue>(
    options,
    `/accounts/${encodeURIComponent(options.accountId)}/queues/${encodeURIComponent(queueId)}`,
    {
      body: JSON.stringify({
        settings: { message_retention_period: QUEUE_RETENTION_SECONDS },
      }),
      method: "PATCH",
    }
  );

/** Creates a missing queue, then sets the retention of a new or drifted one. */
const applyQueue = async (
  options: InfrastructureOptions,
  queueName: string,
  queue: Queue | undefined
): Promise<InfrastructureResource> => {
  const target = queue
    ? Result.ok(queue)
    : await apiRequest<Queue>(
        options,
        `/accounts/${encodeURIComponent(options.accountId)}/queues`,
        { body: JSON.stringify({ queue_name: queueName }), method: "POST" }
      );
  if (target.isErr()) {
    return failed("queue", queueName, target.error);
  }
  const queueId = target.value.queue_id;
  if (!queueId) {
    return failed("queue", queueName, {
      code: "queue_id_missing",
      message: "Cloudflare answered without the queue's id",
      status: 502,
    });
  }
  const updated = await setRetention(options, queueId);
  return updated.isErr()
    ? failed("queue", queueName, updated.error)
    : { kind: "queue", name: queueName, status: queue ? "updated" : "created" };
};

const RETENTION_DETAIL = `message retention must be ${QUEUE_RETENTION_SECONDS} seconds (14 days), so retries dead-letter before Queues deletes the message`;

/** Every queue of the Cloudflare account by name, read page by page. */
const listQueues = async (
  options: InfrastructureOptions
): Promise<Result<Map<string | undefined, Queue>, InfrastructureError>> => {
  const account = encodeURIComponent(options.accountId);
  const existing = new Map<string | undefined, Queue>();
  let page = 1;
  let totalPages = 1;
  do {
    // Queue discovery must finish before creation to avoid duplicating a queue on a later page.
    // oxlint-disable-next-line no-await-in-loop -- pagination is sequential by API contract
    const queues = await apiEnvelopeRequest<Queue[]>(
      options,
      `/accounts/${account}/queues?per_page=100&page=${page}`
    );
    if (queues.isErr()) {
      return Result.err(queues.error);
    }
    for (const queue of queues.value.result) {
      existing.set(queue.queue_name, queue);
    }
    totalPages = queues.value.result_info?.total_pages ?? 1;
    page += 1;
  } while (page <= totalPages);
  return Result.ok(existing);
};

/**
 * What is wrong with a queue's consumers, or undefined. The Worker's Wrangler config sets them, so
 * only a deploy repairs them: a config whose queue names differ from the environment's (the Deploy
 * button's form renames a queue but leaves a consumer's `dead_letter_queue` as it was, measured
 * 2026-12-04) leaves the environment's queue unconsumed, or dead-lettering into another queue.
 */
const consumerProblem = (
  queueName: string,
  queue: Queue,
  deadLetterQueue: string | undefined
): string | undefined => {
  const consumers = queue.consumers ?? [];
  if (consumers.length === 0) {
    return `no Worker consumes ${queueName}: the deployed Wrangler config names other queues; set its queue names to this environment's and deploy`;
  }
  if (deadLetterQueue === undefined) {
    return undefined;
  }
  const other = consumers.find(
    (consumer) => consumer.dead_letter_queue !== deadLetterQueue
  );
  return other
    ? `its consumer dead-letters into ${other.dead_letter_queue ?? "no queue"}, not ${deadLetterQueue}: set dead_letter_queue in the deployed Wrangler config and deploy`
    : undefined;
};

/**
 * A queue's state when nothing is applied, or null when `setup infra` must create or update it.
 * Consumers are judged only when nothing is applied: `setup infra` runs before the first deploy,
 * when no queue has one yet.
 */
const queueState = (
  options: InfrastructureOptions,
  queueName: string,
  queue: Queue | undefined,
  deadLetterQueue: string | undefined
): InfrastructureResource | null => {
  if (queue?.settings?.message_retention_period === QUEUE_RETENTION_SECONDS) {
    const detail = options.apply
      ? undefined
      : consumerProblem(queueName, queue, deadLetterQueue);
    return detail === undefined
      ? { kind: "queue", name: queueName, status: "ready" }
      : { detail, kind: "queue", name: queueName, status: "drift" };
  }
  if (options.apply) {
    return null;
  }
  return queue
    ? {
        detail: RETENTION_DETAIL,
        kind: "queue",
        name: queueName,
        status: "drift",
      }
    : { kind: "queue", name: queueName, status: "missing" };
};

/**
 * Every queue keeps messages for the Queues maximum of 14 days. At the 4-day default, a delivery
 * still being retried would be deleted without reaching its dead-letter queue.
 */
const ensureQueues = async (
  options: InfrastructureOptions,
  queueNames: string[],
  deadLetterQueues: Partial<Record<string, string>>,
  resources: InfrastructureResource[]
): Promise<void> => {
  const existing = await listQueues(options);
  if (existing.isErr()) {
    for (const queueName of queueNames) {
      resources.push(failed("queue", queueName, existing.error));
    }
    return;
  }
  for (const queueName of queueNames) {
    const queue = existing.value.get(queueName);
    const state =
      queueState(options, queueName, queue, deadLetterQueues[queueName]) ??
      // Queue changes are sequential so each result is recorded in order.
      // oxlint-disable-next-line no-await-in-loop -- see rationale above
      (await applyQueue(options, queueName, queue));
    resources.push(state);
  }
};

const analyticsError = async (
  response: Response
): Promise<InfrastructureError> => {
  const body = await response.text();
  const contentType = response.headers.get("Content-Type") ?? "";
  if (contentType.includes("application/json")) {
    try {
      return apiError(JSON.parse(body) as ApiEnvelope<unknown>, response);
    } catch {
      /* fall through to the text message */
    }
  }
  const message = contentType.includes("html") ? "" : body.trim().slice(0, 300);
  return {
    code: "analytics_engine_query_failed",
    message:
      message ||
      response.statusText ||
      `Analytics Engine query failed with status ${response.status}`,
    status: response.status,
  };
};

/** Cloudflare's answer when the account has never enabled Workers Analytics Engine. */
const ANALYTICS_DISABLED_CODE = "10089";

const analyticsDashboard = (accountId: string): string =>
  `https://dash.cloudflare.com/${encodeURIComponent(accountId)}/workers/analytics-engine`;

/**
 * An Operator action the failed SQL query points at, or null. A deploy with the `METRICS` binding fails
 * with code 10089 until Analytics Engine is enabled on the account; a 401 or 403 means the account id
 * is wrong or the token lacks Account Analytics Read there.
 */
const analyticsPrerequisite = (
  options: InfrastructureOptions,
  response: Response,
  error: InfrastructureError
): string | null => {
  if (
    error.code === ANALYTICS_DISABLED_CODE ||
    /enable (?:workers )?analytics engine|analytics engine is not enabled/iu.test(
      error.message
    )
  ) {
    return `Analytics Engine is not enabled on this Cloudflare account, so a deploy with the METRICS binding fails with code ${ANALYTICS_DISABLED_CODE}; enable it at ${analyticsDashboard(options.accountId)} (${error.code}: ${error.message})`;
  }
  if (response.status === 401 || response.status === 403) {
    return `CLOUDFLARE_API_TOKEN cannot query Analytics Engine for account ${options.accountId}; check that CLOUDFLARE_ACCOUNT_ID (or --account-id) names the right account and that the token has the Account Analytics Read permission on it (${error.code}: ${error.message})`;
  }
  return null;
};

const checkAnalyticsDataset = async (
  options: InfrastructureOptions,
  resources: InfrastructureResource[]
): Promise<void> => {
  const dataset = `cubby_${options.env}`;
  const response = await send(
    options,
    `${API_ROOT}/accounts/${encodeURIComponent(options.accountId)}/analytics_engine/sql`,
    {
      body: `SELECT 1 FROM ${dataset} LIMIT 1`,
      headers: {
        Authorization: `Bearer ${options.token}`,
        "Content-Type": "text/plain",
      },
      method: "POST",
    }
  );
  if (response.isErr()) {
    resources.push(failed("analytics-engine", dataset, response.error));
    return;
  }
  if (response.value.ok) {
    resources.push({
      kind: "analytics-engine",
      name: dataset,
      status: "ready",
    });
    return;
  }
  const error = await analyticsError(response.value);
  const prerequisite = analyticsPrerequisite(options, response.value, error);
  if (prerequisite !== null) {
    resources.push({
      detail: prerequisite,
      kind: "analytics-engine",
      name: dataset,
      status: "error",
    });
    return;
  }
  const datasetMissing =
    response.value.status === 404 ||
    /does(?: not|n't|n’t) exist|not found|unknown(?:_table| (?:dataset|table))/iu.test(
      error.message
    );
  if (!datasetMissing) {
    resources.push(failed("analytics-engine", dataset, error));
    return;
  }
  // A dataset first appears when the deployed binding writes; that deploy needs Analytics Engine enabled.
  const enable = `make sure Analytics Engine is enabled at ${analyticsDashboard(options.accountId)}, or the deploy fails with code ${ANALYTICS_DISABLED_CODE}`;
  resources.push(
    options.apply
      ? {
          detail: `Cloudflare has no documented dataset provisioning API; deploy the Workers Analytics Engine binding and write an event to create it (${enable})`,
          kind: "analytics-engine",
          name: dataset,
          status: "unsupported",
        }
      : {
          detail: `${error.message}; ${enable}`,
          kind: "analytics-engine",
          name: dataset,
          status: "missing",
        }
  );
};

const checkAccessApplication = async (
  options: InfrastructureOptions,
  resources: InfrastructureResource[]
): Promise<void> => {
  const application = await apiRequest<{ aud?: string; id?: string }>(
    options,
    `/accounts/${encodeURIComponent(options.accountId)}/access/apps/${encodeURIComponent(options.accessApplicationId)}`
  );
  if (application.isErr()) {
    resources.push(
      failed(
        "access-application",
        options.accessApplicationId,
        application.error
      )
    );
    return;
  }
  if (
    options.accessAudience !== undefined &&
    application.value.aud !== options.accessAudience
  ) {
    resources.push({
      detail: `expected audience ${options.accessAudience}, got ${application.value.aud ?? "none"}`,
      kind: "access-application",
      name: options.accessApplicationId,
      status: "drift",
    });
    return;
  }
  resources.push({
    kind: "access-application",
    name: options.accessApplicationId,
    status: "ready",
  });
};

/** The environment's `MAIL` bucket. */
export const bucketName = (env: string): string => `cubby-${env}`;

/** Names `setup infra` provisions; `bun run wrangler:config` renders the same into each environment's config. */
const infrastructureNames = (env: string) => ({
  bucket: bucketName(env),
  queues: [
    `cubby-${env}-delivery-retry`,
    `cubby-${env}-delivery-dlq`,
    `cubby-${env}-send-events`,
    `cubby-${env}-send-events-dlq`,
    `cubby-${env}-import`,
  ],
  /** The dead-letter queue the Wrangler config gives each retried queue's consumer. */
  deadLetterQueues: {
    [`cubby-${env}-delivery-retry`]: `cubby-${env}-delivery-dlq`,
    [`cubby-${env}-send-events`]: `cubby-${env}-send-events-dlq`,
  },
});

/**
 * Checks (and with `apply`, creates) every resource. A failed check is recorded as an `error` resource and
 * the remaining checks still run, so the report is always complete.
 */
export const runInfrastructure = async (
  options: InfrastructureOptions
): Promise<InfrastructureReport> => {
  const names = infrastructureNames(options.env);
  const resources: InfrastructureResource[] = [];

  const bucket = await ensureBucket(
    options,
    names.bucket,
    resources,
    options.locationHint
  );
  await ensureLifecycle(
    options,
    names.bucket,
    bucket,
    resources,
    PRIMARY_LIFECYCLE
  );
  for (const [prefix, age] of ACCOUNT_RETENTION) {
    resources.push({
      detail: `deleted after ${age} by Account jobs on the server; R2 prefix rules cannot match nested keys`,
      kind: "account-retention",
      name: `acct/<id>/${prefix}/`,
      status: "server-jobs",
    });
  }
  if (options.replicaBucket !== undefined) {
    const replica = await ensureBucket(
      options,
      options.replicaBucket,
      resources,
      REPLICA_LOCATION
    );
    await ensureLifecycle(
      options,
      options.replicaBucket,
      replica,
      resources,
      REPLICA_LIFECYCLE
    );
  }
  await ensureQueues(options, names.queues, names.deadLetterQueues, resources);
  await checkAccessApplication(options, resources);
  await checkAnalyticsDataset(options, resources);

  return {
    apply: options.apply,
    environment: options.env,
    resources,
  };
};
