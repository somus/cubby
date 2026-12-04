// The pull import's progress in the store: the first slice's plan written as the Import's folders
// with their Mailboxes resolved, each folder's position, and each group's commit. Every function
// here runs inside one Account operation.
import type {
  AccountStore,
  ImportCommit,
  ImportedMessage,
  ImportFolderProgress,
  ImportStatus,
} from "@cubby/store";
import { progressedImportError } from "@cubby/store";

import { MAX_IMPORT_FOLDERS } from "./plan";
import type { FolderTarget, PlannedFolder } from "./plan";
import { ImportFatalError } from "./source";

/**
 * The Account's Mailboxes by parent and name, read once per plan; `ensurePath` adds what it creates.
 */
const mailboxIndex = (store: AccountStore): Map<string, string> =>
  new Map(
    store
      .listMailboxes()
      .map((mailbox) => [
        `${mailbox.parentId ?? ""}/${mailbox.name}`,
        mailbox.id,
      ])
  );

const keyOf = (parent: string | null, name: string): string =>
  `${parent ?? ""}/${name}`;

/** The Mailbox at `names`, creating what is missing; a name the store refuses stops at its parent. */
const ensurePath = (
  store: AccountStore,
  index: Map<string, string>,
  names: readonly string[]
): string => {
  let parent: string | null = null;
  for (const name of names) {
    const wanted = name.normalize("NFC");
    const key = keyOf(parent, wanted);
    const next: string | null =
      index.get(key) ?? store.createMailbox(wanted, parent).unwrapOr(null);
    if (next === null) {
      break;
    }
    index.set(key, next);
    parent = next;
  }
  return parent ?? store.mailboxIdByRole("archive");
};

const mailboxFor = (
  store: AccountStore,
  index: Map<string, string>,
  target: Exclude<FolderTarget, null>
): string =>
  "role" in target
    ? store.mailboxIdByRole(target.role)
    : ensurePath(store, index, target.path);

/**
 * The first slice's plan written as the Import's progress, with each folder's Mailbox resolved
 * (and created) now. Null when the Import stopped running meanwhile. More than
 * `MAX_IMPORT_FOLDERS` folders to read throws `tooManyFolders` before any Mailbox is created.
 */
export const startProgress = (
  store: AccountStore,
  importId: string,
  planned: readonly PlannedFolder[]
): ImportFolderProgress[] | null => {
  const current = store.getImport(importId);
  if (current?.status !== "running") {
    return null;
  }
  const read = planned.filter((folder) => folder.target !== null).length;
  if (read > MAX_IMPORT_FOLDERS) {
    throw new ImportFatalError(
      "tooManyFolders",
      `the mailbox has ${read} folders to read and an Import reads at most ${MAX_IMPORT_FOLDERS}; skip some with folderMap (a folder mapped to null is not read)`
    );
  }
  const index = mailboxIndex(store);
  const junk = store.mailboxIdByRole("junk");
  const progress = planned.map((folder): ImportFolderProgress => {
    const mailboxId =
      folder.target === null ? null : mailboxFor(store, index, folder.target);
    return {
      done: folder.target === null,
      duplicates: 0,
      folder: folder.folder,
      imported: 0,
      // A folder whose Mailbox is Junk, by role or by a folderMap path, marks its mail $junk.
      junk: mailboxId === junk,
      lastUid: 0,
      mailboxId,
      skipped: 0,
      total: 0,
      uidValidity: null,
      view: folder.view,
    };
  });
  // Planning is progress: the count of slices without it starts again.
  return store
    .updateImport(importId, {
      error: progressedImportError(current.error),
      failures: 0,
      progress,
    })
    .unwrap().progress;
};

/**
 * Changes one folder's progress; returns the Import's status, or null once it is gone. A patch that
 * `advances` the Import (a UID window read, a folder done) resets its count of slices without
 * progress, as a commit does.
 */
export const patchFolder = (
  store: AccountStore,
  importId: string,
  index: number,
  patch: Partial<ImportFolderProgress>,
  advances = false
): ImportStatus | null => {
  const current = store.getImport(importId);
  if (current?.status !== "running") {
    return current?.status ?? null;
  }
  const progress = current.progress.map((folder, at) =>
    at === index ? { ...folder, ...patch } : folder
  );
  return store
    .updateImport(importId, {
      progress,
      ...(advances
        ? { error: progressedImportError(current.error), failures: 0 }
        : {}),
    })
    .unwrap().status;
};

/**
 * A group the store refused, or one that made no progress (its first message did not arrive within
 * the group's budgets): the slice narrows it down to one message at a time.
 */
export class ImportRefusedError extends Error {
  override readonly name = "ImportRefusedError";
  readonly reason: "refused" | "stalled";

  constructor(message: string, reason: "refused" | "stalled" = "refused") {
    super(message);
    this.reason = reason;
  }
}

/**
 * Commits a group: its outcome, or the Import's status (null once it is gone) when it is no longer
 * running. A folder whose Mailbox was destroyed during the import continues into Archive, and its
 * mail is no longer marked `$junk`.
 */
export const commitGroup = (
  store: AccountStore,
  importId: string,
  index: number,
  messages: readonly ImportedMessage[]
): ImportCommit | ImportStatus | null => {
  const first = store.commitImported(importId, index, messages);
  if (first.isOk()) {
    return first.value;
  }
  const current = store.getImport(importId);
  const folder = current?.progress[index];
  if (!(current && folder) || current.status !== "running") {
    return current?.status ?? null;
  }
  if (
    folder.mailboxId !== null &&
    store.listMailboxes().some((mailbox) => mailbox.id === folder.mailboxId)
  ) {
    throw new ImportRefusedError(
      `the store refused the group: ${first.error._tag}`
    );
  }
  patchFolder(store, importId, index, {
    junk: false,
    mailboxId: store.mailboxIdByRole("archive"),
  });
  return store.commitImported(importId, index, messages).unwrap();
};

/**
 * Pauses the Import at the soft limit (`paused:quota`) for a streamed message of `size` bytes, until
 * there is room for it twice: its temporary Upload counts against quota as well as its Email until
 * the upload expiry job runs, and the commit checks the Email's room with the Upload counted. Room
 * for it once would resume the Import only to pause it again.
 */
export const pauseForRoom = (
  store: AccountStore,
  importId: string,
  size: number,
  now: number
): ImportStatus | null => {
  const current = store.getImport(importId);
  if (current?.status !== "running" && current?.status !== "paused:quota") {
    return current?.status ?? null;
  }
  return store
    .updateImport(importId, {
      error: {
        at: now,
        description: `the Account reached its storage soft limit; the Import resumes once there is room for a message of ${size} bytes and its temporary copy`,
        size: 2 * size,
        type: "overQuota",
      },
      status: "paused:quota",
    })
    .unwrap().status;
};

/**
 * Commits a group that only skips a message as `tooSlow`. That is no progress: the count of slices
 * without progress and the error streak stay as they were, so a server that never sends a body
 * backs off and fails the Import as `noProgress`.
 */
export const commitSlowSkip = (
  store: AccountStore,
  importId: string,
  index: number,
  messages: readonly ImportedMessage[]
): ImportCommit | ImportStatus | null => {
  const before = store.getImport(importId);
  const outcome = commitGroup(store, importId, index, messages);
  if (before && typeof outcome === "object" && outcome?.status === "running") {
    store
      .updateImport(importId, {
        error: before.error,
        failures: before.failures,
      })
      .unwrap();
  }
  return outcome;
};
