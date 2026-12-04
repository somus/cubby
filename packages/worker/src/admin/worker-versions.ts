// Worker version history for the rollback gate. The directory
// package's `worker_versions` table holds one integer schema version per Worker version, so the
// three class versions are packed into it, three decimal digits each.
import type { Db, DirectoryStore } from "@cubby/directory";
import { Result } from "@cubby/result";

import { SCHEMA_VERSIONS } from "../schema-versions";
import type { SchemaVersions } from "../schema-versions";

const DIGITS = 1000;

export interface WorkerVersionRecord {
  version: string;
  schemaVersions: SchemaVersions;
  recordedAt: number;
}

const pack = ({ Directory, Account, PushHub }: SchemaVersions): number => {
  for (const value of [Directory, Account, PushHub]) {
    if (!Number.isSafeInteger(value) || value < 0 || value >= DIGITS) {
      throw new RangeError(`Schema version ${value} cannot be recorded`);
    }
  }
  return (Directory * DIGITS + Account) * DIGITS + PushHub;
};

const unpack = (packed: number): SchemaVersions => ({
  Account: Math.floor(packed / DIGITS) % DIGITS,
  Directory: Math.floor(packed / (DIGITS * DIGITS)),
  PushHub: packed % DIGITS,
});

const record = (row: {
  workerVersionId: string;
  schemaVersion: number;
  deployedAt: number;
}): WorkerVersionRecord => ({
  recordedAt: row.deployedAt,
  schemaVersions: unpack(row.schemaVersion),
  version: row.workerVersionId,
});

/**
 * Records this build's version with the schema versions compiled into it. Recording a known
 * version returns its stored record unchanged.
 */
export const recordRunningVersion = (
  store: DirectoryStore,
  version: string
): Result<WorkerVersionRecord, unknown> => {
  const existing = store.getWorkerVersion(version);
  if (existing.isOk()) {
    return Result.ok(record(existing.value));
  }
  return store
    .recordWorkerVersion(version, pack(SCHEMA_VERSIONS))
    .map((row) => record(row));
};

/** Every recorded version, oldest first. */
export const listWorkerVersions = (db: Db): WorkerVersionRecord[] =>
  db
    .exec<{
      workerVersionId: string;
      schemaVersion: number;
      deployedAt: number;
    }>(
      "SELECT workerVersionId, schemaVersion, deployedAt FROM worker_versions ORDER BY deployedAt, workerVersionId"
    )
    .map((row) => record(row));
