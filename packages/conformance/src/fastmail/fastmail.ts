// fastmail/JMAP-TestSuite (Perl): each `t/**/*.t` file is one test, run with the system Perl and
// the dependencies in `.conformance/perl5`, through our own adapter `perl/lib/Cubby/Adapter.pm`.
// The adapter creates a fresh User per account through the admin API, so the seeded Users are
// not used, only the Operator's app password and the Domain.
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";

import {
  ensurePerlDependencies,
  lockPerlDependencies,
  PERL_LIB,
  perlBinary,
  perlEnv,
} from "../perl";
import { progressLine } from "../progress";
import { checkoutSuite, log } from "../suite";
import type { RunContext, Suite } from "../suite";
import { parseTable } from "../table";
import type { ActualResult, ExpectedTable } from "../table";
import { parseTap } from "../tap";
import { chooseFamily, PROBE_TIMEOUT_S, slowRequestProblem } from "./preflight";
import type { FamilyProbe, IpFamily } from "./preflight";

const ADAPTER_LIB = path.resolve(import.meta.dir, "../../perl/lib");
const PREFLIGHT = path.resolve(import.meta.dir, "../../perl/preflight.pl");
const TABLE_PATH = path.resolve(
  import.meta.dir,
  "../../expected/fastmail.json"
);

/**
 * Tests run alone, after the others: each assumes a User it did not make stays between two of its
 * requests. Principal/get/basic fetches the first Principal Principal/query names (by Primary
 * Address, so the oldest adapter User, often another file's), and the adapter deletes a file's
 * Users when it ends: the fetch then finds nothing (class (c)).
 */
const EXCLUSIVE = new Set(["Principal/get/basic"]);

const DEFAULT_JOBS = 4;
/** Fewer on staging: each User made or erased there is an Email Routing rule written to Cloudflare. */
const STAGING_JOBS = 2;
const TEST_TIMEOUT_MS = 180_000;

/** Test ids (paths under `t/` without `.t`), sorted. */
const listTests = async (suiteDir: string): Promise<string[]> => {
  const root = path.join(suiteDir, "t");
  const entries = await readdir(root, { recursive: true });
  return entries
    .filter((entry) => entry.endsWith(".t"))
    .map((entry) => entry.slice(0, -2).split(path.sep).join("/"))
    .toSorted();
};

const checkout = async (table: ExpectedTable): Promise<string> => {
  const { dir } = await checkoutSuite(
    table,
    "CUBBY_FASTMAIL_DIR",
    "fastmail-jmap-test-suite"
  );
  return dir;
};

const prepare: Suite["prepare"] = async (table) => {
  const dir = await checkout(table);
  await ensurePerlDependencies(dir);
  return dir;
};

/** Rewrites `perl/cpan.lock` from the cpanfile at the table's pinned suite commit. */
export const lockFastmailPerl = async (): Promise<void> => {
  const table = parseTable(await readFile(TABLE_PATH, "utf-8"));
  await lockPerlDependencies(await checkout(table));
};

/** Runs one test file and returns its outcome; its TAP is kept under `<dir>/tap/`. */
const runTest = async (
  testId: string,
  context: RunContext,
  perl: string,
  env: Record<string, string>
): Promise<ActualResult> => {
  const child = Bun.spawn(
    [perl, `-I${path.join(context.suiteDir, "lib")}`, `t/${testId}.t`],
    {
      cwd: context.suiteDir,
      env,
      stderr: "pipe",
      stdin: "ignore",
      stdout: "pipe",
    }
  );
  // Stopped with the run on Ctrl-C or SIGTERM, so no test keeps working against the server.
  context.track(async () => {
    child.kill("SIGTERM");
    await child.exited;
  });
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    child.kill("SIGKILL");
  }, TEST_TIMEOUT_MS);
  const [code, stdout, stderr] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  clearTimeout(timer);
  const output = `${stdout}\n${stderr}`;
  const tapPath = path.join(context.dir, "tap", `${testId}.tap`);
  await mkdir(path.dirname(tapPath), { recursive: true });
  await writeFile(tapPath, output);
  if (timedOut) {
    return {
      error: `timed out after ${TEST_TIMEOUT_MS / 1000} s`,
      required: true,
      status: "fail",
    };
  }
  return parseTap(output, code);
};

/** Writes the adapter's config (see `perl/lib/Cubby/Adapter.pm`) and returns its path. */
const writeAdapterConfig = async (context: RunContext): Promise<string> => {
  const { dir, fixtures, mode, server } = context;
  const configPath = path.join(dir, "fastmail-adapter.json");
  await writeFile(
    configPath,
    JSON.stringify({
      adapter: "=Cubby::Adapter",
      auth: mode,
      domain: fixtures.domain,
      ...(fixtures.addressPrefix === undefined
        ? {}
        : { local_prefix: fixtures.addressPrefix }),
      ...(fixtures.eraseAfterMs === undefined
        ? {}
        : { erase_after_ms: fixtures.eraseAfterMs }),
      ...(fixtures.locationHint === undefined
        ? {}
        : { location_hint: fixtures.locationHint }),
      operator_token: fixtures.operator.appPassword,
      origin: server.origin,
      session_url: `${server.origin}/.well-known/jmap`,
    }),
    { mode: 0o600 }
  );
  return configPath;
};

/** Runs `preflight.pl` with the tests' Perl and environment; returns its JSON output. */
const runPreflight = async (
  context: RunContext,
  perl: string,
  env: Record<string, string>,
  args: string[]
): Promise<unknown> => {
  const child = Bun.spawn(
    [perl, `-I${path.join(context.suiteDir, "lib")}`, PREFLIGHT, ...args],
    {
      cwd: context.suiteDir,
      env,
      stderr: "pipe",
      stdin: "ignore",
      stdout: "pipe",
    }
  );
  context.track(async () => {
    child.kill("SIGTERM");
    await child.exited;
  });
  const [code, stdout, stderr] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  if (code !== 0) {
    throw new Error(
      `fastmail preflight ${args[0]} exited ${code}: ${stderr.trim()}`
    );
  }
  return JSON.parse(stdout);
};

/**
 * Before any test: probes the origin over IPv6 and IPv4 and times one admin request through the
 * adapter, on the tests' Perl stack. Returns the family the tests connect over; throws, so the run
 * stops, when nothing connects or the request is too slow for the tests to finish in time.
 */
const preflight = async (
  context: RunContext,
  perl: string,
  env: Record<string, string>,
  label: string
): Promise<IpFamily> => {
  const { origin } = context.server;
  const probes = (await runPreflight(context, perl, env, [
    "probe",
    origin,
    String(PROBE_TIMEOUT_S),
  ])) as FamilyProbe[];
  const family = chooseFamily(origin, probes);
  if (family === "inet") {
    const v6 = probes.find((probe) => probe.family === "inet6");
    log(
      `${label} IPv6 to ${origin} does not connect from this machine (${v6?.error?.trim()}); the Perl suite runs over IPv4.`
    );
  }
  const request = (await runPreflight(
    context,
    perl,
    { ...env, CUBBY_IP_FAMILY: family },
    ["request"]
  )) as { seconds: number; status: string };
  const problem = slowRequestProblem(origin, family, probes, request.seconds);
  if (problem !== undefined) {
    throw new Error(problem);
  }
  log(
    `${label} preflight: ${request.status} in ${request.seconds.toFixed(1)} s`
  );
  return family;
};

const run: Suite["run"] = async (context) => {
  const { filter, suiteDir, tls } = context;
  const label = `[fastmail ${context.mode} ${context.target}]`;
  const perl = perlBinary();
  const baseEnv = perlEnv({
    JMAP_SERVER_ADAPTER_FILE: await writeAdapterConfig(context),
    PERL5LIB: [ADAPTER_LIB, path.join(PERL_LIB, "lib/perl5")].join(":"),
    PERL_LWP_SSL_CA_FILE: tls.caPath,
  });
  const env = {
    ...baseEnv,
    CUBBY_IP_FAMILY: await preflight(context, perl, baseEnv, label),
  };
  const glob = filter === undefined ? undefined : new Bun.Glob(filter);
  const all = await listTests(suiteDir);
  const ids = all.filter((id) => glob === undefined || glob.match(id));
  const results = new Map<string, ActualResult>();
  const queue: string[] = [];
  const alone: string[] = [];
  for (const id of ids) {
    (EXCLUSIVE.has(id) ? alone : queue).push(id);
  }
  const jobs =
    Number(process.env.CUBBY_FASTMAIL_JOBS) ||
    (context.target === "local" ? DEFAULT_JOBS : STAGING_JOBS);
  const worker = async () => {
    for (
      let id = queue.shift();
      id !== undefined && !context.stopping();
      id = queue.shift()
    ) {
      const start = performance.now();
      // oxlint-disable-next-line no-await-in-loop -- each worker runs its share of files in turn
      const result = await runTest(id, context, perl, env);
      results.set(id, result);
      log(
        progressLine(
          label,
          results.size,
          ids.length,
          id,
          result,
          (performance.now() - start) / 1000
        )
      );
    }
  };
  await Promise.all(Array.from({ length: jobs }, worker));
  queue.push(...alone);
  await worker();
  return new Map([...results].toSorted(([a], [b]) => a.localeCompare(b)));
};

export const fastmail: Suite = {
  credentialFiles: ["fastmail-adapter.json"],
  name: "fastmail",
  needsEdge: false,
  needsRelay: false,
  prepare,
  run,
  tablePath: TABLE_PATH,
};
