// The typed commands and events the parser produces. Names, keywords and options are
// case-normalised: command names and options uppercase, a SEARCH, SORT or THREAD charset
// lowercase, flags as the store holds them, `INBOX` in any case as "INBOX". Mailbox names are the
// wire form (modified UTF-7 for rev1 clients), which the session resolves through its namespace
// map.
import type { StoreFlag } from "./flags";
import type { SequenceSet } from "./sequence-set";

/** `<offset.length>` of a partial FETCH. */
export interface Partial {
  offset: number;
  length: number;
}

export type SectionText =
  | { kind: "HEADER" | "TEXT" | "MIME" }
  | { kind: "HEADER.FIELDS"; fields: string[]; not: boolean };

/** A `section`: the part path (empty for the message) and what of it. */
export interface Section {
  part: number[];
  text: SectionText | null;
}

export type FetchItem =
  | {
      kind:
        | "ENVELOPE"
        | "FLAGS"
        | "INTERNALDATE"
        | "RFC822.SIZE"
        | "RFC822"
        | "RFC822.HEADER"
        | "RFC822.TEXT"
        | "BODY"
        | "BODYSTRUCTURE"
        | "UID"
        | "MODSEQ"
        | "EMAILID"
        | "THREADID";
    }
  /** RFC 8970; `lazy` is the LAZY modifier. */
  | { kind: "PREVIEW"; lazy: boolean }
  | { kind: "BODY[]"; section: Section; peek: boolean; partial: Partial | null }
  | { kind: "BINARY"; part: number[]; peek: boolean; partial: Partial | null }
  | { kind: "BINARY.SIZE"; part: number[] };

/** Search keys; dates are UTC midnight in milliseconds, keywords as the store holds them. */
export type SearchKey =
  | {
      kind:
        | "ALL"
        | "ANSWERED"
        | "DELETED"
        | "DRAFT"
        | "FLAGGED"
        | "NEW"
        | "OLD"
        | "RECENT"
        | "SEEN"
        | "UNANSWERED"
        | "UNDELETED"
        | "UNDRAFT"
        | "UNFLAGGED"
        | "UNSEEN";
    }
  | {
      kind: "BCC" | "BODY" | "CC" | "FROM" | "SUBJECT" | "TEXT" | "TO";
      value: string;
    }
  | { kind: "HEADER"; field: string; value: string }
  | { kind: "KEYWORD" | "UNKEYWORD"; keyword: string }
  | {
      kind: "BEFORE" | "ON" | "SINCE" | "SENTBEFORE" | "SENTON" | "SENTSINCE";
      date: number;
    }
  | { kind: "LARGER" | "SMALLER"; size: number }
  | { kind: "MODSEQ"; modseq: number }
  | { kind: "UID" | "SEQUENCE"; set: SequenceSet }
  | { kind: "EMAILID" | "THREADID"; id: string }
  | { kind: "NOT"; key: SearchKey }
  | { kind: "OR"; left: SearchKey; right: SearchKey }
  | { kind: "AND"; keys: SearchKey[] };

export type SearchReturn = "MIN" | "MAX" | "ALL" | "COUNT" | "SAVE";

/** SORT's return options (RFC 5267 §3.1): ESEARCH's but SAVE. */
export type SortReturn = Exclude<SearchReturn, "SAVE">;

/** A sort key (RFC 5256 §3, RFC 5957 §4). */
export type SortKey =
  | "ARRIVAL"
  | "CC"
  | "DATE"
  | "FROM"
  | "SIZE"
  | "SUBJECT"
  | "TO"
  | "DISPLAYFROM"
  | "DISPLAYTO";

export interface SortCriterion {
  key: SortKey;
  reverse: boolean;
}

export type ThreadAlgorithm = "ORDEREDSUBJECT" | "REFERENCES";

export type StatusItem =
  | "MESSAGES"
  | "RECENT"
  | "UIDNEXT"
  | "UIDVALIDITY"
  | "UNSEEN"
  | "DELETED"
  | "DELETED-STORAGE"
  | "SIZE"
  | "HIGHESTMODSEQ"
  | "MAILBOXID"
  | "APPENDLIMIT";

export type ListSelection =
  | "SUBSCRIBED"
  | "REMOTE"
  | "RECURSIVEMATCH"
  | "SPECIAL-USE";

export interface ListReturn {
  subscribed: boolean;
  children: boolean;
  specialUse: boolean;
  status: StatusItem[] | null;
}

/** SELECT's QRESYNC parameter (RFC 7162 §3.2.5); the sets never hold `*`. */
export interface Qresync {
  uidValidity: number;
  modseq: number;
  knownUids: SequenceSet | null;
  seqMatch: { msns: SequenceSet; uids: SequenceSet } | null;
}

export type Command = { tag: string } & (
  | {
      name:
        | "CAPABILITY"
        | "NOOP"
        | "LOGOUT"
        | "NAMESPACE"
        | "IDLE"
        | "CHECK"
        | "CLOSE"
        | "UNSELECT";
    }
  | { name: "LOGIN"; user: string; password: string }
  /** `initialResponse` is the base64 text, "" for `=` (RFC 4959). */
  | { name: "AUTHENTICATE"; mechanism: string; initialResponse: string | null }
  | { name: "ENABLE"; capabilities: string[] }
  /** COMPRESS DEFLATE (RFC 4978 §3): DEFLATE is the only mechanism, so none is carried. */
  | { name: "COMPRESS" }
  | { name: "ID"; params: [string, string | null][] | null }
  | {
      name: "SELECT" | "EXAMINE";
      mailbox: string;
      condstore: boolean;
      qresync: Qresync | null;
    }
  | { name: "CREATE"; mailbox: string; use: string[] | null }
  | {
      name:
        | "DELETE"
        | "SUBSCRIBE"
        | "UNSUBSCRIBE"
        | "MYRIGHTS"
        | "GETACL"
        | "GETQUOTAROOT";
      mailbox: string;
    }
  | { name: "RENAME"; mailbox: string; newName: string }
  | {
      name: "LIST";
      selection: ListSelection[];
      reference: string;
      patterns: string[];
      returns: ListReturn;
    }
  | { name: "LSUB"; reference: string; pattern: string }
  | { name: "STATUS"; mailbox: string; items: StatusItem[] }
  | { name: "GETQUOTA"; root: string }
  /** v1 always refuses SETQUOTA (QUOTA is read only), so its arguments are skipped. */
  | { name: "SETQUOTA" }
  | { name: "LISTRIGHTS"; mailbox: string; identifier: string }
  /** SETACL and DELETEACL (RFC 4314 §3.1, §3.2); `rights` keeps its `+` or `-`. */
  | { name: "SETACL"; mailbox: string; identifier: string; rights: string }
  | { name: "DELETEACL"; mailbox: string; identifier: string }
  /** `uids` is UID EXPUNGE's set; null for EXPUNGE. */
  | { name: "EXPUNGE"; uids: SequenceSet | null }
  /** `returns` null: no RETURN, a SEARCH response; [] is RETURN (), which means ALL. */
  | {
      name: "SEARCH";
      uid: boolean;
      returns: SearchReturn[] | null;
      charset: string | null;
      key: SearchKey;
    }
  /** `returns` null: no RETURN, a SORT response; [] is RETURN (), which means ALL (RFC 5267 §3.3). */
  | {
      name: "SORT";
      uid: boolean;
      returns: SortReturn[] | null;
      criteria: SortCriterion[];
      charset: string;
      key: SearchKey;
    }
  | {
      name: "THREAD";
      uid: boolean;
      algorithm: ThreadAlgorithm;
      charset: string;
      key: SearchKey;
    }
  | {
      name: "FETCH";
      uid: boolean;
      set: SequenceSet;
      items: FetchItem[];
      changedSince: number | null;
      vanished: boolean;
    }
  | {
      name: "STORE";
      uid: boolean;
      set: SequenceSet;
      unchangedSince: number | null;
      operation: "replace" | "add" | "remove";
      silent: boolean;
      flags: StoreFlag[];
    }
  | { name: "COPY" | "MOVE"; uid: boolean; set: SequenceSet; mailbox: string }
);

/**
 * What the parser hands the session, in order. `bad` is answered `<tag> BAD` (`* BAD` without a
 * tag), with `[TOOBIG]` when `code` says so, and the connection closes after it when `close` is
 * set; `bye` is answered `* BYE [TOOBIG]` and the connection closes.
 */
export type ParseEvent =
  | { kind: "command"; command: Command }
  /** Send a continuation request (`+ ...`) now: a synchronizing literal was accepted. */
  | { kind: "continue" }
  /**
   * An APPEND reached its message literal. The session calls `acceptAppend()` before the next
   * `next()` to take it (then `continue` for a synchronizing literal, `appendData` chunks and
   * `appendDone` follow), or answers NO and calls `next()`, which skips it.
   */
  | {
      kind: "append";
      tag: string;
      mailbox: string;
      flags: StoreFlag[] | null;
      date: number | null;
      size: number;
      synchronizing: boolean;
    }
  | { kind: "appendData"; bytes: Uint8Array }
  | { kind: "appendDone"; tag: string }
  /** The client's line after `+` in AUTHENTICATE: base64 text, or null for `*` (cancel). */
  | { kind: "authenticateResponse"; tag: string; response: string | null }
  /** `DONE` ended an IDLE. */
  | { kind: "done"; tag: string }
  | {
      kind: "bad";
      tag: string | null;
      code: "TOOBIG" | null;
      text: string;
      close: boolean;
    }
  | { kind: "bye"; text: string };
