// Contact cards as CardDAV resources (ADR 0061): the v37 migration on a populated store, names,
// lookups, a book's changes since a sync position, the removal floor, and the calendar href rule.
import type { SqlValue } from "@cubby/sql";
import { openNodeDb } from "@cubby/sql/node";
import { describe, expect, test } from "vitest";

import { LATEST_SCHEMA_VERSION, migrate } from "../src/core/migrations";
import { calendarInvariants } from "../src/invariants/calendar-invariants";
import { verifyInvariants } from "../src/invariants/invariants";
import { AccountStore } from "../src/store";
import { DAY, setup } from "./helpers";

const indexes = (db: ReturnType<typeof openNodeDb>, table: string) =>
  db
    .exec<{ name: string }>(
      "SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = ? AND sql IS NOT NULL ORDER BY name",
      table
    )
    .map((row) => row.name);

const plan = (
  db: ReturnType<typeof openNodeDb>,
  sql: string,
  ...params: SqlValue[]
): string =>
  db
    .exec<{ detail: string }>(`EXPLAIN QUERY PLAN ${sql}`, ...params)
    .map((row) => row.detail)
    .join("; ");

describe("v37", () => {
  test("indexes a populated v36 store, rewrites no row, keeps it sound, and runs again on a store moved back", () => {
    const db = openNodeDb();
    expect(migrate(db, 36)).toBe(36);
    const store = new AccountStore(db, {
      now: () => Date.parse("2026-10-01T00:00:00Z"),
    });
    store.initialize("a");
    const book = String(store.listAddressBooks()[0]?.id);
    const calendar = String(store.listCalendars()[0]?.id);
    for (let n = 0; n < 5; n += 1) {
      store
        .createCard({
          addressBookIds: [book],
          card: { name: { full: `Person ${n}` }, uid: `card-${n}` },
        })
        .unwrap();
      store
        .createEvent(
          {
            calendarId: calendar,
            event: {
              duration: "PT1H",
              start: "2026-10-02T10:00:00",
              timeZone: "Europe/Paris",
              title: `Event ${n}`,
              uid: `event-${n}`,
            },
          },
          { owner: true }
        )
        .unwrap();
    }
    db.run(
      "INSERT INTO card_removals (bookId, cardId, changeId) VALUES (?, 99, 1)",
      Number(book)
    );
    const rows = () => ({
      cards: db.exec("SELECT * FROM cards ORDER BY id"),
      events: db.exec("SELECT * FROM calendar_events ORDER BY id"),
    });
    const before = rows();
    expect(indexes(db, "calendar_events")).toContain(
      "calendar_events_calendar"
    );

    expect(migrate(db)).toBe(LATEST_SCHEMA_VERSION);
    const shape = () => ({
      cards: indexes(db, "cards"),
      events: indexes(db, "calendar_events"),
      removals: db.exec(
        "SELECT bookId, cardId, changeId, href FROM card_removals"
      ),
    });
    const expected = {
      cards: [
        "cards_created",
        "cards_given",
        "cards_href",
        "cards_surname",
        "cards_surname2",
        "cards_updated",
        "cards_updated_change",
      ],
      events: [
        "calendar_events_calendar_change",
        "calendar_events_href",
        "calendar_events_span",
        "calendar_events_uid",
      ],
      removals: [{ bookId: Number(book), cardId: 99, changeId: 1, href: null }],
    };
    expect(shape()).toEqual(expected);
    expect(rows()).toEqual(before);
    expect(verifyInvariants(db)).toEqual([]);
    expect(db.exec("SELECT href FROM calendar_event_removals LIMIT 0")).toEqual(
      []
    );

    db.run("UPDATE meta SET value = 36 WHERE key = 'schema_version'");
    expect(migrate(db)).toBe(LATEST_SCHEMA_VERSION);
    expect(shape()).toEqual(expected);
  });

  test("every read that used calendar_events_calendar seeks its prefix, and the sync reads their indexes in order", () => {
    const { db } = setup();
    const json = JSON.stringify([1, 2]);
    // A Calendar's destroy, its removal records, and CalendarEvent/query's inCalendar.
    for (const [sql, ...params] of [
      ["SELECT id, size, privacy FROM calendar_events WHERE calendarId = ?", 1],
      [
        "SELECT calendarId, id, privacy = 'secret' FROM calendar_events WHERE calendarId = ?",
        1,
      ],
      [
        "SELECT id FROM calendar_events WHERE calendarId = ? AND isDraft = ?",
        1,
        0,
      ],
    ] as const) {
      expect(plan(db, sql, ...params)).toContain(
        "USING INDEX calendar_events_calendar_change (calendarId=?)"
      );
    }
    // A sharee's reads by readable Calendars keep their own plans: the id order, the uid, the span.
    expect(
      plan(
        db,
        `SELECT id FROM calendar_events WHERE ? OR privacy <> 'secret'
         AND calendarId IN (SELECT value FROM json_each(?)) ORDER BY id`,
        0,
        json
      )
    ).not.toContain("TEMP B-TREE");
    expect(
      plan(
        db,
        `SELECT id FROM calendar_events WHERE privacy <> 'secret'
         AND calendarId IN (SELECT value FROM json_each(?)) AND spanStart < ?`,
        json,
        5
      )
    ).toContain("USING INDEX calendar_events_calendar_change (calendarId=?)");
    expect(
      plan(
        db,
        `SELECT id, privacy FROM calendar_events
         WHERE id IN (SELECT value FROM json_each(?)) AND calendarId IN (SELECT value FROM json_each(?))`,
        json,
        json
      )
    ).toContain("USING INTEGER PRIMARY KEY");
    // A book's sync: the Account's changed cards in (change, id) order, no sort step.
    const changed = plan(
      db,
      `SELECT c.id, c.href, c.updatedChange FROM cards c WHERE c.updatedChange >= ? AND (c.updatedChange > ? OR c.id > ?)
       AND EXISTS (SELECT 1 FROM card_books b WHERE b.bookId = ? AND b.cardId = c.id)
       ORDER BY c.updatedChange, c.id LIMIT 10`,
      1,
      1,
      1,
      1
    );
    expect(changed).toContain(
      "USING INDEX cards_updated_change (updatedChange>?)"
    );
    expect(changed).not.toContain("TEMP B-TREE");
    expect(plan(db, "SELECT id FROM cards WHERE href = ?", "a.vcf")).toContain(
      "USING COVERING INDEX cards_href (href=?)"
    );
    expect(
      plan(
        db,
        "SELECT id FROM calendar_events WHERE calendarId = ? AND href = ?",
        1,
        "a.ics"
      )
    ).toContain("INDEX calendar_events_href (calendarId=? AND href=?)");
  });
});

/** A whole Card, as a replace takes one. */
const whole = (uid: string) => ({ "@type": "Card", uid, version: "1.0" });

const bookOf = (store: AccountStore) => String(store.listAddressBooks()[0]?.id);

describe("cards as CardDAV resources", () => {
  test("an href is one name in the Account: a create or a rename to a taken one is refused", () => {
    const { store, db } = setup();
    const book = bookOf(store);
    const other = store.createAddressBook({ name: "Other" }).unwrap();
    const first = store
      .createCard({ addressBookIds: [book], card: whole("a"), href: "a.vcf" })
      .unwrap();
    const second = store
      .createCard({ addressBookIds: [other], card: whole("b"), href: "b.vcf" })
      .unwrap();
    expect(verifyInvariants(db)).toEqual([]);
    const refused = store.createCard({
      addressBookIds: [other],
      card: whole("c"),
      href: "a.vcf",
    });
    expect(refused.isErr() && refused.error._tag).toBe("invalidProperties");
    const renamed = store.replaceCard(second.id, {
      addressBookIds: [other],
      card: whole("b"),
      href: "a.vcf",
    });
    expect(renamed.isErr() && renamed.error._tag).toBe("invalidProperties");
    // A replace without an href keeps the card's; with one, renames it.
    store
      .replaceCard(first.id, { addressBookIds: [book], card: whole("a") })
      .unwrap();
    store
      .replaceCard(second.id, {
        addressBookIds: [other],
        card: whole("b"),
        href: "renamed.vcf",
      })
      .unwrap();
    expect(verifyInvariants(db)).toEqual([]);
    expect(
      store.bookCards(book, [{ href: "a.vcf" }]).map((card) => card.id)
    ).toEqual([Number(first.id)]);
    expect(store.bookCards(other, [{ href: "renamed.vcf" }])).toHaveLength(1);
    // Found only in its own book, and by id only when it has no name.
    expect(store.bookCards(other, [{ href: "a.vcf" }])).toEqual([]);
    expect(store.bookCards(book, [{ id: Number(first.id) }])).toEqual([]);
  });

  test("a book's members and lookups page by id and carry each card's change", () => {
    const { store, counter } = setup();
    const book = bookOf(store);
    const before = counter();
    const ids = Array.from({ length: 5 }, (_, n) =>
      Number(
        store
          .createCard({
            addressBookIds: [book],
            card: whole(`u${n}`),
            ...(n % 2 === 0 ? { href: `n${n}.vcf` } : {}),
          })
          .unwrap().id
      )
    );
    const first = store.bookMembers(book, 0, 3);
    expect(first.map((card) => card.id)).toEqual(ids.slice(0, 3));
    expect(first[0]).toEqual({
      change: before + 1,
      href: "n0.vcf",
      id: ids[0],
    });
    expect(first[1]?.href).toBeNull();
    expect(
      store.bookMembers(book, ids[2] ?? 0, 3).map((card) => card.id)
    ).toEqual(ids.slice(3));
    expect(
      store
        .bookCards(book, [
          { href: "n4.vcf" },
          { id: ids[1] ?? 0 },
          { href: "x" },
        ])
        .map(({ id, uid }) => ({ id, uid }))
    ).toEqual([
      { id: ids[4], uid: "u4" },
      { id: ids[1], uid: "u1" },
    ]);
  });

  test("a book's changes since a position name what changed and what left, by the name it had, paging inside one change", () => {
    const { store, db, counter } = setup();
    const book = bookOf(store);
    const other = store.createAddressBook({ name: "Other" }).unwrap();
    const make = (n: number, books: string[]) =>
      store
        .createCard({
          addressBookIds: books,
          card: whole(`u${n}`),
          href: `n${n}.vcf`,
        })
        .unwrap().id;
    const a = make(1, [book]);
    const b = make(2, [book, other]);
    const c = make(3, [book]);
    const start = { cardId: null, changeId: counter() };
    store.destroyCard(a).unwrap();
    store
      .replaceCard(b, { addressBookIds: [other], card: whole("u2") })
      .unwrap();
    store
      .replaceCard(c, {
        addressBookIds: [book],
        card: { ...whole("u3"), notes: { n: { note: "x" } } },
      })
      .unwrap();
    const d = make(4, [book]);
    expect(verifyInvariants(db)).toEqual([]);
    const all = store.bookChangesSince(book, start, 100).unwrap();
    expect({
      changed: all.changed.map((card) => card.href),
      more: all.more,
      next: all.next,
      removed: all.removed.map((card) => card.href),
    }).toEqual({
      changed: ["n3.vcf", "n4.vcf"],
      more: false,
      next: { cardId: null, changeId: counter() },
      removed: ["n1.vcf", "n2.vcf"],
    });
    // Two a page, then the rest from where the page ended.
    const page = store.bookChangesSince(book, start, 2).unwrap();
    expect(page.more).toBe(true);
    const rest = store.bookChangesSince(book, page.next, 2).unwrap();
    expect(rest.more).toBe(false);
    expect(
      [...page.removed, ...page.changed, ...rest.removed, ...rest.changed]
        .map((card) => card.id)
        .toSorted()
    ).toEqual([a, b, c, d].map(Number).toSorted());

    // One change that touches more cards than a page: an Address book destroyed bumps every card
    // it shared with another book, and its pages end inside that change.
    const shared = store.createAddressBook({ name: "Shared" }).unwrap();
    const many = Array.from({ length: 5 }, (_, n) =>
      Number(make(10 + n, [book, shared]))
    );
    const mark = { cardId: null, changeId: counter() };
    store.destroyAddressBook(shared, true).unwrap();
    const seen: number[] = [];
    let at: { cardId: number | null; changeId: number } = mark;
    for (let pages = 0; pages < 5; pages += 1) {
      const next = store.bookChangesSince(book, at, 2).unwrap();
      seen.push(...next.changed.map((card) => card.id));
      at = next.next;
      if (!next.more) {
        break;
      }
    }
    expect(seen).toEqual(many);
    expect(at).toEqual({ cardId: null, changeId: counter() });
  });

  test("a position below the removal floor or past the counter cannot be answered", () => {
    const { store, clock, counter } = setup({ tombstoneMaxRows: 1 });
    const book = bookOf(store);
    const start = { cardId: null, changeId: counter() };
    for (let n = 0; n < 3; n += 1) {
      const { id } = store
        .createCard({ addressBookIds: [book], card: {} })
        .unwrap();
      store.destroyCard(id).unwrap();
    }
    expect(store.bookChangesSince(book, start, 10).isOk()).toBe(true);
    clock.now += DAY;
    store.pruneHistory();
    const refused = store.bookChangesSince(book, start, 10);
    expect(refused.isErr() && refused.error._tag).toBe(
      "cannotCalculateChanges"
    );
    const past = store.bookChangesSince(
      book,
      { cardId: null, changeId: counter() + 1 },
      10
    );
    expect(past.isErr()).toBe(true);
    expect(
      store
        .bookChangesSince(book, { cardId: null, changeId: counter() }, 10)
        .unwrap()
    ).toEqual({
      changed: [],
      more: false,
      next: { cardId: null, changeId: counter() },
      removed: [],
    });
  });
});

describe("the calendar href rule", () => {
  test("an href names one uid in a Calendar, and the rows of a uid there share one", () => {
    const { store, db } = setup();
    const calendar = String(store.listCalendars()[0]?.id);
    for (const uid of ["one", "two"]) {
      store
        .createEvent(
          {
            calendarId: calendar,
            event: {
              duration: "PT1H",
              recurrenceRule: { frequency: "daily" },
              start: "2026-10-02T10:00:00",
              timeZone: "Europe/Paris",
              uid,
            },
          },
          { owner: true }
        )
        .unwrap();
    }
    store
      .createEvent(
        {
          calendarId: calendar,
          event: {
            duration: "PT1H",
            recurrenceId: "2026-10-03T10:00:00",
            start: "2026-10-03T11:00:00",
            timeZone: "Europe/Paris",
            uid: "one",
          },
        },
        { owner: true }
      )
      .unwrap();
    expect(calendarInvariants(db)).toEqual([]);
    db.run("UPDATE calendar_events SET href = 'one.ics' WHERE uid = 'one'");
    expect(calendarInvariants(db)).toEqual([]);
    db.run(
      "UPDATE calendar_events SET href = 'other.ics' WHERE uid = 'one' AND recurrenceId IS NOT NULL"
    );
    expect(calendarInvariants(db)).toEqual([
      `calendars: events of uid one in calendar ${calendar} differ in href`,
    ]);
    db.run(
      "UPDATE calendar_events SET href = 'one.ics' WHERE uid IN ('one', 'two')"
    );
    expect(calendarInvariants(db)).toEqual([
      `calendars: href one.ics names two uids in calendar ${calendar}`,
    ]);
  });
});
