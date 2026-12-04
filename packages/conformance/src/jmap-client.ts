// Interop run through Stalwart's Rust JMAP client library, jmap-client (Apache-2.0 OR MIT), from
// crates.io at the exact version pinned in `interop/jmap-client/Cargo.toml`. Our own crate drives
// the library over HTTP and RFC 8887 WebSocket and prints one JSON line per named check.
import { readFile } from "node:fs/promises";
import path from "node:path";

import { runEnv, toolEnv } from "./env";
import { CACHE_DIR } from "./paths";
import { log, must } from "./suite";
import type { Suite } from "./suite";
import { isOutcome } from "./table";
import type { ActualResult } from "./table";

const CRATE_DIR = path.resolve(import.meta.dir, "../interop/jmap-client");
const TARGET_DIR = path.join(CACHE_DIR, "interop-target");
const BINARY = path.join(TARGET_DIR, "debug", "cubby-jmap-client-interop");
const RUN_TIMEOUT_MS = 600_000;

interface CargoMetadata {
  packages: { name: string; version: string; manifest_path: string }[];
}

interface Line {
  id?: unknown;
  status?: unknown;
  error?: unknown;
  note?: unknown;
}

const cargo = (args: string[]) =>
  must(
    ["cargo", ...args],
    CRATE_DIR,
    toolEnv({ CARGO_TARGET_DIR: TARGET_DIR })
  );

/**
 * Builds the crate with `--locked` into `.conformance/interop-target`, and checks that the
 * jmap-client source cargo resolved was published from the commit the table pins.
 */
const prepare: Suite["prepare"] = async (table) => {
  log("Building packages/conformance/interop/jmap-client...");
  await cargo(["build", "--locked", "--quiet"]);
  const metadata = JSON.parse(
    await cargo(["metadata", "--locked", "--format-version", "1"])
  ) as CargoMetadata;
  const library = metadata.packages.find((pkg) => pkg.name === "jmap-client");
  if (!library) {
    throw new Error("cargo metadata does not list jmap-client");
  }
  const vcsInfo = await readFile(
    path.join(path.dirname(library.manifest_path), ".cargo_vcs_info.json"),
    "utf-8"
  ).catch(() => "{}");
  const commit = (JSON.parse(vcsInfo) as { git?: { sha1?: string } }).git?.sha1;
  if (commit !== table.commit) {
    log(
      `WARNING: jmap-client ${library.version} was published from ${commit ?? "an unknown commit"}, but the table is pinned to ${table.commit}; differences may come from the library.`
    );
  }
  return CRATE_DIR;
};

/** Parses the crate's output: check lines become results, note lines go to the log. */
const parseLines = (
  stdout: string,
  label: string
): Map<string, ActualResult> => {
  const results = new Map<string, ActualResult>();
  for (const text of stdout.split("\n")) {
    if (!text.startsWith("{")) {
      continue;
    }
    const line = JSON.parse(text) as Line;
    if (typeof line.note === "string") {
      log(`${label} note: ${line.note}`);
      continue;
    }
    if (typeof line.id !== "string" || !isOutcome(line.status)) {
      throw new Error(`${label} unexpected output line: ${text}`);
    }
    const error = typeof line.error === "string" ? line.error : undefined;
    results.set(line.id, {
      required: true,
      status: line.status,
      ...(error === undefined ? {} : { error }),
      // Each check stops at its first failed step and reports only that one's error.
      ...(line.status === "fail" ? { failures: [error ?? ""] } : {}),
    });
  }
  return results;
};

const run: Suite["run"] = async (context) => {
  const { dir, filter, fixtures, mode, server, tls } = context;
  const label = `[jmap-client ${mode}]`;
  const child = Bun.spawn([BINARY], {
    cwd: dir,
    env: runEnv({
      CUBBY_INTEROP_AUTH: mode,
      CUBBY_INTEROP_CA_FILE: tls.caPath,
      CUBBY_INTEROP_PASSWORD: fixtures.primary.appPassword,
      CUBBY_INTEROP_SESSION_URL: `${server.origin}/.well-known/jmap`,
      CUBBY_INTEROP_USERNAME: fixtures.primary.address,
    }),
    stderr: "inherit",
    stdin: "ignore",
    stdout: "pipe",
  });
  const timer = setTimeout(() => child.kill("SIGKILL"), RUN_TIMEOUT_MS);
  const [code, stdout] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
  ]);
  clearTimeout(timer);
  await Bun.write(path.join(dir, "jmap-client.jsonl"), stdout);
  const results = parseLines(stdout, label);
  if (code !== 0 || results.size === 0) {
    throw new Error(`${label} the interop crate failed to run (exit ${code})`);
  }
  const glob = filter === undefined ? undefined : new Bun.Glob(filter);
  return new Map(
    [...results].filter(([id]) => glob === undefined || glob.match(id))
  );
};

export const jmapClient: Suite = {
  name: "jmap-client",
  needsEdge: false,
  needsRelay: false,
  prepare,
  run,
  stagingUnsupported:
    "not wired for a deployed target yet, and not tried against one",
  tablePath: path.resolve(import.meta.dir, "../expected/jmap-client.json"),
};
