import { defineConfig } from "oxlint";
import core from "ultracite/oxlint/core";

export default defineConfig({
  extends: [core],
  ignorePatterns: [
    ...core.ignorePatterns,
    "docs/**",
    // The harness cache, including the interop crate's cargo target dir.
    ".conformance/**",
    "packages/conformance/interop/**/target/**",
  ],
});
