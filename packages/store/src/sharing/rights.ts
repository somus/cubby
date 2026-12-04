// Rights as RFC 4314 ACL letters, the one vocabulary every protocol's rights are views of (ADR 0031,
// docs/adr/0031-objects-are-shared-per-collection-on-top-of-account-grants.md). A Role is a letter
// set, an Object share is a letter set, and the rights a User holds on a collection are their union.
// JMAP's MailboxRights, AddressBookRights and CalendarRights are computed here from letters; IMAP's
// MYRIGHTS, GETACL, SETACL and LISTRIGHTS will be other views of the same letters.
import type { Role } from "@cubby/model";

/**
 * Every right in canonical order: the eleven RFC 4314 §2.1 letters, then the digits RFC 4314 §2
 * reserves "for implementation- or site-defined rights", which name the four calendar rights IMAP has
 * no letter for: `0` read free/busy, `1` write own, `2` update private, `3` RSVP.
 */
const CANONICAL = "lrswipkxtea0123";

/** A set of rights as its letters in canonical order, each once. */
export type Letters = string;

/** The letters of `rights` in canonical order, unknown characters dropped. */
export const canonical = (rights: string): Letters =>
  [...CANONICAL].filter((letter) => rights.includes(letter)).join("");

/** Whether `rights` is already canonical: known letters, each once, in order. */
const isCanonical = (rights: string): boolean => canonical(rights) === rights;

/** The union of letter sets. */
export const union = (...sets: readonly Letters[]): Letters =>
  canonical(sets.join(""));

/** The letters of `a` that `b` lacks. */
export const minus = (a: Letters, b: Letters): Letters =>
  [...a].filter((letter) => !b.includes(letter)).join("");

/** The letters of `a` that `b` holds too. */
export const intersect = (a: Letters, b: Letters): Letters =>
  [...a].filter((letter) => b.includes(letter)).join("");

/** Whether every letter of `a` is in `b`. */
const within = (a: Letters, b: Letters): boolean =>
  [...a].every((letter) => b.includes(letter));

/**
 * Each Role as letters: a reader reads and keeps their own `$seen` (ADR 0024); a member also writes,
 * submits (`p`) and makes children; an admin also administers (`a`, which is `mayShare`).
 */
export const ROLE_LETTERS: Readonly<Record<Role, Letters>> = {
  admin: "lrswipkxtea",
  member: "lrswipkxte",
  reader: "lrs",
};

/** The letters a Role gives, or none without a Role (a caller reaching the Account by shares alone). */
export const roleLetters = (role: Role | null): Letters =>
  role === null ? "" : ROLE_LETTERS[role];

/**
 * The rights the grant ceiling of RFC 9610 §2.3 and JMAP Calendars §4.3 checks: a sharer may give a
 * Principal only rights they hold themselves, except those the Principal already has, which they may
 * rewrite or remove. Null when the change passes; else the letters the sharer lacks.
 */
export const beyondCeiling = (
  held: Letters,
  before: Letters,
  after: Letters
): Letters | null => {
  const missing = minus(minus(after, before), held);
  return missing === "" ? null : missing;
};

/** The collection types an Object share names (`object_shares.kind`). */
export type ShareKind = "AddressBook" | "Calendar" | "Mailbox";

/**
 * The letters every Object share of a kind carries: whoever may do anything with a collection may
 * read it, and a Calendar may be shared for free/busy alone (`0`).
 */
const SHARE_READ: Readonly<Record<ShareKind, Letters>> = {
  AddressBook: "lr",
  Calendar: "0",
  Mailbox: "lr",
};

/**
 * What a read-only app password keeps of an Object share's letters (ADR 0056): reading and
 * free/busy, without even the sharee's own `$seen`.
 */
export const READ_ONLY_LETTERS: Letters = union("lr", SHARE_READ.Calendar);

/** Never given by an Object share: sending and scheduling as the owner stays a Grant power (SH9, SH14). */
const NEVER_SHARED: Letters = "p";

/** An Object share's letters with the read every share implies, or "" for no rights at all. */
export const shareLetters = (kind: ShareKind, granted: Letters): Letters => {
  const kept = minus(canonical(granted), NEVER_SHARED);
  return kept === "" ? "" : union(SHARE_READ[kind], kept);
};

/** Whether stored share letters are canonical, carry no `p` and read the collection (the guard). */
export const isShareLetters = (kind: ShareKind, letters: string): boolean =>
  letters !== "" &&
  isCanonical(letters) &&
  !letters.includes(NEVER_SHARED) &&
  within(SHARE_READ[kind], letters);

/** Each JMAP right of a collection type and the letters it stands for; true only when all are held. */
type Projection<K extends string> = Readonly<Record<K, Letters>>;

/** Projects letters onto a JMAP rights object: a right is true when every letter of it is held. */
const project = <K extends string>(
  projection: Projection<K>,
  held: Letters
): Record<K, boolean> =>
  Object.fromEntries(
    Object.entries<Letters>(projection).map(([right, letters]) => [
      right,
      within(letters, held),
    ])
  ) as Record<K, boolean>;

/** The letters a JMAP rights object grants: every letter of each true right. */
const lettersOf = <K extends string>(
  projection: Projection<K>,
  rights: Partial<Record<K, boolean | undefined>>
): Letters =>
  union(
    ...Object.entries<Letters>(projection)
      .filter(([right]) => rights[right as K] === true)
      .map(([, letters]) => letters)
  );

/** RFC 9610 §2 AddressBookRights; Address books have no IMAP view, so the letters are internal. */
const ADDRESS_BOOK: Projection<
  "mayRead" | "mayWrite" | "mayShare" | "mayDelete"
> = {
  mayDelete: "x",
  mayRead: "lr",
  mayShare: "a",
  mayWrite: "wite",
};

export type AddressBookRights = Record<keyof typeof ADDRESS_BOOK, boolean>;

/** The rights `held` gives on an Address book; the default one cannot be destroyed (ADR 0025 D8). */
export const addressBookRights = (
  held: Letters,
  isDefault: boolean
): AddressBookRights => {
  const rights = project(ADDRESS_BOOK, held);
  return isDefault ? { ...rights, mayDelete: false } : rights;
};

/** The letters an AddressBookRights object grants. */
export const addressBookLetters = (
  rights: Partial<Record<keyof AddressBookRights, boolean | undefined>>
): Letters => lettersOf(ADDRESS_BOOK, rights);

/** The AddressBookRights keys, each of which a `shareWith` value names (Bulwark compares all). */
export const ADDRESS_BOOK_RIGHTS = Object.keys(
  ADDRESS_BOOK
) as readonly (keyof typeof ADDRESS_BOOK)[];

/**
 * RFC 8621 §2 MailboxRights with draft-ietf-jmap-mail-sharing's `mayShare`: `mayReadItems` is `l r`,
 * `mayRemoveItems` `t e`, and `mayRename` and `mayDelete` are both `x`.
 */
const MAILBOX: Projection<
  | "mayReadItems"
  | "mayAddItems"
  | "mayRemoveItems"
  | "maySetSeen"
  | "maySetKeywords"
  | "mayCreateChild"
  | "mayRename"
  | "mayDelete"
  | "maySubmit"
  | "mayShare"
> = {
  mayAddItems: "i",
  mayCreateChild: "k",
  mayDelete: "x",
  mayReadItems: "lr",
  mayRemoveItems: "te",
  mayRename: "x",
  maySetKeywords: "w",
  maySetSeen: "s",
  mayShare: "a",
  maySubmit: "p",
};

export type MailboxRights = Record<keyof typeof MAILBOX, boolean>;

/** The rights `held` gives on a Mailbox; one with a role (Inbox, Sent, ...) loses `x` (M3). */
export const mailboxRights = (held: Letters, hasRole: boolean): MailboxRights =>
  project(MAILBOX, hasRole ? minus(held, "x") : held);

/** The MailboxRights keys, each of which a `shareWith` value names (Bulwark compares all). */
export const MAILBOX_RIGHTS = Object.keys(
  MAILBOX
) as readonly (keyof typeof MAILBOX)[];

/** Whether letters read a Mailbox's Emails (`mayReadItems`): the visibility predicate's test. */
export const readsMailbox = (held: Letters): boolean =>
  within(MAILBOX.mayReadItems, held);

/**
 * What a Mailbox share may give (ADR 0057): reading, the sharee's own `$seen`, the shared Keywords,
 * adding (`i`) and removing (`t e`) Emails, making children (`k`, R8), and renaming, moving and
 * destroying the Mailbox (`x`, R9); never `p` or `a`. `heldMailbox` is IMAP's only gate on a
 * sharee's letters, so a letter added here is a write IMAP allows at once.
 */
export const MAILBOX_SHARE_LETTERS: Letters = "lrswikxte";

/**
 * A Mailbox share's letters on a Mailbox of `role`: none gives `i` on the role Trash or Junk (ADR
 * 0057 D2), since adding there takes the Email out of every other Mailbox, hidden ones included.
 */
export const shareLettersOn = (
  letters: Letters,
  role: string | null
): Letters =>
  role === "trash" || role === "junk" ? minus(letters, "i") : letters;

/** The letters a MailboxRights object grants: `mayRename` or `mayDelete` alone writes `x`. */
export const mailboxLetters = (
  rights: Partial<Record<keyof MailboxRights, boolean | undefined>>
): Letters => lettersOf(MAILBOX, rights);

/**
 * JMAP Calendars CalendarRights. Four have no RFC 4314 letter and take digits; `mayReadItems`
 * implies `mayReadFreeBusy`, and `mayWriteAll` implies `mayWriteOwn`, `mayUpdatePrivate` and
 * `mayRSVP`, so each implied right is true when its own digit or the implying letters are held.
 */
const CALENDAR: Projection<
  | "mayReadFreeBusy"
  | "mayReadItems"
  | "mayWriteAll"
  | "mayWriteOwn"
  | "mayUpdatePrivate"
  | "mayRSVP"
  | "mayShare"
  | "mayDelete"
> = {
  mayDelete: "x",
  mayRSVP: "3",
  mayReadFreeBusy: "0",
  mayReadItems: "lr",
  mayShare: "a",
  mayUpdatePrivate: "2",
  mayWriteAll: "wite",
  mayWriteOwn: "1",
};

export type CalendarRights = Record<keyof typeof CALENDAR, boolean>;

/** The CalendarRights keys, each of which a `shareWith` value names (Bulwark compares all eight). */
export const CALENDAR_RIGHTS = Object.keys(
  CALENDAR
) as readonly (keyof typeof CALENDAR)[];

/** The digits an implying right stands for as well. */
const CALENDAR_IMPLIED: readonly [Letters, Letters][] = [
  ["lr", "0"],
  ["wite", "123"],
];

/**
 * `held` with the calendar digits its letters imply: whoever reads a Calendar reads its free/busy,
 * and whoever writes all of it writes their own, updates private values and answers. The grant
 * ceiling holds a sharer to these too.
 */
export const withImplied = (held: Letters): Letters =>
  union(
    held,
    ...CALENDAR_IMPLIED.filter(([letters]) => within(letters, held)).map(
      ([, digits]) => digits
    )
  );

/** The rights `held` gives on a Calendar; the default one cannot be destroyed (CAL1). */
export const calendarRights = (
  held: Letters,
  isDefault: boolean
): CalendarRights => {
  const rights = project(CALENDAR, withImplied(held));
  return isDefault ? { ...rights, mayDelete: false } : rights;
};

/** The letters a CalendarRights object grants, normalised so implied rights are stored once. */
export const calendarLetters = (
  rights: Partial<Record<keyof CalendarRights, boolean | undefined>>
): Letters => {
  const letters = lettersOf(CALENDAR, rights);
  return minus(
    letters,
    union(
      ...CALENDAR_IMPLIED.filter(([implying]) => within(implying, letters)).map(
        ([, digits]) => digits
      )
    )
  );
};
