// node:sqlite adapter for fast tests. The only file in src/ that may use Node APIs.
import { DatabaseSync } from "node:sqlite";
import type { StatementSync } from "node:sqlite";

import { Panic } from "@cubby/result";

import { assertSynchronous, guardStatement } from "./db";
import type { Db, SqlValue } from "./db";

export interface NodeDb extends Db {
  close: () => void;
}

/** Opens a node:sqlite database (":memory:" by default) behind the Db interface. */
export const openNodeDb = (path = ":memory:"): NodeDb => {
  const database = new DatabaseSync(path);
  const statements = new Map<string, StatementSync>();
  let depth = 0;
  /** Statements run so far, so a late read of `run`'s changes fails here as on a Durable Object. */
  let ran = 0;

  const prepare = (sql: string, params: readonly SqlValue[]): StatementSync => {
    guardStatement(sql, params);
    ran += 1;
    let statement = statements.get(sql);
    if (!statement) {
      statement = database.prepare(sql);
      statements.set(sql, statement);
    }
    return statement;
  };

  return {
    close() {
      statements.clear();
      database.close();
    },
    exec<T>(sql: string, ...params: SqlValue[]): T[] {
      return prepare(sql, params).all(...params) as T[];
    },
    iterate<T>(sql: string, ...params: SqlValue[]): Iterable<T> {
      guardStatement(sql, params);
      ran += 1;
      // A statement of its own: a cached one could be reset by a call made between rows.
      return database.prepare(sql).iterate(...params) as Iterable<T>;
    },
    iterateRaw<T extends SqlValue[]>(
      sql: string,
      ...params: SqlValue[]
    ): Iterable<T> {
      guardStatement(sql, params);
      ran += 1;
      const statement = database.prepare(sql);
      statement.setReturnArrays(true);
      return statement.iterate(...params) as Iterable<T>;
    },
    run(sql: string, ...params: SqlValue[]) {
      const changes = Number(prepare(sql, params).run(...params).changes);
      const after = ran;
      return {
        get changes() {
          if (ran !== after) {
            throw new Panic({
              message: "changes read after another statement ran",
            });
          }
          return changes;
        },
      };
    },
    transaction<T>(fn: () => T): T {
      const outer = depth === 0;
      const savepoint = `sp${depth}`;
      const rollback = () =>
        database.exec(
          outer ? "ROLLBACK" : `ROLLBACK TO ${savepoint}; RELEASE ${savepoint}`
        );
      database.exec(outer ? "BEGIN" : `SAVEPOINT ${savepoint}`);
      depth += 1;
      let value: T;
      try {
        value = assertSynchronous(fn());
      } catch (error) {
        depth -= 1;
        rollback();
        throw error;
      }
      depth -= 1;
      // COMMIT itself can fail, for example on a deferred foreign key, and then leaves the transaction
      // open: roll it back once so the connection is usable again.
      try {
        database.exec(outer ? "COMMIT" : `RELEASE ${savepoint}`);
      } catch (error) {
        rollback();
        throw error;
      }
      return value;
    },
  };
};
