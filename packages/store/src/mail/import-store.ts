// The AccountStore's pull imports: their rows, credentials and the commit of imported messages.
import type { DeliveryRecord } from "@cubby/model";
import {
  AlreadyExists,
  InvalidProperties,
  NotFound,
  Result,
} from "@cubby/result";
import { IN_CHUNK, chunk, placeholders } from "@cubby/sql";

import { quotaBudget } from "../core/account-store";
import type { QuotaBudget } from "../core/account-store";
import type { StoreContext } from "../core/context";
import { parseId } from "../core/object-ids";
import { mutate } from "../core/transaction";
import type { Tx } from "../core/tx";
import { unconditional } from "../submission/mdn-store";
import { UNGUARDED } from "../submission/submission-store";
import { deliverIn, updateEmailIn } from "./email-store";
import {
  ACTIVE_IMPORT_STATUSES,
  MAX_SKIPPED_LISTED,
  importRow,
  importView,
  isActiveImport,
  progressedImportError,
  writeImport,
} from "./imports";
import type {
  HeldMessage,
  ImportCommit,
  ImportFolderProgress,
  ImportInput,
  ImportPatch,
  ImportRow,
  ImportStatus,
  ImportView,
  ImportedMessage,
  SkippedMessage,
} from "./imports";
import { mailboxRow, membershipsOf } from "./lookups";

/** Roles whose copies of a message add no Mailbox to the Email an import already stored. */
const TRASH_OR_JUNK = new Set(["trash", "junk"]);

/** Counts one placed message of an import commit. */
const countPlaced = (
  outcome: ImportCommit,
  placed: "created" | "duplicates" | "merged"
): void => {
  outcome[placed] += 1;
  if (placed === "merged") {
    outcome.duplicates += 1;
  }
};

/** Names a skipped message on the Import while fewer than `MAX_SKIPPED_LISTED` are named. */
const listSkipped = (
  skipped: SkippedMessage[],
  folder: string,
  message: Extract<ImportedMessage, { skipped: string }>
): void => {
  if (skipped.length < MAX_SKIPPED_LISTED) {
    skipped.push({
      folder,
      reason: message.skipped,
      size: message.size ?? null,
      subject: message.subject ?? null,
      uid: message.uid,
    });
  }
};

/** The Import after a commit: progress saved, or paused at the soft limit. */
const committedPatch = (
  now: number,
  progress: ImportFolderProgress[],
  skippedMessages: SkippedMessage[],
  overQuota: number | null,
  currentError: ImportView["error"]
): ImportPatch =>
  overQuota === null
    ? {
        error: progressedImportError(currentError),
        failures: 0,
        progress,
        skippedMessages,
      }
    : {
        error: {
          at: now,
          description: `the Account reached its storage soft limit; the Import resumes once there is room for a message of ${overQuota} bytes`,
          size: overQuota,
          type: "overQuota",
        },
        failures: 0,
        progress,
        skippedMessages,
        status: "paused:quota",
      };

export const listImports = (ctx: StoreContext): ImportView[] =>
  ctx.db
    .exec<ImportRow>("SELECT * FROM imports ORDER BY createdAt, id")
    .map(importView);

export const getImport = (ctx: StoreContext, id: string): ImportView | null => {
  const row = importRow(ctx.db, id);
  return row ? importView(row) : null;
};

export const importCredential = (
  ctx: StoreContext,
  id: string
): string | null => importRow(ctx.db, id)?.encryptedPassword ?? null;

export const createImport = (
  ctx: StoreContext,
  input: ImportInput
): Result<void, AlreadyExists | InvalidProperties> =>
  mutate(ctx, (tx): Result<void, AlreadyExists | InvalidProperties> => {
    const [active] = ctx.db.exec<{ id: string }>(
      `SELECT id FROM imports WHERE status IN (${placeholders(ACTIVE_IMPORT_STATUSES.length)}) LIMIT 1`,
      ...ACTIVE_IMPORT_STATUSES
    );
    if (active) {
      return Result.err(
        new AlreadyExists({
          description:
            "the Account already has an Import that has not finished; cancel it first",
          existingId: active.id,
        })
      );
    }
    if (input.id.length === 0 || importRow(ctx.db, input.id)) {
      return Result.err(new InvalidProperties({ properties: ["id"] }));
    }
    const change = tx.changeId();
    ctx.db.run(
      `INSERT INTO imports (id, host, port, username, encryptedPassword, credentialExpiresAt,
             folderMapJson, status, progressJson, errorJson, failures, createdAt, updatedAt,
             completedAt, createdChange, updatedChange)
           VALUES (?, ?, ?, ?, ?, ?, ?, 'queued', '[]', NULL, 0, ?, ?, NULL, ?, ?)`,
      input.id,
      input.host,
      input.port,
      input.username,
      input.encryptedPassword,
      input.credentialExpiresAt,
      input.folderMap === null ? null : JSON.stringify(input.folderMap),
      tx.now,
      tx.now,
      change,
      change
    );
    tx.record("Import", input.id, "created");
    return Result.ok();
  });

export const updateImport = (
  ctx: StoreContext,
  id: string,
  patch: ImportPatch
): Result<ImportView, NotFound> =>
  mutate(ctx, (tx): Result<ImportView, NotFound> => {
    const current = getImport(ctx, id);
    if (!current) {
      return Result.err(
        new NotFound({ description: `Import ${id} not found` })
      );
    }
    writeImport(ctx.db, tx.changeId(), tx.now, current, patch);
    tx.record("Import", id, "updated");
    return Result.ok(getImport(ctx, id) as ImportView);
  });

export const destroyImport = (
  ctx: StoreContext,
  id: string
): Result<void, NotFound> =>
  mutate(ctx, (tx): Result<void, NotFound> => {
    if (!importRow(ctx.db, id)) {
      return Result.err(
        new NotFound({ description: `Import ${id} not found` })
      );
    }
    ctx.db.run("DELETE FROM imports WHERE id = ?", id);
    tx.record("Import", id, "destroyed");
    return Result.ok();
  });

export const expireImportCredentials = (
  ctx: StoreContext,
  now: number = ctx.now()
): string[] => {
  const due = ctx.db.exec<{ id: string; status: string }>(
    "SELECT id, status FROM imports WHERE encryptedPassword IS NOT NULL AND credentialExpiresAt <= ?",
    now
  );
  for (const { id, status } of due) {
    updateImport(ctx, id, {
      error: {
        at: now,
        description:
          "the stored password was deleted 7 days after the Import started; start a new Import to continue (duplicates are skipped)",
        type: "credentialExpired",
      },
      status: isActiveImport(status) ? "failed" : (status as ImportStatus),
    }).unwrap();
  }
  return due.map((row) => row.id);
};

/** The running Import and one of its folders, or null. */
const runningImportFolder = (
  ctx: StoreContext,
  importId: string,
  folderIndex: number
): { current: ImportView; folder: ImportFolderProgress } | null => {
  const current = getImport(ctx, importId);
  const folder =
    current?.status === "running" ? current.progress[folderIndex] : undefined;
  return current && folder ? { current, folder } : null;
};

/** The running Import, its folder and the folder's Mailbox a commit writes to. */
const importTarget = (
  ctx: StoreContext,
  importId: string,
  folderIndex: number
): Result<
  {
    current: ImportView;
    folder: ImportFolderProgress;
    mailboxId: number;
    merging: boolean;
  },
  NotFound
> => {
  const running = runningImportFolder(ctx, importId, folderIndex);
  if (!running) {
    return Result.err(
      new NotFound({ description: `Import ${importId} is not running` })
    );
  }
  const { current, folder } = running;
  const mailbox = mailboxRow(ctx, parseId(folder.mailboxId ?? "") ?? 0);
  if (!mailbox) {
    return Result.err(
      new NotFound({ description: `Mailbox ${folder.mailboxId} not found` })
    );
  }
  return Result.ok({
    current,
    folder: { ...folder },
    mailboxId: mailbox.id,
    merging: !(folder.view || TRASH_OR_JUNK.has(mailbox.role ?? "")),
  });
};

/**
 * A duplicate: the folder's Mailbox added to the Email already stored (`merged`), unless the
 * folder is a view, Trash or Junk, or the Email is already there (`duplicates`).
 */
const mergeImported = (
  ctx: StoreContext,
  tx: Tx,
  existing: number,
  message: { mailboxId: number; merging: boolean }
): Result<"duplicates" | "merged", NotFound | InvalidProperties> => {
  const memberships = membershipsOf(ctx, existing).map((m) => m.mailboxId);
  if (!message.merging || memberships.includes(message.mailboxId)) {
    return Result.ok("duplicates");
  }
  const merged = unconditional(
    updateEmailIn(
      ctx,
      tx,
      String(existing),
      { mailboxIds: [...memberships, message.mailboxId].map(String) },
      null,
      "system",
      UNGUARDED
    )
  );
  return merged.isErr() ? Result.err(merged.error) : Result.ok("merged");
};

/**
 * A message matched before its fetch, matched again as `heldImports` does: a duplicate of the one
 * Email that holds it, or a stop (with no `overQuota`) when no single Email matches any more, so
 * the next slice fetches it.
 */
const placeHeld = (
  ctx: StoreContext,
  tx: Tx,
  message: HeldMessage,
  target: { mailboxId: number; merging: boolean }
): Result<
  "duplicates" | "merged" | { overQuota: null },
  NotFound | InvalidProperties
> => {
  // By Message-ID: left to itself the planner takes emails_received, whose rows for one second
  // can be many (a folder imported at once, a mailing list).
  const rows = ctx.db.exec<{ id: number }>(
    "SELECT id FROM emails INDEXED BY emails_message_id WHERE messageId = ? AND size = ? AND receivedAt = ? AND subject IS ? AND sentAt IS ? LIMIT 2",
    message.messageId,
    message.size,
    Date.parse(message.receivedAt),
    message.subject,
    message.sentAt
  );
  const [only] = rows;
  return rows.length === 1 && only
    ? mergeImported(ctx, tx, only.id, target)
    : Result.ok({ overQuota: null });
};

/**
 * An Email this Import created with the record's Message-ID, Date and Subject: a copy of the same
 * message in another folder whose bytes differ (a header the server added). A draft and the
 * message later sent from it share a Message-ID but not a Date, so they stay two Emails.
 */
const importedMessageId = (
  ctx: StoreContext,
  record: DeliveryRecord,
  since: number
): number | null => {
  const [own] = record.messageId;
  return own === undefined
    ? null
    : (ctx.db.exec<{ id: number }>(
        "SELECT id FROM emails WHERE messageId = ? AND createdChange >= ? AND sentAt IS ? AND subject IS ? ORDER BY id LIMIT 1",
        own,
        since,
        record.sentAt,
        record.subject
      )[0]?.id ?? null);
};

/** Whether an Email holds this content: a duplicate by content, which adds no bytes. */
const blobHeldByEmail = (ctx: StoreContext, hash: string): boolean =>
  ctx.db.exec("SELECT 1 FROM emails WHERE blobHash = ? LIMIT 1", hash).length >
  0;

/**
 * One imported message: `created`, a `duplicates` left where it is, a duplicate `merged` into the
 * folder's Mailbox, or a stop with its size as `overQuota` when it is new and does not fit within
 * the soft limit.
 */
const placeImported = (
  ctx: StoreContext,
  tx: Tx,
  message: {
    record: DeliveryRecord;
    keywords: readonly string[];
    mailboxId: number;
    junk: boolean;
    merging: boolean;
    since: number;
    budget: QuotaBudget;
  }
): Result<
  "created" | "duplicates" | "merged" | { overQuota: number },
  NotFound | InvalidProperties
> => {
  const { record, budget } = message;
  const existing = importedMessageId(ctx, record, message.since);
  if (existing !== null) {
    return mergeImported(ctx, tx, existing, message);
  }
  if (!(budget.fits(record.size) || blobHeldByEmail(ctx, record.blobHash))) {
    return Result.ok({ overQuota: record.size });
  }
  const delivered = deliverIn(ctx, tx, record, {
    clampKeywords: true,
    keywords: [...message.keywords, ...(message.junk ? ["$junk"] : [])],
    mailboxIds: [String(message.mailboxId)],
  });
  if (delivered.isErr()) {
    return Result.err(delivered.error);
  }
  if (!delivered.value.created) {
    return mergeImported(ctx, tx, Number(delivered.value.emailId), message);
  }
  if (delivered.value.blobWasNew) {
    budget.add(record.size);
  }
  return Result.ok("created");
};

export const commitImported = (
  ctx: StoreContext,
  importId: string,
  folderIndex: number,
  messages: readonly ImportedMessage[]
): Result<ImportCommit, NotFound | InvalidProperties> =>
  mutate(ctx, (tx): Result<ImportCommit, NotFound | InvalidProperties> => {
    const target = importTarget(ctx, importId, folderIndex);
    if (target.isErr()) {
      return target;
    }
    const { current, folder, mailboxId, merging } = target.value;
    const budget = quotaBudget(ctx);
    const skipped = [...current.skippedMessages];
    const outcome: ImportCommit = {
      created: 0,
      duplicates: 0,
      handled: 0,
      merged: 0,
      overQuota: null,
      skipped: 0,
      status: current.status,
    };
    for (const message of messages) {
      if ("skipped" in message) {
        outcome.skipped += 1;
        listSkipped(skipped, folder.folder, message);
      } else {
        const placed =
          "held" in message
            ? placeHeld(ctx, tx, message.held, { mailboxId, merging })
            : placeImported(ctx, tx, {
                budget,
                junk: folder.junk,
                keywords: message.keywords,
                mailboxId,
                merging,
                record: message.record,
                since: current.createdChange,
              });
        if (placed.isErr()) {
          return Result.err(placed.error);
        }
        if (typeof placed.value === "object") {
          outcome.overQuota = placed.value.overQuota;
          break;
        }
        countPlaced(outcome, placed.value);
      }
      outcome.handled += 1;
      folder.lastUid = Math.max(folder.lastUid, message.uid);
    }
    folder.imported += outcome.created;
    folder.duplicates += outcome.duplicates;
    folder.skipped += outcome.skipped;
    const patch = committedPatch(
      tx.now,
      current.progress.map((entry, index) =>
        index === folderIndex ? folder : entry
      ),
      skipped,
      outcome.overQuota,
      current.error
    );
    writeImport(ctx.db, tx.changeId(), tx.now, current, patch);
    tx.record("Import", importId, "updated");
    outcome.status = patch.status ?? current.status;
    return Result.ok(outcome);
  });

export const heldImports = (
  ctx: StoreContext,
  messages: readonly HeldMessage[]
): (number | null)[] => {
  const ids = [...new Set(messages.map((message) => message.messageId))];
  const rows = chunk(ids, IN_CHUNK).flatMap((slice) =>
    ctx.db.exec<{
      id: number;
      messageId: string;
      size: number;
      receivedAt: number;
      subject: string | null;
      sentAt: string | null;
    }>(
      `SELECT id, messageId, size, receivedAt, subject, sentAt FROM emails WHERE messageId IN (${placeholders(slice.length)})`,
      ...slice
    )
  );
  return messages.map((message) => {
    const receivedAt = Date.parse(message.receivedAt);
    const matches = rows.filter(
      (row) =>
        row.messageId === message.messageId &&
        row.size === message.size &&
        row.receivedAt === receivedAt &&
        row.subject === message.subject &&
        row.sentAt === message.sentAt
    );
    return matches.length === 1 ? (matches[0]?.id ?? null) : null;
  });
};
