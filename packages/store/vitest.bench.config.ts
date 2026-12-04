// Opt-in store benches in workerd, the migrations among them; not part of `bun run test`.
// Run: `V8_BENCH_EMAILS=1000000 bun run --cwd packages/store bench:v8`.
import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

export default defineConfig({
  plugins: [
    cloudflareTest({
      miniflare: {
        bindings: { V8_BENCH_EMAILS: process.env.V8_BENCH_EMAILS ?? "250000" },
      },
      wrangler: { configPath: "./test/workerd/wrangler.jsonc" },
    }),
  ],
  test: {
    // Vitest 5's fs module cache is unreadable from workerd through @cloudflare/vitest-plugin 1.4.
    fsModuleCache: false,
    include: ["test/workerd/**/*.bench.ts"],
    name: "store-bench",
    reporters: ["verbose"],
    root: import.meta.dirname,
    silent: false,
    testTimeout: 3_600_000,
  },
});
