// The AccountStore's IMAP writes: STORE, EXPUNGE, COPY, MOVE and APPEND by UID (ADR 0035).
import type { DeliveryRecord } from "@cubby/model";
import { Cannot, Forbidden, Panic, Result } from "@cubby/result";
import type { InvalidProperties, NotFound } from "@cubby/result";
import type { Db } from "@cubby/sql";

import { accountIdOf } from "../core/account-store";
import type { StoreContext, Subscriber } from "../core/context";
import { mutate } from "../core/transaction";
import type { Tx } from "../core/tx";
import { destroyBudget, destroySpent } from "../mail/destroy-budget";
import type { DestroyBudget } from "../mail/destroy-budget";
import {
  createEmailIn,
  normalizeKeywords,
  updateEmailIn,
} from "../mail/email-store";
import type { EmailPatch, EmailUpdateError } from "../mail/email-store";
import { emailRow, trashAndJunk } from "../mail/lookups";
import { protectedEmails } from "../mail/protection-store";
import { SEEN, keywordsOf } from "../mail/seen";
import {
  destroyEmailIn,
  linkSmtpSentCopy,
  removeMembership,
} from "../mail/write-steps";
import { readableMailboxes, setsKeywordsOn } from "../sharing/mailbox-sharing";
import type { ShareAccess } from "../sharing/object-shares";
import type { Letters } from "../sharing/rights";
import { UNGUARDED } from "../submission/submission-store";
import { heldMailbox, mailboxNotFound } from "./imap-read-store";
import {
  imapSubscriber,
  mailboxStateIn,
  membersAt,
  messagesIn,
} from "./mailbox-imap";
import type {
  Appended,
  Copied,
  CopiedIn,
  CopiedObjectIds,
  CopyIn,
  Expunged,
  FlagPatch,
  FlagsStored,
  ImapViewer,
} from "./mailbox-imap";

/** Whether letters write a Keyword (RFC 4314 §4): `s` writes `$seen`, `w` every other one. */
const writesKeyword = (letters: Letters, keyword: string): boolean =>
  letters.includes(keyword === SEEN ? "s" : "w");

/**
 * Whether `viewer` copies a new Email into a Mailbox they hold `held` on (the target of a
 * cross-Account COPY or MOVE): `i`, from their Role. A Mailbox share's `i` creates by APPEND alone
 * (ADR 0057 slice 5); a copy from another Account stays refused through it, as Email/copy does
 * (docs/jmap-conformance.md SH12).
 */
const createsIn = (
  viewer: ImapViewer,
  letters: Letters,
  held: Letters
): boolean =>
  held.includes("i") && viewer.kind !== "sharee" && letters.includes("i");

/**
 * The Mailbox `viewer` holding `letters` APPENDs to, with their letters there, or why not: `i`
 * there, from a Role or a Mailbox share (ADR 0057 R11), else Forbidden; a Mailbox they do not read,
 * a share revoked since included, NotFound. `appendIn` answers by it; the Account asks it before
 * the literal. Reads no row.
 */
export const imapAppendTarget = (
  mailboxId: string,
  viewer: ImapViewer,
  letters: Letters
): Result<{ id: number; letters: Letters }, NotFound | Forbidden> => {
  const held = heldMailbox(mailboxId, viewer, letters);
  if (held === null) {
    return Result.err(mailboxNotFound(mailboxId));
  }
  return held.letters.includes("i")
    ? Result.ok(held)
    : Result.err(new Forbidden({ description: "no right to append" }));
};

/**
 * The Mailboxes a COPY or MOVE leaves an Email in (`placeIn`), from those it is in: `dst` added,
 * `src` gone on a MOVE, and Trash and Junk held alone (M5); null when that changes nothing.
 */
const placedTargets = (
  current: readonly number[],
  to: { src: number; dst: number; move: boolean },
  bins: { trash: number; junk: number }
): Set<number> | null => {
  const kept = [bins.trash, bins.junk].includes(to.dst)
    ? []
    : current.filter(
        (m) => m !== bins.trash && m !== bins.junk && !(to.move && m === to.src)
      );
  const targets = new Set([...kept, to.dst]);
  return targets.size === current.length && current.every((m) => targets.has(m))
    ? null
    : targets;
};

/**
 * A COPY or MOVE: the source Mailbox and UIDs, the target, which another Account's is `Cannot`
 * here (ADR 0040 copies across Accounts through the target's `copyIn`), the viewer, and their
 * letters on the source and the target.
 */
export type CopyArgs = [
  mailboxId: string,
  uids: readonly number[],
  target: { accountId: string; mailboxId: string },
  viewer: ImapViewer,
  letters: { source: Letters; target: Letters },
];

export type CopyError = NotFound | Forbidden | InvalidProperties | Cannot;

/** A STORE's flags as the caller's letters write them (RFC 4314 §4). */
interface FlagPlan {
  mode: FlagPatch["mode"];
  letters: Letters;
  /** The Keywords asked that the letters write. */
  keywords: string[];
  /** What `\Deleted` becomes, or null to leave it. */
  deletedTo: number | null;
}

/** What `\Deleted` becomes under a STORE, or null when it stays: it needs `t`, and FLAGS or a list naming it. */
const deletedAfter = (patch: FlagPatch, letters: Letters): number | null => {
  if (!(letters.includes("t") && (patch.mode === "replace" || patch.deleted))) {
    return null;
  }
  return Number(patch.mode !== "remove" && patch.deleted);
};

/**
 * The flags of a STORE that `letters` write: `s` `\Seen`, `t` `\Deleted`, `w` the rest; FLAGS
 * replaces only the kinds they write. Forbidden when it asked for some and none is left.
 */
const planFlags = (
  patch: FlagPatch,
  letters: Letters
): Result<FlagPlan, Forbidden | InvalidProperties> => {
  const normalized = normalizeKeywords(patch.keywords);
  if (normalized.isErr()) {
    return Result.err(normalized.error);
  }
  const plan: FlagPlan = {
    deletedTo: deletedAfter(patch, letters),
    keywords: normalized.value.filter((k) => writesKeyword(letters, k)),
    letters,
    mode: patch.mode,
  };
  const asked = normalized.value.length > 0 || patch.deleted;
  const writes =
    patch.mode === "replace"
      ? /[swt]/u.test(letters)
      : !asked || plan.keywords.length > 0 || plan.deletedTo !== null;
  return writes
    ? Result.ok(plan)
    : Result.err(
        new Forbidden({ description: "no right to change these flags" })
      );
};

/**
 * Who a STORE of shared Keywords holds to `w` on every Mailbox of each message (ADR 0057 D1), with
 * the Mailboxes that counts: a sharee's readable ones, every one (null) for a reader by Grant whose
 * Role `letters` give no `w` beside their shares; null for anyone else, who reads nothing more.
 */
const keywordReach = (
  viewer: ImapViewer,
  letters: Letters
): { access: ShareAccess; readable: number[] | null } | null => {
  if (viewer.kind === "sharee") {
    return {
      access: viewer.access,
      readable: readableMailboxes(viewer.access),
    };
  }
  return viewer.kind === "user" &&
    viewer.access !== undefined &&
    !letters.includes("w")
    ? { access: viewer.access, readable: null }
    : null;
};

/**
 * The Emails a STORE changes the shared Keywords of: with `w`, every one when it adds or removes a
 * Keyword but `$seen`; for FLAGS, those whose Keywords but `$seen` differ from the ones it sets
 * (`current`), as Email/set compares a whole `keywords` with the Email's.
 */
const sharedKeywordWrites = (
  plan: FlagPlan,
  members: readonly { emailId: number }[],
  current: ReadonlyMap<number, readonly string[]>
): number[] => {
  if (!plan.letters.includes("w")) {
    return [];
  }
  if (plan.mode !== "replace") {
    return plan.keywords.some((k) => k !== SEEN)
      ? members.map((m) => m.emailId)
      : [];
  }
  return members
    .filter(({ emailId }) => {
      const held = current.get(emailId) ?? [];
      return (
        plan.keywords.some((k) => k !== SEEN && !held.includes(k)) ||
        held.some((k) => k !== SEEN && !plan.keywords.includes(k))
      );
    })
    .map((m) => m.emailId);
};

/**
 * The list a STORE names a message it left alone in: `modified` past `unchangedSince`, `limited` past
 * the Keyword cap. A STORE changes only Keywords, so no other refusal can come.
 */
const refusedInto = (
  out: { modified: number[]; limited: number[] },
  refused: EmailUpdateError
): number[] => {
  if (refused._tag === "modified") {
    return out.modified;
  }
  if (refused._tag === "invalidProperties") {
    return out.limited;
  }
  throw new Panic({ message: `a STORE was refused with ${refused._tag}` });
};

/** Each listed Email's Keywords as the Subscriber has them, by id. */
const keywordsById = (
  db: Db,
  ids: readonly number[],
  subscriber: Subscriber
): Map<number, string[]> => {
  const out = new Map<number, string[]>();
  for (const row of keywordsOf(db, ids, subscriber)) {
    out.set(row.emailId, [...(out.get(row.emailId) ?? []), row.keyword]);
  }
  return out;
};

/** The Keywords a STORE adds to and removes from one message, which holds `current`. */
const keywordChanges = (
  plan: FlagPlan,
  current: readonly string[]
): { add: string[]; remove: string[] } => {
  if (plan.mode === "remove") {
    return { add: [], remove: plan.keywords };
  }
  return {
    add: plan.keywords,
    remove:
      plan.mode === "replace"
        ? current.filter(
            (k) => writesKeyword(plan.letters, k) && !plan.keywords.includes(k)
          )
        : [],
  };
};

/**
 * One message's Keyword changes of a STORE, through `updateEmailIn`; with none, it checks only
 * `unchangedSince`, and without that too there is nothing to do.
 */
const storeKeywordsIn = (
  ctx: StoreContext,
  tx: Tx,
  emailId: number,
  add: string[],
  remove: string[],
  as: { subscriber: Subscriber; base: Pick<EmailPatch, "unchangedSince"> }
): Result<unknown, EmailUpdateError> =>
  add.length > 0 || remove.length > 0 || "unchangedSince" in as.base
    ? updateEmailIn(
        ctx,
        tx,
        String(emailId),
        { ...as.base, addKeywords: add, removeKeywords: remove },
        as.subscriber,
        "imap",
        UNGUARDED
      )
    : Result.ok();

/** Sets `\Deleted` to `deletedTo` on the listed Emails' Memberships in one statement, each with its Change. */
const setDeletedIn = (
  ctx: StoreContext,
  tx: Tx,
  mailboxId: number,
  deletedTo: number | null,
  emails: readonly { emailId: number }[]
): void => {
  if (deletedTo === null || emails.length === 0) {
    return;
  }
  ctx.db.run(
    "UPDATE memberships SET deleted = ? WHERE mailboxId = ? AND emailId IN (SELECT value FROM json_each(?))",
    deletedTo,
    mailboxId,
    JSON.stringify(emails.map((m) => m.emailId))
  );
  for (const { emailId } of emails) {
    tx.record("Email", emailId, "updated");
  }
};

/**
 * STORE's writes, each message on its own (`updateByUids`), FLAGS against the Keywords each holds
 * (`current`): the UIDs stored, modified and limited.
 */
const storeFlagsIn = (
  ctx: StoreContext,
  tx: Tx,
  mailboxId: number,
  members: readonly { uid: number; emailId: number; deleted: number }[],
  plan: FlagPlan,
  current: ReadonlyMap<number, readonly string[]>,
  as: { subscriber: Subscriber; base: Pick<EmailPatch, "unchangedSince"> }
): { stored: number[]; modified: number[]; limited: number[] } => {
  const ids = members.map((m) => m.emailId);
  const out = {
    limited: [] as number[],
    modified: [] as number[],
    stored: [] as number[],
  };
  tx.noteEmails(ids);
  const flipped: { uid: number; emailId: number }[] = [];
  for (const member of members) {
    const { add, remove } = keywordChanges(
      plan,
      current.get(member.emailId) ?? []
    );
    const updated = storeKeywordsIn(ctx, tx, member.emailId, add, remove, as);
    if (updated.isErr()) {
      refusedInto(out, updated.error).push(member.uid);
      continue;
    }
    if (plan.deletedTo !== null && member.deleted !== plan.deletedTo) {
      flipped.push(member);
    }
    out.stored.push(member.uid);
  }
  setDeletedIn(ctx, tx, mailboxId, plan.deletedTo, flipped);
  return out;
};

export const updateByUids = (
  ctx: StoreContext,
  mailboxId: string,
  uids: readonly number[],
  patch: FlagPatch,
  viewer: ImapViewer,
  letters: Letters,
  unchangedSince?: number
): Result<FlagsStored, NotFound | Forbidden | InvalidProperties> => {
  const held = heldMailbox(mailboxId, viewer, letters);
  if (!held) {
    return Result.err(mailboxNotFound(mailboxId));
  }
  const { id } = held;
  const plan = planFlags(patch, held.letters);
  if (plan.isErr()) {
    return Result.err(plan.error);
  }
  return ctx.db.transaction(() => {
    // A Mailbox destroyed since the client selected it: nothing is written (ADR 0044).
    const before = mailboxStateIn(ctx.db, id, viewer);
    if (!before) {
      return Result.err(mailboxNotFound(mailboxId));
    }
    const from = before.highestModseq ?? 0;
    const members = membersAt(ctx.db, id, uids);
    const subscriber = imapSubscriber(viewer);
    const current =
      plan.value.mode === "replace"
        ? keywordsById(
            ctx.db,
            members.map((m) => m.emailId),
            subscriber
          )
        : new Map<number, string[]>();
    const reach = keywordReach(viewer, letters);
    const stored = mutate(ctx, (tx) => {
      const out = storeFlagsIn(ctx, tx, id, members, plan.value, current, {
        base: unchangedSince === undefined ? {} : { unchangedSince },
        subscriber,
      });
      // D1 counts only the messages written, after UNCHANGEDSINCE and the Keyword cap have left
      // theirs alone; a refusal rolls the writes back.
      const written = new Set(out.stored);
      return reach === null ||
        setsKeywordsOn(
          ctx.db,
          reach.access,
          sharedKeywordWrites(
            plan.value,
            members.filter((m) => written.has(m.uid)),
            current
          ),
          reach.readable
        )
        ? Result.ok(out)
        : Result.err(
            new Forbidden({
              description: "no right to change the flags of every Mailbox",
            })
          );
    });
    if (stored.isErr()) {
      return Result.err(stored.error);
    }
    const outcome = stored.value;
    const after = messagesIn(ctx.db, id, outcome.stored, viewer);
    if (!after) {
      return Result.err(mailboxNotFound(mailboxId));
    }
    const { page, ...state } = after;
    return Result.ok({ ...state, ...outcome, from, stored: page });
  });
};

export const expunge = (
  ctx: StoreContext,
  mailboxId: string,
  uids: readonly number[] | null,
  viewer: ImapViewer,
  letters: Letters,
  moved = false,
  budget: DestroyBudget = destroyBudget()
): Result<Expunged, NotFound | Forbidden> => {
  const held = heldMailbox(mailboxId, viewer, letters);
  if (!held) {
    return Result.err(mailboxNotFound(mailboxId));
  }
  const { id } = held;
  if (!(held.letters.includes("e") && (!moved || held.letters.includes("t")))) {
    return Result.err(new Forbidden({ description: "no right to expunge" }));
  }
  return ctx.db.transaction(() => {
    const before = mailboxStateIn(ctx.db, id, viewer);
    if (!before) {
      return Result.err(mailboxNotFound(mailboxId));
    }
    const from = before.highestModseq ?? 0;
    // UID EXPUNGE reads the UIDs it names; EXPUNGE the Mailbox's `\Deleted` index.
    const rows =
      uids === null
        ? ctx.db.exec<{ uid: number; emailId: number }>(
            "SELECT uid, emailId FROM memberships WHERE mailboxId = ? AND deleted = 1 ORDER BY uid",
            id
          )
        : ctx.db.exec<{ uid: number; emailId: number }>(
            `SELECT m.uid, m.emailId FROM json_each(?) j
               CROSS JOIN memberships m ON m.mailboxId = ? AND m.uid = j.value AND m.deleted >= ?
               ORDER BY m.uid`,
            JSON.stringify(uids),
            id,
            moved ? 0 : 1
          );
    const expunged: number[] = [];
    let next: number | undefined;
    mutate(ctx, (tx) => {
      tx.noteEmails(rows.map((row) => row.emailId));
      const guarded = rows.length > 0 ? protectedEmails(ctx) : new Map();
      for (const { uid, emailId } of rows) {
        if (destroySpent(budget)) {
          next = uid;
          break;
        }
        const share = tx.shares.get(emailId);
        if (guarded.has(emailId) || !share) {
          continue;
        }
        if (share.mailboxIds.length > 1) {
          removeMembership(ctx, tx, emailId, id, uid, share.threadId);
          tx.record("Email", emailId, "updated");
        } else {
          const email = emailRow(ctx, emailId);
          if (email) {
            destroyEmailIn(ctx, tx, email, budget);
          }
        }
        expunged.push(uid);
      }
      return Result.ok();
    });
    const state = mailboxStateIn(ctx.db, id, viewer);
    if (!state) {
      return Result.err(mailboxNotFound(mailboxId));
    }
    const reached = next === undefined ? {} : { next };
    if (!(moved && uids)) {
      return Result.ok({ ...state, expunged, from, ...reached });
    }
    const found = new Set(rows.map((row) => row.uid));
    const gone = [...new Set(uids)]
      .filter((uid) => !found.has(uid) && (next === undefined || uid < next))
      .toSorted((a, b) => a - b);
    return Result.ok({ ...state, expunged, from, gone, ...reached });
  });
};

/**
 * COPY's and MOVE's Membership changes, through the Email update path: each Email gains `dst`,
 * loses `src` on a MOVE, and Trash and Junk hold it alone (M5): into either leaves that one, out
 * of either leaves it. Leaving a Mailbox is a removal, which needs `t e` on the source
 * (`removes`): without them, a COPY out of Trash or Junk is Forbidden, as a MOVE is. Leaving
 * every other Mailbox needs `i` on Trash or Junk, which no share gives (ADR 0057 D2), so a
 * sharee's COPY or MOVE never takes an Email out of a Mailbox they cannot see. The Emails `dst`
 * held already, whose `\Deleted` the caller may clear (`undeleteIn`).
 */
const placeIn = (
  ctx: StoreContext,
  tx: Tx,
  members: readonly { emailId: number }[],
  to: { src: number; dst: number; move: boolean; removes: boolean },
  subscriber: Subscriber
): Result<number[], NotFound | Forbidden | InvalidProperties> => {
  tx.noteEmails(members.map((m) => m.emailId));
  const { trash, junk } = trashAndJunk(ctx, tx);
  let guarded: Map<number, number> | null = null;
  const guard = () => {
    guarded ??= protectedEmails(ctx);
    return guarded;
  };
  const held: number[] = [];
  for (const { emailId } of members) {
    const current = tx.shares.get(emailId)?.mailboxIds ?? [];
    if (current.includes(to.dst)) {
      held.push(emailId);
    }
    const targets = placedTargets(current, to, { junk, trash });
    if (targets === null) {
      continue;
    }
    if (!to.removes && current.some((m) => !targets.has(m))) {
      return Result.err(
        new Forbidden({ description: "no right to remove from the source" })
      );
    }
    const updated = updateEmailIn(
      ctx,
      tx,
      String(emailId),
      { mailboxIds: [...targets].map(String) },
      subscriber,
      "imap",
      guard
    );
    if (updated.isErr()) {
      // No `unchangedSince`, so never Modified.
      return Result.err(
        updated.error as NotFound | Forbidden | InvalidProperties
      );
    }
  }
  return Result.ok(held);
};

/**
 * Clears `\Deleted` on the Memberships in `mailboxId` of the listed Emails, each cleared with an
 * Email Change: a COPY or MOVE onto a Membership already there makes it the copy, which no
 * EXPUNGE may then take.
 */
const undeleteIn = (
  ctx: StoreContext,
  tx: Tx,
  mailboxId: number,
  emailIds: number[]
): void => {
  if (emailIds.length === 0) {
    return;
  }
  for (const { emailId } of ctx.db.exec<{ emailId: number }>(
    `UPDATE memberships SET deleted = 0
       WHERE mailboxId = ? AND deleted = 1 AND emailId IN (SELECT value FROM json_each(?))
       RETURNING emailId`,
    mailboxId,
    JSON.stringify(emailIds)
  )) {
    tx.record("Email", emailId, "updated");
  }
};

/**
 * What a COPY or MOVE answers once written: each source UID's in the target, those that left, and
 * the source's state after them.
 */
const copiedOf = (
  ctx: StoreContext,
  members: readonly { uid: number; emailId: number }[],
  src: number,
  dst: number,
  viewer: ImapViewer
): Copied | null => {
  const emailIds = JSON.stringify(members.map((m) => m.emailId));
  const uidsIn = (mailbox: number) =>
    new Map(
      ctx.db
        .exec<{ emailId: number; uid: number }>(
          `SELECT m.emailId, m.uid FROM json_each(?) j
             CROSS JOIN memberships m ON m.emailId = j.value AND m.mailboxId = ?`,
          emailIds,
          mailbox
        )
        .map((row) => [row.emailId, row.uid] as const)
    );
  const placed = uidsIn(dst);
  const left = uidsIn(src);
  const [into] = ctx.db.exec<{ uidValidity: number; epoch: number }>(
    "SELECT uidValidity, (SELECT value FROM meta WHERE key = 'epoch') AS epoch FROM mailboxes WHERE id = ?",
    dst
  );
  const sourceState = mailboxStateIn(ctx.db, src, viewer);
  return into && sourceState
    ? {
        epoch: into.epoch,
        expunged: members
          .filter((m) => left.get(m.emailId) !== m.uid)
          .map((m) => m.uid),
        source: members.map((m) => m.uid),
        sourceState,
        target: members.map((m) => placed.get(m.emailId) ?? 0),
        uidValidity: into.uidValidity,
      }
    : null;
};

const copyOrMove = (
  ctx: StoreContext,
  move: boolean,
  ...[mailboxId, uids, target, viewer, letters]: CopyArgs
): Result<Copied, CopyError> => {
  if (target.accountId !== accountIdOf(ctx)) {
    return Result.err(
      new Cannot({ description: "COPY and MOVE stay within one Account" })
    );
  }
  const from = heldMailbox(mailboxId, viewer, letters.source);
  const into = heldMailbox(target.mailboxId, viewer, letters.target);
  if (!(from && into)) {
    return Result.err(mailboxNotFound(from ? target.mailboxId : mailboxId));
  }
  const src = from.id;
  const dst = into.id;
  const removes = from.letters.includes("t") && from.letters.includes("e");
  if (!(into.letters.includes("i") && (removes || !move))) {
    return Result.err(
      new Forbidden({ description: "no right to copy or move here" })
    );
  }
  return ctx.db.transaction((): Result<Copied, CopyError> => {
    // Either Mailbox destroyed since the client named it: nothing is written (ADR 0044).
    const live = new Set(
      ctx.db
        .exec<{ id: number }>(
          "SELECT id FROM mailboxes WHERE id IN (?, ?)",
          src,
          dst
        )
        .map((row) => row.id)
    );
    if (!(live.has(src) && live.has(dst))) {
      return Result.err(
        mailboxNotFound(live.has(src) ? target.mailboxId : mailboxId)
      );
    }
    const members = membersAt(ctx.db, src, uids);
    // A target already holding the Email loses its `\Deleted` (W3) only with `t` there.
    const clears = into.letters.includes("t");
    const written = mutate(ctx, (tx) =>
      placeIn(
        ctx,
        tx,
        members,
        { dst, move, removes, src },
        imapSubscriber(viewer)
      ).map((held) => undeleteIn(ctx, tx, dst, clears ? held : []))
    );
    if (written.isErr()) {
      return written;
    }
    const copied = copiedOf(ctx, members, src, dst, viewer);
    return copied
      ? Result.ok(copied)
      : Result.err(mailboxNotFound(target.mailboxId));
  });
};

export const copyByUids = (
  ctx: StoreContext,
  ...args: CopyArgs
): Result<Copied, CopyError> => copyOrMove(ctx, false, ...args);

export const moveByUids = (
  ctx: StoreContext,
  ...args: CopyArgs
): Result<Copied, CopyError> => copyOrMove(ctx, true, ...args);

export const appendIn = (
  ctx: StoreContext,
  record: DeliveryRecord,
  mailboxId: string,
  flags: { keywords: readonly string[]; deleted: boolean },
  viewer: ImapViewer,
  letters: Letters
): Result<Appended, NotFound | Forbidden | InvalidProperties> => {
  const target = imapAppendTarget(mailboxId, viewer, letters);
  if (target.isErr()) {
    return target;
  }
  const held = target.value;
  const { id } = held;
  const normalized = normalizeKeywords(flags.keywords);
  if (normalized.isErr()) {
    return Result.err(normalized.error);
  }
  // Through shares, `\Seen` is the caller's own, as their STORE writes it (ADR 0057 R11), and a
  // sharee's message threads over the mail they see (R12).
  const shares = viewer.kind === "owner" ? undefined : viewer.access;
  const readable =
    viewer.kind === "sharee" ? readableMailboxes(viewer.access) : null;
  return ctx.db.transaction(
    (): Result<Appended, NotFound | Forbidden | InvalidProperties> => {
      const created = mutate(ctx, (tx) => {
        const made = createEmailIn(ctx, tx, record, {
          keywords: normalized.value.filter((k) =>
            writesKeyword(held.letters, k)
          ),
          mailboxIds: [String(id)],
          ...(shares && {
            sharee: { readable, userId: shares.userId },
          }),
        });
        // Only the Account's own Sent copy links an SMTP Submission's ids to its Thread.
        if (made.isOk() && shares === undefined) {
          linkSmtpSentCopy(ctx, record, made.value.threadId);
        }
        if (made.isOk() && flags.deleted && held.letters.includes("t")) {
          ctx.db.run(
            "UPDATE memberships SET deleted = 1 WHERE emailId = ? AND mailboxId = ?",
            Number(made.value.emailId),
            id
          );
        }
        return made;
      });
      if (created.isErr()) {
        return created;
      }
      const [row] = ctx.db.exec<{ uid: number }>(
        "SELECT uid FROM memberships WHERE emailId = ? AND mailboxId = ?",
        Number(created.value.emailId),
        id
      );
      const state = mailboxStateIn(ctx.db, id, viewer);
      if (!(row && state)) {
        throw new Panic({ message: "an appended Email has no Membership" });
      }
      return Result.ok({
        ...state,
        emailId: created.value.emailId,
        threadId: created.value.threadId,
        uid: row.uid,
      });
    }
  );
};

/**
 * The Mailbox a cross-Account COPY or MOVE copies into, as `viewer` holding `letters` (`i`
 * needed, from their Role: `createsIn`): its id and letters, or why it is refused (ADR 0040).
 */
const copyTarget = (
  ctx: StoreContext,
  mailboxId: string,
  viewer: ImapViewer,
  letters: Letters
): Result<{ id: number; letters: Letters }, NotFound | Forbidden> => {
  const held = heldMailbox(mailboxId, viewer, letters);
  // heldMailbox reads no row: an owner's or a Grant holder's Mailbox may not exist.
  if (!(
    held &&
    ctx.db.exec("SELECT 1 FROM mailboxes WHERE id = ?", held.id).length > 0
  )) {
    return Result.err(mailboxNotFound(mailboxId));
  }
  return createsIn(viewer, letters, held.letters)
    ? Result.ok(held)
    : Result.err(new Forbidden({ description: "no right to copy here" }));
};

/**
 * The live copy in the Mailbox of a source message, by the EMAILID it keeps and its bytes: a
 * repeated cross-Account COPY or MOVE answers it rather than make another (ADR 0040, as W3).
 */
const heldCopy = (
  ctx: StoreContext,
  mailboxId: number,
  copy: { objectIds: CopiedObjectIds; blobHash: string }
): { emailId: number; uid: number; deleted: number } | undefined =>
  ctx.db.exec<{ emailId: number; uid: number; deleted: number }>(
    `SELECT e.id AS emailId, m.uid, m.deleted FROM emails e
       CROSS JOIN memberships m ON m.emailId = e.id AND m.mailboxId = ?
       WHERE e.objectEmailId = ? AND e.blobHash = ? ORDER BY m.uid LIMIT 1`,
    mailboxId,
    copy.objectIds.emailId,
    copy.blobHash
  )[0];

export const copiesHeld = (
  ctx: StoreContext,
  mailboxId: string,
  viewer: ImapViewer,
  letters: Letters,
  copies: readonly { objectIds: CopiedObjectIds; blobHash: string }[]
): Result<number[], NotFound | Forbidden> => {
  const target = copyTarget(ctx, mailboxId, viewer, letters);
  if (target.isErr()) {
    return target;
  }
  const { id } = target.value;
  return Result.ok(copies.map((copy) => heldCopy(ctx, id, copy)?.uid ?? 0));
};

/** One new Email of a cross-Account copy in Mailbox `id`; its id. */
const createCopyIn = (
  ctx: StoreContext,
  tx: Tx,
  copy: CopyIn<DeliveryRecord>,
  id: number,
  letters: Letters
): Result<number, NotFound | InvalidProperties> => {
  const normalized = normalizeKeywords(copy.keywords);
  if (normalized.isErr()) {
    return Result.err(normalized.error);
  }
  const made = createEmailIn(ctx, tx, copy.record, {
    keywords: normalized.value.filter((k) => writesKeyword(letters, k)),
    mailboxIds: [String(id)],
    objectIds: copy.objectIds,
  });
  return made.isOk()
    ? Result.ok(Number(made.value.emailId))
    : Result.err(made.error);
};

export const appendCopies = (
  ctx: StoreContext,
  copies: readonly CopyIn<DeliveryRecord | null>[],
  mailboxId: string,
  viewer: ImapViewer,
  letters: Letters
): Result<CopiedIn, NotFound | Forbidden | InvalidProperties> => {
  const target = copyTarget(ctx, mailboxId, viewer, letters);
  if (target.isErr()) {
    return target;
  }
  const { id, letters: held } = target.value;
  return ctx.db.transaction(
    (): Result<CopiedIn, NotFound | Forbidden | InvalidProperties> => {
      const emailIds: number[] = [];
      const created = mutate(
        ctx,
        (tx): Result<void, NotFound | InvalidProperties> => {
          const undelete: number[] = [];
          for (const copy of copies) {
            const kept = heldCopy(ctx, id, copy);
            if (kept) {
              emailIds.push(kept.emailId);
              if (kept.deleted === 1) {
                undelete.push(kept.emailId);
              }
              continue;
            }
            if (copy.record === null) {
              break;
            }
            const made = createCopyIn(
              ctx,
              tx,
              { ...copy, record: copy.record },
              id,
              held
            );
            if (made.isErr()) {
              return made;
            }
            emailIds.push(made.value);
          }
          tx.noteEmails(undelete);
          undeleteIn(ctx, tx, id, undelete);
          return Result.ok();
        }
      );
      if (created.isErr()) {
        return created;
      }
      const uids = new Map(
        ctx.db
          .exec<{ emailId: number; uid: number }>(
            `SELECT m.emailId, m.uid FROM json_each(?) j
               CROSS JOIN memberships m ON m.emailId = j.value AND m.mailboxId = ?`,
            JSON.stringify(emailIds),
            id
          )
          .map((row) => [row.emailId, row.uid] as const)
      );
      const state = mailboxStateIn(ctx.db, id, viewer);
      if (!state || emailIds.some((emailId) => !uids.has(emailId))) {
        throw new Panic({ message: "a copied Email has no Membership" });
      }
      return Result.ok({
        ...state,
        uids: emailIds.map((emailId) => uids.get(emailId) ?? 0),
      });
    }
  );
};
