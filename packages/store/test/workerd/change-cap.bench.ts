// The shared Change cap under Own state (sharing design 1.13): a Shared Account whose 20 Users each
// write their own values while the team writes shared ones, for 800 hours under the production
// limits (100,000 rows, 30 days), then how much of what is retained is one User's own Changes, by
// type, and how many hours of history it spans; and the same team with no own writes, for the span
// they cost. The mix is an assumption, stated in WORKLOADS; the result follows from it, so the bench
// reports, never fails.
// Opt-in: bunx vitest run --config packages/store/vitest.bench.config.ts change-cap
import type { Db } from "@cubby/sql";
import { durableObjectDb } from "@cubby/sql/durable-object";
import { env, runInDurableObject } from "cloudflare:test";
import { expect, test } from "vitest";

import { AccountStore } from "../../src/store";
import { record } from "../fixtures";
import { benchNote } from "./bench-report";
import type { AccountDO } from "./worker";

const USERS = Array.from({ length: 20 }, (_, i) => `user-${i}`);
const HISTORY = 100_000;
const HOUR = 3_600_000;
/** The production history age limit (StoreOptions.historyMaxAgeMs's default). */
const MAX_AGE = 30 * 24 * HOUR;
/** Past the age limit, so the history reaches its steady state. */
const HOURS = 800;

/** One hour of a team's work: what the team writes for everyone, and what each User writes alone. */
interface Workload {
  /** Emails delivered, each a few Changes every User sees. */
  deliveries: number;
  /** Events the team creates or changes. */
  sharedEvents: number;
  /** Of the hour's new Emails, how many each User marks read for themselves (ADR 0024). */
  seenEach: number;
  /** Own per-user event values each User writes (JMAP Calendars 5.4), such as an alert. */
  ownEventsEach: number;
  /** One User in this many changes their own value of a Calendar each hour (4.3). */
  ownCalendarEvery: number;
  /** Contact cards the owner writes an hour, in the book shared with every User (ADR 0031). */
  sharedCards?: number;
  /** One sharee in this many changes their own `isSubscribed` of the shared book each hour. */
  ownBookEvery?: number;
}

const WORKLOADS: Record<string, Workload> = {
  "a team calendar, no mail read": {
    deliveries: 0,
    ownCalendarEvery: 10,
    ownEventsEach: 1,
    seenEach: 0,
    sharedEvents: 4,
  },
  "a team inbox and calendar, every User reading the mail": {
    deliveries: 6,
    ownCalendarEvery: 10,
    ownEventsEach: 1,
    seenEach: 6,
    sharedEvents: 4,
  },
  "an Address book shared with every User, each subscribing in turn": {
    deliveries: 0,
    ownBookEvery: 10,
    ownCalendarEvery: Number.POSITIVE_INFINITY,
    ownEventsEach: 0,
    seenEach: 0,
    sharedCards: 4,
    sharedEvents: 0,
  },
};

interface Hour {
  store: AccountStore;
  calendarId: string;
  bookId: string;
  /** Every event made so far, by id. */
  events: string[];
  hour: number;
  load: Workload;
}

/** The team's shared writes of an hour: deliveries, and events made or renamed. Returns the Emails. */
const teamHour = ({ store, calendarId, bookId, events, hour, load }: Hour) => {
  for (let i = 0; i < (load.sharedCards ?? 0); i += 1) {
    store
      .createCard({
        addressBookIds: [bookId],
        card: {
          "@type": "Card",
          name: { full: `Card ${hour}-${i}` },
          uid: `urn:uuid:card-${hour}-${i}`,
          version: "1.0",
        },
      })
      .unwrap();
  }
  const mail = Array.from(
    { length: load.deliveries },
    (_, i) =>
      store
        .deliver(record({ blobHash: `h${hour}-${i}` }), {
          keywords: [],
          mailboxIds: [store.mailboxIdByRole("inbox")],
        })
        .unwrap().emailId
  );
  for (let i = 0; i < load.sharedEvents; i += 1) {
    const existing = events[(hour * 7 + i) % Math.max(events.length, 1)];
    if (i % 2 === 0 || existing === undefined) {
      const event = { start: "2026-10-05T09:00:00", title: `Event ${hour}` };
      const made = store.createEvent(
        { calendarId, event },
        { owner: false, userId: USERS[i % USERS.length] ?? "" }
      );
      events.push(made.unwrap().id);
    } else {
      const viewer = { owner: true } as const;
      const current = store.getEvents([existing], viewer).get(existing);
      store.replaceEvent(
        existing,
        { calendarId, event: { ...current?.event, title: `Changed ${hour}` } },
        viewer
      );
    }
  }
  return mail;
};

/** One User's own writes of an hour: their `$seen`, an event's keywords, a Calendar's sortOrder. */
const userHour = (
  { store, calendarId, bookId, events, hour, load }: Hour,
  userId: string,
  u: number,
  mail: readonly string[]
) => {
  if (load.ownBookEvery !== undefined && (hour + u) % load.ownBookEvery === 0) {
    store
      .subscribeAddressBook(
        bookId,
        { principalId: `principal-${userId}`, userId },
        Math.floor(hour / load.ownBookEvery) % 2 === 0
      )
      .unwrap();
  }
  for (const emailId of mail.slice(0, load.seenEach)) {
    store.updateEmail(emailId, { addKeywords: ["$seen"] }, "jmap", userId);
  }
  const viewer = { owner: false, userId } as const;
  for (let i = 0; i < load.ownEventsEach; i += 1) {
    const id = events[(hour + u + i) % events.length] ?? "";
    const current = store.getEvents([id], viewer).get(id);
    if (current) {
      const event = { ...current.event, keywords: { [`seen-${hour}`]: true } };
      store.replaceEvent(id, { calendarId, event }, viewer);
    }
  }
  if (events.length > 0 && (hour + u) % load.ownCalendarEvery === 0) {
    store.updateCalendar(calendarId, { sortOrder: hour % 100 }, userId);
  }
};

/**
 * The retained Changes by type and whether one User alone sees them, the own shares, and the hours
 * the shared history (every User's, the owner's included) and the own-state history (from v30 on
 * their own cap, ADR 0033) each span back from `now`.
 */
const report = (db: Db, name: string, now: number) => {
  const rows = db.exec<{ type: string; own: number; n: number }>(
    `SELECT type, 0 AS own, count(*) AS n FROM changes GROUP BY type
     UNION ALL SELECT type, 1 AS own, count(*) AS n FROM own_changes GROUP BY type
     ORDER BY type, own`
  );
  const [span] = db.exec<{ shared: number | null; own: number | null }>(
    "SELECT (SELECT min(at) FROM changes) AS shared, (SELECT min(at) FROM own_changes) AS own"
  );
  const total = rows.reduce((sum, r) => sum + r.n, 0);
  const own = rows.filter((r) => r.own === 1);
  const share = (list: typeof rows) =>
    `${((100 * list.reduce((sum, r) => sum + r.n, 0)) / total).toFixed(1)}%`;
  const hours = (at: number | null | undefined) =>
    Math.round((now - (at ?? now)) / HOUR);
  benchNote("CHANGE_CAP", {
    byType: Object.fromEntries(
      rows.map((r) => [`${r.type}${r.own === 1 ? " (own)" : ""}`, r.n])
    ),
    calendarOwnShare: share(own.filter((r) => r.type.startsWith("Calendar"))),
    name,
    ownShare: share(own),
    ownSpanHours: hours(span?.own),
    retained: total,
    spanHours: hours(span?.shared),
  });
  return total;
};

test.each(
  Object.entries(WORKLOADS).flatMap(([name, load]) => [
    [name, load, true] as const,
    [`${name}, no own writes`, load, false] as const,
  ])
)("Own state in a 100k, 30-day history: %s", async (name, load, ownWrites) => {
  await runInDurableObject(
    env.ACCOUNT.get(env.ACCOUNT.idFromName(`change-cap-${name}`)),
    (_instance: AccountDO, state) => {
      const clock = { now: Date.parse("2026-10-01T00:00:00Z") };
      const db = durableObjectDb(state.storage);
      const store = new AccountStore(db, {
        historyMaxAgeMs: MAX_AGE,
        historyMaxRows: HISTORY,
        now: () => clock.now,
        ownChangeMaxRows: HISTORY,
      });
      store.initialize(name);
      const calendarId = String(store.listCalendars()[0]?.id);
      const bookId = String(store.listAddressBooks()[0]?.id);
      if (load.sharedCards !== undefined) {
        store
          .setAddressBookShares(
            bookId,
            USERS.map((userId) => ({
              letters: "lr",
              principalId: `principal-${userId}`,
            })),
            {
              actor: {
                credential: null,
                operator: true,
                principalId: null,
                role: null,
                userId: null,
              },
              targets: new Map(
                USERS.map((userId) => [`principal-${userId}`, { userId }])
              ),
            }
          )
          .unwrap();
      }
      const events: string[] = [];
      for (let hour = 1; hour <= HOURS; hour += 1) {
        clock.now += HOUR;
        const at = { bookId, calendarId, events, hour, load, store };
        const mail = teamHour(at);
        for (const [u, userId] of USERS.entries()) {
          if (ownWrites) {
            userHour(at, userId, u, mail);
          }
        }
        store.pruneHistory(clock.now);
      }
      // Each log keeps its own cap: the shared Changes and the own ones.
      expect(report(db, name, clock.now)).toBeLessThanOrEqual(
        2 * (HISTORY + 1000)
      );
    }
  );
});
