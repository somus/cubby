/// <reference types="@cloudflare/vitest-plugin/types" />
/* oxlint-disable no-await-in-loop, no-console -- sequential local measurements; time is output, never an assertion */
// A Directory switch's and restore's steps (docs/ops/directory-switch.md, directory-restore.md)
// and the Directory's nightly backup slices, at a large Directory: each must stay near 330 ms of
// one request or alarm (ADR 0050).
// Run: bunx vitest run -c vitest.bench.config.ts directory-replay
import { migrate } from "@cubby/directory";
import { durableObjectDb } from "@cubby/sql/durable-object";
import {
  env,
  runDurableObjectAlarm,
  runInDurableObject,
} from "cloudflare:test";
import { expect, test } from "vitest";

import { internalContext } from "../../src/contracts";
import {
  directoryBackupSlice,
  directoryDigestSlice,
  startDirectoryBackup,
  startDirectoryDigest,
  startDirectorySnapshot,
} from "../../src/directory/backup";
import { enqueueEffects } from "../../src/directory/outbox";
import { directoryFacts, postStepReport } from "../../src/directory/restore";
import type {
  DirectoryReplayRpc,
  ReplayAnswer,
} from "../../src/directory/restore";
import type { Env } from "../../src/env";
import { benchResult } from "./bench-report";
import {
  combineWork,
  measure,
  measureInside,
  meterBucket,
  meterObject,
} from "./perf-meter";
import type { InsideWork } from "./perf-meter";

const bindings = env as unknown as Env;
bindings.BACKUP_KEY = btoa(String.fromCodePoint(...new Uint8Array(32).fill(3)));
bindings.INTERNAL_MARKER = "directory-replay-bench";
const ALARMED = "dirbench-alarm";
bindings.DIRECTORY_NAME = ALARMED;

const stubOf = (name: string) =>
  bindings.DIRECTORY.get(bindings.DIRECTORY.idFromName(name));

/** The Directory's rows by table at bench size. */
const SCALE = {
  addresses: 22_000,
  appPasswords: 10_000,
  audit: 100_000,
  grants: 10_000,
  outbound: 50_000,
  sessions: 20_000,
  sharedAccounts: 1000,
  users: 10_000,
};

const hex = (seed: number, length: number): string =>
  seed
    .toString(16)
    .padStart(8, "0")
    .repeat(Math.ceil(length / 8))
    .slice(0, length);

const ACCOUNTS = SCALE.users + SCALE.sharedAccounts;
const DAY_AHEAD = 86_400_000;
const SETTINGS = JSON.stringify({
  burstPerMinute: 20,
  junkRetentionDays: 30,
  outboundBudgetPerDay: 500,
  quotaHardBytes: 10_000_000_000,
  trashRetentionDays: 30,
});

type Row = (index: number, now: number) => (string | number | null)[];

/** Each table's insert, its row count and its `index`th row. */
const TABLES: [string, number, Row][] = [
  [
    "INSERT INTO domains (id, name, zoneId, status, createdAt) VALUES (?, ?, 'zone', 'ready', ?)",
    10,
    (d, now) => [`dom${d}`, `example${d}.test`, now],
  ],
  [
    "INSERT INTO accounts (id, kind, ownerUserId, name, displayName, createdAt, settingsJson, usageBytes) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
    ACCOUNTS,
    (a, now) => [
      `acct${a}`,
      a < SCALE.users ? "personal" : "shared",
      a < SCALE.users ? `user${a}` : null,
      `account ${a}`,
      `Account Number ${a}`,
      now,
      SETTINGS,
      a * 1000,
    ],
  ],
  [
    "INSERT INTO users (id, kind, displayName, externalIdentity, personalAccountId, primaryAddress, createdAt) VALUES (?, 'human', ?, ?, ?, ?, ?)",
    SCALE.users,
    (u, now) => [
      `user${u}`,
      `User Number ${u}`,
      `access:${hex(u, 32)}`,
      `acct${u}`,
      `user${u}@example${u % 10}.test`,
      now,
    ],
  ],
  [
    "INSERT INTO addresses (address, localPart, domainId, accountId, createdAt) VALUES (?, ?, ?, ?, ?)",
    SCALE.addresses,
    (i, now) => [
      `local${i}@example${i % 10}.test`,
      `local${i}`,
      `dom${i % 10}`,
      `acct${i % ACCOUNTS}`,
      now,
    ],
  ],
  [
    "INSERT INTO grants (id, userId, accountId, role, createdAt) VALUES (?, ?, ?, 'member', ?)",
    SCALE.grants,
    (g, now) => [
      `grant${g}`,
      `user${g}`,
      `acct${SCALE.users + (g % SCALE.sharedAccounts)}`,
      now,
    ],
  ],
  [
    "INSERT INTO app_passwords (id, hash, userId, label, createdAt, lastUsedAt) VALUES (?, ?, ?, 'phone', ?, ?)",
    SCALE.appPasswords,
    (p, now) => [
      `ap${p}`,
      hex(p * 7 + 1, 64),
      `user${p % SCALE.users}`,
      now,
      now,
    ],
  ],
  [
    "INSERT INTO session_tokens (hash, userId, createdAt, lastUsedAt, expiresAt) VALUES (?, ?, ?, ?, ?)",
    SCALE.sessions,
    (s, now) => [
      hex(s * 13 + 5, 64),
      `user${s % SCALE.users}`,
      now,
      now,
      now + DAY_AHEAD,
    ],
  ],
  [
    "INSERT INTO outbound (providerMessageId, recipient, accountId, submissionId, expiresAt) VALUES (?, ?, ?, ?, ?)",
    SCALE.outbound,
    (o, now) => [
      `<${hex(o, 24)}@provider.example>`,
      `rcpt${o}@elsewhere.example`,
      `acct${o % SCALE.users}`,
      `S${hex(o, 12)}`,
      now + DAY_AHEAD,
    ],
  ],
  [
    "INSERT INTO audit (time, actorUserId, action, resourceType, resourceId, beforeJson, afterJson, requestId, clientIp) VALUES (?, ?, 'update', 'account', ?, ?, ?, ?, '203.0.113.7')",
    SCALE.audit,
    (i, now) => [
      now - i,
      `user${i % SCALE.users}`,
      `acct${i % ACCOUNTS}`,
      JSON.stringify({
        displayName: `Before ${i}`,
        settings: { burstPerMinute: 20 },
      }),
      JSON.stringify({
        displayName: `After ${i}`,
        settings: { burstPerMinute: 30 },
      }),
      crypto.randomUUID(),
    ],
  ],
];

/** Seeds `SCALE` rows by SQL, as the store's own writes leave them. */
const seed = (name: string) =>
  runInDurableObject(stubOf(name), async (_object, state) => {
    await state.storage.deleteAlarm();
    const db = durableObjectDb(state.storage);
    const now = Date.now();
    db.transaction(() => {
      for (const [sql, count, row] of TABLES) {
        for (let index = 0; index < count; index += 1) {
          db.run(sql, ...row(index, now));
        }
      }
    });
  });

/** Far off, so only the bench runs the alarm. */
const later = (): number => Date.now() + 3_600_000;

const timed = async <T>(run: () => Promise<T>): Promise<[T, number]> => {
  const started = performance.now();
  const value = await run();
  return [value, performance.now() - started];
};

/**
 * Times each call of `step` until it answers null, and counts it with `count`: the steps' times
 * and work in order.
 */
const stepTimes = async (
  count: (flow: () => Promise<void>) => Promise<InsideWork>,
  step: () => Promise<unknown>
): Promise<{ times: number[]; work: InsideWork[] }> => {
  const times: number[] = [];
  const work: InsideWork[] = [];
  for (;;) {
    let last: unknown;
    work.push(
      await count(async () => {
        const [value, ms] = await timed(step);
        times.push(ms);
        last = value;
      })
    );
    if (last === null) {
      return { times, work };
    }
  }
};

/**
 * The object's storage metered, with a bucket that counts into the same probe, and the count of a
 * flow run inside it from a `runInDurableObject` callback. Each phase meters the live Directory
 * again, as it may have been evicted since the last (`meterObject`).
 */
const meterInside = async (stub: DurableObjectStub) => {
  const probe = await meterObject(stub);
  return {
    bucket: meterBucket(bindings.MAIL, probe),
    count: (flow: () => Promise<void>): Promise<InsideWork> =>
      measureInside(probe, flow),
  };
};

const dearest = (times: number[]): number => Math.round(Math.max(...times));

/**
 * Each count's largest over the steps or slices: the dearest one's work. The step that takes
 * longest varies between runs; the counts of each are fixed by the rows.
 */
const dearestWork = (work: InsideWork[]): InsideWork =>
  combineWork(work, Math.max);

/** Every step's or slice's work summed, and their time: growth in a step that is not the dearest. */
const allWork = (times: number[], work: InsideWork[]) => ({
  ...combineWork(work, (a, b) => a + b),
  ms: Math.round(times.reduce((all, ms) => all + ms, 0)),
});

test("a Directory switch's and restore's steps at a large Directory", async () => {
  const live = "dirbench-live";
  const target = "dirbench-target";
  await seed(live);
  // The switch's snapshot, a backup slice a request.
  const snapshotMeter = await meterInside(stubOf(live));
  const snapshot = await runInDurableObject(
    stubOf(live),
    async (_object, state) => {
      const db = durableObjectDb(state.storage);
      let current = await startDirectorySnapshot(
        db,
        bindings.MAIL,
        bindings.BACKUP_KEY,
        Date.now()
      );
      const { key } = current;
      let digest = "";
      const { times, work } = await stepTimes(snapshotMeter.count, async () => {
        const slice = await directoryBackupSlice(
          db,
          snapshotMeter.bucket,
          bindings.BACKUP_KEY,
          current
        );
        if (!slice.next) {
          ({ digest } = slice);
          return null;
        }
        current = slice.next;
        return current;
      });
      return { digest, key, times, work };
    }
  );
  // The target's replay, a step a request, through its RPC.
  const targetProbe = await meterObject(stubOf(target));
  await runInDurableObject(stubOf(target), (object) => {
    const wrapped = object as unknown as { env: Env };
    wrapped.env = {
      ...wrapped.env,
      MAIL: meterBucket(wrapped.env.MAIL, targetProbe),
    };
  });
  const rpc = stubOf(target) as unknown as DirectoryReplayRpc;
  const ctx = internalContext(bindings.INTERNAL_MARKER, "bench");
  const phases: Record<string, number[]> = {};
  let done: ReplayAnswer | undefined;
  const { times: replayTimes, work: replayWork } = await stepTimes(
    (flow) => measure(targetProbe, flow),
    async () => {
      const started = performance.now();
      const answer = await rpc.replayStep(ctx, snapshot.key);
      if ("pending" in answer) {
        const { phase } = answer.pending;
        // The step's work is the phase it ran, before the one it answers.
        (phases[phase] ??= []).push(performance.now() - started);
        return answer;
      }
      done = answer;
      (phases.done ??= []).push(performance.now() - started);
      return null;
    }
  );
  if (!(done && "digest" in done)) {
    throw new Error(`the replay did not finish: ${JSON.stringify(done)}`);
  }
  const replay = done;
  expect(replay.digest).toBe(snapshot.digest);
  expect(replay.dumpDigest).toBe(snapshot.digest);
  // The live tables' digest, a slice a request, and the check's report.
  const digestMeter = await meterInside(stubOf(live));
  const liveDigest = await runInDurableObject(
    stubOf(live),
    async (_object, state) => {
      const db = durableObjectDb(state.storage);
      let current = await startDirectoryDigest(
        db,
        bindings.BACKUP_KEY,
        replay.createdAt
      );
      return stepTimes(digestMeter.count, async () => {
        const slice = await directoryDigestSlice(
          db,
          bindings.BACKUP_KEY,
          current
        );
        if ("digest" in slice) {
          expect(slice.digest).toBe(snapshot.digest);
          return null;
        }
        current = slice.next;
        return current;
      });
    }
  );
  let reportMs = 0;
  const reportMeter = await meterInside(stubOf(live));
  const reportWork = await runInDurableObject(stubOf(live), (_object, state) =>
    reportMeter.count(async () => {
      [, reportMs] = await timed(() =>
        Promise.resolve(
          postStepReport(
            directoryFacts(durableObjectDb(state.storage)),
            replay.facts,
            replay.createdAt
          )
        )
      );
    })
  );
  const written = await bindings.MAIL.head(snapshot.key);
  const rows = Object.values(replay.rows).reduce((sum, n) => sum + n, 0);
  console.log(
    "DIRECTORY_REPLAY_BENCH",
    JSON.stringify({
      bytes: written?.size,
      frames: replay.frames,
      liveDigest: liveDigest.times.map(Math.round),
      replay: Object.fromEntries(
        Object.entries(phases).map(([phase, times]) => [
          phase,
          times.map(Math.round),
        ])
      ),
      reportMs: Math.round(reportMs),
      rows,
      snapshot: snapshot.times.map(Math.round),
    })
  );
  benchResult(`directory switch snapshot dearest slice, ${rows} rows`, {
    ...dearestWork(snapshot.work),
    ms: dearest(snapshot.times),
  });
  benchResult(
    `directory switch snapshot all slices, ${rows} rows`,
    allWork(snapshot.times, snapshot.work)
  );
  benchResult(`directory replay dearest step, ${rows} rows`, {
    ...dearestWork(replayWork),
    ms: dearest(Object.values(phases).flat()),
  });
  benchResult(
    `directory replay all steps, ${rows} rows`,
    allWork(replayTimes, replayWork)
  );
  benchResult(`directory switch live digest dearest slice, ${rows} rows`, {
    ...dearestWork(liveDigest.work),
    ms: dearest(liveDigest.times),
  });
  benchResult(
    `directory switch live digest all slices, ${rows} rows`,
    allWork(liveDigest.times, liveDigest.work)
  );
  benchResult(`directory facts and report, ${rows} rows`, {
    ...reportWork,
    ms: Math.round(reportMs),
  });

  const backupMeter = await meterInside(stubOf(live));
  const slices = await runInDurableObject(
    stubOf(live),
    async (_object, state) => {
      const db = durableObjectDb(state.storage);
      let current = await startDirectoryBackup(
        db,
        bindings.MAIL,
        bindings.BACKUP_KEY,
        Date.now()
      );
      return stepTimes(backupMeter.count, async () => {
        const slice = await directoryBackupSlice(
          db,
          backupMeter.bucket,
          bindings.BACKUP_KEY,
          current
        );
        if (!slice.next) {
          return null;
        }
        current = slice.next;
        return current;
      });
    }
  );
  console.log(
    "DIRECTORY_BACKUP_BENCH",
    JSON.stringify({ slices: slices.times.map(Math.round) })
  );
  benchResult(`directory backup dearest slice, ${rows} rows`, {
    ...dearestWork(slices.work),
    ms: Math.max(...slices.times),
  });
  benchResult(
    `directory backup all slices, ${rows} rows`,
    allWork(slices.times, slices.work)
  );
});

// Directory migrations v6 (ADR 0056) and v7 (ADR 0065) add columns to app_passwords; each runs in
// the first wake after its deploy (ADR 0052), so each is measured alone on a Directory at bench size
// moved back to v5 and migrated to the version before it.
for (const version of [6, 7]) {
  test(`Directory migration v${version} at a large Directory`, async () => {
    const name = `dirbench-migration-v${version}`;
    await seed(name);
    const measured = await runInDurableObject(
      stubOf(name),
      (_object, state) => {
        const db = durableObjectDb(state.storage);
        db.transaction(() => {
          for (const column of ["readOnly", "accountIdsJson", "allowJson"]) {
            db.run(`ALTER TABLE app_passwords DROP COLUMN ${column}`);
          }
          db.run("UPDATE meta SET value = 5 WHERE key = 'schema_version'");
        });
        migrate(db, version - 1);
        const before = db.work();
        const started = performance.now();
        expect(migrate(db, version)).toBe(version);
        const ms = performance.now() - started;
        const after = db.work();
        return {
          ms,
          rowsRead: after.rowsRead - before.rowsRead,
          rowsWritten: after.rowsWritten - before.rowsWritten,
          statements: after.statements - before.statements,
        };
      }
    );
    benchResult(
      `directory migration v${version}, ${SCALE.appPasswords} app passwords`,
      { ...measured, ms: Math.round(measured.ms) }
    );
  });
}

test("the live Directory's alarms at a large Directory, every job due", async () => {
  await seed(ALARMED);
  const stub = stubOf(ALARMED);
  await runInDurableObject(stub, async (_object, state) => {
    const db = durableObjectDb(state.storage);
    const now = Date.now();
    // Some expiries, and the pushes of 50 Accounts' settings waiting in the outbox.
    db.run(
      "UPDATE outbound SET expiresAt = ? WHERE recipient LIKE '%00@%'",
      now - 1
    );
    db.run(
      "UPDATE session_tokens SET expiresAt = ? WHERE userId LIKE '%00'",
      now - 1
    );
    enqueueEffects(
      db,
      { affectedAccountIds: Array.from({ length: 50 }, (_, a) => `acct${a}`) },
      0
    );
    await state.storage.put("jobs.pruneAt", 0);
    await state.storage.put("jobs.backupAt", 0);
    await state.storage.setAlarm(later());
  });
  // Each alarm run's work, counted inside the object by wrapping its own `alarm`.
  const probe = await meterObject(stub);
  const work: InsideWork[] = [];
  await runInDurableObject(stub, (instance) => {
    const object = instance as unknown as {
      alarm: () => Promise<void>;
      env: Env;
    };
    object.env = { ...object.env, MAIL: meterBucket(object.env.MAIL, probe) };
    const own = object.alarm.bind(object);
    object.alarm = async () => {
      work.push(await measureInside(probe, own));
    };
  });
  const alarms: number[] = [];
  for (let backingUp = true; backingUp && alarms.length < 200;) {
    const [ran, ms] = await timed(() => runDurableObjectAlarm(stub));
    expect(ran).toBe(true);
    alarms.push(ms);
    backingUp = await runInDurableObject(stub, async (_object, state) => {
      await state.storage.setAlarm(later());
      return (await state.storage.get("jobs.backupState")) !== undefined;
    });
  }
  const digest = await runInDurableObject(stub, (_object, state) =>
    state.storage.get<string>("jobs.backupDigest")
  );
  expect(digest).toBeTypeOf("string");
  console.log(
    "DIRECTORY_ALARM_BENCH",
    JSON.stringify({ alarms: alarms.map(Math.round) })
  );
  expect(work).toHaveLength(alarms.length);
  benchResult("directory dearest alarm, every job due", {
    ...dearestWork(work),
    ms: Math.max(...alarms),
  });
  benchResult("directory alarm all runs, every job due", allWork(alarms, work));
});
