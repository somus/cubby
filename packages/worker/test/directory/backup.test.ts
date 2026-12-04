import { migrate } from "@cubby/directory";
import type { Db } from "@cubby/directory";
import { openNodeDb } from "@cubby/sql/node";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { Cby1Options } from "../../src/backup/cby1";
import {
  DIRECTORY_BACKUP_SLICE,
  directoryBackupSlice,
  startDirectoryBackup,
} from "../../src/directory/backup";
import type {
  DirectoryBackupSlice,
  DirectoryBackupState,
} from "../../src/directory/backup";
import { decodeCby1, decodeCby1Frames } from "../support/cby1";
import { FakeBucket } from "../support/fake-bucket";

const NOW = Date.parse("2026-10-13T12:00:00Z");
const DATE = "2026-10-13";
const RAW_KEY = Uint8Array.from({ length: 32 }, (_, index) => index);
const KEY = btoa(String.fromCodePoint(...RAW_KEY));
const SMALL = {
  frameBytes: 2048,
  pageRows: 5,
  partSize: 8192,
  partsPerSlice: 2,
};

const databases: ReturnType<typeof openNodeDb>[] = [];
afterEach(() => {
  for (const db of databases.splice(0)) {
    db.close();
  }
});

const open = () => {
  const db = openNodeDb();
  databases.push(db);
  migrate(db);
  return db;
};

/** Random base64 text of `length` characters, which gzip cannot shrink much. */
const noise = (length: number): string => {
  let text = "";
  while (text.length < length) {
    text += btoa(
      String.fromCodePoint(...crypto.getRandomValues(new Uint8Array(30_000)))
    );
  }
  return text.slice(0, length);
};

/** Audit rows with random text, so gzip cannot shrink the dump below many parts. */
const fillAudit = (db: Db, count: number): void => {
  db.transaction(() => {
    for (let index = 0; index < count; index += 1) {
      const random = [...crypto.getRandomValues(new Uint8Array(60))]
        .map((byte) => byte.toString(16).padStart(2, "0"))
        .join("");
      db.run(
        "INSERT INTO audit (time, action, resourceType, resourceId, afterJson) VALUES (?, ?, ?, ?, ?)",
        NOW + index,
        "account.update",
        "account",
        `account-${index}`,
        JSON.stringify({ noise: random })
      );
    }
  });
};

/**
 * Runs a backup to the end, one slice per call, with the state round-tripped through structured
 * clone as Durable Object storage does between alarm runs.
 */
const run = async (
  db: Db,
  bucket: FakeBucket,
  lastDigest?: string,
  options: Cby1Options & { partsPerSlice: number } = SMALL
): Promise<{ slices: number; last: DirectoryBackupSlice }> => {
  let state: DirectoryBackupState = await startDirectoryBackup(
    db,
    bucket as unknown as R2Bucket,
    KEY,
    NOW
  );
  for (let slices = 1; ; slices += 1) {
    const before = bucket.counts.parts;
    // oxlint-disable-next-line no-await-in-loop -- each slice models one alarm run
    const slice = await directoryBackupSlice(
      db,
      bucket as unknown as R2Bucket,
      KEY,
      structuredClone(state),
      lastDigest,
      options
    );
    // A slice uploads at most `partsPerSlice` parts, the closing part included.
    expect(bucket.counts.parts - before).toBeLessThanOrEqual(
      options.partsPerSlice
    );
    if (!slice.next) {
      return { last: slice, slices };
    }
    state = slice.next;
  }
};

describe("Directory backup", () => {
  it("streams a large Directory in bounded frames over resumed slices, by keyset, without losing rows", async () => {
    const db = open();
    fillAudit(db, 2000);
    const statements: string[] = [];
    const traced: Db = {
      ...db,
      exec: <T>(sql: string, ...params: (string | number | null)[]) => {
        statements.push(sql);
        return db.exec<T>(sql, ...params);
      },
      run: (sql, ...params) => db.run(sql, ...params),
      transaction: (fn) => db.transaction(fn),
    };
    const bucket = new FakeBucket({ minPart: 0 });

    const { slices, last } = await run(traced, bucket);

    // Before, the whole dump was one string built in memory and read with LIMIT/OFFSET.
    expect(slices).toBeGreaterThan(10);
    expect(statements.some((sql) => /\bOFFSET\b/iu.test(sql))).toBe(false);
    expect(last).toMatchObject({ next: null, written: true });
    const frames = await decodeCby1Frames(
      bucket.bytes(`directory/backup/${DATE}.jsonl.gz`) ?? new Uint8Array(),
      RAW_KEY,
      "directory",
      DATE
    );
    expect(frames[0]?.[0]).toMatchObject({
      createdAt: NOW,
      kind: "directory",
      schemaVersion: expect.any(Number),
      workerSchemaVersion: expect.any(Number),
    });
    // Frames are filled row by row and never pass `frameBytes`.
    for (const frame of frames) {
      expect(
        frame.reduce((sum, line) => sum + JSON.stringify(line).length + 1, 0)
      ).toBeLessThanOrEqual(SMALL.frameBytes);
    }
    const ids = frames
      .flat()
      .filter((line) => line.table === "audit")
      .map((line) => (line.row as { id: number }).id);
    expect(ids).toHaveLength(2000);
    expect(new Set(ids).size).toBe(2000);
    const tables = frames
      .flat()
      .flatMap((line) => (typeof line.table === "string" ? [line.table] : []));
    expect(tables).toEqual(tables.toSorted());
    expect(tables).toContain("do_meta");
  });

  it("aborts instead of writing when the chained digest is unchanged, and writes after a change", async () => {
    const db = open();
    fillAudit(db, 50);
    const bucket = new FakeBucket({ minPart: 0 });
    const first = await run(db, bucket);
    if (first.last.next) {
      throw new Error("expected a finished backup");
    }
    expect(first.last.written).toBe(true);
    bucket.objects.clear();

    const same = await run(db, bucket, first.last.digest);
    expect(same.last).toEqual({
      digest: first.last.digest,
      next: null,
      written: false,
    });
    expect(bucket.objects.size).toBe(0);
    expect([...bucket.uploads.values()].at(-1)?.state).toBe("aborted");

    fillAudit(db, 1);
    const changed = await run(db, bucket, first.last.digest);
    expect(changed.last).toMatchObject({ next: null, written: true });
    expect(bucket.objects.has(`directory/backup/${DATE}.jsonl.gz`)).toBe(true);
  });

  it("restarts a saved state from before table plans were recorded", async () => {
    const db = open();
    fillAudit(db, 200);
    const bucket = new FakeBucket({ minPart: 0 });
    const options = { ...SMALL, partsPerSlice: 1 };
    const first = await directoryBackupSlice(
      db,
      bucket as unknown as R2Bucket,
      KEY,
      await startDirectoryBackup(db, bucket as unknown as R2Bucket, KEY, NOW),
      undefined,
      options
    );
    if (!first.next) {
      throw new Error("expected a resumable first slice");
    }
    const { plan: _plan, split: _split, ...legacy } = first.next;
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const restarted = await directoryBackupSlice(
      db,
      bucket as unknown as R2Bucket,
      KEY,
      legacy as DirectoryBackupState,
      undefined,
      options
    );
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("noPlan"));
    warn.mockRestore();
    expect(restarted.next).toMatchObject({
      after: null,
      digest: "",
      frames: 0,
      parts: [],
      table: 0,
      uploadId: "upload-2",
    });
    expect(bucket.uploads.get("upload-1")?.state).toBe("aborted");
  });

  it("completes 100 rows of 128 KiB with the default sizes", async () => {
    const db = open();
    db.transaction(() => {
      for (let index = 0; index < 100; index += 1) {
        db.run(
          "INSERT INTO audit (time, action, resourceType, resourceId, afterJson) VALUES (?, ?, ?, ?, ?)",
          NOW + index,
          "user.update",
          "users",
          "user",
          JSON.stringify({ displayName: noise(128 * 1024) })
        );
      }
    });
    const bucket = new FakeBucket({ minPart: 0 });
    let state = await startDirectoryBackup(
      db,
      bucket as unknown as R2Bucket,
      KEY,
      NOW
    );
    for (;;) {
      // oxlint-disable-next-line no-await-in-loop -- each slice models one alarm run
      const slice = await directoryBackupSlice(
        db,
        bucket as unknown as R2Bucket,
        KEY,
        state,
        undefined,
        {}
      );
      if (!slice.next) {
        break;
      }
      state = slice.next;
    }
    const lines = await decodeCby1(
      bucket.bytes(`directory/backup/${DATE}.jsonl.gz`) ?? new Uint8Array(),
      RAW_KEY,
      "directory",
      DATE
    );
    expect(lines.filter((line) => line.table === "audit")).toHaveLength(100);
  });

  it("splits a row larger than a part across frames and slices, and restarts if it changes mid-row", async () => {
    const db = open();
    fillAudit(db, 3);
    const big = noise(30_000);
    db.run(
      "INSERT INTO audit (time, action, resourceType, resourceId, afterJson) VALUES (?, ?, ?, ?, ?)",
      NOW,
      "user.update",
      "users",
      "big",
      JSON.stringify({ big })
    );
    fillAudit(db, 3);
    const bucket = new FakeBucket({ minPart: 0 });
    const { last } = await run(db, bucket, undefined, {
      ...SMALL,
      partsPerSlice: 1,
    });
    expect(last).toMatchObject({ next: null, written: true });
    const bytes =
      bucket.bytes(`directory/backup/${DATE}.jsonl.gz`) ?? new Uint8Array();
    const frames = await decodeCby1Frames(bytes, RAW_KEY, "directory", DATE);
    expect(
      frames.flat().filter((line) => typeof line.chunk === "string").length
    ).toBeGreaterThan(SMALL.partSize / SMALL.frameBytes);
    const decoded = await decodeCby1(bytes, RAW_KEY, "directory", DATE);
    const audit = decoded
      .filter((line) => line.table === "audit")
      .map((line) => line.row as { resourceId: string; afterJson: string });
    expect(audit.map((row) => row.resourceId)).toEqual([
      "account-0",
      "account-1",
      "account-2",
      "big",
      "account-0",
      "account-1",
      "account-2",
    ]);
    expect(JSON.parse(audit[3]?.afterJson ?? "{}")).toEqual({ big });

    // The same row changing between two slices that each wrote part of it starts the dump again.
    const options = { ...SMALL, partsPerSlice: 1 };
    let state = await startDirectoryBackup(
      db,
      bucket as unknown as R2Bucket,
      KEY,
      NOW
    );
    while (state.split === null) {
      // oxlint-disable-next-line no-await-in-loop -- each slice models one alarm run
      const slice = await directoryBackupSlice(
        db,
        bucket as unknown as R2Bucket,
        KEY,
        state,
        undefined,
        options
      );
      if (!slice.next) {
        throw new Error("expected the split row to span slices");
      }
      state = slice.next;
    }
    db.run(
      "UPDATE audit SET afterJson = ? WHERE resourceId = 'big'",
      JSON.stringify({ big: noise(30_000) })
    );
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const restarted = await directoryBackupSlice(
      db,
      bucket as unknown as R2Bucket,
      KEY,
      state,
      undefined,
      options
    );
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("rowChanged"));
    warn.mockRestore();
    expect(restarted.next).toMatchObject({ frames: 0, parts: [], split: null });
  });

  it("bounds the rows a slice reads when gzip shrinks them, and no slice uploads more parts than its limit", async () => {
    const db = open();
    db.transaction(() => {
      for (let index = 0; index < 2000; index += 1) {
        db.run(
          "INSERT INTO audit (time, action, resourceType, resourceId, afterJson) VALUES (?, ?, ?, ?, ?)",
          NOW,
          "account.update",
          "account",
          "same",
          JSON.stringify({ text: "a".repeat(400) })
        );
      }
    });
    const bucket = new FakeBucket({ minPart: 0 });
    const options = { ...SMALL, sliceBytes: 64 * 1024 };
    const { slices } = await run(db, bucket, undefined, options);
    // 2000 rows of about 500 bytes are about 1 MB, read 64 KiB per slice.
    expect(slices).toBeGreaterThan(10);
    const lines = await decodeCby1(
      bucket.bytes(`directory/backup/${DATE}.jsonl.gz`) ?? new Uint8Array(),
      RAW_KEY,
      "directory",
      DATE
    );
    expect(lines.filter((line) => line.table === "audit")).toHaveLength(2000);
  });

  it("reads at most 15,000 rows and uploads one part a slice by default, as the alarm runs it", async () => {
    const db = open();
    fillAudit(db, 40_000);
    let read = 0;
    const counted: Db = {
      ...db,
      exec: <T>(sql: string, ...params: (string | number | null)[]) => {
        const rows = db.exec<T>(sql, ...params);
        // The keyset reads of whole rows; the size reads before them return only lengths.
        if (sql.includes(", * FROM")) {
          read += rows.length;
        }
        return rows;
      },
      run: (sql, ...params) => db.run(sql, ...params),
      transaction: (fn) => db.transaction(fn),
    };
    const bucket = new FakeBucket({ minPart: 0 });
    let state = await startDirectoryBackup(
      counted,
      bucket as unknown as R2Bucket,
      KEY,
      NOW
    );
    const perSlice: { rows: number; parts: number }[] = [];
    for (;;) {
      const [rowsBefore, partsBefore] = [read, bucket.counts.parts];
      // oxlint-disable-next-line no-await-in-loop -- each slice models one alarm run
      const slice = await directoryBackupSlice(
        counted,
        bucket as unknown as R2Bucket,
        KEY,
        structuredClone(state)
      );
      perSlice.push({
        parts: bucket.counts.parts - partsBefore,
        rows: read - rowsBefore,
      });
      if (!slice.next) {
        break;
      }
      state = slice.next;
    }
    expect(perSlice.length).toBeGreaterThanOrEqual(3);
    for (const { parts, rows } of perSlice) {
      expect(parts).toBeLessThanOrEqual(
        DIRECTORY_BACKUP_SLICE.partsPerSlice ?? 0
      );
      // A keyset page (100 rows) may be read past the bound and read again by the next slice.
      expect(rows).toBeLessThanOrEqual(
        (DIRECTORY_BACKUP_SLICE.sliceRows ?? 0) + 100
      );
    }
    const lines = await decodeCby1(
      bucket.bytes(`directory/backup/${DATE}.jsonl.gz`) ?? new Uint8Array(),
      RAW_KEY,
      "directory",
      DATE
    );
    expect(lines.filter((line) => line.table === "audit")).toHaveLength(40_000);
  });

  it("uploads at most one part per slice when the closing part does not fit, the closing part included", async () => {
    // Deterministic rows in small frames, so some row count leaves the last part too full for the
    // trailer; each count runs a whole backup at one part per slice.
    let seed = 1;
    const text = (length: number): string =>
      Array.from({ length }, () => {
        seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648;
        return "0123456789abcdef"[seed % 16];
      }).join("");
    for (let count = 90; count <= 110; count += 1) {
      seed = 1;
      const db = open();
      db.transaction(() => {
        for (let index = 0; index < count; index += 1) {
          db.run(
            "INSERT INTO audit (time, action, resourceType, resourceId, afterJson) VALUES (?, ?, ?, ?, ?)",
            NOW,
            "account.update",
            "account",
            "x",
            text(40)
          );
        }
      });
      // oxlint-disable-next-line no-await-in-loop -- one whole backup per row count
      const { last } = await run(
        db,
        new FakeBucket({ minPart: 0 }),
        undefined,
        {
          ...SMALL,
          frameBytes: 160,
          partsPerSlice: 1,
          sliceBytes: 2 ** 30,
        }
      );
      expect(last).toMatchObject({ next: null, written: true });
    }
  });
});
