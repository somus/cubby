// What JMAP Sharing (RFC 9670) adds to Address books and their cards (RFC 9610 §2), as views of the
// store's rights (ADR 0031): `myRights` and `shareWith` rendered from letters, `shareWith` writes
// parsed into letters, and a sharee's states and changes. No rights rule lives here.
import {
  ADDRESS_BOOK_RIGHTS,
  addressBookLetters,
  addressBookRights,
  EVERY_USER,
  heldOn,
  intersect,
} from "@cubby/store";
import type {
  AddressBookRights,
  ChangeType,
  Letters,
  StateView,
} from "@cubby/store";

import { ceilingOf } from "../core/permissions";
import type { SharedType } from "../core/share-with";
import type { MethodContext } from "../core/types";
import { changesHandler, subscriberOf } from "../mail/common";

/**
 * Whose AddressBook and ContactCard states a call takes: a caller with Object shares here has their
 * own, with the floor a share change sets; every other caller the one every User sees.
 */
export const contactsView = (
  ctx: Pick<MethodContext, "shares" | "subscriber">
): StateView => (ctx.shares === undefined ? EVERY_USER : subscriberOf(ctx));

/**
 * The letters the caller holds on a book: their Role's, unless they have none here, and their
 * share's, within a restricted app password's ceiling (`ceilingOf`, ADR 0065).
 */
const bookLetters = (
  ctx: Pick<MethodContext, "allow" | "role" | "shares" | "sharesOnly">,
  bookId: string
): Letters => {
  const held = heldOn(
    ctx.sharesOnly === true ? null : ctx.role,
    ctx.shares ?? null,
    "AddressBook",
    bookId
  );
  return ctx.allow === undefined
    ? held
    : intersect(held, ceilingOf("AddressBook", ctx.allow));
};

/**
 * The caller's AddressBookRights on a book. `mayShare` holds only while the Operator lets Users
 * share (`sharing.objects`); the default book cannot be destroyed (K3).
 */
export const bookRights = (
  ctx: Pick<
    MethodContext,
    "allow" | "role" | "shares" | "sharesOnly" | "sharing"
  >,
  bookId: string,
  isDefault: boolean
): AddressBookRights => {
  const rights = addressBookRights(bookLetters(ctx, bookId), isDefault);
  return ctx.sharing?.enabled === true
    ? rights
    : { ...rights, mayShare: false };
};

/** Address books as `shareWith` shares them: RFC 9610 §2's four AddressBookRights. */
export const ADDRESS_BOOKS: SharedType = {
  isDefault: (ctx, id) => ctx.store.getAddressBook(id)?.isDefault === true,
  letters: addressBookLetters,
  mayShareNew: (ctx) => bookRights(ctx, "", false).mayShare,
  render: addressBookRights,
  rights: ADDRESS_BOOK_RIGHTS,
  shares: (ctx) => ctx.store.addressBookShares(),
  write: (ctx, id, requests, context) =>
    ctx.store.setAddressBookShares(id, requests, context),
};

/**
 * AddressBook/changes and ContactCard/changes: a sharee's are kept to what they may read
 * (`shareeChangesSince`), every other caller's are the type's Changes as `view` takes them:
 * `contactsView`, or for AddressBook each User's own, since a User's `isSubscribed` is theirs (K2).
 */
export const contactsChanges = (
  type: ChangeType & ("AddressBook" | "ContactCard"),
  view: (ctx: MethodContext) => StateView = contactsView
) =>
  changesHandler(type, {}, (ctx) => {
    const { shares } = ctx;
    return shares === undefined || ctx.sharesOnly !== true
      ? { view: view(ctx) }
      : {
          pageOf: (since, size) =>
            ctx.store.shareeChangesSince(type, since, size, shares),
          view: view(ctx),
        };
  });
