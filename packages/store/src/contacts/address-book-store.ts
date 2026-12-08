// The AccountStore's Address books.
import { NotFound, Result } from "@cubby/result";
import type { InvalidProperties } from "@cubby/result";

import { accountIdOf } from "../core/account-store";
import type { StoreContext, Subscriber } from "../core/context";
import { parseId } from "../core/object-ids";
import { mutate } from "../core/transaction";
import { NO_ACTOR } from "../mail/mailbox-store";
import { dropSharesIn, setSharesIn } from "../sharing/object-shares";
import type {
  ShareActor,
  ShareRequest,
  ShareTarget,
  ShareWriteError,
} from "../sharing/object-shares";
import {
  addressBookRow,
  insertAddressBook,
  listAddressBookRows,
  patchAddressBook,
  writeAddressBook,
  writeBookSubscription,
} from "./address-books";
import type {
  AddressBookInput,
  AddressBookPatch,
  AddressBookView,
} from "./address-books";
import { destroyBookIn } from "./cards";
import type { BookDestroyError } from "./cards";

export const listAddressBooks = (
  ctx: StoreContext,
  subscriber: Subscriber = null,
  subscribedByDefault = false
): AddressBookView[] =>
  listAddressBookRows(ctx.db, subscriber, subscribedByDefault);

export const getAddressBook = (
  ctx: StoreContext,
  bookId: string,
  subscriber: Subscriber = null,
  subscribedByDefault = false
): AddressBookView | null => {
  const id = parseId(bookId);
  return id === null
    ? null
    : addressBookRow(ctx.db, id, subscriber, subscribedByDefault);
};

export const createAddressBook = (
  ctx: StoreContext,
  input: AddressBookInput,
  shares?: {
    requests: readonly ShareRequest[];
    actor: ShareActor;
    targets: ReadonlyMap<string, ShareTarget>;
  },
  subscriber: Subscriber = null
): Result<string, InvalidProperties | ShareWriteError> =>
  mutate(ctx, (tx): Result<string, InvalidProperties | ShareWriteError> => {
    // Another User's create leaves the owner at their default; the creator's value is their row.
    const { isSubscribed, ...row } = input;
    const inserted = insertAddressBook(
      ctx.db,
      tx.changeId(),
      subscriber === null ? input : row
    );
    if (inserted.isErr()) {
      return Result.err(inserted.error);
    }
    tx.record("AddressBook", inserted.value, "created");
    if (shares !== undefined) {
      const shared = setSharesIn(
        ctx.db,
        tx,
        {
          isDefault: false,
          kind: "AddressBook",
          name: input.name,
          objectId: inserted.value,
        },
        shares.requests,
        {
          accountId: accountIdOf(ctx),
          actor: shares.actor,
          targets: shares.targets,
        }
      );
      if (shared.isErr()) {
        return shared;
      }
    }
    if (subscriber !== null) {
      writeBookSubscription(
        ctx.db,
        inserted.value,
        subscriber,
        isSubscribed ?? true,
        tx.now
      );
    }
    return Result.ok(String(inserted.value));
  });

/**
 * Patches a book: the owner's `isSubscribed` (`subscriber` null) on the row with the rest, with a
 * Change every User sees; another User's in their own row, with one only they see, when it differs
 * from what they have (`subscribedByDefault` is `listAddressBooks`'s).
 */
export const updateAddressBook = (
  ctx: StoreContext,
  bookId: string,
  patch: AddressBookPatch,
  subscriber: Subscriber = null,
  subscribedByDefault = false
): Result<void, NotFound | InvalidProperties> =>
  mutate(ctx, (tx): Result<void, NotFound | InvalidProperties> => {
    const current = getAddressBook(ctx, bookId);
    if (!current) {
      return Result.err(
        new NotFound({ description: `AddressBook ${bookId} not found` })
      );
    }
    const { isSubscribed, ...shared } = patch;
    const next = patchAddressBook(
      current,
      subscriber === null ? patch : shared
    );
    if (next.isErr()) {
      return Result.err(next.error);
    }
    if (next.value !== null) {
      writeAddressBook(ctx.db, tx.changeId(), next.value);
      tx.record("AddressBook", current.id, "updated");
    }
    if (
      subscriber !== null &&
      isSubscribed !== undefined &&
      getAddressBook(ctx, bookId, subscriber, subscribedByDefault)
        ?.isSubscribed !== isSubscribed
    ) {
      writeBookSubscription(
        ctx.db,
        Number(current.id),
        subscriber,
        isSubscribed,
        tx.now
      );
      tx.recordOwn("AddressBook", Number(current.id), subscriber);
    }
    return Result.ok();
  });

export const destroyAddressBook = (
  ctx: StoreContext,
  bookId: string,
  removeContents: boolean,
  actor: ShareActor = NO_ACTOR
): Result<void, BookDestroyError> =>
  mutate(ctx, (tx) =>
    // Its sharees lose it, and are told (RFC 9670 §5).
    destroyBookIn(ctx.db, tx, bookId, removeContents, (book) =>
      dropSharesIn(
        ctx.db,
        tx,
        {
          isDefault: false,
          kind: "AddressBook",
          name: book.name,
          objectId: book.id,
        },
        actor
      )
    )
  );

/**
 * Makes a row the default of its table, an Address book or a Calendar, and returns the ids whose
 * `isDefault` changed: none when it is the default already.
 */
export const setDefaultRow = (
  ctx: StoreContext,
  table: "address_books" | "calendars",
  type: "AddressBook" | "Calendar",
  rowId: string
): Result<string[], NotFound> =>
  mutate(ctx, (tx): Result<string[], NotFound> => {
    const id = parseId(rowId);
    const [target] =
      id === null
        ? []
        : ctx.db.exec<{ isDefault: number }>(
            `SELECT isDefault FROM ${table} WHERE id = ?`,
            id
          );
    if (!target || id === null) {
      return Result.err(
        new NotFound({ description: `${type} ${rowId} not found` })
      );
    }
    if (target.isDefault === 1) {
      return Result.ok([]);
    }
    const changeId = tx.changeId();
    const previous = ctx.db.exec<{ id: number }>(
      `UPDATE ${table} SET isDefault = 0, updatedChange = ? WHERE isDefault = 1 RETURNING id`,
      changeId
    );
    ctx.db.run(
      `UPDATE ${table} SET isDefault = 1, updatedChange = ? WHERE id = ?`,
      changeId,
      id
    );
    const changed = [...previous.map((row) => String(row.id)), String(id)];
    for (const changedId of changed) {
      tx.record(type, changedId, "updated");
    }
    return Result.ok(changed);
  });

export const setDefaultAddressBook = (
  ctx: StoreContext,
  bookId: string
): Result<string[], NotFound> =>
  setDefaultRow(ctx, "address_books", "AddressBook", bookId);
