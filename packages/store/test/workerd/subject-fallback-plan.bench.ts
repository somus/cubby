// The subject fallback's queries, and two candidate shapes, measured statement by statement with
// their query plans: what each reads on the pathological fixtures (every Email one same-subject
// Thread) and on a notification Thread of 10k Emails whose two newest tie. Opt-in:
// bunx vitest run --config packages/store/vitest.bench.config.ts subject-fallback-plan
/* oxlint-disable no-console -- the plans and counts are the benchmark output */
import type { Db, SqlValue } from "@cubby/sql";
import { env, runInDurableObject } from "cloudflare:test";
import { test } from "vitest";

import {
  seedNotificationThread,
  seedSubjectThreads,
} from "./subject-fallback-fixture";
import type { AccountDO } from "./worker";

const TOTAL = 250_000;
const NOW = Date.parse("2026-10-15T12:00:00Z");
const SINCE = NOW - 7 * 86_400_000;

const QUERIES = {
  // placeInThread's full selection, and its newest-row check before 2026-10-22.
  full: `WITH recent AS (
      SELECT threadId, max(receivedAt) AS last FROM emails
      WHERE normalizedSubject = ? AND receivedAt >= ? GROUP BY threadId
    )
    SELECT r.threadId, e.fromJson, e.toJson, e.ccJson
    FROM recent r JOIN emails e ON e.threadId = r.threadId
    ORDER BY r.last DESC, r.threadId ASC, e.id ASC`,
  newest: `SELECT threadId, receivedAt, fromJson, toJson, ccJson FROM emails
    WHERE normalizedSubject = ? AND receivedAt >= ? ORDER BY receivedAt DESC LIMIT 2`,
  // The newest-row check since 2026-10-22: the full selection's Thread tiebreak, so a tie needs no full pass.
  newestTiebreak: `SELECT threadId, receivedAt, fromJson, toJson, ccJson FROM emails
    WHERE normalizedSubject = ? AND receivedAt >= ? ORDER BY receivedAt DESC, threadId ASC LIMIT 1`,
  // A candidate: the tied rows alone, read once the newest two tie.
  tied: `SELECT threadId, fromJson, toJson, ccJson FROM emails
    WHERE normalizedSubject = ? AND receivedAt = ? ORDER BY threadId ASC LIMIT 1`,
} as const;

const probe = (
  sql: SqlStorage,
  label: string,
  query: string,
  ...params: SqlValue[]
) => {
  const plan = sql
    .exec<{ detail: string }>(`EXPLAIN QUERY PLAN ${query}`, ...params)
    .toArray()
    .map((row) => row.detail);
  const start = performance.now();
  const cursor = sql.exec(query, ...params);
  let returned = 0;
  for (const _row of cursor) {
    returned += 1;
  }
  console.log(
    JSON.stringify({
      label,
      ms: Math.round(performance.now() - start),
      plan,
      returned,
      rowsRead: cursor.rowsRead,
    })
  );
};

const runAll = (sql: SqlStorage, fixture: string, tiedAt: number) => {
  for (const [name, query] of Object.entries(QUERIES)) {
    const params: SqlValue[] =
      name === "tied" ? ["STATUS", tiedAt] : ["STATUS", SINCE];
    probe(sql, `${fixture}: ${name}`, query, ...params);
  }
};

const fixtures: Record<string, (db: Db) => number> = {
  // Every Email its own same-subject Thread, distinct receivedAt; the fallback misses them all.
  miss: (db) => {
    seedSubjectThreads(db, TOTAL, NOW, false);
    return NOW - 1001;
  },
  // A 10k-Email notification Thread among 250k whose two newest Emails share a receivedAt.
  "notification tie": (db) => {
    seedNotificationThread(db, 10_000, TOTAL, NOW);
    db.run("UPDATE emails SET receivedAt = ? WHERE id = 2", NOW - 2000);
    return NOW - 2000;
  },
  // Every Email its own same-subject Thread, all at one receivedAt.
  tie: (db) => {
    seedSubjectThreads(db, TOTAL, NOW, true);
    return NOW - 1000;
  },
};

test.each(Object.keys(fixtures))("subject fallback plans: %s", async (name) => {
  const stub = env.ACCOUNT.get(env.ACCOUNT.idFromName(`fallback-plan-${name}`));
  await runInDurableObject(stub, (instance: AccountDO, state) => {
    instance.store.initialize("subject-fallback-plan");
    const tiedAt = fixtures[name]?.(instance.db) ?? 0;
    const { sql } = state.storage;
    runAll(sql, name, tiedAt);
    const start = performance.now();
    sql.exec(
      "CREATE INDEX emails_subject_thread ON emails (normalizedSubject, receivedAt, threadId)"
    );
    console.log(
      JSON.stringify({
        label: `${name}: CREATE INDEX (normalizedSubject, receivedAt, threadId)`,
        ms: Math.round(performance.now() - start),
      })
    );
    runAll(sql, `${name} + covering index`, tiedAt);
  });
});
