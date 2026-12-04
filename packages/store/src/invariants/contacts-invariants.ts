// The guard invariants of the contacts tables (ADR 0025), beside the mail store's nine.
// `contactInvariants` checks what the current state alone can show; `ContactsTracker` the rules
// that compare consecutive states.
import { violations as each } from "@cubby/sql";
import type { Db, SqlValue } from "@cubby/sql";

import {
  MAX_ADDRESS_BOOKS,
  MAX_BOOKS_PER_CARD,
} from "../contacts/address-books";
import { MAX_CARDS, MAX_CARDS_BYTES } from "../contacts/cards";
import {
  checkCard,
  deriveCardColumns,
  joinCardMedia,
  MAX_CARD_BYTES,
  sameCardMedia,
} from "../contacts/jscontact";
import type { CardMedia } from "../contacts/jscontact";
import { CONTACTS_SCHEMA_VERSION } from "../core/migrations";
import {
  atVersion,
  CollectionTracker,
  removalsOf,
  totalsOf,
} from "./collection-invariants";
import type { CollectionSpec } from "./collection-invariants";

/** Address books and their cards, for the rules collections share. */
const CONTACTS: CollectionSpec = {
  collection: "address book",
  collectionTable: "address_books",
  floorKey: "card_removal_floor",
  label: "contacts",
  member: "card",
  memberTable: "cards",
  membershipsSql: "SELECT bookId AS c, cardId AS m FROM card_books",
  removalColumns: ["bookId", "cardId"],
  removalsTable: "card_removals",
  totals: {
    bytesKey: "card_bytes",
    countKey: "card_count",
    maxBytes: MAX_CARDS_BYTES,
    maxCount: MAX_CARDS,
    maxOne: MAX_CARD_BYTES,
  },
};

// An initialized Account has exactly one default book (the unique index allows at most one), and
// at most MAX_ADDRESS_BOOKS.
const books = (db: Db): string[] => [
  ...each<{ n: number }>(
    db,
    `SELECT count(*) AS n FROM address_books WHERE isDefault = 1
     HAVING n <> 1 AND EXISTS (SELECT 1 FROM mailboxes)`,
    (r) => `contacts: ${r.n} default address books`
  ),
  ...each<{ n: number }>(
    db,
    "SELECT count(*) AS n FROM address_books HAVING n > ?",
    (r) => `contacts: ${r.n} address books, over the limit`,
    MAX_ADDRESS_BOOKS
  ),
];

// Every card is in 1 to MAX_BOOKS_PER_CARD existing books; no book row or address names a card
// or book that is gone.
const memberships = (db: Db): string[] => [
  ...each<{ id: number; n: number }>(
    db,
    `SELECT c.id, (SELECT count(*) FROM card_books b WHERE b.cardId = c.id) AS n FROM cards c
     WHERE n < 1 OR n > ?`,
    (r) => `contacts: card ${r.id} is in ${r.n} books`,
    MAX_BOOKS_PER_CARD
  ),
  ...each<{ bookId: number; cardId: number }>(
    db,
    `SELECT bookId, cardId FROM card_books b
     WHERE NOT EXISTS (SELECT 1 FROM cards c WHERE c.id = b.cardId)
        OR NOT EXISTS (SELECT 1 FROM address_books a WHERE a.id = b.bookId)`,
    (r) => `contacts: card_books ${r.bookId}/${r.cardId} is dangling`
  ),
  ...each<{ address: string; cardId: number }>(
    db,
    `SELECT address, cardId FROM card_emails e
     WHERE NOT EXISTS (SELECT 1 FROM cards c WHERE c.id = e.cardId)`,
    (r) => `contacts: card_emails ${r.address} names missing card ${r.cardId}`
  ),
  ...each<{ key: string; cardId: number }>(
    db,
    `SELECT key, cardId FROM card_media m
     WHERE NOT EXISTS (SELECT 1 FROM cards c WHERE c.id = m.cardId)`,
    (r) => `contacts: card_media ${r.key} names missing card ${r.cardId}`
  ),
];

/** The rows of a table of per-card rows, by card. */
const byCard = <T extends { cardId: number }>(
  rows: readonly T[]
): Map<number, T[]> => {
  const out = new Map<number, T[]>();
  for (const row of rows) {
    const list = out.get(row.cardId) ?? [];
    list.push(row);
    out.set(row.cardId, list);
  }
  return out;
};

type CardColumnRow = Record<string, SqlValue> & {
  id: number;
  cardJson: string;
  created: number;
  updated: number;
};

const DERIVED = [
  "cardJson",
  "uid",
  "kind",
  "created",
  "updated",
  "givenKey",
  "surnameKey",
  "surname2Key",
  "searchText",
  "size",
  "mediaBytes",
] as const;

/** Whether a card, its JSON and photos put together, is valid and its rows are what it derives. */
const soundCard = (
  row: CardColumnRow,
  media: readonly CardMedia[],
  emails: readonly string[]
): boolean => {
  const card = joinCardMedia(row.cardJson, media);
  const columns = deriveCardColumns(card, row);
  return (
    checkCard(card).isOk() &&
    DERIVED.every((column) => columns[column] === row[column]) &&
    emails.join(" ") === columns.emails.toSorted().join(" ") &&
    sameCardMedia(media, columns.media)
  );
};

// Each card, its JSON and photos put together, is a valid Card, and its columns, addresses and
// photos are what it derives.
const derived = (db: Db): string[] => {
  const photos = byCard(
    db.exec<CardMedia & { cardId: number }>(
      "SELECT cardId, key, mediaType, uri FROM card_media"
    )
  );
  const addresses = byCard(
    db.exec<{ address: string; cardId: number }>(
      "SELECT address, cardId FROM card_emails ORDER BY cardId, address"
    )
  );
  return db
    .exec<CardColumnRow>(
      `SELECT id, uid, kind, created, updated, givenKey, surnameKey, surname2Key, searchText,
         cardJson, size, mediaBytes FROM cards`
    )
    .filter(
      (row) =>
        !soundCard(
          row,
          photos.get(row.id) ?? [],
          (addresses.get(row.id) ?? []).map((r) => r.address)
        )
    )
    .map(
      (row) =>
        `contacts: card ${row.id} is invalid or its derived columns are stale`
    );
};

/**
 * One message per violated contacts rule; empty before v17. `derived: false` leaves out the check
 * that parses every card, as the mail store's sort keys check is left out of a restore's gate.
 */
export const contactInvariants = (
  db: Db,
  { derived: checkDerived = true }: { derived?: boolean } = {}
): string[] =>
  atVersion(db, CONTACTS_SCHEMA_VERSION)
    ? [
        ...books(db),
        ...memberships(db),
        ...totalsOf(db, CONTACTS),
        ...removalsOf(db, CONTACTS),
        ...(checkDerived ? derived(db) : []),
      ]
    : [];

/** Follows the contacts tables from one committed transaction to the next. */
export class ContactsTracker extends CollectionTracker {
  constructor(db: Db) {
    super(db, CONTACTS, CONTACTS_SCHEMA_VERSION);
  }
}
