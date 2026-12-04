// Email/import's Uploads read, written and parsed before the commits (planImports, prepareImports).
import { setTimeout as sleep } from "node:timers/promises";

import { DEFAULT_LIMITS, MAX_BUFFERED, parseAllowance } from "@cubby/jmap";
import type { ParseAllowance, PreparedImports } from "@cubby/jmap";
import { afterEach, describe, expect, it } from "vitest";

import {
  account,
  config,
  contentHash,
  ok,
  request,
  T0,
  USING,
} from "../../../../jmap/test/harness";
import type { Account } from "../../../../jmap/test/harness";
import {
  planImports,
  prepareImports,
  RECORD_BUDGET,
  retainedBytes,
} from "../../../src/account/import/prepare";

const opened: Account[] = [];
afterEach(() => {
  for (const a of opened.splice(0)) {
    a.db.close();
  }
});

const open = (): Account => {
  const a = account();
  opened.push(a);
  return a;
};

const message = (n: number) =>
  `From: sender@example.org\r\nSubject: m${n}\r\nMessage-ID: <m${n}@example.org>\r\n\r\nBody ${n}\r\n`;

const importBody = (a: Account, emails: Record<string, unknown>) => ({
  methodCalls: [["Email/import", { accountId: a.id, emails }, "c0"]],
  using: USING,
});

/**
 * Plans and prepares as the Account DO does before queueing the request, from `parses`, the
 * request's parse allowance, when given.
 */
const prepare = (
  a: Account,
  emails: Record<string, unknown>,
  now: () => number = () => T0,
  { deadline, parses }: { deadline?: number; parses?: ParseAllowance } = {}
): Promise<PreparedImports | null> => {
  const plan = planImports(importBody(a, emails), a.binding, {
    limits: DEFAULT_LIMITS,
    now,
    ...(parses ? { parses } : {}),
  });
  return plan ? prepareImports(plan, deadline) : Promise.resolve(null);
};

/**
 * Runs Email/import with what `prepare` returned, as the queued request does, sharing `parses`
 * with the preparation when given.
 */
const commit = async (
  a: Account,
  emails: Record<string, unknown>,
  prepared: PreparedImports | null,
  parses?: ParseAllowance
) => {
  if (prepared) {
    a.binding.preparedImports = prepared;
  }
  try {
    if (!parses) {
      return await ok(a, "Email/import", { emails });
    }
    const { methodResponses } = await request(
      a,
      [["Email/import", { accountId: a.id, emails }, "c0"]],
      { config: config({ parseAllowance: parses }) }
    );
    return methodResponses[0]?.[1] ?? {};
  } finally {
    delete a.binding.preparedImports;
  }
};

/** About 0.9 MB counted per record: a 200,000-character header and 250,000 characters of text. */
const large = (n: number) =>
  `From: sender@example.org\r\nMessage-ID: <big${n}@example.org>\r\nX-Pad: ${"x".repeat(200_000)}\r\n\r\n${"a".repeat(250_000)}\r\n`;

/**
 * 64 KiB of text: a bound of about 17.5 MiB with its parts at their most, about 1 MiB once parsed
 * (ADR 0047).
 */
const mid = (n: number) =>
  `From: sender@example.org\r\nMessage-ID: <mid${n}@example.org>\r\n\r\n${"word ".repeat(13_000)}\r\n`;

/** Counts the Account's R2 reads in flight, each held for a few milliseconds. */
const slowReads = (a: Account) => {
  const counts = { active: 0, max: 0, reads: 0 };
  const { read } = a.blobs;
  a.blobs.read = async (blobId) => {
    counts.reads += 1;
    counts.active += 1;
    counts.max = Math.max(counts.max, counts.active);
    await sleep(3);
    counts.active -= 1;
    return read(blobId);
  };
  return counts;
};

/** One import of the same creations, prepared first or not; what it answered and wrote. */
const importOnce = async (prepared: boolean) => {
  const a = open();
  const inbox = { [a.role("inbox")]: true };
  const first = a.recordUpload(message(1));
  const emails = {
    a: {
      blobId: first,
      keywords: { $seen: true },
      mailboxIds: inbox,
      receivedAt: "2020-01-02T03:04:05Z",
    },
    // The same Upload again, and another Upload of the same bytes.
    b: { blobId: first, mailboxIds: inbox },
    c: { blobId: a.recordUpload(message(1)), mailboxIds: inbox },
    d: { blobId: a.recordUpload(message(2)), mailboxIds: inbox },
    missing: { blobId: "u999", mailboxIds: inbox },
  };
  const result = await commit(
    a,
    emails,
    prepared ? await prepare(a, emails) : null
  );
  const created = result.created as Record<string, { id: string }>;
  return {
    email: a.store.getEmail(created.a?.id ?? ""),
    result,
    stored: a.blobs.stored,
  };
};

describe("prepared Email/import", () => {
  it("reads at most six Uploads at once and commits in creation order", async () => {
    const a = open();
    const inbox = { [a.role("inbox")]: true };
    const emails = Object.fromEntries(
      Array.from({ length: 20 }, (_, i) => [
        `e${i}`,
        { blobId: a.recordUpload(message(i)), mailboxIds: inbox },
      ])
    );
    const reads = slowReads(a);
    const prepared = await prepare(a, emails);
    expect(reads).toMatchObject({ max: 6, reads: 20 });
    expect(a.blobs.stored).toBe(20);
    expect(prepared?.written).toHaveLength(20);
    const result = await commit(a, emails, prepared);
    // The commits read and wrote nothing more.
    expect(reads.reads).toBe(20);
    expect(a.blobs.stored).toBe(20);
    const created = result.created as Record<string, { id: string }>;
    const ids = Object.values(created).map(({ id }) => Number(id));
    expect(Object.keys(created)).toEqual(Object.keys(emails));
    expect(ids).toEqual(ids.toSorted((x, y) => x - y));
  });

  it("gives the same answers as an unprepared import, with receivedAt from the creation", async () => {
    const prepared = await importOnce(true);
    expect(prepared).toEqual(await importOnce(false));
    expect(prepared.stored).toBe(2);
    expect(prepared.email?.receivedAt).toBe("2020-01-02T03:04:05.000Z");
    expect(Object.keys(prepared.result.notCreated as object)).toEqual([
      "b",
      "c",
      "missing",
    ]);
  });

  it("writes nothing for a hash an Email holds, and leaves one at zero refs to the commit", async () => {
    const a = open();
    const inbox = { [a.role("inbox")]: true };
    const kept = await a.deliverRaw(message(1));
    const gone = await a.deliverRaw(message(2));
    await ok(a, "Email/set", { destroy: [gone] });
    const { stored } = a.blobs;
    const emails = {
      gone: { blobId: a.recordUpload(message(2)), mailboxIds: inbox },
      kept: { blobId: a.recordUpload(message(1)), mailboxIds: inbox },
    };
    const reads = slowReads(a);
    const prepared = await prepare(a, emails);
    expect(reads.reads).toBe(1);
    expect(prepared?.written).toEqual([]);
    expect(prepared?.take(emails.gone.blobId)).toBeUndefined();
    const result = await commit(a, emails, prepared);
    // The commit writes the one at zero refs again: its row may have no object behind it.
    expect(a.blobs.stored).toBe(stored + 1);
    expect(Object.keys(result.created as object)).toEqual(["gone"]);
    expect(result.notCreated).toEqual({
      kept: expect.objectContaining({
        existingId: kept,
        type: "alreadyExists",
      }),
    });
  });

  it("plans within the soft limit and leaves the commit to check it again", async () => {
    const a = open();
    const inbox = { [a.role("inbox")]: true };
    const emails = {
      e1: { blobId: a.recordUpload(message(1)), mailboxIds: inbox },
      e2: { blobId: a.recordUpload(message(2)), mailboxIds: inbox },
    };
    const size = message(1).length;
    a.store.writeSettings({
      ...a.store.settings(),
      quotaSoftBytes: a.store.usedBytes() + size,
    });
    const prepared = await prepare(a, emails);
    expect(prepared?.written).toEqual([
      { hash: contentHash(message(1)), size },
    ]);
    // Usage moved while the request waited: the commit refuses the prepared creation too.
    a.store.writeSettings({
      ...a.store.settings(),
      quotaSoftBytes: a.store.usedBytes(),
    });
    const result = await commit(a, emails, prepared);
    expect(result.notCreated).toEqual({
      e1: expect.objectContaining({ type: "overQuota" }),
      e2: expect.objectContaining({ type: "overQuota" }),
    });
    expect(a.store.blobStatus(contentHash(message(1)))).toBeNull();
  });

  it("plans nothing for a reader, a #creationId blob, an unknown Mailbox or another Account", () => {
    const a = open();
    const blobId = a.recordUpload(message(1));
    const inbox = { [a.role("inbox")]: true };
    const options = { limits: DEFAULT_LIMITS, now: () => T0 };
    const plans = [
      planImports(
        importBody(a, { e: { blobId, mailboxIds: inbox } }),
        {
          ...a.binding,
          role: "reader",
        },
        options
      ),
      planImports(
        importBody(a, { e: { blobId: "#up", mailboxIds: inbox } }),
        a.binding,
        options
      ),
      planImports(
        importBody(a, { e: { blobId, mailboxIds: { "999": true } } }),
        a.binding,
        options
      ),
      planImports(
        {
          methodCalls: [
            [
              "Email/import",
              {
                accountId: "other",
                emails: { e: { blobId, mailboxIds: inbox } },
              },
              "c0",
            ],
          ],
        },
        a.binding,
        options
      ),
      planImports({ methodCalls: "nonsense" }, a.binding, options),
    ];
    expect(plans).toEqual([null, null, null, null, null]);
  });

  it("leaves an Upload past the import limit out of the plan", () => {
    const a = open();
    const big = a.recordUpload(message(1));
    const small = a.recordUpload(message(2));
    a.db.run(
      "UPDATE uploads SET size = ? WHERE blobId = ?",
      MAX_BUFFERED + 1,
      big
    );
    const inbox = { [a.role("inbox")]: true };
    const plan = planImports(
      importBody(a, {
        big: { blobId: big, mailboxIds: inbox },
        small: { blobId: small, mailboxIds: inbox },
      }),
      a.binding,
      { limits: DEFAULT_LIMITS, now: () => T0 }
    );
    expect(plan?.tasks.map((task) => task.blobIds)).toEqual([[small]]);
  });

  it("counts every string of a record at two bytes a character, and its structure", () => {
    // An object of two slots, its two-character string, an array of two slots, a number and a string.
    expect(retainedBytes({ a: "xy", b: [1, "z"] })).toBe(
      80 + 2 * 16 + (32 + 4) + (80 + 2 * 16) + (32 + 2)
    );
  });

  it("keeps no more parsed records than the record budget, with six parsing at once", async () => {
    const a = open();
    const inbox = { [a.role("inbox")]: true };
    const emails = Object.fromEntries(
      Array.from({ length: 40 }, (_, i) => [
        `e${i}`,
        { blobId: a.recordUpload(large(i)), mailboxIds: inbox },
      ])
    );
    const reads = slowReads(a);
    const { stored } = a.blobs;
    // The parse allowance aside: one request's takes a few such records, under the budget.
    const unbounded = { bytes: Number.POSITIVE_INFINITY };
    const prepared = await prepare(a, emails, () => T0, { parses: unbounded });
    expect(reads.max).toBe(6);
    const records = Object.values(emails).flatMap(
      ({ blobId }) => prepared?.take(blobId)?.record ?? []
    );
    const kept = records.reduce((sum, r) => sum + retainedBytes(r), 0);
    expect(records.length).toBeGreaterThan(10);
    expect(records.length).toBeLessThan(40);
    expect(kept).toBeLessThanOrEqual(RECORD_BUDGET);
    // Once a record is refused nothing more starts: past the kept ones, only the reads already in
    // flight then, at most six, were read and written for nothing.
    expect(reads.reads).toBeLessThanOrEqual(records.length + 6);
    expect(a.blobs.stored - stored).toBeLessThanOrEqual(records.length + 6);
    // The commit does the creations left out itself.
    const result = await commit(a, emails, prepared, unbounded);
    expect(Object.keys(result.created as object)).toHaveLength(40);
  });

  it("prepares Uploads whose bounds fit one at a time, each waiting for the one before to give back", async () => {
    const a = open();
    const inbox = { [a.role("inbox")]: true };
    const emails = Object.fromEntries(
      Array.from({ length: 8 }, (_, i) => [
        `e${i}`,
        { blobId: a.recordUpload(mid(i)), mailboxIds: inbox },
      ])
    );
    const parses = parseAllowance();
    const prepared = await prepare(a, emails, () => T0, { parses });
    expect(
      Object.values(emails).filter(
        ({ blobId }) => prepared?.take(blobId) !== undefined
      )
    ).toHaveLength(8);
    expect(parses.bytes).toBeGreaterThan(0);
  });

  it("refuses the creations past the request's parse allowance rateLimit, prepared or not", async () => {
    const a = open();
    const inbox = { [a.role("inbox")]: true };
    const emails = Object.fromEntries(
      Array.from({ length: 40 }, (_, i) => [
        `e${i}`,
        { blobId: a.recordUpload(large(i)), mailboxIds: inbox },
      ])
    );
    const parses = parseAllowance();
    const prepared = await prepare(a, emails, () => T0, { parses });
    const result = await commit(a, emails, prepared, parses);
    const created = Object.keys(result.created as object);
    const refused = Object.values(result.notCreated as object);
    // Each charged its bound before it is read (about 22 MiB of the 34, its parts at their most),
    // then what its parse used, about 3.6 MiB: a few fit.
    expect(created.length).toBeGreaterThan(2);
    expect(created.length).toBeLessThan(12);
    expect(refused).toHaveLength(40 - created.length);
    expect(refused.every((e) => e.type === "rateLimit")).toBe(true);
    expect(parses.bytes).toBeGreaterThanOrEqual(0);
  });

  it("gives back the bound of an Upload whose read failed, which the commit takes again", async () => {
    const a = open();
    const inbox = { [a.role("inbox")]: true };
    const emails = {
      e0: { blobId: a.recordUpload(mid(0)), mailboxIds: inbox },
    };
    const { read } = a.blobs;
    a.blobs.read = () => Promise.reject(new Error("R2 read failed"));
    const parses = parseAllowance();
    const whole = parses.bytes;
    const prepared = await prepare(a, emails, () => T0, { parses });
    expect(prepared?.take(emails.e0.blobId)).toBeUndefined();
    expect(parses.bytes).toBe(whole);
    a.blobs.read = read;
    const result = await commit(a, emails, prepared, parses);
    expect(Object.keys(result.created as object)).toEqual(["e0"]);
  });

  it("ends a preparation with what it has at the deadline when a read never settles", async () => {
    const a = open();
    const inbox = { [a.role("inbox")]: true };
    const emails = Object.fromEntries(
      Array.from({ length: 4 }, (_, i) => [
        `e${i}`,
        { blobId: a.recordUpload(message(i)), mailboxIds: inbox },
      ])
    );
    const hung = emails.e1?.blobId;
    const { read } = a.blobs;
    a.blobs.read = (blobId) =>
      blobId === hung
        ? // oxlint-disable-next-line promise/avoid-new -- an R2 read that never settles
          new Promise(() => {})
        : read(blobId);
    const prepared = await prepare(a, emails, () => T0, { deadline: 50 });
    expect(
      Object.values(emails).map(
        ({ blobId }) => prepared?.take(blobId) !== undefined
      )
    ).toEqual([true, false, true, true]);
    // The commit reads the one left out itself.
    a.blobs.read = read;
    const result = await commit(a, emails, prepared);
    expect(Object.keys(result.created as object)).toHaveLength(4);
  });

  it("leaves an Upload that expired after its preparation to the unprepared path", async () => {
    const a = open();
    const emails = {
      e: {
        blobId: a.recordUpload(message(1)),
        mailboxIds: { [a.role("inbox")]: true },
      },
    };
    const reads = slowReads(a);
    const prepared = await prepare(a, emails);
    expect(reads.reads).toBe(1);
    a.db.run("DELETE FROM uploads WHERE blobId = ?", emails.e.blobId);
    await commit(a, emails, prepared);
    // The commit read the Upload itself instead of trusting the preparation.
    expect(reads.reads).toBe(2);
  });

  it("drops a preparation older than half an hour", async () => {
    const a = open();
    const emails = {
      e: {
        blobId: a.recordUpload(message(1)),
        mailboxIds: { [a.role("inbox")]: true },
      },
    };
    let now = T0;
    const prepared = await prepare(a, emails, () => now);
    expect(prepared?.take(emails.e.blobId)).toBeDefined();
    now += 30 * 60_000;
    expect(prepared?.take(emails.e.blobId)).toBeUndefined();
  });
});
