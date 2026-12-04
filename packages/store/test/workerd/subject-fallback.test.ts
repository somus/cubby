import type { DeliveryRecord, MailAddress } from "@cubby/model";
import type { Db } from "@cubby/sql";
import { env, runInDurableObject } from "cloudflare:test";
import { expect, test, vi } from "vitest";

import { verifyInvariants } from "../../src/invariants/invariants";
import { address, record } from "../fixtures";
import type { AccountDO } from "./worker";

const NOW = Date.parse("2026-10-15T12:00:00Z");
const DAY = 86_400_000;

// The pre-cursor selection, kept as an oracle for chosen-Thread equivalence.
const previousFallback = (db: Db, incoming: DeliveryRecord): number | null => {
  const wanted = new Set(
    [...incoming.from, ...incoming.to, ...incoming.cc].map((a) =>
      a.email.toLowerCase()
    )
  );
  for (const { threadId } of db.exec<{ threadId: number }>(
    `SELECT threadId, max(receivedAt) AS last FROM emails
     WHERE normalizedSubject = 'STATUS' AND receivedAt >= ?
     GROUP BY threadId ORDER BY last DESC, threadId ASC`,
    NOW - 7 * DAY
  )) {
    const rows = db.exec<{ fromJson: string; toJson: string; ccJson: string }>(
      "SELECT fromJson, toJson, ccJson FROM emails WHERE threadId = ?",
      threadId
    );
    const known = new Set(
      rows.flatMap((row) =>
        [row.fromJson, row.toJson, row.ccJson].flatMap((json) =>
          (JSON.parse(json) as MailAddress[]).map((a) => a.email.toLowerCase())
        )
      )
    );
    if ([...wanted].some((value) => known.has(value))) {
      return threadId;
    }
  }
  return null;
};

const cases: {
  name: string;
  existing: Partial<DeliveryRecord>[];
  incoming?: Partial<DeliveryRecord>;
  expected: number | null;
}[] = [
  {
    existing: [
      { receivedAt: new Date(NOW - DAY).toISOString() },
      { receivedAt: new Date(NOW - 1000).toISOString() },
    ],
    expected: 2,
    name: "most recent candidate wins over the lowest id",
  },
  {
    existing: [{}, {}],
    expected: null,
    incoming: { from: [address("stranger@x")], to: [] },
    name: "miss creates a Thread",
  },
  {
    existing: [
      { receivedAt: new Date(NOW - DAY).toISOString() },
      { from: [address("stranger@x")], to: [] },
    ],
    expected: 1,
    name: "a newest Email without overlap falls back to an older Thread",
  },
  {
    existing: [{ from: [address("stranger@x")], to: [] }, {}, {}],
    expected: 2,
    name: "activity tie chooses the lowest matching Thread id",
  },
  {
    existing: [
      { receivedAt: new Date(NOW - DAY).toISOString() },
      { from: [address("stranger@x")], references: ["parent-0@x"], to: [] },
      {},
    ],
    expected: 1,
    name: "a tied newest Email without overlap defers to its Thread's older Emails",
  },
  {
    existing: [{ from: [address("ΣENDER@x")], to: [] }],
    expected: 1,
    incoming: { from: [address("σender@x")], to: [] },
    name: "Unicode participants retain JavaScript lowercasing",
  },
  {
    existing: [
      {
        cc: [address("old@x")],
        receivedAt: new Date(NOW - 30 * DAY).toISOString(),
      },
      { references: ["parent-0@x"] },
      {},
    ],
    expected: 1,
    incoming: { from: [address("OLD@x")], to: [] },
    name: "old Cc participants in a recent Thread still match",
  },
  {
    existing: [{ receivedAt: new Date(NOW - 7 * DAY).toISOString() }],
    expected: 1,
    name: "exactly seven days old remains a candidate",
  },
  {
    existing: [{ receivedAt: new Date(NOW - 7 * DAY - 1).toISOString() }],
    expected: null,
    name: "older than seven days is excluded",
  },
  {
    existing: [{ bcc: [address("hidden@x")] }],
    expected: null,
    incoming: { from: [address("hidden@x")], to: [] },
    name: "Bcc alone does not overlap",
  },
];

test.each(cases)("subject fallback: $name", async (scenario) => {
  const stub = env.ACCOUNT.get(env.ACCOUNT.idFromName(scenario.name));
  await runInDurableObject(stub, (instance: AccountDO) => {
    const { db, store } = instance;
    store.initialize("subject-fallback");
    const placement = {
      keywords: [],
      mailboxIds: [store.mailboxIdByRole("inbox")],
    };
    for (const [index, overrides] of scenario.existing.entries()) {
      store
        .deliver(
          record({
            blobHash: `seed-${index}`,
            receivedAt: new Date(NOW - 1000).toISOString(),
            references: [`parent-${index}@x`],
            subject: "status",
            ...overrides,
          }),
          placement
        )
        .unwrap();
    }
    const incoming = record({
      blobHash: "incoming",
      receivedAt: new Date(NOW).toISOString(),
      subject: "status",
      ...scenario.incoming,
    });
    const previous = previousFallback(db, incoming);
    expect(previous).toBe(scenario.expected);
    const nextThread = db.exec<{ value: number }>(
      "SELECT value FROM meta WHERE key = 'next_thread_id'"
    )[0]?.value;
    expect(store.deliver(incoming, placement).unwrap().threadId).toBe(
      String(previous ?? nextThread)
    );
    expect(verifyInvariants(db)).toEqual([]);
  });
});

test.each(["first", "miss"])(
  "subject fallback uses one selection statement: %s",
  async (kind) => {
    const stub = env.ACCOUNT.get(env.ACCOUNT.idFromName(`bounded-${kind}`));
    await runInDurableObject(stub, (instance: AccountDO) => {
      const { db, store } = instance;
      store.initialize("subject-fallback");
      const placement = {
        keywords: [],
        mailboxIds: [store.mailboxIdByRole("inbox")],
      };
      // All 64 tie on receivedAt; Thread 1's Email shares no participant, so the newest-row check
      // fails and the full selection runs, matching early in Thread 2.
      for (let index = 0; index < 64; index += 1) {
        store
          .deliver(
            record({
              blobHash: `seed-${index}`,
              references: [`parent-${index}`],
              ...(index === 0 ? { from: [address("other@x")], to: [] } : {}),
            }),
            placement
          )
          .unwrap();
      }
      const exec = vi.spyOn(db, "exec");
      const iterate = vi.spyOn(db, "iterate");
      const run = vi.spyOn(db, "run");
      const result = store
        .deliver(
          record({
            blobHash: "incoming",
            ...(kind === "miss"
              ? { from: [address("stranger@x")], to: [] }
              : {}),
          }),
          placement
        )
        .unwrap();
      expect(result.threadId).toBe(kind === "first" ? "2" : "65");
      // Physical SQL: the Durable adapter executes SELECT changes() after every run.
      expect(
        exec.mock.calls.length +
          iterate.mock.calls.length +
          2 * run.mock.calls.length
      ).toBeLessThan(100);
      expect(exec.mock.results.every((call) => call.value.length < 10)).toBe(
        true
      );
      expect(iterate).toHaveBeenCalledTimes(1);
      const cursor = iterate.mock.results[0]?.value as SqlStorageCursor<{
        threadId: number;
      }>;
      exec.mockRestore();
      iterate.mockRestore();
      run.mockRestore();
      if (kind === "first") {
        // Retain the cursor across a second delivery, proving neither commit depends on GC.
        expect(cursor[Symbol.iterator]().return).toBeUndefined();
        expect(cursor.next().done).toBe(false);
        expect(
          store.deliver(record({ blobHash: "following" }), placement).unwrap()
            .threadId
        ).toBe("2");
        expect(cursor.next().done).toBe(false);
      }
      expect(verifyInvariants(db)).toEqual([]);
    });
  }
);
