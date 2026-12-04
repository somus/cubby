import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

import { afterEach, describe, expect, test } from "vitest";

const SERVER = path.join(import.meta.dirname, "../src/server.ts");

/** The shell's and its background child's pids, as the shell wrote them. */
const readPids = (dir: string): number[] =>
  readFileSync(path.join(dir, "pid"), "utf-8").trim().split(" ").map(Number);

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) {
    // A failed test leaves the shell or its child running.
    for (const pid of existsSync(path.join(dir, "pid")) ? readPids(dir) : []) {
      try {
        process.kill(pid, "SIGKILL");
      } catch {
        // It has exited.
      }
    }
    rmSync(dir, { force: true, recursive: true });
  }
});

const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

/**
 * Runs, under Bun, a harness that starts `shell` with `spawnLogged` and a 200 ms grace, waits for
 * the shell to write its own and its background child's pid, then ends with `ending`; returns the
 * background child's pid.
 */
const runHarness = (shell: string, ending: string): number => {
  const dir = mkdtempSync(path.join(tmpdir(), "cubby-spawn-"));
  dirs.push(dir);
  const pidFile = path.join(dir, "pid");
  const script = `
    import { existsSync } from "node:fs";
    import { spawnLogged } from ${JSON.stringify(SERVER)};
    const child = spawnLogged(["sh", "-c", ${JSON.stringify(shell)}], { cwd: ${JSON.stringify(dir)}, env: { PATH: process.env.PATH } }, ${JSON.stringify(path.join(dir, "log"))}, 200);
    while (!existsSync(${JSON.stringify(pidFile)})) await Bun.sleep(20);
    await Bun.sleep(100);
    ${ending}
  `;
  execFileSync("bun", ["-e", script], {
    cwd: dir,
    stdio: ["ignore", "ignore", "pipe"],
    timeout: 20_000,
  });
  const [, background = 0] = readPids(dir);
  return background;
};

describe("spawnLogged", () => {
  test("kills what the child started when the child ignores SIGINT", async () => {
    const grandchild = runHarness(
      'trap "" INT; sleep 600 & echo $$ $! > pid; wait',
      "await child.stop();"
    );
    // A killed process answers signal 0 until it is reaped.
    for (let i = 0; i < 100 && alive(grandchild); i += 1) {
      // oxlint-disable-next-line no-await-in-loop -- polls until the orphan has been reaped
      await sleep(20);
    }
    expect(alive(grandchild)).toBe(false);
  });

  test("asks a child it was never told to stop to end when the harness exits", async () => {
    // Like wrangler's wrapper, the shell passes the signal on to what it started.
    const grandchild = runHarness(
      'sleep 600 & c=$!; trap "kill $c; exit 130" INT; echo $$ $c > pid; wait',
      "process.exit(0);"
    );
    for (let i = 0; i < 100 && alive(grandchild); i += 1) {
      // oxlint-disable-next-line no-await-in-loop -- polls until the shell has passed it on
      await sleep(20);
    }
    expect(alive(grandchild)).toBe(false);
  });
});
