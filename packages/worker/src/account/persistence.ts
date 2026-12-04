import { DOMAIN_SKELETONS_FINGERPRINT } from "@cubby/spam";
import { applyMigrations } from "@cubby/sql";
import type { Migration } from "@cubby/sql";
import type { Db } from "@cubby/store";

export const DAY = 86_400_000;
export const HOUR = 3_600_000;

/**
 * What a job run returns when it did nothing and waits for a later alarm: its due time and
 * attempts stay as they were, so it keeps its place in the queue (ADR 0050).
 */
export const WAITS = Symbol("waits");

export const meta = (db: Db, key: string): string | number | null =>
  db.exec<{ value: string | number }>(
    "SELECT value FROM meta WHERE key = ?",
    key
  )[0]?.value ?? null;

export const putMeta = (db: Db, key: string, value: string | number): void => {
  db.run(
    "INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
    key,
    value
  );
};

/** Upper bound on any retry delay a job derives from a peer (Directory `retryAfter`) or failures. */
export const MAX_RETRY_AFTER = 6 * HOUR;

export interface Job {
  id: number;
  kind: string;
  dueAt: number;
  payloadJson: string;
  attempts: number;
}

/** Inserts a job and returns its id. */
export const enqueue = (
  db: Db,
  kind: string,
  dueAt: number,
  payload: unknown = {}
): number => {
  const [row] = db.exec<{ id: number }>(
    "INSERT INTO jobs (kind, dueAt, payloadJson, attempts) VALUES (?, ?, ?, 0) RETURNING id",
    kind,
    dueAt,
    JSON.stringify(payload)
  );
  if (!row) {
    throw new Error("job insert returned no id");
  }
  return row.id;
};

/**
 * The job that rewrites the Correspondents' domain keys a page a run (`rekeyContactDomains`), and
 * the `meta` key naming the skeleton data they were last written under. Contacts have no deletion
 * path, so keys only accumulate. A change of the fingerprint, which moves with the confusables and
 * tldts data, rewrites the keys of every domain a Correspondent has, and leaves others in place. A
 * future contact deletion, or any change to domain normalization (`asciiDomain`, `addressDomain`),
 * must maintain these keys too, or come with a migration that empties `do_contact_domain_skeletons`
 * and its fingerprint, so the job fills it again: a fingerprint bump alone keeps keys of domains
 * no Correspondent has any more.
 */
export const CONTACT_DOMAINS_JOB = "contact domains";
export const CONTACT_DOMAINS_FINGERPRINT = "contact_domains_fingerprint";

/** Worker-owned `do_` tables, versioned independently of the store migrations. */
const ACCOUNT_MIGRATIONS: readonly Migration[] = [
  {
    statements: [
      `CREATE TABLE do_subscribers (hubId TEXT PRIMARY KEY, registeredAt INTEGER NOT NULL, lastOk INTEGER, failures INTEGER NOT NULL DEFAULT 0) WITHOUT ROWID`,
      `CREATE TABLE do_send_events (providerId TEXT NOT NULL, recipient TEXT NOT NULL, kind TEXT NOT NULL, at INTEGER NOT NULL, PRIMARY KEY(providerId, recipient, kind)) WITHOUT ROWID`,
    ],
    version: 1,
  },
  {
    statements: [
      // A send job (Sieve redirect) holds its message object for its lifetime.
      `CREATE TABLE do_blob_holds (jobId INTEGER PRIMARY KEY, hash TEXT NOT NULL, size INTEGER NOT NULL)`,
      `CREATE INDEX do_blob_holds_hash ON do_blob_holds (hash)`,
      // Hashes the blob delete job removed recently: a delivery of one asks the Worker to re-put it.
      `CREATE TABLE do_deleted_blobs (hash TEXT PRIMARY KEY, deletedAt INTEGER NOT NULL) WITHOUT ROWID`,
    ],
    version: 2,
  },
  {
    statements: [
      // One receipt per delivery id: a repeat of a committed delivery returns its recorded outcome.
      `CREATE TABLE do_delivery_receipts (deliveryId TEXT PRIMARY KEY, resultJson TEXT NOT NULL, at INTEGER NOT NULL) WITHOUT ROWID`,
      `CREATE INDEX do_delivery_receipts_at ON do_delivery_receipts (at)`,
    ],
    version: 3,
  },
  {
    statements: [
      // `dqs_cache`: Spamhaus DQS answers per registrable domain, kept for one hour.
      `CREATE TABLE do_dqs_cache (domain TEXT PRIMARY KEY, result TEXT NOT NULL, expiresAt INTEGER NOT NULL) WITHOUT ROWID`,
      `CREATE INDEX do_dqs_cache_expires ON do_dqs_cache (expiresAt)`,
    ],
    version: 4,
  },
  {
    // Its keys are written by the `contact domains` job, which `migrateAccount` queues as the
    // fingerprint is missing.
    statements: [
      // At most two keys per canonical domain. Empty registrable means null.
      `CREATE TABLE do_contact_domain_skeletons (
        skeleton TEXT NOT NULL,
        registrable TEXT NOT NULL,
        domain TEXT NOT NULL,
        PRIMARY KEY (skeleton, registrable, domain)
      ) WITHOUT ROWID`,
      `CREATE INDEX do_contact_domain_skeletons_domain ON do_contact_domain_skeletons (domain)`,
    ],
    version: 5,
  },
  {
    // The hub of the Personal Account's owner, whose Mailbox state is the owner's (ADR 0015,
    // docs/adr/0015-per-user-mailbox-state-and-buffered-limits.md). Set on each registration; 0
    // until a hub registers again. The column is added only when missing, so a store whose version
    // marker was moved back migrates again.
    rewrite: (db) => {
      if (
        db.exec(
          "SELECT 1 FROM pragma_table_info(?) WHERE name = ?",
          "do_subscribers",
          "owner"
        ).length === 0
      ) {
        db.run(
          "ALTER TABLE do_subscribers ADD COLUMN owner INTEGER NOT NULL DEFAULT 0"
        );
      }
    },
    statements: [],
    version: 6,
  },
  {
    // The hub of a User who reaches the Account by Object shares alone (ADR 0031): the change
    // types its shares show, as a JSON array, so no other type's state reaches it. Null for every
    // other hub. Added only when missing, as `owner` is.
    rewrite: (db) => {
      if (
        db.exec(
          "SELECT 1 FROM pragma_table_info(?) WHERE name = ?",
          "do_subscribers",
          "types"
        ).length === 0
      ) {
        db.run("ALTER TABLE do_subscribers ADD COLUMN types TEXT");
      }
    },
    statements: [],
    version: 7,
  },
  {
    // The event an accepted iMIP message is about, on its `sent` row, so a later bounce can set the
    // participant's scheduleStatus after the send job is gone. Added only when missing, as `owner` is.
    rewrite: (db) => {
      if (
        db.exec(
          "SELECT 1 FROM pragma_table_info(?) WHERE name = ?",
          "do_send_events",
          "eventId"
        ).length === 0
      ) {
        db.run("ALTER TABLE do_send_events ADD COLUMN eventId TEXT");
      }
    },
    statements: [],
    version: 8,
  },
];

/** `meta.do_schema_version` after `migrateAccount`; part of the Account's rollback-gate version. */
export const ACCOUNT_DO_SCHEMA_VERSION = ACCOUNT_MIGRATIONS.length;

/**
 * Applies pending Worker-owned migrations, each in its own transaction. When the contact domain
 * keys were written under other skeleton data, it queues their rewrite, which at 100k
 * Correspondents took 1.1 s in one wake (local workerd, 2026-10-29); without Correspondents there
 * is nothing to rewrite.
 */
export const migrateAccount = (db: Db): void => {
  applyMigrations(db, ACCOUNT_MIGRATIONS, {
    from: Number(meta(db, "do_schema_version") ?? 0),
    key: "do_schema_version",
    table: "meta",
  });
  if (
    meta(db, CONTACT_DOMAINS_FINGERPRINT) === DOMAIN_SKELETONS_FINGERPRINT ||
    db.exec("SELECT 1 FROM jobs WHERE kind = ? LIMIT 1", CONTACT_DOMAINS_JOB)
      .length > 0
  ) {
    return;
  }
  if (db.exec("SELECT 1 FROM contacts LIMIT 1").length === 0) {
    putMeta(db, CONTACT_DOMAINS_FINGERPRINT, DOMAIN_SKELETONS_FINGERPRINT);
  } else {
    enqueue(db, CONTACT_DOMAINS_JOB, 0);
  }
};

/** The recurring job kinds every enabled Account keeps queued, with the delay to each one's first run. */
const SEEDED_JOBS = [
  ["blob delete", HOUR],
  ["upload expiry", HOUR],
  ["history prune", DAY],
  ["vacation prune", DAY],
  ["submission prune", DAY],
  ["share expiry", HOUR],
  ["auto-empty", DAY],
  ["backup", DAY],
  ["trace retention", DAY],
  ["backup retention", DAY],
  ["blob reconcile", 7 * DAY],
] as const;

const SEEDED_KINDS_SQL = `SELECT DISTINCT kind FROM jobs WHERE kind IN (${SEEDED_JOBS.map(
  () => "?"
).join(", ")})`;

/** Queues each recurring job kind that has no job; the kinds queued are read in one statement. */
export const seedJobs = (db: Db, now: number): void => {
  const queued = new Set(
    db
      .exec<{ kind: string }>(
        SEEDED_KINDS_SQL,
        ...SEEDED_JOBS.map(([kind]) => kind)
      )
      .map((row) => row.kind)
  );
  for (const [kind, delay] of SEEDED_JOBS) {
    if (!queued.has(kind)) {
      enqueue(db, kind, now + delay);
    }
  }
};
