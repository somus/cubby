/* oxlint-disable no-await-in-loop -- outbox rows drain in order, one remote call at a time */
// The Directory's durable outbox. Admin writes
// record their side effects here in the same SQLite transaction as the write, so a crash, a lost
// `waitUntil` or an idempotent replay can never lose them. The Worker owns these `do_` tables; the
// directory package schema is never altered.
import type { Db, DirectoryStore } from "@cubby/directory";

import { migrateWorkerTables } from "./worker-schema";

const HOUR = 3_600_000;
const BASE_BACKOFF = 30_000;
const DRAIN_BATCH = 50;

/** Side effects of one admin write on Account DOs and Push hubs. */
export interface AdminEffects {
  /** Push a fresh `AccountSettings` snapshot to each of these Accounts. */
  affectedAccountIds?: string[];
  /**
   * Drop the Account from the User's Push hub, unregister the hub from the Account and forget the
   * User's Mailbox subscriptions there, unless a Grant exists again when the row runs.
   */
  revokedGrants?: { accountId: string; userId: string }[];
  /** New Grants: forget the User's Mailbox subscriptions there written before the Grant. */
  createdGrants?: { accountId: string; userId: string }[];
  /** Delete Identities using the Address from its former Account. */
  removedAddresses?: { accountId: string; address: string }[];
  /**
   * An Address added to a Shared Account: the Account makes it its first Identity if it has none
   * (ADR 0067).
   */
  sharedAddresses?: { accountId: string; address: string }[];
  /**
   * Sync the Address rules of these Domains routed by rules (ADR 0017,
   * docs/adr/0017-subdomain-domains-route-by-address-rules.md).
   */
  routingDomainIds?: string[];
  /** A deleted User's Principal: each Account they were shared in forgets their shares (ADR 0031). */
  forgottenSharees?: { accountId: string; principalId: string }[];
  /**
   * A User stopped reaching an Account by Object shares (`gone`: none left) or stopped being
   * subscribed in it: unless a Grant remains, their hub drops it and, when gone, it forgets them.
   */
  leftShares?: { accountId: string; userId: string; gone: boolean }[];
}

/** Every Account holding an Address on the Domain: their `sendingDomains` follow its readiness. */
const domainAccounts = (store: DirectoryStore, domainId: string): string[] => [
  ...new Set(
    store.listAddresses({ domainId }).map((address) => address.accountId)
  ),
];

/** Effects of a Domain status change: snapshots change only when `ready` is gained or lost. */
export const readinessEffects = (
  store: DirectoryStore,
  before: { status: string },
  after: { id: string; status: string }
): AdminEffects =>
  (before.status === "ready") === (after.status === "ready")
    ? {}
    : { affectedAccountIds: domainAccounts(store, after.id) };

type OutboxRow =
  | { kind: "settings"; accountId: string }
  | { kind: "revokeGrant"; accountId: string; userId: string; at: number }
  | { kind: "newGrant"; accountId: string; userId: string; at: number }
  | { kind: "removeIdentities"; accountId: string; address: string }
  | { kind: "startIdentity"; accountId: string; address: string }
  | { kind: "routingRules"; domainId: string }
  | { kind: "forgetSharee"; accountId: string; principalId: string }
  | {
      kind: "leftShares";
      accountId: string;
      userId: string;
      gone: boolean;
      at: number;
    };

/** Kinds read their state when they drain, so one pending row per payload carries every enqueue. */
const COALESCED: ReadonlySet<OutboxRow["kind"]> = new Set([
  "settings",
  "routingRules",
]);

export interface OutboxHandlers {
  settings: (accountId: string) => Promise<void>;
  /** `at` is when the Grant was revoked, in epoch ms. */
  revokeGrant: (accountId: string, userId: string, at: number) => Promise<void>;
  /** `at` is when the Grant was created, in epoch ms. */
  newGrant: (accountId: string, userId: string, at: number) => Promise<void>;
  removeIdentities: (accountId: string, address: string) => Promise<void>;
  /** Makes the Address a Shared Account's first Identity, unless it has one (ADR 0067). */
  startIdentity: (accountId: string, address: string) => Promise<void>;
  /** Syncs the Domain's Address rules with its Addresses as they are when the row drains. */
  routingRules: (domainId: string) => Promise<void>;
  forgetSharee: (accountId: string, principalId: string) => Promise<void>;
  /** `at` is when the share edge changed, in epoch ms. */
  leftShares: (
    accountId: string,
    userId: string,
    gone: boolean,
    at: number
  ) => Promise<void>;
}

const rowsOf = (effects: AdminEffects, at: number): OutboxRow[] => {
  const accounts = new Set(effects.affectedAccountIds);
  return [
    ...[...accounts].map((accountId): OutboxRow => ({
      accountId,
      kind: "settings",
    })),
    ...(effects.revokedGrants ?? []).map(
      ({ accountId, userId }): OutboxRow => ({
        accountId,
        at,
        kind: "revokeGrant",
        userId,
      })
    ),
    ...(effects.createdGrants ?? []).map(
      ({ accountId, userId }): OutboxRow => ({
        accountId,
        at,
        kind: "newGrant",
        userId,
      })
    ),
    ...(effects.removedAddresses ?? []).map(
      ({ accountId, address }): OutboxRow => ({
        accountId,
        address,
        kind: "removeIdentities",
      })
    ),
    ...(effects.sharedAddresses ?? []).map(
      ({ accountId, address }): OutboxRow => ({
        accountId,
        address,
        kind: "startIdentity",
      })
    ),
    ...[...new Set(effects.routingDomainIds)].map((domainId): OutboxRow => ({
      domainId,
      kind: "routingRules",
    })),
    ...(effects.forgottenSharees ?? []).map(
      ({ accountId, principalId }): OutboxRow => ({
        accountId,
        kind: "forgetSharee",
        principalId,
      })
    ),
    ...(effects.leftShares ?? []).map(
      ({ accountId, userId, gone }): OutboxRow => ({
        accountId,
        at,
        gone,
        kind: "leftShares",
        userId,
      })
    ),
  ];
};

/**
 * Records side effects. Call inside the admin write's transaction. A pending settings push for an
 * Account, or rule sync for a Domain, is coalesced, because its state is read when the row drains. A
 * row already in flight (claimed by a drain that has read that state) cannot carry the newer state,
 * so the enqueue bumps the row's generation instead: the drain then keeps the row and runs it again.
 */
export const enqueueEffects = (
  db: Db,
  effects: AdminEffects,
  now: number
): void => {
  migrateWorkerTables(db);
  for (const row of rowsOf(effects, now)) {
    const { kind, ...payload } = row;
    const text = JSON.stringify(payload);
    if (COALESCED.has(kind)) {
      const [pending] = db.exec<{ id: number; claimed: number | null }>(
        "SELECT id, claimed FROM do_outbox WHERE kind = ? AND payload = ? AND attempts = 0 ORDER BY id DESC LIMIT 1",
        kind,
        text
      );
      if (pending) {
        if (pending.claimed !== null) {
          db.run(
            "UPDATE do_outbox SET generation = generation + 1 WHERE id = ?",
            pending.id
          );
        }
        continue;
      }
    }
    db.run(
      "INSERT INTO do_outbox (kind, payload, nextAttemptAt, createdAt) VALUES (?, ?, ?, ?)",
      kind,
      text,
      now,
      now
    );
  }
};

/** Pending rows, oldest first; for tests. */
export const pendingEffects = (
  db: Db
): (OutboxRow & { attempts: number; lastError: string | null })[] => {
  migrateWorkerTables(db);
  return db
    .exec<{
      kind: OutboxRow["kind"];
      payload: string;
      attempts: number;
      lastError: string | null;
    }>("SELECT kind, payload, attempts, lastError FROM do_outbox ORDER BY id")
    .map((row) => ({
      ...(JSON.parse(row.payload) as Omit<OutboxRow, "kind">),
      attempts: row.attempts,
      kind: row.kind,
      lastError: row.lastError,
    })) as (OutboxRow & { attempts: number; lastError: string | null })[];
};

/** Whether a row has failed three times (`adminSideEffectsFailing`), reading at most one row. */
export const effectsFailing = (db: Db): boolean => {
  migrateWorkerTables(db);
  return (
    db.exec("SELECT 1 FROM do_outbox WHERE attempts >= 3 LIMIT 1").length > 0
  );
};

const run = (handlers: OutboxHandlers, row: OutboxRow): Promise<void> => {
  switch (row.kind) {
    case "settings": {
      return handlers.settings(row.accountId);
    }
    case "revokeGrant": {
      return handlers.revokeGrant(row.accountId, row.userId, row.at);
    }
    case "newGrant": {
      return handlers.newGrant(row.accountId, row.userId, row.at);
    }
    case "routingRules": {
      return handlers.routingRules(row.domainId);
    }
    case "forgetSharee": {
      return handlers.forgetSharee(row.accountId, row.principalId);
    }
    case "leftShares": {
      return handlers.leftShares(row.accountId, row.userId, row.gone, row.at);
    }
    case "startIdentity": {
      return handlers.startIdentity(row.accountId, row.address);
    }
    default: {
      return handlers.removeIdentities(row.accountId, row.address);
    }
  }
};

/**
 * Runs due rows in order. Each row is claimed at its generation before the remote call. A delivered
 * row is deleted only if no enqueue bumped its generation meanwhile; otherwise it is released and
 * due again at once, so the newer state is pushed by the next drain. A failed one backs off
 * exponentially (30 s, doubling, at most 1 h) and is retried by a later drain, normally the
 * Directory alarm. Returns the number of rows still pending.
 */
export const drainOutbox = async (
  db: Db,
  handlers: OutboxHandlers,
  now: () => number = Date.now
): Promise<number> => {
  migrateWorkerTables(db);
  const due = db.exec<{
    id: number;
    kind: OutboxRow["kind"];
    payload: string;
    attempts: number;
  }>(
    "SELECT id, kind, payload, attempts FROM do_outbox WHERE nextAttemptAt <= ? ORDER BY id LIMIT ?",
    now(),
    DRAIN_BATCH
  );
  for (const row of due) {
    const effect = {
      ...(JSON.parse(row.payload) as object),
      kind: row.kind,
    } as OutboxRow;
    const [claim] = db.exec<{ generation: number }>(
      "UPDATE do_outbox SET claimed = generation WHERE id = ? RETURNING generation",
      row.id
    );
    if (!claim) {
      continue;
    }
    try {
      await run(handlers, effect);
      const { changes } = db.run(
        "DELETE FROM do_outbox WHERE id = ? AND generation = ?",
        row.id,
        claim.generation
      );
      if (changes === 0) {
        db.run(
          "UPDATE do_outbox SET claimed = NULL, nextAttemptAt = ? WHERE id = ?",
          now(),
          row.id
        );
      }
    } catch (error) {
      db.run(
        "UPDATE do_outbox SET attempts = attempts + 1, claimed = NULL, nextAttemptAt = ?, lastError = ? WHERE id = ?",
        now() + Math.min(HOUR, BASE_BACKOFF * 2 ** row.attempts),
        error instanceof Error ? error.message : String(error),
        row.id
      );
    }
  }
  const [left] = db.exec<{ n: number }>("SELECT count(*) AS n FROM do_outbox");
  return left?.n ?? 0;
};
