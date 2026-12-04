/* oxlint-disable typescript/no-non-null-assertion -- assertions inspect known fake calls */
import { mkdir, mkdtemp, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, describe, expect, test, vi } from "vitest";

import { runCli } from "../src/commands";
import { parseGmailLabels, takeoutPlacement } from "../src/gmail";
import {
  decodeModifiedUtf7,
  maildirFolders,
  maildirKeywords,
  parseFromLineDate,
  readMaildir,
  readMbox,
} from "../src/mail-source";
import type { SourceMessage } from "../src/mail-source";

const directories: string[] = [];
const temporary = async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "cubby-push-"));
  directories.push(directory);
  return directory;
};
afterEach(async () => {
  await Promise.all(
    directories.splice(0).map((directory) => rm(directory, { recursive: true }))
  );
});

const collect = async (source: AsyncIterable<SourceMessage>) => {
  const messages: SourceMessage[] = [];
  for await (const message of source) {
    messages.push(message);
  }
  return messages;
};
const text = (message: SourceMessage | undefined) =>
  new TextDecoder().decode(message?.data);

describe("mbox", () => {
  test("splits on From lines after blank lines, unescapes >From, and drops the separator blank line", async () => {
    const file = path.join(await temporary(), "Archive.mbox");
    await writeFile(
      file,
      [
        "From alice@example.com Mon Oct  5 09:08:07 2026",
        "Subject: one",
        "Status: RO",
        "X-Status: AF",
        "",
        ">From the start",
        ">>From twice quoted",
        "From inside a paragraph is not a separator",
        "",
        "From bob@example.com Tue Oct  6 10:00:00 2026",
        "Subject: two",
        "",
        "body two",
        "",
      ].join("\n")
    );
    const messages = await collect(
      readMbox(file, ["Archive"], { maxSize: 1000 })
    );
    expect(messages).toHaveLength(2);
    expect(text(messages[0])).toBe(
      "Subject: one\nStatus: RO\nX-Status: AF\n\nFrom the start\n>From twice quoted\nFrom inside a paragraph is not a separator\n"
    );
    expect(messages[0]!.keywords).toEqual(["$answered", "$flagged", "$seen"]);
    expect(messages[0]!.receivedAt).toBe("2026-10-05T09:08:07.000Z");
    expect(messages[0]!.folder).toEqual(["Archive"]);
    expect(text(messages[1])).toBe("Subject: two\n\nbody two\n");
    expect(messages[1]!.keywords).toEqual([]);
  });

  test("keeps CRLF line endings and skips oversized messages without buffering them", async () => {
    const file = path.join(await temporary(), "crlf.mbox");
    await writeFile(
      file,
      `From a Mon Oct  5 09:08:07 2026\r\nSubject: small\r\n\r\nok\r\n\r\nFrom b Mon Oct  5 09:08:07 2026\r\nSubject: big\r\n\r\n${"x".repeat(200)}\r\n`
    );
    const messages = await collect(readMbox(file, ["INBOX"], { maxSize: 100 }));
    expect(text(messages[0])).toBe("Subject: small\r\n\r\nok\r\n");
    expect(messages[1]).toMatchObject({ skipped: "tooLarge" });
    expect(messages[1]!.data).toBeUndefined();
    expect(messages[1]!.size).toBeGreaterThan(200);
  });

  test("parses asctime From-line dates as UTC", () => {
    expect(parseFromLineDate("From x Sat Jan  3 01:02:03 2026")).toBe(
      "2026-01-03T01:02:03.000Z"
    );
    // Google Takeout writes the offset before the year.
    expect(
      parseFromLineDate(
        "From 1683062434915413493@xxx Thu Jan 18 09:12:05 +0200 2024"
      )
    ).toBe("2024-01-18T07:12:05.000Z");
    expect(parseFromLineDate("From x unknown")).toBeUndefined();
  });
});

describe("Takeout labels", () => {
  test("splits X-Gmail-Labels on commas outside quotes and decodes encoded words", () => {
    expect(
      parseGmailLabels('Inbox,Opened,"Work, Q3", Category Promotions,')
    ).toEqual(["Inbox", "Opened", "Work, Q3", "Category Promotions"]);
    expect(
      parseGmailLabels("=?UTF-8?Q?=C3=85pnet,Kategori:_Reklame?=")
    ).toEqual(["Åpnet", "Kategori: Reklame"]);
  });

  test("maps system labels to roles and Keywords, other labels to paths, and the rest to Archive", () => {
    expect(
      takeoutPlacement(["Inbox", "Opened", "Important", "Work/Q3"])
    ).toEqual({
      keywords: ["$important", "$seen"],
      paths: [["Work", "Q3"]],
      roles: ["inbox"],
      unread: false,
    });
    expect(takeoutPlacement(["Drafts", "Unread"])).toEqual({
      keywords: ["$draft"],
      paths: [],
      roles: ["drafts"],
      unread: true,
    });
    expect(
      takeoutPlacement(["Archived", "Starred", "Opened", "Category Updates"])
    ).toEqual({
      keywords: ["$flagged", "$seen"],
      paths: [],
      roles: ["archive"],
      unread: false,
    });
    expect(takeoutPlacement(["Spam", "Unread"]).roles).toEqual(["junk"]);
  });

  test("readMbox reads folded and repeated X-Gmail-Labels only when asked", async () => {
    const file = path.join(await temporary(), "takeout.mbox");
    await writeFile(
      file,
      [
        "From 1234@xxx Mon Oct  5 09:08:07 +0000 2026",
        "X-GM-THRID: 1",
        "X-Gmail-Labels: Inbox,Opened,",
        " Work",
        "X-Gmail-Labels: Starred",
        "Subject: one",
        "",
        "body",
        "",
      ].join("\n")
    );
    const [labelled] = await collect(
      readMbox(file, ["takeout"], { gmailLabels: true, maxSize: 1000 })
    );
    expect(labelled!.gmailLabels).toEqual([
      "Inbox",
      "Opened",
      "Work",
      "Starred",
    ]);
    const [plain] = await collect(
      readMbox(file, ["takeout"], { maxSize: 1000 })
    );
    expect(plain!.gmailLabels).toBeUndefined();
  });
});

describe("Maildir", () => {
  test("maps cur/new flags and Maildir++ folders to Mailbox paths", async () => {
    const root = await temporary();
    await Promise.all(
      [
        "cur",
        "new",
        "tmp",
        ".Sent/cur",
        ".Archive.2025/new",
        ".notmaildir",
      ].map((directory) =>
        mkdir(path.join(root, directory), { recursive: true })
      )
    );
    await writeFile(
      path.join(root, "cur", "1760000000.M1P1.host:2,FRS"),
      "Subject: seen\r\n\r\nbody"
    );
    await writeFile(
      path.join(root, "new", "1760000001.M2P2.host"),
      "Subject: new\r\n\r\n"
    );
    await writeFile(path.join(root, "tmp", "partial"), "ignored");
    await writeFile(
      path.join(root, ".Sent", "cur", "x:2,S"),
      "Subject: sent\r\n\r\n"
    );
    const archived = path.join(root, ".Archive.2025", "new", "y");
    await writeFile(archived, "Subject: archived\r\n\r\n");
    await utimes(
      archived,
      new Date("2025-01-02T03:04:05Z"),
      new Date("2025-01-02T03:04:05Z")
    );

    const folders = await maildirFolders(root);
    expect(folders.map((entry) => entry.folder)).toEqual([
      ["INBOX"],
      ["Archive", "2025"],
      ["Sent"],
    ]);
    const messages = await collect(readMaildir(root, { maxSize: 1000 }));
    expect(
      messages.map((message) => [message.folder.join("/"), message.keywords])
    ).toEqual([
      ["INBOX", ["$answered", "$flagged", "$seen"]],
      ["INBOX", []],
      ["Archive/2025", []],
      ["Sent", ["$seen"]],
    ]);
    expect(messages[0]!.receivedAt).toBe(
      new Date(1_760_000_000_000).toISOString()
    );
    expect(messages[2]!.receivedAt).toBe("2025-01-02T03:04:05.000Z");
    expect(text(messages[0])).toBe("Subject: seen\r\n\r\nbody");
  });

  test("decodes modified UTF-7 folder names and puts Gmail's views last, in any language", async () => {
    expect(decodeModifiedUtf7("T&APw-m Postalar")).toBe("Tüm Postalar");
    expect(decodeModifiedUtf7("&MFkweTBmMG4w4TD8MOs-")).toBe("すべてのメール");
    expect(decodeModifiedUtf7("Tom &- Jerry")).toBe("Tom & Jerry");
    expect(decodeModifiedUtf7("R&D")).toBe("R&D");
    expect(decodeModifiedUtf7("Q&A-")).toBe("Q&A-");
    const root = await temporary();
    await Promise.all(
      [
        ".[Gmail].Alle Nachrichten/cur",
        ".[Gmail].T&APw-m Postalar/cur",
        ".[Google Mail].Gesendet/cur",
        ".Entw&APw-rfe/cur",
      ].map((directory) =>
        mkdir(path.join(root, directory), { recursive: true })
      )
    );
    const folders = await maildirFolders(root);
    expect(folders.map((entry) => entry.folder.join("/"))).toEqual([
      "[Google Mail]/Gesendet",
      "Entwürfe",
      "[Gmail]/Alle Nachrichten",
      "[Gmail]/Tüm Postalar",
    ]);
  });

  test("ignores unknown flags", () => {
    expect(maildirKeywords("m:2,DTa")).toEqual(["$draft"]);
    expect(maildirKeywords("no-info")).toEqual([]);
  });
});

const env = {
  CUBBY_TOKEN: "app-password",
  CUBBY_URL: "http://localhost:8787",
};

interface FakeOptions {
  maxSizeUpload?: number;
  /** `urn:cubby:ext` `maxSizeImport`, the largest message Email/import takes; absent when unset. */
  maxSizeImport?: number;
  /** The Account's blob capability `maxSizeBlobSet`, the largest message the server imports. */
  maxSizeBlobSet?: number;
  overQuotaAfter?: number;
  rateLimitFirstUpload?: boolean;
  /** How many Email/import calls answer every creation `rateLimit`, as a server that could not prepare it. */
  rateLimitImports?: number;
  /** A blobId whose first `times` Email/import creations are answered `rateLimit`. */
  rateLimitBlob?: { blobId: string; times: number };
  /** How long each Email/import answer takes, aborted with the request's signal. */
  importDelayMs?: number;
  /** How long each upload's answer takes, aborted with the request's signal. */
  uploadDelayMs?: number;
  /** A blobId whose Email/import creation is answered `overQuota`. */
  overQuotaBlob?: string;
  /** Answer alreadyExists, with existingId, for bytes imported before, as the server's content hash does. */
  dedupe?: boolean;
  mailboxes?: {
    id: string;
    name: string;
    parentId: string | null;
    role: string | null;
  }[];
}

/** The Session's capabilities: core's `maxSizeUpload`, and `urn:cubby:ext` when `maxSizeImport` is set. */
const sessionCapabilities = (options: FakeOptions) => ({
  "urn:ietf:params:jmap:core": {
    maxSizeUpload: options.maxSizeUpload ?? 10_000,
  },
  ...(options.maxSizeImport === undefined
    ? {}
    : { "urn:cubby:ext": { maxSizeImport: options.maxSizeImport } }),
});
/** The fake Session's Account entry, with the blob capability when the options give one. */
const sessionAccount = (options: FakeOptions) => ({
  ...(options.maxSizeBlobSet === undefined
    ? {}
    : {
        accountCapabilities: {
          "urn:ietf:params:jmap:blob": {
            maxSizeBlobSet: options.maxSizeBlobSet,
          },
        },
      }),
  isReadOnly: false,
  name: "a",
});

/** Waits `ms`, failing as the request's abort does. */
const delay = (
  init: RequestInit | undefined,
  ms: number | undefined
): Promise<unknown> =>
  // oxlint-disable-next-line promise/avoid-new -- settled by the timer or the abort
  new Promise((resolve, reject) => {
    const timer = setTimeout(resolve, ms ?? 0);
    init?.signal?.addEventListener("abort", () => {
      clearTimeout(timer);
      reject(init.signal?.reason);
    });
  });

/** A fake JMAP server recording uploads, imports and Mailbox creation. */
const fakeJmap = (options: FakeOptions = {}) => {
  const uploads: string[] = [];
  const imports: Record<string, Record<string, unknown>>[] = [];
  const created: unknown[] = [];
  const updates: Record<string, Record<string, unknown>>[] = [];
  /** Imported Emails by id: their bytes and Mailbox ids, with Email/set patches applied. */
  const emails = new Map<string, { raw: string; mailboxIds: Set<string> }>();
  let uploadCalls = 0;
  let limitedBlob = 0;
  /** Whether this creation of `options.rateLimitBlob` is one it answers `rateLimit`. */
  const limitBlob = (blobId: unknown): boolean => {
    const limit = options.rateLimitBlob;
    if (!limit || blobId !== limit.blobId || limitedBlob >= limit.times) {
      return false;
    }
    limitedBlob += 1;
    return true;
  };
  /** The SetError the options give this creation, or null. */
  const refusal = (blobId: unknown): Record<string, string> | null => {
    if (limitBlob(blobId)) {
      return { description: "busy", type: "rateLimit" };
    }
    return blobId === options.overQuotaBlob ? { type: "overQuota" } : null;
  };
  let imported = 0;
  let nextMailbox = 1;
  const answerSet = (args: Record<string, unknown>, tag: string) => {
    const update = args.update as Record<string, Record<string, unknown>>;
    updates.push(update);
    for (const [id, patch] of Object.entries(update)) {
      for (const key of Object.keys(patch)) {
        emails.get(id)?.mailboxIds.add(key.slice("mailboxIds/".length));
      }
    }
    return Response.json({
      methodResponses: [
        [
          "Email/set",
          {
            updated: Object.fromEntries(
              Object.keys(update).map((id) => [id, null])
            ),
          },
          tag,
        ],
      ],
    });
  };
  const answerImport = (args: Record<string, unknown>, tag: string) => {
    const batch = args.emails as Record<string, Record<string, unknown>>;
    imports.push(batch);
    if (imports.length <= (options.rateLimitImports ?? 0)) {
      return Response.json({
        methodResponses: [
          [
            "Email/import",
            {
              created: {},
              notCreated: Object.fromEntries(
                Object.keys(batch).map((key) => [
                  key,
                  { description: "not prepared", type: "rateLimit" },
                ])
              ),
            },
            tag,
          ],
        ],
      });
    }
    const createdEmails: Record<string, unknown> = {};
    const notCreated: Record<string, unknown> = {};
    for (const [key, email] of Object.entries(batch)) {
      const refused = refusal(email.blobId);
      if (refused) {
        notCreated[key] = refused;
        continue;
      }
      const raw = uploads[Number(String(email.blobId).slice(1)) - 1] ?? "";
      const existing = [...emails].find(
        ([, stored]) => options.dedupe && stored.raw === raw
      );
      if (email.blobId === "b2" && !options.dedupe) {
        notCreated[key] = { type: "alreadyExists" };
      } else if (existing) {
        notCreated[key] = { existingId: existing[0], type: "alreadyExists" };
      } else {
        imported += 1;
        createdEmails[key] = { id: `e${imported}` };
        emails.set(`e${imported}`, {
          mailboxIds: new Set(
            Object.keys(email.mailboxIds as Record<string, boolean>)
          ),
          raw,
        });
      }
    }
    return Response.json({
      methodResponses: [
        ["Email/import", { created: createdEmails, notCreated }, tag],
      ],
    });
  };
  const fetcher = vi
    .fn<typeof fetch>()
    // oxlint-disable-next-line require-await -- the fake answers synchronously but must return a Promise
    .mockImplementation(async (input, init) => {
      const url = new URL(String(input));
      expect(new Headers(init?.headers).get("Authorization")).toBe(
        "Bearer app-password"
      );
      expect(init?.signal).toBeInstanceOf(AbortSignal);
      if (url.pathname === "/.well-known/jmap") {
        return Response.json({
          accounts: { a1: sessionAccount(options) },
          capabilities: sessionCapabilities(options),
          downloadUrl:
            "http://localhost:8787/jmap/download/{accountId}/{blobId}/{name}?type={type}",
        });
      }
      if (url.pathname === "/jmap/upload/a1") {
        uploadCalls += 1;
        await delay(init, options.uploadDelayMs);
        if (options.rateLimitFirstUpload && uploadCalls === 1) {
          return new Response("<html>slow down</html>", {
            headers: { "Retry-After": "2" },
            status: 429,
          });
        }
        if (
          options.overQuotaAfter !== undefined &&
          uploads.length >= options.overQuotaAfter
        ) {
          return Response.json({ type: "overQuota" }, { status: 403 });
        }
        expect(new Headers(init?.headers).get("Content-Type")).toBe(
          "message/rfc822"
        );
        uploads.push(new TextDecoder().decode(init?.body as Uint8Array));
        return Response.json({ blobId: `b${uploads.length}`, size: 1 });
      }
      const body = JSON.parse(String(init?.body)) as {
        using: string[];
        methodCalls: [string, Record<string, unknown>, string][];
      };
      expect(body.using).toEqual([
        "urn:ietf:params:jmap:core",
        "urn:ietf:params:jmap:mail",
      ]);
      const [[name, args, tag]] = body.methodCalls as [
        [string, Record<string, unknown>, string],
      ];
      if (name === "Mailbox/get") {
        return Response.json({
          methodResponses: [
            [
              name,
              {
                list: options.mailboxes ?? [
                  { id: "inbox", name: "Inbox", parentId: null, role: "inbox" },
                  { id: "junk", name: "Junk", parentId: null, role: "junk" },
                ],
              },
              tag,
            ],
          ],
        });
      }
      if (name === "Mailbox/set") {
        created.push((args.create as Record<string, unknown>).new);
        const id = `new${nextMailbox}`;
        nextMailbox += 1;
        return Response.json({
          methodResponses: [[name, { created: { new: { id } } }, tag]],
        });
      }
      if (name === "Email/set") {
        return answerSet(args, tag);
      }
      await delay(init, options.importDelayMs);
      return answerImport(args, tag);
    });
  /** Each imported message's Subject with its sorted Mailbox ids. */
  const placed = () =>
    Object.fromEntries(
      [...emails.values()].map((email) => [
        /^Subject: (?<subject>.*)$/mu.exec(email.raw)?.groups?.subject,
        [...email.mailboxIds].toSorted(),
      ])
    );
  return { created, fetcher, imports, placed, updates, uploads };
};

const mboxMessage = (index: number) =>
  `From x Mon Oct  5 09:08:07 2026\nSubject: ${index}\n\n>From body ${index}\n`;

/** One Takeout mbox message with its X-Gmail-Labels. */
const takeoutMessage = (labels: string, subject: string) =>
  `From 1@xxx Mon Oct  5 09:08:07 +0000 2026\nX-Gmail-Labels: ${labels}\nSubject: ${subject}\n\nbody\n`;

describe("push commands", () => {
  test("push-mbox uploads each message and imports them in batches of 50 into the named Mailbox", async () => {
    const file = path.join(await temporary(), "Lists.mbox");
    await writeFile(
      file,
      Array.from({ length: 51 }, (_, index) => mboxMessage(index)).join("\n")
    );
    const fake = fakeJmap();
    const stdout = vi.fn();
    const stderr = vi.fn();
    const code = await runCli(["account", "push-mbox", "a1", file, "--json"], {
      env,
      fetch: fake.fetcher,
      stderr,
      stdout,
    });
    expect(code).toBe(0);
    expect(fake.uploads).toHaveLength(51);
    expect(fake.uploads[0]).toBe("Subject: 0\n\nFrom body 0\n");
    expect(fake.imports.map((batch) => Object.keys(batch).length)).toEqual([
      50, 1,
    ]);
    expect(fake.created).toEqual([{ name: "Lists", parentId: null }]);
    expect(Object.values(fake.imports[0]!)[0]).toEqual({
      blobId: "b1",
      keywords: {},
      mailboxIds: { new1: true },
      receivedAt: "2026-10-05T09:08:07.000Z",
    });
    const report = JSON.parse(stdout.mock.calls[0]![0]);
    expect(report).toMatchObject({ duplicates: 1, imported: 50, read: 51 });
    expect(
      stderr.mock.calls.some(([line]) =>
        String(line).includes("Created Mailbox Lists")
      )
    ).toBe(true);
    expect(
      stderr.mock.calls.some(([line]) =>
        String(line).startsWith("Read 50, imported 49")
      )
    ).toBe(true);
    expect(
      fake.fetcher.mock.calls.some(([url]) => String(url).includes("/admin/"))
    ).toBe(false);
  });

  test("push-maildir maps INBOX to the inbox role, creates nested folders, and marks Junk", async () => {
    const root = await temporary();
    await Promise.all(
      ["cur", ".Junk/cur", ".Work.Projects/cur"].map((directory) =>
        mkdir(path.join(root, directory), { recursive: true })
      )
    );
    await writeFile(path.join(root, "cur", "a:2,S"), "Subject: a\r\n\r\n");
    await writeFile(
      path.join(root, ".Junk", "cur", "b:2,"),
      "Subject: b\r\n\r\n"
    );
    await writeFile(
      path.join(root, ".Work.Projects", "cur", "c:2,F"),
      "Subject: c\r\n\r\n"
    );
    const fake = fakeJmap();
    const code = await runCli(["account", "push-maildir", "a1", root], {
      env,
      fetch: fake.fetcher,
      stderr: vi.fn(),
      stdout: vi.fn(),
    });
    expect(code).toBe(0);
    expect(fake.created).toEqual([
      { name: "Work", parentId: null },
      { name: "Projects", parentId: "new1" },
    ]);
    expect(
      Object.values(fake.imports[0]!).map((email) => [
        email.mailboxIds,
        email.keywords,
      ])
    ).toEqual([
      [{ inbox: true }, { $seen: true }],
      [{ junk: true }, { $junk: true }],
      [{ new2: true }, { $flagged: true }],
    ]);
  });

  test("push-maildir imports Gmail's All Mail into the Archive, creating no All Mail folder", async () => {
    const root = await temporary();
    // English, and Turkish as offlineimap stores it (modified UTF-7).
    const allMail = [".[Gmail].All Mail", ".[Gmail].T&APw-m Postalar"];
    await Promise.all(
      allMail.map((folder) =>
        mkdir(path.join(root, folder, "cur"), { recursive: true })
      )
    );
    await Promise.all(
      allMail.map((folder, index) =>
        writeFile(
          path.join(root, folder, "cur", "a:2,S"),
          `Subject: ${index}\r\n\r\n`
        )
      )
    );
    const fake = fakeJmap({
      mailboxes: [
        { id: "inbox", name: "Inbox", parentId: null, role: "inbox" },
        { id: "archive", name: "Archive", parentId: null, role: "archive" },
      ],
    });
    const code = await runCli(["account", "push-maildir", "a1", root], {
      env,
      fetch: fake.fetcher,
      stderr: vi.fn(),
      stdout: vi.fn(),
    });
    expect(code).toBe(0);
    expect(fake.created).toEqual([]);
    expect(
      Object.values(fake.imports[0]!).map((email) => email.mailboxIds)
    ).toEqual([{ archive: true }, { archive: true }]);
  });

  test("push-maildir files Gmail mail by its real folders and fills Archive only from All Mail", async () => {
    const root = await temporary();
    const folders = {
      "": ["labelled", "trashed"],
      ".Work": ["labelled"],
      ".[Gmail].All Mail": ["sent", "labelled", "archived", "trashed"],
      ".[Gmail].Sent Mail": ["sent"],
      ".[Gmail].Starred": ["archived"],
      ".[Gmail].Trash": ["trashed"],
    };
    await Promise.all(
      Object.keys(folders).map((folder) =>
        mkdir(path.join(root, folder, "cur"), { recursive: true })
      )
    );
    await Promise.all(
      Object.entries(folders).flatMap(([folder, subjects]) =>
        subjects.map((subject) =>
          writeFile(
            path.join(root, folder, "cur", `${subject}:2,S`),
            `Subject: ${subject}\r\n\r\n`
          )
        )
      )
    );
    const fake = fakeJmap({
      dedupe: true,
      mailboxes: [
        { id: "inbox", name: "Inbox", parentId: null, role: "inbox" },
        { id: "sent", name: "Sent", parentId: null, role: "sent" },
        { id: "trash", name: "Trash", parentId: null, role: "trash" },
        { id: "archive", name: "Archive", parentId: null, role: "archive" },
      ],
    });
    const stdout = vi.fn();
    const code = await runCli(
      ["account", "push-maildir", "a1", root, "--json"],
      { env, fetch: fake.fetcher, stderr: vi.fn(), stdout }
    );
    expect(code).toBe(0);
    expect(fake.created).toEqual([{ name: "Work", parentId: null }]);
    expect(fake.placed()).toEqual({
      archived: ["archive"],
      labelled: ["inbox", "new1"],
      sent: ["sent"],
      trashed: ["inbox"],
    });
    // INBOX's trashed copy came first; the Trash copy is a duplicate and adds nothing.
    expect(fake.updates).toEqual([{ e1: { "mailboxIds/new1": true } }]);
    expect(JSON.parse(stdout.mock.calls[0]![0])).toMatchObject({
      duplicates: 6,
      imported: 4,
      merged: 1,
      read: 10,
    });
  });

  test("push-mbox places a Takeout export by X-Gmail-Labels, unless --mailbox names one Mailbox", async () => {
    const file = path.join(
      await temporary(),
      "All mail Including Spam and Trash.mbox"
    );
    await writeFile(
      file,
      [
        takeoutMessage("Inbox,Opened,Work/Q3", "inbox"),
        takeoutMessage("Sent,Archived,Opened", "sent"),
        takeoutMessage("Spam,Unread", "spam"),
        takeoutMessage("Archived,Starred,Opened,Category Updates", "archived"),
        takeoutMessage("Trash,Opened", "trash"),
      ].join("\n")
    );
    const mailboxes = [
      { id: "inbox", name: "Inbox", parentId: null, role: "inbox" },
      { id: "sent", name: "Sent", parentId: null, role: "sent" },
      { id: "junk", name: "Junk", parentId: null, role: "junk" },
      { id: "trash", name: "Trash", parentId: null, role: "trash" },
      { id: "archive", name: "Archive", parentId: null, role: "archive" },
    ];
    const fake = fakeJmap({ mailboxes });
    const code = await runCli(["account", "push-mbox", "a1", file], {
      env,
      fetch: fake.fetcher,
      stderr: vi.fn(),
      stdout: vi.fn(),
    });
    expect(code).toBe(0);
    expect(fake.created).toEqual([
      { name: "Work", parentId: null },
      { name: "Q3", parentId: "new1" },
    ]);
    expect(
      Object.values(fake.imports[0]!).map((email) => [
        email.mailboxIds,
        email.keywords,
      ])
    ).toEqual([
      [{ inbox: true, new2: true }, { $seen: true }],
      [{ sent: true }, { $seen: true }],
      [{ junk: true }, { $junk: true }],
      [{ archive: true }, { $flagged: true, $seen: true }],
      [{ trash: true }, { $seen: true }],
    ]);

    const override = fakeJmap({ mailboxes });
    await runCli(
      ["account", "push-mbox", "a1", file, "--mailbox", "Imported/Gmail"],
      { env, fetch: override.fetcher, stderr: vi.fn(), stdout: vi.fn() }
    );
    expect(
      Object.values(override.imports[0]!).map((email) => email.mailboxIds)
    ).toEqual(Array.from({ length: 5 }, () => ({ new2: true })));
  });

  test("backs off on 429, skips messages above maxSizeUpload, and stops clearly on overQuota", async () => {
    const file = path.join(await temporary(), "INBOX");
    await writeFile(
      file,
      [
        "From x Mon Oct  5 09:08:07 2026\nSubject: 1\n\nsmall\n",
        `From x Mon Oct  5 09:08:07 2026\nSubject: 2\n\n${"y".repeat(500)}\n`,
        "From x Mon Oct  5 09:08:07 2026\nSubject: 3\n\nsmall\n",
        "From x Mon Oct  5 09:08:07 2026\nSubject: 4\n\nsmall\n",
      ].join("\n")
    );
    const fake = fakeJmap({
      maxSizeUpload: 200,
      overQuotaAfter: 2,
      rateLimitFirstUpload: true,
    });
    const sleep = vi.fn(() => Promise.resolve());
    const stderr = vi.fn();
    const code = await runCli(["account", "push-mbox", "a1", file, "--json"], {
      env,
      fetch: fake.fetcher,
      sleep,
      stderr,
      stdout: vi.fn(),
    });
    expect(sleep).toHaveBeenCalledWith(2000);
    expect(code).toBe(1);
    const problem = JSON.parse(stderr.mock.calls.at(-1)![0]);
    expect(problem.code).toBe("pushStopped");
    expect(problem.message).toContain("over quota");
    expect(problem.details).toMatchObject({
      duplicates: 1,
      imported: 1,
      stopped: "overQuota",
    });
    expect(problem.details.skipped).toEqual([
      expect.objectContaining({
        message: "INBOX message 2",
        reason:
          "larger than the largest message the server imports (200 bytes)",
        size: expect.any(Number),
      }),
    ]);
    expect(fake.imports[0]!.m0!.mailboxIds).toEqual({ inbox: true });
  });

  test("skips by maxSizeUpload alone, uploading a message past the Account's maxSizeBlobSet", async () => {
    const file = path.join(await temporary(), "INBOX");
    await writeFile(
      file,
      [
        "From x Mon Oct  5 09:08:07 2026\nSubject: 1\n\nsmall\n",
        `From x Mon Oct  5 09:08:07 2026\nSubject: 2\n\n${"y".repeat(500)}\n`,
      ].join("\n")
    );
    // The server imports Uploads up to maxSizeUpload; maxSizeBlobSet bounds Blob/upload only.
    const fake = fakeJmap({
      dedupe: true,
      maxSizeBlobSet: 200,
      maxSizeUpload: 10_000,
    });
    const stdout = vi.fn();
    const code = await runCli(["account", "push-mbox", "a1", file, "--json"], {
      env,
      fetch: fake.fetcher,
      stderr: vi.fn(),
      stdout,
    });
    expect(code).toBe(0);
    expect(fake.uploads).toHaveLength(2);
    expect(JSON.parse(stdout.mock.calls.at(-1)![0])).toMatchObject({
      imported: 2,
      skipped: [],
    });
  });

  test("skips, unread and not uploaded, a message above the Session's maxSizeImport", async () => {
    const file = path.join(await temporary(), "INBOX");
    await writeFile(
      file,
      [
        "From x Mon Oct  5 09:08:07 2026\nSubject: 1\n\nsmall\n",
        `From x Mon Oct  5 09:08:07 2026\nSubject: 2\n\n${"y".repeat(500)}\n`,
      ].join("\n")
    );
    // Uploads may be larger than the server imports (ADR 0047).
    const fake = fakeJmap({
      dedupe: true,
      maxSizeImport: 200,
      maxSizeUpload: 10_000,
    });
    const stdout = vi.fn();
    const code = await runCli(["account", "push-mbox", "a1", file, "--json"], {
      env,
      fetch: fake.fetcher,
      stderr: vi.fn(),
      stdout,
    });
    expect(code).toBe(0);
    expect(fake.uploads).toHaveLength(1);
    expect(JSON.parse(stdout.mock.calls.at(-1)![0])).toMatchObject({
      imported: 1,
      skipped: [
        {
          message: "INBOX message 2",
          reason:
            "larger than the largest message the server imports (200 bytes)",
        },
      ],
    });
  });

  test("imports again, after a backoff, the creations answered rateLimit", async () => {
    const file = path.join(await temporary(), "INBOX");
    await writeFile(file, [1, 2, 3].map(mboxMessage).join("\n"));
    const fake = fakeJmap({ dedupe: true, rateLimitImports: 2 });
    const sleep = vi.fn(() => Promise.resolve());
    const stdout = vi.fn();
    const code = await runCli(["account", "push-mbox", "a1", file, "--json"], {
      env,
      fetch: fake.fetcher,
      sleep,
      stderr: vi.fn(),
      stdout,
    });
    expect(code).toBe(0);
    expect(sleep.mock.calls).toEqual([[5000], [10_000]]);
    expect(fake.imports.map((batch) => Object.keys(batch))).toEqual([
      ["m0", "m1", "m2"],
      ["m0", "m1", "m2"],
      ["m0", "m1", "m2"],
    ]);
    expect(JSON.parse(stdout.mock.calls.at(-1)![0])).toMatchObject({
      failed: [],
      imported: 3,
    });
  });

  test("reports a creation still answered rateLimit after three attempts as failed", async () => {
    const file = path.join(await temporary(), "INBOX");
    await writeFile(file, mboxMessage(1));
    const fake = fakeJmap({ rateLimitImports: 3 });
    const sleep = vi.fn(() => Promise.resolve());
    const stdout = vi.fn();
    const code = await runCli(["account", "push-mbox", "a1", file, "--json"], {
      env,
      fetch: fake.fetcher,
      sleep,
      stderr: vi.fn(),
      stdout,
    });
    expect(code).toBe(1);
    expect(fake.imports).toHaveLength(3);
    expect(sleep).toHaveBeenCalledTimes(2);
    expect(JSON.parse(stdout.mock.calls.at(-1)![0])).toMatchObject({
      failed: [
        {
          description: "not prepared",
          message: "INBOX message 1",
          type: "rateLimit",
        },
      ],
      imported: 0,
    });
  });

  test("does not count a call that imported some creations as a rateLimit attempt", async () => {
    const file = path.join(await temporary(), "INBOX");
    await writeFile(file, [1, 2].map(mboxMessage).join("\n"));
    const fake = fakeJmap({
      dedupe: true,
      rateLimitBlob: { blobId: "b2", times: 3 },
    });
    const sleep = vi.fn(() => Promise.resolve());
    const stdout = vi.fn();
    const code = await runCli(["account", "push-mbox", "a1", file, "--json"], {
      env,
      fetch: fake.fetcher,
      sleep,
      stderr: vi.fn(),
      stdout,
    });
    expect(code).toBe(0);
    // The first call imported m0, so only the three that settled nothing count.
    expect(fake.imports.map((batch) => Object.keys(batch))).toEqual([
      ["m0", "m1"],
      ["m1"],
      ["m1"],
      ["m1"],
    ]);
    // m1 is sent again at once after the call that imported m0, after a backoff after each that
    // imported nothing.
    expect(sleep.mock.calls).toEqual([[5000], [10_000]]);
    expect(JSON.parse(stdout.mock.calls.at(-1)![0])).toMatchObject({
      failed: [],
      imported: 2,
    });
  });

  test("imports a message too large to share a request in a call of its own", async () => {
    const directory = await temporary();
    // About 11 MB: past what the server parses behind another message in one request (ADR 0047).
    const large = `From x Mon Oct  5 09:08:07 2026\nSubject: large\n\n${`${"y".repeat(76)}\n`.repeat(140_000)}`;
    const mbox = path.join(directory, "INBOX");
    await writeFile(mbox, [mboxMessage(1), large, mboxMessage(2)].join("\n"));
    const fake = fakeJmap({ dedupe: true, maxSizeUpload: 100_000_000 });
    expect(
      await runCli(["account", "push-mbox", "a1", mbox, "--json"], {
        env,
        fetch: fake.fetcher,
        stderr: vi.fn(),
        stdout: vi.fn(),
      })
    ).toBe(0);
    expect(
      fake.imports.map((batch) =>
        Object.values(batch).map((email) => email.blobId)
      )
    ).toEqual([["b1"], ["b2"], ["b3"]]);
  });

  test("imports a message over 16 MiB in a call of its own, given the server's bound on it", async () => {
    const directory = await temporary();
    const large = `From x Mon Oct  5 09:08:07 2026\nSubject: large\n\n${`${"y".repeat(76)}\n`.repeat(225_000)}`;
    const both = path.join(directory, "INBOX");
    await writeFile(both, [mboxMessage(1), large, mboxMessage(2)].join("\n"));
    const fake = fakeJmap({ dedupe: true, maxSizeUpload: 100_000_000 });
    const stdout = vi.fn();
    expect(
      await runCli(["account", "push-mbox", "a1", both, "--json"], {
        env,
        fetch: fake.fetcher,
        stderr: vi.fn(),
        stdout,
      })
    ).toBe(0);
    // The batch before the large one, the large one alone, then the batch after it.
    expect(
      fake.imports.map((batch) =>
        Object.values(batch).map((email) => email.blobId)
      )
    ).toEqual([["b1"], ["b2"], ["b3"]]);
    expect(JSON.parse(stdout.mock.calls.at(-1)![0])).toMatchObject({
      imported: 3,
    });

    // An import that answers after the client's timeout: the large call waits for it, a batch
    // of small ones does not.
    const slow = (mbox: string) => {
      const file = path.join(directory, `slow-${mbox.length}`);
      return writeFile(file, mbox).then(async () => {
        const stderr = vi.fn();
        const code = await runCli(
          ["account", "push-mbox", "a1", file, "--json", "--timeout", "0.05"],
          {
            env,
            fetch: fakeJmap({ importDelayMs: 300, maxSizeUpload: 100_000_000 })
              .fetcher,
            stderr,
            stdout: vi.fn(),
          }
        );
        return code;
      });
    };
    expect(await slow(large)).toBe(0);
    expect(await slow(mboxMessage(3))).toBe(1);
  }, 60_000);

  test("imports the batch before a message over 16 MiB, so a stop at it leaves nothing unimported", async () => {
    const file = path.join(await temporary(), "INBOX");
    const large = `From x Mon Oct  5 09:08:07 2026\nSubject: large\n\n${`${"y".repeat(76)}\n`.repeat(225_000)}`;
    await writeFile(file, [mboxMessage(1), mboxMessage(2), large].join("\n"));
    const fake = fakeJmap({
      dedupe: true,
      maxSizeUpload: 100_000_000,
      overQuotaBlob: "b3",
    });
    const stderr = vi.fn();
    const code = await runCli(["account", "push-mbox", "a1", file, "--json"], {
      env,
      fetch: fake.fetcher,
      stderr,
      stdout: vi.fn(),
    });
    expect(code).toBe(1);
    expect(
      fake.imports.map((batch) =>
        Object.values(batch).map((email) => email.blobId)
      )
    ).toEqual([["b1", "b2"], ["b3"]]);
    expect(JSON.parse(stderr.mock.calls.at(-1)![0]).details).toMatchObject({
      imported: 2,
      read: 3,
      stopped: "overQuota",
    });
  }, 60_000);

  test("gives an upload its size at 250 KB/s beyond the timeout", async () => {
    const directory = await temporary();
    const pushed = async (mbox: string) => {
      const file = path.join(directory, `upload-${mbox.length}`);
      await writeFile(file, mbox);
      return runCli(
        ["account", "push-mbox", "a1", file, "--json", "--timeout", "0.05"],
        {
          env,
          fetch: fakeJmap({ maxSizeUpload: 100_000_000, uploadDelayMs: 300 })
            .fetcher,
          stderr: vi.fn(),
          stdout: vi.fn(),
        }
      );
    };
    // 100 KB at 250 KB/s is 400 ms beyond the 50 ms timeout; one line is not.
    expect(
      await pushed(
        `From x Mon Oct  5 09:08:07 2026\nSubject: big\n\n${`${"y".repeat(76)}\n`.repeat(1300)}`
      )
    ).toBe(0);
    expect(await pushed(mboxMessage(1))).toBe(1);
  });

  test("gives a message over 16 MiB three attempts at rateLimit, then reports it failed", async () => {
    const file = path.join(await temporary(), "INBOX");
    await writeFile(
      file,
      `From x Mon Oct  5 09:08:07 2026\nSubject: large\n\n${`${"y".repeat(76)}\n`.repeat(225_000)}`
    );
    const fake = fakeJmap({ maxSizeUpload: 100_000_000, rateLimitImports: 3 });
    const sleep = vi.fn(() => Promise.resolve());
    const stdout = vi.fn();
    const code = await runCli(["account", "push-mbox", "a1", file, "--json"], {
      env,
      fetch: fake.fetcher,
      sleep,
      stderr: vi.fn(),
      stdout,
    });
    expect(code).toBe(1);
    expect(fake.imports).toHaveLength(3);
    expect(JSON.parse(stdout.mock.calls.at(-1)![0])).toMatchObject({
      failed: [{ message: "INBOX message 1", type: "rateLimit" }],
      imported: 0,
    });
  }, 60_000);

  test("refuses an Account without a writable Grant before uploading", async () => {
    const file = path.join(await temporary(), "x.mbox");
    await writeFile(file, "From x\n\nbody\n");
    const fake = fakeJmap();
    const stderr = vi.fn();
    const code = await runCli(["account", "push-mbox", "other", file], {
      env,
      fetch: fake.fetcher,
      stderr,
      stdout: vi.fn(),
    });
    expect(code).toBe(4);
    expect(fake.uploads).toEqual([]);
  });
});
