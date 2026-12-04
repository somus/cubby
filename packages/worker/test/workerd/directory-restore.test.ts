/// <reference types="@cloudflare/vitest-plugin/types" />
// A Directory restore's first slice (docs/ops/directory-restore.md) in workerd: a dump of the live
// Directory replayed into a new, named Directory object through the admin route, checked by the
// backup's digest, replay-only until DIRECTORY_NAME names it, and deleted afterwards.
import { DirectoryStore, newAppPassword } from "@cubby/directory";
import { durableObjectDb } from "@cubby/sql/durable-object";
import { env, runInDurableObject } from "cloudflare:test";
import { describe, expect, test } from "vitest";

import { internalContext } from "../../src/contracts";
import type { InternalContext } from "../../src/contracts";
import {
  directoryBackupKey,
  directoryBackupSlice,
  startDirectoryBackup,
} from "../../src/directory/backup";
import type { Directory } from "../../src/directory/directory-do";
import { enqueueEffects } from "../../src/directory/outbox";
import { REPLAY_KEY } from "../../src/directory/restore";
import type { DirectoryReplayRpc } from "../../src/directory/restore";
import type { Env } from "../../src/env";

const bindings = env as unknown as Env;
const MARKER = "directory-restore-marker";
const LIVE = "restore-live";
// Secrets are not Wrangler bindings; set them, and the live name, before any Directory reads its env.
bindings.INTERNAL_MARKER = MARKER;
bindings.BACKUP_KEY = btoa(String.fromCodePoint(...new Uint8Array(32).fill(7)));
bindings.DIRECTORY_NAME = LIVE;

const stubOf = (name: string) =>
  bindings.DIRECTORY.get(bindings.DIRECTORY.idFromName(name));

interface AdminAnswer {
  status: number;
  body: Record<string, unknown>;
}

const admin = (
  ctx: InternalContext,
  method: string,
  body: unknown
): Promise<AdminAnswer> =>
  (
    stubOf(LIVE) as unknown as {
      admin: (
        context: InternalContext,
        request: unknown
      ) => Promise<AdminAnswer>;
    }
  ).admin(ctx, { body, id: "restore", method, resource: "directory" });

/** Repeats the restore's step while it answers 202 pending; answers the last answer and the steps. */
const replayAll = async (
  ctx: InternalContext,
  body: unknown
): Promise<{ last: AdminAnswer; steps: AdminAnswer[] }> => {
  const steps: AdminAnswer[] = [];
  for (;;) {
    // oxlint-disable-next-line no-await-in-loop -- one step after another, as the CLI sends them
    const answer = await admin(ctx, "POST", body);
    if (answer.status !== 202) {
      return { last: answer, steps };
    }
    expect(answer.body.pending).toBe(true);
    steps.push(answer);
  }
};

/** Random hex, which gzip cannot shrink: audit rows that take the dump past one frame. */
const noise = (bytes: number): string =>
  [...crypto.getRandomValues(new Uint8Array(bytes))]
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");

/**
 * Seeds the live Directory: a Domain, an Operator, a used Account with an app password, a pending
 * settings push for it and enough audit rows for several frames. Then writes its nightly backup
 * with the job's own slices, and, after the dump, moves the Account to generation 1 and revokes
 * the app password.
 */
const seedAndBackUp = () =>
  runInDurableObject(stubOf(LIVE), async (_object: Directory, state) => {
    const db = durableObjectDb(state.storage);
    const store = new DirectoryStore(db);
    const domain = store.addDomain("example.test", "zone").unwrap();
    for (const status of ["routing", "routed"] as const) {
      store.recordDomainStep(domain.id, { name: status, status }).unwrap();
    }
    const operator = store
      .createUser({ address: "operator@example.test", isOperator: true })
      .unwrap();
    const ada = store.createUser({ address: "ada@example.test" }).unwrap();
    store
      .recordPlacement(ada.account.id, {
        at: 1,
        colo: "MRS",
        continent: "EU",
        via: "jmap",
      })
      .unwrap();
    const secret = await newAppPassword();
    const password = store
      .createAppPassword(ada.user.id, "phone", secret.hash)
      .unwrap();
    enqueueEffects(db, { affectedAccountIds: [ada.account.id] }, 0);
    db.transaction(() => {
      for (let index = 0; index < 2500; index += 1) {
        store.appendAudit({
          action: "seed",
          actorUserId: null,
          after: { noise: noise(200) },
          requestId: "seed",
          resourceId: `r${index}`,
          resourceType: "seed",
        });
      }
    });
    const now = Date.now();
    let backup = await startDirectoryBackup(
      db,
      bindings.MAIL,
      bindings.BACKUP_KEY,
      now
    );
    let digest = "";
    for (;;) {
      // oxlint-disable-next-line no-await-in-loop -- one alarm slice after another
      const slice = await directoryBackupSlice(
        db,
        bindings.MAIL,
        bindings.BACKUP_KEY,
        backup
      );
      if (!slice.next) {
        expect(slice.written).toBe(true);
        ({ digest } = slice);
        break;
      }
      backup = slice.next;
    }
    db.run("UPDATE accounts SET generation = 1 WHERE id = ?", ada.account.id);
    store.revokeAppPassword(password.id).unwrap();
    // The push stays in the dump only, so the live Directory's own drain makes no Account call.
    db.run("DELETE FROM do_outbox");
    return {
      accountId: ada.account.id,
      appPasswordId: password.id,
      date: new Date(now).toISOString().slice(0, 10),
      digest,
      operatorId: operator.user.id,
    };
  });

describe("Directory restore in workerd", () => {
  test("replays the live Directory's dump into a named object, replay-only until named live, then deletes it", async () => {
    const seeded = await seedAndBackUp();
    const ctx = internalContext(MARKER, "restore-test", seeded.operatorId);
    const key = directoryBackupKey(seeded.date);
    const written = await bindings.MAIL.head(key);

    const { last: replayed, steps } = await replayAll(ctx, {
      from: seeded.date,
      into: "rehearsal-b",
    });
    // Both passes over the dump and the digest, each at least a step.
    expect(steps.map((step) => step.body.phase)).toEqual(
      expect.arrayContaining(["held", "digest"])
    );
    expect(replayed.status).toBe(200);
    expect(replayed.body).toMatchObject({
      digest: seeded.digest,
      dumpDigest: seeded.digest,
      from: seeded.date,
      into: "rehearsal-b",
      matches: true,
    });
    expect(replayed.body.frames).toBeGreaterThan(2);
    expect((replayed.body.rows as Record<string, number>).audit).toBe(2500);
    // What the live Directory changed after the dump, and the restore would lose.
    expect(replayed.body.report).toMatchObject({
      appPasswords: { added: [], removed: [seeded.appPasswordId] },
      generationsAhead: [
        { accountId: seeded.accountId, dumpGeneration: 0, liveGeneration: 1 },
      ],
      users: { added: [], changed: [], removed: [] },
    });

    // The target is a replay: no alarm, no job, no call answered but the restore's.
    const target = stubOf("rehearsal-b");
    const calls = await runInDurableObject(
      target,
      async (object: Directory, state) => {
        expect(await state.storage.getAlarm()).toBeNull();
        expect(await state.storage.get(REPLAY_KEY)).toMatchObject({
          from: seeded.date,
        });
        // Its backup would be due now, and would write the day's dump.
        await state.storage.delete("jobs.backupAt");
        const objectEnv = (object as unknown as { env: Env }).env;
        const { ACCOUNT } = objectEnv;
        const counted = { calls: 0 };
        objectEnv.ACCOUNT = {
          get: () => {
            counted.calls += 1;
            return ACCOUNT.get(ACCOUNT.idFromName("never"));
          },
          idFromName: (name: string) => ACCOUNT.idFromName(name),
        } as unknown as DurableObjectNamespace;
        try {
          await object.alarm();
          await expect(object.runScheduled(ctx, Date.now())).rejects.toThrow(
            /^503 directoryNotLive/u
          );
          await expect(object.verifyCredential(ctx, "secret")).rejects.toThrow(
            /^503 directoryNotLive/u
          );
        } finally {
          objectEnv.ACCOUNT = ACCOUNT;
        }
        const [pending] = state.storage.sql
          .exec<{ n: number }>("SELECT count(*) AS n FROM do_outbox")
          .toArray();
        expect(pending?.n).toBe(1);
        expect(await state.storage.getAlarm()).toBeNull();
        return counted.calls;
      }
    );
    expect(calls).toBe(0);
    const after = await bindings.MAIL.list({ prefix: "directory/backup/" });
    expect(after.objects.map((object) => object.key)).toEqual([key]);
    const unchanged = await bindings.MAIL.head(key);
    expect(unchanged?.etag).toBe(written?.etag);

    // The same replay again answers its figures again, audited once; a replay of another dump into
    // it, or into an object holding data, is refused before any write.
    expect(
      await admin(ctx, "POST", { from: seeded.date, into: "rehearsal-b" })
    ).toMatchObject({
      body: { digest: seeded.digest, matches: true },
      status: 200,
    });
    const audited = await runInDurableObject(stubOf(LIVE), (_object, state) =>
      new DirectoryStore(durableObjectDb(state.storage)).listAudit({
        action: "directory/restore",
      })
    );
    expect(audited).toHaveLength(1);
    const other = "directory/snapshot/2026-01-01T00-00-00-000Z.jsonl.gz";
    await bindings.MAIL.put(other, "not read: the target is refused first");
    expect(
      await admin(ctx, "POST", { from: other, into: "rehearsal-b" })
    ).toMatchObject({ body: { code: "targetNotEmpty" }, status: 409 });
    await runInDurableObject(stubOf("other-directory"), (_object, state) => {
      new DirectoryStore(durableObjectDb(state.storage))
        .addDomain("other.test", "zone")
        .unwrap();
    });
    expect(
      await admin(ctx, "POST", { from: seeded.date, into: "other-directory" })
    ).toMatchObject({ body: { code: "targetNotEmpty" }, status: 409 });
    expect(
      await admin(ctx, "DELETE", { into: "other-directory" })
    ).toMatchObject({ body: { code: "notReplay" }, status: 409 });

    // Nor does an object that is not live run jobs without a mark: a stray name writes no backup.
    await runInDurableObject(
      stubOf("other-directory"),
      async (object: Directory, state) => {
        expect(await state.storage.getAlarm()).toBeNull();
        await object.alarm();
        await expect(object.runScheduled(ctx, Date.now())).rejects.toThrow(
          /^503 directoryNotLive/u
        );
        expect(await state.storage.getAlarm()).toBeNull();
        expect(await state.storage.get("jobs.backupAt")).toBeUndefined();
      }
    );
    const strayed = await bindings.MAIL.list({ prefix: "directory/backup/" });
    expect(strayed.objects.map((object) => object.key)).toEqual([key]);
    const kept = await bindings.MAIL.head(key);
    expect(kept?.etag).toBe(written?.etag);

    // The live Directory is never deleted: by the route, nor by the object itself.
    expect(await admin(ctx, "DELETE", { into: LIVE })).toMatchObject({
      body: { code: "liveDirectory" },
      status: 409,
    });
    expect(
      await (stubOf(LIVE) as unknown as DirectoryReplayRpc).discardReplay(ctx)
    ).toEqual({ refused: "liveDirectory" });
    expect(
      await (stubOf(LIVE) as unknown as DirectoryReplayRpc).replayStep(
        ctx,
        seeded.date
      )
    ).toEqual({ refused: "liveDirectory" });

    expect(await admin(ctx, "DELETE", { into: "rehearsal-b" })).toEqual({
      body: { deleted: true, into: "rehearsal-b" },
      status: 200,
    });
    await runInDurableObject(target, async (_object, state) => {
      expect(await state.storage.get(REPLAY_KEY)).toBeUndefined();
      expect(await state.storage.getAlarm()).toBeNull();
      const [audit] = state.storage.sql
        .exec<{ n: number }>("SELECT count(*) AS n FROM audit")
        .toArray();
      expect(audit?.n).toBe(0);
    });

    // The name takes another replay on the same instance; a delete, or another step, while a step
    // runs is refused.
    await runInDurableObject(target, async (object: Directory) => {
      const first = object.replayStep(ctx, seeded.date);
      expect(await object.discardReplay(ctx)).toEqual({
        refused: "replayRunning",
      });
      expect(await object.replayStep(ctx, seeded.date)).toEqual({
        refused: "replayRunning",
      });
      expect(await first).toMatchObject({ pending: { phase: "held" } });
    });
    const again = await replayAll(ctx, {
      from: seeded.date,
      into: "rehearsal-b",
    });
    expect(again.last).toMatchObject({
      body: { digest: seeded.digest, matches: true },
      status: 200,
    });
    expect(
      await (target as unknown as DirectoryReplayRpc).discardReplay(ctx)
    ).toEqual({ discarded: true });
  });
});
