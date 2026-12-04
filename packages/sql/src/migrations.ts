// Forward-only schema migrations over a Db.
// A schema records its version under one key of a `(key, value)` table.
import type { Db } from "./db";

export interface Migration {
  version: number;
  statements: readonly string[];
  /** Row rewrites SQL cannot express, run after the statements in the same transaction. */
  rewrite?: (db: Db) => void;
}

/** Where a schema records its version: a `(key, value)` table and the key in it. */
interface VersionRecord {
  table: string;
  key: string;
}

/** Reads the recorded version; 0 when the table or the key is missing. */
export const recordedVersion = (
  db: Db,
  { table, key }: VersionRecord
): number => {
  const [exists] = db.exec<{ n: number }>(
    "SELECT count(*) AS n FROM sqlite_master WHERE type = 'table' AND name = ?",
    table
  );
  if (!exists || exists.n === 0) {
    return 0;
  }
  const [row] = db.exec<{ value: number }>(
    `SELECT value FROM ${table} WHERE key = ?`,
    key
  );
  return row ? Number(row.value) : 0;
};

/**
 * Applies the migrations after version `from` and up to `target`, in order, each in its own
 * transaction that also records the version it reaches. A failing migration throws and leaves the
 * schema at the last good version. Returns the version reached.
 */
export const applyMigrations = (
  db: Db,
  migrations: readonly Migration[],
  {
    from,
    key,
    table,
    target = Number.POSITIVE_INFINITY,
  }: VersionRecord & { from: number; target?: number }
): number => {
  let current = from;
  for (const migration of migrations) {
    if (migration.version <= current || migration.version > target) {
      continue;
    }
    db.transaction(() => {
      for (const statement of migration.statements) {
        db.run(statement);
      }
      migration.rewrite?.(db);
      db.run(
        `INSERT INTO ${table} (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value`,
        key,
        migration.version
      );
    });
    current = migration.version;
  }
  return current;
};
