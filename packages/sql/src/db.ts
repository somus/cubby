// The synchronous SQL seam the Account store and the Directory run on.
// Two adapters implement it: node:sqlite for fast tests and Durable Object SQLite in production.
import { Panic } from "@cubby/result";

/** Values a caller binds and reads. Booleans are stored as 0 or 1. */
export type SqlValue = string | number | null;

export interface Db {
  /** Run one statement and return every row. */
  exec: <T>(sql: string, ...params: SqlValue[]) => T[];
  /**
   * Run one statement and step its rows as the caller iterates, so a long result is never held at
   * once. Other statements may run between rows. Stopping early ends the statement on node:sqlite
   * only: a Durable Object cursor has no close, so its statement stays open, with any sort SQLite
   * built for it, until the cursor is garbage-collected. While one is open, DDL on its tables
   * fails with SQLITE_LOCKED, so schema changes run only at wake-up, before any request.
   */
  iterate: <T>(sql: string, ...params: SqlValue[]) => Iterable<T>;
  /**
   * `iterate`, with each row an array of its columns in select order rather than an object: no
   * object per row, for a pass that steps many (about 70 ms less for 250k rows, measured in
   * workerd, 2026-10-22).
   */
  iterateRaw: <T extends SqlValue[]>(
    sql: string,
    ...params: SqlValue[]
  ) => Iterable<T>;
  /**
   * Run one statement for its effect. `changes` is the number of rows it modified; read it before
   * the next statement runs.
   */
  run: (sql: string, ...params: SqlValue[]) => { changes: number };
  /** Run `fn` in one transaction; it must not await. Rolls back when `fn` throws. Nests as a savepoint. */
  transaction: <T>(fn: () => T) => T;
}

/** Durable Object SQLite allows at most 100 bound parameters per statement. */
export const MAX_PARAMS = 100;
/** Ids per IN list, leaving room for a few fixed parameters. */
export const IN_CHUNK = 90;
/** Durable Object SQLite allows statements of at most 100 KB. */
export const MAX_STATEMENT_BYTES = 100 * 1024;

const encoder = new TextEncoder();

/** Throws a Panic when a statement would break a Durable Object SQLite limit. Adapters call it on every statement. */
export const guardStatement = (
  sql: string,
  params: readonly SqlValue[]
): void => {
  if (params.length > MAX_PARAMS) {
    throw new Panic({
      message: `statement binds ${params.length} parameters; the limit is ${MAX_PARAMS}`,
    });
  }
  // Each UTF-16 unit encodes to at most 3 bytes, so short statements skip the encode.
  if (
    sql.length * 3 > MAX_STATEMENT_BYTES &&
    encoder.encode(sql).length > MAX_STATEMENT_BYTES
  ) {
    throw new Panic({
      message: `statement exceeds ${MAX_STATEMENT_BYTES} bytes`,
    });
  }
};

/**
 * Throws a Panic when a transaction callback returned a promise or other thenable: an awaited step
 * would run after the transaction committed. Adapters call it on every transaction result.
 */
export const assertSynchronous = <T>(value: T): T => {
  const then: unknown =
    typeof value === "object" && value !== null
      ? (value as { then?: unknown }).then
      : undefined;
  if (typeof then === "function") {
    throw new Panic({
      message:
        "transaction callback returned a thenable; transactions must not await",
    });
  }
  return value;
};

/** Splits `items` into slices of at most `size`, so callers stay under MAX_PARAMS. */
export const chunk = <T>(items: readonly T[], size: number): T[][] => {
  if (size < 1) {
    throw new Panic({ message: "chunk size must be at least 1" });
  }
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) {
    out.push(items.slice(i, i + size));
  }
  return out;
};

/** Runs `sql` and turns each returned row into a message: a guard invariant's violations. */
export const violations = <T>(
  db: Db,
  sql: string,
  message: (row: T) => string,
  ...params: SqlValue[]
): string[] => db.exec<T>(sql, ...params).map(message);

/** `?, ?, ?` for an IN list or a VALUES tuple of `n` parameters. */
export const placeholders = (n: number): string =>
  Array.from({ length: n }, () => "?").join(", ");
