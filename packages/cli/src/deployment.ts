/* oxlint-disable no-await-in-loop -- recording polls the server while old isolates drain */
import { setTimeout as delay } from "node:timers/promises";

import { Result } from "@cubby/result";
import { z } from "zod";

import type { AdminClient, ApiRequest, CliProblem } from "./client";

export interface SchemaVersions {
  Account: number;
  Directory: number;
  PushHub: number;
}

export interface WorkerVersion {
  schemaVersions: SchemaVersions;
  version: string;
  recordedAt?: number | string | undefined;
}

export interface WorkerVersionHistory {
  currentVersion: string;
  versions: WorkerVersion[];
}

export interface CommandResult {
  exitCode: number;
  stderr: string;
  stdout: string;
}

export interface CommandRunner {
  /** Runs a command, streaming its output to the terminal while capturing it. Never throws on a nonzero exit. */
  run: (
    command: readonly string[],
    options: { cwd: string; env?: Record<string, string | undefined> }
  ) => Promise<CommandResult>;
}

interface DeploymentPaths {
  cli: string;
  root: string;
  worker: string;
  /** The environment's rendered Wrangler config (`writeEnvironmentConfigs`), passed as `--config`. */
  config: string;
}

interface CommonOptions {
  client: AdminClient;
  environment: string;
  paths: DeploymentPaths;
  runner: CommandRunner;
  /** Environment for the doctor child; deploy removes CUBBY_URL and CUBBY_TOKEN from it. */
  childEnv?: Record<string, string | undefined>;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
}

export interface DeployOptions extends CommonOptions {
  /** How long to keep recording while old isolates still answer; default 5 minutes. */
  recordTimeoutMs?: number;
  recordIntervalMs?: number;
}

export interface RollbackOptions extends CommonOptions {
  targetVersion: string;
}

/**
 * `failed` with `live: false` changed nothing remotely. `failed` with `live: true` means the release is
 * serving but a post-deploy step (recording, settings) failed. `deployed` with an unhealthy doctor is
 * reported separately from both.
 */
export type DeployOutcome =
  | {
      status: "failed";
      step: string;
      live: boolean;
      message: string;
      stderr?: string;
      version?: string;
    }
  | {
      status: "deployed";
      version: string;
      doctor: "healthy" | "unhealthy";
      record?: WorkerVersion;
    };

const problem = (message: string, details?: unknown): CliProblem => ({
  code: "deploymentRefused",
  ...(details === undefined ? {} : { details }),
  message,
  status: 409,
});

const schemaVersionsSchema = z.object({
  Account: z.number().int().nonnegative(),
  Directory: z.number().int().nonnegative(),
  PushHub: z.number().int().nonnegative(),
});

const versionId = z
  .string()
  .min(1)
  .refine((value) => value.trim() === value);

const workerVersionSchema = z.object({
  recordedAt: z.union([z.number(), z.string()]).optional(),
  schemaVersions: schemaVersionsSchema,
  version: versionId,
});

export const parseWorkerVersionHistory = (
  value: unknown
): Result<WorkerVersionHistory, CliProblem> => {
  const parsed = z
    .object({
      currentVersion: versionId,
      versions: z.array(workerVersionSchema).min(1),
    })
    .safeParse(value);
  if (!parsed.success) {
    return Result.err(
      problem("Worker version history is missing or malformed")
    );
  }
  const names = parsed.data.versions.map(({ version }) =>
    version.toLowerCase()
  );
  if (new Set(names).size !== names.length) {
    return Result.err(
      problem("Worker version history is missing or malformed")
    );
  }
  return Result.ok({
    currentVersion: parsed.data.currentVersion.toLowerCase(),
    versions: parsed.data.versions.map((entry) => ({
      ...entry,
      version: entry.version.toLowerCase(),
    })),
  });
};

const sameSchemas = (left: SchemaVersions, right: SchemaVersions): boolean =>
  left.Directory === right.Directory &&
  left.Account === right.Account &&
  left.PushHub === right.PushHub;

export const checkRollbackGate = (
  history: WorkerVersionHistory,
  targetVersion: string
): Result<void, CliProblem> => {
  const current = history.currentVersion.toLowerCase();
  const target = targetVersion.toLowerCase();
  const currentIndex = history.versions.findIndex(
    ({ version }) => version.toLowerCase() === current
  );
  const targetIndex = history.versions.findIndex(
    ({ version }) => version.toLowerCase() === target
  );
  if (currentIndex === -1 || targetIndex === -1) {
    return Result.err(
      problem(
        "Rollback refused because the current or target version is absent from history",
        {
          currentVersion: history.currentVersion,
          targetVersion,
        }
      )
    );
  }

  const start = Math.min(currentIndex, targetIndex);
  const end = Math.max(currentIndex, targetIndex);
  const interval = history.versions.slice(start, end + 1);
  const baseline = interval[0]?.schemaVersions;
  if (
    baseline === undefined ||
    interval.some(
      ({ schemaVersions }) => !sameSchemas(baseline, schemaVersions)
    )
  ) {
    return Result.err(
      problem(
        "Rollback refused because a Durable Object schema changed between versions",
        {
          currentVersion: history.currentVersion,
          targetVersion,
        }
      )
    );
  }

  return Result.ok();
};

// oxlint-disable-next-line no-control-regex -- Wrangler may color its labeled version output.
const ansiPattern = /\u001B\[[0-?]*[ -/]*[@-~]/gu;
const workerVersionPattern =
  /^\s*Current Version ID:\s*(?<version>[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\s*$/gimu;

export const extractWorkerVersion = (
  output: string
): Result<string, CliProblem> => {
  const matches = [
    ...output.replaceAll(ansiPattern, "").matchAll(workerVersionPattern),
  ]
    .map((match) => match.groups?.version?.toLowerCase())
    .filter((version): version is string => version !== undefined);
  const versions = [...new Set(matches)];
  if (versions.length !== 1) {
    return Result.err(
      problem("Wrangler output did not contain exactly one Current Version ID")
    );
  }
  return Result.ok(versions[0] as string);
};

/** Reads the version serving 100 % from `wrangler deployments list --json` (newest deployment). */
export const latestDeployedVersion = (
  output: string
): Result<string, CliProblem> => {
  let data: unknown;
  try {
    data = JSON.parse(output);
  } catch {
    return Result.err(problem("wrangler deployments list returned no JSON"));
  }
  const parsed = z
    .array(
      z.object({
        created_on: z.string(),
        versions: z.array(
          z.object({ percentage: z.number(), version_id: z.string() })
        ),
      })
    )
    .safeParse(data);
  const newest = parsed.success
    ? parsed.data.toSorted(
        (a, b) => Date.parse(b.created_on) - Date.parse(a.created_on)
      )[0]
    : undefined;
  const full = newest?.versions.find((entry) => entry.percentage === 100);
  return full
    ? Result.ok(full.version_id.toLowerCase())
    : Result.err(
        problem("wrangler deployments list shows no version at 100 %")
      );
};

const tail = (text: string, lines = 40): string =>
  text.trimEnd().split("\n").slice(-lines).join("\n");

/** A failure after the release went live. */
const live = (
  step: string,
  error: CliProblem,
  version?: string
): DeployOutcome => ({
  live: true,
  message: error.message,
  status: "failed",
  step,
  ...(version === undefined ? {} : { version }),
});

/** A failure before anything changed remotely. */
const refused = (step: string, error: CliProblem): DeployOutcome => ({
  live: false,
  message: error.message,
  status: "failed",
  step,
});

const withoutAdminOverrides = (
  env: Record<string, string | undefined> = process.env
): Record<string, string | undefined> => {
  const copy = { ...env };
  delete copy.CUBBY_URL;
  delete copy.CUBBY_TOKEN;
  return copy;
};

/** Confirms, from its `GET /admin/settings`, that the profile reaches the Worker of `environment`. */
const verifyEnvironment = (
  settings: Result<unknown, CliProblem>,
  environment: string
): Result<void, CliProblem> => {
  if (settings.isErr()) {
    return settings;
  }
  const reported = z
    .object({ "deployment.environment": z.string() })
    .safeParse(settings.value);
  if (!reported.success) {
    return Result.err(
      problem(
        "The server's settings do not report deployment.environment; the profile cannot be matched to --env"
      )
    );
  }
  return reported.data["deployment.environment"] === environment
    ? Result.ok()
    : Result.err(
        problem(
          `The profile '${environment}' reaches the ${reported.data["deployment.environment"]} server; fix the profile URL`
        )
      );
};

const recordResponse = z.object({
  recordedAt: z.union([z.number(), z.string()]).optional(),
  schemaVersions: schemaVersionsSchema,
  version: versionId,
});

// The Directory answers with the version it runs, and an old instance has kept answering for about
// 3 minutes after a staging deploy, and for more than 5 on 2026-11-26.
const RECORD_TIMEOUT_MS = 900_000;

/**
 * POSTs `{ version }` until the answering isolate is the new build (its response names `version`).
 * Old isolates answer with their own version or 404 while they drain; those are retried until the deadline.
 */
const recordWorkerVersion = async (
  options: DeployOptions,
  version: string,
  deadline: number
): Promise<Result<WorkerVersion, CliProblem>> => {
  const now = options.now ?? Date.now;
  const sleep = options.sleep ?? delay;
  const timeout = options.recordTimeoutMs ?? RECORD_TIMEOUT_MS;
  let last = "no response";
  for (;;) {
    const response = await options.client.request({
      body: { version },
      method: "POST",
      path: "/admin/worker-versions",
    });
    if (response.isOk()) {
      const parsed = recordResponse.safeParse(response.value);
      if (!parsed.success) {
        return Result.err(
          problem("POST /admin/worker-versions returned a malformed record")
        );
      }
      if (parsed.data.version.toLowerCase() === version) {
        return Result.ok({ ...parsed.data, version });
      }
      last = `an isolate of version ${parsed.data.version} answered`;
    } else if (
      response.error.status === 404 ||
      response.error.status >= 500 ||
      response.error.code === "timeout"
    ) {
      last = `${response.error.code}: ${response.error.message}`;
    } else {
      return response;
    }
    if (now() >= deadline) {
      return Result.err(
        problem(
          `The server did not confirm version ${version} within ${Math.round(timeout / 1000)} s (${last})`
        )
      );
    }
    await sleep(options.recordIntervalMs ?? 5000);
  }
};

/**
 * Sends a request again while old isolates drain, until `deadline`: on a timeout or a 5xx, which
 * a former Directory an old isolate still names answers with (503 `directoryNotLive`).
 */
const untilDeadline = async (
  options: DeployOptions,
  deadline: number,
  input: ApiRequest
): Promise<Result<unknown, CliProblem>> => {
  const now = options.now ?? Date.now;
  const sleep = options.sleep ?? delay;
  for (;;) {
    const response = await options.client.request(input);
    if (
      response.isOk() ||
      !(response.error.status >= 500 || response.error.code === "timeout") ||
      now() >= deadline
    ) {
      return response;
    }
    await sleep(options.recordIntervalMs ?? 5000);
  }
};

const doctorCommand = (environment: string) => [
  "bun",
  "run",
  "src/index.ts",
  "doctor",
  "--env",
  environment,
  "--profile",
  environment,
];

const runStep = async (
  options: CommonOptions,
  step: string,
  command: readonly string[],
  cwd: string
): Promise<{ result: CommandResult; failure?: DeployOutcome }> => {
  const result = await options.runner.run(command, { cwd });
  return result.exitCode === 0
    ? { result }
    : {
        failure: {
          live: false,
          message: `${step} exited with code ${result.exitCode}`,
          status: "failed",
          stderr: tail(result.stderr || result.stdout),
          step,
        },
        result,
      };
};

const runDoctor = async (options: CommonOptions) => {
  const doctor = await options.runner.run(doctorCommand(options.environment), {
    cwd: options.paths.cli,
    env: withoutAdminOverrides(options.childEnv),
  });
  return doctor.exitCode === 0 ? "healthy" : "unhealthy";
};

/**
 * Typecheck, tests, `wrangler deploy --config`, then (release live) verify the server environment, record the
 * version the new build reports, set `deployment.version`, and run doctor. Each step runs only after the
 * previous one succeeded.
 */
export const deploy = async (
  options: DeployOptions
): Promise<DeployOutcome> => {
  for (const [step, command] of [
    ["typecheck", ["bun", "run", "typecheck"]],
    ["tests", ["bun", "run", "test"]],
  ] as const) {
    const ran = await runStep(options, step, command, options.paths.root);
    if (ran.failure) {
      return ran.failure;
    }
  }
  const deployed = await runStep(
    options,
    "wrangler deploy",
    ["bun", "x", "wrangler", "deploy", "--config", options.paths.config],
    options.paths.worker
  );
  if (deployed.failure) {
    return deployed.failure;
  }
  let version = extractWorkerVersion(
    `${deployed.result.stdout}\n${deployed.result.stderr}`
  );
  if (version.isErr()) {
    const listed = await options.runner.run(
      [
        "bun",
        "x",
        "wrangler",
        "deployments",
        "list",
        "--json",
        "--config",
        options.paths.config,
      ],
      { cwd: options.paths.worker }
    );
    version =
      listed.exitCode === 0 ? latestDeployedVersion(listed.stdout) : version;
    if (version.isErr()) {
      return live("read version", version.error);
    }
  }
  // One window for the steps old isolates may answer: from here, RECORD_TIMEOUT_MS.
  const deadline =
    (options.now ?? Date.now)() +
    (options.recordTimeoutMs ?? RECORD_TIMEOUT_MS);
  const environment = verifyEnvironment(
    await untilDeadline(options, deadline, {
      method: "GET",
      path: "/admin/settings",
    }),
    options.environment
  );
  if (environment.isErr()) {
    return live("verify environment", environment.error, version.value);
  }
  const record = await recordWorkerVersion(options, version.value, deadline);
  if (record.isErr()) {
    return live("record version", record.error, version.value);
  }
  const setting = await untilDeadline(options, deadline, {
    body: { "deployment.version": version.value },
    method: "PATCH",
    path: "/admin/settings",
  });
  if (setting.isErr()) {
    return live("set deployment.version", setting.error, version.value);
  }
  return {
    doctor: await runDoctor(options),
    record: record.value,
    status: "deployed",
    version: version.value,
  };
};

/** Rollback through the schema gate; outcomes mirror deploy's (`live: true` once Wrangler switched versions). */
export const rollback = async (
  options: RollbackOptions
): Promise<DeployOutcome> => {
  const target = options.targetVersion.toLowerCase();
  const environment = verifyEnvironment(
    await options.client.request({ method: "GET", path: "/admin/settings" }),
    options.environment
  );
  if (environment.isErr()) {
    return refused("verify environment", environment.error);
  }
  const response = await options.client.request({
    method: "GET",
    path: "/admin/worker-versions",
  });
  if (response.isErr()) {
    return refused("read version history", response.error);
  }
  const history = parseWorkerVersionHistory(response.value);
  if (history.isErr()) {
    return refused("read version history", history.error);
  }
  const gate = checkRollbackGate(history.value, target);
  if (gate.isErr()) {
    return refused("rollback gate", gate.error);
  }

  const rolledBack = await runStep(
    options,
    "wrangler rollback",
    [
      "bun",
      "x",
      "wrangler",
      "rollback",
      target,
      "--config",
      options.paths.config,
      "--yes",
    ],
    options.paths.worker
  );
  if (rolledBack.failure) {
    return rolledBack.failure;
  }
  const version = extractWorkerVersion(
    `${rolledBack.result.stdout}\n${rolledBack.result.stderr}`
  );
  if (version.isErr() || version.value !== target) {
    return {
      live: true,
      message: version.isErr()
        ? version.error.message
        : `Wrangler reported ${version.value} after rollback, not ${target}`,
      status: "failed",
      step: "verify rollback",
    };
  }
  const setting = await options.client.request({
    body: { "deployment.version": target },
    method: "PATCH",
    path: "/admin/settings",
  });
  if (setting.isErr()) {
    return {
      live: true,
      message: setting.error.message,
      status: "failed",
      step: "set deployment.version",
      version: target,
    };
  }
  return {
    doctor: await runDoctor(options),
    status: "deployed",
    version: target,
  };
};

/** Exit codes of `bun run deploy`. */
export const DEPLOY_EXIT = {
  /** A step before the release went live failed; nothing changed. */
  failed: 1,
  /** The release is live, but recording or a settings update failed. */
  liveIncomplete: 9,
  ok: 0,
  /** The release is live and recorded; doctor reported problems. */
  unhealthy: 8,
  usage: 2,
} as const;

export const deployExitCode = (outcome: DeployOutcome): number => {
  if (outcome.status === "failed") {
    return outcome.live ? DEPLOY_EXIT.liveIncomplete : DEPLOY_EXIT.failed;
  }
  return outcome.doctor === "healthy" ? DEPLOY_EXIT.ok : DEPLOY_EXIT.unhealthy;
};
