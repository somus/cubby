// Address book rows (RFC 9610 §2, ADR 0025). The Account store wraps these in transactions and
// Change rows; a protocol layer maps its own objects onto these views and patches.
import { InvalidProperties, OverQuota, Panic, Result } from "@cubby/result";
import type { Db } from "@cubby/sql";

/** The most Address books one Account holds (ADR 0025 D6). */
export const MAX_ADDRESS_BOOKS = 100;
/** The most books one Contact card is in: RFC 9610 `maxAddressBooksPerCard` (ADR 0025 D11). */
export const MAX_BOOKS_PER_CARD = 16;
/** The longest book name, in UTF-8 octets (RFC 9610 §2). */
const MAX_NAME_OCTETS = 255;
/** RFC 9610 §2: 0 <= sortOrder < 2^31. */
const MAX_SORT_ORDER = 2 ** 31 - 1;
/** The default book a new Account gets. */
export const DEFAULT_BOOK_NAME = "Contacts";

const encoder = new TextEncoder();

export interface AddressBookView {
  id: string;
  name: string;
  description: string | null;
  sortOrder: number;
  isDefault: boolean;
  isSubscribed: boolean;
}

/** The properties a client sets; `isDefault` moves only through `setDefaultAddressBook`. */
export interface AddressBookPatch {
  name?: string;
  description?: string | null;
  sortOrder?: number;
  isSubscribed?: boolean;
}

export interface AddressBookInput extends AddressBookPatch {
  name: string;
}

interface AddressBookRow {
  id: number;
  name: string;
  description: string | null;
  sortOrder: number;
  isDefault: number;
  isSubscribed: number;
}

const view = (row: AddressBookRow): AddressBookView => ({
  description: row.description,
  id: String(row.id),
  isDefault: row.isDefault === 1,
  isSubscribed: row.isSubscribed === 1,
  name: row.name,
  sortOrder: row.sortOrder,
});

export const listAddressBookRows = (db: Db): AddressBookView[] =>
  db
    .exec<AddressBookRow>(
      "SELECT id, name, description, sortOrder, isDefault, isSubscribed FROM address_books ORDER BY id"
    )
    .map(view);

export const addressBookRow = (db: Db, id: number): AddressBookView | null => {
  const [row] = db.exec<AddressBookRow>(
    "SELECT id, name, description, sortOrder, isDefault, isSubscribed FROM address_books WHERE id = ?",
    id
  );
  return row ? view(row) : null;
};

const invalid = (property: string, description: string) =>
  Result.err(new InvalidProperties({ description, properties: [property] }));

/** The patch's values against RFC 9610 §2's rules. */
const checkPatch = (
  patch: AddressBookPatch
): Result<void, InvalidProperties> => {
  if (patch.name !== undefined) {
    if (patch.name === "") {
      return invalid("name", "name must not be empty");
    }
    if (encoder.encode(patch.name).length > MAX_NAME_OCTETS) {
      return invalid("name", `name is over ${MAX_NAME_OCTETS} octets`);
    }
  }
  if (
    patch.sortOrder !== undefined &&
    !(
      Number.isSafeInteger(patch.sortOrder) &&
      patch.sortOrder >= 0 &&
      patch.sortOrder <= MAX_SORT_ORDER
    )
  ) {
    return invalid("sortOrder", "sortOrder must be in 0..2^31-1");
  }
  return Result.ok();
};

/** Inserts a book created at `changeId` and returns its id; `isDefault` only for the first one. */
export const insertAddressBook = (
  db: Db,
  changeId: number,
  input: AddressBookInput,
  isDefault = false
): Result<number, InvalidProperties | OverQuota> => {
  const checked = checkPatch(input);
  if (checked.isErr()) {
    return Result.err(checked.error);
  }
  const [count] = db.exec<{ n: number }>(
    "SELECT count(*) AS n FROM address_books"
  );
  if ((count?.n ?? 0) >= MAX_ADDRESS_BOOKS) {
    return Result.err(
      new OverQuota({
        description: `an Account holds at most ${MAX_ADDRESS_BOOKS} address books`,
      })
    );
  }
  const [row] = db.exec<{ id: number }>(
    `INSERT INTO address_books (name, description, sortOrder, isDefault, isSubscribed, createdChange, updatedChange)
     VALUES (?, ?, ?, ?, ?, ?, ?) RETURNING id`,
    input.name,
    input.description ?? null,
    input.sortOrder ?? 0,
    Number(isDefault),
    Number(input.isSubscribed ?? true),
    changeId,
    changeId
  );
  if (!row) {
    throw new Panic({ message: "address book insert returned no row" });
  }
  return Result.ok(row.id);
};

/** The patched book, or null when the patch changes nothing. */
export const patchAddressBook = (
  current: AddressBookView,
  patch: AddressBookPatch
): Result<AddressBookView | null, InvalidProperties> => {
  const checked = checkPatch(patch);
  if (checked.isErr()) {
    return Result.err(checked.error);
  }
  const next: AddressBookView = {
    ...current,
    description:
      patch.description === undefined ? current.description : patch.description,
    isSubscribed: patch.isSubscribed ?? current.isSubscribed,
    name: patch.name ?? current.name,
    sortOrder: patch.sortOrder ?? current.sortOrder,
  };
  return Result.ok(
    JSON.stringify(next) === JSON.stringify(current) ? null : next
  );
};

export const writeAddressBook = (
  db: Db,
  changeId: number,
  book: AddressBookView
): void => {
  db.run(
    `UPDATE address_books SET name = ?, description = ?, sortOrder = ?, isSubscribed = ?, updatedChange = ?
     WHERE id = ?`,
    book.name,
    book.description,
    book.sortOrder,
    Number(book.isSubscribed),
    changeId,
    Number(book.id)
  );
};
