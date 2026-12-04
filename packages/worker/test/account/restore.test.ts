// The parts of a restore's build that run without a Durable Object (docs/ops/account-restore.md): a
// dump replayed at its own schema version and then migrated, the checks against its trailer, and
// what the restored store takes from the live object.
import { parseDeliverySafe } from "@cubby/mime";
import { openNodeDb } from "@cubby/sql/node";
import type { NodeDb } from "@cubby/sql/node";
import {
  AccountStore,
  destroyBudget,
  imageDataUri,
  migrate,
  verifyInvariants,
} from "@cubby/store";
import { afterEach, describe, expect, it } from "vitest";

import { backupSlice, startBackup } from "../../src/account/backup";
import type { BackupState } from "../../src/account/backup";
import { emptyTables, movePlans } from "../../src/account/move";
import { migrateAccount } from "../../src/account/persistence";
import {
  applyLive,
  dumpHeader,
  finishBuild,
  finishNeedsLive,
  finishPage,
  groupEnds,
  liveFacts,
  MIN_DUMP_SCHEMA_VERSION,
  missingHeldBlobs,
  replayMismatch,
  repairDump,
  replayRows,
  RestoreError,
  scanPage,
} from "../../src/account/restore";
import type {
  DumpTrailer,
  FinishContext,
  FinishCursor,
  RestoreBuild,
} from "../../src/account/restore";
import { Cby1Reader } from "../../src/backup/cby1-read";
import type { Cby1Row } from "../../src/backup/cby1-read";
import type { LiveFacts } from "../../src/contracts";
import { FakeBucket } from "../support/fake-bucket";

const NOW = Date.parse("2026-10-13T12:00:00Z");
const KEY = btoa(String.fromCodePoint(...new Uint8Array(32).fill(5)));
const OBJECT = "acct/account-1/backup/2026-10-13.jsonl.gz";

let opened: NodeDb[] = [];
const open = (): NodeDb => {
  const db = openNodeDb();
  opened.push(db);
  return db;
};

afterEach(() => {
  for (const db of opened) {
    db.close();
  }
  opened = [];
});

/** A photo Media of a few octets of JPEG. */
const photo = (seed: number) => ({
  kind: "photo",
  mediaType: "image/jpeg",
  uri: imageDataUri("image/jpeg", new Uint8Array([0xff, 0xd8, 0xff, seed])),
});

const message = (subject: string, hash: string) =>
  parseDeliverySafe(
    new TextEncoder().encode(
      `From: a@example.net\r\nTo: me@example.org\r\nSubject: ${subject}\r\nMessage-ID: <${hash}@example.net>\r\n\r\nBody of ${subject}.\r\n`
    ),
    { from: "a@example.net", to: "me@example.org" },
    hash,
    new Date(NOW).toISOString()
  ).record;

const dump = async (db: NodeDb): Promise<FakeBucket> => {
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
      { frameBytes: 1024, pageRows: 5, partSize: 8192, partsPerSlice: 2 }
    );
  }
  return bucket;
};

/** Replays a dump into `db` as a restore's target does, a group at a time. */
const replay = async (db: NodeDb, bucket: FakeBucket) => {
  const reader = new Cby1Reader(
    bucket as unknown as R2Bucket,
    OBJECT,
    "account-1",
    "2026-10-13"
  );
  await reader.open(KEY);
  let rows: Record<string, number> = {};
  let trailer: DumpTrailer | undefined;
  let group: Cby1Row[] = [];
  let groups = 0;
  let header: Record<string, unknown> | undefined;
  for (;;) {
    // oxlint-disable-next-line no-await-in-loop -- frames in order
    const frame = await reader.next();
    if (frame) {
      header ??= frame.header;
      group.push(...frame.rows);
      trailer ??= frame.trailer as DumpTrailer | undefined;
    }
    const last = frame === null || frame.trailer !== undefined;
    if (frame && !groupEnds(group, frame.splitOpen, last)) {
      continue;
    }
    const batch = group;
    const counted = rows;
    rows = db.transaction(() => replayRows(db, batch, counted));
    group = [];
    groups += 1;
    if (last) {
      break;
    }
  }
  return { framesRead: reader.cursor.frame, groups, header, rows, trailer };
};

const build = (replayed: Awaited<ReturnType<typeof replay>>): RestoreBuild => ({
  from: "dump",
  live: "account-1",
  recoverNewer: false,
  rows: replayed.rows,
  since: NOW,
  stage: "replay",
  ...(replayed.header ? { header: dumpHeader(replayed.header) } : {}),
  ...(replayed.trailer ? { trailer: replayed.trailer } : {}),
});

describe("restore scan", () => {
  it("puts back newer inbound mail within one parse allowance a call, resuming within the page", async () => {
    const db = openNodeDb();
    opened.push(db);
    migrate(db);
    migrateAccount(db);
    const store = new AccountStore(db, { now: () => NOW });
    store.initialize("account-1");
    const bucket = new FakeBucket();
    // Three newer inbound messages of 2 MiB: a parse bound of some 26 MiB each, one a call.
    const hashes = ["h1", "h2", "h3"];
    for (const [at, hash] of hashes.entries()) {
      const raw = new TextEncoder().encode(
        `From: a@example.net\r\nTo: me@example.org\r\nSubject: newer ${at}\r\nMessage-ID: <n${at}@example.net>\r\n\r\n${"x".repeat(2 * 1024 * 1024)}\r\n`
      );
      bucket.set(`acct/account-1/${hash}`, raw, {
        customMetadata: { envelopeTo: "me@example.org" },
        uploaded: NOW + 1000,
      });
    }
    let scanned: RestoreBuild = {
      from: "dump",
      live: "account-1",
      recoverNewer: true,
      since: NOW,
      stage: "scan",
    };
    const host = {
      accountId: "account-1",
      alive: () => null,
      bucket: bucket as unknown as R2Bucket,
      liveReferenced: (asked: string[]) => Promise.resolve(new Set(asked)),
    };
    const calls: (string | undefined)[] = [];
    for (let done = false; !done;) {
      // oxlint-disable-next-line no-await-in-loop -- one call an alarm
      const page = await scanPage(db, store, host, scanned);
      ({ done } = page);
      scanned = page.build;
      calls.push(scanned.scanAfter);
    }
    expect(calls).toEqual([
      "acct/account-1/h1",
      "acct/account-1/h2",
      undefined,
    ]);
    expect(scanned.report).toEqual({
      newer: 3,
      newerInbound: 3,
      recovered: 3,
      unreferenced: 3,
    });
    expect(store.listEmailIds()).toHaveLength(3);
  });
});

describe("restore replay", () => {
  // The migrations before v24 rewrite every Email or card in one transaction (ADR 0052).
  it("refuses a dump older than v24, naming its version and the oldest restorable", () => {
    for (const schemaVersion of [1, 7, MIN_DUMP_SCHEMA_VERSION - 1]) {
      expect(() => dumpHeader({ schemaVersion })).toThrow(
        `restore failed: dumpTooOld:schema v${schemaVersion}, oldest restorable v24`
      );
    }
    expect(MIN_DUMP_SCHEMA_VERSION).toBe(24);
    const header = {
      changeCounter: 3,
      createdAt: NOW,
      epoch: 1,
      schemaVersion: 24,
    };
    expect(dumpHeader(header)).toEqual(header);
    // A header without its Change counter, start or Epoch is refused.
    for (const lacking of ["changeCounter", "createdAt", "epoch"] as const) {
      const { [lacking]: _gone, ...rest } = header;
      expect(() => dumpHeader(rest)).toThrow("restore failed: dumpHeader");
    }
    expect(() => dumpHeader({ schemaVersion: 0 })).toThrow(
      "restore failed: dumpSchema:0"
    );
  });

  it.each([true, false])(
    "keeps a destroyed Mailbox's Memberships its job had yet to remove, the dump's job kept: %s",
    async (jobKept) => {
      const source = open();
      migrate(source);
      migrateAccount(source);
      const store = new AccountStore(source, { now: () => NOW });
      store.initialize("account-1");
      const label = store.createMailbox("Bulk").unwrap();
      for (let i = 0; i < 260; i += 1) {
        store
          .deliver(message(`Bulk ${i}`, `bulk-${i}`), {
            keywords: [],
            mailboxIds: [label],
          })
          .unwrap();
      }
      store.destroyMailbox(label, true).unwrap();
      const target = open();
      migrate(target);
      migrateAccount(target);
      await replay(target, await dump(source));
      if (!jobKept) {
        target.run("DELETE FROM jobs WHERE kind = 'mailbox destroy'");
      }
      repairDump(target, NOW);
      expect(verifyInvariants(target)).toEqual([]);
      // Not filed into the Archive as strays: the job removes them, as it would have.
      expect(
        target.exec(
          "SELECT count(*) AS n FROM memberships WHERE mailboxId = ?",
          Number(label)
        )
      ).toEqual([{ n: 10 }]);
      expect(
        target.exec(
          "SELECT 1 FROM memberships m JOIN mailboxes mb ON mb.id = m.mailboxId WHERE mb.role = 'archive'"
        )
      ).toEqual([]);
      expect(
        target.exec(
          "SELECT payloadJson FROM jobs WHERE kind = 'mailbox destroy'"
        )
      ).toEqual([
        { payloadJson: JSON.stringify({ mailboxId: Number(label) }) },
      ]);
      const restored = new AccountStore(target, { now: () => NOW });
      expect(
        restored.removeDestroyedMailbox(Number(label), destroyBudget())
      ).toBe(false);
      expect(verifyInvariants(target)).toEqual([]);
    }
  );

  it("checks the replay against the trailer's frame and row counts", () => {
    const trailer: DumpTrailer = {
      changeCounter: 7,
      end: true,
      frames: 4,
      rows: { mailboxes: 6, meta: 20 },
      sequences: {},
    };
    const base: RestoreBuild = {
      from: "dump",
      live: "a",
      recoverNewer: false,
      rows: { mailboxes: 6, meta: 20 },
      since: NOW,
      stage: "replay",
      trailer,
    };
    expect(replayMismatch(base, 4)).toBeNull();
    expect(replayMismatch(base, 3)).toBe("frameMismatch:3/4");
    expect(
      replayMismatch({ ...base, rows: { mailboxes: 5, meta: 20 } }, 4)
    ).toBe("countMismatch:mailboxes");
    const { trailer: _dropped, ...withoutTrailer } = base;
    expect(replayMismatch(withoutTrailer, 4)).toBe("noTrailer");
    // A trailer without its Change counter, row counts or id marks is no trailer of this build's.
    for (const lacking of ["changeCounter", "rows", "sequences"] as const) {
      const { [lacking]: _gone, ...rest } = trailer;
      expect(replayMismatch({ ...base, trailer: rest as DumpTrailer }, 4)).toBe(
        "dumpTrailer"
      );
    }
  });

  it("refuses a table or column the schema lacks, and keeps its own move state", () => {
    const db = open();
    migrate(db);
    migrateAccount(db);
    db.run("INSERT INTO meta (key, value) VALUES ('do_move_import', 'mine')");
    expect(() =>
      replayRows(db, [{ row: { a: 1 }, table: "no_such_table" }], {})
    ).toThrow(RestoreError);
    expect(() =>
      replayRows(db, [{ row: { nope: 1 }, table: "threads" }], {})
    ).toThrow(/unknownColumn:threads.nope/u);
    const counts = replayRows(
      db,
      [
        { row: { key: "do_move_import", value: "theirs" }, table: "meta" },
        { row: { key: "epoch", value: 7 }, table: "meta" },
        {
          row: { failures: 0, hubId: "h", registeredAt: 1 },
          table: "do_subscribers",
        },
      ],
      {}
    );
    expect(counts).toEqual({ do_subscribers: 1, meta: 2 });
    expect(
      db.exec(
        "SELECT key, value FROM meta WHERE key IN ('do_move_import', 'epoch') ORDER BY key"
      )
    ).toEqual([
      { key: "do_move_import", value: "mine" },
      { key: "epoch", value: 7 },
    ]);
    // The live object's hubs come later; the dump's are not taken.
    expect(db.exec("SELECT * FROM do_subscribers")).toEqual([]);
  });
});

/** Application tables in the order a dump reads them, as the backup plans them. */
const dumpOrder = (db: NodeDb): string[] =>
  db
    .exec<{ name: string }>(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%' ORDER BY name"
    )
    .map((row) => row.name)
    .filter(
      (name) =>
        name !== "fts" && !(name.startsWith("fts_") && name !== "fts_docs")
    );

const noise = (): string =>
  [...crypto.getRandomValues(new Uint8Array(60))]
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");

/** A store with 60 messages and a child Mailbox whose parent has a higher id, 40 Mailboxes on. */
const changingSource = () => {
  const source = open();
  migrate(source);
  migrateAccount(source);
  let n = 0;
  const store = new AccountStore(source, { now: () => NOW + n });
  store.initialize("account-1");
  const inbox = store.mailboxIdByRole("inbox");
  const deliver = (subject: string): string => {
    n += 1;
    return store
      .deliver(message(subject, `h${n}`), { keywords: [], mailboxIds: [inbox] })
      .unwrap().emailId;
  };
  const delivered: string[] = [];
  for (let index = 0; index < 60; index += 1) {
    delivered.push(deliver(`Message ${index} ${noise()}`));
  }
  const doomed = deliver("Doomed message");
  const child = store.createMailbox("Child").unwrap();
  for (let index = 0; index < 40; index += 1) {
    store.createMailbox(`Filler ${index} ${noise()}`).unwrap();
  }
  const parent = store.createMailbox("Parent").unwrap();
  store.updateMailbox(child, { parentId: parent }).unwrap();
  return { child, deliver, delivered, doomed, parent, source, store };
};

type Fixture = ReturnType<typeof changingSource>;

/** A write made once, at the first slice boundary where `due` holds. */
interface Change {
  name: string;
  due: (
    state: BackupState,
    at: (table: string) => number,
    fixture: Fixture
  ) => boolean;
  run: (fixture: Fixture) => void;
}

/** Between `from`'s read and the end of `to`'s: the dump holds one side of the write in each. */
const between =
  (from: string, to: string) =>
  (state: BackupState, at: (table: string) => number): boolean =>
    state.table > at(from) && state.table <= at(to);

const CHANGES: readonly Change[] = [
  {
    // The child's row is read, its parent's not yet.
    due: (state, at, { child, parent }) =>
      state.table === at("mailboxes") &&
      Number(state.after?.[0] ?? 0) >= Number(child) &&
      Number(state.after?.[0] ?? 0) < Number(parent),
    name: "parentDestroyed",
    run: ({ child, parent, store }) => {
      store.updateMailbox(child, { parentId: null }).unwrap();
      store.destroyMailbox(parent, false).unwrap();
    },
  },
  {
    // The Mailboxes and their uidNext are read, the memberships not all yet.
    due: between("mailboxes", "memberships"),
    name: "deliveredBetween",
    run: ({ deliver }) => {
      deliver("Between slices");
    },
  },
  {
    // A membership is read, the Tombstone its move leaves is read later.
    due: between("memberships", "tombstones"),
    name: "movedBetween",
    run: ({ delivered, store }) => {
      store
        .setMailboxes(
          delivered[0] ?? "",
          [store.mailboxIdByRole("archive")],
          "jmap"
        )
        .unwrap();
    },
  },
  {
    // The Changes are read, then a history prune, then `meta` and its oldest_change and
    // tombstone_floor.
    due: between("changes", "meta"),
    name: "prunedBetween",
    run: ({ source }) => {
      const [row] = source.exec<{ value: number }>(
        "SELECT value FROM meta WHERE key = 'change_counter'"
      );
      const oldest = Number(row?.value ?? 0) - 5;
      source.run("DELETE FROM changes WHERE changeId < ?", oldest);
      source.run("DELETE FROM tombstones WHERE changeId < ?", oldest);
      source.run(
        "UPDATE meta SET value = ? WHERE key IN ('oldest_change', 'tombstone_floor')",
        oldest
      );
    },
  },
  {
    // Its Email row is read, then it is destroyed, before its full-text document is read.
    due: between("emails", "fts_docs"),
    name: "destroyedBetween",
    run: ({ doomed, store }) => {
      store.destroyEmail(doomed).unwrap();
    },
  },
];

/** Backs the store up in small slices, making each of `changes` at its first due boundary. */
const dumpWhileChanging = async (
  fixture: Fixture,
  bucket: FakeBucket,
  changes: readonly Change[] = CHANGES
) => {
  const { source } = fixture;
  const order = dumpOrder(source);
  const at = (table: string): number => order.indexOf(table);
  const made = new Set<string>();
  let state: BackupState | null = await startBackup(
    source,
    bucket as unknown as R2Bucket,
    "account-1",
    KEY,
    NOW
  );
  while (state) {
    const current: BackupState = state;
    for (const change of changes.filter(
      (one) => !made.has(one.name) && one.due(current, at, fixture)
    )) {
      change.run(fixture);
      made.add(change.name);
    }
    // oxlint-disable-next-line no-await-in-loop -- each slice models one alarm run
    state = await backupSlice(
      source,
      bucket as unknown as R2Bucket,
      "account-1",
      KEY,
      state,
      { frameBytes: 1024, pageRows: 5, partSize: 8192, partsPerSlice: 1 }
    );
  }
  return [...made].toSorted();
};

/** Two Users' own $seen and a few cards, which a repair recounts and puts together. */
const withOwnSeenAndCards = ({ delivered, store }: Fixture): void => {
  for (const [index, id] of delivered.slice(0, 9).entries()) {
    store.setKeywords(id, ["$seen"], [], "jmap", index % 2 ? "a" : "b");
  }
  const book = String(store.listAddressBooks()[0]?.id);
  for (let index = 0; index < 5; index += 1) {
    store
      .createCard({
        addressBookIds: [book],
        card: {
          emails: { e: { address: `c${index}@example.com` } },
          media: { p: photo(index) },
          uid: `u${index}`,
        },
      })
      .unwrap();
  }
};

/** A replayed build finished page by page, two keys a window, each page its own transaction. */
const finishPaged = (
  db: NodeDb,
  replayed: RestoreBuild,
  live: LiveFacts,
  /** What becomes of the build between two pages: a deploy, say. */
  onPage: (paged: RestoreBuild) => RestoreBuild = (paged) => paged
) => {
  let current: RestoreBuild = { ...replayed, stage: "finish" };
  let pages = 0;
  while (current.stage === "finish") {
    const from = onPage(current);
    const context: FinishContext = {
      now: NOW,
      sequences: from.trailer?.sequences ?? {},
      sizes: new Map(),
      ...(finishNeedsLive(from) ? { live } : {}),
    };
    current = db.transaction(() => finishPage(db, from, context, 2));
    pages += 1;
  }
  return { build: current, pages };
};

/** The first cursor `when` holds of, as an older deploy saved it. */
const deploy = (when: (cursor: FinishCursor) => boolean) => {
  const seen = { deployed: false };
  const onPage = (current: RestoreBuild): RestoreBuild => {
    if (seen.deployed || !current.finish || !when(current.finish)) {
      return current;
    }
    seen.deployed = true;
    return { ...current, finish: { ...current.finish, steps: "older" } };
  };
  return { onPage, seen };
};

/** Every table's rows but the full-text index's, in a set order. */
const tablesOf = (db: NodeDb): Record<string, string[]> =>
  Object.fromEntries(
    db
      .exec<{ name: string }>(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'fts%' AND name NOT LIKE 'sqlite%'"
      )
      .map(({ name }) => [
        name,
        db
          .exec(`SELECT * FROM "${name}"`)
          .map((row) => JSON.stringify(row))
          .toSorted(),
      ])
  );

describe("a dump written while the Account changed", () => {
  it("is repaired: every write between two slices leaves a store that holds its invariants and takes new mail", async () => {
    const fixture = changingSource();
    const bucket = new FakeBucket({ minPart: 0 });
    expect(await dumpWhileChanging(fixture, bucket)).toEqual(
      CHANGES.map((change) => change.name).toSorted()
    );
    const target = open();
    migrate(target);
    migrateAccount(target);
    const replayed = await replay(target, bucket);
    // The dump holds the faults: a child naming a parent it lacks (detached at the group's
    // commit), a uid at the Inbox's uidNext, and a Tombstone on a live membership's uid.
    expect(
      target.exec(
        "SELECT parentId FROM mailboxes WHERE id = ?",
        Number(fixture.child)
      )
    ).toEqual([{ parentId: null }]);
    const faults = target.exec<{
      collide: number;
      pruned: number;
      uids: number;
    }>(
      `SELECT
         (SELECT count(*) FROM tombstones t JOIN memberships m
            ON m.mailboxId = t.mailboxId AND m.uid = t.uid) AS collide,
         (SELECT count(*) FROM changes WHERE changeId <
            (SELECT value FROM meta WHERE key = 'oldest_change')) AS pruned,
         (SELECT count(*) FROM mailboxes mb WHERE (SELECT max(uid) FROM memberships m
            WHERE m.mailboxId = mb.id) >= mb.uidNext) AS uids`
    );
    expect(
      faults.map((row) => [row.collide > 0, row.pruned > 0, row.uids > 0])
    ).toEqual([[true, true, true]]);
    const restoreBuild = build(replayed);
    const { broken } = target.transaction(() =>
      finishBuild(target, restoreBuild, liveFacts(fixture.source, NOW), NOW)
    );
    expect(broken).toEqual([]);
    expect(verifyInvariants(target)).toEqual([]);
    // The Email destroyed mid-dump comes back in Archive, and searchable by its subject.
    expect(
      target.exec(
        "SELECT mb.role FROM memberships m JOIN mailboxes mb ON mb.id = m.mailboxId WHERE m.emailId = ?",
        Number(fixture.doomed)
      )
    ).toEqual([{ role: "archive" }]);
    expect(
      target.exec("SELECT rowid FROM fts WHERE fts MATCH 'Doomed'")
    ).toEqual([{ rowid: Number(fixture.doomed) }]);
    // New mail lands in the Inbox and in the detached Mailbox.
    const restored = new AccountStore(target, { now: () => NOW + 1000 });
    const delivered = restored.deliver(
      message("After the restore", "h-after"),
      {
        keywords: [],
        mailboxIds: [restored.mailboxIdByRole("inbox"), fixture.child],
      }
    );
    expect(delivered.isOk()).toBe(true);
    expect(verifyInvariants(target)).toEqual([]);
  });

  it("is finished page by page, two keys a window, into the store the whole finish makes", async () => {
    const fixture = changingSource();
    withOwnSeenAndCards(fixture);
    const bucket = new FakeBucket({ minPart: 0 });
    await dumpWhileChanging(fixture, bucket);
    const live = liveFacts(fixture.source, NOW);
    const [whole, paged] = [open(), open()];
    for (const target of [whole, paged]) {
      migrate(target);
      migrateAccount(target);
    }
    const [wholeBuild, pagedBuild] = await Promise.all(
      [whole, paged].map(async (target) => build(await replay(target, bucket)))
    );
    const { applied } = whole.transaction(() =>
      finishBuild(whole, wholeBuild as RestoreBuild, live, NOW)
    );
    const finished = finishPaged(paged, pagedBuild as RestoreBuild, live);
    expect(finished.build.stage).toBe("scan");
    expect(finished.build.report?.sendsDropped).toBe(applied.sendsDropped);
    expect(finished.pages).toBeGreaterThan(40);
    expect(tablesOf(paged)).toEqual(tablesOf(whole));
    expect(verifyInvariants(paged)).toEqual([]);
  });

  it("fails page by page with the whole finish's violations", async () => {
    const fixture = changingSource();
    const bucket = new FakeBucket({ minPart: 0 });
    await dumpWhileChanging(fixture, bucket);
    const target = open();
    migrate(target);
    migrateAccount(target);
    const replayed = build(await replay(target, bucket));
    // A cycle the repair leaves alone, as a swap of parents across a part boundary would.
    const [a, b] = target
      .exec<{ id: number }>(
        "SELECT id FROM mailboxes WHERE role IS NULL ORDER BY id LIMIT 2"
      )
      .map((row) => row.id);
    target.run("PRAGMA foreign_keys = OFF");
    target.run(
      "UPDATE mailboxes SET parentId = ? WHERE id = ?",
      b ?? 0,
      a ?? 0
    );
    target.run(
      "UPDATE mailboxes SET parentId = ? WHERE id = ?",
      a ?? 0,
      b ?? 0
    );
    const live = liveFacts(fixture.source, NOW);
    expect(() => finishPaged(target, replayed, live)).toThrow(
      /invariants: \d+, first tree: Mailbox \d+ is in a cycle/u
    );
  });

  it("fails on a violation one window of Emails finds, among the windows of two", async () => {
    const fixture = changingSource();
    const bucket = new FakeBucket({ minPart: 0 });
    await dumpWhileChanging(fixture, bucket);
    const target = open();
    migrate(target);
    migrateAccount(target);
    const replayed = build(await replay(target, bucket));
    // Half of a source's object ids, which no repair touches, on an Email in a middle window.
    const [middle] = target.exec<{ id: number }>(
      "SELECT id FROM emails ORDER BY id LIMIT 1 OFFSET 30"
    );
    target.run(
      "UPDATE emails SET objectEmailId = 'Eother', objectThreadId = NULL WHERE id = ?",
      middle?.id ?? 0
    );
    const live = liveFacts(fixture.source, NOW);
    expect(() => finishPaged(target, replayed, live)).toThrow(
      `invariants: 1, first 9: Email ${middle?.id} keeps one of its source's object ids, or a malformed one`
    );
  });

  it("goes on after a deploy that changed its steps: from the start, or after the live facts once applied", async () => {
    const fixture = changingSource();
    withOwnSeenAndCards(fixture);
    const bucket = new FakeBucket({ minPart: 0 });
    await dumpWhileChanging(fixture, bucket);
    const live = liveFacts(fixture.source, NOW);
    const stores = [open(), open(), open()];
    for (const target of stores) {
      migrate(target);
      migrateAccount(target);
    }
    const [whole, beforeLive, afterLive] = stores as [NodeDb, NodeDb, NodeDb];
    const [wholeBuild, beforeBuild, afterBuild] = (await Promise.all(
      stores.map(async (target) => build(await replay(target, bucket)))
    )) as [RestoreBuild, RestoreBuild, RestoreBuild];
    whole.transaction(() => finishBuild(whole, wholeBuild, live, NOW));
    // Mid-way through a window of the repair, and through the stale full-text list after the
    // live facts: the first runs the repair again, the second never applies the facts twice.
    const midRepair = deploy(
      (cursor) => cursor.step === 3 && "after" in cursor
    );
    finishPaged(beforeLive, beforeBuild, live, midRepair.onPage);
    const midList = deploy(
      (cursor) => cursor.lived === true && "after" in cursor
    );
    finishPaged(afterLive, afterBuild, live, midList.onPage);
    expect([midRepair.seen.deployed, midList.seen.deployed]).toEqual([
      true,
      true,
    ]);
    expect(tablesOf(beforeLive)).toEqual(tablesOf(whole));
    expect(tablesOf(afterLive)).toEqual(tablesOf(whole));
  });

  it("is bounded by its oldest_change when its only write was a history prune", async () => {
    const fixture = changingSource();
    const bucket = new FakeBucket({ minPart: 0 });
    // The store's own prune, which writes no Change: the dump's Change counters agree.
    const prune: Change = {
      due: between("changes", "meta"),
      name: "pruneOnly",
      run: ({ store }) => {
        store.pruneHistory(NOW + 400 * 86_400_000);
      },
    };
    expect(await dumpWhileChanging(fixture, bucket, [prune])).toEqual([
      "pruneOnly",
    ]);
    const target = open();
    migrate(target);
    migrateAccount(target);
    const restoreBuild = build(await replay(target, bucket));
    expect(restoreBuild.trailer?.changeCounter).toBe(
      restoreBuild.header?.changeCounter
    );
    const [below] = target.exec<{ n: number }>(
      `SELECT count(*) AS n FROM changes WHERE changeId <
         (SELECT value FROM meta WHERE key = 'oldest_change')`
    );
    expect(below?.n).toBeGreaterThan(0);
    const { broken } = target.transaction(() =>
      finishBuild(target, restoreBuild, liveFacts(fixture.source, NOW), NOW)
    );
    expect(broken).toEqual([]);
    expect(verifyInvariants(target)).toEqual([]);
  });

  it("lists for the purge job the full-text rows a purge between its reads left without an Email", async () => {
    const fixture = changingSource();
    // Destroyed before the dump: their rows wait in stale_fts.
    const gone = fixture.store.listEmailIds().slice(0, 3).map(Number);
    for (const id of gone) {
      fixture.store.destroyEmail(String(id)).unwrap();
    }
    const bucket = new FakeBucket({ minPart: 0 });
    // fts_docs is read with their rows; the purge, which writes no Change, deletes them from
    // fts_docs and stale_fts before stale_fts is read.
    const purge: Change = {
      due: between("fts_docs", "stale_fts"),
      name: "purgedBetween",
      run: ({ store }) => {
        expect(store.purgeStaleFts()).toBe(false);
      },
    };
    expect(await dumpWhileChanging(fixture, bucket, [purge])).toEqual([
      "purgedBetween",
    ]);
    const target = open();
    migrate(target);
    migrateAccount(target);
    const restoreBuild = build(await replay(target, bucket));
    expect(restoreBuild.trailer?.changeCounter).toBe(
      restoreBuild.header?.changeCounter
    );
    expect(target.exec("SELECT rowid FROM stale_fts")).toEqual([]);
    const { broken } = target.transaction(() =>
      finishBuild(target, restoreBuild, liveFacts(fixture.source, NOW), NOW)
    );
    expect(broken).toEqual([]);
    const stale = () =>
      target
        .exec<{ rowid: number }>("SELECT rowid FROM stale_fts ORDER BY rowid")
        .map((row) => row.rowid);
    expect(stale()).toEqual(gone);
    expect(
      target.exec("SELECT kind FROM jobs WHERE kind = 'fts purge'")
    ).toHaveLength(1);
    const restored = new AccountStore(target, { now: () => NOW });
    expect(restored.purgeStaleFts()).toBe(false);
    expect(stale()).toEqual([]);
    expect(
      target.exec(
        "SELECT rowid FROM fts_docs WHERE rowid NOT IN (SELECT id FROM emails)"
      )
    ).toEqual([]);
    expect(verifyInvariants(target)).toEqual([]);
  });

  it("sizes a missing blob root row from the message's object, and a script by its bytes", () => {
    const db = open();
    migrate(db);
    migrateAccount(db);
    new AccountStore(db, { now: () => NOW }).initialize("account-1");
    db.run(
      `INSERT INTO submissions (id, emailId, identityId, threadId, envelopeJson, recipientsJson, sendAt,
         createdAt, undoStatus, deliveryStatusJson, providerIdsJson, mimeHash, createdChange, updatedChange)
       VALUES (1, 1, 1, 1, '{}', '[]', ?, ?, 'final', '{}', '{}', 'm1', 1, 1)`,
      NOW,
      NOW
    );
    db.run(
      `INSERT INTO sieve_scripts (name, blobHash, scriptText, astJson, createdChange, updatedChange)
       VALUES ('s', 'v1', 'é€', '[]', 1, 1)`
    );
    db.transaction(() => repairDump(db, NOW, new Map([["m1", 4321]])));
    expect(
      db.exec("SELECT hash, size, refcount FROM submission_blobs")
    ).toEqual([{ hash: "m1", refcount: 1, size: 4321 }]);
    expect(db.exec("SELECT hash, size, refcount FROM sieve_blobs")).toEqual([
      { hash: "v1", refcount: 1, size: 5 },
    ]);
  });

  it("counts shadow blob charges in the used bytes, recounts their references and leaves its Message-ID's row with the owner's Email", () => {
    const db = open();
    migrate(db);
    migrateAccount(db);
    const store = new AccountStore(db, { now: () => NOW });
    store.initialize("account-1");
    const inbox = store.mailboxIdByRole("inbox");
    const hidden = store.createMailbox("Hidden").unwrap();
    const owner = store
      .deliver(message("Plan", "x"), { keywords: [], mailboxIds: [hidden] })
      .unwrap();
    const copy = store
      .deliver(message("Plan", "x"), {
        keywords: [],
        mailboxIds: [inbox],
        sharee: { readable: [Number(inbox)], userId: "user-s" },
      })
      .unwrap();
    const ref = () =>
      db.exec<{ threadId: number }>("SELECT threadId FROM thread_refs")[0]
        ?.threadId;
    const used = () =>
      db.exec<{ value: number }>(
        "SELECT value FROM meta WHERE key = 'used_bytes'"
      )[0]?.value;
    const exact = used();
    db.run("UPDATE meta SET value = 0 WHERE key = 'used_bytes'");
    db.run("UPDATE share_blobs SET refcount = 5");
    db.run("UPDATE thread_refs SET threadId = ?", Number(copy.threadId));
    db.transaction(() => repairDump(db, NOW));
    expect(used()).toBe(exact);
    expect(ref()).toBe(Number(owner.threadId));
    expect(db.exec("SELECT refcount, charge FROM share_blobs")).toEqual([
      { charge: message("Plan", "x").size, refcount: 1 },
    ]);
    expect(verifyInvariants(db)).toEqual([]);
  });

  it("gives a held sharee Email's shadow without its blob row the blob back, sized from the shadow", () => {
    const db = open();
    migrate(db);
    migrateAccount(db);
    const store = new AccountStore(db, { now: () => NOW });
    store.initialize("account-1");
    const inbox = store.mailboxIdByRole("inbox");
    const copy = store
      .deliver(message("Held", "held"), {
        keywords: [],
        mailboxIds: [inbox],
        sharee: { readable: [Number(inbox)], userId: "user-s" },
      })
      .unwrap().emailId;
    store.writeSettings({ ...store.settings(), hold: true });
    store.destroyEmail(copy).unwrap();
    const used = () =>
      db.exec<{ value: number }>(
        "SELECT value FROM meta WHERE key = 'used_bytes'"
      )[0]?.value;
    const exact = used();
    // The blobs slice was read before the Email was made, and the shadow and hold after its destroy.
    db.run("DELETE FROM blobs");
    db.transaction(() => repairDump(db, NOW));
    expect(db.exec("SELECT hash, size, refcount FROM blobs")).toEqual([
      { hash: "held", refcount: 1, size: message("Held", "held").size },
    ]);
    expect(used()).toBe(exact);
    expect(verifyInvariants(db)).toEqual([]);
  });

  it("gives a held Email's message without a blob row or shadow a row sized from R2, and none without an object", () => {
    const fixture = () => {
      const db = open();
      migrate(db);
      migrateAccount(db);
      const store = new AccountStore(db, { now: () => NOW });
      store.initialize("account-1");
      const id = store
        .deliver(message("Held", "held"), {
          keywords: [],
          mailboxIds: [store.mailboxIdByRole("inbox")],
        })
        .unwrap().emailId;
      store.writeSettings({ ...store.settings(), hold: true });
      store.destroyEmail(id).unwrap();
      const [used] = db.exec<{ value: number }>(
        "SELECT value FROM meta WHERE key = 'used_bytes'"
      );
      // Made after the blobs slice was read, destroyed into its hold before held_emails was.
      db.run("DELETE FROM blobs");
      expect(missingHeldBlobs(db)).toEqual(["held"]);
      return { db, used: used?.value };
    };
    const { size } = message("Held", "held");
    const headed = fixture();
    headed.db.transaction(() =>
      repairDump(headed.db, NOW, new Map([["held", size]]))
    );
    expect(headed.db.exec("SELECT hash, size, refcount FROM blobs")).toEqual([
      { hash: "held", refcount: 1, size },
    ]);
    expect(
      headed.db.exec("SELECT value FROM meta WHERE key = 'used_bytes'")
    ).toEqual([{ value: headed.used }]);
    expect(verifyInvariants(headed.db)).toEqual([]);
    // No object in R2: no size, so no row; the hold's release later finds nothing to release.
    const unheaded = fixture();
    unheaded.db.transaction(() => repairDump(unheaded.db, NOW));
    expect(unheaded.db.exec("SELECT hash FROM blobs")).toEqual([]);
    expect(verifyInvariants(unheaded.db)).toEqual([]);
  });

  it("brings back whole a sharee's Email destroyed under a hold after its row was read", async () => {
    const fixture = changingSource();
    const { store } = fixture;
    const inbox = store.mailboxIdByRole("inbox");
    const hidden = store.createMailbox("Hidden").unwrap();
    store
      .deliver(message("Held", "held"), { keywords: [], mailboxIds: [hidden] })
      .unwrap();
    const copy = store
      .deliver(message("Held", "held"), {
        keywords: [],
        mailboxIds: [inbox],
        sharee: { readable: [Number(inbox)], userId: "user-s" },
      })
      .unwrap().emailId;
    store.writeSettings({ ...store.settings(), hold: true });
    // Its Email row is read, then it is destroyed, leaving a held reference read later.
    const destroyed: Change = {
      due: between("emails", "held_emails"),
      name: "destroyedHeld",
      run: () => {
        store.destroyEmail(copy).unwrap();
      },
    };
    const bucket = new FakeBucket({ minPart: 0 });
    expect(await dumpWhileChanging(fixture, bucket, [destroyed])).toEqual([
      "destroyedHeld",
    ]);
    const target = open();
    migrate(target);
    migrateAccount(target);
    const restoreBuild = build(await replay(target, bucket));
    const left = (table: string) =>
      target.exec(
        `SELECT emailId FROM ${table} WHERE emailId = ?`,
        Number(copy)
      );
    expect(left("held_emails")).toEqual([{ emailId: Number(copy) }]);
    const { broken } = target.transaction(() =>
      finishBuild(target, restoreBuild, liveFacts(fixture.source, NOW), NOW)
    );
    expect(broken).toEqual([]);
    expect(verifyInvariants(target)).toEqual([]);
    // The Email holds its blob and its shadow's reference itself, so its hold's reference goes, and
    // it can be destroyed again.
    expect(left("held_emails")).toEqual([]);
    expect(target.exec("SELECT refcount FROM share_blobs")).toEqual([
      { refcount: 1 },
    ]);
    const restored = new AccountStore(target, { now: () => NOW + 1000 });
    restored.destroyEmail(copy).unwrap();
    expect(verifyInvariants(target)).toEqual([]);
  });
});

describe("the live object's facts", () => {
  it("raise the Epoch and id marks, take the hubs, and drop sends the live object already ran", () => {
    const live = open();
    migrate(live);
    migrateAccount(live);
    const restored = open();
    migrate(restored);
    migrateAccount(restored);
    for (const db of [live, restored]) {
      db.run(
        "INSERT INTO jobs (id, kind, dueAt, payloadJson) VALUES (5, 'send', 1, '{\"submissionId\":\"1\"}'), (6, 'send', 1, '{}'), (7, 'backup', 1, '{\"state\":{}}')"
      );
      // Held, so its budgets and reservation wait for its release.
      db.run(
        `INSERT INTO submissions (id, emailId, identityId, threadId, envelopeJson, recipientsJson, sendAt,
           createdAt, undoStatus, held, reserved, deliveryStatusJson, providerIdsJson, mimeHash,
           createdChange, updatedChange)
         VALUES (1, 1, 1, 1, '{}', '[]', ?, ?, 'pending', 1, 0, '{}', '{}', 'h', 1, 1)`,
        NOW,
        NOW
      );
      db.run(
        "INSERT INTO do_blob_holds (jobId, hash, size) VALUES (5, 'h', 1)"
      );
      db.run(
        "INSERT INTO submission_blobs (hash, size, refcount) VALUES ('h', 1, 1)"
      );
    }
    // Since the restored data was taken, the live object sent Submission 1 and made more ids; job 6
    // is still queued, with one of its two recipients accepted since (its payload records it).
    live.run("DELETE FROM jobs WHERE id = 5");
    live.run(
      'UPDATE jobs SET payloadJson = \'{"recorded":["a@example.net"]}\', attempts = 2, dueAt = 99 WHERE id = 6'
    );
    live.run(
      "INSERT INTO jobs (id, kind, dueAt, payloadJson) VALUES (8, 'send', 1, '{}')"
    );
    // A Share revoked live; an Import the live object canceled.
    for (const db of [live, restored]) {
      db.run(
        `INSERT INTO shares (id, token, blobHash, name, type, size, expiresAt, maxDownloads, downloadCount, createdAt, createdChange, updatedChange)
         VALUES ('s1', 'tok1', 'b1', 'n', 't', 1, 9999999999999, NULL, 0, 1, 1, 1), ('s2', 'tok2', 'b2', 'n', 't', 1, 9999999999999, NULL, 0, 1, 1, 1)`
      );
      db.run(
        `INSERT INTO imports (id, host, port, username, encryptedPassword, credentialExpiresAt, status, progressJson, createdAt, updatedAt, createdChange, updatedChange)
         VALUES ('i1', 'imap.example.net', 993, 'u', 'v1.sealed', 9999999999999, 'running', '{}', 1, 1, 1, 1)`
      );
    }
    // The quota counts both Shares and the Submission's message; the live one has one Share less.
    for (const db of [live, restored]) {
      db.run("UPDATE meta SET value = 3 WHERE key = 'used_bytes'");
    }
    live.run("UPDATE meta SET value = 2 WHERE key = 'used_bytes'");
    live.run("DELETE FROM shares WHERE id = 's2'");
    live.run(
      "UPDATE imports SET status = 'canceled', encryptedPassword = NULL WHERE id = 'i1'"
    );
    live.run("DELETE FROM do_blob_holds");
    live.run(
      "UPDATE submissions SET undoStatus = 'final', started = 1, finalized = 1, reserved = 1, reservationDay = '2026-10-21' WHERE id = 1"
    );
    live.run("UPDATE meta SET value = 9 WHERE key = 'epoch'");
    live.run("UPDATE meta SET value = 500 WHERE key = 'next_email_id'");
    live.run(
      "INSERT INTO sqlite_sequence (name, seq) VALUES ('mailboxes', 40)"
    );
    live.run(
      "INSERT INTO do_subscribers (hubId, registeredAt, failures, owner) VALUES ('u1', 1, 0, 1)"
    );
    restored.run(
      "INSERT INTO do_subscribers (hubId, registeredAt, failures, owner) VALUES ('stale', 1, 0, 0)"
    );

    const facts = liveFacts(live, NOW);
    expect(facts.sendJobs.map((job) => job.id)).toEqual([6, 8]);
    const applied = restored.transaction(() =>
      applyLive(restored, facts, { sieve_scripts: 3 })
    );
    // Job 8 is the live object's alone: the restored store cannot send it, and says so.
    expect(applied.sendsDropped).toBe(1);

    expect(
      restored.exec("SELECT value FROM meta WHERE key = 'next_email_id'")
    ).toEqual([{ value: 500 }]);
    expect(restored.exec("SELECT value FROM meta WHERE key = 'epoch'")).toEqual(
      [{ value: 10 }]
    );
    expect(
      restored.exec(
        "SELECT id, kind, payloadJson, attempts FROM jobs WHERE kind IN ('send', 'backup') ORDER BY id"
      )
    ).toEqual([
      // The kept send has the live progress: the recipient accepted since is not sent again.
      {
        attempts: 2,
        id: 6,
        kind: "send",
        payloadJson: '{"recorded":["a@example.net"]}',
      },
      { attempts: 0, id: 7, kind: "backup", payloadJson: "{}" },
    ]);
    expect(restored.exec("SELECT id FROM shares")).toEqual([{ id: "s1" }]);
    expect(
      restored.exec("SELECT payloadJson FROM jobs WHERE kind = 'share delete'")
    ).toEqual([{ payloadJson: '{"tokens":["tok2"]}' }]);
    expect(
      restored.exec("SELECT status, encryptedPassword FROM imports")
    ).toEqual([{ encryptedPassword: null, status: "canceled" }]);
    // The restored store holds its invariants: the revoked Share's bytes left the quota.
    expect(verifyInvariants(restored)).toEqual([]);
    expect(restored.exec("SELECT * FROM do_blob_holds")).toEqual([]);
    // The day's dump is not overwritten by the restored store's before tomorrow.
    const [due] = restored.exec<{ dueAt: number }>(
      "SELECT dueAt FROM jobs WHERE kind = 'backup'"
    );
    expect(due?.dueAt).toBeGreaterThan(Date.now() + 86_000_000);
    // Released live, so it carries the live reservation and day, which a cancel would release.
    expect(
      restored.exec(
        "SELECT undoStatus, finalized, reserved, reservationDay FROM submissions"
      )
    ).toEqual([
      {
        finalized: 1,
        reservationDay: "2026-10-21",
        reserved: 1,
        undoStatus: "final",
      },
    ]);
    expect(restored.exec("SELECT hubId, owner FROM do_subscribers")).toEqual([
      { hubId: "u1", owner: 1 },
    ]);
    expect(
      Object.fromEntries(
        restored
          .exec<{ name: string; seq: number }>(
            "SELECT name, seq FROM sqlite_sequence"
          )
          .map((row) => [row.name, row.seq])
      )
    ).toMatchObject({ mailboxes: 40, sieve_scripts: 3 });
  });

  it("raise every Mailbox's UIDVALIDITY past any earlier one, also on a second Restore with no write between (ADR 0035)", () => {
    const db = open();
    migrate(db);
    migrateAccount(db);
    const store = new AccountStore(db, { now: () => NOW });
    store.initialize("account-1");
    const inbox = store.mailboxIdByRole("inbox");
    store
      .deliver(message("Kept", "h1"), { keywords: [], mailboxIds: [inbox] })
      .unwrap();
    expect(
      store.mailboxUids(inbox, { kind: "owner" })?.highestModseq
    ).toBeGreaterThan(0);
    const validity = () =>
      db.exec<{ v: number }>("SELECT max(uidValidity) AS v FROM mailboxes")[0]
        ?.v ?? 0;
    const before = validity();
    db.transaction(() => applyLive(db, liveFacts(db, NOW)));
    const first = validity();
    expect(first).toBeGreaterThan(before);
    db.transaction(() => applyLive(db, liveFacts(db, NOW)));
    expect(validity()).toBeGreaterThan(first);
    expect(
      db.exec(
        "SELECT count(*) AS n FROM mailboxes WHERE uidValidity <> ? OR highestModseq IS NOT NULL",
        validity()
      )
    ).toEqual([{ n: 0 }]);
    expect(verifyInvariants(db)).toEqual([]);
  });
});

const CONTACT_TABLES = [
  "address_books",
  "card_books",
  "card_emails",
  "card_media",
  "card_removals",
  "cards",
];

describe("the contacts tables (ADR 0025)", () => {
  it("are in the move plan and the backup, and come back from a dump", async () => {
    const source = open();
    migrate(source);
    migrateAccount(source);
    const store = new AccountStore(source, { now: () => NOW });
    store.initialize("account-1");
    const work = store.createAddressBook({ name: "Work" }).unwrap();
    const main = String(store.listAddressBooks()[0]?.id);
    store.setDefaultAddressBook(work).unwrap();
    const card = store
      .createCard({
        addressBookIds: [main, work],
        card: {
          emails: { e: { address: "a@example.com" } },
          media: { p: photo(1) },
          uid: "u1",
        },
      })
      .unwrap();
    const kept = store.getCards([card.id]).get(card.id)?.card ?? {};
    store.replaceCard(card.id, { addressBookIds: [work], card: kept }).unwrap();
    expect(movePlans(source).map((plan) => plan.name)).toEqual(
      expect.arrayContaining(CONTACT_TABLES)
    );

    const bucket = await dump(source);
    const target = open();
    migrate(target);
    migrateAccount(target);
    // An empty store, as a Restore's target is, gets no book from the migrations.
    expect(target.exec("SELECT 1 FROM address_books")).toEqual([]);
    const replayed = await replay(target, bucket);
    // Every contacts table has rows, and each comes back whole.
    for (const table of CONTACT_TABLES) {
      expect(replayed.rows[table]).toBeGreaterThan(0);
      const rows = (db: NodeDb) =>
        db.exec(`SELECT * FROM ${table} ORDER BY 1, 2`);
      expect(rows(target)).toEqual(rows(source));
    }
    const { broken } = target.transaction(() =>
      finishBuild(target, build(replayed), liveFacts(source, NOW), NOW)
    );
    expect(broken).toEqual([]);
  });

  it("are repaired to exactly one default book", () => {
    const db = open();
    migrate(db);
    migrateAccount(db);
    const store = new AccountStore(db, { now: () => NOW });
    store.initialize("account-1");
    const second = store.createAddressBook({ name: "Second" }).unwrap();
    db.run("UPDATE address_books SET isDefault = 0");
    db.transaction(() => repairDump(db, NOW));
    const [first] = store.listAddressBooks();
    expect(store.listAddressBooks().filter((b) => b.isDefault)).toEqual([
      { ...first, isDefault: true },
    ]);
    db.run("DELETE FROM address_books");
    db.transaction(() => repairDump(db, NOW));
    expect(store.listAddressBooks()).toMatchObject([
      { isDefault: true, name: "Contacts" },
    ]);
    expect(Number(store.listAddressBooks()[0]?.id)).toBeGreaterThan(
      Number(second)
    );
    expect(verifyInvariants(db)).toEqual([]);
  });

  it("are repaired to whole cards: books, addresses and totals", () => {
    const db = open();
    migrate(db);
    migrateAccount(db);
    const store = new AccountStore(db, { now: () => NOW });
    store.initialize("account-1");
    const main = String(store.listAddressBooks()[0]?.id);
    const { id } = store
      .createCard({
        addressBookIds: [main],
        card: { emails: { e: { address: "A@example.com" } } },
      })
      .unwrap();
    // As a dump read across writes may hold them: the card's book row missing, one naming a card
    // gone, an address of the card's older JSON, and stale totals.
    db.run("DELETE FROM card_books");
    db.run(
      "INSERT INTO card_books (bookId, cardId) VALUES (?, 999)",
      Number(main)
    );
    db.run(
      "INSERT INTO card_emails (address, cardId) VALUES ('old@example.com', ?)",
      Number(id)
    );
    db.run(
      "UPDATE meta SET value = 7 WHERE key IN ('card_count', 'card_bytes')"
    );
    db.transaction(() => repairDump(db, NOW));
    expect(store.getCards([id]).get(id)?.addressBookIds).toEqual([main]);
    expect(db.exec("SELECT address FROM card_emails")).toEqual([
      { address: "a@example.com" },
    ]);
    expect(verifyInvariants(db)).toEqual([]);
  });

  it("are repaired to whole cards: photos read across writes", () => {
    const db = open();
    migrate(db);
    migrateAccount(db);
    const store = new AccountStore(db, { now: () => NOW });
    store.initialize("account-1");
    const main = String(store.listAddressBooks()[0]?.id);
    const create = (card: Record<string, unknown>) =>
      Number(store.createCard({ addressBookIds: [main], card }).unwrap().id);
    const kept = create({ media: { p: photo(1), q: photo(2) }, uid: "a" });
    const bare = create({ uid: "b" });
    // As a dump whose card_media slice was read before the cards' may hold them: a photo of the
    // card's older version, one the card had not yet, a row of a card that has no photos now, and
    // one of a card gone.
    db.run(
      "UPDATE card_media SET uri = ? WHERE cardId = ? AND key = 'p'",
      photo(9).uri,
      kept
    );
    db.run("DELETE FROM card_media WHERE key = 'q'");
    for (const cardId of [bare, 999]) {
      db.run(
        "INSERT INTO card_media (cardId, key, mediaType, uri) VALUES (?, 'p', 'image/jpeg', ?)",
        cardId,
        photo(3).uri
      );
    }
    db.transaction(() => repairDump(db, NOW));
    expect(
      store.getCards([String(kept)]).get(String(kept))?.card.media
    ).toEqual({ p: photo(9) });
    expect(db.exec("SELECT cardId, key FROM card_media")).toEqual([
      { cardId: kept, key: "p" },
    ]);
    expect(verifyInvariants(db)).toEqual([]);
  });

  it("replay a torn dump: a uid made again and a moved default keep the later row", () => {
    const source = open();
    migrate(source);
    migrateAccount(source);
    const store = new AccountStore(source, { now: () => NOW });
    store.initialize("account-1");
    const main = String(store.listAddressBooks()[0]?.id);
    const rowsOf = (table: string, id: string): Cby1Row[] =>
      source
        .exec<Cby1Row["row"]>(`SELECT * FROM ${table} WHERE id = ?`, Number(id))
        .map((row) => ({ row, table }));
    // A slice reads the first card and the default book; between slices the card is destroyed
    // and made again under its uid, and the default moves to a new book, which a later slice reads.
    const first = store
      .createCard({ addressBookIds: [main], card: { uid: "same" } })
      .unwrap().id;
    const early: Cby1Row[] = [
      ...rowsOf("address_books", main),
      ...rowsOf("cards", first),
      {
        row: { bookId: Number(main), cardId: Number(first) },
        table: "card_books",
      },
    ];
    store.destroyCard(first).unwrap();
    const again = store
      .createCard({ addressBookIds: [main], card: { uid: "same" } })
      .unwrap().id;
    const work = store.createAddressBook({ name: "Work" }).unwrap();
    store.setDefaultAddressBook(work).unwrap();
    const late = [...rowsOf("address_books", work), ...rowsOf("cards", again)];
    const bookRows = source
      .exec<Cby1Row["row"]>("SELECT * FROM card_books")
      .map((row) => ({ row, table: "card_books" }));

    const target = open();
    migrate(target);
    migrateAccount(target);
    for (const group of [early, late, bookRows]) {
      target.transaction(() => replayRows(target, group, {}));
    }
    expect(
      target.exec("SELECT id, isDefault FROM address_books ORDER BY id")
    ).toEqual([
      { id: Number(main), isDefault: 0 },
      { id: Number(work), isDefault: 1 },
    ]);
    expect(target.exec("SELECT id FROM cards")).toEqual([
      { id: Number(again) },
    ]);
    target.transaction(() => repairDump(target, NOW));
    expect(target.exec("SELECT cardId FROM card_books")).toEqual([
      { cardId: Number(again) },
    ]);
  });

  it("are emptied with a move target's store", () => {
    const db = open();
    migrate(db);
    migrateAccount(db);
    const store = new AccountStore(db, { now: () => NOW });
    store.initialize("account-1");
    store.createAddressBook({ name: "Work" }).unwrap();
    db.transaction(() => emptyTables(db));
    for (const table of CONTACT_TABLES) {
      expect(db.exec(`SELECT 1 FROM ${table}`)).toEqual([]);
    }
  });
});

const CALENDAR_TABLES = [
  "calendars",
  "calendar_events",
  "calendar_event_removals",
  "participant_defaults",
  "calendar_user_state",
  "calendar_event_user",
  "calendar_states",
  "calendar_event_states",
];

describe("the calendar tables (ADR 0027)", () => {
  it("are in the move plan and the backup, and come back from a dump", async () => {
    const source = open();
    migrate(source);
    migrateAccount(source);
    const store = new AccountStore(source, { now: () => NOW });
    store.initialize("account-1");
    const owner = { owner: true } as const;
    const home = String(store.listCalendars()[0]?.id);
    const work = store.createCalendar({ name: "Work" }).unwrap();
    store.setDefaultCalendar(work).unwrap();
    const event = store
      .createEvent(
        {
          calendarId: home,
          event: {
            recurrenceRule: { frequency: "weekly" },
            start: "2026-10-05T09:00:00",
            timeZone: "Europe/Berlin",
            title: "Standup",
          },
        },
        owner
      )
      .unwrap();
    const kept = store.getEvents([event.id], owner).get(event.id)?.event;
    store
      .replaceEvent(event.id, { calendarId: work, event: kept }, owner)
      .unwrap();
    const identity = store.createIdentity({ email: "me@example.org" }).unwrap();
    store.createIdentity({ email: "alias@example.org" }).unwrap();
    const second = store.listParticipantIdentities(null)[1]?.id ?? identity;
    store.setDefaultParticipantIdentity(null, second).unwrap();
    // A Grant holder's own values of a Calendar and an event (JMAP Calendars 4.3, 5.4).
    store.updateCalendar(work, { isSubscribed: true }, "user-b").unwrap();
    const theirs = { owner: false, userId: "user-b" } as const;
    const seen = store.getEvents([event.id], theirs).get(event.id)?.event;
    store
      .replaceEvent(
        event.id,
        { calendarId: work, event: { ...seen, color: "red" } },
        theirs
      )
      .unwrap();
    expect(movePlans(source).map((plan) => plan.name)).toEqual(
      expect.arrayContaining(CALENDAR_TABLES)
    );

    const bucket = await dump(source);
    const target = open();
    migrate(target);
    migrateAccount(target);
    // An empty store, as a Restore's target is, gets no Calendar from the migrations.
    expect(target.exec("SELECT 1 FROM calendars")).toEqual([]);
    const replayed = await replay(target, bucket);
    for (const table of CALENDAR_TABLES) {
      expect(replayed.rows[table]).toBeGreaterThan(0);
      const rows = (db: NodeDb) =>
        db.exec(`SELECT * FROM ${table} ORDER BY 1, 2`);
      expect(rows(target)).toEqual(rows(source));
    }
    const { broken } = target.transaction(() =>
      finishBuild(target, build(replayed), liveFacts(source, NOW), NOW)
    );
    expect(broken).toEqual([]);
  });

  it("are repaired to one default Calendar, events in Calendars that exist, and totals", () => {
    const db = open();
    migrate(db);
    migrateAccount(db);
    const store = new AccountStore(db, { now: () => NOW });
    store.initialize("account-1");
    const work = store.createCalendar({ name: "Work" }).unwrap();
    store
      .createEvent(
        {
          calendarId: work,
          event: { start: "2026-10-05T09:00:00", title: "x" },
        },
        { owner: true }
      )
      .unwrap();
    store.updateCalendar(work, { isSubscribed: true }, "user-b").unwrap();
    db.run(
      "INSERT INTO calendar_event_user (userId, eventId, json, updatedAt) VALUES ('user-b', 999, '{\"color\":\"red\"}', 0)"
    );
    db.run("UPDATE calendars SET isDefault = 0");
    db.run("DELETE FROM calendars WHERE id = ?", Number(work));
    db.run("UPDATE meta SET value = 7 WHERE key = 'calendar_event_count'");
    db.transaction(() => repairDump(db, NOW));
    const [only] = store.listCalendars();
    expect(store.listCalendars()).toEqual([{ ...only, isDefault: true }]);
    expect(
      db
        .exec<{ calendarId: number }>("SELECT calendarId FROM calendar_events")
        .map((r) => String(r.calendarId))
    ).toEqual([only?.id]);
    // Own values of a Calendar or an event the dump lacks go.
    expect(db.exec("SELECT 1 FROM calendar_user_state")).toEqual([]);
    expect(db.exec("SELECT 1 FROM calendar_event_user")).toEqual([]);
    db.run("DELETE FROM calendars");
    db.transaction(() => repairDump(db, NOW));
    expect(store.listCalendars()).toMatchObject([
      { isDefault: true, name: "Calendar" },
    ]);
    expect(verifyInvariants(db)).toEqual([]);
  });
});
