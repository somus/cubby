// What the pull import does with an IMAP mailbox: which folders it reads and in what order, where
// each one's mail goes, and which JMAP Keywords a message's IMAP flags become. Pure functions; the
// slice runs them.
import type { MailboxRole } from "@cubby/model";

/** One folder as the server lists it. */
export interface ListedFolder {
  /** The path decoded from modified UTF-7, as imapflow gives it. */
  path: string;
  delimiter: string;
  /** LIST attributes, such as `\Noselect` or `\HasChildren`, and any SPECIAL-USE flags. */
  flags: readonly string[];
  /** The RFC 6154 special use, from the server or guessed from a well-known name. */
  specialUse: string | null;
}

/** Where a folder's mail goes: a role Mailbox, a Mailbox path, or nowhere. */
export type FolderTarget =
  | { role: MailboxRole }
  | { path: readonly string[] }
  | null;

export interface PlannedFolder {
  folder: string;
  target: FolderTarget;
  /**
   * A view lists mail that sits in other folders too (Gmail's All Mail, Starred and Important):
   * read last, so a message lands in its real folders first, and its duplicates add no Mailbox.
   */
  view: boolean;
}

/** The parent of every folder with no role, by default. */
const IMPORTED_PARENT = "Imported";

// Not model's SPECIAL_USE_ROLES: an import files a source's views (\All, \Flagged, \Important) into Archive.
const ROLES: Readonly<Record<string, MailboxRole>> = {
  "\\All": "archive",
  "\\Archive": "archive",
  "\\Drafts": "drafts",
  "\\Flagged": "archive",
  "\\Important": "archive",
  "\\Junk": "junk",
  "\\Sent": "sent",
  "\\Trash": "trash",
};
const VIEWS = new Set(["\\All", "\\Flagged", "\\Important"]);
const UNSELECTABLE = new Set(["\\noselect", "\\nonexistent"]);

const has = (flags: readonly string[], flag: string): boolean =>
  flags.some((candidate) => candidate.toLowerCase() === flag.toLowerCase());

/** The special use that decides a folder's role: the listed one, else a flag such as `\Important`. */
const specialUseOf = (folder: ListedFolder): string | null =>
  folder.specialUse ??
  Object.keys(ROLES).find((flag) => has(folder.flags, flag)) ??
  null;

/** `/`-separated Mailbox path, as the folderMap writes one. */
const splitPath = (path: string): string[] =>
  path
    .split("/")
    .map((name) => name.trim())
    .filter(Boolean);

const isInbox = (folder: ListedFolder): boolean =>
  folder.path.toUpperCase() === "INBOX";

/** Where one selectable folder goes, by the folderMap, then INBOX, special use and path. */
const planOne = (
  folder: ListedFolder,
  folderMap: Readonly<Record<string, string | null>> | null
): PlannedFolder => {
  const use = specialUseOf(folder);
  const view = use !== null && VIEWS.has(use);
  const mapped = folderMap?.[folder.path];
  if (mapped !== undefined) {
    return {
      folder: folder.path,
      target: mapped === null ? null : { path: splitPath(mapped) },
      view,
    };
  }
  if (isInbox(folder)) {
    return { folder: folder.path, target: { role: "inbox" }, view: false };
  }
  const role = use === null ? undefined : ROLES[use];
  if (role) {
    return { folder: folder.path, target: { role }, view };
  }
  // A `/` inside a level split by another delimiter is part of its name, which the store refuses
  // (JMAP's M14): it becomes U+2215, as IMAP shows a `/` in a name.
  const names = (
    folder.delimiter ? folder.path.split(folder.delimiter) : [folder.path]
  ).map((name) =>
    folder.delimiter === "/" ? name : name.replaceAll("/", "∕")
  );
  return {
    folder: folder.path,
    target: { path: [IMPORTED_PARENT, ...names.filter(Boolean)] },
    view: false,
  };
};

/**
 * Read order: INBOX, the real folders, then Trash and Junk, then the views. A duplicate in Trash or
 * Junk adds no Mailbox, so a message in a real folder and in Trash lands in the real folder
 * whatever the folders are called; one only in Trash lands in Trash.
 */
const rank = (folder: PlannedFolder): number => {
  if (folder.view) {
    return 3;
  }
  if (folder.folder.toUpperCase() === "INBOX") {
    return 0;
  }
  const role =
    folder.target !== null && "role" in folder.target
      ? folder.target.role
      : null;
  return role === "trash" || role === "junk" ? 2 : 1;
};

/**
 * The folders to read, in `rank` order and by path within a rank. A folder that cannot be selected
 * is left out; one the folderMap maps to null is listed with no target and read no further. The
 * folderMap's path wins over the default: INBOX to Inbox, a special use to its role Mailbox (All
 * Mail, Starred and Important to Archive, as views), anything else to the same names under
 * "Imported".
 */
export const planFolders = (
  listed: readonly ListedFolder[],
  folderMap: Readonly<Record<string, string | null>> | null
): PlannedFolder[] =>
  listed
    .filter(
      (folder) =>
        !folder.flags.some((flag) => UNSELECTABLE.has(flag.toLowerCase()))
    )
    .map((folder) => planOne(folder, folderMap))
    .toSorted(
      (a, b) =>
        rank(a) - rank(b) ||
        (a.folder < b.folder ? -1 : Number(a.folder > b.folder))
    );

/**
 * The most folders one Import reads (those the folderMap skips do not count). Each is a progress
 * entry of some 300 bytes rewritten on every commit, and a Mailbox; past it the Import fails with
 * `tooManyFolders` before creating any.
 */
export const MAX_IMPORT_FOLDERS = 1000;

const SYSTEM_FLAGS: Readonly<Record<string, string>> = {
  "\\answered": "$answered",
  "\\draft": "$draft",
  "\\flagged": "$flagged",
  "\\seen": "$seen",
};

/**
 * Junk verdicts as keywords (`$Junk`, `$NotJunk` and Thunderbird's `Junk`, `NonJunk`): dropped.
 * `$junk` comes from the folder alone, set when its Mailbox is Junk.
 */
const VERDICTS = new Set(["$junk", "$notjunk", "junk", "nonjunk", "notjunk"]);

/** RFC 8621 keywords: 1 to 255 printable ASCII characters, none of `( ) { ] % * " \\`. */
const isKeyword = (keyword: string): boolean =>
  /^[!-~]{1,255}$/u.test(keyword) && !/[(){\]%*"\\]/u.test(keyword);

/**
 * A message's IMAP flags as JMAP Keywords: `\Seen`, `\Flagged`, `\Answered` and `\Draft` to
 * `$seen`, `$flagged`, `$answered` and `$draft`; every other keyword kept, lowercased as JMAP
 * compares them. Junk verdicts (`VERDICTS`), `\Recent`, any other system flag and a keyword JMAP
 * cannot spell are dropped. `deleted` reports `\Deleted`: such a message is not imported.
 */
export const keywordsFromFlags = (
  flags: Iterable<string>
): { keywords: string[]; deleted: boolean } => {
  const keywords = new Set<string>();
  let deleted = false;
  for (const flag of flags) {
    const lower = flag.toLowerCase();
    if (lower === "\\deleted") {
      deleted = true;
    } else if (lower.startsWith("\\")) {
      const mapped = SYSTEM_FLAGS[lower];
      if (mapped) {
        keywords.add(mapped);
      }
    } else if (!VERDICTS.has(lower) && isKeyword(lower)) {
      keywords.add(lower);
    }
  }
  return { deleted, keywords: [...keywords].toSorted() };
};

/**
 * An INTERNALDATE as the Email's `receivedAt`, whole seconds as IMAP keeps them; null when the
 * server sent none or one that does not parse.
 */
export const receivedAtOf = (
  internalDate: Date | string | null | undefined
): string | null => {
  if (internalDate === null || internalDate === undefined) {
    return null;
  }
  const time =
    internalDate instanceof Date
      ? internalDate.getTime()
      : Date.parse(internalDate);
  return Number.isNaN(time) ? null : new Date(time).toISOString();
};
