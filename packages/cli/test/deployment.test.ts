import { Result } from "@cubby/result";
import { describe, expect, it, vi } from "vitest";

import type { AdminClient } from "../src/client";
import {
  checkRollbackGate,
  deploy,
  deployExitCode,
  extractWorkerVersion,
  latestDeployedVersion,
  parseWorkerVersionHistory,
  rollback,
} from "../src/deployment";
import type {
  CommandRunner,
  SchemaVersions,
  WorkerVersionHistory,
} from "../src/deployment";

const schemas = (version: number): SchemaVersions => ({
  Account: version,
  Directory: version,
  PushHub: version,
});

const history = (versions: [string, number][]): WorkerVersionHistory => ({
  currentVersion: versions[0]?.[0] ?? "missing",
  versions: versions.map(([version, schema]) => ({
    schemaVersions: schemas(schema),
    version,
  })),
});

const paths = {
  cli: "/repo/packages/cli",
  config: "/repo/packages/worker/environments/staging.wrangler.jsonc",
  root: "/repo",
  worker: "/repo/packages/worker",
};

describe("rollback gate", () => {
  it("allows a rollback when every intermediate schema is unchanged", () => {
    expect(
      checkRollbackGate(
        history([
          ["v3", 1],
          ["v2", 1],
          ["v1", 1],
        ]),
        "v1"
      ).isOk()
    ).toBe(true);
  });

  it("rejects a schema change that was reverted before the target", () => {
    const result = checkRollbackGate(
      history([
        ["v3", 1],
        ["v2", 2],
        ["v1", 1],
      ]),
      "v1"
    );
    expect(result.isErr()).toBe(true);
  });

  it("fails closed when either endpoint is absent", () => {
    expect(
      checkRollbackGate(
        history([
          ["v2", 1],
          ["v1", 1],
        ]),
        "unknown"
      ).isErr()
    ).toBe(true);
    expect(
      checkRollbackGate(
        { ...history([["v2", 1]]), currentVersion: "unknown" },
        "v2"
      ).isErr()
    ).toBe(true);
  });
});

describe("deployment parsing", () => {
  it("reads the newest fully deployed version from wrangler deployments list", () => {
    const result = latestDeployedVersion(
      JSON.stringify([
        {
          created_on: "2026-10-01T00:00:00Z",
          versions: [{ percentage: 100, version_id: "OLD" }],
        },
        {
          created_on: "2026-10-02T00:00:00Z",
          versions: [{ percentage: 100, version_id: "NEW" }],
        },
      ])
    );
    expect(result.isOk() && result.value).toBe("new");
    expect(latestDeployedVersion("not json").isErr()).toBe(true);
  });

  it("matches version ids case-insensitively in the rollback gate", () => {
    const parsed = parseWorkerVersionHistory({
      currentVersion: "ABC",
      versions: [
        { schemaVersions: schemas(1), version: "ABC" },
        { schemaVersions: schemas(1), version: "Def" },
      ],
    });
    expect(parsed.isOk()).toBe(true);
    expect(checkRollbackGate(parsed.unwrap(), "DEF").isOk()).toBe(true);
  });

  it("extracts Wrangler's labeled current version through ANSI output", () => {
    const id = "01234567-89ab-cdef-0123-456789abcdef";
    const result = extractWorkerVersion(
      `\u001B[32mCurrent Version ID:\u001B[0m ${id}\n`
    );
    expect(result.isOk() && result.value).toBe(id);
    expect(extractWorkerVersion("Uploaded worker").isErr()).toBe(true);
  });

  it("rejects empty and duplicate worker version history entries", () => {
    expect(
      parseWorkerVersionHistory({ currentVersion: "v1", versions: [] }).isErr()
    ).toBe(true);
    expect(
      parseWorkerVersionHistory({
        currentVersion: "v1",
        versions: [
          { schemaVersions: schemas(1), version: "" },
          { schemaVersions: schemas(1), version: "v1" },
        ],
      }).isErr()
    ).toBe(true);
    expect(
      parseWorkerVersionHistory({
        currentVersion: "v1",
        versions: [
          { schemaVersions: schemas(1), version: "v1" },
          { schemaVersions: schemas(1), version: "V1" },
        ],
      }).isErr()
    ).toBe(true);
  });
});

const id = "01234567-89ab-cdef-0123-456789abcdef";
const ok = (stdout = "", stderr = "") => ({ exitCode: 0, stderr, stdout });
const record = (version: string) => ({
  recordedAt: 1,
  schemaVersions: schemas(3),
  version,
});

/** A fake admin API: settings report `environment`; worker-versions answers with `answers` in turn. */
const fakeClient = (
  answers: unknown[] = [record(id)],
  environment = "staging"
) => {
  const calls: { method: string; path: string; body?: unknown }[] = [];
  let index = 0;
  const request = vi.fn(
    (input: { method: string; path: string; body?: unknown }) => {
      calls.push(input);
      if (input.method === "GET" && input.path === "/admin/settings") {
        return Promise.resolve(
          Result.ok({ "deployment.environment": environment })
        );
      }
      if (input.path === "/admin/worker-versions" && input.method === "POST") {
        const answer = answers[Math.min(index, answers.length - 1)];
        index += 1;
        return Promise.resolve(
          answer instanceof Error
            ? Result.err({ code: "notFound", message: "no route", status: 404 })
            : Result.ok(answer)
        );
      }
      return Promise.resolve(Result.ok(null));
    }
  );
  return { calls, client: { request } as unknown as AdminClient };
};

describe("orchestration", () => {
  it("deploys, verifies the environment, records, sets deployment.version, then runs doctor without overrides", async () => {
    const commands: {
      command: readonly string[];
      cwd: string;
      env?: Record<string, string | undefined>;
    }[] = [];
    const runner: CommandRunner = {
      run: vi.fn((command, options) => {
        commands.push({ command, ...options });
        return Promise.resolve(
          command.includes("deploy")
            ? ok("", `Current Version ID: ${id}\n`)
            : ok()
        );
      }),
    };
    const { calls, client } = fakeClient();
    const outcome = await deploy({
      childEnv: { CUBBY_TOKEN: "x", CUBBY_URL: "https://x", PATH: "/bin" },
      client,
      environment: "staging",
      paths,
      runner,
    });

    expect(outcome).toEqual({
      doctor: "healthy",
      record: record(id),
      status: "deployed",
      version: id,
    });
    expect(deployExitCode(outcome)).toBe(0);
    expect(commands.map(({ command, cwd }) => ({ command, cwd }))).toEqual([
      { command: ["bun", "run", "typecheck"], cwd: "/repo" },
      { command: ["bun", "run", "test"], cwd: "/repo" },
      {
        command: [
          "bun",
          "x",
          "wrangler",
          "deploy",
          "--config",
          "/repo/packages/worker/environments/staging.wrangler.jsonc",
        ],
        cwd: "/repo/packages/worker",
      },
      {
        command: [
          "bun",
          "run",
          "src/index.ts",
          "doctor",
          "--env",
          "staging",
          "--profile",
          "staging",
        ],
        cwd: "/repo/packages/cli",
      },
    ]);
    expect(commands[3]?.env).toEqual({ PATH: "/bin" });
    expect(calls).toEqual([
      { method: "GET", path: "/admin/settings" },
      { body: { version: id }, method: "POST", path: "/admin/worker-versions" },
      {
        body: { "deployment.version": id },
        method: "PATCH",
        path: "/admin/settings",
      },
    ]);
  });

  it("stops at a failed typecheck and runs nothing after it", async () => {
    const runner: CommandRunner = {
      run: vi.fn(() =>
        Promise.resolve({ exitCode: 2, stderr: "TS2322 broken", stdout: "" })
      ),
    };
    const { client } = fakeClient();
    const outcome = await deploy({
      client,
      environment: "staging",
      paths,
      runner,
    });
    expect(outcome).toMatchObject({
      live: false,
      status: "failed",
      stderr: "TS2322 broken",
      step: "typecheck",
    });
    expect(deployExitCode(outcome)).toBe(1);
    expect(runner.run).toHaveBeenCalledTimes(1);
    expect(client.request).not.toHaveBeenCalled();
  });

  it("retries recording while old isolates answer, then fails clearly after the deadline", async () => {
    let clock = 0;
    const runner: CommandRunner = {
      run: vi.fn((command) =>
        Promise.resolve(
          command.includes("deploy") ? ok(`Current Version ID: ${id}`) : ok()
        )
      ),
    };
    const drained = fakeClient([new Error("404"), record("old"), record(id)]);
    const sleep = vi.fn((ms: number) => {
      clock += ms;
      return Promise.resolve();
    });
    const outcome = await deploy({
      client: drained.client,
      environment: "staging",
      now: () => clock,
      paths,
      runner,
      sleep,
    });
    expect(outcome.status).toBe("deployed");
    expect(sleep).toHaveBeenCalledTimes(2);

    clock = 0;
    const stale = fakeClient([record("old")]);
    const failed = await deploy({
      client: stale.client,
      environment: "staging",
      now: () => clock,
      paths,
      runner,
      sleep,
    });
    expect(failed).toMatchObject({
      live: true,
      status: "failed",
      step: "record version",
      version: id,
    });
    expect(deployExitCode(failed)).toBe(9);
    expect(stale.calls.some((call) => call.method === "PATCH")).toBe(false);
  });

  it("retries the settings read and deployment.version while a former Directory answers 503", async () => {
    const runner: CommandRunner = {
      run: vi.fn((command) =>
        Promise.resolve(
          command.includes("deploy") ? ok(`Current Version ID: ${id}`) : ok()
        )
      ),
    };
    const { calls, client } = fakeClient();
    const refusal = Result.err({
      code: "httpError",
      message: "HTTP 503",
      status: 503,
    });
    const answer = client.request as unknown as ReturnType<typeof vi.fn>;
    const settled = answer.getMockImplementation() as (
      input: unknown
    ) => Promise<unknown>;
    // Each settings call is refused once, as an old isolate naming the former Directory would.
    const refusedOnce = new Set<string>();
    answer.mockImplementation((input: { method: string; path: string }) => {
      const key = `${input.method} ${input.path}`;
      if (input.path === "/admin/settings" && !refusedOnce.has(key)) {
        refusedOnce.add(key);
        calls.push(input);
        return Promise.resolve(refusal);
      }
      return settled(input);
    });
    const sleep = vi.fn(() => Promise.resolve());
    const outcome = await deploy({
      client,
      environment: "staging",
      paths,
      runner,
      sleep,
    });
    expect(outcome.status).toBe("deployed");
    expect(calls.map((call) => `${call.method} ${call.path}`)).toEqual([
      "GET /admin/settings",
      "GET /admin/settings",
      "POST /admin/worker-versions",
      "PATCH /admin/settings",
      "PATCH /admin/settings",
    ]);
    expect(sleep).toHaveBeenCalledTimes(2);
  });

  it("refuses to record into a server of another environment", async () => {
    const runner: CommandRunner = {
      run: vi.fn((command) =>
        Promise.resolve(
          command.includes("deploy") ? ok(`Current Version ID: ${id}`) : ok()
        )
      ),
    };
    const { calls, client } = fakeClient([record(id)], "production");
    const outcome = await deploy({
      client,
      environment: "staging",
      paths,
      runner,
    });
    expect(outcome).toMatchObject({
      live: true,
      status: "failed",
      step: "verify environment",
    });
    expect(calls).toHaveLength(1);
  });

  it("reports an unhealthy doctor distinctly from a failed deploy", async () => {
    const runner: CommandRunner = {
      run: vi.fn((command) =>
        Promise.resolve(
          command.includes("doctor")
            ? { exitCode: 1, stderr: "", stdout: "" }
            : ok(`Current Version ID: ${id}`)
        )
      ),
    };
    const outcome = await deploy({
      client: fakeClient().client,
      environment: "staging",
      paths,
      runner,
    });
    expect(outcome).toMatchObject({ doctor: "unhealthy", status: "deployed" });
    expect(deployExitCode(outcome)).toBe(8);
  });

  it("does not invoke Wrangler rollback when an intermediate schema changed", async () => {
    const runner: CommandRunner = {
      run: vi.fn(() => Promise.resolve(ok())),
    };
    const client = {
      request: vi.fn((input: { path: string; method: string }) =>
        Promise.resolve(
          Result.ok(
            input.path === "/admin/settings"
              ? { "deployment.environment": "production" }
              : history([
                  ["v3", 1],
                  ["v2", 2],
                  ["v1", 1],
                ])
          )
        )
      ),
    } as unknown as AdminClient;
    const outcome = await rollback({
      client,
      environment: "production",
      paths,
      runner,
      targetVersion: "v1",
    });
    expect(outcome).toMatchObject({ status: "failed", step: "rollback gate" });
    expect(runner.run).not.toHaveBeenCalled();
  });

  it("runs a non-interactive Wrangler rollback after the gate passes", async () => {
    const currentVersion = "01234567-89ab-cdef-0123-456789abcdef";
    const targetVersion = "FEDCBA98-7654-3210-FEDC-BA9876543210";
    const target = targetVersion.toLowerCase();
    const runner: CommandRunner = {
      run: vi.fn((command) =>
        Promise.resolve(
          command.includes("rollback")
            ? ok(`Current Version ID: ${target}\n`)
            : ok()
        )
      ),
    };
    const client = {
      request: vi.fn((input: { path: string; method: string }) =>
        Promise.resolve(
          Result.ok(
            input.path === "/admin/settings" && input.method === "GET"
              ? { "deployment.environment": "production" }
              : history([
                  [currentVersion, 1],
                  [target, 1],
                ])
          )
        )
      ),
    } as unknown as AdminClient;
    const outcome = await rollback({
      client,
      environment: "production",
      paths,
      runner,
      targetVersion,
    });

    expect(outcome).toMatchObject({ status: "deployed", version: target });
    expect(runner.run).toHaveBeenNthCalledWith(
      1,
      [
        "bun",
        "x",
        "wrangler",
        "rollback",
        target,
        "--config",
        "/repo/packages/worker/environments/staging.wrangler.jsonc",
        "--yes",
      ],
      { cwd: "/repo/packages/worker" }
    );
    expect(client.request).toHaveBeenNthCalledWith(3, {
      body: { "deployment.version": target },
      method: "PATCH",
      path: "/admin/settings",
    });
    expect(runner.run).toHaveBeenNthCalledWith(
      2,
      [
        "bun",
        "run",
        "src/index.ts",
        "doctor",
        "--env",
        "production",
        "--profile",
        "production",
      ],
      expect.objectContaining({ cwd: "/repo/packages/cli" })
    );
  });
});
