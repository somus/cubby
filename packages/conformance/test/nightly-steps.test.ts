import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { setTimeout as sleep } from "node:timers/promises";

import { afterEach, describe, expect, test } from "vitest";

import { exitCodeOf, nightlyRunner } from "../src/nightly-steps";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) {
    rmSync(dir, { force: true, recursive: true });
  }
});

/** A runner in a fresh directory whose echoed output is collected rather than printed. */
const setup = () => {
  const dir = mkdtempSync(path.join(tmpdir(), "cubby-nightly-"));
  dirs.push(dir);
  const stdout = new PassThrough();
  let output = "";
  stdout.on("data", (chunk: Buffer) => {
    output += chunk.toString();
  });
  const runner = nightlyRunner({
    cwd: dir,
    dir,
    echo: { stderr: new PassThrough().resume(), stdout },
  });
  return { dir, output: () => output, runner };
};

const node = (script: string) => [process.execPath, "-e", script];

describe("the nightly runner", () => {
  test("records a step that cannot start as failed and runs the next", async () => {
    const { runner } = setup();
    const result = await runner.run([
      { command: ["cubby-no-such-command"], name: "missing" },
      { command: node("process.exit(0)"), name: "next" },
    ]);
    expect(result.lines[0]).toMatch(
      /^missing: FAILED \(could not start: .*ENOENT.*\) \(log missing\.log\)$/u
    );
    expect(result.lines[1]).toBe("next: ok (log next.log)");
    expect(result.failed).toBe(1);
    expect(exitCodeOf(result)).toBe(1);
  });

  test("forwards a signal to the running step, waits for it, and skips the rest", async () => {
    const { dir, output, runner } = setup();
    // The step cleans up on SIGTERM, slowly, and exits 143 only then.
    const step = node(`
      process.on("SIGTERM", () => {
        setTimeout(() => { console.log("cleaned up"); process.exit(143); }, 200);
      });
      console.log("ready");
      setInterval(() => {}, 1000);
    `);
    const running = runner.run([
      { command: step, name: "staging", onFailure: "see its log" },
      { command: node("process.exit(0)"), name: "bench" },
    ]);
    for (let i = 0; i < 500 && !output().includes("ready"); i += 1) {
      // oxlint-disable-next-line no-await-in-loop -- polls until the step has started
      await sleep(10);
    }
    runner.interrupt("SIGTERM");
    const result = await running;
    expect(result.interrupted).toBe("SIGTERM");
    expect(result.lines).toEqual([
      "staging: interrupted by SIGTERM (FAILED (exit 143)); see its log (log staging.log)",
      "bench: skipped (interrupted by SIGTERM)",
    ]);
    expect(readFileSync(path.join(dir, "staging.log"), "utf-8")).toContain(
      "cleaned up"
    );
    expect(exitCodeOf(result)).toBe(143);
  });

  test("stops a step whose own process exited while a process it started still holds its output", async () => {
    const { runner } = setup();
    const running = runner.run([
      { command: ["sh", "-c", "sleep 300 & exit 0"], name: "staging" },
      { command: node("process.exit(0)"), name: "bench" },
    ]);
    // The shell has exited by now; the backgrounded sleep keeps the step's pipes open.
    await sleep(300);
    runner.interrupt("SIGINT");
    const result = await running;
    expect(result.lines).toEqual([
      "staging: interrupted by SIGINT (ok) (log staging.log)",
      "bench: skipped (interrupted by SIGINT)",
    ]);
    expect(exitCodeOf(result)).toBe(130);
  });

  test("exits 0 when every step passed and 130 after SIGINT between steps", async () => {
    const { runner } = setup();
    const passed = await runner.run([
      {
        command: node("process.exit(0)"),
        details: () => Promise.resolve(["  detail"]),
        name: "a",
      },
    ]);
    expect(passed.lines).toEqual(["a: ok (log a.log)", "  detail"]);
    expect(exitCodeOf(passed)).toBe(0);
    runner.interrupt("SIGINT");
    const stopped = await runner.run([
      { command: node("process.exit(0)"), name: "b" },
    ]);
    expect(stopped.lines).toEqual(["b: skipped (interrupted by SIGINT)"]);
    expect(exitCodeOf(stopped)).toBe(130);
  });
});
