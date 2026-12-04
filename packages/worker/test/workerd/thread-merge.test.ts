/// <reference types="@cloudflare/vitest-plugin/types" />
/* oxlint-disable no-await-in-loop -- compare sequential state transitions and query cursors */
import { DEFAULT_LIMITS, METHODS } from "@cubby/jmap";
import type { MethodContext } from "@cubby/jmap";
import { Panic, Result } from "@cubby/result";
import { chunk, placeholders } from "@cubby/sql";
import { durableObjectDb } from "@cubby/sql/durable-object";
import { AccountStore, InvariantTracker } from "@cubby/store";
import type { Db } from "@cubby/store";
import { env, runInDurableObject } from "cloudflare:test";
import { expect, test } from "vitest";

import type { StoreContext } from "../../../store/src/core/context";
import { mutate } from "../../../store/src/core/transaction";
import type { Tx } from "../../../store/src/core/tx";
import { deliverIn } from "../../../store/src/mail/email-store";
import { mergeThreads } from "../../../store/src/mail/write-steps";
import { applyEmailEffectsIn } from "../../../store/src/submission/submission-store";
import { record } from "../../../store/test/fixtures";
import {
  mergeDelivery,
  seedThreadMerge,
} from "../../../store/test/workerd/thread-merge-fixture";
import type { Account } from "../../src/account/account-do";
import { internalContext } from "../../src/contracts";
import type { Env } from "../../src/env";
import { measure, meterObject } from "./perf-meter";

const NOW = Date.parse("2026-10-15T12:00:00Z");
const bindings = env as unknown as Env;
const ctx = internalContext("merge-marker", "merge-test", "user", "admin");

// Frozen merge implementation from d5bf67e, keeping each Email's first Thread as v13 does. Differential tests use the same commit path with
// this per-Email bookkeeping to check that bulk Changes preserve the original semantics.
const referenceMerge = (
  { db }: StoreContext,
  tx: Tx,
  threadIds: readonly number[]
): number => {
  const sizes = new Map<number, number>();
  for (const slice of chunk(threadIds, 90)) {
    for (const row of db.exec<{ threadId: number; n: number }>(
      `SELECT threadId, count(*) AS n FROM emails WHERE threadId IN (${placeholders(slice.length)}) GROUP BY threadId`,
      ...slice
    )) {
      sizes.set(row.threadId, row.n);
    }
  }
  const ordered = [...threadIds].toSorted(
    (a, b) => (sizes.get(b) ?? 0) - (sizes.get(a) ?? 0) || a - b
  );
  const [survivor, ...absorbed] = ordered;
  if (survivor === undefined) {
    throw new Panic({ message: "merge with no Threads" });
  }
  for (const threadId of absorbed) {
    // The counters move as the store's do today (ADR 0029): the comparison is of the Changes.
    tx.mergeThread(threadId, survivor);
    const moved = db.exec<{ id: number }>(
      "SELECT id FROM emails WHERE threadId = ?",
      threadId
    );
    // Plus v13's first Thread (ADR 0020), so the rows compare equal.
    db.run(
      "UPDATE emails SET firstThreadId = coalesce(firstThreadId, threadId), threadId = ? WHERE threadId = ?",
      survivor,
      threadId
    );
    for (const { id } of moved) {
      tx.record("Email", id, "updated");
    }
    db.run(
      "UPDATE thread_refs SET threadId = ? WHERE threadId = ?",
      survivor,
      threadId
    );
    db.run("DELETE FROM threads WHERE id = ?", threadId);
    tx.record("Thread", threadId, "destroyed");
  }
  tx.record("Thread", survivor, "updated");
  return survivor;
};

const database = (db: Db) =>
  Object.fromEntries(
    [
      ["emails", "id"],
      ["threads", "id"],
      ["thread_refs", "messageId"],
      ["changes", "changeId, type, objectId, op"],
      ["mailboxes", "id"],
      ["meta", "key"],
      ["memberships", "mailboxId, uid"],
      ["keywords", "emailId, keyword"],
      ["tombstones", "mailboxId, uid"],
      ["blobs", "hash"],
      ["submissions", "id"],
      ["submission_blobs", "hash"],
      ["jobs", "id"],
      ["send_log", "recipient, at, submissionId"],
    ].map(([table, order]) => [
      table,
      db.exec(`SELECT * FROM ${table} ORDER BY ${order}`),
    ])
  );

const fixture = (name: string, sizes: readonly number[], reference = false) => {
  const stub = bindings.ACCOUNT.get(
    bindings.ACCOUNT.idFromName(name)
  ) as DurableObjectStub<Account>;
  return runInDurableObject(stub, async (object: Account, state) => {
    const holder = object as unknown as { env: Env };
    holder.env = { ...holder.env, INTERNAL_MARKER: "merge-marker" };
    const db = durableObjectDb(state.storage);
    // The reference run swaps the merge every placement makes (`StoreOptions.mergeThreads`).
    const store = new AccountStore(db, {
      now: () => NOW,
      ...(reference && { mergeThreads: referenceMerge }),
    });
    store.initialize("merge-test");
    // The Account constructor used the object's name and wall clock before this fixed-clock fixture.
    db.run("UPDATE meta SET value = 'merge-test' WHERE key = 'account_id'");
    db.run("UPDATE changes SET at = ?", NOW);
    db.run("DELETE FROM jobs");
    await state.storage.deleteAlarm();
    const tracker = new InvariantTracker(db);
    const inbox = store.mailboxIdByRole("inbox");
    const archive = store.mailboxIdByRole("archive");
    const ids: string[][] = [];
    for (const [thread, size] of sizes.entries()) {
      const members: string[] = [];
      for (let member = 0; member < size; member += 1) {
        members.push(
          store
            .deliver(
              record({
                blobHash: `seed-${thread}-${member}`,
                inReplyTo:
                  member === 0 ? [`missing-${thread}`] : [`t${thread}-0`],
                messageId: [`t${thread}-${member}`],
              }),
              {
                keywords: [[], ["$seen"], ["$draft"]][member % 3] ?? [],
                mailboxIds: member % 2 === 0 ? [inbox, archive] : [archive],
              }
            )
            .unwrap().emailId
        );
        expect(store.getEmail(members.at(-1) ?? "")?.threadId).toBe(
          String(thread + 1)
        );
        expect(tracker.check()).toEqual([]);
      }
      ids.push(members);
    }
    store
      .deliver(record({ blobHash: "unrelated", subject: "different" }), {
        keywords: [],
        mailboxIds: [inbox],
      })
      .unwrap();
    expect(tracker.check()).toEqual([]);
    const identityId = store
      .createIdentity({ email: "me@example.org" })
      .unwrap();
    expect(tracker.check()).toEqual([]);
    return {
      archive,
      db,
      identityId,
      ids,
      inbox,
      reference,
      store,
      stub,
      tracker,
    };
  });
};

const method = async (
  store: AccountStore,
  db: Db,
  name: string,
  args: Record<string, unknown>
) => {
  const handler = METHODS.get(name);
  if (handler?.kind !== "account") {
    throw new Error(`missing Account method ${name}`);
  }
  const context: MethodContext = {
    account: () => null,
    accountId: "merge-test",
    createdIds: new Map(),
    db,
    emit: () => {
      throw new Error("unexpected implicit response");
    },
    limits: DEFAULT_LIMITS,
    now: () => NOW,
    role: "admin",
    store,
  };
  const result = await handler.handler(
    { accountId: "merge-test", ...args },
    context
  );
  return result.unwrap();
};

type Scenario =
  | "delivery"
  | "replacement"
  | "replacement-destroy"
  | "merge-only"
  | "composed";

/** Cross the pagination boundary inside the merge's single change id. */
const changePages = async (
  store: AccountStore,
  db: Db,
  name: string,
  sinceState: string | undefined
) => {
  const pages = [];
  let cursor = sinceState;
  for (let page = 0; page < 20; page += 1) {
    const result = await method(store, db, name, {
      maxChanges: 2,
      sinceState: cursor,
    });
    pages.push(result);
    if (!result.hasMoreChanges) {
      return pages;
    }
    cursor = String(result.newState);
  }
  throw new Error("changes pagination did not finish");
};

/** Run the same public mutation or synthetic composition on either merge implementation. */
const mutateFixture = (
  f: Awaited<ReturnType<typeof fixture>>,
  sizes: readonly number[],
  scenario: Scenario
): void => {
  const { store, ids, inbox, identityId } = f;
  const input = record({
    blobHash: "bridge",
    messageId: ["bridge"],
    references: sizes.map((_, i) => `t${i}-0`),
  });
  const placement = { inbound: true, keywords: [], mailboxIds: [inbox] };
  if (scenario === "delivery") {
    const survivor = sizes.indexOf(Math.max(...sizes)) + 1;
    expect(store.deliver(input, placement).unwrap().threadId).toBe(
      String(survivor)
    );
  } else if (scenario === "replacement" || scenario === "replacement-destroy") {
    const emailId = ids[0]?.[0] ?? "";
    store
      .createSubmission({
        emailId,
        envelope: {},
        holdUntil: null,
        identityId,
        mimeHash: "rewritten-mime",
        mimeSize: 1000,
        onSuccessDestroyEmail: scenario === "replacement-destroy",
        onSuccessUpdateEmail: { keywords: { add: ["$seen"] } },
        origin: "jmap",
        recipients: ["to@example.org"],
        replacement: { placement, record: input },
        threadId: store.getEmail(emailId)?.threadId ?? "",
        undoWindowSeconds: 0,
      })
      .unwrap();
  } else {
    // The synthetic compositions drive the store's internal transaction steps on its own context.
    const { ctx: storeCtx } = store as unknown as { ctx: StoreContext };
    const merge = f.reference ? referenceMerge : mergeThreads;
    mutate(storeCtx, (tx) => {
      const survivor = merge(storeCtx, tx, [1, 2]);
      if (scenario === "composed") {
        const moved = ids[1]?.[0] ?? "";
        applyEmailEffectsIn(storeCtx, tx, moved, {
          updateEmail: { keywords: { add: ["$flagged"] } },
        });
        tx.record("Email", moved, "updated");
        const created = deliverIn(
          storeCtx,
          tx,
          { ...input, references: ["t0-0"] },
          placement
        ).unwrap();
        // The first survivor is absorbed by a larger Thread. The newly created Email is moved too.
        expect(merge(storeCtx, tx, [survivor, 3])).toBe(3);
        applyEmailEffectsIn(storeCtx, tx, ids[0]?.[0] ?? "", {
          destroyEmail: true,
        });
        tx.record("Email", created.emailId, "updated");
      }
      return Result.ok();
    }).unwrap();
  }
};

const exercise = async (
  sizes: readonly number[],
  scenario: Scenario,
  reference: boolean
) => {
  const f = await fixture(
    `equivalence-${sizes.join("-")}-${scenario}-${reference}`,
    sizes,
    reference
  );
  return runInDurableObject(f.stub, async (object: Account, state) => {
    const { store, db, tracker, ids, inbox, archive } = f;
    const before = await object.currentState(ctx);
    const queries = [];
    for (const collapseThreads of [false, true]) {
      for (const filter of [
        {},
        { inMailbox: inbox },
        { inMailbox: archive },
        { someInThreadHaveKeyword: "$seen" },
      ]) {
        const args = {
          collapseThreads,
          filter,
          sort: [{ isAscending: false, property: "receivedAt" }],
        };
        const result = await method(store, db, "Email/query", args);
        queries.push({ ...args, sinceQueryState: result.queryState });
      }
    }
    mutateFixture(f, sizes, scenario);
    expect(tracker.check()).toEqual([]);
    // A composed send left a job; keep it away from the test's observation window.
    await state.storage.deleteAlarm();
    const after = await object.currentState(ctx);
    const emailChanges = await method(store, db, "Email/changes", {
      sinceState: before.changed.Email,
    });
    const threadChanges = await method(store, db, "Thread/changes", {
      sinceState: before.changed.Thread,
    });
    const emailPages = await changePages(
      store,
      db,
      "Email/changes",
      before.changed.Email
    );
    const threadPages = await changePages(
      store,
      db,
      "Thread/changes",
      before.changed.Thread
    );
    const queryChanges = [];
    for (const query of queries) {
      queryChanges.push(await method(store, db, "Email/queryChanges", query));
    }
    const rows = db.exec<{ objectId: string; op: string }>(
      "SELECT objectId, op FROM changes WHERE type = 'Email' AND changeId = (SELECT value FROM meta WHERE key = 'change_counter') ORDER BY objectId"
    );
    expect(new Set(rows.map((r) => r.objectId)).size).toBe(rows.length);
    expect(after.changed.Email).not.toBe(before.changed.Email);
    expect(after.changed.Thread).not.toBe(before.changed.Thread);
    expect(after.changed.EmailDelivery).toBe(
      scenario === "delivery"
        ? after.changed.Email
        : before.changed.EmailDelivery
    );
    if (scenario === "replacement-destroy") {
      expect(rows.some((r) => r.op === "created")).toBe(false);
      expect(rows.find((r) => r.objectId === ids[0]?.[0])?.op).toBe(
        "destroyed"
      );
    }
    await state.storage.deleteAlarm();
    return {
      before,
      database: database(db),
      emailChanges,
      emailPages,
      push: after,
      queryChanges,
      threadChanges,
      threadPages,
    };
  });
};

test.each([
  { scenario: "delivery", sizes: [2, 2, 1] },
  { scenario: "delivery", sizes: [1, 4, 2] },
  { scenario: "delivery", sizes: [3, 1] },
  { scenario: "delivery", sizes: [12, 24, 17] },
  { scenario: "replacement", sizes: [1, 4, 2] },
  { scenario: "replacement-destroy", sizes: [1, 4, 2] },
  { scenario: "merge-only", sizes: [2, 1, 6] },
  { scenario: "composed", sizes: [2, 1, 6] },
] as const)(
  "merge matches the original: $scenario, $sizes",
  async ({ sizes, scenario }) => {
    const expected = await exercise(sizes, scenario, true);
    expect(await exercise(sizes, scenario, false)).toEqual(expected);
  }
);

test.each(["move", "changes"])(
  "a fault during %s rolls the whole merge back",
  async (stage) => {
    const f = await fixture(`rollback-${stage}`, [3, 2, 1]);
    await runInDurableObject(f.stub, () => {
      const before = database(f.db);
      f.db.run(
        stage === "move"
          ? "CREATE TRIGGER merge_fault BEFORE UPDATE OF threadId ON emails WHEN OLD.threadId = 3 BEGIN SELECT RAISE(ABORT, 'merge fault'); END"
          : "CREATE TRIGGER merge_fault BEFORE INSERT ON changes WHEN NEW.type = 'Email' AND NEW.op = 'updated' AND NEW.objectId = '6' BEGIN SELECT RAISE(ABORT, 'merge fault'); END"
      );
      expect(() =>
        f.store.deliver(
          record({ blobHash: "bridge", references: ["t0-0", "t1-0", "t2-0"] }),
          {
            inbound: true,
            keywords: [],
            mailboxIds: [f.inbox],
          }
        )
      ).toThrow("merge fault");
      expect(database(f.db)).toEqual(before);
      expect(f.tracker.check()).toEqual([]);
    });
  }
);

test.each([
  { merged: true, total: 5000 },
  { merged: false, total: 20_000 },
])(
  "a delivery citing 50 Threads of $total Emails merges them: $merged",
  async ({ merged, total }) => {
    const stub = bindings.ACCOUNT.get(
      bindings.ACCOUNT.idFromName(`merge-cap-${total}`)
    );
    await runInDurableObject(stub, async (_object, state) => {
      const db = durableObjectDb(state.storage);
      const store = new AccountStore(db, { now: () => NOW });
      store.initialize("merge-cap");
      db.run("DELETE FROM jobs");
      await state.storage.deleteAlarm();
      seedThreadMerge(db, total);
      // The fixture leaves out the text index, which merging never reads; empty rows keep it in step.
      db.run("INSERT INTO fts_docs (rowid) SELECT id FROM emails");
      const tracker = new InvariantTracker(db);
      expect(tracker.check()).toEqual([]);
      const [before] = db.exec<{ value: number }>(
        "SELECT value FROM meta WHERE key = 'change_counter'"
      );
      const delivered = store
        .deliver(mergeDelivery(total), {
          inbound: true,
          keywords: [],
          mailboxIds: [store.mailboxIdByRole("inbox")],
        })
        .unwrap();
      expect(tracker.check()).toEqual([]);
      // Past the cap the Email joins the largest Thread, the lowest id of equals, and nothing moves.
      expect(delivered.threadId).toBe("1");
      expect(
        db.exec("SELECT count(DISTINCT threadId) AS n FROM emails")
      ).toEqual([{ n: merged ? 1 : 50 }]);
      expect(
        db.exec(
          "SELECT op, count(*) AS n FROM changes WHERE type = 'Email' AND changeId > ? GROUP BY op",
          before?.value ?? 0
        )
      ).toEqual([
        { n: 1, op: "created" },
        ...(merged ? [{ n: total - total / 50, op: "updated" }] : []),
      ]);
    });
  }
);

test.each([5000, 20_000])(
  "merge bookkeeping stays bounded at %i Emails",
  async (total) => {
    const stub = bindings.ACCOUNT.get(
      bindings.ACCOUNT.idFromName(`merge-work-${total}`)
    );
    const probe = await meterObject(stub);
    await runInDurableObject(stub, async (_object, state) => {
      const db = durableObjectDb(state.storage);
      new AccountStore(db).initialize("merge-work");
      db.run("DELETE FROM jobs");
      await state.storage.deleteAlarm();
      seedThreadMerge(db, total);
    });
    const work = await measure(probe, () =>
      runInDurableObject(stub, (_object, state) => {
        const store = new AccountStore(durableObjectDb(state.storage), {
          now: () => NOW,
        });
        expect(
          store
            .deliver(mergeDelivery(total), {
              inbound: true,
              keywords: [],
              mailboxIds: [store.mailboxIdByRole("inbox")],
            })
            .unwrap().threadId
        ).toBe("1");
      })
    );
    expect.soft(work.statements).toBeLessThan(550);
    expect.soft(work.returnedRows).toBeLessThan(550);
    expect.soft(work.largestRowSet).toBeLessThanOrEqual(50);
  }
);
