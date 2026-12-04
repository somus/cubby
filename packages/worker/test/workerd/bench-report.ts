// What `bun run bench:all` (scripts/bench-all.ts) reads from the opt-in workerd benches.
/* oxlint-disable no-console -- the bench output is the report */
import { env } from "cloudflare:test";

/** The Account sizes a bench runs at: BENCH_EMAILS, comma-separated, when set; else `defaults`. */
export const benchSizes = (defaults: number[]): number[] => {
  const sizes = (env as { BENCH_EMAILS?: string }).BENCH_EMAILS;
  return sizes ? sizes.split(",").map(Number) : defaults;
};

/**
 * One run of one bench case: its time and, where the bench counts them, statements, rows read
 * and written, R2 operations, and a session's writes to its client and their bytes.
 */
export const benchResult = (
  name: string,
  measured: {
    ms: number;
    rowsRead?: number;
    rowsWritten?: number;
    statements?: number;
    r2Ops?: number;
    outputWrites?: number;
    outputBytes?: number;
  }
): void => {
  console.log("BENCH_RESULT", JSON.stringify({ name, ...measured }));
};
