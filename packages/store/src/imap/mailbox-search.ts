// IMAP SEARCH over one Mailbox as one viewer has it (docs/imap-conformance.md S1 to S6): a key tree compiled to
// SQL over the Mailbox's Memberships, but for the substring keys RFC 9051 §6.4.4 requires (SUBJECT,
// FROM, TO, CC, BCC, HEADER), which SQLite cannot match by i;unicode-casemap: those are matched in
// JS over each candidate row, and a search reading more candidates than its cap is refused.
// BODY and TEXT search the full-text index by token prefix, the "flexible matching" §6.4.4 allows.
import type { MailAddress } from "@cubby/model";
import { Limit, Result } from "@cubby/result";
import type { Db, SqlValue } from "@cubby/sql";

import { parseId } from "../core/object-ids";
import { isAscii, unicodeCasemap } from "../core/subject";
import {
  asciiLower,
  FALSE,
  join,
  prefixable,
  prefixGuard,
  scanPages,
  SEARCH_KEYS,
  SEARCH_NAME_CHARS,
  SEARCH_PAGES,
  SEARCH_TEXT_TOKENS,
  SEARCH_VALUE_CHARS,
  searchBudget,
  searchTokens,
  spendSearch,
  TEST_ROWS_PER_PAGE,
  TRUE,
  wholeMessageId,
} from "../mail/email-query";
import type { PrefixGuard, SearchBudget, Sql } from "../mail/email-query";
import { SEEN } from "../mail/seen";
import { publicState, stateOf } from "./mailbox-imap";
import type { ImapViewer, MailboxImapState, StateRow } from "./mailbox-imap";

/**
 * The most substring and HEADER keys one search may hold; more is refused with `Limit` before any row
 * is read. Each key is charged its rows and bytes (`scanPages`), so the budget, not this, bounds the
 * scan's CPU (ADR 0048).
 */
export const SEARCH_SCAN_KEYS = 32;

/**
 * The most characters of SORT's or THREAD's fields one command keeps of its matches: past it, it is
 * refused with `Limit`. The fields are held in the Account object, sent to the session and held
 * there again, so this bounds what one command costs in each isolate's 128 MB: some 200k matches
 * for SORT (SUBJECT) and 40k for THREAD=REFERENCES with real Message-IDs and four references each.
 */
export const SORT_FIELD_CHARS = 16 * 1024 * 1024;

/** Sorted, disjoint inclusive UID ranges. */
export type UidRanges = readonly (readonly [number, number])[];

/**
 * A SEARCH key as the store reads it. `and` of no keys matches every message and `or` of none no
 * message, so ALL is `and []` and RECENT `or []`. Message sequence numbers and `$` reach the store
 * resolved to UID ranges. Dates are UTC midnight in ms: `received` tests INTERNALDATE, `sent` the
 * Date header's UTC date (a message without one matches no `sent` key). Keywords are matched
 * lowercased, `$seen` as the viewer has it (ADR 0024); `deleted` is the Membership's `\Deleted`.
 */
export type MailboxSearchKey =
  | { kind: "and" | "or"; keys: readonly MailboxSearchKey[] }
  | { kind: "not"; key: MailboxSearchKey }
  | { kind: "uid"; ranges: UidRanges }
  | { kind: "keyword"; keyword: string }
  | { kind: "deleted" }
  | { kind: "received" | "sent"; op: "before" | "on" | "since"; day: number }
  | { kind: "larger" | "smaller"; size: number }
  | {
      kind: "contains";
      field: "subject" | "from" | "to" | "cc" | "bcc";
      value: string;
    }
  | { kind: "header"; name: string; value: string }
  | { kind: "body" | "text"; value: string }
  | { kind: "modseq"; modseq: number }
  /**
   * EMAILID and THREADID (RFC 8474 §6): `objectId` as the client sent it, and `id` the JMAP id it
   * names in this Account, null when it names none. A cross-Account copy matches only its source's
   * id (ADR 0040).
   */
  | { kind: "emailId" | "threadId"; id: string | null; objectId: string };

/** What SORT and THREAD read of each match (RFC 5256): the Email's columns, JSON parsed. */
interface MessageFieldTypes {
  /** INTERNALDATE, ms since the epoch. */
  receivedAt: number;
  /** The Date header as an ISO 8601 UTC string; null without a Date header that parsed. */
  sentAt: string | null;
  size: number;
  /** Decoded; null without a Subject header. */
  subject: string | null;
  from: MailAddress[];
  to: MailAddress[];
  cc: MailAddress[];
  /** The first id of the Message-ID header, without its angle brackets. */
  messageId: string | null;
  inReplyTo: string[];
  /** The last 50 ids of the References header (`MAX_REFERENCES`). */
  references: string[];
}

export type MessageField = keyof MessageFieldTypes;
export type MessageFields = Partial<MessageFieldTypes>;

/** Each field's column; the JSON ones are parsed. */
const MESSAGE_COLUMNS: Readonly<
  Record<MessageField, { sql: string; json: boolean }>
> = {
  cc: { json: true, sql: "e.ccJson" },
  from: { json: true, sql: "e.fromJson" },
  inReplyTo: { json: true, sql: "e.inReplyToJson" },
  messageId: { json: false, sql: "e.messageId" },
  receivedAt: { json: false, sql: "e.receivedAt" },
  references: { json: true, sql: "e.referencesJson" },
  sentAt: { json: false, sql: "e.sentAt" },
  size: { json: false, sql: "e.size" },
  subject: { json: false, sql: "e.subject" },
  to: { json: true, sql: "e.toJson" },
};

export interface MailboxSearchOptions {
  /** The decoded values of field `name` in a header block, for HEADER: the store parses no MIME. */
  headerValues: (headerBlock: string, name: string) => string[];
  /** The fields SORT or THREAD reads of each match, selected by the same statement. */
  fields?: readonly MessageField[];
  /**
   * What the search's full-text lists and its scan spend (ADR 0043, ADR 0048); its own by default.
   */
  budget?: SearchBudget;
}

export interface MailboxSearchResult extends MailboxImapState {
  /** The matching UIDs, ascending. */
  uids: number[];
  /**
   * With a MODSEQ key anywhere in the tree, each match's MODSEQ in the order of `uids`, from which
   * the caller answers `(MODSEQ n)` (RFC 7162 §3.1.5, RFC 4731 §3.2); else null.
   */
  modseqs: number[] | null;
  /** With `fields` asked, each match's in the order of `uids`; else null. */
  fields: MessageFields[] | null;
}

const DAY = 86_400_000;

/** The columns a substring key reads, by field. */
const FIELD_COLUMNS = {
  bcc: "e.bccJson",
  cc: "e.ccJson",
  from: "e.fromJson",
  subject: "e.subject",
  to: "e.toJson",
} as const;

type Field = keyof typeof FIELD_COLUMNS | "headerBlock";

interface Row {
  uid: number;
  modseq?: number;
  [column: string]: SqlValue | undefined;
}

/** A compiled key: SQL over `m`, `e` and `s`, or a test of a scanned row. */
type Compiled = { sql: Sql } | { test: (row: Row) => boolean };

/** What the statement must read beyond the UID for the compiled keys. */
interface Needs {
  /**
   * The Email row `e`: a search of Keywords, `\Deleted`, UIDs and text reads the Memberships
   * alone, half the rows of one joined to emails.
   */
  emails: boolean;
  /** The viewer's `user_seen s` row, for their `$seen` or MODSEQ. */
  seen: boolean;
  fields: Set<Field>;
  /** SQL parts of mixed subtrees, selected as c0, c1, ... */
  columns: Sql[];
}

/** A viewer's MODSEQ of the row's Email: `max(updatedChange, their own change, their floor)`. */
const MODSEQ = "max(e.updatedChange, coalesce(s.changeId, 0), ?)";

/** The keys that read the Email row. */
const EMAIL_KEYS: ReadonlySet<MailboxSearchKey["kind"]> = new Set([
  "received",
  "sent",
  "larger",
  "smaller",
  "modseq",
  "emailId",
  "threadId",
  "contains",
  "header",
]);

const SHARED_SEEN = `EXISTS (SELECT 1 FROM keywords k WHERE k.emailId = m.emailId AND k.keyword = '${SEEN}')`;

/** An address list as one string to search: `name <email>` or the address, comma-separated. */
const addressText = (json: string): string =>
  (JSON.parse(json) as MailAddress[])
    .map((a) => (a.name ? `${a.name} <${a.email}>` : a.email))
    .join(", ");

const dateSql = (
  column: string,
  op: "before" | "on" | "since",
  from: SqlValue,
  to: SqlValue
): Sql => {
  if (op === "before") {
    return { params: [from], sql: `${column} < ?` };
  }
  return op === "since"
    ? { params: [from], sql: `${column} >= ?` }
    : { params: [from, to], sql: `${column} >= ? AND ${column} < ?` };
};

/** An object id key: the copy's kept source id where it has one, else its own JMAP id. */
const idSql = (
  column: string,
  override: string,
  key: { id: string | null; objectId: string }
): Sql => ({
  params: [parseId(key.id ?? "") ?? 0, key.objectId],
  sql: `CASE WHEN ${override} IS NULL THEN ${column} = ? ELSE ${override} = ? END`,
});

/**
 * A letter, mark or digit run: a word of BODY and TEXT's phrase. The index may split one into
 * several tokens (at a mark it does not fold, `searchTokens`), which the phrase then matches as
 * adjacent tokens.
 */
const WORDS = /[\p{L}\p{M}\p{N}]+/gu;

/**
 * BODY and TEXT's full-text expression: the value's words as one phrase, the last a prefix, so
 * "hello wor" finds "hello world" and never "world says hello"; null without a word. A last word
 * too short to search as a prefix (`prefixable`) is a whole word. The value is the client's
 * string, not JMAP's text syntax: quotes and operators in it are only separators.
 */
const textMatch = (
  value: string,
  column: string | null,
  guard: PrefixGuard
): string | null => {
  const words = value.match(WORDS);
  if (words === null) {
    return null;
  }
  const text = words.join(" ");
  const phrase = `"${text}"${prefixable(text, guard) ? " *" : ""}`;
  return column === null ? phrase : `{${column}} : ${phrase}`;
};

/** The index tokens (`searchTokens`) of every BODY and TEXT value in the tree, together. */
const textTokens = (key: MailboxSearchKey): number => {
  if (key.kind === "body" || key.kind === "text") {
    return searchTokens(key.value);
  }
  if (key.kind === "not") {
    return textTokens(key.key);
  }
  let tokens = 0;
  if (key.kind === "and" || key.kind === "or") {
    for (const k of key.keys) {
      tokens += textTokens(k);
    }
  }
  return tokens;
};

/** Whether a substring or HEADER key's string, or HEADER's field name, is past its length. */
const tooLong = (key: MailboxSearchKey): boolean => {
  if (key.kind !== "header" && key.kind !== "contains") {
    return false;
  }
  return (
    key.value.length > SEARCH_VALUE_CHARS ||
    (key.kind === "header" && key.name.length > SEARCH_NAME_CHARS)
  );
};

/** Why a key tree is past the limits a search is refused at before any row is read; else null. */
const pastLimits = (key: MailboxSearchKey): string | null => {
  let keys = 0;
  let long = false;
  const walk = (k: MailboxSearchKey): void => {
    keys += 1;
    long ||= tooLong(k);
    if (k.kind === "and" || k.kind === "or") {
      for (const sub of k.keys) {
        walk(sub);
      }
    } else if (k.kind === "not") {
      walk(k.key);
    }
  };
  walk(key);
  if (keys > SEARCH_KEYS) {
    return `the search holds more than ${SEARCH_KEYS} keys`;
  }
  if (long) {
    return `a HEADER field name is longer than ${SEARCH_NAME_CHARS} characters, or a searched string than ${SEARCH_VALUE_CHARS}`;
  }
  return textTokens(key) > SEARCH_TEXT_TOKENS
    ? `the BODY and TEXT strings hold more than ${SEARCH_TEXT_TOKENS} words in all`
    : null;
};

/** The test that a message is among a full-text expression's matches: an IN list. */
const ftsIn = (match: string): Sql => ({
  params: [match],
  sql: "m.emailId IN (SELECT rowid FROM fts WHERE fts MATCH ?)",
});

/**
 * The one full-text expression of a key that only searches the index: a BODY or TEXT key with a
 * word, or an OR of such keys, which FTS5 searches in one MATCH rather than an IN list for each.
 * Undefined for any other key.
 */
const textOf = (
  key: MailboxSearchKey,
  guard: PrefixGuard
): string | undefined => {
  if (key.kind === "body" || key.kind === "text") {
    return (
      textMatch(key.value, key.kind === "body" ? "body" : null, guard) ??
      undefined
    );
  }
  if (key.kind !== "or" || key.keys.length === 0) {
    return undefined;
  }
  const parts = key.keys.map((k) => textOf(k, guard));
  return parts.includes(undefined)
    ? undefined
    : [...new Set(parts)].map((p) => `(${p})`).join(" OR ");
};

/** The operators and the keys that read the viewer or the scan's row. */
type OtherKind =
  | "and"
  | "or"
  | "not"
  | "keyword"
  | "modseq"
  | "contains"
  | "header"
  | "uid";
/** BODY and TEXT, which ask the index how broad a prefix is (`prefixGuard`). */
type TextKind = "body" | "text";
type LeafKind = Exclude<MailboxSearchKey["kind"], OtherKind | TextKind>;
type LeafKey<K extends LeafKind> = MailboxSearchKey & { kind: K };
type Leaf<K extends LeafKind> = (key: LeafKey<K>) => Sql;

const sizeSql =
  (op: ">" | "<") =>
  (key: { size: number }): Sql => ({
    params: [key.size],
    sql: `e.size ${op} ?`,
  });

/** The SQL of each key that depends on neither the viewer nor the scan. */
const LEAVES: { [K in LeafKind]: Leaf<K> } = {
  deleted: () => ({ params: [], sql: "m.deleted = 1" }),
  emailId: (key) => idSql("m.emailId", "e.objectEmailId", key),
  larger: sizeSql(">"),
  received: (key) => dateSql("e.receivedAt", key.op, key.day, key.day + DAY),
  sent: (key) => {
    // sentAt is an ISO 8601 UTC string, ordered as text; NULL (no Date header) matches no key.
    const { params, sql } = dateSql(
      "e.sentAt",
      key.op,
      new Date(key.day).toISOString(),
      new Date(key.day + DAY).toISOString()
    );
    return { params, sql: `coalesce(${sql}, 0)` };
  },
  smaller: sizeSql("<"),
  threadId: (key) =>
    idSql("coalesce(e.firstThreadId, e.threadId)", "e.objectThreadId", key),
};

/** Whether a UID is in sorted, disjoint ranges: a binary search. */
const inUids = (ranges: UidRanges, uid: number): boolean => {
  let lo = 0;
  let hi = ranges.length - 1;
  while (lo <= hi) {
    const mid = Math.floor((lo + hi) / 2);
    const [first, last] = ranges[mid] ?? [0, -1];
    if (uid < first) {
      hi = mid - 1;
    } else if (uid > last) {
      lo = mid + 1;
    } else {
      return true;
    }
  }
  return false;
};

/** A substring key's test, `needle` already case-mapped. */
const containsTest =
  (field: keyof typeof FIELD_COLUMNS, needle: string) =>
  (row: Row): boolean => {
    const value = row[`f_${field}`];
    if (typeof value !== "string") {
      return needle === "";
    }
    const text = field === "subject" ? value : addressText(value);
    return unicodeCasemap(text).includes(needle);
  };

class Compiler {
  readonly needs: Needs = {
    columns: [],
    emails: false,
    fields: new Set(),
    seen: false,
  };

  /** The full-text expression of each BODY and TEXT key compiled, each its own list. */
  readonly matches: string[] = [];

  /** The scanned column each substring and HEADER key reads, once per key. */
  readonly scans: string[] = [];

  /** The KEYWORD and flag keys compiled, each a subquery SQLite runs for every row it tests. */
  subqueries = 0;

  private readonly state: StateRow;
  private readonly owner: boolean;
  private readonly options: MailboxSearchOptions;
  private readonly guard: PrefixGuard;

  constructor(
    state: StateRow,
    owner: boolean,
    options: MailboxSearchOptions,
    guard: PrefixGuard
  ) {
    this.state = state;
    this.owner = owner;
    this.options = options;
    this.guard = guard;
  }

  /** A compiled key as a row test, its SQL selected as a column. */
  private test(compiled: Compiled): (row: Row) => boolean {
    if ("test" in compiled) {
      return compiled.test;
    }
    const column = `c${this.needs.columns.push(compiled.sql) - 1}`;
    return (row) => row[column] === 1;
  }

  private combine(key: {
    kind: "and" | "or";
    keys: readonly MailboxSearchKey[];
  }): Compiled {
    const parts = key.keys.map((k) => this.compile(k));
    if (parts.every((p) => "sql" in p)) {
      return {
        sql: join(
          parts.map((p) => ("sql" in p ? p.sql : TRUE)),
          key.kind === "and" ? "AND" : "OR"
        ),
      };
    }
    const tests = parts.map((p) => this.test(p));
    return key.kind === "and"
      ? { test: (row) => tests.every((t) => t(row)) }
      : { test: (row) => tests.some((t) => t(row)) };
  }

  private keyword(value: string): Sql {
    this.subqueries += 1;
    const keyword = value.toLowerCase();
    if (keyword !== SEEN) {
      return {
        params: [keyword],
        sql: "EXISTS (SELECT 1 FROM keywords k WHERE k.emailId = m.emailId AND k.keyword = ?)",
      };
    }
    // The owner's `$seen` is the shared Keyword; a User's, their own row, else the shared one.
    if (this.owner) {
      return { params: [], sql: SHARED_SEEN };
    }
    this.needs.seen = true;
    return { params: [], sql: `coalesce(s.seen, ${SHARED_SEEN})` };
  }

  private header(name: string, value: string): Compiled {
    this.needs.fields.add("headerBlock");
    this.scans.push("f_headerBlock");
    const { headerValues } = this.options;
    const needle = unicodeCasemap(value);
    return {
      test: (row) => {
        const values = headerValues(String(row.f_headerBlock ?? ""), name);
        // An empty string matches every message with the field (RFC 9051 §6.4.4).
        return needle === ""
          ? values.length > 0
          : values.some((v) => unicodeCasemap(v).includes(needle));
      },
    };
  }

  private not(key: MailboxSearchKey): Compiled {
    const inner = this.compile(key);
    if ("sql" in inner) {
      return {
        sql: { params: inner.sql.params, sql: `NOT (${inner.sql.sql})` },
      };
    }
    return { test: (row) => !inner.test(row) };
  }

  compile(key: MailboxSearchKey): Compiled {
    if (EMAIL_KEYS.has(key.kind)) {
      this.needs.emails = true;
    }
    const match = textOf(key, this.guard);
    if (match !== undefined) {
      this.matches.push(match);
      return { sql: ftsIn(match) };
    }
    if (key.kind === "body" || key.kind === "text") {
      // No searchable token: an empty string is in every message, other punctuation in none found.
      return { sql: key.value === "" ? TRUE : FALSE };
    }
    if (key.kind in LEAVES) {
      return {
        sql: (LEAVES[key.kind as LeafKind] as Leaf<LeafKind>)(
          key as LeafKey<LeafKind>
        ),
      };
    }
    return this.operatorOrScan(key as MailboxSearchKey & { kind: OtherKind });
  }

  private operatorOrScan(
    key: MailboxSearchKey & { kind: OtherKind }
  ): Compiled {
    switch (key.kind) {
      case "and":
      case "or": {
        return this.combine(key);
      }
      case "not": {
        return this.not(key.key);
      }
      case "keyword": {
        return { sql: this.keyword(key.keyword) };
      }
      case "modseq": {
        this.needs.seen = true;
        return {
          sql: {
            params: [this.state.floor, key.modseq],
            sql: `${MODSEQ} >= ?`,
          },
        };
      }
      case "contains": {
        this.needs.fields.add(key.field);
        this.scans.push(`f_${key.field}`);
        return { test: containsTest(key.field, unicodeCasemap(key.value)) };
      }
      case "uid": {
        // Under NOT or OR, or beside a UID set that drives the statement: tested per row.
        const { ranges } = key;
        return { test: (row) => inUids(ranges, row.uid) };
      }
      default: {
        return this.header(key.name, key.value);
      }
    }
  }
}

/**
 * The conjuncts without a BODY or TEXT key repeated, ASCII case aside (`asciiLower`): each would search the index
 * again for the same messages.
 */
const distinctText = (parts: MailboxSearchKey[]): MailboxSearchKey[] => {
  const seen = new Set<string>();
  return parts.filter((part) => {
    if (part.kind !== "body" && part.kind !== "text") {
      return true;
    }
    const at = `${part.kind}:${asciiLower(part.value)}`;
    if (seen.has(at)) {
      return false;
    }
    seen.add(at);
    return true;
  });
};

/** The conjuncts of the tree's top level, nested ANDs flattened. */
const conjuncts = (key: MailboxSearchKey): MailboxSearchKey[] =>
  key.kind === "and" ? key.keys.flatMap(conjuncts) : [key];

const hasModseq = (key: MailboxSearchKey): boolean => {
  if (key.kind === "modseq") {
    return true;
  }
  if (key.kind === "not") {
    return hasModseq(key.key);
  }
  return (key.kind === "and" || key.kind === "or") && key.keys.some(hasModseq);
};

/**
 * The statement and its parameters: the Mailbox's Memberships where `where` holds, in UID order,
 * with what the scan's tests and the MODSEQ answer read.
 */
const statement = (
  driver: Sql,
  state: StateRow,
  needs: Needs,
  where: readonly Sql[],
  withModseq: boolean,
  fields: readonly MessageField[]
): [string, ...SqlValue[]] => {
  const selected: Sql[] = [
    ...fields.map((field) => ({
      params: [],
      sql: `${MESSAGE_COLUMNS[field].sql} AS v_${field}`,
    })),
    ...(withModseq
      ? [{ params: [state.floor], sql: `${MODSEQ} AS modseq` }]
      : []),
    ...[...needs.fields].map((field) => ({
      params: [],
      sql: `${field === "headerBlock" ? "e.headerBlock" : FIELD_COLUMNS[field]} AS f_${field}`,
    })),
    ...needs.columns.map((c, i) => ({
      params: c.params,
      sql: `(${c.sql}) AS c${i}`,
    })),
  ];
  const seenJoin = needs.seen || withModseq;
  const condition = join(where, "AND");
  return [
    `SELECT m.uid AS uid${selected.map((c) => `, ${c.sql}`).join("")}
     FROM ${driver.sql}
       ${needs.emails || withModseq || fields.length > 0 ? "JOIN emails e ON e.id = m.emailId" : ""}
       ${seenJoin ? "LEFT JOIN user_seen s ON s.emailId = m.emailId AND s.viewerId = ?" : ""}
     WHERE ${condition.sql} ORDER BY m.uid`,
    ...selected.flatMap((c) => c.params),
    ...driver.params,
    ...(seenJoin ? [state.viewerId] : []),
    ...condition.params,
  ];
};

/**
 * The top-level conjuncts' full-text searches as one MATCH, which drives the statement when no UID
 * set or EMAILID does, else is one list, and the other conjuncts.
 */
const topText = (
  parts: readonly MailboxSearchKey[],
  guard: PrefixGuard
): { match: string | null; rest: MailboxSearchKey[] } => {
  const texts = [
    ...new Set(parts.flatMap((part) => textOf(part, guard) ?? [])),
  ];
  return {
    match:
      texts.length < 2
        ? (texts[0] ?? null)
        : texts.map((t) => `(${t})`).join(" AND "),
    rest: parts.filter((part) => textOf(part, guard) === undefined),
  };
};

/** The id a HEADER Message-ID key searches for, when its value is one whole msg-id. */
const messageIdOf = (key: MailboxSearchKey): string | null =>
  key.kind === "header" && key.name.toLowerCase() === "message-id"
    ? wholeMessageId(key.value)
    : null;

/** The top-level conjunct the statement drives from, a UID set or an EMAILID; -1 for none. */
const leadOf = (parts: readonly MailboxSearchKey[]): number => {
  for (const kind of ["uid", "emailId"] as const) {
    const at = parts.findIndex((part) => part.kind === kind);
    if (at !== -1) {
      return at;
    }
  }
  return -1;
};

/**
 * Where the statement's Memberships come from: the Mailbox's every one; those a top-level UID set
 * names, read range by range on the `(mailboxId, uid)` index; those of a top-level EMAILID's
 * Emails, a copy's by the `emails_object_email` index and the Account's own by key (ADR 0040); those
 * of the Emails whose stored id is a top-level HEADER Message-ID key's (`messageId`, ADR 0048); or
 * those of the top-level full-text search's hits (`match`), each probed by key. Tested per Membership instead, 5,000 single-UID ranges over
 * 20k Memberships took 53.5 s; driven by the ranges, 5 ms.
 */
const driverOf = (
  lead: MailboxSearchKey | undefined,
  messageId: string | null,
  match: string | null,
  mailboxId: number
): { from: Sql; where: Sql[] } => {
  if (lead?.kind === "uid") {
    return {
      from: {
        params: [JSON.stringify(lead.ranges), mailboxId],
        sql: "json_each(?) r CROSS JOIN memberships m ON m.mailboxId = ? AND m.uid BETWEEN r.value ->> 0 AND r.value ->> 1",
      },
      where: [],
    };
  }
  if (lead?.kind === "emailId") {
    return {
      from: {
        params: [lead.objectId, parseId(lead.id ?? "") ?? 0, mailboxId],
        sql: `(SELECT id FROM emails WHERE objectEmailId = ?
           UNION SELECT id FROM emails WHERE id = ? AND objectEmailId IS NULL) d
         CROSS JOIN memberships m ON m.emailId = d.id AND m.mailboxId = ?`,
      },
      where: [],
    };
  }
  if (messageId !== null) {
    return {
      from: {
        params: [messageId, mailboxId],
        sql: "(SELECT id FROM emails WHERE messageId = ?) d CROSS JOIN memberships m ON m.emailId = d.id AND m.mailboxId = ?",
      },
      where: [],
    };
  }
  if (match !== null) {
    return {
      from: {
        params: [match, mailboxId],
        sql: "(SELECT rowid FROM fts WHERE fts MATCH ?) f CROSS JOIN memberships m ON m.emailId = f.rowid AND m.mailboxId = ?",
      },
      where: [],
    };
  }
  return {
    from: { params: [], sql: "memberships m" },
    where: [{ params: [mailboxId], sql: "m.mailboxId = ?" }],
  };
};

/**
 * The statement's driver (`driverOf`) and the MATCH it steps through, if one drives it: a top-level
 * UID set or EMAILID, else a HEADER Message-ID key of one whole id, which narrows by the stored id
 * and is still tested, else the top-level full-text search.
 */
const driveFrom = (
  lead: MailboxSearchKey | undefined,
  rest: readonly MailboxSearchKey[],
  match: string | null,
  mailboxId: number
): { driver: { from: Sql; where: Sql[] }; driving: string | null } => {
  const byId =
    lead === undefined
      ? (rest.map(messageIdOf).find((id) => id !== null) ?? null)
      : null;
  const driving = lead === undefined && byId === null ? match : null;
  return { driver: driverOf(lead, byId, driving, mailboxId), driving };
};

/**
 * The most Memberships a statement no full-text search drives steps (`driverOf`): those of a
 * top-level UID set; those of an EMAILID's or a Message-ID's Emails, counted; else the Mailbox's
 * every one.
 */
const stepped = (
  db: Db,
  driver: { from: Sql; where: Sql[] },
  lead: MailboxSearchKey | undefined,
  messages: number
): number => {
  if (lead?.kind === "uid") {
    return Math.min(
      messages,
      lead.ranges.reduce((n, [first, last]) => n + last - first + 1, 0)
    );
  }
  if (driver.where.length > 0) {
    return messages;
  }
  const { params, sql } = driver.from;
  return (
    db.exec<{ n: number }>(`SELECT count(*) AS n FROM ${sql}`, ...params)[0]
      ?.n ?? 0
  );
};

/**
 * What testing the row costs: each key in `scans` and the length of the column it reads, a header
 * block or a column that is not ASCII at the dearer rate (`scanPages`).
 */
const rowPages = (row: Row, scans: readonly string[]): number => {
  let bytes = 0;
  let dearBytes = 0;
  for (const column of scans) {
    const value = row[column];
    if (typeof value !== "string") {
      continue;
    }
    if (column !== "f_headerBlock" && isAscii(value)) {
      bytes += value.length;
    } else {
      dearBytes += value.length;
    }
  }
  return scanPages(scans.length, bytes, dearBytes);
};

/**
 * SORT's and THREAD's fields of the matches, from the rows' `v_` columns: `keep` adds a match's
 * and is false once they pass SORT_FIELD_CHARS. `values` is null when no field is asked.
 */
const fieldKeeper = (
  fields: readonly MessageField[]
): { values: MessageFields[] | null; keep: (row: Row) => boolean } => {
  if (fields.length === 0) {
    return { keep: () => true, values: null };
  }
  const values: MessageFields[] = [];
  let chars = 0;
  const keep = (row: Row): boolean => {
    const out: Record<string, unknown> = {};
    for (const field of fields) {
      const value = row[`v_${field}`];
      const text = typeof value === "string" ? value : null;
      chars += text?.length ?? 0;
      out[field] =
        MESSAGE_COLUMNS[field].json && text !== null ? JSON.parse(text) : value;
    }
    values.push(out as MessageFields);
    return chars <= SORT_FIELD_CHARS;
  };
  return { keep, values };
};

/**
 * The UIDs of the rows every test passes, their MODSEQs and the `fields` asked of each (null when
 * none is). Each row is charged to `budget` before it is tested, once for each key in `scans` with
 * the bytes of the column it reads (`scanPages`), and the search is refused with Limit once the
 * budget is spent, or once the fields kept pass SORT_FIELD_CHARS. Only a match's UID, MODSEQ and
 * fields are kept: a row's header block and address lists are dropped as the scan moves on, so
 * beyond SORT's or THREAD's fields memory stays one row whatever the number of matches.
 */
export const matches = (
  rows: Iterable<Row>,
  tests: readonly ((row: Row) => boolean)[],
  scans: readonly string[],
  budget: SearchBudget,
  fields: readonly MessageField[] = []
): Result<
  { uids: number[]; modseqs: number[]; fields: MessageFields[] | null },
  Limit
> => {
  const uids: number[] = [];
  const modseqs: number[] = [];
  const kept = fieldKeeper(fields);
  for (const row of rows) {
    budget.pages -= scans.length > 0 ? rowPages(row, scans) : 0;
    if (budget.pages < 0) {
      return Result.err(
        new Limit({
          description: `the search would scan more messages than the ${SEARCH_PAGES} pages one search may stand for`,
        })
      );
    }
    if (!tests.every((t) => t(row))) {
      continue;
    }
    uids.push(row.uid);
    modseqs.push(row.modseq ?? 0);
    if (!kept.keep(row)) {
      return Result.err(
        new Limit({
          description: `the matches' SORT or THREAD fields hold more than ${SORT_FIELD_CHARS} characters`,
        })
      );
    }
  }
  return Result.ok({ fields: kept.values, modseqs, uids });
};

/**
 * Charges the search's full-text lists to `budget` (ADR 0043): every list is built into an index of
 * its matches and probed for each Membership; the driving MATCH's hits are each stepped through,
 * tested `hitTests` times and answered, so they are charged a list's rows for each: a word in every
 * message took about 200 ms over 225k Memberships (workerd, 2026-10-28). False when they would
 * spend more than is left.
 */
const spendLists = (
  db: Db,
  budget: SearchBudget,
  lists: readonly string[],
  driving: string | null,
  hitTests: number
): boolean =>
  spendSearch(db, budget, {
    lists,
    matches: [...(driving === null ? [] : [driving]), ...lists],
    own:
      driving === null
        ? null
        : {
            match: driving,
            passes: 1,
            probed: false,
            staleProbe: false,
            tests: hitTests,
          },
    reads: 1,
    tested: 0,
  });

/**
 * SEARCH: the UIDs of the Mailbox's messages matching `key` as `viewer` has them, ascending; null
 * when the viewer does not read the Mailbox or it does not exist. One statement over the
 * Mailbox's Memberships beside the state's: a top-level UID set drives it and the other top-level
 * conjuncts SQL decides narrow it, and the substring keys are matched over the rows left, refused
 * with Limit past SEARCH_SCAN_KEYS of them or once their rows spend what the full-text lists left
 * of the budget (ADR 0048).
 */
export const mailboxSearchIn = (
  db: Db,
  mailboxId: number,
  viewer: ImapViewer,
  key: MailboxSearchKey,
  options: MailboxSearchOptions
): Result<MailboxSearchResult | null, Limit> => {
  const state = stateOf(db, mailboxId, viewer);
  if (!state) {
    return Result.ok(null);
  }
  const past = pastLimits(key);
  if (past !== null) {
    return Result.err(new Limit({ description: past }));
  }
  const guard = prefixGuard(db);
  const budget = options.budget ?? searchBudget();
  const compiler = new Compiler(state, viewer.kind === "owner", options, guard);
  const { match, rest } = topText(distinctText(conjuncts(key)), guard);
  const at = leadOf(rest);
  const lead = at === -1 ? undefined : rest.splice(at, 1)[0];
  const { driver, driving } = driveFrom(lead, rest, match, mailboxId);
  if (driving === null && match !== null) {
    compiler.matches.push(match);
    driver.where.push(ftsIn(match));
  }
  // The driving MATCH's hits are tested once for each conjunct, and again for each subquery in it
  // past its first.
  let hitTests = 0;
  const compiled = rest.map((part) => {
    const before = compiler.subqueries;
    const done = compiler.compile(part);
    hitTests += Math.max(1, compiler.subqueries - before);
    return done;
  });
  if (!spendLists(db, budget, compiler.matches, driving, hitTests)) {
    return Result.err(
      new Limit({
        description: `the BODY and TEXT strings would read more than the ${SEARCH_PAGES} pages of the full-text index one search may`,
      })
    );
  }
  if (compiler.scans.length > SEARCH_SCAN_KEYS) {
    return Result.err(
      new Limit({
        description: `the search holds more than ${SEARCH_SCAN_KEYS} substring and HEADER keys`,
      })
    );
  }
  // Without a full-text driver, each KEYWORD and flag key is a subquery for every Membership the
  // statement steps, charged at the rate of a list's tests (`TEST_ROWS_PER_PAGE`).
  const tested =
    driving === null && compiler.subqueries > 0
      ? (stepped(db, driver, lead, state.messages) * compiler.subqueries) /
        TEST_ROWS_PER_PAGE
      : 0;
  if (tested > budget.pages) {
    return Result.err(
      new Limit({
        description: `the search's flag and KEYWORD keys would test more messages than the ${Math.floor(budget.pages)} pages left of the ${SEARCH_PAGES} one search may stand for`,
      })
    );
  }
  budget.pages -= tested;
  const where = [
    ...driver.where,
    ...compiled.flatMap((c) => ("sql" in c ? [c.sql] : [])),
  ];
  const tests = compiled.flatMap((c) => ("test" in c ? [c.test] : []));
  const withModseq = hasModseq(key);
  const fields = options.fields ?? [];
  const rows = db.iterate<Row>(
    ...statement(driver.from, state, compiler.needs, where, withModseq, fields)
  );
  const found = matches(rows, tests, compiler.scans, budget, fields);
  if (found.isErr()) {
    return Result.err(found.error);
  }
  const { modseqs, uids } = found.value;
  return Result.ok({
    ...publicState(state),
    fields: found.value.fields,
    modseqs: withModseq ? modseqs : null,
    uids,
  });
};
