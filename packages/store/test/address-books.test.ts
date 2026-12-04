import { openNodeDb } from "@cubby/sql/node";
import { describe, expect, test } from "vitest";

import { MAX_ADDRESS_BOOKS } from "../src/contacts/address-books";
import { CHANGE_TYPES, migrate } from "../src/core/migrations";
import { verifyInvariants } from "../src/invariants/invariants";
import { AccountStore } from "../src/store";
import { position, setup } from "./helpers";

const changesAt = (
  db: ReturnType<typeof setup>["db"],
  changeId: number,
  type = "AddressBook"
) =>
  db.exec(
    "SELECT objectId, op FROM changes WHERE type = ? AND changeId = ? ORDER BY objectId",
    type,
    changeId
  );

describe("address books", () => {
  test("a new Account gets one default book, created with its Mailboxes", () => {
    const { store, db, counter } = setup();
    const [book] = store.listAddressBooks();
    expect(store.listAddressBooks()).toEqual([
      {
        description: null,
        id: book?.id,
        isDefault: true,
        isSubscribed: true,
        name: "Contacts",
        sortOrder: 0,
      },
    ]);
    expect(changesAt(db, counter())).toEqual([
      { objectId: book?.id, op: "created" },
    ]);
    expect(store.changePosition("AddressBook").unwrap()).toEqual(
      position(counter())
    );
  });

  test("create, update and destroy write AddressBook Changes", () => {
    const { store, sound, db, counter } = setup();
    const id = store
      .createAddressBook({ description: "team", name: "Work", sortOrder: 3 })
      .unwrap();
    sound();
    expect(changesAt(db, counter())).toEqual([{ objectId: id, op: "created" }]);
    expect(store.getAddressBook(id)).toEqual({
      description: "team",
      id,
      isDefault: false,
      isSubscribed: true,
      name: "Work",
      sortOrder: 3,
    });
    const before = counter();
    store.updateAddressBook(id, { name: "Work" }).unwrap();
    expect(counter()).toBe(before);
    store
      .updateAddressBook(id, { description: null, isSubscribed: false })
      .unwrap();
    sound();
    expect(changesAt(db, counter())).toEqual([{ objectId: id, op: "updated" }]);
    expect(store.getAddressBook(id)).toMatchObject({
      description: null,
      isSubscribed: false,
    });
    store.destroyAddressBook(id, false).unwrap();
    sound();
    expect(changesAt(db, counter())).toEqual([
      { objectId: id, op: "destroyed" },
    ]);
    expect(store.getAddressBook(id)).toBeNull();
    expect(store.destroyAddressBook(id, false)).toMatchObject({
      error: { _tag: "notFound" },
    });
  });

  test("names, sort orders and the book count are checked", () => {
    const { store } = setup();
    expect(store.createAddressBook({ name: "" })).toMatchObject({
      error: { _tag: "invalidProperties", properties: ["name"] },
    });
    expect(store.createAddressBook({ name: "é".repeat(128) })).toMatchObject({
      error: { properties: ["name"] },
    });
    expect(store.createAddressBook({ name: "é".repeat(127) }).isOk()).toBe(
      true
    );
    expect(
      store.createAddressBook({ name: "x", sortOrder: 2 ** 31 })
    ).toMatchObject({ error: { properties: ["sortOrder"] } });
    const [book] = store.listAddressBooks();
    expect(
      store.updateAddressBook(book?.id ?? "", { sortOrder: -1 })
    ).toMatchObject({ error: { properties: ["sortOrder"] } });
    for (
      let n = store.listAddressBooks().length;
      n < MAX_ADDRESS_BOOKS;
      n += 1
    ) {
      store.createAddressBook({ name: `Book ${n}` }).unwrap();
    }
    expect(store.createAddressBook({ name: "one more" })).toMatchObject({
      error: { _tag: "overQuota" },
    });
  });

  test("the default book moves with both books updated, and cannot be destroyed", () => {
    const { store, sound, db, counter } = setup();
    const [first] = store.listAddressBooks();
    const second = store.createAddressBook({ name: "Second" }).unwrap();
    sound();
    expect(store.destroyAddressBook(first?.id ?? "", true)).toMatchObject({
      error: { _tag: "forbidden" },
    });
    expect(store.setDefaultAddressBook(second).unwrap()).toEqual([
      first?.id,
      second,
    ]);
    sound();
    expect(changesAt(db, counter())).toEqual(
      [first?.id, second]
        .map((objectId) => ({ objectId, op: "updated" }))
        .toSorted((a, b) =>
          String(a.objectId).localeCompare(String(b.objectId))
        )
    );
    const before = counter();
    expect(store.setDefaultAddressBook(second).unwrap()).toEqual([]);
    expect(counter()).toBe(before);
    expect(store.setDefaultAddressBook("999")).toMatchObject({
      error: { _tag: "notFound" },
    });
    expect(store.destroyAddressBook(first?.id ?? "", false).isOk()).toBe(true);
    sound();
  });
});

describe("migration v17", () => {
  test("an Account from before it gets the default book and both states at the counter, with no Change", () => {
    const db = openNodeDb();
    migrate(db, 15);
    const store = new AccountStore(db);
    store.initialize("account-1");
    const counter = () =>
      db.exec<{ value: number }>(
        "SELECT value FROM meta WHERE key = 'change_counter'"
      )[0]?.value;
    const before = counter();
    migrate(db);
    expect(counter()).toBe(before);
    expect(store.listAddressBooks()).toMatchObject([
      { isDefault: true, name: "Contacts" },
    ]);
    expect(
      db.exec(
        "SELECT key, value FROM meta WHERE key IN ('state_AddressBook', 'state_ContactCard', 'card_bytes', 'card_removal_floor') ORDER BY key"
      )
    ).toEqual([
      { key: "card_bytes", value: 0 },
      { key: "card_removal_floor", value: 1 },
      { key: "state_AddressBook", value: before },
      { key: "state_ContactCard", value: before },
    ]);
    expect(
      db.exec("SELECT count(*) AS n FROM changes WHERE type = 'AddressBook'")
    ).toEqual([{ n: 0 }]);
    expect(verifyInvariants(db)).toEqual([]);
  });

  test("a store with no Mailboxes, a Restore's target, gets no book from it", () => {
    const db = openNodeDb();
    migrate(db);
    expect(db.exec("SELECT * FROM address_books")).toEqual([]);
  });

  test("v1 writes the eleven state keys it always wrote, whatever CHANGE_TYPES holds", () => {
    const db = openNodeDb();
    migrate(db, 1);
    const keys = db
      .exec<{ key: string }>(
        "SELECT key FROM meta WHERE key LIKE 'state_%' ORDER BY key"
      )
      .map((row) => row.key.slice("state_".length));
    expect(keys).toEqual(
      [
        "Email",
        "EmailSubmission",
        "Export",
        "Identity",
        "Import",
        "Mailbox",
        "Quota",
        "SieveScript",
        "Share",
        "Thread",
        "VacationResponse",
      ].toSorted()
    );
    expect(CHANGE_TYPES).toContain("ContactCard");
  });
});
