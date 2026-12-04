// Every store migration from v5 on, each counted on its own at design scale inside workerd: one
// Account of 250k Emails, 25k Contact cards with photos and 50k calendar events, seeded as the versions it passes need
// and migrated one version at a time through a counting Db. A migration runs at the first wake
// after a deploy, in one request, so each one released from now on must stay within the counted
// budget of migration-budget.ts (ADR 0052). Opt-in (vitest.bench.config.ts).
/* oxlint-disable no-await-in-loop -- seeding and migrating are sliced across calls */
import { env, runInDurableObject } from "cloudflare:test";
import { expect, test } from "vitest";

import { MAX_EVENTS } from "../../src/calendars/calendar-events";
import { MAX_CARDS } from "../../src/contacts/cards";
import { LATEST_SCHEMA_VERSION, migrate } from "../../src/core/migrations";
import { AccountStore } from "../../src/store";
import { benchResult } from "./bench-report";
import { observe } from "./email-update-fixture";
import { MIGRATION_WORK, OVER_BUDGET, workOf } from "./migration-budget";
import type { BenchDO } from "./worker";

const EMAILS = Number(env.V8_BENCH_EMAILS ?? 250_000);
const SLICE = 50_000;
const HEADER = "X-Pad: ".padEnd(600, "x");

/**
 * Emails at v7, three per Thread, all in the All Mail Mailbox v8 drops: two in ten in the Inbox as
 * well, seven in ten `$seen`, one in a hundred a `$draft`.
 */
const seedEmails = (instance: BenchDO, from: number, to: number) => {
  const { db } = instance;
  db.transaction(() => {
    db.run(
      `WITH RECURSIVE n(i) AS (SELECT CAST(? AS INTEGER) UNION ALL SELECT i + 1 FROM n WHERE i < ?)
       INSERT INTO emails (id, blobHash, size, receivedAt, subject, normalizedSubject, subjectSortKey,
         fromSortKey, toSortKey, messageId, preview, hasAttachment, fromJson, toJson, ccJson, bccJson,
         replyToJson, inReplyToJson, referencesJson, recipientsJson, threadId, headerBlock,
         headerTruncated, bodyStructureJson, textBodyParts, htmlBodyParts, createdChange, updatedChange)
       SELECT i, printf('%064d', i), 4000, 1790000000000 + i * 1000, 'Subject ' || (i / 3),
         'subject ' || (i / 3), 'subject ' || (i / 3), 'sender@example.com', 'me@example.org',
         'm' || i || '@example.com', substr(?, 1, 200), 0,
         '[{"name":"Sender","email":"sender@example.com"}]', '[{"name":null,"email":"me@example.org"}]',
         '[]', '[]', '[]', '[]', '[]', '["me@example.org"]', i / 3 + 1, ?, 0,
         '{"partId":"1","type":"text/plain","size":3000}', '["1"]', '[]', 1, 1
       FROM n`,
      from,
      to,
      HEADER,
      HEADER
    );
    db.run(
      `INSERT OR IGNORE INTO threads (id, createdChange)
       SELECT DISTINCT threadId, 1 FROM emails WHERE id BETWEEN ? AND ?`,
      from,
      to
    );
    db.run(
      `INSERT INTO memberships (emailId, mailboxId, uid, deleted, addedChange)
       SELECT id, (SELECT id FROM mailboxes WHERE role = 'all'), id, 0, 1
       FROM emails WHERE id BETWEEN ? AND ?
       UNION ALL
       SELECT id, (SELECT id FROM mailboxes WHERE role = 'inbox'), id, 0, 1
       FROM emails WHERE id BETWEEN ? AND ? AND id % 10 >= 8`,
      from,
      to,
      from,
      to
    );
    db.run(
      `INSERT INTO keywords (emailId, keyword)
       SELECT id, '$seen' FROM emails WHERE id BETWEEN ? AND ? AND id % 10 < 7
       UNION ALL
       SELECT id, '$draft' FROM emails WHERE id BETWEEN ? AND ? AND id % 100 = 99`,
      from,
      to,
      from,
      to
    );
  });
};

/** At v16: a User's own `$seen` of every Email, every other one read; a retired viewer's of 50k. */
const seedOwnSeen = (instance: BenchDO, from: number, to: number) => {
  instance.db.run(
    `INSERT INTO user_seen (emailId, viewerId, seen, changeId)
     SELECT id, (SELECT viewerId FROM seen_viewers WHERE userId = 'user'), id % 2, 1
     FROM emails WHERE id BETWEEN ? AND ?
     UNION ALL
     SELECT id, (SELECT viewerId FROM seen_viewers WHERE userId = 'old'), 1, 1
     FROM emails WHERE id BETWEEN ? AND ? AND id <= 50000`,
    from,
    to,
    from,
    to
  );
};

// A 3,000-octet photo, so 25k cards of about 4.2 KB stay under the 128 MiB of card JSON an Account
// holds (MAX_CARDS_BYTES): every card v19 and v21 read, at the most there can be.
const PHOTO = `data:image/jpeg;base64,${btoa(
  String.fromCodePoint(
    0xff,
    0xd8,
    0xff,
    ...Array.from({ length: 2997 }, (_, i) => i % 256)
  )
)}`;

/** At v17: cards with a photo each in the default book. */
const seedCards = (instance: BenchDO, from: number, to: number) => {
  instance.db.run(
    `WITH RECURSIVE n(i) AS (SELECT CAST(? AS INTEGER) UNION ALL SELECT i + 1 FROM n WHERE i < ?),
     j(i, json) AS (SELECT i, '{"uid":"urn:uuid:card-' || i || '","name":{"full":"Given' || i
       || ' Smith"},"emails":{"e1":{"address":"person' || i || '@example.com"}},'
       || '"media":{"p":{"kind":"photo","uri":"' || ? || '"}}}' FROM n)
     INSERT INTO cards (id, uid, kind, created, updated, searchText, cardJson, size,
       createdChange, updatedChange)
     SELECT i, 'urn:uuid:card-' || i, 'individual', 1790000000000, 1790000000000,
       'given' || i || ' smith', json, length(CAST(json AS BLOB)), 1, 1 FROM j`,
    from,
    to,
    PHOTO
  );
  instance.db.run(
    `INSERT INTO card_books (bookId, cardId)
     SELECT (SELECT id FROM address_books WHERE isDefault = 1), id FROM cards WHERE id >= ?`,
    from
  );
};

/**
 * At v20: one-hour events in the default Calendar, a day apart, each with a title, a location and a
 * participant, about 400 octets of JSON.
 */
const seedEvents = (instance: BenchDO, from: number, to: number) => {
  instance.db.run(
    `WITH RECURSIVE n(i) AS (SELECT CAST(? AS INTEGER) UNION ALL SELECT i + 1 FROM n WHERE i < ?),
     j(i, start, json) AS (SELECT i, 1790000000000 + i * 86400000, '{"@type":"Event","uid":"urn:uuid:event-'
       || i || '","title":"Meeting ' || i || '","start":"2026-10-01T10:00:00","duration":"PT1H",'
       || '"timeZone":"Europe/Paris","locations":{"l1":{"name":"Room ' || i || '"}},'
       || '"participants":{"p1":{"calendarAddress":"mailto:person' || i
       || '@example.com","roles":{"attendee":true}}}}' FROM n)
     INSERT INTO calendar_events (id, uid, calendarId, privacy, startUtc, floating, spanStart, spanEnd,
       created, updated, searchText, eventJson, size, createdChange, updatedChange)
     SELECT i, 'urn:uuid:event-' || i, (SELECT id FROM calendars WHERE isDefault = 1), 'public', start,
       0, start, start + 3600000, 1790000000000, 1790000000000, 'meeting ' || i || ' room ' || i, json,
       length(CAST(json AS BLOB)), 1, 1 FROM j`,
    from,
    to
  );
};

/** Calls `seed` over `[1, total]` a slice a call, so no call holds one large transaction. */
const sliced = async (
  stub: DurableObjectStub<BenchDO>,
  total: number,
  slice: number,
  seed: (instance: BenchDO, from: number, to: number) => void
) => {
  for (let from = 1; from <= total; from += slice) {
    await runInDurableObject(stub, (instance: BenchDO) =>
      seed(instance, from, Math.min(from + slice - 1, total))
    );
  }
};

/**
 * What to seed once the store reaches a version, before the next one migrates. Seeded at design
 * scale: emails, threads, memberships, keywords and mailboxes (v7), seen_viewers and user_seen
 * (v16), cards and card_books (v17), calendar_events (v20); v8 writes changes and tombstones for
 * every Email. A new
 * migration that reads or rewrites another table adds a seed of it here first (ADR 0052).
 */
const SEEDS: Record<
  number,
  (stub: DurableObjectStub<BenchDO>) => Promise<void>
> = {
  16: async (stub) => {
    await runInDurableObject(stub, (instance: BenchDO) => {
      instance.db.run(
        "INSERT INTO seen_viewers (userId, retired) VALUES ('old', 1), ('user', 0)"
      );
    });
    await sliced(stub, EMAILS, SLICE, seedOwnSeen);
  },
  17: (stub) => sliced(stub, MAX_CARDS, 5000, seedCards),
  20: (stub) => sliced(stub, MAX_EVENTS, 10_000, seedEvents),
};

test(`every migration from v5 on ${EMAILS} Emails, ${MAX_CARDS} cards and ${MAX_EVENTS} events`, async () => {
  const stub = env.BENCH.get(env.BENCH.idFromName(`migrations-${EMAILS}`));
  await runInDurableObject(stub, (instance: BenchDO) => {
    expect(instance.schemaVersion).toBe(7);
    new AccountStore(instance.db).initialize("bench");
    instance.db.run(
      `INSERT INTO mailboxes (name, role, sortOrder, isSubscribed, uidValidity, uidNext, createdChange, updatedChange)
       VALUES ('All Mail', 'all', 7, 1, 1, ?, 1, 1)`,
      EMAILS + 1
    );
  });
  await sliced(stub, EMAILS, SLICE, seedEmails);
  // v5 to v7 rewrite no column v7 added, so a store seeded at v7 and set back to v4 runs them as
  // a v4 store of the same Emails would.
  await runInDurableObject(stub, (instance: BenchDO) => {
    instance.db.run("UPDATE meta SET value = 4 WHERE key = 'schema_version'");
  });
  const over: string[] = [];
  for (let version = 5; version <= LATEST_SCHEMA_VERSION; version += 1) {
    const start = Date.now();
    const counts = await runInDurableObject(
      stub,
      (_instance: BenchDO, state) => {
        const measured = observe(state.storage);
        expect(migrate(measured.db, version)).toBe(version);
        return measured.counts();
      }
    );
    // Time advances inside a Durable Object only across I/O, so it is read outside.
    benchResult(`store migration v${version}, ${EMAILS} Emails`, {
      ms: Date.now() - start,
      rowsRead: counts.rowsRead,
      rowsWritten: counts.rowsWritten,
      statements: counts.statements,
    });
    const work = workOf(counts);
    if (work > MIGRATION_WORK && !OVER_BUDGET.has(version)) {
      over.push(`v${version}: ${work} units`);
    }
    await SEEDS[version]?.(stub);
  }
  expect(over).toEqual([]);
});
