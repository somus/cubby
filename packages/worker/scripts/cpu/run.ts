// Host CPU profile of the delivery and JMAP read paths: bundles profile.ts for Node and runs one
// scenario on it, `bun packages/worker/scripts/cpu/run.ts <parse|deliver|read>`. Node runs it, not
// Bun: V8 is the engine workerd runs, and node:sqlite backs the store. Times printed are host
// time, which a Durable Object cannot show (Date.now() advances only across I/O); they are for
// finding where CPU goes, never for assertions.
//
//   PROFILE=<file.cpuprofile>  a CPU profile of the measured part, read with summarize.ts
//   SEED=<Emails>              Emails in the Account before measuring (20000)
//   ROUNDS=<n>                 repetitions of each case (20)
//   ONLY=<message,...>         corpus messages to use (corpus.ts names)
//   CASES=<prefix,...>         read cases to run, by label prefix
//   SQL_TIMING=1               host time per SQL statement, which a profile shows only as native
//   BAYES_READY=1              a trained Bayes model, so delivery classifies
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import path from "node:path";

const out = path.join(tmpdir(), "cubby-cpu-profile.mjs");
const run = (command: string, args: string[]): number =>
  spawnSync(command, args, { stdio: "inherit" }).status ?? 1;

const built = run("bun", [
  "build",
  path.join(import.meta.dirname, "profile.ts"),
  "--target=node",
  "--format=esm",
  "--external=node:*",
  `--outfile=${out}`,
]);
process.exitCode =
  built === 0
    ? run("node", ["--no-warnings", out, ...process.argv.slice(2)])
    : built;
