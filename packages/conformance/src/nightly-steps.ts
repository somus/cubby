// The nightly run's step runner (src/nightly.ts): each step a child process, its output to the
// terminal and a log file, its outcome a summary line. A signal stops the run: it is forwarded to
// the running step, which is awaited, and the steps after it are skipped. Written on
// `node:child_process` so the tests can run it under Node.
/* oxlint-disable no-await-in-loop -- the steps run one after another */
import { spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { once } from "node:events";
import { createWriteStream } from "node:fs";
import path from "node:path";
import { finished } from "node:stream/promises";

export interface Step {
  name: string;
  command: string[];
  env?: Record<string, string>;
  /** A line for the summary when the step failed, beside its exit code. */
  onFailure?: string;
  /** Lines the summary takes from the step's own output, after its result line. */
  details?: () => Promise<string[]>;
}

/** How one step ended: its exit code, the signal that ended it, or why it could not start. */
interface Ended {
  code: number | null;
  signal: NodeJS.Signals | null;
  spawnError?: string;
}

export interface NightlyResult {
  /** One line per step (and its details), in order. */
  lines: string[];
  failed: number;
  /** The signal that stopped the run, if one did. */
  interrupted: NodeJS.Signals | undefined;
}

const SIGNAL_CODES: Partial<Record<NodeJS.Signals, number>> = {
  SIGINT: 130,
  SIGTERM: 143,
};

/** The exit code for a run: 128 plus the signal's number when one stopped it, 1 when a step failed. */
export const exitCodeOf = (result: NightlyResult): number => {
  if (result.interrupted !== undefined) {
    return SIGNAL_CODES[result.interrupted] ?? 1;
  }
  return result.failed === 0 ? 0 : 1;
};

const describeEnd = (ended: Ended): string => {
  if (ended.spawnError !== undefined) {
    return `FAILED (could not start: ${ended.spawnError})`;
  }
  return ended.code === 0
    ? "ok"
    : `FAILED (${ended.signal ?? `exit ${ended.code}`})`;
};

const signalGroup = (child: ChildProcess, signal: NodeJS.Signals) => {
  if (child.pid === undefined) {
    return;
  }
  try {
    process.kill(-child.pid, signal);
  } catch {
    // The group has gone already.
  }
};

/** Whether the step's own process has ended (its output may still be held open by others). */
const leaderEnded = (child: ChildProcess) =>
  child.exitCode !== null || child.signalCode !== null;

/**
 * Runs steps one after another, each even when an earlier one failed, until a signal arrives
 * (`interrupt`). Each step runs in its own process group, so a signal reaches it once, from here,
 * together with the processes it started.
 */
export const nightlyRunner = (options: {
  cwd: string;
  dir: string;
  /** Where a step's output is echoed besides its log; the terminal by default. */
  echo?: { stdout: NodeJS.WritableStream; stderr: NodeJS.WritableStream };
}) => {
  const echo = options.echo ?? {
    stderr: process.stderr,
    stdout: process.stdout,
  };
  let current: ChildProcess | undefined;
  let interrupted: NodeJS.Signals | undefined;

  /**
   * Signals the running step's whole process group, until the step has closed its output: a
   * process it started may still hold the pipe after the step itself exited. Once the step itself
   * has ended, what is left in its group is told to stop with SIGTERM too, since a backgrounded
   * process ignores SIGINT.
   */
  const forward = (signal: NodeJS.Signals) => {
    if (current === undefined) {
      return;
    }
    signalGroup(current, signal);
    if (leaderEnded(current) && signal !== "SIGTERM") {
      signalGroup(current, "SIGTERM");
    }
  };

  const runStep = async (step: Step): Promise<Ended> => {
    const log = createWriteStream(path.join(options.dir, `${step.name}.log`));
    echo.stderr.write(`\n== ${step.name}: ${step.command.join(" ")}\n`);
    const [command = "", ...args] = step.command;
    const child = spawn(command, args, {
      cwd: options.cwd,
      detached: true,
      env: { ...process.env, ...step.env },
      stdio: ["ignore", "pipe", "pipe"],
    });
    current = child;
    // A step that ends after a signal leaves nothing of its group running.
    child.once("exit", () => {
      if (interrupted !== undefined) {
        signalGroup(child, "SIGTERM");
      }
    });
    child.stdout.on("data", (chunk: Buffer) => {
      echo.stdout.write(chunk);
      log.write(chunk);
    });
    child.stderr.on("data", (chunk: Buffer) => {
      echo.stderr.write(chunk);
      log.write(chunk);
    });
    let ended: Ended;
    try {
      // Rejects with the spawn error when the command cannot start.
      const [code, signal] = (await once(child, "close")) as [
        number | null,
        NodeJS.Signals | null,
      ];
      ended = { code, signal };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      log.write(`could not start: ${message}\n`);
      ended = { code: null, signal: null, spawnError: message };
    }
    current = undefined;
    log.end();
    await finished(log);
    return ended;
  };

  return {
    /** Stops the run: forwards `signal` to the running step and skips the steps after it. */
    interrupt: (signal: NodeJS.Signals): void => {
      interrupted ??= signal;
      forward(signal);
    },
    run: async (steps: Step[]): Promise<NightlyResult> => {
      const lines: string[] = [];
      let failed = 0;
      for (const step of steps) {
        if (interrupted !== undefined) {
          lines.push(`${step.name}: skipped (interrupted by ${interrupted})`);
          continue;
        }
        const ended = await runStep(step);
        const ok = ended.code === 0 && ended.spawnError === undefined;
        failed += ok ? 0 : 1;
        const result =
          interrupted === undefined
            ? describeEnd(ended)
            : `interrupted by ${interrupted} (${describeEnd(ended)})`;
        const hint = !ok && step.onFailure ? `; ${step.onFailure}` : "";
        lines.push(
          `${step.name}: ${result}${hint} (log ${step.name}.log)`,
          ...((await step.details?.()) ?? [])
        );
      }
      return { failed, interrupted, lines };
    },
  };
};
