import type { Db } from "@cubby/sql";
import { openNodeDb } from "@cubby/sql/node";

import { migrate } from "../src/core/migrations";

/**
 * Adds v16's own `$seen` tables (ADR 0024), v23's pair counts (ADR 0029), v30's own Changes
 * (`own_changes`, `own_change_floors`) and v31's Mailbox columns (ADR 0035), which every write
 * reads, to a store at an older version, so a test can write its data with this build's store before
 * migrating it. The migrations create them only when missing, so they leave these; v23 recounts the
 * pairs.
 */
export const ownSeenTables = (db: Db): void => {
  const latest = openNodeDb();
  migrate(latest);
  for (const { sql } of latest.exec<{ sql: string }>(
    `SELECT sql FROM sqlite_master
     WHERE tbl_name IN ('seen_viewers', 'user_seen', 'seen_counts', 'email_states', 'thread_counts', 'seen_thread_counts', 'own_changes', 'own_change_floors') AND sql IS NOT NULL`
  )) {
    db.run(
      sql.replace(
        /^CREATE (?<unique>UNIQUE )?(?<kind>TABLE|INDEX) /u,
        "CREATE $<unique>$<kind> IF NOT EXISTS "
      )
    );
  }
  latest.close();
  // v31's stored HIGHESTMODSEQ and size (ADR 0035), which every Membership write sets.
  for (const column of ["highestModseq", "totalSize"]) {
    if (
      db.exec(
        "SELECT 1 FROM pragma_table_info('mailboxes') WHERE name = ?",
        column
      ).length === 0
    ) {
      db.run(`ALTER TABLE mailboxes ADD COLUMN ${column} INTEGER`);
    }
  }
};
