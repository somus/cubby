// What `bun run bench:all` (packages/worker/scripts/bench-all.ts) reads from the store's benches.
/* oxlint-disable no-console -- the bench output is the report */

/**
 * One run of one bench case: its time and, where the bench counts them, statements and rows read
 * and written.
 */
export const benchResult = (
  name: string,
  measured: {
    ms: number;
    rowsRead?: number;
    rowsWritten?: number;
    statements?: number;
  }
): void => {
  console.log("BENCH_RESULT", JSON.stringify({ name, ...measured }));
};

/** A bench's own report, `tag` then its data as JSON: what it found, not a case to compare. */
export const benchNote = (tag: string, data: unknown): void => {
  console.log(tag, JSON.stringify(data));
};
