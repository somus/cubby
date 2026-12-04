#!/usr/bin/env bun
// `bun run test:import-dovecot`: the server-side IMAP pull import end to end,
// against a real Dovecot in Docker. Dovecot serves IMAP over implicit TLS on 127.0.0.1:993 with a
// certificate from a throwaway CA, holding a seeded mailbox (fixture.ts). A fresh
// `wrangler dev` runs the real Worker with the test-only IMPORT_ALLOW_PRIVATE_HOSTS=1,
// IMPORT_SLICE_GROUPS=1 so the Import takes many slices, and the CA in NODE_EXTRA_CA_CERTS. The run:
// 1. starts an Import with a wrong password, which fails and deletes the credential;
// 2. starts the real one with the CLI, pauses it with Import/set, sees it stay paused, lowers the
//    Account's quota, resumes it, sees it pause at the quota, raises the quota and sees it finish
//    across several slices;
// 3. checks the result (checks.ts);
// 4. starts a third Import and cancels it with the CLI;
// 5. checks that the password never reached the Worker's log.
// Without Docker it skips with exit 0.
/* oxlint-disable no-await-in-loop -- a scripted run, one step after another */
import { randomBytes } from "node:crypto";
import { chmod, copyFile, mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";

import { runEnv } from "../env";
import { CACHE_DIR } from "../paths";
import { seedFixtures } from "../seed";
import type { Fixtures } from "../seed";
import { startDevServer } from "../server";
import type { DevServer } from "../server";
import { createTls } from "../tls";
import type { TlsFiles } from "../tls";
import {
  admin,
  ended,
  jmap,
  latestImport,
  log,
  setStatus,
  waitForImport,
} from "./api";
import type { Check, Import } from "./api";
import { verify } from "./checks";
import {
  DOVECOT_CONF,
  FOLDERS,
  IMAGE,
  MIB,
  PASSWORD,
  PORT,
  SEEDS,
  seedMailbox,
  USERNAME,
} from "./fixture";

const CLI = path.resolve(import.meta.dirname, "../../../cli/src/index.ts");

const run = async (
  command: string[],
  env: Record<string, string> = runEnv()
): Promise<{ code: number; stdout: string; stderr: string }> => {
  const child = Bun.spawn(command, { env, stderr: "pipe", stdout: "pipe" });
  const [code, stdout, stderr] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  return { code, stderr, stdout };
};

/** Why Docker cannot be used, or null when `docker info` answers. */
const dockerAvailable = async (): Promise<string | null> => {
  const info = await run([
    "docker",
    "info",
    "--format",
    "{{.ServerVersion}}",
  ]).catch((error: unknown) => ({
    code: 1,
    stderr: String(error),
    stdout: "",
  }));
  return info.code === 0
    ? null
    : info.stderr.trim().split("\n")[0] || "docker info failed";
};

/** One run's server, fixtures and the checks it records. */
interface Run {
  server: DevServer;
  fixtures: Fixtures;
  tls: TlsFiles;
  checks: Check[];
}

const check = (state: Run, name: string, ok: boolean, detail?: unknown) => {
  state.checks.push({
    name,
    ok,
    ...(ok || detail === undefined ? {} : { detail: JSON.stringify(detail) }),
  });
};

/** `cubby account import <args>` as the Operator, the password (if any) in the environment. */
const cli = async (state: Run, args: string[], password?: string) => {
  const result = await run(
    [process.execPath, CLI, "account", "import", ...args, "--json"],
    runEnv({
      ...(password === undefined ? {} : { CUBBY_IMPORT_PASSWORD: password }),
      CUBBY_TOKEN: state.fixtures.operator.appPassword,
      CUBBY_URL: state.server.origin,
      NODE_EXTRA_CA_CERTS: state.tls.caPath,
    })
  );
  if (result.code !== 0) {
    throw new Error(
      `cubby account import ${args[0]} exited ${result.code}: ${result.stderr.trim()}`
    );
  }
  return JSON.parse(result.stdout) as Import;
};

const startImport = (state: Run, password: string) =>
  cli(
    state,
    [
      "start",
      state.fixtures.primary.accountId,
      "--host",
      "localhost",
      "--username",
      USERNAME,
    ],
    password
  );

const wait = (
  state: Run,
  until: (current: Import) => boolean,
  seen?: (current: Import) => void
) =>
  waitForImport(
    state.server,
    state.fixtures.operator.appPassword,
    state.fixtures.primary.accountId,
    until,
    seen
  );

/** A wrong password: the login is refused for good, the Import fails and its credential goes. */
const wrongPassword = async (state: Run) => {
  log("step 1: a wrong password");
  await startImport(state, `${PASSWORD}-wrong`);
  const failed = await wait(state, ended);
  const error = failed.error as { type?: string } | null;
  check(
    state,
    "a wrong password fails the Import",
    failed.status === "failed",
    failed
  );
  check(
    state,
    "it fails as authenticationFailed",
    error?.type === "authenticationFailed",
    error
  );
  check(
    state,
    "and its credential is deleted",
    failed.credentialExpiresAt === null,
    failed
  );
};

const setQuota = (state: Run, soft: number | null) =>
  admin(
    state.server,
    state.fixtures.operator.appPassword,
    "PATCH",
    `/admin/accounts/${state.fixtures.primary.accountId}`,
    { quotaHardBytes: soft === null ? null : soft + MIB, quotaSoftBytes: soft }
  );

const usedBytes = async (state: Run): Promise<number> => {
  const [quota] = await jmap(state.server, state.fixtures.primary, [
    ["Quota/get", { accountId: state.fixtures.primary.accountId }, "q"],
  ]);
  const [first] = (quota?.[1].list ?? []) as { used: number }[];
  return first?.used ?? 0;
};

/** Pause and resume with Import/set; a quota pause and its resume when the quota is raised. */
const pauseAndQuota = async (state: Run, importId: string) => {
  const user = state.fixtures.primary;
  await wait(state, (current) => Number(current.imported) > 0);
  await setStatus(state.server, user, importId, "paused");
  const paused = await wait(state, (current) => current.status === "paused");
  await Bun.sleep(3000);
  const still = await latestImport(
    state.server,
    state.fixtures.operator.appPassword,
    user.accountId
  );
  check(
    state,
    "a paused Import stays paused and imports nothing",
    still.status === "paused" && still.imported === paused.imported,
    [paused.imported, still]
  );
  // Room for the small messages left, not for the 13 MiB one.
  await setQuota(state, (await usedBytes(state)) + 2 * MIB);
  await setStatus(state.server, user, importId, "running");
  const full = await wait(
    state,
    (current) => current.status === "paused:quota" || ended(current)
  );
  const error = full.error as { type?: string; size?: number } | null;
  check(
    state,
    "the Import pauses at the soft limit",
    full.status === "paused:quota",
    full
  );
  check(
    state,
    "and names the size it waits for",
    (error?.size ?? 0) > 5 * MIB,
    error
  );
  await setQuota(state, null);
};

/** The real Import, across many slices, with its pauses. */
const mainImport = async (state: Run): Promise<Import> => {
  log("step 2: the real Import, paused, quota-paused and resumed");
  const started = await startImport(state, PASSWORD);
  const counts = new Set<number>();
  await pauseAndQuota(state, String(started.id));
  const done = await wait(state, ended, (current) => {
    if (current.status === "running") {
      counts.add(Number(current.imported));
    }
  });
  check(state, "the Import resumes across several slices", counts.size >= 2, [
    ...counts,
  ]);
  return done;
};

/** A third Import, canceled with the CLI: its credential goes at once. */
/** Starts an Import with Import/set as the primary User; its id. */
const createAsUser = async (state: Run): Promise<string> => {
  const user = state.fixtures.primary;
  const [created] = await jmap(state.server, user, [
    [
      "Import/set",
      {
        accountId: user.accountId,
        create: {
          again: { host: "localhost", password: PASSWORD, username: USERNAME },
        },
      },
      "c",
    ],
  ]);
  const ids = created?.[1].created as Record<string, { id: string }>;
  return String(ids.again?.id);
};

const cancelImport = async (state: Run) => {
  log("step 4: cancel with the CLI");
  const { accountId } = state.fixtures.primary;
  const importId = await createAsUser(state);
  await cli(state, ["cancel", accountId, "--import-id", importId]);
  const canceled = await latestImport(
    state.server,
    state.fixtures.operator.appPassword,
    accountId
  );
  check(
    state,
    "a canceled Import stops and its credential is deleted",
    [canceled.id, canceled.status, canceled.credentialExpiresAt].join(",") ===
      [importId, "canceled", ""].join(","),
    canceled
  );
};

const scenario = async (state: Run) => {
  await wrongPassword(state);
  const done = await mainImport(state);
  log("step 3: the result");
  state.checks.push(
    ...(await verify(state.server, state.fixtures.primary, done, state.tls))
  );
  await cancelImport(state);
  const logged = await readFile(state.server.logPath, "utf-8");
  check(
    state,
    "the password never reaches the Worker's log",
    !logged.includes(PASSWORD)
  );
};

const line = (entry: Check): string =>
  `${entry.ok ? "ok  " : "FAIL"} ${entry.name}${entry.detail ? `: ${entry.detail}` : ""}`;

const report = (state: Run, dir: string): number => {
  for (const entry of state.checks) {
    log(line(entry));
  }
  const failed = state.checks.filter((entry) => !entry.ok).length;
  const summary = failed === 0 ? "PASS" : `FAIL: ${failed} of`;
  log(`${summary} ${state.checks.length} checks (logs in ${dir})`);
  return Math.min(failed, 1);
};

/** Writes Dovecot's config and certificate and starts its container on 127.0.0.1:993. */
const startDovecot = async (dir: string, tls: TlsFiles, container: string) => {
  const sslDir = path.join(dir, "ssl");
  await mkdir(sslDir, { recursive: true });
  await copyFile(tls.certPath, path.join(sslDir, "tls.crt"));
  await copyFile(tls.keyPath, path.join(sslDir, "tls.key"));
  // Dovecot runs as vmail in the container and must read its key.
  await chmod(path.join(sslDir, "tls.key"), 0o644);
  const confPath = path.join(dir, "dovecot.conf");
  await writeFile(confPath, DOVECOT_CONF);
  log(`starting ${IMAGE} on 127.0.0.1:${PORT}`);
  const started = await run([
    "docker",
    "run",
    "-d",
    "--name",
    container,
    "-p",
    `127.0.0.1:${PORT}:31993`,
    "-v",
    `${confPath}:/etc/dovecot/dovecot.conf:ro`,
    "-v",
    `${sslDir}:/etc/dovecot/ssl:ro`,
    IMAGE,
  ]);
  if (started.code !== 0) {
    throw new Error(`docker run failed: ${started.stderr.trim()}`);
  }
};

/** Dovecot, the Worker and the scenario; the server is stopped and the container removed after. */
const runAll = async (dir: string): Promise<number> => {
  const tls = await createTls(path.join(dir, "tls"), []);
  const container = `cubby-import-dovecot-${randomBytes(4).toString("hex")}`;
  const servers: DevServer[] = [];
  try {
    await startDovecot(dir, tls, container);
    await seedMailbox(tls);
    log(`seeded ${SEEDS.length} messages in ${FOLDERS.length + 1} folders`);
    const server = await startDevServer({
      dir: path.join(dir, "server"),
      tls,
      vars: { IMPORT_ALLOW_PRIVATE_HOSTS: "1", IMPORT_SLICE_GROUPS: "1" },
    });
    servers.push(server);
    const fixtures = await seedFixtures(server);
    const state: Run = { checks: [], fixtures, server, tls };
    await scenario(state);
    return report(state, dir);
  } finally {
    await Promise.all(servers.map((server) => server.stop()));
    await run(["docker", "rm", "-f", container]).catch(() => null);
  }
};

const main = async (): Promise<number> => {
  const unavailable = await dockerAvailable();
  if (unavailable !== null) {
    log(`SKIP: Docker is not available (${unavailable}); nothing was run.`);
    return 0;
  }
  const dir = path.join(
    CACHE_DIR,
    "import-dovecot",
    new Date().toISOString().replaceAll(/[:.]/gu, "-")
  );
  try {
    return await runAll(dir);
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    log(`ERROR: ${reason} (logs in ${dir})`);
    return 1;
  }
};

// The exit handler in `server.ts` stops a `wrangler dev` this run started.
for (const [signal, code] of [
  ["SIGINT", 130],
  ["SIGTERM", 143],
] as const) {
  process.on(signal, () => {
    process.exit(code);
  });
}

process.exitCode = await main();
