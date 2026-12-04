import { openNodeDb } from "@cubby/sql/node";
// Property-based invariant test over node:sqlite.
import * as fc from "fast-check";
import { expect, test } from "vitest";

import { migrate } from "../src/migrations";
import { runSequence, sequenceArb } from "./sequence";

const DEFAULT_SEED = 20_261_013;
const seed = Number(process.env.DIRECTORY_SEED ?? DEFAULT_SEED);
const numRuns = Number(process.env.DIRECTORY_RUNS ?? 200);

test(`Directory invariants hold over random operation sequences (seed ${seed})`, () => {
  let runs = 0;
  try {
    fc.assert(
      fc.property(sequenceArb(60), (ops) => {
        runs += 1;
        const db = openNodeDb();
        try {
          migrate(db);
          runSequence(db, ops);
        } finally {
          db.close();
        }
      }),
      { numRuns, seed }
    );
  } catch (error) {
    console.error(`property test failed; replay with DIRECTORY_SEED=${seed}`);
    throw error;
  }
  expect(runs).toBeGreaterThanOrEqual(numRuns);
}, 120_000);
