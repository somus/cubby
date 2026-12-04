// Opt-in workerd query measurements: bun run --cwd packages/worker bench:mailbox
import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

export default defineConfig({
  plugins: [
    cloudflareTest({
      // Comma-separated Account sizes; `bun run bench:all` passes 250000 (test/workerd/bench-report.ts).
      miniflare: { bindings: { BENCH_EMAILS: process.env.BENCH_EMAILS ?? "" } },
      wrangler: { configPath: "./wrangler.jsonc" },
    }),
  ],
  test: {
    fsModuleCache: false,
    include: ["test/workerd/**/*.bench.ts"],
    name: "worker-bench",
    reporters: ["verbose"],
    root: import.meta.dirname,
    silent: false,
    testTimeout: 3_600_000,
  },
});
