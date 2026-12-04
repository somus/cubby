import type { SeededUser } from "../seed";
import type { DevServer } from "../server";
import type { TlsFiles } from "../tls";
// The checks `bun run test:import-dovecot` runs on the finished main Import (see import-dovecot.ts).
import { jmap } from "./api";
import type { Check, Import } from "./api";
import { flagsAtSource, MIB, PASSWORD } from "./fixture";

interface ImportedEmail {
  subject: string;
  mailboxIds: Record<string, true>;
  keywords: Record<string, true>;
  receivedAt: string;
  size: number;
  preview: string;
}

const NONE: ImportedEmail = {
  keywords: {},
  mailboxIds: {},
  preview: "",
  receivedAt: "",
  size: 0,
  subject: "",
};

interface Mailbox {
  id: string;
  name: string;
  parentId: string | null;
}

const FOLDER_ORDER = [
  "INBOX",
  "Drafts",
  "Work",
  "Work/Sub",
  "Zeta",
  "[Gmail]/Sent Mail",
  "[Gmail]/Spam",
  "[Gmail]/Trash",
  "[Gmail]/All Mail",
  "[Gmail]/Starred",
];

/** Where each message landed and with which Keywords: subject, Mailbox paths, Keywords. */
const PLACEMENTS: [string, string[], string[]][] = [
  ["Plain hello", ["Inbox"], ["$seen"]],
  [
    "Flagged with keywords",
    ["Inbox"],
    ["$answered", "$flagged", "$forwarded", "project"],
  ],
  ["Grüße", ["Inbox"], []],
  ["Latin-1 body", ["Inbox"], ["$seen"]],
  ["In two folders", ["Imported/Work", "Inbox"], ["$seen"]],
  ["Five MiB attachment", ["Imported/Zeta"], ["$seen"]],
  ["Work only", ["Imported/Work"], ["$seen", "billing"]],
  ["Nested folder", ["Imported/Work/Sub"], []],
  ["Unfinished draft", ["Drafts"], ["$draft", "$seen"]],
  ["Archived only", ["Archive"], ["$seen"]],
  ["Sent by me", ["Sent"], ["$seen"]],
  ["Buy now", ["Junk"], ["$junk"]],
  ["Thrown away", ["Trash"], ["$seen"]],
];

const same = (actual: unknown, expected: unknown): boolean =>
  JSON.stringify(actual) === JSON.stringify(expected);

/** A check whose detail, shown when it fails, is the value compared. */
const expectation = (name: string, actual: unknown, expected: unknown): Check =>
  same(actual, expected)
    ? { name, ok: true }
    : { detail: JSON.stringify(actual), name, ok: false };

const truth = (name: string, ok: boolean, detail?: unknown): Check =>
  ok ? { name, ok } : { detail: JSON.stringify(detail), name, ok };

/** The Import object: finished, its counts, the messages it skipped, its folders, no credential. */
const importChecks = (view: Import): Check[] => [
  expectation("the Import completed", view.status, "completed"),
  expectation(
    "14 imported, 5 duplicates, 2 skipped",
    [view.imported, view.duplicates, view.skipped],
    [14, 5, 2]
  ),
  expectation("the stored password is gone", view.credentialExpiresAt, null),
  truth(
    "the Import holds no password",
    !JSON.stringify(view).includes(PASSWORD)
  ),
  expectation(
    "the skipped messages are named: one \\Deleted, one too large",
    (view.skippedMessages as { reason: string }[])
      .map((entry) => entry.reason)
      .toSorted(),
    ["deleted", "tooLarge"]
  ),
  expectation(
    "folders in import order, Gmail views last",
    (view.progress as { folder: string }[]).map((folder) => folder.folder),
    FOLDER_ORDER
  ),
];

/** Message content: dates, decoded text, sizes and what was left out. */
const contentChecks = (email: (subject: string) => ImportedEmail): Check[] => [
  expectation(
    "receivedAt comes from INTERNALDATE",
    [email("Plain hello").receivedAt, email("Archived only").receivedAt],
    ["2019-03-04T10:00:00Z", "2018-01-01T00:00:00Z"]
  ),
  truth(
    "the 8-bit UTF-8 text is decoded",
    email("Grüße").preview.startsWith("Grüße aus München"),
    email("Grüße").preview
  ),
  truth(
    "the ISO-8859-1 text is decoded",
    email("Latin-1 body").preview.startsWith("Un café crème"),
    email("Latin-1 body").preview
  ),
  truth(
    "the 5 MiB message is stored whole",
    email("Five MiB attachment").size > 5 * MIB,
    email("Five MiB attachment").size
  ),
  expectation(
    "the message over the import limit (25 MiB) and the \\Deleted one are not imported",
    [
      email("Over the import limit").subject,
      email("Deleted at the source").subject,
    ],
    ["", ""]
  ),
];

/** The path of a Mailbox, `Parent/Child`. */
const pathIn =
  (boxes: readonly Mailbox[]) =>
  (id: string): string => {
    const box = boxes.find((candidate) => candidate.id === id) ?? {
      id,
      name: `?${id}`,
      parentId: null,
    };
    return box.parentId === null
      ? box.name
      : `${pathIn(boxes)(box.parentId)}/${box.name}`;
  };

/** Every message's Mailboxes and Keywords. */
const placementChecks = (
  email: (subject: string) => ImportedEmail,
  pathOf: (id: string) => string
): Check[] =>
  PLACEMENTS.flatMap(([subject, where, keywords]) => [
    expectation(
      `"${subject}" is in ${where.join(" and ")}`,
      Object.keys(email(subject).mailboxIds).map(pathOf).toSorted(),
      where
    ),
    expectation(
      `"${subject}" has ${keywords.join(" ") || "no keywords"}`,
      Object.keys(email(subject).keywords).toSorted(),
      keywords
    ),
  ]);

const readAccount = async (server: DevServer, user: SeededUser) => {
  const [mailboxes, , emails] = await jmap(server, user, [
    ["Mailbox/get", { accountId: user.accountId }, "m"],
    ["Email/query", { accountId: user.accountId, limit: 100 }, "q"],
    [
      "Email/get",
      {
        "#ids": { name: "Email/query", path: "/ids", resultOf: "q" },
        accountId: user.accountId,
        properties: [
          "subject",
          "mailboxIds",
          "keywords",
          "receivedAt",
          "size",
          "preview",
        ],
      },
      "g",
    ],
  ]);
  return {
    boxes: (mailboxes?.[1].list ?? []) as Mailbox[],
    list: (emails?.[1].list ?? []) as ImportedEmail[],
  };
};

/** Every check of the finished main Import, its Account and the source mailbox. */
export const verify = async (
  server: DevServer,
  user: SeededUser,
  view: Import,
  tls: TlsFiles
): Promise<Check[]> => {
  const { boxes, list } = await readAccount(server, user);
  const bySubject = new Map(list.map((email) => [email.subject, email]));
  const email = (subject: string) => bySubject.get(subject) ?? NONE;
  const flags = await flagsAtSource(tls);
  return [
    ...importChecks(view),
    expectation("14 Emails in the Account", list.length, 14),
    ...placementChecks(email, pathIn(boxes)),
    ...contentChecks(email),
    truth(
      "an unseen message stays unseen at the source (BODY.PEEK)",
      Array.isArray(flags) && !flags.includes("\\Seen"),
      flags
    ),
  ];
};
