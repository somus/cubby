// What Sieve keeps between runs (ADR 0026): duplicate ids by hash until they expire, and the
// notifications of the last hour.
import { describe, expect, test } from "vitest";

import { NOTIFY_HOURLY_CAP } from "../src/mail/sieve-policy";
import { DAY, setup } from "./helpers";

const HOUR = 3_600_000;

describe("Sieve notifications", () => {
  test(`take at most ${NOTIFY_HOURLY_CAP} an hour, and the prune forgets those past it`, () => {
    const { clock, db, store } = setup();
    for (let i = 0; i < NOTIFY_HOURLY_CAP; i += 1) {
      expect(store.claimNotification(clock.now + i)).toBe(true);
    }
    expect(store.claimNotification(clock.now + 60_000)).toBe(false);
    const rows = () =>
      db.exec<{ n: number }>("SELECT count(*) AS n FROM sieve_notified")[0]?.n;
    expect(rows()).toBe(NOTIFY_HOURLY_CAP);
    // The first left the window an hour after it was taken.
    expect(store.claimNotification(clock.now + HOUR + 1)).toBe(true);
    store.pruneSieveState(clock.now + 2 * HOUR);
    expect(rows()).toBe(1);
  });
});

describe("Sieve duplicate records", () => {
  test("answer seen until they expire, and a later record replaces the expiry", () => {
    const { clock, counter, sound, store } = setup();
    const before = counter();
    expect(store.duplicateSeen("h1")).toBe(false);
    store.recordDuplicates([{ expiresAt: clock.now + DAY, idHash: "h1" }]);
    expect(store.duplicateSeen("h1")).toBe(true);
    expect(store.duplicateSeen("h2")).toBe(false);
    expect(store.duplicateSeen("h1", clock.now + DAY)).toBe(false);
    store.recordDuplicates([{ expiresAt: clock.now + 3 * DAY, idHash: "h1" }]);
    expect(store.duplicateSeen("h1", clock.now + 2 * DAY)).toBe(true);
    // Nothing a client sees moved.
    expect(counter()).toBe(before);
    sound();
  });

  test("are pruned once expired, and only then", () => {
    const { clock, db, store } = setup();
    store.recordDuplicates([
      { expiresAt: clock.now + DAY, idHash: "a" },
      { expiresAt: clock.now + 2 * DAY, idHash: "b" },
    ]);
    store.pruneSieveState(clock.now + DAY);
    expect(
      db.exec<{ idHash: string }>("SELECT idHash FROM sieve_duplicates")
    ).toEqual([{ idHash: "b" }]);
  });

  test("of 10,000 unique ids leave nothing once their window has passed", () => {
    const { clock, db, store } = setup();
    for (let i = 0; i < 10_000; i += 1) {
      store.recordDuplicates([
        { expiresAt: clock.now + 7 * DAY, idHash: `u${i}` },
      ]);
    }
    store.pruneSieveState(clock.now + 30 * DAY);
    expect(db.exec("SELECT count(*) AS n FROM sieve_duplicates")).toEqual([
      { n: 0 },
    ]);
  });
});
