/// <reference types="@cloudflare/vitest-plugin/types" />
import type { AccountDO, BenchDO } from "./worker";

declare global {
  namespace Cloudflare {
    interface Env {
      ACCOUNT: DurableObjectNamespace<AccountDO>;
      BENCH: DurableObjectNamespace<BenchDO>;
      /** Emails the v8 benchmark seeds (vitest.bench.config.ts). */
      V8_BENCH_EMAILS?: string;
    }
  }
}
