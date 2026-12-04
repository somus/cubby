import { defineConfig } from "vitest/config";

// Heavy tests (a message at the 25 MiB size limit and the like) are named `*.perf.test.ts`.
const PERF = "packages/*/test/**/*.perf.test.ts";

export default defineConfig({
  test: {
    projects: [
      {
        test: {
          environment: "node",
          exclude: ["packages/*/test/workerd/**", "**/node_modules/**", PERF],
          include: ["packages/*/test/**/*.test.ts"],
          name: "fast",
        },
      },
      // The Workers pool project lives beside the package that depends on @cloudflare/vitest-plugin.
      "packages/*/vitest.workers.config.ts",
      // Part of every run, but after all other projects have finished and one file at a time, so a
      // heavy test does not compete with the parallel ones for the machine. Its checks count work,
      // not time; the long timeout only stops a test that never ends.
      {
        test: {
          environment: "node",
          fileParallelism: false,
          include: [PERF],
          name: "perf",
          sequence: { groupOrder: 1 },
          testTimeout: 300_000,
        },
      },
    ],
    // A timeout only stops a test that never ends; checks count work, not time. Vitest's 5 s
    // default failed tests that take a second alone when 145 files share a loaded machine. Inline
    // projects inherit this; the Workers configs set the same.
    testTimeout: 30_000,
  },
});
