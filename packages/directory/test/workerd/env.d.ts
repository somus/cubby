/// <reference types="@cloudflare/vitest-plugin/types" />
import type { DirectoryDO } from "./worker";

declare global {
  namespace Cloudflare {
    interface Env {
      DIRECTORY: DurableObjectNamespace<DirectoryDO>;
    }
  }
}
