// Durable Object SQLite adapter over ctx.storage.sql and ctx.storage.transactionSync.
import { Panic } from "@cubby/result";

import { assertSynchronous, guardStatement } from "./db";
import type { Db, SqlValue } from "./db";

/**
 * The SQL work an adapter has done since it was made: statements run and rows SQLite read and wrote
 * for them (each cursor's `rowsRead` and `rowsWritten`). Callers measure a flow by the difference of
 * two readings.
 */
export interface SqlWork {
  statements: number;
  rowsRead: number;
  rowsWritten: number;
}

/** A Durable Object Db that also counts its work, at no added statement. */
export type MeteredDb = Db & { work: () => SqlWork };

/** How many `iterate` cursors a metered Db tracks between readings (see `open` below). */
const OPEN_CURSORS = 16;

/** Wraps a SQLite-backed Durable Object's storage behind the Db interface. */
export const durableObjectDb = (storage: DurableObjectStorage): MeteredDb => {
  const { sql } = storage;
  const work: SqlWork = { rowsRead: 0, rowsWritten: 0, statements: 0 };
  const execute = <T extends Record<string, SqlStorageValue>>(
    query: string,
    params: SqlValue[]
  ): SqlStorageCursor<T> => {
    guardStatement(query, params);
    work.statements += 1;
    return sql.exec<T>(query, ...params);
  };
  /** Drains the cursor, then counts the rows SQLite read for it. */
  const drain = <T>(
    cursor: SqlStorageCursor<Record<string, SqlStorageValue>>
  ): T[] => {
    const rows = cursor.toArray() as T[];
    work.rowsRead += cursor.rowsRead;
    work.rowsWritten += cursor.rowsWritten;
    return rows;
  };
  /**
   * Cursors `iterate` handed out since the last reading, held weakly so that an abandoned cursor,
   * and its open statement, is collected as soon as it would be without the meter. A reading adds
   * what each has read and forgets them: a measured flow reads its cursors within the flow, so rows
   * a cursor reads after a reading, or after it was collected, go uncounted. At most
   * `OPEN_CURSORS` are tracked, the oldest settled first.
   */
  const open: WeakRef<SqlStorageCursor<Record<string, SqlStorageValue>>>[] = [];
  const settle = (
    entry: WeakRef<SqlStorageCursor<Record<string, SqlStorageValue>>>
  ): void => {
    const cursor = entry.deref();
    work.rowsRead += cursor?.rowsRead ?? 0;
    work.rowsWritten += cursor?.rowsWritten ?? 0;
  };
  /** Starts a statement whose cursor the caller steps, tracked in `open`. */
  const step = (
    query: string,
    params: SqlValue[]
  ): SqlStorageCursor<Record<string, SqlStorageValue>> => {
    // The cursor steps the statement lazily, one row per iteration. It has no return(), so a
    // loop that stops early leaves the statement open until the cursor is collected.
    const cursor = execute(query, params);
    if (open.length >= OPEN_CURSORS) {
      const oldest = open.shift();
      if (oldest) {
        settle(oldest);
      }
    }
    open.push(new WeakRef(cursor));
    return cursor;
  };
  return {
    exec<T>(query: string, ...params: SqlValue[]): T[] {
      return drain<T>(execute(query, params));
    },
    iterate<T>(query: string, ...params: SqlValue[]): Iterable<T> {
      return step(query, params) as unknown as Iterable<T>;
    },
    iterateRaw<T extends SqlValue[]>(
      query: string,
      ...params: SqlValue[]
    ): Iterable<T> {
      return step(query, params).raw<T>();
    },
    run(query: string, ...params: SqlValue[]) {
      // Drain the cursor so the statement runs to completion before reading changes().
      drain(execute(query, params));
      // Most callers never look, so changes() is read only when asked, before any other statement.
      const after = work.statements;
      let changes: number | undefined;
      return {
        get changes() {
          if (changes === undefined) {
            if (work.statements !== after) {
              throw new Panic({
                message: "changes read after another statement ran",
              });
            }
            const [row] = drain<{ c: number }>(
              execute("SELECT changes() AS c", [])
            );
            changes = row?.c ?? 0;
          }
          return changes;
        },
      };
    },
    transaction<T>(fn: () => T): T {
      // Throwing inside transactionSync rolls the transaction back.
      return storage.transactionSync(() => assertSynchronous(fn()));
    },
    work: () => {
      for (const entry of open) {
        settle(entry);
      }
      open.length = 0;
      return { ...work };
    },
  };
};
