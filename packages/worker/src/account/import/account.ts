// What a pull import's runner asks of its Account (ADR 0051): every write and read of the Import,
// each a step the Account runs as one operation. The runner is a queue consumer outside the
// Account, so each step is an RPC of its own (`importStep`), checked against the runner's lease; the
// steps' own work lives here, run against the store in the Account and in the tests.
import type {
  AccountStore,
  Db,
  HeldMessage,
  ImportCommit,
  ImportedMessage,
  ImportFolderProgress,
  ImportStatus,
} from "@cubby/store";

import type {
  AccountRpc,
  InternalContext,
  UploadRecord,
} from "../../contracts";
import { recentlyDeleted, retainUnheld } from "../blob-holds";
import { meta, putMeta } from "../persistence";
import { beginSlice, failSlice, finishSlice } from "./failure";
import type { BeginResult, SliceFailure, Stop } from "./failure";
import { rescheduleImportJob } from "./job";
import type { PlannedFolder } from "./plan";
import {
  commitGroup,
  commitSlowSkip,
  ImportRefusedError,
  patchFolder,
  pauseForRoom,
  startProgress,
} from "./progress";
import { ImportFatalError } from "./source";

/** An object a runner wrote to R2, whose cleanup row the Account keeps until an Email holds it. */
export interface Written {
  hash: string;
  size: number;
}

export interface CommitOptions {
  /** A `tooSlow` skip with nothing arrived: committed without counting as progress. */
  slow: boolean;
  /** The objects the group wrote: each gets its cleanup row in the commit. */
  written: readonly Written[];
  /** The temporary Upload a streamed message came from: it ends in the commit. */
  upload?: string;
  /** A message the commit stops at the soft limit pauses the Import until there is room. */
  pauseOnQuota?: boolean;
}

/** A group committed, and the objects the runner writes again (`rewrite`). */
export type Committed = ImportCommit & { rewrite: string[] };

/** The steps of an Import, as its runner calls them. */
export interface ImportAccount {
  /** Counts the slice and reads the Import, or `leased` when another runner holds it. */
  begin: () => Promise<BeginResult | "leased">;
  /** The Import's sealed password, or null once it expired. */
  credential: () => Promise<string | null>;
  startProgress: (
    planned: readonly PlannedFolder[]
  ) => Promise<ImportFolderProgress[] | null>;
  patchFolder: (
    index: number,
    patch: Partial<ImportFolderProgress>,
    advances?: boolean
  ) => Promise<ImportStatus | null>;
  held: (messages: readonly HeldMessage[]) => Promise<(number | null)[]>;
  commit: (
    index: number,
    messages: readonly ImportedMessage[],
    options: CommitOptions
  ) => Promise<Committed | ImportStatus | null>;
  /** Writes a temporary Upload's row; false when it is over the soft limit. */
  recordUpload: (upload: UploadRecord) => Promise<boolean>;
  /** Pauses the Import unless a message of `size` and its temporary copy fit the soft limit. */
  room: (size: number) => Promise<ImportStatus | null>;
  /** Pauses the Import until a message of `size` fits. */
  pause: (size: number) => Promise<ImportStatus | null>;
  /** Cleanup rows for objects a group wrote and did not commit, and the end of its Upload. */
  retain: (written: readonly Written[], upload: string | null) => Promise<void>;
  /** Completes a running Import: its status after. */
  complete: () => Promise<ImportStatus | null>;
  fail: (failure: SliceFailure) => Promise<Stop>;
  /** Ends the slice. */
  finish: () => Promise<void>;
  /**
   * Ends the runner's turn: its lease goes, and the Import's job runs again after `next`, or with
   * null settles what the slices left.
   */
  release: (next: number | null) => Promise<void>;
}

/** What the steps do besides the store: the clock, and the Account's cleanup rows and Uploads. */
export interface ImportAccountHooks {
  now: () => number;
  retainUnheld: (store: AccountStore, written: readonly Written[]) => void;
  discardUpload: (store: AccountStore, blobId: string) => void;
  /** When the Import's job runs again (`release`). */
  reschedule: (next: number | null) => void;
  /** Whether the blob delete job removed the object `hash` within the last day. */
  recentlyDeleted: (hash: string) => boolean;
}

/** The Account's own hooks at `now`: its cleanup rows, its Uploads' end and its import job. */
export const accountImportHooks = (
  db: Db,
  now: number
): ImportAccountHooks => ({
  discardUpload: (store, blobId) => {
    // Its row expires now and the upload expiry job deletes the object before the row.
    store.expireUpload(blobId);
    db.run(
      "UPDATE jobs SET dueAt = min(dueAt, ?) WHERE kind = 'upload expiry'",
      now
    );
  },
  now: () => now,
  recentlyDeleted: (hash) => recentlyDeleted(db, hash, now),
  reschedule: (next) => rescheduleImportJob(db, now, next),
  retainUnheld: (store, written) => retainUnheld(db, store, written, now),
});

/** A commit's status, paused until there is room when it stopped at the soft limit and may pause. */
const statusAfter = (
  [store, importId, hooks]: [AccountStore, string, ImportAccountHooks],
  result: ImportCommit,
  options: CommitOptions
): ImportStatus => {
  if (!options.pauseOnQuota || result.overQuota === null) {
    return result.status;
  }
  return (
    pauseForRoom(store, importId, result.overQuota, hooks.now()) ??
    result.status
  );
};

/** The steps against the Account's store, as one operation each. */
export const localImportAccount = (
  store: AccountStore,
  importId: string,
  hooks: ImportAccountHooks
): {
  [Step in keyof ImportAccount]: (
    ...args: Parameters<ImportAccount[Step]>
  ) => Awaited<ReturnType<ImportAccount[Step]>>;
} => ({
  begin: () => beginSlice(store, importId, hooks.now()),
  commit: (index, messages, options) => {
    // A message at or below the folder's committed UID is one a stale runner holds: never again.
    const lastUid = store.getImport(importId)?.progress[index]?.lastUid ?? 0;
    const fresh = messages.filter((message) => message.uid > lastUid);
    const dropped = messages.length - fresh.length;
    const result = (options.slow ? commitSlowSkip : commitGroup)(
      store,
      importId,
      index,
      fresh
    );
    hooks.retainUnheld(store, options.written);
    if (options.upload !== undefined) {
      hooks.discardUpload(store, options.upload);
    }
    if (typeof result !== "object" || result === null) {
      return result;
    }
    return {
      ...result,
      handled: result.handled + dropped,
      // Objects the blob delete job removed lately may have gone after the runner wrote them
      // (ADR 0039): the runner writes them again, now that an Email holds them.
      rewrite: options.written
        .map((object) => object.hash)
        .filter((hash) => hooks.recentlyDeleted(hash)),
      status: statusAfter([store, importId, hooks], result, options),
    };
  },
  complete: () =>
    store.getImport(importId)?.status === "running"
      ? store.updateImport(importId, { status: "completed" }).unwrap().status
      : null,
  credential: () => store.importCredential(importId),
  fail: (failure) => failSlice(store, importId, failure, hooks.now()),
  finish: () => finishSlice(store, importId),
  held: (messages) => store.heldImports(messages),
  patchFolder: (index, patch, advances) =>
    patchFolder(store, importId, index, patch, advances),
  pause: (size) => pauseForRoom(store, importId, size, hooks.now()),
  recordUpload: (upload) => {
    const recorded = store.recordUpload(upload);
    if (recorded.isOk()) {
      return true;
    }
    if (recorded.error._tag === "overQuota") {
      return false;
    }
    throw recorded.error;
  },
  release: (next) => hooks.reschedule(next),
  retain: (written, upload) => {
    hooks.retainUnheld(store, written);
    if (upload !== null) {
      hooks.discardUpload(store, upload);
    }
  },
  room: (size) =>
    store.usedBytes() + 2 * size > store.settings().quotaSoftBytes
      ? pauseForRoom(store, importId, size, hooks.now())
      : null,
  startProgress: (planned) => startProgress(store, importId, planned),
});

/** The steps run in the caller, for the tests: each a resolved promise. */
export const directImportAccount = (
  steps: ReturnType<typeof localImportAccount>
): ImportAccount =>
  Object.fromEntries(
    Object.entries(steps).map(([name, step]) => [
      name,
      (...args: unknown[]) => {
        try {
          return Promise.resolve(
            (step as (...given: unknown[]) => unknown)(...args)
          );
        } catch (error) {
          return Promise.reject(error);
        }
      },
    ])
  ) as unknown as ImportAccount;

export type ImportStepName = keyof ImportAccount;

export interface ImportStepRequest {
  importId: string;
  /** The runner's lease, from its `begin`; absent on `begin`. */
  lease?: string;
  step: ImportStepName;
  args: unknown[];
}

/**
 * A step's answer over RPC: its value, the lease a `begin` took, or the error the step threw that
 * the runner acts on (an RPC keeps only an error's message).
 */
export type ImportStepResult =
  | { value: unknown; lease?: string }
  | { lost: true }
  | { refused: { message: string; reason: "refused" | "stalled" } }
  | { fatal: { message: string; type: string } };

/** A step's thrown error as its answer, when the runner acts on it; else it is thrown on. */
export const stepError = (error: unknown): ImportStepResult => {
  if (error instanceof ImportRefusedError) {
    return { refused: { message: error.message, reason: error.reason } };
  }
  if (error instanceof ImportFatalError) {
    return { fatal: { message: error.message, type: error.type } };
  }
  throw error;
};

/** Every step, as `importStep` accepts them. */
export const IMPORT_STEPS: ReadonlySet<ImportStepName> = new Set([
  "begin",
  "commit",
  "complete",
  "credential",
  "fail",
  "finish",
  "held",
  "patchFolder",
  "pause",
  "recordUpload",
  "release",
  "retain",
  "room",
  "startProgress",
]);

/** The steps that only clean up or record an end: they run for a disabled Account too. */
export const CLEANUP_STEPS: ReadonlySet<ImportStepName> = new Set([
  "fail",
  "finish",
  "release",
  "retain",
]);

/** The `meta` key of the lease of the runner of an Account's Import. */
const LEASE_KEY = "do_import_lease";
/**
 * How long a lease lasts without a step: past a consumer invocation's own end (`SLICE_ABORT`), and
 * within the import job's lease, which enqueues the Import again (`SLICE_LEASE`).
 */
export const IMPORT_LEASE_MS = 12 * 60_000;

/**
 * The lease a step runs under, renewed: its token; `leased` for a `begin` another runner's live
 * lease refuses; null for any other step whose lease another runner took over or released. A
 * `begin` without a live lease takes a new one; `release` gives it up; `retain` needs none.
 */
export const importLease = (
  db: Db,
  request: ImportStepRequest,
  now: number
): string | "leased" | null => {
  const held = JSON.parse(String(meta(db, LEASE_KEY) ?? "null")) as {
    importId: string;
    token: string;
    until: number;
  } | null;
  const same = held !== null && held.importId === request.importId;
  // A lease that expired with nobody taking it over is still its runner's.
  const ours = same && held.token === request.lease;
  if (request.step === "retain") {
    // Cleanup rows for objects written: idempotent, and owed whoever holds the lease now.
    return request.lease ?? "";
  }
  if (request.step === "begin" && same && !ours && held.until > now) {
    return "leased";
  }
  if (request.step !== "begin" && !ours) {
    return null;
  }
  const token = ours ? held.token : crypto.randomUUID();
  if (request.step === "release") {
    db.run("DELETE FROM meta WHERE key = ?", LEASE_KEY);
  } else {
    putMeta(
      db,
      LEASE_KEY,
      JSON.stringify({
        importId: request.importId,
        token,
        until: now + IMPORT_LEASE_MS,
      })
    );
  }
  return token;
};

/** A runner's lease was taken over or expired: its steps are refused and it stops. */
export class ImportLeaseLostError extends Error {
  override readonly name = "ImportLeaseLostError";
}

/** The steps of the Import `importId` as RPCs to its Account, under the lease `begin` takes. */
export const rpcImportAccount = (
  account: Pick<AccountRpc, "importStep">,
  ctx: InternalContext,
  importId: string
): ImportAccount => {
  let lease: string | undefined;
  const call = async (step: ImportStepName, args: unknown[]) => {
    const answer = await account.importStep(ctx, {
      args,
      importId,
      step,
      ...(lease === undefined ? {} : { lease }),
    });
    if ("lost" in answer) {
      throw new ImportLeaseLostError(
        "another runner took the Import, or this one's lease expired"
      );
    }
    if ("refused" in answer) {
      throw new ImportRefusedError(
        answer.refused.message,
        answer.refused.reason
      );
    }
    if ("fatal" in answer) {
      throw new ImportFatalError(answer.fatal.type, answer.fatal.message);
    }
    lease = answer.lease ?? lease;
    return answer.value;
  };
  return Object.fromEntries(
    [...IMPORT_STEPS].map((step) => [
      step,
      (...args: unknown[]) => call(step, args),
    ])
  ) as unknown as ImportAccount;
};
