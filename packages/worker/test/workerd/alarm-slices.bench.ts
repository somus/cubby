/// <reference types="@cloudflare/vitest-plugin/types" />
/* oxlint-disable no-await-in-loop, no-console -- sequential local measurements; time is output, never an assertion */
// The Account's alarm steps at bench size (ADR 0050): a pull-import slice of each message shape,
// from a fake `ImportSource` as imapflow over TCP is not available here, and the nightly backup's
// slices, and the alarms of the periodic jobs. Each case reports its dearest slice or alarm: an
// alarm's work must stay near 330 ms.
// Run: bun run bench:all, or BENCH_EMAILS=250000 bunx vitest run -c vitest.bench.config.ts alarm-slices
import { MAX_STREAMED } from "@cubby/jmap";
import { durableObjectDb } from "@cubby/sql/durable-object";
import { AccountStore } from "@cubby/store";
import { env, runInDurableObject } from "cloudflare:test";
import { expect, test, vi } from "vitest";

import type { Account } from "../../src/account/account-do";
import { backupSlice, startBackup } from "../../src/account/backup";
import type { BackupState } from "../../src/account/backup";
import {
  accountImportHooks,
  directImportAccount,
  localImportAccount,
} from "../../src/account/import/account";
import { turnDeps } from "../../src/account/import/runner";
import { runImportSlice } from "../../src/account/import/slice";
import type { ImportSource } from "../../src/account/import/source";
import { BACKUP_SLICE } from "../../src/account/jobs";
import { exportPage, movePlans } from "../../src/account/move";
import { internalContext } from "../../src/contracts";
import type { AccountRpc, AccountSettings } from "../../src/contracts";
import type { Env } from "../../src/env";
import { benchResult, benchSizes } from "./bench-report";
import { seedMailboxAccount } from "./mailbox-query-fixture";
import { words } from "./random-words";
import { quietAccount } from "./request-overhead-fixture";

const bindings = env as unknown as Env;
bindings.BACKUP_KEY = btoa(String.fromCodePoint(...new Uint8Array(32).fill(5)));
const MARKER = "alarm-slices-bench";
const ctx = internalContext(MARKER, "alarm-slices");
const SETTINGS: AccountSettings = {
  addresses: ["me@example.org"],
  burstPerMinute: 20,
  disabled: false,
  hold: false,
  junkRetentionDays: 30,
  maxSizeUpload: 100_000_000,
  outboundBudgetPerDay: 500,
  quotaHardBytes: 10_000_000_000,
  quotaSoftBytes: 9_000_000_000,
  sendingDomains: ["example.org"],
  sendingSuspended: false,
  shareLimit: 100,
  spamThresholds: { spam: 6, suspicious: 3.5 },
  traceUntil: null,
  trashRetentionDays: 30,
  undoWindowSeconds: 0,
};
const KIB = 1024;
const MIB = 1024 * KIB;

const head = (i: number, type: string): string =>
  `From: sender${i}@example.net\r\nTo: me@example.org\r\nSubject: pulled ${i}\r\nMessage-ID: <pull${i}@example.net>\r\nDate: Mon, 01 Jan 2024 10:00:00 +0000\r\nMIME-Version: 1.0\r\nContent-Type: ${type}\r\n\r\n`;

/** Message shapes, each `(i, bytes)` to its text. */
const SHAPES: Record<string, (i: number, bytes: number) => string> = {
  attachment: (i, bytes) =>
    `${head(i, 'multipart/mixed; boundary="b"')}--b\r\nContent-Type: text/plain\r\n\r\nsee attached ${i}\r\n--b\r\nContent-Type: application/pdf\r\nContent-Transfer-Encoding: base64\r\n\r\n${`${"JVBERi0x".repeat(9)}JVBE\r\n`.repeat(Math.floor(bytes / 78))}--b--\r\n`,
  html: (i, bytes) =>
    `${head(i, "text/html")}<html><body>${words(i, bytes / 2).replaceAll(" ", "</b> <b>")}</body></html>\r\n`,
  tiny: (i) => `${head(i, "text/plain")}${words(i, 1500)}\r\n`,
  words: (i, bytes) => `${head(i, "text/plain")}${words(i, bytes)}\r\n`,
};

/** One folder of `raws` as a server would serve it, every message INTERNALDATE'd alike. */
const folderSource = (raws: readonly Uint8Array[]): ImportSource => {
  const facts = (uid: number) => {
    const raw = raws[uid - 1] as Uint8Array;
    const text = new TextDecoder().decode(raw.subarray(0, 512));
    return {
      flags: ["\\Seen"],
      internalDate: "2024-01-01T10:00:00.000Z",
      messageId: /Message-ID: <(?<id>[^>]+)>/u.exec(text)?.groups?.id ?? null,
      sentAt: "2024-01-01T10:00:00.000Z",
      size: raw.length,
      subject: /Subject: (?<s>[^\r]+)/u.exec(text)?.groups?.s ?? null,
      uid,
    };
  };
  return {
    abort: () => null,
    bodies: async function* bodies(uids) {
      for (const uid of uids) {
        yield { source: raws[uid - 1] as Uint8Array, uid };
      }
    },
    chunk: (uid, start, length) =>
      Promise.resolve(
        (raws[uid - 1] as Uint8Array).subarray(start, start + length)
      ),
    close: () => Promise.resolve(),
    describe: (uids) => Promise.resolve(uids.map(facts)),
    folders: () =>
      Promise.resolve([
        { delimiter: "/", flags: [], path: "INBOX", specialUse: "\\Inbox" },
      ]),
    open: () =>
      Promise.resolve({
        exists: raws.length,
        uidValidity: 1,
      }),
    uids: (low, high, lastUid) =>
      Promise.resolve(
        Array.from({ length: high - low + 1 }, (_, at) => low + at).filter(
          (uid) => uid > lastUid
        )
      ),
  };
};

/** Starts the Import `id`, running, of a fresh plan. */
const createImport = (db: ReturnType<typeof durableObjectDb>, id: string) => {
  const store = new AccountStore(db);
  store
    .createImport({
      credentialExpiresAt: Date.now() + 86_400_000,
      encryptedPassword: "sealed",
      folderMap: null,
      host: "imap.example.net",
      id,
      port: 993,
      username: "me@example.net",
    })
    .unwrap();
  store.updateImport(id, { status: "running" }).unwrap();
};

/** Each pull-import case: a shape, messages and their size, and whether the Account holds them. */
const IMPORTS: [string, number, number][] = [
  ["tiny", 1000, 2 * KIB],
  ["words", 200, 32 * KIB],
  ["words", 40, 256 * KIB],
  ["html", 24, 2 * MIB],
  ["attachment", 8, 5 * MIB],
  ["attachment", 2, 24 * MIB],
];

/**
 * An Account of `total` seeded Emails with its settings pushed and only its periodic jobs, its
 * alarm off.
 */
const seededAccount = async (
  name: string,
  total: number
): Promise<DurableObjectStub<Account>> => {
  const stub = bindings.ACCOUNT.get(
    bindings.ACCOUNT.idFromName(name)
  ) as DurableObjectStub<Account>;
  await seedMailboxAccount(stub, total, name);
  await quietAccount(stub, MARKER);
  await (stub as unknown as AccountRpc).applySettings(ctx, SETTINGS);
  await runInDurableObject(stub, async (_object, state) => {
    // The fixture leaves each Mailbox's uidNext at 1; delivery takes the next UID from it.
    durableObjectDb(state.storage).run(
      "UPDATE mailboxes SET uidNext = 1 + (SELECT coalesce(max(uid), 0) FROM memberships WHERE mailboxId = mailboxes.id)"
    );
    await state.storage.deleteAlarm();
  });
  return stub;
};

test.each(benchSizes([250_000]))(
  "pull-import slices of each shape into an Account of %i Emails",
  async (total) => {
    const name = `alarmbench${total}`;
    const stub = await seededAccount(name, total);
    for (const [index, [shape, count, bytes]] of IMPORTS.entries()) {
      const make = SHAPES[shape] as (i: number, bytes: number) => string;
      const raws = Array.from({ length: count }, (_, at) =>
        new TextEncoder().encode(make(index * 10_000 + at, bytes))
      );
      // The second pass finds every message held: duplicates, never fetched.
      for (const pass of ["new", "held"]) {
        const id = `${shape}${bytes}${pass}`;
        await runInDurableObject(stub, (_object, state) =>
          createImport(durableObjectDb(state.storage), id)
        );
        const slices: number[] = [];
        let imported = 0;
        let outcome = "more";
        while (outcome === "more" && slices.length < 400) {
          const result = await runInDurableObject(
            stub,
            async (object: Account, state) => {
              const db = durableObjectDb(state.storage);
              const store = new AccountStore(db);
              // The consumer's slice, its steps run in the Account directly: the Account's
              // share of the slice's work is the steps', the rest the consumer's (ADR 0051).
              const steps = directImportAccount(
                localImportAccount(
                  store,
                  id,
                  accountImportHooks(db, Date.now())
                )
              );
              const started = performance.now();
              const sliced = await runImportSlice(
                turnDeps(
                  (object as unknown as { env: Env }).env,
                  {
                    accountId: name,
                    generation: 0,
                    importId: id,
                    maxSize: MAX_STREAMED,
                  },
                  steps,
                  () => Promise.resolve(folderSource(raws)),
                  [Date.now(), "alarm-bench"]
                )
              );
              return { ...sliced, ms: performance.now() - started };
            }
          );
          slices.push(result.ms);
          imported += result.imported + result.duplicates;
          ({ outcome } = result);
        }
        expect(outcome).toBe("finished");
        expect(imported).toBe(count);
        const ms = Math.max(...slices);
        console.log(
          "IMPORT_BENCH",
          JSON.stringify({ bytes, count, ms, pass, shape, slices, total })
        );
        benchResult(
          `pull-import dearest slice, ${count} ${pass} ${shape} of ${Math.round(bytes / KIB)} KiB (${slices.length} slices), ${total} Emails`,
          { ms }
        );
      }
    }
  }
);

/** Full-text rows of 256K CJK code units, some 768 KiB of UTF-8 each, as a sender can make them. */
const LARGE_TEXT_ROWS = 200;

const seedLargeText = (stub: DurableObjectStub<Account>, rows: number) =>
  runInDurableObject(stub, (_object, state) => {
    const db = durableObjectDb(state.storage);
    const body = "\u6F22\u5B57\u304B\u306A".repeat(64 * 1024);
    for (let id = 1; id <= rows; id += 1) {
      db.run(
        `INSERT INTO fts_docs (rowid, subject, "from", "to", body) VALUES (?, 'large', 'a@example.net', 'me@example.org', ?)`,
        id,
        `${body}${id}`
      );
    }
  });

/** Every run of a backup of the Account `name`: their times, and the object's size. */
const backupRuns = async (
  stub: DurableObjectStub<Account>,
  name: string
): Promise<{ slices: number[]; bytes: number | undefined }> => {
  let state: BackupState | null = await runInDurableObject(
    stub,
    (_object, storage) =>
      startBackup(
        durableObjectDb(storage.storage),
        bindings.MAIL,
        name,
        bindings.BACKUP_KEY,
        Date.now()
      )
  );
  const slices: number[] = [];
  while (state) {
    const current: BackupState = state;
    const started = performance.now();
    state = await runInDurableObject(stub, (_object, storage) =>
      backupSlice(
        durableObjectDb(storage.storage),
        bindings.MAIL,
        name,
        bindings.BACKUP_KEY,
        current,
        BACKUP_SLICE
      )
    );
    slices.push(performance.now() - started);
  }
  const object = await bindings.MAIL.head(
    `acct/${name}/backup/${new Date().toISOString().slice(0, 10)}.jsonl.gz`
  );
  return { bytes: object?.size, slices };
};

test.each(benchSizes([250_000]))(
  "the nightly backup's slices of an Account of %i Emails",
  async (total) => {
    const name = `backupbench${total}`;
    const { bytes, slices } = await backupRuns(
      await seededAccount(name, total),
      name
    );
    const ms = Math.max(...slices);
    console.log(
      "BACKUP_BENCH",
      JSON.stringify({
        bytes,
        ms,
        slices: slices.map(Math.round),
        total,
      })
    );
    benchResult(
      `backup dearest slice (${slices.length} slices), ${total} Emails`,
      { ms }
    );
  }
);

/** A move source's first page of `fts_docs`, as a target asks it: its time and rows. */
const exportTiming = (stub: DurableObjectStub<Account>) =>
  runInDurableObject(stub, async (_object, state) => {
    const db = durableObjectDb(state.storage);
    const table = movePlans(db).findIndex((plan) => plan.name === "fts_docs");
    const started = performance.now();
    const exported = await exportPage(db, {
      after: null,
      maxBytes: 2 * MIB,
      maxRows: 2000,
      table,
      to: 1,
    });
    return { ms: performance.now() - started, rows: exported.rows.length };
  });

test("a move's export page among 2,000 full-text rows of 768 KiB", async () => {
  const name = "largeexport";
  const stub = await seededAccount(name, 1000);
  await seedLargeText(stub, 2000);
  const page = await exportTiming(stub);
  console.log("LARGE_EXPORT_BENCH", JSON.stringify(page));
  benchResult("a move's export page among 2,000 full-text rows of 768 KiB", {
    ms: page.ms,
  });
});

test.each(benchSizes([250_000]))(
  "an Account of %i Emails and 200 full-text rows of 768 KiB: its backup runs and a move's export page",
  async (total) => {
    const name = `largetext${total}`;
    const stub = await seededAccount(name, total);
    await seedLargeText(stub, LARGE_TEXT_ROWS);
    const { slices } = await backupRuns(stub, name);
    const ms = Math.max(...slices);
    const page = await exportTiming(stub);
    console.log(
      "LARGE_TEXT_BENCH",
      JSON.stringify({ ms, page, slices: slices.map(Math.round), total })
    );
    benchResult(
      `backup dearest slice with ${LARGE_TEXT_ROWS} full-text rows of 768 KiB, ${total} Emails`,
      { ms }
    );
    benchResult(
      `a move's export page of full-text rows of 768 KiB, ${total} Emails`,
      { ms: page.ms }
    );
  }
);

/** Far ahead, so every seeded periodic job is due and no alarm the runs arm fires on its own. */
const FAR = Date.parse("2100-01-01T00:00:00Z");

test.each(benchSizes([250_000]))(
  "the alarms of an Account of %i Emails whose periodic jobs are all due",
  async (total) => {
    const name = `jobsbench${total}`;
    const stub = await seededAccount(name, total);
    const alarms: { kinds: string[]; ms: number }[] = [];
    // Each alarm a second after the last, so the jobs it re-arms a second on run in the next.
    for (let at = FAR; alarms.length < 100; at += 1000) {
      const due = await runInDurableObject(stub, (_object, state) =>
        durableObjectDb(state.storage)
          .exec<{ kind: string }>(
            "SELECT kind FROM jobs WHERE dueAt <= ? ORDER BY dueAt, id",
            at
          )
          .map((row) => row.kind)
      );
      if (due.length === 0) {
        break;
      }
      const clock = vi.spyOn(Date, "now").mockReturnValue(at);
      try {
        const started = performance.now();
        await runInDurableObject(stub, (object: Account) => object.alarm());
        alarms.push({
          kinds: due,
          ms: Math.round(performance.now() - started),
        });
      } finally {
        clock.mockRestore();
      }
    }
    const ms = Math.max(...alarms.map((alarm) => alarm.ms));
    console.log("JOBS_BENCH", JSON.stringify({ alarms, ms, total }));
    benchResult(
      `periodic jobs' dearest alarm (${alarms.length} alarms), ${total} Emails`,
      { ms }
    );
  }
);
