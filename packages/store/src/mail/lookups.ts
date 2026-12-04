// Row lookups the AccountStore's mail operations share, read outside or inside a transaction.
import type { MailboxRole } from "@cubby/model";
import {
  Forbidden,
  InvalidProperties,
  NotFound,
  Panic,
  Result,
} from "@cubby/result";
import type { SqlValue } from "@cubby/sql";

import { readSettings } from "../core/account-store";
import type { StoreContext } from "../core/context";
import { parseId } from "../core/object-ids";
import type { Tx } from "../core/tx";
import { shareKey } from "../sharing/object-shares";
import type { ShareAccess } from "../sharing/object-shares";
import {
  MAILBOX_SHARE_LETTERS,
  intersect,
  readsMailbox,
  union,
} from "../sharing/rights";
import type { Letters } from "../sharing/rights";

/**
 * Who makes, renames, moves or destroys a Mailbox through Mailbox shares (ADR 0057 R8, R9): a
 * sharee (`sharesOnly`), to whom a Mailbox not shared with them does not exist, or a reader by
 * Grant whose Role's letters (`role`) their shares add to (ADR 0031's union).
 */
export interface ShareCreator {
  access: ShareAccess;
  sharesOnly: boolean;
  role: Letters;
}

export interface MailboxRow {
  id: number;
  parentId: number | null;
  name: string;
  role: MailboxRole | null;
  sortOrder: number;
  isSubscribed: number;
  uidValidity: number;
  uidNext: number;
  totalEmails: number;
  unreadEmails: number;
  totalThreads: number;
  unreadThreads: number;
}

export interface EmailRow {
  id: number;
  threadId: number;
  firstThreadId: number | null;
  blobHash: string;
  size: number;
  receivedAt: number;
  subject: string | null;
  messageId: string | null;
  recipientsJson: string;
  createdChange: number;
  updatedChange: number;
  /** 1 on an Email a sharee created through Mailbox shares (v36), else 0. */
  shareCreated: number;
}

/** Whether Mailbox `id` does not exist for a writer through shares: a sharee who does not read it. */
export const hiddenFrom = (id: number, creator: ShareCreator): boolean =>
  creator.sharesOnly &&
  !readsMailbox(creator.access.shares.get(shareKey("Mailbox", id)) ?? "");

/** The letters a writer through shares holds on Mailbox `id`: their Role's and their share's. */
export const heldThrough = (id: number, creator: ShareCreator): Letters =>
  union(
    creator.role,
    intersect(
      creator.access.shares.get(shareKey("Mailbox", id)) ?? "",
      MAILBOX_SHARE_LETTERS
    )
  );

/**
 * Why a Mailbox may not be renamed or moved, or null: a role Mailbox never is, and a `mover` through
 * Mailbox shares needs `x` on it (ADR 0057 R9).
 */
export const renameRefusal = (
  mailbox: { id: number; role: string | null },
  mover: ShareCreator | undefined
): Forbidden | null => {
  if (mailbox.role !== null) {
    return new Forbidden({
      description: "role Mailboxes cannot be renamed or moved",
    });
  }
  return mover !== undefined && !heldThrough(mailbox.id, mover).includes("x")
    ? new Forbidden({ description: "this Mailbox gives no mayRename" })
    : null;
};

export const mailboxRow = (
  ctx: StoreContext,
  id: number
): MailboxRow | undefined =>
  ctx.db.exec<MailboxRow>("SELECT * FROM mailboxes WHERE id = ?", id)[0];

/** The Mailbox `mailboxId` names, unless a `writer` through shares does not read it (`hiddenFrom`). */
export const mailboxSeenBy = (
  ctx: StoreContext,
  mailboxId: string,
  writer: ShareCreator | undefined
): MailboxRow | undefined => {
  const id = parseId(mailboxId);
  const mailbox = id === null ? undefined : mailboxRow(ctx, id);
  return mailbox !== undefined &&
    writer !== undefined &&
    hiddenFrom(mailbox.id, writer)
    ? undefined
    : mailbox;
};

export const renameRefusalOf = (
  ctx: StoreContext,
  mailboxId: string,
  mover?: ShareCreator
): NotFound | Forbidden | null => {
  const mailbox = mailboxSeenBy(ctx, mailboxId, mover);
  return mailbox === undefined
    ? new NotFound({ description: `Mailbox ${mailboxId} not found` })
    : renameRefusal(mailbox, mover);
};

export const roleId = (ctx: StoreContext, role: MailboxRole): number => {
  const [row] = ctx.db.exec<{ id: number }>(
    "SELECT id FROM mailboxes WHERE role = ?",
    role
  );
  if (!row) {
    throw new Panic({
      message: `role Mailbox ${role} missing; was the Account initialized?`,
    });
  }
  return row.id;
};

export const asideMailboxIds = (
  ctx: StoreContext
): { trash: string | null; junk: string | null } => {
  const [row = {}] = ctx.db.exec<Record<string, SqlValue>>(
    `SELECT (SELECT id FROM mailboxes WHERE role = 'trash') AS trash,
         (SELECT id FROM mailboxes WHERE role = 'junk') AS junk`
  );
  return {
    junk: (row.junk ?? null) === null ? null : String(row.junk),
    trash: (row.trash ?? null) === null ? null : String(row.trash),
  };
};

/**
 * The Trash and Junk ids in one statement. A json_each list of the Mailboxes a caller names would
 * read one more row per id than their point lookups (measured in workerd, 2026-10-22), so only
 * the two roles are folded.
 */
export const trashAndJunk = (
  ctx: StoreContext,
  tx?: Tx
): { trash: number; junk: number } => {
  const read = tx ? ctx.readOnce.get(tx)?.aside : undefined;
  if (read) {
    return read;
  }
  const row = asideMailboxIds(ctx);
  for (const role of ["trash", "junk"] as const) {
    if (row[role] === null) {
      throw new Panic({
        message: `role Mailbox ${role} missing; was the Account initialized?`,
      });
    }
  }
  const aside = { junk: Number(row.junk), trash: Number(row.trash) };
  if (tx) {
    ctx.readOnce.set(tx, { ...ctx.readOnce.get(tx), aside });
  }
  return aside;
};

/** Whether destroyed Emails are held (`settings().hold`), read once a transaction. */
export const holdIn = (ctx: StoreContext, tx: Tx): boolean => {
  const read = ctx.readOnce.get(tx);
  if (read?.hold !== undefined) {
    return read.hold;
  }
  const hold = readSettings(ctx).hold === true;
  ctx.readOnce.set(tx, { ...read, hold });
  return hold;
};

export const emailRow = (ctx: StoreContext, id: number): EmailRow | undefined =>
  ctx.db.exec<EmailRow>(
    `SELECT id, threadId, firstThreadId, blobHash, size, receivedAt, subject, messageId, recipientsJson,
         createdChange, updatedChange, coalesce(shareCreated, 0) AS shareCreated
       FROM emails WHERE id = ?`,
    id
  )[0];

/** Resolves a client Email id or returns the per-object mutation error. */
export const requireEmail = (
  ctx: StoreContext,
  emailId: string
): Result<EmailRow, NotFound> => {
  const id = parseId(emailId);
  const email = id === null ? undefined : emailRow(ctx, id);
  return email
    ? Result.ok(email)
    : Result.err(new NotFound({ description: `Email ${emailId} not found` }));
};

export const membershipsOf = (
  ctx: StoreContext,
  emailId: number
): { mailboxId: number; uid: number }[] =>
  ctx.db.exec(
    "SELECT mailboxId, uid FROM memberships WHERE emailId = ?",
    emailId
  );

/**
 * The requested Mailboxes, each of which must exist, but for one in `current`, the Email's
 * Memberships, that is gone (destroyed, its MAILBOX_DESTROY_JOB yet to reach the Email): that one
 * is left out, so the Email leaves it.
 */
const requestedMailboxes = (
  ctx: StoreContext,
  mailboxIds: readonly string[],
  current: ReadonlySet<number>
): Result<Set<number>, NotFound> => {
  const ids = new Set<number>();
  for (const raw of mailboxIds) {
    const id = parseId(raw);
    if (id !== null && mailboxRow(ctx, id)) {
      ids.add(id);
    } else if (id === null || !current.has(id)) {
      return Result.err(
        new NotFound({ description: `Mailbox ${raw} not found` })
      );
    }
  }
  return Result.ok(ids);
};

/**
 * Applies the label rules to a requested Mailbox set (`requestedMailboxes`): trash or junk
 * collapses to that one Mailbox; any other set is used as given.
 */
export const normalizeTargets = (
  ctx: StoreContext,
  mailboxIds: readonly string[],
  current: ReadonlySet<number> = new Set(),
  tx?: Tx
): Result<
  { ids: Set<number>; junk: number; trash: number },
  InvalidProperties | NotFound
> => {
  const requested = requestedMailboxes(ctx, mailboxIds, current);
  if (requested.isErr()) {
    return Result.err(requested.error);
  }
  const ids = requested.value;
  if (ids.size === 0) {
    return Result.err(
      new InvalidProperties({
        description: "an Email must be in at least one Mailbox",
        properties: ["mailboxIds"],
      })
    );
  }
  const { trash, junk } = trashAndJunk(ctx, tx);
  if (ids.has(trash) && ids.has(junk)) {
    return Result.err(
      new InvalidProperties({
        description: "an Email cannot be in both Trash and Junk",
        properties: ["mailboxIds"],
      })
    );
  }
  if (ids.has(trash)) {
    return Result.ok({ ids: new Set([trash]), junk, trash });
  }
  if (ids.has(junk)) {
    return Result.ok({ ids: new Set([junk]), junk, trash });
  }
  return Result.ok({ ids, junk, trash });
};
