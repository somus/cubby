// Count ids produced but not yet checked, plus matches kept for the response. No GC or timing.
import { Result } from "@cubby/result";
import { describe, expect, it } from "vitest";

import { DEFAULT_LIMITS } from "../src/index";
import { stateOf } from "../src/mail/common";
import { queryChanges } from "../src/mail/paging";
import { account } from "./harness";

describe("queryChanges streaming", () => {
  it.each([10_000, 1_000_000])(
    "retains only touched matches while traversing %i ids",
    (total) => {
      const a = account();
      const sinceQueryState = stateOf(a.store, "Email");
      for (const calculateTotal of [false, true]) {
        for (const absent of [false, true]) {
          const ids = Array.from({ length: 50 }, (_, i) => String(i + 10));
          if (absent) {
            ids.push("missing");
          }
          let pending = 0;
          let matches = 0;
          let peakRetainedIds = 0;
          let stepped = 0;
          let closed = false;
          const result = queryChanges({
            calculateTotal,
            ctx: {
              ...a.binding,
              account: () => null,
              createdIds: new Map(),
              emit: () => {
                throw new Error(
                  "queryChanges must not emit an implicit response"
                );
              },
              limits: DEFAULT_LIMITS,
              now: Date.now,
            },
            current: function* current() {
              try {
                for (let i = 1; i <= total; i += 1) {
                  pending += 1;
                  stepped += 1;
                  peakRetainedIds = Math.max(
                    peakRetainedIds,
                    pending + matches
                  );
                  yield String(i);
                }
              } finally {
                closed = true;
              }
            },
            maxChanges: undefined,
            sinceQueryState,
            type: "Email",
            widen: ({ touched }) => {
              // Each membership check consumes a candidate; only a match survives in `added`.
              const has = touched.has.bind(touched);
              touched.has = (id) => {
                pending -= 1;
                const found = has(id);
                matches += Number(found);
                return found;
              };
              return Result.ok(ids);
            },
          }).unwrap();
          expect(result.added).toEqual(
            ids.slice(0, 50).map((id) => ({ id, index: Number(id) - 1 }))
          );
          expect(result.removed).toEqual(ids);
          expect(result.total).toBe(calculateTotal ? total : undefined);
          expect(peakRetainedIds).toBeLessThanOrEqual(51);
          expect(stepped).toBe(calculateTotal || absent ? total : 59);
          expect(pending).toBe(0);
          expect(closed).toBe(true);
        }
      }
      a.db.close();
    }
  );
});
