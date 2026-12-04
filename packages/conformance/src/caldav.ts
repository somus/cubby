// caldav-server-tester (python-caldav), which probes a CalDAV server feature by feature, against
// `/dav/` on `wrangler dev` or the deployed staging Worker, as the primary User with Basic and an app
// password (ADR 0061). It is AGPL-3.0-or-later, so it only runs here, as its own process: a venv in
// the gitignored `.conformance/` installed from `caldav/requirements.txt`, every package pinned by
// version and hash; nothing of it is vendored, imported or copied. Each feature the tool reports is
// one test, judged by its support level.
import { existsSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";

import { runEnv } from "./env";
import { CACHE_DIR } from "./paths";
import { filtered, log, must, SuiteUnavailableError } from "./suite";
import type { RunContext, Suite } from "./suite";
import type { ActualResult } from "./table";

const LOCK = path.resolve(import.meta.dirname, "../caldav/requirements.txt");
const VENV = path.join(CACHE_DIR, "caldav-server-tester");
/** The lock the venv was installed from, so a changed pin reinstalls it. */
const STAMP = path.join(VENV, "installed-lock.txt");

/**
 * The display name of the calendar every new Account gets (DEFAULT_CALENDAR_NAME in
 * packages/store/src/calendars.ts). The tool tests in it, since MKCALENDAR never reaches the
 * deployed Worker, and deletes only the objects it made there.
 */
const CALENDAR = "Calendar";

/** The tool's `--format hints` report, a Python dict literal, as JSON; stdlib only. */
const HINTS_TO_JSON =
  "import ast, json, sys; json.dump(ast.literal_eval(sys.stdin.read()), sys.stdout)";

/** The venv, made and installed from the lock when missing or installed from another lock. */
const prepare: Suite["prepare"] = async () => {
  if (!Bun.which("python3")) {
    throw new SuiteUnavailableError(
      "caldav needs python3 (3.10 or later) on PATH"
    );
  }
  const lock = await readFile(LOCK, "utf-8");
  if (existsSync(STAMP) && (await readFile(STAMP, "utf-8")) === lock) {
    return VENV;
  }
  log(`caldav: installing caldav-server-tester into ${VENV}`);
  await must(["python3", "-m", "venv", "--clear", VENV], CACHE_DIR);
  await must(
    [
      path.join(VENV, "bin/python"),
      "-m",
      "pip",
      "install",
      "--quiet",
      "--disable-pip-version-check",
      "--require-hashes",
      "--no-deps",
      "--only-binary",
      ":all:",
      "-r",
      LOCK,
    ],
    CACHE_DIR
  );
  await writeFile(STAMP, lock);
  return VENV;
};

/** One feature's node in the report: a support level, or a yes/no observation, and notes. */
type Node = Record<string, unknown>;

/**
 * One feature's outcome. A support level of `full` passes and `unknown` (not determined) skips;
 * any other level (`unsupported`, `quirk`, `fragile`, `broken`, `ungraceful`) fails, pinning the
 * level. An observation or client feature (`value` or `enable`) passes when true. A node with
 * neither is a setting the tool recorded, not an outcome, and skips.
 */
const featureResult = (node: Node): ActualResult => {
  const error = JSON.stringify(node);
  const { support } = node;
  if (typeof support === "string") {
    if (support === "full") {
      return { required: false, status: "pass" };
    }
    return support === "unknown"
      ? { error, required: false, status: "skip" }
      : {
          error,
          failures: [`support: ${support}`],
          required: false,
          status: "fail",
        };
  }
  const flag = node.value ?? node.enable;
  if (typeof flag === "boolean") {
    return flag
      ? { required: false, status: "pass" }
      : { error, failures: ["false"], required: false, status: "fail" };
  }
  return { error, required: false, status: "skip" };
};

/** Every feature in the report, by its dotted name. */
export const reportResults = (
  report: Record<string, Node>
): Map<string, ActualResult> =>
  new Map(
    Object.keys(report)
      .toSorted()
      .map((feature) => [feature, featureResult(report[feature] as Node)])
  );

/** A process's exit code, stdout and stderr. */
const spawn = async (
  command: string[],
  env: Record<string, string>,
  context: RunContext,
  stdin?: string
): Promise<{ code: number; stdout: string; stderr: string }> => {
  const child = Bun.spawn(command, {
    cwd: context.dir,
    env,
    stderr: "pipe",
    stdin: stdin === undefined ? "ignore" : new TextEncoder().encode(stdin),
    stdout: "pipe",
  });
  context.track(async () => {
    child.kill();
    await child.exited;
  });
  const [stdout, stderr] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  return { code: await child.exited, stderr, stdout };
};

const run = async (context: RunContext): Promise<Map<string, ActualResult>> => {
  const { dir, filter, fixtures, server, suiteDir, target, tls } = context;
  const url = `${server.origin}/dav/`;
  log(`[caldav ${target}] ${url} as ${fixtures.primary.address}`);
  // The connection goes in the environment, which caldav reads when no --caldav-url is given, so
  // the app password is in no argument list; CALDAV_URL also keeps any calendar.conf out.
  const tester = await spawn(
    [
      path.join(suiteDir, "bin/caldav-server-tester"),
      "--format",
      "hints",
      "--caldav-calendar",
      CALENDAR,
    ],
    runEnv({
      CALDAV_PASSWORD: fixtures.primary.appPassword,
      CALDAV_SSL_VERIFY_CERT: tls.caPath,
      CALDAV_URL: url,
      CALDAV_USERNAME: fixtures.primary.address,
    }),
    context
  );
  await writeFile(path.join(dir, "report.txt"), tester.stdout);
  await writeFile(path.join(dir, "tester.log"), tester.stderr);
  // The tool prints its report even when a check raised; the report is the dict from its own `{`.
  const start = tester.stdout.search(/^\{$/mu);
  if (start === -1) {
    throw new Error(
      `caldav-server-tester exited ${tester.code} without a report: ${tester.stderr.trim().split("\n").at(-1) ?? ""} (log: ${dir}/tester.log)`
    );
  }
  const converted = await spawn(
    [path.join(suiteDir, "bin/python"), "-I", "-c", HINTS_TO_JSON],
    runEnv(),
    context,
    tester.stdout.slice(start)
  );
  if (converted.code !== 0) {
    throw new Error(`reading the report: ${converted.stderr.trim()}`);
  }
  const results = reportResults(
    JSON.parse(converted.stdout) as Record<string, Node>
  );
  // A check that raised cut the run short: the features it did not reach are missing, and this
  // names why.
  if (tester.code !== 0) {
    const last = tester.stderr.trim().split("\n").at(-1) ?? "";
    results.set("(exit)", {
      error: last,
      failures: [`exit ${tester.code}`],
      required: false,
      status: "fail",
    });
  }
  return filtered(results, filter);
};

export const caldav: Suite = {
  modes: ["basic"],
  name: "caldav",
  needsEdge: false,
  needsRelay: false,
  prepare,
  run,
  tablePath: path.resolve(import.meta.dirname, "../expected/caldav.json"),
};
