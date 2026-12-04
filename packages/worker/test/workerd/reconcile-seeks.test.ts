import { durableObjectDb } from "@cubby/sql/durable-object";
/// <reference types="@cloudflare/vitest-plugin/types" />
/* oxlint-disable no-await-in-loop -- reconcile continuations are intentionally sequential */
import { AccountStore } from "@cubby/store";
import { env, runInDurableObject } from "cloudflare:test";
import { expect, test } from "vitest";

import { reconcileSlice } from "../../src/account/reconcile";
import type {
  ReconcileReport,
  ReconcileState,
} from "../../src/account/reconcile";
import type { Env } from "../../src/env";
import {
  listingBucket,
  observeDb,
  RECONCILE_ACCOUNT,
  RECONCILE_NOW,
  rootHash,
  seedReconcileRoots,
  seedReconcileSubprefixes,
  traceTotals,
} from "./reconcile-fixture";

const bindings = env as unknown as Env;
const PAGE = 1000;
const rootPage = (from: number, count = PAGE) =>
  Array.from({ length: count }, (_, offset) => rootHash(from + offset));

test("head, middle, end and subprefix boundaries seek by owner key", async () => {
  const stub = bindings.ACCOUNT.get(
    bindings.ACCOUNT.idFromName("reconcile-seek-pages")
  );
  await runInDurableObject(stub, async (_instance, state) => {
    const raw = durableObjectDb(state.storage);
    new AccountStore(raw).initialize(RECONCILE_ACCOUNT);
    seedReconcileRoots(raw, 0, 40_000);
    seedReconcileSubprefixes(raw, 2000, 2000);
    const observed = observeDb(raw, state.storage.sql);
    const measure = async (
      suffixes: string[],
      truncated: boolean,
      reconcileState: ReconcileState
    ) => {
      observed.trace.length = 0;
      const result = await reconcileSlice(
        observed.db,
        listingBucket(suffixes, truncated),
        RECONCILE_ACCOUNT,
        reconcileState,
        RECONCILE_NOW,
        PAGE
      );
      const totals = traceTotals(observed.trace);
      expect(totals.statements).toBeLessThanOrEqual(3);
      expect(totals.returnedRows).toBeLessThanOrEqual(PAGE);
      expect(totals.rowsRead).toBeLessThan(4 * PAGE);
      expect(observed.trace.every((entry) => entry.returnedRows <= PAGE)).toBe(
        true
      );
      return result;
    };
    await measure(rootPage(0), true, {});
    await measure(rootPage(19_500), true, {
      after: rootHash(19_499),
      cursor: "middle",
    });
    const last = await measure(rootPage(39_000), false, {
      after: rootHash(38_999),
      cursor: "last",
    });
    expect(last.done).toBe(false);
    if (!last.done) {
      expect(last.state.sqlOnly).toBe(true);
      expect(last.state.after).toBe(rootHash(39_999));
    }

    await measure(
      [
        ...rootPage(39_990, 10),
        ...Array.from(
          { length: 990 },
          (_, i) => `share/${String(i).padStart(8, "0")}`
        ),
      ],
      true,
      { after: rootHash(39_989), cursor: "blob-share" }
    );
    await measure(
      [
        ...Array.from(
          { length: 10 },
          (_, i) => `share/${String(1990 + i).padStart(8, "0")}`
        ),
        ...Array.from(
          { length: 990 },
          (_, i) => `up/${String(i).padStart(8, "0")}`
        ),
      ],
      true,
      { after: "share/00001989", cursor: "share-upload" }
    );
  });
});

test("an empty R2 listing drains many SQL-only objects in bounded slices", async () => {
  const stub = bindings.ACCOUNT.get(
    bindings.ACCOUNT.idFromName("reconcile-sql-only-tail")
  );
  const report = await runInDurableObject(stub, async (_instance, state) => {
    const raw = durableObjectDb(state.storage);
    new AccountStore(raw).initialize(RECONCILE_ACCOUNT);
    seedReconcileRoots(raw, 0, 20_000);
    seedReconcileSubprefixes(raw, 1200, 1200);
    const observed = observeDb(raw, state.storage.sql);
    let result = await reconcileSlice(
      observed.db,
      listingBucket([], false),
      RECONCILE_ACCOUNT,
      {},
      RECONCILE_NOW,
      PAGE
    );
    expect(result.done).toBe(false);
    if (result.done) {
      throw new Error("empty listing materialised the whole SQL tail");
    }
    expect(result.state.sqlOnly).toBe(true);

    for (let slices = 0; slices < 100; slices += 1) {
      observed.trace.length = 0;
      result = await reconcileSlice(
        observed.db,
        listingBucket([], false),
        RECONCILE_ACCOUNT,
        result.state,
        RECONCILE_NOW,
        PAGE
      );
      const totals = traceTotals(observed.trace);
      expect(totals.statements).toBeLessThanOrEqual(4);
      expect(totals.returnedRows).toBeLessThanOrEqual(4 * PAGE);
      expect(totals.rowsRead).toBeLessThan(8 * PAGE);
      expect(observed.trace.every((entry) => entry.returnedRows <= PAGE)).toBe(
        true
      );
      if (result.done) {
        return result.report;
      }
    }
    throw new Error("SQL-only reconcile did not finish in 100 slices");
  });

  expect(report).toEqual<ReconcileReport>({
    missing: { blob: 20_000, share: 1200, upload: 1200 },
    orphans: { blob: 0, share: 0, upload: 0 },
  });
});
