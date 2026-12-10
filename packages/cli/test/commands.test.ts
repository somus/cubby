/* oxlint-disable typescript/no-non-null-assertion -- each mock call is required by the command contract under test */
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, describe, expect, test, vi } from "vitest";

import { runCli } from "../src/commands";

const env = {
  CUBBY_TOKEN: "test-token",
  CUBBY_URL: "http://localhost:8787",
};
const execute = async (
  args: string[],
  response: unknown = null,
  status = 200
) => {
  const stdout = vi.fn();
  const stderr = vi.fn();
  const fetcher = vi
    .fn<typeof fetch>()
    .mockImplementation(() =>
      Promise.resolve(Response.json(response, { status }))
    );
  const code = await runCli(args, {
    env,
    fetch: fetcher,
    stderr,
    stdout,
  });
  return { code, fetcher, stderr, stdout };
};

test.each([
  ["user list", "GET", "/admin/users", undefined],
  ["user get u1", "GET", "/admin/users/u1", undefined],
  [
    "user create ada@example.com --kind agent --is-operator",
    "POST",
    "/admin/users",
    { address: "ada@example.com", isOperator: true, kind: "agent" },
  ],
  ["user delete u1", "DELETE", "/admin/users/u1", undefined],
  [
    "account create support --location apac",
    "POST",
    "/admin/accounts",
    { locationHint: "apac", name: "support" },
  ],
  ["account undelete a1", "POST", "/admin/accounts/a1/undelete", {}],
  ["account hold a1", "POST", "/admin/accounts/a1/hold", {}],
  ["account unhold a1", "POST", "/admin/accounts/a1/unhold", {}],
  [
    "account trace on a1",
    "POST",
    "/admin/accounts/a1/trace",
    { enabled: true },
  ],
  [
    "account trace off a1",
    "POST",
    "/admin/accounts/a1/trace",
    { enabled: false },
  ],
  ["account suspend a1", "POST", "/admin/accounts/a1/suspend", {}],
  [
    "account unsuspend a1 --revoke-app-passwords",
    "POST",
    "/admin/accounts/a1/unsuspend",
    { revokeAppPasswords: true },
  ],
  ["account import status a1", "POST", "/admin/accounts/a1/import/status", {}],
  [
    "account import cancel a1 --import-id i1",
    "POST",
    "/admin/accounts/a1/import/cancel",
    { importId: "i1" },
  ],
  [
    "account restore a1 --from 2026-10-01 --recover-newer --detach",
    "POST",
    "/admin/accounts/a1/restore",
    { from: "2026-10-01", recoverNewer: true },
  ],
  [
    "account restore a1 --at 2026-10-01T10:00:00Z --detach",
    "POST",
    "/admin/accounts/a1/restore",
    { at: "2026-10-01T10:00:00Z" },
  ],
  [
    "account restore a1 --cancel",
    "DELETE",
    "/admin/accounts/a1/restore",
    undefined,
  ],
  ["account backup a1", "POST", "/admin/accounts/a1/backup", {}],
  ["account backups a1", "GET", "/admin/accounts/a1/backups", undefined],
  [
    "directory restore --from 2026-10-01 --into rehearsal",
    "POST",
    "/admin/directory/restore",
    { from: "2026-10-01", into: "rehearsal" },
  ],
  [
    "directory restore --into rehearsal --cancel",
    "DELETE",
    "/admin/directory/restore",
    { into: "rehearsal" },
  ],
  [
    "directory restore --from directory/snapshot/2026-10-20T13-05-09-123Z.jsonl.gz --into rehearsal",
    "POST",
    "/admin/directory/restore",
    {
      from: "directory/snapshot/2026-10-20T13-05-09-123Z.jsonl.gz",
      into: "rehearsal",
    },
  ],
  ["directory status", "GET", "/admin/directory", undefined],
  [
    "directory switch --into weur-b --activate",
    "POST",
    "/admin/directory/activate",
    { into: "weur-b" },
  ],
  [
    "directory switch --into weur-b --rollback",
    "DELETE",
    "/admin/directory/freeze",
    { into: "weur-b" },
  ],
  [
    "domain add example.com",
    "POST",
    "/admin/domains",
    { apply: false, name: "example.com" },
  ],
  [
    "domain add example.com --apply",
    "POST",
    "/admin/domains",
    { apply: true, name: "example.com" },
  ],
  [
    "address move ada@example.com --account-id a1",
    "POST",
    "/admin/addresses/ada%40example.com/move",
    { accountId: "a1" },
  ],
  [
    "grant create --user-id u1 --account-id a1 --role member",
    "POST",
    "/admin/grants",
    { accountId: "a1", role: "member", userId: "u1" },
  ],
  [
    "grant delete g1 --user-id u1 --account-id a1",
    "DELETE",
    "/admin/grants/g1",
    { accountId: "a1", userId: "u1" },
  ],
  ["app-password delete p1", "DELETE", "/admin/app-passwords/p1", undefined],
  [
    "app-password create laptop --user-id u1",
    "POST",
    "/admin/app-passwords",
    { label: "laptop", userId: "u1" },
  ],
  [
    "app-password create mcp --user-id u1 --read-only --account a1 --account a2",
    "POST",
    "/admin/app-passwords",
    { accountIds: ["a1", "a2"], label: "mcp", readOnly: true, userId: "u1" },
  ],
  [
    "app-password create agent --user-id u1 --allow read,mail:organise",
    "POST",
    "/admin/app-passwords",
    { allow: ["read", "mail:organise"], label: "agent", userId: "u1" },
  ],
  [
    "app-password create relay --user-id u1 --allow mail:send --account a2",
    "POST",
    "/admin/app-passwords",
    { accountIds: ["a2"], allow: ["mail:send"], label: "relay", userId: "u1" },
  ],
] as const)("%s shapes its request", async (command, method, route, body) => {
  const result = await execute(command.split(" "));
  expect(result.stderr.mock.calls).toEqual([]);
  expect(result.code).toBe(0);
  const [url, init] = result.fetcher.mock.calls[0]!;
  expect(new URL(String(url)).pathname).toBe(route);
  expect(init?.method).toBe(method);
  expect(
    init?.body === undefined ? undefined : JSON.parse(String(init.body))
  ).toEqual(body);
});

test.each([
  "account create support --location moon",
  "account restore a --from yesterday",
  "account restore a --at yesterday",
  "account restore a --from 2026-10-01 --at 2026-10-01T10:00:00Z",
  "account restore a --at 2026-10-01T10:00:00Z --recover-newer",
  "account restore a",
  "grant create --user-id u --account-id a --role owner",
  "user get",
  "app-password create laptop",
  "app-password create agent --user-id u1 --read-only --allow read",
  "app-password list",
  "user list --profile",
  "user list --typo",
  "user list extra",
  "account trace maybe a",
  "account trace get a1 --date yesterday",
  "object-share delete --account-id a1 --kind Folder --object-id m1 --principal-id p1",
  "object-share delete --account-id a1 --kind Mailbox --object-id m1",
  "object-share list",
  "directory switch",
  "directory switch --into weur-b --activate --rollback",
])("invalid %s never sends a request", async (command) => {
  const result = await execute(command.split(" "));
  expect(result.code).toBe(2);
  expect(result.fetcher).not.toHaveBeenCalled();
});

test("JSON patches retain dotted keys and structured values", async () => {
  const body = { "deployment.version": "v1", "quota.freePlan": true };
  const result = await execute(
    ["settings", "patch", "--data", JSON.stringify(body), "--json"],
    body
  );
  expect(JSON.parse(String(result.fetcher.mock.calls[0]![1]?.body))).toEqual(
    body
  );
  expect(JSON.parse(result.stdout.mock.calls[0]![0])).toEqual(body);
});

test("filters are encoded in the query", async () => {
  const result = await execute([
    "audit",
    "list",
    "--actor",
    "u 1",
    "--resource-type",
    "accounts",
    "--since",
    "100",
  ]);
  expect(String(result.fetcher.mock.calls[0]![0])).toBe(
    "http://localhost:8787/admin/audit?actor=u+1&resourceType=accounts&since=100"
  );
});

test.each([
  [
    ["object-share", "list", "--account-id", "a 1"],
    "GET",
    "http://localhost:8787/admin/object-shares?accountId=a+1",
  ],
  [
    "object-share delete --account-id a/1 --kind Calendar --object-id c1 --principal-id p1".split(
      " "
    ),
    "DELETE",
    "http://localhost:8787/admin/object-shares/a%2F1?kind=Calendar&objectId=c1&principalId=p1",
  ],
])(
  "%j names the Account and the share in its URL",
  async (args, method, url) => {
    const result = await execute(args);
    expect(result.code).toBe(0);
    const [sent, init] = result.fetcher.mock.calls[0]!;
    expect(String(sent)).toBe(url);
    expect(init?.method).toBe(method);
    expect(init?.body).toBeUndefined();
  }
);

test("an unconfigured metrics view (501) has a nonzero exit code", async () => {
  const result = await execute(
    ["metrics", "--json"],
    { code: "metricsNotConfigured", message: "No SQL API token" },
    501
  );
  expect(result.code).toBe(1);
  expect(result.stdout).not.toHaveBeenCalled();
  expect(JSON.parse(result.stderr.mock.calls[0]![0]).status).toBe(501);
});

test("account import status prints the server's Import objects", async () => {
  const result = await execute(
    ["account", "import", "status", "a1", "--json"],
    { imports: [{ id: "i1", status: "running" }] },
    200
  );
  expect(result.code).toBe(0);
  expect(JSON.parse(result.stdout.mock.calls[0]![0])).toEqual({
    imports: [{ id: "i1", status: "running" }],
  });
});

const directories: string[] = [];
afterEach(async () => {
  await Promise.all(
    directories.splice(0).map((directory) => rm(directory, { recursive: true }))
  );
});
const TRACE = '{"method":"Email/get"}\n{"method":"Email/set"}\n';
const traceFetcher = () =>
  vi.fn<typeof fetch>().mockResolvedValue(
    new Response(TRACE, {
      headers: { "content-type": "application/x-ndjson" },
    })
  );

test("account trace get writes the day's NDJSON to stdout as it came", async () => {
  const stdout = vi.fn();
  const fetcher = traceFetcher();
  const code = await runCli(
    ["account", "trace", "get", "a1", "--date", "2026-12-09"],
    { env, fetch: fetcher, stdout }
  );
  expect(code).toBe(0);
  const [url, init] = fetcher.mock.calls[0]!;
  expect(String(url)).toBe(
    "http://localhost:8787/admin/accounts/a1/trace?date=2026-12-09"
  );
  expect(init?.method).toBe("GET");
  expect(new Headers(init?.headers).get("Accept")).toBe("application/x-ndjson");
  // The runtime's stdout adds the newline the trace's last line ends with.
  expect(stdout.mock.calls).toEqual([[TRACE.slice(0, -1)]]);
});

test("account trace get --out writes a new file and never replaces one", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "cubby-command-"));
  directories.push(directory);
  const out = path.join(directory, "trace.jsonl");
  const run = async () => {
    const stdout = vi.fn();
    const stderr = vi.fn();
    const code = await runCli(
      ["account", "trace", "get", "a1", "--out", out, "--json"],
      { env, fetch: traceFetcher(), stderr, stdout }
    );
    return { code, stderr, stdout };
  };
  const first = await run();
  expect(first.code).toBe(0);
  expect(JSON.parse(first.stdout.mock.calls[0]![0])).toEqual({
    bytes: TRACE.length,
    out,
  });
  expect(await readFile(out, "utf-8")).toBe(TRACE);
  const second = await run();
  expect(second.code).toBe(2);
  expect(second.stderr.mock.calls[0]![0]).toContain("already exists");
});

test("account trace get reports the server's problem", async () => {
  const result = await execute(
    ["account", "trace", "get", "a1"],
    { code: "notFound", message: "Unknown Account a1" },
    404
  );
  expect(result.code).toBe(5);
  expect(result.stdout).not.toHaveBeenCalled();
  expect(result.stderr.mock.calls[0]![0]).toBe("notFound: Unknown Account a1");
});

test("save-profile prints the secret once and persists only when requested", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "cubby-command-"));
  directories.push(directory);
  const profilesPath = path.join(directory, "profiles.json");
  const stdout = vi.fn();
  const fetcher = vi
    .fn<typeof fetch>()
    .mockResolvedValue(Response.json({ id: "p1", secret: "one-time-secret" }));
  expect(
    await runCli(
      [
        "app-password",
        "create",
        "cli",
        "--user-id",
        "u1",
        "--save-profile",
        "local",
        "--json",
      ],
      { env, fetch: fetcher, profilesPath, stdout }
    )
  ).toBe(0);
  expect(stdout).toHaveBeenCalledTimes(1);
  expect(JSON.parse(stdout.mock.calls[0]![0]).secret).toBe("one-time-secret");
  expect(
    JSON.parse(await readFile(profilesPath, "utf-8")).profiles.local.token
  ).toBe("one-time-secret");
});

test("Domain names resolve case-insensitively to IDs before checking", async () => {
  const result = await execute(
    ["domain", "check", "Example.COM."],
    [{ id: "d1", name: "example.com" }]
  );
  expect(result.code).toBe(0);
  expect(String(result.fetcher.mock.calls[1]![0])).toBe(
    "http://localhost:8787/admin/domains/d1/check"
  );
});

test("--idempotency-key is sent on the write; without it a random key is used", async () => {
  const keyed = await execute([
    "account",
    "hold",
    "a1",
    "--idempotency-key",
    "hold-a1-2026-10-13",
  ]);
  expect(
    new Headers(keyed.fetcher.mock.calls[0]![1]?.headers).get("Idempotency-Key")
  ).toBe("hold-a1-2026-10-13");
  const random = await execute(["account", "hold", "a1"]);
  expect(
    new Headers(random.fetcher.mock.calls[0]![1]?.headers).get(
      "Idempotency-Key"
    )
  ).toMatch(/^[\da-f-]{36}$/u);
});

test.each([
  ["doctor", "--env", "staging"],
  // A step route repeats one request, which a fixed key would answer with its first response.
  ["directory", "restore", "--from", "2026-10-01", "--into", "rehearsal"],
  ["directory", "switch", "--into", "weur-b"],
])(
  "--idempotency-key is refused by multi-write command %s",
  async (...args) => {
    const result = await execute([...args, "--idempotency-key", "k"]);
    expect(result.code).toBe(2);
    expect(result.fetcher).not.toHaveBeenCalled();
  }
);

test("--timeout must be positive and applies to requests", async () => {
  const invalidTimeout = await execute(["user", "list", "--timeout", "0"]);
  expect(invalidTimeout.code).toBe(2);
  const stderr = vi.fn();
  const fetcher = vi.fn<typeof fetch>().mockImplementation(
    (_url, init) =>
      // oxlint-disable-next-line promise/avoid-new -- a fetch that settles only when aborted
      new Promise((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () =>
          reject(init.signal?.reason)
        );
      })
  );
  const code = await runCli(["user", "list", "--timeout", "0.02"], {
    env,
    fetch: fetcher,
    stderr,
    stdout: vi.fn(),
  });
  expect(code).toBe(1);
  expect(stderr.mock.calls[0]![0]).toContain("timeout");
});

test("directory restore prints the replay and exits non-zero when its digests differ", async () => {
  const args = [
    "directory",
    "restore",
    "--from",
    "2026-10-01",
    "--into",
    "rehearsal",
  ];
  const matched = await execute(args, { digest: "a", matches: true });
  expect(matched.code).toBe(0);
  const differs = await execute(args, { digest: "a", matches: false });
  expect(differs.code).toBe(6);
  expect(differs.stdout.mock.calls[0]![0]).toContain("matches: false");
  expect(differs.stderr.mock.calls[0]![0]).toContain("digestMismatch");
  const both = await execute([...args, "--cancel"]);
  expect(both.code).toBe(2);
  expect(both.fetcher).not.toHaveBeenCalled();
});

const pending = (phase: string, frame: number) =>
  Response.json(
    { frame, frames: 9, pending: true, phase, rows: 40 },
    { status: 202 }
  );

test("directory restore repeats its step while pending, printing progress, and waits out a running step", async () => {
  const stderr = vi.fn();
  const sleep = vi.fn<(ms: number) => Promise<void>>().mockResolvedValue();
  const fetcher = vi
    .fn<typeof fetch>()
    .mockResolvedValueOnce(pending("rows", 4))
    .mockResolvedValueOnce(
      Response.json({ code: "replayRunning", message: "busy" }, { status: 409 })
    )
    .mockResolvedValueOnce(pending("held", 9))
    .mockResolvedValue(Response.json({ digest: "a", matches: true }));
  const code = await runCli(
    ["directory", "restore", "--from", "2026-10-01", "--into", "rehearsal"],
    { env, fetch: fetcher, sleep, stderr, stdout: vi.fn() }
  );
  expect(code).toBe(0);
  expect(fetcher).toHaveBeenCalledTimes(4);
  expect(sleep).toHaveBeenCalledOnce();
  expect(stderr.mock.calls.map(([line]) => line)).toEqual([
    "rows: frame 4 of 9, 40 rows",
    "held: frame 9 of 9, 40 rows",
  ]);
});

test("directory restore retries a transient failure with a backoff, and stops when a step stops advancing", async () => {
  const args = [
    "directory",
    "restore",
    "--from",
    "2026-10-01",
    "--into",
    "rehearsal",
  ];
  const sleep = vi.fn<(ms: number) => Promise<void>>().mockResolvedValue();
  const stalled = Response.json(
    { code: "replayFailed", message: "The replay step failed (r2Stalled:get)" },
    { status: 422 }
  );
  const fetcher = vi
    .fn<typeof fetch>()
    .mockResolvedValueOnce(stalled)
    .mockResolvedValueOnce(Response.json({}, { status: 503 }))
    .mockResolvedValue(Response.json({ digest: "a", matches: true }));
  const code = await runCli(args, {
    env,
    fetch: fetcher,
    sleep,
    stderr: vi.fn(),
    stdout: vi.fn(),
  });
  expect(code).toBe(0);
  expect(sleep.mock.calls.map(([ms]) => ms)).toEqual([2000, 4000]);

  // A dump the replay cannot take is not retried.
  const refused = vi.fn<typeof fetch>().mockResolvedValue(
    Response.json(
      {
        code: "replayFailed",
        message: "The replay step failed (dumpSchema:4/2)",
      },
      { status: 422 }
    )
  );
  expect(
    await runCli(args, {
      env,
      fetch: refused,
      sleep,
      stderr: vi.fn(),
      stdout: vi.fn(),
    })
  ).not.toBe(0);
  expect(refused).toHaveBeenCalledOnce();

  const stuck = vi
    .fn<typeof fetch>()
    .mockImplementation(() => Promise.resolve(pending("digest", 3)));
  const stderr = vi.fn();
  expect(
    await runCli(args, { env, fetch: stuck, sleep, stderr, stdout: vi.fn() })
  ).not.toBe(0);
  expect(stuck).toHaveBeenCalledTimes(6);
  expect(String(stderr.mock.calls.at(-1)?.[0])).toContain("noProgress");
});

test("directory switch goes on without freezing again when the freeze is its own", async () => {
  const fetcher = vi
    .fn<typeof fetch>()
    .mockResolvedValueOnce(
      Response.json({ frozen: true, name: "directory", switching: "weur-b" })
    )
    .mockResolvedValueOnce(
      Response.json(
        { frame: 2, into: "weur-b", pending: true, phase: "liveDigest" },
        { status: 202 }
      )
    )
    .mockResolvedValue(
      Response.json({ environment: "staging", into: "weur-b" })
    );
  const code = await runCli(["directory", "switch", "--into", "weur-b"], {
    env,
    fetch: fetcher,
    stderr: vi.fn(),
    stdout: vi.fn(),
  });
  expect(code).toBe(0);
  expect(
    fetcher.mock.calls.map(([url, init]) => [
      init?.method,
      new URL(String(url)).pathname,
    ])
  ).toEqual([
    ["GET", "/admin/directory"],
    ["POST", "/admin/directory/switch"],
    ["POST", "/admin/directory/switch"],
  ]);
});

test.each([
  [409, "switchRefused", "weur-b does not hold it"],
  [
    422,
    "replayFailed",
    "The replay step failed (backupUnreadable:missing): the dump is gone",
  ],
])(
  "directory switch neither retries nor offers a rerun after %i %s",
  async (status, problemCode, message) => {
    const fetcher = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        Response.json({ frozen: true, name: "directory", switching: "weur-b" })
      )
      .mockResolvedValue(
        Response.json({ code: problemCode, message }, { status })
      );
    const stderr = vi.fn();
    const code = await runCli(["directory", "switch", "--into", "weur-b"], {
      env,
      fetch: fetcher,
      stderr,
      stdout: vi.fn(),
    });
    expect(code).not.toBe(0);
    expect(fetcher).toHaveBeenCalledTimes(2);
    const guidance = String(stderr.mock.calls.at(-2)?.[0]);
    expect(guidance).toContain("The switch cannot go on");
    expect(guidance).not.toContain("Run this command again");
  }
);

test("directory switch freezes, switches and prints the deploy that activates it", async () => {
  const result = await execute(["directory", "switch", "--into", "weur-b"], {
    environment: "staging",
    into: "weur-b",
  });
  expect(result.code).toBe(0);
  expect(
    result.fetcher.mock.calls.map(([url, init]) => [
      init?.method,
      new URL(String(url)).pathname,
      init?.body === undefined ? undefined : JSON.parse(String(init.body)),
    ])
  ).toEqual([
    ["GET", "/admin/directory", undefined],
    ["POST", "/admin/directory/freeze", {}],
    ["POST", "/admin/directory/switch", { into: "weur-b" }],
  ]);
  const notice = String(result.stderr.mock.calls[0]![0]);
  expect(notice).toContain(
    'in packages/worker/environments/staging.jsonc set "DIRECTORY_NAME": "weur-b" in vars, deploy with `bun run deploy --env staging`'
  );
  expect(notice).toContain("cubby directory switch --into weur-b --activate");
});

test.each([
  [{ name: "weur-b" }, "already the live Directory"],
  [
    { awaitingActivation: true, name: "weur-a" },
    "cubby directory switch --into weur-a --activate",
  ],
  [
    { frozen: true, name: "directory", switching: "weur-a" },
    "--into <that switch's target> --rollback",
  ],
  [
    { frozen: true, name: "directory", switching: null },
    "cubby directory switch --into weur-b --rollback` and run the switch again",
  ],
])(
  "directory switch refuses before freezing when the serving Directory is %o",
  async (state, hint) => {
    const result = await execute(
      ["directory", "switch", "--into", "weur-b"],
      state
    );
    expect(result.code).toBe(6);
    expect(result.fetcher).toHaveBeenCalledOnce();
    expect(String(result.stderr.mock.calls[0]![0])).toContain(hint);
  }
);

test("directory switch --activate waits for the serving Directory, then activates", async () => {
  const stderr = vi.fn();
  const sleep = vi.fn<(ms: number) => Promise<void>>().mockResolvedValue();
  const fetcher = vi
    .fn<typeof fetch>()
    .mockResolvedValueOnce(
      Response.json(
        { code: "notServing", message: "not weur-b yet" },
        { status: 409 }
      )
    )
    .mockResolvedValueOnce(Response.json({}, { status: 503 }))
    .mockResolvedValue(Response.json({ activated: true, pushed: 3 }));
  const code = await runCli(
    ["directory", "switch", "--into", "weur-b", "--activate"],
    { env, fetch: fetcher, sleep, stderr, stdout: vi.fn() }
  );
  expect(code).toBe(0);
  expect(fetcher).toHaveBeenCalledTimes(3);
  expect(sleep).toHaveBeenCalledTimes(2);
  expect(stderr.mock.calls).toEqual([
    ["Waiting for the serving Directory: not weur-b yet"],
  ]);
  // Any other refusal ends it at once.
  const refused = await execute(
    ["directory", "switch", "--into", "weur-b", "--rollback"],
    { code: "switchActivated", message: "weur-b was activated" },
    409
  );
  expect(refused.code).toBe(6);
  expect(refused.fetcher).toHaveBeenCalledOnce();
});

test("app-password commands explain that --user-id is required", async () => {
  const result = await execute(["app-password", "create", "laptop"]);
  expect(result.code).toBe(2);
  expect(result.stderr.mock.calls[0]![0]).toContain("--user-id is required");
});

const createdUser = (locationHint: string | null) => ({
  account: { id: "a1", locationHint, placement: null },
  user: { id: "u1", primaryAddress: "ada@example.com" },
});

test.each([
  ["user create ada@example.com", createdUser(null)],
  ["user create ada@example.com --kind agent", createdUser(null)],
])(
  "%s without --location tips on stderr where the mailbox will be",
  async (command, response) => {
    const result = await execute(command.split(" "), response);
    expect(result.code).toBe(0);
    expect(result.stdout).toHaveBeenCalledTimes(1);
    expect(result.stderr.mock.calls).toEqual([
      [
        "Tip: ada@example.com's mailbox is created where it is first used: the first sign-in or the first inbound mail, which places it near the sending server.\n" +
          'Ask the user to sign in before mail is sent to the address, or fix its region now with `cubby account move a1 --region <region>` (see "Placement and routing" in the CLI README).',
      ],
    ]);
  }
);

test("account create without --location tips on stderr where it will be", async () => {
  const result = await execute(["account", "create", "support"], {
    id: "a2",
    locationHint: null,
    name: "support",
  });
  expect(result.code).toBe(0);
  expect(result.stderr.mock.calls).toEqual([
    [
      "Tip: Shared Account support is created where it is first used, by whoever opens it first or by its first inbound mail.\n" +
        'To fix its region now: `cubby account move a2 --region <region>` (see "Placement and routing" in the CLI README).',
    ],
  ]);
});

test.each([
  ["user create ada@example.com --location weur", createdUser("weur")],
  [
    "account create support --location weur",
    { id: "a2", locationHint: "weur" },
  ],
  // The deployment's placement.defaultLocationHint, recorded on the new Account.
  ["user create ada@example.com", createdUser("apac")],
  ["account create support", { id: "a2", locationHint: "apac" }],
  // A response without the Account says nothing about its hint.
  ["user create ada@example.com", null],
])("%s with a hint prints no tip", async (command, response) => {
  const result = await execute(command.split(" "), response);
  expect(result.code).toBe(0);
  expect(result.stderr).not.toHaveBeenCalled();
});

test("the tip leaves --json output on stdout unchanged", async () => {
  const response = createdUser(null);
  const result = await execute(
    ["user", "create", "ada@example.com", "--json"],
    response
  );
  expect(result.code).toBe(0);
  expect(result.stdout.mock.calls).toHaveLength(1);
  expect(JSON.parse(result.stdout.mock.calls[0]![0])).toEqual(response);
  expect(String(result.stderr.mock.calls[0]![0])).toMatch(/^Tip: /u);
  expect(result.stderr).toHaveBeenCalledTimes(1);
});

test("a refused create prints its problem and no tip", async () => {
  const result = await execute(
    ["user", "create", "ada@example.com"],
    { code: "conflict", message: "taken" },
    409
  );
  expect(result.code).not.toBe(0);
  expect(result.stderr.mock.calls).toHaveLength(1);
  expect(String(result.stderr.mock.calls[0]![0])).not.toContain("Tip:");
});

describe("address mobileconfig", () => {
  // oxlint-disable-next-line unicorn/consistent-function-scoping -- the cases' fixture, kept beside them
  const profileRun = async (
    settings: Record<string, unknown>,
    extra: string[] = [],
    stdin?: string
  ) => {
    const directory = await mkdtemp(path.join(tmpdir(), "cubby-command-"));
    directories.push(directory);
    const out = path.join(directory, "ada.mobileconfig");
    const stderr = vi.fn();
    const fetcher = vi
      .fn<typeof fetch>()
      .mockImplementation((input) =>
        Promise.resolve(
          Response.json(
            String(input).endsWith("/admin/settings")
              ? settings
              : { accountId: "a1", address: "ada@example.com" }
          )
        )
      );
    const run = (args: string[]) =>
      runCli(
        ["address", "mobileconfig", "ada@example.com", "--out", out, ...args],
        {
          env,
          fetch: fetcher,
          stderr,
          stdout: vi.fn(),
          ...(stdin === undefined
            ? {}
            : { readStdin: () => Promise.resolve(stdin) }),
        }
      );
    const code = await run(extra);
    return { code, fetcher, out, run, stderr };
  };

  test("writes IMAP 993 and SMTP 465 with TLS at the mail host and CardDAV and CalDAV at the canonical host, without a password", async () => {
    const run = await profileRun({
      canonicalHost: "https://mail.example.com/",
      "imap.enabled": true,
      "mail.host": "imap.example.net",
      "smtp.enabled": true,
    });
    expect(run.code).toBe(0);
    expect(String(run.fetcher.mock.calls[0]![0])).toBe(
      "http://localhost:8787/admin/addresses/ada%40example.com"
    );
    const profile = await readFile(run.out, "utf-8");
    for (const entry of [
      "<key>EmailAccountType</key>\n\t\t\t<string>EmailTypeIMAP</string>",
      "<key>EmailAddress</key>\n\t\t\t<string>ada@example.com</string>",
      "<key>IncomingMailServerHostName</key>\n\t\t\t<string>imap.example.net</string>",
      "<key>IncomingMailServerPortNumber</key>\n\t\t\t<integer>993</integer>",
      "<key>IncomingMailServerUseSSL</key>\n\t\t\t<true/>",
      "<key>IncomingMailServerUsername</key>\n\t\t\t<string>ada@example.com</string>",
      "<key>OutgoingMailServerHostName</key>\n\t\t\t<string>imap.example.net</string>",
      "<key>OutgoingMailServerPortNumber</key>\n\t\t\t<integer>465</integer>",
      "<key>OutgoingMailServerUseSSL</key>\n\t\t\t<true/>",
      "<key>PayloadType</key>\n\t\t\t<string>com.apple.mail.managed</string>",
      "<key>PayloadType</key>\n\t<string>Configuration</string>",
      "<key>CardDAVAccountDescription</key>\n\t\t\t<string>Contacts (ada@example.com)</string>",
      "<key>CardDAVHostName</key>\n\t\t\t<string>mail.example.com</string>",
      "<key>CardDAVPort</key>\n\t\t\t<integer>443</integer>",
      "<key>CardDAVPrincipalURL</key>\n\t\t\t<string>https://mail.example.com/dav/</string>",
      "<key>CardDAVUseSSL</key>\n\t\t\t<true/>",
      "<key>CardDAVUsername</key>\n\t\t\t<string>ada@example.com</string>",
      "<key>PayloadIdentifier</key>\n\t\t\t<string>cubby.carddav.ada@example.com</string>",
      "<key>PayloadType</key>\n\t\t\t<string>com.apple.carddav.account</string>",
      "<key>CalDAVHostName</key>\n\t\t\t<string>mail.example.com</string>",
      "<key>CalDAVPort</key>\n\t\t\t<integer>443</integer>",
      "<key>CalDAVPrincipalURL</key>\n\t\t\t<string>https://mail.example.com/dav/</string>",
      "<key>CalDAVUsername</key>\n\t\t\t<string>ada@example.com</string>",
      "<key>PayloadType</key>\n\t\t\t<string>com.apple.caldav.account</string>",
    ]) {
      expect(profile).toContain(entry);
    }
    expect(profile).not.toContain("<key>IncomingPassword</key>");
    expect(profile).not.toContain("<key>CardDAVPassword</key>");
    expect(profile).not.toContain("<key>CalDAVPassword</key>");
    expect(run.stderr).not.toHaveBeenCalled();
    // An existing file is never replaced, and the error says so.
    expect(await run.run([])).toBe(2);
    expect(run.stderr).toHaveBeenCalledWith(
      `invalidArguments: ${run.out} already exists; it is never replaced`
    );
    expect(await readFile(run.out, "utf-8")).toBe(profile);
    // Any other write error is reported as it is.
    const missing = path.join(
      path.dirname(run.out),
      "missing",
      "x.mobileconfig"
    );
    const stderr = vi.fn();
    expect(
      await runCli(
        ["address", "mobileconfig", "ada@example.com", "--out", missing],
        { env, fetch: run.fetcher, stderr, stdout: vi.fn() }
      )
    ).toBe(2);
    expect(stderr).toHaveBeenCalledWith(
      `invalidArguments: Cannot create ${missing}: ENOENT`
    );
  });

  test("embeds a password only from standard input", async () => {
    const run = await profileRun(
      {
        canonicalHost: "mail.example.com",
        "imap.enabled": true,
        "mail.host": "imap.example.net",
        "smtp.enabled": true,
      },
      ["--password-stdin"],
      "app-secret"
    );
    expect(run.code).toBe(0);
    const profile = await readFile(run.out, "utf-8");
    expect(profile).toContain(
      "<key>IncomingPassword</key>\n\t\t\t<string>app-secret</string>"
    );
    expect(profile).toContain(
      "<key>CardDAVPassword</key>\n\t\t\t<string>app-secret</string>"
    );
    expect(profile).toContain(
      "<key>CalDAVPassword</key>\n\t\t\t<string>app-secret</string>"
    );
  });

  test("refuses without mail.host, whatever canonicalHost and the switches say, and while a service is off", async () => {
    const unset = await profileRun({
      canonicalHost: "mail.example.com",
      "imap.enabled": true,
      "smtp.enabled": true,
    });
    expect(unset.code).toBe(2);
    expect(unset.stderr).toHaveBeenCalledWith(
      "invalidArguments: mail.host is not set: IMAP and SMTP have no public host yet (docs/ops/go-live.md)"
    );
    const smtpOff = await profileRun({
      "imap.enabled": true,
      "mail.host": "imap.example.net",
    });
    expect(smtpOff.code).toBe(2);
    expect(smtpOff.stderr).toHaveBeenCalledWith(
      "invalidArguments: smtp.enabled must be on: the profile sets up both IMAP and SMTP"
    );
  });

  test("refuses without canonicalHost, as CardDAV has no host", async () => {
    const run = await profileRun({
      "imap.enabled": true,
      "mail.host": "imap.example.net",
      "smtp.enabled": true,
    });
    expect(run.code).toBe(2);
    expect(run.stderr).toHaveBeenCalledWith(
      "invalidArguments: canonicalHost is not set: the CardDAV account has no host (setup writes it)"
    );
  });
});

describe("identity", () => {
  const MAIL = "urn:ietf:params:jmap:mail";
  /** A fake JMAP server: the Session, and `answer` for the one method call of each request. */
  const jmapRun = async (
    args: string[],
    answer: (args: Record<string, unknown>) => [string, Record<string, unknown>]
  ) => {
    const calls: {
      using: string[];
      call: [string, Record<string, unknown>];
    }[] = [];
    const stdout = vi.fn();
    const stderr = vi.fn();
    const fetcher = vi.fn<typeof fetch>().mockImplementation((input, init) => {
      if (new URL(String(input)).pathname === "/.well-known/jmap") {
        return Promise.resolve(
          Response.json({
            accounts: { A1: {}, T1: {} },
            capabilities: {},
            primaryAccounts: { [MAIL]: "A1" },
            username: "triage@example.com",
          })
        );
      }
      const body = JSON.parse(String(init?.body)) as {
        using: string[];
        methodCalls: [string, Record<string, unknown>, string][];
      };
      const [name, callArgs, id] = body.methodCalls[0]!;
      calls.push({ call: [name, callArgs], using: body.using });
      return Promise.resolve(
        Response.json({ methodResponses: [[...answer(callArgs), id]] })
      );
    });
    const code = await runCli([...args, "--json"], {
      env,
      fetch: fetcher,
      stderr,
      stdout,
    });
    return { calls, code, stderr, stdout };
  };

  test("create defaults to the credential's own address on its primary Account", async () => {
    const run = await jmapRun(
      ["identity", "create", "--name", "Triage agent"],
      () => ["Identity/set", { created: { identity: { id: "i1" } } }]
    );
    expect(run.code).toBe(0);
    expect(run.calls).toEqual([
      {
        call: [
          "Identity/set",
          {
            accountId: "A1",
            create: {
              identity: { email: "triage@example.com", name: "Triage agent" },
            },
          },
        ],
        using: ["urn:ietf:params:jmap:core", "urn:ietf:params:jmap:submission"],
      },
    ]);
    expect(JSON.parse(run.stdout.mock.calls[0]![0])).toEqual({
      accountId: "A1",
      email: "triage@example.com",
      id: "i1",
      name: "Triage agent",
    });
  });

  test("create on another Account needs --email, and a SetError fails with its type", async () => {
    const other = await jmapRun(
      ["identity", "create", "--account-id", "T1"],
      () => ["Identity/set", {}]
    );
    expect(other.code).toBe(2);
    expect(other.calls).toEqual([]);
    expect(JSON.parse(other.stderr.mock.calls[0]![0])).toMatchObject({
      code: "invalidArguments",
    });

    const refused = await jmapRun(
      [
        "identity",
        "create",
        "--account-id",
        "T1",
        "--email",
        "team@example.com",
      ],
      () => [
        "Identity/set",
        {
          notCreated: {
            identity: {
              description: "Not an Address of this Account",
              type: "forbiddenFrom",
            },
          },
        },
      ]
    );
    expect(refused.code).toBe(2);
    expect(refused.calls[0]!.call[1]).toEqual({
      accountId: "T1",
      create: { identity: { email: "team@example.com" } },
    });
    expect(JSON.parse(refused.stderr.mock.calls[0]![0])).toEqual({
      code: "forbiddenFrom",
      message: "Not an Address of this Account",
      status: 400,
    });

    const denied = await jmapRun(["identity", "create"], () => [
      "error",
      { description: "Identity/set needs the admin Role", type: "forbidden" },
    ]);
    expect(denied.code).toBe(4);
    expect(JSON.parse(denied.stderr.mock.calls[0]![0])).toMatchObject({
      code: "forbidden",
    });
  });

  test("create refused as forbidden exits 4", async () => {
    const run = await jmapRun(["identity", "create"], () => [
      "Identity/set",
      { notCreated: { identity: { type: "forbidden" } } },
    ]);
    expect(run.code).toBe(4);
  });

  test("list reads every Identity of the Account", async () => {
    const run = await jmapRun(
      ["identity", "list", "--account-id", "T1"],
      () => [
        "Identity/get",
        { list: [{ email: "team@example.com", id: "i2", mayDelete: true }] },
      ]
    );
    expect(run.code).toBe(0);
    expect(run.calls[0]!.call).toEqual([
      "Identity/get",
      { accountId: "T1", ids: null },
    ]);
    expect(JSON.parse(run.stdout.mock.calls[0]![0])).toEqual({
      accountId: "T1",
      identities: [{ email: "team@example.com", id: "i2", mayDelete: true }],
    });
  });
});

test("mcp exits with the Session's refusal when the credential may not read it", async () => {
  const result = await execute(
    ["mcp"],
    { code: "forbidden", message: "This app password may only send mail" },
    403
  );
  expect(result.code).toBe(4);
  expect(result.stderr.mock.calls).toEqual([
    ["httpError: This app password may only send mail"],
  ]);
  expect(result.stdout).not.toHaveBeenCalled();
});
