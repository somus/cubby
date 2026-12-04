// Gmail's IMAP system folders as Cubby's role Mailboxes, for `account push-maildir` and
// `account push-mbox`.
import type { MailboxRole } from "@cubby/model";

/**
 * A Gmail system folder: the role Mailbox its mail goes to, and whether it is a view. A view (All
 * Mail, Starred, Important) lists mail that also sits in its real folders, so it is imported last
 * and only fills the Archive with mail found nowhere else.
 */
export interface GmailFolder {
  role: MailboxRole;
  view: boolean;
}

const PREFIXES = new Set(["[Gmail]", "[Google Mail]"]);

/**
 * All Mail (IMAP `\All`) in each display language Gmail names it in. Cubby keeps no All Mail Mailbox (ADR
 * 0011, docs/adr/0011-no-stored-all-mail-mailbox.md). Maildir and mbox carry no SPECIAL-USE flags, so the
 * name is all there is to match. Sources: Google's localised IMAP help,
 * support.google.com/mail/answer/78892?hl=<lang> ("messages deleted from an IMAP folder can be found under
 * the <All Mail> label"); English, German and French also appear as `\All` folders in IMAP LIST fixtures
 * (nylas/sync-engine, AadiXC0DE/Sift).
 */
const ALL_MAIL_NAMES: Record<string, string> = {
  cs: "Všechny zprávy",
  da: "Alle e-mails",
  de: "Alle Nachrichten",
  en: "All Mail",
  es: "Todos",
  fi: "Kaikki viestit",
  fr: "Tous les messages",
  it: "Tutti i messaggi",
  ja: "すべてのメール",
  ko: "전체보관함",
  nb: "All e-post",
  nl: "Alle berichten",
  pl: "Wszystkie",
  "pt-BR/pt-PT": "Todos os e-mails",
  ru: "Вся почта",
  sv: "Alla mail",
  tr: "Tüm Postalar",
  "zh-CN": "所有邮件",
  "zh-TW": "所有郵件",
};
const ALL_MAIL = new Set(Object.values(ALL_MAIL_NAMES));

const SYSTEM: Record<string, GmailFolder> = {
  Bin: { role: "trash", view: false },
  Drafts: { role: "drafts", view: false },
  Important: { role: "archive", view: true },
  "Sent Mail": { role: "sent", view: false },
  Spam: { role: "junk", view: false },
  Starred: { role: "archive", view: true },
  Trash: { role: "trash", view: false },
};

/** A Takeout export's one mbox of everything. */
const TAKEOUT_ALL_MAIL = new Set(["All mail Including Spam and Trash"]);

/** The Gmail system folder at `folder` (path segments), if it is one. */
export const gmailFolder = (
  folder: readonly string[]
): GmailFolder | undefined => {
  if (folder.length === 1) {
    return TAKEOUT_ALL_MAIL.has(folder[0] ?? "")
      ? { role: "archive", view: true }
      : undefined;
  }
  const [prefix, name = ""] = folder;
  if (folder.length !== 2 || !PREFIXES.has(prefix ?? "")) {
    return undefined;
  }
  return ALL_MAIL.has(name.normalize("NFC"))
    ? { role: "archive", view: true }
    : SYSTEM[name];
};

const ENCODED_WORD =
  /[=]\?(?<charset>[^?]+)\?(?<encoding>[BbQq])\?(?<text>[^?]*)\?=/gu;

/** Decodes RFC 2047 encoded-words; one in an unknown charset is kept as written. */
const decodeWords = (value: string): string =>
  value
    .replaceAll(/\?=\s+=\?/gu, "?==?")
    .replaceAll(
      ENCODED_WORD,
      (word, charset: string, encoding: string, text: string) => {
        const bytes =
          encoding.toUpperCase() === "B"
            ? Buffer.from(text, "base64")
            : Buffer.from(
                text
                  .replaceAll("_", " ")
                  .replaceAll(
                    /[=](?<hex>[0-9A-Fa-f]{2})/gu,
                    (_match, hex: string) =>
                      String.fromCodePoint(Number.parseInt(hex, 16))
                  ),
                "latin1"
              );
        try {
          return new TextDecoder(
            charset as ConstructorParameters<typeof TextDecoder>[0]
          ).decode(bytes);
        } catch {
          return word;
        }
      }
    );

/**
 * The labels of a Takeout `X-Gmail-Labels` header (unfolded): RFC 2047 words decoded, then split on
 * commas outside double quotes, as a label holding a comma is quoted.
 */
export const parseGmailLabels = (value: string): string[] => {
  const labels: string[] = [];
  let current = "";
  let quoted = false;
  for (const character of decodeWords(value)) {
    if (character === '"') {
      quoted = !quoted;
    } else if (character === "," && !quoted) {
      labels.push(current);
      current = "";
    } else {
      current += character;
    }
  }
  labels.push(current);
  return labels.map((label) => label.trim()).filter(Boolean);
};

/** Where a Takeout message goes: role Mailboxes, label paths and Keyword changes. */
export interface TakeoutPlacement {
  roles: MailboxRole[];
  paths: string[][];
  keywords: string[];
  unread: boolean;
}

const LABEL_ROLES: Record<string, MailboxRole> = {
  draft: "drafts",
  drafts: "drafts",
  inbox: "inbox",
  sent: "sent",
  spam: "junk",
  trash: "trash",
};
const LABEL_KEYWORDS: Record<string, string> = {
  important: "$important",
  starred: "$flagged",
};

/**
 * Places a Takeout message by its Gmail labels (English system label names): Inbox, Sent, Drafts,
 * Spam and Trash to their role Mailboxes; Starred and Important to `$flagged` and `$important`;
 * `$seen` unless Unread; Opened, Archived and the Category tabs to nothing; any other label to the
 * Mailbox at its `/` path. A message left in no Mailbox (archived, with no user label) goes to Archive.
 */
export const takeoutPlacement = (
  labels: readonly string[]
): TakeoutPlacement => {
  const placement: TakeoutPlacement = {
    keywords: [],
    paths: [],
    roles: [],
    unread: false,
  };
  for (const label of labels) {
    const key = label.toLowerCase();
    const role = LABEL_ROLES[key];
    const keyword = LABEL_KEYWORDS[key];
    if (role) {
      placement.roles.push(role);
      if (role === "drafts") {
        placement.keywords.push("$draft");
      }
    } else if (keyword) {
      placement.keywords.push(keyword);
    } else if (key === "unread") {
      placement.unread = true;
    } else if (
      key !== "opened" &&
      key !== "archived" &&
      !key.startsWith("category ")
    ) {
      const path = label.split("/").filter(Boolean);
      if (path.length > 0) {
        placement.paths.push(path);
      }
    }
  }
  if (!placement.unread) {
    placement.keywords.push("$seen");
  }
  if (placement.roles.length === 0 && placement.paths.length === 0) {
    placement.roles.push("archive");
  }
  return placement;
};
