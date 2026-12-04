import { openNodeDb } from "@cubby/sql/node";
import type { NodeDb } from "@cubby/sql/node";
import { describe, expect, it, vi } from "vitest";

import {
  openCby1,
  planDigest,
  streamSlice,
  tablePlans,
} from "../../src/backup/cby1";
import type {
  Cby1Dump,
  Cby1Options,
  Cby1State,
  TablePlan,
} from "../../src/backup/cby1";
import { decodeCby1 } from "../support/cby1";
import { FakeBucket } from "../support/fake-bucket";

const DATE = "2026-10-13";
const RAW_KEY = Uint8Array.from({ length: 32 }, (_, index) => index);
const KEY = btoa(String.fromCodePoint(...RAW_KEY));
const encoder = new TextEncoder();
const PLANS: TablePlan[] = [
  { columns: ["id", "value"], keys: ["rowid"], name: "a", quoted: '"a"' },
  { columns: ["id", "value"], keys: ["rowid"], name: "b", quoted: '"b"' },
];

const dump = (tables: TablePlan[]): Cby1Dump<Cby1State> => ({
  finish: async (upload, parts) => {
    await upload.complete(parts);
  },
  header: () => ({ kind: "test" }),
  metadata: {},
  restart: (fresh) => fresh,
  scope: "test",
  tables,
  trailer: (frames) => ({ end: true, frames }),
});

const start = async (
  bucket: FakeBucket,
  tables: TablePlan[]
): Promise<Cby1State> =>
  openCby1(bucket as unknown as R2Bucket, {
    createdAt: Date.parse(`${DATE}T12:00:00Z`),
    date: DATE,
    key: "test",
    metadata: {},
    plan: await planDigest(tables),
  });

/** Table `a` with rows 1 to `count`, each `value` of `width` characters, read by rowid. */
const table = (count: number, width: number) => ({
  exec: <T>(_sql: string, ...params: unknown[]): T[] => {
    const after = Number(params[0] ?? 0);
    return Array.from(
      { length: Math.max(0, Math.min(100, count - after)) },
      (_, index) => {
        const id = after + index + 1;
        return { __k0: id, id, value: String(id % 10).repeat(width) };
      }
    ) as T[];
  },
});

/** Bytes of row `id`'s line, newline included, as the writer frames it. */
const lineBytes = (id: number, width: number): number =>
  encoder.encode(
    `${JSON.stringify({ row: { id, value: String(id % 10).repeat(width) }, table: "a" })}\n`
  ).length;

describe("CBY1 slice bounds", () => {
  it.each([
    { sliceBytes: 1, sliceRows: 1000 },
    { sliceBytes: 2000, sliceRows: 1000 },
    { sliceBytes: 10_000, sliceRows: 1000 },
    { sliceBytes: 1_000_000, sliceRows: 7 },
  ])(
    "reads at most sliceRows lines and sliceBytes bytes, past it only by the slice's first line (%o)",
    async (limits) => {
      const width = 300;
      const count = 200;
      const one = [PLANS[0] as TablePlan];
      const header = encoder.encode(
        `${JSON.stringify({ kind: "test" })}\n`
      ).length;
      const bucket = new FakeBucket({ minPart: 0 });
      const options: Cby1Options = {
        frameBytes: 4096,
        pageRows: 10,
        partSize: 16_384,
        partsPerSlice: 4,
        ...limits,
      };
      let state: Cby1State | null = await start(bucket, one);
      let read = 0;
      while (state) {
        const before: Cby1State = state;
        // oxlint-disable-next-line no-await-in-loop -- each slice models one alarm run
        state = await streamSlice(
          table(count, width),
          bucket as unknown as R2Bucket,
          KEY,
          before,
          dump(one),
          options
        );
        const until = state
          ? Number(state.after?.[0] ?? 0) + (state.table > 0 ? count : 0)
          : count;
        const reached = Math.min(until, count);
        let bytes = before.frames === 0 ? header : 0;
        for (let id = read + 1; id <= reached; id += 1) {
          bytes += lineBytes(id, width);
        }
        const rows = reached - read;
        // Every slice makes progress, and only its first line may carry it past sliceBytes.
        expect(rows > 0 || read === count).toBe(true);
        expect(rows).toBeLessThanOrEqual(limits.sliceRows);
        expect(rows <= 1 || bytes <= limits.sliceBytes).toBe(true);
        // That first line is at most one frame.
        expect(bytes).toBeLessThanOrEqual(
          Math.max(limits.sliceBytes, header + 4096)
        );
        read = reached;
      }
      const lines = await decodeCby1(
        bucket.bytes("test") ?? new Uint8Array(),
        RAW_KEY,
        "test",
        DATE
      );
      expect(lines.filter((line) => line.table === "a")).toHaveLength(count);
    }
  );
});

/** The bucket, with every abort of a multipart upload failing with `message`. */
const failingAbort = (base: FakeBucket, message: string): R2Bucket =>
  ({
    createMultipartUpload: (
      ...args: Parameters<FakeBucket["createMultipartUpload"]>
    ) => base.createMultipartUpload(...args),
    resumeMultipartUpload: (key: string, id: string) => ({
      ...base.resumeMultipartUpload(key, id),
      abort: () => Promise.reject(new Error(message)),
    }),
  }) as unknown as R2Bucket;

describe("CBY1 restart", () => {
  it("keeps the saved state when aborting the old upload fails, and restarts when it is lost", async () => {
    const base = new FakeBucket({ minPart: 0 });
    // Saved under a plan of one table; the dump now has two, so the slice restarts.
    const old = await start(base, [PLANS[0] as TablePlan]);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    await expect(
      streamSlice(
        table(0, 1),
        failingAbort(base, "R2 transient abort failure"),
        KEY,
        old,
        dump(PLANS)
      )
    ).rejects.toThrow("R2 transient abort failure");
    expect(base.counts.multiparts).toBe(1);
    expect(warn).not.toHaveBeenCalled();

    const next = await streamSlice(
      table(0, 1),
      failingAbort(base, "NoSuchUpload: the multipart upload does not exist"),
      KEY,
      old,
      dump(PLANS)
    );
    warn.mockRestore();
    expect(base.counts.multiparts).toBe(2);
    expect(next).toMatchObject({ frames: 0, parts: [], uploadId: "upload-2" });
  });
});

/** A dump of `db`'s tables as they are at each slice, as the Account and Directory dumps plan. */
const liveDump = (db: NodeDb): Cby1Dump<Cby1State> => ({
  ...dump(tablePlans(db)),
  finish: async (upload, parts) => {
    await upload.complete(parts);
  },
});

/** Slices of `db` from `state` until `until` holds for the state or the dump finishes. */
const slices = async (
  db: NodeDb,
  bucket: FakeBucket,
  from: Cby1State | null,
  until: (state: Cby1State) => boolean = () => false
): Promise<Cby1State | null> => {
  let state = from;
  while (state && !until(state)) {
    // oxlint-disable-next-line no-await-in-loop -- each slice models one alarm run
    state = await streamSlice(
      db,
      bucket as unknown as R2Bucket,
      KEY,
      structuredClone(state),
      liveDump(db),
      { frameBytes: 2048, pageRows: 5, partSize: 8192, partsPerSlice: 1 }
    );
  }
  return state;
};

/** Table `a` with `count` rows of random text gzip cannot shrink, `width` characters each. */
const noisyTable = (count: number, width: number): NodeDb => {
  const db = openNodeDb();
  db.run("CREATE TABLE a (id INTEGER PRIMARY KEY, value TEXT)");
  for (let id = 1; id <= count; id += 1) {
    const noise = btoa(
      String.fromCodePoint(...crypto.getRandomValues(new Uint8Array(width)))
    ).slice(0, width);
    db.run("INSERT INTO a VALUES (?, ?)", id, noise);
  }
  return db;
};

const lines = (bucket: FakeBucket) =>
  decodeCby1(bucket.bytes("test") ?? new Uint8Array(), RAW_KEY, "test", DATE);

describe("CBY1 restart on a changed database", () => {
  it("restarts cleanly when a table is added between slices, without duplicate rows", async () => {
    const db = noisyTable(100, 200);
    const bucket = new FakeBucket({ minPart: 0 });
    const first = await slices(
      db,
      bucket,
      await start(bucket, tablePlans(db)),
      (state) => state.parts.length > 0
    );
    // A deploy migration adds a table that sorts before the one the position is in.
    db.run("CREATE TABLE aaa_new (id INTEGER PRIMARY KEY, value TEXT)");
    db.run("INSERT INTO aaa_new VALUES (1, 'new')");
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    await slices(db, bucket, first);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("tablesChanged"));
    warn.mockRestore();
    expect(bucket.counts.multiparts).toBe(2);
    expect(bucket.uploads.get("upload-1")?.state).toBe("aborted");
    const read = await lines(bucket);
    const ids = read
      .filter((line) => line.table === "a")
      .map((line) => (line.row as { id: number }).id);
    expect(ids).toHaveLength(100);
    expect(new Set(ids).size).toBe(100);
    expect(read).toContainEqual({
      row: { id: 1, value: "new" },
      table: "aaa_new",
    });
    db.close();
  });

  it("restarts when a row split across slices is deleted, and the final backup reads back", async () => {
    const db = noisyTable(3, 100);
    db.run(
      "INSERT INTO a VALUES (4, ?)",
      btoa(
        String.fromCodePoint(...crypto.getRandomValues(new Uint8Array(22_500)))
      )
    );
    const bucket = new FakeBucket({ minPart: 0 });
    const split = await slices(
      db,
      bucket,
      await start(bucket, tablePlans(db)),
      (state) => state.split !== null
    );
    expect(split?.split).not.toBeNull();
    // The split row is the last of its table, so no row follows the saved position.
    db.run("DELETE FROM a WHERE id = 4");
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    await slices(db, bucket, split);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("rowChanged"));
    warn.mockRestore();
    expect(bucket.counts.multiparts).toBe(2);
    expect(bucket.uploads.get("upload-1")?.state).toBe("aborted");
    const read = await lines(bucket);
    expect(
      read
        .filter((line) => line.table === "a")
        .map((line) => (line.row as { id: number }).id)
    ).toEqual([1, 2, 3]);
    db.close();
  });
});
