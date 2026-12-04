import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

export default defineConfig({
  plugins: [
    cloudflareTest({
      wrangler: { configPath: "./test/workerd/wrangler.jsonc" },
    }),
  ],
  test: {
    // Perf files belong to the root perf project only.
    exclude: ["**/*.perf.test.ts", "**/node_modules/**"],
    // Vitest 5's fs module cache lives in node_modules/.vitest-cache, which workerd cannot
    // read through @cloudflare/vitest-plugin 1.4 ("no such file or directory, readAll").
    fsModuleCache: false,
    include: ["test/workerd/**/*.test.ts"],
    name: "mime-workers",
    root: import.meta.dirname,
    // As in the root vitest.config.ts: a hang guard, not a speed check.
    testTimeout: 30_000,
  },
});
