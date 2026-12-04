/// <reference types="@cloudflare/vitest-plugin/types" />
// The Directory's R2 calls past their deadline (`src/r2-deadline.ts`), as on staging on 2026-10-25:
// the job run fails retryably, keeps nothing it did not finish, and the Directory answers meanwhile.
import { DirectoryStore } from "@cubby/directory";
import { durableObjectDb } from "@cubby/sql/durable-object";
import { env, runInDurableObject } from "cloudflare:test";
import { describe, expect, test, vi } from "vitest";

import { internalContext } from "../../src/contracts";
import type { PushDirectoryRpc } from "../../src/contracts";
import {
  directoryBackupKey,
  directoryBackupSlice,
  startDirectorySnapshot,
} from "../../src/directory/backup";
import type { Directory } from "../../src/directory/directory-do";
import { directoryFacts, REPLAY_KEY } from "../../src/directory/restore";
import type { DirectoryReplayRpc } from "../../src/directory/restore";
import type { Env } from "../../src/env";
import { R2_CALL_TIMEOUT_MS } from "../../src/r2-deadline";

const bindings = env as unknown as Env;
const MARKER = "directory-r2-deadline-marker";
const context = internalContext(MARKER, "directory-r2-deadline");
bindings.INTERNAL_MARKER = MARKER;
bindings.BACKUP_KEY = btoa(String.fromCodePoint(...new Uint8Array(32).fill(9)));
/** A multipart upload's `complete` has 30 s (`COMPLETE_TIMEOUT_MS`). */
const COMPLETE_TIMEOUT_MS = 30_000;

type Stalled = "list" | "delete" | "get" | "complete" | "createMultipartUpload";

/** Waits for the stalled call to be reached, which takes a few rounds of storage I/O. */
const IO_WAIT = { interval: 5, timeout: 5000 };

/** A new User and its Personal Account at `example.test` in the Directory's `storage`. */
const newUser = (storage: DurableObjectStorage, local: string) => {
  const store = new DirectoryStore(durableObjectDb(storage));
  const domain = store.addDomain("example.test", "zone").unwrap();
  for (const status of ["routing", "routed"] as const) {
    store.recordDomainStep(domain.id, { name: status, status }).unwrap();
  }
  return store.createUser({ address: `${local}@example.test` }).unwrap();
};

const stubOf = (name: string) =>
  bindings.DIRECTORY.get(bindings.DIRECTORY.idFromName(name));

/**
 * The Directory `name`, live unless `live` names another, its alarm cleared so only the test runs
 * its jobs, and its `MAIL` calls of the kind `call` never settling while `stall.on`.
 */
const stalledDirectory = async (name: string, call: Stalled, live = name) => {
  bindings.DIRECTORY_NAME = live;
  const stall = { on: true, stalled: 0 };
  const never = <T>(): Promise<T> => {
    stall.stalled += 1;
    // oxlint-disable-next-line promise/avoid-new -- an R2 call that never settles
    return new Promise<T>(() => {});
  };
  const stub = stubOf(name);
  await runInDurableObject(stub, async (object: Directory, state) => {
    await state.storage.deleteAlarm();
    const wrapped = object as unknown as { env: Env };
    const mail = bindings.MAIL;
    wrapped.env = {
      ...wrapped.env,
      MAIL: new Proxy(mail, {
        get: (bucket, property) => {
          const value = Reflect.get(bucket, property) as (
            ...args: unknown[]
          ) => unknown;
          if (property === call) {
            return (...args: unknown[]) =>
              stall.on ? never() : value.apply(bucket, args);
          }
          if (property === "resumeMultipartUpload" && call === "complete") {
            return (...args: unknown[]) => {
              const upload = value.apply(bucket, args) as R2MultipartUpload;
              return new Proxy(upload, {
                get: (target, key) => {
                  const member = Reflect.get(target, key) as unknown;
                  if (key === "complete" && stall.on) {
                    return () => never();
                  }
                  return typeof member === "function"
                    ? member.bind(target)
                    : member;
                },
              });
            };
          }
          return value.bind(bucket);
        },
      }),
    };
  });
  return {
    rpc: stub as unknown as PushDirectoryRpc,
    stall,
    stub,
  };
};

/** The outcome of `run` as text, so a rejection is never left unhandled while timers advance. */
const settled = async (run: Promise<unknown>): Promise<string> => {
  try {
    await run;
    return "done";
  } catch (error) {
    return `threw ${String(error)}`;
  }
};

/**
 * Runs the Directory's jobs at `now` with R2 stalled: once the stalled call is reached, checks that
 * the Directory still answers another request, then advances its timers by `ms`. Returns how the
 * run ended.
 */
const runPastStall = async (
  directory: Awaited<ReturnType<typeof stalledDirectory>>,
  now: number,
  ms: number
): Promise<string> => {
  const { rpc, stall, stub } = directory;
  await runInDurableObject(stub, () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  });
  try {
    const run = settled(rpc.runScheduled(context, now));
    await vi.waitFor(() => {
      expect(stall.stalled).toBe(1);
    }, IO_WAIT);
    // The job run waits on R2; another request does not wait on the job.
    expect(await rpc.sandboxDomains(context)).toEqual(["example.test"]);
    await runInDurableObject(stub, async () => {
      await vi.advanceTimersByTimeAsync(ms);
    });
    return await run;
  } finally {
    await runInDurableObject(stub, () => {
      vi.useRealTimers();
    });
  }
};

describe("Directory R2 calls past their deadline", () => {
  test.each(["list", "delete"] as const)(
    "an erasure whose R2 %s never settles fails retryably, erases nothing, and a later run finishes it",
    async (call) => {
      const directory = await stalledDirectory(`erase-${call}-stall`, call);
      const { accountId } = await runInDurableObject(
        directory.stub,
        (_object, state) => {
          const created = newUser(state.storage, `erase-${call}`);
          new DirectoryStore(durableObjectDb(state.storage))
            .deleteUser(created.user.id, { eraseAfterMs: 0 })
            .unwrap();
          return { accountId: created.account.id };
        }
      );
      const prefix = `acct/${accountId}/`;
      const left = async (): Promise<number> => {
        const page = await bindings.MAIL.list({ prefix });
        return page.objects.length;
      };
      await bindings.MAIL.put(`${prefix}a`, "a");
      await bindings.MAIL.put(`${prefix}b`, "b");
      const now = Date.now();

      expect(await runPastStall(directory, now, R2_CALL_TIMEOUT_MS)).toMatch(
        /^threw .*Account erasure failed/u
      );
      await runInDurableObject(directory.stub, async (_object, state) => {
        const store = new DirectoryStore(durableObjectDb(state.storage));
        // Not erased: the erasure began, and its row stays until every delete has answered.
        expect(store.getAccount(accountId).isOk()).toBe(true);
        expect(store.dueErasures()).toEqual([accountId]);
        expect(await state.storage.get("jobs.failed")).toBe(true);
        // Retried within ERASE_RETRY, not at the next tick.
        expect(
          await state.storage.get<number>("jobs.nextWakeAt")
        ).toBeLessThanOrEqual(now + 30_000);
      });
      // A delete R2 applies late takes only objects the erasure deletes anyway; the next run lists
      // the prefix again from its start and finishes only once every delete has answered.
      expect(await left()).toBe(2);

      directory.stall.on = false;
      expect(
        await settled(directory.rpc.runScheduled(context, now + 30_000))
      ).toBe("done");
      await runInDurableObject(directory.stub, (_object, state) => {
        const store = new DirectoryStore(durableObjectDb(state.storage));
        expect(store.getAccount(accountId).isErr()).toBe(true);
      });
      expect(await left()).toBe(0);
    }
  );

  test("a backup whose multipart complete never settles records no backup, keeps its position, and completes on a later run", async () => {
    const directory = await stalledDirectory("backup-stall", "complete");
    await runInDurableObject(directory.stub, (_object, state) => {
      newUser(state.storage, "backup");
    });
    const now = Date.now();
    const key = directoryBackupKey(new Date(now).toISOString().slice(0, 10));
    // The day's key is shared: the erasure tests' runs wrote their own Directory's backup there.
    await bindings.MAIL.delete(key);

    // The backup's failure is its own: the run goes on and alerts `directoryBackupFailed`.
    expect(await runPastStall(directory, now, COMPLETE_TIMEOUT_MS)).toBe(
      "done"
    );
    await runInDurableObject(directory.stub, async (_object, state) => {
      expect(await state.storage.get("jobs.backupFailed")).toBe(true);
      expect(await state.storage.get("jobs.backupDigest")).toBeUndefined();
      expect(await state.storage.get("jobs.backupState")).toBeDefined();
    });
    expect(await bindings.MAIL.head(key)).toBeNull();

    directory.stall.on = false;
    expect(
      await settled(directory.rpc.runScheduled(context, now + 300_000))
    ).toBe("done");
    await runInDurableObject(directory.stub, async (_object, state) => {
      expect(await state.storage.get("jobs.backupFailed")).toBe(false);
      expect(await state.storage.get("jobs.backupDigest")).toEqual(
        expect.any(String)
      );
      expect(await state.storage.get("jobs.backupState")).toBeUndefined();
    });
    expect(await bindings.MAIL.head(key)).not.toBeNull();
  });

  test("a backup whose start never settles is tried again the same day, not the next", async () => {
    const directory = await stalledDirectory(
      "backup-start-stall",
      "createMultipartUpload"
    );
    await runInDurableObject(directory.stub, (_object, state) => {
      newUser(state.storage, "backup-start");
    });
    const now = Date.now();
    const key = directoryBackupKey(new Date(now).toISOString().slice(0, 10));
    await bindings.MAIL.delete(key);

    expect(await runPastStall(directory, now, R2_CALL_TIMEOUT_MS)).toBe("done");
    await runInDurableObject(directory.stub, async (_object, state) => {
      expect(await state.storage.get("jobs.backupFailed")).toBe(true);
      expect(await state.storage.get("jobs.backupState")).toBeUndefined();
      expect(await state.storage.get("jobs.backupAt")).toBe(now + 300_000);
    });

    directory.stall.on = false;
    expect(
      await settled(directory.rpc.runScheduled(context, now + 300_000))
    ).toBe("done");
    await runInDurableObject(directory.stub, async (_object, state) => {
      expect(await state.storage.get("jobs.backupFailed")).toBe(false);
      expect(await state.storage.get("jobs.backupDigest")).toEqual(
        expect.any(String)
      );
    });
    expect(await bindings.MAIL.head(key)).not.toBeNull();
  });

  test("a replay step whose dump read never settles fails as r2Stalled, and a rerun goes on from the last step", async () => {
    const live = "replay-live";
    bindings.DIRECTORY_NAME = live;
    const facts = () =>
      runInDurableObject(stubOf(live), async (_object, state) => ({
        facts: directoryFacts(durableObjectDb(state.storage)),
        replay: await state.storage.get(REPLAY_KEY),
      }));
    const dump = await runInDurableObject(
      stubOf(live),
      async (_object, state) => {
        newUser(state.storage, "replay");
        const db = durableObjectDb(state.storage);
        let snapshot = await startDirectorySnapshot(
          db,
          bindings.MAIL,
          bindings.BACKUP_KEY,
          Date.now()
        );
        for (;;) {
          // oxlint-disable-next-line no-await-in-loop -- one slice after another
          const slice = await directoryBackupSlice(
            db,
            bindings.MAIL,
            bindings.BACKUP_KEY,
            snapshot
          );
          if (!slice.next) {
            return { digest: slice.digest, key: snapshot.key };
          }
          snapshot = slice.next;
        }
      }
    );
    const before = await facts();
    const directory = await stalledDirectory("replay-target", "get", live);
    const target = directory.stub as unknown as DirectoryReplayRpc;
    await runInDurableObject(directory.stub, () => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    });
    let answer: unknown;
    try {
      const replay = target.replayStep(context, dump.key);
      await vi.waitFor(() => {
        expect(directory.stall.stalled).toBe(1);
      }, IO_WAIT);
      await runInDurableObject(directory.stub, async () => {
        await vi.advanceTimersByTimeAsync(R2_CALL_TIMEOUT_MS);
      });
      answer = await replay;
    } finally {
      await runInDurableObject(directory.stub, () => {
        vi.useRealTimers();
      });
    }
    expect(answer).toEqual({ failed: expect.stringMatching(/^r2Stalled:/u) });

    // R2 answers again: the same replay goes on from where the failed step left it and matches;
    // the target takes no other dump's replay.
    directory.stall.on = false;
    let answer2 = await target.replayStep(context, dump.key);
    while ("pending" in answer2) {
      // oxlint-disable-next-line no-await-in-loop -- one step after another
      answer2 = await target.replayStep(context, dump.key);
    }
    expect(answer2).toMatchObject({
      digest: dump.digest,
      dumpDigest: dump.digest,
    });
    expect(
      await target.replayStep(
        context,
        "directory/snapshot/2026-01-01T00-00-00-000Z.jsonl.gz"
      )
    ).toEqual({ refused: "targetNotEmpty" });
    expect(await facts()).toEqual(before);
  });
});
