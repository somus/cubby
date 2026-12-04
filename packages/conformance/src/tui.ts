// Runs a terminal client (aerc, meli) on a pseudo-terminal through Bun's PTY support, keeps a
// screen model of what it draws, and records the raw output as a transcript for failure reports.
/* oxlint-disable no-await-in-loop -- the screen is polled one look at a time */
import { writeFile } from "node:fs/promises";

import { createScreen } from "./screen";

export interface TuiOptions {
  command: string[];
  cwd: string;
  env: Record<string, string>;
  /**
   * The raw output is written here when the client stops. The final screen goes to `<transcriptPath>.screen`, and the
   * screen at each `waitForScreen` timeout to `<transcriptPath>.timeout-<n>`.
   */
  transcriptPath: string;
  cols?: number;
  rows?: number;
}

/** A running terminal client. */
export interface Tui {
  /** Sends keystrokes, as typed. */
  write: (keys: string) => void;
  /** The current screen text. */
  screen: () => string;
  /** Waits until `test` holds for the screen; throws naming `what` with the screen on timeout. */
  waitForScreen: (
    test: (screen: string) => boolean,
    what: string,
    timeoutMs?: number
  ) => Promise<string>;
  /** Whether the process is still running. */
  running: () => boolean;
  stop: () => Promise<void>;
}

const COLS = 160;
const ROWS = 50;

export const startTui = (options: TuiOptions): Tui => {
  const { command, cwd, env, transcriptPath } = options;
  const cols = options.cols ?? COLS;
  const rows = options.rows ?? ROWS;
  const screen = createScreen(cols, rows);
  const decoder = new TextDecoder();
  const transcript: Uint8Array[] = [];
  const child = Bun.spawn(command, {
    cwd,
    env,
    terminal: {
      cols,
      data: (_terminal, data) => {
        screen.feed(decoder.decode(data, { stream: true }));
        transcript.push(new Uint8Array(data));
      },
      name: "xterm-256color",
      rows,
    },
  });
  let exited = false;
  const watchExit = async () => {
    await child.exited;
    exited = true;
  };
  void watchExit();

  let timeouts = 0;
  /** The error for a wait that ended without `what`; a timeout also saves the screen. */
  const failure = async (what: string, text: string, timeoutMs: number) => {
    if (exited) {
      return new Error(`${what}: the client exited`);
    }
    timeouts += 1;
    await writeFile(
      `${transcriptPath}.timeout-${timeouts}`,
      `${what}\n\n${text}\n`
    );
    return new Error(`${what}: not on screen after ${timeoutMs / 1000} s`);
  };
  const waitForScreen: Tui["waitForScreen"] = async (
    test,
    what,
    timeoutMs = 20_000
  ) => {
    const deadline = Date.now() + timeoutMs;
    let text = screen.text();
    while (!test(text)) {
      if (exited || Date.now() > deadline) {
        throw await failure(what, text, timeoutMs);
      }
      await Bun.sleep(200);
      text = screen.text();
    }
    return text;
  };

  let stopped = false;
  const stop = async () => {
    if (stopped) {
      return;
    }
    stopped = true;
    if (!exited) {
      child.kill("SIGTERM");
      const done = await Promise.race([
        child.exited.then(() => true),
        Bun.sleep(5000).then(() => false),
      ]);
      if (!done) {
        child.kill("SIGKILL");
        await child.exited;
      }
    }
    child.terminal?.close();
    await writeFile(transcriptPath, Buffer.concat(transcript));
    await writeFile(`${transcriptPath}.screen`, `${screen.text()}\n`);
  };

  return {
    running: () => !exited,
    screen: () => screen.text(),
    stop,
    waitForScreen,
    write: (keys) => {
      child.terminal?.write(keys);
    },
  };
};
