/* oxlint-disable no-await-in-loop -- the writes are released one at a time */
// A group's fetch against a source that yields every body at once and R2 writes that settle only
// when the test says: the bodies are parsed while their writes are pending, the writes in flight stay
// within the cap, and the group returns only once they settle.
import { createHash } from "node:crypto";

import { parseAllowance } from "@cubby/jmap";
import { describe, expect, test, vi } from "vitest";

import { fetchGroup } from "../../../src/account/import/fetch";
import type { FetchDeps, Wanted } from "../../../src/account/import/fetch";
import type { ImportSource } from "../../../src/account/import/source";

const COUNT = 8;

/** About 54 KiB: past the size at which the parse allowance holds one parse bound beyond the first. */
const raw = (uid: number): Uint8Array =>
  new TextEncoder().encode(
    `From: a@example.com\r\nTo: b@example.com\r\nSubject: m${uid}\r\n` +
      `Message-ID: <m${uid}@example.com>\r\n\r\n${`${"x".repeat(76)}\r\n`.repeat(700)}`
  );

const entries: Wanted[] = Array.from({ length: COUNT }, (_, at) => ({
  keywords: [],
  match: null,
  receivedAt: "2026-11-01T00:00:00.000Z",
  size: raw(at + 1).byteLength,
  subject: null,
  uid: at + 1,
}));

const unused = (): Promise<never> => Promise.reject(new Error("not used"));

const source: ImportSource = {
  abort: () => null,
  bodies: async function* bodies(uids) {
    for (const uid of uids) {
      yield { source: raw(uid), uid };
    }
  },
  chunk: unused,
  close: unused,
  describe: unused,
  folders: unused,
  open: unused,
  uids: unused,
};

/** The writes `fetchGroup` keeps in flight at most: 6 connections, less the IMAP socket. */
const CAP = 5;

/**
 * R2 writes that list their hash at once, unless `lists` is false, and settle when `release` is
 * called, or fail at once from `failFrom` on. It counts the most in flight together.
 */
const heldWrites = (failFrom = Number.POSITIVE_INFINITY, lists = true) => {
  const pending: (() => void)[] = [];
  const counts = { active: 0, most: 0, started: 0 };
  const storeMessage: FetchDeps["storeMessage"] = (bytes, listed) => {
    const hash = createHash("sha256").update(bytes).digest("hex");
    if (lists) {
      listed(hash);
    }
    counts.started += 1;
    if (counts.started > failFrom) {
      return Promise.reject(new Error("R2 put failed"));
    }
    counts.active += 1;
    counts.most = Math.max(counts.most, counts.active);
    // oxlint-disable-next-line promise/avoid-new -- a write the test settles
    return new Promise((resolve) => {
      pending.push(() => {
        counts.active -= 1;
        resolve({ hash, put: true, size: bytes.byteLength });
      });
    });
  };
  const release = () => {
    pending.shift()?.();
  };
  return { counts, pending, release, storeMessage };
};

const run = (storeMessage: FetchDeps["storeMessage"], putDeadline?: number) => {
  const written: { hash: string; size: number }[] = [];
  const fetched = fetchGroup(
    {
      deadline: Date.now() + 60_000,
      now: Date.now,
      parses: parseAllowance(),
      storeMessage,
      ...(putDeadline === undefined ? {} : { putDeadline }),
    },
    source,
    entries,
    written,
    false,
    { fetchMs: 0, fetchedBytes: 0, putMs: 0 }
  );
  return { fetched, written };
};

describe("a group's fetch", () => {
  test("keeps writes in flight up to its cap, parsing each body without waiting for its write", async () => {
    const writes = heldWrites();
    const { fetched } = run(writes.storeMessage);
    let returned = false;
    void fetched.then(() => {
      returned = true;
      return returned;
    });
    // Each body's parse bound alone is most of the allowance: only parses done before their writes
    // settle let a second write start.
    await vi.waitFor(() => {
      expect(writes.counts.started).toBe(CAP);
    });
    for (let released = 1; released <= COUNT; released += 1) {
      writes.release();
      await vi.waitFor(() => {
        expect(writes.counts.started).toBe(Math.min(COUNT, CAP + released));
      });
      if (released < COUNT) {
        expect(returned).toBe(false);
      }
    }
    const group = await fetched;
    expect(writes.counts.most).toBe(CAP);
    expect(group.puts).toBe(COUNT);
    expect(group.rest).toEqual([]);
    expect(
      group.messages.map((message) => "record" in message && message.uid)
    ).toEqual(entries.map((entry) => entry.uid));
  });

  test("fails once its writes settle when one of them failed, every object listed", async () => {
    const writes = heldWrites(3);
    const { fetched, written } = run(writes.storeMessage);
    await vi.waitFor(() => {
      expect(writes.counts.started).toBeGreaterThan(3);
    });
    let returned = false;
    void fetched.catch(() => {
      returned = true;
    });
    await vi.waitFor(() => {
      expect(writes.pending).toHaveLength(3);
    });
    expect(returned).toBe(false);
    writes.release();
    writes.release();
    writes.release();
    await expect(fetched).rejects.toThrow("R2 put failed");
    expect(written).toHaveLength(writes.counts.started);
  });

  test("fails when its writes do not settle within the put deadline", async () => {
    const writes = heldWrites();
    const { fetched, written } = run(writes.storeMessage, 50);
    await expect(fetched).rejects.toThrow(/did not settle/u);
    expect(writes.pending).toHaveLength(CAP);
    expect(written).toHaveLength(CAP);
  });

  test("fails with its own reason when its parses wait past the deadline, outside the put time", async () => {
    // Writes that list no hash and are never released: the second body waits on the first's parse.
    let clock = Date.now();
    const phases = { fetchMs: 0, fetchedBytes: 0, putMs: 0 };
    const fetched = fetchGroup(
      {
        deadline: clock + 60_000,
        // Each reading a second on: a wait measures 1,000 ms.
        now: () => {
          clock += 1000;
          return clock;
        },
        parses: parseAllowance(),
        putDeadline: 50,
        storeMessage: heldWrites(Number.POSITIVE_INFINITY, false).storeMessage,
      },
      source,
      entries,
      [],
      false,
      phases
    );
    await expect(fetched).rejects.toThrow(
      "Parses waiting for their bodies' hashes did not finish within 0.05 s"
    );
    // Only the writes' settle counts as put time.
    expect(phases.putMs).toBe(1000);
  });
});
