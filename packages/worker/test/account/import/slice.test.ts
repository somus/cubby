/* oxlint-disable require-yield, no-await-in-loop -- the fake source mirrors an IMAP session one call at a time */
import { createHash } from "node:crypto";

import { parseAllowance } from "@cubby/jmap";
import { openNodeDb } from "@cubby/sql/node";
import { AccountStore, migrate } from "@cubby/store";
import type { ImportView } from "@cubby/store";
import { describe, expect, test } from "vitest";

import { blobAccess } from "../../../src/account/blobs";
import {
  directImportAccount,
  localImportAccount,
} from "../../../src/account/import/account";
import { beginSlice } from "../../../src/account/import/failure";
import {
  cancelImports,
  importJob,
  reconcileImports,
  QUOTA_RECHECK,
  SLICE_LEASE,
} from "../../../src/account/import/job";
import type { ListedFolder } from "../../../src/account/import/plan";
import {
  patchFolder,
  startProgress,
} from "../../../src/account/import/progress";
import {
  ImportCutShortError,
  Session,
} from "../../../src/account/import/session";
import {
  DESCRIBED_PER_SLICE,
  FETCH_BATCH,
  runImportSlice,
  SEARCH_WINDOW,
} from "../../../src/account/import/slice";
import type { SliceDeps } from "../../../src/account/import/slice";
import {
  ImportFatalError,
  ImportOversizeError,
  MAX_GROUPED,
} from "../../../src/account/import/source";
import type {
  ImportSource,
  MessageFacts,
} from "../../../src/account/import/source";
import { FakeBucket } from "../../support/fake-bucket";

const NOW = Date.parse("2026-10-15T12:00:00Z");
/** The largest message the slices of these tests import (`SliceDeps.maxSize`). */
const LIMIT = 100_000_000;
const MINUTE = 60_000;
const MIB = 1024 * 1024;
const DAY = 86_400_000;
const encoder = new TextEncoder();

interface FakeMessage {
  flags: string[];
  internalDate: string;
  raw: Uint8Array;
  /** RFC822.SIZE as the server reports it, when not the raw length. */
  size?: number;
}

interface FakeFolder {
  listed: ListedFolder;
  uidValidity: number;
  messages: Map<number, FakeMessage>;
}

const mail = (id: string, subject = id, extra = ""): Uint8Array =>
  encoder.encode(
    `From: Sender <sender@example.net>\r\nTo: me@example.org\r\nSubject: ${subject}\r\nMessage-ID: <${id}@example.net>\r\nDate: Mon, 01 Jan 2024 10:00:00 +0000\r\n${extra}\r\nBody of ${id}\r\n`
  );

/** The Message-ID (without angle brackets), Subject and Date a server's ENVELOPE reports for `raw`. */
const envelopeOf = (
  raw: Uint8Array
): Pick<MessageFacts, "messageId" | "sentAt" | "subject"> => {
  const head = new TextDecoder().decode(raw.subarray(0, 4096));
  const field = (name: string) =>
    new RegExp(`^${name}: (?<value>[^\\r\\n]*)`, "imu").exec(head)?.groups
      ?.value ?? null;
  const date = field("Date");
  return {
    messageId:
      /^<(?<id>[^>]+)>/u.exec(field("Message-ID") ?? "")?.groups?.id ?? null,
    sentAt: date === null ? null : new Date(date).toISOString(),
    subject: field("Subject"),
  };
};

const message = (
  raw: Uint8Array,
  flags: string[] = [],
  internalDate = "2024-01-01T10:00:00.000Z"
): FakeMessage => ({ flags, internalDate, raw });

/** An in-memory IMAP account that records every UID set it is asked for. */
class FakeServer {
  readonly folders = new Map<string, FakeFolder>();
  readonly sets: number[][] = [];
  readonly searches: [number, number][] = [];
  logins = 0;
  refuse: Error | null = null;
  /** UIDs whose body breaks the session's bounds, as an oversized literal does. */
  readonly poison = new Set<number>();
  /** Bodies stop and the session fails after this many, when set. */
  breakAfter: number | null = null;
  /** Bodies never arrive until the session is aborted. */
  hang = false;
  /** Bodies stop before this zero-based position until the session is aborted. */
  hangAfter: number | null = null;
  /**
   * Bodies that started waiting for the session to be aborted. A test clock reaches the fetch
   * deadline at the first, so planning and metadata never spend the slice's budget.
   */
  holds = 0;
  /** Bodies arrive in descending UID order. */
  descending = false;
  /** UIDs whose body is sent twice, the second time with these bytes. */
  readonly twice = new Map<number, Uint8Array>();
  /** Expunges this UID after the first SEARCH, before the next command. */
  expungeAfterSearch: number | null = null;
  /** Every body sent by a grouped FETCH, by UID. */
  readonly bodied: number[] = [];
  /** Every partial FETCH of a streamed message, as [uid, start]. */
  readonly chunks: [number, number][] = [];
  /** Partial FETCHes after this many wait until the session is aborted. */
  chunkHangAfter: number | null = null;
  /** A partial FETCH past a message's end has no FETCH row, rather than an empty one. */
  noDataPastEnd = false;

  add(
    path: string,
    specialUse: string | null,
    messages: FakeMessage[],
    uidValidity = 1
  ): void {
    this.folders.set(path, {
      listed: { delimiter: "/", flags: [], path, specialUse },
      messages: new Map(messages.map((value, index) => [index + 1, value])),
      uidValidity,
    });
  }

  connect(): ImportSource {
    if (this.refuse) {
      throw this.refuse;
    }
    this.logins += 1;
    let selected: FakeFolder | null = null;
    const pick = (uids: readonly number[]) => {
      this.sets.push([...uids]);
      return uids.flatMap((uid) => {
        const found = selected?.messages.get(uid);
        return found ? [[uid, found] as const] : [];
      });
    };
    let dead = false;
    let mailboxChanged = false;
    let wake: (() => void) | null = null;
    const held = () => {
      this.holds += 1;
      // oxlint-disable-next-line promise/avoid-new -- held until the session is aborted
      return new Promise<void>((resolve) => {
        wake = resolve;
      });
    };
    const hang = () => this.hang;
    const hangAfter = () => this.hangAfter;
    const poisoned = (uid: number) => this.poison.has(uid);
    // imapflow refuses a body literal over the grouped bound, ending the session.
    const oversize = (uid: number, found: FakeMessage) =>
      poisoned(uid) || found.raw.byteLength > MAX_GROUPED;
    const breakAfter = () => this.breakAfter;
    const order = (list: (readonly [number, FakeMessage])[]) =>
      this.descending ? list.toReversed() : list;
    const again = (uid: number) => this.twice.get(uid);
    const { bodied, chunks } = this;
    const chunkHangAfter = () => this.chunkHangAfter;
    const noDataPastEnd = () => this.noDataPastEnd;
    // imapflow runs one command at a time, and a body FETCH whose iterator is left unfinished never
    // completes: the next command would wait for it forever.
    let fetching = false;
    const idle = () => {
      if (fetching) {
        throw new Error("a command was sent while a FETCH was unfinished");
      }
    };
    return {
      abort: () => {
        dead = true;
        wake?.();
      },
      bodies: async function* bodies(uids) {
        idle();
        fetching = true;
        try {
          let sent = 0;
          for (const [uid, found] of order(pick(uids))) {
            if (hang() || sent === hangAfter()) {
              await held();
            }
            if (dead) {
              throw new Error("Connection closed");
            }
            if (oversize(uid, found)) {
              dead = true;
              throw new ImportOversizeError(
                "Literal size 900000000 exceeds the maximum"
              );
            }
            const limit = breakAfter();
            if (limit !== null && sent >= limit) {
              throw new Error("Connection lost");
            }
            sent += 1;
            bodied.push(uid);
            yield { source: found.raw, uid };
            const second = again(uid);
            if (second) {
              yield { source: second, uid };
            }
          }
        } finally {
          fetching = false;
        }
      },
      chunk: async (uid, start, length) => {
        idle();
        chunks.push([uid, start]);
        const hangAt = chunkHangAfter();
        if (hangAt !== null && chunks.length > hangAt) {
          await held();
        }
        if (dead) {
          throw new Error("Connection closed");
        }
        if (poisoned(uid)) {
          dead = true;
          throw new ImportOversizeError(
            "Literal size 30000000 exceeds the maximum"
          );
        }
        const found = selected?.messages.get(uid);
        if (!found || (noDataPastEnd() && start >= found.raw.length)) {
          return null;
        }
        return found.raw.subarray(start, start + length);
      },
      close: () => Promise.resolve(),
      describe: (uids) => {
        idle();
        return Promise.resolve(
          pick(uids).map(([uid, found]): MessageFacts => ({
            flags: found.flags,
            internalDate: found.internalDate,
            ...envelopeOf(found.raw),
            size: found.size ?? found.raw.byteLength,
            uid,
          }))
        );
      },
      folders: () => {
        idle();
        return Promise.resolve(
          [...this.folders.values()].map((entry) => entry.listed)
        );
      },
      open: (path) => {
        idle();
        selected = this.folders.get(path) ?? null;
        const keys = [...(selected?.messages.keys() ?? [])];
        return Promise.resolve(
          selected
            ? {
                exists: keys.length,
                uidValidity: selected.uidValidity,
              }
            : null
        );
      },
      uids: (low, high, lastUid) => {
        idle();
        if (mailboxChanged) {
          return Promise.reject(
            Object.assign(new Error("mailbox changed"), {
              responseStatus: "NO",
            })
          );
        }
        this.searches.push([low, high]);
        const found = [...(selected?.messages.keys() ?? [])]
          .toSorted((a, b) => a - b)
          .slice(low - 1, high)
          .filter((uid) => uid > lastUid);
        if (this.expungeAfterSearch !== null) {
          selected?.messages.delete(this.expungeAfterSearch);
          this.expungeAfterSearch = null;
          mailboxChanged = true;
        }
        return Promise.resolve(found);
      },
    };
  }
}

const setup = (quotaSoftBytes = 10_000_000) => {
  const db = openNodeDb();
  migrate(db);
  const clock = { now: NOW };
  const store = new AccountStore(db, { now: () => clock.now });
  store.initialize("a1");
  store.writeSettings({ ...store.settings(), quotaSoftBytes });
  store
    .createImport({
      credentialExpiresAt: NOW + 7 * DAY,
      encryptedPassword: "sealed",
      folderMap: null,
      host: "imap.example.net",
      id: "i1",
      port: 993,
      username: "me@example.net",
    })
    .unwrap();
  const server = new FakeServer();
  const objects = new Map<string, number>();
  const retained: string[] = [];
  const bucket = new FakeBucket();
  const blobs = blobAccess(
    bucket as unknown as R2Bucket,
    "a1",
    () => clock.now
  );
  /** Temporary Uploads ended, in order. */
  const discarded: string[] = [];
  let uploads = 0;
  /** Hashes the blob delete job removed lately, and every write of a body by its hash. */
  const deleted = new Set<string>();
  const writes: string[] = [];
  const account = (importId: string) =>
    directImportAccount(
      localImportAccount(store, importId, {
        discardUpload: (target, blobId) => {
          target.expireUpload(blobId);
          discarded.push(blobId);
        },
        now: () => clock.now,
        recentlyDeleted: (hash) => deleted.has(hash),
        reschedule: () => null,
        retainUnheld: (_store, written) => {
          retained.push(...written.map((entry) => entry.hash));
        },
      })
    );
  const deps = (overrides: Partial<SliceDeps> = {}): SliceDeps => ({
    account: account(overrides.importId ?? "i1"),
    connect: () => Promise.resolve(server.connect()),
    createUpload: async () => {
      uploads += 1;
      return {
        blobId: `utmp${uploads}`,
        upload: await bucket.createMultipartUpload(`acct/a1/up/tmp${uploads}`),
      };
    },
    deadline: clock.now + 8 * MINUTE,
    hardDeadline: clock.now + 11 * MINUTE,
    importId: "i1",
    maxSize: LIMIT,
    now: () => clock.now,
    parses: parseAllowance(),
    storeMessage: (raw, listed) => {
      const hash = createHash("sha256").update(raw).digest("hex");
      listed(hash);
      writes.push(hash);
      const put = !objects.has(hash);
      objects.set(hash, raw.byteLength);
      return Promise.resolve({ hash, put, size: raw.byteLength });
    },
    streamUpload: (upload, written, receivedAt) =>
      blobs.streamUpload?.(upload, written, {
        receivedAt,
        store: store.blobStatus(upload.sha256) !== "referenced",
      }) ?? Promise.resolve(null),
    ...overrides,
  });
  const emails = () =>
    store
      .listEmailIds()
      .map((id) => store.getEmail(id))
      .filter((email) => email !== null);
  const mailboxName = (id: string) =>
    store.listMailboxes().find((m) => m.id === id)?.name;
  return {
    account,
    bucket,
    clock,
    db,
    deleted,
    deps,
    discarded,
    emails,
    mailboxName,
    objects,
    retained,
    server,
    store,
    writes,
  };
};

describe("a slice", () => {
  test("a body the blob delete job removed lately is written again once its Email holds it (ADR 0039)", async () => {
    const s = setup();
    const first = mail("first");
    s.server.add("INBOX", null, [message(first), message(mail("second"))]);
    const hash = createHash("sha256").update(first).digest("hex");
    s.deleted.add(hash);
    expect(await runImportSlice(s.deps())).toMatchObject({
      imported: 2,
      outcome: "finished",
    });
    expect(s.writes.filter((written) => written === hash)).toHaveLength(2);
    expect(s.writes).toHaveLength(3);
  });

  test("a commit drops a message at or below the folder's committed UID", async () => {
    const s = setup();
    s.server.add("INBOX", null, [message(mail("kept"))]);
    await runImportSlice(s.deps({ maxGroups: 0 }));
    patchFolder(s.store, "i1", 0, { lastUid: 1, uidValidity: 1 });
    const outcome = await s
      .account("i1")
      .commit(0, [{ size: 10, skipped: "deleted", subject: null, uid: 1 }], {
        slow: false,
        written: [],
      });
    expect(outcome).toMatchObject({ handled: 1, skipped: 0 });
  });

  test("imports every folder in order and finishes, deleting the credential", async () => {
    const s = setup();
    const one = mail("one");
    const two = mail("two");
    s.server.add("INBOX", null, [
      message(one, ["\\Seen"], "2019-05-06T07:08:09.000Z"),
      message(two, ["\\Flagged", "$Forwarded", "Work"]),
    ]);
    s.server.add("Work", null, [message(one, ["\\Seen"])]);
    s.server.add("Sent", "\\Sent", [message(mail("sent"), ["\\Seen"])]);
    s.server.add("[Gmail]/All Mail", "\\All", [
      message(one),
      message(two),
      message(mail("archived"), ["\\Seen"]),
    ]);
    s.server.add("Spam", "\\Junk", [message(mail("spam"))]);
    s.server.add("Trash", "\\Trash", [message(two)]);
    // Imported mail sets off no vacation reply, redirect or send.
    s.store
      .setVacation({ isEnabled: true, subject: "Away", textBody: "Away" })
      .unwrap();
    s.db.run("DELETE FROM jobs");
    const result = await runImportSlice(s.deps());
    expect(s.db.exec("SELECT kind FROM jobs")).toEqual([]);
    expect(s.db.exec("SELECT 1 FROM vacation_replied")).toEqual([]);
    expect(result).toMatchObject({
      duplicates: 4,
      imported: 5,
      next: null,
      outcome: "finished",
    });
    const view = s.store.getImport("i1");
    expect(view).toMatchObject({
      credentialExpiresAt: null,
      status: "completed",
    });
    expect(s.store.importCredential("i1")).toBeNull();
    expect(
      (view?.progress ?? []).map((folder) => [
        folder.folder,
        folder.imported,
        folder.duplicates,
      ])
    ).toEqual([
      ["INBOX", 2, 0],
      ["Sent", 1, 0],
      ["Work", 0, 1],
      ["Spam", 1, 0],
      ["Trash", 0, 1],
      ["[Gmail]/All Mail", 1, 2],
    ]);
    const placed = Object.fromEntries(
      s.emails().map((email) => [
        email.subject,
        {
          keywords: email.keywords.toSorted(),
          mailboxes: email.mailboxIds.map(s.mailboxName).toSorted(),
          receivedAt: email.receivedAt,
        },
      ])
    );
    expect(placed).toMatchObject({
      archived: { mailboxes: ["Archive"] },
      one: {
        keywords: ["$seen"],
        mailboxes: ["Inbox", "Work"],
        receivedAt: "2019-05-06T07:08:09.000Z",
      },
      sent: { mailboxes: ["Sent"] },
      spam: { keywords: ["$junk"], mailboxes: ["Junk"] },
      two: {
        keywords: ["$flagged", "$forwarded", "work"],
        mailboxes: ["Inbox"],
      },
    });
    const parents = s.store
      .listMailboxes()
      .filter((m) => m.name === "Work")
      .map((m) => s.mailboxName(String(m.parentId)));
    expect(parents).toEqual(["Imported"]);
    // Explicit UID sets of at most 50, never a range.
    expect(
      s.server.sets.every((set) => set.length <= FETCH_BATCH && set.length > 0)
    ).toBe(true);
  });

  test("stops at the deadline and the next slice resumes from lastUid", async () => {
    const s = setup();
    s.server.add(
      "INBOX",
      null,
      Array.from({ length: 120 }, (_, index) => message(mail(`m${index}`)))
    );
    const between = () => {
      s.clock.now += 5 * MINUTE;
      return Promise.resolve();
    };
    const first = await runImportSlice(s.deps({ between }));
    expect(first).toMatchObject({ imported: 100, next: 1000, outcome: "more" });
    expect(s.store.getImport("i1")?.progress[0]).toMatchObject({
      done: false,
      lastUid: 100,
      total: 120,
    });
    const second = await runImportSlice(s.deps({ between }));
    expect(second).toMatchObject({ imported: 20, outcome: "finished" });
    expect(s.emails()).toHaveLength(120);
    expect(s.server.logins).toBe(2);
    expect(s.server.sets.flat().filter((uid) => uid <= 100).length).toBe(200);
  });

  test("skips \\Deleted and messages declared over the limit", async () => {
    const s = setup();
    s.server.add("INBOX", null, [
      message(mail("kept")),
      message(mail("deleted"), ["\\Deleted"]),
      { ...message(mail("huge")), size: LIMIT + 1 },
    ]);
    await runImportSlice(s.deps());
    expect(s.store.getImport("i1")?.progress[0]).toMatchObject({
      imported: 1,
      lastUid: 3,
      skipped: 2,
    });
    // Bodies were asked for the kept message alone.
    expect(s.server.sets.at(-1)).toEqual([1]);
  });

  test("a renumbered folder is read again from the start", async () => {
    const s = setup();
    s.server.add("INBOX", null, [message(mail("a")), message(mail("b"))]);
    s.server.add("Later", null, [message(mail("c"))]);
    const between = () => {
      s.clock.now += 10 * MINUTE;
      return Promise.resolve();
    };
    await runImportSlice(s.deps({ between }));
    expect(s.store.getImport("i1")?.progress[0]?.uidValidity).toBe(1);
    const inbox = s.server.folders.get("INBOX");
    if (inbox) {
      inbox.uidValidity = 2;
      inbox.messages = new Map([
        [7, message(mail("a"))],
        [8, message(mail("b"))],
      ]);
    }
    const progress = s.store.getImport("i1")?.progress ?? [];
    s.store.updateImport("i1", {
      progress: progress.map((folder, index) =>
        index === 0 ? { ...folder, done: false } : folder
      ),
    });
    const result = await runImportSlice(s.deps());
    expect(result).toMatchObject({
      duplicates: 2,
      imported: 1,
      outcome: "finished",
    });
    expect(s.store.getImport("i1")?.progress[0]).toMatchObject({
      lastUid: 8,
      uidValidity: 2,
    });
    expect(s.emails()).toHaveLength(3);
  });

  test("pauses at the soft limit and resumes once there is room", async () => {
    const big = mail("big", "big", `X-Pad: ${"x".repeat(4000)}\r\n`);
    const s = setup(0);
    s.store.writeSettings({
      ...s.store.settings(),
      quotaSoftBytes: s.store.usedBytes() + big.byteLength + 10,
    });
    s.server.add("INBOX", null, [message(big), message(mail("next"))]);
    const paused = await runImportSlice(s.deps());
    expect(paused).toMatchObject({
      imported: 1,
      next: null,
      outcome: "paused",
    });
    const view = s.store.getImport("i1");
    expect(view).toMatchObject({
      error: { type: "overQuota" },
      status: "paused:quota",
    });
    expect(view?.progress[0]?.lastUid).toBe(1);
    expect(s.store.importCredential("i1")).toBe("sealed");
    const started: string[] = [];
    expect(
      importJob(s.store, s.store.settings(), NOW, (id) => started.push(id))
    ).toBe(QUOTA_RECHECK);
    expect(started).toEqual([]);
    s.store.writeSettings({
      ...s.store.settings(),
      quotaSoftBytes: 10_000_000,
    });
    expect(
      importJob(s.store, s.store.settings(), NOW, (id) => started.push(id))
    ).toBe(SLICE_LEASE);
    expect(started).toEqual(["i1"]);
    expect(s.store.getImport("i1")?.status).toBe("running");
    expect(await runImportSlice(s.deps())).toMatchObject({
      imported: 1,
      outcome: "finished",
    });
  });

  test("a User's pause or cancel ends the slice after the batch in flight", async () => {
    const s = setup();
    s.server.add(
      "INBOX",
      null,
      Array.from({ length: 60 }, (_, index) => message(mail(`p${index}`)))
    );
    const between = () => {
      s.store.updateImport("i1", { status: "paused" }).unwrap();
      return Promise.resolve();
    };
    expect(await runImportSlice(s.deps({ between }))).toMatchObject({
      imported: 50,
      outcome: "paused",
    });
    expect(await runImportSlice(s.deps())).toMatchObject({ outcome: "paused" });
    s.store.updateImport("i1", { status: "canceled" }).unwrap();
    expect(await runImportSlice(s.deps())).toMatchObject({
      outcome: "stopped",
    });
    expect(s.emails()).toHaveLength(50);
  });

  test("a refused login fails the Import and deletes the credential", async () => {
    const s = setup();
    s.server.refuse = new ImportFatalError(
      "authenticationFailed",
      "the server refused the login: [AUTHENTICATIONFAILED]"
    );
    expect(await runImportSlice(s.deps())).toMatchObject({
      next: null,
      outcome: "failed",
    });
    expect(s.store.getImport("i1")).toMatchObject({
      credentialExpiresAt: null,
      error: { type: "authenticationFailed" },
      status: "failed",
    });
    expect(JSON.stringify(s.store.getImport("i1"))).not.toContain("sealed");
  });

  test("connection failures back off for 48 hours before failing the Import", async () => {
    const s = setup();
    s.server.refuse = new Error("connect ECONNREFUSED");
    expect(await runImportSlice(s.deps())).toMatchObject({
      next: MINUTE,
      outcome: "retry",
    });
    expect(await runImportSlice(s.deps())).toMatchObject({
      next: 2 * MINUTE,
      outcome: "retry",
    });
    expect(s.store.getImport("i1")).toMatchObject({
      error: { type: "connectionFailed" },
      failures: 2,
      status: "running",
    });
    for (let attempt = 2; attempt < 53; attempt += 1) {
      expect(await runImportSlice(s.deps())).toMatchObject({
        outcome: "retry",
      });
    }
    expect(await runImportSlice(s.deps())).toMatchObject({ outcome: "failed" });
    expect(s.store.importCredential("i1")).toBeNull();
  });

  test("progress within a platform-killed slice does not erase its kill marker", () => {
    const s = setup();
    s.store
      .updateImport("i1", {
        error: {
          at: NOW - MINUTE,
          description: "temporary refusal",
          repeats: 4,
          type: "loginFailed",
        },
      })
      .unwrap();
    expect(beginSlice(s.store, "i1", NOW).failed).toBe(false);
    startProgress(s.store, "i1", [
      {
        folder: "INBOX",
        target: { role: "inbox" },
        view: false,
      },
    ]);
    patchFolder(s.store, "i1", 0, { lastUid: 1 });
    s.store.commitImported("i1", 0, [{ skipped: "tooLarge", uid: 2 }]).unwrap();
    expect(s.store.getImport("i1")?.error).toMatchObject({
      repeats: 0,
      type: "sliceRunning",
    });
    expect(s.store.getImport("i1")?.error).not.toHaveProperty("previousType");
    expect(beginSlice(s.store, "i1", NOW + MINUTE).failed).toBe(false);
    expect(beginSlice(s.store, "i1", NOW + 2 * MINUTE).failed).toBe(false);
    expect(beginSlice(s.store, "i1", NOW + 3 * MINUTE).failed).toBe(true);
    expect(s.store.getImport("i1")).toMatchObject({
      error: { type: "noProgress" },
      status: "failed",
    });
    expect(s.store.importCredential("i1")).toBeNull();
  });

  test("a failed R2 write keeps the batch for the next slice and every written object is retained", async () => {
    const s = setup();
    s.server.add("INBOX", null, [message(mail("a")), message(mail("b"))]);
    let writes = 0;
    const flaky: SliceDeps["storeMessage"] = (raw, listed) => {
      writes += 1;
      if (writes === 2) {
        return Promise.reject(new Error("R2 put failed"));
      }
      return s.deps().storeMessage(raw, listed);
    };
    expect(await runImportSlice(s.deps({ storeMessage: flaky }))).toMatchObject(
      { outcome: "retry" }
    );
    expect(s.emails()).toHaveLength(0);
    expect(s.retained).toHaveLength(1);
    expect(s.store.getImport("i1")?.progress[0]?.lastUid).toBe(0);
    expect(await runImportSlice(s.deps())).toMatchObject({
      imported: 2,
      outcome: "finished",
    });
  });
});

describe("a slice's bounds", () => {
  test("a slice parses within one allowance, and the next resumes after the last commit", async () => {
    const s = setup(100_000_000);
    s.server.add(
      "INBOX",
      null,
      Array.from({ length: 300 }, (_, index) => message(mail(`a${index}`)))
    );
    const parses = parseAllowance();
    const first = await runImportSlice(s.deps({ parses }));
    // About 210 KiB each once parsed and stored (ADR 0047): some 160 of them.
    expect(first).toMatchObject({ next: 1000, outcome: "more" });
    expect(first.imported).toBeGreaterThan(100);
    expect(first.imported).toBeLessThan(300);
    expect(parses.bytes).toBeLessThan(1024 * 1024);
    const lastUid = s.store.getImport("i1")?.progress[0]?.lastUid;
    expect(lastUid).toBe(first.imported);
    expect(s.server.bodied.filter((uid) => uid <= first.imported)).toHaveLength(
      first.imported
    );
    const second = await runImportSlice(s.deps());
    expect(second).toMatchObject({
      imported: 300 - first.imported,
      outcome: "finished",
    });
    expect(s.emails()).toHaveLength(300);
  });

  test("a message near the import limit streams only as a slice's first parse", async () => {
    const s = setup(100_000_000);
    s.server.add("INBOX", null, [
      message(mail("small")),
      // 24 MiB: a bound of about 49 MiB, past what is left after the small one's.
      message(
        mail("large", "large", `X-Pad: ${"x".repeat(3 * MAX_GROUPED)}\r\n`)
      ),
    ]);
    expect(await runImportSlice(s.deps())).toMatchObject({
      imported: 1,
      outcome: "more",
    });
    expect(s.server.chunks).toEqual([]);
    expect(await runImportSlice(s.deps())).toMatchObject({
      imported: 1,
      outcome: "finished",
    });
  });

  test("a slice describes at most 2,000 UIDs", async () => {
    const s = setup();
    s.server.add(
      "INBOX",
      null,
      Array.from({ length: DESCRIBED_PER_SLICE + 10 }, () =>
        message(mail("gone"), ["\\Deleted"])
      )
    );
    expect(await runImportSlice(s.deps())).toMatchObject({
      outcome: "more",
      skipped: DESCRIBED_PER_SLICE,
    });
    expect(await runImportSlice(s.deps())).toMatchObject({
      outcome: "finished",
      skipped: 10,
    });
  });

  test("a body that breaks the session's bounds is narrowed down, skipped and named", async () => {
    const s = setup();
    s.server.add(
      "INBOX",
      null,
      Array.from({ length: 5 }, (_, index) => ({
        ...message(mail(`b${index}`)),
        // The server understates every size.
        size: 100,
      }))
    );
    s.server.poison.add(3);
    const result = await runImportSlice(s.deps());
    expect(result).toMatchObject({
      imported: 4,
      outcome: "finished",
      skipped: 1,
    });
    expect(s.store.getImport("i1")?.skippedMessages).toEqual([
      { folder: "INBOX", reason: "tooLarge", size: 100, subject: "b2", uid: 3 },
    ]);
    // One login, then one per narrowing step past the offender.
    expect(s.server.logins).toBeGreaterThan(1);
  });

  test("a body over the limit is skipped whatever size the server declared", async () => {
    const s = setup(100_000_000);
    const huge = new Uint8Array(21 * MIB).fill(65);
    s.server.add("INBOX", null, [
      { ...message(huge), size: 10 },
      message(mail("small")),
    ]);
    const result = await runImportSlice(s.deps({ maxSize: 20 * MIB }));
    expect(result).toMatchObject({ imported: 1, skipped: 1 });
    // It broke the grouped bound, was tried in chunks, and stopped at the first chunk past the limit.
    expect(s.store.getImport("i1")?.skippedMessages[0]).toMatchObject({
      reason: "tooLarge",
      size: 21 * MIB,
      uid: 1,
    });
    expect(s.bucket.counts).toMatchObject({
      aborts: 1,
      completes: 0,
      parts: 4,
    });
    expect(s.bucket.openUploads()).toBe(0);
  });

  test("a group stops taking bodies past its byte budget; the rest follow in the next group", async () => {
    const s = setup(100_000_000);
    const pad = "x".repeat(3 * 1024 * 1024);
    s.server.add(
      "INBOX",
      null,
      Array.from({ length: 4 }, (_, index) => ({
        ...message(mail(`big${index}`, `big${index}`, `X-Pad: ${pad}\r\n`)),
        size: 100,
      }))
    );
    // An allowance that takes them all: the group's own byte budget is counted here.
    const result = await runImportSlice(
      s.deps({ parses: { bytes: Number.POSITIVE_INFINITY } })
    );
    expect(result).toMatchObject({ imported: 4, outcome: "finished" });
    // 8 MiB per group of raw bytes: three commits, each under the import lease.
    expect(result.batches).toBeGreaterThan(1);
  });

  test("a slice past its deadline starts nothing, and counts as a slice without progress", async () => {
    const s = setup();
    s.server.add(
      "INBOX",
      null,
      Array.from({ length: 60 }, (_, index) => message(mail(`d${index}`)))
    );
    // The first slice plans the folders, which is progress; then it is out of time.
    expect(await runImportSlice(s.deps({ maxGroups: 0 }))).toMatchObject({
      batches: 0,
      outcome: "more",
    });
    expect(await runImportSlice(s.deps({ deadline: NOW - 1 }))).toMatchObject({
      batches: 0,
      next: MINUTE,
      outcome: "retry",
    });
    expect(s.store.getImport("i1")).toMatchObject({
      error: { type: "noProgress" },
      failures: 1,
    });
    // The test-only group cap: one group per slice, and the count of failures is reset.
    expect(await runImportSlice(s.deps({ maxGroups: 1 }))).toMatchObject({
      batches: 1,
      imported: 50,
      outcome: "more",
    });
    expect(s.store.getImport("i1")?.failures).toBe(0);
  });

  test("a later slice of a turn that made progress hands over when out of time, without backing off", async () => {
    const s = setup();
    s.server.add(
      "INBOX",
      null,
      Array.from({ length: 60 }, (_, index) => message(mail(`d${index}`)))
    );
    await runImportSlice(s.deps({ maxGroups: 0 }));
    // Started just before the turn's budget ran out, as the last slice of a turn is.
    expect(
      await runImportSlice(s.deps({ deadline: NOW - 1, followsProgress: true }))
    ).toMatchObject({
      batches: 0,
      next: 1000,
      outcome: "more",
      progressed: false,
    });
    expect(s.store.getImport("i1")?.error).toBeNull();
  });

  test("a later slice of a turn does not skip a body that misses the turn's deadline", async () => {
    const s = setup();
    s.server.add("INBOX", null, [message(mail("slow")), message(mail("next"))]);
    await runImportSlice(s.deps({ maxGroups: 0 }));
    s.server.hang = true;
    const result = await runImportSlice(
      s.deps({
        deadline: NOW + 20,
        followsProgress: true,
        hardDeadline: NOW + 1000,
        now: () => (s.server.holds > 0 ? NOW + 20 : NOW),
      })
    );
    // Left for the next turn, whose first slice has the time to wait for it.
    expect(result).toMatchObject({ outcome: "more", skipped: 0 });
    expect(s.store.getImport("i1")?.skippedMessages).toEqual([]);
    expect(s.store.getImport("i1")?.progress[0]?.lastUid).toBe(0);
  });

  test("a slice logs where its time went and the bytes it fetched", async () => {
    const s = setup();
    const raws = [mail("t1"), mail("t2")];
    s.server.add(
      "INBOX",
      null,
      raws.map((raw) => message(raw))
    );
    // Each wait advances the clock by a millisecond.
    let clock = NOW;
    const result = await runImportSlice(
      s.deps({
        now: () => {
          clock += 1;
          return clock;
        },
      })
    );
    expect(result).toMatchObject({ imported: 2, outcome: "finished" });
    expect(result.fetchedBytes).toBe(
      raws.reduce((sum, raw) => sum + raw.byteLength, 0)
    );
    for (const phase of ["fetchMs", "putMs", "commitMs", "stepsMs"] as const) {
      expect(result[phase]).toBeGreaterThan(0);
    }
    expect(result.sliceMs).toBeGreaterThanOrEqual(
      result.fetchMs + result.putMs + result.commitMs + result.stepsMs
    );
  });

  test("a slice stops at its R2 write budget", async () => {
    const s = setup();
    s.server.add(
      "INBOX",
      null,
      Array.from({ length: 120 }, (_, index) => message(mail(`p${index}`)))
    );
    const result = await runImportSlice(s.deps({ maxPuts: 60 }));
    expect(result).toMatchObject({ imported: 100, outcome: "more", puts: 100 });
  });

  test("a session that never answers is cut short at the hard deadline", async () => {
    const s = setup();
    s.server.add("INBOX", null, [message(mail("slow"))]);
    // A first slice plans the folders; the next one hangs on its first body.
    await runImportSlice(s.deps({ maxGroups: 0 }));
    s.server.hang = true;
    const result = await runImportSlice(s.deps({ hardDeadline: NOW + 50 }));
    // Cut short before it committed anything: a slice without progress, which backs off.
    expect(result).toMatchObject({ outcome: "retry" });
    expect(s.store.getImport("i1")).toMatchObject({
      error: { type: "noProgress" },
      failures: 1,
      status: "running",
    });
  });

  test("a group whose bodies miss the deadline after progress waits for the next slice", async () => {
    const s = setup();
    s.server.add("INBOX", null, [
      // Declared at 8 MiB, so a group alone.
      { ...message(mail("first")), size: 8 * 1024 * 1024 },
      message(mail("second")),
      message(mail("third")),
    ]);
    const { storeMessage } = s.deps();
    const result = await runImportSlice(
      s.deps({
        deadline: NOW + 50,
        hardDeadline: NOW + 1000,
        now: () => (s.server.holds > 0 ? NOW + 50 : NOW),
        storeMessage: (raw, listed) => {
          // The bodies after the first never arrive.
          s.server.hang = true;
          return storeMessage(raw, listed);
        },
      })
    );
    expect(result).toMatchObject({ imported: 1, outcome: "more", skipped: 0 });
    expect(s.store.getImport("i1")?.progress[0]?.lastUid).toBe(1);
    expect(s.store.getImport("i1")?.skippedMessages).toEqual([]);
    expect(s.server.logins).toBe(1);
  });

  test("a body that does not arrive in a slice without other progress is skipped as tooSlow, alone", async () => {
    const s = setup();
    const slow = mail("slow");
    s.server.add("INBOX", null, [message(slow), message(mail("next"))]);
    await runImportSlice(s.deps({ maxGroups: 0 }));
    s.server.hang = true;
    const result = await runImportSlice(
      s.deps({
        deadline: NOW + 20,
        hardDeadline: NOW + 1000,
        now: () => (s.server.holds > 0 ? NOW + 20 : NOW),
      })
    );
    // The message queued behind it is left for the next slice, with no reconnect. The skip is no
    // progress, so the slice backs off.
    expect(result).toMatchObject({
      imported: 0,
      next: MINUTE,
      outcome: "retry",
      skipped: 1,
    });
    expect(s.store.getImport("i1")).toMatchObject({
      error: { type: "noProgress" },
      failures: 1,
    });
    expect(s.store.getImport("i1")?.progress[0]?.lastUid).toBe(1);
    expect(s.store.getImport("i1")?.skippedMessages).toEqual([
      {
        folder: "INBOX",
        reason: "tooSlow",
        size: slow.byteLength,
        subject: "slow",
        uid: 1,
      },
    ]);
    expect(s.server.logins).toBe(2);
    s.server.hang = false;
    expect(await runImportSlice(s.deps())).toMatchObject({
      imported: 1,
      outcome: "finished",
    });
  });

  test("a server that never sends a body skips one message per slice, backs off, and fails the Import", async () => {
    const s = setup();
    s.server.add(
      "INBOX",
      null,
      Array.from({ length: 60 }, (_, index) => message(mail(`n${index}`)))
    );
    s.server.hang = true;
    const results: Awaited<ReturnType<typeof runImportSlice>>[] = [];
    while (results.at(-1)?.outcome !== "failed" && results.length < 60) {
      const { holds } = s.server;
      results.push(
        await runImportSlice(
          s.deps({
            deadline: NOW + 10,
            hardDeadline: NOW + 1000,
            now: () => (s.server.holds > holds ? NOW + 10 : NOW),
          })
        )
      );
    }
    // The first slice planned the folders, which is progress; each later one skipped one message.
    expect(results[0]).toMatchObject({ outcome: "more", skipped: 0 });
    expect(results.slice(1).every((result) => result.skipped === 1)).toBe(true);
    expect(results.slice(1, 4).map((result) => result.next)).toEqual([
      MINUTE,
      2 * MINUTE,
      4 * MINUTE,
    ]);
    expect(results).toHaveLength(55);
    expect(s.store.getImport("i1")).toMatchObject({
      error: { type: "noProgress" },
      status: "failed",
    });
    expect(s.store.getImport("i1")?.skippedMessages).toHaveLength(54);
  });

  test("a body received before the deadline commits after its R2 write settles", async () => {
    const s = setup();
    s.server.add("INBOX", null, [
      message(mail("first")),
      message(mail("slow")),
    ]);
    await runImportSlice(s.deps({ maxGroups: 0 }));
    s.server.hangAfter = 1;
    const { storeMessage } = s.deps();
    const result = await runImportSlice(
      s.deps({
        deadline: NOW + 20,
        hardDeadline: NOW + 1000,
        now: () => (s.server.holds > 0 ? NOW + 20 : NOW),
        storeMessage: async (raw, listed) => {
          // oxlint-disable-next-line promise/avoid-new -- models an R2 write crossing the fetch deadline
          await new Promise<void>((resolve) => {
            setTimeout(resolve, 40);
          });
          return storeMessage(raw, listed);
        },
      })
    );
    expect(result).toMatchObject({ imported: 1, outcome: "more" });
    expect(s.store.getImport("i1")?.progress[0]?.lastUid).toBe(1);
  });

  test("every object written before a failure gets its cleanup row", async () => {
    const s = setup();
    s.server.add(
      "INBOX",
      null,
      Array.from({ length: 5 }, (_, index) => message(mail(`w${index}`)))
    );
    s.server.breakAfter = 3;
    const slow: SliceDeps["storeMessage"] = async (raw, listed) => {
      // oxlint-disable-next-line promise/avoid-new -- a write still in flight when the session fails
      await new Promise((resolve) => {
        setTimeout(resolve, 20);
      });
      return s.deps().storeMessage(raw, listed);
    };
    expect(await runImportSlice(s.deps({ storeMessage: slow }))).toMatchObject({
      outcome: "retry",
    });
    expect(s.retained).toHaveLength(3);
    expect(s.emails()).toHaveLength(0);
  });

  test("a login refused without a definite code is retried, not failed", async () => {
    const s = setup();
    s.server.refuse = Object.assign(new Error("Too many connections"), {
      authenticationFailed: true,
      responseStatus: "NO",
    });
    expect(await runImportSlice(s.deps())).toMatchObject({ outcome: "retry" });
    expect(s.store.getImport("i1")).toMatchObject({
      error: { type: "loginFailed" },
      status: "running",
    });
    expect(s.store.importCredential("i1")).toBe("sealed");
  });

  test("more folders than an Import reads fail it before any Mailbox is made", async () => {
    const s = setup();
    for (let index = 0; index <= 1000; index += 1) {
      s.server.add(`F${index}`, null, []);
    }
    const before = s.store.listMailboxes().length;
    expect(await runImportSlice(s.deps())).toMatchObject({ outcome: "failed" });
    expect(s.store.getImport("i1")).toMatchObject({
      error: { type: "tooManyFolders" },
      status: "failed",
    });
    expect(s.store.listMailboxes()).toHaveLength(before);
  });
});

describe("groups that cannot progress, and a hostile server", () => {
  test("an oversized body arriving first does not stall the group: it narrows and both import", async () => {
    const s = setup(100_000_000);
    const pad = "x".repeat(9 * 1024 * 1024);
    s.server.add("INBOX", null, [
      { ...message(mail("a")), size: 100 },
      { ...message(mail("b", "b", `X-Pad: ${pad}\r\n`)), size: 100 },
    ]);
    // UID 2 (9 MiB) comes first and fills the group's budget before UID 1 is taken.
    s.server.descending = true;
    const result = await runImportSlice(s.deps());
    expect(result).toMatchObject({ imported: 2, outcome: "finished" });
    expect(s.store.getImport("i1")?.progress[0]?.lastUid).toBe(2);
    // Every object written for the stalled attempt has its cleanup row.
    expect(s.retained.length).toBeGreaterThan(0);
  });

  test("a UID sent twice in one FETCH is taken once and every write is listed", async () => {
    const s = setup();
    const first = mail("dup");
    s.server.add("INBOX", null, [message(first), message(mail("next"))]);
    s.server.twice.set(1, mail("dup-other-bytes"));
    const listed: string[] = [];
    const writes: string[] = [];
    const storeMessage: SliceDeps["storeMessage"] = (raw, onListed) =>
      s
        .deps()
        .storeMessage(raw, (hash) => {
          listed.push(hash);
          onListed(hash);
        })
        .then((stored) => {
          writes.push(stored.hash);
          return stored;
        });
    expect(await runImportSlice(s.deps({ storeMessage }))).toMatchObject({
      imported: 2,
      outcome: "finished",
    });
    expect(writes).toHaveLength(2);
    expect(listed).toEqual(writes);
  });

  test("R2 writes that never settle fail the group by their deadline and release the lease", async () => {
    const s = setup();
    s.server.add("INBOX", null, [message(mail("stuck"))]);
    // oxlint-disable-next-line promise/avoid-new -- a write that never settles
    const never = new Promise<never>(() => {
      // never settles
    });
    const storeMessage: SliceDeps["storeMessage"] = (raw, listed) => {
      listed(createHash("sha256").update(raw).digest("hex"));
      return never;
    };
    const result = await runImportSlice(
      s.deps({ putDeadline: 50, storeMessage })
    );
    expect(result).toMatchObject({ outcome: "retry" });
    expect(s.retained).toHaveLength(1);
    expect(s.store.getImport("i1")?.error?.description).toMatch(
      /did not settle/u
    );
  });

  test("logins refused without a definite code fail the Import after five in a row", async () => {
    const s = setup();
    s.server.add("INBOX", null, [message(mail("x"))]);
    await runImportSlice(s.deps({ maxGroups: 0 }));
    s.server.refuse = Object.assign(
      new Error("the server refused the login: NO LOGIN failed."),
      {
        authenticationFailed: true,
        responseStatus: "NO",
      }
    );
    const outcomes: string[] = [];
    for (let attempt = 0; attempt < 5; attempt += 1) {
      const result = await runImportSlice(s.deps());
      outcomes.push(result.outcome);
    }
    expect(outcomes).toEqual(["retry", "retry", "retry", "retry", "failed"]);
    expect(s.store.getImport("i1")).toMatchObject({
      credentialExpiresAt: null,
      error: { type: "loginFailed" },
      status: "failed",
    });
  });

  test("a folder is searched by message count and finishes", async () => {
    const s = setup();
    s.server.add("INBOX", null, [
      message(mail("one")),
      message(mail("two")),
      message(mail("three")),
    ]);
    const result = await runImportSlice(s.deps());
    expect(result).toMatchObject({ imported: 3, outcome: "finished" });
    expect(s.server.searches).toEqual([[1, 3]]);
    expect(s.store.getImport("i1")?.progress[0]).toMatchObject({
      done: true,
      lastUid: 3,
    });
  });

  test("an expunge between sequence windows retries before shifted tail mail is missed", async () => {
    const s = setup();
    const tooLarge = {
      ...message(mail("already scanned")),
      size: LIMIT + 1,
    };
    s.server.add("INBOX", null, [
      ...Array.from({ length: SEARCH_WINDOW }, () => tooLarge),
      message(mail("shifted tail")),
    ]);
    // Planned, then all but the window's last UID read: a slice describes at most 2,000.
    await runImportSlice(s.deps({ maxGroups: 0 }));
    patchFolder(s.store, "i1", 0, {
      lastUid: SEARCH_WINDOW - 1,
      uidValidity: 1,
    });
    s.server.expungeAfterSearch = 1;
    expect(await runImportSlice(s.deps())).toMatchObject({
      outcome: "retry",
      skipped: 1,
    });
    expect(s.store.getImport("i1")?.progress[0]?.lastUid).toBe(SEARCH_WINDOW);
    expect(await runImportSlice(s.deps())).toMatchObject({
      imported: 1,
      outcome: "finished",
    });
    expect(s.store.getImport("i1")?.progress[0]?.lastUid).toBe(
      SEARCH_WINDOW + 1
    );
  });

  test("a session cut short opens no new connection", async () => {
    let cut = false;
    let logins = 0;
    const session = new Session(
      () => {
        logins += 1;
        return Promise.reject(new Error("unused"));
      },
      {} as ImportView,
      () => cut
    );
    cut = true;
    await expect(session.connect()).rejects.toBeInstanceOf(ImportCutShortError);
    await expect(session.reconnect()).rejects.toBeInstanceOf(
      ImportCutShortError
    );
    expect(logins).toBe(0);
  });

  test("a session cut aborts a login already in progress", async () => {
    let aborted = false;
    const session = new Session(
      (_view, signal) =>
        // oxlint-disable-next-line promise/avoid-new -- rejected by the abort signal
        new Promise<ImportSource>((_resolve, reject) => {
          signal.addEventListener(
            "abort",
            () => {
              aborted = true;
              reject(new Error("login aborted"));
            },
            { once: true }
          );
        }),
      {} as ImportView,
      () => false
    );
    const connecting = session.connect();
    session.abort();
    await expect(connecting).rejects.toThrow("login aborted");
    expect(aborted).toBe(true);
  });
});

/** A message of `size` bytes, over the grouped bound when `size` passes 8 MiB. */
const large = (size: number, id = "large"): Uint8Array => {
  const bytes = new Uint8Array(size).fill(65);
  bytes.set(mail(id, id, "X-Pad: yes\r\n"));
  return bytes;
};

/** An Account with `room` bytes left under its soft limit and one message to stream. */
const nearLimit = (room: number, raw: Uint8Array, declared = raw.length) => {
  const s = setup(100_000_000);
  s.store.writeSettings({
    ...s.store.settings(),
    quotaSoftBytes: s.store.usedBytes() + room,
  });
  s.server.add("INBOX", null, [{ ...message(raw), size: declared }]);
  return s;
};

describe("a streamed message", () => {
  const SIZE = 9 * MIB;
  /** Milliseconds a message of SIZE needs for its transfer and its stream at the floor rate. */
  const NEEDS = 2 * (20_000 + SIZE / 1000);

  test("streams through a temporary Upload outside the lease, which ends with the commit", async () => {
    const s = setup(100_000_000);
    const raw = large(SIZE);
    s.server.add("INBOX", null, [message(raw), message(mail("small"))]);
    const result = await runImportSlice(s.deps());
    expect(result).toMatchObject({ imported: 2, outcome: "finished" });
    expect(s.server.chunks).toEqual([
      [1, 0],
      [1, 5 * MIB],
    ]);
    expect(s.bucket.counts).toMatchObject({
      aborts: 0,
      completes: 1,
      multiparts: 1,
      parts: 2,
      puts: 1,
    });
    // Its own commit, and the small message's group; the transfer held no lease.
    expect(s.discarded).toEqual(["utmp1"]);
    expect(s.store.upload("utmp1")).toBeNull();
    const [first] = s.emails();
    expect(first?.size).toBe(SIZE);
    // The message's put and the small one's, each checked for its cleanup row in its commit.
    expect(s.retained).toHaveLength(2);
  });

  test("starts only with time left for its transfer and stream, else waits for the next slice", async () => {
    const s = setup(100_000_000);
    s.server.add("INBOX", null, [message(mail("small")), message(large(SIZE))]);
    const result = await runImportSlice(
      s.deps({ hardDeadline: NOW + NEEDS - 1 })
    );
    expect(result).toMatchObject({ imported: 1, outcome: "more" });
    expect(s.server.chunks).toEqual([]);
    expect(s.bucket.counts.multiparts).toBe(0);
    expect(await runImportSlice(s.deps())).toMatchObject({
      imported: 1,
      outcome: "finished",
    });
  });

  test("one that does not arrive is skipped as tooSlow, as progress only once bytes came", async () => {
    const s = setup(100_000_000);
    s.server.add("INBOX", null, [message(large(SIZE)), message(mail("next"))]);
    await runImportSlice(s.deps({ maxGroups: 0 }));
    // Nothing arrives in a slice without other progress: skipped, and the slice backs off.
    s.server.chunkHangAfter = 0;
    const late = () => (s.server.holds > 0 ? NOW + 11 * MINUTE : NOW);
    expect(await runImportSlice(s.deps({ now: late }))).toMatchObject({
      outcome: "retry",
      skipped: 1,
    });
    expect(s.store.getImport("i1")).toMatchObject({
      error: { type: "noProgress" },
    });
    expect(s.store.getImport("i1")?.skippedMessages[0]).toMatchObject({
      reason: "tooSlow",
      size: 0,
    });
    expect(s.bucket.counts).toMatchObject({ aborts: 1, completes: 0 });
    expect(s.bucket.openUploads()).toBe(0);
  });

  test("with the slice to itself, bytes that stop coming make the tooSlow skip progress", async () => {
    const s = setup(100_000_000);
    s.server.add("INBOX", null, [message(large(SIZE)), message(mail("next"))]);
    await runImportSlice(s.deps({ maxGroups: 0 }));
    s.server.chunkHangAfter = 1;
    const late = () => (s.server.holds > 0 ? NOW + 11 * MINUTE : NOW);
    expect(await runImportSlice(s.deps({ now: late }))).toMatchObject({
      outcome: "more",
      skipped: 1,
    });
    expect(s.store.getImport("i1")).toMatchObject({ error: null, failures: 0 });
    expect(s.store.getImport("i1")?.skippedMessages[0]).toMatchObject({
      reason: "tooSlow",
      size: 5 * MIB,
    });
    expect(s.bucket.openUploads()).toBe(0);
  });

  test("one admitted after other progress that runs out of time waits for a slice of its own", async () => {
    const s = setup(100_000_000);
    s.server.add("INBOX", null, [message(mail("first")), message(large(SIZE))]);
    s.server.chunkHangAfter = 1;
    const late = () => (s.server.holds > 0 ? NOW + 11 * MINUTE : NOW);
    expect(await runImportSlice(s.deps({ now: late }))).toMatchObject({
      imported: 1,
      outcome: "more",
      skipped: 0,
    });
    expect(s.store.getImport("i1")?.skippedMessages).toEqual([]);
    expect(s.store.getImport("i1")?.progress[0]?.lastUid).toBe(1);
    expect(s.bucket.counts).toMatchObject({ aborts: 1, completes: 0 });
    // The next slice, which starts with it, has the time.
    s.server.chunkHangAfter = null;
    expect(await runImportSlice(s.deps())).toMatchObject({
      imported: 1,
      outcome: "finished",
    });
  });

  test("an end confirmed by no data at all is not taken as an expunge", async () => {
    const s = setup(100_000_000);
    const raw = large(SIZE);
    s.server.add("INBOX", null, [{ ...message(raw), size: 12 * MIB }]);
    s.server.noDataPastEnd = true;
    expect(await runImportSlice(s.deps())).toMatchObject({
      imported: 1,
      outcome: "finished",
    });
    // Two chunks, the second short, then the end asked for.
    expect(s.server.chunks).toEqual([
      [1, 0],
      [1, 5 * MIB],
      [1, SIZE],
    ]);
    expect(s.emails()[0]?.size).toBe(SIZE);
  });

  test("one whose transfer ends too late for its stream waits for the next slice, its Upload ended", async () => {
    const s = setup(100_000_000);
    s.server.add("INBOX", null, [message(large(SIZE))]);
    await runImportSlice(s.deps({ maxGroups: 0 }));
    const hardDeadline = s.clock.now + 11 * MINUTE;
    const result = await runImportSlice(
      s.deps({
        account: {
          ...s.account("i1"),
          // The Upload's row is written as the transfer ends, which took until the stream no
          // longer fits.
          recordUpload: (upload) => {
            s.clock.now = hardDeadline - 10_000;
            return s.account("i1").recordUpload(upload);
          },
        },
        hardDeadline,
      })
    );
    expect(result).toMatchObject({ imported: 0, outcome: "retry", skipped: 0 });
    expect(s.bucket.counts).toMatchObject({ completes: 1, puts: 0 });
    expect(s.discarded).toEqual(["utmp1"]);
    expect(s.store.upload("utmp1")).toBeNull();
    s.clock.now = NOW;
    expect(await runImportSlice(s.deps())).toMatchObject({
      imported: 1,
      outcome: "finished",
    });
  });

  test("one too large for any slice at the floor rate is skipped unread", async () => {
    const s = setup(100_000_000);
    s.server.add("INBOX", null, [
      { ...message(mail("huge")), size: 300_000_000 },
    ]);
    expect(
      await runImportSlice(s.deps({ maxSize: 500_000_000 }))
    ).toMatchObject({ outcome: "finished", skipped: 1 });
    expect(s.store.getImport("i1")?.skippedMessages[0]).toMatchObject({
      reason: "tooLarge",
    });
    expect(s.server.chunks).toEqual([]);
  });

  test("without room for it and its temporary copy the Import pauses before downloading", async () => {
    const s = nearLimit(SIZE + 2 * MIB, large(SIZE));
    expect(await runImportSlice(s.deps())).toMatchObject({
      imported: 0,
      outcome: "paused",
    });
    expect(s.store.getImport("i1")).toMatchObject({
      error: { size: 2 * SIZE, type: "overQuota" },
      status: "paused:quota",
    });
    expect(s.server.chunks).toEqual([]);
    expect(s.bucket.counts.multiparts).toBe(0);
    // Room for it once does not resume the Import.
    const started: string[] = [];
    importJob(s.store, s.store.settings(), NOW, (id) => started.push(id));
    expect(started).toEqual([]);
  });

  test("a message larger than it declared pauses at the Upload's row or at the commit, for twice its size", async () => {
    // Room for twice what it declares, but not for its Upload: no row, nothing completed.
    const big = 30 * MIB;
    const t = nearLimit(2 * SIZE + MIB, large(big), SIZE);
    expect(await runImportSlice(t.deps())).toMatchObject({ outcome: "paused" });
    expect(t.store.getImport("i1")?.error).toMatchObject({ size: 2 * big });
    expect(t.bucket.counts).toMatchObject({ aborts: 1, completes: 0 });
    expect(t.store.upload("utmp1")).toBeNull();
    // Room for its Upload, not for the Email beside it: the commit pauses and the Upload ends.
    const larger = 12 * MIB;
    const s = nearLimit(2 * SIZE + MIB, large(larger), SIZE);
    expect(await runImportSlice(s.deps())).toMatchObject({
      imported: 0,
      outcome: "paused",
    });
    expect(s.store.getImport("i1")).toMatchObject({
      error: { size: 2 * larger, type: "overQuota" },
      status: "paused:quota",
    });
    expect(s.discarded).toEqual(["utmp1"]);
    expect(s.store.upload("utmp1")).toBeNull();
  });
});

/** A second Import of the same server, as one started after an earlier Import ended. */
const startAgain = (s: ReturnType<typeof setup>) => {
  s.store
    .createImport({
      credentialExpiresAt: s.clock.now + 7 * DAY,
      encryptedPassword: "sealed",
      folderMap: null,
      host: "imap.example.net",
      id: "i2",
      port: 993,
      username: "me@example.net",
    })
    .unwrap();
  s.server.bodied.length = 0;
  s.server.chunks.length = 0;
};

describe("messages the Account already holds", () => {
  test("a re-import fetches no body the Account holds by Message-ID, size and date, and adds the folder's Mailbox", async () => {
    const s = setup(100_000_000);
    const a = mail("a");
    s.server.add("INBOX", null, [
      message(a, ["\\Seen"]),
      message(mail("b")),
      message(large(9 * MIB)),
    ]);
    await runImportSlice(s.deps());
    expect(s.store.getImport("i1")?.status).toBe("completed");
    // A message added since, and a folder holding one of the stored messages with other flags.
    s.server.folders.get("INBOX")?.messages.set(4, message(mail("c")));
    s.server.add("Work", null, [message(a, ["\\Flagged"])]);
    startAgain(s);
    const result = await runImportSlice(s.deps({ importId: "i2" }));
    expect(result).toMatchObject({
      duplicates: 4,
      imported: 1,
      outcome: "finished",
    });
    // Only the new message's body was fetched; the 9 MiB one did not stream again.
    expect(s.server.bodied).toEqual([4]);
    expect(s.server.chunks).toEqual([]);
    expect(
      s.store
        .getImport("i2")
        ?.progress.map((folder) => [
          folder.folder,
          folder.imported,
          folder.duplicates,
          folder.lastUid,
        ])
    ).toEqual([
      ["INBOX", 1, 3, 4],
      ["Work", 0, 1, 1],
    ]);
    // As for a duplicate fetched whole: the folder's Mailbox is added, the Keywords stay.
    const stored = s.emails().find((email) => email.subject === "a");
    expect(stored?.mailboxIds.map(s.mailboxName).toSorted()).toEqual([
      "Inbox",
      "Work",
    ]);
    expect(stored?.keywords).toEqual(["$seen"]);
    expect(s.emails()).toHaveLength(4);
  });

  test("a message without a Message-ID, or of another size or date, is fetched", async () => {
    const s = setup();
    const bare = encoder.encode(
      "From: sender@example.net\r\nSubject: bare\r\n\r\nNo Message-ID\r\n"
    );
    const resized = mail("resized");
    const redated = mail("redated");
    s.server.add("INBOX", null, [
      message(bare),
      message(resized),
      message(redated),
    ]);
    await runImportSlice(s.deps());
    expect(s.emails()).toHaveLength(3);
    const inbox = s.server.folders.get("INBOX");
    inbox?.messages.set(2, { ...message(resized), size: resized.length + 1 });
    inbox?.messages.set(3, message(redated, [], "2024-01-01T10:00:01.000Z"));
    startAgain(s);
    const result = await runImportSlice(s.deps({ importId: "i2" }));
    // Each is fetched, and found a duplicate by its content.
    expect(s.server.bodied).toEqual([1, 2, 3]);
    expect(result).toMatchObject({
      duplicates: 3,
      imported: 0,
      outcome: "finished",
    });
  });

  test("messages with one Message-ID, size and date but other subjects are each imported", async () => {
    const s = setup();
    // The second twin comes in a later UID set of 50, the third in another folder, each once the
    // first is stored.
    s.server.add("INBOX", null, [
      message(mail("twin", "twin-a")),
      ...Array.from({ length: 51 }, (_, at) => message(mail(`f${at}`))),
      message(mail("twin", "twin-b")),
    ]);
    s.server.add("Work", null, [message(mail("twin", "twin-c"))]);
    const result = await runImportSlice(s.deps());
    expect(result).toMatchObject({
      duplicates: 0,
      imported: 54,
      outcome: "finished",
    });
    expect(
      s
        .emails()
        .map((email) => email.subject)
        .filter((subject) => subject?.startsWith("twin"))
        .toSorted()
    ).toEqual(["twin-a", "twin-b", "twin-c"]);
    expect(s.server.bodied).toHaveLength(54);
  });

  test("a held message the store refuses is skipped as refused, unread", async () => {
    const s = setup();
    const a = mail("a");
    s.server.add("INBOX", null, [message(a)]);
    await runImportSlice(s.deps());
    startAgain(s);
    // A commit that holds a matched message is refused, as for a Mailbox the store will not take.
    const commit = s.store.commitImported.bind(s.store);
    s.store.commitImported = (id, index, messages) =>
      commit(
        messages.some((entry) => "held" in entry) ? "missing" : id,
        index,
        messages
      );
    const result = await runImportSlice(s.deps({ importId: "i2" }));
    expect(result).toMatchObject({ outcome: "finished", skipped: 1 });
    expect(s.server.bodied).toEqual([]);
    expect(s.store.getImport("i2")?.skippedMessages).toEqual([
      {
        folder: "INBOX",
        reason: "refused",
        size: a.length,
        subject: null,
        uid: 1,
      },
    ]);
  });

  test("a message matched before its fetch but destroyed before the commit is fetched by the next slice", async () => {
    const s = setup();
    s.server.add("INBOX", null, [message(mail("a")), message(mail("b"))]);
    await runImportSlice(s.deps());
    const [first] = s.store.listEmailIds();
    startAgain(s);
    // Destroyed after the lookup, before the commit.
    const base = s.account("i2");
    const stopped = await runImportSlice(
      s.deps({
        account: {
          ...base,
          commit: (...args) => {
            if (first !== undefined) {
              s.store.destroyEmail(first).unwrap();
            }
            return base.commit(...args);
          },
        },
        importId: "i2",
      })
    );
    expect(stopped).toMatchObject({ duplicates: 0, outcome: "more" });
    expect(s.store.getImport("i2")?.progress[0]?.lastUid).toBe(0);
    const resumed = await runImportSlice(s.deps({ importId: "i2" }));
    expect(resumed).toMatchObject({
      duplicates: 1,
      imported: 1,
      outcome: "finished",
    });
    expect(s.server.bodied).toEqual([1]);
    expect(s.emails()).toHaveLength(2);
  });
});

describe("the import job", () => {
  test("starts a slice, expires the credential after 7 days, then ends", () => {
    const s = setup();
    const started: string[] = [];
    expect(
      importJob(s.store, s.store.settings(), NOW, (id) => started.push(id))
    ).toBe(SLICE_LEASE);
    expect(started).toEqual(["i1"]);
    s.store.updateImport("i1", { status: "paused" }).unwrap();
    expect(importJob(s.store, s.store.settings(), NOW + DAY, () => null)).toBe(
      6 * DAY
    );
    expect(
      importJob(s.store, s.store.settings(), NOW + 7 * DAY, () => null)
    ).toBeNull();
    expect(s.store.getImport("i1")).toMatchObject({
      credentialExpiresAt: null,
      error: { type: "credentialExpired" },
      status: "failed",
    });
  });

  test("a restored Import without its credential fails; one with it gets its job", () => {
    const s = setup();
    s.db.run("DELETE FROM jobs");
    reconcileImports(s.db, s.store, NOW);
    expect(s.db.exec("SELECT kind FROM jobs")).toEqual([{ kind: "import" }]);
    s.db.run("UPDATE imports SET encryptedPassword = NULL");
    reconcileImports(s.db, s.store, NOW);
    expect(s.store.getImport("i1")).toMatchObject({
      error: { type: "credentialExpired" },
      status: "failed",
    });
  });

  test("a disabled Account's unfinished Import is canceled and its credential deleted", () => {
    const s = setup();
    cancelImports(s.store, NOW);
    expect(s.store.getImport("i1")).toMatchObject({
      credentialExpiresAt: null,
      error: { type: "accountDisabled" },
      status: "canceled",
    });
    expect(importJob(s.store, s.store.settings(), NOW, () => null)).toBeNull();
  });
});
