// jmapio/jmap-test-suite (Node): built with `npm ci` from our lockfile, given a config file for the seeded primary and
// secondary Users, and run with `src/smee-shim.mjs` preloaded so its push tests use the local relay.
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";

import { runEnv } from "./env";
import type { Fixtures } from "./seed";
import { checkoutSuite, log, must } from "./suite";
import type { RunContext, Suite } from "./suite";
import { isOutcome } from "./table";
import type { ActualResult } from "./table";

const SHIM_PATH = path.resolve(import.meta.dir, "smee-shim.mjs");
const BUILD_MARKER = ".cubby-build";
/** The suite's npm dependencies, pinned with integrity hashes (the suite commits no lockfile). */
const LOCKFILE = path.resolve(import.meta.dir, "../jmapio/package-lock.json");

const sha256 = (text: string) =>
  createHash("sha256").update(text).digest("hex");

interface Report {
  results: {
    testId: string;
    status: unknown;
    required: boolean;
    error?: string;
  }[];
}

/**
 * Clones and pins the suite (`CUBBY_JMAPIO_DIR` overrides), and builds it with `npm ci` from our
 * lockfile when its commit or the lockfile changes.
 */
const prepare: Suite["prepare"] = async (table) => {
  const { dir, head } = await checkoutSuite(
    table,
    "CUBBY_JMAPIO_DIR",
    "jmap-test-suite"
  );
  const marker = path.join(dir, BUILD_MARKER);
  const built = await readFile(marker, "utf-8").catch(() => "");
  const lock = await readFile(LOCKFILE, "utf-8");
  const wanted = `${head} ${sha256(lock)}`;
  if (built.trim() !== wanted || !existsSync(path.join(dir, "dist/cli.js"))) {
    log(`Building jmapio/jmap-test-suite at ${head}...`);
    // The suite commits no package-lock.json, so ours goes in its place and `npm ci` installs
    // exactly what it names, checking each package's integrity hash.
    if ((await must(["git", "ls-files", "package-lock.json"], dir)) === "") {
      await writeFile(path.join(dir, "package-lock.json"), lock);
    } else {
      log(
        `WARNING: ${dir} commits its own package-lock.json; using it instead of ${LOCKFILE}.`
      );
    }
    await must(
      ["npm", "ci", "--no-audit", "--no-fund", "--ignore-scripts"],
      dir
    );
    await must(["npm", "run", "build"], dir);
    await writeFile(marker, `${wanted}\n`);
  }
  return dir;
};

const credentials = (user: Fixtures["primary"]) => ({
  password: user.appPassword,
  username: user.address,
});

/** Runs the suite with `-f` against the seeded server and reads its JSON report. */
const run: Suite["run"] = async (context: RunContext) => {
  const {
    dir,
    filter,
    fixtures,
    mode,
    relayUrl,
    server,
    suiteDir,
    target,
    tls,
  } = context;
  const configPath = path.join(dir, "jmapio-config.json");
  await writeFile(
    configPath,
    JSON.stringify({
      authMethod: mode,
      serverInfo:
        target === "local" ? "cubby (wrangler dev)" : `cubby (${target})`,
      sessionUrl: `${server.origin}/.well-known/jmap`,
      timeout: 30_000,
      users: {
        primary: credentials(fixtures.primary),
        secondary: credentials(fixtures.secondary),
      },
      verbose: false,
    }),
    { mode: 0o600 }
  );
  const reportPath = path.join(dir, "report.json");
  const child = Bun.spawn(
    [
      "node",
      "--import",
      SHIM_PATH,
      "dist/cli.js",
      "-c",
      configPath,
      "-f",
      "--fail-only",
      "-o",
      reportPath,
      ...(filter ? ["--filter", filter] : []),
    ],
    {
      cwd: suiteDir,
      env: runEnv({
        // No relay is reachable from a deployed Worker: the shim then refuses the suite's channel,
        // so its push callback tests skip instead of posting to the public smee.io.
        CUBBY_PUSH_RELAY_URL: relayUrl ?? "none",
        NODE_EXTRA_CA_CERTS: tls.caPath,
      }),
      stderr: "inherit",
      stdin: "ignore",
      stdout: "inherit",
    }
  );
  // Stopped with the run on Ctrl-C or SIGTERM, so the suite does not keep working against the server.
  context.track(async () => {
    child.kill("SIGTERM");
    await child.exited;
  });
  const code = await child.exited;
  if (code === 2 || !existsSync(reportPath)) {
    throw new Error(`[jmapio ${mode}] the suite failed to run (exit ${code})`);
  }
  const report = JSON.parse(await readFile(reportPath, "utf-8")) as Report;
  const results = new Map<string, ActualResult>();
  for (const result of report.results) {
    if (!isOutcome(result.status)) {
      throw new Error(`Unknown status for ${result.testId}`);
    }
    results.set(result.testId, {
      required: result.required,
      status: result.status,
      ...(result.error ? { error: result.error } : {}),
      // A jmapio test stops at its first failed assertion and reports only that one's message.
      ...(result.status === "fail" ? { failures: [result.error ?? ""] } : {}),
    });
  }
  return results;
};

export const jmapio: Suite = {
  credentialFiles: ["jmapio-config.json"],
  name: "jmapio",
  needsEdge: false,
  needsRelay: true,
  prepare,
  run,
  tablePath: path.resolve(import.meta.dir, "../expected/jmapio.json"),
};
