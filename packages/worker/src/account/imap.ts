// The Account's side of `imap(ctx, op)` (ADR 0034): each op to its store call, run in the
// operation queue. The session holds no rights of its own; the viewer comes from the context the
// edge built, as for JMAP.
import { mailboxCeiling } from "@cubby/jmap";
import type { Result } from "@cubby/result";
import {
  intersect,
  minus,
  roleLetters,
  shareKey,
  shareLetters,
  union,
  withChild,
  writesThroughShares,
} from "@cubby/store";
import type {
  AccountStore,
  ImapViewer,
  Letters,
  ShareAccess,
  ShareCreator,
} from "@cubby/store";

import type { InternalContext } from "../contracts";
import { opLacks } from "../imap/ops";
import type { ImapAnswer, ImapOp, Refusal } from "../imap/ops";
import { searchHeaderValues } from "../imap/search";
import { StatusError } from "../status-error";

/**
 * Who reads: the Personal Account's owner, else a Grant holder by User id, a reader with their
 * shares beside the Grant (`shareEdge`, ADR 0031's union), else a sharee by the shares the Account
 * holds for them (ADR 0038); with none of these, the call is refused. Only a reader's shares can
 * add a letter, so no other Grant holder's call reads them.
 */
export const imapViewer = (
  ctx: InternalContext,
  shares: () => ShareAccess | undefined
): ImapViewer => {
  if (ctx.ownsAccount === true) {
    return { kind: "owner" };
  }
  if (ctx.role !== null && ctx.userId !== null) {
    const access =
      ctx.role === "reader" && ctx.shareEdge === true ? shares() : undefined;
    return access === undefined
      ? { kind: "user", userId: ctx.userId }
      : { access, kind: "user", userId: ctx.userId };
  }
  const access = ctx.access === "shares" ? shares() : undefined;
  if (access !== undefined) {
    return { access, kind: "sharee" };
  }
  throw new StatusError(403, "forbidden: no Grant or share on the Account");
};

/**
 * The letters a restricted app password's Permissions leave of any Mailbox's (ADR 0065), a
 * read-only one's those of `read` alone (ADR 0056), or null.
 */
const ceilingOf = (ctx: InternalContext): Letters | null => {
  if (ctx.readOnly === true) {
    return mailboxCeiling(["read"]);
  }
  return ctx.allow === undefined ? null : mailboxCeiling(ctx.allow);
};

/** A Mailbox whose letters a restricted app password's ceiling lets through beside its own. */
interface Lift {
  mailboxId: string;
  letters: Letters;
}

/**
 * `viewer` as a restricted app password holds it (ADR 0065): each Mailbox share within its
 * ceiling, and the share of `lift`'s Mailbox within it and `lift`'s letters (`liftedRights`).
 */
export const cappedViewer = (
  ctx: InternalContext,
  viewer: ImapViewer,
  lift?: Lift
): ImapViewer => {
  const ceiling = ceilingOf(ctx);
  if (ceiling === null || viewer.kind === "owner" || !viewer.access) {
    return viewer;
  }
  const liftedKey = lift && shareKey("Mailbox", lift.mailboxId);
  const shares = new Map(
    [...viewer.access.shares].map(([key, letters]) => [
      key,
      intersect(
        letters,
        key === liftedKey ? union(ceiling, lift?.letters ?? "") : ceiling
      ),
    ])
  );
  return { ...viewer, access: { ...viewer.access, shares } };
};

/**
 * What a restricted app password holds on one Mailbox for one write whose Permission its letters
 * cannot show (ADR 0065): the ceiling lifted by `lift`'s letters there, never past what its Role or
 * share held. A MOVE with mail:organise alone takes the source's `t e`; an APPEND with
 * mail:compose writes its flags with the message, `s w`, as a JMAP create writes its keywords.
 */
export const liftedRights = (
  ctx: InternalContext,
  uncapped: ImapViewer,
  lift: Lift
): { viewer: ImapViewer; held: Letters } => ({
  held: union(
    heldLetters(ctx, uncapped),
    intersect(heldLetters(ctx, uncapped, null), lift.letters)
  ),
  viewer: cappedViewer(ctx, uncapped, lift),
});

/** A store or import refusal as the session's: each tagged error, or a JMAP SetError's type. */
const REFUSALS: Readonly<Record<string, Refusal>> = {
  alreadyExists: "alreadyExists",
  cannot: "cannot",
  forbidden: "noPerm",
  invalidProperties: "invalid",
  mailboxHasChild: "hasChildren",
  mailboxHasEmail: "cannot",
  notFound: "nonexistent",
  overQuota: "overQuota",
  rateLimit: "retry",
  tooLarge: "tooLarge",
};

export const refusalOf = (error: { _tag?: string; type?: string }): Refusal =>
  REFUSALS[error._tag ?? error.type ?? ""] ?? "cannot";

/** A write's answer: its value, or why it was refused. */
const settle = <T, E extends { _tag: string }>(
  epoch: number,
  result: Result<T, E>
): T | { epoch: number; refused: Refusal } =>
  result.isOk() ? result.value : { epoch, refused: refusalOf(result.error) };

/**
 * COPY's and MOVE's refusal: a Forbidden while the letters allow it is a protected share notice
 * that cannot leave yet (`protectEmail`), a plain NO, not `[NOPERM]`.
 */
const copyRefusal = (
  error: { _tag: string },
  letters: Letters,
  move: boolean
): Refusal => {
  const allowed = [..."i", ...(move ? "te" : "")].every((l) =>
    letters.includes(l)
  );
  return error._tag === "forbidden" && allowed ? "cannot" : refusalOf(error);
};

/**
 * A Mailbox write's refusal: rights are checked before, so a Forbidden is the store's policy (a
 * role Mailbox is never renamed or destroyed), `[CANNOT]`, not `[NOPERM]`.
 */
const mailboxRefusal = (error: { _tag: string }): Refusal =>
  error._tag === "forbidden" ? "cannot" : refusalOf(error);

/** Who writes, as every write needs it. */
interface Writer {
  store: AccountStore;
  ctx: InternalContext;
  viewer: ImapViewer;
  epoch: number;
  /** The Role's letters, which the Account's own checks read. */
  letters: Letters;
  /** The viewer before a restricted app password's ceiling (`cappedViewer`), for `copyMove`. */
  uncapped: ImapViewer;
  /**
   * The letters the store takes: the Role's for a Grant holder, every letter for a sharee, which
   * the store cuts to their share's (ADR 0035).
   */
  held: Letters;
}

/**
 * Whose Mailbox subscriptions a call uses, and whose Mailbox state it sees (ADR 0015,
 * docs/adr/0015-per-user-mailbox-state-and-buffered-limits.md): the owner's, on the Mailbox row,
 * for the Personal Account's owner and calls with no User; else the User's own.
 */
export const subscriberOf = (ctx: InternalContext): string | null =>
  ctx.ownsAccount === true ? null : ctx.userId;

export const actorOf = (ctx: InternalContext) => ({
  credential: ctx.credential ?? null,
  principalId: ctx.principalId ?? null,
  role: ctx.role,
  userId: ctx.userId,
});

/**
 * Who makes, renames, moves and destroys Mailboxes through Mailbox shares (ADR 0057 R8, R9), as
 * JMAP's Mailbox/set (`writesThroughShares`): a sharee, or a reader by Grant beside a Mailbox share,
 * whose Role gives no `k` (nor `x`, which no Role gives without it); the store checks `k` on each
 * parent and `x` on the Mailbox. None for every other caller, whose Role's letters the command
 * checked.
 */
const creatorOf = (w: Writer): ShareCreator | undefined => {
  if (w.letters.includes("k") || w.viewer.kind === "owner") {
    return undefined;
  }
  const { access } = w.viewer;
  const sharesOnly = w.viewer.kind === "sharee";
  return access !== undefined && writesThroughShares(access, sharesOnly)
    ? { access, role: w.letters, sharesOnly }
    : undefined;
};

/**
 * A write through shares refused: a RateLimit is the maker's share changes of the day spent (ADR
 * 0057 D8), `[LIMIT]`, and an OverQuota the share cap with no room for the maker's copy (D7),
 * `[LIMIT]` as SETACL answers it (D11). A Forbidden renaming or deleting a role Mailbox (`renameRefusalOf` with no
 * mover: the role rule, M3) is the store's policy, `[CANNOT]` as the owner is answered; any other is
 * a missing `k`, `x` or `t e`, `[NOPERM]`. The sharee sees the Mailbox and its role, so the two
 * name nothing hidden.
 */
const creatorRefusal = (
  w: Writer,
  error: { _tag: string },
  mailboxId: string | null
): Refusal => {
  if (error._tag === "rateLimit") {
    return "limit";
  }
  if (error._tag === "overQuota") {
    return "shareCap";
  }
  return error._tag === "forbidden" &&
    mailboxId !== null &&
    w.store.renameRefusalOf(mailboxId) !== null
    ? "cannot"
    : refusalOf(error);
};

/**
 * A write's refusal, through shares (`creatorRefusal`) or by the Role (`mailboxRefusal`); the
 * Mailbox renamed or deleted, or null for a level made.
 */
const writeRefusal = (
  w: Writer,
  creator: ShareCreator | undefined,
  error: { _tag: string },
  mailboxId: string | null
): Refusal =>
  creator === undefined
    ? mailboxRefusal(error)
    : creatorRefusal(w, error, mailboxId);

/**
 * The levels made as plain Mailboxes under `parentId` (RFC 9051 §6.3.4, §6.3.6), the ids made in
 * `made`: the last one's id, or why one was refused. Made through shares (`creator`), each level
 * holds the maker's share of the one above, which `creator` gains (`withChild`), so the next level
 * and a RENAME's move under the last are checked against it; there a Forbidden is a missing `k`,
 * `[NOPERM]`.
 */
const createLevels = (
  w: Writer,
  creator: ShareCreator | undefined,
  parentId: string | null,
  names: readonly string[],
  made: string[]
): { parentId: string | null } | { refused: Refusal } => {
  let under = parentId;
  for (const name of names) {
    const created = w.store.createMailbox(
      name,
      under,
      {},
      subscriberOf(w.ctx),
      actorOf(w.ctx),
      undefined,
      creator
    );
    if (created.isErr()) {
      return { refused: writeRefusal(w, creator, created.error, null) };
    }
    made.push(created.value);
    if (creator !== undefined && under !== null) {
      creator.access = withChild(creator.access, under, created.value);
    }
    under = created.value;
  }
  return { parentId: under };
};

type MailboxSet = Extract<ImapOp, { op: "mailboxSet" }>["set"];

/**
 * Why a RENAME through shares is refused before it makes any level (`renameRefusalOf`), or null.
 * Without a creator the levels spend nothing and `updateMailbox` refuses as before, so no row is read.
 */
const renameFirst = (
  w: Writer,
  creator: ShareCreator | undefined,
  set: Exclude<MailboxSet, { action: "destroy" }>
): Refusal | null => {
  if (set.action !== "rename" || creator === undefined) {
    return null;
  }
  const refused = w.store.renameRefusalOf(set.mailboxId, creator);
  return refused === null
    ? null
    : writeRefusal(w, creator, refused, set.mailboxId);
};

/**
 * A RENAME's last step, after the levels above its new name: the Mailbox renamed and moved under
 * `parentId`, as `creator` holds the levels made through shares. Null for a CREATE.
 */
const renameUnder = (
  w: Writer,
  creator: ShareCreator | undefined,
  set: Exclude<MailboxSet, { action: "destroy" }>,
  parentId: string | null
): Refusal | null => {
  if (set.action !== "rename") {
    return null;
  }
  const renamed = w.store.updateMailbox(
    set.mailboxId,
    { name: set.names.at(-1) as string, parentId },
    subscriberOf(w.ctx),
    null,
    creator
  );
  return renamed.isOk()
    ? null
    : writeRefusal(w, creator, renamed.error, set.mailboxId);
};

/**
 * A CREATE's or RENAME's levels and its rename; the levels made before a refusal are not kept, and
 * their owner's notices go with them (`undoMailboxCreate`). A RENAME of a Mailbox that may not be
 * renamed (`renameRefusalOf`) is refused before any level is made, so it spends no share change of
 * the day and sends no notice.
 */
const placeWrite = (
  w: Writer,
  creator: ShareCreator | undefined,
  set: Exclude<MailboxSet, { action: "destroy" }>
): Refusal | null => {
  const unrenamable = renameFirst(w, creator, set);
  if (unrenamable !== null) {
    return unrenamable;
  }
  const made: string[] = [];
  const levels = set.action === "create" ? set.names : set.names.slice(0, -1);
  const placed = createLevels(w, creator, set.parentId, levels, made);
  const refused =
    "refused" in placed
      ? placed.refused
      : renameUnder(w, creator, set, placed.parentId);
  if (refused !== null) {
    for (const id of made.toReversed()) {
      w.store.undoMailboxCreate(id, actorOf(w.ctx), creator !== undefined);
    }
  }
  return refused;
};

/** CREATE, RENAME and DELETE through the Mailbox/set store paths, by `creator` through shares. */
const mailboxWrite = (
  w: Writer,
  creator: ShareCreator | undefined,
  set: MailboxSet
): Refusal | null => {
  if (set.action !== "destroy") {
    return placeWrite(w, creator, set);
  }
  // A restricted app password destroys the Emails a Mailbox holds only with mail:destroy (ADR
  // 0065); without it, a Mailbox that holds any is refused as its letters would be.
  const removes = w.ctx.allow?.includes("mail:destroy") ?? true;
  const destroyed = w.store.destroyMailbox(
    set.mailboxId,
    removes,
    actorOf(w.ctx),
    undefined,
    creator
  );
  if (destroyed.isOk()) {
    return null;
  }
  return destroyed.error._tag === "mailboxHasEmail"
    ? "noPerm"
    : writeRefusal(w, creator, destroyed.error, set.mailboxId);
};

type SetAcl = Extract<ImapOp, { op: "setAcl" }>;

/** SETACL's letters once its modifier applies to the Principal's share now (RFC 4314 §3.1). */
const aclAfter = (w: Writer, op: SetAcl): string => {
  if (op.mode === "replace") {
    return union(op.letters);
  }
  const before = w.store.mailboxShareOf(op.mailboxId, op.principalId);
  return op.mode === "add"
    ? union(before, op.letters)
    : minus(before, op.letters);
};

/** A SETACL's store refusal: past `a`, a Forbidden is the letter policy; a cap is `[LIMIT]`. */
const ACL_REFUSALS: Readonly<Record<string, Refusal>> = {
  forbidden: "rights",
  overQuota: "shareCap",
  rateLimit: "limit",
};

/**
 * SETACL and DELETEACL through `setMailboxShares`, the store path of JMAP's `shareWith`, for a
 * holder of `a` by their Role: the guard, the caps, the day's share changes and the jobs that tell
 * the Directory, the sharee, the audit log and the owner. A sharee never holds `a` (ADR 0057 D5).
 * The letters must be what a share stores, exactly: the store adds `l r` to a share and leaves out
 * `p`, where RFC 4314 §2 asks that tied rights be given whole or not at all.
 */
const setAcl = (w: Writer, op: SetAcl): ImapAnswer<"setAcl"> => {
  // While the Operator has sharing switched off no one holds `a` (`shownLetters`).
  if (
    w.viewer.kind === "sharee" ||
    !w.letters.includes("a") ||
    w.store.settings().sharingObjects === false
  ) {
    return { epoch: w.epoch, refused: "noPerm" };
  }
  const after = aclAfter(w, op);
  if (after !== "" && shareLetters("Mailbox", after) !== after) {
    return { epoch: w.epoch, refused: "rights" };
  }
  const set = w.store.setMailboxShares(
    op.mailboxId,
    [{ letters: after, principalId: op.principalId }],
    {
      actor: actorOf(w.ctx),
      targets: new Map([[op.principalId, { userId: op.userId }]]),
    }
  );
  return set.isOk()
    ? { epoch: w.epoch }
    : {
        epoch: w.epoch,
        refused: ACL_REFUSALS[set.error._tag] ?? refusalOf(set.error),
      };
};

type WriteOp = Exclude<
  ImapOp["op"],
  | "list"
  | "quota"
  | "acl"
  | "status"
  | "select"
  | "delta"
  | "fetchMeta"
  | "search"
  | "putStructure"
  | "append"
  | "copyIn"
>;

/** Each write but APPEND and `copyIn`, which the Account prepares outside its queue first. */
const WRITES: {
  [K in WriteOp]: (w: Writer, op: Extract<ImapOp, { op: K }>) => ImapAnswer<K>;
} = {
  copyMove: (w, op) => {
    // A restricted app password copies and moves with mail:organise alone, Trash included (ADR
    // 0065's recorded deviation): the ceiling is lifted by `t e` on the source alone.
    const source =
      w.ctx.allow !== undefined && op.target.mailboxId !== op.mailboxId
        ? liftedRights(w.ctx, w.uncapped, {
            letters: "te",
            mailboxId: op.mailboxId,
          })
        : { held: w.held, viewer: w.viewer };
    const args = [
      op.mailboxId,
      op.uids,
      op.target,
      source.viewer,
      { source: source.held, target: w.held },
    ] as const;
    const copied = op.move
      ? w.store.moveByUids(...args)
      : w.store.copyByUids(...args);
    if (copied.isOk()) {
      return copied.value;
    }
    // Which Mailbox is gone: the source is NONEXISTENT, the target TRYCREATE.
    const refused =
      copied.error._tag === "notFound" &&
      w.store.mailboxStates([op.mailboxId], w.viewer).size > 0
        ? "noTarget"
        : copyRefusal(copied.error, w.letters, op.move);
    return { epoch: w.epoch, refused };
  },
  expunge: (w, op) =>
    settle(
      w.epoch,
      w.store.expunge(
        op.mailboxId,
        op.uids,
        w.viewer,
        w.held,
        op.moved === true
      )
    ),
  mailboxSet: (w, op) => {
    // RFC 4314 §4: CREATE needs `k` on each parent, RENAME and DELETE `x` on the Mailbox (and a
    // move `k` on its new parent), from the Role or a share (`creatorOf`).
    const creator = creatorOf(w);
    const allowed =
      creator !== undefined ||
      w.letters.includes(op.set.action === "create" ? "k" : "x");
    const refused = allowed ? mailboxWrite(w, creator, op.set) : "noPerm";
    return refused === null ? { epoch: w.epoch } : { epoch: w.epoch, refused };
  },
  seen: (w, op) => {
    const seen = { deleted: false, keywords: ["$seen"], mode: "add" } as const;
    const marked = w.store.updateByUids(
      op.mailboxId,
      op.uids,
      seen,
      w.viewer,
      w.held
    );
    return marked.isOk() ? { epoch: w.epoch } : settle(w.epoch, marked);
  },
  setAcl,
  store: (w, op) =>
    settle(
      w.epoch,
      w.store.updateByUids(
        op.mailboxId,
        op.uids,
        op.patch,
        w.viewer,
        w.held,
        op.unchangedSince ?? undefined
      )
    ),
  subscribe: (w, op) => {
    // As JMAP's Mailbox/set: a sharee's subscription moves their Directory edge, and through shares
    // a Mailbox they no longer read is not found.
    const updated = w.store.updateMailbox(
      op.mailboxId,
      { isSubscribed: op.subscribed },
      subscriberOf(w.ctx),
      w.viewer.kind === "sharee" ? w.viewer.access.principalId : null,
      creatorOf(w),
      w.ctx.sharedAccount === true
    );
    return updated.isOk()
      ? { epoch: w.epoch }
      : { epoch: w.epoch, refused: refusalOf(updated.error) };
  },
};

/**
 * The letters the store takes: the Role's for a Grant holder, every letter for a sharee, which the
 * store cuts to their share's (ADR 0035); within a restricted app password's ceiling (ADR 0065)
 * unless `ceiling` is null.
 */
export const heldLetters = (
  ctx: InternalContext,
  viewer: ImapViewer,
  ceiling = ceilingOf(ctx)
): Letters => {
  const held =
    viewer.kind === "sharee" ? roleLetters("admin") : roleLetters(ctx.role);
  return ceiling === null ? held : intersect(held, ceiling);
};

/** One write but APPEND. */
const answerWrite = (
  store: AccountStore,
  ctx: InternalContext,
  op: ImapOp,
  viewer: ImapViewer,
  epoch: number
): ImapAnswer<ImapOp["op"]> => {
  const write = Object.hasOwn(WRITES, op.op)
    ? (WRITES[op.op as WriteOp] as (
        w: Writer,
        op: ImapOp
      ) => ImapAnswer<WriteOp>)
    : undefined;
  if (write === undefined) {
    throw new StatusError(400, "unknown IMAP op");
  }
  // A read-only app password writes nothing (ADR 0056): no `\Seen`, no subscription either; a
  // restricted one only what its Permissions allow (ADR 0065).
  if (ctx.readOnly === true || opLacks(ctx.allow, op.op)) {
    return { epoch, refused: "noPerm" } as ImapAnswer<WriteOp>;
  }
  const ceiling = ceilingOf(ctx);
  const letters =
    ceiling === null
      ? roleLetters(ctx.role)
      : intersect(roleLetters(ctx.role), ceiling);
  return write(
    {
      ctx,
      epoch,
      held: heldLetters(ctx, viewer),
      letters,
      store,
      uncapped: viewer,
      viewer: cappedViewer(ctx, viewer),
    },
    op
  );
};

/**
 * The letters LIST and MYRIGHTS show `viewer`: `heldLetters`, without `a` while the Operator has
 * sharing switched off (`sharing`), as JMAP's `mayShare` is false then; so GETACL, LISTRIGHTS,
 * SETACL and DELETEACL, which need `a`, are refused as for any caller without it.
 */
const shownLetters = (
  ctx: InternalContext,
  viewer: ImapViewer,
  sharing: boolean
): Letters =>
  sharing ? heldLetters(ctx, viewer) : minus(heldLetters(ctx, viewer), "a");

/**
 * GETACL's Object shares of a Mailbox (RFC 4314 §3.3), for a caller holding `a`, which only an
 * admin holds, no share gives, and no one holds while sharing is off (`shownLetters`).
 */
const mailboxAcl = (
  store: AccountStore,
  ctx: InternalContext,
  mailboxId: string,
  viewer: ImapViewer,
  epoch: number,
  sharing: boolean
): ImapAnswer<"acl"> => {
  if (store.mailboxStates([mailboxId], viewer).size === 0) {
    return { epoch, missing: true };
  }
  if (
    viewer.kind === "sharee" ||
    !shownLetters(ctx, viewer, sharing).includes("a")
  ) {
    return { epoch, refused: "noPerm" };
  }
  const shares = store.mailboxShares().get(mailboxId);
  return { epoch, shares: shares ? [...shares] : [] };
};

/**
 * Answers one op as `uncapped` (`imapViewer` of the call's context) within a restricted app
 * password's ceiling (`cappedViewer`), in the operation's Epoch; `sharing` is false while the
 * Operator has sharing switched off.
 */
export const answerImap = (
  store: AccountStore,
  ctx: InternalContext,
  op: ImapOp,
  uncapped: ImapViewer,
  epoch: number,
  sharing: boolean
): ImapAnswer<ImapOp["op"]> => {
  const viewer = cappedViewer(ctx, uncapped);
  const missing = { epoch, missing: true } as const;
  switch (op.op) {
    case "list": {
      return {
        epoch,
        mailboxes: store
          .imapMailboxes(
            viewer,
            shownLetters(ctx, viewer, sharing),
            ctx.sharedAccount === true
          )
          .map((m) => ({
            id: m.id,
            name: m.name,
            parentId: m.parentId,
            rights: m.rights,
            role: m.role,
            subscribed: m.isSubscribed,
          })),
      };
    }
    case "quota": {
      // The Account's storage is no data a share gives (ADR 0038).
      const quota =
        viewer.kind === "sharee"
          ? null
          : { limit: store.settings().quotaSoftBytes, used: store.usedBytes() };
      return { epoch, quota };
    }
    case "acl": {
      return mailboxAcl(store, ctx, op.mailboxId, viewer, epoch, sharing);
    }
    case "status": {
      return {
        epoch,
        states: [
          ...store.mailboxStates(
            op.mailboxIds,
            viewer,
            op.deleted === true,
            op.deletedStorage === true
          ),
        ],
      };
    }
    case "select": {
      const uids = store.mailboxUids(op.mailboxId, viewer);
      if (uids === null) {
        return missing;
      }
      // Read in the same operation, so the delta starts from exactly the UIDs above.
      const delta =
        op.since === null
          ? null
          : store.mailboxDelta(op.mailboxId, viewer, op.since, uids.uidNext);
      return { ...uids, delta };
    }
    case "delta": {
      return (
        store.mailboxDelta(op.mailboxId, viewer, op.since, op.uidNext) ??
        missing
      );
    }
    case "fetchMeta": {
      return (
        store.fetchMeta(op.mailboxId, op.uids, viewer, op.extras) ?? missing
      );
    }
    case "search": {
      const found = store.mailboxSearch(op.mailboxId, viewer, op.key, {
        headerValues: searchHeaderValues,
        ...(op.fields ? { fields: op.fields } : {}),
      });
      if (found.isOk()) {
        return found.value;
      }
      return found.error._tag === "limit" ? { epoch, limit: true } : missing;
    }
    case "putStructure": {
      store.putStructure(op.fills);
      return { epoch };
    }
    default: {
      return answerWrite(store, ctx, op, uncapped, epoch);
    }
  }
};
