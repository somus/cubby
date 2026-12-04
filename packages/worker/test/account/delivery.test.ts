import path from "node:path";

import { parseDelivery } from "@cubby/mime";
import { QUEUE_RETENTION_SECONDS } from "@cubby/model";
import type { DeliveryRecord } from "@cubby/model";
import { compile, serialize } from "@cubby/sieve";
import { openNodeDb } from "@cubby/sql/node";
import type { NodeDb } from "@cubby/sql/node";
import { AccountStore, migrate, NOTIFY_HOURLY_CAP } from "@cubby/store";
import { afterEach, describe, expect, it, vi } from "vitest";
import { experimental_readRawConfig } from "wrangler";

import {
  DELIVERY_RECEIPT_RETENTION,
  DELIVERY_RETRY_ATTEMPTS,
  deliverMessage,
  peekActiveSieve,
} from "../../src/account/delivery";
import { migrateAccount } from "../../src/account/persistence";
import { prepareSend } from "../../src/account/send";
import type { SendPayload } from "../../src/account/send";
import type { SpamInputs } from "../../src/account/spam-inputs";
import type { AccountSettings, InboundEnvelope } from "../../src/contracts";
import { retryHorizonSeconds } from "../../src/outbound/backoff";

const NOW = Date.parse("2026-10-13T12:00:00Z");
const SETTINGS: AccountSettings = {
  addresses: ["me@example.org"],
  burstPerMinute: 20,
  disabled: false,
  hold: false,
  junkRetentionDays: 30,
  outboundBudgetPerDay: 500,
  quotaHardBytes: 10_000_000,
  quotaSoftBytes: 9_000_000,
  sendingDomains: ["example.org"],
  sendingSuspended: false,
  shareLimit: 100,
  spamThresholds: { spam: 6, suspicious: 3.5 },
  traceUntil: null,
  trashRetentionDays: 30,
  undoWindowSeconds: 0,
};
const ENVELOPE: InboundEnvelope = {
  mailFrom: "sender@example.net",
  rcptTo: "me+tag@example.org",
  retry: false,
};

let opened: NodeDb[] = [];

const setup = (): { db: NodeDb; store: AccountStore } => {
  const db = openNodeDb();
  opened.push(db);
  migrate(db);
  migrateAccount(db);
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

const record = (overrides: Partial<DeliveryRecord> = {}): DeliveryRecord => ({
  attachmentNames: [],
  attachmentParts: [],
  auth: null,
  bcc: [],
  blobHash: "hash-1",
  bodyStructure: {
    charset: "utf-8",
    cid: null,
    disposition: null,
    encoding: "7bit",
    language: null,
    length: 5,
    location: null,
    name: null,
    offset: 0,
    partId: "1",
    size: 5,
    subParts: null,
    type: "text/plain",
  },
  cc: [],
  envelopeFrom: ENVELOPE.mailFrom,
  envelopeTo: ENVELOPE.rcptTo,
  from: [{ email: "sender@example.net", name: "Sender" }],
  ftsText: "hello world",
  hasAttachment: false,
  headerBlock: [
    "Date: Tue, 13 Oct 2026 12:00:00 +0000",
    "From: Sender <sender@example.net>",
    "To: me@example.org",
    "Message-ID: <message@example.net>",
    "Subject: hello",
    "",
  ].join("\r\n"),
  headerTruncated: false,
  htmlBodyParts: [],
  inReplyTo: [],
  links: [],
  messageId: ["message@example.net"],
  preview: "hello",
  receivedAt: new Date(NOW).toISOString(),
  references: [],
  replyTo: [],
  sentAt: new Date(NOW).toISOString(),
  size: 1000,
  subject: "hello",
  textBodyParts: ["1"],
  to: [{ email: "me@example.org", name: null }],
  ...overrides,
});

const activate = (db: NodeDb, source: string): void => {
  const compiled = compile(source);
  if (compiled.isErr()) {
    throw compiled.error;
  }
  db.run(
    `INSERT INTO sieve_scripts
      (name, blobHash, scriptText, astJson, isActive, createdChange, updatedChange)
     VALUES ('active', NULL, ?, ?, 1, 1, 1)`,
    source,
    serialize(compiled.value)
  );
};

/** What `deliver` does on `db`: its result, the statements it runs and the rows they return. */
const work = <T>(db: NodeDb, deliver: () => T) => {
  const exec = vi.spyOn(db, "exec");
  const run = vi.spyOn(db, "run");
  const result = deliver();
  const counted = {
    queries: exec.mock.calls.map(([sql]) => sql),
    result,
    rows: exec.mock.results.reduce(
      (sum, { value }) => sum + (value as unknown[]).length,
      0
    ),
    statements: exec.mock.calls.length + run.mock.calls.length,
  };
  exec.mockRestore();
  run.mockRestore();
  return counted;
};

const EXTRA_MAILBOXES = 10;

/**
 * The outcome of delivering under `source`, and how often delivery read every Mailbox: each such
 * read returns one row more per Mailbox the Account has.
 */
const mailboxLoads = (source: string) => {
  const delivered = (mailboxes: number) => {
    const { db, store } = setup();
    activate(db, source);
    for (let n = 0; n < mailboxes; n += 1) {
      store.createMailbox(`Extra ${n}`).unwrap();
    }
    return work(
      db,
      () => deliverMessage(db, store, record(), ENVELOPE, SETTINGS, NOW).outcome
    );
  };
  const base = delivered(0);
  return {
    loads: (delivered(EXTRA_MAILBOXES).rows - base.rows) / EXTRA_MAILBOXES,
    outcome: base.result,
  };
};

/** A first delivery and its duplicate, beside `idle` inactive scripts and a `keep;` if `active`. */
const deliveries = (idle: number, active: boolean) => {
  const { db, store } = setup();
  if (active) {
    activate(db, "keep;");
  }
  for (let n = 0; n < idle; n += 1) {
    db.run(
      `INSERT INTO sieve_scripts
        (name, blobHash, scriptText, astJson, isActive, createdChange, updatedChange)
       VALUES (?, NULL, 'discard;', '', 0, 1, 1)`,
      `idle ${n}`
    );
  }
  const deliver = () =>
    deliverMessage(db, store, record(), ENVELOPE, SETTINGS, NOW).outcome;
  return [work(db, deliver), work(db, deliver)] as const;
};

const SPAM: Partial<DeliveryRecord> = {
  attachmentNames: ["payload.exe"],
  auth: {
    cfSpamScore: null,
    dkim: "fail",
    dkimDomains: [],
    dmarc: "fail",
    dmarcFrom: null,
    dmarcPolicy: "none",
    remoteIp: null,
    spf: "fail",
  },
};
const HOUR = 3_600_000;
const DAY = 86_400_000;

const blobRows = (db: NodeDb): Record<string, unknown>[] =>
  db.exec("SELECT hash, size, refcount, deleteAfter FROM blobs ORDER BY hash");

/** The queue consumers of the Worker's `wrangler.jsonc`, as Wrangler reads it. */
const consumers = () =>
  experimental_readRawConfig({
    config: path.resolve(import.meta.dirname, "../../wrangler.jsonc"),
  }).rawConfig.queues?.consumers ?? [];

const jobs = (db: NodeDb): Record<string, unknown>[] =>
  db
    .exec<{ payloadJson: string }>("SELECT payloadJson FROM jobs ORDER BY id")
    .map((row) => JSON.parse(row.payloadJson) as Record<string, unknown>);

describe("deliverMessage", () => {
  it("stores clean mail in Inbox and deduplicates before hooks", () => {
    const { db, store } = setup();
    const first = deliverMessage(db, store, record(), ENVELOPE, SETTINGS, NOW);
    expect(first).toMatchObject({ outcome: "stored" });
    expect(store.getEmail("1")).toMatchObject({
      mailboxIds: [store.mailboxIdByRole("inbox")],
      recipients: ["me+tag@example.org"],
    });

    const duplicate = deliverMessage(
      db,
      store,
      record(),
      { ...ENVELOPE, rcptTo: "other@example.org" },
      SETTINGS,
      NOW
    );
    expect(duplicate).toEqual({ emailId: "1", outcome: "duplicate" });
    expect(store.getEmail("1")?.recipients).toEqual([
      "me+tag@example.org",
      "other@example.org",
    ]);
    expect(store.listEmailIds()).toEqual(["1"]);
  });

  it("scores the ZIP listing and DQS answers read before the transaction, with the Operator's weights", () => {
    const { db, store } = setup();
    const deliver = (
      blobHash: string,
      inputs: SpamInputs,
      settings: AccountSettings = SETTINGS
    ) =>
      deliverMessage(
        db,
        store,
        record({ blobHash }),
        ENVELOPE,
        settings,
        NOW,
        undefined,
        { inputs }
      ).spamBand;
    expect(deliver("plain", {})).toBe("clean");
    // A DQS hit (3) and an executable inside an archive (3) together reach the spam band.
    const inputs = {
      archiveEntries: ["docs/invoice.pdf.js"],
      dqs: [{ domain: "example.net", result: "listed" as const }],
    };
    expect(deliver("listed", inputs)).toBe("spam");
    expect(deliver("one", { dqs: inputs.dqs })).toBe("clean");
    // The Operator's weights replace the defaults.
    expect(
      deliver(
        "weighted",
        { dqs: inputs.dqs },
        {
          ...SETTINGS,
          spamWeights: { dqsHit: 4 },
        }
      )
    ).toBe("suspicious");
  });

  it("puts spam in Junk and sets $junk", () => {
    const { db, store } = setup();
    const result = deliverMessage(
      db,
      store,
      record({
        attachmentNames: ["payload.exe"],
        auth: {
          cfSpamScore: null,
          dkim: "fail",
          dkimDomains: [],
          dmarc: "fail",
          dmarcFrom: null,
          dmarcPolicy: "none",
          remoteIp: null,
          spf: "fail",
        },
      }),
      ENVELOPE,
      SETTINGS,
      NOW
    );
    expect(result.outcome).toBe("stored");
    expect(store.getEmail("1")).toMatchObject({
      keywords: ["$junk"],
      mailboxIds: [store.mailboxIdByRole("junk")],
    });
  });

  it("keeps $junk and the first custom Keywords when Sieve adds more than 128", () => {
    const { db, store } = setup();
    const flags = Array.from(
      { length: 150 },
      (_, i) => `f${String(i).padStart(3, "0")}`
    );
    activate(
      db,
      `require "imap4flags"; addflag [${flags
        .toReversed()
        .map((f) => `"${f}"`)
        .join(", ")}];`
    );
    const result = deliverMessage(
      db,
      store,
      record(SPAM),
      ENVELOPE,
      SETTINGS,
      NOW
    );
    expect(result.outcome).toBe("stored");
    expect(store.getEmail("1")?.keywords).toEqual([
      "$junk",
      ...flags.slice(0, 126),
    ]);
  });

  it("creates a fileinto path and stores the action keywords atomically", () => {
    const { db, store } = setup();
    activate(
      db,
      'require ["fileinto", "mailbox", "imap4flags"]; fileinto :create :flags "$seen" "Rules/Important";'
    );
    const result = deliverMessage(db, store, record(), ENVELOPE, SETTINGS, NOW);
    expect(result.outcome).toBe("stored");
    const important = store
      .listMailboxes()
      .find((mailbox) => mailbox.name === "Important");
    expect(important).toBeDefined();
    expect(store.getEmail("1")).toMatchObject({
      keywords: ["$seen"],
      mailboxIds: [important?.id],
    });
  });

  it("returns discard and direct or retry-safe reject without storing and keeps the object for the delete job", () => {
    const discarded = setup();
    activate(discarded.db, "discard;");
    const diagnostics: string[] = [];
    expect(
      deliverMessage(
        discarded.db,
        discarded.store,
        record(),
        ENVELOPE,
        SETTINGS,
        NOW
      )
    ).toEqual({
      blobWasNew: false,
      outcome: "discard",
      sieveAction: "discard",
      spamBand: "clean",
    });
    expect(discarded.store.listEmailIds()).toEqual([]);
    expect(blobRows(discarded.db)).toEqual([
      { deleteAfter: NOW + HOUR, hash: "hash-1", refcount: 0, size: 1000 },
    ]);

    const rejected = setup();
    activate(rejected.db, 'require "reject"; reject "policy";');
    expect(
      deliverMessage(
        rejected.db,
        rejected.store,
        record(),
        ENVELOPE,
        SETTINGS,
        NOW
      )
    ).toMatchObject({ blobWasNew: false, outcome: "reject", reason: "policy" });
    expect(
      deliverMessage(
        rejected.db,
        rejected.store,
        record({ blobHash: "hash-retry" }),
        { ...ENVELOPE, retry: true },
        SETTINGS,
        NOW,
        (code) => diagnostics.push(code)
      )
    ).toMatchObject({ blobWasNew: false, outcome: "discard" });
    expect(diagnostics).toEqual(["retryReject"]);
    expect(blobRows(rejected.db).map((row) => row.hash)).toEqual([
      "hash-1",
      "hash-retry",
    ]);
  });

  it("recompiles a stored script whose compiled form this build cannot read, and caches it", () => {
    for (const astJson of ["{}", "not json", '{"version":999,"commands":[]}']) {
      const { db, store } = setup();
      const diagnostics: string[] = [];
      db.run(
        `INSERT INTO sieve_scripts
          (name, blobHash, scriptText, astJson, isActive, createdChange, updatedChange)
         VALUES ('stale', NULL, 'discard;', ?, 1, 1, 1)`,
        astJson
      );
      expect(
        deliverMessage(db, store, record(), ENVELOPE, SETTINGS, NOW, (code) =>
          diagnostics.push(code)
        )
      ).toMatchObject({ outcome: "discard", sieveAction: "discard" });
      expect(diagnostics).toEqual(["sieveRecompiled"]);
      expect(store.listEmailIds()).toEqual([]);
      expect(store.activeScript()?.astJson).toBe(
        serialize(compile("discard;").unwrap())
      );

      // The next delivery reads the cached form; the cache write recorded no Change.
      expect(
        deliverMessage(
          db,
          store,
          record({ blobHash: "hash-2" }),
          ENVELOPE,
          SETTINGS,
          NOW,
          (code) => diagnostics.push(code)
        )
      ).toMatchObject({ outcome: "discard" });
      expect(diagnostics).toEqual(["sieveRecompiled"]);
      expect(
        db.exec("SELECT 1 FROM changes WHERE type = 'SieveScript'")
      ).toEqual([]);
    }
  });

  it("falls back to spam-aware implicit keep when the stored script no longer compiles", () => {
    const { db, store } = setup();
    const diagnostics: string[] = [];
    db.run(
      `INSERT INTO sieve_scripts
        (name, blobHash, scriptText, astJson, isActive, createdChange, updatedChange)
       VALUES ('bad', NULL, 'require "x-not-built"; discard;', '{}', 1, 1, 1)`
    );
    expect(
      deliverMessage(db, store, record(), ENVELOPE, SETTINGS, NOW, (code) =>
        diagnostics.push(code)
      ).outcome
    ).toBe("stored");
    expect(diagnostics).toEqual(["invalidSieve"]);
    expect(store.getEmail("1")?.mailboxIds).toContain(
      store.mailboxIdByRole("inbox")
    );
  });

  it("keeps the message when a rollback finds a form compiled with an extension it lacks", () => {
    // A later build's form: valid structure, but its discard sits behind an unknown extension.
    const { db, store } = setup();
    const diagnostics: string[] = [];
    db.run(
      `INSERT INTO sieve_scripts
        (name, blobHash, scriptText, astJson, isActive, createdChange, updatedChange)
       VALUES ('later', NULL, 'require "x-later"; discard;', ?, 1, 1, 1)`,
      JSON.stringify({
        commands: [{ column: 20, line: 1, type: "discard" }],
        extensions: ["x-later"],
        version: 1,
      })
    );
    expect(
      deliverMessage(db, store, record(), ENVELOPE, SETTINGS, NOW, (code) =>
        diagnostics.push(code)
      ).outcome
    ).toBe("stored");
    expect(diagnostics).toEqual(["invalidSieve"]);
  });

  it("reports Sieve warnings and resource aborts by code", () => {
    const warned = setup();
    const warningCodes: string[] = [];
    activate(warned.db, 'require "fileinto"; fileinto "Missing";');
    expect(
      deliverMessage(
        warned.db,
        warned.store,
        record(),
        ENVELOPE,
        SETTINGS,
        NOW,
        (code) => warningCodes.push(code)
      ).outcome
    ).toBe("stored");
    expect(warningCodes).toEqual(["sieveWarning"]);

    const aborted = setup();
    const abortCodes: string[] = [];
    activate(
      aborted.db,
      Array.from(
        { length: 5 },
        (_, index) => `redirect "r${index}@example.net";`
      ).join(" ")
    );
    expect(
      deliverMessage(
        aborted.db,
        aborted.store,
        record(),
        ENVELOPE,
        SETTINGS,
        NOW,
        (code) => abortCodes.push(code)
      ).outcome
    ).toBe("stored");
    expect(abortCodes).toEqual(["sieveAborted"]);
  });

  it("loads Mailboxes once however many mailboxexists operands a script tests", () => {
    const operands = Array.from({ length: 50 }, () => '"INBOX"').join(", ");
    expect(
      mailboxLoads(`require "mailbox"; if mailboxexists "Missing" { discard; }`)
    ).toEqual({ loads: 1, outcome: "stored" });
    expect(
      mailboxLoads(
        `require "mailbox"; if mailboxexists [${operands}, "Missing"] { discard; } if mailboxexists [${operands}] { keep; }`
      )
    ).toEqual({ loads: 1, outcome: "stored" });
  });

  it("asks for the duplicate once, reads the active script alone and lists no Mailbox for the Inbox", () => {
    expect(mailboxLoads("keep;")).toEqual({ loads: 0, outcome: "stored" });
    const [first, duplicate] = deliveries(10, true);
    expect([first.result, duplicate.result]).toEqual(["stored", "duplicate"]);
    // Idle scripts add no row returned.
    expect(first.rows).toBe(deliveries(0, true)[0].rows);
    // A duplicate does what it does with no script at all: it reads none.
    const [, unscripted] = deliveries(0, false);
    expect([duplicate.statements, duplicate.rows]).toEqual([
      unscripted.statements,
      unscripted.rows,
    ]);
    for (const { queries } of [first, duplicate]) {
      expect(
        queries.filter((sql) => sql.includes("FROM emails WHERE blobHash = ?"))
      ).toHaveLength(1);
    }
  });

  it("loads Mailboxes once for mailboxid and special-use too", () => {
    expect(
      mailboxLoads(
        `require ["mailboxid", "special-use", "fileinto"]; if allof (mailboxidexists ["1", "2"], specialuse_exists "\\\\Junk", specialuse_exists "Trash" "\\\\Trash") { fileinto :mailboxid "1" "x"; }`
      )
    ).toEqual({ loads: 1, outcome: "stored" });
  });

  it("treats a submission-only hash as an existing R2 blob", () => {
    const discarded = setup();
    activate(discarded.db, "discard;");
    discarded.db.run(
      "INSERT INTO submission_blobs (hash, size, refcount, deleteAfter) VALUES (?, 1000, 1, NULL)",
      "hash-1"
    );
    expect(
      deliverMessage(
        discarded.db,
        discarded.store,
        record(),
        ENVELOPE,
        SETTINGS,
        NOW
      )
    ).toMatchObject({ blobWasNew: false, outcome: "discard" });
    expect(discarded.store.canDeleteBlob("hash-1", NOW + DAY)).toBe(false);

    const stored = setup();
    stored.db.run(
      "INSERT INTO submission_blobs (hash, size, refcount, deleteAfter) VALUES (?, 1000, 1, NULL)",
      "hash-1"
    );
    expect(
      deliverMessage(stored.db, stored.store, record(), ENVELOPE, SETTINGS, NOW)
    ).toMatchObject({ blobWasNew: false, outcome: "stored" });
  });

  it("queues a plain redirect without storing and holds the object for the job", () => {
    const { db, store } = setup();
    activate(db, 'redirect "away@example.net";');
    expect(
      deliverMessage(db, store, record(), ENVELOPE, SETTINGS, NOW)
    ).toEqual({
      blobWasNew: false,
      outcome: "discard",
      sieveAction: "redirect",
      spamBand: "clean",
    });
    expect(store.listEmailIds()).toEqual([]);
    expect(jobs(db)).toEqual([
      {
        blobHash: "hash-1",
        kind: "redirect",
        mailFrom: "me@example.org",
        recipients: ["away@example.net"],
        redirectServer: "cubby",
      },
    ]);
    expect(db.exec("SELECT hash, size FROM do_blob_holds")).toEqual([
      { hash: "hash-1", size: 1000 },
    ]);
    expect(blobRows(db)).toEqual([]);
  });

  it("stores and redirects with :copy, holding the object for the job too", () => {
    const { db, store } = setup();
    activate(db, 'require "copy"; redirect :copy "away@example.net";');
    expect(
      deliverMessage(db, store, record(), ENVELOPE, SETTINGS, NOW)
    ).toMatchObject({ blobWasNew: false, outcome: "stored" });
    expect(store.listEmailIds()).toEqual(["1"]);
    expect(jobs(db)).toHaveLength(1);
    expect(db.exec("SELECT hash FROM do_blob_holds")).toEqual([
      { hash: "hash-1" },
    ]);
  });

  it.each([
    ["clean", {}, "redirect"],
    [
      "suspicious",
      { headerBlock: "From: x\r\n", messageId: [], sentAt: null },
      "redirect",
    ],
    ["spam", SPAM, "junk"],
  ] as const)(
    "a plain redirect in the %s band",
    (band, overrides, expected) => {
      const { db, store } = setup();
      activate(db, 'redirect "away@example.net";');
      const result = deliverMessage(
        db,
        store,
        record(overrides as Partial<DeliveryRecord>),
        ENVELOPE,
        { ...SETTINGS, spamThresholds: { spam: 6, suspicious: 0.5 } },
        NOW
      );
      expect(result.spamBand).toBe(band);
      if (expected === "redirect") {
        expect(result.outcome).toBe("discard");
        expect(jobs(db)).toHaveLength(1);
        expect(store.listEmailIds()).toEqual([]);
      } else {
        expect(result.outcome).toBe("stored");
        expect(jobs(db)).toEqual([]);
        expect(store.getEmail("1")).toMatchObject({
          keywords: ["$junk"],
          mailboxIds: [store.mailboxIdByRole("junk")],
        });
      }
    }
  );

  it("queues clean copy redirects but suppresses looped and spam redirects", () => {
    const clean = setup();
    activate(clean.db, 'require "copy"; redirect :copy "archive@example.net";');
    deliverMessage(clean.db, clean.store, record(), ENVELOPE, SETTINGS, NOW);
    expect(jobs(clean.db)).toEqual([
      {
        blobHash: "hash-1",
        kind: "redirect",
        mailFrom: "me@example.org",
        recipients: ["archive@example.net"],
        redirectServer: "cubby",
      },
    ]);

    const looped = setup();
    activate(
      looped.db,
      'require "copy"; redirect :copy "archive@example.net";'
    );
    deliverMessage(
      looped.db,
      looped.store,
      record({
        headerBlock: `${record().headerBlock}List-Id: list.example\r\n`,
      }),
      ENVELOPE,
      SETTINGS,
      NOW
    );
    expect(jobs(looped.db)).toEqual([]);

    const spam = setup();
    activate(spam.db, 'require "copy"; redirect :copy "archive@example.net";');
    deliverMessage(
      spam.db,
      spam.store,
      record({
        attachmentNames: ["payload.exe"],
        auth: {
          cfSpamScore: null,
          dkim: "fail",
          dkimDomains: [],
          dmarc: "fail",
          dmarcFrom: null,
          dmarcPolicy: "none",
          remoteIp: null,
          spf: "fail",
        },
      }),
      ENVELOPE,
      SETTINGS,
      NOW
    );
    expect(jobs(spam.db)).toEqual([]);
  });

  it("answers a repeat of a delivery id with the recorded outcome and repeats no effect", () => {
    const { db, store } = setup();
    activate(db, 'redirect "archive@example.net";');
    const retry = { ...ENVELOPE, retry: true };
    const first = deliverMessage(
      db,
      store,
      record(),
      retry,
      SETTINGS,
      NOW,
      undefined,
      { deliveryId: "delivery-1" }
    );
    const again = deliverMessage(
      db,
      store,
      record(),
      retry,
      SETTINGS,
      NOW + 60_000,
      undefined,
      { deliveryId: "delivery-1" }
    );
    expect(first).toMatchObject({
      outcome: "discard",
      sieveAction: "redirect",
    });
    expect(again).toEqual(first);
    expect(jobs(db)).toHaveLength(1);
    // A different delivery of the same bytes still runs its own Sieve.
    deliverMessage(db, store, record(), retry, SETTINGS, NOW, undefined, {
      deliveryId: "delivery-2",
    });
    expect(jobs(db)).toHaveLength(2);

    // A stored message repeats as "stored" with the same Email, not as a duplicate.
    const stored = setup();
    const kept = deliverMessage(
      stored.db,
      stored.store,
      record(),
      ENVELOPE,
      SETTINGS,
      NOW,
      undefined,
      { deliveryId: "delivery-3" }
    );
    expect(
      deliverMessage(
        stored.db,
        stored.store,
        record(),
        retry,
        SETTINGS,
        NOW + 1,
        undefined,
        { deliveryId: "delivery-3" }
      )
    ).toEqual(kept);
    expect(stored.db.exec("SELECT id FROM emails")).toHaveLength(1);
  });

  it("records the receipt in the delivery's transaction", () => {
    const { db, store } = setup();
    activate(db, 'redirect "archive@example.net";');
    const run = db.run.bind(db);
    vi.spyOn(db, "run").mockImplementation((sql, ...params) => {
      if (sql.includes("INSERT INTO do_delivery_receipts")) {
        throw new Error("injected receipt failure");
      }
      return run(sql, ...params);
    });
    expect(() =>
      deliverMessage(db, store, record(), ENVELOPE, SETTINGS, NOW, undefined, {
        deliveryId: "delivery-1",
      })
    ).toThrow("injected receipt failure");
    expect(jobs(db)).toEqual([]);
    expect(db.exec("SELECT 1 FROM do_blob_holds")).toEqual([]);
  });

  it("keeps receipts past the last retry the delivery queue can make", () => {
    const retries = consumers()
      .filter(({ queue }) => queue.endsWith("-delivery-retry"))
      .map((consumer) => consumer.max_retries);
    // One consumer: every environment's config is rendered from this file.
    expect(retries).toEqual([DELIVERY_RETRY_ATTEMPTS]);
    const horizon = retryHorizonSeconds(DELIVERY_RETRY_ATTEMPTS) * 1000;
    // About 10.2 days of backoff.
    expect(horizon).toBeGreaterThan(10 * DAY);
    expect(DELIVERY_RECEIPT_RETENTION).toBeGreaterThan(horizon);
  });

  it("dead-letters every queue's retries well inside the queue retention", () => {
    const deadLettered = consumers().filter(
      (consumer) => consumer.dead_letter_queue !== undefined
    );
    // The delivery retry and send events consumers; every environment's config is rendered from this file.
    expect(deadLettered).toHaveLength(2);
    for (const { max_retries: retries, queue } of deadLettered) {
      expect(retries, queue).toBeTypeOf("number");
      const horizon = retryHorizonSeconds(Number(retries));
      // At least three days to spare for consumer outages and batching.
      expect(horizon * 1000, queue).toBeLessThan(
        QUEUE_RETENTION_SECONDS * 1000 - 3 * DAY
      );
    }
  });

  it("queues a Sieve vacation only after the message is kept", () => {
    const { db, store } = setup();
    activate(
      db,
      'require "vacation"; vacation :days 3 :subject "Sieve away" "Gone";'
    );
    expect(
      deliverMessage(db, store, record(), ENVELOPE, SETTINGS, NOW).outcome
    ).toBe("stored");
    expect(jobs(db)).toHaveLength(1);
    expect(jobs(db)[0]).toMatchObject({
      kind: "vacation",
      mailFrom: "me@example.org",
      recipients: ["sender@example.net"],
    });
    expect(jobs(db)[0]?.email).toMatchObject({ subject: "Sieve away" });

    const mime = setup();
    const diagnostics: string[] = [];
    activate(
      mime.db,
      'require "vacation"; vacation :mime text:\r\nContent-Type: text/plain\r\n\r\nGone\r\n.\r\n;'
    );
    deliverMessage(
      mime.db,
      mime.store,
      record(),
      ENVELOPE,
      SETTINGS,
      NOW,
      (code) => diagnostics.push(code)
    );
    expect(jobs(mime.db)).toHaveLength(1);
    expect(jobs(mime.db)[0]).toMatchObject({
      kind: "vacation",
      mimeEntity: "Content-Type: text/plain\r\n\r\nGone\r\n",
    });
    expect(diagnostics).toEqual([]);
  });

  it("never sends a vacation reply from an address the Account does not own", () => {
    const sent = (source: string, settings = SETTINGS) => {
      const { db, store } = setup();
      activate(db, source);
      deliverMessage(db, store, record(), ENVELOPE, settings, NOW);
      const [job] = jobs(db);
      return {
        from: (job?.email as { from?: { email: string }[] } | undefined)
          ?.from?.[0]?.email,
        mailFrom: job?.mailFrom,
      };
    };
    // :addresses widen only the recipient match; :from another Account's address is ignored.
    expect(
      sent(
        'require "vacation"; vacation :addresses ["ceo@example.org"] :from "ceo@example.org" "Away";'
      )
    ).toEqual({ from: "me@example.org", mailFrom: "me@example.org" });
    // A message addressed only to an :addresses entry is answered from the Primary Address.
    const { db, store } = setup();
    activate(
      db,
      'require "vacation"; vacation :addresses ["ceo@example.org"] "Away";'
    );
    deliverMessage(
      db,
      store,
      record({ to: [{ email: "ceo@example.org", name: null }] }),
      ENVELOPE,
      SETTINGS,
      NOW
    );
    expect(jobs(db)[0]).toMatchObject({ mailFrom: "me@example.org" });
    // An owned :from, or a +tag of one, is used.
    const owned = {
      ...SETTINGS,
      addresses: ["me@example.org", "team@example.org"],
    };
    expect(
      sent(
        'require "vacation"; vacation :from "team@example.org" "Away";',
        owned
      )
    ).toEqual({ from: "team@example.org", mailFrom: "team@example.org" });
    expect(
      sent('require "vacation"; vacation :from "me+away@example.org" "Away";')
    ).toEqual({ from: "me+away@example.org", mailFrom: "me+away@example.org" });
  });

  it("deduplicates vacation replies per sender and handle", () => {
    const { db, store } = setup();
    activate(db, 'require "vacation"; vacation :handle "trip-a" "Away";');
    deliverMessage(db, store, record(), ENVELOPE, SETTINGS, NOW);
    const second = record({
      blobHash: "hash-2",
      messageId: ["second@example.net"],
    });
    // The same handle within the window: no second reply.
    deliverMessage(db, store, second, ENVELOPE, SETTINGS, NOW + 1000);
    expect(jobs(db)).toHaveLength(1);
    // Another handle replies again to the same sender.
    const source = 'require "vacation"; vacation :handle "trip-b" "Different";';
    db.run(
      "UPDATE sieve_scripts SET scriptText = ?, astJson = ? WHERE isActive = 1",
      source,
      serialize(compile(source).unwrap())
    );
    deliverMessage(
      db,
      store,
      record({ blobHash: "hash-3", messageId: ["third@example.net"] }),
      ENVELOPE,
      SETTINGS,
      NOW + 2000
    );
    expect(jobs(db)).toHaveLength(2);
    expect(
      db.exec("SELECT address, handle FROM vacation_replied ORDER BY handle")
    ).toEqual([
      { address: "sender@example.net", handle: ":trip-a" },
      { address: "sender@example.net", handle: ":trip-b" },
    ]);
  });

  it("replies again once a :seconds window has passed, never sooner than an hour", () => {
    const { db, store } = setup();
    activate(db, 'require "vacation-seconds"; vacation :seconds 60 "Away";');
    const deliver = (n: number, at: number) =>
      deliverMessage(
        db,
        store,
        record({ blobHash: `s-${n}`, messageId: [`s${n}@example.net`] }),
        ENVELOPE,
        SETTINGS,
        at
      );
    deliver(1, NOW);
    // :seconds 60 is held to the hourly minimum.
    deliver(2, NOW + 59 * 60_000);
    expect(jobs(db)).toHaveLength(1);
    deliver(3, NOW + HOUR + 1);
    expect(jobs(db)).toHaveLength(2);
  });

  it("keeps an explicit empty :handle apart from other handles", () => {
    const { db, store } = setup();
    activate(db, 'require "vacation"; vacation :handle "" "Away";');
    deliverMessage(db, store, record(), ENVELOPE, SETTINGS, NOW);
    expect(jobs(db)).toHaveLength(1);
    // The empty handle is a handle like any other: another one replies again.
    const source = 'require "vacation"; vacation :handle "trip-b" "Different";';
    db.run(
      "UPDATE sieve_scripts SET scriptText = ?, astJson = ? WHERE isActive = 1",
      source,
      serialize(compile(source).unwrap())
    );
    deliverMessage(
      db,
      store,
      record({ blobHash: "hash-2", messageId: ["second@example.net"] }),
      ENVELOPE,
      SETTINGS,
      NOW + 1000
    );
    expect(jobs(db)).toHaveLength(2);
    expect(
      db.exec("SELECT handle FROM vacation_replied ORDER BY handle")
    ).toEqual([{ handle: ":" }, { handle: ":trip-b" }]);
  });

  it("queues one native vacation draft and records the sender window", () => {
    const { db, store } = setup();
    store
      .setVacation({
        htmlBody: "<p>Away</p>",
        isEnabled: true,
        subject: "Out",
        textBody: "Away",
      })
      .unwrap();
    deliverMessage(db, store, record(), ENVELOPE, SETTINGS, NOW);

    expect(jobs(db)).toHaveLength(1);
    expect(jobs(db)[0]).toMatchObject({
      kind: "vacation",
      mailFrom: "me@example.org",
      recipients: ["sender@example.net"],
    });
    expect(jobs(db)[0]?.email).toMatchObject({
      "header:Auto-Submitted:asText": "auto-replied",
      "header:Precedence:asText": "bulk",
      "header:X-Auto-Response-Suppress:asText": "All",
      subject: "Out",
    });
    expect(db.exec("SELECT * FROM vacation_replied")).toEqual([
      {
        address: "sender@example.net",
        handle: ":jmap:VacationResponse",
        repliedAt: NOW,
      },
    ]);

    deliverMessage(
      db,
      store,
      record({ blobHash: "hash-2", messageId: ["message-2@example.net"] }),
      ENVELOPE,
      SETTINGS,
      NOW + 1000
    );
    expect(jobs(db)).toHaveLength(1);
  });

  it.each([
    ["Bcc-only", { to: [] }, record().headerBlock],
    [
      "list mail",
      {},
      `${record().headerBlock}List-Post: <mailto:list@example.net>\r\n`,
    ],
    [
      "auto submitted",
      {},
      `${record().headerBlock}Auto-Submitted: auto-generated\r\n`,
    ],
    ["empty Auto-Submitted", {}, `${record().headerBlock}Auto-Submitted:\r\n`],
    [
      "no-reply From",
      { from: [{ email: "no-reply@example.net", name: null }] },
      record().headerBlock,
    ],
  ])("suppresses native vacation for %s", (_name, overrides, headerBlock) => {
    const { db, store } = setup();
    store.setVacation({ isEnabled: true, textBody: "Away" }).unwrap();
    deliverMessage(
      db,
      store,
      record({ ...overrides, headerBlock }),
      ENVELOPE,
      SETTINGS,
      NOW
    );
    expect(jobs(db)).toEqual([]);
  });

  // RFC 5230 §4 and RFC 3834 §4: the reply goes to the envelope sender, not Reply-To or From.
  const BOUNCES: InboundEnvelope = {
    ...ENVELOPE,
    mailFrom: "<Bounces+42@Lists.Example.net>",
  };
  const OTHER_SENDER: InboundEnvelope = {
    ...ENVELOPE,
    // The local part's case is kept for the reply (RFC 5321 §2.4); dedup ignores case.
    mailFrom: "<Return.Path@Relay.Example.NET>",
  };
  const replyHeaders = record({
    headerBlock: `${record().headerBlock}Reply-To: <reply@example.com>\r\n`,
    replyTo: [{ email: "reply@example.com", name: null }],
  });

  it.each([
    ["native VacationResponse", null],
    ["Sieve vacation", 'require "vacation"; vacation "Away";'],
  ])(
    "%s replies to the envelope sender, not Reply-To or From, and dedups on it",
    (_name, script) => {
      const { db, store } = setup();
      if (script === null) {
        store.setVacation({ isEnabled: true, textBody: "Away" }).unwrap();
      } else {
        activate(db, script);
      }
      deliverMessage(db, store, replyHeaders, OTHER_SENDER, SETTINGS, NOW);
      expect(jobs(db)).toHaveLength(1);
      expect(jobs(db)[0]).toMatchObject({
        kind: "vacation",
        recipients: ["Return.Path@relay.example.net"],
      });
      expect(jobs(db)[0]?.email).toMatchObject({
        to: [{ email: "Return.Path@relay.example.net" }],
      });
      expect(
        db.exec<{ address: string }>("SELECT address FROM vacation_replied")
      ).toEqual([{ address: "return.path@relay.example.net" }]);
      // The same envelope sender again in another case, with another From: deduplicated.
      deliverMessage(
        db,
        store,
        record({
          blobHash: "hash-2",
          from: [{ email: "someone@example.com", name: null }],
          messageId: ["second@example.net"],
        }),
        { ...OTHER_SENDER, mailFrom: "return.path@relay.example.net" },
        SETTINGS,
        NOW + 1000
      );
      expect(jobs(db)).toHaveLength(1);
      // The same From and Reply-To from another envelope sender: a reply of its own.
      deliverMessage(
        db,
        store,
        record({
          ...replyHeaders,
          blobHash: "hash-3",
          messageId: ["third@example.net"],
        }),
        ENVELOPE,
        SETTINGS,
        NOW + 2000
      );
      expect(jobs(db)).toHaveLength(2);
      expect(jobs(db)[1]).toMatchObject({
        recipients: ["sender@example.net"],
      });
    }
  );

  it.each([
    ["a null reverse path", { ...ENVELOPE, mailFrom: "<>" }],
    ["an empty reverse path", { ...ENVELOPE, mailFrom: "" }],
    ["a list bounce address", BOUNCES],
    ["an owner- address", { ...ENVELOPE, mailFrom: "owner-list@example.net" }],
    [
      "a -request address",
      { ...ENVELOPE, mailFrom: "list-request@example.net" },
    ],
    ["MAILER-DAEMON", { ...ENVELOPE, mailFrom: "MAILER-DAEMON@example.net" }],
    ["the Account's own address", { ...ENVELOPE, mailFrom: "me@example.org" }],
  ])("sends no vacation reply to %s", (_name, envelope) => {
    for (const script of [null, 'require "vacation"; vacation "Away";']) {
      const { db, store } = setup();
      if (script === null) {
        store.setVacation({ isEnabled: true, textBody: "Away" }).unwrap();
      } else {
        activate(db, script);
      }
      expect(
        deliverMessage(db, store, replyHeaders, envelope, SETTINGS, NOW).outcome
      ).toBe("stored");
      expect(jobs(db)).toEqual([]);
      expect(db.exec("SELECT * FROM vacation_replied")).toEqual([]);
    }
  });

  it("sends no vacation reply when only the From is automated", () => {
    for (const script of [null, 'require "vacation"; vacation "Away";']) {
      const { db, store } = setup();
      if (script === null) {
        store.setVacation({ isEnabled: true, textBody: "Away" }).unwrap();
      } else {
        activate(db, script);
      }
      deliverMessage(
        db,
        store,
        record({ from: [{ email: "listserv@example.net", name: null }] }),
        ENVELOPE,
        SETTINGS,
        NOW
      );
      expect(jobs(db)).toEqual([]);
    }
  });

  it("sends no Sieve vacation reply to an envelope sender named in :addresses", () => {
    const { db, store } = setup();
    activate(
      db,
      'require "vacation"; vacation :addresses ["away@example.com"] "Away";'
    );
    deliverMessage(
      db,
      store,
      record(),
      { ...ENVELOPE, mailFrom: "<Away@Example.com>" },
      SETTINGS,
      NOW
    );
    expect(jobs(db)).toEqual([]);
  });
});

/** Creates a Mailbox before the script runs. */
const withMailbox =
  (name: string) =>
  (store: AccountStore): void => {
    store.createMailbox(name).unwrap();
  };

/** Delivers once under `source` and answers the Mailbox names the Email landed in. */
const filed = (
  source: string | ((ids: Record<string, string>) => string),
  prepare: (store: AccountStore) => void = () => {}
) => {
  const { db, store } = setup();
  prepare(store);
  const ids = Object.fromEntries(
    store.listMailboxes().map((mailbox) => [mailbox.name, mailbox.id])
  );
  activate(db, typeof source === "string" ? source : source(ids));
  const delivered = deliverMessage(
    db,
    store,
    record(),
    ENVELOPE,
    SETTINGS,
    NOW
  );
  if (delivered.outcome !== "stored") {
    throw new Error(`not stored: ${delivered.outcome}`);
  }
  const names = new Map(
    store.listMailboxes().map((mailbox) => [mailbox.id, mailbox.name])
  );
  return {
    mailboxes: (store.getEmail(delivered.emailId)?.mailboxIds ?? []).map((id) =>
      names.get(id)
    ),
    store,
  };
};

/** What Bulwark's generator writes for a move rule once "mailboxid" is advertised. */
const bulwarkMove = (id: string): string => `/* @metadata:begin
{"version":1,"rules":[]}
@metadata:end */

require ["comparator-i;ascii-numeric", "fileinto", "mailbox", "mailboxid", "relational", "spamtestplus"];

# Rule: Invoices
if allof(header :contains "Subject" "hello", not spamtest :percent :value "ge" :comparator "i;ascii-numeric" "50") {
    fileinto :mailboxid "${id}" "Invoices";
}
`;

const fileById = (id: string) =>
  `require ["fileinto", "mailboxid"]; fileinto :mailboxid "${id}" "Fallback";`;

const duplicateRows = (db: NodeDb) =>
  db.exec<{ idHash: string; expiresAt: number }>(
    "SELECT idHash, expiresAt FROM sieve_duplicates"
  );
/** A list copy: the same Message-ID in other bytes, so E1 does not merge it. */
const listCopy = (n: number) => record({ blobHash: `copy-${n}` });

/** A script that drops a copy tracked by this :handle and :uniqueid. */
const handleIdScript = (handle: string, id: string) =>
  `require ["duplicate", "encoded-character"]; if duplicate :handle "${handle}" :uniqueid "${id}" { discard; }`;

describe("Sieve duplicate", () => {
  const DROP_COPIES = 'require "duplicate"; if duplicate { discard; }';

  it("discards a second copy of a Message-ID and stores no raw id", () => {
    const { db, store } = setup();
    activate(db, DROP_COPIES);
    expect(
      deliverMessage(db, store, listCopy(1), ENVELOPE, SETTINGS, NOW).outcome
    ).toBe("stored");
    expect(duplicateRows(db)).toEqual([
      {
        expiresAt: NOW + 7 * DAY,
        idHash: expect.stringMatching(/^[\w-]{43}$/u),
      },
    ]);
    expect(
      JSON.stringify(db.exec("SELECT * FROM sieve_duplicates"))
    ).not.toContain("message@example.net");
    expect(
      deliverMessage(db, store, listCopy(2), ENVELOPE, SETTINGS, NOW + HOUR)
        .outcome
    ).toBe("discard");
    // Past its window the id is new again.
    expect(
      deliverMessage(db, store, listCopy(3), ENVELOPE, SETTINGS, NOW + 8 * DAY)
        .outcome
    ).toBe("stored");
    expect(store.listEmailIds()).toHaveLength(2);
  });

  it("keeps handles apart", () => {
    const { db, store } = setup();
    activate(db, 'require "duplicate"; if duplicate :handle "a" { discard; }');
    deliverMessage(db, store, listCopy(1), ENVELOPE, SETTINGS, NOW);
    db.run("DELETE FROM sieve_scripts");
    activate(db, 'require "duplicate"; if duplicate :handle "b" { discard; }');
    expect(
      deliverMessage(db, store, listCopy(2), ENVELOPE, SETTINGS, NOW).outcome
    ).toBe("stored");
  });

  it("keeps handles and ids apart even when either holds a NUL", () => {
    const { db, store } = setup();
    activate(db, handleIdScript(String.raw`a\${hex:00}b`, "c"));
    deliverMessage(db, store, listCopy(1), ENVELOPE, SETTINGS, NOW);
    db.run("DELETE FROM sieve_scripts");
    activate(db, handleIdScript("a", String.raw`b\${hex:00}c`));
    expect(
      deliverMessage(db, store, listCopy(2), ENVELOPE, SETTINGS, NOW).outcome
    ).toBe("stored");
  });

  it("records on the reject path, and nothing for an aborted run", () => {
    const rejected = setup();
    activate(
      rejected.db,
      'require ["duplicate", "reject"]; if not duplicate { reject "first"; }'
    );
    expect(
      deliverMessage(
        rejected.db,
        rejected.store,
        listCopy(1),
        ENVELOPE,
        SETTINGS,
        NOW
      ).outcome
    ).toBe("reject");
    expect(duplicateRows(rejected.db)).toHaveLength(1);

    const aborted = setup();
    activate(
      aborted.db,
      `require ["duplicate", "fileinto", "variables"]; if not duplicate { set "m" ""; fileinto "\${m}"; }`
    );
    expect(
      deliverMessage(
        aborted.db,
        aborted.store,
        listCopy(1),
        ENVELOPE,
        SETTINGS,
        NOW
      ).outcome
    ).toBe("stored");
    expect(duplicateRows(aborted.db)).toEqual([]);
  });

  it("is forgotten by the vacation prune once expired", () => {
    const { db, store } = setup();
    activate(db, 'require "duplicate"; if duplicate :seconds 60 { discard; }');
    deliverMessage(db, store, listCopy(1), ENVELOPE, SETTINGS, NOW);
    store.pruneSieveState(NOW + 59_000);
    expect(duplicateRows(db)).toHaveLength(1);
    store.pruneSieveState(NOW + 60_000);
    expect(duplicateRows(db)).toEqual([]);
  });
});

const NOTIFY = 'require "enotify"; notify "mailto:pager@example.net";';
/** The `send` jobs a delivery queued for notifications. */
const notifyJobs = (db: NodeDb): SendPayload[] =>
  jobs(db).filter(
    (payload) => payload.kind === "notify"
  ) as unknown as SendPayload[];
const noBlobs = {
  read: () => Promise.resolve(null),
  readRange: () => Promise.resolve(null),
  storeMessage: () => Promise.reject(new Error("not used")),
};

describe("Sieve notify", () => {
  it("queues one notification from an own Address, through the system-send path", async () => {
    const { db, store } = setup();
    activate(
      db,
      `require ["enotify", "variables"]; if header :matches "subject" "*" { notify :message "New: \${1}" :from "stranger@example.net" "mailto:Pager@example.net?subject=ignored&bcc=hidden@example.net"; }`
    );
    const delivered = deliverMessage(
      db,
      store,
      record(),
      ENVELOPE,
      SETTINGS,
      NOW
    );
    expect(delivered.outcome).toBe("stored");
    const [payload] = notifyJobs(db);
    expect(payload).toMatchObject({
      kind: "notify",
      mailFrom: "me@example.org",
      notifyOwner: "me@example.org",
      recipients: ["Pager@example.net"],
    });
    expect(payload?.reserved).toBeUndefined();
    const text = new TextDecoder().decode(
      await prepareSend(payload as SendPayload, noBlobs)
    );
    expect(
      text.startsWith(
        'Auto-Submitted: auto-notified; owner-email="me@example.org"\r\n'
      )
    ).toBe(true);
    expect(text).toContain("Subject: New: hello\r\n");
    expect(text).toContain("To: Pager@example.net\r\n");
    expect(text).not.toContain("hidden@example.net");
    expect(text).not.toContain("stranger@example.net");
    expect(text).toContain("From: Sender <sender@example.net>");
    expect(text).not.toContain("<message@example.net>");
  });

  it("cannot add a header field through :message, the URI or the trigger", async () => {
    const { db, store } = setup();
    activate(
      db,
      `require ["enotify", "variables"]; if header :matches "x-evil" "*" { notify :message "\${1}" "mailto:pager@example.net?body=b%0D%0ABcc:%20x@example.net"; }`
    );
    deliverMessage(
      db,
      store,
      record({
        headerBlock: [
          "From: Sender <sender@example.net>",
          "X-Evil: =?UTF-8?Q?a=0D=0ABcc:_x@example.net?=",
          "Subject: hello\r\nBcc: y@example.net",
          "",
        ].join("\r\n"),
        subject: "hello\r\nBcc: y@example.net",
      }),
      ENVELOPE,
      SETTINGS,
      NOW
    );
    const [payload] = notifyJobs(db);
    const raw = new TextDecoder().decode(
      await prepareSend(payload as SendPayload, noBlobs)
    );
    const header = raw.slice(0, raw.indexOf("\r\n\r\n"));
    expect(header).not.toMatch(/^Bcc:/imu);
    expect(raw).toContain("b\r\nBcc: x@example.net");
  });

  it.each([
    ["an auto-submitted trigger", { "Auto-Submitted": "auto-replied" }, {}],
    ["the spam band", {}, SPAM],
  ])("sends none for %s", (_name, headers, overrides) => {
    const { db, store } = setup();
    activate(db, NOTIFY);
    const extra = Object.entries(headers).map(
      ([name, value]) => `${name}: ${value}`
    );
    deliverMessage(
      db,
      store,
      record({
        ...overrides,
        headerBlock: [
          "From: Sender <sender@example.net>",
          "Subject: hello",
          ...extra,
          "",
        ].join("\r\n"),
      }),
      ENVELOPE,
      SETTINGS,
      NOW
    );
    expect(notifyJobs(db)).toEqual([]);
  });

  it("cuts the subject and body at a code point, never inside a surrogate pair", () => {
    const { db, store } = setup();
    const emoji = "%F0%9F%98%80";
    activate(
      db,
      `require "enotify"; notify :message "${"a".repeat(255)}😀b" "mailto:pager@example.net?body=${"x".repeat(4095)}${emoji}${emoji}";`
    );
    deliverMessage(db, store, record(), ENVELOPE, SETTINGS, NOW);
    const [payload] = notifyJobs(db);
    const email = payload?.email as {
      subject: string;
      bodyValues: { text: { value: string } };
    };
    expect(email.subject).toBe(`${"a".repeat(255)}😀`);
    expect(email.bodyValues.text.value).toBe(`${"x".repeat(4095)}😀`);
  });

  it("sends none for a trigger with a null reverse path, which it could not send as", () => {
    const { db, store } = setup();
    activate(db, NOTIFY);
    for (const mailFrom of ["", "<>"]) {
      deliverMessage(
        db,
        store,
        record({ blobHash: `null-${mailFrom.length}` }),
        { ...ENVELOPE, mailFrom },
        SETTINGS,
        NOW
      );
    }
    expect(notifyJobs(db)).toEqual([]);
    expect(store.listEmailIds()).toHaveLength(2);
  });

  it(`stops at ${NOTIFY_HOURLY_CAP} an hour`, () => {
    const { db, store } = setup();
    activate(db, NOTIFY);
    for (let i = 0; i <= NOTIFY_HOURLY_CAP; i += 1) {
      deliverMessage(
        db,
        store,
        record({ blobHash: `n-${i}` }),
        ENVELOPE,
        SETTINGS,
        NOW + i
      );
    }
    expect(notifyJobs(db)).toHaveLength(NOTIFY_HOURLY_CAP);
  });

  it("notifies on reject and discard too, and never cancels the keep", () => {
    const { db, store } = setup();
    activate(
      db,
      'require ["enotify", "reject"]; notify "mailto:pager@example.net"; reject "no";'
    );
    expect(
      deliverMessage(db, store, record(), ENVELOPE, SETTINGS, NOW).outcome
    ).toBe("reject");
    expect(notifyJobs(db)).toHaveLength(1);
    const kept = setup();
    activate(kept.db, NOTIFY);
    expect(
      deliverMessage(kept.db, kept.store, record(), ENVELOPE, SETTINGS, NOW)
    ).toMatchObject({ outcome: "stored" });
    expect(kept.store.getEmail("1")?.mailboxIds).toEqual([
      kept.store.mailboxIdByRole("inbox"),
    ]);
  });

  it("does not loop between two Accounts that notify each other", async () => {
    const first = setup();
    activate(first.db, 'require "enotify"; notify "mailto:you@example.net";');
    deliverMessage(first.db, first.store, record(), ENVELOPE, SETTINGS, NOW);
    const [payload] = notifyJobs(first.db);
    const raw = await prepareSend(payload as SendPayload, noBlobs);
    const second = setup();
    activate(second.db, 'require "enotify"; notify "mailto:me@example.org";');
    const parsed = parseDelivery(
      raw,
      { from: "me@example.org", to: "you@example.net" },
      "notification",
      new Date(NOW).toISOString()
    );
    expect(
      deliverMessage(
        second.db,
        second.store,
        parsed,
        { mailFrom: "me@example.org", rcptTo: "you@example.net", retry: false },
        { ...SETTINGS, addresses: ["you@example.net"] },
        NOW
      ).outcome
    ).toBe("stored");
    expect(notifyJobs(second.db)).toEqual([]);
  });
});

describe("Sieve mailboxid and special-use", () => {
  it("files a Bulwark folder rule by id after the folder is renamed", () => {
    let invoices = "";
    const { mailboxes } = filed(
      () => bulwarkMove(invoices),
      (store) => {
        invoices = store.createMailbox("Invoices").unwrap();
        store.updateMailbox(invoices, { name: "Bills" }).unwrap();
      }
    );
    expect(mailboxes).toEqual(["Bills"]);
  });

  it("reads a MAILBOXID of this Account at any Epoch, and no other Account's", () => {
    const prepare = withMailbox("Target");
    expect(
      filed((ids) => fileById(`Maccount-1_1_${ids.Target}`), prepare).mailboxes
    ).toEqual(["Target"]);
    expect(
      filed((ids) => fileById(`Maccount-1_9_${ids.Target}`), prepare).mailboxes
    ).toEqual(["Target"]);
    // Another Account's MAILBOXID names nothing: the name, missing, leaves the Inbox.
    expect(
      filed((ids) => fileById(`Maccount-2_1_${ids.Target}`), prepare).mailboxes
    ).toEqual(["Inbox"]);
  });

  it("falls back to the path when no Mailbox has the id", () => {
    expect(
      filed(
        'require ["fileinto", "mailboxid"]; fileinto :mailboxid "999" "Lists";',
        withMailbox("Lists")
      ).mailboxes
    ).toEqual(["Lists"]);
  });

  it("creates the named Mailbox under a new id, never the missing one", () => {
    const { mailboxes, store } = filed(
      'require ["fileinto", "mailboxid", "mailbox"]; fileinto :mailboxid "999" :create "Created";'
    );
    expect(mailboxes).toEqual(["Created"]);
    const created = store
      .listMailboxes()
      .find((mailbox) => mailbox.name === "Created");
    expect(created?.id).not.toBe("999");
    expect(created?.role).toBeNull();
  });

  it("files :specialuse into the role Mailbox, alone for Junk and Trash (M5)", () => {
    expect(
      filed(
        'require ["fileinto", "special-use"]; fileinto :specialuse "\\\\Archive" "Old";'
      ).mailboxes
    ).toEqual(["Archive"]);
    for (const [attribute, name] of [
      ["\\\\Junk", "Junk"],
      ["\\\\Trash", "Trash"],
    ] as const) {
      expect(
        filed(
          `require ["fileinto", "special-use", "copy"]; fileinto :copy "INBOX"; fileinto :specialuse "${attribute}" "Spam";`
        ).mailboxes
      ).toEqual([name]);
    }
  });

  it("falls back to the name for \\Flagged and an attribute from a variable without a backslash", () => {
    const prepare = withMailbox("Starred");
    expect(
      filed(
        'require ["fileinto", "special-use"]; fileinto :specialuse "\\\\Flagged" "Starred";',
        prepare
      ).mailboxes
    ).toEqual(["Starred"]);
    expect(
      filed(
        // oxlint-disable-next-line no-template-curly-in-string -- a Sieve variable
        'require ["fileinto", "special-use", "variables"]; set "a" "Junk"; fileinto :specialuse "${a}" "Starred";',
        prepare
      ).mailboxes
    ).toEqual(["Starred"]);
  });
});

describe("Sieve mime", () => {
  const ATTACHMENT_RULE = `require ["fileinto", "mime", "mailbox"];
if header :mime :anychild :contains "Content-Disposition" "attachment" { fileinto :create "Attachments"; }`;
  const parts = [
    [{ name: "content-type", value: 'multipart/mixed; boundary="b"' }],
    [{ name: "content-type", value: "text/plain" }],
    [
      { name: "content-type", value: "application/pdf" },
      { name: "content-disposition", value: 'attachment; filename="a.pdf"' },
    ],
  ];

  it("files by the part headers read before the delivery", () => {
    const { db, store } = setup();
    activate(db, ATTACHMENT_RULE);
    const delivered = deliverMessage(
      db,
      store,
      record(),
      ENVELOPE,
      SETTINGS,
      NOW,
      undefined,
      { partHeaders: parts }
    );
    expect(delivered).toMatchObject({
      outcome: "stored",
      sieveAction: "fileinto",
    });
  });

  it("examines the message header alone, with a warning, when they could not be read", () => {
    const { db, store } = setup();
    activate(db, ATTACHMENT_RULE);
    const diagnostics: string[] = [];
    const delivered = deliverMessage(
      db,
      store,
      record(),
      ENVELOPE,
      SETTINGS,
      NOW,
      (code) => diagnostics.push(code),
      { partHeaders: null }
    );
    expect(delivered).toMatchObject({ outcome: "stored", sieveAction: "none" });
    expect(diagnostics).toEqual(["sieveWarning"]);
  });

  it("runs the script read before the delivery, not one activated since", () => {
    const { db, store } = setup();
    activate(db, "discard;");
    expect(
      deliverMessage(db, store, record(), ENVELOPE, SETTINGS, NOW, undefined, {
        script: compile("keep;").unwrap(),
      }).outcome
    ).toBe("stored");
    expect(
      deliverMessage(
        db,
        store,
        record({ blobHash: "hash-2" }),
        ENVELOPE,
        SETTINGS,
        NOW,
        undefined,
        { script: null }
      ).outcome
    ).toBe("stored");
  });
});

/** Activates `source` with a stored form no build can read. */
const stale = (db: NodeDb, source: string) =>
  db.run(
    `INSERT INTO sieve_scripts
      (name, blobHash, scriptText, astJson, isActive, createdChange, updatedChange)
     VALUES ('stale', NULL, ?, '{}', 1, 1, 1)`,
    source
  );

describe("peekActiveSieve", () => {
  const ANYCHILD =
    'require ["mime", "fileinto"]; if exists :mime :anychild "x" { fileinto "x"; }';

  it("reads a stored form, and whether its run reads part headers", () => {
    const { db, store } = setup();
    expect(peekActiveSieve(store)).toEqual({
      partHeaders: false,
      script: null,
    });
    activate(db, ANYCHILD);
    expect(peekActiveSieve(store)).toMatchObject({ partHeaders: true });
    expect(peekActiveSieve(store).script).toEqual(compile(ANYCHILD).unwrap());
  });

  it("leaves an unreadable form to the delivery, writing nothing, and reports a source that no longer compiles", () => {
    const { db, store } = setup();
    stale(db, ANYCHILD);
    expect(peekActiveSieve(store)).toEqual({
      partHeaders: true,
      script: undefined,
    });
    expect(store.activeScript()?.astJson).toBe("{}");

    const broken = setup();
    stale(broken.db, 'require "x-not-built"; discard;');
    const diagnostics: string[] = [];
    expect(
      peekActiveSieve(broken.store, (code) => diagnostics.push(code))
    ).toEqual({ partHeaders: false, script: null });
    expect(diagnostics).toEqual(["invalidSieve"]);
  });
});
