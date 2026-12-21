// Dovecot ImapTest (MIT) against `wrangler dev`, through the local mail bridge (`mail-bridge.ts`),
// or on the staging target against the deployed Worker's public mail host (`mail.host`, port 993,
// through the relay of ADR 0058), over implicit TLS, as a desktop client reaches it. ImapTest runs
// from its official Docker image, pinned by digest; its scripted tests (`src/tests/` of the
// repository) come from a clone at the table's commit, never committed here. Each scripted test
// runs alone, as the seeded primary User, so one test's failure cannot leak into the next; then a
// short stress run (random commands on concurrent connections, checking the state each sees) runs
// as the test `stress`. The rev2 mode passes ImapTest's `imap4rev2`, which sends `ENABLE IMAP4rev2`
// and `ENABLE QRESYNC` after each login.
/* oxlint-disable no-await-in-loop -- the tests share one test Mailbox and run one at a time */
import { realpathSync } from "node:fs";
import { mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";

import { runEnv } from "./env";
import { enableMail, mailHost } from "./smtp/smtp";
import { checkoutSuite, IMAP_MODES, log, SuiteUnavailableError } from "./suite";
import type { RunContext, Suite } from "./suite";
import type { ActualResult } from "./table";

/** dovecot/imaptest:latest on 2026-10-25, built from the tests' pinned commit (2026-10-23). */
const IMAGE =
  "dovecot/imaptest@sha256:f60657bd2105bcb5ec3f38ca6da473417c3a1cd278965c0193c48ea2a7df1553";

/** The stress run: connections, seconds and the random seed. */
const STRESS = ["clients=5", "secs=30", "seed=1"];

/** A scripted test that runs past this has hung; ImapTest's own command timeout is longer. */
const TEST_TIMEOUT_MS = 120_000;
/**
 * Each connection's raw log of a failed scripted test, ImapTest's `rawlog.<n>` files, with the app
 * password in its LOGIN (or PLAIN's base64) replaced; any other test's are deleted. A failure on
 * staging that the next run does not repeat (rev2 `list`, 2026-12-18 to 20) is read from these.
 */
const keepRawlogs = async (
  dir: string,
  user: string,
  password: string
): Promise<void> => {
  const plain = Buffer.from(`\0${user}\0${password}`).toString("base64");
  for (const name of await readdir(dir)) {
    const file = path.join(dir, name);
    const text = await readFile(file, "utf-8");
    await writeFile(
      file,
      text
        .replaceAll(password, "<app password>")
        .replaceAll(plain, "<PLAIN credentials>")
    );
  }
};

/** The stress run's 30 s and its connections' logouts, with room to spare. */
const STRESS_TIMEOUT_MS = 300_000;

/** A command's exit code and its output, stdout then stderr. */
const run = async (
  command: string[]
): Promise<{ code: number; output: string }> => {
  const child = Bun.spawn(command, {
    env: runEnv(),
    stderr: "pipe",
    stdin: "ignore",
    stdout: "pipe",
  });
  const [stdout, stderr] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  return { code: await child.exited, output: `${stdout}${stderr}` };
};

/** Docker answers and the image is here, pulled by digest if it was not. */
const prepare: Suite["prepare"] = async (table) => {
  const info = await run([
    "docker",
    "info",
    "--format",
    "{{.ServerVersion}}",
  ]).catch((error: unknown) => ({ code: 1, output: String(error) }));
  if (info.code !== 0) {
    throw new SuiteUnavailableError(
      `imaptest needs Docker: ${info.output.trim().split("\n")[0] ?? ""}`
    );
  }
  const inspected = await run(["docker", "image", "inspect", IMAGE]);
  if (inspected.code !== 0) {
    log(`pulling ${IMAGE}`);
    const pulled = await run(["docker", "pull", IMAGE]);
    if (pulled.code !== 0) {
      throw new Error(`docker pull failed: ${pulled.output.trim()}`);
    }
  }
  const { dir } = await checkoutSuite(table, "CUBBY_IMAPTEST_DIR", "imaptest");
  return path.join(dir, "src/tests");
};

const SUMMARY =
  /^\d+ test groups: (?<failed>\d+) failed, (?<skipped>\d+) skipped/mu;
const FAILED =
  /^\*\*\* Test \S+ (?:command \d+\/\d+ \(line (?<line>\d+)\)\n - failed: (?<text>[^\n]*)|initialization failed: (?<init>[^\n]*))/gmu;
/** ImapTest's state-tracking errors, less the `user[connection]: ` they start with. */
const ERROR = /^Error: [^:\s]+\[\d+\]: (?<text>[^\n]*)/gmu;

const trackingErrors = (output: string): string[] =>
  [...output.matchAll(ERROR)].map((m) => `Error: ${m.groups?.text}`);

/**
 * One scripted test's outcome: skip when ImapTest skipped it for a capability the server lacks,
 * fail when a command failed or ImapTest's state tracking reported an error, else pass. `failing`
 * names each failed command by its line and ImapTest's first line about it.
 */
export const scriptedResult = (
  output: string,
  required: boolean
): ActualResult => {
  const summary = SUMMARY.exec(output);
  if (summary === null) {
    const last = output.trim().split("\n").at(-1) ?? "";
    return {
      error: last,
      failures: [`no summary: ${last}`],
      required,
      status: "fail",
    };
  }
  if (Number(summary.groups?.skipped) > 0) {
    return { required, status: "skip" };
  }
  const failures = [
    ...[...output.matchAll(FAILED)].map(({ groups }) =>
      groups?.line === undefined
        ? `initialization: ${groups?.init}`
        : `line ${groups.line}: ${groups.text}`
    ),
    ...trackingErrors(output),
  ];
  return failures.length === 0 && summary.groups?.failed === "0"
    ? { required, status: "pass" }
    : {
        error: failures[0] ?? "failed",
        failures: [...new Set(failures)].toSorted(),
        required,
        status: "fail",
      };
};

/** The stress run's outcome: its errors, numbers written as N, since UIDs and counts vary. */
export const stressResult = (output: string): ActualResult => {
  const errors = [
    ...new Set(
      trackingErrors(output).map((e) =>
        e.replaceAll(/\d+/gu, "N").slice(0, 160)
      )
    ),
  ].toSorted();
  if (!output.includes("Totals:")) {
    errors.push(`no totals: ${output.trim().split("\n").at(-1) ?? ""}`);
  }
  return errors.length === 0
    ? { required: true, status: "pass" }
    : {
        error: errors[0] as string,
        failures: errors,
        required: true,
        status: "fail",
      };
};

/**
 * The scripted tests, by file name: every file but the `.mbox` ones they append from. ImapTest
 * skips directories (`broken/` holds tests it does not run).
 */
const scriptedTests = async (testsDir: string): Promise<string[]> => {
  const entries = await readdir(testsDir, { withFileTypes: true });
  return entries
    .filter((entry) => entry.isFile() && !entry.name.endsWith(".mbox"))
    .map((entry) => entry.name)
    .toSorted();
};

/**
 * Where ImapTest connects: locally a relay listener on 127.0.0.1, whose certificate is the harness
 * CA's for localhost and so is not verified; on a deployed target the public mail host on 993,
 * verified against the system bundle mounted into the image, which has none of its own.
 */
const endpoint = (context: RunContext, settings: Record<string, unknown>) => {
  const relay = context.bridge?.listen("imap", 0);
  if (relay === undefined) {
    return {
      dockerArgs: ["-v", `${realpathSync(context.tls.caPath)}:/ca.pem:ro`],
      host: mailHost(settings),
      port: 993,
      relay: null,
      sslArgs: ["ssl", "ssl_ca_file=/ca.pem"],
    };
  }
  context.track(() => Promise.resolve(relay.stop()));
  return {
    dockerArgs: [],
    host: "127.0.0.1",
    port: relay.port,
    relay,
    sslArgs: ["ssl=any-cert"],
  };
};

const runTests = async (
  context: RunContext
): Promise<Map<string, ActualResult>> => {
  const { fixtures, server, mode } = context;
  const settings = await enableMail(server, fixtures, { "imap.enabled": true });
  const { host, port, dockerArgs, sslArgs, relay } = endpoint(
    context,
    settings
  );
  log(`[imaptest ${mode}] IMAP on ${host}:${port}`);
  // One container at a time, by name: removing it ends its `docker run`, on a hang or on Ctrl-C.
  const container = `cubby-imaptest-${process.pid}`;
  const remove = async () => {
    await run(["docker", "rm", "-f", container]);
  };
  context.track(remove);
  // Host networking, so 127.0.0.1 in the container is the host's loopback, where the relay listens.
  // `rawlog` writes each connection's log to the working directory: a writable mount, written as
  // this user so the run can delete it.
  const imaptest = async (
    args: string[],
    timeoutMs: number,
    rawlogDir?: string
  ) => {
    const timer = setTimeout(remove, timeoutMs);
    const rawlog =
      rawlogDir === undefined
        ? []
        : [
            "-v",
            `${rawlogDir}:/rawlog`,
            "-w",
            "/rawlog",
            "--user",
            `${process.getuid?.() ?? 0}:${process.getgid?.() ?? 0}`,
          ];
    const result = await run([
      "docker",
      "run",
      "--rm",
      "--name",
      container,
      "--network",
      "host",
      "-v",
      `${context.suiteDir}:/tests:ro`,
      ...rawlog,
      ...dockerArgs,
      IMAGE,
      `host=${host}`,
      `port=${port}`,
      ...sslArgs,
      `user=${fixtures.primary.address}`,
      `pass=${fixtures.primary.appPassword}`,
      ...(mode === "rev2" ? ["imap4rev2"] : []),
      ...(rawlogDir === undefined ? [] : ["rawlog"]),
      ...args,
    ]);
    clearTimeout(timer);
    return result;
  };
  const glob =
    context.filter === undefined ? undefined : new Bun.Glob(context.filter);
  const wanted = (id: string): boolean => glob === undefined || glob.match(id);
  const results = new Map<string, ActualResult>();
  for (const name of await scriptedTests(context.suiteDir)) {
    if (context.stopping() || !wanted(name)) {
      continue;
    }
    const header = await readFile(path.join(context.suiteDir, name), "utf-8");
    const rawlogDir = path.join(context.dir, `${name}.rawlog`);
    await rm(rawlogDir, { force: true, recursive: true });
    await mkdir(rawlogDir, { recursive: true });
    const { output } = await imaptest(
      [`test=/tests/${name}`],
      TEST_TIMEOUT_MS,
      rawlogDir
    );
    await writeFile(path.join(context.dir, `${name}.log`), output);
    const result = scriptedResult(output, !/^capabilities:/imu.test(header));
    await (result.status === "fail"
      ? keepRawlogs(
          rawlogDir,
          fixtures.primary.address,
          fixtures.primary.appPassword
        )
      : rm(rawlogDir, { force: true, recursive: true }));
    results.set(name, result);
    log(`[imaptest ${mode}] ${name}: ${result.status}`);
  }
  if (!context.stopping() && wanted("stress")) {
    const { output } = await imaptest(
      [...STRESS, "mbox=/tests/default.mbox"],
      STRESS_TIMEOUT_MS
    );
    await writeFile(path.join(context.dir, "stress.log"), output);
    results.set("stress", stressResult(output));
  }
  relay?.stop();
  return results;
};

export const imaptest: Suite = {
  modes: IMAP_MODES,
  name: "imaptest",
  needsBridge: true,
  needsEdge: false,
  needsRelay: false,
  prepare,
  run: runTests,
  tablePath: path.resolve(import.meta.dirname, "../expected/imaptest.json"),
};
