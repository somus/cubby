/// <reference types="@cloudflare/vitest-plugin/types" />
/* oxlint-disable no-await-in-loop, no-console -- opt-in workerd measurements are intentionally sequential */
import { durableObjectDb } from "@cubby/sql/durable-object";
import { env, runInDurableObject } from "cloudflare:test";
import { test } from "vitest";

import { reconcileSlice } from "../../src/account/reconcile";
import type { ReconcileState } from "../../src/account/reconcile";
import type { Env } from "../../src/env";
import { benchResult, benchSizes } from "./bench-report";
import {
  listingBucket,
  observeDb,
  RECONCILE_ACCOUNT,
  RECONCILE_NOW,
  rootHash,
  seedReconcileRoots,
  traceTotals,
} from "./reconcile-fixture";

const bindings = env as unknown as Env;
const PAGE = 1000;

test.each(benchSizes([250_000, 1_000_000]))(
  "reconcile seeks with %i roots",
  async (total) => {
    const stub = bindings.ACCOUNT.get(
      bindings.ACCOUNT.idFromName(`reconcile-bench-${total}`)
    );
    for (let from = 0; from < total; from += 50_000) {
      await runInDurableObject(stub, (_instance, state) => {
        seedReconcileRoots(
          durableObjectDb(state.storage),
          from,
          Math.min(50_000, total - from)
        );
      });
    }

    const measure = (
      scenario: string,
      suffixes: string[],
      truncated: boolean,
      state: ReconcileState
    ) =>
      runInDurableObject(stub, async (_instance, objectState) => {
        const raw = durableObjectDb(objectState.storage);
        const observed = observeDb(raw, objectState.storage.sql);
        const start = performance.now();
        const result = await reconcileSlice(
          observed.db,
          listingBucket(suffixes, truncated),
          RECONCILE_ACCOUNT,
          state,
          RECONCILE_NOW,
          PAGE
        );
        const ms = performance.now() - start;
        const totals = traceTotals(observed.trace);
        console.log(
          "RECONCILE_WORKERD",
          JSON.stringify({ scenario, total, ...totals })
        );
        benchResult(`reconcile ${scenario} page, ${total} roots`, {
          ms,
          rowsRead: totals.rowsRead,
          statements: totals.statements,
        });
        return result;
      });

    const page = (from: number) =>
      Array.from({ length: PAGE }, (_, offset) => rootHash(from + offset));
    await measure("first", page(0), true, {});
    await measure("middle", page(total / 2), true, {
      after: rootHash(total / 2 - 1),
      cursor: "middle",
    });
    const last = await measure("last", page(total - PAGE), false, {
      after: rootHash(total - PAGE - 1),
      cursor: "last",
    });
    if (!last.done) {
      await measure("last-tail", [], false, last.state);
    }
    await measure("empty-tail", [], false, {});
    await measure("sql-only-tail", [], false, {
      after: rootHash(total / 2 - 1),
      sqlOnly: true,
    });
  }
);
