// The AccountStore's object shares, sharee subscriptions and ShareNotifications (ADR 0031).
import { CannotCalculateChanges, NotFound, Result } from "@cubby/result";
import type { InvalidArguments } from "@cubby/result";

import { listAddressBooks } from "../contacts/address-book-store";
import { addressBookRow } from "../contacts/address-books";
import type { AddressBookView } from "../contacts/address-books";
import { accountIdOf } from "../core/account-store";
import { changesSince } from "../core/change-tracking";
import type { ChangePage, ChangePosition } from "../core/changes";
import type { StoreContext } from "../core/context";
import { parseId } from "../core/object-ids";
import { mutate, optionalMeta } from "../core/transaction";
import { NO_ACTOR } from "../mail/mailbox-store";
import { setCalendarShares } from "./calendar-share-store";
import { setMailboxShares } from "./mailbox-share-store";
import {
  floorSharee,
  forgetShareeIn,
  queueShareEdge,
  setSharesIn,
  shareAccessOf,
  shareEdgeOf,
  sharesOfKind,
} from "./object-shares";
import type {
  ShareAccess,
  ShareActor,
  ShareRequest,
  ShareTarget,
  ShareWriteError,
} from "./object-shares";
import type { Letters, ShareKind } from "./rights";
import {
  addNotificationIn,
  destroyNotificationIn,
  listNotifications,
} from "./share-notifications";
import type { ShareNotificationView } from "./share-notifications";
import {
  readableBooks,
  shareeBookChanges,
  shareeBooks,
  shareeCardChanges,
  visibleCards,
} from "./sharee-views";

export const addressBookShares = (
  ctx: StoreContext
): Map<string, Map<string, Letters>> => sharesOfKind(ctx.db, "AddressBook");

export const shareAccess = (
  ctx: StoreContext,
  principalId: string,
  userId: string
): ShareAccess => shareAccessOf(ctx.db, principalId, userId);

export const setAddressBookShares = (
  ctx: StoreContext,
  bookId: string,
  requests: readonly ShareRequest[],
  context: {
    actor: ShareActor;
    targets: ReadonlyMap<string, ShareTarget>;
  }
): Result<void, NotFound | ShareWriteError> =>
  mutate(ctx, (tx): Result<void, NotFound | ShareWriteError> => {
    const id = parseId(bookId);
    const book = id === null ? null : addressBookRow(ctx.db, id);
    if (id === null || !book) {
      return Result.err(
        new NotFound({ description: `AddressBook ${bookId} not found` })
      );
    }
    return setSharesIn(
      ctx.db,
      tx,
      {
        isDefault: book.isDefault,
        kind: "AddressBook",
        name: book.name,
        objectId: id,
      },
      requests,
      { ...context, accountId: accountIdOf(ctx) }
    );
  });

export const subscribeAddressBook = (
  ctx: StoreContext,
  bookId: string,
  sharee: { userId: string; principalId: string },
  isSubscribed: boolean
): Result<void, NotFound> =>
  mutate(ctx, (tx): Result<void, NotFound> => {
    const id = parseId(bookId);
    if (id === null || !addressBookRow(ctx.db, id)) {
      return Result.err(
        new NotFound({ description: `AddressBook ${bookId} not found` })
      );
    }
    const [row] = ctx.db.exec<{ isSubscribed: number }>(
      "SELECT isSubscribed FROM address_book_subscriptions WHERE bookId = ? AND userId = ?",
      id,
      sharee.userId
    );
    if ((row?.isSubscribed === 1) === isSubscribed) {
      return Result.ok();
    }
    ctx.db.run(
      `INSERT INTO address_book_subscriptions (bookId, userId, isSubscribed, updatedAt) VALUES (?, ?, ?, ?)
         ON CONFLICT (bookId, userId) DO UPDATE SET isSubscribed = excluded.isSubscribed, updatedAt = excluded.updatedAt`,
      id,
      sharee.userId,
      Number(isSubscribed),
      tx.now
    );
    tx.recordOwn("AddressBook", id, sharee.userId);
    queueShareEdge(ctx.db, tx.now, sharee.principalId);
    return Result.ok();
  });

export const shareeAddressBooks = (
  ctx: StoreContext,
  access: ShareAccess
): AddressBookView[] =>
  shareeBooks(
    ctx.db,
    listAddressBooks(ctx),
    readableBooks(access),
    access.userId
  );

export const shareeCardIds = (
  ctx: StoreContext,
  access: ShareAccess,
  ids: readonly string[] | null
): string[] => visibleCards(ctx.db, readableBooks(access), ids);

export const shareeChangesSince = (
  ctx: StoreContext,
  type: "AddressBook" | "ContactCard",
  since: ChangePosition,
  maxChanges: number,
  access: ShareAccess
): Result<ChangePage, CannotCalculateChanges | InvalidArguments> => {
  if (
    type === "ContactCard" &&
    since.changeId < optionalMeta(ctx.db, "card_removal_floor") - 1
  ) {
    return Result.err(
      new CannotCalculateChanges({
        description: "history for this state has been pruned",
      })
    );
  }
  const page = changesSince(ctx, type, since, maxChanges, access.userId);
  if (page.isErr()) {
    return page;
  }
  const readable = readableBooks(access);
  return Result.ok(
    type === "AddressBook"
      ? shareeBookChanges(page.value, readable)
      : shareeCardChanges(ctx.db, page.value, since, readable)
  );
};

export const forgetSharee = (ctx: StoreContext, principalId: string): number =>
  mutate(ctx, (tx) =>
    Result.ok(forgetShareeIn(ctx.db, tx, principalId))
  ).unwrap();

export const floorUser = (ctx: StoreContext, userId: string): void => {
  mutate(ctx, (tx) => {
    // No object is named: the own Changes only move their states, and are never listed.
    floorSharee(ctx.db, tx, userId, 0, ["AddressBook", "Calendar", "Mailbox"]);
    return Result.ok();
  }).unwrap();
};

export const listObjectShares = (
  ctx: StoreContext
): {
  kind: ShareKind;
  objectId: string;
  principalId: string;
  rights: Letters;
}[] =>
  ctx.db
    .exec<{
      kind: ShareKind;
      objectId: number;
      principalId: string;
      rights: Letters;
    }>(
      "SELECT kind, objectId, principalId, rights FROM object_shares ORDER BY kind, objectId, principalId"
    )
    .map((row) => ({ ...row, objectId: String(row.objectId) }));

export const revokeObjectShare = (
  ctx: StoreContext,
  share: {
    kind: ShareKind;
    objectId: string;
    principalId: string;
  }
): boolean => {
  const before = sharesOfKind(ctx.db, share.kind).get(share.objectId);
  if (!before?.has(share.principalId)) {
    return false;
  }
  const removal = [{ letters: "", principalId: share.principalId }];
  const context = {
    actor: NO_ACTOR,
    targets: new Map<string, ShareTarget>(),
  };
  const set = {
    AddressBook: () =>
      setAddressBookShares(ctx, share.objectId, removal, context),
    Calendar: () => setCalendarShares(ctx, share.objectId, removal, context),
    Mailbox: () => setMailboxShares(ctx, share.objectId, removal, context),
  }[share.kind];
  set().unwrap();
  return true;
};

export const shareEdge = (
  ctx: StoreContext,
  principalId: string
): ReturnType<typeof shareEdgeOf> => shareEdgeOf(ctx.db, principalId);

export const listShareNotifications = (
  ctx: StoreContext
): ShareNotificationView[] => listNotifications(ctx.db);

export const addShareNotification = (
  ctx: StoreContext,
  notice: ShareNotificationView
): boolean =>
  mutate(ctx, (tx) =>
    Result.ok(addNotificationIn(ctx.db, tx, notice))
  ).unwrap();

export const destroyShareNotification = (
  ctx: StoreContext,
  id: string
): Result<void, NotFound> =>
  mutate(ctx, (tx): Result<void, NotFound> =>
    destroyNotificationIn(ctx.db, tx, id)
      ? Result.ok()
      : Result.err(
          new NotFound({ description: `ShareNotification ${id} not found` })
        )
  );
