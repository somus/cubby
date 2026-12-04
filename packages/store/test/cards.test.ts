import { OverQuota, Result } from "@cubby/result";
import { describe, expect, test } from "vitest";

import { cardQueryIds } from "../src/contacts/card-query";
import type { CardSort } from "../src/contacts/card-query";
import { DAY, setup } from "./helpers";

const T = "2026-10-01T00:00:00Z";

const changesAt = (db: ReturnType<typeof setup>["db"], changeId: number) =>
  db.exec(
    "SELECT objectId, op FROM changes WHERE type = 'ContactCard' AND changeId = ? ORDER BY objectId",
    changeId
  );

const named = (surname: string) => ({
  name: { components: [{ kind: "surname", value: surname }] },
});

const removals = (db: ReturnType<typeof setup>["db"]) =>
  db.exec(
    "SELECT bookId, cardId, changeId FROM card_removals ORDER BY changeId, bookId"
  );

describe("contact cards", () => {
  test("a create defaults @type, version, uid and created, and always sets updated", () => {
    const { store, sound, db, counter } = setup();
    const [book] = store.listAddressBooks();
    const created = store
      .createCard({
        addressBookIds: [String(book?.id)],
        card: {
          emails: { e: { address: "Ann@Example.com" } },
          name: { full: "Ann" },
        },
      })
      .unwrap();
    sound();
    expect(created.set).toEqual({
      "@type": "Card",
      created: T,
      uid: expect.stringMatching(/^urn:uuid:[\da-f-]{36}$/u),
      updated: T,
      version: "1.0",
    });
    expect(store.getCards([created.id]).get(created.id)).toEqual({
      addressBookIds: [book?.id],
      card: {
        emails: { e: { address: "Ann@Example.com" } },
        name: { full: "Ann" },
        ...created.set,
      },
      id: created.id,
    });
    expect(changesAt(db, counter())).toEqual([
      { objectId: created.id, op: "created" },
    ]);
    expect(db.exec("SELECT address, cardId FROM card_emails")).toEqual([
      { address: "ann@example.com", cardId: Number(created.id) },
    ]);
    const given = store
      .createCard({
        addressBookIds: [String(book?.id)],
        card: {
          "@type": "Card",
          created: "2020-01-01T00:00:00Z",
          uid: "u2",
          version: "1.0",
        },
      })
      .unwrap();
    expect(given.set).toEqual({ updated: T });
  });

  test("a batch answers each creation as if made alone, in one Change, and writes the counts once", () => {
    const { store, sound, db, counter } = setup();
    const books = [String(store.listAddressBooks()[0]?.id)];
    const taken = store
      .createCard({ addressBookIds: books, card: { uid: "taken" } })
      .unwrap().id;
    sound();
    let asked = 0;
    const results = store.createCards(
      [
        { addressBookIds: books, card: { uid: "a" } },
        { addressBookIds: books, card: { uid: "a" } },
        { addressBookIds: books, card: { uid: "taken" } },
        { addressBookIds: ["999"], card: { uid: "b" } },
        { addressBookIds: books, card: { uid: "c" } },
        { addressBookIds: books, card: { uid: "d" } },
      ],
      () => {
        asked += 1;
        return asked <= 2
          ? Result.ok()
          : Result.err(new OverQuota({ description: "full" }));
      }
    );
    sound();
    expect(results.map((r) => r.isOk())).toEqual([
      true,
      false,
      false,
      false,
      true,
      false,
    ]);
    const [a, c] = results.flatMap((r) => (r.isOk() ? [r.value.id] : []));
    expect(results.slice(1, 4)).toMatchObject([
      { error: { _tag: "alreadyExists", existingId: a } },
      { error: { _tag: "alreadyExists", existingId: taken } },
      { error: { _tag: "invalidProperties", properties: ["addressBookIds"] } },
    ]);
    expect(results[5]).toMatchObject({ error: { _tag: "overQuota" } });
    expect(changesAt(db, counter())).toEqual([
      { objectId: a, op: "created" },
      { objectId: c, op: "created" },
    ]);
    expect(db.exec("SELECT value FROM meta WHERE key = 'card_count'")).toEqual([
      { value: 3 },
    ]);
  });

  test("a uid is one card's, and stays the card's", () => {
    const { store } = setup();
    const books = [String(store.listAddressBooks()[0]?.id)];
    const first = store
      .createCard({ addressBookIds: books, card: { uid: "same" } })
      .unwrap();
    expect(
      store.createCard({ addressBookIds: books, card: { uid: "same" } })
    ).toMatchObject({
      error: { _tag: "alreadyExists", existingId: first.id },
    });
    const current = store.getCards([first.id]).get(first.id)?.card ?? {};
    expect(
      store.replaceCard(first.id, {
        addressBookIds: books,
        card: { ...current, uid: "other" },
      })
    ).toMatchObject({
      error: { _tag: "invalidProperties", properties: ["uid"] },
    });
  });

  test("a replace moves a card's name keys and created, to or from none", () => {
    const { store, sound, db } = setup();
    const books = [String(store.listAddressBooks()[0]?.id)];
    const a = store
      .createCard({ addressBookIds: books, card: named("Beta") })
      .unwrap().id;
    sound();
    const b = store
      .createCard({ addressBookIds: books, card: named("Gamma") })
      .unwrap().id;
    sound();
    const replace = (id: string, card: Record<string, unknown>) => {
      const current = store.getCards([id]).get(id)?.card ?? {};
      store
        .replaceCard(id, {
          addressBookIds: books,
          card: { ...current, name: undefined, ...card },
        })
        .unwrap();
      sound();
    };
    const sorted = (property: CardSort["property"]) => [
      ...cardQueryIds(db, null, [{ isAscending: true, property }]),
    ];
    replace(a, named("Zeta"));
    expect(sorted("name/surname")).toEqual([b, a]);
    replace(b, { name: { full: "Gamma" } });
    expect(sorted("name/surname")).toEqual([a, b]);
    replace(b, named("Alpha"));
    expect(sorted("name/surname")).toEqual([b, a]);
    replace(a, { created: "2030-01-01T00:00:00Z", ...named("Zeta") });
    expect(sorted("created")).toEqual([b, a]);
  });

  test("books are checked, and each book a card leaves gets a removal record", () => {
    const { store, sound, db, counter, clock } = setup();
    const main = String(store.listAddressBooks()[0]?.id);
    const work = store.createAddressBook({ name: "Work" }).unwrap();
    sound();
    expect(store.createCard({ addressBookIds: [], card: {} })).toMatchObject({
      error: { properties: ["addressBookIds"] },
    });
    expect(
      store.createCard({ addressBookIds: ["999"], card: {} })
    ).toMatchObject({
      error: { properties: ["addressBookIds"] },
    });
    const { id } = store
      .createCard({ addressBookIds: [main, work], card: {} })
      .unwrap();
    sound();
    clock.now += 1000;
    const card = store.getCards([id]).get(id)?.card ?? {};
    const set = store
      .replaceCard(id, { addressBookIds: [work], card })
      .unwrap();
    sound();
    expect(set).toEqual({ updated: "2026-10-01T00:00:01Z" });
    expect(removals(db)).toEqual([
      { bookId: Number(main), cardId: Number(id), changeId: counter() },
    ]);
    expect(changesAt(db, counter())).toEqual([{ objectId: id, op: "updated" }]);
    store.destroyCard(id).unwrap();
    sound();
    expect(removals(db).at(-1)).toEqual({
      bookId: Number(work),
      cardId: Number(id),
      changeId: counter(),
    });
    expect(store.destroyCard(id)).toMatchObject({
      error: { _tag: "notFound" },
    });
  });

  test("a book destroyed with its contents destroys the cards in no other book and updates the rest", () => {
    const { store, sound, db, counter } = setup();
    const main = String(store.listAddressBooks()[0]?.id);
    const work = store.createAddressBook({ name: "Work" }).unwrap();
    sound();
    const only = store
      .createCard({ addressBookIds: [work], card: {} })
      .unwrap().id;
    sound();
    const both = store
      .createCard({ addressBookIds: [main, work], card: {} })
      .unwrap().id;
    sound();
    expect(store.destroyAddressBook(work, false)).toMatchObject({
      error: { _tag: "addressBookHasContents" },
    });
    store.destroyAddressBook(work, true).unwrap();
    sound();
    expect(changesAt(db, counter())).toEqual(
      [
        { objectId: only, op: "destroyed" },
        { objectId: both, op: "updated" },
      ].toSorted((a, b) => a.objectId.localeCompare(b.objectId))
    );
    expect(store.getCards([only, both]).get(both)?.addressBookIds).toEqual([
      main,
    ]);
    expect(store.getCards([only]).size).toBe(0);
    expect(removals(db)).toEqual(
      [only, both]
        .map((cardId) => ({
          bookId: Number(work),
          cardId: Number(cardId),
          changeId: counter(),
        }))
        .toSorted((a, b) => a.cardId - b.cardId)
    );
    expect(store.listCardIds()).toEqual([both]);
  });

  test("a card past 256 KiB is tooLarge", () => {
    const { store } = setup();
    const books = [String(store.listAddressBooks()[0]?.id)];
    expect(
      store.createCard({
        addressBookIds: books,
        card: { notes: { n: { note: "x".repeat(256 * 1024) } } },
      })
    ).toMatchObject({ error: { _tag: "tooLarge" } });
  });

  test("removal records are pruned on their own cap, and their floor follows", () => {
    const { store, sound, db, clock } = setup({ tombstoneMaxRows: 2 });
    const books = [String(store.listAddressBooks()[0]?.id)];
    for (let n = 0; n < 4; n += 1) {
      const { id } = store
        .createCard({ addressBookIds: books, card: {} })
        .unwrap();
      sound();
      store.destroyCard(id).unwrap();
      sound();
    }
    clock.now += DAY;
    store.pruneHistory();
    sound();
    const kept = removals(db) as { changeId: number }[];
    expect(kept).toHaveLength(2);
    expect(
      db.exec("SELECT value FROM meta WHERE key = 'card_removal_floor'")
    ).toEqual([{ value: (kept[0]?.changeId ?? 0) - 1 }]);
  });
});
