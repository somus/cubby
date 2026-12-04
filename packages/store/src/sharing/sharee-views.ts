// What a sharee (a caller reaching this Account by Object shares alone, ADR 0031) may see and do:
// the books and cards they may read, their own `isSubscribed`, and the rules for card writes. Data
// they have no right to read is treated as nonexistent (RFC 8621 §9.5, RFC 9610 §2), so no id,
// count or content of it leaves these functions.
import type { Db } from "@cubby/sql";

import type { AddressBookView } from "../contacts/address-books";
import type { ChangePage, ChangePosition } from "../core/changes";
import type { ShareAccess } from "./object-shares";
import { shareKey } from "./object-shares";
import { addressBookRights } from "./rights";
import type { Letters } from "./rights";

/** The Address books a sharee may read, by id, with their letters. */
export const readableBooks = (access: ShareAccess): Map<number, Letters> => {
  const out = new Map<number, Letters>();
  for (const [key, letters] of access.shares) {
    const [kind, id] = key.split(":");
    if (kind === "AddressBook" && addressBookRights(letters, false).mayRead) {
      out.set(Number(id), letters);
    }
  }
  return out;
};

/** Whether a sharee's letters on a book let them change its cards (RFC 9610 §2 `mayWrite`). */
const writes = (letters: Letters | undefined): boolean =>
  letters !== undefined && addressBookRights(letters, false).mayWrite;

/**
 * Why a sharee may not make a card change, or null when they may (docs/jmap-conformance.md item K1): a
 * change to the card's content needs `mayWrite` on every book the card is in, invisible ones too;
 * adding it to a book or taking it out needs `mayWrite` on that book. The description names no book.
 */
export const cardChangeRefusal = (
  access: ShareAccess,
  change: {
    before: readonly string[];
    after: readonly string[];
    content: boolean;
  }
): string | null => {
  const letters = (book: string) =>
    access.shares.get(shareKey("AddressBook", book));
  if (change.content && !change.before.every((book) => writes(letters(book)))) {
    return "changing this contact needs mayWrite on every address book it is in";
  }
  const moved = [
    ...change.after.filter((book) => !change.before.includes(book)),
    ...change.before.filter((book) => !change.after.includes(book)),
  ];
  return moved.every((book) => writes(letters(book)))
    ? null
    : "adding a contact to an address book or removing it needs mayWrite there";
};

/** The books of `ids` a sharee may read, with their own `isSubscribed` (missing reads false). */
export const shareeBooks = (
  db: Db,
  books: readonly AddressBookView[],
  readable: ReadonlyMap<number, Letters>,
  userId: string
): AddressBookView[] => {
  const visible = books.filter((book) => readable.has(Number(book.id)));
  if (visible.length === 0) {
    return [];
  }
  const subscribed = new Set(
    db
      .exec<{ bookId: number }>(
        `SELECT bookId FROM address_book_subscriptions
         WHERE userId = ? AND isSubscribed = 1 AND bookId IN (SELECT value FROM json_each(?))`,
        userId,
        JSON.stringify(visible.map((book) => Number(book.id)))
      )
      .map((row) => String(row.bookId))
  );
  return visible.map((book) => ({
    ...book,
    isSubscribed: subscribed.has(book.id),
  }));
};

/** A page of AddressBook changes, kept to the books a sharee may read. */
export const shareeBookChanges = (
  page: ChangePage,
  readable: ReadonlyMap<number, Letters>
): ChangePage => {
  const keep = (ids: readonly string[]) =>
    ids.filter((id) => readable.has(Number(id)));
  return {
    ...page,
    created: keep(page.created),
    destroyed: keep(page.destroyed),
    updated: keep(page.updated),
  };
};

/**
 * A page of ContactCard changes as a sharee sees it: a card in a readable book now is created or
 * updated (one moved in is `updated`, docs/jmap-conformance.md item SH8); one in none is destroyed only when a
 * removal record says it left a readable book since `since` (still in another readable
 * one, it is `updated`), and otherwise it never existed for them.
 */
export const shareeCardChanges = (
  db: Db,
  page: ChangePage,
  since: ChangePosition,
  readable: ReadonlyMap<number, Letters>
): ChangePage => {
  const ids = [...page.created, ...page.updated, ...page.destroyed];
  if (ids.length === 0) {
    return page;
  }
  const books = JSON.stringify([...readable.keys()]);
  const list = JSON.stringify(ids.map(Number));
  const visible = new Set(
    db
      .exec<{ cardId: number }>(
        `SELECT DISTINCT cardId FROM card_books
         WHERE cardId IN (SELECT value FROM json_each(?)) AND bookId IN (SELECT value FROM json_each(?))`,
        list,
        books
      )
      .map((row) => String(row.cardId))
  );
  const left = new Set(
    db
      .exec<{ cardId: number }>(
        `SELECT DISTINCT cardId FROM card_removals
         WHERE cardId IN (SELECT value FROM json_each(?)) AND bookId IN (SELECT value FROM json_each(?))
           AND changeId > ?`,
        list,
        books,
        since.changeId
      )
      .map((row) => String(row.cardId))
  );
  const created = new Set(page.created);
  return {
    ...page,
    created: ids.filter((id) => created.has(id) && visible.has(id)),
    destroyed: ids.filter((id) => !visible.has(id) && left.has(id)),
    updated: ids.filter((id) => !created.has(id) && visible.has(id)),
  };
};

/**
 * The cards of `ids` in a readable book, in id order; with `ids` null, every such card. One
 * statement over the books' memberships.
 */
export const visibleCards = (
  db: Db,
  readable: ReadonlyMap<number, Letters>,
  ids: readonly string[] | null
): string[] =>
  db
    .exec<{ cardId: number }>(
      `SELECT DISTINCT cardId FROM card_books
       WHERE bookId IN (SELECT value FROM json_each(?))${
         ids === null ? "" : " AND cardId IN (SELECT value FROM json_each(?))"
       }
       ORDER BY cardId`,
      JSON.stringify([...readable.keys()]),
      ...(ids === null
        ? []
        : [JSON.stringify(ids.map(Number).filter(Number.isSafeInteger))])
    )
    .map((row) => String(row.cardId));
