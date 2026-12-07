// Forward-only schema migrations for the Directory Durable Object.
// Version 1 creates every Directory table with its uniqueness and foreign keys.
// Times are epoch milliseconds. Booleans are 0 or 1. JSON columns hold text.
import { applyMigrations, recordedVersion } from "@cubby/sql";
import type { Db, Migration } from "@cubby/sql";

const v1: Migration = {
  statements: [
    `CREATE TABLE meta (key TEXT PRIMARY KEY, value) WITHOUT ROWID`,
    // users.personalAccountId is an immediate foreign key, so the Account row is inserted first.
    // accounts.ownerUserId has none: a cycle would need deferred keys, and Durable Object SQLite resets
    // the whole object when a deferred key fails at commit. verifyInvariants checks the owner instead.
    `CREATE TABLE users (
      id TEXT PRIMARY KEY,
      kind TEXT NOT NULL CHECK (kind IN ('human', 'agent')),
      isOperator INTEGER NOT NULL DEFAULT 0,
      displayName TEXT NOT NULL DEFAULT '',
      externalIdentity TEXT NOT NULL UNIQUE,
      personalAccountId TEXT NOT NULL UNIQUE REFERENCES accounts(id),
      primaryAddress TEXT NOT NULL,
      createdAt INTEGER NOT NULL
    ) WITHOUT ROWID`,
    `CREATE TABLE accounts (
      id TEXT PRIMARY KEY,
      kind TEXT NOT NULL CHECK (kind IN ('personal', 'shared')),
      ownerUserId TEXT UNIQUE,
      name TEXT NOT NULL,
      displayName TEXT NOT NULL,
      createdAt INTEGER NOT NULL,
      locationHint TEXT,
      settingsJson TEXT NOT NULL DEFAULT '{}',
      traceUntil INTEGER,
      disabled INTEGER NOT NULL DEFAULT 0,
      disabledAt INTEGER,
      eraseAfter INTEGER,
      removedGrantsJson TEXT,
      hold INTEGER NOT NULL DEFAULT 0,
      -- Set by beginErasure before the first erasure step; blocks hold and undelete from then on.
      erasing INTEGER NOT NULL DEFAULT 0,
      usageBytes INTEGER NOT NULL DEFAULT 0,
      usageUpdatedAt INTEGER,
      CHECK ((kind = 'personal') = (ownerUserId IS NOT NULL))
    ) WITHOUT ROWID`,
    `CREATE INDEX accounts_erase ON accounts (eraseAfter) WHERE disabled = 1`,
    `CREATE TABLE domains (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL UNIQUE,
      zoneId TEXT NOT NULL,
      status TEXT NOT NULL CHECK (status IN
        ('planned', 'routing', 'routed', 'sending', 'ready', 'degraded', 'removing')),
      -- Set exactly while status is degraded: the status reconcile will restore.
      statusBeforeDegraded TEXT CHECK (statusBeforeDegraded IN ('routed', 'sending', 'ready')),
      stepResultsJson TEXT NOT NULL DEFAULT '{}',
      createdRecordsJson TEXT NOT NULL DEFAULT '[]',
      sendingSubdomainId TEXT,
      dkimSelector TEXT,
      returnPathDomain TEXT,
      eventSubscriptionId TEXT,
      catchAllAccountId TEXT REFERENCES accounts(id) ON DELETE SET NULL,
      lastCheckedAt INTEGER,
      lastError TEXT,
      createdAt INTEGER NOT NULL
    ) WITHOUT ROWID`,
    `CREATE TABLE addresses (
      address TEXT PRIMARY KEY,
      localPart TEXT NOT NULL,
      domainId TEXT NOT NULL REFERENCES domains(id),
      accountId TEXT NOT NULL REFERENCES accounts(id),
      createdAt INTEGER NOT NULL,
      UNIQUE (domainId, localPart)
    ) WITHOUT ROWID`,
    `CREATE INDEX addresses_account ON addresses (accountId, createdAt)`,
    `CREATE TABLE grants (
      id TEXT PRIMARY KEY,
      userId TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      accountId TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
      role TEXT NOT NULL CHECK (role IN ('reader', 'member', 'admin')),
      createdAt INTEGER NOT NULL,
      UNIQUE (userId, accountId)
    ) WITHOUT ROWID`,
    `CREATE INDEX grants_account ON grants (accountId)`,
    `CREATE TABLE app_passwords (
      id TEXT PRIMARY KEY,
      hash TEXT NOT NULL UNIQUE,
      userId TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      label TEXT NOT NULL,
      createdAt INTEGER NOT NULL,
      lastUsedAt INTEGER
    ) WITHOUT ROWID`,
    `CREATE INDEX app_passwords_user ON app_passwords (userId)`,
    `CREATE TABLE session_tokens (
      hash TEXT PRIMARY KEY,
      userId TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      createdAt INTEGER NOT NULL,
      lastUsedAt INTEGER NOT NULL,
      expiresAt INTEGER NOT NULL
    ) WITHOUT ROWID`,
    `CREATE INDEX session_tokens_user ON session_tokens (userId)`,
    `CREATE INDEX session_tokens_expires ON session_tokens (expiresAt)`,
    `CREATE TABLE ws_tickets (
      token TEXT PRIMARY KEY,
      userId TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      expiresAt INTEGER NOT NULL
    ) WITHOUT ROWID`,
    `CREATE INDEX ws_tickets_expires ON ws_tickets (expiresAt)`,
    `CREATE TABLE share_tokens (
      token TEXT PRIMARY KEY,
      accountId TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
      shareId TEXT NOT NULL,
      expiresAt INTEGER NOT NULL,
      UNIQUE (accountId, shareId)
    ) WITHOUT ROWID`,
    `CREATE INDEX share_tokens_expires ON share_tokens (expiresAt)`,
    `CREATE TABLE outbound (
      providerMessageId TEXT NOT NULL,
      recipient TEXT NOT NULL,
      accountId TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
      submissionId TEXT NOT NULL,
      expiresAt INTEGER NOT NULL,
      PRIMARY KEY (providerMessageId, recipient)
    ) WITHOUT ROWID`,
    `CREATE INDEX outbound_account ON outbound (accountId)`,
    `CREATE INDEX outbound_expires ON outbound (expiresAt)`,
    `CREATE TABLE send_counters (
      scope TEXT NOT NULL CHECK (scope IN ('domain', 'server')),
      key TEXT NOT NULL,
      day TEXT NOT NULL,
      count INTEGER NOT NULL CHECK (count >= 0),
      PRIMARY KEY (scope, key, day)
    ) WITHOUT ROWID`,
    `CREATE TABLE audit (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      time INTEGER NOT NULL,
      actorUserId TEXT,
      action TEXT NOT NULL,
      resourceType TEXT NOT NULL,
      resourceId TEXT NOT NULL,
      beforeJson TEXT,
      afterJson TEXT,
      requestId TEXT,
      clientIp TEXT
    )`,
    `CREATE INDEX audit_time ON audit (time)`,
    `CREATE INDEX audit_actor ON audit (actorUserId, time)`,
    `CREATE INDEX audit_resource ON audit (resourceType, resourceId, time)`,
    `CREATE TABLE idempotency_keys (
      actorUserId TEXT NOT NULL,
      key TEXT NOT NULL,
      -- Method, path and body hash of the first request; a reuse with another request is refused.
      fingerprint TEXT NOT NULL,
      status INTEGER NOT NULL,
      body TEXT NOT NULL,
      expiresAt INTEGER NOT NULL,
      PRIMARY KEY (actorUserId, key)
    ) WITHOUT ROWID`,
    `CREATE INDEX idempotency_keys_expires ON idempotency_keys (expiresAt)`,
    // The rollback gate: the deploy script records each Worker version's schema version here.
    `CREATE TABLE worker_versions (
      workerVersionId TEXT PRIMARY KEY,
      schemaVersion INTEGER NOT NULL,
      deployedAt INTEGER NOT NULL
    ) WITHOUT ROWID`,
    `CREATE TABLE settings (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL,
      updatedAt INTEGER NOT NULL,
      updatedBy TEXT
    ) WITHOUT ROWID`,
  ],
  version: 1,
};

/**
 * Account placement (ADR 0013, docs/adr/0013-durable-object-placement.md). `generation` names the
 * Account's current Durable Object: the id itself at 0, `<id>-g<n>` after a move. `placedAt` is
 * null until the Account's object is first used, which records where that use came from. Accounts
 * that existed before this migration were already created by the Directory's settings push, so they
 * count as placed, `unrecorded`.
 */
const v2: Migration = {
  statements: [
    "ALTER TABLE accounts ADD COLUMN generation INTEGER NOT NULL DEFAULT 0",
    "ALTER TABLE accounts ADD COLUMN placedAt INTEGER",
    "ALTER TABLE accounts ADD COLUMN placedColo TEXT",
    "ALTER TABLE accounts ADD COLUMN placedContinent TEXT",
    "ALTER TABLE accounts ADD COLUMN placedVia TEXT",
    "UPDATE accounts SET placedAt = createdAt, placedVia = 'unrecorded'",
  ],
  version: 2,
};

/**
 * Partial indexes for the alert evaluation, so each condition reads only the rows it names:
 * Accounts whose sending is suspended, degraded Domains and Operators.
 */
const v3: Migration = {
  statements: [
    // json_type throws on malformed JSON, so a malformed settingsJson fails this build and any write
    // of one; no writer produces it (setAccountSettings stores JSON.stringify output).
    `CREATE INDEX accounts_suspended ON accounts (createdAt, id)
      WHERE json_type(settingsJson, '$.sendingSuspended') = 'true'`,
    "CREATE INDEX domains_degraded ON domains (name) WHERE status = 'degraded'",
    "CREATE INDEX users_operators ON users (createdAt, id) WHERE isOperator = 1",
  ],
  version: 3,
};

/**
 * Partial indexes for the Directory job's reads on every run, so each reads only the rows it acts
 * on: Accounts whose erasure began, deleted unheld Accounts by `eraseAfter`, and Domains waiting
 * for routing readiness. `accounts_due` replaces `accounts_erase`, which also held the held
 * Accounts and those already erasing.
 */
const v4: Migration = {
  statements: [
    "CREATE INDEX accounts_erasing ON accounts (eraseAfter) WHERE erasing = 1",
    `CREATE INDEX accounts_due ON accounts (eraseAfter)
      WHERE disabled = 1 AND hold = 0 AND erasing = 0`,
    "DROP INDEX accounts_erase",
    "CREATE INDEX domains_routing ON domains (name) WHERE status = 'routing'",
  ],
  version: 4,
};

/**
 * Object shares (ADR 0031): which Users reach which Accounts by them, derived from the Accounts'
 * own records by their `share edge` jobs. `kinds` is the JSON array of the collection types shared;
 * `subscribed` says the User is subscribed to at least one shared record there, which the Session
 * needs (RFC 9670 §1.4). A User's or an Account's deletion takes its edges.
 */
const v5: Migration = {
  statements: [
    `CREATE TABLE share_edges (
      userId TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      accountId TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
      kinds TEXT NOT NULL,
      subscribed INTEGER NOT NULL,
      updatedAt INTEGER NOT NULL,
      PRIMARY KEY (userId, accountId)
    ) WITHOUT ROWID`,
    "CREATE INDEX share_edges_account ON share_edges (accountId)",
  ],
  version: 5,
};

/**
 * App password scopes (ADR 0056): `readOnly` makes every Role the password reaches a reader's,
 * and `accountIdsJson`, when set, is the JSON array of the only Accounts it reaches. Existing
 * passwords keep every right of their User. Both are schema changes alone, so they fit any wake.
 */
const v6: Migration = {
  statements: [
    "ALTER TABLE app_passwords ADD COLUMN readOnly INTEGER NOT NULL DEFAULT 0",
    "ALTER TABLE app_passwords ADD COLUMN accountIdsJson TEXT",
  ],
  version: 6,
};

/**
 * Restricted app passwords (ADR 0065): `allowJson`, when set, is the sorted JSON array of the only
 * Permissions the password holds. Existing passwords keep every right their scope left them. A
 * schema change alone, so it fits any wake.
 */
const v7: Migration = {
  statements: ["ALTER TABLE app_passwords ADD COLUMN allowJson TEXT"],
  version: 7,
};

/** Every migration in version order. Append only; never edit a released version. */
const MIGRATIONS: readonly Migration[] = [v1, v2, v3, v4, v5, v6, v7];

/** The version this build migrates to. */
export const LATEST_SCHEMA_VERSION = MIGRATIONS.at(-1)?.version ?? 0;

const SCHEMA_VERSION = { key: "schema_version", table: "meta" };

/** Reads `meta.schema_version`; 0 for an empty Directory. */
export const schemaVersion = (db: Db): number =>
  recordedVersion(db, SCHEMA_VERSION);

/**
 * Applies pending migrations in order, each in its own transaction, recording `meta.schema_version`.
 * A failing migration throws and leaves the Directory at the last good version. Returns the version reached.
 * `target` stops at an earlier version, for the migrations bench.
 */
export const migrate = (
  db: Db,
  target: number = LATEST_SCHEMA_VERSION
): number =>
  applyMigrations(db, MIGRATIONS, {
    ...SCHEMA_VERSION,
    from: schemaVersion(db),
    target,
  });
