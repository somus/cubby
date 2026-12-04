// Property-based guard test over node:sqlite.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { openNodeDb } from "@cubby/sql/node";
import type { NodeDb } from "@cubby/sql/node";
import * as fc from "fast-check";
import { afterAll, expect, test } from "vitest";

import { guardSeed } from "./guard-seed";
import { destroySequenceArb, runSequence, sequenceArb } from "./sequence";
import type { Op } from "./sequence";

const seed = guardSeed(process.env.GUARD_SEED);
// An empty GUARD_RUNS counts as unset, as an empty GUARD_SEED does.
const numRuns = Number(process.env.GUARD_RUNS || 150);
const dir = mkdtempSync(path.join(tmpdir(), "cubby-guard-"));
let run = 0;

afterAll(() => rmSync(dir, { force: true, recursive: true }));

/** Runs `numRuns` sequences of `arbitrary`, each over its own file database. */
const guard = (arbitrary: fc.Arbitrary<Op[]>, runs: number): void => {
  const before = run;
  try {
    fc.assert(
      fc.property(arbitrary, (ops) => {
        // A file database so the reload step really closes and reopens it.
        run += 1;
        const file = path.join(dir, `run-${run}.sqlite`);
        const openFast = (): NodeDb => {
          const opened = openNodeDb(file);
          opened.run("PRAGMA synchronous = OFF");
          opened.run("PRAGMA journal_mode = MEMORY");
          return opened;
        };
        let db = openFast();
        try {
          runSequence(
            {
              db,
              reload: () => {
                db.close();
                db = openFast();
                return db;
              },
            },
            ops
          );
        } finally {
          db.close();
          rmSync(file, { force: true });
        }
      }),
      { numRuns: runs, seed }
    );
  } catch (error) {
    // The seed is printed so a failure can be replayed with GUARD_SEED.
    console.error(`guard test failed; replay with GUARD_SEED=${seed}`);
    throw error;
  }
  expect(run - before).toBe(runs);
};

// A run takes about 142 ms (measured 2026-11-26), so the nightly's 1,000 runs need more than the
// default's two minutes.
const TIMEOUT_MS = Math.max(120_000, numRuns * 400);

test(
  `guard invariants hold over random operation sequences (seed ${seed})`,
  () => {
    guard(sequenceArb(80), numRuns);
  },
  TIMEOUT_MS
);

// Mailbox destroys meet the other writes rarely in the full mix; here they meet them every run.
test(
  `guard invariants hold around Mailbox destroys and their jobs (seed ${seed})`,
  () => {
    guard(destroySequenceArb(40), numRuns);
  },
  TIMEOUT_MS
);
