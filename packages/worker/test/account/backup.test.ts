import { openNodeDb } from "@cubby/sql/node";
import type { NodeDb } from "@cubby/sql/node";
import { AccountStore, migrate } from "@cubby/store";
import { afterEach, describe, expect, it, vi } from "vitest";

import { backupSlice, startBackup, uploadLost } from "../../src/account/backup";
import type { BackupOptions, BackupState } from "../../src/account/backup";
import { decodeCby1 } from "../support/cby1";
import { FakeBucket } from "../support/fake-bucket";

const NOW = Date.parse("2026-10-13T12:00:00Z");
const RAW_KEY = Uint8Array.from({ length: 32 }, (_, index) => index);
const KEY = btoa(String.fromCodePoint(...RAW_KEY));

const decode = (
  bytes: Uint8Array,
  accountId: string,
  date: string
): Promise<Record<string, unknown>[]> =>
  decodeCby1(bytes, RAW_KEY, accountId, date);

let opened: NodeDb[] = [];

const setup = (): { db: NodeDb; store: AccountStore } => {
  const db = openNodeDb();
  opened.push(db);
  migrate(db);
  const store = new AccountStore(db, { now: () => NOW });
  store.initialize("account-1");
  return { db, store };
};

afterEach(() => {
  for (const db of opened) {
    db.close();
  }
  opened = [];
});

const run = async (
  db: NodeDb,
  bucket: FakeBucket,
  now: number,
  options?: BackupOptions
): Promise<number> => {
  let state: BackupState | null = await startBackup(
    db,
    bucket as unknown as R2Bucket,
    "account-1",
    KEY,
    now
  );
  let slices = 0;
  while (state) {
    slices += 1;
    // oxlint-disable-next-line no-await-in-loop -- each slice models one alarm run
    state = await backupSlice(
      db,
      bucket as unknown as R2Bucket,
      "account-1",
      KEY,
      state,
      options
    );
  }
  return slices;
};

const meta = (db: NodeDb, key: string): unknown =>
  db.exec<{ value: unknown }>("SELECT value FROM meta WHERE key = ?", key)[0]
    ?.value ?? null;

describe("Account backup", () => {
  it("never holds the pull import's sealed password", async () => {
    const { db, store } = setup();
    store
      .createImport({
        credentialExpiresAt: NOW + 86_400_000,
        encryptedPassword: "v1.sealed-secret",
        folderMap: null,
        host: "imap.example.net",
        id: "i1",
        port: 993,
        username: "me@example.net",
      })
      .unwrap();
    const bucket = new FakeBucket({ minPart: 0 });
    await run(db, bucket, NOW);
    const lines = await decode(
      bucket.bytes("acct/account-1/backup/2026-10-13.jsonl.gz") ??
        new Uint8Array(),
      "account-1",
      "2026-10-13"
    );
    const imports = lines.filter((line) => line.table === "imports");
    expect(imports).toHaveLength(1);
    expect(imports[0]?.row).toMatchObject({
      encryptedPassword: null,
      host: "imap.example.net",
    });
    expect(JSON.stringify(lines)).not.toContain("sealed-secret");
    expect(store.importCredential("i1")).toBe("v1.sealed-secret");
  });

  it("carries each User's Mailbox subscriptions, which a replay of the rows restores", async () => {
    const { db, store } = setup();
    const inbox = store.mailboxIdByRole("inbox");
    store.updateMailbox(inbox, { isSubscribed: false }, "user-a").unwrap();
    store.createMailbox("Mine", null, {}, "user-b").unwrap();
    store.updateMailbox(inbox, { isSubscribed: false }).unwrap();
    const bucket = new FakeBucket({ minPart: 0 });
    await run(db, bucket, NOW);
    const lines = await decode(
      bucket.bytes("acct/account-1/backup/2026-10-13.jsonl.gz") ??
        new Uint8Array(),
      "account-1",
      "2026-10-13"
    );
    const rows = (table: string) =>
      lines
        .filter((line) => line.table === table)
        .map((line) => line.row as Record<string, string | number | null>);
    expect(rows("mailbox_subscriptions")).toHaveLength(2);

    // Replaying the two tables stands in for a restore.
    const restored = openNodeDb();
    opened.push(restored);
    migrate(restored);
    for (const table of ["mailboxes", "mailbox_subscriptions"]) {
      for (const row of rows(table)) {
        const columns = Object.keys(row);
        restored.run(
          `INSERT INTO ${table} (${columns.join(", ")}) VALUES (${columns.map(() => "?").join(", ")})`,
          ...Object.values(row)
        );
      }
    }
    const view = new AccountStore(restored);
    for (const subscriber of [null, "user-a", "user-b", "user-c"]) {
      expect(view.listMailboxes(subscriber)).toEqual(
        store.listMailboxes(subscriber)
      );
    }
  });

  it("writes a decryptable CBY1 object with header, rows and trailer", async () => {
    const { db } = setup();
    const bucket = new FakeBucket({ minPart: 0 });

    expect(await run(db, bucket, NOW)).toBe(1);

    const saved = bucket.objects.get(
      "acct/account-1/backup/2026-10-13.jsonl.gz"
    );
    expect(saved?.customMetadata).toEqual({
      accountId: "account-1",
      encryption: "CBY1",
      kind: "backup",
    });
    const lines = await decode(
      saved?.bytes ?? new Uint8Array(),
      "account-1",
      "2026-10-13"
    );
    expect(lines[0]).toMatchObject({
      changeCounter: Number(meta(db, "change_counter")),
      epoch: Number(meta(db, "epoch")),
      schemaVersion: Number(meta(db, "schema_version")),
    });
    expect(lines).toContainEqual(
      expect.objectContaining({
        row: expect.objectContaining({ key: "account_id", value: "account-1" }),
        table: "meta",
      })
    );
    expect(lines).toContainEqual(
      expect.objectContaining({
        row: expect.objectContaining({ role: "inbox" }),
        table: "mailboxes",
      })
    );
  });

  it("counts every table's row lines and records the id marks in the trailer, for a restore to check", async () => {
    const { db, store } = setup();
    for (let index = 0; index < 30; index += 1) {
      store.createMailbox(`Folder ${index}`).unwrap();
    }
    // A row longer than a frame is split into pieces and still counts once.
    const big = btoa(
      String.fromCodePoint(...crypto.getRandomValues(new Uint8Array(9000)))
    );
    db.run("INSERT INTO meta (key, value) VALUES ('zzz_big', ?)", big);
    db.run(
      "INSERT INTO sqlite_sequence (name, seq) VALUES ('sieve_scripts', 17)"
    );
    const bucket = new FakeBucket({ minPart: 0 });

    await run(db, bucket, NOW, {
      frameBytes: 2048,
      pageRows: 5,
      partSize: 8192,
      partsPerSlice: 2,
    });

    const lines = await decode(
      bucket.bytes("acct/account-1/backup/2026-10-13.jsonl.gz") ??
        new Uint8Array(),
      "account-1",
      "2026-10-13"
    );
    const written: Record<string, number> = {};
    for (const line of lines) {
      if (typeof line.table === "string") {
        written[line.table] = (written[line.table] ?? 0) + 1;
      }
    }
    expect(written.mailboxes).toBe(36);
    expect(lines[0]).toMatchObject({ createdAt: NOW });
    expect(lines.at(-1)).toMatchObject({
      end: true,
      rows: written,
      sequences: expect.objectContaining({
        mailboxes: expect.any(Number),
        sieve_scripts: 17,
      }),
    });
  });

  it("streams a large Account in fixed-size parts over several slices without losing rows", async () => {
    const { db, store } = setup();
    for (let index = 0; index < 400; index += 1) {
      // Random names keep gzip from shrinking the dump below one part.
      const noise = [...crypto.getRandomValues(new Uint8Array(90))]
        .map((byte) => byte.toString(16).padStart(2, "0"))
        .join("");
      store.createMailbox(`Folder ${index} ${noise}`).unwrap();
    }
    const bucket = new FakeBucket({ minPart: 0 });

    const slices = await run(db, bucket, NOW, {
      frameBytes: 2048,
      pageRows: 5,
      partSize: 8192,
      partsPerSlice: 2,
    });

    expect(slices).toBeGreaterThan(2);
    const [upload] = bucket.uploads.values();
    expect(upload?.parts.size).toBeGreaterThan(2);
    const lines = await decode(
      bucket.bytes("acct/account-1/backup/2026-10-13.jsonl.gz") ??
        new Uint8Array(),
      "account-1",
      "2026-10-13"
    );
    const names = lines
      .filter((line) => line.table === "mailboxes")
      .map((line) => (line.row as { name: string }).name);
    expect(names).toHaveLength(406);
    expect(new Set(names).size).toBe(406);
    const tables = lines.flatMap((line) =>
      typeof line.table === "string" ? [line.table] : []
    );
    expect(tables).toEqual(tables.toSorted());
  });

  it("restarts from the current Change counter when a table is added between slices", async () => {
    const { db, store } = setup();
    for (let index = 0; index < 100; index += 1) {
      const noise = [...crypto.getRandomValues(new Uint8Array(90))]
        .map((byte) => byte.toString(16).padStart(2, "0"))
        .join("");
      store.createMailbox(`Folder ${index} ${noise}`).unwrap();
    }
    const bucket = new FakeBucket({ minPart: 0 });
    const options = {
      frameBytes: 2048,
      pageRows: 5,
      partSize: 8192,
      partsPerSlice: 1,
    };
    let state = await startBackup(
      db,
      bucket as unknown as R2Bucket,
      "account-1",
      KEY,
      NOW
    );
    state = await backupSlice(
      db,
      bucket as unknown as R2Bucket,
      "account-1",
      KEY,
      state as BackupState,
      options
    );
    expect(state?.parts).toHaveLength(1);
    db.run("CREATE TABLE aaa_new (id INTEGER PRIMARY KEY)");
    store.createMailbox("After the migration").unwrap();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    while (state) {
      // oxlint-disable-next-line no-await-in-loop -- each slice models one alarm run
      state = await backupSlice(
        db,
        bucket as unknown as R2Bucket,
        "account-1",
        KEY,
        structuredClone(state),
        options
      );
    }
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("tablesChanged"));
    warn.mockRestore();
    // The restarted dump's header names the counter at the restart, which includes the new Mailbox.
    const lines = await decode(
      bucket.bytes("acct/account-1/backup/2026-10-13.jsonl.gz") ??
        new Uint8Array(),
      "account-1",
      "2026-10-13"
    );
    expect(lines[0]).toMatchObject({
      changeCounter: Number(meta(db, "change_counter")),
    });
    expect(
      lines.some(
        (line) =>
          line.table === "mailboxes" &&
          (line.row as { name: string }).name === "After the migration"
      )
    ).toBe(true);
    expect(meta(db, "do_backup_counter")).toBe(
      Number(meta(db, "change_counter"))
    );
  });

  it("frames cannot be replayed under another Account or day", async () => {
    const { db } = setup();
    const bucket = new FakeBucket({ minPart: 0 });
    await run(db, bucket, NOW);
    const bytes =
      bucket.bytes("acct/account-1/backup/2026-10-13.jsonl.gz") ??
      new Uint8Array();
    await expect(decode(bytes, "account-2", "2026-10-13")).rejects.toThrow();
    await expect(decode(bytes, "account-1", "2026-10-14")).rejects.toThrow();
  });

  it("skips an unchanged counter and writes again after a store change", async () => {
    const { db, store } = setup();
    const bucket = new FakeBucket({ minPart: 0 });
    await run(db, bucket, NOW);
    expect(
      await startBackup(
        db,
        bucket as unknown as R2Bucket,
        "account-1",
        KEY,
        NOW + 1000
      )
    ).toBeNull();
    store.createMailbox("Projects").unwrap();
    await run(db, bucket, NOW + 86_400_000);
    expect(bucket.counts.multiparts).toBe(2);
    expect(
      bucket.objects.has("acct/account-1/backup/2026-10-14.jsonl.gz")
    ).toBe(true);
  });

  it.each([
    [
      "uploadPart: The specified multipart upload does not exist. (10024)",
      true,
    ],
    ["NoSuchUpload", true],
    ["R2 internal error (10001)", false],
    ["network connection lost", false],
  ])("classifies %j as a lost upload: %s", (message, lost) => {
    expect(uploadLost(new Error(message))).toBe(lost);
  });

  it("rejects an invalid backup key before creating an upload", async () => {
    const { db } = setup();
    const bucket = new FakeBucket({ minPart: 0 });
    await expect(
      startBackup(
        db,
        bucket as unknown as R2Bucket,
        "account-1",
        "dG9vIHNob3J0",
        NOW
      )
    ).rejects.toThrow("BACKUP_KEY must be a base64-encoded 256-bit key");
    expect(bucket.counts.multiparts).toBe(0);
    expect(meta(db, "do_backup_counter")).toBeNull();
  });

  it("does not record the counter when a part upload fails, and the saved state resumes", async () => {
    const { db } = setup();
    const bucket = new FakeBucket({ minPart: 0 });
    const state = await startBackup(
      db,
      bucket as unknown as R2Bucket,
      "account-1",
      KEY,
      NOW
    );
    if (!state) {
      throw new Error("expected a backup");
    }
    const failing = {
      resumeMultipartUpload: (key: string, id: string) => ({
        ...bucket.resumeMultipartUpload(key, id),
        uploadPart: () => Promise.reject(new Error("R2 unavailable")),
      }),
    } as unknown as R2Bucket;
    await expect(
      backupSlice(db, failing, "account-1", KEY, state)
    ).rejects.toThrow("R2 unavailable");
    expect(meta(db, "do_backup_counter")).toBeNull();
    expect(
      await backupSlice(
        db,
        bucket as unknown as R2Bucket,
        "account-1",
        KEY,
        state
      )
    ).toBeNull();
    expect(meta(db, "do_backup_counter")).toBe(
      Number(meta(db, "change_counter"))
    );
  });
});
