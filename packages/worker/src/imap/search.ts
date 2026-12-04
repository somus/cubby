// IMAP SEARCH's parsed key tree as the store's Mailbox search reads it (ADR 0048). It
// lives here because the worker is the one package that imports both `@cubby/imap` and the
// store. The session resolves message sequence numbers and `$` to UIDs from its MSN map.
import type { Ranges, SearchKey, SequenceSet } from "@cubby/imap";
import { decodeText, headerValue } from "@cubby/mime";
import { parseObjectId } from "@cubby/store";
import type { MailboxSearchKey } from "@cubby/store";

/** The charsets a SEARCH may name; any other is `NO [BADCHARSET]` (RFC 9051 §6.4.4). */
const CHARSETS: ReadonlySet<string> = new Set(["us-ascii", "utf-8"]);

/** Turns a sequence set, as UIDs or as message sequence numbers, into UID ranges. */
export type UidResolver = (set: SequenceSet, uid: boolean) => Ranges;

const ALL: MailboxSearchKey = { keys: [], kind: "and" };
const NONE: MailboxSearchKey = { keys: [], kind: "or" };

const not = (key: MailboxSearchKey): MailboxSearchKey => ({ key, kind: "not" });
const keyword = (name: string): MailboxSearchKey => ({
  keyword: name,
  kind: "keyword",
});

/**
 * A key's store form; `sub` maps its subkeys, `uids` resolves its sets, `accountId` is the selected
 * Mailbox's Account.
 */
type Mapper<K extends SearchKey["kind"]> = (
  key: SearchKey & { kind: K },
  sub: (key: SearchKey) => MailboxSearchKey,
  uids: UidResolver,
  accountId: string
) => MailboxSearchKey;

/** EMAILID's or THREADID's key: the JMAP id the object id names in the Account, if any. */
const objectKey =
  (kind: "emailId" | "threadId", prefix: "Email" | "Thread") =>
  (
    key: { id: string },
    _sub: unknown,
    _uids: unknown,
    accountId: string
  ): MailboxSearchKey => {
    const parsed = parseObjectId(key.id);
    const own = parsed?.kind === prefix && parsed.accountId === accountId;
    return { id: own ? parsed.id : null, kind, objectId: key.id };
  };

const contains =
  (field: "subject" | "from" | "to" | "cc" | "bcc") =>
  (key: { value: string }): MailboxSearchKey => ({
    field,
    kind: "contains",
    value: key.value,
  });

const date =
  (kind: "received" | "sent", op: "before" | "on" | "since") =>
  (key: { date: number }): MailboxSearchKey => ({ day: key.date, kind, op });

/** Each SEARCH key's store form. */
const MAPPERS: { [K in SearchKey["kind"]]: Mapper<K> } = {
  ALL: () => ALL,
  AND: (key, sub) => ({ keys: key.keys.map(sub), kind: "and" }),
  ANSWERED: () => keyword("$answered"),
  BCC: contains("bcc"),
  BEFORE: date("received", "before"),
  BODY: (key) => ({ kind: "body", value: key.value }),
  CC: contains("cc"),
  DELETED: () => ({ kind: "deleted" }),
  DRAFT: () => keyword("$draft"),
  EMAILID: objectKey("emailId", "Email"),
  FLAGGED: () => keyword("$flagged"),
  FROM: contains("from"),
  HEADER: (key) => ({ kind: "header", name: key.field, value: key.value }),
  KEYWORD: (key) => keyword(key.keyword),
  LARGER: (key) => ({ kind: "larger", size: key.size }),
  MODSEQ: (key) => ({ kind: "modseq", modseq: key.modseq }),
  // \Recent is never set, so NEW (RECENT UNSEEN) and RECENT match nothing, and OLD everything.
  NEW: () => NONE,
  NOT: (key, sub) => not(sub(key.key)),
  OLD: () => ALL,
  ON: date("received", "on"),
  OR: (key, sub) => ({ keys: [sub(key.left), sub(key.right)], kind: "or" }),
  RECENT: () => NONE,
  SEEN: () => keyword("$seen"),
  SENTBEFORE: date("sent", "before"),
  SENTON: date("sent", "on"),
  SENTSINCE: date("sent", "since"),
  SEQUENCE: (key, _sub, uids) => ({
    kind: "uid",
    ranges: uids(key.set, false),
  }),
  SINCE: date("received", "since"),
  SMALLER: (key) => ({ kind: "smaller", size: key.size }),
  SUBJECT: contains("subject"),
  TEXT: (key) => ({ kind: "text", value: key.value }),
  THREADID: objectKey("threadId", "Thread"),
  TO: contains("to"),
  UID: (key, _sub, uids) => ({ kind: "uid", ranges: uids(key.set, true) }),
  UNANSWERED: () => not(keyword("$answered")),
  UNDELETED: () => not({ kind: "deleted" }),
  UNDRAFT: () => not(keyword("$draft")),
  UNFLAGGED: () => not(keyword("$flagged")),
  UNKEYWORD: (key) => not(keyword(key.keyword)),
  UNSEEN: () => not(keyword("$seen")),
};

const toStore = (
  key: SearchKey,
  uids: UidResolver,
  accountId: string
): MailboxSearchKey =>
  (MAPPERS[key.kind] as Mapper<SearchKey["kind"]>)(
    key,
    (k) => toStore(k, uids, accountId),
    uids,
    accountId
  );

/**
 * A SEARCH's key tree as the store's, or null when its charset is neither US-ASCII nor UTF-8: the
 * session answers that `NO [BADCHARSET (US-ASCII UTF-8)]`. The parser already decoded the strings,
 * and US-ASCII is a subset of UTF-8, so both search alike.
 */
export const mailboxSearchKey = (
  search: { charset: string | null; key: SearchKey },
  uids: UidResolver,
  accountId: string
): MailboxSearchKey | null =>
  search.charset === null || CHARSETS.has(search.charset)
    ? toStore(search.key, uids, accountId)
    : null;

/**
 * HEADER's haystacks: every value of the field in the header block, folded lines joined and
 * RFC 2047 words decoded.
 */
export const searchHeaderValues = (
  headerBlock: string,
  name: string
): string[] => headerValue(headerBlock, name, { all: true }).map(decodeText);
