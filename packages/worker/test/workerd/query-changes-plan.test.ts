import { stateOf } from "@cubby/jmap";
import { durableObjectDb } from "@cubby/sql/durable-object";
/// <reference types="@cloudflare/vitest-plugin/types" />
/* oxlint-disable no-await-in-loop -- compare each shape's measured read budget separately */
import { AccountStore } from "@cubby/store";
import type { SqlValue } from "@cubby/store";
import { env, runInDurableObject } from "cloudflare:test";
import { expect, test } from "vitest";

import type { Env } from "../../src/env";
import { finishMailboxSeed, seedMailboxEmails } from "./mailbox-query-fixture";
import { queryChanges, recordChanges } from "./query-changes-fixture";
import { observeDb, traceTotals } from "./reconcile-fixture";

const bindings = env as unknown as Env;

test.each([2000, 20_000])(
  "no-change queryChanges has a fixed read budget at %i Emails",
  async (total) => {
    const stub = bindings.ACCOUNT.get(
      bindings.ACCOUNT.idFromName(`query-changes-plan-${total}`)
    );
    await runInDurableObject(stub, async (_instance, state) => {
      const db = durableObjectDb(state.storage);
      const store = new AccountStore(db);
      store.initialize("query-changes");
      seedMailboxEmails(db, 1, total);
      finishMailboxSeed(db);
      const sinceQueryState = stateOf(store, "Email");
      const observed = observeDb(db, state.storage.sql);
      observed.db.iterate = () => {
        throw new Error("an empty touched set must not open a result cursor");
      };
      for (const filter of [
        null,
        { inMailbox: store.mailboxIdByRole("inbox") },
        { header: ["X-Pad"] },
      ]) {
        for (const collapseThreads of [false, true]) {
          observed.trace.length = 0;
          expect(
            await queryChanges(observed.db, {
              calculateTotal: false,
              collapseThreads,
              filter,
              sinceQueryState,
            })
          ).toEqual({
            accountId: "query-changes",
            added: [],
            newQueryState: sinceQueryState,
            oldQueryState: sinceQueryState,
            removed: [],
          });
          const measured = traceTotals(observed.trace);
          expect(measured.statements).toBeLessThanOrEqual(13);
          expect(measured.returnedRows).toBeLessThanOrEqual(12);
          expect(measured.rowsRead).toBeLessThanOrEqual(13);
          expect(
            observed.trace.some(({ query }) => /\bFROM emails\b/u.test(query))
          ).toBe(false);
        }
      }
    });
  }
);

const STREAM_CASES = [2000, 20_000].flatMap((total) =>
  [1, 50].flatMap((changed) =>
    [false, true].flatMap((collapseThreads) =>
      [false, true].flatMap((calculateTotal) =>
        [false, true].map((header) => ({
          calculateTotal,
          changed,
          collapseThreads,
          header,
          total,
        }))
      )
    )
  )
);

/** The fixture's dates increase with id, with three consecutive Emails in each Thread. */
const expectedAdditions = (
  ids: number[],
  total: number,
  collapseThreads: boolean
) => {
  const representatives = collapseThreads
    ? [...new Set(ids.map((id) => Math.floor(id / 3) * 3 + 2))]
    : ids;
  return representatives.toReversed().map((id) => ({
    id: String(id),
    index: collapseThreads
      ? Math.floor(total / 3) - Math.floor(id / 3)
      : total - id,
  }));
};

test.each(STREAM_CASES)(
  "bounds retained candidates: total=$total changed=$changed collapse=$collapseThreads header=$header calculateTotal=$calculateTotal",
  async (shape) => {
    const { total, changed, collapseThreads, header, calculateTotal } = shape;
    const stub = bindings.ACCOUNT.get(
      bindings.ACCOUNT.idFromName(
        `query-changes-stream-plan-${JSON.stringify(shape)}`
      )
    );
    await runInDurableObject(stub, async (_instance, state) => {
      const db = durableObjectDb(state.storage);
      new AccountStore(db).initialize("query-changes");
      seedMailboxEmails(db, 1, total);
      finishMailboxSeed(db);
      const ids = Array.from({ length: changed }, (_, i) => total / 2 + 1 + i);
      const sinceQueryState = recordChanges(db, ids);
      const observed = observeDb(db, state.storage.sql);
      let maxMaterializedRows = 0;
      let stepped = 0;
      const { exec } = observed.db;
      observed.db.exec = <T>(sql: string, ...params: SqlValue[]): T[] => {
        const rows = exec<T>(sql, ...params);
        maxMaterializedRows = Math.max(maxMaterializedRows, rows.length);
        return rows;
      };
      observed.db.iterate = function* iterate<T>(
        sql: string,
        ...params: SqlValue[]
      ): Generator<T> {
        for (const row of db.iterate<T>(sql, ...params)) {
          stepped += 1;
          yield row;
        }
      };
      observed.db.iterateRaw = function* iterateRaw<T extends SqlValue[]>(
        sql: string,
        ...params: SqlValue[]
      ): Generator<T> {
        for (const row of db.iterateRaw<T>(sql, ...params)) {
          stepped += 1;
          yield row;
        }
      };
      // Memory, not the search budget, is measured here: 20k header blocks spend it (ADR 0048).
      const result = await queryChanges(
        observed.db,
        {
          calculateTotal,
          collapseThreads,
          filter: header ? { header: ["X-Pad"] } : null,
          sinceQueryState,
          upToId: String(total),
        },
        { pages: Infinity }
      );
      expect(result.added).toEqual(
        expectedAdditions(ids, total, collapseThreads)
      );
      const expectedTotal = collapseThreads ? Math.floor(total / 3) + 1 : total;
      expect(result.total).toBe(calculateTotal ? expectedTotal : undefined);
      expect(maxMaterializedRows).toBeLessThanOrEqual(
        Math.max(32, changed + 4)
      );
      if (calculateTotal || collapseThreads) {
        // Non-representative siblings remain absent, so collapse must reach the end.
        expect(stepped).toBe(total);
      } else {
        expect(stepped).toBeGreaterThanOrEqual(total / 2);
        expect(stepped).toBeLessThanOrEqual(total / 2 + 31);
      }
      expect(
        observed.trace.filter(({ query }) => query.includes("max(threadId)"))
      ).toHaveLength(Number(collapseThreads && total === 20_000));
    });
  }
);
