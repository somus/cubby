// AddressBook/get, /changes and /set (RFC 9610 §2) over the store's address books (ADR 0025), with
// `shareWith` and `myRights` as views of the store's Object shares (RFC 9670, ADR 0031).
import { Forbidden, NotFound, Result } from "@cubby/result";
import type {
  AddressBookInput,
  AddressBookPatch,
  AddressBookView,
  Letters,
} from "@cubby/store";
import { z } from "zod";

import {
  newShares,
  sharedGet,
  shareWithOf,
  shareWithSpec,
  rightsPerObject,
} from "../core/share-with";
import type { MethodContext } from "../core/types";
import { collectionSet } from "../mail/collection";
import { subscriberOf, UnsignedInt } from "../mail/common";
import { ADDRESS_BOOKS, bookRights, contactsChanges } from "./sharing";

export const CONTACTS = "urn:ietf:params:jmap:contacts";

const PROPERTIES = new Set([
  "id",
  "name",
  "description",
  "sortOrder",
  "isDefault",
  "isSubscribed",
  "shareWith",
  "myRights",
]);

/**
 * The books the caller sees, each with their own `isSubscribed` (K2): every book for the owner and a
 * Grant holder, subscribed by default on a Shared Account; only the books shared with a sharee.
 */
const visibleBooks = (ctx: MethodContext): AddressBookView[] =>
  ctx.shares !== undefined && ctx.sharesOnly === true
    ? ctx.store.shareeAddressBooks(ctx.shares)
    : ctx.store.listAddressBooks(subscriberOf(ctx), ctx.sharedAccount === true);

const render = (
  book: AddressBookView,
  ctx: MethodContext,
  shares: ReadonlyMap<string, Map<string, Letters>> | null
): Record<string, unknown> => ({
  ...book,
  myRights: bookRights(ctx, book.id, book.isDefault),
  shareWith: shareWithOf(ADDRESS_BOOKS, shares?.get(book.id), book.isDefault),
});

const addressBookGet = sharedGet({
  known: PROPERTIES,
  list: visibleBooks,
  render,
  shared: ADDRESS_BOOKS,
  type: "AddressBook",
  view: subscriberOf,
});

const Mutable = {
  description: z.string().nullable().optional(),
  isSubscribed: z.boolean().optional(),
};
const CreateObject = z.strictObject({
  name: z.string(),
  sortOrder: UnsignedInt.optional(),
  ...Mutable,
});
// In a PatchObject a null sets a property to its default (RFC 8620 §5.3): 0 for sortOrder.
const PatchObject = z.strictObject({
  name: z.string().optional(),
  sortOrder: UnsignedInt.nullable()
    .transform((value) => value ?? 0)
    .optional(),
  ...Mutable,
});

/** A sharee's book, or any book for everyone else; null for one they cannot see. */
const bookFor = (ctx: MethodContext, id: string): AddressBookView | null =>
  visibleBooks(ctx).find((book) => book.id === id) ?? null;

/** AddressBook/set (RFC 9610 §2.3): `onDestroyRemoveContents`, `onSuccessSetIsDefault`, `shareWith`. */
const addressBookSet = collectionSet<AddressBookView>({
  clientSet: ["description", "sortOrder", "isSubscribed"],
  create: (ctx, input, shares) =>
    rightsPerObject(ctx)
      ? Result.err(
          new Forbidden({
            description:
              "creating an address book needs the member or admin Role",
          })
        )
      : ctx.store.createAddressBook(
          input as unknown as AddressBookInput,
          newShares(ADDRESS_BOOKS, ctx, shares),
          subscriberOf(ctx)
        ),
  createSchema: CreateObject,
  destroy: (ctx, id, removeContents) => {
    if (!rightsPerObject(ctx)) {
      return ctx.store.destroyAddressBook(
        id,
        removeContents,
        ctx.sharing?.actor
      );
    }
    // A caller with per-book rights destroys only a book they see, holding mayDelete.
    const book = bookFor(ctx, id);
    if (!book) {
      return Result.err(
        new NotFound({ description: `AddressBook ${id} not found` })
      );
    }
    const rights = bookRights(ctx, id, book.isDefault);
    return rights.mayDelete && (rights.mayWrite || !removeContents)
      ? ctx.store.destroyAddressBook(id, removeContents, ctx.sharing?.actor)
      : Result.err(
          new Forbidden({
            description: removeContents
              ? "destroying this address book and its contacts needs mayDelete and mayWrite"
              : "destroying this address book needs mayDelete",
          })
        );
  },
  get: (ctx, id) => bookFor(ctx, id),
  // Each User keeps their own isSubscribed, a reader and a sharee too (docs/jmap-conformance.md K2).
  ownProperties: ["isSubscribed"],
  patchSchema: PatchObject,
  removeArgument: "onDestroyRemoveContents",
  // Only the server-set properties are compared against it, so the shares are not read.
  render: (book, ctx) => render(book, ctx, null),
  rights: (isDefault, ctx) => bookRights(ctx, "", isDefault),
  rightsPerObject,
  serverSet: ["id", "isDefault", "myRights"],
  setDefault: (ctx, id) =>
    rightsPerObject(ctx)
      ? Result.err(
          new Forbidden({
            description:
              "changing the default address book needs the member or admin Role",
          })
        )
      : ctx.store.setDefaultAddressBook(id),
  shareWith: shareWithSpec(ADDRESS_BOOKS),
  type: "AddressBook",
  update: (ctx, id, patch) => {
    const { isSubscribed, ...rest } = patch as AddressBookPatch;
    if (ctx.sharesOnly === true && ctx.shares !== undefined) {
      return isSubscribed === undefined
        ? Result.ok()
        : ctx.store.subscribeAddressBook(
            id,
            { principalId: ctx.shares.principalId, userId: ctx.shares.userId },
            isSubscribed
          );
    }
    return ctx.store.updateAddressBook(
      id,
      { ...rest, ...(isSubscribed === undefined ? {} : { isSubscribed }) },
      subscriberOf(ctx),
      ctx.sharedAccount === true
    );
  },
  view: subscriberOf,
});

export const addressBookMethods = {
  changes: contactsChanges("AddressBook", subscriberOf),
  get: addressBookGet,
  set: addressBookSet,
};
