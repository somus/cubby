import { defineConfig } from "oxfmt";
import ultracite from "ultracite/oxfmt";

export default defineConfig({
  ...ultracite,
  // Prose is not reformatted.
  ignorePatterns: [
    ...(ultracite.ignorePatterns ?? []),
    "docs/**",
    "*.md",
    // The harness cache, including the interop crate's cargo target dir.
    ".conformance/**",
    "packages/conformance/interop/**/target/**",
  ],
});
