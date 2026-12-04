#!/usr/bin/env bun
// Tier 4's nightly entry point: the Tier 2 guard tests with a fresh seed, the
// conformance suites against staging, ImapTest against staging's public mail host, then the workerd benches against their baseline. Every step
// runs even when an earlier one failed. Writes `.conformance/nightly/<time>/summary.txt` and each
// step's output beside it, and exits 1 when any step did not exit 0 or could not start. SIGINT or
// SIGTERM is forwarded to the running step, which is awaited (the staging harness cleans up); the
// rest are skipped, the summary says the run was interrupted, and it exits 130 or 143. It is not
// scheduled here.
//
//   bun run nightly
//
// GUARD_SEED fixes the seed instead of drawing one; GUARD_RUNS sets the node:sqlite guard's runs
// (default 1000 here, 150 in `bun run test`). Either, when set and not empty, must be an integer
// (else exit 2); an empty one counts as unset.
// See README.md, "The nightly run".
import { randomInt } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";

import { exitCodeOf, nightlyRunner } from "./nightly-steps";
import type { Step } from "./nightly-steps";
import { CACHE_DIR } from "./paths";

const ROOT = path.resolve(import.meta.dirname, "../../..");
const NIGHTLY_GUARD_RUNS = "1000";
const INTEGER = /^\d+$/u;

/** The conformance harness's own summary (each suite's outcome, the probe, the cleanup), indented. */
const harnessSummary = async (dir: string, step: string): Promise<string[]> => {
  const text = await readFile(path.join(dir, `${step}.log`), "utf-8").catch(
    () => ""
  );
  const at = text.lastIndexOf("\nSummary:\n");
  return at === -1
    ? []
    : text
        .slice(at + "\nSummary:\n".length)
        .split("\n")
        .filter((line) => line.startsWith("  "));
};

/**
 * GUARD_SEED and GUARD_RUNS, when set, must be integers, so a typo never runs a silent default. An
 * empty one counts as unset, as in the guard tests (`guardSeed`).
 */
const guardProblem = (): string | undefined => {
  for (const name of ["GUARD_SEED", "GUARD_RUNS"]) {
    const value = process.env[name] || undefined;
    if (value !== undefined && !INTEGER.test(value)) {
      return `${name} must be a non-negative integer, not ${JSON.stringify(value)}`;
    }
  }
  return undefined;
};

const main = async (): Promise<number> => {
  const problem = guardProblem();
  if (problem !== undefined) {
    process.stderr.write(`${problem}\n`);
    return 2;
  }
  const started = new Date();
  const dir = path.join(
    CACHE_DIR,
    "nightly",
    started.toISOString().replaceAll(":", "-")
  );
  await mkdir(dir, { recursive: true });
  // A fresh seed each night (Tier 2), printed on failure so it can be replayed.
  const seed = process.env.GUARD_SEED || String(randomInt(1, 2 ** 31));
  const steps: Step[] = [
    {
      command: [
        "bunx",
        "vitest",
        "run",
        "--project",
        "fast",
        "--project",
        "store-workers",
        "packages/store/test/guard.test.ts",
        "test/workerd/guard.test.ts",
      ],
      env: {
        GUARD_RUNS: process.env.GUARD_RUNS || NIGHTLY_GUARD_RUNS,
        GUARD_SEED: seed,
      },
      name: "guard",
      onFailure: `replay with GUARD_SEED=${seed}`,
    },
    {
      command: [
        "bun",
        "packages/conformance/src/cli.ts",
        "--suite",
        "all",
        "--target",
        "staging",
      ],
      details: () => harnessSummary(dir, "staging"),
      name: "staging",
    },
    // `--suite all` leaves ImapTest out (it runs only when named), so it is a step of its own.
    {
      command: [
        "bun",
        "packages/conformance/src/cli.ts",
        "--suite",
        "imaptest",
        "--target",
        "staging",
      ],
      details: () => harnessSummary(dir, "imaptest"),
      name: "imaptest",
    },
    { command: ["bun", "run", "bench:all"], name: "bench" },
  ];
  const runner = nightlyRunner({ cwd: ROOT, dir });
  // Ctrl-C or a scheduler's SIGTERM stops the running step through its own handler (the staging
  // harness then cleans up), and the summary still gets written.
  for (const signal of ["SIGINT", "SIGTERM"] as const) {
    process.on(signal, () => {
      process.stderr.write(
        `\nnightly: ${signal}; stopping the running step and skipping the rest\n`
      );
      runner.interrupt(signal);
    });
  }
  const result = await runner.run(steps);
  const outcome =
    result.interrupted === undefined
      ? `${result.failed === 0 ? "all steps passed" : `${result.failed} of ${steps.length} steps failed`}`
      : `INTERRUPTED by ${result.interrupted}`;
  const lines = [
    `cubby nightly, started ${started.toISOString()}`,
    `guard seed ${seed}`,
    ...result.lines,
    `finished ${new Date().toISOString()}: ${outcome}`,
  ];
  const summary = path.join(dir, "summary.txt");
  await writeFile(summary, `${lines.join("\n")}\n`);
  process.stderr.write(`\n${lines.join("\n")}\nSummary: ${summary}\n`);
  return exitCodeOf(result);
};

process.exitCode = await main();
