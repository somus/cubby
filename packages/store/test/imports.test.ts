import { describe, expect, test } from "vitest";

import { BAYES_TRAIN_JOB } from "../src/core/transaction";
import type { ImportFolderProgress, ImportInput } from "../src/mail/imports";
import { record } from "./fixtures";
import { DAY, setup } from "./helpers";

const input = (overrides: Partial<ImportInput> = {}): ImportInput => ({
  credentialExpiresAt: Date.parse("2026-10-08T00:00:00.000Z"),
  encryptedPassword: "sealed",
  folderMap: null,
  host: "imap.example.net",
  id: "import-1",
  port: 993,
  username: "user@example.net",
  ...overrides,
});

const folder = (
  mailboxId: string,
  overrides: Partial<ImportFolderProgress> = {}
): ImportFolderProgress => ({
  done: false,
  duplicates: 0,
  folder: "INBOX",
  imported: 0,
  junk: false,
  lastUid: 0,
  mailboxId,
  skipped: 0,
  total: 0,
  uidValidity: 1,
  view: false,
  ...overrides,
});

const message = (
  uid: number,
  overrides: Parameters<typeof record>[0] = {},
  keywords: string[] = []
) => ({
  keywords,
  record: record({
    blobHash: `blob-${uid}`,
    envelopeFrom: null,
    envelopeTo: null,
    ...overrides,
  }),
  uid,
});

/** A message in a Thread of its own: it cites a parent that never arrives. */
const topic = (messageId: string) => ({
  inReplyTo: [`parent-of-${messageId}`],
  messageId: [messageId],
  subject: "Topic",
});

/** A store with one running Import whose folders go to the given Mailboxes. */
const running = (
  folders: (s: ReturnType<typeof setup>) => ImportFolderProgress[]
) => {
  const s = setup();
  s.store.createImport(input()).unwrap();
  s.sound();
  const progress = folders(s);
  s.sound();
  s.store.updateImport("import-1", { progress, status: "running" }).unwrap();
  s.sound();
  return s;
};

describe("Import rows", () => {
  test("one Import at a time; a final status deletes the credential", () => {
    const { store, sound } = setup();
    const before = store.changePosition("Import").unwrap();
    store.createImport(input()).unwrap();
    sound();
    expect(store.changePosition("Import").unwrap()).not.toEqual(before);
    expect(store.importCredential("import-1")).toBe("sealed");
    expect(store.createImport(input({ id: "import-2" }))).toMatchObject({
      error: { _tag: "alreadyExists", existingId: "import-1" },
    });
    store.updateImport("import-1", { status: "paused" }).unwrap();
    sound();
    expect(store.importCredential("import-1")).toBe("sealed");
    const canceled = store
      .updateImport("import-1", { status: "canceled" })
      .unwrap();
    expect(canceled.credentialExpiresAt).toBeNull();
    expect(canceled.completedAt).not.toBeNull();
    expect(store.importCredential("import-1")).toBeNull();
    sound();
    store.createImport(input({ id: "import-2" })).unwrap();
    sound();
    expect(store.changesSince("Import", before, 10).unwrap()).toMatchObject({
      created: ["import-1", "import-2"],
    });
    store.destroyImport("import-1").unwrap();
    expect(store.listImports().map((row) => row.id)).toEqual(["import-2"]);
    sound();
  });

  test("an expired credential is deleted and an unfinished Import fails", () => {
    const { store, clock } = setup();
    store
      .createImport(input({ credentialExpiresAt: clock.now + 7 * DAY }))
      .unwrap();
    expect(store.expireImportCredentials(clock.now + 7 * DAY - 1)).toEqual([]);
    expect(store.expireImportCredentials(clock.now + 7 * DAY)).toEqual([
      "import-1",
    ]);
    expect(store.getImport("import-1")).toMatchObject({
      credentialExpiresAt: null,
      error: { type: "credentialExpired" },
      status: "failed",
    });
    expect(store.importCredential("import-1")).toBeNull();
  });
});

describe("heldImports", () => {
  const held = {
    messageId: "same@example.net",
    receivedAt: "2026-10-01T00:00:00.000Z",
    sentAt: "2026-09-30T10:00:00.000Z",
    size: 1000,
    subject: "hello",
  };
  const stored = {
    messageId: [held.messageId],
    receivedAt: held.receivedAt,
    sentAt: held.sentAt,
    size: held.size,
    subject: held.subject,
  };

  test("the one Email with the Message-ID, Subject, Date, size and received date", () => {
    const s = setup();
    const id = Number(s.deliver(stored));
    s.deliver({ ...stored, messageId: ["other@example.net"] });
    expect(
      s.store.heldImports([
        held,
        { ...held, size: 1001 },
        { ...held, receivedAt: "2026-10-01T00:00:01.000Z" },
        { ...held, subject: "hello again" },
        { ...held, sentAt: null },
        { ...held, messageId: "missing@example.net" },
      ])
    ).toEqual([id, null, null, null, null, null]);
  });

  test("none when several Emails match", () => {
    const s = setup();
    s.deliver(stored);
    s.deliver(stored);
    expect(s.store.heldImports([held])).toEqual([null]);
  });

  test("a commit merges a held message into its Email, and stops before one no longer matched", () => {
    const s = running(({ store }) => [
      folder(store.createMailbox("Work").unwrap(), { folder: "Work" }),
    ]);
    const id = s.deliver(stored);
    const work = s.store.getImport("import-1")?.progress[0]?.mailboxId;
    expect(
      s.store
        .commitImported("import-1", 0, [
          { held, uid: 1 },
          { held: { ...held, size: 1001 }, uid: 2 },
          message(3),
        ])
        .unwrap()
    ).toMatchObject({ duplicates: 1, handled: 1, merged: 1, overQuota: null });
    s.sound();
    expect(s.store.getEmail(id)?.mailboxIds.toSorted()).toEqual(
      [s.role("inbox"), work].toSorted()
    );
    expect(s.store.getImport("import-1")?.progress[0]?.lastUid).toBe(1);
    // A merge is not a User's label: nothing is queued for Bayes training.
    expect(
      s.db.exec("SELECT 1 FROM jobs WHERE kind = ?", BAYES_TRAIN_JOB)
    ).toEqual([]);
  });
});

describe("commitImported", () => {
  test("creates Emails with their Keywords and moves the folder's progress", () => {
    const s = running(({ role }) => [folder(role("inbox"))]);
    const outcome = s.store
      .commitImported("import-1", 0, [
        message(3, { receivedAt: "2020-01-02T03:04:05.000Z" }, ["$seen"]),
        { skipped: "tooLarge", uid: 5 },
        message(7, {}, ["$flagged", "custom"]),
      ])
      .unwrap();
    s.sound();
    expect(outcome).toMatchObject({
      created: 2,
      duplicates: 0,
      handled: 3,
      overQuota: null,
      skipped: 1,
      status: "running",
    });
    const progress = s.store.getImport("import-1")?.progress[0];
    expect(progress).toMatchObject({
      imported: 2,
      lastUid: 7,
      skipped: 1,
    });
    const emails = s.store.listEmailIds().map((id) => s.store.getEmail(id));
    expect(emails.map((email) => email?.keywords.toSorted())).toEqual([
      ["$seen"],
      ["$flagged", "custom"],
    ]);
    expect(emails[0]?.receivedAt).toBe("2020-01-02T03:04:05.000Z");
  });

  test("a duplicate adds the folder's Mailbox, except from a view, Trash or Junk", () => {
    const s = running(({ role, store }) => {
      const work = store.createMailbox("Work").unwrap();
      return [
        folder(role("inbox")),
        folder(work, { folder: "Work" }),
        folder(role("trash"), { folder: "Trash" }),
        folder(role("archive"), { folder: "[Gmail]/All Mail", view: true }),
      ];
    });
    s.store.commitImported("import-1", 0, [message(1)]).unwrap();
    s.sound();
    const [id] = s.store.listEmailIds();
    const work = s.store.getImport("import-1")?.progress[1]?.mailboxId;
    expect(
      s.store.commitImported("import-1", 1, [message(1)]).unwrap()
    ).toMatchObject({ created: 0, duplicates: 1, merged: 1 });
    s.sound();
    expect(
      s.store.commitImported("import-1", 2, [message(1)]).unwrap()
    ).toMatchObject({ created: 0, duplicates: 1, merged: 0 });
    s.sound();
    expect(
      s.store.commitImported("import-1", 3, [message(1), message(2)]).unwrap()
    ).toMatchObject({ created: 1, duplicates: 1, merged: 0 });
    s.sound();
    expect(s.store.getEmail(id as string)?.mailboxIds.toSorted()).toEqual(
      [s.role("inbox"), work].toSorted()
    );
    const archived = s.store.listEmailIds().at(-1) as string;
    expect(s.store.getEmail(archived)?.mailboxIds).toEqual([s.role("archive")]);
  });

  test("the same Message-ID, Date and Subject with other bytes is one Email; a draft is not", () => {
    const s = running(({ role }) => [
      folder(role("drafts"), { folder: "Drafts" }),
      folder(role("sent"), { folder: "Sent" }),
    ]);
    const header = {
      messageId: ["same@example.net"],
      sentAt: "2026-09-01T10:00:00Z",
      subject: "Plans",
    };
    s.store
      .commitImported("import-1", 0, [message(1, { ...header }, ["$draft"])])
      .unwrap();
    s.sound();
    expect(
      s.store
        .commitImported("import-1", 1, [
          message(2, { ...header, sentAt: "2026-09-01T10:05:00Z" }),
          message(3, { ...header }),
        ])
        .unwrap()
    ).toMatchObject({ created: 1, duplicates: 1, merged: 1 });
    s.sound();
    expect(s.store.listEmailIds()).toHaveLength(2);
  });

  test("a duplicate merged before its Thread is absorbed in the same batch counts in the survivor", () => {
    const s = running(({ role, store }) => [
      folder(role("inbox")),
      folder(store.createMailbox("Work").unwrap(), { folder: "Work" }),
    ]);
    s.store
      .commitImported("import-1", 0, [
        message(1, topic("a@x")),
        message(2, topic("b@x")),
      ])
      .unwrap();
    s.sound();
    const [a, b] = s.store.listEmailIds();
    const threadOf = (id: string | undefined) =>
      s.store.getEmail(id ?? "")?.threadId;
    expect(threadOf(a)).not.toBe(threadOf(b));
    // b gains Work, then a reply citing both merges b's Thread into a's.
    expect(
      s.store
        .commitImported("import-1", 1, [
          message(2, topic("b@x")),
          message(3, {
            messageId: ["c@x"],
            references: ["a@x", "b@x"],
            subject: "Re: Topic",
          }),
        ])
        .unwrap()
    ).toMatchObject({ created: 1, merged: 1 });
    s.sound();
    expect(threadOf(b)).toBe(threadOf(a));
  });

  test("a merge chain A into B into C in one batch keeps the pair counts, A's Mailbox included", () => {
    const s = running(({ role, store }) => [
      folder(role("inbox")),
      folder(store.createMailbox("Work").unwrap(), { folder: "Work" }),
    ]);
    // A: one Email in Work. B: two in the Inbox. C: five in the Inbox.
    s.store.commitImported("import-1", 1, [message(1, topic("a1@x"))]).unwrap();
    s.sound();
    const reply = (uid: number, parent: string, id: string) =>
      message(uid, { inReplyTo: [parent], messageId: [id], subject: "Topic" });
    s.store
      .commitImported("import-1", 0, [
        message(2, topic("b1@x")),
        reply(3, "b1@x", "b2@x"),
        message(4, topic("c1@x")),
        ...[2, 3, 4, 5].map((n) => reply(3 + n, "c1@x", `c${n}@x`)),
      ])
      .unwrap();
    s.sound();
    // A merges into B, then B, holding A's Work pair, into C, in one transaction.
    s.store
      .commitImported("import-1", 0, [
        message(20, {
          messageId: ["m1@x"],
          references: ["a1@x", "b1@x"],
          subject: "Topic",
        }),
        message(21, {
          messageId: ["m2@x"],
          references: ["b1@x", "c1@x"],
          subject: "Topic",
        }),
      ])
      .unwrap();
    s.sound();
    const threads = new Set(
      s.store.listEmailIds().map((id) => s.store.getEmail(id)?.threadId)
    );
    expect(threads.size).toBe(1);
  });

  test("Mail before the Import is matched by content only", () => {
    const s = setup();
    s.deliver({
      blobHash: "earlier",
      messageId: ["old@example.net"],
      subject: "hello",
    });
    s.store.createImport(input()).unwrap();
    s.sound();
    s.store
      .updateImport("import-1", {
        progress: [folder(s.role("inbox"))],
        status: "running",
      })
      .unwrap();
    s.sound();
    expect(
      s.store
        .commitImported("import-1", 0, [
          message(1, { messageId: ["old@example.net"], subject: "hello" }),
          message(2, { blobHash: "earlier" }),
        ])
        .unwrap()
    ).toMatchObject({ created: 1, duplicates: 1 });
    s.sound();
  });

  test("Junk gets $junk; the soft limit pauses the Import before the message that does not fit", () => {
    const s = running(({ role }) => [
      folder(role("junk"), { folder: "Spam", junk: true }),
    ]);
    s.store.writeSettings({
      ...s.store.settings(),
      quotaSoftBytes: 2500,
    });
    s.sound();
    const outcome = s.store
      .commitImported("import-1", 0, [
        message(1, { size: 1000 }),
        message(2, { size: 1000 }),
        message(3, { size: 1000 }),
        message(4, { size: 1000 }),
      ])
      .unwrap();
    s.sound();
    expect(outcome).toMatchObject({
      created: 2,
      handled: 2,
      overQuota: 1000,
      status: "paused:quota",
    });
    const current = s.store.getImport("import-1");
    expect(current).toMatchObject({
      error: { size: 1000, type: "overQuota" },
      status: "paused:quota",
    });
    expect(current?.progress[0]?.lastUid).toBe(2);
    expect(s.store.importCredential("import-1")).toBe("sealed");
    const [first] = s.store.listEmailIds();
    expect(s.store.getEmail(first as string)?.keywords).toContain("$junk");
  });

  test("a canceled Import or a missing Mailbox refuses the batch", () => {
    const s = running(({ role }) => [folder(role("inbox")), folder("999")]);
    expect(s.store.commitImported("import-1", 1, [message(1)])).toMatchObject({
      error: { _tag: "notFound" },
    });
    s.store.updateImport("import-1", { status: "canceled" }).unwrap();
    s.sound();
    expect(s.store.commitImported("import-1", 0, [message(1)])).toMatchObject({
      error: { _tag: "notFound" },
    });
    expect(s.store.listEmailIds()).toEqual([]);
    s.sound();
  });

  test("a batch is one transaction with one Import Change", () => {
    const s = running(({ role }) => [folder(role("inbox"))]);
    const before = s.counter();
    s.store
      .commitImported(
        "import-1",
        0,
        Array.from({ length: 50 }, (_, index) => message(index + 1))
      )
      .unwrap();
    expect(s.counter()).toBe(before + 1);
    s.sound();
  });
});

test("the first 100 skipped messages are named on the Import", () => {
  const s = running(({ role }) => [folder(role("inbox"))]);
  s.store
    .commitImported("import-1", 0, [
      { size: 20_000_000, skipped: "tooLarge", subject: "Big", uid: 1 },
      { skipped: "deleted", uid: 2 },
    ])
    .unwrap();
  s.sound();
  expect(s.store.getImport("import-1")?.skippedMessages).toEqual([
    {
      folder: "INBOX",
      reason: "tooLarge",
      size: 20_000_000,
      subject: "Big",
      uid: 1,
    },
    { folder: "INBOX", reason: "deleted", size: null, subject: null, uid: 2 },
  ]);
  s.store
    .commitImported(
      "import-1",
      0,
      Array.from({ length: 150 }, (_, index) => ({
        skipped: "deleted",
        uid: index + 3,
      }))
    )
    .unwrap();
  s.sound();
  const view = s.store.getImport("import-1");
  expect(view?.skippedMessages).toHaveLength(100);
  expect(view?.progress[0]?.skipped).toBe(152);
});
