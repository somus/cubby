// Nightly benches: runs every opt-in workerd bench (store and worker *.bench.ts) at 250k Emails,
// writes what they report to .conformance/bench/<time>/results.json and compares it with
// packages/worker/bench-baseline.json. Counts (statements, rows read and written, R2 operations, a session's writes
// and their bytes) more than 5% above the baseline fail the run; time more than 20% and 10 ms above it is
// only a warning, since time is noisy.
// Bench files run one at a time so their timings do not compete.
//
//   bun run bench:all             run, write, compare; exit 1 on a regression or a failed bench
//   bun run bench:all --update    run, write, and make the results the new baseline
import { spawn } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

import { collect, compare } from "./bench-results";
import type { Baseline, Result } from "./bench-results";

const ROOT = path.join(import.meta.dirname, "../../..");
const BASELINE = path.join(import.meta.dirname, "../bench-baseline.json");
const CONFIGS = {
  store: "packages/store/vitest.bench.config.ts",
  worker: "packages/worker/vitest.bench.config.ts",
};
const EMAILS = "250000";

/** Runs one bench config, echoing its output, and returns the output and exit code. */
const runBenches = (config: string) =>
  // oxlint-disable-next-line promise/avoid-new -- wraps the child process's events
  new Promise<{ code: number | null; output: string }>((resolve, reject) => {
    const child = spawn(
      "bunx",
      ["vitest", "run", "--config", config, "--no-file-parallelism"],
      {
        cwd: ROOT,
        env: { ...process.env, BENCH_EMAILS: EMAILS, V8_BENCH_EMAILS: EMAILS },
        stdio: ["ignore", "pipe", "inherit"],
      }
    );
    let output = "";
    child.stdout.setEncoding("utf-8");
    child.stdout.on("data", (text: string) => {
      output += text;
      process.stdout.write(text);
    });
    child.on("error", reject);
    child.on("close", (code) => resolve({ code, output }));
  });

const directory = path.join(
  ROOT,
  ".conformance/bench",
  new Date().toISOString().replaceAll(":", "-")
);
mkdirSync(directory, { recursive: true });
const results: Record<string, Result> = {};
let failed = false;
for (const [name, config] of Object.entries(CONFIGS)) {
  // oxlint-disable-next-line no-await-in-loop -- the configs run one at a time, as benches must
  const { code, output } = await runBenches(config);
  writeFileSync(path.join(directory, `${name}.log`), output);
  Object.assign(results, collect(output));
  failed ||= code !== 0;
}
const current: Baseline = { emails: EMAILS, results };
writeFileSync(
  path.join(directory, "results.json"),
  `${JSON.stringify(current, null, 2)}\n`
);
console.log(`\nResults: ${path.join(directory, "results.json")}`);
if (failed) {
  console.error("A bench failed; see the logs beside the results.");
  process.exit(1);
}
if (process.argv.includes("--update")) {
  writeFileSync(BASELINE, `${JSON.stringify(current, null, 2)}\n`);
  console.log(`Baseline updated: ${BASELINE}`);
  process.exit(0);
}
const baseline = JSON.parse(readFileSync(BASELINE, "utf-8")) as Baseline;
const { regressions, warnings } = compare(baseline, results);
for (const line of warnings) {
  console.warn(`warning: ${line}`);
}
for (const line of regressions) {
  console.error(`regression: ${line}`);
}
console.log(
  `${Object.keys(results).length} cases, ${regressions.length} regressions, ${warnings.length} warnings`
);
process.exit(regressions.length > 0 ? 1 : 0);
