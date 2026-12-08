// Contact card rows (RFC 9610 §3, ADR 0025): a Card's JSON and derived columns, its books, its
// email addresses and the removal record each book it leaves gets. The Account store runs these in
// its transactions; every rule a protocol must keep (uid unique and fixed, the limits, the books)
// is checked here.
import type { OverQuota } from "@cubby/result";
import {
  AddressBookHasContents,
  AlreadyExists,
  Forbidden,
  InvalidProperties,
  NotFound,
  Panic,
  Result,
  TooLarge,
} from "@cubby/result";
import { chunk, IN_CHUNK, placeholders } from "@cubby/sql";
import type { Db } from "@cubby/sql";

import { idList, parseId } from "../core/object-ids";
import { account, createEach } from "../core/tally";
import type { TallyKind } from "../core/tally";
import { readMeta } from "../core/tx";
import type { QuotaCheck, Tx } from "../core/tx";
import { addressBookRow, MAX_BOOKS_PER_CARD } from "./address-books";
import {
  checkCard,
  deriveCardColumns,
  joinCardMedia,
  MAX_CARD_BYTES,
  mergeMedia,
  typedMedia,
  utcDateTimeOf,
} from "./jscontact";
import type { Card, CardColumns, CardMedia } from "./jscontact";
import { decodeDataUri, parseCardBlobId } from "./media";

/** The most Contact cards one Account holds, and their JSON's octets in all (ADR 0025 D6). */
export const MAX_CARDS = 25_000;
export const MAX_CARDS_BYTES = 128 * 1024 * 1024;

/** A Contact card as the store returns it. */
export interface CardRecord {
  id: string;
  card: Card;
  addressBookIds: string[];
}

/** A Card to write, without a protocol's own properties, and the books it is in. */
export interface CardInput {
  card: unknown;
  addressBookIds: readonly string[];
  /**
   * The resource name a CardDAV client chose (ADR 0061), one name in every book and unique in the
   * Account. Left out, a create keeps none and a replace keeps the card's.
   */
  href?: string;
}

/** The properties the store set or defaulted, for the protocol to report (RFC 8620 §5.3). */
export type CardSet = Record<string, unknown>;

export type CardWriteError =
  | InvalidProperties
  | AlreadyExists
  | OverQuota
  | TooLarge;

interface CardRow {
  id: number;
  uid: string;
  href: string | null;
  created: number;
  givenKey: string | null;
  surnameKey: string | null;
  surname2Key: string | null;
  size: number;
  mediaBytes: number;
}

/** A card's books as a JSON array in id order, beside the card `c`. */
const BOOKS_OF = `(SELECT json_group_array(bookId) FROM
  (SELECT bookId FROM card_books WHERE cardId = c.id ORDER BY bookId))`;

/** A `card_media` row as read: its key, its type, and its `uri`, null when left unread. */
type MediaRow = [key: string, mediaType: string, uri: string | null];

/** A card's row with its books and its `card_media` rows. */
interface StoredCard {
  id: number;
  cardJson: string;
  books: string;
  /** Its `MediaRow`s as a JSON array; null for a card without photos. */
  media: string | null;
  updatedChange: number;
}

/**
 * The cards of `list` (`idList`) that exist, with their books and photos, in one statement. A photo's `uri` is
 * read only on a card at or below the id `lastInline`.
 */
const storedCards = (db: Db, list: string, lastInline: number): StoredCard[] =>
  db.exec<StoredCard>(
    `SELECT c.id, c.cardJson, ${BOOKS_OF} AS books, c.updatedChange,
       CASE WHEN c.mediaBytes > 0 THEN (SELECT json_group_array(json_array(m.key, m.mediaType,
         CASE WHEN c.id <= ? THEN m.uri END)) FROM card_media m WHERE m.cardId = c.id) END AS media
     FROM json_each(?) j JOIN cards c ON c.id = j.value`,
    lastInline,
    list
  );

const mediaOf = (row: StoredCard): MediaRow[] =>
  row.media === null ? [] : (JSON.parse(row.media) as MediaRow[]);

const recordOf = (row: StoredCard, card: Card): CardRecord => ({
  addressBookIds: (JSON.parse(row.books) as number[]).map(String),
  card,
  id: String(row.id),
});

/** The cards of `ids` that exist, with their books and photos, by id, in one statement. */
export const readCards = (
  db: Db,
  ids: readonly string[]
): Map<string, CardRecord> =>
  new Map(
    storedCards(db, idList(ids), Number.MAX_SAFE_INTEGER).map((row) => [
      String(row.id),
      recordOf(
        row,
        joinCardMedia(
          row.cardJson,
          mediaOf(row).flatMap(([key, , uri]) =>
            uri === null ? [] : [{ key, uri }]
          )
        )
      ),
    ])
  );

/**
 * The cards of `ids` as `readCards` gives them, or TooLarge, before any card's JSON is read, when
 * their JSON passes `budget` octets.
 */
export const readCardsWithin = (
  db: Db,
  ids: readonly string[],
  budget: number
): Result<Map<string, CardRecord>, TooLarge> => {
  const [total] = db.exec<{ n: number }>(
    `SELECT coalesce(sum(c.size), 0) AS n FROM json_each(?) j JOIN cards c ON c.id = j.value`,
    idList(ids)
  );
  return (total?.n ?? 0) > budget
    ? Result.err(
        new TooLarge({ description: `the cards pass ${budget} octets` })
      )
    : Result.ok(readCards(db, ids));
};

/**
 * The octets the cards of `list` render to and the last card, in id order, whose `data:` Media are
 * inline: those before it and its own stay within `inline`.
 */
const sizedPlan = (
  db: Db,
  list: string,
  inline: number
): { bytes: number; lastInline: number } => {
  // Sorted here, not by SQL: an ORDER BY would add a read per row (measured in workerd, 2026-10-22).
  const sizes = db
    .exec<{ id: number; size: number; mediaBytes: number }>(
      "SELECT c.id, c.size, c.mediaBytes FROM json_each(?) j JOIN cards c ON c.id = j.value",
      list
    )
    .toSorted((a, b) => a.id - b.id);
  let media = 0;
  let bytes = 0;
  let lastInline = 0;
  for (const card of sizes) {
    media += card.mediaBytes;
    if (media <= inline) {
      lastInline = card.id;
      bytes += card.size;
    } else {
      bytes += card.size - card.mediaBytes;
    }
  }
  return { bytes, lastInline };
};

/**
 * The cards of `ids` as ContactCard/get answers them (RFC 9610 §3): every `data:` Media named by a
 * blobId, and inline only while their URIs' octets, in id order, stay within `inline`; past it a
 * card's `data:` Media carry their blobId alone. TooLarge, before any card's JSON is read, when the
 * cards so rendered pass `budget` octets. Two statements: the sizes (or, when the whole Account
 * fits, its total), then the cards with their photos, whose octets are read only for the cards
 * that inline them, so no card's JSON is parsed in SQL.
 */
export const renderCards = (
  db: Db,
  ids: readonly string[],
  { budget, inline }: { budget: number; inline: number }
): Result<Map<string, CardRecord>, TooLarge> => {
  const list = idList(ids);
  // When every card of the Account fits both bounds, so do these, all inline: one meta row read.
  const plan =
    readMeta(db, "card_bytes") <= Math.min(budget, inline)
      ? { bytes: 0, lastInline: Number.MAX_SAFE_INTEGER }
      : sizedPlan(db, list, inline);
  if (plan.bytes > budget) {
    return Result.err(
      new TooLarge({ description: "the cards pass the Response budget" })
    );
  }
  return Result.ok(
    new Map(
      storedCards(db, list, plan.lastInline).map((row) => {
        const named = new Map(
          mediaOf(row).map(([key, mediaType, uri]) => [
            key,
            {
              blobId: `k${row.id}-${row.updatedChange}-${key}`,
              mediaType,
              ...(uri === null ? {} : { uri }),
            },
          ])
        );
        const card = JSON.parse(row.cardJson) as Card;
        return [
          String(row.id),
          recordOf(row, named.size === 0 ? card : mergeMedia(card, named)),
        ];
      })
    )
  );
};

/**
 * The photo a `k` blobId names (`parseCardBlobId`): the octets of the card's `data:` Media at that
 * key, while the card is at the change the blobId has; null for anything else.
 */
export const cardMedia = (db: Db, blobId: string): Uint8Array | null => {
  const named = parseCardBlobId(blobId);
  const [row] = named
    ? db.exec<{ uri: string }>(
        `SELECT m.uri FROM card_media m JOIN cards c ON c.id = m.cardId
         WHERE m.cardId = ? AND m.key = ? AND c.updatedChange = ?`,
        named.cardId,
        named.key,
        named.change
      )
    : [];
  return row ? (decodeDataUri(row.uri)?.bytes ?? null) : null;
};

const cardRow = (db: Db, cardId: string): Result<CardRow, NotFound> => {
  const id = parseId(cardId);
  const [row] =
    id === null
      ? []
      : db.exec<CardRow>(
          "SELECT id, uid, href, created, givenKey, surnameKey, surname2Key, size, mediaBytes FROM cards WHERE id = ?",
          id
        );
  return row
    ? Result.ok(row)
    : Result.err(
        new NotFound({ description: `ContactCard ${cardId} not found` })
      );
};

const booksOf = (db: Db, cardId: number): number[] =>
  db
    .exec<{ bookId: number }>(
      "SELECT bookId FROM card_books WHERE cardId = ? ORDER BY bookId",
      cardId
    )
    .map((row) => row.bookId);

const invalid = (property: string, description: string) =>
  Result.err(new InvalidProperties({ description, properties: [property] }));

/** The books a card is to be in: at least one, at most `MAX_BOOKS_PER_CARD`, each existing. */
const checkBooks = (
  db: Db,
  ids: readonly string[]
): Result<number[], InvalidProperties> => {
  const books = [...new Set(ids)].map(parseId);
  if (books.length === 0) {
    return invalid("addressBookIds", "a card must be in at least one book");
  }
  if (books.length > MAX_BOOKS_PER_CARD) {
    return invalid(
      "addressBookIds",
      `a card is in at most ${MAX_BOOKS_PER_CARD} books`
    );
  }
  const known = books.filter((id): id is number => id !== null);
  const [found] = db.exec<{ n: number }>(
    `SELECT count(*) AS n FROM address_books WHERE id IN (${placeholders(known.length || 1)})`,
    ...(known.length > 0 ? known : [0])
  );
  return known.length === books.length && found?.n === books.length
    ? Result.ok(known.toSorted((a, b) => a - b))
    : invalid("addressBookIds", "an address book does not exist");
};

/** The Account's card count and octets. */
const CARD_TALLY: TallyKind = {
  bytesKey: "card_bytes",
  countKey: "card_count",
  maxBytes: MAX_CARDS_BYTES,
  maxCount: MAX_CARDS,
  noun: "cards",
};

/**
 * Records a removal of the card from each of `books` at this change id (ADR 0025), with the name a
 * CardDAV client knew it by (ADR 0061).
 */
const recordRemovals = (
  db: Db,
  tx: Tx,
  card: Pick<CardRow, "id" | "href">,
  books: readonly number[]
): void => {
  for (const bookId of books) {
    db.run(
      "INSERT INTO card_removals (bookId, cardId, changeId, href) VALUES (?, ?, ?, ?)",
      bookId,
      card.id,
      tx.changeId(),
      card.href
    );
  }
};

/** Moves the card's books from `before` to `after`, recording each book it left. */
const setBooks = (
  db: Db,
  tx: Tx,
  card: Pick<CardRow, "id" | "href">,
  before: readonly number[],
  after: readonly number[]
): void => {
  const cardId = card.id;
  const left = before.filter((id) => !after.includes(id));
  for (const bookId of left) {
    db.run(
      "DELETE FROM card_books WHERE bookId = ? AND cardId = ?",
      bookId,
      cardId
    );
  }
  recordRemovals(db, tx, card, left);
  for (const bookId of after.filter((id) => !before.includes(id))) {
    db.run(
      "INSERT INTO card_books (bookId, cardId) VALUES (?, ?)",
      bookId,
      cardId
    );
  }
};

const setEmails = (
  db: Db,
  cardId: number,
  before: readonly string[],
  after: readonly string[]
): void => {
  for (const address of before.filter((a) => !after.includes(a))) {
    db.run(
      "DELETE FROM card_emails WHERE address = ? AND cardId = ?",
      address,
      cardId
    );
  }
  for (const address of after.filter((a) => !before.includes(a))) {
    db.run(
      "INSERT INTO card_emails (address, cardId) VALUES (?, ?)",
      address,
      cardId
    );
  }
};

/**
 * Writes a card's `card_media` rows: each of `media` added, or changed when it differs, and, when
 * `replaced`, every other row of the card deleted.
 */
const setMedia = (
  db: Db,
  cardId: number,
  media: readonly CardMedia[],
  replaced: boolean
): void => {
  if (replaced) {
    db.run(
      "DELETE FROM card_media WHERE cardId = ? AND key NOT IN (SELECT value FROM json_each(?))",
      cardId,
      JSON.stringify(media.map((entry) => entry.key))
    );
  }
  for (const entry of media) {
    db.run(
      `INSERT INTO card_media (cardId, key, mediaType, uri) VALUES (?, ?, ?, ?)
       ON CONFLICT (cardId, key) DO UPDATE SET mediaType = excluded.mediaType, uri = excluded.uri
       WHERE mediaType <> excluded.mediaType OR uri <> excluded.uri`,
      cardId,
      entry.key,
      entry.mediaType,
      entry.uri
    );
  }
};

const derived = (columns: CardColumns) => [
  columns.uid,
  columns.kind,
  columns.created,
  columns.updated,
  columns.givenKey,
  columns.surnameKey,
  columns.surname2Key,
  columns.searchText,
  columns.cardJson,
  columns.size,
  columns.mediaBytes,
];

/**
 * The Card checked, its inline photos typed by their octets (`typedMedia`, reported in `set` when
 * that changed them), and its columns derived, within the per-card size limit.
 */
const prepare = (
  value: Card,
  fallback: { created: number; updated: number },
  set: CardSet
): Result<
  { card: Card; columns: CardColumns },
  InvalidProperties | TooLarge
> => {
  const checked = checkCard(value);
  if (checked.isErr()) {
    return Result.err(checked.error);
  }
  const media = typedMedia(checked.value);
  if (media) {
    set.media = media;
  }
  const card = media ? { ...checked.value, media } : checked.value;
  const columns = deriveCardColumns(card, fallback);
  if (columns.size > MAX_CARD_BYTES) {
    return Result.err(
      new TooLarge({
        description: `a card is at most ${MAX_CARD_BYTES} octets`,
      })
    );
  }
  return Result.ok({ card, columns });
};

/** The card of each of `uids` that has one, by uid: RFC 9610 §3 allows one card per uid. */
const cardsByUid = (db: Db, uids: readonly string[]): Map<string, number> => {
  const out = new Map<string, number>();
  for (const slice of chunk([...new Set(uids)], IN_CHUNK)) {
    for (const row of db.exec<{ id: number; uid: string }>(
      `SELECT id, uid FROM cards WHERE uid IN (${placeholders(slice.length)})`,
      ...slice
    )) {
      out.set(row.uid, row.id);
    }
  }
  return out;
};

/** A card to create, checked: its books, its columns, its name and what the store set. */
interface CardDraft {
  addressBookIds: readonly string[];
  columns: CardColumns;
  href: string | null;
  set: CardSet;
}

/**
 * A card to create, checked. A Card without `@type`, `version`, `uid` or `created` gets "Card",
 * "1.0", a `urn:uuid:` and now; `updated` is always now.
 */
const draftOf = (
  input: CardInput,
  tx: Tx
): Result<CardDraft, CardWriteError> => {
  if (
    typeof input.card !== "object" ||
    input.card === null ||
    Array.isArray(input.card)
  ) {
    return Result.err(
      new InvalidProperties({
        description: "a Card must be a JSON object",
        properties: [],
      })
    );
  }
  const given = input.card as Card;
  const now = utcDateTimeOf(tx.now);
  const set: CardSet = { updated: now };
  const defaults: Card = {
    "@type": "Card",
    created: now,
    uid: `urn:uuid:${crypto.randomUUID()}`,
    version: "1.0",
  };
  for (const [name, value] of Object.entries(defaults)) {
    if (given[name] === undefined) {
      set[name] = value;
    }
  }
  const prepared = prepare(
    { ...given, ...set },
    { created: tx.now, updated: tx.now },
    set
  );
  return prepared.isErr()
    ? Result.err(prepared.error)
    : Result.ok({
        addressBookIds: input.addressBookIds,
        columns: prepared.value.columns,
        href: input.href ?? null,
        set,
      });
};

/** The card named `href`, if any (`cards_href`). */
const cardByHref = (db: Db, href: string): number | undefined =>
  db.exec<{ id: number }>("SELECT id FROM cards WHERE href = ?", href)[0]?.id;

const hrefTaken = () => invalid("href", "another card has this resource name");

/** Writes a checked card's row, photos, addresses and books; returns its id. */
const insertCard = (
  db: Db,
  tx: Tx,
  { columns, href }: Pick<CardDraft, "columns" | "href">,
  books: readonly number[]
): number => {
  const changeId = tx.changeId();
  const [row] = db.exec<{ id: number }>(
    `INSERT INTO cards (uid, kind, created, updated, givenKey, surnameKey, surname2Key, searchText,
       cardJson, size, mediaBytes, href, createdChange, updatedChange)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING id`,
    ...derived(columns),
    href,
    changeId,
    changeId
  );
  if (!row) {
    throw new Panic({ message: "card insert returned no row" });
  }
  setMedia(db, row.id, columns.media, false);
  setEmails(db, row.id, [], columns.emails);
  setBooks(db, tx, { href, id: row.id }, [], books);
  tx.record("ContactCard", row.id, "created");
  return row.id;
};

export type CardCreated = Result<{ id: string; set: CardSet }, CardWriteError>;

/**
 * Creates cards in order (`draftOf`), each one's result as if it were created alone: a refused
 * card writes nothing, and a later card sees the uids of those before it. The uids, each set of
 * books and the Account's counts are read once, and the counts written once.
 */
export const createCardsIn = (
  db: Db,
  tx: Tx,
  inputs: readonly CardInput[],
  quota: QuotaCheck
): CardCreated[] => {
  const drafts = inputs.map((input) => draftOf(input, tx));
  const uids = cardsByUid(
    db,
    drafts.flatMap((draft) => (draft.isOk() ? [draft.value.columns.uid] : []))
  );
  const books = new Map<string, Result<number[], InvalidProperties>>();
  return createEach(db, CARD_TALLY, quota, drafts, {
    check: ({ addressBookIds, columns, href }) => {
      const key = JSON.stringify(addressBookIds);
      const checked = books.get(key) ?? checkBooks(db, addressBookIds);
      books.set(key, checked);
      const existing = uids.get(columns.uid);
      if (checked.isErr()) {
        return checked;
      }
      if (existing !== undefined) {
        return Result.err(
          new AlreadyExists({
            description: "a card with this uid exists",
            existingId: String(existing),
          })
        );
      }
      // Only a CardDAV create names its card; JMAP's read nothing more.
      return href !== null && cardByHref(db, href) !== undefined
        ? hrefTaken()
        : checked;
    },
    insert: (draft, inBooks) => {
      const { columns, set } = draft;
      const id = insertCard(db, tx, draft, inBooks);
      uids.set(columns.uid, id);
      return { id: String(id), set };
    },
    size: ({ columns }) => columns.size,
  });
};

/** Creates one card (`createCardsIn`); returns its id and what was set. */
export const createCardIn = (
  db: Db,
  tx: Tx,
  input: CardInput,
  quota: QuotaCheck
): CardCreated => {
  const [created] = createCardsIn(db, tx, [input], quota);
  if (!created) {
    throw new Panic({ message: "a card creation returned no result" });
  }
  return created;
};

/**
 * Replaces a card's Card and books, and its name when `href` is given. Its uid cannot change
 * (RFC 6352 §5.1's no-uid-conflict asks the same of CardDAV); `updated` is set to now and returned.
 */
export const replaceCardIn = (
  db: Db,
  tx: Tx,
  cardId: string,
  input: CardInput,
  quota: QuotaCheck
): Result<CardSet, NotFound | CardWriteError> => {
  const found = cardRow(db, cardId);
  if (found.isErr()) {
    return found;
  }
  const row = found.value;
  const set: CardSet = { updated: utcDateTimeOf(tx.now) };
  const prepared = prepare(
    { ...(input.card as Card), ...set },
    { created: row.created, updated: tx.now },
    set
  );
  if (prepared.isErr()) {
    return Result.err(prepared.error);
  }
  const { columns } = prepared.value;
  if (columns.uid !== row.uid) {
    return invalid("uid", "uid cannot be changed");
  }
  const books = checkBooks(db, input.addressBookIds);
  if (books.isErr()) {
    return Result.err(books.error);
  }
  const href = input.href ?? row.href;
  if (
    href !== row.href &&
    href !== null &&
    cardByHref(db, href) !== undefined
  ) {
    return hrefTaken();
  }
  const counted = account(db, CARD_TALLY, 0, columns.size - row.size, quota);
  if (counted.isErr()) {
    return Result.err(counted.error);
  }
  const emails = db
    .exec<{ address: string }>(
      "SELECT address FROM card_emails WHERE cardId = ?",
      row.id
    )
    .map((r) => r.address);
  // SQLite rewrites the index entries of every column the SET names, even one set to its value, so
  // an indexed column is set only when it changed, and uid never (measured in workerd, 2026-10-22).
  const changed = (
    ["created", "givenKey", "surnameKey", "surname2Key"] as const
  ).filter((column) => columns[column] !== row[column]);
  const named = href === row.href ? [] : [href];
  db.run(
    `UPDATE cards SET kind = ?, updated = ?, searchText = ?, cardJson = ?, size = ?, mediaBytes = ?,
       updatedChange = ?${changed.map((column) => `, ${column} = ?`).join("")}${named.length > 0 ? ", href = ?" : ""}
     WHERE id = ?`,
    columns.kind,
    columns.updated,
    columns.searchText,
    columns.cardJson,
    columns.size,
    columns.mediaBytes,
    tx.changeId(),
    ...changed.map((column) => columns[column]),
    ...named,
    row.id
  );
  setMedia(db, row.id, columns.media, row.mediaBytes > 0);
  setEmails(db, row.id, emails, columns.emails);
  setBooks(db, tx, row, booksOf(db, row.id), books.value);
  tx.record("ContactCard", row.id, "updated");
  return Result.ok(set);
};

/**
 * Deletes cards, their addresses, book rows and photos, by id and sizes alone, so no card's JSON
 * is read. The caller has recorded their removals.
 */
const deleteCards = (
  db: Db,
  tx: Tx,
  rows: readonly Pick<CardRow, "id" | "size" | "mediaBytes">[]
): void => {
  let bytes = 0;
  for (const row of rows) {
    tx.record("ContactCard", row.id, "destroyed");
    bytes += row.size;
  }
  for (const slice of chunk(rows, IN_CHUNK)) {
    const ids = slice.map((row) => row.id);
    const marks = placeholders(ids.length);
    db.run(`DELETE FROM card_emails WHERE cardId IN (${marks})`, ...ids);
    db.run(`DELETE FROM card_books WHERE cardId IN (${marks})`, ...ids);
    db.run(`DELETE FROM cards WHERE id IN (${marks})`, ...ids);
    // An IN list, not one json_each for every card: for 500 cards that read 1,000 more rows
    // (measured in workerd, 2026-10-22).
    if (slice.some((row) => row.mediaBytes > 0)) {
      db.run(`DELETE FROM card_media WHERE cardId IN (${marks})`, ...ids);
    }
  }
  account(db, CARD_TALLY, -rows.length, -bytes, null).unwrap();
};

export const destroyCardIn = (
  db: Db,
  tx: Tx,
  cardId: string
): Result<void, NotFound> => {
  const found = cardRow(db, cardId);
  if (found.isErr()) {
    return found;
  }
  const row = found.value;
  recordRemovals(db, tx, row, booksOf(db, row.id));
  deleteCards(db, tx, [row]);
  return Result.ok();
};

/**
 * Takes every card out of a book being destroyed (RFC 9610 §2.3 `onDestroyRemoveContents`): a card
 * in no other book is destroyed, any other is updated. Each leaves a removal record.
 */
const emptyBookIn = (db: Db, tx: Tx, bookId: number): void => {
  // No name: these records are of the book being destroyed, which no client syncs again.
  db.run(
    `INSERT INTO card_removals (bookId, cardId, changeId)
     SELECT bookId, cardId, ? FROM card_books WHERE bookId = ?`,
    tx.changeId(),
    bookId
  );
  const orphans = db.exec<Pick<CardRow, "id" | "size" | "mediaBytes">>(
    `SELECT c.id, c.size, c.mediaBytes FROM card_books b JOIN cards c ON c.id = b.cardId
     WHERE b.bookId = ? AND NOT EXISTS (SELECT 1 FROM card_books o WHERE o.cardId = b.cardId AND o.bookId <> ?)`,
    bookId,
    bookId
  );
  deleteCards(db, tx, orphans);
  const kept = db
    .exec<{ cardId: number }>(
      "SELECT cardId FROM card_books WHERE bookId = ?",
      bookId
    )
    .map((row) => row.cardId);
  for (const cardId of kept) {
    tx.record("ContactCard", cardId, "updated");
  }
  for (const slice of chunk(kept, IN_CHUNK)) {
    db.run(
      `UPDATE cards SET updatedChange = ? WHERE id IN (${placeholders(slice.length)})`,
      tx.changeId(),
      ...slice
    );
  }
  db.run("DELETE FROM card_books WHERE bookId = ?", bookId);
};

export type BookDestroyError = NotFound | Forbidden | AddressBookHasContents;

/**
 * Destroys an Address book. The default book is Forbidden (ADR 0025 D8); one that holds cards is
 * AddressBookHasContents unless `removeContents` (RFC 9610 §2.3), when `emptyBookIn` takes them out.
 */
export const destroyBookIn = (
  db: Db,
  tx: Tx,
  bookId: string,
  removeContents: boolean,
  onDestroy?: (book: { id: number; name: string }) => void
): Result<void, BookDestroyError> => {
  const id = parseId(bookId);
  const book = id === null ? null : addressBookRow(db, id);
  if (id === null || !book) {
    return Result.err(
      new NotFound({ description: `AddressBook ${bookId} not found` })
    );
  }
  if (book.isDefault) {
    return Result.err(
      new Forbidden({
        description: "the default address book cannot be destroyed",
      })
    );
  }
  const holds =
    db.exec("SELECT 1 FROM card_books WHERE bookId = ? LIMIT 1", id).length > 0;
  if (holds && !removeContents) {
    return Result.err(
      new AddressBookHasContents({
        description: "the address book holds contact cards",
      })
    );
  }
  onDestroy?.({ id, name: book.name });
  emptyBookIn(db, tx, id);
  db.run("DELETE FROM address_books WHERE id = ?", id);
  db.run("DELETE FROM address_book_subscriptions WHERE bookId = ?", id);
  tx.record("AddressBook", id, "destroyed");
  return Result.ok();
};
