import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, expect, test, vi } from "vitest";

import { runCli } from "../src/commands";

const env = {
  CUBBY_TOKEN: "app-password",
  CUBBY_URL: "http://localhost:8787",
};
const directories: string[] = [];
const temporary = async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "cubby-workflows-"));
  directories.push(directory);
  return directory;
};
afterEach(async () => {
  await Promise.all(
    directories.splice(0).map((directory) => rm(directory, { recursive: true }))
  );
});

test("bootstrap uses its own token, shapes fields, and prints one secret", async () => {
  const stdout = vi.fn();
  const fetcher = vi
    .fn<typeof fetch>()
    .mockResolvedValue(Response.json({ appPassword: "new-app-password" }));
  const code = await runCli(
    [
      "setup",
      "--canonical-host",
      "mail.example.com",
      "--access-audience",
      "aud",
      "--access-certs-url",
      "https://team.cloudflareaccess.com/cdn-cgi/access/certs",
      "--domain",
      "example.com",
      "--address",
      "operator@example.com",
      "--display-name",
      "Operator",
      "--cloudflare-account-id",
      "cf-account",
      "--worker-name",
      "cubby-production",
      "--send-events-queue-id",
      "queue-1",
      "--json",
    ],
    {
      env: { ...env, BOOTSTRAP_TOKEN: "bootstrap-only" },
      fetch: fetcher,
      stdout,
    }
  );
  expect(code).toBe(0);
  const call = fetcher.mock.calls.at(0);
  expect(String(call?.[0])).toBe("http://localhost:8787/admin/setup");
  expect(new Headers(call?.[1]?.headers).get("Authorization")).toBe(
    "Bearer bootstrap-only"
  );
  expect(JSON.parse(String(call?.[1]?.body))).toEqual({
    accessAudience: "aud",
    accessCertsUrl: "https://team.cloudflareaccess.com/cdn-cgi/access/certs",
    address: "operator@example.com",
    canonicalHost: "mail.example.com",
    cloudflareAccountId: "cf-account",
    displayName: "Operator",
    domain: "example.com",
    sendEventsQueueId: "queue-1",
    workerName: "cubby-production",
  });
  expect(stdout).toHaveBeenCalledTimes(1);
  expect(JSON.parse(stdout.mock.calls.at(0)?.[0]).appPassword).toBe(
    "new-app-password"
  );
});

test("import start takes the IMAP password from the environment, stdin or a prompt, never argv", async () => {
  const fetcher = vi
    .fn<typeof fetch>()
    .mockImplementation(() =>
      Promise.resolve(
        Response.json({ id: "i1", status: "queued" }, { status: 201 })
      )
    );
  const args = [
    "account",
    "import",
    "start",
    "a1",
    "--host",
    "imap.example.com",
    "--username",
    "ada",
    "--folder-map",
    '{"Spam": null}',
    "--json",
  ];
  const bodies = () =>
    fetcher.mock.calls.map((call) => JSON.parse(String(call[1]?.body)));
  const quiet = { fetch: fetcher, stderr: vi.fn(), stdout: vi.fn() };
  expect(
    await runCli(args, {
      ...quiet,
      env: { ...env, CUBBY_IMPORT_PASSWORD: "from-env" },
    })
  ).toBe(0);
  expect(
    await runCli([...args, "--password-stdin"], {
      ...quiet,
      env,
      readStdin: () => Promise.resolve("from-stdin"),
    })
  ).toBe(0);
  const prompts: string[] = [];
  expect(
    await runCli(args, {
      ...quiet,
      env,
      promptSecret: (prompt) => {
        prompts.push(prompt);
        return Promise.resolve("from-prompt");
      },
    })
  ).toBe(0);
  expect(prompts).toEqual(["IMAP password for ada at imap.example.com: "]);
  expect(String(fetcher.mock.calls.at(0)?.[0])).toBe(
    "http://localhost:8787/admin/accounts/a1/import/start"
  );
  expect(bodies()).toEqual(
    ["from-env", "from-stdin", "from-prompt"].map((password) => ({
      folderMap: { Spam: null },
      host: "imap.example.com",
      password,
      port: 993,
      username: "ada",
    }))
  );
  // No terminal and no other source: nothing is sent.
  const stderr = vi.fn();
  expect(
    await runCli(args, {
      env,
      fetch: fetcher,
      promptSecret: () => Promise.resolve(null),
      stderr,
      stdout: vi.fn(),
    })
  ).toBe(2);
  expect(JSON.parse(stderr.mock.calls.at(0)?.[0]).message).toContain(
    "CUBBY_IMPORT_PASSWORD"
  );
  // There is no password flag, and a port other than 993 is refused before anything is sent.
  for (const extra of [
    ["--password", "visible"],
    ["--port", "143"],
  ]) {
    // oxlint-disable-next-line no-await-in-loop -- one run after another
    expect(await runCli([...args, ...extra], { ...quiet, env })).toBe(2);
  }
  expect(fetcher).toHaveBeenCalledTimes(3);
});

test("dev seed posts fixtures once using the bootstrap token and refuses remote hosts", async () => {
  const directory = await temporary();
  const file = path.join(directory, "fixtures.json");
  const fixtures = {
    account: { name: "Support" },
    setup: {
      accessAudience: "local",
      accessCertsUrl: "https://team.cloudflareaccess.com/cdn-cgi/access/certs",
      address: "operator@example.test",
      canonicalHost: "localhost:8787",
      domain: "example.test",
    },
    users: [{ address: "ada@example.test" }, { address: "lin@example.test" }],
  };
  await writeFile(file, JSON.stringify(fixtures));
  const fetcher = vi
    .fn<typeof fetch>()
    .mockResolvedValue(Response.json({ appPassword: "seed-password" }));
  const stdout = vi.fn();
  expect(
    await runCli(["dev", "seed", file], {
      env: { ...env, BOOTSTRAP_TOKEN: "boot" },
      fetch: fetcher,
      stdout,
    })
  ).toBe(0);
  expect(fetcher).toHaveBeenCalledTimes(1);
  expect(String(fetcher.mock.calls.at(0)?.[0])).toBe(
    "http://localhost:8787/admin/dev/seed"
  );
  expect(JSON.parse(String(fetcher.mock.calls.at(0)?.[1]?.body))).toEqual(
    fixtures
  );
  expect(stdout).toHaveBeenCalledTimes(1);
  expect(
    await runCli(["dev", "seed", file], {
      env: {
        BOOTSTRAP_TOKEN: "boot",
        CUBBY_URL: "https://production.example.com",
      },
      fetch: fetcher,
      stderr: vi.fn(),
      stdout,
    })
  ).toBe(2);
  expect(fetcher).toHaveBeenCalledTimes(1);
});

interface HealthOptions {
  domains?: {
    id: string;
    name: string;
    status: string;
    warnings?: string[];
  }[];
  tokenOk?: boolean;
  suspended?: boolean;
  alert?: boolean;
  analytics?: "ok" | "notConfigured" | "failed" | "missing";
  metricsStatus?: number;
  infraMissing?: boolean;
  environment?: string;
  /** The server's `DIRECTORY_LOCATION_HINT`, as `deployment.directoryLocationHint` reports it. */
  directoryLocationHint?: string;
  defaultLocationHint?: string;
  accountHints?: (string | null)[];
  /** The server reports the outbound sandbox on. */
  sandbox?: boolean;
  throwOn?: string;
  htmlOn?: string;
  /** The Cloudflare account has not enabled Analytics Engine. */
  analyticsDisabled?: boolean;
  /** `GET /admin/placement`'s Accounts; none by default. */
  placed?: unknown[];
  /** Where Cloudflare reports the environment's bucket. */
  bucketLocation?: string;
}
const lifecycleRules = [
  {
    conditions: { prefix: "directory/backup/" },
    deleteObjectsTransition: {
      condition: { maxAge: 90 * 86_400, type: "Age" },
    },
    enabled: true,
    id: "cubby-directory-backup-retention",
  },
  {
    abortMultipartUploadsTransition: {
      condition: { maxAge: 86_400, type: "Age" },
    },
    conditions: { prefix: "" },
    enabled: true,
    id: "cubby-abort-multipart",
  },
];
/** The alerts view; a failed Analytics Engine query carries its message. */
const alertsBody = (options: HealthOptions) => ({
  alerts: [{ active: options.alert ?? false, condition: "backup" }],
  ...(options.analytics === "missing"
    ? {}
    : { analytics: options.analytics ?? "ok" }),
  message: "Analytics Engine answered 403: forbidden",
});
/** The Analytics Engine SQL API, refusing with 10089 when the account has not enabled it. */
const analyticsAnswer = (options: HealthOptions): Response =>
  options.analyticsDisabled
    ? Response.json(
        {
          errors: [
            { code: 10_089, message: "You need to enable Analytics Engine." },
          ],
          success: false,
        },
        { status: 400 }
      )
    : Response.json({ data: [{ "1": 1 }] });
const healthyAccounts = (options: HealthOptions) =>
  (options.accountHints ?? [null]).map((locationHint, index) => ({
    id: `a${index + 1}`,
    locationHint,
    settings: { sendingSuspended: options.suspended ?? false },
  }));

/** The admin views of Accounts doctor reads: the list and the placement report. */
const accountViews: Record<string, (options: HealthOptions) => unknown> = {
  "/admin/accounts": healthyAccounts,
  "/admin/placement": (options) => ({
    accounts: options.placed ?? [],
    entryColos: "read",
    observed: "read",
    windowDays: 7,
  }),
};

const healthyFetch = (options: HealthOptions) =>
  // oxlint-disable-next-line complexity -- compact fake router for every doctor dependency
  vi.fn<typeof fetch>().mockImplementation((input) => {
    const url = new URL(String(input));
    if (options.throwOn !== undefined && url.pathname === options.throwOn) {
      return Promise.reject(new TypeError("connection reset"));
    }
    if (options.htmlOn !== undefined && url.pathname === options.htmlOn) {
      return Promise.resolve(
        new Response("<html>502</html>", {
          headers: { "Content-Type": "text/html" },
          status: 502,
        })
      );
    }
    let value: unknown;
    const domains = options.domains ?? [
      { id: "d1", name: "example.test", status: "ready" },
    ];
    if (url.pathname === "/admin/settings") {
      value = {
        "deployment.directoryLocationHint": options.directoryLocationHint,
        "deployment.environment": options.environment ?? "staging",
        "placement.defaultLocationHint": options.defaultLocationHint,
        ...(options.sandbox
          ? { "deployment.outboundRecipientScope": "own-domains" }
          : {}),
      };
    } else if (url.pathname === "/admin/domains") {
      value = domains;
    } else if (url.pathname === "/admin/check-token") {
      value = { ok: options.tokenOk ?? true, sendingEnabled: true };
    } else if (url.pathname.endsWith("/check")) {
      value = domains.find((domain) => url.pathname.includes(domain.id));
    } else if (Object.hasOwn(accountViews, url.pathname)) {
      value = (accountViews[url.pathname] as (o: HealthOptions) => unknown)(
        options
      );
    } else if (url.pathname === "/admin/metrics") {
      return Promise.resolve(
        options.metricsStatus === undefined
          ? Response.json(alertsBody(options))
          : Response.json(
              {
                code: "notImplemented",
                message: "not available",
                status: options.metricsStatus,
              },
              { status: options.metricsStatus }
            )
      );
    } else if (url.pathname.endsWith("/lifecycle")) {
      value = { result: { rules: lifecycleRules }, success: true };
    } else if (url.pathname.endsWith("/queues")) {
      value = {
        result: (options.infraMissing
          ? []
          : [
              "delivery-retry",
              "delivery-dlq",
              "send-events",
              "send-events-dlq",
              "import",
            ]
        ).map((name) => ({
          // The consumers the Worker's Wrangler config makes.
          consumers: [
            name === "delivery-retry" || name === "send-events"
              ? {
                  dead_letter_queue: `cubby-staging-${name.replace(/-retry$/u, "")}-dlq`,
                }
              : {},
          ],
          queue_name: `cubby-staging-${name}`,
          settings: { message_retention_period: 1_209_600 },
        })),
        success: true,
      };
    } else if (url.pathname.endsWith("/sql")) {
      return Promise.resolve(analyticsAnswer(options));
    } else {
      // Every other Cloudflare read, the bucket's among them.
      value = { result: { location: options.bucketLocation }, success: true };
    }
    return Promise.resolve(Response.json(value));
  });

const doctorEnv = {
  ...env,
  CLOUDFLARE_ACCOUNT_ID: "cf-account",
  CLOUDFLARE_API_TOKEN: "cf-token",
  CUBBY_ACCESS_APPLICATION_ID: "app",
};

test.each([
  [{}, 0],
  [{ domains: [] }, 0],
  [{ domains: [{ id: "d1", name: "example.test", status: "routed" }] }, 0],
  [{ domains: [{ id: "d1", name: "example.test", status: "degraded" }] }, 1],
  [{ tokenOk: false }, 1],
  [{ suspended: true }, 1],
  [{ alert: true }, 1],
  [{ analytics: "notConfigured" }, 0],
  [{ analytics: "failed" }, 1],
  [{ analytics: "missing" }, 0],
  [{ metricsStatus: 501 }, 1],
  [{ metricsStatus: 500 }, 1],
  [{ infraMissing: true }, 1],
  [{ environment: "production" }, 1],
  [{ sandbox: true }, 0],
] satisfies [HealthOptions, number][])(
  "doctor reports health honestly for %j",
  async (options, expected) => {
    const stdout = vi.fn();
    const fetcher = healthyFetch(options);
    const code = await runCli(["doctor", "--env", "staging", "--json"], {
      env: doctorEnv,
      fetch: fetcher,
      stderr: vi.fn(),
      stdout,
    });
    expect(code).toBe(expected);
    const output = JSON.parse(stdout.mock.calls.at(0)?.[0]);
    expect(output.healthy).toBe(expected === 0);
    expect(output.alertConditions).toHaveLength(25);
    expect(output.alertConditions).toContainEqual(
      expect.stringMatching(/^performanceRegression: /u)
    );
    expect(
      fetcher.mock.calls.filter(([url]) =>
        String(url).endsWith("/admin/check-token")
      )
    ).toHaveLength(1);
    expect(
      fetcher.mock.calls.some(([url]) =>
        String(url).includes("/admin/domains/d1/check-token")
      )
    ).toBe(false);
  }
);

test.each([
  [{}, { byHint: {}, unhinted: 1 }, null],
  [
    {
      accountHints: ["weur", "apac-ne", "weur", null],
      defaultLocationHint: "apac-ne",
    },
    { byHint: { "apac-ne": 1, weur: 2 }, unhinted: 1 },
    "apac-ne",
  ],
] satisfies [HealthOptions, unknown, string | null][])(
  "doctor reports recorded hints and the placement report for %j",
  async (options, accountHints, defaultLocationHint) => {
    const stdout = vi.fn();
    const fetcher = healthyFetch(options);
    expect(
      await runCli(["doctor", "--env", "staging", "--json"], {
        env: doctorEnv,
        fetch: fetcher,
        stderr: vi.fn(),
        stdout,
      })
    ).toBe(0);
    const output = JSON.parse(stdout.mock.calls.at(0)?.[0]);
    expect(output.placement).toEqual({
      accountHints,
      accounts: [],
      defaultLocationHint,
      entryColos: "read",
      observed: "read",
    });
    expect(
      fetcher.mock.calls.filter(([url]) =>
        new URL(String(url)).pathname.startsWith("/admin/accounts")
      )
    ).toHaveLength(1);
  }
);

/** An Account in `GET /admin/placement`, running far from its entry colo when `drift`. */
const placed = (id: string, drift: boolean) => ({
  createdFrom: { at: 1, colo: "NRT", continent: "AS", via: "login" },
  drift,
  entry: { colo: "MRS", region: "weur", requests: 400, share: 0.9 },
  generation: 0,
  id,
  kind: "personal",
  locationHint: "apac",
  name: `${id}@example.test`,
  observed: { colo: drift ? "KIX" : "MRS", invocations: 400 },
  placedRegion: drift ? "apac-ne" : "weur",
  placedRegionFrom: "observed",
  ...(drift ? { suggestion: `cubby account move ${id} --region weur` } : {}),
});

test("doctor warns, without failing, when an Account runs far from where its requests enter", async () => {
  const stdout = vi.fn();
  const code = await runCli(["doctor", "--env", "staging", "--json"], {
    env: doctorEnv,
    fetch: healthyFetch({
      placed: [placed("far", true), placed("near", false)],
    }),
    stderr: vi.fn(),
    stdout,
  });
  expect(code).toBe(0);
  const output = JSON.parse(stdout.mock.calls.at(0)?.[0]);
  expect(output.healthy).toBe(true);
  expect(output.warnings).toEqual([
    "placement: Account far@example.test (far) runs at KIX in apac-ne, but 90% of its requests enter at MRS (weur); consider `cubby account move far --region weur`",
  ]);
  expect(output.placement.accounts).toHaveLength(2);
});

/** A move status in `phase`, with copy progress while copying. */
const moveAnswer = (phase: string): Response =>
  Response.json({
    account: { generation: phase === "grace" ? 1 : 0, id: "a1" },
    move: {
      error: null,
      phase,
      progress:
        phase === "copying" ? { rows: 10, tables: 37, tablesDone: 3 } : null,
    },
  });

test("account move starts a move and follows it to the commit", async () => {
  const stderr = vi.fn();
  const stdout = vi.fn();
  const phases = ["holding", "copying", "copying", "grace"];
  const requests: string[] = [];
  const fetcher = vi.fn<typeof fetch>().mockImplementation((input, init) => {
    requests.push(
      `${init?.method ?? "GET"} ${new URL(String(input)).pathname} ${String(init?.body ?? "")}`
    );
    return Promise.resolve(moveAnswer(phases.shift() ?? "grace"));
  });
  expect(
    await runCli(["account", "move", "a1", "--region", "weur", "--json"], {
      env,
      fetch: fetcher,
      sleep: () => Promise.resolve(),
      stderr,
      stdout,
    })
  ).toBe(0);
  expect(requests[0]).toBe('POST /admin/accounts/a1/move {"region":"weur"}');
  expect(
    requests
      .slice(1)
      .every((line) => line.startsWith("GET /admin/accounts/a1/move"))
  ).toBe(true);
  expect(stderr.mock.calls.map(([line]) => line)).toEqual([
    "holding",
    "copying: 3/37 tables, 10 rows",
  ]);
  expect(JSON.parse(stdout.mock.calls.at(0)?.[0])).toMatchObject({
    account: { generation: 1 },
    move: { phase: "grace" },
  });
});

test("account move on an Account not yet used records the hint without polling", async () => {
  const stdout = vi.fn();
  const answer = {
    account: { generation: 0, id: "a1", locationHint: "weur", placement: null },
    move: null,
    state: "unplaced",
  };
  const requests: string[] = [];
  const fetcher = vi.fn<typeof fetch>().mockImplementation((input, init) => {
    requests.push(
      `${init?.method ?? "GET"} ${new URL(String(input)).pathname}`
    );
    return Promise.resolve(Response.json(answer));
  });
  expect(
    await runCli(["account", "move", "a1", "--region", "weur", "--json"], {
      env,
      fetch: fetcher,
      sleep: () => Promise.resolve(),
      stderr: vi.fn(),
      stdout,
    })
  ).toBe(0);
  expect(requests).toEqual(["POST /admin/accounts/a1/move"]);
  expect(JSON.parse(stdout.mock.calls.at(0)?.[0])).toEqual(answer);
});

test("account move reports a failed copy and refuses an unknown region", async () => {
  const fetcher = vi.fn<typeof fetch>().mockImplementation(() =>
    Promise.resolve(
      Response.json(
        {
          account: { generation: 0, id: "a1" },
          move: {
            error: "countMismatch:emails",
            phase: "failed",
            progress: null,
          },
        },
        { status: 202 }
      )
    )
  );
  const stderr = vi.fn();
  expect(
    await runCli(["account", "move", "a1", "--region", "weur"], {
      env,
      fetch: fetcher,
      sleep: () => Promise.resolve(),
      stderr,
      stdout: vi.fn(),
    })
  ).not.toBe(0);
  expect(String(stderr.mock.calls.at(-1)?.[0])).toContain(
    "countMismatch:emails"
  );
  expect(
    await runCli(["account", "move", "a1", "--region", "mars"], {
      env,
      fetch: fetcher,
      stderr: vi.fn(),
      stdout: vi.fn(),
    })
  ).not.toBe(0);
});

/** A restore status in `phase`, with the build's progress and, at the end, its report. */
const restoreAnswer = (phase: string, kind = "restore"): Response =>
  Response.json({
    account: { generation: phase === "grace" ? 1 : 0, id: "a1" },
    restore: {
      error: null,
      kind,
      options:
        kind === "pitr" ? { pitr: { undoBookmark: "bookmark-before" } } : {},
      phase,
      progress:
        phase === "copying" || phase === "grace"
          ? {
              report:
                phase === "grace"
                  ? { newer: 2, newerInbound: 1, recovered: 1, unreferenced: 3 }
                  : undefined,
              rows: 40,
              stage: phase === "grace" ? "scan" : "replay",
              tables: 37,
              tablesDone: 0,
            }
          : null,
    },
  });

test("account restore follows a restore to its grace and says how to undo it", async () => {
  const stderr = vi.fn();
  const phases = ["holding", "copying", "grace"];
  const requests: string[] = [];
  const fetcher = vi.fn<typeof fetch>().mockImplementation((input, init) => {
    requests.push(
      `${init?.method ?? "GET"} ${new URL(String(input)).pathname} ${String(init?.body ?? "")}`
    );
    return Promise.resolve(restoreAnswer(phases.shift() ?? "grace"));
  });
  expect(
    await runCli(
      [
        "account",
        "restore",
        "a1",
        "--from",
        "2026-10-15",
        "--recover-newer",
        "--json",
      ],
      {
        env,
        fetch: fetcher,
        sleep: () => Promise.resolve(),
        stderr,
        stdout: vi.fn(),
      }
    )
  ).toBe(0);
  expect(requests[0]).toBe(
    'POST /admin/accounts/a1/restore {"from":"2026-10-15","recoverNewer":true}'
  );
  expect(stderr.mock.calls.map(([line]) => line)).toEqual([
    "holding",
    "copying: replay, 40 rows",
    "restored: scan, 40 rows; R2 messages unreferenced 3, newer 2 (inbound 1), recovered 1; within 24 hours, undo with: cubby account restore a1 --undo",
  ]);
});

test("account restore --at prints the bookmark that undoes the recovery", async () => {
  const stderr = vi.fn();
  const phases = ["marking", "restoring", "restored"];
  const fetcher = vi
    .fn<typeof fetch>()
    .mockImplementation(() =>
      Promise.resolve(restoreAnswer(phases.shift() ?? "restored", "pitr"))
    );
  expect(
    await runCli(
      ["account", "restore", "a1", "--at", "2026-10-15T08:00:00Z", "--json"],
      {
        env,
        fetch: fetcher,
        sleep: () => Promise.resolve(),
        stderr,
        stdout: vi.fn(),
      }
    )
  ).toBe(0);
  expect(stderr.mock.calls.at(-1)?.[0]).toBe(
    "restored; undo with: cubby account restore a1 --bookmark bookmark-before"
  );
});

test("doctor fails a production server that runs the outbound sandbox", async () => {
  const stdout = vi.fn();
  const problems = async (sandbox: boolean) => {
    stdout.mockClear();
    await runCli(["doctor", "--json"], {
      env: doctorEnv,
      fetch: healthyFetch({ environment: "production", sandbox }),
      stderr: vi.fn(),
      stdout,
    });
    return JSON.parse(stdout.mock.calls.at(0)?.[0]).problems as string[];
  };
  expect(await problems(true)).toContainEqual(
    expect.stringMatching(/^the outbound sandbox is on in production/u)
  );
  expect(await problems(false)).not.toContainEqual(
    expect.stringMatching(/outbound sandbox/u)
  );
});

test("doctor warns when production has no valid DIRECTORY_LOCATION_HINT, without failing", async () => {
  const stdout = vi.fn();
  const report = async (
    environment: string,
    directoryLocationHint?: string
  ) => {
    stdout.mockClear();
    await runCli(["doctor", "--json"], {
      env: doctorEnv,
      fetch: healthyFetch({
        environment,
        ...(directoryLocationHint === undefined
          ? {}
          : { directoryLocationHint }),
      }),
      stderr: vi.fn(),
      stdout,
    });
    const output = JSON.parse(stdout.mock.calls.at(0)?.[0]) as {
      problems: string[];
      warnings: string[];
    };
    return {
      problem: output.problems.some((text) =>
        text.includes("DIRECTORY_LOCATION_HINT")
      ),
      warning: output.warnings.some((text) =>
        text.startsWith("production has no valid DIRECTORY_LOCATION_HINT")
      ),
    };
  };
  expect(await report("production")).toEqual({
    problem: false,
    warning: true,
  });
  expect(await report("production", "moon-1")).toEqual({
    problem: false,
    warning: true,
  });
  expect(await report("production", "weur")).toEqual({
    problem: false,
    warning: false,
  });
  expect(await report("staging")).toEqual({ problem: false, warning: false });
});

test.each([
  ["weur", "APAC", true],
  ["weur", "WEUR", false],
  ["apac-ne", "APAC", false],
  ["me", "EEUR", false],
  [undefined, "APAC", false],
] satisfies [string | undefined, string, boolean][])(
  "doctor with DIRECTORY_LOCATION_HINT %s and the bucket in %s warns: %s",
  async (directoryLocationHint, bucketLocation, warned) => {
    const stdout = vi.fn();
    const code = await runCli(["doctor", "--env", "staging", "--json"], {
      env: doctorEnv,
      fetch: healthyFetch({
        bucketLocation,
        ...(directoryLocationHint === undefined
          ? {}
          : { directoryLocationHint }),
      }),
      stderr: vi.fn(),
      stdout,
    });
    expect(code).toBe(0);
    const { warnings } = JSON.parse(stdout.mock.calls.at(0)?.[0]) as {
      warnings: string[];
    };
    expect(warnings.filter((text) => text.startsWith("bucket "))).toEqual(
      warned
        ? [
            "bucket cubby-staging is in APAC, not WEUR with the Directory (DIRECTORY_LOCATION_HINT weur): every R2 read and write crosses regions, and a bucket's location is fixed at creation",
          ]
        : []
    );
  }
);

/** Runs `setup infra` with the given flags; returns the exit code, the first stderr line and the request count. */
const setupInfra = async (args: string[]) => {
  const stderr = vi.fn();
  const fetcher = healthyFetch({});
  const code = await runCli(["setup", "infra", ...args], {
    env: {
      CLOUDFLARE_ACCOUNT_ID: "account",
      CLOUDFLARE_API_TOKEN: "cf-token",
      CUBBY_ACCESS_APPLICATION_ID: "app",
    },
    fetch: fetcher,
    stderr,
    stdout: vi.fn(),
  });
  return {
    code,
    message: String(stderr.mock.calls.at(0)?.[0] ?? ""),
    requests: fetcher.mock.calls.length,
  };
};

test("setup infra needs --location for production and refuses a region R2 lacks", async () => {
  const production = await setupInfra(["--env", "production"]);
  expect(production.code).not.toBe(0);
  expect(production.message).toContain("requires --location");
  expect(production.requests).toBe(0);
  const sam = await setupInfra(["--env", "staging", "--location", "sam"]);
  expect(sam.code).not.toBe(0);
  expect(sam.message).toContain(
    "R2 has no location in sam; pass the nearest of apac, eeur, enam, oc, weur, wnam"
  );
  expect(sam.requests).toBe(0);
});

test("doctor warns about routed Domains and unavailable metrics without failing", async () => {
  const stdout = vi.fn();
  await runCli(["doctor", "--env", "staging", "--json"], {
    env: doctorEnv,
    fetch: healthyFetch({
      analytics: "notConfigured",
      domains: [{ id: "d1", name: "example.test", status: "routed" }],
    }),
    stderr: vi.fn(),
    stdout,
  });
  const output = JSON.parse(stdout.mock.calls.at(0)?.[0]);
  expect(output.warnings).toEqual([
    "domain example.test is routed: receiving works, sending setup is incomplete",
    "metrics unavailable: Analytics Engine is not configured, so its alert conditions were not evaluated",
  ]);
  expect(output.problems).toEqual([]);
});

test("doctor reports a Domain check's warnings without failing", async () => {
  const stdout = vi.fn();
  const code = await runCli(["doctor", "--env", "staging", "--json"], {
    env: doctorEnv,
    fetch: healthyFetch({
      domains: [
        {
          id: "d1",
          name: "example.test",
          status: "ready",
          warnings: ["The placeholder record for example.test is missing"],
        },
      ],
    }),
    stderr: vi.fn(),
    stdout,
  });
  expect(code).toBe(0);
  const output = JSON.parse(stdout.mock.calls.at(0)?.[0]);
  expect(output.warnings).toEqual([
    "domain example.test: The placeholder record for example.test is missing",
  ]);
  expect(output.problems).toEqual([]);
});

test("doctor names the dashboard page when Analytics Engine is not enabled", async () => {
  const stdout = vi.fn();
  const code = await runCli(["doctor", "--env", "staging", "--json"], {
    env: doctorEnv,
    fetch: healthyFetch({ analyticsDisabled: true }),
    stderr: vi.fn(),
    stdout,
  });
  expect(code).toBe(1);
  const output = JSON.parse(stdout.mock.calls.at(0)?.[0]);
  expect(output.problems).toEqual([
    expect.stringContaining(
      "Analytics Engine is not enabled on this Cloudflare account, so a deploy with the METRICS binding fails with code 10089; enable it at https://dash.cloudflare.com/cf-account/workers/analytics-engine"
    ),
  ]);
});

test.each([
  ["throwOn", "/admin/accounts"],
  ["htmlOn", "/admin/domains"],
  ["htmlOn", "/client/v4/accounts/cf-account/queues"],
] as const)(
  "doctor keeps collecting results when %s %s",
  async (fault, pathname) => {
    const stdout = vi.fn();
    const code = await runCli(["doctor", "--env", "staging", "--json"], {
      env: doctorEnv,
      fetch: healthyFetch({ [fault]: pathname }),
      stderr: vi.fn(),
      stdout,
    });
    expect(code).toBe(1);
    const output = JSON.parse(stdout.mock.calls.at(0)?.[0]);
    expect(output.problems.length).toBeGreaterThan(0);
    expect(output.infrastructure.resources.length).toBeGreaterThan(5);
    expect(output.tokenCheck).toEqual({ ok: true, sendingEnabled: true });
  }
);

test("doctor takes its environment from the selected profile, not CUBBY_ENV", async () => {
  const directory = await temporary();
  const profilesPath = path.join(directory, "profiles.json");
  await writeFile(
    profilesPath,
    JSON.stringify({
      profiles: {
        staging: { token: "t", url: "https://staging.example.com" },
      },
    })
  );
  const stdout = vi.fn();
  const fetcher = healthyFetch({});
  await runCli(["doctor", "--profile", "staging", "--json"], {
    env: {
      CLOUDFLARE_ACCOUNT_ID: "cf-account",
      CLOUDFLARE_API_TOKEN: "cf-token",
      CUBBY_ACCESS_APPLICATION_ID: "app",
      CUBBY_ENV: "production",
    },
    fetch: fetcher,
    profilesPath,
    stderr: vi.fn(),
    stdout,
  });
  expect(JSON.parse(stdout.mock.calls.at(0)?.[0]).environment).toBe("staging");
  expect(
    fetcher.mock.calls.some(([url]) =>
      String(url).endsWith("/r2/buckets/cubby-staging")
    )
  ).toBe(true);
});

test("setup infra does not require bootstrap flags or an admin profile", async () => {
  const stdout = vi.fn();
  const code = await runCli(["setup", "infra", "--env", "staging", "--json"], {
    env: {
      CLOUDFLARE_ACCOUNT_ID: "account",
      CLOUDFLARE_API_TOKEN: "cf-token",
      CUBBY_ACCESS_APPLICATION_ID: "app",
    },
    fetch: healthyFetch({}),
    stderr: vi.fn(),
    stdout,
  });
  expect(code).toBe(0);
  expect(JSON.parse(stdout.mock.calls.at(0)?.[0]).environment).toBe("staging");
});

test("help names the full command and does not exit or send a request", async () => {
  const stdout = vi.fn();
  const fetcher = vi.fn<typeof fetch>();
  expect(
    await runCli(["account", "import", "start", "--help"], {
      env: {},
      fetch: fetcher,
      stdout,
    })
  ).toBe(0);
  expect(stdout.mock.calls.at(0)?.[0]).toContain("cubby account import start");
  expect(stdout.mock.calls.at(0)?.[0]).not.toContain("undefined");
  expect(fetcher).not.toHaveBeenCalled();
});
