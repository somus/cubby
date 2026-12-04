import { durableObjectDb } from "@cubby/sql/durable-object";
/// <reference types="@cloudflare/vitest-plugin/types" />
/* oxlint-disable no-await-in-loop, no-console -- sequential local measurements; times are output, never assertions */
// The copy of a move (docs/ops/account-move.md) at bench size: a held source with the Email fixture
// of the mailbox bench plus a full-text document per Email, copied by its target's alarm slices.
// Both objects run in one local workerd, so the time leaves out the round trip between regions;
// each page is one such trip, with the next page fetched while one is inserted.
// The build of a restore from a dump (docs/ops/account-restore.md) runs on the same Account: backed
// up to the local R2, then replayed, migrated, given the live facts and scanned by its target's
// slices.
// Run: bun run bench:all, or BENCH_EMAILS=250000 bunx vitest run -c vitest.bench.config.ts account-move
import { verifyInvariants } from "@cubby/store";
import {
  env,
  runDurableObjectAlarm,
  runInDurableObject,
} from "cloudflare:test";
import { expect, test } from "vitest";

import { backupSlice, startBackup } from "../../src/account/backup";
import type { BackupState } from "../../src/account/backup";
import { MOVE_META } from "../../src/account/move";
import { applyLive, liveFacts, repairDump } from "../../src/account/restore";
import { internalContext } from "../../src/contracts";
import type { AccountRpc, MoveCommand, MoveState } from "../../src/contracts";
import type { Env } from "../../src/env";
import { benchResult, benchSizes } from "./bench-report";
import { seedMailboxAccount } from "./mailbox-query-fixture";
import {
  combineWork,
  measure,
  measureInside,
  meterBucket,
  meterObject,
} from "./perf-meter";
import type { InsideWork, Probe } from "./perf-meter";

const bindings = env as unknown as Env;
bindings.INTERNAL_MARKER = "bench-marker";
bindings.BACKUP_KEY = btoa(String.fromCodePoint(...new Uint8Array(32).fill(4)));
const ctx = internalContext("bench-marker", "move-bench");

/** About a kilobyte of body text per Email, as the full-text index holds it. */
const BODY = Array.from(
  { length: 160 },
  (_, index) => `word${index % 40} text`
).join(" ");

const seedDocuments = async (stub: DurableObjectStub, total: number) => {
  for (let from = 1; from <= total; from += 25_000) {
    const to = Math.min(total, from + 24_999);
    await runInDurableObject(stub, (_instance, state) => {
      const db = durableObjectDb(state.storage);
      db.transaction(() => {
        db.run(
          `WITH RECURSIVE n(i) AS (SELECT CAST(? AS INTEGER) UNION ALL SELECT i + 1 FROM n WHERE i < ?)
           INSERT INTO fts_docs (rowid, subject, "from", "to", body) SELECT i, 'Subject ' || (i / 3),
             'sender@example.com', 'me@example.org', ? || ' ' || i FROM n`,
          from,
          to,
          BODY
        );
        db.run(
          `INSERT INTO fts (rowid, subject, "from", "to", cc, bcc, body, attachments)
           SELECT rowid, subject, "from", "to", cc, bcc, body, attachments FROM fts_docs
           WHERE rowid BETWEEN ? AND ?`,
          from,
          to
        );
      });
    });
  }
};

/** The bench Account, held for a move or restore to generation 1, and its target. */
const heldAccount = async (id: string, total: number) => {
  const source = bindings.ACCOUNT.get(bindings.ACCOUNT.idFromName(id));
  await seedMailboxAccount(source, total, id);
  await seedDocuments(source, total);
  return {
    hold: async () => {
      const sourceRpc = source as unknown as AccountRpc;
      expect(await sourceRpc.move(ctx, { step: "hold", to: 1 })).toMatchObject({
        state: "held",
      });
    },
    source,
    target: bindings.ACCOUNT.get(bindings.ACCOUNT.idFromName(`${id}-g1`)),
  };
};

/** One run of the target's alarm: its time, and the SQL and R2 work it did in the target. */
interface AlarmRun {
  ms: number;
  work: InsideWork;
}

const sum = (a: number, b: number): number => a + b;

/** A build that adds no alarm run for this long has stalled: a slice waits at most 5 s to retry. */
const STALL_MS = 60_000;
/** Far above the about 560 alarm runs a build at 250k Emails takes. */
const MAX_RUNS = 20_000;

/**
 * Times and counts every run of the target's alarm from here on, wrapping the object's own `alarm`:
 * the alarms run on their own, each arming the next. Each run's time includes the source's work
 * for it, as both objects share one local workerd. The runs that begin in a restore's finish are
 * kept in `finish` as well. `build.copying` says, after each run, whether the build goes on:
 * asking the target's status instead would count the status's own statements into whichever run
 * it lands beside. No run starts while `build.starting`, so the start's count is its own.
 */
const timeAlarms = async (
  target: DurableObjectStub,
  source: string,
  finish: AlarmRun[] = []
) => {
  const runs: AlarmRun[] = [];
  const build = { copying: true, starting: true };
  const probe = await meterObject(target);
  let sourceProbe: Probe | null = null;
  let replayed = false;
  /**
   * The work of `flow`, run in the target, there and in the source. A restore's replay asks
   * nothing of the source, which sits idle through it and is evicted, its meter with it: the
   * replay's runs count the target alone, and the source is metered again after them.
   */
  const counted = async (
    flow: () => Promise<unknown>,
    replaying: boolean
  ): Promise<InsideWork> => {
    if (replaying) {
      replayed = true;
      return measureInside(probe, flow);
    }
    // A stub is an I/O object of the request that made it: each run, inside the target, makes its own.
    const stub = bindings.ACCOUNT.get(bindings.ACCOUNT.idFromName(source));
    if (!sourceProbe || replayed) {
      sourceProbe = await meterObject(stub);
      replayed = false;
    }
    sourceProbe.stub = stub;
    let inTarget = combineWork([], sum);
    const inSource = await measure(sourceProbe, async () => {
      inTarget = await measureInside(probe, flow);
      // The held source rechecks its hold each minute, and a restore's ask for its live facts arms
      // that again; deleted, it stays out of the count.
      await runInDurableObject(stub, (_object, state) =>
        state.storage.deleteAlarm()
      );
    });
    return combineWork([inTarget, inSource], sum);
  };
  await runInDurableObject(target, (instance, state) => {
    const object = instance as unknown as {
      alarm: () => Promise<void>;
      env: Env;
    };
    object.env = { ...object.env, MAIL: meterBucket(object.env.MAIL, probe) };
    const own = object.alarm.bind(object);
    const progress = () =>
      state.storage.sql
        .exec<{ stage: string | null; state: string | null }>(
          "SELECT json_extract(value, '$.restore.stage') AS stage, json_extract(value, '$.state') AS state FROM meta WHERE key = ?",
          MOVE_META.import
        )
        .toArray()[0];
    const timed = async () => {
      while (build.starting) {
        await scheduler.wait(1);
      }
      const { stage } = progress() ?? {};
      const at = performance.now();
      const work = await counted(own, stage === "replay");
      const run = { ms: Math.round(performance.now() - at), work };
      runs.push(run);
      if (stage === "finish") {
        finish.push(run);
      }
      build.copying = progress()?.state === "copying";
    };
    // One run at a time, as the count of each is its own: the bench's `runDurableObjectAlarm` may
    // start one while another, having armed it, still runs.
    let last: Promise<unknown> = Promise.resolve();
    object.alarm = () => {
      // oxlint-disable-next-line promise/prefer-await-to-then -- the runs queue on one chain
      const run = last.then(timed);
      // A run that throws fails its own alarm, not the ones queued after it.
      last = run.catch(() => null);
      return run;
    };
  });
  return { build, counted, runs };
};

/**
 * Starts a build with `command` and runs the target's alarm until it ends: the time from the
 * start, the alarm runs' times, the final state, and the build's work, the start's and every
 * run's, in the target and the source.
 */
const untilBuilt = async (
  target: DurableObjectStub,
  { build, counted, runs }: Awaited<ReturnType<typeof timeAlarms>>,
  command: MoveCommand
) => {
  const started = performance.now();
  const begun = await runInDurableObject(target, async (instance) => {
    let answer: MoveState | undefined;
    const work = await counted(async () => {
      answer = await (instance as unknown as AccountRpc).move(ctx, command);
    }, false);
    return { answer, work };
  });
  build.starting = false;
  const status = () =>
    (target as unknown as AccountRpc).move(ctx, { step: "status", to: 1 });
  let seen = 0;
  let progressed = performance.now();
  while (begun.answer?.state === "copying" && build.copying) {
    // The alarm may have run already; then this finds none to run, and waits for the next.
    if (!(await runDurableObjectAlarm(target))) {
      await scheduler.wait(1);
    }
    if (runs.length !== seen) {
      seen = runs.length;
      progressed = performance.now();
    }
    // A target made again mid-build runs its own alarm, unwrapped, and never says it is done.
    if (runs.length > MAX_RUNS || performance.now() - progressed > STALL_MS) {
      throw new Error(
        `the build stalled after ${runs.length} alarm runs: ${JSON.stringify(await status())}`
      );
    }
  }
  const ms = performance.now() - started;
  const state = await status();
  expect(state.error ?? state.state).toBe("copied");
  const slices = runs.map((run) => run.ms);
  const work = combineWork([begun.work, ...runs.map((run) => run.work)], sum);
  return { ms, slice: Math.max(...slices), slices, state, work };
};

test.each(benchSizes([250_000]))(
  "the copy of a move with %i Emails",
  async (total) => {
    const id = `movebench${total}`;
    const { hold, target } = await heldAccount(id, total);
    await hold();
    const alarms = await timeAlarms(target, id);
    const { ms, slice, slices, state, work } = await untilBuilt(
      target,
      alarms,
      { source: id, step: "import", to: 1 }
    );
    const size = await runInDurableObject(
      target,
      (_instance, storage) => storage.storage.sql.databaseSize
    );
    console.log(
      "MOVE_BENCH",
      JSON.stringify({
        ...state.progress,
        databaseBytes: size,
        dearest: slices.toSorted((a, b) => b - a).slice(0, 5),
        ms,
        slices: slices.length,
        total,
      })
    );
    // Rows copied and pages are in the MOVE_BENCH line; the result keeps the time and the work.
    benchResult(`move copy, ${total} Emails`, { ...work, ms });
    benchResult(`move copy dearest alarm, ${total} Emails`, { ms: slice });
  }
);

/** The day's dump of the bench Account, written slice after slice to the local R2. */
const dump = async (stub: DurableObjectStub, id: string) => {
  // The fixture is written by SQL for speed and breaks the invariants a dump written while the
  // Account changed may break (uids at uidNext, stray Emails, refcounts): a restore's finish, whole,
  // makes it consistent first.
  const broken = await runInDurableObject(stub, (_o, state) => {
    const db = durableObjectDb(state.storage);
    return db.transaction(() => {
      repairDump(db, Date.now());
      db.run(
        "UPDATE meta SET value = (SELECT max(id) + 1 FROM emails) WHERE key = 'next_email_id'"
      );
      applyLive(db, liveFacts(db, Date.now()), {});
      return verifyInvariants(db, { sortKeys: false });
    });
  });
  expect(broken.slice(0, 3)).toEqual([]);
  let moved = false;
  let backup: BackupState | null = await runInDurableObject(stub, (_o, state) =>
    startBackup(
      durableObjectDb(state.storage),
      bindings.MAIL,
      id,
      bindings.BACKUP_KEY,
      Date.now()
    )
  );
  while (backup) {
    const current: BackupState = backup;
    if (!moved) {
      // A write between two slices: the restore's finish then runs the repair as well.
      moved = true;
      await runInDurableObject(stub, (_o, state) => {
        state.storage.sql.exec(
          "UPDATE meta SET value = value + 1 WHERE key = 'change_counter'"
        );
      });
    }
    backup = await runInDurableObject(stub, (_o, state) =>
      backupSlice(
        durableObjectDb(state.storage),
        bindings.MAIL,
        id,
        bindings.BACKUP_KEY,
        current
      )
    );
  }
};

test.each(benchSizes([250_000]))(
  "the build of a restore from a dump of %i Emails",
  async (total) => {
    const id = `restorebench${total}`;
    const day = new Date().toISOString().slice(0, 10);
    const { hold, source, target } = await heldAccount(id, total);
    const dumped = performance.now();
    await dump(source, id);
    const dumpMs = Math.round(performance.now() - dumped);
    await hold();
    const finish: AlarmRun[] = [];
    const alarms = await timeAlarms(target, id, finish);
    const { ms, slice, slices, state, work } = await untilBuilt(
      target,
      alarms,
      {
        dump: { date: day, key: `acct/${id}/backup/${day}.jsonl.gz` },
        live: id,
        step: "restore",
        to: 1,
      }
    );
    const finishTimes = finish.map((run) => run.ms);
    const finishMs = finishTimes.reduce((all, run) => all + run, 0);
    const finishWork = finish.map((run) => run.work);
    console.log(
      "RESTORE_BENCH",
      JSON.stringify({
        ...state.progress,
        dearest: slices.toSorted((a, b) => b - a).slice(0, 5),
        dumpMs,
        finishAlarms: finish.length,
        finishDearest: finishTimes.toSorted((a, b) => b - a).slice(0, 5),
        finishMs,
        ms,
        slices: slices.length,
        total,
      })
    );
    benchResult(`restore build, ${total} Emails`, { ...work, ms });
    benchResult(`restore build dearest alarm, ${total} Emails`, { ms: slice });
    // The finish's counts are its runs', in the target and the source. The dearest alarm's are each
    // count's largest over the finish's runs: which run takes longest varies between runs of the
    // bench. `restore finish` is their sum.
    benchResult(`restore finish, ${total} Emails`, {
      ...combineWork(finishWork, sum),
      ms: finishMs,
    });
    benchResult(`restore finish dearest alarm, ${total} Emails`, {
      ...combineWork(finishWork, Math.max),
      ms: Math.max(...finishTimes),
    });
  }
);
