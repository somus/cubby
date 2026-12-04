// The Account's `import` job. It deletes expired credentials, resumes a quota pause once there is
// room, and enqueues a turn of the Import for the import queue's consumer (`runImportTurn`, ADR
// 0051), which tells the Account when the job runs again as its turn ends. Meanwhile the job's due
// time is a lease: a turn lost with its invocation, or a message lost, is enqueued again once it
// passes.
import { ACTIVE_IMPORT_STATUSES } from "@cubby/store";
import type {
  AccountSettings,
  AccountStore,
  Db,
  ImportStatus,
} from "@cubby/store";

import { enqueue } from "../persistence";

export const IMPORT_JOB = "import";

const isActive = (status: ImportStatus): boolean =>
  ACTIVE_IMPORT_STATUSES.includes(status);
/** How long an enqueued turn holds the job: past its runner's lease (`IMPORT_LEASE_MS`). */
export const SLICE_LEASE = 16 * 60_000;
/** How often a quota pause looks for room again. */
export const QUOTA_RECHECK = 15 * 60_000;

/**
 * One run of the import job: the delay until it runs again, or null when no Import holds a
 * credential any more. `start` asks for a slice.
 */
export const importJob = (
  store: AccountStore,
  settings: Pick<AccountSettings, "quotaSoftBytes">,
  now: number,
  start: (importId: string) => void
): number | null => {
  store.expireImportCredentials(now);
  const current = store
    .listImports()
    .find((view) => view.credentialExpiresAt !== null);
  if (!current || current.credentialExpiresAt === null) {
    return null;
  }
  const untilExpiry = Math.max(1000, current.credentialExpiresAt - now);
  switch (current.status) {
    case "queued":
    case "running": {
      start(current.id);
      return Math.min(SLICE_LEASE, untilExpiry);
    }
    case "paused:quota": {
      const waiting = current.error?.size ?? 0;
      if (store.usedBytes() + waiting > settings.quotaSoftBytes) {
        return Math.min(QUOTA_RECHECK, untilExpiry);
      }
      store.updateImport(current.id, { status: "running" }).unwrap();
      start(current.id);
      return Math.min(SLICE_LEASE, untilExpiry);
    }
    default: {
      // Paused by its User: nothing runs until a resume wakes the job, but the credential still
      // expires on time.
      return untilExpiry;
    }
  }
};

/** Cancels every unfinished Import, deleting its credential: the Account was disabled. */
export const cancelImports = (store: AccountStore, now: number): void => {
  for (const view of store.listImports()) {
    if (view.credentialExpiresAt !== null) {
      store
        .updateImport(view.id, {
          error: {
            at: now,
            description: "the Account was disabled",
            type: "accountDisabled",
          },
          status: "canceled",
        })
        .unwrap();
    }
  }
};

/** Makes the import job due now, adding it when the Account has none. */
export const wakeImportJob = (db: Db, now: number): void => {
  const { changes } = db.run(
    "UPDATE jobs SET dueAt = min(dueAt, ?) WHERE kind = ?",
    now,
    IMPORT_JOB
  );
  if (changes === 0) {
    enqueue(db, IMPORT_JOB, now);
  }
};

/**
 * After a settings push (which is also how a restored Account is re-seeded): an unfinished Import
 * that has no credential, as one restored from a backup (backups never hold it), fails; one that
 * has one gets its job, due now, so a quota pause looks for room at once.
 */
export const reconcileImports = (
  db: Db,
  store: AccountStore,
  now: number
): void => {
  let waiting = false;
  for (const view of store.listImports()) {
    if (!isActive(view.status)) {
      continue;
    }
    if (view.credentialExpiresAt === null) {
      store
        .updateImport(view.id, {
          error: {
            at: now,
            description:
              "the stored password is not kept in backups; start a new Import (duplicates are skipped)",
            type: "credentialExpired",
          },
          status: "failed",
        })
        .unwrap();
    } else {
      waiting = true;
    }
  }
  if (waiting) {
    wakeImportJob(db, now);
  }
};

/** After a slice: the job runs again after `delay`; with none, it settles what the slice left. */
export const rescheduleImportJob = (
  db: Db,
  now: number,
  delay: number | null
): void => {
  // With no delay the job's next run deletes the job once no Import holds a credential, or waits
  // for a paused Import's credential to expire.
  db.run(
    "UPDATE jobs SET dueAt = ? WHERE kind = ?",
    now + (delay ?? 1000),
    IMPORT_JOB
  );
};
