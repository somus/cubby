import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

export default defineConfig({
  plugins: [
    cloudflareTest({
      // `bun run perf:pin` sets PERF_PIN=1 to rewrite perf-budgets.json (test/workerd/perf-budgets.test.ts).
      miniflare: { bindings: { PERF_PIN: process.env.PERF_PIN ?? "" } },
      wrangler: { configPath: "./wrangler.jsonc" },
    }),
  ],
  test: {
    // Perf files belong to the root perf project only.
    exclude: ["**/*.perf.test.ts", "**/node_modules/**"],
    // Vitest 5's fs module cache is unreadable from workerd through @cloudflare/vitest-plugin 1.4.
    fsModuleCache: false,
    globalSetup: ["test/support/fake-imap-global.ts"],
    include: ["test/workerd/**/*.test.ts"],
    name: "worker-workers",
    root: import.meta.dirname,
    // As in the root vitest.config.ts: a hang guard, not a speed check.
    testTimeout: 30_000,
  },
});
