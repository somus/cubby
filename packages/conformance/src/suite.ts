import { existsSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import path from "node:path";

import { toolEnv } from "./env";
import type { MailBridge } from "./mail-bridge";
import { CACHE_DIR } from "./paths";
import type { Fixtures } from "./seed";
import type { DevServer } from "./server";
import type { ActualResult, ExpectedTable } from "./table";
import type { TlsFiles } from "./tls";

export const MODES = ["basic", "bearer"] as const;
/** The IMAP suite's runs: an IMAP4rev1 client, and one that sends `ENABLE IMAP4rev2`. */
export const IMAP_MODES = ["rev1", "rev2"] as const;
export type Mode = (typeof MODES)[number] | (typeof IMAP_MODES)[number];

/** Where the suites run: `wrangler dev` (Tier 3), or the deployed staging Worker (Tier 4). */
export const TARGETS = ["local", "staging"] as const;
export type Target = (typeof TARGETS)[number];

/**
 * Everything one suite run gets from the harness: a fresh, seeded server for one auth mode, or on
 * staging fresh Users on the deployed Worker.
 */
export interface RunContext {
  mode: Mode;
  target: Target;
  suiteDir: string;
  /** Per-run directory under `.conformance/run/`, for configs, reports and logs. */
  dir: string;
  filter: string | undefined;
  server: DevServer;
  fixtures: Fixtures;
  tls: TlsFiles;
  /** The push relay's base URL, when the suite asked for one. */
  relayUrl: string | undefined;
  /** The local mail bridge in front of `connect()`, when the suite asked for one. */
  bridge: MailBridge | undefined;
  /**
   * Registers a process the run started (a client) to be stopped with the server on Ctrl-C. The
   * run still stops it itself when it ends.
   */
  track: (stop: () => Promise<void>) => void;
  /** True once SIGINT or SIGTERM arrived: a suite starts no further test process. */
  stopping: () => boolean;
}

/** One conformance suite: where its table lives, how to get it ready, and how to run it. */
export interface Suite {
  name: string;
  tablePath: string;
  /** Whether the run needs the local push relay (`src/relay.ts`). */
  needsRelay: boolean;
  /** Whether clients reach the server through the edge stand-in (`src/edge.ts`). */
  needsEdge: boolean;
  /** Whether clients reach `connect()` through the local mail bridge (`src/mail-bridge.ts`). */
  needsBridge?: boolean;
  /** Worker variables a mode's `wrangler dev` gets beyond the generated secrets. */
  devVars?: (mode: Mode) => Record<string, string>;
  /** The modes the suite runs in, when not both auth modes. */
  modes?: readonly Mode[];
  /** Why the suite cannot run against the deployed staging Worker; absent when it can. */
  stagingUnsupported?: string;
  /**
   * Files the run writes into its directory that hold credentials. Off the local target they are
   * deleted when the mode ends, however it ends.
   */
  credentialFiles?: string[];
  /**
   * Returns the suite checkout, cloned, pinned and built as needed. Throws SuiteUnavailableError when
   * something only the Operator can install is missing (a client run's client).
   */
  prepare: (table: ExpectedTable) => Promise<string>;
  run: (context: RunContext) => Promise<Map<string, ActualResult>>;
}

/** A suite that cannot run on this machine, for a reason the Operator can fix (see `prepare`). */
export class SuiteUnavailableError extends Error {
  override name = "SuiteUnavailableError";
}

export const log = (line: string) => process.stderr.write(`${line}\n`);

/** A run's results kept to the ids `--filter`'s glob matches, or all of them without one. */
export const filtered = (
  results: Map<string, ActualResult>,
  filter: string | undefined
): Map<string, ActualResult> => {
  if (filter === undefined) {
    return results;
  }
  const glob = new Bun.Glob(filter);
  return new Map([...results].filter(([id]) => glob.match(id)));
};

const exec = async (
  command: string[],
  cwd: string,
  env: Record<string, string> = toolEnv()
): Promise<{ code: number; stdout: string }> => {
  const child = Bun.spawn(command, {
    cwd,
    env,
    stderr: "inherit",
    stdin: "ignore",
    stdout: "pipe",
  });
  const [code, stdout] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
  ]);
  return { code, stdout };
};

export const must = async (
  command: string[],
  cwd: string,
  env?: Record<string, string>
): Promise<string> => {
  const { code, stdout } = await exec(command, cwd, env);
  if (code !== 0) {
    throw new Error(`${command.join(" ")} failed with ${code}`);
  }
  return stdout.trim();
};

/**
 * The suite checkout: the directory named by `envVar` if set (used as is, with a warning when it
 * is not at the pinned commit), else a clone in `.conformance/<cacheName>` checked out at the
 * table's pinned commit. Nothing from a suite is ever committed here. Returns the directory and
 * its HEAD.
 */
export const checkoutSuite = async (
  table: ExpectedTable,
  envVar: string,
  cacheName: string
): Promise<{ dir: string; head: string }> => {
  const configured = process.env[envVar];
  const dir = configured
    ? path.resolve(configured)
    : path.join(CACHE_DIR, cacheName);
  if (!configured) {
    if (!existsSync(path.join(dir, ".git"))) {
      await mkdir(CACHE_DIR, { recursive: true });
      await must(["git", "clone", "--quiet", table.suite, dir], CACHE_DIR);
    }
    const head = await must(["git", "rev-parse", "HEAD"], dir);
    if (head !== table.commit) {
      const present = await exec(
        ["git", "cat-file", "-e", `${table.commit}^{commit}`],
        dir
      );
      if (present.code !== 0) {
        await must(["git", "fetch", "--quiet", "origin"], dir);
      }
      await must(["git", "checkout", "--quiet", "--detach", table.commit], dir);
    }
  }
  const head = await must(["git", "rev-parse", "HEAD"], dir);
  if (head !== table.commit) {
    log(
      `WARNING: ${dir} is at ${head}, but the table is pinned to ${table.commit}; differences may come from the suite.`
    );
  }
  return { dir, head };
};
