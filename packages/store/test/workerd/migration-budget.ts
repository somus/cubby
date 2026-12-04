// The counted budget of one store migration (ADR 0052): the migrations bench holds each migration
// to it, and the fast tests check every result in packages/worker/bench-baseline.json against it.

/**
 * A migration's counted work, in units of about 0.25 us of its wake: a row read is one, a row
 * written three, a statement sixty. Fit 2026-10-29 in local workerd to the migrations bench:
 * v5 (4.8 s), v8 (3.4 s) and v21 (1.2 s) each within 6% of their units' time, v23 (0.76 s) and
 * index builds counted dearer than they are (v22: 1.25M units for 165 ms). It does not see work by
 * the byte inside one row read, such as SQL JSON functions over large values: v19 counts 0.13M
 * units for 675 ms, which only the bench's time shows.
 */
export const workOf = (counts: {
  rowsRead: number;
  rowsWritten: number;
  statements: number;
}): number => counts.rowsRead + 3 * counts.rowsWritten + 60 * counts.statements;

/** The most work one migration may count at design scale: about 300 ms. */
export const MIGRATION_WORK = 1_200_000;

/**
 * Released before the budget and past it at design scale. They run on data only in a restore of a
 * dump older than they are (ADR 0052). v22 is an index build, counted dearer than its 165 ms.
 */
export const OVER_BUDGET: ReadonlySet<number> = new Set([5, 8, 21, 22, 23]);
