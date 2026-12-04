// A store populated at v1 is carried through every later migration and keeps working.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { openNodeDb } from "@cubby/sql/node";
import { expect, test } from "vitest";

import { LATEST_SCHEMA_VERSION, migrate } from "../src/core/migrations";
import { verifyInvariants } from "../src/invariants/invariants";
import { AccountStore } from "../src/store";
import { record } from "./fixtures";

const T0 = Date.parse("2026-10-01T00:00:00.000Z");
const DAY = 86_400_000;

/** Every v1 table; none of them changes shape in a later version. */
const V1_TABLES = [
  "mailboxes",
  "emails",
  "memberships",
  "keywords",
  "threads",
  "thread_refs",
  "changes",
  "tombstones",
  "blobs",
  "held_emails",
  "uploads",
  "identities",
  "bayes_tokens",
  "jobs",
  "fts_docs",
];

/**
 * Today's store code needs the later tables, so the v1 data is produced on a current schema and
 * copied, table by table, into a database migrated only to v1.
 */
const populatedV1 = (dir: string) => {
  const sourceFile = path.join(dir, "source.sqlite");
  const source = openNodeDb(sourceFile);
  migrate(source);
  const clock = { now: T0 };
  const store = new AccountStore(source, { now: () => clock.now });
  store.initialize("a");
  const inbox = store.mailboxIdByRole("inbox");
  const deliver = (blobHash: string, size: number) =>
    store
      .deliver(record({ blobHash, size }), {
        keywords: [],
        mailboxIds: [inbox],
      })
      .unwrap().emailId;
  const kept = deliver("kept", 300);
  store.destroyEmail(deliver("released", 200)).unwrap();
  // v1 had no `stale_fts`: the destroyed Email's full-text rows go now.
  store.purgeStaleFts();
  // History written before v4 also names the dropped messages Quota.
  const quotaState = store.changePosition("Quota").unwrap();
  source.run(
    "INSERT INTO changes (changeId, type, objectId, op, at) VALUES (?, 'Quota', 'messages', 'updated', ?)",
    quotaState.changeId,
    T0
  );
  source.close();

  const db = openNodeDb(path.join(dir, "account.sqlite"));
  expect(migrate(db, 1)).toBe(1);
  db.run("ATTACH DATABASE ? AS source", sourceFile);
  db.run("DELETE FROM main.meta");
  db.run(
    `INSERT INTO main.meta SELECT * FROM source.meta
     WHERE key NOT IN ('quota_soft', 'quota_hard', 'sending_suspended', 'quota_limits_change',
       'quota_database_size') AND key NOT LIKE 'settings%'`
  );
  db.run("UPDATE main.meta SET value = 1 WHERE key = 'schema_version'");
  for (const table of V1_TABLES) {
    // Only the v1 columns: later versions add some to v1 tables.
    const columns = db
      .exec<{ name: string }>(`SELECT name FROM pragma_table_info('${table}')`)
      .map((c) => `"${c.name}"`)
      .join(", ");
    db.run(
      `INSERT INTO main.${table} (${columns}) SELECT ${columns} FROM source.${table}`
    );
  }
  db.run("INSERT INTO fts (fts) VALUES ('rebuild')");
  db.run("DETACH DATABASE source");
  return { db, kept, quotaState };
};

test("a populated v1 store migrates through every version and stays sound", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "cubby-upgrade-"));
  try {
    const { db, kept, quotaState } = populatedV1(dir);
    expect(
      db.exec("SELECT count(*) AS n FROM changes WHERE objectId = 'messages'")
    ).toEqual([{ n: 1 }]);

    expect(migrate(db)).toBe(LATEST_SCHEMA_VERSION);
    expect(verifyInvariants(db)).toEqual([]);
    expect(
      db.exec("SELECT count(*) AS n FROM changes WHERE objectId = 'messages'")
    ).toEqual([{ n: 0 }]);
    expect(
      db.exec(
        `SELECT key, value FROM meta WHERE key IN ('quota_limits_change', 'quota_database_size')
         ORDER BY key`
      )
    ).toEqual([
      { key: "quota_database_size", value: 0 },
      { key: "quota_limits_change", value: 0 },
    ]);
    const indexes = db
      .exec<{ name: string }>(
        "SELECT name FROM sqlite_master WHERE type = 'index' AND name LIKE '%delete_after'"
      )
      .map((row) => row.name)
      .toSorted();
    expect(indexes).toEqual([
      "blobs_delete_after",
      "share_blobs_delete_after",
      "sieve_blobs_delete_after",
      "submission_blobs_delete_after",
    ]);

    // The upgraded store serves the later features over its v1 data.
    const clock = { now: T0 + DAY };
    const store = new AccountStore(db, { now: () => clock.now });
    expect(store.listEmailIds()).toEqual([kept]);
    expect(store.changesSince("Quota", quotaState).unwrap().updated).toEqual(
      []
    );
    expect(store.usage()).toMatchObject({
      pendingReleaseBytes: 200,
      usedBytes: 500,
    });
    store
      .createSieveScript({
        astJson: "{}",
        blobHash: "kept",
        blobSize: 300,
        name: "upgraded",
        scriptText: "keep;",
      })
      .unwrap();
    store.destroyEmail(kept).unwrap();
    expect(store.usage().pendingReleaseBytes).toBe(200);
    const due = T0 + 30 * DAY;
    expect(store.purgeContentBlobs(due).hashes).toEqual(["released"]);
    expect(store.confirmBlobDeleted("released", due)).toBe(true);
    store.writeSettings({ ...store.settings(), quotaSoftBytes: 1 });
    expect(store.quotaLimitsChangedSince(quotaState.changeId)).toBe(true);
    expect(store.usage().usedBytes).toBe(300);
    expect(verifyInvariants(db)).toEqual([]);
    db.close();
  } finally {
    rmSync(dir, { force: true, recursive: true });
  }
});
