// Worker-owned `do_` tables in the Directory.
// The directory package owns its own schema and `meta.schema_version`; these migrations are versioned
// separately in `do_meta` and never alter a package table.
import type { Db } from "@cubby/directory";
import { applyMigrations } from "@cubby/sql";

const MIGRATIONS: readonly (readonly string[])[] = [
  [
    `CREATE TABLE do_outbox (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      kind TEXT NOT NULL,
      payload TEXT NOT NULL,
      attempts INTEGER NOT NULL DEFAULT 0,
      nextAttemptAt INTEGER NOT NULL,
      lastError TEXT,
      createdAt INTEGER NOT NULL
    )`,
    "CREATE INDEX do_outbox_due ON do_outbox (nextAttemptAt)",
  ],
  // The credential that issued a WebSocket ticket, so the socket keeps its push identity.
  [
    `CREATE TABLE do_ws_ticket_credentials (
      token TEXT PRIMARY KEY,
      credentialId TEXT NOT NULL,
      expiresAt INTEGER NOT NULL
    ) WITHOUT ROWID`,
  ],
  // Outbox row generations: a row in flight is claimed at its generation, a newer enqueue bumps the
  // generation, and a delivery deletes the row only while its generation is the one it claimed.
  [
    "ALTER TABLE do_outbox ADD COLUMN generation INTEGER NOT NULL DEFAULT 0",
    "ALTER TABLE do_outbox ADD COLUMN claimed INTEGER",
  ],
  // Account moves (docs/ops/account-move.md): one row per Account, from the request
  // until the former object is wiped; a failed move stays until the next one, so its generation
  // is never used again.
  [
    `CREATE TABLE do_moves (
      accountId TEXT PRIMARY KEY,
      phase TEXT NOT NULL,
      fromGeneration INTEGER NOT NULL,
      toGeneration INTEGER NOT NULL,
      region TEXT NOT NULL,
      startedAt INTEGER NOT NULL,
      updatedAt INTEGER NOT NULL,
      committedAt INTEGER,
      wipeAt INTEGER,
      attempts INTEGER NOT NULL DEFAULT 0,
      nextAttemptAt INTEGER NOT NULL DEFAULT 0,
      progressJson TEXT,
      error TEXT,
      requestedBy TEXT
    ) WITHOUT ROWID`,
  ],
  // Restores (docs/ops/account-restore.md) share the moves' rows and job: `kind` says which, and
  // `optionsJson` holds the restore's source (a dump, an undo's former object, a point in time)
  // and the former objects of earlier moves whose wipe it carries.
  [
    "ALTER TABLE do_moves ADD COLUMN kind TEXT NOT NULL DEFAULT 'move'",
    "ALTER TABLE do_moves ADD COLUMN optionsJson TEXT",
  ],
  // The alert evaluation's `adminSideEffectsFailing` reads only the rows that failed three times.
  [
    "CREATE INDEX do_outbox_failing ON do_outbox (attempts) WHERE attempts >= 3",
  ],
  // Each run's advanceMoves and the alert evaluation's stalledRecoveries read only the moves they
  // act on, not the failed and restored rows kept until an Account's next move. The first WHERE is
  // `PENDING` in moves.ts word for word, which a query must repeat to use the index.
  [
    `CREATE INDEX do_moves_pending ON do_moves (nextAttemptAt)
      WHERE (phase NOT IN ('failed', 'restored') OR wipeAt IS NOT NULL)`,
    "CREATE INDEX do_moves_restoring ON do_moves (accountId) WHERE phase = 'restoring'",
  ],
];

/** The `do_meta.schema_version` this build migrates the Directory's Worker tables to. */
export const WORKER_SCHEMA_VERSION = MIGRATIONS.length;

const migrated = new WeakSet<Db>();

/** After `deleteAll()` dropped the tables, the next `migrateWorkerTables` creates them again. */
export const forgetWorkerTables = (db: Db): void => {
  migrated.delete(db);
};

/** Applies the Worker-owned `do_` migrations in one transaction; idempotent and cached per Db. */
export const migrateWorkerTables = (db: Db): void => {
  if (migrated.has(db)) {
    return;
  }
  db.transaction(() => {
    db.run(
      "CREATE TABLE IF NOT EXISTS do_meta (key TEXT PRIMARY KEY, value) WITHOUT ROWID"
    );
    const [row] = db.exec<{ value: number }>(
      "SELECT value FROM do_meta WHERE key = 'schema_version'"
    );
    applyMigrations(
      db,
      MIGRATIONS.map((statements, index) => ({
        statements,
        version: index + 1,
      })),
      { from: Number(row?.value ?? 0), key: "schema_version", table: "do_meta" }
    );
  });
  migrated.add(db);
};
