/// <reference types="@cloudflare/vitest-plugin/types" />
/* oxlint-disable no-await-in-loop -- a replay's steps run one after another, as the CLI sends them */
// A Directory replay in steps (ADR 0054) at a Directory past what one request could replay: each
// step's counted work stays within its bound, a step cut short by a failed R2 read leaves the
// replay where the last step left it and the object's own steps finish it, and a target holding
// another dump's replay is refused.
import { durableObjectDb } from "@cubby/sql/durable-object";
import { env, runInDurableObject } from "cloudflare:test";
import { describe, expect, test } from "vitest";

import { internalContext } from "../../src/contracts";
import {
  directoryBackupKey,
  directoryBackupSlice,
  startDirectoryBackup,
} from "../../src/directory/backup";
import {
  REPLAY_KEY,
  REPLAY_STEP,
  replayStep,
} from "../../src/directory/restore";
import type {
  DirectoryReplayRpc,
  ReplayMark,
  ReplayState,
} from "../../src/directory/restore";
import type { Env } from "../../src/env";

const bindings = env as unknown as Env;
const MARKER = "replay-steps-marker";
bindings.INTERNAL_MARKER = MARKER;
bindings.BACKUP_KEY = btoa(String.fromCodePoint(...new Uint8Array(32).fill(4)));
bindings.DIRECTORY_NAME = "replay-steps-live";
const ctx = internalContext(MARKER, "replay-steps", "u0");

const stubOf = (name: string) =>
  bindings.DIRECTORY.get(bindings.DIRECTORY.idFromName(name));

const USERS = 2000;
const AUDIT = 60_000;

/**
 * Seeds the live Directory past 60,000 rows, with Addresses, Grants and app passwords in the held
 * tables, and writes its nightly dump with the job's slices: its day and digest.
 */
const seedAndBackUp = () =>
  runInDurableObject(stubOf("replay-steps-live"), async (_object, state) => {
    await state.storage.deleteAlarm();
    const db = durableObjectDb(state.storage);
    const now = Date.now();
    db.transaction(() => {
      db.run(
        "INSERT INTO domains (id, name, zoneId, status, createdAt) VALUES ('d', 'example.test', 'zone', 'ready', ?)",
        now
      );
      for (let u = 0; u < USERS; u += 1) {
        db.run(
          "INSERT INTO accounts (id, kind, ownerUserId, name, displayName, createdAt) VALUES (?, 'personal', ?, ?, ?, ?)",
          `a${u}`,
          `u${u}`,
          `a${u}`,
          `Account ${u}`,
          now
        );
        db.run(
          "INSERT INTO users (id, kind, isOperator, externalIdentity, personalAccountId, primaryAddress, createdAt) VALUES (?, 'human', ?, ?, ?, ?, ?)",
          `u${u}`,
          u === 0 ? 1 : 0,
          `access:${u}`,
          `a${u}`,
          `u${u}@example.test`,
          now
        );
        db.run(
          "INSERT INTO addresses (address, localPart, domainId, accountId, createdAt) VALUES (?, ?, 'd', ?, ?)",
          `u${u}@example.test`,
          `u${u}`,
          `a${u}`,
          now
        );
        db.run(
          "INSERT INTO app_passwords (id, hash, userId, label, createdAt) VALUES (?, ?, ?, 'phone', ?)",
          `p${u}`,
          `hash${u}`,
          `u${u}`,
          now
        );
      }
      for (let i = 0; i < AUDIT; i += 1) {
        db.run(
          "INSERT INTO audit (time, actorUserId, action, resourceType, resourceId, afterJson, requestId) VALUES (?, ?, 'update', 'account', ?, ?, ?)",
          now - i,
          `u${i % USERS}`,
          `a${i % USERS}`,
          JSON.stringify({ burstPerMinute: i % 50, displayName: `After ${i}` }),
          `request-${i}`
        );
      }
    });
    let backup = await startDirectoryBackup(
      db,
      bindings.MAIL,
      bindings.BACKUP_KEY,
      now
    );
    for (;;) {
      const slice = await directoryBackupSlice(
        db,
        bindings.MAIL,
        bindings.BACKUP_KEY,
        backup
      );
      if (!slice.next) {
        return {
          date: new Date(now).toISOString().slice(0, 10),
          digest: slice.digest,
        };
      }
      backup = slice.next;
    }
  });

/** R2 with its gets and the bytes they returned counted. */
const countingBucket = () => {
  const counted = { bytes: 0, gets: 0 };
  const bucket = {
    get: async (...args: Parameters<R2Bucket["get"]>) => {
      counted.gets += 1;
      const object = await bindings.MAIL.get(...args);
      if (!object) {
        return object;
      }
      const bytes = await object.arrayBuffer();
      counted.bytes += bytes.byteLength;
      return { arrayBuffer: () => Promise.resolve(bytes) };
    },
    head: (key: string) => bindings.MAIL.head(key),
  } as unknown as R2Bucket;
  return { bucket, counted };
};

describe("a Directory replay in steps", () => {
  test("bounds each step's work at 66,000 rows, resumes after a step cut short and refuses another dump", async () => {
    const seeded = await seedAndBackUp();
    const target = stubOf("replay-steps-target");
    const rpc = target as unknown as DirectoryReplayRpc;

    // A dump that does not exist is refused before the mark, which leaves the object empty.
    expect(await rpc.replayStep(ctx, "2020-01-01")).toEqual({
      refused: "backupNotFound",
    });
    // The object's first step writes the mark and replays the first rows.
    const first = await rpc.replayStep(ctx, seeded.date);
    expect(first).toMatchObject({ pending: { phase: "rows" } });
    // Another dump's replay is refused while this one is under way.
    expect(
      await rpc.replayStep(
        ctx,
        "directory/snapshot/2026-01-01T00-00-00-000Z.jsonl.gz"
      )
    ).toEqual({ refused: "targetNotEmpty" });

    // Steps as the object runs them, each metered: SQL statements and R2 reads.
    const steps = await runInDurableObject(target, async (_object, state) => {
      const db = durableObjectDb(state.storage);
      const mark = (await state.storage.get<ReplayMark>(
        REPLAY_KEY
      )) as ReplayMark;
      const save = (next: ReplayState) =>
        state.storage.kv.put(REPLAY_KEY, { ...mark, replay: next });
      let current = mark.replay;
      const work: {
        statements: number;
        gets: number;
        bytes: number;
        from: ReplayState["cursor"];
        phase: string;
      }[] = [];
      // One step cut short at its third commit, as a reset would cut it: the two frames committed
      // before stay, with their position, and the third frame's rows roll back with its own.
      const before = current;
      let commits = 0;
      await expect(
        replayStep(
          db,
          countingBucket().bucket,
          bindings.BACKUP_KEY,
          current,
          (next) => {
            commits += 1;
            if (commits === 3) {
              throw new Error("cut short");
            }
            save(next);
          }
        )
      ).rejects.toThrow("cut short");
      current = (state.storage.kv.get<ReplayMark>(REPLAY_KEY) as ReplayMark)
        .replay;
      expect(current.cursor?.frame).toBe((before.cursor?.frame ?? 0) + 2);
      while (current.phase === "rows" || current.phase === "held") {
        const { bucket, counted } = countingBucket();
        const { statements } = db.work();
        const from = current.cursor;
        current = await replayStep(
          db,
          bucket,
          bindings.BACKUP_KEY,
          current,
          save
        );
        work.push({
          bytes: counted.bytes,
          from,
          gets: counted.gets,
          phase: current.phase,
          statements: db.work().statements - statements,
        });
      }
      return work;
    });
    // Each step inserts at most its rows and one frame's more, and reads its frames in a range
    // read or two: about 8,000 rows a step, not the dump's 66,000. A resumed step reads the file
    // header and the dump from its position on, never the bytes before it again.
    expect(steps.length).toBeGreaterThan(8);
    const dumped = await bindings.MAIL.head(directoryBackupKey(seeded.date));
    const size = dumped?.size ?? 0;
    for (const step of steps) {
      expect(step.statements).toBeLessThanOrEqual(REPLAY_STEP.rows * 2);
      expect(step.gets).toBeLessThanOrEqual(2);
      expect(step.bytes).toBeLessThanOrEqual(
        size - (step.from?.offset ?? 0) + 260
      );
    }

    // The object's own steps finish it, the digest a backup slice a step, and it matches.
    let answer = await rpc.replayStep(ctx, seeded.date);
    let digestSteps = 0;
    while ("pending" in answer) {
      expect(answer.pending.phase).toBe("digest");
      digestSteps += 1;
      answer = await rpc.replayStep(ctx, seeded.date);
    }
    expect(digestSteps).toBeGreaterThan(2);
    expect(answer).toMatchObject({
      digest: seeded.digest,
      dumpDigest: seeded.digest,
      rows: { addresses: USERS, app_passwords: USERS, audit: AUDIT },
    });

    // The finishing answer never reached the live Directory: the restore's next request still
    // audits the replay, once.
    const restore = () =>
      (
        stubOf("replay-steps-live") as unknown as {
          admin: (
            context: typeof ctx,
            request: unknown
          ) => Promise<{ status: number; body: Record<string, unknown> }>;
        }
      ).admin(ctx, {
        body: { from: seeded.date, into: "replay-steps-target" },
        id: "restore",
        method: "POST",
        resource: "directory",
      });
    expect(await restore()).toMatchObject({
      body: { digest: seeded.digest, matches: true },
      status: 200,
    });
    expect(await restore()).toMatchObject({ status: 200 });
    const audited = await runInDurableObject(
      stubOf("replay-steps-live"),
      (_object, state) =>
        state.storage.sql
          .exec<{ n: number }>(
            "SELECT count(*) AS n FROM audit WHERE action = 'directory/restore'"
          )
          .one().n
    );
    expect(audited).toBe(1);

    // A build at other schema versions refuses to go on with it.
    await runInDurableObject(target, async (_object, state) => {
      const mark = (await state.storage.get<ReplayMark>(
        REPLAY_KEY
      )) as ReplayMark;
      const { replay } = mark;
      await state.storage.put(REPLAY_KEY, {
        ...mark,
        replay: {
          ...replay,
          schema: { ...replay.schema, directory: replay.schema.directory - 1 },
        },
      });
    });
    expect(await rpc.replayStep(ctx, seeded.date)).toEqual({
      refused: "replaySchema",
    });
    expect(
      await bindings.MAIL.head(directoryBackupKey(seeded.date))
    ).not.toBeNull();
    expect(await rpc.discardReplay(ctx)).toEqual({ discarded: true });

    // A dump deleted under a replay fails its next step for good, and says so.
    expect(await restore()).toMatchObject({ status: 202 });
    await bindings.MAIL.delete(directoryBackupKey(seeded.date));
    const gone = await restore();
    expect(gone.status).toBe(422);
    expect(String(gone.body.message)).toContain(
      "the dump is gone, so the replay cannot go on; delete replay-steps-target and replay a newer dump"
    );
  });
});
