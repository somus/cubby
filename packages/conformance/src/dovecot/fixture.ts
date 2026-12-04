// The Dovecot fixture of `bun run test:import-dovecot`: its configuration and the mailbox it is
// seeded with over IMAP APPEND (see import-dovecot.ts).
/* oxlint-disable no-await-in-loop -- folders and messages are seeded one at a time */
import { randomBytes } from "node:crypto";

import { ImapFlow } from "imapflow";

import type { TlsFiles } from "../tls";

export const IMAGE = "dovecot/dovecot:2.4.1";
export const USERNAME = "importer";
export const PASSWORD = `imp0rt-${randomBytes(6).toString("hex")}`;
/** The pull refuses every port but 993, so Dovecot is published there. */
export const PORT = 993;
export const MIB = 1024 * 1024;

export const DOVECOT_CONF = `dovecot_config_version = 2.4.1
dovecot_storage_version = 2.4.0
default_internal_user = vmail
default_internal_group = vmail
default_login_user = vmail
protocols = imap
listen = *
log_path = /dev/stdout
mail_driver = maildir
mail_home = /srv/vmail/%{user | lower}
mail_path = ~/mail
mail_uid = vmail
mail_gid = vmail
mailbox_list_layout = fs
state_dir = /run/dovecot
auth_mechanisms = plain login
ssl = required
ssl_server {
  cert_file = /etc/dovecot/ssl/tls.crt
  key_file = /etc/dovecot/ssl/tls.key
}
passdb static {
  password = {PLAIN}${PASSWORD}
}
namespace inbox {
  inbox = yes
  separator = /
  mailbox Drafts {
    special_use = \\Drafts
  }
  mailbox "[Gmail]/All Mail" {
    special_use = \\All
  }
  mailbox "[Gmail]/Sent Mail" {
    special_use = \\Sent
  }
  mailbox "[Gmail]/Spam" {
    special_use = \\Junk
  }
  mailbox "[Gmail]/Trash" {
    special_use = \\Trash
  }
  mailbox "[Gmail]/Starred" {
    special_use = \\Flagged
  }
}
service imap-login {
  inet_listener imap {
    port = 0
  }
  inet_listener imaps {
    port = 31993
    ssl = yes
  }
}
`;

/** One seeded message: its bytes and every folder it is appended to, with flags and a date. */
interface Seed {
  key: string;
  raw: Buffer;
  folders: { folder: string; flags: string[] }[];
  date: string;
}

const header = (key: string, subject: string, extra = ""): string =>
  `From: Old Friend <friend@old.example>\r\nTo: ${USERNAME}@old.example\r\nSubject: ${subject}\r\nMessage-ID: <${key}@old.example>\r\nDate: Mon, 04 Mar 2019 10:00:00 +0000\r\nMIME-Version: 1.0\r\n${extra}`;

const text = (key: string, subject: string, body: string): Buffer =>
  Buffer.from(
    `${header(key, subject, "Content-Type: text/plain; charset=us-ascii\r\n")}\r\n${body}\r\n`
  );

const withAttachment = (
  key: string,
  subject: string,
  bytes: number
): Buffer => {
  const data = randomBytes(bytes)
    .toString("base64")
    .replaceAll(/(?<line>.{76})/gu, "$<line>\r\n");
  return Buffer.from(
    `${header(key, subject, 'Content-Type: multipart/mixed; boundary="b1"\r\n')}\r\n--b1\r\nContent-Type: text/plain\r\n\r\nSee the attachment.\r\n--b1\r\nContent-Type: application/octet-stream\r\nContent-Disposition: attachment; filename="blob.bin"\r\nContent-Transfer-Encoding: base64\r\n\r\n${data}\r\n--b1--\r\n`
  );
};

export const SEEDS: Seed[] = [
  {
    date: "2019-03-04T10:00:00Z",
    folders: [
      { flags: ["\\Seen"], folder: "INBOX" },
      { flags: ["\\Seen"], folder: "[Gmail]/All Mail" },
    ],
    key: "plain",
    raw: text("plain", "Plain hello", "Hello from the old provider."),
  },
  {
    date: "2020-01-02T03:04:05Z",
    folders: [
      {
        flags: ["\\Flagged", "\\Answered", "$Forwarded", "Project"],
        folder: "INBOX",
      },
      { flags: ["\\Flagged"], folder: "[Gmail]/All Mail" },
      { flags: ["\\Flagged"], folder: "[Gmail]/Starred" },
    ],
    key: "flagged",
    raw: text("flagged", "Flagged with keywords", "Starred and answered."),
  },
  {
    date: "2021-05-06T07:08:09Z",
    folders: [{ flags: [], folder: "INBOX" }],
    key: "umlauts",
    raw: Buffer.from(
      `${header("umlauts", "=?UTF-8?Q?Gr=C3=BC=C3=9Fe?=", "Content-Type: text/plain; charset=utf-8\r\nContent-Transfer-Encoding: 8bit\r\n")}\r\nGrüße aus München\r\n`,
      "utf-8"
    ),
  },
  {
    date: "2021-05-07T07:08:09Z",
    folders: [{ flags: ["\\Seen"], folder: "INBOX" }],
    key: "latin1",
    raw: Buffer.concat([
      Buffer.from(
        `${header("latin1", "Latin-1 body", "Content-Type: text/plain; charset=iso-8859-1\r\nContent-Transfer-Encoding: 8bit\r\n")}\r\n`
      ),
      Buffer.from("Un café crème\r\n", "latin1"),
    ]),
  },
  {
    date: "2022-01-01T00:00:00Z",
    folders: [
      { flags: ["\\Seen"], folder: "INBOX" },
      { flags: ["\\Seen"], folder: "Work" },
    ],
    key: "shared",
    raw: text("shared", "In two folders", "Filed twice."),
  },
  {
    date: "2022-01-02T00:00:00Z",
    folders: [{ flags: ["\\Seen", "\\Deleted"], folder: "INBOX" }],
    key: "deleted",
    raw: text("deleted", "Deleted at the source", "Expunge pending."),
  },
  {
    date: "2022-02-02T00:00:00Z",
    folders: [{ flags: ["\\Seen"], folder: "Zeta" }],
    key: "large",
    raw: withAttachment("large", "Five MiB attachment", 5 * MIB),
  },
  {
    date: "2022-02-03T00:00:00Z",
    folders: [{ flags: ["\\Seen"], folder: "INBOX" }],
    key: "near",
    raw: withAttachment("near", "Under the import limit", 13 * MIB),
  },
  {
    date: "2022-02-03T00:00:00Z",
    folders: [{ flags: ["\\Seen"], folder: "INBOX" }],
    key: "huge",
    raw: withAttachment("huge", "Over the import limit", 26 * MIB),
  },
  {
    date: "2022-03-01T00:00:00Z",
    folders: [{ flags: ["\\Seen", "Billing"], folder: "Work" }],
    key: "work",
    raw: text("work", "Work only", "A label of its own."),
  },
  {
    date: "2022-03-02T00:00:00Z",
    folders: [{ flags: [], folder: "Work/Sub" }],
    key: "sub",
    raw: text("sub", "Nested folder", "Deeper."),
  },
  {
    date: "2022-04-01T00:00:00Z",
    folders: [{ flags: ["\\Draft", "\\Seen"], folder: "Drafts" }],
    key: "draft",
    raw: text("draft", "Unfinished draft", "To be continued."),
  },
  {
    date: "2018-01-01T00:00:00Z",
    folders: [{ flags: ["\\Seen"], folder: "[Gmail]/All Mail" }],
    key: "archived",
    raw: text("archived", "Archived only", "In no folder but All Mail."),
  },
  {
    date: "2022-05-01T00:00:00Z",
    folders: [
      { flags: ["\\Seen"], folder: "[Gmail]/Sent Mail" },
      { flags: ["\\Seen"], folder: "[Gmail]/All Mail" },
    ],
    key: "sent",
    raw: text("sent", "Sent by me", "Outgoing."),
  },
  {
    date: "2022-06-01T00:00:00Z",
    folders: [{ flags: [], folder: "[Gmail]/Spam" }],
    key: "spam",
    raw: text("spam", "Buy now", "Spam."),
  },
  {
    date: "2022-07-01T00:00:00Z",
    folders: [{ flags: ["\\Seen"], folder: "[Gmail]/Trash" }],
    key: "trash",
    raw: text("trash", "Thrown away", "Trash."),
  },
];

export const FOLDERS = [
  "Drafts",
  "Work",
  "Work/Sub",
  "Zeta",
  "[Gmail]/All Mail",
  "[Gmail]/Sent Mail",
  "[Gmail]/Spam",
  "[Gmail]/Trash",
  "[Gmail]/Starred",
];

const imapClient = (tls: TlsFiles) =>
  new ImapFlow({
    auth: { pass: PASSWORD, user: USERNAME },
    disableAutoIdle: true,
    host: "127.0.0.1",
    logger: false,
    port: PORT,
    secure: true,
    tls: { ca: [tls.ca], servername: "localhost" },
  });

/** A logged-in client, once Dovecot answers; it may take a few seconds to start. */
const connected = async (tls: TlsFiles): Promise<ImapFlow> => {
  const deadline = Date.now() + 60_000;
  for (;;) {
    const client = imapClient(tls);
    const failure = await client
      .connect()
      .then(() => null)
      .catch((error: unknown) => error);
    if (failure === null) {
      return client;
    }
    if (Date.now() > deadline) {
      throw failure;
    }
    await Bun.sleep(500);
  }
};

/** Every APPEND the seed makes: a message into one folder, with its flags and date. */
const APPENDS = SEEDS.flatMap((seed) =>
  seed.folders.map(({ folder, flags }) => ({ flags, folder, seed }))
);

/** Waits for Dovecot to answer, then creates the folders and appends every seeded message. */
export const seedMailbox = async (tls: TlsFiles): Promise<void> => {
  const client = await connected(tls);
  for (const folder of FOLDERS) {
    await client.mailboxCreate(folder);
  }
  for (const { folder, flags, seed } of APPENDS) {
    await client.append(folder, seed.raw, flags, new Date(seed.date));
  }
  await client.logout();
};

/**
 * The flags the seeded INBOX message `umlauts` has at the source after the import: it was seeded
 * without \\Seen, and the pull reads with BODY.PEEK, which leaves it unseen.
 */
export const flagsAtSource = async (
  tls: TlsFiles
): Promise<string[] | null> => {
  const client = await connected(tls);
  await client.mailboxOpen("INBOX", { readOnly: true });
  const found = await client.fetchAll(
    { header: { "message-id": "umlauts@old.example" } },
    { flags: true, uid: true },
    { uid: true }
  );
  await client.logout();
  const [only] = found;
  return found.length === 1 && only ? [...(only.flags ?? [])] : null;
};
