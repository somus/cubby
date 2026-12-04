// The guard invariants of Object shares (ADR 0031): what the current state alone can show.
import { violations as each } from "@cubby/sql";
import type { Db } from "@cubby/sql";

import { OBJECT_SHARES_SCHEMA_VERSION } from "../core/migrations";
import {
  MAX_OBJECT_SHARES,
  MAX_SHAREES_PER_COLLECTION,
} from "../sharing/object-shares";
import {
  isShareLetters,
  MAILBOX_SHARE_LETTERS,
  minus,
} from "../sharing/rights";
import type { ShareKind } from "../sharing/rights";
import { atVersion } from "./collection-invariants";

/** The table each kind's collections live in. */
const COLLECTIONS: Readonly<Record<ShareKind, string>> = {
  AddressBook: "address_books",
  Calendar: "calendars",
  Mailbox: "mailboxes",
};

/**
 * A Mailbox share's letters (ADR 0057): only `MAILBOX_SHARE_LETTERS`, so never `p` or `a` (D5), and
 * `t` exactly with `e` (`mayRemoveItems` is the pair).
 */
const isMailboxShare = (letters: string): boolean =>
  letters.includes("t") === letters.includes("e") &&
  minus(letters, MAILBOX_SHARE_LETTERS) === "";

// Every share names a live collection of a known kind and never this Account's own Principal; its
// letters are canonical, read the collection and never carry `p`, a Mailbox's as `isMailboxShare`
// says; the caps hold.
const shares = (db: Db): string[] => [
  ...each<{ kind: string; objectId: number; principalId: string }>(
    db,
    `SELECT kind, objectId, principalId FROM object_shares s
     WHERE kind NOT IN ('AddressBook', 'Calendar', 'Mailbox')
        OR (kind = 'AddressBook' AND NOT EXISTS (SELECT 1 FROM address_books b WHERE b.id = s.objectId))
        OR (kind = 'Calendar' AND NOT EXISTS (SELECT 1 FROM calendars c WHERE c.id = s.objectId))
        OR (kind = 'Mailbox' AND NOT EXISTS (SELECT 1 FROM mailboxes m WHERE m.id = s.objectId))`,
    (r) =>
      `sharing: ${r.kind} ${r.objectId} shared with ${r.principalId} is not a live collection`
  ),
  ...each<{ kind: string; objectId: number }>(
    db,
    `SELECT kind, objectId FROM object_shares
     WHERE principalId = (SELECT value FROM meta WHERE key = 'account_id')`,
    (r) => `sharing: ${r.kind} ${r.objectId} is shared with its own owner`
  ),
  ...db
    .exec<{
      kind: ShareKind;
      objectId: number;
      principalId: string;
      rights: string;
    }>("SELECT kind, objectId, principalId, rights FROM object_shares")
    .filter(
      (row) =>
        Object.hasOwn(COLLECTIONS, row.kind) &&
        (!isShareLetters(row.kind, row.rights) ||
          (row.kind === "Mailbox" && !isMailboxShare(row.rights)))
    )
    .map(
      (row) =>
        `sharing: ${row.kind} ${row.objectId} gives ${row.principalId} rights "${row.rights}", not a share's`
    ),
  ...each<{ kind: string; objectId: number; n: number }>(
    db,
    "SELECT kind, objectId, count(*) AS n FROM object_shares GROUP BY kind, objectId HAVING n > ?",
    (r) =>
      `sharing: ${r.kind} ${r.objectId} has ${r.n} sharees, over the limit`,
    MAX_SHAREES_PER_COLLECTION
  ),
  ...each<{ n: number }>(
    db,
    "SELECT count(*) AS n FROM object_shares HAVING n > ?",
    (r) => `sharing: ${r.n} shares, over the limit`,
    MAX_OBJECT_SHARES
  ),
];

// A sharee's own subscription names a book shared with them; a protected Email exists until its
// `until` passes, the store's time being that of its last Change.
const ownRows = (db: Db): string[] => [
  ...each<{ bookId: number; userId: string }>(
    db,
    `SELECT bookId, userId FROM address_book_subscriptions b
     WHERE NOT EXISTS (SELECT 1 FROM object_shares s
       WHERE s.kind = 'AddressBook' AND s.objectId = b.bookId AND s.userId = b.userId)`,
    (r) =>
      `sharing: ${r.userId}'s subscription to book ${r.bookId} has no share behind it`
  ),
  ...each<{ emailId: number }>(
    db,
    `SELECT emailId FROM protected_emails p
     WHERE until > (SELECT coalesce(max(at), 0) FROM changes)
       AND NOT EXISTS (SELECT 1 FROM emails e WHERE e.id = p.emailId)`,
    (r) => `sharing: protected Email ${r.emailId} is gone before its time`
  ),
];

/** One message per violated sharing rule; empty before v27. */
export const sharingInvariants = (db: Db): string[] =>
  atVersion(db, OBJECT_SHARES_SCHEMA_VERSION)
    ? [...shares(db), ...ownRows(db)]
    : [];
