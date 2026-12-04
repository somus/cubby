// The AccountStore's Mailbox mutations: create, update, destroy and subscriptions.
import {
  AlreadyExists,
  Forbidden,
  InvalidProperties,
  MailboxHasChild,
  MailboxHasEmail,
  NotFound,
  Panic,
  Result,
} from "@cubby/result";

import {
  accountIdOf,
  isUnsignedInt,
  readSettings,
} from "../core/account-store";
import { scopeOf } from "../core/change-tracking";
import type { StoreContext, Subscriber } from "../core/context";
import { parseId } from "../core/object-ids";
import { mutate } from "../core/transaction";
import type { Tx } from "../core/tx";
import {
  SHARE_CHILD_ALARM_JOB,
  dropSharesIn,
  inheritSharesIn,
  queueShareEdge,
  setSharesIn,
} from "../sharing/object-shares";
import type {
  ShareActor,
  ShareRequest,
  ShareTarget,
  ShareWriteError,
  SharedCollection,
} from "../sharing/object-shares";
import { destroyBudget, destroySpent } from "./destroy-budget";
import type { DestroyBudget } from "./destroy-budget";
import {
  emailRow,
  heldThrough,
  hiddenFrom,
  mailboxRow,
  mailboxSeenBy,
  membershipsOf,
  renameRefusal,
} from "./lookups";
import type { MailboxRow, ShareCreator } from "./lookups";
import {
  MAILBOX_DESTROY_JOB,
  MAX_MAILBOX_DEPTH,
  MAX_MAILBOX_NAME_OCTETS,
} from "./mailbox-rules";
import { destroyEmailIn, removeMembership } from "./write-steps";

export const encoder = new TextEncoder();

const invalidParent = (description: string) =>
  Result.err(new InvalidProperties({ description, properties: ["parentId"] }));

/** A store change with no User behind it, as the Operator's or a job's. */
export const NO_ACTOR: ShareActor = {
  credential: null,
  operator: true,
  principalId: null,
  role: null,
  userId: null,
};

export interface MailboxOptions {
  sortOrder?: number;
  isSubscribed?: boolean;
}

export interface MailboxPatch extends MailboxOptions {
  name?: string;
  parentId?: string | null;
}

interface MailboxValues {
  name: string;
  parentId: number | null;
  sortOrder: number;
}

/**
 * Whether a requested parentId differs from the current one, comparing parsed ids so equal ids in
 * another spelling are not a move. An id that does not parse counts as a move, which checkParent refuses.
 */
const isMove = (
  requested: string | null | undefined,
  current: number | null
): boolean => {
  if (requested === undefined) {
    return false;
  }
  if (requested === null) {
    return current !== null;
  }
  const parsed = parseId(requested);
  return parsed === null || parsed !== current;
};

/** Whether a creator through shares holds `k` on `parent`, from their Role or their share. */
const createsChildIn = (
  parent: number | null,
  creator: ShareCreator
): boolean => parent !== null && heldThrough(parent, creator).includes("k");

/** A parent that gives no `k` through shares. */
const noCreateChild = (): Forbidden =>
  new Forbidden({ description: "this Mailbox gives no mayCreateChild" });

/** The top level, the owner's, as the parent of a write through shares. */
const noParent = (): Forbidden =>
  new Forbidden({
    description:
      "a Mailbox made, moved or renamed through a share needs a parent that gives mayCreateChild",
  });

/**
 * Why a Mailbox may not be made or moved under `parentId` through Mailbox shares, before the parent
 * is read (ADR 0057 R8, R9): the top level is the owner's, `forbidden`; a parent a sharee does not
 * read is answered as one that does not exist, in the owner's words for a missing id (SH6); and one
 * they read without `k` is `forbidden`, before the nesting depth and cycle are checked, so those,
 * which count Mailboxes they cannot see (D9), answer only under a parent giving `k`. A sharee's
 * share names a live Mailbox, so this reads no row.
 */
const creatorRefusal = (
  parentId: string | null,
  creator: ShareCreator
): InvalidProperties | Forbidden | null => {
  if (parentId === null) {
    return noParent();
  }
  if (!creator.sharesOnly) {
    return null;
  }
  const id = parseId(parentId);
  if (id === null || hiddenFrom(id, creator)) {
    return new InvalidProperties({
      description: `parent Mailbox ${parentId} not found`,
      properties: ["parentId"],
    });
  }
  return createsChildIn(id, creator) ? null : noCreateChild();
};

/**
 * Why a Mailbox's Emails may not leave with it, or null: without `onDestroyRemoveEmails` they stay
 * (mailboxHasEmail); a `destroyer` through Mailbox shares removes their Memberships only with `t e`
 * there, as every removal of theirs needs (ADR 0057's ground rule). Every Membership of a Mailbox they
 * read is one they see, so the refusal names nothing hidden.
 */
const emailsRefusal = (
  mailboxId: number,
  onDestroyRemoveEmails: boolean,
  destroyer: ShareCreator | undefined
): MailboxHasEmail | Forbidden | null => {
  if (!onDestroyRemoveEmails) {
    return new MailboxHasEmail({ description: "the Mailbox still has Emails" });
  }
  const held =
    destroyer === undefined ? "te" : heldThrough(mailboxId, destroyer);
  return held.includes("t") && held.includes("e")
    ? null
    : new Forbidden({
        description: "removing its Emails needs mayRemoveItems",
      });
};

/**
 * The parent a writer through shares sees of a Mailbox: none above one under a parent a sharee does
 * not read, which they see at the top, so naming no parent there moves nothing (R9).
 */
const seenParent = (
  parentId: number | null,
  mover: ShareCreator | undefined
): number | null =>
  parentId !== null && mover !== undefined && hiddenFrom(parentId, mover)
    ? null
    : parentId;

/**
 * Why a `mover` through shares may not rename a Mailbox where it is, as a move there would be
 * refused (ADR 0057 D14): it needs `k` on a parent they see, so one they see at the top, the
 * Account's or below a parent they do not read, is `forbidden`. Checked before the name, so a
 * refused rename names no sibling. Reads no row.
 */
const renameInPlaceRefusal = (
  parentId: number | null,
  mover: ShareCreator
): Forbidden | null => {
  const parent = seenParent(parentId, mover);
  if (parent === null) {
    return noParent();
  }
  return createsChildIn(parent, mover) ? null : noCreateChild();
};

/** Why a Mailbox name is refused: invalid, or a sibling already has it. */
export type NameError = InvalidProperties | AlreadyExists;

export type DestroyMailboxError =
  | NotFound
  | Forbidden
  | MailboxHasChild
  | MailboxHasEmail;

/**
 * Validates a Mailbox name for a parent and returns it in NFC: non-blank, at most 200 UTF-8 octets,
 * unique among siblings (else alreadyExists), and never a case variant of "inbox" at the top level.
 */
const checkName = (
  ctx: StoreContext,
  requested: string,
  parentId: number | null,
  selfId: number | null,
  current: string | null = null
): Result<string, NameError> => {
  const name = requested.normalize("NFC");
  // `/` is IMAP's hierarchy delimiter (ADR 0031): refused in a new name, while a name that holds
  // one already keeps it and IMAP shows it with U+2215 (ADR 0038, docs/imap-conformance.md N2).
  if (name.includes("/") && name !== current) {
    return Result.err(
      new InvalidProperties({
        description: "name must not contain /",
        properties: ["name"],
      })
    );
  }
  if (parentId === null && name.toLowerCase() === "inbox") {
    return Result.err(
      new InvalidProperties({
        description: "the top-level name Inbox is reserved",
        properties: ["name"],
      })
    );
  }
  if (
    name.trim() === "" ||
    encoder.encode(name).length > MAX_MAILBOX_NAME_OCTETS
  ) {
    return Result.err(
      new InvalidProperties({
        description: `name must be non-blank and at most ${MAX_MAILBOX_NAME_OCTETS} UTF-8 octets`,
        properties: ["name"],
      })
    );
  }
  const [clash] = ctx.db.exec<{ id: number }>(
    "SELECT id FROM mailboxes WHERE coalesce(parentId, 0) = ? AND name = ? AND id IS NOT ?",
    parentId ?? 0,
    name,
    selfId
  );
  // RFC 8621 §2 forbids duplicate sibling names without naming the error; alreadyExists, with the
  // sibling as existingId (RFC 8620 §5.4), follows the jmapio suite maintainer's clarification.
  if (clash) {
    return Result.err(
      new AlreadyExists({
        description: "a sibling Mailbox already has this name",
        existingId: String(clash.id),
      })
    );
  }
  return Result.ok(name);
};

/**
 * Resolves a requested parent for `selfId` (null when creating): it must exist, must not be the
 * Mailbox itself or one of its descendants, and the moved subtree must stay within MAX_MAILBOX_DEPTH.
 */
const checkParent = (
  ctx: StoreContext,
  parentId: string | null,
  selfId: number | null
): Result<number | null, InvalidProperties> => {
  if (parentId === null) {
    return Result.ok(null);
  }
  const parent = parseId(parentId);
  if (parent === null || !mailboxRow(ctx, parent)) {
    return invalidParent(`parent Mailbox ${parentId} not found`);
  }
  const ancestors = ctx.db.exec<{ id: number }>(
    `WITH RECURSIVE up(id, parentId) AS (
         SELECT id, parentId FROM mailboxes WHERE id = ?
         UNION SELECT m.id, m.parentId FROM mailboxes m JOIN up ON m.id = up.parentId)
       SELECT id FROM up`,
    parent
  );
  if (selfId !== null && ancestors.some((a) => a.id === selfId)) {
    return invalidParent(
      "a Mailbox cannot be moved under itself or its descendants"
    );
  }
  const [height] =
    selfId === null
      ? [{ h: 1 }]
      : ctx.db.exec<{ h: number }>(
          `WITH RECURSIVE down(id, h) AS (
               SELECT id, 1 FROM mailboxes WHERE id = ?
               UNION ALL SELECT m.id, h + 1 FROM mailboxes m JOIN down ON m.parentId = down.id)
             SELECT max(h) AS h FROM down`,
          selfId
        );
  if (ancestors.length + (height?.h ?? 1) > MAX_MAILBOX_DEPTH) {
    return invalidParent(`Mailboxes nest at most ${MAX_MAILBOX_DEPTH} deep`);
  }
  return Result.ok(parent);
};

/**
 * `checkParent` for a create or a move of `selfId`, through Mailbox shares when a `creator` makes
 * it (ADR 0057 R8, R9): first `creatorRefusal`, so a parent a sharee does not read answers as a
 * missing one, and one without `k` is refused; a reader by Grant, who sees every parent, is
 * checked for `k` after it is read.
 */
const checkCreatorParent = (
  ctx: StoreContext,
  parentId: string | null,
  creator: ShareCreator | undefined,
  selfId: number | null = null
): Result<number | null, InvalidProperties | Forbidden> => {
  if (creator === undefined) {
    return checkParent(ctx, parentId, selfId);
  }
  const refused = creatorRefusal(parentId, creator);
  if (refused !== null) {
    return Result.err(refused);
  }
  const parent = checkParent(ctx, parentId, selfId);
  return parent.isErr() ||
    creator.sharesOnly ||
    createsChildIn(parent.value, creator)
    ? parent
    : Result.err(noCreateChild());
};

/**
 * A new Mailbox's shares, in its create's transaction: its parent's copied (`inheritSharesIn`),
 * then the create's own `shareWith`.
 */
const shareNewMailbox = (
  ctx: StoreContext,
  tx: Tx,
  mailbox: { id: number; name: string; parentId: number | null },
  by: { actor: ShareActor; creator: ShareCreator | undefined },
  shares:
    | {
        requests: readonly ShareRequest[];
        targets: ReadonlyMap<string, ShareTarget>;
      }
    | undefined
): Result<void, ShareWriteError> => {
  const collection: SharedCollection = {
    isDefault: false,
    kind: "Mailbox",
    name: mailbox.name,
    objectId: mailbox.id,
  };
  const context = { accountId: accountIdOf(ctx), actor: by.actor };
  if (mailbox.parentId !== null) {
    const inherited = inheritSharesIn(
      ctx.db,
      tx,
      collection,
      mailbox.parentId,
      {
        ...context,
        creator: by.creator?.access.principalId ?? null,
        enabled: () => readSettings(ctx).sharingObjects !== false,
      }
    );
    if (inherited.isErr()) {
      return inherited;
    }
  }
  return shares === undefined
    ? Result.ok()
    : setSharesIn(ctx.db, tx, collection, shares.requests, {
        ...context,
        targets: shares.targets,
      });
};

/**
 * A Subscriber's subscription to a Mailbox. Without a row of their own a User is unsubscribed, but a
 * Grant holder on a Shared Account (`subscribedByDefault`) is subscribed.
 */
const subscription = (
  ctx: StoreContext,
  subscriber: Subscriber,
  mailboxId: number,
  subscribedByDefault: boolean
): boolean => {
  const [row] =
    subscriber === null
      ? ctx.db.exec<{ isSubscribed: number }>(
          "SELECT isSubscribed FROM mailboxes WHERE id = ?",
          mailboxId
        )
      : ctx.db.exec<{ isSubscribed: number }>(
          "SELECT isSubscribed FROM mailbox_subscriptions WHERE userId = ? AND mailboxId = ?",
          subscriber,
          mailboxId
        );
  return row === undefined ? subscribedByDefault : row.isSubscribed === 1;
};

const writeSubscription = (
  ctx: StoreContext,
  userId: string,
  mailboxId: number,
  isSubscribed: boolean
): void => {
  ctx.db.run(
    `INSERT INTO mailbox_subscriptions (userId, mailboxId, isSubscribed, updatedAt) VALUES (?, ?, ?, ?)
       ON CONFLICT (userId, mailboxId) DO UPDATE SET isSubscribed = excluded.isSubscribed, updatedAt = excluded.updatedAt`,
    userId,
    mailboxId,
    Number(isSubscribed),
    ctx.now()
  );
};

/**
 * Sets the `subscriber`'s subscription when the patch names one that differs from what they have:
 * the owner's on the Mailbox row, another User's in their own row. True when it wrote.
 */
const subscribe = (
  ctx: StoreContext,
  subscriber: Subscriber,
  mailboxId: number,
  isSubscribed: boolean | undefined,
  subscribedByDefault: boolean
): boolean => {
  if (
    isSubscribed === undefined ||
    subscription(ctx, subscriber, mailboxId, subscribedByDefault) ===
      isSubscribed
  ) {
    return false;
  }
  if (subscriber === null) {
    ctx.db.run(
      "UPDATE mailboxes SET isSubscribed = ? WHERE id = ?",
      Number(isSubscribed),
      mailboxId
    );
  } else {
    writeSubscription(ctx, subscriber, mailboxId, isSubscribed);
  }
  return true;
};

export const createMailbox = (
  ctx: StoreContext,
  name: string,
  parentId: string | null = null,
  options: MailboxOptions = {},
  subscriber: Subscriber = null,
  actor: ShareActor = NO_ACTOR,
  shares?: {
    requests: readonly ShareRequest[];
    targets: ReadonlyMap<string, ShareTarget>;
  },
  creator?: ShareCreator
): Result<string, NameError | ShareWriteError> =>
  mutate(ctx, (tx): Result<string, NameError | ShareWriteError> => {
    const parent = checkCreatorParent(ctx, parentId, creator);
    if (parent.isErr()) {
      return Result.err(parent.error);
    }
    const checked = checkName(ctx, name, parent.value, null);
    if (checked.isErr()) {
      return Result.err(checked.error);
    }
    const sortOrder = options.sortOrder ?? 0;
    if (!isUnsignedInt(sortOrder)) {
      return Result.err(new InvalidProperties({ properties: ["sortOrder"] }));
    }
    const changeId = tx.changeId();
    const [row] = ctx.db.exec<{ id: number }>(
      `INSERT INTO mailboxes (parentId, name, sortOrder, isSubscribed, uidValidity, uidNext, createdChange, updatedChange)
         VALUES (?, ?, ?, ?, ?, 1, ?, ?) RETURNING id`,
      parent.value,
      checked.value,
      sortOrder,
      // Another User's create leaves the owner at their default; the creator's value is their row.
      Number(subscriber !== null || (options.isSubscribed ?? true)),
      changeId,
      changeId,
      changeId
    );
    if (!row) {
      throw new Panic({ message: "insert returned no id" });
    }
    tx.record("Mailbox", row.id, "created");
    // RFC 8621 §2: true for any new Mailbox the User creates themself. The owner's is in the row,
    // another User's always a row of their own. Written after the shares, so the maker's copied
    // share, which subscribes them, leaves the value they asked for.
    return shareNewMailbox(
      ctx,
      tx,
      { id: row.id, name: checked.value, parentId: parent.value },
      { actor, creator },
      shares
    ).map(() => {
      if (subscriber !== null) {
        writeSubscription(
          ctx,
          subscriber,
          row.id,
          options.isSubscribed ?? true
        );
      }
      return String(row.id);
    });
  });

/**
 * The parent a Mailbox renamed to `name`, and moved under `moveTo` unless it is undefined, takes,
 * or why not: role Mailboxes cannot be renamed or moved (`renameRefusal`), the parent must be
 * valid (`checkCreatorParent`, or `renameInPlaceRefusal` for a rename through shares that stays)
 * and the name free among its children.
 */
const placeMailbox = (
  ctx: StoreContext,
  mailbox: MailboxRow,
  name: string,
  moveTo: string | null | undefined,
  mover: ShareCreator | undefined
): Result<number | null, NameError | Forbidden> => {
  const refused = renameRefusal(mailbox, mover);
  if (refused !== null) {
    return Result.err(refused);
  }
  let { parentId } = mailbox;
  if (moveTo !== undefined) {
    const checked = checkCreatorParent(ctx, moveTo, mover, mailbox.id);
    if (checked.isErr()) {
      return Result.err(checked.error);
    }
    parentId = checked.value;
  } else if (mover !== undefined) {
    const kept = renameInPlaceRefusal(parentId, mover);
    if (kept !== null) {
      return Result.err(kept);
    }
  }
  return checkName(ctx, name, parentId, mailbox.id, mailbox.name).map(
    () => parentId
  );
};

/**
 * Checks a patch against a Mailbox and returns the row values to write, or null when nothing changes
 * (`placeMailbox` for a rename or move). A `mover` through Mailbox shares names no parent of a
 * Mailbox whose parent they do not see (`seenParent`).
 */
const planMailboxUpdate = (
  ctx: StoreContext,
  mailbox: MailboxRow,
  patch: Omit<MailboxPatch, "isSubscribed">,
  mover: ShareCreator | undefined
): Result<MailboxValues | null, NameError | Forbidden> => {
  const name = (patch.name ?? mailbox.name).normalize("NFC");
  const moving = isMove(patch.parentId, seenParent(mailbox.parentId, mover));
  const renaming = name !== mailbox.name;
  let { parentId } = mailbox;
  if (moving || renaming) {
    const placed = placeMailbox(
      ctx,
      mailbox,
      name,
      moving ? (patch.parentId ?? null) : undefined,
      mover
    );
    if (placed.isErr()) {
      return Result.err(placed.error);
    }
    parentId = placed.value;
  }
  const sortOrder = patch.sortOrder ?? mailbox.sortOrder;
  if (!isUnsignedInt(sortOrder)) {
    return Result.err(new InvalidProperties({ properties: ["sortOrder"] }));
  }
  const unchanged = !(moving || renaming) && sortOrder === mailbox.sortOrder;
  return Result.ok(unchanged ? null : { name, parentId, sortOrder });
};

export const updateMailbox = (
  ctx: StoreContext,
  mailboxId: string,
  patch: MailboxPatch,
  subscriber: Subscriber = null,
  sharee: string | null = null,
  mover?: ShareCreator,
  sharedAccount = false
): Result<void, NotFound | NameError | Forbidden> =>
  mutate(ctx, (tx): Result<void, NotFound | NameError | Forbidden> => {
    const mailbox = mailboxSeenBy(ctx, mailboxId, mover);
    if (!mailbox) {
      return Result.err(
        new NotFound({ description: `Mailbox ${mailboxId} not found` })
      );
    }
    const { isSubscribed, ...rowPatch } = patch;
    const plan = planMailboxUpdate(ctx, mailbox, rowPatch, mover);
    if (plan.isErr()) {
      return Result.err(plan.error);
    }
    if (
      subscribe(
        ctx,
        subscriber,
        mailbox.id,
        isSubscribed,
        sharedAccount && sharee === null
      )
    ) {
      tx.recordOwn("Mailbox", mailbox.id, scopeOf(subscriber));
      // A sharee's Session lists the Account only while they are subscribed to a share there.
      if (sharee !== null) {
        queueShareEdge(ctx.db, tx.now, sharee);
      }
    }
    if (plan.value !== null) {
      const { name, parentId, sortOrder } = plan.value;
      ctx.db.run(
        "UPDATE mailboxes SET name = ?, parentId = ?, sortOrder = ? WHERE id = ?",
        name,
        parentId,
        sortOrder,
        mailbox.id
      );
      tx.record("Mailbox", mailbox.id, "updated");
    }
    return Result.ok();
  });

/**
 * Why a Mailbox cannot be destroyed whatever it holds, or null: it has a role, it has children,
 * or it holds a protected share notice, which keeps its Mailboxes (`protectEmail`) and so this one.
 * A `destroyer` through shares also needs `x` on it; its children count whether they see them
 * or not, so the answer is the same (R9).
 */
const destroyRefusal = (
  ctx: StoreContext,
  mailbox: MailboxRow,
  destroyer: ShareCreator | undefined
): Forbidden | MailboxHasChild | MailboxHasEmail | null => {
  if (mailbox.role !== null) {
    return new Forbidden({
      description: "role Mailboxes cannot be destroyed",
    });
  }
  if (
    destroyer !== undefined &&
    !heldThrough(mailbox.id, destroyer).includes("x")
  ) {
    return new Forbidden({ description: "this Mailbox gives no mayDelete" });
  }
  const [child] = ctx.db.exec<{ id: number }>(
    "SELECT id FROM mailboxes WHERE parentId = ? LIMIT 1",
    mailbox.id
  );
  if (child) {
    return new MailboxHasChild({
      description: "the Mailbox has child Mailboxes",
    });
  }
  const mailboxId = mailbox.id;
  // CROSS JOIN keeps the few protected notices outside: led by the Mailbox's Memberships, the join
  // read two rows per Email (500,002 for a 250k-Email Mailbox, measured 2026-10-28).
  const [kept] = ctx.db.exec<{ until: number }>(
    `SELECT p.until FROM protected_emails p
       CROSS JOIN memberships m ON m.emailId = p.emailId AND m.mailboxId = ?
       WHERE p.until > ? LIMIT 1`,
    mailboxId,
    ctx.now()
  );
  return kept
    ? new MailboxHasEmail({
        description: `the Mailbox holds a notice of a share, kept until ${new Date(kept.until).toISOString()}`,
      })
    : null;
};

/**
 * Removes one slice of a Mailbox's Memberships, lowest uid first: at most DESTROY_SLICE, ending
 * once the Emails it destroyed spend `budget`, or every Email it removed with `spendEach`. Each
 * removal leaves a Tombstone, and an Email left with no other Membership is destroyed (RFC 8621
 * §2.5). True when Memberships remain.
 */
const removeMembersOf = (
  ctx: StoreContext,
  tx: Tx,
  mailboxId: number,
  budget: DestroyBudget,
  spendEach = false
): boolean => {
  const members = ctx.db.exec<{ emailId: number; uid: number }>(
    "SELECT emailId, uid FROM memberships WHERE mailboxId = ? ORDER BY uid LIMIT ?",
    mailboxId,
    ctx.destroySlice + 1
  );
  for (const [index, { emailId, uid }] of members.entries()) {
    if (index === ctx.destroySlice || destroySpent(budget)) {
      return true;
    }
    const email = emailRow(ctx, emailId);
    if (!email) {
      throw new Panic({
        message: `Membership for missing Email ${emailId}`,
      });
    }
    const others = membershipsOf(ctx, emailId).filter(
      (m) => m.mailboxId !== mailboxId
    );
    if (others.length === 0) {
      destroyEmailIn(ctx, tx, email, budget);
    } else {
      tx.noteEmails([emailId]);
      removeMembership(ctx, tx, emailId, mailboxId, uid, email.threadId);
      tx.record("Email", emailId, "updated");
      if (spendEach) {
        budget.emails -= 1;
      }
    }
  }
  return false;
};

export const destroyMailbox = (
  ctx: StoreContext,
  mailboxId: string,
  onDestroyRemoveEmails: boolean,
  actor: ShareActor = NO_ACTOR,
  budget: DestroyBudget | null = destroyBudget(),
  destroyer?: ShareCreator
): Result<boolean, DestroyMailboxError> =>
  mutate(ctx, (tx): Result<boolean, DestroyMailboxError> => {
    const mailbox = mailboxSeenBy(ctx, mailboxId, destroyer);
    if (!mailbox) {
      return Result.err(
        new NotFound({ description: `Mailbox ${mailboxId} not found` })
      );
    }
    const refused = destroyRefusal(ctx, mailbox, destroyer);
    if (refused) {
      return Result.err(refused);
    }
    const [member] = ctx.db.exec(
      "SELECT 1 FROM memberships WHERE mailboxId = ? LIMIT 1",
      mailbox.id
    );
    const kept =
      member === undefined
        ? null
        : emailsRefusal(mailbox.id, onDestroyRemoveEmails, destroyer);
    if (kept !== null) {
      return Result.err(kept);
    }
    const removed = Boolean(member) && budget !== null;
    if (
      member &&
      (budget === null ||
        removeMembersOf(ctx, tx, mailbox.id, budget, destroyer !== undefined))
    ) {
      ctx.db.run(
        "INSERT INTO jobs (kind, dueAt, payloadJson) VALUES (?, ?, ?)",
        MAILBOX_DESTROY_JOB,
        tx.now,
        JSON.stringify({ mailboxId: mailbox.id })
      );
    }
    ctx.db.run("DELETE FROM mailboxes WHERE id = ?", mailbox.id);
    ctx.db.run(
      "DELETE FROM mailbox_subscriptions WHERE mailboxId = ?",
      mailbox.id
    );
    ctx.db.run("DELETE FROM seen_counts WHERE mailboxId = ?", mailbox.id);
    // Each sharee is told, and loses the Mailbox from the Directory's index (RFC 9670 §5).
    dropSharesIn(
      ctx.db,
      tx,
      {
        isDefault: false,
        kind: "Mailbox",
        name: mailbox.name,
        objectId: mailbox.id,
      },
      actor,
      destroyer?.access.principalId ?? null
    );
    tx.record("Mailbox", mailbox.id, "destroyed");
    return Result.ok(removed);
  });

export const undoMailboxCreate = (
  ctx: StoreContext,
  mailboxId: string,
  actor: ShareActor,
  throughShares: boolean
): void => {
  ctx.db.transaction(() => {
    destroyMailbox(ctx, mailboxId, false, actor);
    if (throughShares) {
      ctx.db.run(
        "DELETE FROM jobs WHERE kind = ? AND json_extract(payloadJson, '$.objectId') = ?",
        SHARE_CHILD_ALARM_JOB,
        mailboxId
      );
    }
  });
};

export const removeDestroyedMailbox = (
  ctx: StoreContext,
  mailboxId: number,
  budget: DestroyBudget
): boolean =>
  mutate(ctx, (tx) =>
    Result.ok(removeMembersOf(ctx, tx, mailboxId, budget))
  ).unwrap();
