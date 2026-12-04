// ThreadSet answers as a Set would, before and after it switches to a bitset.
import * as fc from "fast-check";
import { describe, expect, it } from "vitest";

import { ThreadSet } from "../src/mail/thread-set";

const SEED = 20_261_015;

describe("ThreadSet", () => {
  it(`adds as a Set does across the switch to bits (seed ${SEED})`, () => {
    fc.assert(
      fc.property(
        fc.array(fc.integer({ max: 200, min: 0 }), { maxLength: 300 }),
        fc.integer({ max: 20, min: 0 }),
        (ids, limit) => {
          let reads = 0;
          const set = new ThreadSet(() => {
            reads += 1;
            return 200;
          }, limit);
          const reference = new Set<number>();
          for (const id of ids) {
            expect(set.add(id)).toBe(!reference.has(id));
            reference.add(id);
          }
          expect(reads).toBe(reference.size > limit ? 1 : 0);
        }
      ),
      { numRuns: 500, seed: SEED }
    );
  });
});
