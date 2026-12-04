// Quota accounting: limit changes, database size drift and pending release across content roots.
import { describe, expect, test, vi } from "vitest";

import { DAY, setup } from "./helpers";

const MIB = 1024 * 1024;

describe("Quota Changes", () => {
  test("a quota limit change writes a storage Change; other settings write none", () => {
    const { counter, sound, store } = setup();
    const before = store.changePosition("Quota").unwrap();
    const start = counter();
    const settings = store.settings();
    store.writeSettings({ ...settings, hold: true, trashRetentionDays: 5 });
    expect(counter()).toBe(start);
    expect(store.quotaLimitsChangedSince(before.changeId)).toBe(false);

    store.writeSettings({ ...settings, quotaSoftBytes: 1000 });
    sound();
    expect(counter()).toBe(start + 1);
    expect(store.changesSince("Quota", before).unwrap().updated).toEqual([
      "storage",
    ]);
    expect(store.quotaLimitsChangedSince(before.changeId)).toBe(true);
    const after = store.changePosition("Quota").unwrap();
    expect(store.quotaLimitsChangedSince(after.changeId)).toBe(false);
  });

  test("database size drift over 1 MiB records a storage Change at the end of a mutation", () => {
    let databaseSize = 0;
    const { counter, deliver, meta, store } = setup({
      databaseSize: () => databaseSize,
    });
    deliver();
    const quiet = store.changePosition("Quota").unwrap();
    const mailbox = store.createMailbox("One").unwrap();
    expect(store.changePosition("Quota").unwrap()).toEqual(quiet);

    databaseSize = MIB;
    store.updateMailbox(mailbox, { name: "Two" }).unwrap();
    expect(store.changePosition("Quota").unwrap()).toEqual(quiet);

    databaseSize = MIB + 1;
    const start = counter();
    store.updateMailbox(mailbox, { name: "Three" }).unwrap();
    expect(counter()).toBe(start + 1);
    const grown = store.changePosition("Quota").unwrap();
    expect(store.changesSince("Quota", quiet).unwrap().updated).toEqual([
      "storage",
    ]);

    // A no-op mutation still notices the drift, and the recorded value moves with it.
    databaseSize = 3 * MIB;
    store.updateMailbox(mailbox, { name: "Three" }).unwrap();
    expect(store.changePosition("Quota").unwrap()).not.toEqual(grown);
    const shrunk = store.changePosition("Quota").unwrap();
    databaseSize = 2 * MIB;
    store.updateMailbox(mailbox, { name: "Four" }).unwrap();
    expect(store.changePosition("Quota").unwrap()).toEqual(shrunk);
    expect(store.usage().usedBytes).toBe(meta("used_bytes") + 2 * MIB);
  });
});

describe("pending release", () => {
  test("counts a hash only when every root is at zero refs", () => {
    const { clock, deliver, sound, store } = setup();
    const emailId = deliver({ blobHash: "shared", size: 400 });
    const scriptId = store
      .createSieveScript({
        astJson: "{}",
        blobHash: "shared",
        blobSize: 400,
        name: "shared",
        scriptText: "keep;",
      })
      .unwrap();
    sound();
    const lone = deliver({ blobHash: "lone", size: 30 });
    store.destroyEmail(emailId).unwrap();
    sound();
    store.destroyEmail(lone).unwrap();
    sound();
    expect(store.usage().pendingReleaseBytes).toBe(30);
    store.destroySieveScript(scriptId).unwrap();
    sound();
    expect(store.usage().pendingReleaseBytes).toBe(430);
    const due = clock.now + 7 * DAY;
    for (const hash of store.purgeContentBlobs(due).hashes) {
      store.confirmBlobDeleted(hash, due);
      sound();
    }
    expect(store.usage()).toMatchObject({
      pendingReleaseBytes: 0,
      usedBytes: 0,
    });
  });
});

describe("used bytes", () => {
  test("come from the maintained counter, without reading the Emails", () => {
    const { db, deliver, meta, store } = setup({ databaseSize: () => 7 });
    deliver({ size: 40 });
    deliver({ size: 2 });
    const exec = vi.spyOn(db, "exec");
    expect(store.usedBytes()).toBe(meta("used_bytes") + 7);
    expect(store.usage().usedBytes).toBe(store.usedBytes());
    const read = exec.mock.calls.map(([query]) => query);
    expect(read.filter((query) => /\bemails\b/u.test(query))).toEqual([]);
  });

  test("a budget reads usage once and counts the batch in memory, the database size live", () => {
    let databaseSize = 0;
    const { db, store } = setup({ databaseSize: () => databaseSize });
    store.writeSettings({ ...store.settings(), quotaSoftBytes: 100 });
    const budget = store.quotaBudget();
    const exec = vi.spyOn(db, "exec");
    expect(budget.fits(100)).toBe(true);
    expect(budget.fits(101)).toBe(false);
    budget.add(60);
    expect(budget.fits(40)).toBe(true);
    expect(budget.fits(41)).toBe(false);
    databaseSize = 10;
    expect(budget.fits(30)).toBe(true);
    expect(budget.fits(31)).toBe(false);
    expect(exec).not.toHaveBeenCalled();
  });
});

describe("blob status", () => {
  test("is null without a root row, referenced while any root references the hash", () => {
    const { deliver, sound, store } = setup();
    expect(store.blobStatus("absent")).toBeNull();
    const emailId = deliver({ blobHash: "shared", size: 10 });
    store
      .createSieveScript({
        astJson: "{}",
        blobHash: "shared",
        blobSize: 10,
        name: "shared",
        scriptText: "keep;",
      })
      .unwrap();
    sound();
    store.destroyEmail(emailId).unwrap();
    sound();
    expect(store.blobStatus("shared")).toBe("referenced");
    const lone = deliver({ blobHash: "lone", size: 3 });
    store.destroyEmail(lone).unwrap();
    sound();
    expect(store.blobStatus("lone")).toBe("unreferenced");
  });
});

const OWNER = { owner: true } as const;
const LONG = "x".repeat(300);
const card = (name: string, extra: Record<string, unknown> = {}) => ({
  name: { full: name },
  ...extra,
});
const event = (title: string, extra: Record<string, unknown> = {}) => ({
  duration: "PT1H",
  start: "2026-10-05T09:00:00",
  timeZone: "Europe/Berlin",
  title,
  ...extra,
});

/** A test store whose `run` makes one write and checks every invariant after it. */
const writer = (databaseSize = 0) => {
  const ctx = setup({ databaseSize: () => databaseSize });
  const run = <T>(write: () => T): T => {
    const result = write();
    ctx.sound();
    return result;
  };
  return { ...ctx, run };
};

describe("cards and events against the soft limit", () => {
  test("count through the database size, never in used_bytes", () => {
    const { meta, run, store } = writer();
    const books = [String(store.listAddressBooks()[0]?.id)];
    const calendarId = String(store.listCalendars()[0]?.id);
    const before = store.changePosition("Quota").unwrap();
    const cardId = run(
      () =>
        store.createCard({ addressBookIds: books, card: card("Ann") }).unwrap()
          .id
    );
    const eventId = run(
      () =>
        store.createEvent({ calendarId, event: event("A") }, OWNER).unwrap().id
    );
    run(() => store.destroyCard(cardId).unwrap());
    run(() => store.destroyEvent(eventId, OWNER).unwrap());
    expect(meta("used_bytes")).toBe(0);
    expect(store.changePosition("Quota").unwrap()).toEqual(before);
  });

  test("past the soft limit a create or a growing replace is overQuota; a shrink or a destroy goes on", () => {
    const { run, store } = writer(1000);
    const books = [String(store.listAddressBooks()[0]?.id)];
    const calendarId = String(store.listCalendars()[0]?.id);
    const cardId = run(
      () =>
        store
          .createCard({
            addressBookIds: books,
            card: card("Ann", { notes: { n: { note: LONG } } }),
          })
          .unwrap().id
    );
    const eventId = run(
      () =>
        store
          .createEvent(
            { calendarId, event: event("A", { description: LONG }) },
            OWNER
          )
          .unwrap().id
    );
    run(() =>
      store.writeSettings({
        ...store.settings(),
        quotaSoftBytes: store.usedBytes(),
      })
    );
    const storedCard = store.getCards([cardId]).get(cardId)?.card;
    const storedEvent = store.getEvents([eventId], OWNER).get(eventId)?.event;

    const refusals = [
      () => store.createCard({ addressBookIds: books, card: card("Bo") }),
      () => store.createEvent({ calendarId, event: event("B") }, OWNER),
      () =>
        store.replaceCard(cardId, {
          addressBookIds: books,
          card: { ...storedCard, notes: { n: { note: `${LONG}y` } } },
        }),
      () =>
        store.replaceEvent(
          eventId,
          { calendarId, event: { ...storedEvent, description: `${LONG}y` } },
          OWNER
        ),
    ];
    for (const write of refusals) {
      expect(run(write)).toMatchObject({ error: { _tag: "overQuota" } });
    }
    expect(store.listCardIds()).toEqual([cardId]);

    run(() =>
      store
        .replaceCard(cardId, {
          addressBookIds: books,
          card: { ...storedCard, notes: {} },
        })
        .unwrap()
    );
    run(() =>
      store
        .replaceEvent(
          eventId,
          { calendarId, event: { ...storedEvent, description: "short" } },
          OWNER
        )
        .unwrap()
    );
    run(() => store.destroyCard(cardId).unwrap());
    run(() => store.destroyEvent(eventId, OWNER).unwrap());
  });

  test("a call's check reads the limit and usage once, at its first addition, and counts the call's octets in memory", () => {
    const { db, run, store } = writer(1000);
    const books = [String(store.listAddressBooks()[0]?.id)];
    const first = run(
      () =>
        store.createCard({ addressBookIds: books, card: card("Ann") }).unwrap()
          .id
    );
    const size = Number(
      db.exec<{ size: number }>("SELECT size FROM cards")[0]?.size
    );
    // Room for two more cards of this size, not three.
    run(() =>
      store.writeSettings({
        ...store.settings(),
        quotaSoftBytes: store.usedBytes() + 2 * size + size / 2,
      })
    );
    const exec = vi.spyOn(db, "exec");
    const reads = () =>
      exec.mock.calls.filter(([query]) => query.includes("quotaSoftBytes"))
        .length;
    const quota = store.contentQuota();
    // A replacement that adds no octets reads nothing.
    const stored = store.getCards([first]).get(first);
    run(() =>
      store
        .replaceCard(
          first,
          { addressBookIds: books, card: stored?.card ?? {} },
          quota
        )
        .unwrap()
    );
    expect(reads()).toBe(0);
    const made = ["Bea", "Cy", "Di"].map((name) =>
      run(() =>
        store.createCard({ addressBookIds: books, card: card(name) }, quota)
      )
    );
    expect(made.map((result) => result.isOk())).toEqual([true, true, false]);
    expect(reads()).toBe(1);
  });
});
