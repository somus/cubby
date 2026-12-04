// pageStream pages a sequence in one or two passes, or one when asked, exactly as slicing the
// whole list does.
import * as fc from "fast-check";
import { describe, expect, it } from "vitest";

import { DEFAULT_LIMITS } from "../src/index";
import { pageStream } from "../src/mail/paging";
import type { Paging } from "../src/mail/paging";
import { account, call, ok } from "./harness";

const SEED = 20_261_014;

/** The whole-list paging pageStream replaced, as the reference. */
const reference = (all: readonly string[], paging: Paging) => {
  const limit = paging.limit ?? DEFAULT_LIMITS.queryDefaultLimit;
  let start: number;
  if (paging.anchor !== undefined && paging.anchor !== null) {
    const index = all.indexOf(paging.anchor);
    if (index === -1) {
      return { error: "anchorNotFound" };
    }
    start = Math.max(0, index + (paging.anchorOffset ?? 0));
  } else {
    const position = paging.position ?? 0;
    start = position < 0 ? Math.max(0, all.length + position) : position;
  }
  return {
    ids: all.slice(start, start + limit),
    position: Math.min(start, all.length),
    ...(paging.calculateTotal ? { total: all.length } : {}),
  };
};

describe("pageStream", () => {
  it(`matches slicing the whole list, reading no further than it must (seed ${SEED})`, () => {
    fc.assert(
      fc.property(
        fc.integer({ max: 60, min: 0 }),
        fc.record(
          {
            anchor: fc.integer({ max: 70, min: 0 }).map(String),
            anchorOffset: fc.integer({ max: 30, min: -30 }),
            calculateTotal: fc.boolean(),
            limit: fc.integer({ max: 20, min: 0 }),
            position: fc.integer({ max: 70, min: -70 }),
          },
          { requiredKeys: ["limit"] }
        ),
        fc.boolean(),
        (length, paging, onePass) => {
          const all = Array.from({ length }, (_, i) => String(i));
          let passes = 0;
          let read = 0;
          const result = pageStream(
            function* ids() {
              passes += 1;
              for (const id of all) {
                read += 1;
                yield id;
              }
            },
            paging,
            DEFAULT_LIMITS,
            null,
            onePass
          );
          const expected = reference(all, paging);
          if ("error" in expected) {
            expect(result.isErr()).toBe(true);
          } else {
            expect(result.unwrap()).toEqual(expected);
          }
          expect(passes).toBeLessThanOrEqual(onePass ? 1 : 2);
          if (!paging.calculateTotal && paging.anchor === undefined) {
            const position = paging.position ?? 0;
            if (position >= 0) {
              expect(read).toBeLessThanOrEqual(
                Math.max(1, position + paging.limit)
              );
            }
          }
        }
      ),
      { numRuns: 2000, seed: SEED }
    );
  });
});

describe("a /query without a limit", () => {
  it("is 50, and a larger one 500, which every /query method echoes (RFC 8620 §5.5)", async () => {
    const a = account("null-limit");
    for (const method of [
      "Email/query",
      "Mailbox/query",
      "EmailSubmission/query",
      "SieveScript/query",
      "Quota/query",
      "Share/query",
    ]) {
      for (const [args, limit] of [
        [{}, DEFAULT_LIMITS.queryDefaultLimit],
        [{ limit: null }, DEFAULT_LIMITS.queryDefaultLimit],
        [{ limit: 10_000 }, DEFAULT_LIMITS.queryMaxLimit],
      ] as const) {
        // oxlint-disable-next-line no-await-in-loop -- one Account, one call at a time
        const result = await ok(a, method, args);
        expect(result.limit, `${method} ${JSON.stringify(args)}`).toBe(limit);
      }
      // oxlint-disable-next-line no-await-in-loop -- one Account, one call at a time
      const explicit = await ok(a, method, { limit: 3 });
      expect(explicit.limit, method).toBeUndefined();
    }
  });

  it("keeps a limit of 0, and refuses a negative one", async () => {
    const a = account("zero-limit");
    a.deliver();
    const zero = await ok(a, "Email/query", { calculateTotal: true, limit: 0 });
    expect(zero).toMatchObject({ ids: [], total: 1 });
    expect(zero.limit).toBeUndefined();
    const [name, negative] = await call(a, "Email/query", { limit: -1 });
    expect([name, negative.type]).toEqual(["error", "invalidArguments"]);
  });

  it("returns the first 50 and says so, so a client can page by the returned limit", async () => {
    const a = account("null-limit-emails");
    for (let n = 0; n < 60; n += 1) {
      a.deliver({ messageId: [`m${n}@example.com`], subject: `S${n}` });
    }
    const result = await ok(a, "Email/query", { calculateTotal: true });
    expect(result).toMatchObject({ limit: 50, total: 60 });
    expect(result.ids).toHaveLength(50);
  });
});
