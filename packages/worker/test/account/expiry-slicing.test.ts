import { openNodeDb } from "@cubby/sql/node";
import type { NodeDb } from "@cubby/sql/node";
/* oxlint-disable no-await-in-loop -- each alarm must finish before the next slice starts */
import { AccountStore, migrate } from "@cubby/store";
import { afterEach, expect, test, vi } from "vitest";

import { runJobs } from "../../src/account/jobs";
import type { JobContext } from "../../src/account/jobs";
import {
  enqueue,
  HOUR,
  migrateAccount,
  putMeta,
} from "../../src/account/persistence";
import type { Job } from "../../src/account/persistence";
import { noMetrics } from "../../src/metrics/points";

const NOW = 1_790_000_000_000;
const opened: NodeDb[] = [];
type Expiry = "upload" | "share";

const seed = (db: NodeDb, kind: Expiry, total: number): void => {
  const sequence =
    "WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ?)";
  if (kind === "upload") {
    db.run(
      `${sequence} INSERT INTO uploads(blobId, size, sha256, createdAt, expiresAt)
      SELECT 'u' || printf('%05d', i), 1, 'hash', 0, ? FROM n`,
      total,
      NOW
    );
  } else {
    db.run(
      `${sequence} INSERT INTO shares(id, blobHash, token, name, type, size, expiresAt, createdAt, createdChange, updatedChange)
      SELECT printf('%05d', i), 'hash', 't' || printf('%05d', i), 'file', 'text/plain', 1, ?, 0, 0, 0 FROM n`,
      total,
      NOW
    );
  }
  putMeta(db, "used_bytes", total);
  enqueue(db, `${kind} expiry`, NOW);
};

const setup = (kind: Expiry, total: number, replicated = false) => {
  const db = openNodeDb();
  opened.push(db);
  migrate(db);
  migrateAccount(db);
  const clock = { now: NOW };
  vi.spyOn(Date, "now").mockImplementation(() => clock.now);
  const store = new AccountStore(db, { now: () => clock.now });
  store.initialize("expiry");
  db.run("DELETE FROM jobs");
  seed(db, kind, total);
  const primary = vi.fn((_keys: string | string[]) => {
    clock.now += 200;
    return Promise.resolve();
  });
  const replica = vi.fn((_keys: string | string[]) => {
    clock.now += 200;
    return Promise.resolve();
  });
  const post = vi.fn((_context: unknown, _tokens: { shareId: string }[]) =>
    Promise.resolve()
  );
  const context = (): JobContext =>
    ({
      accountId: "expiry",
      bucket: { delete: primary } as unknown as R2Bucket,
      ...(replicated
        ? { replica: { delete: replica } as unknown as R2Bucket }
        : {}),
      db,
      directory: {
        deleteShareToken: () => Promise.resolve(),
        putShareTokens: post,
      },
      internal: { requestId: "expiry" },
      metrics: noMetrics,
      now: clock.now,
      sendMime: new Map(),
      store: new AccountStore(db, { now: () => clock.now }),
      waitUntil: () => {},
    }) as unknown as JobContext;
  const job = (jobKind = `${kind} expiry`): Job => {
    const [row] = db.exec<Job>("SELECT * FROM jobs WHERE kind = ?", jobKind);
    if (!row) {
      throw new Error(`Missing ${jobKind} job`);
    }
    return row;
  };
  const remaining = (): number =>
    db.exec<{ n: number }>(
      `SELECT count(*) AS n FROM ${kind === "upload" ? "uploads" : "shares"}`
    )[0]?.n ?? 0;
  return { clock, context, db, job, post, primary, remaining, replica, store };
};

afterEach(() => {
  for (const db of opened.splice(0)) {
    db.close();
  }
  vi.restoreAllMocks();
});

test.each([
  ["upload", 10_000, false],
  ["upload", 10_000, true],
  ["share", 500, false],
  ["share", 500, true],
] as const)(
  "drains %s expiry (%i rows, replication=%s) in bounded alarms",
  async (kind, total, replicated) => {
    const h = setup(kind, total, replicated);
    const exec = vi.spyOn(h.db, "exec");
    const run = vi.spyOn(h.db, "run");
    const slices: { deletes: number; statements: number }[] = [];
    while (h.remaining() > 0 && slices.length < 200) {
      h.clock.now = h.job().dueAt;
      const calls = h.primary.mock.calls.length + h.replica.mock.calls.length;
      const statements = exec.mock.calls.length + run.mock.calls.length;
      await runJobs(h.context());
      slices.push({
        deletes:
          h.primary.mock.calls.length + h.replica.mock.calls.length - calls,
        statements: exec.mock.calls.length + run.mock.calls.length - statements,
      });
    }
    console.log(
      JSON.stringify({
        alarms: slices.length,
        kind,
        maxDeletes: Math.max(...slices.map((s) => s.deletes)),
        maxStatements: Math.max(...slices.map((s) => s.statements)),
        replicated,
        totalStatements: slices.reduce((sum, s) => sum + s.statements, 0),
      })
    );
    expect(h.remaining()).toBe(0);
    expect(h.store.usage().usedBytes).toBe(0);
    expect(slices.length).toBeGreaterThan(1);
    // A primary/replica pair finishes before the checkpoint, so it may take six calls.
    expect(Math.max(...slices.map((s) => s.deletes))).toBeLessThanOrEqual(
      replicated ? 6 : 5
    );
    expect(Math.max(...slices.map((s) => s.statements))).toBeLessThan(200);
    const deleted = h.primary.mock.calls.flatMap(([keys]) => keys);
    expect(new Set(deleted).size).toBe(total);
    expect(deleted).toHaveLength(total);
    expect(h.replica.mock.calls).toEqual(
      replicated ? h.primary.mock.calls : []
    );
  }
);

test.each(["upload", "share"] as const)(
  "%s expiry spends only the budget left by an earlier job",
  async (kind) => {
    const h = setup(kind, kind === "upload" ? 10_000 : 10);
    h.db.run("UPDATE jobs SET dueAt = ?", NOW - 1);
    enqueue(h.db, "record outbound", NOW - 2, {
      rows: [
        {
          providerMessageId: "p",
          recipient: "a@example.org",
          submissionId: "",
        },
      ],
    });
    const context = h.context();
    context.directory.recordOutbounds = () => {
      h.clock.now += 800;
      return Promise.resolve();
    };
    await runJobs(context);
    expect(h.primary).toHaveBeenCalledTimes(1);
    expect(h.job().dueAt).toBe(h.clock.now + 1000);
  }
);

test.each([
  ["upload", "primary"],
  ["upload", "replica"],
  ["share", "primary"],
  ["share", "replica"],
] as const)(
  "%s keeps failed %s accounting, resumes, and rechecks renewed rows",
  async (kind, failure) => {
    const width = kind === "upload" ? 1000 : 1;
    const h = setup(kind, width * 3, true);
    const initial = h.store.usage().usedBytes;
    const failing = failure === "primary" ? h.primary : h.replica;
    failing
      .mockImplementationOnce(() => {
        expect(h.store.usage().usedBytes).toBe(initial);
        h.clock.now += 200;
        return Promise.resolve();
      })
      .mockImplementationOnce(() => {
        expect(h.store.usage().usedBytes).toBe(initial - width);
        h.clock.now += 200;
        return Promise.reject(new Error("R2 unavailable"));
      });
    vi.spyOn(console, "error").mockImplementation(() => {});
    await runJobs(h.context());
    expect(h.job().attempts).toBe(1);
    expect(h.remaining()).toBe(width * 2);
    expect(h.store.usage().usedBytes).toBe(initial - width);
    // Between alarms an Upload can be replaced, or a Share's expiry extended.
    const last = String(width * 3).padStart(5, "0");
    h.db.run(
      kind === "upload"
        ? "UPDATE uploads SET expiresAt = ? WHERE blobId = ?"
        : "UPDATE shares SET expiresAt = ? WHERE id = ?",
      NOW + 10 * HOUR,
      kind === "upload" ? `u${last}` : last
    );
    h.clock.now = h.job().dueAt;
    await runJobs(h.context());
    expect(h.job().attempts).toBe(0);
    expect(h.remaining()).toBe(1);
    expect(h.store.usage().usedBytes).toBe(1);
    const liveKey = `acct/expiry/${kind === "upload" ? "up/" : "share/t"}${last}`;
    expect(h.primary.mock.calls.flatMap(([keys]) => keys)).not.toContain(
      liveKey
    );
    expect(h.replica.mock.calls.flatMap(([keys]) => keys)).not.toContain(
      liveKey
    );
  }
);

test("daily token repost checkpoints chunks across the budget and a Directory failure", async () => {
  const h = setup("share", 1200);
  h.db.run("UPDATE shares SET expiresAt = ?", NOW + 10 * HOUR);
  const posted: string[] = [];
  let fail = false;
  h.post.mockImplementation((_context, tokens) => {
    h.clock.now += 200;
    if (fail) {
      fail = false;
      return Promise.reject(new Error("Directory unavailable"));
    }
    posted.push(...tokens.map((token) => token.shareId));
    return Promise.resolve();
  });
  await runJobs(h.context());
  expect(h.post).toHaveBeenCalledTimes(5);
  expect(JSON.parse(h.job().payloadJson)).toEqual({
    afterShareId: "00500",
    repostedAt: 0,
  });
  fail = true;
  vi.spyOn(console, "error").mockImplementation(() => {});
  h.clock.now = h.job().dueAt;
  await runJobs(h.context());
  expect(h.job().attempts).toBe(1);
  expect(JSON.parse(h.job().payloadJson)).toEqual({
    afterShareId: "00500",
    repostedAt: 0,
  });
  for (let alarm = 0; alarm < 2; alarm += 1) {
    h.clock.now = h.job().dueAt;
    const calls = h.post.mock.calls.length;
    await runJobs(h.context());
    expect(h.post.mock.calls.length - calls).toBeLessThanOrEqual(5);
  }
  expect(posted).toHaveLength(1200);
  expect(new Set(posted).size).toBe(1200);
  expect(h.job().dueAt).toBe(h.clock.now + HOUR);
  expect(h.primary).not.toHaveBeenCalled();
});

test("outbound posting shares the budget and retains unacknowledged rows and appends", async () => {
  const h = setup("share", 1);
  const rows = Array.from({ length: 500 }, (_, i) => ({
    providerMessageId: `p${i}`,
    recipient: `r${i}@example.org`,
    submissionId: "",
  }));
  const appended = {
    providerMessageId: "late",
    recipient: "late@example.org",
    submissionId: "",
  };
  enqueue(h.db, "record outbound", NOW, { rows });
  const posted: string[] = [];
  const context = h.context();
  context.directory.recordOutbounds = (_context, chunk) => {
    if (posted.length === 0) {
      h.db.run(
        "UPDATE jobs SET payloadJson = json_set(payloadJson, '$.rows[#]', json(?)) WHERE kind = 'record outbound'",
        JSON.stringify(appended)
      );
    }
    h.clock.now += 200;
    posted.push(...chunk.map((row) => row.recipient));
    return Promise.resolve();
  };
  await runJobs(context);
  expect(posted).toHaveLength(400);
  expect(JSON.parse(h.job("record outbound").payloadJson)).toEqual({
    rows: [...rows.slice(400), appended],
  });
  expect(h.job("record outbound").attempts).toBe(0);
  h.clock.now = h.job("record outbound").dueAt;
  await runJobs({ ...context, now: h.clock.now });
  expect(posted).toEqual([...rows, appended].map((row) => row.recipient));
  expect(
    h.db.exec("SELECT 1 FROM jobs WHERE kind = 'record outbound'")
  ).toEqual([]);
});

test("a destroyed Share's object is deleted from both copies and retried after a failure", async () => {
  const h = setup("share", 1, true);
  h.db.run("DELETE FROM jobs");
  enqueue(h.db, "share delete", NOW, { tokens: ["t1", "t2"] });
  h.replica.mockImplementationOnce(() =>
    Promise.reject(new Error("R2 unavailable"))
  );
  vi.spyOn(console, "error").mockImplementation(() => {});
  await runJobs(h.context());
  expect(h.job("share delete").attempts).toBe(1);
  h.clock.now = h.job("share delete").dueAt;
  await runJobs(h.context());
  expect(h.db.exec("SELECT 1 FROM jobs WHERE kind = 'share delete'")).toEqual(
    []
  );
  const keys = ["acct/expiry/share/t1", "acct/expiry/share/t2"];
  expect(h.primary.mock.calls.map(([key]) => key)).toEqual([keys[0], ...keys]);
  expect(h.replica.mock.calls.map(([key]) => key)).toEqual([keys[0], ...keys]);
});

test("a job started past the deadline keeps its failure backoff", async () => {
  const h = setup("share", 3);
  h.db.run("UPDATE jobs SET attempts = 4");
  const context = h.context();
  const exec = context.db.exec.bind(context.db);
  vi.spyOn(context.db, "exec").mockImplementationOnce((...args) => {
    // The due-jobs query overruns the whole budget.
    h.clock.now += 1500;
    return exec(...args);
  });
  await runJobs(context);
  expect(h.primary).not.toHaveBeenCalled();
  expect(h.job().attempts).toBe(4);
  expect(h.job().dueAt).toBe(h.clock.now + 1000);
  h.clock.now = h.job().dueAt;
  await runJobs(h.context());
  expect(h.remaining()).toBe(0);
  expect(h.job().attempts).toBe(0);
});
