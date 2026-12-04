// Contact cards as CardDAV resources (ADR 0061): a book's members with their names and changes, a
// member found by its name, and a book's changes since a sync position. A card's name is the
// `href` a client chose, one name in every book; a card without one is named by its id, which the
// protocol layer spells.
import { Result } from "@cubby/result";
import type { CannotCalculateChanges } from "@cubby/result";
import type { Db } from "@cubby/sql";

import { changePage, namesOf, syncCounter } from "../core/dav-resources";

/** A card in a book: its id, the name a client chose (null for none), and its last change. */
export interface CardResource {
  id: number;
  href: string | null;
  change: number;
}

/** A member of a book as a lookup finds it: with its uid and its JSON's octets, for paging. */
export interface FoundCard extends CardResource {
  uid: string;
  size: number;
}

/** A card's name in a lookup: the `href` a client chose, or the id of a card that has none. */
export type CardRef = { href: string } | { id: number };

const FOUND = "c.id, c.href, c.updatedChange AS change, c.uid, c.size";
const IN_BOOK =
  "EXISTS (SELECT 1 FROM card_books b WHERE b.bookId = ? AND b.cardId = c.id)";

/**
 * The members of `bookId` that `refs` name, each found by its `href` or, for a card that has none,
 * by its id. Two statements, one per kind of name.
 */
export const bookCards = (
  db: Db,
  bookId: number,
  refs: readonly CardRef[]
): FoundCard[] => {
  const { hrefs, ids } = namesOf(refs);
  return [
    ...(hrefs.length === 0
      ? []
      : db.exec<FoundCard>(
          `SELECT ${FOUND} FROM json_each(?) j JOIN cards c ON c.href = j.value WHERE ${IN_BOOK}`,
          JSON.stringify(hrefs),
          bookId
        )),
    ...(ids.length === 0
      ? []
      : db.exec<FoundCard>(
          `SELECT ${FOUND} FROM json_each(?) j JOIN cards c ON c.id = j.value
           WHERE c.href IS NULL AND ${IN_BOOK}`,
          JSON.stringify(ids),
          bookId
        )),
  ];
};

/**
 * A card by id with the book CardDAV names it in: the default book when it is there, else its
 * lowest. Null when the card is gone.
 */
export const cardHome = (
  db: Db,
  cardId: number
): (CardResource & { bookId: number }) | null =>
  db.exec<CardResource & { bookId: number }>(
    `SELECT c.id, c.href, c.updatedChange AS change,
       (SELECT b.bookId FROM card_books b JOIN address_books a ON a.id = b.bookId
        WHERE b.cardId = c.id ORDER BY a.isDefault DESC, b.bookId LIMIT 1) AS bookId
     FROM cards c WHERE c.id = ?`,
    cardId
  )[0] ?? null;

/** The members of `bookId` after the card id `after`, in id order, at most `limit`. */
export const bookMembers = (
  db: Db,
  bookId: number,
  after: number,
  limit: number
): CardResource[] =>
  db.exec<CardResource>(
    `SELECT c.id, c.href, c.updatedChange AS change FROM card_books b JOIN cards c ON c.id = b.cardId
     WHERE b.bookId = ? AND b.cardId > ? ORDER BY b.cardId LIMIT ?`,
    bookId,
    after,
    limit
  );

/**
 * A position in a book's changes: every change up to `changeId` is seen, and of `changeId` itself
 * those of cards up to `cardId`, or all of them when `cardId` is null. A change may touch more cards
 * than a page holds (an address book destroyed bumps every card it shared with others), so a page
 * can end inside one.
 */
export interface BookPosition {
  changeId: number;
  cardId: number | null;
}

/** A page of a book's changes: its members changed and the cards that left it, in change order. */
export interface BookChanges {
  changed: CardResource[];
  /** A card that left the book, with the name it had then; null for none. */
  removed: CardResource[];
  /** Where the page ends: the change counter when nothing is left. */
  next: BookPosition;
  more: boolean;
}

const byPosition = (a: CardResource, b: CardResource): number =>
  a.change - b.change || a.id - b.id;

/**
 * The changes of `bookId` after `since`, at most `limit`: the members whose `updatedChange` passed
 * it, read through `cards_updated_change` from the Account's changed cards and kept to the book's,
 * and its removal records of cards not back in it, both in (change, card) order. A position past
 * the change counter, or below the removal records' floor (`card_removal_floor`), cannot say what
 * left the book: CannotCalculateChanges, which CardDAV answers as an invalid sync token.
 */
export const bookChangesSince = (
  db: Db,
  bookId: number,
  since: BookPosition,
  limit: number
): Result<BookChanges, CannotCalculateChanges> => {
  const counter = syncCounter(
    db,
    since.changeId,
    since.cardId !== null,
    "card_removal_floor"
  );
  if (counter.isErr()) {
    return Result.err(counter.error);
  }
  const after = since.cardId ?? Number.MAX_SAFE_INTEGER;
  const changed = db.exec<CardResource>(
    `SELECT c.id, c.href, c.updatedChange AS change FROM cards c
     WHERE c.updatedChange >= ? AND (c.updatedChange > ? OR c.id > ?) AND ${IN_BOOK}
     ORDER BY c.updatedChange, c.id LIMIT ?`,
    since.changeId,
    since.changeId,
    after,
    bookId,
    limit + 1
  );
  const removed = db.exec<CardResource>(
    `SELECT r.cardId AS id, r.href, r.changeId AS change FROM card_removals r
     WHERE r.bookId = ? AND r.changeId >= ? AND (r.changeId > ? OR r.cardId > ?)
       AND NOT EXISTS (SELECT 1 FROM card_books b WHERE b.bookId = r.bookId AND b.cardId = r.cardId)
     ORDER BY r.changeId, r.cardId LIMIT ?`,
    bookId,
    since.changeId,
    since.changeId,
    after,
    limit + 1
  );
  const page = changePage(changed, removed, limit, byPosition, (row) => row.id);
  return Result.ok({
    changed: page.changed,
    more: page.more,
    next:
      page.more && page.last
        ? { cardId: page.last.id, changeId: page.last.change }
        : { cardId: null, changeId: counter.value },
    removed: page.removed,
  });
};
