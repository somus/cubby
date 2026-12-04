/* oxlint-disable typescript/no-non-null-assertion, max-statements, no-await-in-loop -- assertions inspect known fake state; pushes run one file at a time */
import { createHash } from "node:crypto";
import {
  mkdtemp,
  readdir,
  readFile,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, describe, expect, test } from "vitest";

import { runCli } from "../src/commands";
import {
  asctime,
  dovecotKeywords,
  encodeModifiedUtf7,
  envelopeSender,
  exportNames,
  maildirInfo,
  parseBlock,
  parseDovecotKeywords,
  renderBlock,
} from "../src/export-format";
import {
  decodeModifiedUtf7,
  maildirKeywords,
  parseFromLineDate,
  readMbox,
} from "../src/mail-source";
import type { SourceMessage } from "../src/mail-source";

const directories: string[] = [];
const temporary = async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "cubby-export-"));
  directories.push(directory);
  return directory;
};
afterEach(async () => {
  await Promise.all(
    directories.splice(0).map((directory) => rm(directory, { recursive: true }))
  );
});

const bytes = (text: string) => new Uint8Array(Buffer.from(text, "latin1"));
const latin1 = (data: Uint8Array | undefined) =>
  Buffer.from(data ?? new Uint8Array(0)).toString("latin1");
const collect = async (source: AsyncIterable<SourceMessage>) => {
  const messages: SourceMessage[] = [];
  for await (const message of source) {
    messages.push(message);
  }
  return messages;
};

describe("export format", () => {
  test("the block carries Dovecot's Status, X-Status and X-Keywords, and $deleted only as a keyword", () => {
    const keywords = [
      "$answered",
      "$deleted",
      "$draft",
      "$flagged",
      "$forwarded",
      "$seen",
      "project",
    ];
    const block = renderBlock({
      keywords,
      mailbox: ["Work", "Q3 / 2026"],
      size: 42,
    });
    // No X-Status D: Dovecot would expunge the message.
    expect(block).toBe(
      "X-Cubby-Export: size=42; mailbox=Work/Q3%20%2F%202026\nStatus: RO\nX-Status: AFT\nX-Keywords: $deleted $forwarded project\n"
    );
    expect(parseBlock(block.split(/(?<=\n)/u))).toEqual({
      keywords,
      mailbox: ["Work", "Q3 / 2026"],
      size: 42,
    });
    expect(renderBlock({ keywords: [], mailbox: ["Inbox"], size: 0 })).toBe(
      "X-Cubby-Export: size=0; mailbox=Inbox\nStatus: O\nX-Status:\nX-Keywords:\n"
    );
    expect(
      parseBlock(["X-Cubby-Export: nonsense\n", "Status: O\n"])
    ).toBeUndefined();
  });

  test("the From line's sender and asctime date read back", () => {
    expect(asctime("2026-01-03T01:02:03.000Z")).toBe(
      "Sat Jan  3 01:02:03 2026"
    );
    expect(
      parseFromLineDate(`From x ${asctime("2026-10-18T23:59:59.000Z")}`)
    ).toBe("2026-10-18T23:59:59.000Z");
    expect(envelopeSender(" <bounce@example.com>")).toBe("bounce@example.com");
    expect(envelopeSender(" <>")).toBe("MAILER-DAEMON");
    expect(envelopeSender(null)).toBe("MAILER-DAEMON");
    expect(envelopeSender("<a b@example.com>")).toBe("MAILER-DAEMON");
  });

  test("push-mbox strips the block only from a Cubby export's messages", async () => {
    const directory = await temporary();
    const exported = path.join(directory, "export.mbox");
    await writeFile(
      exported,
      `From MAILER-DAEMON Sat Jan  3 01:02:03 2026\n${renderBlock({ keywords: ["$flagged", "custom"], mailbox: ["Work"], size: 31 })}Status: RO\nSubject: kept\n\nbody\n\n`
    );
    const [message] = await collect(
      readMbox(exported, ["export"], { exportMailbox: true, maxSize: 1000 })
    );
    // The message's own Status stays in its bytes and does not add $seen.
    expect(latin1(message!.data)).toBe("Status: RO\nSubject: kept\n\nbody\n");
    expect(message!.keywords).toEqual(["$flagged", "custom"]);
    expect(message!.folder).toEqual(["Work"]);

    const thirdParty = path.join(directory, "other.mbox");
    const headers =
      "Status: RO\nX-Status: A\nX-Keywords: custom\nSubject: x\n\nbody\n";
    await writeFile(
      thirdParty,
      `From a Sat Jan  3 01:02:03 2026\n${headers}\nFrom b Sat Jan  3 01:02:03 2026\nX-Cubby-Export: size=1; mailbox=Work\nStatus: O\nSubject: broken block\n\nbody\n`
    );
    const [plain, broken] = await collect(
      readMbox(thirdParty, ["other"], { exportMailbox: true, maxSize: 1000 })
    );
    expect(latin1(plain!.data)).toBe(headers);
    expect(plain!.keywords).toEqual(["$answered", "$seen"]);
    expect(latin1(broken!.data)).toBe(
      "X-Cubby-Export: size=1; mailbox=Work\nStatus: O\nSubject: broken block\n\nbody\n"
    );
    expect(broken!.folder).toEqual(["other"]);
  });

  test("Maildir: system flags in the suffix, $deleted and other keywords as letters, third-party Junk verdicts dropped", () => {
    const letters = new Map<string, string>();
    expect(
      maildirInfo(
        [
          "$seen",
          "$flagged",
          "$answered",
          "$draft",
          "$forwarded",
          "$deleted",
          "work",
          "$junk",
        ],
        letters
      )
    ).toEqual({ dropped: [], info: "2,DFPRSabc" });
    expect(maildirInfo(["$junk"], letters)).toEqual({
      dropped: [],
      info: "2,c",
    });
    const names = parseDovecotKeywords(dovecotKeywords(letters));
    expect(names).toEqual(["$deleted", "work", "$junk"]);
    expect(maildirKeywords("1.e1.cubby:2,DFPRSabc", names)).toEqual([
      "$answered",
      "$deleted",
      "$draft",
      "$flagged",
      "$forwarded",
      "$junk",
      "$seen",
      "work",
    ]);
    // T is not $deleted; a third-party Maildir's Junk verdicts go, as the server's IMAP pull drops them.
    expect(maildirKeywords("1.x.host:2,STbc", names)).toEqual([
      "$seen",
      "work",
    ]);
    // Only `<seconds>.<Email id>.cubby` counts as an export name, not any name ending so.
    expect(maildirKeywords("1.host.example.cubby:2,Sc", names)).toEqual([
      "$seen",
    ]);
    const full = new Map(
      Array.from({ length: 26 }, (_, index) => [
        `k${index}`,
        String.fromCodePoint(0x61 + index),
      ])
    );
    expect(maildirInfo(["k0", "extra"], full)).toEqual({
      dropped: ["extra"],
      info: "2,a",
    });
  });

  test("names Mailboxes safely, deterministically and without case collisions", () => {
    const mailboxes = [
      { inbox: true, path: ["Inbox"] },
      { inbox: false, path: ["Work"] },
      { inbox: false, path: ["Work", "Q3"] },
      { inbox: false, path: ["a/b.c"] },
      { inbox: false, path: [".hidden"] },
      { inbox: false, path: ["Entwürfe"] },
      { inbox: false, path: ["work"] },
    ];
    expect(exportNames(mailboxes, "mbox")).toEqual([
      "Inbox.mbox",
      "Work.mbox",
      "Work.Q3.mbox",
      "a_b.c.mbox",
      "_hidden.mbox",
      "Entwürfe.mbox",
      "work (2).mbox",
    ]);
    expect(exportNames(mailboxes, "maildir")).toEqual([
      "",
      ".Work",
      ".Work.Q3",
      ".a&AC8-b&AC4-c",
      ".&AC4-hidden",
      ".Entw&APw-rfe",
      ".work (2)",
    ]);
    for (const name of ["Entwürfe", "R&D", "a/b.c", "日本語 x", "😀"]) {
      expect(decodeModifiedUtf7(encodeModifiedUtf7(name))).toBe(name);
    }
  });
});

// A fake JMAP server: Accounts with Mailboxes and Emails, the download and upload routes, and
// Email/import deduplicating by content hash as the server does.

interface FakeMailbox {
  id: string;
  name: string;
  parentId: string | null;
  role: string | null;
}
interface FakeEmail {
  id: string;
  blobId: string;
  raw: Uint8Array;
  keywords: Record<string, boolean>;
  receivedAt: string;
  mailboxIds: Set<string>;
}
interface FakeAccount {
  mailboxes: FakeMailbox[];
  emails: FakeEmail[];
}
interface FakeOptions {
  /** The server's Email/query limit, echoed when it caps the request. */
  queryLimit?: number;
  /** Bytes per body chunk of a download. */
  chunk?: number;
  /** Called before each download; may answer instead of the server. */
  onDownload?: (blobId: string) => Response | null;
  /** Called after each Email/query page with the ids it returned. */
  onQuery?: (ids: string[]) => void;
}
type Args = Record<string, unknown>;

const hash = (data: Uint8Array) =>
  createHash("sha256").update(data).digest("hex");

const returnPath = (raw: Uint8Array) => {
  const head = latin1(raw).split(/\r?\n\r?\n/u)[0] ?? "";
  return /^Return-Path:(?<value>.*)$/imu.exec(head)?.groups?.value ?? null;
};

/** A body that sends `raw` in chunks of `size` bytes. */
const chunked = (raw: Uint8Array, size: number) =>
  new ReadableStream<Uint8Array>({
    start(controller) {
      for (let offset = 0; offset < raw.length; offset += size) {
        controller.enqueue(raw.slice(offset, offset + size));
      }
      controller.close();
    },
  });

const fakeServer = (
  accounts: Record<string, FakeAccount>,
  options: FakeOptions = {}
) => {
  let next = 0;
  const nextId = (prefix: string) => {
    next += 1;
    return `${prefix}${next}`;
  };
  const uploads = new Map<string, Uint8Array>();
  const queryIds = (account: FakeAccount, mailboxId: string) =>
    account.emails
      .filter((email) => email.mailboxIds.has(mailboxId))
      .toSorted(
        (a, b) =>
          a.receivedAt.localeCompare(b.receivedAt) || a.id.localeCompare(b.id)
      )
      .map((email) => email.id);

  const methods: Record<string, (account: FakeAccount, args: Args) => Args> = {
    "Email/get": (account, args) => {
      const ids = args.ids as string[];
      const found = account.emails.filter((email) => ids.includes(email.id));
      return {
        list: found.map((email) => ({
          blobId: email.blobId,
          "header:Return-Path": returnPath(email.raw),
          id: email.id,
          keywords: email.keywords,
          receivedAt: email.receivedAt,
          size: email.raw.length,
        })),
      };
    },
    "Email/import": (account, args) => {
      const created: Args = {};
      const notCreated: Args = {};
      for (const [key, entry] of Object.entries(
        args.emails as Record<string, Args>
      )) {
        const raw = uploads.get(entry.blobId as string)!;
        const existing = account.emails.find(
          (email) => hash(email.raw) === hash(raw)
        );
        if (existing) {
          notCreated[key] = { existingId: existing.id, type: "alreadyExists" };
          continue;
        }
        const id = nextId("e");
        account.emails.push({
          blobId: `stored-${id}`,
          id,
          keywords: entry.keywords as Record<string, boolean>,
          mailboxIds: new Set(
            Object.keys(entry.mailboxIds as Record<string, boolean>)
          ),
          raw,
          receivedAt: entry.receivedAt as string,
        });
        created[key] = { id };
      }
      return { created, notCreated };
    },
    "Email/query": (account, args) => {
      const ids = queryIds(account, (args.filter as Args).inMailbox as string);
      const anchored = ids.indexOf(args.anchor as string) + 1;
      if (args.anchor !== undefined && anchored === 0) {
        return { type: "anchorNotFound" };
      }
      const start = args.anchor === undefined ? 0 : anchored;
      const limit = Math.min(
        args.limit as number,
        options.queryLimit ?? Infinity
      );
      const page = ids.slice(start, start + limit);
      options.onQuery?.(page);
      return { ids: page, limit, position: start };
    },
    "Email/set": (account, args) => {
      for (const [id, patch] of Object.entries(
        args.update as Record<string, Args>
      )) {
        for (const key of Object.keys(patch)) {
          account.emails
            .find((email) => email.id === id)
            ?.mailboxIds.add(key.slice("mailboxIds/".length));
        }
      }
      return { updated: {} };
    },
    "Mailbox/get": (account) => ({ list: account.mailboxes }),
    "Mailbox/set": (account, args) => {
      const create = (args.create as Record<string, Args>).new!;
      const id = nextId("mb");
      account.mailboxes.push({
        id,
        name: create.name as string,
        parentId: create.parentId as string | null,
        role: null,
      });
      return { created: { new: { id } } };
    },
  };

  const routes: [RegExp, (url: URL, init?: RequestInit) => Response][] = [
    [
      /^\/\.well-known\/jmap$/u,
      () =>
        Response.json({
          accounts: Object.fromEntries(
            Object.keys(accounts).map((id) => [id, { isReadOnly: false }])
          ),
          capabilities: {
            "urn:ietf:params:jmap:core": {
              maxObjectsInGet: 3,
              maxSizeUpload: 1_000_000,
            },
          },
          downloadUrl:
            "http://localhost:8787/jmap/download/{accountId}/{blobId}/{name}?type={type}",
        }),
    ],
    [
      /^\/jmap\/download\//u,
      (url) => {
        // /jmap/download/<accountId>/<blobId>/<name>
        const parts = url.pathname.split("/").map(decodeURIComponent);
        const accountId = parts[3] ?? "";
        const blobId = parts[4] ?? "";
        const raw = accounts[accountId]?.emails.find(
          (email) => email.blobId === blobId
        )?.raw;
        return (
          options.onDownload?.(blobId) ??
          (raw
            ? new Response(chunked(raw, options.chunk ?? 1_000_000))
            : Response.json({ type: "notFound" }, { status: 404 }))
        );
      },
    ],
    [
      /^\/jmap\/upload\//u,
      (_url, init) => {
        const blobId = nextId("up");
        uploads.set(blobId, new Uint8Array(init?.body as Uint8Array));
        return Response.json({ blobId });
      },
    ],
    [
      /^\/jmap\/api$/u,
      (_url, init) => {
        const body = JSON.parse(String(init?.body)) as {
          methodCalls: [string, Args, string][];
        };
        return Response.json({
          methodResponses: body.methodCalls.map(([name, args, tag]) => {
            const answer = methods[name]!(
              accounts[args.accountId as string]!,
              args
            );
            return answer.type === "anchorNotFound"
              ? ["error", answer, tag]
              : [name, answer, tag];
          }),
        });
      },
    ],
  ];
  const respond = (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    expect(new Headers(init?.headers).get("Authorization")).toBe(
      "Bearer app-password"
    );
    const [, route] = routes.find(([pattern]) => pattern.test(url.pathname))!;
    return Promise.resolve(route(url, init));
  };
  return { fetcher: respond as typeof fetch };
};

const env = {
  CUBBY_TOKEN: "app-password",
  CUBBY_URL: "http://localhost:8787",
};

const MESSAGES = {
  crOnly: "Subject: cr\r\rFrom here\rlast",
  crlf: "Return-Path: <alice@example.com>\r\nFrom: Alice <alice@example.com>\r\nSubject: one\r\n\r\nFrom the start\r\n>From quoted\r\n\r\nFrom after a blank line\r\n>>From twice\r\nend\r\n",
  embeddedFromLine:
    "From x@example.com Sat Jan  1 00:00:00 2000\nSubject: five\n\nbody\n",
  noHeaders: "x",
  noNewlineCrlf: "Subject: three\r\n\r\nbody\r\nno final newline",
  noNewlineLf: "Subject: two\n\nlast line without a newline",
  ownStatus:
    "Status: RO\nX-Gmail-Labels: Inbox,Elsewhere\nSubject: four\n\nends with a blank line\n\n",
  quotes: "Subject: six\n\n>>>\nFro",
};

const fakeEmail = (
  id: string,
  raw: string,
  mailboxIds: string[],
  keywords: string[],
  second: number
): FakeEmail => ({
  blobId: `blob-${id}`,
  id,
  keywords: Object.fromEntries(keywords.map((keyword) => [keyword, true])),
  mailboxIds: new Set(mailboxIds),
  raw: bytes(raw),
  receivedAt: new Date(Date.UTC(2026, 9, 1, 12, 0, second)).toISOString(),
});

const sourceAccount = (): FakeAccount => ({
  emails: [
    fakeEmail(
      "m1",
      MESSAGES.crlf,
      ["inbox", "work"],
      ["$seen", "$flagged", "project"],
      1
    ),
    fakeEmail("m2", MESSAGES.noNewlineLf, ["inbox"], [], 2),
    fakeEmail(
      "m3",
      MESSAGES.noNewlineCrlf,
      ["sent"],
      ["$seen", "$answered"],
      3
    ),
    fakeEmail(
      "m4",
      MESSAGES.ownStatus,
      ["q3"],
      ["$draft", "$forwarded", "$deleted", "$junk"],
      4
    ),
    fakeEmail("m5", MESSAGES.embeddedFromLine, ["odd"], ["$seen"], 5),
    fakeEmail("m6", MESSAGES.noHeaders, ["lower"], [], 6),
    fakeEmail("m7", MESSAGES.quotes, ["work", "q3"], ["$seen"], 7),
    fakeEmail("m8", MESSAGES.crOnly, ["lower"], ["$notjunk"], 8),
  ],
  mailboxes: [
    { id: "inbox", name: "Inbox", parentId: null, role: "inbox" },
    { id: "sent", name: "Sent", parentId: null, role: "sent" },
    { id: "work", name: "Work", parentId: null, role: null },
    { id: "q3", name: "Q3", parentId: "work", role: null },
    { id: "odd", name: "a/b.c", parentId: null, role: null },
    { id: "lower", name: "work", parentId: null, role: null },
  ],
});

/** Each Email's bytes with its Keywords, receivedAt and Mailboxes, by role or else path. */
const snapshot = (account: FakeAccount) => {
  const byId = new Map(
    account.mailboxes.map((mailbox) => [mailbox.id, mailbox])
  );
  const where = (id: string): string => {
    const mailbox = byId.get(id)!;
    if (mailbox.role) {
      return `role:${mailbox.role}`;
    }
    return mailbox.parentId
      ? `${where(mailbox.parentId)}/${mailbox.name}`
      : mailbox.name;
  };
  return account.emails
    .map((email) => ({
      keywords: Object.keys(email.keywords).toSorted(),
      mailboxes: [...email.mailboxIds].map(where).toSorted(),
      raw: latin1(email.raw),
      receivedAt: email.receivedAt,
    }))
    .toSorted((a, b) => a.receivedAt.localeCompare(b.receivedAt));
};

const cli = async (args: string[], fetcher: typeof fetch) => {
  const stdout: string[] = [];
  const stderr: string[] = [];
  const code = await runCli([...args, "--json"], {
    env,
    fetch: fetcher,
    sleep: () => Promise.resolve(),
    stderr: (line) => stderr.push(line),
    stdout: (line) => stdout.push(line),
  });
  return { code, stderr, stdout: stdout.join("\n") };
};

describe("account export", () => {
  test("export then push-mbox restores every Email's bytes, Keywords and Mailboxes, and a re-import is all duplicates", async () => {
    const source = sourceAccount();
    const target: FakeAccount = {
      emails: [],
      mailboxes: [
        { id: "t-inbox", name: "Posteingang", parentId: null, role: "inbox" },
        { id: "t-sent", name: "Sent", parentId: null, role: "sent" },
      ],
    };
    const server = fakeServer(
      { a1: source, a2: target },
      { chunk: 3, queryLimit: 2 }
    );
    const out = path.join(await temporary(), "export");
    const exported = await cli(
      ["account", "export", "a1", "--out", out],
      server.fetcher
    );
    expect(exported.code).toBe(0);
    const report = JSON.parse(exported.stdout) as {
      written: number;
      files: { file: string; mailbox: string; emails: number }[];
    };
    expect(report.written).toBe(10);
    expect(
      report.files.map((file) => [file.mailbox, file.file, file.emails])
    ).toEqual([
      ["Inbox", "Inbox.mbox", 2],
      ["Sent", "Sent.mbox", 1],
      ["Work", "Work.mbox", 2],
      ["Work/Q3", "Work.Q3.mbox", 2],
      ["a/b.c", "a_b.c.mbox", 1],
      ["work", "work (2).mbox", 2],
    ]);
    const written = await readdir(out);
    expect(written.toSorted()).toEqual(
      report.files.map((file) => file.file).toSorted()
    );
    const inbox = await readFile(path.join(out, "Inbox.mbox"), "latin1");
    expect(inbox).toContain(
      "From alice@example.com Thu Oct  1 12:00:01 2026\nX-Cubby-Export: size=159; mailbox=Inbox\nStatus: RO\nX-Status: F\nX-Keywords: project\nReturn-Path:"
    );
    expect(inbox).toContain(
      "\r\n>From the start\r\n>>From quoted\r\n\r\n>From after a blank line\r\n>>>From twice\r\n"
    );

    const files = report.files.map((file) => path.join(out, file.file));
    let read = 0;
    for (const file of files) {
      const pushed = await cli(
        ["account", "push-mbox", "a2", file],
        server.fetcher
      );
      expect(pushed.code).toBe(0);
      read += (JSON.parse(pushed.stdout) as { read: number }).read;
    }
    expect(read).toBe(10);
    expect(snapshot(target)).toEqual(snapshot(source));
    expect(target.mailboxes.map((mailbox) => mailbox.name).toSorted()).toEqual(
      ["Posteingang", "Q3", "Sent", "Work", "a/b.c", "work"].toSorted()
    );

    for (const account of ["a2", "a1"]) {
      for (const file of files) {
        const again = await cli(
          ["account", "push-mbox", account, file],
          server.fetcher
        );
        expect(JSON.parse(again.stdout)).toMatchObject({
          failed: [],
          imported: 0,
        });
      }
    }
    expect(source.emails).toHaveLength(8);
    expect(target.emails).toHaveLength(8);
  });

  test("export --format maildir then push-maildir restores bytes, Keywords and Mailboxes", async () => {
    const source = sourceAccount();
    const target: FakeAccount = {
      emails: [],
      mailboxes: [
        { id: "t-inbox", name: "Inbox", parentId: null, role: "inbox" },
        { id: "t-sent", name: "Sent", parentId: null, role: "sent" },
      ],
    };
    const server = fakeServer({ a1: source, a2: target }, { chunk: 5 });
    const out = path.join(await temporary(), "maildir");
    const exported = await cli(
      ["account", "export", "a1", "--out", out, "--format", "maildir"],
      server.fetcher
    );
    expect(exported.code).toBe(0);
    const written = await readdir(out);
    expect(written.toSorted()).toEqual(
      [
        ".Sent",
        ".Work",
        ".Work.Q3",
        ".a&AC8-b&AC4-c",
        ".work (2)",
        "cur",
        "dovecot-keywords",
        "new",
        "tmp",
      ].toSorted()
    );
    expect(await readFile(path.join(out, "dovecot-keywords"), "utf-8")).toBe(
      "0 project\n"
    );
    const inboxFiles = await readdir(path.join(out, "cur"));
    const [inboxFile] = inboxFiles.toSorted();
    expect(inboxFile).toBe(
      `${Date.UTC(2026, 9, 1, 12, 0, 1) / 1000}.m1.cubby:2,FSa`
    );
    expect(await readFile(path.join(out, "cur", inboxFile!), "latin1")).toBe(
      MESSAGES.crlf
    );
    const info = await stat(path.join(out, "cur", inboxFile!));
    expect(info.mtimeMs).toBe(Date.UTC(2026, 9, 1, 12, 0, 1));

    const pushed = await cli(
      ["account", "push-maildir", "a2", out],
      server.fetcher
    );
    expect(pushed.code).toBe(0);
    // Maildir records no roles and keeps "work (2)" apart from "Work" by its name only.
    const expected = snapshot(source).map((email) => ({
      ...email,
      mailboxes: email.mailboxes.map((mailbox) =>
        mailbox === "work" ? "work (2)" : mailbox
      ),
    }));
    expect(snapshot(target)).toEqual(expected);
    const again = await cli(
      ["account", "push-maildir", "a1", out],
      server.fetcher
    );
    expect(JSON.parse(again.stdout)).toMatchObject({
      duplicates: 10,
      imported: 0,
    });
  });

  test("a download that keeps breaking off ends the export with a problem, not a crash", async () => {
    const server = fakeServer(
      { a1: sourceAccount() },
      {
        // An error answer whose body breaks off: reading it fails, every time.
        onDownload: () =>
          new Response(
            new ReadableStream({
              start(controller) {
                controller.error(new Error("connection reset"));
              },
            }),
            { status: 500 }
          ),
      }
    );
    const exported = await cli(
      [
        "account",
        "export",
        "a1",
        "--out",
        path.join(await temporary(), "export"),
        "--mailbox",
        "Sent",
      ],
      server.fetcher
    );
    expect(exported.code).toBe(1);
    const problem = JSON.parse(exported.stderr.at(-1)!) as {
      code: string;
      message: string;
    };
    expect(problem).toMatchObject({
      code: "networkError",
      message: "Email m3: A download broke off before it ended, 3 tries",
    });
  });

  test("a failed mbox export leaves no truncated file under the Mailbox's name", async () => {
    const server = fakeServer(
      { a1: sourceAccount() },
      {
        onDownload: (blobId) =>
          blobId === "blob-m2"
            ? Response.json({ type: "serverFail" }, { status: 500 })
            : null,
      }
    );
    const out = path.join(await temporary(), "export");
    const exported = await cli(
      ["account", "export", "a1", "--out", out, "--mailbox", "Inbox"],
      server.fetcher
    );
    expect(exported.code).toBe(1);
    const left = await readdir(out);
    expect(left).toEqual(["Inbox.mbox.partial"]);
  });

  test("a Mailbox named like the mbox scratch directory exports into its own Maildir folder", async () => {
    const source = sourceAccount();
    source.mailboxes.push({
      id: "scratch",
      name: "cubby-export-tmp",
      parentId: null,
      role: null,
    });
    source.emails[0]!.mailboxIds.add("scratch");
    const server = fakeServer({ a1: source });
    const out = path.join(await temporary(), "maildir");
    const exported = await cli(
      [
        "account",
        "export",
        "a1",
        "--out",
        out,
        "--format",
        "maildir",
        "--mailbox",
        "cubby-export-tmp",
      ],
      server.fetcher
    );
    expect(exported.code).toBe(0);
    const files = await readdir(path.join(out, ".cubby-export-tmp", "cur"));
    expect(files).toEqual([
      `${Date.UTC(2026, 9, 1, 12, 0, 1) / 1000}.m1.cubby:2,FSa`,
    ]);
  });

  test("skips and counts Emails destroyed mid-export, survives a destroyed anchor, and backs off on 429", async () => {
    const source = sourceAccount();
    let pages = 0;
    let limited = false;
    const server = fakeServer(
      { a1: source },
      {
        onDownload: (blobId) => {
          // m5 is destroyed after Email/get listed it: its download answers 404.
          if (blobId === "blob-m5") {
            return Response.json({ type: "notFound" }, { status: 404 });
          }
          if (blobId === "blob-m2" && !limited) {
            limited = true;
            return new Response("slow down", {
              headers: { "Retry-After": "1" },
              status: 429,
            });
          }
          return null;
        },
        onQuery: (ids) => {
          pages += 1;
          // After the first Inbox page its last Email, the next page's anchor, is destroyed and so
          // is Sent's only Email; an older Email arrives in the Inbox.
          if (pages === 1) {
            source.emails = source.emails.filter(
              (email) => email.id !== ids.at(-1) && email.id !== "m3"
            );
            source.emails.push(
              fakeEmail("m9", "Subject: nine\n\n", ["inbox"], [], 0)
            );
          }
        },
        queryLimit: 1,
      }
    );
    const out = path.join(await temporary(), "export");
    const exported = await cli(
      [
        "account",
        "export",
        "a1",
        "--out",
        out,
        "--mailbox",
        "Inbox",
        "--mailbox",
        "a/b.c",
        "--mailbox=Sent",
      ],
      server.fetcher
    );
    expect(exported.code).toBe(0);
    expect(JSON.parse(exported.stdout)).toMatchObject({
      mailboxes: 3,
      vanished: 2,
      written: 2,
    });
    expect(
      exported.stderr.some((line) => line.includes("retrying in 1 s"))
    ).toBe(true);
    const inbox = await collect(
      readMbox(path.join(out, "Inbox.mbox"), ["Inbox"], { maxSize: 1000 })
    );
    expect(inbox.map((message) => latin1(message.data))).toEqual([
      "Subject: nine\n\n",
      MESSAGES.noNewlineLf,
    ]);
    expect(await readFile(path.join(out, "a_b.c.mbox"), "latin1")).toBe("");
    expect(await readFile(path.join(out, "Sent.mbox"), "latin1")).toBe("");
  });

  test("tries a download that breaks off mid-body again, from the start of its file", async () => {
    let broken = 0;
    const server = fakeServer(
      { a1: sourceAccount() },
      {
        onDownload: (blobId) => {
          if (blobId !== "blob-m1" || broken >= 2) {
            return null;
          }
          broken += 1;
          return new Response(
            new ReadableStream({
              start(controller) {
                controller.enqueue(bytes("Return-Path: <trunc"));
                controller.error(new Error("connection reset"));
              },
            })
          );
        },
      }
    );
    for (const format of ["mbox", "maildir"]) {
      broken = 0;
      const out = path.join(await temporary(), format);
      const exported = await cli(
        [
          "account",
          "export",
          "a1",
          "--out",
          out,
          "--mailbox",
          "Inbox",
          "--format",
          format,
        ],
        server.fetcher
      );
      expect(exported.code).toBe(0);
      expect(
        exported.stderr.filter((line) => line.includes("trying again"))
      ).toHaveLength(2);
      const messages =
        format === "mbox"
          ? await collect(
              readMbox(path.join(out, "Inbox.mbox"), ["Inbox"], {
                maxSize: 1000,
              })
            )
          : [];
      const raw =
        format === "mbox"
          ? latin1(messages[0]?.data)
          : await readFile(
              path.join(
                out,
                "cur",
                `${Date.UTC(2026, 9, 1, 12, 0, 1) / 1000}.m1.cubby:2,FSa`
              ),
              "latin1"
            );
      expect(raw).toBe(MESSAGES.crlf);
    }
  });

  test("refuses an unknown Mailbox, a too-long name, a non-empty directory, an unusable one and an Account without a Grant", async () => {
    const source = sourceAccount();
    source.mailboxes.push(
      { id: "long", name: "x".repeat(200), parentId: null, role: null },
      { id: "longer", name: "y".repeat(100), parentId: "long", role: null }
    );
    const server = fakeServer({ a1: source });
    const directory = await temporary();
    const missing = await cli(
      [
        "account",
        "export",
        "a1",
        "--out",
        path.join(directory, "x"),
        "--mailbox",
        "Nope",
      ],
      server.fetcher
    );
    expect(missing.code).toBe(5);
    // The nested Mailbox's file name would be 306 bytes: refused before anything is written.
    const tooLong = await cli(
      ["account", "export", "a1", "--out", path.join(directory, "long")],
      server.fetcher
    );
    expect(tooLong.code).toBe(2);
    expect(tooLong.stderr.join("\n")).toContain("306 bytes");
    await expect(stat(path.join(directory, "long"))).rejects.toThrow();
    await writeFile(path.join(directory, "file"), "");
    const full = await cli(
      ["account", "export", "a1", "--out", directory, "--mailbox", "Inbox"],
      server.fetcher
    );
    expect(full.code).toBe(2);
    // A file where the directory should be is a file system problem.
    const notDirectory = await cli(
      [
        "account",
        "export",
        "a1",
        "--out",
        path.join(directory, "file"),
        "--mailbox",
        "Inbox",
      ],
      server.fetcher
    );
    expect(notDirectory.code).toBe(1);
    const forbidden = await cli(
      ["account", "export", "zz", "--out", path.join(directory, "y")],
      server.fetcher
    );
    expect(forbidden.code).toBe(4);
  });
});
