import path from "node:path";

/** The repository root. */
export const REPO_ROOT = path.resolve(import.meta.dirname, "../../..");

/** Gitignored cache for suite checkouts, certificates, server state and reports. */
export const CACHE_DIR = path.join(REPO_ROOT, ".conformance");

export const WORKER_DIR = path.join(REPO_ROOT, "packages/worker");
