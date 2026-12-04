import { DirectoryStore, migrate as migrateDirectory } from "@cubby/directory";
import { parseAllowance, parseBound } from "@cubby/jmap";
import type { BlobAccess } from "@cubby/jmap";
import type { DeliveryRecord } from "@cubby/model";
import { openNodeDb as openDirectoryDb, openNodeDb } from "@cubby/sql/node";
import type { NodeDb } from "@cubby/sql/node";
import {
  AccountStore,
  FTS_PURGE_JOB,
  MAX_SEND_SIZE,
  migrate,
} from "@cubby/store";
import { afterEach, describe, expect, it, vi } from "vitest";

import { buildZip, mimeBase64 } from "../../../spam/test/zip";
import { startBackup } from "../../src/account/backup";
import { holdBlob, releaseBlobHold } from "../../src/account/blob-holds";
import { blobAccess as r2Blobs } from "../../src/account/blobs";
import {
  DELIVERY_RECEIPT_RETENTION,
  deliverMessage,
} from "../../src/account/delivery";
import { JOB_MS, PARSE_BYTES_PER_MS, runJobs } from "../../src/account/jobs";
import type { JobContext } from "../../src/account/jobs";
import {
  enqueue,
  migrateAccount,
  putMeta,
  seedJobs,
} from "../../src/account/persistence";
import { updateSendEvent } from "../../src/account/send-job";
import {
  cancelPendingSends,
  mergeSuspension,
  suspendSending,
  suspensionLatched,
} from "../../src/account/suspension";
import type {
  AccountSettings,
  DirectoryRpc,
  InternalContext,
  SendEvent,
} from "../../src/contracts";
import { sha256Base32 } from "../../src/encoding";
import { performanceMeter } from "../../src/metrics/performance";
import { noMetrics, recordingMetrics } from "../../src/metrics/points";
import { decodeCby1 } from "../support/cby1";
import { FakeBucket } from "../support/fake-bucket";

const NOW = Date.parse("2026-10-13T12:00:00Z");
const DAY = 86_400_000;
const HOUR = 3_600_000;
const encoder = new TextEncoder();
const decoder = new TextDecoder();

const SETTINGS: AccountSettings = {
  addresses: ["me@example.org"],
  burstPerMinute: 1000,
  disabled: false,
  hold: false,
  junkRetentionDays: 30,
  outboundBudgetPerDay: 10_000,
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

const INTERNAL: InternalContext = {
  marker: "marker",
  requestId: "request-1",
  role: null,
  userId: null,
};

const rawMessage = (messageId = "draft@example.org"): Uint8Array =>
  encoder.encode(
    [
      "From: me@example.org",
      "To: recipient@example.net",
      `Message-ID: <${messageId}>`,
      "Date: Tue, 13 Oct 2026 12:00:00 +0000",
      "Subject: hello",
      "Content-Type: text/plain; charset=utf-8",
      "",
      "hello",
      "",
    ].join("\r\n")
  );

const providerId = (recipient: string): string =>
  `<provider-${recipient.split("@")[0] ?? "unknown"}@mx.example>`;

const complaintEvent = (recipient: string, at: number) => ({
  at,
  detail: null,
  kind: "complaint" as const,
  providerMessageId: providerId(recipient),
  recipient,
});

const record = (
  blobHash: string,
  receivedAt = new Date(NOW).toISOString()
): DeliveryRecord => ({
  attachmentNames: [],
  attachmentParts: [],
  auth: null,
  bcc: [],
  blobHash,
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
  envelopeFrom: "sender@example.net",
  envelopeTo: "me@example.org",
  from: [{ email: "sender@example.net", name: "Sender" }],
  ftsText: "hello",
  hasAttachment: false,
  headerBlock: "Subject: hello\r\n",
  headerTruncated: false,
  htmlBodyParts: [],
  inReplyTo: [],
  links: [],
  messageId: [`${blobHash}@example.net`],
  preview: "hello",
  receivedAt,
  references: [],
  replyTo: [],
  sentAt: null,
  size: 100,
  subject: "hello",
  textBodyParts: ["1"],
  to: [{ email: "me@example.org", name: null }],
});

interface Harness {
  blobs: Map<string, Uint8Array>;
  bucket: FakeBucket;
  clock: { now: number };
  context: (overrides?: Partial<JobContext>) => JobContext;
  db: NodeDb;
  deleteShareToken: ReturnType<typeof vi.fn>;
  outbound: ReturnType<typeof vi.fn>;
  putShareToken: ReturnType<typeof vi.fn>;
  putShareTokens: ReturnType<typeof vi.fn>;
  recordOutbounds: ReturnType<typeof vi.fn>;
  releaseSends: ReturnType<typeof vi.fn>;
  reportSuspension: ReturnType<typeof vi.fn>;
  updateUsage: ReturnType<typeof vi.fn>;
  reserveSends: ReturnType<typeof vi.fn>;
  send: ReturnType<typeof vi.fn>;
  store: AccountStore;
  waits: Promise<unknown>[];
}

let opened: NodeDb[] = [];

const setup = (): Harness => {
  const db = openNodeDb();
  opened.push(db);
  migrate(db);
  migrateAccount(db);
  const clock = { now: NOW };
  vi.spyOn(Date, "now").mockImplementation(() => clock.now);
  const store = new AccountStore(db, { now: () => clock.now });
  store.initialize("account-1");
  store.writeSettings(SETTINGS);
  const blobs = new Map<string, Uint8Array>();
  const bucket = new FakeBucket();
  const outbound = vi.fn((_ctx: InternalContext, _row: unknown) =>
    Promise.resolve()
  );
  const deleteShareToken = vi.fn(() => Promise.resolve());
  const putShareToken = vi.fn((_ctx: InternalContext, _row: unknown) =>
    Promise.resolve()
  );
  // The bulk posts reach the per-row fakes row by row, failing as a whole.
  const recordOutbounds = vi.fn(
    async (ctx: InternalContext, rows: unknown[]) => {
      await Promise.all(rows.map((row) => outbound(ctx, row)));
    }
  );
  const putShareTokens = vi.fn(
    async (ctx: InternalContext, rows: unknown[]) => {
      await Promise.all(rows.map((row) => putShareToken(ctx, row)));
    }
  );
  const reserveSends = vi.fn(() =>
    Promise.resolve({ day: "2026-10-13", ok: true })
  );
  const releaseSends = vi.fn(() => Promise.resolve());
  const reportSuspension = vi.fn(() => Promise.resolve());
  const updateUsage = vi.fn(() => Promise.resolve());
  const directory = {
    deleteShareToken,
    putShareToken,
    putShareTokens,
    recordOutbounds,
    releaseSends,
    reportSuspension,
    reserveSends,
    updateUsage,
  } as unknown as DirectoryRpc;
  const send = vi.fn((_: string, recipient: string) =>
    Promise.resolve({ messageId: providerId(recipient) })
  );
  const waits: Promise<unknown>[] = [];
  const blobAccess: BlobAccess = {
    read: (blobId) => Promise.resolve(blobs.get(blobId) ?? null),
    readRange: () => Promise.resolve(null),
    storeMessage: async (raw) => {
      const hash = await sha256Base32(raw);
      blobs.set(`b${hash}`, raw);
      return { hash, size: raw.byteLength };
    },
  };
  const base: JobContext = {
    accountId: "account-1",
    backupKey: btoa("x".repeat(32)),
    blobs: blobAccess,
    bucket: bucket as unknown as R2Bucket,
    db,
    directory,
    internal: INTERNAL,
    metrics: noMetrics,
    now: NOW,
    reachAccount: () => {
      throw new Error("no other Account in this test");
    },
    send,
    sendMime: new Map(),
    settings: SETTINGS,
    store,
    waitUntil: (promise) => {
      waits.push(promise);
    },
  };
  return {
    blobs,
    bucket,
    clock,
    context: (overrides = {}) => ({ ...base, now: clock.now, ...overrides }),
    db,
    deleteShareToken,
    outbound,
    putShareToken,
    putShareTokens,
    recordOutbounds,
    releaseSends,
    reportSuspension,
    reserveSends,
    send,
    store,
    updateUsage,
    waits,
  };
};

afterEach(() => {
  for (const db of opened) {
    db.close();
  }
  opened = [];
  vi.restoreAllMocks();
});

const deliver = (
  harness: Harness,
  hash: string,
  mailboxId?: string,
  receivedAt?: string
): string => {
  const outcome = harness.store
    .deliver(record(hash, receivedAt), {
      keywords: ["$draft"],
      mailboxIds: [mailboxId ?? harness.store.mailboxIdByRole("drafts")],
    })
    .unwrap();
  return outcome.emailId;
};

/** A test Submission's envelope and hold: a held one carries HOLDFOR, as JMAP keeps it. */
const heldEnvelope = (mailFrom: string, holdUntil: number | undefined) =>
  holdUntil === undefined
    ? { envelope: { mailFrom: { email: mailFrom } }, holdUntil: null }
    : {
        envelope: {
          mailFrom: {
            email: mailFrom,
            parameters: { HOLDFOR: String((holdUntil - NOW) / 1000) },
          },
        },
        holdUntil,
      };

const createSubmission = (
  harness: Harness,
  recipients: string[],
  options: {
    destroy?: boolean;
    holdUntil?: number;
    mailFrom?: string;
    onSuccess?: boolean;
    reservationDay?: string;
  } = {}
): { emailId: string; id: string; threadId: string } => {
  const hash = `draft-${recipients.join("-")}`;
  const emailId = deliver(harness, hash);
  const threadId = harness.store.getEmail(emailId)?.threadId ?? "";
  const identityId =
    harness.store.listIdentities()[0]?.id ??
    harness.store.createIdentity({ email: "me@example.org" }).unwrap();
  const mimeHash = `mime-${hash}`;
  harness.blobs.set(`b${mimeHash}`, rawMessage());
  const { id } = harness.store
    .createSubmission({
      emailId,
      ...heldEnvelope(options.mailFrom ?? "me@example.org", options.holdUntil),
      identityId,
      mimeHash,
      mimeSize: harness.blobs.get(`b${mimeHash}`)?.byteLength ?? 0,
      ...(options.destroy ? { onSuccessDestroyEmail: true } : {}),
      ...(options.onSuccess
        ? {
            onSuccessUpdateEmail: {
              keywords: { add: ["$seen"], remove: ["$draft"] },
              mailboxIds: { replace: [harness.store.mailboxIdByRole("sent")] },
            },
          }
        : {}),
      recipients,
      ...(options.reservationDay
        ? { reservationDay: options.reservationDay }
        : {}),
      origin: "jmap",
      threadId,
      undoWindowSeconds: 0,
    })
    .unwrap();
  return { emailId, id, threadId };
};

/** Creates an event me@example.org organizes, sending its REQUEST to `attendees`; its id. */
const invite = (
  harness: Harness,
  attendees: Record<string, string>,
  extra: Record<string, unknown> = {}
): string => {
  harness.store.createIdentity({ email: "me@example.org" }).unwrap();
  return harness.store
    .createEvent(
      {
        calendarId: String(harness.store.listCalendars()[0]?.id),
        event: {
          duration: "PT1H",
          organizerCalendarAddress: "mailto:me@example.org",
          participants: Object.fromEntries(
            Object.entries({ ...attendees, o: "me@example.org" }).map(
              ([key, email]) => [
                key,
                {
                  "@type": "Participant",
                  calendarAddress: `mailto:${email}`,
                  roles: { attendee: true },
                },
              ]
            )
          ),
          start: "2026-11-02T10:00:00",
          timeZone: "Europe/Berlin",
          title: "Planning",
          ...extra,
        },
      },
      { owner: true },
      undefined,
      true
    )
    .unwrap().id;
};

const participantsOf = (harness: Harness, id: string) =>
  harness.store.getEvents([id], { owner: true }).get(id)?.event
    .participants as Record<string, Record<string, unknown>>;

const job = (
  db: NodeDb,
  kind: string
): { attempts: number; dueAt: number; payloadJson: string } | undefined =>
  db.exec<{ attempts: number; dueAt: number; payloadJson: string }>(
    "SELECT attempts, dueAt, payloadJson FROM jobs WHERE kind = ? ORDER BY id LIMIT 1",
    kind
  )[0];

const logLines = (spy: { mock: { calls: unknown[][] } }) =>
  spy.mock.calls.map(([line]) => JSON.parse(String(line)) as unknown);
/** BlobAccess that can write, so a `restore draft` job can store the draft again. */
const writable = (harness: Harness): BlobAccess => ({
  read: (blobId) => Promise.resolve(harness.blobs.get(blobId) ?? null),
  readRange: () => Promise.resolve(null),
  storeMessage: async (raw) => {
    const hash = await sha256Base32(raw);
    harness.blobs.set(`b${hash}`, raw);
    return { hash, size: raw.byteLength };
  },
});
/** The draft's message, as the job reads it back under its blob id. */
const keepDraft = (harness: Harness, recipients: string[]): void => {
  harness.blobs.set(
    `bdraft-${recipients.join("-")}`,
    rawMessage(`draft-${recipients.join("-")}@example.org`)
  );
};
const drafts = (harness: Harness) =>
  harness.db
    .exec<{ id: number }>("SELECT id FROM emails ORDER BY id")
    .map(({ id }) => harness.store.getEmail(String(id)))
    .filter((email) =>
      email?.mailboxIds.includes(harness.store.mailboxIdByRole("drafts"))
    );

/** Fails the first contact write, as a storage fault after the provider id was checkpointed. */
const failFirstContactWrite = (harness: Harness): void => {
  const run = harness.db.run.bind(harness.db);
  let failed = false;
  vi.spyOn(harness.db, "run").mockImplementation((sql, ...params) => {
    if (!failed && sql.includes("INSERT INTO contacts")) {
      failed = true;
      throw new Error("injected contact write failure");
    }
    return run(sql, ...params);
  });
};

const queuedJobs = (db: NodeDb) =>
  db.exec<{ kind: string; dueAt: number }>(
    "SELECT kind, dueAt FROM jobs ORDER BY kind, id"
  );

describe("seedJobs", () => {
  const SEEDED = [
    ["auto-empty", DAY],
    ["backup", DAY],
    ["backup retention", DAY],
    ["blob delete", HOUR],
    ["blob reconcile", 7 * DAY],
    ["history prune", DAY],
    ["share expiry", HOUR],
    ["submission prune", DAY],
    ["trace retention", DAY],
    ["upload expiry", HOUR],
    ["vacation prune", DAY],
  ] as const;
  it("queues each recurring kind once, and reads which are queued in one statement", () => {
    const { db } = setup();
    db.run("DELETE FROM jobs");
    seedJobs(db, NOW);
    expect(queuedJobs(db)).toEqual(
      SEEDED.map(([kind, delay]) => ({ dueAt: NOW + delay, kind }))
    );

    // A wake with every kind queued costs the one read, and one that lacks a kind adds its insert.
    const exec = vi.spyOn(db, "exec");
    const run = vi.spyOn(db, "run");
    seedJobs(db, NOW + HOUR);
    expect(exec.mock.calls.length + run.mock.calls.length).toBe(1);
    db.run("DELETE FROM jobs WHERE kind = 'backup'");
    enqueue(db, "send", NOW);
    exec.mockClear();
    run.mockClear();
    seedJobs(db, NOW + HOUR);
    expect(exec.mock.calls.length + run.mock.calls.length).toBe(2);
    expect(queuedJobs(db)).toEqual(
      [
        ...SEEDED.map(([kind, delay]) => ({
          dueAt: kind === "backup" ? NOW + HOUR + delay : NOW + delay,
          kind,
        })),
        { dueAt: NOW, kind: "send" },
      ].toSorted((a, b) => a.kind.localeCompare(b.kind))
    );
  });
});

describe("Account job runner", () => {
  it.each([false, true])(
    "reuses MIME for 50 recipients, with eviction %s",
    async (evict) => {
      const harness = setup();
      const { id } = createSubmission(
        harness,
        Array.from({ length: 50 }, (_, i) => `r${i}@example.net`)
      );
      const raw = encoder.encode(
        `From: me@example.org\r\nMessage-ID: <large@example.org>\r\nDate: Tue, 13 Oct 2026 12:00:00 +0000\r\n\r\n${"x".repeat(4 * 1024 * 1024)}`
      );
      const hash = await sha256Base32(raw);
      harness.db.run(
        "UPDATE submission_blobs SET hash = ?, size = ?",
        hash,
        raw.byteLength
      );
      harness.db.run(
        "UPDATE submissions SET mimeHash = ? WHERE id = ?",
        hash,
        Number(id)
      );
      // Isolate blob reads and slicing from content scoring for this synthetic large body.
      harness.db.run(
        "UPDATE jobs SET payloadJson = json_set(payloadJson, '$.riskScored', json('true')) WHERE kind = 'send'"
      );
      const get = vi.fn(() =>
        Promise.resolve({
          arrayBuffer: () => Promise.resolve(new Uint8Array(raw).buffer),
        })
      );
      // Real R2 BlobAccess, with a counted local get standing in for the binding.
      const blobs = r2Blobs({ get } as unknown as R2Bucket, "account-1");
      let sendMime = new Map<number, Uint8Array>();
      harness.send.mockImplementation((_: string, recipient: string) => {
        harness.clock.now += 1000;
        return Promise.resolve({ messageId: providerId(recipient) });
      });
      for (let slice = 0; slice < 50; slice += 1) {
        if (evict && slice === 25) {
          sendMime = new Map();
        }
        // oxlint-disable-next-line no-await-in-loop -- each call models a fresh alarm
        await runJobs(harness.context({ blobs, sendMime }));
      }
      expect(harness.send).toHaveBeenCalledTimes(50);
      expect(get).toHaveBeenCalledTimes(evict ? 2 : 1);
      expect(get).toHaveBeenCalledWith(`acct/account-1/${hash}`, undefined);
      expect(sendMime.size).toBe(0);
      expect(job(harness.db, "send")).toBeUndefined();
    }
  );

  it("sends a queued MDN as reserved, From the Identity to the requester, and pins its bytes", async () => {
    const harness = setup();
    const blobs = writable(harness);
    const emailId = deliver(harness, "original");
    harness.store
      .queueMdn({
        emailId,
        recipient: "joe@example.net",
        sendJob: {
          kind: "mdn",
          mailFrom: "me@example.org",
          mdn: {
            disposition: {
              actionMode: "manual-action",
              sendingMode: "mdn-sent-manually",
              type: "displayed",
            },
            extensionFields: null,
            finalRecipient: "rfc822;me@example.org",
            from: { email: "me@example.org", name: "Me" },
            includeOriginalMessage: false,
            originalMessageId: "<original@example.net>",
            originalRecipient: null,
            reportingUA: null,
            subject: "Read: hello",
            textBody: "Displayed.",
            to: "joe@example.net",
          },
          originalHash: "original",
          recipients: ["joe@example.net"],
          reservationDay: "2026-10-13",
          reserved: true,
        },
        updateEmail: { keywords: { add: ["$mdnsent"] } },
      })
      .unwrap();
    await runJobs(harness.context({ blobs }));
    expect(harness.reserveSends).not.toHaveBeenCalled();
    expect(harness.send).toHaveBeenCalledTimes(1);
    const [mailFrom, recipient, raw] = harness.send.mock.calls[0] as [
      string,
      string,
      Uint8Array,
    ];
    expect([mailFrom, recipient]).toEqual([
      "me@example.org",
      "joe@example.net",
    ]);
    const text = new TextDecoder().decode(raw);
    expect(text).toContain("report-type=disposition-notification");
    expect(text).toContain("Original-Message-ID: <original@example.net>");
    expect(job(harness.db, "send")).toBeUndefined();
  });

  it("sends a Sieve notification as a system send: reserved at run, Auto-Submitted first", async () => {
    const harness = setup();
    const blobs = writable(harness);
    const sent: string[] = [];
    enqueue(harness.db, "send", NOW, {
      email: {
        bodyValues: { text: { value: "From: a\r\nSubject: b" } },
        from: [{ email: "me@example.org" }],
        subject: "New mail",
        textBody: [{ partId: "text", type: "text/plain" }],
        to: [{ email: "pager@example.net" }],
      },
      kind: "notify",
      mailFrom: "me@example.org",
      notifyOwner: "me@example.org",
      recipients: ["pager@example.net"],
    });
    harness.send.mockImplementation(
      (_: string, recipient: string, raw: Uint8Array) => {
        sent.push(decoder.decode(raw));
        return Promise.resolve({ messageId: providerId(recipient) });
      }
    );
    await runJobs(harness.context({ blobs }));
    expect(harness.reserveSends).toHaveBeenCalledOnce();
    expect(sent).toHaveLength(1);
    expect(
      sent[0]?.startsWith(
        'Auto-Submitted: auto-notified; owner-email="me@example.org"\r\n'
      )
    ).toBe(true);
    expect(job(harness.db, "send")).toBeUndefined();
  });

  it("keeps system MIME identical across slices and eviction, then releases its blob", async () => {
    const harness = setup();
    const r2 = () =>
      r2Blobs(
        harness.bucket as unknown as R2Bucket,
        "account-1",
        () => harness.clock.now
      );
    const blobs = r2();
    const sent: Uint8Array[] = [];
    const jobId = enqueue(harness.db, "send", NOW, {
      email: {
        bodyValues: { html: { value: "<p>Away</p>" }, text: { value: "Away" } },
        from: [{ email: "me@example.org" }],
        htmlBody: [{ partId: "html", type: "text/html" }],
        subject: "Automatic reply",
        textBody: [{ partId: "text", type: "text/plain" }],
        to: [{ email: "one@example.net" }],
      },
      kind: "vacation",
      mailFrom: "me@example.org",
      recipients: ["one@example.net", "two@example.net", "three@example.net"],
    });
    harness.send.mockImplementation(
      (_: string, recipient: string, raw: Uint8Array) => {
        sent.push(new Uint8Array(raw));
        harness.clock.now += 1000;
        return Promise.resolve({ messageId: providerId(recipient) });
      }
    );
    const sendMime = new Map<number, Uint8Array>();
    await runJobs(harness.context({ blobs, sendMime }));
    expect(sent).toHaveLength(1);
    await runJobs(harness.context({ blobs, sendMime }));
    expect(sent).toHaveLength(2);
    // Eviction retains only SQLite and R2; recreate the store, blob adapter and cache.
    const store = new AccountStore(harness.db, {
      now: () => harness.clock.now,
    });
    await runJobs(harness.context({ blobs: r2(), sendMime: new Map(), store }));
    expect(sent).toHaveLength(3);
    expect(sent[1]).toEqual(sent[0]);
    expect(sent[2]).toEqual(sent[0]);
    // Stored once, before the first send.
    expect(harness.bucket.counts).toMatchObject({
      bytesWritten: sent[0]?.byteLength,
      puts: 1,
    });
    expect(
      harness.db.exec("SELECT * FROM do_blob_holds WHERE jobId = ?", jobId)
    ).toEqual([]);
    const hash = await sha256Base32(sent[0] ?? new Uint8Array());
    expect(harness.store.blobStatus(hash)).toBe("unreferenced");
    harness.clock.now += HOUR;
    enqueue(harness.db, "blob delete", harness.clock.now);
    await runJobs(harness.context());
    expect(harness.bucket.deleted).toContain(`acct/account-1/${hash}`);
    expect(job(harness.db, "send")).toBeUndefined();
  });

  it.each(["put", "mime commit", "recipient checkpoint"])(
    "recovers identical system MIME after a failed %s",
    async (fault) => {
      const harness = setup();
      vi.spyOn(console, "error").mockImplementation(() => {});
      const sent: Uint8Array[] = [];
      enqueue(harness.db, "send", NOW, {
        email: {
          bodyValues: { text: { value: "Notice" } },
          from: [{ email: "me@example.org" }],
          subject: "System notice",
          textBody: [{ partId: "text", type: "text/plain" }],
        },
        mailFrom: "me@example.org",
        recipients: ["one@example.net", "two@example.net"],
      });
      const run = harness.db.run.bind(harness.db);
      let failed = false;
      if (fault === "put") {
        const { blobs } = harness.context();
        const write = blobs.storeMessage;
        vi.spyOn(blobs, "storeMessage").mockImplementationOnce(async (raw) => {
          expect(harness.store.blobStatus(await sha256Base32(raw))).toBe(
            "unreferenced"
          );
          await write(raw);
          failed = true;
          throw new Error("R2 put response lost");
        });
      }
      vi.spyOn(harness.db, "run").mockImplementation((sql, ...params) => {
        if (!failed && sql === "UPDATE jobs SET payloadJson = ? WHERE id = ?") {
          const payload = JSON.parse(String(params[0]));
          if (
            (fault === "mime commit" && payload.finalMimeHash) ||
            (fault === "recipient checkpoint" &&
              payload.providerIds?.["one@example.net"])
          ) {
            failed = true;
            throw new Error("injected checkpoint failure");
          }
        }
        return run(sql, ...params);
      });
      harness.send.mockImplementation(
        (_: string, recipient: string, raw: Uint8Array) => {
          sent.push(new Uint8Array(raw));
          harness.clock.now += 1000;
          return Promise.resolve({ messageId: providerId(recipient) });
        }
      );
      await runJobs(harness.context());
      expect(failed).toBe(true);
      expect(sent).toHaveLength(fault === "recipient checkpoint" ? 1 : 0);
      expect(
        harness.db.exec("SELECT * FROM blobs WHERE refcount = 0")
      ).toHaveLength(1);
      expect(harness.db.exec("SELECT * FROM do_blob_holds")).toHaveLength(
        fault === "recipient checkpoint" ? 1 : 0
      );

      harness.clock.now = job(harness.db, "send")?.dueAt ?? NOW;
      const resumed = harness.context({
        blobs: writable(harness),
        sendMime: new Map(),
        store: new AccountStore(harness.db, { now: () => harness.clock.now }),
      });
      await runJobs(resumed);
      await runJobs({ ...resumed, now: harness.clock.now });
      expect(sent).toHaveLength(fault === "recipient checkpoint" ? 3 : 2);
      expect(
        sent.every((raw) => Buffer.from(raw).equals(Buffer.from(sent[0] ?? [])))
      ).toBe(true);
      expect(job(harness.db, "send")).toBeUndefined();
      expect(harness.db.exec("SELECT * FROM do_blob_holds")).toEqual([]);
    }
  );

  it("backs a slow failed job off from the failure time", async () => {
    const harness = setup();
    vi.spyOn(console, "error").mockImplementation(() => {});
    createSubmission(harness, ["one@example.net"]);
    vi.spyOn(harness.context().blobs, "read").mockImplementation(() => {
      harness.clock.now += 10_000;
      return Promise.reject(new Error("R2 unavailable"));
    });
    await runJobs(harness.context());
    expect(job(harness.db, "send")).toMatchObject({
      attempts: 1,
      dueAt: NOW + 10_000 + 60_000,
    });
  });

  it("fails only unsettled recipients when the sender address is removed between slices", async () => {
    const harness = setup();
    const submission = createSubmission(harness, [
      "one@example.net",
      "two@example.net",
    ]);
    harness.send.mockImplementation((_: string, recipient: string) => {
      harness.clock.now += 1000;
      return Promise.resolve({ messageId: providerId(recipient) });
    });
    await runJobs(harness.context());
    await runJobs(
      harness.context({ settings: { ...SETTINGS, addresses: [] } })
    );
    expect(harness.send).toHaveBeenCalledOnce();
    expect(harness.store.getSubmission(submission.id)).toMatchObject({
      deliveryStatus: {
        "one@example.net": {
          delivered: "queued",
          smtpReply: "250 2.0.0 Accepted for delivery",
        },
        "two@example.net": {
          delivered: "no",
          smtpReply: "550 5.7.1 Sender not verified (E_SENDER_NOT_VERIFIED)",
        },
      },
      finalized: true,
      providerIds: { "one@example.net": providerId("one@example.net") },
    });
    expect(job(harness.db, "send")).toBeUndefined();
  });

  it.each([
    [1, 20],
    [1, 50],
    [16, 50],
  ])(
    "slices %i send jobs with %i recipients across alarms sharing one budget",
    async (jobs, recipients) => {
      const harness = setup();
      harness.store.writeSettings({ ...SETTINGS, createdAt: NOW - 8 * DAY });
      vi.spyOn(Date, "now").mockImplementation(() => harness.clock.now);
      for (let index = 0; index < jobs; index += 1) {
        createSubmission(
          harness,
          Array.from(
            { length: recipients },
            (_, recipient) => `j${index}r${recipient}@example.net`
          )
        );
      }
      // Isolate scheduling from the risk ceiling for this intentionally large backlog.
      harness.db.run(
        "UPDATE jobs SET payloadJson = json_set(payloadJson, '$.riskScored', json('true')) WHERE kind = 'send'"
      );
      harness.send.mockImplementation((_: string, recipient: string) => {
        harness.clock.now += 200;
        return Promise.resolve({ messageId: providerId(recipient) });
      });

      await runJobs(harness.context());
      expect(harness.send).toHaveBeenCalledTimes(5);
      expect(harness.clock.now - NOW).toBe(1000);

      const slices: number[] = [5];
      while (job(harness.db, "send") && slices.length < 200) {
        harness.clock.now += 1000;
        const before = harness.send.mock.calls.length;
        // oxlint-disable-next-line no-await-in-loop -- each iteration is a new alarm
        await runJobs(harness.context());
        slices.push(harness.send.mock.calls.length - before);
        expect(harness.context().sendMime.size).toBeLessThanOrEqual(1);
      }
      expect(job(harness.db, "send")).toBeUndefined();
      expect(Math.max(...slices)).toBe(5);
      expect(harness.send).toHaveBeenCalledTimes(jobs * recipients);
      expect(new Set(harness.send.mock.calls.map((call) => call[1])).size).toBe(
        jobs * recipients
      );
    }
  );

  it("shares the deadline across short send jobs and other due jobs", async () => {
    const harness = setup();
    vi.spyOn(Date, "now").mockImplementation(() => harness.clock.now);
    for (let index = 0; index < 8; index += 1) {
      createSubmission(harness, [`one${index}@example.net`]);
    }
    enqueue(harness.db, "vacation prune", NOW);
    harness.send.mockImplementation((_: string, recipient: string) => {
      harness.clock.now += 200;
      return Promise.resolve({ messageId: providerId(recipient) });
    });

    await runJobs(harness.context());

    expect(harness.send).toHaveBeenCalledTimes(5);
    expect(job(harness.db, "vacation prune")?.dueAt).toBe(NOW);
    await runJobs(harness.context());
    expect(harness.send).toHaveBeenCalledTimes(8);
    expect(job(harness.db, "vacation prune")?.dueAt).toBe(NOW + 1600 + DAY);
  });

  it("backs off a run the isolate ended, runs the others, and reports it as failed (ADR 0050)", async () => {
    const harness = setup();
    harness.db.run("DELETE FROM jobs");
    enqueue(harness.db, "backup", NOW - 1);
    enqueue(harness.db, "vacation prune", NOW);
    // The backup never settles: the isolate ends under it, so no catch runs and nothing after it.
    // oxlint-disable-next-line promise/avoid-new -- an R2 call that never settles
    const createMultipartUpload = vi.fn(() => new Promise(() => {}));
    const hanging = { createMultipartUpload } as unknown as R2Bucket;
    const flush = vi.fn(() => Promise.resolve());
    const abandoned = runJobs(harness.context({ bucket: hanging, flush }));
    await vi.waitFor(() => expect(createMultipartUpload).toHaveBeenCalled());
    expect(flush).toHaveBeenCalledTimes(1);
    expect(job(harness.db, "backup")).toMatchObject({
      attempts: 1,
      dueAt: NOW + 60_000,
    });
    expect(job(harness.db, "vacation prune")?.dueAt).toBe(NOW);
    // The next alarm runs the other job; the backup waits out its backoff.
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    const metrics = recordingMetrics();
    await runJobs(harness.context({ metrics }));
    expect(job(harness.db, "vacation prune")?.dueAt).toBe(NOW + DAY);
    expect(job(harness.db, "backup")).toMatchObject({ attempts: 1 });
    expect(logLines(errors)).toEqual([
      expect.objectContaining({ job: "backup", outcome: "jobInterrupted" }),
    ]);
    expect(
      metrics.points.map((point) => `${point.metric}:${point.outcome}`)
    ).toEqual(["jobs:failed", "backups:failed", "jobs:done"]);
    // The abandoned run is never awaited: the isolate that ran it is gone.
    expect(abandoned).toBeInstanceOf(Promise);
  });

  it("a send alone in its alarm always parses: its work and its largest message fit", () => {
    expect(
      JOB_MS * PARSE_BYTES_PER_MS + parseBound(MAX_SEND_SIZE, false)
    ).toBeLessThanOrEqual(parseAllowance().bytes);
  });

  it("a send whose parse the alarm's work cannot take waits in its place (ADR 0050)", async () => {
    const harness = setup();
    harness.db.run("DELETE FROM jobs");
    for (let index = 0; index < 3; index += 1) {
      enqueue(harness.db, FTS_PURGE_JOB, NOW - 10 + index);
    }
    createSubmission(harness, ["late@example.net"]);
    // About 100 KB: a parse bound of some 17 MiB, past what three purges leave.
    harness.blobs.set(
      "bmime-draft-late@example.net",
      encoder.encode(
        `${new TextDecoder().decode(rawMessage())}${"x".repeat(100_000)}\r\n`
      )
    );
    const before = job(harness.db, "send");
    await runJobs(harness.context());
    expect(harness.send).not.toHaveBeenCalled();
    expect(job(harness.db, "send")).toMatchObject({
      attempts: before?.attempts,
      dueAt: before?.dueAt,
    });
    await runJobs(harness.context());
    expect(harness.send).toHaveBeenCalledTimes(1);
  });

  it("runs the jobs one alarm's work allows, the rest due for the next alarm (ADR 0050)", async () => {
    const harness = setup();
    harness.db.run("DELETE FROM jobs");
    // Three full-text purges (95 ms each), a fourth that would pass 330 ms, and a page job (20 ms)
    // that still fits after the third.
    for (let index = 0; index < 4; index += 1) {
      enqueue(harness.db, FTS_PURGE_JOB, NOW - 10 + index);
    }
    enqueue(harness.db, "vacation prune", NOW);
    await runJobs(harness.context());
    const left = () =>
      harness.db.exec<{ kind: string }>("SELECT kind FROM jobs ORDER BY id");
    expect(left()).toEqual([
      { kind: FTS_PURGE_JOB },
      { kind: "vacation prune" },
    ]);
    expect(job(harness.db, FTS_PURGE_JOB)?.dueAt).toBe(NOW - 7);
    const pruned = job(harness.db, "vacation prune")?.dueAt;
    expect(pruned).toBeGreaterThan(NOW);
    // A whole-alarm job runs first and alone: the backup's run, re-armed, leaves the purge due.
    enqueue(harness.db, "backup", NOW - 20);
    await runJobs(harness.context());
    expect(job(harness.db, "backup")?.dueAt).toBeGreaterThan(NOW);
    expect(job(harness.db, FTS_PURGE_JOB)?.dueAt).toBe(NOW - 7);
    await runJobs(harness.context());
    expect(left()).toEqual([{ kind: "vacation prune" }, { kind: "backup" }]);
    expect(job(harness.db, "vacation prune")?.dueAt).toBe(pruned);
  });

  it("forgets expired Sieve duplicate ids in the vacation prune", async () => {
    const harness = setup();
    harness.store.recordDuplicates([
      { expiresAt: NOW, idHash: "expired" },
      { expiresAt: NOW + DAY, idHash: "current" },
    ]);
    enqueue(harness.db, "vacation prune", NOW);
    await runJobs(harness.context());
    expect(harness.db.exec("SELECT idHash FROM sieve_duplicates")).toEqual([
      { idHash: "current" },
    ]);
  });

  it("checkpoints before continuation and preserves per-recipient retry times", async () => {
    const harness = setup();
    vi.spyOn(Date, "now").mockImplementation(() => harness.clock.now);
    const recipients = [
      "retry@example.net",
      "accepted@example.net",
      "last@example.net",
    ];
    const submission = createSubmission(harness, recipients);
    harness.send.mockImplementation((_: string, recipient: string) => {
      harness.clock.now += 500;
      return recipient === recipients[0]
        ? Promise.reject(
            Object.assign(new Error("temporary"), {
              code: "E_RATE_LIMIT_EXCEEDED",
            })
          )
        : Promise.resolve({ messageId: providerId(recipient) });
    });

    await runJobs(harness.context());

    expect(harness.send).toHaveBeenCalledTimes(2);
    expect(job(harness.db, "send")).toMatchObject({
      attempts: 0,
      dueAt: NOW + 1000,
    });
    expect(
      JSON.parse(job(harness.db, "send")?.payloadJson ?? "{}")
    ).toMatchObject({
      attempts: { "accepted@example.net": 1, "retry@example.net": 1 },
      nextAt: { "retry@example.net": NOW + 500 + 60_000 },
      providerIds: {
        "accepted@example.net": providerId("accepted@example.net"),
      },
      recorded: ["accepted@example.net"],
    });
    expect(harness.store.getSubmission(submission.id)?.finalized).toBe(false);

    await runJobs(harness.context());
    expect(harness.send.mock.calls.map((call) => call[1])).toEqual(recipients);
    expect(job(harness.db, "send")?.dueAt).toBe(NOW + 500 + 60_000);
    harness.clock.now = NOW + 500 + 60_000;
    harness.send.mockImplementation((_: string, recipient: string) =>
      Promise.resolve({ messageId: providerId(recipient) })
    );
    await runJobs(harness.context());
    expect(harness.send.mock.calls.map((call) => call[1])).toEqual([
      ...recipients,
      recipients[0],
    ]);
    expect(harness.store.getSubmission(submission.id)?.finalized).toBe(true);
  });

  it("suspends between slices and releases only unaccepted reservations", async () => {
    const harness = setup();
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(Date, "now").mockImplementation(() => harness.clock.now);
    const submission = createSubmission(
      harness,
      ["one@example.net", "two@example.net"],
      {
        onSuccess: true,
        reservationDay: "2026-10-12",
      }
    );
    // Queued behind it: the slice's deadline passes before it runs.
    const untouched = createSubmission(harness, ["three@example.net"], {
      onSuccess: true,
      reservationDay: "2026-10-12",
    });
    harness.send.mockImplementation((_: string, recipient: string) => {
      harness.clock.now += 1000;
      return Promise.resolve({ messageId: providerId(recipient) });
    });
    await runJobs(harness.context());
    expect(harness.send).toHaveBeenCalledOnce();
    expect(harness.store.getSubmission(submission.id)?.finalized).toBe(false);

    suspendSending(harness.db, harness.store, "complaint", harness.clock.now);
    await runJobs(harness.context());

    expect(harness.send).toHaveBeenCalledOnce();
    expect(job(harness.db, "send")).toBeUndefined();
    expect(harness.releaseSends.mock.calls).toEqual([
      [INTERNAL, "example.org", 1, "2026-10-12"],
      [INTERNAL, "example.org", 1, "2026-10-12"],
    ]);
    // A recipient took it, so it cannot be recalled: it ends final, not canceled, and not failed.
    expect(harness.store.getSubmission(submission.id)).toMatchObject({
      failed: false,
      finalized: true,
      providerIds: { "one@example.net": providerId("one@example.net") },
      undoStatus: "final",
    });
    expect(harness.store.getEmail(submission.emailId)?.mailboxIds).toEqual([
      harness.store.mailboxIdByRole("sent"),
    ]);
    // No recipient took this one: canceled, and its draft is back in Drafts.
    expect(harness.store.getSubmission(untouched.id)).toMatchObject({
      failed: false,
      finalized: true,
      providerIds: {},
      undoStatus: "canceled",
    });
    expect(harness.store.getEmail(untouched.emailId)?.mailboxIds).toEqual([
      harness.store.mailboxIdByRole("drafts"),
    ]);
  });

  it("keeps started sends ineligible for undo while a queued send can still be canceled", async () => {
    const harness = setup();
    vi.spyOn(Date, "now").mockImplementation(() => harness.clock.now);
    const started = createSubmission(harness, [
      "one@example.net",
      "two@example.net",
    ]);
    const queued = createSubmission(harness, ["undo@example.net"], {
      onSuccess: true,
    });
    harness.store
      .updateSubmission(started.id, { undoStatus: "pending" })
      .unwrap();
    harness.store
      .updateSubmission(queued.id, { undoStatus: "pending" })
      .unwrap();
    harness.send.mockImplementation((_: string, recipient: string) => {
      harness.clock.now += 1000;
      return Promise.resolve({ messageId: providerId(recipient) });
    });
    await runJobs(harness.context());

    expect(harness.send).toHaveBeenCalledOnce();
    expect(harness.store.cancelSubmission(started.id).isErr()).toBe(true);
    expect(harness.store.cancelSubmission(queued.id).isOk()).toBe(true);
    expect(harness.store.getEmail(queued.emailId)?.mailboxIds).toEqual([
      harness.store.mailboxIdByRole("drafts"),
    ]);
    await runJobs(harness.context());
    expect(harness.send.mock.calls.map((call) => call[1])).toEqual([
      "one@example.net",
      "two@example.net",
    ]);
  });

  it("resumes a failed checkpoint's bookkeeping mid-slice without replaying its acceptance", async () => {
    const harness = setup();
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(Date, "now").mockImplementation(() => harness.clock.now);
    const submission = createSubmission(harness, [
      "one@example.net",
      "two@example.net",
      "three@example.net",
    ]);
    harness.send.mockImplementation((_: string, recipient: string) => {
      harness.clock.now += 1000;
      return Promise.resolve({ messageId: providerId(recipient) });
    });
    failFirstContactWrite(harness);
    await runJobs(harness.context());
    expect(harness.send).toHaveBeenCalledOnce();
    expect(
      harness.store.getSubmission(submission.id)?.providerIds
    ).toHaveProperty("one@example.net");
    expect(harness.store.hasContact("one@example.net")).toBe(false);

    harness.clock.now = job(harness.db, "send")?.dueAt ?? NOW;
    // A fresh Store and job payload, as after eviction; no in-memory recipient state survives.
    const store = new AccountStore(harness.db, {
      now: () => harness.clock.now,
    });
    await runJobs(harness.context({ store }));
    expect(store.hasContact("one@example.net")).toBe(true);
    expect(harness.send.mock.calls.map((call) => call[1])).toEqual([
      "one@example.net",
      "two@example.net",
    ]);
    await runJobs(harness.context({ store }));
    expect(harness.send.mock.calls.map((call) => call[1])).toEqual([
      "one@example.net",
      "two@example.net",
      "three@example.net",
    ]);
    expect(store.getSubmission(submission.id)?.finalized).toBe(true);
  });

  it("counts a run's send attempts as one point per outcome and reply code", async () => {
    const harness = setup();
    createSubmission(harness, [
      "one@example.net",
      "two@example.net",
      "three@example.net",
    ]);
    const metrics = recordingMetrics();

    await runJobs(harness.context({ metrics }));
    await Promise.all(harness.waits);

    expect(harness.send).toHaveBeenCalledTimes(3);
    expect(
      metrics.points.filter((point) => point.metric === "sendAttempts")
    ).toEqual([
      {
        accountId: "account-1",
        count: 3,
        domain: "example.org",
        metric: "sendAttempts",
        outcome: "accepted",
        reason: "250",
      },
    ]);
  });

  it("counts a run whose own bookkeeping write fails as failed, and SQLITE_FULL", async () => {
    const harness = setup();
    harness.bucket.set("acct/account-1/orphan", new Uint8Array(), {
      uploaded: NOW - DAY,
    });
    enqueue(harness.db, "blob reconcile", NOW);
    const run = harness.db.run.bind(harness.db);
    let full = true;
    vi.spyOn(harness.db, "run").mockImplementation((sql, ...params) => {
      // The settle after the run; the failure's own write that follows succeeds.
      if (full && sql.startsWith("UPDATE jobs SET dueAt = ?, attempts = ?")) {
        full = false;
        throw new Error("database or disk is full: SQLITE_FULL");
      }
      return run(sql, ...params);
    });
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
    const metrics = recordingMetrics();

    await runJobs(harness.context({ metrics }));

    expect(
      metrics.points
        .filter((point) => point.metric !== "blobReconcile")
        .map((point) => `${point.metric}:${point.outcome}`)
    ).toEqual(["jobs:failed", "sqliteFull:full"]);
    expect(job(harness.db, "blob reconcile")).toMatchObject({ attempts: 1 });
  });

  it("sends a Submission, checkpoints provider ids, links the provider id and applies onSuccess", async () => {
    const harness = setup();
    const submission = createSubmission(harness, ["one@example.net"], {
      onSuccess: true,
    });
    const metrics = recordingMetrics();

    await runJobs(harness.context({ metrics }));
    await Promise.all(harness.waits);

    expect(harness.send).toHaveBeenCalledTimes(1);
    // The attempt is counted by the sender's Domain and reply code; no address is in it.
    expect(metrics.points).toContainEqual({
      accountId: "account-1",
      count: 1,
      domain: "example.org",
      metric: "sendAttempts",
      outcome: "accepted",
      reason: "250",
    });
    expect(JSON.stringify(metrics.points)).not.toContain("one@example.net");
    expect(harness.store.getSubmission(submission.id)).toMatchObject({
      finalized: true,
      onSuccessApplied: true,
      providerIds: {
        "one@example.net": "<provider-one@mx.example>",
      },
      started: true,
      undoStatus: "final",
    });
    const email = harness.store.getEmail(submission.emailId);
    expect(email).toMatchObject({ keywords: ["$seen"] });
    expect(email?.mailboxIds).toContain(harness.store.mailboxIdByRole("sent"));
    expect(email?.mailboxIds).not.toContain(
      harness.store.mailboxIdByRole("drafts")
    );
    expect(
      harness.db.exec(
        "SELECT messageId, threadId FROM thread_refs WHERE messageId = ?",
        "provider-one@mx.example"
      )
    ).toEqual([
      {
        messageId: "provider-one@mx.example",
        threadId: Number(submission.threadId),
      },
    ]);
    expect(job(harness.db, "send")).toBeUndefined();
    // The outbound record is a durable job, retried until the Directory acknowledges it.
    expect(harness.outbound).not.toHaveBeenCalled();
    vi.spyOn(console, "error").mockImplementation(() => {});
    harness.outbound.mockRejectedValueOnce(new Error("Directory unavailable"));
    harness.clock.now = NOW + 1000;
    await runJobs(harness.context());
    expect(job(harness.db, "record outbound")).toMatchObject({ attempts: 1 });
    harness.clock.now = NOW + 1000 + 60_000;
    await runJobs(harness.context());
    expect(harness.outbound).toHaveBeenCalledTimes(2);
    expect(harness.outbound).toHaveBeenLastCalledWith(INTERNAL, {
      accountId: "account-1",
      providerMessageId: "<provider-one@mx.example>",
      recipient: "one@example.net",
      submissionId: submission.id,
    });
    expect(job(harness.db, "record outbound")).toBeUndefined();
  });

  it("replays an acceptance whose bookkeeping failed after the provider id was saved, without resending", async () => {
    const harness = setup();
    vi.spyOn(console, "error").mockImplementation(() => {});
    const submission = createSubmission(harness, ["one@example.net"]);
    failFirstContactWrite(harness);

    await runJobs(harness.context());
    // The provider id is durable; none of the bookkeeping committed.
    expect(harness.send).toHaveBeenCalledOnce();
    expect(harness.store.getSubmission(submission.id)?.providerIds).toEqual({
      "one@example.net": "<provider-one@mx.example>",
    });
    expect(job(harness.db, "record outbound")).toBeUndefined();
    expect(harness.db.exec("SELECT * FROM contacts")).toEqual([]);

    harness.clock.now = job(harness.db, "send")?.dueAt ?? NOW;
    await runJobs(harness.context());
    expect(harness.send).toHaveBeenCalledOnce();
    expect(harness.store.getSubmission(submission.id)).toMatchObject({
      finalized: true,
    });
    expect(harness.store.hasContact("one@example.net")).toBe(true);
    expect(
      harness.db.exec(
        "SELECT providerId, recipient FROM do_send_events WHERE kind = 'sent'"
      )
    ).toEqual([
      { providerId: "<provider-one@mx.example>", recipient: "one@example.net" },
    ]);
    expect(
      harness.db.exec(
        "SELECT 1 FROM thread_refs WHERE messageId = ?",
        "provider-one@mx.example"
      )
    ).toHaveLength(1);
    expect(
      JSON.parse(job(harness.db, "record outbound")?.payloadJson ?? "{}")
    ).toEqual({
      rows: [
        {
          providerMessageId: "<provider-one@mx.example>",
          recipient: "one@example.net",
          submissionId: submission.id,
        },
      ],
    });
    expect(job(harness.db, "send")).toBeUndefined();
  });

  it("fails a redirect whose body is over the send limit from its head, never reading it whole", async () => {
    const harness = setup();
    const raw = encoder.encode(
      `From: a@example.com\r\nSubject: big\r\n\r\n${"x".repeat(MAX_SEND_SIZE + 1)}`
    );
    const reads = { ranges: 0, whole: 0 };
    const blobs: BlobAccess = {
      read: () => {
        reads.whole += 1;
        return Promise.resolve(raw);
      },
      readRange: (_hash, offset, length) => {
        reads.ranges += 1;
        return Promise.resolve(raw.subarray(offset, offset + length));
      },
      size: () => Promise.resolve(raw.length),
      storeMessage: () => Promise.reject(new Error("not used")),
    };
    enqueue(harness.db, "send", NOW, {
      blobHash: "large",
      kind: "redirect",
      mailFrom: "me@example.org",
      recipients: ["one@example.net"],
      redirectServer: "cubby",
    });
    await runJobs(harness.context({ blobs }));
    expect(harness.send).not.toHaveBeenCalled();
    expect(reads).toEqual({ ranges: 1, whole: 0 });
    // Terminal, as an assembled message over the limit is: no retry, the reservation released.
    expect(job(harness.db, "send")).toBeUndefined();
    expect(job(harness.db, "release reservation")).toBeDefined();
  });

  it("records an unrecorded acceptance when a suspension cancels its send job", async () => {
    const harness = setup();
    vi.spyOn(console, "error").mockImplementation(() => {});
    harness.blobs.set("bredirected", rawMessage("redirected@example.net"));
    enqueue(harness.db, "send", NOW, {
      blobHash: "redirected",
      kind: "redirect",
      mailFrom: "me@example.org",
      recipients: ["one@example.net", "two@example.net"],
      redirectServer: "cubby",
    });
    failFirstContactWrite(harness);
    await runJobs(harness.context());
    expect(harness.send).toHaveBeenCalledOnce();
    expect(job(harness.db, "record outbound")).toBeUndefined();

    cancelPendingSends(harness.db, harness.store, NOW + 1000);
    expect(job(harness.db, "send")).toBeUndefined();
    expect(
      JSON.parse(job(harness.db, "record outbound")?.payloadJson ?? "{}")
    ).toEqual({
      rows: [
        {
          providerMessageId: "<provider-one@mx.example>",
          recipient: "one@example.net",
          submissionId: "",
        },
      ],
    });
  });

  it("history prune drops delivery receipts older than the retry horizon", async () => {
    const harness = setup();
    harness.db.run("DELETE FROM jobs");
    enqueue(harness.db, "history prune", NOW);
    harness.db.run(
      "INSERT INTO do_delivery_receipts (deliveryId, resultJson, at) VALUES ('old', '{}', ?), ('kept', '{}', ?)",
      NOW - DELIVERY_RECEIPT_RETENTION - 1,
      NOW - DELIVERY_RECEIPT_RETENTION
    );
    await runJobs(harness.context());
    expect(
      harness.db.exec("SELECT deliveryId FROM do_delivery_receipts")
    ).toEqual([{ deliveryId: "kept" }]);
  });

  it("queues every accepted recipient of a send in one outbound record job", async () => {
    const harness = setup();
    createSubmission(harness, ["one@example.net", "two@example.net"]);
    await runJobs(harness.context());
    expect(
      harness.db.exec("SELECT 1 FROM jobs WHERE kind = 'record outbound'")
    ).toHaveLength(1);
    harness.clock.now = NOW + 1000;
    await runJobs(harness.context());
    expect(harness.recordOutbounds).toHaveBeenCalledExactlyOnceWith(INTERNAL, [
      expect.objectContaining({ recipient: "one@example.net" }),
      expect.objectContaining({ recipient: "two@example.net" }),
    ]);
    expect(job(harness.db, "record outbound")).toBeUndefined();
  });

  it("posts outbound records 100 at a time and keeps the rows from the first refused chunk on", async () => {
    const harness = setup();
    const rows = Array.from({ length: 250 }, (_, index) => ({
      providerMessageId: `<p${index}@mx.example>`,
      recipient: `r${index}@example.net`,
      submissionId: "",
    }));
    enqueue(harness.db, "record outbound", NOW, { rows });
    vi.spyOn(console, "error").mockImplementation(() => {});
    harness.recordOutbounds
      .mockImplementationOnce(() => Promise.resolve())
      .mockImplementationOnce(() =>
        Promise.reject(new Error("Directory unavailable"))
      );

    await runJobs(harness.context());

    expect(harness.recordOutbounds).toHaveBeenCalledTimes(2);
    expect(
      harness.recordOutbounds.mock.calls.map(
        ([, chunk]) => (chunk as unknown[]).length
      )
    ).toEqual([100, 100]);
    expect(
      JSON.parse(job(harness.db, "record outbound")?.payloadJson ?? "{}")
    ).toEqual({ rows: rows.slice(100) });
  });

  it("records every recipient of Submissions due at once across two slices", async () => {
    const harness = setup();
    const recorded: string[] = [];
    harness.outbound.mockImplementation(
      (_ctx: InternalContext, row: { recipient: string }) => {
        recorded.push(row.recipient);
        return Promise.resolve();
      }
    );
    const recipients = Array.from(
      { length: 20 },
      (_, index) => `slice${index}@example.net`
    );
    for (const recipient of recipients) {
      createSubmission(harness, [recipient]);
    }

    // The first slice's sends append to the record job the first send created, which runs after
    // them in the same or the next slice.
    await runJobs(harness.context());
    harness.clock.now = NOW + 1000;
    await runJobs(harness.context());
    harness.clock.now = NOW + 2000;
    await runJobs(harness.context());

    expect(harness.send).toHaveBeenCalledTimes(20);
    expect(recorded.toSorted()).toEqual(recipients.toSorted());
    expect(job(harness.db, "record outbound")).toBeUndefined();
  });

  it("keeps rows appended to a record job while its post fails", async () => {
    const harness = setup();
    enqueue(harness.db, "record outbound", NOW, {
      rows: [
        {
          providerMessageId: "<early@mx.example>",
          recipient: "early@example.net",
          submissionId: "",
        },
      ],
    });
    vi.spyOn(console, "error").mockImplementation(() => {});
    harness.recordOutbounds.mockImplementationOnce(() => {
      // Stands in for any append between the job's read and its save.
      harness.db.run(
        "UPDATE jobs SET payloadJson = json_set(payloadJson, '$.rows[#]', json(?)) WHERE kind = 'record outbound'",
        JSON.stringify({
          providerMessageId: "<late@mx.example>",
          recipient: "late@example.net",
          submissionId: "",
        })
      );
      return Promise.reject(new Error("Directory unavailable"));
    });

    await runJobs(harness.context());

    expect(
      (
        JSON.parse(job(harness.db, "record outbound")?.payloadJson ?? "{}") as {
          rows: { recipient: string }[];
        }
      ).rows.map((row) => row.recipient)
    ).toEqual(["early@example.net", "late@example.net"]);
  });

  it("backs a failing record job off to at most five minutes, inside the event grace", async () => {
    const harness = setup();
    enqueue(harness.db, "record outbound", NOW, {
      rows: [
        {
          providerMessageId: "<p@mx.example>",
          recipient: "r@example.net",
          submissionId: "",
        },
      ],
    });
    harness.db.run(
      "UPDATE jobs SET attempts = 8 WHERE kind = 'record outbound'"
    );
    vi.spyOn(console, "error").mockImplementation(() => {});
    harness.recordOutbounds.mockRejectedValueOnce(new Error("unavailable"));
    await runJobs(harness.context());
    expect(job(harness.db, "record outbound")).toMatchObject({
      attempts: 9,
      dueAt: NOW + 5 * 60_000,
    });
  });

  it("retries temporary failures without resending accepted or permanent recipients", async () => {
    const harness = setup();
    const submission = createSubmission(harness, [
      "accepted@example.net",
      "permanent@example.net",
      "temporary@example.net",
    ]);
    let temporaryAttempts = 0;
    harness.send.mockImplementation((_: string, recipient: string) => {
      if (recipient === "permanent@example.net") {
        return Promise.reject(
          Object.assign(new Error("permanent"), {
            code: "E_SENDER_NOT_VERIFIED",
          })
        );
      }
      if (recipient === "temporary@example.net" && temporaryAttempts === 0) {
        temporaryAttempts += 1;
        return Promise.reject(
          Object.assign(new Error("temporary"), {
            code: "E_RATE_LIMIT_EXCEEDED",
          })
        );
      }
      return Promise.resolve({ messageId: providerId(recipient) });
    });

    await runJobs(harness.context());
    expect(job(harness.db, "send")).toMatchObject({
      attempts: 0,
      dueAt: NOW + 60_000,
    });
    expect(harness.store.getSubmission(submission.id)).toMatchObject({
      finalized: false,
      providerIds: {
        "accepted@example.net": "<provider-accepted@mx.example>",
      },
    });

    harness.clock.now = NOW + 60_000;
    await runJobs(harness.context());

    expect(harness.send.mock.calls.map((call) => call[1])).toEqual([
      "accepted@example.net",
      "permanent@example.net",
      "temporary@example.net",
      "temporary@example.net",
    ]);
    expect(harness.store.getSubmission(submission.id)).toMatchObject({
      deliveryStatus: {
        "accepted@example.net": expect.objectContaining({
          delivered: "queued",
        }),
        "permanent@example.net": expect.objectContaining({ delivered: "no" }),
        "temporary@example.net": expect.objectContaining({
          delivered: "queued",
        }),
      },
      finalized: true,
    });
  });

  it("persists one outbound risk score across Directory and provider retries", async () => {
    const harness = setup();
    const recipients = Array.from(
      { length: 21 },
      (_, index) => `new-${index}@example.net`
    );
    harness.blobs.set("bsystem", rawMessage("system@example.org"));
    enqueue(harness.db, "send", NOW, {
      blobHash: "system",
      kind: "vacation",
      mailFrom: "me@example.org",
      recipients,
    });
    harness.reserveSends
      .mockImplementationOnce(() =>
        Promise.resolve({
          limit: 100,
          ok: false,
          retryAfter: 2,
          scope: "domain",
        })
      )
      .mockImplementation(() => Promise.resolve({ ok: true }));
    let retryAttempts = 0;
    harness.send.mockImplementation((_: string, recipient: string) => {
      if (recipient === recipients[0] && retryAttempts === 0) {
        retryAttempts += 1;
        return Promise.reject(
          Object.assign(new Error("temporary"), {
            code: "E_RATE_LIMIT_EXCEEDED",
          })
        );
      }
      return Promise.resolve({ messageId: providerId(recipient) });
    });

    await runJobs(harness.context());
    expect(harness.send).not.toHaveBeenCalled();
    expect(harness.store.readOutboundRisk(DAY, NOW)).toBe(0);
    expect(job(harness.db, "send")?.dueAt).toBe(NOW + 2000);

    harness.clock.now = NOW + 2000;
    await runJobs(harness.context());
    const scoredRisk = harness.store.readOutboundRisk(DAY, NOW + 2000);
    expect(scoredRisk).toBe(2);
    expect(
      JSON.parse(job(harness.db, "send")?.payloadJson ?? "{}")
    ).toMatchObject({ reserved: true, riskScored: true });

    harness.clock.now = NOW + 62_000;
    await runJobs(harness.context());
    expect(harness.store.readOutboundRisk(DAY, NOW + 62_000)).toBe(scoredRisk);
    expect(harness.send).toHaveBeenCalledTimes(22);
    expect(harness.reserveSends).toHaveBeenCalledTimes(2);
    expect(job(harness.db, "send")).toBeUndefined();
  });

  it("scores an outgoing message with its ZIP listing, DQS link answers and the Operator's weights", async () => {
    const raw = encoder.encode(
      [
        "From: me@example.org",
        "To: recipient@example.net",
        "Message-ID: <zip@example.org>",
        "Date: Tue, 13 Oct 2026 12:00:00 +0000",
        "Subject: files",
        "MIME-Version: 1.0",
        'Content-Type: multipart/mixed; boundary="b"',
        "",
        "--b",
        "Content-Type: text/plain; charset=utf-8",
        "",
        "See https://www.bad-shop.com/offer",
        "--b",
        'Content-Type: application/zip; name="files.zip"',
        "Content-Transfer-Encoding: base64",
        'Content-Disposition: attachment; filename="files.zip"',
        "",
        mimeBase64(buildZip(["readme.txt", "invoice.pdf.scr"])),
        "--b--",
        "",
      ].join("\r\n")
    );
    const run = async (weights?: AccountSettings["spamWeights"]) => {
      const harness = setup();
      harness.blobs.set("bsystem", raw);
      enqueue(harness.db, "send", NOW, {
        blobHash: "system",
        kind: "vacation",
        mailFrom: "me@example.org",
        recipients: ["friend@example.net"],
      });
      const asked: string[][] = [];
      await runJobs(
        harness.context({
          dqs: (domains) => {
            asked.push([...domains]);
            return Promise.resolve(
              domains.map((domain) => ({
                domain,
                result: domain === "bad-shop.com" ? "listed" : "clean",
              }))
            );
          },
          settings: {
            ...SETTINGS,
            ...(weights ? { spamWeights: weights } : {}),
          },
        })
      );
      expect(asked).toEqual([["bad-shop.com"]]);
      return harness.store.readOutboundRisk(DAY, NOW);
    };
    // The executable in the archive (3) and the DQS hit (3) score 6: 2 points above 4.
    expect(await run()).toBe(2);
    expect(await run({ dqsHit: 5 })).toBe(4);
  });

  it("finalizes a Submission with permanent failures when its sending domain is removed", async () => {
    const harness = setup();
    const submission = createSubmission(
      harness,
      ["one@example.net", "two@example.net"],
      { onSuccess: true }
    );

    await runJobs(
      harness.context({ settings: { ...SETTINGS, sendingDomains: [] } })
    );

    expect(harness.send).not.toHaveBeenCalled();
    expect(harness.store.getSubmission(submission.id)).toMatchObject({
      deliveryStatus: {
        "one@example.net": {
          delivered: "no",
          smtpReply: "550 5.7.1 Sender not verified (E_SENDER_NOT_VERIFIED)",
        },
        "two@example.net": {
          delivered: "no",
          smtpReply: "550 5.7.1 Sender not verified (E_SENDER_NOT_VERIFIED)",
        },
      },
      finalized: true,
      onSuccessApplied: false,
      started: true,
    });
    expect(harness.store.getEmail(submission.emailId)?.keywords).toContain(
      "$draft"
    );
    expect(job(harness.db, "send")).toBeUndefined();
  });

  describe("a draft onSuccessDestroyEmail removed", () => {
    it("is stored again when a final send fails for every recipient", async () => {
      const harness = setup();
      const logged = vi.spyOn(console, "log").mockImplementation(() => {});
      const submission = createSubmission(harness, ["gone@example.net"], {
        destroy: true,
      });
      keepDraft(harness, ["gone@example.net"]);
      expect(harness.store.getEmail(submission.emailId)).toBeNull();
      harness.send.mockRejectedValue(
        Object.assign(new Error("suppressed"), {
          code: "E_RECIPIENT_SUPPRESSED",
        })
      );

      await runJobs(harness.context({ blobs: writable(harness) }));
      expect(harness.store.getSubmission(submission.id)).toMatchObject({
        finalized: true,
      });
      expect(job(harness.db, "restore draft")).toBeDefined();
      await runJobs(harness.context({ blobs: writable(harness) }));

      expect(job(harness.db, "restore draft")).toBeUndefined();
      const [restored] = drafts(harness);
      expect(restored).toMatchObject({
        keywords: ["$draft"],
        receivedAt: new Date(NOW).toISOString(),
      });
      expect(restored?.id).not.toBe(submission.emailId);
      expect(logLines(logged)).toContainEqual(
        expect.objectContaining({
          accountId: "account-1",
          emailId: submission.emailId,
          event: "submission.undoRestoredDraft",
          restoredId: restored?.id,
          submissionId: submission.id,
        })
      );
    });

    it("is stored again when a suspension cancels the send", async () => {
      const harness = setup();
      vi.spyOn(console, "log").mockImplementation(() => {});
      const submission = createSubmission(harness, ["held@example.net"], {
        destroy: true,
      });
      keepDraft(harness, ["held@example.net"]);

      cancelPendingSends(harness.db, harness.store, NOW);
      expect(harness.store.getSubmission(submission.id)).toMatchObject({
        undoStatus: "canceled",
      });
      await runJobs(harness.context({ blobs: writable(harness) }));

      expect(harness.send).not.toHaveBeenCalled();
      expect(drafts(harness)).toEqual([
        expect.objectContaining({ keywords: ["$draft"] }),
      ]);
    });

    it("is logged as lost when its message cannot be read", async () => {
      const harness = setup();
      const warned = vi.spyOn(console, "warn").mockImplementation(() => {});
      const submission = createSubmission(harness, ["lost@example.net"], {
        destroy: true,
      });

      cancelPendingSends(harness.db, harness.store, NOW);
      await runJobs(harness.context({ blobs: writable(harness) }));

      expect(job(harness.db, "restore draft")).toBeUndefined();
      expect(drafts(harness)).toEqual([]);
      expect(logLines(warned)).toContainEqual(
        expect.objectContaining({
          accountId: "account-1",
          emailId: submission.emailId,
          error: "blobNotFound",
          event: "submission.undoLostDraft",
          submissionId: submission.id,
        })
      );
    });
  });

  it("refuses a Submission whose sender is no longer an Address of the Account and releases its reservation", async () => {
    const harness = setup();
    const submission = createSubmission(harness, ["one@example.net"], {
      reservationDay: "2026-10-12",
    });

    await runJobs(
      harness.context({
        settings: { ...SETTINGS, addresses: ["other@example.org"] },
      })
    );

    expect(harness.send).not.toHaveBeenCalled();
    expect(harness.store.getSubmission(submission.id)).toMatchObject({
      deliveryStatus: {
        "one@example.net": {
          delivered: "no",
          smtpReply: "550 5.7.1 Sender not verified (E_SENDER_NOT_VERIFIED)",
        },
      },
      finalized: true,
    });
    harness.clock.now = NOW + 1000;
    await runJobs(harness.context());
    expect(harness.releaseSends).toHaveBeenCalledExactlyOnceWith(
      INTERNAL,
      "example.org",
      1,
      "2026-10-12"
    );
    expect(
      harness.store.getSubmission(submission.id)?.reservationReleased
    ).toBe(true);
  });

  it.each(["vacation", "redirect"] as const)(
    "refuses a %s whose sender is not an Address of the Account, before reserving",
    async (kind) => {
      const harness = setup();
      vi.spyOn(console, "error").mockImplementation(() => {});
      harness.blobs.set("bredirected", rawMessage("redirected@example.net"));
      enqueue(harness.db, "send", NOW, {
        kind,
        mailFrom: "ceo@example.org",
        recipients: ["one@example.net"],
        ...(kind === "redirect"
          ? { blobHash: "redirected", redirectServer: "cubby" }
          : {
              email: {
                bodyValues: { text: { value: "Away" } },
                from: [{ email: "ceo@example.org" }],
                subject: "Away",
                textBody: [{ partId: "text", type: "text/plain" }],
                to: [{ email: "one@example.net" }],
              },
            }),
      });
      await runJobs(harness.context());
      expect(harness.send).not.toHaveBeenCalled();
      expect(harness.reserveSends).not.toHaveBeenCalled();
      expect(job(harness.db, "send")).toBeUndefined();
      expect(job(harness.db, "release reservation")).toBeUndefined();
    }
  );

  it("sends from a +tag of an Account Address", async () => {
    const harness = setup();
    createSubmission(harness, ["one@example.net"], {
      mailFrom: "Me+news@example.org",
    });
    await runJobs(harness.context());
    expect(harness.send).toHaveBeenCalledOnce();
  });

  it("skips a locally suppressed recipient without extending the suppression or counting a rejection", async () => {
    const harness = setup();
    harness.store.suppressRecipient(
      "soft@example.net",
      "E_RECIPIENT_SUPPRESSED",
      NOW + DAY
    );
    const submission = createSubmission(
      harness,
      ["soft@example.net", "ok@example.net"],
      { reservationDay: "2026-10-13" }
    );

    await runJobs(harness.context());

    expect(harness.send.mock.calls.map((call) => call[1])).toEqual([
      "ok@example.net",
    ]);
    expect(
      harness.store.getSuppressedRecipient("soft@example.net")?.until
    ).toBe(NOW + DAY);
    expect(
      harness.db.exec("SELECT * FROM do_send_events WHERE kind <> 'sent'")
    ).toEqual([]);
    harness.clock.now = NOW + 1000;
    await runJobs(harness.context());
    expect(harness.releaseSends).toHaveBeenCalledExactlyOnceWith(
      INTERNAL,
      "example.org",
      1,
      "2026-10-13"
    );
    expect(harness.store.getSubmission(submission.id)).toMatchObject({
      finalized: true,
      reservationReleased: true,
    });
  });

  describe("the outbound sandbox", () => {
    it("refuses a recipient outside the Directory's Domains before any send and sends the rest", async () => {
      const harness = setup();
      const sandboxDomains = vi.fn(() =>
        Promise.resolve(["example.org", "Staging.Example"])
      );
      const submission = createSubmission(
        harness,
        ["far@example.com", "sub@mail.staging.example", "near@STAGING.example"],
        { reservationDay: "2026-10-13" }
      );

      await runJobs(harness.context({ sandboxDomains }));

      expect(sandboxDomains).toHaveBeenCalledExactlyOnceWith();
      expect(harness.send.mock.calls.map((call) => call[1])).toEqual([
        "near@staging.example",
      ]);
      expect(harness.store.getSubmission(submission.id)).toMatchObject({
        deliveryStatus: {
          "far@example.com": {
            delivered: "no",
            smtpReply:
              "550 5.7.1 Recipient outside the outbound sandbox (E_RECIPIENT_OUTSIDE_SANDBOX)",
          },
          "near@staging.example": {
            delivered: "queued",
            smtpReply: "250 2.0.0 Accepted for delivery",
          },
          // A subdomain of a Domain is another domain.
          "sub@mail.staging.example": {
            delivered: "no",
            smtpReply:
              "550 5.7.1 Recipient outside the outbound sandbox (E_RECIPIENT_OUTSIDE_SANDBOX)",
          },
        },
      });
      // A local refusal is not a provider outcome: no suppression, no rejection counted.
      expect(
        harness.store.getSuppressedRecipient("far@example.com")
      ).toBeNull();
      expect(
        harness.db.exec("SELECT * FROM do_send_events WHERE kind <> 'sent'")
      ).toEqual([]);
    });

    it("also sends to the test allowlist's exact addresses and refuses the rest", async () => {
      const harness = setup();
      const submission = createSubmission(harness, [
        "Tester@Gmail.example",
        "other@gmail.example",
      ]);

      await runJobs(
        harness.context({
          sandboxAddresses: new Set(["tester@gmail.example"]),
          sandboxDomains: () => Promise.resolve(["example.org"]),
        })
      );

      expect(harness.send.mock.calls.map((call) => call[1])).toEqual([
        "tester@gmail.example",
      ]);
      expect(harness.store.getSubmission(submission.id)).toMatchObject({
        deliveryStatus: {
          "other@gmail.example": {
            delivered: "no",
            smtpReply:
              "550 5.7.1 Recipient outside the outbound sandbox (E_RECIPIENT_OUTSIDE_SANDBOX)",
          },
          "tester@gmail.example": { delivered: "queued" },
        },
      });
    });

    it("takes back the onSuccess update when it refuses every recipient", async () => {
      const harness = setup();
      const submission = createSubmission(harness, ["far@example.com"], {
        onSuccess: true,
      });

      await runJobs(
        harness.context({
          sandboxDomains: () => Promise.resolve(["example.org"]),
        })
      );

      expect(harness.send).not.toHaveBeenCalled();
      expect(harness.store.getSubmission(submission.id)).toMatchObject({
        deliveryStatus: {
          "far@example.com": {
            delivered: "no",
            smtpReply:
              "550 5.7.1 Recipient outside the outbound sandbox (E_RECIPIENT_OUTSIDE_SANDBOX)",
          },
        },
        finalized: true,
      });
      expect(harness.store.getEmail(submission.emailId)?.keywords).toContain(
        "$draft"
      );
      expect(job(harness.db, "send")).toBeUndefined();
    });

    it("sets scheduleStatus 5.3 on an invitee whose iMIP it refuses", async () => {
      const harness = setup();
      const id = invite(harness, {
        far: "far@example.com",
        near: "near@example.org",
      });
      const state = harness.store.changePosition("CalendarEvent").unwrap();

      await runJobs(
        harness.context({
          sandboxDomains: () => Promise.resolve(["example.org"]),
        })
      );

      expect(harness.send.mock.calls.map((call) => call[1])).toEqual([
        "near@example.org",
      ]);
      const participants = participantsOf(harness, id);
      expect(participants.far?.scheduleStatus).toEqual(["5.3"]);
      expect(participants.near?.scheduleStatus).toBeUndefined();
      expect(
        harness.store.changePosition("CalendarEvent").unwrap()
      ).not.toEqual(state);
    });

    it("sets scheduleStatus on a refused invitee in the overrides that hold it whole", async () => {
      const harness = setup();
      const far = {
        "@type": "Participant",
        calendarAddress: "mailto:far@example.com",
        roles: { attendee: true, optional: true },
      };
      const id = invite(
        harness,
        { far: "far@example.com" },
        {
          recurrenceOverrides: {
            "2026-11-09T10:00:00": { "participants/far": far },
            "2026-11-16T10:00:00": { participants: { far } },
          },
          recurrenceRule: { "@type": "RecurrenceRule", frequency: "weekly" },
        }
      );

      await runJobs(
        harness.context({
          sandboxDomains: () => Promise.resolve(["example.org"]),
        })
      );

      const refused = { ...far, scheduleStatus: ["5.3"] };
      expect(
        harness.store.getEvents([id], { owner: true }).get(id)?.event
      ).toMatchObject({
        participants: { far: { scheduleStatus: ["5.3"] } },
        recurrenceOverrides: {
          "2026-11-09T10:00:00": { "participants/far": refused },
          "2026-11-16T10:00:00": { participants: { far: refused } },
        },
      });
    });

    it("marks a sandbox refusal an earlier run recorded but never marked", async () => {
      const harness = setup();
      const id = invite(harness, {
        far: "far@example.com",
        near: "near@example.org",
      });
      // Run 1 checkpointed far's refusal, then the Account reset before it marked the event.
      const [row] = harness.db.exec<{ id: number; payloadJson: string }>(
        "SELECT id, payloadJson FROM jobs WHERE kind = 'send'"
      );
      harness.db.run(
        "UPDATE jobs SET payloadJson = ? WHERE id = ?",
        JSON.stringify({
          ...JSON.parse(row?.payloadJson ?? "{}"),
          statuses: {
            "far@example.com": {
              delivered: "no",
              displayed: "unknown",
              smtpReply:
                "550 5.7.1 Recipient outside the outbound sandbox (E_RECIPIENT_OUTSIDE_SANDBOX)",
            },
          },
        }),
        row?.id ?? null
      );

      await runJobs(
        harness.context({
          sandboxDomains: () => Promise.resolve(["example.org"]),
        })
      );

      expect(harness.send.mock.calls.map((call) => call[1])).toEqual([
        "near@example.org",
      ]);
      expect(participantsOf(harness, id).far?.scheduleStatus).toEqual(["5.3"]);
    });

    it("sets scheduleStatus only on the iMIP recipients this run refuses", async () => {
      const harness = setup();
      const id = invite(harness, {
        late: "late@example.com",
        sent: "sent@example.com",
      });
      harness.send.mockImplementation((_: string, recipient: string) =>
        recipient === "late@example.com"
          ? Promise.reject(
              Object.assign(new Error("busy"), {
                code: "E_RATE_LIMIT_EXCEEDED",
              })
            )
          : Promise.resolve({ messageId: providerId(recipient) })
      );
      await runJobs(harness.context());
      harness.clock.now = NOW + HOUR;

      await runJobs(
        harness.context({
          sandboxDomains: () => Promise.resolve(["example.org"]),
        })
      );

      const participants = participantsOf(harness, id);
      expect(participants.late?.scheduleStatus).toEqual(["5.3"]);
      expect(participants.sent?.scheduleStatus).toBeUndefined();
    });

    it("sends nothing while the Directory cannot name its Domains, and keeps the job", async () => {
      const harness = setup();
      vi.spyOn(console, "error").mockImplementation(() => {});
      vi.spyOn(console, "warn").mockImplementation(() => {});
      const submission = createSubmission(harness, ["near@example.org"]);

      await runJobs(
        harness.context({
          sandboxDomains: () => Promise.reject(new Error("directory down")),
        })
      );

      expect(harness.send).not.toHaveBeenCalled();
      expect(job(harness.db, "send")).toBeDefined();
      expect(harness.store.getSubmission(submission.id)).toMatchObject({
        deliveryStatus: {},
        finalized: false,
      });
    });

    it("is off without sandboxDomains: every recipient is sent", async () => {
      const harness = setup();
      createSubmission(harness, ["far@example.com"]);
      await runJobs(harness.context());
      expect(harness.send.mock.calls.map((call) => call[1])).toEqual([
        "far@example.com",
      ]);
    });
  });

  it("fails only unsettled recipients and keeps an accepted one's status", async () => {
    const harness = setup();
    const submission = createSubmission(
      harness,
      ["accepted@example.net", "temporary@example.net"],
      { onSuccess: true }
    );
    harness.send.mockImplementation((_: string, recipient: string) =>
      recipient === "temporary@example.net"
        ? Promise.reject(
            Object.assign(new Error("temporary"), {
              code: "E_RATE_LIMIT_EXCEEDED",
            })
          )
        : Promise.resolve({ messageId: providerId(recipient) })
    );
    await runJobs(harness.context());
    harness.clock.now = NOW + 60_000;
    await runJobs(
      harness.context({ settings: { ...SETTINGS, sendingDomains: [] } })
    );

    expect(harness.store.getSubmission(submission.id)).toMatchObject({
      deliveryStatus: {
        "accepted@example.net": { delivered: "queued" },
        "temporary@example.net": {
          delivered: "no",
          smtpReply: "550 5.7.1 Sender not verified (E_SENDER_NOT_VERIFIED)",
        },
      },
      finalized: true,
      onSuccessApplied: true,
    });
  });

  it("retries a missing send MIME on the send schedule, then fails the Submission", async () => {
    const harness = setup();
    const submission = createSubmission(harness, ["one@example.net"]);
    harness.blobs.clear();
    vi.spyOn(console, "error").mockImplementation(() => {});
    const delays: number[] = [];
    for (let run = 0; run < 6; run += 1) {
      const before = harness.clock.now;
      // oxlint-disable-next-line no-await-in-loop -- each run models the next alarm
      await runJobs(harness.context());
      const due = job(harness.db, "send")?.dueAt;
      if (due !== undefined) {
        delays.push(due - before);
        harness.clock.now = due;
      }
    }
    expect(delays).toEqual([60_000, 300_000, 1_800_000, 7_200_000, 21_600_000]);
    expect(job(harness.db, "send")).toBeUndefined();
    expect(harness.send).not.toHaveBeenCalled();
    expect(harness.store.getSubmission(submission.id)).toMatchObject({
      deliveryStatus: {
        "one@example.net": {
          delivered: "no",
          smtpReply:
            "554 5.3.0 Sending provider error (E_INTERNAL_SERVER_ERROR)",
        },
      },
      finalized: true,
    });
  });

  it("caps a Directory retryAfter at six hours", async () => {
    const harness = setup();
    harness.blobs.set("bsystem", rawMessage("system@example.org"));
    enqueue(harness.db, "send", NOW, {
      blobHash: "system",
      kind: "vacation",
      mailFrom: "me@example.org",
      recipients: ["one@example.net"],
    });
    harness.reserveSends.mockImplementation(() =>
      Promise.resolve({
        limit: 1,
        ok: false,
        retryAfter: 10 * 86_400,
        scope: "server",
      })
    );
    await runJobs(harness.context());
    expect(job(harness.db, "send")?.dueAt).toBe(NOW + 6 * HOUR);
  });

  it("matches event recipients case-insensitively against stored provider ids", async () => {
    const harness = setup();
    const submission = createSubmission(harness, ["mixed@example.net"]);
    await runJobs(harness.context());
    harness.store
      .updateSubmission(submission.id, {
        providerIds: { "Mixed@Example.NET": providerId("mixed@example.net") },
      })
      .unwrap();
    updateSendEvent(
      harness.db,
      harness.store,
      {
        at: NOW + 1000,
        detail: null,
        kind: "delivered",
        providerMessageId: providerId("mixed@example.net"),
        recipient: "MIXED@example.net",
      },
      submission.id
    );
    expect(
      harness.store.getSubmission(submission.id)?.deliveryStatus[
        "Mixed@Example.NET"
      ]
    ).toMatchObject({ delivered: "yes" });
  });

  it.each([
    ["bounced", "5.2"],
    ["rejected", "5.3"],
    ["failed", "5.1"],
  ] as const)(
    "sets scheduleStatus on an invitee whose accepted iMIP is %s later: %s",
    async (kind, status) => {
      const harness = setup();
      const id = invite(harness, {
        far: "far@example.com",
        near: "near@example.net",
      });
      await runJobs(harness.context());
      expect(job(harness.db, "send")).toBeUndefined();
      const state = harness.store.changePosition("CalendarEvent").unwrap();

      updateSendEvent(
        harness.db,
        harness.store,
        {
          at: NOW + 1000,
          detail: null,
          kind,
          providerMessageId: providerId("far@example.com"),
          recipient: "Far@Example.com",
        },
        ""
      );

      const participants = participantsOf(harness, id);
      expect(participants.far?.scheduleStatus).toEqual([status]);
      expect(participants.near?.scheduleStatus).toBeUndefined();
      expect(
        harness.store.changePosition("CalendarEvent").unwrap()
      ).not.toEqual(state);
    }
  );

  it("still applies a bounce whose scheduleStatus write the store refuses", async () => {
    const harness = setup();
    const id = invite(harness, { far: "far@example.com" });
    await runJobs(harness.context());
    harness.store.writeSettings({
      ...harness.store.settings(),
      quotaSoftBytes: 0,
    });
    const state = harness.store.changePosition("CalendarEvent").unwrap();
    const risk = harness.store.readOutboundRisk(DAY, NOW + 1000);

    updateSendEvent(
      harness.db,
      harness.store,
      {
        at: NOW + 1000,
        detail: null,
        kind: "bounced",
        providerMessageId: providerId("far@example.com"),
        recipient: "far@example.com",
      },
      ""
    );

    expect(participantsOf(harness, id).far?.scheduleStatus).toBeUndefined();
    expect(harness.store.changePosition("CalendarEvent").unwrap()).toEqual(
      state
    );
    expect(harness.store.readOutboundRisk(DAY, NOW + 1000)).toBe(risk + 3);
    expect(
      harness.db.exec(
        "SELECT recipient FROM do_send_events WHERE providerId = ? AND kind = 'bounced'",
        providerId("far@example.com")
      )
    ).toEqual([{ recipient: "far@example.com" }]);
  });

  it("leaves calendars alone when a normal email bounces", async () => {
    const harness = setup();
    const id = invite(harness, { far: "far@example.com" });
    harness.db.run("DELETE FROM jobs WHERE kind = 'send'");
    const submission = createSubmission(harness, ["far@example.com"]);
    await runJobs(harness.context());
    const state = harness.store.changePosition("CalendarEvent").unwrap();

    updateSendEvent(
      harness.db,
      harness.store,
      {
        at: NOW + 1000,
        detail: null,
        kind: "bounced",
        providerMessageId: providerId("far@example.com"),
        recipient: "far@example.com",
      },
      submission.id
    );

    expect(harness.store.getSubmission(submission.id)).toMatchObject({
      deliveryStatus: { "far@example.com": { delivered: "no" } },
    });
    expect(participantsOf(harness, id).far?.scheduleStatus).toBeUndefined();
    expect(harness.store.changePosition("CalendarEvent").unwrap()).toEqual(
      state
    );
  });

  it("applies a complaint's suppression, risk and suspension after the Submission is destroyed", async () => {
    const harness = setup();
    const submission = createSubmission(harness, ["victim@example.net"]);
    await runJobs(harness.context());
    harness.store.destroySubmission(submission.id).unwrap();
    vi.spyOn(console, "error").mockImplementation(() => {});

    updateSendEvent(
      harness.db,
      harness.store,
      {
        at: NOW + 1000,
        detail: null,
        kind: "complaint",
        providerMessageId: providerId("victim@example.net"),
        recipient: "Victim@Example.net",
      },
      submission.id
    );

    expect(
      harness.store.getSuppressedRecipient("victim@example.net")
    ).toMatchObject({ reason: "complaint", until: null });
    expect(harness.store.readOutboundRisk(DAY, NOW + 1000)).toBe(10);
    expect(harness.store.settings().sendingSuspended).toBe(true);
  });

  it("suspension cancels pending sends, releases unsent reservations and reports until acknowledged", async () => {
    const harness = setup();
    const consoleError = vi
      .spyOn(console, "error")
      .mockImplementation(() => {});
    const complained = createSubmission(harness, ["complainer@example.net"]);
    await runJobs(harness.context());
    const pending = createSubmission(
      harness,
      ["accepted@example.net", "waiting@example.net"],
      { reservationDay: "2026-10-12" }
    );
    harness.send.mockImplementation((_: string, recipient: string) =>
      recipient === "waiting@example.net"
        ? Promise.reject(
            Object.assign(new Error("temporary"), {
              code: "E_RATE_LIMIT_EXCEEDED",
            })
          )
        : Promise.resolve({ messageId: providerId(recipient) })
    );
    await runJobs(harness.context());
    expect(job(harness.db, "send")).toBeDefined();

    updateSendEvent(
      harness.db,
      harness.store,
      {
        at: NOW + 1000,
        detail: null,
        kind: "complaint",
        providerMessageId: providerId("complainer@example.net"),
        recipient: "complainer@example.net",
      },
      complained.id
    );

    expect(job(harness.db, "send")).toBeUndefined();
    expect(harness.store.getSubmission(pending.id)).toMatchObject({
      reservationReleased: false,
      undoStatus: "final",
    });
    expect(consoleError).toHaveBeenCalledWith(
      JSON.stringify({
        accountId: "account-1",
        outcome: "sendingSuspended",
        trigger: "complaint",
      })
    );
    harness.reportSuspension.mockImplementationOnce(() =>
      Promise.reject(new Error("Directory unavailable"))
    );
    harness.clock.now = NOW + 1000;
    await runJobs(harness.context());

    expect(harness.releaseSends).toHaveBeenCalledWith(
      INTERNAL,
      "example.org",
      1,
      "2026-10-12"
    );
    expect(harness.store.getSubmission(pending.id)?.reservationReleased).toBe(
      true
    );
    expect(harness.reportSuspension).toHaveBeenCalledWith(
      INTERNAL,
      "account-1",
      "complaint"
    );
    expect(job(harness.db, "report suspension")).toMatchObject({
      attempts: 1,
    });
    harness.clock.now = NOW + 1000 + 60_000;
    await runJobs(harness.context());
    expect(harness.reportSuspension).toHaveBeenCalledTimes(2);
    expect(job(harness.db, "report suspension")).toBeUndefined();
    expect(job(harness.db, "release reservation")).toBeUndefined();
  });

  it("keeps the local suspension latch until the Directory's unsuspend sequence moves", () => {
    const harness = setup();
    vi.spyOn(console, "error").mockImplementation(() => {});
    expect(
      mergeSuspension(harness.db, { ...SETTINGS, unsuspendSeq: 3 }, NOW)
        .sendingSuspended
    ).toBe(false);
    suspendSending(harness.db, harness.store, "outboundRisk", NOW);
    // A stale snapshot, and a repeat of the recorded sequence, keep the latch.
    expect(mergeSuspension(harness.db, SETTINGS, NOW).sendingSuspended).toBe(
      true
    );
    expect(
      mergeSuspension(harness.db, { ...SETTINGS, unsuspendSeq: 3 }, NOW)
        .sendingSuspended
    ).toBe(true);
    expect(job(harness.db, "report suspension")).toBeDefined();
    // An Operator unsuspend clears it, with any report still queued from before.
    expect(
      mergeSuspension(harness.db, { ...SETTINGS, unsuspendSeq: 4 }, NOW)
        .sendingSuspended
    ).toBe(false);
    expect(job(harness.db, "report suspension")).toBeUndefined();
    // A Directory-side suspension is honoured without a latch.
    expect(
      mergeSuspension(
        harness.db,
        {
          ...SETTINGS,
          sendingSuspended: true,
          unsuspendSeq: 4,
        },
        NOW
      ).sendingSuspended
    ).toBe(true);
    expect(mergeSuspension(harness.db, SETTINGS, NOW).sendingSuspended).toBe(
      false
    );
  });

  it("an unsuspend is not undone by the events that caused the suspension, but a new complaint latches again", async () => {
    const harness = setup();
    vi.spyOn(console, "error").mockImplementation(() => {});
    mergeSuspension(harness.db, { ...SETTINGS, unsuspendSeq: 1 }, NOW);
    const first = createSubmission(harness, [
      "victim@example.net",
      "bystander@example.net",
    ]);
    await runJobs(harness.context());
    updateSendEvent(
      harness.db,
      harness.store,
      complaintEvent("victim@example.net", NOW + 1000),
      first.id
    );
    expect(suspensionLatched(harness.db)).toBe(true);

    harness.clock.now = NOW + 2 * HOUR;
    harness.store.writeSettings(
      mergeSuspension(
        harness.db,
        { ...SETTINGS, unsuspendSeq: 2 },
        harness.clock.now
      )
    );
    expect(suspensionLatched(harness.db)).toBe(false);
    const second = createSubmission(harness, ["fresh@example.net"]);
    await runJobs(harness.context());
    expect(harness.send).toHaveBeenLastCalledWith(
      "me@example.org",
      "fresh@example.net",
      expect.any(Uint8Array)
    );
    expect(suspensionLatched(harness.db)).toBe(false);
    // A late event dated before the unsuspend (a distinct one, not a repeat the event table ignores)
    // still suppresses, but does not latch.
    updateSendEvent(
      harness.db,
      harness.store,
      complaintEvent("bystander@example.net", NOW + 2000),
      first.id
    );
    expect(
      harness.db.exec(
        "SELECT recipient FROM do_send_events WHERE kind = 'complaint' ORDER BY recipient"
      )
    ).toEqual([
      { recipient: "bystander@example.net" },
      { recipient: "victim@example.net" },
    ]);
    expect(
      harness.store.getSuppressedRecipient("bystander@example.net")
    ).toMatchObject({ reason: "complaint" });
    expect(suspensionLatched(harness.db)).toBe(false);

    updateSendEvent(
      harness.db,
      harness.store,
      complaintEvent("fresh@example.net", harness.clock.now + 1000),
      second.id
    );
    expect(suspensionLatched(harness.db)).toBe(true);
  });

  it("an unsuspend wipes the outbound risk that caused the suspension", () => {
    const harness = setup();
    vi.spyOn(console, "error").mockImplementation(() => {});
    mergeSuspension(harness.db, { ...SETTINGS, unsuspendSeq: 1 }, NOW);
    harness.store.addOutboundRisk(31, NOW);
    updateSendEvent(
      harness.db,
      harness.store,
      {
        at: NOW,
        detail: null,
        kind: "delivered",
        providerMessageId: "<risk@mx.example>",
        recipient: "risk@example.net",
      },
      ""
    );
    expect(
      JSON.parse(job(harness.db, "report suspension")?.payloadJson ?? "{}")
    ).toMatchObject({ trigger: "outboundRisk" });
    expect(suspensionLatched(harness.db)).toBe(true);

    mergeSuspension(harness.db, { ...SETTINGS, unsuspendSeq: 2 }, NOW + HOUR);
    expect(suspensionLatched(harness.db)).toBe(false);
    expect(harness.store.readOutboundRisk(DAY, NOW + HOUR)).toBe(0);
    expect(harness.db.exec("SELECT * FROM outbound_risk")).toEqual([]);
    // Nothing left to raise it again: the next event evaluates a clean window.
    updateSendEvent(
      harness.db,
      harness.store,
      {
        at: NOW + HOUR + 1000,
        detail: null,
        kind: "delivered",
        providerMessageId: "<risk@mx.example>",
        recipient: "other@example.net",
      },
      ""
    );
    expect(suspensionLatched(harness.db)).toBe(false);
  });

  it("after an unsuspend, the bounce rate counts only bounces of sends made since", async () => {
    const harness = setup();
    vi.spyOn(console, "error").mockImplementation(() => {});
    mergeSuspension(harness.db, { ...SETTINGS, unsuspendSeq: 1 }, NOW);
    const bounce = (recipient: string, at: number) =>
      updateSendEvent(
        harness.db,
        harness.store,
        {
          at,
          detail: null,
          kind: "bounced",
          providerMessageId: providerId(recipient),
          recipient,
        },
        ""
      );
    const old = Array.from({ length: 5 }, (_, i) => `old${i}@example.net`);
    createSubmission(harness, old);
    await runJobs(harness.context());
    suspendSending(harness.db, harness.store, "complaint", NOW);
    harness.clock.now = NOW + HOUR;
    harness.store.writeSettings(
      mergeSuspension(
        harness.db,
        { ...SETTINGS, unsuspendSeq: 2 },
        harness.clock.now
      )
    );
    expect(suspensionLatched(harness.db)).toBe(false);
    harness.clock.now = NOW + HOUR + 1000;
    const fresh = Array.from({ length: 20 }, (_, i) => `new${i}@example.net`);
    createSubmission(harness, fresh);
    await runJobs(harness.context());
    // Five late bounces for the sends from before the unsuspend would be 5 / 20 of the new sends.
    for (const recipient of old) {
      bounce(recipient, harness.clock.now + 1000);
    }
    expect(suspensionLatched(harness.db)).toBe(false);
    // Each bounce also adds risk points; dropped here so only the bounce rate can latch.
    harness.db.run("DELETE FROM outbound_risk");
    // Four of the twenty new sends bouncing is 20%, not above it; a fifth is.
    for (const recipient of fresh.slice(0, 4)) {
      bounce(recipient, harness.clock.now + 2000);
    }
    expect(suspensionLatched(harness.db)).toBe(false);
    bounce(fresh[4] ?? "", harness.clock.now + 3000);
    expect(suspensionLatched(harness.db)).toBe(true);
    expect(
      JSON.parse(job(harness.db, "report suspension")?.payloadJson ?? "{}")
    ).toMatchObject({ trigger: "bounceRate" });
  });

  it("a redirect whose recipients the provider all suppresses releases its reservation once", async () => {
    const harness = setup();
    vi.spyOn(console, "error").mockImplementation(() => {});
    harness.blobs.set("bredirected", rawMessage("redirected@example.net"));
    const recipients = Array.from(
      { length: 5 },
      (_, i) => `gone${i}@example.net`
    );
    enqueue(harness.db, "send", NOW, {
      blobHash: "redirected",
      kind: "redirect",
      mailFrom: "me@example.org",
      recipients,
      redirectServer: "cubby",
    });
    harness.send.mockImplementation(() =>
      Promise.reject(
        Object.assign(new Error("suppressed"), {
          code: "E_RECIPIENT_SUPPRESSED",
        })
      )
    );

    await runJobs(harness.context());
    // Five suppressions latch the rejections trigger after the job finished.
    expect(suspensionLatched(harness.db)).toBe(true);
    expect(
      harness.db.exec(
        "SELECT payloadJson FROM jobs WHERE kind = 'release reservation'"
      )
    ).toHaveLength(1);
    harness.clock.now = NOW + 1000;
    await runJobs(harness.context());
    expect(harness.releaseSends).toHaveBeenCalledExactlyOnceWith(
      INTERNAL,
      "example.org",
      5,
      "2026-10-13"
    );
  });

  it("releases a canceled Submission's reservation from the queued values after the Submission is destroyed", async () => {
    const harness = setup();
    vi.spyOn(console, "error").mockImplementation(() => {});
    const pending = createSubmission(
      harness,
      ["one@example.net", "two@example.net"],
      { reservationDay: "2026-10-12" }
    );
    harness.store.markSubmissionStarted(pending.id).unwrap();
    suspendSending(harness.db, harness.store, "complaint", NOW);
    expect(harness.store.getSubmission(pending.id)?.undoStatus).toBe(
      "canceled"
    );
    harness.store.destroySubmission(pending.id).unwrap();

    await runJobs(harness.context());
    expect(harness.releaseSends).toHaveBeenCalledExactlyOnceWith(
      INTERNAL,
      "example.org",
      2,
      "2026-10-12"
    );
    expect(job(harness.db, "release reservation")).toBeUndefined();
  });

  it("does not release again from a queued job once the Submission path released and destroyed it", async () => {
    const harness = setup();
    vi.spyOn(console, "error").mockImplementation(() => {});
    const pending = createSubmission(harness, ["one@example.net"]);
    harness.store.markSubmissionStarted(pending.id).unwrap();
    suspendSending(harness.db, harness.store, "complaint", NOW);
    expect(job(harness.db, "release reservation")).toBeDefined();
    // A client cancel releases through the Submission and marks it, then destroys it.
    harness.store.markSubmissionReservationReleased(pending.id).unwrap();
    harness.store.destroySubmission(pending.id).unwrap();
    expect(job(harness.db, "release reservation")).toBeUndefined();
    await runJobs(harness.context());
    expect(harness.releaseSends).not.toHaveBeenCalled();
  });

  it("purges the Emails a lifted hold kept a page a run, and stops when the hold is set again", async () => {
    const harness = setup();
    const hold = (on: boolean) =>
      harness.store.writeSettings({ ...harness.store.settings(), hold: on });
    const held = () => harness.db.exec("SELECT 1 FROM held_emails").length;
    for (let id = 1; id <= 600; id += 1) {
      harness.db.run(
        "INSERT INTO blobs (hash, size, refcount, deleteAfter) VALUES (?, 1, 1, NULL)",
        `held-${id}`
      );
      harness.db.run(
        "INSERT INTO held_emails (emailId, blobHash, destroyedChange) VALUES (?, ?, 1)",
        1000 + id,
        `held-${id}`
      );
    }
    enqueue(harness.db, "purge held", NOW);
    await runJobs(harness.context());
    expect(held()).toBe(350);
    expect(job(harness.db, "purge held")).toMatchObject({ attempts: 0 });

    // Set again before the next run: the job ends and the rest stays held.
    hold(true);
    harness.clock.now = NOW + 1000;
    await runJobs(harness.context());
    expect(held()).toBe(350);
    expect(job(harness.db, "purge held")).toBeUndefined();

    hold(false);
    enqueue(harness.db, "purge held", harness.clock.now);
    await runJobs(harness.context());
    harness.clock.now = NOW + 2000;
    await runJobs(harness.context());
    expect(held()).toBe(0);
    expect(job(harness.db, "purge held")).toBeUndefined();
    expect(
      harness.db.exec(
        "SELECT 1 FROM blobs WHERE hash LIKE 'held-%' AND refcount = 0 AND deleteAfter IS NOT NULL"
      )
    ).toHaveLength(600);
  });

  it("retries a usage report and a Share token post until the Directory acknowledges", async () => {
    const harness = setup();
    vi.spyOn(console, "error").mockImplementation(() => {});
    harness.store
      .createShare({
        blobHash: "share-live",
        expiresAt: NOW + 30 * DAY,
        id: "share-live",
        name: "file.txt",
        size: 5,
        token: "token-live",
        type: "text/plain",
      })
      .unwrap();
    enqueue(harness.db, "report usage", NOW);
    enqueue(harness.db, "share token", NOW, {
      shareId: "share-live",
      token: "token-live",
    });
    // A token its Share no longer has, as after a rotation or a delete, is deleted.
    enqueue(harness.db, "share token", NOW, {
      shareId: "share-live",
      token: "token-old",
    });
    harness.updateUsage.mockImplementationOnce(() =>
      Promise.reject(new Error("Directory frozen"))
    );
    await runJobs(harness.context());
    expect(job(harness.db, "report usage")).toMatchObject({ attempts: 1 });
    expect(job(harness.db, "share token")).toBeUndefined();
    expect(harness.putShareToken).toHaveBeenCalledWith(INTERNAL, {
      accountId: "account-1",
      expiresAt: NOW + 30 * DAY,
      shareId: "share-live",
      token: "token-live",
    });
    expect(harness.deleteShareToken).toHaveBeenCalledWith(
      INTERNAL,
      "token-old"
    );

    harness.clock.now = NOW + 60_000;
    await runJobs(harness.context());
    expect(harness.updateUsage).toHaveBeenLastCalledWith(
      INTERNAL,
      "account-1",
      harness.store.usedBytes(),
      expect.any(Number)
    );
    expect(job(harness.db, "report usage")).toBeUndefined();
  });

  it("re-posts Share tokens 100 per Directory call", async () => {
    const harness = setup();
    harness.store.writeSettings({ ...SETTINGS, shareLimit: 1000 });
    for (let index = 0; index < 150; index += 1) {
      harness.store
        .createShare({
          blobHash: `share-${index}`,
          expiresAt: NOW + 30 * DAY,
          id: `share-${index}`,
          name: "file.txt",
          size: 5,
          token: `token-${index}`,
          type: "text/plain",
        })
        .unwrap();
    }
    enqueue(harness.db, "share expiry", NOW);
    await runJobs(harness.context());
    expect(
      harness.putShareTokens.mock.calls.map(
        ([, rows]) => (rows as unknown[]).length
      )
    ).toEqual([100, 50]);
    expect(harness.putShareToken).toHaveBeenCalledTimes(150);
  });

  it("latches complaints once and ignores stale events that would downgrade delivery", async () => {
    const harness = setup();
    const submission = createSubmission(harness, [
      "stable@example.net",
      "complaint@example.net",
      "late@example.net",
    ]);
    await runJobs(harness.context());
    const providerIds =
      harness.store.getSubmission(submission.id)?.providerIds ?? {};
    const event = (
      recipient: string,
      kind: SendEvent["kind"],
      at: number
    ): SendEvent => ({
      at,
      detail: null,
      kind,
      providerMessageId: providerIds[recipient] ?? "",
      recipient,
    });
    const status = (recipient: string) =>
      harness.store.getSubmission(submission.id)?.deliveryStatus[recipient];
    const DELIVERED = { delivered: "yes", smtpReply: "250 2.0.0 Delivered" };

    updateSendEvent(
      harness.db,
      harness.store,
      {
        at: NOW + 2000,
        detail: null,
        kind: "delivered",
        providerMessageId: providerIds["stable@example.net"] ?? "",
        recipient: "stable@example.net",
      },
      submission.id
    );
    updateSendEvent(
      harness.db,
      harness.store,
      {
        at: NOW + 1000,
        detail: null,
        kind: "bounced",
        providerMessageId: providerIds["stable@example.net"] ?? "",
        recipient: "stable@example.net",
      },
      submission.id
    );
    updateSendEvent(
      harness.db,
      harness.store,
      event("complaint@example.net", "delivered", NOW + 2500),
      submission.id
    );
    const complaint = event("complaint@example.net", "complaint", NOW + 3000);
    updateSendEvent(harness.db, harness.store, complaint, submission.id);
    const riskAfterComplaint = harness.store.readOutboundRisk(DAY, NOW + 3000);
    updateSendEvent(harness.db, harness.store, complaint, submission.id);

    expect(status("stable@example.net")).toMatchObject(DELIVERED);
    // A complaint is about delivered mail: it leaves the deliveryStatus alone.
    expect(status("complaint@example.net")).toMatchObject(DELIVERED);
    expect(
      harness.store.getSuppressedRecipient("complaint@example.net")
    ).toMatchObject({ reason: "complaint", until: null });
    expect(
      harness.db.exec(
        "SELECT kind, count(*) AS n FROM do_send_events WHERE kind = 'complaint' GROUP BY kind"
      )
    ).toEqual([{ kind: "complaint", n: 1 }]);
    expect(riskAfterComplaint).toBe(13);
    expect(harness.store.readOutboundRisk(DAY, NOW + 3000)).toBe(
      riskAfterComplaint
    );

    // A delivery event that arrives after a later-dated complaint still applies.
    for (const [kind, at] of [
      ["complaint", NOW + 4000],
      ["delivered", NOW + 3500],
    ] as const) {
      updateSendEvent(
        harness.db,
        harness.store,
        event("late@example.net", kind, at),
        submission.id
      );
    }
    expect(status("late@example.net")).toMatchObject(DELIVERED);
  });

  it("puts the provider's text in smtpReply, as an SMTP reply", async () => {
    const harness = setup();
    const cases: [SendEvent["kind"], string | null, string][] = [
      ["bounced", "  550 5.1.1 No such user  ", "550 5.1.1 No such user"],
      [
        "bounced",
        "550-5.7.1 a\r\n550-5.7.1 b\r\n550 5.7.1 c",
        "550 5.7.1 a b c",
      ],
      ["bounced", "Mailbox\tfull\u0000 now", "554 5.0.0 Mailbox full now"],
      ["deferred", "550 5.1.1 gone", "451 4.0.0 550 5.1.1 gone"],
      ["bounced", "250 2.0.0 OK", "554 5.0.0 250 2.0.0 OK"],
      [
        "bounced",
        "550 Mailbox unavailable",
        "554 5.0.0 550 Mailbox unavailable",
      ],
      ["bounced", "999 x", "554 5.0.0 999 x"],
      ["bounced", "550 5.1.1", "554 5.0.0 550 5.1.1"],
      ["bounced", "550 2.0.0 ok?", "554 5.0.0 550 2.0.0 ok?"],
      ["bounced", "550 5.1.1 ‮resu on", "550 5.1.1 resu on"],
      ["bounced", "123 Main St bounced", "554 5.0.0 123 Main St bounced"],
      ["delivered", "250 2.0.0 OK id=1", "250 2.0.0 OK id=1"],
      [
        "bounced",
        `Full ${"\u{1F600}".repeat(600)}`,
        `554 5.0.0 Full ${"\u{1F600}".repeat(497)}`,
      ],
      ["bounced", null, "554 5.0.0 Bounced"],
      ["failed", "550 5.0.0 queue error", "554 5.3.0 Delivery failed"],
    ];
    const recipients = cases.map((_, index) => `r${index}@example.net`);
    const submission = createSubmission(harness, recipients);
    await runJobs(harness.context());
    const providerIds =
      harness.store.getSubmission(submission.id)?.providerIds ?? {};
    for (const [index, [kind, detail]] of cases.entries()) {
      const recipient = `r${index}@example.net`;
      updateSendEvent(
        harness.db,
        harness.store,
        {
          at: NOW + 1000,
          detail,
          kind,
          providerMessageId: providerIds[recipient] ?? "",
          recipient,
        },
        submission.id
      );
    }
    const statuses = harness.store.getSubmission(submission.id)
      ?.deliveryStatus as Record<string, { smtpReply: string }>;
    expect(
      recipients.map((recipient) => statuses[recipient]?.smtpReply)
    ).toEqual(cases.map((entry) => entry[2]));
  });

  it("expires uploads, subtracts their bytes and deletes their objects", async () => {
    const harness = setup();
    harness.store
      .recordUpload({
        blobId: "u1",
        expiresAt: NOW + 1000,
        sha256: "hash",
        size: 321,
      })
      .unwrap();
    enqueue(harness.db, "upload expiry", NOW + 1000);
    harness.clock.now = NOW + 1000;

    await runJobs(harness.context());

    expect(harness.db.exec("SELECT * FROM uploads")).toEqual([]);
    expect(harness.store.usage().usedBytes).toBe(0);
    expect(harness.bucket.deleted).toEqual(["acct/account-1/up/1"]);
    expect(job(harness.db, "upload expiry")).toMatchObject({
      attempts: 0,
      dueAt: NOW + 1000 + HOUR,
    });
  });

  it("a failing performance meter leaves a done job done", async () => {
    const harness = setup();
    enqueue(harness.db, "upload expiry", NOW + 1000);
    harness.clock.now = NOW + 1000;
    const metrics = recordingMetrics();
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    await runJobs(
      harness.context({
        metrics,
        performance: performanceMeter({
          metrics,
          now: () => harness.clock.now,
          version: "v",
          work: () => {
            throw new Error("no counters");
          },
        }),
      })
    );
    expect(
      metrics.points.filter((point) => point.metric === "jobs")
    ).toMatchObject([{ outcome: "done", reason: "upload expiry" }]);
    expect(job(harness.db, "upload expiry")).toMatchObject({ attempts: 0 });
    expect(
      errors.mock.calls.map(([line]) => JSON.parse(String(line)).outcome)
    ).toEqual(["performanceMeterFailed"]);
  });

  it("retries an upload object delete from its retained row and accounting", async () => {
    const harness = setup();
    const replica = new FakeBucket();
    harness.store
      .recordUpload({
        blobId: "ufail",
        expiresAt: NOW + 1,
        sha256: "h",
        size: 5,
      })
      .unwrap();
    enqueue(harness.db, "upload expiry", NOW + 1);
    harness.clock.now = NOW + 1;
    harness.bucket.failDelete.add("acct/account-1/up/fail");
    vi.spyOn(console, "error").mockImplementation(() => {});
    await runJobs(harness.context({ replica: replica as unknown as R2Bucket }));
    expect(harness.db.exec("SELECT blobId FROM uploads")).toEqual([
      { blobId: "ufail" },
    ]);
    expect(harness.store.usage().usedBytes).toBe(5);

    harness.bucket.failDelete.clear();
    harness.clock.now = NOW + 1 + 60_000;
    await runJobs(harness.context({ replica: replica as unknown as R2Bucket }));
    expect(harness.bucket.deleted).toEqual(["acct/account-1/up/fail"]);
    expect(replica.deleted).toEqual(["acct/account-1/up/fail"]);
    expect(
      JSON.parse(job(harness.db, "upload expiry")?.payloadJson ?? "")
    ).toEqual({});
  });

  it.each([
    ["trace retention", "trace/2026-10-01/1-a.jsonl", 7],
    ["backup retention", "backup/2026-07-01.jsonl.gz", 90],
  ] as const)(
    "%s deletes old objects page by page, then on the replica",
    async (kind, path, days) => {
      const harness = setup();
      const replica = new FakeBucket();
      for (let index = 0; index < 501; index += 1) {
        harness.bucket.set(
          `acct/account-1/${path}.${String(index).padStart(3, "0")}`,
          new Uint8Array(),
          { uploaded: NOW - days * DAY - 1 }
        );
      }
      harness.bucket.set(`acct/account-1/${path}.new`, new Uint8Array(), {
        uploaded: NOW,
      });
      harness.bucket.set(`acct/other/${path}`, new Uint8Array(), {
        uploaded: 0,
      });
      replica.set(`acct/account-1/${path}`, new Uint8Array(), {
        uploaded: NOW - days * DAY - 1,
      });
      enqueue(harness.db, kind, NOW);
      const context = () =>
        harness.context({ replica: replica as unknown as R2Bucket });

      await runJobs(context());
      expect(harness.bucket.deleted).toHaveLength(500);
      expect(job(harness.db, kind)?.dueAt).toBe(NOW + 1000);
      harness.clock.now = NOW + 1000;
      await runJobs(context());
      harness.clock.now = NOW + 2000;
      await runJobs(context());
      expect(harness.bucket.deleted).toHaveLength(501);
      expect([...harness.bucket.objects.keys()].toSorted()).toEqual([
        `acct/account-1/${path}.new`,
        `acct/other/${path}`,
      ]);
      expect(replica.deleted).toEqual([`acct/account-1/${path}`]);
      expect(job(harness.db, kind)).toMatchObject({
        dueAt: NOW + 2000 + DAY,
        payloadJson: "{}",
      });
    }
  );

  it("ages Trash from when the Email moved there, not from receivedAt", async () => {
    const harness = setup();
    const inbox = harness.store.mailboxIdByRole("inbox");
    const trash = harness.store.mailboxIdByRole("trash");
    const old = new Date(NOW - 40 * DAY).toISOString();
    const recent = deliver(harness, "moved-recently", inbox, old);
    const early = deliver(harness, "moved-early", inbox, old);
    harness.clock.now = NOW - 31 * DAY;
    // A store whose clock is the harness clock records the move's Change time.
    harness.store.setMailboxes(early, [trash], "jmap").unwrap();
    harness.clock.now = NOW;
    harness.store.setMailboxes(recent, [trash], "jmap").unwrap();
    enqueue(harness.db, "auto-empty", NOW);

    await runJobs(harness.context());

    expect(harness.store.listEmailIds()).toEqual([recent]);
  });

  it("honors hold and zero retention, then empties at most 100 old messages", async () => {
    const harness = setup();
    const trash = harness.store.mailboxIdByRole("trash");
    const old = new Date(NOW - 40 * DAY).toISOString();
    harness.clock.now = NOW - 40 * DAY;
    for (let index = 0; index < 101; index += 1) {
      deliver(harness, `old-${index}`, trash, old);
    }
    harness.clock.now = NOW;
    enqueue(harness.db, "auto-empty", NOW);

    await runJobs(harness.context({ settings: { ...SETTINGS, hold: true } }));
    expect(
      harness.db.exec<{ n: number }>("SELECT count(*) AS n FROM emails")[0]?.n
    ).toBe(101);

    harness.db.run("UPDATE jobs SET dueAt = ? WHERE kind = 'auto-empty'", NOW);
    await runJobs(
      harness.context({
        settings: {
          ...SETTINGS,
          junkRetentionDays: 0,
          trashRetentionDays: 0,
        },
      })
    );
    expect(
      harness.db.exec<{ n: number }>("SELECT count(*) AS n FROM emails")[0]?.n
    ).toBe(101);

    harness.db.run("UPDATE jobs SET dueAt = ? WHERE kind = 'auto-empty'", NOW);
    await runJobs(harness.context());
    expect(
      harness.db.exec<{ n: number }>("SELECT count(*) AS n FROM emails")[0]?.n
    ).toBe(1);
    expect(job(harness.db, "auto-empty")?.dueAt).toBe(NOW + 1000);
  });

  it("leaves the emptied Emails' full-text rows to the fts purge job, due five minutes on", async () => {
    const harness = setup();
    const trash = harness.store.mailboxIdByRole("trash");
    const old = new Date(NOW - 40 * DAY).toISOString();
    harness.clock.now = NOW - 40 * DAY;
    deliver(harness, "old-a", trash, old);
    deliver(harness, "old-b", trash, old);
    harness.clock.now = NOW;
    enqueue(harness.db, "auto-empty", NOW);
    const stale = () =>
      harness.db.exec<{ n: number }>("SELECT count(*) AS n FROM stale_fts")[0]
        ?.n;

    await runJobs(harness.context());
    expect(harness.store.listEmailIds()).toEqual([]);
    expect(stale()).toBe(2);
    // Due five minutes on, after the run of destroys it follows.
    expect(job(harness.db, FTS_PURGE_JOB)?.dueAt).toBe(NOW + 5 * 60_000);

    harness.db.run(
      "UPDATE jobs SET dueAt = ? WHERE kind = ?",
      NOW,
      FTS_PURGE_JOB
    );
    await runJobs(harness.context());
    expect(stale()).toBe(0);
    expect(harness.db.exec("SELECT rowid FROM fts_docs")).toEqual([]);
    expect(job(harness.db, FTS_PURGE_JOB)).toBeUndefined();
  });

  it("deletes only due unreferenced blobs and counts a shared hash once", async () => {
    const harness = setup();
    putMeta(harness.db, "used_bytes", 700);
    harness.db.run(
      "INSERT INTO blobs (hash, size, refcount, deleteAfter) VALUES (?, ?, 0, ?), (?, ?, 0, ?), (?, ?, 0, ?)",
      "due",
      200,
      NOW,
      "future",
      300,
      NOW + DAY,
      "referenced",
      200,
      NOW
    );
    harness.db.run(
      "INSERT INTO submission_blobs (hash, size, refcount, deleteAfter) VALUES (?, ?, 0, ?), (?, ?, 1, NULL)",
      "due",
      200,
      NOW,
      "referenced",
      200
    );
    enqueue(harness.db, "blob delete", NOW);

    await runJobs(harness.context());

    expect(harness.bucket.deleted).toEqual(["acct/account-1/due"]);
    expect(
      harness.db.exec<{ hash: string }>(
        "SELECT hash FROM blobs UNION SELECT hash FROM submission_blobs ORDER BY hash"
      )
    ).toEqual([{ hash: "future" }, { hash: "referenced" }]);
    expect(harness.store.usage().usedBytes).toBe(500);
  });

  it("a redirect holds its assembled MIME until it ends and releases both objects for deletion", async () => {
    const harness = setup();
    // Missing Date and Message-ID must be filled once, even on retries after eviction.
    harness.blobs.set(
      "bredirected",
      encoder.encode("From: a@example.net\r\nSubject: redirect\r\n\r\nhello")
    );
    const jobId = enqueue(harness.db, "send", NOW, {
      blobHash: "redirected",
      kind: "redirect",
      mailFrom: "me@example.org",
      recipients: ["away@example.net"],
      redirectServer: "cubby",
    });
    holdBlob(harness.db, jobId, "redirected", 100);
    // A row already due (as if a stored copy had been destroyed long ago) is not deleted while held.
    harness.db.run(
      "INSERT INTO blobs (hash, size, refcount, deleteAfter) VALUES ('redirected', 100, 0, ?)",
      NOW - 1
    );
    putMeta(harness.db, "used_bytes", 100);
    enqueue(harness.db, "blob delete", NOW);
    harness.send.mockImplementationOnce(() =>
      Promise.reject(
        Object.assign(new Error("temporary"), { code: "E_RATE_LIMIT_EXCEEDED" })
      )
    );

    await runJobs(harness.context());
    const { finalMimeHash } = JSON.parse(
      job(harness.db, "send")?.payloadJson ?? "{}"
    );
    expect(harness.bucket.deleted).toEqual(["acct/account-1/redirected"]);
    expect(harness.db.exec("SELECT jobId, hash FROM do_blob_holds")).toEqual([
      { hash: finalMimeHash, jobId },
    ]);

    harness.clock.now = NOW + 60_000;
    await runJobs(harness.context({ sendMime: new Map() }));
    expect(harness.send).toHaveBeenCalledTimes(2);
    expect(harness.send.mock.calls[1]?.[2]).toEqual(
      harness.send.mock.calls[0]?.[2]
    );
    expect(harness.db.exec("SELECT * FROM do_blob_holds")).toEqual([]);
    harness.clock.now = NOW + HOUR;
    harness.db.run("UPDATE jobs SET dueAt = ? WHERE kind = 'blob delete'", 0);
    await runJobs(harness.context());
    expect(harness.bucket.deleted).toEqual([
      "acct/account-1/redirected",
      `acct/account-1/${finalMimeHash}`,
    ]);
  });

  it("a redirect whose hold swap fails to commit keeps its source held and sends once on retry", async () => {
    const harness = setup();
    harness.blobs.set("bredirected", rawMessage("redirected@example.net"));
    const jobId = enqueue(harness.db, "send", NOW, {
      blobHash: "redirected",
      kind: "redirect",
      mailFrom: "me@example.org",
      recipients: ["away@example.net"],
      redirectServer: "cubby",
    });
    holdBlob(harness.db, jobId, "redirected", 100);
    // The swap nests releaseBlobHold's transaction in its own; fail the outer commit once.
    const transaction = harness.db.transaction.bind(harness.db);
    let depth = 0;
    let failCommit = true;
    vi.spyOn(harness.db, "transaction").mockImplementation(<T>(fn: () => T) => {
      depth += 1;
      try {
        return transaction(() => {
          const value = fn();
          const swapped =
            harness.db.exec(
              "SELECT 1 FROM do_blob_holds WHERE hash <> 'redirected'"
            ).length > 0;
          if (depth === 1 && failCommit && swapped) {
            failCommit = false;
            throw new Error("SQLITE_IOERR: commit failed");
          }
          return value;
        });
      } finally {
        depth -= 1;
      }
    });

    await runJobs(harness.context());
    expect(harness.send).not.toHaveBeenCalled();
    expect(harness.db.exec("SELECT jobId, hash FROM do_blob_holds")).toEqual([
      { hash: "redirected", jobId },
    ]);
    const pending = JSON.parse(job(harness.db, "send")?.payloadJson ?? "{}");
    expect(pending.finalMimeHash).toBeUndefined();
    // The assembled object was registered before its put, so it is deleted unless the retry holds it.
    expect(
      harness.db.exec<{ hash: string }>(
        "SELECT hash FROM blobs WHERE refcount = 0 AND deleteAfter = ?",
        NOW + HOUR
      )
    ).toHaveLength(1);

    harness.clock.now = NOW + 60_000;
    harness.db.run("UPDATE jobs SET dueAt = 0 WHERE id = ?", jobId);
    await runJobs(harness.context({ sendMime: new Map() }));
    expect(harness.send).toHaveBeenCalledTimes(1);
    expect(job(harness.db, "send")).toBeUndefined();
    expect(harness.db.exec("SELECT * FROM do_blob_holds")).toEqual([]);
  });

  it("a released hold with no row creates one due in an hour", () => {
    const harness = setup();
    holdBlob(harness.db, 99, "orphan", 42);
    releaseBlobHold(harness.db, harness.store, 99, NOW);
    expect(
      harness.db.exec("SELECT hash, refcount, deleteAfter FROM blobs")
    ).toEqual([{ deleteAfter: NOW + HOUR, hash: "orphan", refcount: 0 }]);
  });

  it("a delivery of a hash the delete job just removed asks the Worker to re-put it", async () => {
    const harness = setup();
    harness.db.run(
      "INSERT INTO blobs (hash, size, refcount, deleteAfter) VALUES ('gone', 100, 0, ?)",
      NOW
    );
    putMeta(harness.db, "used_bytes", 100);
    enqueue(harness.db, "blob delete", NOW);
    await runJobs(harness.context());
    expect(harness.bucket.deleted).toEqual(["acct/account-1/gone"]);

    const result = deliverMessage(
      harness.db,
      harness.store,
      record("gone"),
      {
        mailFrom: "sender@example.net",
        rcptTo: "me@example.org",
        retry: false,
      },
      SETTINGS,
      NOW + 1000
    );
    expect(result).toMatchObject({ outcome: "stored", repairBlob: true });
    expect(
      deliverMessage(
        harness.db,
        harness.store,
        record("fresh"),
        {
          mailFrom: "sender@example.net",
          rcptTo: "me@example.org",
          retry: false,
        },
        SETTINGS,
        NOW + 1000
      )
    ).not.toHaveProperty("repairBlob");
  });

  it("expires a share only after R2 deletion and posts its Directory removal", async () => {
    const harness = setup();
    harness.store
      .createShare({
        blobHash: "share-hash",
        expiresAt: NOW + 1000,
        id: "share-1",
        name: "file.txt",
        size: 55,
        token: "token-1",
        type: "text/plain",
      })
      .unwrap();
    enqueue(harness.db, "share expiry", NOW + 1000);
    harness.clock.now = NOW + 1000;

    await runJobs(harness.context());
    await Promise.all(harness.waits);

    expect(harness.bucket.deleted).toContain("acct/account-1/share/token-1");
    expect(harness.store.getShare("share-1")).toBeNull();
    expect(harness.store.usage().usedBytes).toBe(0);
    expect(harness.deleteShareToken).toHaveBeenCalledWith(INTERNAL, "token-1");
  });

  it("posts every live Share's token to the Directory again at most daily", async () => {
    const harness = setup();
    harness.store
      .createShare({
        blobHash: "share-live",
        expiresAt: NOW + 30 * DAY,
        id: "share-live",
        name: "file.txt",
        size: 5,
        token: "token-live",
        type: "text/plain",
      })
      .unwrap();
    enqueue(harness.db, "share expiry", NOW);

    await runJobs(harness.context());
    expect(harness.putShareToken).toHaveBeenCalledExactlyOnceWith(INTERNAL, {
      accountId: "account-1",
      expiresAt: NOW + 30 * DAY,
      shareId: "share-live",
      token: "token-live",
    });
    harness.clock.now = NOW + HOUR;
    await runJobs(harness.context());
    expect(harness.putShareToken).toHaveBeenCalledOnce();
    // A failed post is retried by the job's backoff, not dropped.
    vi.spyOn(console, "error").mockImplementation(() => {});
    harness.putShareToken.mockRejectedValueOnce(new Error("unavailable"));
    harness.clock.now = NOW + DAY;
    await runJobs(harness.context());
    expect(job(harness.db, "share expiry")).toMatchObject({ attempts: 1 });
    harness.clock.now = NOW + DAY + 60_000;
    await runJobs(harness.context());
    expect(harness.putShareToken).toHaveBeenCalledTimes(3);
    expect(job(harness.db, "share expiry")).toMatchObject({
      attempts: 0,
      dueAt: NOW + DAY + 60_000 + HOUR,
    });
  });

  it("brings Share links back after a delete and undelete, a lost post included, through the daily re-post", async () => {
    const directoryDb = openDirectoryDb();
    migrateDirectory(directoryDb);
    const harness = setup();
    const directory = new DirectoryStore(directoryDb, {
      now: () => harness.clock.now,
    });
    const { id: accountId } = directory
      .createSharedAccount({ name: "team" })
      .unwrap();
    // Posts through a real Directory, refused (as the Directory DO throws) while the Account is deleted.
    harness.putShareToken.mockImplementation(
      (
        _: InternalContext,
        row: Parameters<DirectoryStore["putShareToken"]>[0]
      ) =>
        directory.putShareToken(row).isOk()
          ? Promise.resolve()
          : Promise.reject(new Error("accountDisabled"))
    );
    const share = (id: string, token: string) =>
      harness.store
        .createShare({
          blobHash: `hash-${id}`,
          expiresAt: NOW + 30 * DAY,
          id,
          name: "file.txt",
          size: 5,
          token,
          type: "text/plain",
        })
        .unwrap();
    share("share-kept", "token-kept");
    directory
      .putShareToken({
        accountId,
        expiresAt: NOW + 30 * DAY,
        shareId: "share-kept",
        token: "token-kept",
      })
      .unwrap();
    // A Share whose per-change post was lost.
    share("share-lost", "token-lost");
    // The last daily re-post ran just before the delete.
    enqueue(harness.db, "share expiry", NOW + DAY, { repostedAt: NOW });

    directory
      .markAccountDisabled(accountId, { eraseAfterMs: 30 * DAY })
      .unwrap();
    expect(directory.resolveShareToken("token-kept").isErr()).toBe(true);
    // The daily re-post while deleted is refused and retried, not marked done.
    vi.spyOn(console, "error").mockImplementation(() => {});
    harness.clock.now = NOW + DAY;
    await runJobs(harness.context({ accountId }));
    expect(job(harness.db, "share expiry")).toMatchObject({ attempts: 1 });

    directory.undeleteAccount(accountId).unwrap();
    expect(directory.resolveShareToken("token-kept").unwrap().shareId).toBe(
      "share-kept"
    );
    expect(directory.resolveShareToken("token-lost").isErr()).toBe(true);
    harness.clock.now = NOW + DAY + 60_000;
    await runJobs(harness.context({ accountId }));
    expect(job(harness.db, "share expiry")).toMatchObject({ attempts: 0 });
    expect(directory.resolveShareToken("token-lost").unwrap()).toMatchObject({
      accountId,
      shareId: "share-lost",
    });
    expect(directory.resolveShareToken("token-kept").unwrap().shareId).toBe(
      "share-kept"
    );
    directoryDb.close();
  });

  it("blob reconcile checkpoints its SQL tail, reports drift once, then waits a week", async () => {
    const harness = setup();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const metrics = recordingMetrics();
    harness.bucket.set("acct/account-1/orphan", new Uint8Array(), {
      uploaded: NOW - DAY,
    });
    harness.db.run(
      `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 1001)
       INSERT INTO blobs (hash, size, refcount, deleteAfter)
       SELECT printf('z%04d', i), 1, 1, NULL FROM n`
    );
    enqueue(harness.db, "blob reconcile", NOW);

    await runJobs(harness.context({ metrics }));
    expect(
      JSON.parse(job(harness.db, "blob reconcile")?.payloadJson ?? "{}")
    ).toEqual({
      after: "orphan",
      missing: { blob: 0, share: 0, upload: 0 },
      orphans: { blob: 1, share: 0, upload: 0 },
      sqlOnly: true,
    });
    harness.clock.now += 1000;
    await runJobs(harness.context({ metrics }));
    expect(job(harness.db, "blob reconcile")?.dueAt).toBe(NOW + 2000);
    expect(
      JSON.parse(job(harness.db, "blob reconcile")?.payloadJson ?? "{}")
    ).toEqual({
      after: "z1000",
      missing: { blob: 1000, share: 0, upload: 0 },
      orphans: { blob: 1, share: 0, upload: 0 },
      sqlOnly: true,
    });
    expect(warn).not.toHaveBeenCalled();
    expect(
      metrics.points.filter((point) => point.metric === "blobReconcile")
    ).toEqual([]);
    harness.clock.now += 1000;
    await runJobs(harness.context({ metrics }));

    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith(
      JSON.stringify({
        accountId: "account-1",
        missing: { blob: 1001, share: 0, upload: 0 },
        orphans: { blob: 1, share: 0, upload: 0 },
        outcome: "blobDrift",
        requestId: INTERNAL.requestId,
      })
    );
    expect(metrics.points).toContainEqual({
      accountId: "account-1",
      metric: "blobReconcile",
      outcome: "drift",
    });
    expect(metrics.points).toContainEqual(
      expect.objectContaining({
        metric: "jobs",
        outcome: "done",
        reason: "blob reconcile",
      })
    );
    expect(harness.bucket.deleted).toEqual([]);
    expect(job(harness.db, "blob reconcile")).toEqual({
      attempts: 0,
      dueAt: NOW + 2000 + 7 * DAY,
      payloadJson: "{}",
    });
  });

  it.each(["compressible", "varied"])(
    "backs up %s rows one part per alarm without extra padding",
    async (kind) => {
      const harness = setup();
      vi.spyOn(Date, "now").mockImplementation(() => harness.clock.now);
      const bucket = new FakeBucket();
      const binding = bucket as unknown as R2Bucket;
      // Over one part when varied; compressible rows should still finish without a padded part.
      harness.db.run("CREATE TABLE slice_rows(value TEXT)");
      let seed = 1;
      const nextCharacter = (): string => {
        seed = (seed * 48_271) % 2_147_483_647;
        return String.fromCodePoint(33 + (seed % 94));
      };
      harness.db.transaction(() => {
        for (let index = 0; index < 1800; index += 1) {
          const value =
            kind === "compressible"
              ? "x".repeat(4096)
              : Array.from({ length: 4096 }, nextCharacter).join("");
          harness.db.run("INSERT INTO slice_rows VALUES (?)", value);
        }
      });
      enqueue(harness.db, "backup", NOW);

      await runJobs(harness.context({ bucket: binding }));
      expect(bucket.counts.parts).toBe(1);
      if (kind === "varied") {
        expect(bucket.objects.size).toBe(0);
        expect(job(harness.db, "backup")?.dueAt).toBe(NOW + 1000);
        expect(
          JSON.parse(job(harness.db, "backup")?.payloadJson ?? "{}")
        ).toHaveProperty("state");
        harness.clock.now += 1000;
        await runJobs(harness.context({ bucket: binding }));
        expect(bucket.counts.parts).toBe(2);
      }
      expect(job(harness.db, "backup")).toMatchObject({
        dueAt: harness.clock.now + DAY,
        payloadJson: "{}",
      });
      const lines = await decodeCby1(
        bucket.bytes("acct/account-1/backup/2026-10-13.jsonl.gz") ??
          new Uint8Array(),
        new Uint8Array(encoder.encode("x".repeat(32))),
        "account-1",
        "2026-10-13"
      );
      expect(lines.filter((line) => line.table === "slice_rows")).toHaveLength(
        1800
      );
    }
  );

  it("restarts a backup from the beginning when R2 no longer has its multipart upload", async () => {
    const harness = setup();
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const { bucket } = harness;
    const state = await startBackup(
      harness.db,
      bucket as unknown as R2Bucket,
      "account-1",
      btoa("x".repeat(32)),
      NOW
    );
    // R2 dropped the upload: its parts fail with NoSuchUpload.
    const lost = bucket.uploads.get(state?.uploadId ?? "");
    if (lost) {
      lost.state = "aborted";
    }
    enqueue(harness.db, "backup", NOW, { state });
    const metrics = recordingMetrics();
    const backups = () =>
      metrics.points
        .filter((point) => point.metric === "backups")
        .map((point) => point.outcome);

    await runJobs(harness.context({ metrics }));
    expect(backups()).toEqual(["restarted"]);
    expect(job(harness.db, "backup")).toEqual({
      attempts: 0,
      dueAt: NOW + 1000,
      payloadJson: "{}",
    });
    expect(console.warn).toHaveBeenCalledWith(
      expect.stringContaining("backupRestarted")
    );

    harness.clock.now = NOW + 1000;
    await runJobs(harness.context({ metrics }));
    expect(backups()).toEqual(["restarted", "written"]);
    expect(bucket.counts.multiparts).toBe(2);
    expect(bucket.counts.parts).toBe(1);
    expect(
      bucket.bytes("acct/account-1/backup/2026-10-13.jsonl.gz")
    ).not.toBeNull();
    expect(job(harness.db, "backup")).toEqual({
      attempts: 0,
      dueAt: NOW + 1000 + DAY,
      payloadJson: "{}",
    });
  });

  it("preserves a share row and usage when its external deletion fails", async () => {
    const harness = setup();
    harness.store
      .createShare({
        blobHash: "share-fail-hash",
        expiresAt: NOW + 1000,
        id: "share-fail",
        name: "file.txt",
        size: 55,
        token: "token-fail",
        type: "text/plain",
      })
      .unwrap();
    enqueue(harness.db, "share expiry", NOW + 1000);
    harness.clock.now = NOW + 1000;
    harness.bucket.failDelete.add("acct/account-1/share/token-fail");
    vi.spyOn(console, "error").mockImplementation(() => {});

    await runJobs(harness.context());

    expect(harness.store.getShare("share-fail")).not.toBeNull();
    expect(harness.store.usage().usedBytes).toBe(55);
    expect(harness.deleteShareToken).not.toHaveBeenCalled();
    expect(job(harness.db, "share expiry")).toMatchObject({
      attempts: 1,
      dueAt: NOW + 1000 + 60_000,
    });
  });

  it("preserves accounting after an external delete failure and backs the job off", async () => {
    const harness = setup();
    putMeta(harness.db, "used_bytes", 99);
    harness.db.run(
      "INSERT INTO blobs (hash, size, refcount, deleteAfter) VALUES ('fail', 99, 0, ?)",
      NOW
    );
    enqueue(harness.db, "blob delete", NOW);
    harness.bucket.failDelete.add("acct/account-1/fail");
    const consoleError = vi
      .spyOn(console, "error")
      .mockImplementation(() => {});

    await runJobs(harness.context());

    expect(
      harness.db.exec("SELECT 1 FROM blobs WHERE hash = 'fail'")
    ).toHaveLength(1);
    expect(harness.store.usage().usedBytes).toBe(99);
    expect(job(harness.db, "blob delete")).toMatchObject({
      attempts: 1,
      dueAt: NOW + 60_000,
    });
    expect(consoleError).toHaveBeenCalledWith(
      JSON.stringify({
        accountId: "account-1",
        job: "blob delete",
        outcome: "jobFailed",
        requestId: "request-1",
      })
    );
  });
});

const sendLog = (harness: Harness, id: string) =>
  harness.db.exec(
    "SELECT recipient FROM send_log WHERE submissionId = ? ORDER BY recipient",
    Number(id)
  );

describe("held Submissions (ADR 0022)", () => {
  it("reserves nothing until released, then reserves, logs its recipients and sends", async () => {
    const harness = setup();
    const held = createSubmission(
      harness,
      ["one@example.net", "two@example.net"],
      { holdUntil: NOW + DAY }
    );
    await runJobs(harness.context());
    expect(harness.reserveSends).not.toHaveBeenCalled();
    expect(harness.send).not.toHaveBeenCalled();
    expect(sendLog(harness, held.id)).toEqual([]);

    harness.clock.now = NOW + DAY;
    await runJobs(harness.context());
    expect(harness.reserveSends).toHaveBeenCalledExactlyOnceWith(
      INTERNAL,
      "example.org",
      2
    );
    // The provider takes no SMTP parameters: the hold stays with the Submission.
    expect(harness.send.mock.calls).toEqual(
      ["one@example.net", "two@example.net"].map((recipient) => [
        "me@example.org",
        recipient,
        expect.any(Uint8Array),
      ])
    );
    expect(
      new TextDecoder().decode(harness.send.mock.calls[0]?.[2] as Uint8Array)
    ).not.toMatch(/HOLDFOR/iu);
    expect(sendLog(harness, held.id)).toEqual([
      { recipient: "one@example.net" },
      { recipient: "two@example.net" },
    ]);
    expect(harness.store.getSubmission(held.id)).toMatchObject({
      finalized: true,
      reservationDay: "2026-10-13",
      reserved: true,
    });
  });

  it("waits unstarted and cancelable while a ceiling refuses its release", async () => {
    const harness = setup();
    const held = createSubmission(harness, ["one@example.net"], {
      holdUntil: NOW + HOUR,
      onSuccess: true,
    });
    harness.reserveSends.mockImplementationOnce(() =>
      Promise.resolve({ limit: 1, ok: false, retryAfter: 120, scope: "domain" })
    );
    harness.clock.now = NOW + HOUR;
    await runJobs(harness.context());
    expect(harness.send).not.toHaveBeenCalled();
    expect(job(harness.db, "send")).toMatchObject({
      dueAt: NOW + HOUR + 120_000,
    });
    expect(harness.store.getSubmission(held.id)).toMatchObject({
      reserved: false,
      started: false,
      undoStatus: "pending",
    });
    // The Account's own budget refuses too: a minute's wait, nothing asked of the Directory.
    harness.clock.now = NOW + HOUR + 120_000;
    await runJobs(
      harness.context({ settings: { ...SETTINGS, burstPerMinute: 0 } })
    );
    expect(harness.reserveSends).toHaveBeenCalledOnce();
    expect(job(harness.db, "send")?.dueAt).toBe(NOW + HOUR + 180_000);

    expect(harness.store.cancelSubmission(held.id).isOk()).toBe(true);
    expect(harness.store.getEmail(held.emailId)?.mailboxIds).toEqual([
      harness.store.mailboxIdByRole("drafts"),
    ]);
    harness.clock.now = NOW + DAY;
    await runJobs(harness.context());
    expect(harness.send).not.toHaveBeenCalled();
    expect(harness.releaseSends).not.toHaveBeenCalled();
  });

  it("a suspension cancels a held send, returns its draft and releases nothing", async () => {
    const harness = setup();
    vi.spyOn(console, "error").mockImplementation(() => {});
    const held = createSubmission(harness, ["one@example.net"], {
      holdUntil: NOW + DAY,
      onSuccess: true,
    });
    suspendSending(harness.db, harness.store, "complaint", NOW);
    expect(harness.store.getSubmission(held.id)).toMatchObject({
      reserved: false,
      undoStatus: "canceled",
    });
    expect(harness.store.getEmail(held.emailId)?.mailboxIds).toEqual([
      harness.store.mailboxIdByRole("drafts"),
    ]);
    expect(job(harness.db, "send")).toBeUndefined();
    expect(job(harness.db, "release reservation")).toBeUndefined();
    await runJobs(harness.context());
    expect(harness.releaseSends).not.toHaveBeenCalled();
  });
});

/** The Drafts Mailbox alone, where a send no recipient took returns its draft. */
const inDrafts = (harness: Harness) => [
  harness.store.mailboxIdByRole("drafts"),
];

describe("release checks (ADR 0022)", () => {
  it("fails a held send released more than a day late, returns its draft and reserves nothing", async () => {
    const harness = setup();
    const held = createSubmission(harness, ["one@example.net"], {
      holdUntil: NOW + HOUR,
      onSuccess: true,
    });
    // The Account was disabled past the hold: its jobs ran a day and an hour late.
    harness.clock.now = NOW + HOUR + DAY;
    await runJobs(harness.context());
    expect(harness.send).not.toHaveBeenCalled();
    expect(harness.reserveSends).not.toHaveBeenCalled();
    expect(harness.store.getSubmission(held.id)).toMatchObject({
      deliveryStatus: {
        "one@example.net": {
          delivered: "no",
          smtpReply:
            "554 5.4.7 Delivery time expired: not released within a day of its send time (E_RELEASE_EXPIRED)",
        },
      },
      failed: true,
      finalized: true,
    });
    expect(harness.store.getEmail(held.emailId)?.mailboxIds).toEqual(
      inDrafts(harness)
    );
    expect(job(harness.db, "release reservation")).toBeUndefined();
  });

  it("fails a send whose Identity was destroyed before its release, and returns its draft", async () => {
    const harness = setup();
    const held = createSubmission(harness, ["one@example.net"], {
      holdUntil: NOW + HOUR,
      onSuccess: true,
    });
    const identityId = harness.store.getSubmission(held.id)?.identityId ?? "";
    harness.store.destroyIdentity(identityId).unwrap();
    harness.clock.now = NOW + HOUR;
    await runJobs(harness.context());
    expect(harness.send).not.toHaveBeenCalled();
    expect(harness.store.getSubmission(held.id)).toMatchObject({
      deliveryStatus: {
        "one@example.net": {
          smtpReply: "550 5.7.1 Sender not verified (E_SENDER_NOT_VERIFIED)",
        },
      },
      failed: true,
    });
    expect(harness.store.getEmail(held.emailId)?.mailboxIds).toEqual(
      inDrafts(harness)
    );
  });

  it("retries a held send while its Domain is not ready, then sends once it is", async () => {
    const harness = setup();
    const held = createSubmission(harness, ["one@example.net"], {
      holdUntil: NOW + HOUR,
    });
    const unready = { ...SETTINGS, sendingDomains: [] };
    harness.clock.now = NOW + HOUR;
    await runJobs(harness.context({ settings: unready }));
    expect(harness.reserveSends).not.toHaveBeenCalled();
    expect(job(harness.db, "send")?.dueAt).toBe(NOW + HOUR + 15 * 60_000);
    expect(harness.store.getSubmission(held.id)).toMatchObject({
      started: false,
      undoStatus: "pending",
    });
    harness.clock.now = NOW + HOUR + 15 * 60_000;
    await runJobs(harness.context());
    expect(harness.send).toHaveBeenCalledOnce();
    expect(harness.store.getSubmission(held.id)).toMatchObject({
      failed: false,
      finalized: true,
    });
  });

  it("stops retrying a held send for its Domain when the day's grace ends", async () => {
    const harness = setup();
    const held = createSubmission(harness, ["one@example.net"], {
      holdUntil: NOW + HOUR,
    });
    const unready = { ...SETTINGS, sendingDomains: [] };
    // Near the end of the grace the wait shortens to what is left of it.
    harness.clock.now = NOW + HOUR + DAY - 60_000;
    await runJobs(harness.context({ settings: unready }));
    expect(job(harness.db, "send")?.dueAt).toBe(NOW + HOUR + DAY);
    harness.clock.now = NOW + HOUR + DAY;
    await runJobs(harness.context({ settings: unready }));
    expect(harness.send).not.toHaveBeenCalled();
    expect(harness.store.getSubmission(held.id)).toMatchObject({
      deliveryStatus: {
        "one@example.net": {
          smtpReply: expect.stringContaining("E_RELEASE_EXPIRED"),
        },
      },
      failed: true,
    });
  });

  it("turns final at the first accepted recipient, so it can no longer be canceled", async () => {
    const harness = setup();
    const held = createSubmission(
      harness,
      ["one@example.net", "two@example.net"],
      { holdUntil: NOW + HOUR }
    );
    harness.send.mockImplementation((_: string, recipient: string) =>
      recipient === "two@example.net"
        ? Promise.reject(
            Object.assign(new Error("temporary"), {
              code: "E_RATE_LIMIT_EXCEEDED",
            })
          )
        : Promise.resolve({ messageId: providerId(recipient) })
    );
    harness.clock.now = NOW + HOUR;
    await runJobs(harness.context());
    expect(harness.store.getSubmission(held.id)).toMatchObject({
      finalized: false,
      undoStatus: "final",
    });
    expect(harness.store.cancelSubmission(held.id)).toMatchObject({
      error: { _tag: "cannotUnsend" },
    });
  });
});
