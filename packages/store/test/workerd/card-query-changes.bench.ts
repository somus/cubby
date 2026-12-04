// ContactCard/queryChanges after one change with a name sort reads the query until it meets the
// changed card (packages/jmap/src/mail/paging.ts `queryChanges`). This steps cardQueryIds as it does,
// to a card near the middle of the order and to the end (an absent id or a total), and as
// ContactCard/query's first page of 50 does, unfiltered and filtered by book, text or an updated
// range, at 1k, 10k and the 25k card limit, on a store moved back to v23 and again after migration v24 indexes the name
// sorts, and prints each plan and the migration's time. Opt-in:
// bunx vitest run --config packages/store/vitest.bench.config.ts card-query-changes
/* oxlint-disable no-console -- the plans and counts are the benchmark output */
import type { Db, SqlValue } from "@cubby/sql";
import { durableObjectDb } from "@cubby/sql/durable-object";
import { env, runInDurableObject } from "cloudflare:test";
import { expect, test } from "vitest";

import { cardQueryIds } from "../../src/contacts/card-query";
import type { CardFilter, CardSort } from "../../src/contacts/card-query";
import { MAX_CARDS } from "../../src/contacts/cards";
import { LATEST_SCHEMA_VERSION, migrate } from "../../src/core/migrations";
import { observe } from "./email-update-fixture";
import type { AccountDO } from "./worker";

/** `total` cards in the default book: 500 surnames, one card in 20 without one, ~1 KB of JSON each. */
const seed = (db: Db, total: number): number => {
  const [book] = db.exec<{ id: number }>(
    "SELECT id FROM address_books WHERE isDefault = 1"
  );
  db.transaction(() => {
    db.run(
      `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ?)
       INSERT INTO cards (id, uid, kind, created, updated, givenKey, surnameKey, surname2Key,
         searchText, cardJson, size, mediaBytes, createdChange, updatedChange)
       SELECT i, 'urn:uuid:card-' || i, 'individual', 1790000000000 + i, 1790000000000 + i,
         'given' || (i * 7919 % 997), iif(i % 20 = 0, NULL, 'surname' || (i * 104729 % 500)), NULL,
         ' GIVEN' || i || ' SURNAME' || i, '{"name":"' || printf('%.1000c', 'x') || '"}', 1000, 0, 1, 1
       FROM n`,
      total
    );
    db.run(
      "INSERT INTO card_books (bookId, cardId) SELECT ?, id FROM cards",
      book?.id ?? 0
    );
  });
  return book?.id ?? 0;
};

const SORTS: Record<string, CardSort[]> = {
  "surname asc": [{ isAscending: true, property: "name/surname" }],
  "surname desc": [{ isAscending: false, property: "name/surname" }],
};

const measure = (
  storage: DurableObjectStorage,
  label: string,
  filter: CardFilter | null,
  sort: CardSort[],
  target: string | number | null
) => {
  const { counts, db } = observe(storage);
  let position = 0;
  for (const id of cardQueryIds(db, filter, sort)) {
    position += 1;
    if (id === target || position === target) {
      break;
    }
  }
  const { rowsRead, statements } = counts();
  console.log(JSON.stringify({ label, position, rowsRead, statements }));
};

/** The plan of the statement cardQueryIds runs. */
const plan = (
  storage: DurableObjectStorage,
  filter: CardFilter | null,
  sort: CardSort[]
) => {
  const db = durableObjectDb(storage);
  const plans: string[][] = [];
  const explaining: Db = {
    ...db,
    iterate: <T>(sql: string, ...params: SqlValue[]): Iterable<T> => {
      plans.push(
        db
          .exec<{ detail: string }>(`EXPLAIN QUERY PLAN ${sql}`, ...params)
          .map((row) => row.detail)
      );
      return [];
    },
  };
  expect([...cardQueryIds(explaining, filter, sort)]).toEqual([]);
  return plans[0];
};

test.each([1000, 10_000, MAX_CARDS])(
  "ContactCard/queryChanges by name over %i cards",
  async (total) => {
    const stub = env.ACCOUNT.get(env.ACCOUNT.idFromName(`card-qc-${total}`));
    await runInDurableObject(stub, (instance: AccountDO, state) => {
      instance.store.initialize("card-query-changes");
      // Moved back to v23: without the name-sort indexes.
      for (const index of ["cards_given", "cards_surname", "cards_surname2"]) {
        instance.db.run(`DROP INDEX ${index}`);
      }
      instance.db.run(
        "UPDATE meta SET value = 23 WHERE key = 'schema_version'"
      );
      const book = seed(instance.db, total);
      const filters: Record<string, CardFilter | null> = {
        "in book": { inAddressBook: String(book) },
        "no filter": null,
        "text, a common word": { text: "given1" },
        "text, a rare word": { text: `given${total - 1}` },
        "updated after, 11 cards": {
          updatedAfter: 1_790_000_000_000 + total - 10,
        },
      };
      const middle = String(total / 2 + 1);
      const run = (stage: string) => {
        for (const [sortName, sort] of Object.entries(SORTS)) {
          for (const [filterName, filter] of Object.entries(filters)) {
            for (const [targetName, target] of [
              ["a first page of 50 (/query)", 50],
              ["to a middle card", middle],
              ["to the end", null],
            ] as const) {
              measure(
                state.storage,
                `${total} cards, ${stage}, ${sortName}, ${filterName}, ${targetName}`,
                filter,
                sort,
                target
              );
            }
          }
        }
        for (const [sortName, sort] of Object.entries(SORTS)) {
          for (const [filterName, filter] of Object.entries(filters)) {
            console.log(
              JSON.stringify({
                label: `${total} cards, ${stage}, ${sortName}, ${filterName}, plan`,
                plan: plan(state.storage, filter, sort),
              })
            );
          }
        }
      };
      run("v23");
      const { counts, db } = observe(state.storage);
      const start = performance.now();
      expect(migrate(db)).toBe(LATEST_SCHEMA_VERSION);
      console.log(
        JSON.stringify({
          label: `${total} cards: migration v24`,
          ms: Math.round(performance.now() - start),
          ...counts(),
        })
      );
      run("v24");
      expect(total).toBeGreaterThan(0);
    });
  }
);
