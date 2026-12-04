import { concatBytes } from "@cubby/mime";
import { openNodeDb } from "@cubby/sql/node";
import { AccountStore, migrate } from "@cubby/store";
import { gunzipSync, gzipSync } from "fflate";
import { describe, expect, it } from "vitest";

import { backupSlice, startBackup } from "../../src/account/backup";
import type { BackupState } from "../../src/account/backup";
import { Cby1Reader } from "../../src/backup/cby1-read";
import type { Cby1Cursor, Cby1Row } from "../../src/backup/cby1-read";
import { decodeCby1 } from "../support/cby1";
import { FakeBucket } from "../support/fake-bucket";

const NOW = Date.parse("2026-10-13T12:00:00Z");
const RAW_KEY = Uint8Array.from({ length: 32 }, (_, index) => index);
const KEY = btoa(String.fromCodePoint(...RAW_KEY));
const OBJECT = "acct/account-1/backup/2026-10-13.jsonl.gz";

/** A dump of 40 Mailboxes and a row longer than a frame, in many small parts. */
const dump = async (): Promise<FakeBucket> => {
  const db = openNodeDb();
  migrate(db);
  const store = new AccountStore(db, { now: () => NOW });
  store.initialize("account-1");
  for (let index = 0; index < 40; index += 1) {
    store.createMailbox(`Folder ${index}`).unwrap();
  }
  const big = btoa(
    String.fromCodePoint(...crypto.getRandomValues(new Uint8Array(9000)))
  );
  db.run("INSERT INTO meta (key, value) VALUES ('zzz_big', ?)", big);
  const bucket = new FakeBucket({ minPart: 0 });
  let state: BackupState | null = await startBackup(
    db,
    bucket as unknown as R2Bucket,
    "account-1",
    KEY,
    NOW
  );
  while (state) {
    // oxlint-disable-next-line no-await-in-loop -- each slice models one alarm run
    state = await backupSlice(
      db,
      bucket as unknown as R2Bucket,
      "account-1",
      KEY,
      state,
      { frameBytes: 2048, pageRows: 5, partSize: 8192, partsPerSlice: 2 }
    );
  }
  db.close();
  return bucket;
};

/** Every row line, reading at most `frames` frames per reader and resuming from its cursor. */
const readAll = async (bucket: FakeBucket, frames: number) => {
  const rows: Cby1Row[] = [];
  let header: Record<string, unknown> | undefined;
  let trailer: Record<string, unknown> | undefined;
  let cursor: Cby1Cursor | null = null;
  let done = false;
  while (!done) {
    const reader: Cby1Reader = new Cby1Reader(
      bucket as unknown as R2Bucket,
      OBJECT,
      "account-1",
      "2026-10-13",
      cursor
    );
    // oxlint-disable-next-line no-await-in-loop -- one reader per modelled slice
    await reader.open(KEY);
    for (let read = 0; ; read += 1) {
      // oxlint-disable-next-line no-await-in-loop -- frames in order
      const frame = await reader.next();
      if (frame === null) {
        done = true;
        break;
      }
      header ??= frame.header;
      trailer ??= frame.trailer;
      rows.push(...frame.rows);
      // A slice stops only where no split row is open.
      if (read + 1 >= frames && !frame.splitOpen) {
        break;
      }
    }
    ({ cursor } = reader);
  }
  return { header, rows, trailer };
};

/**
 * The same dump with every data frame compressed by fflate, as backups were written before the
 * runtime's CompressionStream (ADR 0050): frame by frame, decrypted, inflated, deflated by fflate and
 * sealed again under the same additional data.
 */
const writtenByFflate = async (bytes: Uint8Array): Promise<Uint8Array> => {
  const key = await crypto.subtle.importKey("raw", RAW_KEY, "AES-GCM", false, [
    "decrypt",
    "encrypt",
  ]);
  const idLength = bytes[4] ?? 0;
  const out: Uint8Array[] = [bytes.subarray(0, 5 + idLength)];
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let offset = 5 + idLength;
  for (let index = 0; offset < bytes.length;) {
    const type = bytes[offset] ?? 0;
    const length = view.getUint32(offset + 1);
    let body = bytes.subarray(offset + 5, offset + 5 + length);
    offset += 5 + length;
    if (type === 1) {
      const params = {
        additionalData: new TextEncoder().encode(
          `account-1|2026-10-13|${index}`
        ),
        iv: body.subarray(0, 12),
        name: "AES-GCM",
      };
      // oxlint-disable-next-line no-await-in-loop -- frames in order
      const plain = await crypto.subtle.decrypt(params, key, body.subarray(12));
      const sealed = new Uint8Array(
        // oxlint-disable-next-line no-await-in-loop -- as above
        await crypto.subtle.encrypt(
          params,
          key,
          gzipSync(gunzipSync(new Uint8Array(plain)))
        )
      );
      body = concatBytes([body.subarray(0, 12), sealed]);
      index += 1;
    }
    const head = new Uint8Array(5);
    head[0] = type;
    new DataView(head.buffer).setUint32(1, body.length);
    out.push(head, body);
  }
  return concatBytes(out);
};

describe("CBY1 reader", () => {
  it("reads frames that fflate compressed", async () => {
    const bucket = await dump();
    const native = await readAll(bucket, Number.POSITIVE_INFINITY);
    bucket.set(
      OBJECT,
      await writtenByFflate(bucket.bytes(OBJECT) ?? new Uint8Array())
    );
    const read = await readAll(bucket, Number.POSITIVE_INFINITY);
    expect(read).toEqual(native);
    expect(read.rows.length).toBeGreaterThan(40);
  });

  it("reads every row the writer wrote, joined and in order, across resumed readers", async () => {
    const bucket = await dump();
    const reference = await decodeCby1(
      bucket.bytes(OBJECT) ?? new Uint8Array(),
      RAW_KEY,
      "account-1",
      "2026-10-13"
    );
    const read = await readAll(bucket, 3);
    expect(read.header).toEqual(reference[0]);
    expect(read.trailer).toEqual(reference.at(-1));
    expect(read.rows).toEqual(reference.slice(1, -1));
    expect(read.rows.some((row) => row.row.key === "zzz_big")).toBe(true);
    // One range read per window, not per frame: the dump is a few windows long.
    const ranges = bucket.counts.gets;
    const again = await readAll(bucket, Number.POSITIVE_INFINITY);
    expect(again.rows).toEqual(read.rows);
    expect(bucket.counts.gets - ranges).toBe(1);
  });

  it("refuses another key, another scope or day, and a changed byte", async () => {
    const bucket = await dump();
    const other = btoa(String.fromCodePoint(...new Uint8Array(32).fill(7)));
    const wrongKey = new Cby1Reader(
      bucket as unknown as R2Bucket,
      OBJECT,
      "account-1",
      "2026-10-13"
    );
    await expect(wrongKey.open(other)).rejects.toThrow(/keyMismatch/u);

    for (const [scope, date] of [
      ["account-2", "2026-10-13"],
      ["account-1", "2026-10-12"],
    ] as const) {
      const reader: Cby1Reader = new Cby1Reader(
        bucket as unknown as R2Bucket,
        OBJECT,
        scope,
        date
      );
      // oxlint-disable-next-line no-await-in-loop -- one case after another
      await reader.open(KEY);
      // oxlint-disable-next-line no-await-in-loop -- as above
      await expect(reader.next()).rejects.toThrow(/frameRejected:0/u);
    }

    const bytes = bucket.bytes(OBJECT) ?? new Uint8Array();
    bytes[40] = bytes[40] === 0 ? 1 : 0;
    const tampered = new Cby1Reader(
      bucket as unknown as R2Bucket,
      OBJECT,
      "account-1",
      "2026-10-13"
    );
    await tampered.open(KEY);
    await expect(tampered.next()).rejects.toThrow(/frameRejected:0/u);
  });

  it("refuses an object shorter than a header as truncated, without reading it", async () => {
    const bucket = new FakeBucket();
    bucket.set(OBJECT, new TextEncoder().encode("CBY"));
    const reader = new Cby1Reader(
      bucket as unknown as R2Bucket,
      OBJECT,
      "account-1",
      "2026-10-13",
      { frame: 3, offset: 900 }
    );
    await expect(reader.open(KEY)).rejects.toThrow(
      "backupUnreadable:truncated"
    );
    expect(bucket.counts.gets).toBe(0);
  });
});
