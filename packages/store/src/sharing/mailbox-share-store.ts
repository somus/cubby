// The AccountStore's Mailbox shares and a sharee's view of shared mail (ADR 0033).
import { CannotCalculateChanges, NotFound, Result } from "@cubby/result";
import type { InvalidArguments } from "@cubby/result";

import { accountIdOf } from "../core/account-store";
import { changesSince } from "../core/change-tracking";
import type { ChangePage, ChangePosition } from "../core/changes";
import type { StoreContext } from "../core/context";
import { parseId } from "../core/object-ids";
import { mutate, optionalMeta } from "../core/transaction";
import { mailboxRow } from "../mail/lookups";
import { listMailboxes } from "../mail/read-store";
import type { MailboxView, ThreadView } from "../mail/read-store";
import {
  blobVisible,
  readableMailboxes,
  shareeEmailChanges,
  shareeMailboxChanges,
  shareeMailboxes,
  shareeThreadChanges,
  visibleEmailIds,
  visibleMailboxesOf,
  visibleThreadIds,
  visibleThreads,
} from "./mailbox-sharing";
import { setSharesIn, shareOf, sharesOfKind } from "./object-shares";
import type {
  ShareAccess,
  ShareActor,
  ShareRequest,
  ShareTarget,
  ShareWriteError,
} from "./object-shares";
import type { Letters } from "./rights";

export const mailboxShares = (
  ctx: StoreContext
): Map<string, Map<string, Letters>> => sharesOfKind(ctx.db, "Mailbox");

export const mailboxShareOf = (
  ctx: StoreContext,
  mailboxId: string,
  principalId: string
): Letters => {
  const id = parseId(mailboxId);
  return id === null ? "" : shareOf(ctx.db, "Mailbox", id, principalId);
};

export const setMailboxShares = (
  ctx: StoreContext,
  mailboxId: string,
  requests: readonly ShareRequest[],
  context: {
    actor: ShareActor;
    targets: ReadonlyMap<string, ShareTarget>;
  }
): Result<void, NotFound | ShareWriteError> =>
  mutate(ctx, (tx): Result<void, NotFound | ShareWriteError> => {
    const id = parseId(mailboxId);
    const mailbox = id === null ? undefined : mailboxRow(ctx, id);
    if (id === null || !mailbox) {
      return Result.err(
        new NotFound({ description: `Mailbox ${mailboxId} not found` })
      );
    }
    return setSharesIn(
      ctx.db,
      tx,
      { isDefault: false, kind: "Mailbox", name: mailbox.name, objectId: id },
      requests,
      { ...context, accountId: accountIdOf(ctx) }
    );
  });

export const listShareeMailboxes = (
  ctx: StoreContext,
  access: ShareAccess
): MailboxView[] =>
  shareeMailboxes(
    listMailboxes(ctx, access.userId, false),
    readableMailboxes(access)
  );

export const shareeEmailMailboxes = (
  ctx: StoreContext,
  access: ShareAccess,
  emailIds: readonly number[]
): Map<number, string[]> =>
  visibleMailboxesOf(ctx.db, emailIds, readableMailboxes(access));

export const shareeEmailIds = (
  ctx: StoreContext,
  access: ShareAccess,
  limit: number
): string[] => visibleEmailIds(ctx.db, readableMailboxes(access), limit);

export const shareeThreads = (
  ctx: StoreContext,
  access: ShareAccess,
  threadIds: Iterable<string>
): Map<string, ThreadView> => {
  const ids = [...threadIds].flatMap((id) => {
    const parsed = parseId(id);
    return parsed === null ? [] : [parsed];
  });
  return visibleThreads(ctx.db, ids, readableMailboxes(access));
};

export const shareeThreadIds = (
  ctx: StoreContext,
  access: ShareAccess,
  limit: number
): string[] => visibleThreadIds(ctx.db, readableMailboxes(access), limit);

export const shareeBlobVisible = (
  ctx: StoreContext,
  access: ShareAccess,
  hash: string
): boolean => blobVisible(ctx.db, hash, readableMailboxes(access));

export const shareeMailChangesSince = (
  ctx: StoreContext,
  type: "Mailbox" | "Email" | "Thread",
  since: ChangePosition,
  maxChanges: number,
  access: ShareAccess
): Result<ChangePage, CannotCalculateChanges | InvalidArguments> => {
  if (
    type !== "Mailbox" &&
    since.changeId < optionalMeta(ctx.db, "tombstone_floor") - 1
  ) {
    return Result.err(
      new CannotCalculateChanges({
        description: "history for this state has been pruned",
      })
    );
  }
  const page = changesSince(
    ctx,
    type === "Thread" ? "Email" : type,
    since,
    maxChanges,
    access.userId
  );
  if (page.isErr()) {
    return page;
  }
  const readable = readableMailboxes(access);
  if (type === "Mailbox") {
    return Result.ok(shareeMailboxChanges(page.value, readable));
  }
  return Result.ok(
    type === "Email"
      ? shareeEmailChanges(ctx.db, page.value, since, readable)
      : shareeThreadChanges(ctx.db, page.value, since, readable)
  );
};
