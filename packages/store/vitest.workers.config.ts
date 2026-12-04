import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

export default defineConfig({
  plugins: [
    cloudflareTest({
      // The nightly run sets GUARD_SEED to a fresh seed (test/workerd/guard.test.ts).
      miniflare: { bindings: { GUARD_SEED: process.env.GUARD_SEED ?? "" } },
      wrangler: { configPath: "./test/workerd/wrangler.jsonc" },
    }),
  ],
  test: {
    // Perf files belong to the root perf project only.
    exclude: ["**/*.perf.test.ts", "**/node_modules/**"],
    // Vitest 5's fs module cache is unreadable from workerd through @cloudflare/vitest-plugin 1.4.
    fsModuleCache: false,
    include: ["test/workerd/**/*.test.ts"],
    name: "store-workers",
    root: import.meta.dirname,
    // As in the root vitest.config.ts: a hang guard, not a speed check.
    testTimeout: 30_000,
  },
});
