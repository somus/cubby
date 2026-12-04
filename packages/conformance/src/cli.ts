#!/usr/bin/env bun
// Tier 3 conformance: runs jmapio/jmap-test-suite, fastmail/JMAP-TestSuite, the jmap-client
// interop crate, the aerc, meli and Bulwark client runs and the cubby CLI's own run against `wrangler dev`, once per auth mode, and
// compares every test outcome with the suite's checked-in table in `expected/`. With `--target staging`
// (Tier 4), jmapio, fastmail, smtp, cubby-mcp, imaptest and caldav run against the deployed staging Worker instead. See
// README.md.
/* oxlint-disable no-await-in-loop -- suites and auth modes run one after another against fresh servers */
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { parseArgs } from "node:util";

import { aerc } from "./aerc";
import { bulwark } from "./bulwark/bulwark";
import { fetchBulwark } from "./bulwark/install";
import { caldav } from "./caldav";
import { cubbyMcp } from "./cubby-mcp/cubby-mcp";
import { startEdge } from "./edge";
import { fastmail, lockFastmailPerl } from "./fastmail/fastmail";
import { imaptest } from "./imaptest";
import { jmapClient } from "./jmap-client";
import { jmapio } from "./jmapio";
import { prepareBridge, startBridge } from "./mail-bridge";
import type { MailBridge } from "./mail-bridge";
import { meli } from "./meli/meli";
import { CACHE_DIR } from "./paths";
import { relayHost, startPushRelay } from "./relay";
import type { PushRelay } from "./relay";
import { seedFixtures } from "./seed";
import type { Fixtures } from "./seed";
import { startDevServer } from "./server";
import type { DevServer, DevServerOptions } from "./server";
import { enableMail, smtp } from "./smtp/smtp";
import {
  cleanupStaging,
  connectStaging,
  prepareStaging,
  systemTrust,
} from "./staging/staging";
import type { Staging, StagingRun } from "./staging/staging";
import {
  IMAP_MODES,
  log,
  MODES,
  SuiteUnavailableError,
  TARGETS,
} from "./suite";
import type { Mode, Suite, Target } from "./suite";
import {
  compareMode,
  expectedFor,
  formatTable,
  parseTable,
  untriaged,
  updateMode,
  updateOverrides,
} from "./table";
import type { ActualResult, Difference, ExpectedTable } from "./table";
import { createTls } from "./tls";
import type { TlsFiles } from "./tls";

const SUITES: Record<string, Suite[]> = {
  aerc: [aerc],
  all: [jmapio, fastmail, jmapClient, aerc, meli, bulwark, smtp, cubbyMcp],
  bulwark: [bulwark],
  caldav: [caldav],
  "cubby-mcp": [cubbyMcp],
  fastmail: [fastmail],
  imaptest: [imaptest],
  "jmap-client": [jmapClient],
  jmapio: [jmapio],
  meli: [meli],
  smtp: [smtp],
};

const usage = `Usage: bun run conformance [--suite jmapio|fastmail|jmap-client|aerc|meli|bulwark|smtp|cubby-mcp|imaptest|caldav|all] [--mode basic|bearer|rev1|rev2] [--target local|staging] [--filter <glob>] [--update]
       bun run conformance --lock-perl
       bun run conformance --fetch-bulwark
       bun run conformance --serve

  --suite    Which suite to run (default: jmapio; all runs jmapio, fastmail, jmap-client, aerc, meli,
             bulwark, smtp, then cubby-mcp, skipping a client that is not installed or fetched). smtp
             runs only under basic, cubby-mcp (the cubby CLI and its MCP server) only under bearer.
             imaptest (Dovecot ImapTest in Docker) runs only when named, under rev1
             and rev2. caldav (caldav-server-tester) runs only when named, under basic
  --mode     Run one mode (default: each of the suite's): basic or bearer, or rev1 or rev2 for imaptest
  --target   local: wrangler dev with seeded Users (default). staging: the deployed staging Worker the
             'staging' CLI profile names, with fresh Users erased at the end; jmapio, fastmail, smtp,
             cubby-mcp, imaptest and caldav only
  --filter   Run a subset of tests (compares only the tests that ran; no --update). For aerc, meli and
             bulwark, the matching checks and the checks they need
  --update   Rewrite the suite's expected/<suite>.json from this run
  --lock-perl  Resolve the Fastmail suite's cpanfile from CPAN over HTTPS and rewrite perl/cpan.lock
  --fetch-bulwark  Download Bulwark Lite (checked against its pinned SHA-256), playwright-core and
             Playwright's Chromium into .conformance/bulwark/ for the bulwark suite
  --serve    Start wrangler dev with the seeded Users, IMAP and SMTP on, and the local mail bridge
             on 127.0.0.1:1993 (IMAP) and 127.0.0.1:1465 (submission), both implicit TLS, for the
             client checklists; prints the credentials and runs until Ctrl-C

Environment:
  CUBBY_JMAPIO_DIR       An existing jmap-test-suite checkout (default: clone into .conformance/)
  CUBBY_FASTMAIL_DIR     An existing JMAP-TestSuite checkout (default: clone into .conformance/)
  CUBBY_FASTMAIL_JOBS    Fastmail test files run in parallel (default 4; 2 on staging)
  CUBBY_IMAPTEST_DIR     An existing imaptest checkout (default: clone into .conformance/)
  CUBBY_CLI_BIN          The cubby binary cubby-mcp runs, or 'source' for bun packages/cli/src/index.ts
                         (default: packages/cli/dist/cubby, built each run)
  CUBBY_PUSH_RELAY_HOST  Host name resolving to 127.0.0.1 for the push relay (default 127.0.0.1.nip.io)
  CUBBY_CONFORMANCE_PORT Port for wrangler dev (default: a free port)
  CUBBY_STAGING_PROFILE  CLI profile for --target staging (default: staging)
  CUBBY_STAGING_DOMAIN   Domain the staging test Users go under (default: its one ready Domain)
  CUBBY_STAGING_ROUTING_SETTLE_MS  How long staging waits for a new routing rule to settle (default 90000)`;

const cleanups = new Set<() => Promise<void>>();

/**
 * Set by SIGINT or SIGTERM. From then on no suite, mode or test file starts: the cleanup the signal
 * runs must not race new Users and processes.
 */
let stopping = false;

const stopNewWork = (): void => {
  stopping = true;
};

const stopIfSignalled = (): void => {
  if (stopping) {
    throw new Error(
      "stopped by a signal: no further suite, mode or test starts"
    );
  }
};

/**
 * What one run has started (relay, `wrangler dev`, edge, client), each also stopped on Ctrl-C; the
 * run stops them in reverse order when it ends.
 */
const createStack = () => {
  const stops: (() => Promise<void>)[] = [];
  return {
    add: (stop: () => Promise<void>) => {
      cleanups.add(stop);
      stops.push(stop);
    },
    stopAll: async () => {
      for (const stop of stops.toReversed()) {
        await stop();
        cleanups.delete(stop);
      }
    },
  };
};
type Stack = ReturnType<typeof createStack>;

const startRelay = async (tls: TlsFiles, stack: Stack): Promise<PushRelay> => {
  const relay = await startPushRelay(tls);
  stack.add(relay.stop);
  return relay;
};

/** Where and how one mode's `wrangler dev` starts, and what stops with it. */
interface Start {
  suite: Suite;
  mode: Mode;
  label: string;
  dir: string;
  tls: TlsFiles;
  stack: Stack;
}

/** `wrangler dev` with the suite's variables and `extra` options, stopped with the run. */
const startServer = async (
  { dir, label, mode, stack, suite, tls }: Start,
  extra: Pick<DevServerOptions, "configs" | "vars" | "env"> = {}
): Promise<DevServer> => {
  const port = process.env.CUBBY_CONFORMANCE_PORT;
  const server = await startDevServer({
    dir,
    tls,
    ...extra,
    vars: { ...extra.vars, ...suite.devVars?.(mode) },
    ...(port ? { port: Number(port) } : {}),
  });
  stack.add(server.stop);
  log(`${label} wrangler dev at ${server.origin} (log: ${server.logPath})`);
  return server;
};

/** `wrangler dev` with the mail bridge beside it, and the bridge's front. */
const startBridged = async (
  start: Start
): Promise<{ server: DevServer; bridge: MailBridge }> => {
  const setup = await prepareBridge(path.join(start.dir, "bridge"));
  const server = await startServer(start, setup.server);
  const bridge = await startBridge(setup, start.tls);
  start.stack.add(bridge.stop);
  log(`${start.label} mail bridge ready (log: ${setup.dir}/front.log)`);
  return { bridge, server };
};

/**
 * Starts `wrangler dev` and, when the suite needs them, the mail bridge or the edge stand-in;
 * returns what clients reach.
 */
const startTarget = async (
  start: Start
): Promise<{ server: DevServer; bridge: MailBridge | undefined }> => {
  if (start.suite.needsBridge) {
    return startBridged(start);
  }
  const server = await startServer(start);
  if (!start.suite.needsEdge) {
    return { bridge: undefined, server };
  }
  const edge = startEdge(server, start.tls);
  start.stack.add(edge.stop);
  log(`${start.label} edge stand-in at ${edge.server.origin}`);
  return { bridge: undefined, server: edge.server };
};

/** One suite's run directory for one mode and target. */
const runDir = (suite: Suite, mode: Mode, target: Target): string =>
  path.join(
    CACHE_DIR,
    "run",
    `${suite.name}-${mode}${target === "local" ? "" : `-${target}`}`
  );

/** Deletes the files holding credentials a suite wrote into its staging run directory. */
const removeCredentials = async (suite: Suite, mode: Mode): Promise<void> => {
  await Promise.all(
    (suite.credentialFiles ?? []).map((file) =>
      rm(path.join(runDir(suite, mode, "staging"), file), { force: true })
    )
  );
};

/** What one mode runs against: the server, its fixtures and the trust that reaches it. */
interface ModeTarget {
  server: DevServer;
  bridge: MailBridge | undefined;
  fixtures: Fixtures;
  tls: TlsFiles;
  relayUrl: string | undefined;
}

/** A fresh `wrangler dev` (and relay and edge, as the suite needs), seeded. */
const startLocal = async (
  suite: Suite,
  mode: Mode,
  label: string,
  dir: string,
  stack: Stack
): Promise<ModeTarget & { relay: PushRelay | undefined }> => {
  const tls = await createTls(
    path.join(dir, "tls"),
    suite.needsRelay ? [relayHost()] : []
  );
  const relay = suite.needsRelay ? await startRelay(tls, stack) : undefined;
  const { bridge, server } = await startTarget({
    dir,
    label,
    mode,
    stack,
    suite,
    tls,
  });
  return {
    bridge,
    fixtures: await seedFixtures(server),
    relay,
    relayUrl: relay?.url,
    server,
    tls,
  };
};

/** The staging run's Users for one mode, made by `prepareStaging`; the end of the run erases them. */
const stagingTarget = (
  { run, staging }: OpenStaging,
  label: string,
  mode: Mode
): ModeTarget => {
  const fixtures = run.fixtures.get(mode);
  if (fixtures === undefined) {
    throw new Error(`${label} no staging Users were made for ${mode}`);
  }
  log(
    `${label} staging at ${staging.server.origin}: ${fixtures.primary.address}, ${fixtures.secondary.address}`
  );
  return {
    bridge: undefined,
    fixtures,
    relayUrl: undefined,
    server: staging.server,
    tls: systemTrust(),
  };
};

/**
 * One full suite run in one mode: locally against a fresh server (TLS, relay, `wrangler dev`, seed),
 * on staging with fresh Users; then the suite, then teardown.
 */
const runMode = async (
  suite: Suite,
  mode: Mode,
  suiteDir: string,
  filter: string | undefined,
  staging: OpenStaging | undefined
): Promise<Map<string, ActualResult>> => {
  stopIfSignalled();
  const target: Target = staging === undefined ? "local" : "staging";
  const label = `[${suite.name} ${mode}${staging === undefined ? "" : " staging"}]`;
  const dir = runDir(suite, mode, staging === undefined ? "local" : "staging");
  await rm(dir, { force: true, recursive: true });
  await mkdir(dir, { recursive: true });
  const stack = createStack();
  try {
    const local =
      staging === undefined
        ? await startLocal(suite, mode, label, dir, stack)
        : undefined;
    const reached = local ?? stagingTarget(staging as OpenStaging, label, mode);
    const results = await suite.run({
      bridge: reached.bridge,
      dir,
      filter,
      fixtures: reached.fixtures,
      mode,
      relayUrl: reached.relayUrl,
      server: reached.server,
      stopping: () => stopping,
      suiteDir,
      target,
      tls: reached.tls,
      track: stack.add,
    });
    // A run cut short by a signal has partial results; nothing is compared.
    stopIfSignalled();
    if (local?.relay) {
      log(`${label} push relay received ${local.relay.received()} POSTs`);
    }
    return results;
  } finally {
    await stack.stopAll();
    if (staging !== undefined) {
      await removeCredentials(suite, mode);
    }
  }
};

const summarize = (label: string, results: Map<string, ActualResult>) => {
  const count = { fail: 0, pass: 0, skip: 0 };
  let requiredFailed = 0;
  for (const result of results.values()) {
    count[result.status] += 1;
    if (result.status === "fail" && result.required) {
      requiredFailed += 1;
    }
  }
  log(
    `${label} ${results.size} tests: ${count.pass} pass, ${count.fail} fail (${requiredFailed} required), ${count.skip} skip`
  );
};

const describeDifference = (label: string, difference: Difference) => {
  const head = `  ${label} ${difference.testId}: expected ${difference.expected}, got ${difference.actual}`;
  const { newlyFailing = [], noLongerFailing = [] } = difference;
  if (newlyFailing.length > 0 || noLongerFailing.length > 0) {
    return [
      `${head} with other failed assertions than the table pins`,
      ...newlyFailing.map((name) => `      now failing: ${name}`),
      ...noLongerFailing.map((name) => `      no longer failing: ${name}`),
    ].join("\n");
  }
  return `${head}${difference.error ? ` (${difference.error.split("\n")[0]})` : ""}`;
};

/** A suite ready to run: its table, and the checkout `prepare` returned. */
interface Prepared {
  suite: Suite;
  table: ExpectedTable;
  suiteDir: string;
}

/** Why a suite that failed to prepare is skipped under `--suite all`; any other failure is thrown. */
const skipReason = (error: unknown, skipUnavailable: boolean): string => {
  if (skipUnavailable && error instanceof SuiteUnavailableError) {
    return error.message;
  }
  throw error;
};

/**
 * Prepares every selected suite before any of them runs, so a missing client is known up front.
 * With `skipUnavailable` (`--suite all`), a suite that cannot run here is skipped and named in
 * `skipped`; otherwise its SuiteUnavailableError ends the run.
 */
const prepareSuites = async (
  suites: Suite[],
  skipUnavailable: boolean
): Promise<{ ready: Prepared[]; skipped: string[] }> => {
  const ready: Prepared[] = [];
  const skipped: string[] = [];
  for (const suite of suites) {
    const table = parseTable(await readFile(suite.tablePath, "utf-8"));
    try {
      ready.push({ suite, suiteDir: await suite.prepare(table), table });
    } catch (error) {
      const reason = skipReason(error, skipUnavailable);
      log(`SKIPPING ${suite.name}: ${reason}`);
      skipped.push(`${suite.name} SKIPPED: ${reason}`);
    }
  }
  return { ready, skipped };
};

const reportTable = (
  tableName: string,
  table: ExpectedTable,
  differences: [string, Difference][],
  update: boolean
): number => {
  const pending = untriaged(table);
  if (pending.length > 0) {
    log(
      `${pending.length} non-passing entries still need a reason in ${tableName}:\n${pending
        .map((entry) => `  ${entry}`)
        .join("\n")}`
    );
  }
  if (differences.length > 0) {
    log(
      `${differences.length} results differ from ${tableName} (a newly passing test means the table needs updating):\n${differences
        .map(([label, difference]) => describeDifference(label, difference))
        .join("\n")}`
    );
  } else if (!update) {
    log(`All results match ${tableName}.`);
  }
  return differences.length + pending.length;
};

/**
 * Writes a full run's results into the table: the mode's pins on the local target, the target's
 * overrides of them elsewhere.
 */
const updateTable = (
  table: ExpectedTable,
  target: Target,
  mode: Mode,
  results: Map<string, ActualResult>
): void => {
  if (target === "local") {
    table.modes[mode] = updateMode(table.modes[mode] ?? {}, results);
    return;
  }
  table.targets ??= {};
  table.targets[target] ??= {};
  const byMode = table.targets[target];
  byMode[mode] = updateOverrides(
    table.modes[mode] ?? {},
    byMode[mode] ?? {},
    results
  );
};

/** The asked-for modes the suite runs in, each of its own when none was asked; throws for none. */
const modesFor = (suite: Suite, modes: Mode[] | undefined): Mode[] => {
  const { modes: own = MODES } = suite;
  const chosen = modes?.filter((mode) => own.includes(mode)) ?? [...own];
  if (chosen.length === 0) {
    throw new Error(`${suite.name} runs only under ${own.join(", ")}`);
  }
  return chosen;
};

/** Runs one suite in each mode; returns the number of differences and untriaged entries. */
const runSuite = async (
  { suite, suiteDir, table }: Prepared,
  modes: Mode[] | undefined,
  filter: string | undefined,
  update: boolean,
  staging: OpenStaging | undefined
): Promise<number> => {
  const target: Target = staging === undefined ? "local" : "staging";
  const differences: [string, Difference][] = [];
  for (const mode of modesFor(suite, modes)) {
    const label = `[${suite.name} ${mode}${staging === undefined ? "" : " staging"}]`;
    const results = await runMode(suite, mode, suiteDir, filter, staging);
    if (results.size === 0) {
      throw new Error(`${label} no tests ran; check --filter`);
    }
    summarize(label, results);
    if (update) {
      updateTable(table, target, mode, results);
      continue;
    }
    const expected = expectedFor(table, target, mode);
    for (const difference of compareMode(
      expected,
      results,
      filter !== undefined
    )) {
      differences.push([label, difference]);
    }
  }
  const tableName = `expected/${path.basename(suite.tablePath)}`;
  if (update) {
    await writeFile(suite.tablePath, formatTable(table));
    log(`Wrote ${tableName}.`);
  }
  return reportTable(tableName, table, differences, update);
};

const OPTIONS = {
  "fetch-bulwark": { type: "boolean" },
  filter: { type: "string" },
  help: { type: "boolean" },
  "lock-perl": { type: "boolean" },
  mode: { type: "string" },
  serve: { type: "boolean" },
  suite: { type: "string" },
  target: { type: "string" },
  update: { type: "boolean" },
} as const;

type Options = ReturnType<
  typeof parseArgs<{ options: typeof OPTIONS }>
>["values"];

const suiteName = (values: Options): string => values.suite ?? "jmapio";

const targetOf = (values: Options): Target =>
  (values.target ?? "local") as Target;

/** Whether the arguments name a known suite and, if any, a known mode and target. */
const knownSelection = (values: Options): boolean =>
  SUITES[suiteName(values)] !== undefined &&
  (values.mode === undefined ||
    [...MODES, ...IMAP_MODES].includes(values.mode as Mode)) &&
  TARGETS.includes(targetOf(values));

/** What is wrong with the arguments for a run, if anything. */
const argumentProblem = (values: Options): string | undefined => {
  if (!knownSelection(values)) {
    return usage;
  }
  return values.update && values.filter
    ? "--update needs a full run; drop --filter."
    : undefined;
};

/** `--mode`'s one mode; none asked means each suite's own. */
const modesOf = (values: Options): Mode[] | undefined =>
  values.mode ? [values.mode as Mode] : undefined;

/** The modes staging Users are made for: each one a ready suite runs in. */
const stagingModes = (ready: Prepared[], values: Options): Mode[] => [
  ...new Set(ready.flatMap(({ suite }) => modesFor(suite, modesOf(values)))),
];

const summaryLine = (suite: Suite, problems: number): string =>
  `${suite.name}: ${problems === 0 ? "matches" : `${problems} differences or untriaged entries`}`;

/**
 * The selected suites that can run on the target. Off the local target, a suite that cannot run
 * there is skipped under `--suite all`, with why, and ends the run when asked for by name.
 */
const suitesFor = (values: Options): { suites: Suite[]; skipped: string[] } => {
  const selected = SUITES[suiteName(values)] ?? [];
  if (targetOf(values) === "local") {
    return { skipped: [], suites: selected };
  }
  const skipped: string[] = [];
  const suites = selected.filter((suite) => {
    if (suite.stagingUnsupported === undefined) {
      return true;
    }
    if (suiteName(values) !== "all") {
      throw new SuiteUnavailableError(
        `${suite.name} does not run against staging: ${suite.stagingUnsupported}`
      );
    }
    log(`SKIPPING ${suite.name} on staging: ${suite.stagingUnsupported}`);
    skipped.push(
      `${suite.name} SKIPPED on staging: ${suite.stagingUnsupported}`
    );
    return false;
  });
  return { skipped, suites };
};

const describeFailure = (error: unknown): string => {
  // A suite asked for by name that cannot run here: its message says what to install.
  if (error instanceof SuiteUnavailableError) {
    return `Cannot run: ${error.message}`;
  }
  return error instanceof Error
    ? (error.stack ?? error.message)
    : String(error);
};

const firstLine = (error: unknown): string =>
  (error instanceof Error ? error.message : String(error)).split("\n")[0] ?? "";

/** A staging run in progress: the connection, and the Users made for it. */
interface OpenStaging {
  staging: Staging;
  run: StagingRun;
}

/**
 * The end of a staging run: erases its Users and revokes its suite credential, and names whatever
 * it could not, as problems. Memoised, so the Ctrl-C handler and the run's own `finally` share one
 * cleanup instead of racing two.
 */
const stagingCloser = (staging: Staging): (() => Promise<string[]>) => {
  let closing: Promise<string[]> | undefined;
  const close = async (): Promise<string[]> => {
    let left: string[];
    try {
      left = await cleanupStaging(staging);
    } finally {
      // Each mode deletes its own as it ends; this also covers a mode Ctrl-C cut short.
      await Promise.all(
        Object.values(SUITES)
          .flat()
          .flatMap((suite) =>
            MODES.map((mode) => removeCredentials(suite, mode))
          )
      );
    }
    if (left.length === 0) {
      log(
        `staging: every User, Account, Address and app password of ${staging.prefix} is gone`
      );
      return [];
    }
    log(
      `staging: cleanup left ${left.length} behind:\n${left.map((line) => `  ${line}`).join("\n")}`
    );
    return [
      `staging cleanup left ${left.length} of ${staging.prefix} behind: ${left.join("; ")}`,
    ];
  };
  return () => {
    closing ??= close();
    return closing;
  };
};

/** Runs the selected suites, every one prepared first; returns the exit code. */
const runSuites = async (values: Options): Promise<number> => {
  const { skipped: offTarget, suites } = suitesFor(values);
  const { ready, skipped } = await prepareSuites(
    suites,
    suiteName(values) === "all"
  );
  const summary: string[] = [];
  let problems = 0;
  let failed = false;
  let close: (() => Promise<string[]>) | undefined;
  let staging: OpenStaging | undefined;
  try {
    if (targetOf(values) === "staging" && ready.length > 0) {
      // Connecting refuses a server that is not staging before anything is made, then sweeps what
      // earlier runs left. The cleanup is registered with the Ctrl-C handlers before any User is made.
      const connected = await connectStaging();
      log(
        `staging: ${connected.server.origin}, Domain ${connected.domain.name}, run prefix ${connected.prefix}`
      );
      log(`staging: ${connected.swept}`);
      summary.push(`staging ${connected.swept}`);
      const closer = stagingCloser(connected);
      close = closer;
      cleanups.add(async () => {
        await closer();
      });
      const run = await prepareStaging(connected, stagingModes(ready, values));
      log(`staging: ${run.probe}`);
      summary.push(`staging ${run.probe}`);
      staging = { run, staging: connected };
    }
    for (const prepared of ready) {
      stopIfSignalled();
      const count = await runSuite(
        prepared,
        modesOf(values),
        values.filter,
        values.update === true,
        staging
      );
      summary.push(summaryLine(prepared.suite, count));
      problems += count;
    }
  } catch (error) {
    // Logged before the summary, so the summary stays the last thing printed.
    log(describeFailure(error));
    summary.push(`STOPPED: ${firstLine(error)}`);
    failed = true;
  } finally {
    if (close) {
      try {
        const left = await close();
        summary.push(...left);
        problems += left.length;
      } catch (error) {
        // The summary is still printed, with the failure, so nightly's summary shows it.
        log(describeFailure(error));
        summary.push(`STOPPED: staging cleanup failed: ${firstLine(error)}`);
        failed = true;
      }
      cleanups.clear();
    }
  }
  // Each suite's outcome, and each one `--suite all` skipped, with why.
  log(
    `Summary:\n${[...summary, ...offTarget, ...skipped].map((line) => `  ${line}`).join("\n")}`
  );
  if (failed) {
    return 2;
  }
  return problems > 0 ? 1 : 0;
};

/** The ports `--serve` listens on, as the client checklists name them. */
const SERVE_PORTS = { imap: 1993, submission: 1465 } as const;

/**
 * `--serve`: `wrangler dev` seeded, with IMAP and SMTP on and the mail bridge on the checklists'
 * ports, until Ctrl-C (whose handler stops it all).
 */
const serve = async (): Promise<never> => {
  const dir = path.join(CACHE_DIR, "serve");
  await rm(dir, { force: true, recursive: true });
  await mkdir(dir, { recursive: true });
  const stack = createStack();
  const { bridge, fixtures, server, tls } = await startLocal(
    smtp,
    "basic",
    "[serve]",
    dir,
    stack
  );
  await enableMail(server, fixtures, { "imap.enabled": true });
  for (const [service, port] of Object.entries(SERVE_PORTS)) {
    const listener = (bridge as MailBridge).listen(
      service as keyof typeof SERVE_PORTS,
      port
    );
    stack.add(() => Promise.resolve(listener.stop()));
  }
  const { primary, secondary } = fixtures;
  log(
    [
      `IMAP on 127.0.0.1:${SERVE_PORTS.imap} and submission on 127.0.0.1:${SERVE_PORTS.submission}, implicit TLS.`,
      `Trust this CA in the client (or the system keychain) for the run: ${tls.caPath}`,
      `JMAP and the admin API: ${server.origin}`,
      ...[primary, secondary].map(
        (user) => `  ${user.address}  app password ${user.appPassword}`
      ),
      `The Operator's app password: ${fixtures.operator.appPassword}`,
      "Sent mail goes only to Miniflare's send_email stub, which lists each message in the wrangler log.",
      "Ctrl-C stops the server and the bridge.",
    ].join("\n")
  );
  // oxlint-disable-next-line promise/avoid-new -- runs until the signal handler exits
  return new Promise<never>(() => {
    // Never settled: the signal handler stops everything and exits.
  });
};

/** The flags that run a tool instead of suites; `--serve` runs until Ctrl-C. */
const TOOLS = {
  "fetch-bulwark": fetchBulwark,
  "lock-perl": lockFastmailPerl,
  serve,
} as const;

/** Runs `--lock-perl`, `--fetch-bulwark` or `--serve` when asked for; returns whether one ran. */
const runTool = async (values: Options): Promise<boolean> => {
  const name = (Object.keys(TOOLS) as (keyof typeof TOOLS)[]).find(
    (key) => values[key]
  );
  if (name === undefined) {
    return false;
  }
  await TOOLS[name]();
  return true;
};

const main = async (): Promise<number> => {
  const { values } = parseArgs({
    allowPositionals: false,
    args: Bun.argv.slice(2),
    options: OPTIONS,
    strict: true,
  });
  if (values.help) {
    log(usage);
    return 0;
  }
  if (await runTool(values)) {
    return 0;
  }
  const problem = argumentProblem(values);
  if (problem !== undefined) {
    log(problem);
    return 2;
  }
  return runSuites(values);
};

const shutdown = async () => {
  await Promise.allSettled([...cleanups].map((cleanup) => cleanup()));
};

// SIGTERM (a supervisor or `kill`) stops the client and wrangler dev the same way Ctrl-C does.
for (const [signal, code] of [
  ["SIGINT", 130],
  ["SIGTERM", 143],
] as const) {
  process.on(signal, async () => {
    stopNewWork();
    await shutdown();
    process.exit(code);
  });
}

try {
  process.exitCode = await main();
} catch (error) {
  log(describeFailure(error));
  await shutdown();
  process.exitCode = 2;
}
