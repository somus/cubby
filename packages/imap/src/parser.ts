/* oxlint-disable max-classes-per-file, jsdoc/require-yields -- the parser's own error class lives beside it; every grammar method yields only to wait for input or pass an event on */
// The incremental command parser (RFC 3501 and RFC 9051 grammar, with RFC 7888 literals and
// the extensions docs/imap-conformance.md X1 names). Bytes are pushed as they arrive; `next()`
// parses only as far as the next event, so a pipelined batch waits in the queue while the
// session answers, and the session reads again only once `next()` asks for input. The grammar is a recursive descent written as
// generators that suspend wherever input runs out, so every byte is examined once whatever the
// chunking, and a synchronizing literal is granted `+` only after the command before it parsed.
// No input makes `next()` throw: a syntax error is a `bad` event and parsing resumes at the next
// line; a cap is a `bad` that closes or a `bye`.
import type {
  Command,
  FetchItem,
  ListReturn,
  ListSelection,
  ParseEvent,
  Partial,
  Qresync,
  SearchKey,
  SearchReturn,
  Section,
  SortCriterion,
  SortKey,
  SortReturn,
  StatusItem,
  ThreadAlgorithm,
} from "./command";
import { storeFlag, storeKeyword } from "./flags";
import type { StoreFlag } from "./flags";
import { LIMITS } from "./limits";
import { parseSequenceSet } from "./sequence-set";
import type { SequenceSet } from "./sequence-set";

const NEED = Symbol("need");
const EMPTY = new Uint8Array(0);
type Step = typeof NEED | ParseEvent;
type P<T> = Generator<Step, T, undefined>;

/**
 * Why a command failed: `bad` is answered BAD and parsing goes on at the next line, `close` is
 * BAD and the connection closes, `bye` is `* BYE` without reading further (RFC 7888 §4).
 */
class ParseError extends Error {
  readonly outcome: "bad" | "close" | "bye";
  readonly code: "TOOBIG" | null;

  constructor(
    message: string,
    outcome: "bad" | "close" | "bye" = "bad",
    code: "TOOBIG" | null = null
  ) {
    super(message);
    this.name = "ParseError";
    this.outcome = outcome;
    this.code = code;
  }
}

const SP = 0x20;
const CR = 0x0d;
const LF = 0x0a;
const DQUOTE = 0x22;
const BACKSLASH = 0x5c;
const OPEN = 0x28;
const CLOSE = 0x29;
const LBRACE = 0x7b;
const LBRACKET = 0x5b;
const RBRACKET = 0x5d;
const LT = 0x3c;
const PLUS = 0x2b;
const STAR = 0x2a;
const PERCENT = 0x25;

const ATOM_SPECIALS: ReadonlySet<number> = new Set([
  OPEN,
  CLOSE,
  LBRACE,
  PERCENT,
  STAR,
  DQUOTE,
  BACKSLASH,
  RBRACKET,
]);

/** ATOM-CHAR: CHAR but SP, CTL and `( ) { % * " \ ]`. */
const isAtomChar = (b: number): boolean =>
  b > SP && b < 0x7f && !ATOM_SPECIALS.has(b);
const isAstringChar = (b: number): boolean => isAtomChar(b) || b === RBRACKET;
const isTagChar = (b: number): boolean => isAstringChar(b) && b !== PLUS;
const isListChar = (b: number): boolean =>
  isAstringChar(b) || b === PERCENT || b === STAR;
const isDigit = (b: number): boolean => b >= 0x30 && b <= 0x39;
/** Sequence set characters: digits, `:`, `,`, `*` and `$`. */
const isSetChar = (b: number): boolean =>
  isDigit(b) || b === 0x3a || b === 0x2c || b === STAR || b === 0x24;
/** A search key or a sequence set. */
const isWordChar = (b: number): boolean => isAtomChar(b) || b === STAR;
/** A fetch attribute name, up to its `[`. */
const isNameChar = (b: number): boolean => isAtomChar(b) && b !== LBRACKET;
const isBase64Char = (b: number): boolean =>
  (b >= 0x41 && b <= 0x5a) ||
  (b >= 0x61 && b <= 0x7a) ||
  isDigit(b) ||
  b === PLUS ||
  b === 0x2f ||
  b === 0x3d;
/** A response line in AUTHENTICATE: base64, or `*`. */
const isResponseChar = (b: number): boolean => isBase64Char(b) || b === STAR;

const BASE64 =
  /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/u;
const OBJECT_ID = /^[A-Za-z0-9_-]{1,255}$/u;
/** A header field name: RFC 5322 `ftext` but `"` and `\`, so a response can quote it. */
const FIELD_NAME = /^[!#-9;-[\]-~]+$/u;
const SET_WORD = /^[\d:,*$]+$/u;
const DATE_TEXT = /^(?<day>\d{1,2})-(?<month>[A-Za-z]{3})-(?<year>\d{4})$/u;
/** `date-time`, whose day may start with SP. */
const DATE_TIME =
  /^ ?(?<day>\d{1,2})-(?<month>[A-Za-z]{3})-(?<year>\d{4}) (?<hh>[01]\d|2[0-3]):(?<mm>[0-5]\d):(?<ss>[0-5]\d|60) (?<sign>[+-])(?<zh>\d{2})(?<zm>[0-5]\d)$/u;
/** `{n+}` CR at a line's end; its leading zeros were never kept, so `{+}` is `{0+}`. */
const LITERAL_AT_END = /\{(?<size>\d{0,20})\+\}\r$/u;

/**
 * The last characters of a line being skipped, enough to find a `{n+}` before its CRLF. Leading
 * zeros of a literal size are dropped, so no count of them pushes its digits out.
 */
const lineTail = (tail: string, b: number): string =>
  b === 0x30 && tail.endsWith("{")
    ? tail
    : (tail + String.fromCodePoint(b)).slice(-24);

/** Digits without their leading zeros; "" for zero. */
const significant = (digits: string): string => digits.replace(/^0+/u, "");
const STORE_ITEM = /^(?<op>[+-]?)FLAGS(?<silent>\.SILENT)?$/u;

const MAX_NUMBER = 4_294_967_295;
const MONTHS = [
  "JAN",
  "FEB",
  "MAR",
  "APR",
  "MAY",
  "JUN",
  "JUL",
  "AUG",
  "SEP",
  "OCT",
  "NOV",
  "DEC",
];

const utf8 = new TextDecoder();

type Groups = Readonly<Record<string, string | undefined>>;

/** UTC milliseconds of a matched day; null when the day does not exist. */
const utcDay = ({ year, month, day }: Groups): number | null => {
  const index = MONTHS.indexOf(String(month).toUpperCase());
  const ms = Date.UTC(Number(year), index, Number(day));
  return index === -1 || new Date(ms).getUTCDate() !== Number(day) ? null : ms;
};

/** `d-Mon-yyyy` as UTC midnight. */
const parseDate = (text: string): number | null => {
  const groups = DATE_TEXT.exec(text)?.groups;
  return groups ? utcDay(groups) : null;
};

/** `dd-Mon-yyyy hh:mm:ss +zzzz` as UTC milliseconds. */
const parseDateTime = (text: string): number | null => {
  const groups: Groups = DATE_TIME.exec(text)?.groups ?? {};
  const day = utcDay(groups);
  if (day === null) {
    return null;
  }
  const { hh, mm, ss, zh, zm } = groups;
  const zone = (Number(zh) * 60 + Number(zm)) * (groups.sign === "-" ? -1 : 1);
  return day + ((Number(hh) * 60 + Number(mm) - zone) * 60 + Number(ss)) * 1000;
};

const STATUS_ITEMS: ReadonlySet<string> = new Set<StatusItem>([
  "MESSAGES",
  "RECENT",
  "UIDNEXT",
  "UIDVALIDITY",
  "UNSEEN",
  "DELETED",
  "DELETED-STORAGE",
  "SIZE",
  "HIGHESTMODSEQ",
  "MAILBOXID",
  "APPENDLIMIT",
]);

const SIMPLE_FETCH: ReadonlySet<string> = new Set([
  "ENVELOPE",
  "FLAGS",
  "INTERNALDATE",
  "RFC822.SIZE",
  "RFC822",
  "RFC822.HEADER",
  "RFC822.TEXT",
  "BODY",
  "BODYSTRUCTURE",
  "UID",
  "MODSEQ",
  "EMAILID",
  "THREADID",
]);

/** RFC 8970 §6: `preview-mod`. */
const PREVIEW_MODIFIERS: ReadonlySet<string> = new Set(["LAZY"]);

const FETCH_MACROS: Readonly<Record<string, readonly FetchItem["kind"][]>> = {
  ALL: ["FLAGS", "INTERNALDATE", "RFC822.SIZE", "ENVELOPE"],
  FAST: ["FLAGS", "INTERNALDATE", "RFC822.SIZE"],
  FULL: ["FLAGS", "INTERNALDATE", "RFC822.SIZE", "ENVELOPE", "BODY"],
};

const FLAG_KEYS: ReadonlySet<string> = new Set([
  "ALL",
  "ANSWERED",
  "DELETED",
  "DRAFT",
  "FLAGGED",
  "NEW",
  "OLD",
  "RECENT",
  "SEEN",
  "UNANSWERED",
  "UNDELETED",
  "UNDRAFT",
  "UNFLAGGED",
  "UNSEEN",
]);
const STRING_KEYS: ReadonlySet<string> = new Set([
  "BCC",
  "BODY",
  "CC",
  "FROM",
  "SUBJECT",
  "TEXT",
  "TO",
]);
const DATE_KEYS: ReadonlySet<string> = new Set([
  "BEFORE",
  "ON",
  "SINCE",
  "SENTBEFORE",
  "SENTON",
  "SENTSINCE",
]);
const SEARCH_RETURNS: ReadonlySet<string> = new Set<SearchReturn>([
  "MIN",
  "MAX",
  "ALL",
  "COUNT",
  "SAVE",
]);
const SORT_RETURNS: ReadonlySet<string> = new Set<SortReturn>([
  "MIN",
  "MAX",
  "ALL",
  "COUNT",
]);
const SORT_KEYS: ReadonlySet<string> = new Set<SortKey>([
  "ARRIVAL",
  "CC",
  "DATE",
  "FROM",
  "SIZE",
  "SUBJECT",
  "TO",
  "DISPLAYFROM",
  "DISPLAYTO",
]);
const THREAD_ALGORITHMS: ReadonlySet<string> = new Set<ThreadAlgorithm>([
  "ORDEREDSUBJECT",
  "REFERENCES",
]);
/** COMPRESS's mechanisms (RFC 4978's formal syntax): DEFLATE alone. */
const COMPRESSION: ReadonlySet<string> = new Set(["DEFLATE"]);
const LIST_SELECTION: ReadonlySet<string> = new Set<ListSelection>([
  "SUBSCRIBED",
  "REMOTE",
  "RECURSIVEMATCH",
  "SPECIAL-USE",
]);
const UID_COMMANDS: ReadonlySet<string> = new Set([
  "COPY",
  "MOVE",
  "FETCH",
  "SEARCH",
  "SORT",
  "THREAD",
  "STORE",
  "EXPUNGE",
]);

type BareName =
  | "CAPABILITY"
  | "NOOP"
  | "LOGOUT"
  | "NAMESPACE"
  | "IDLE"
  | "CHECK"
  | "CLOSE"
  | "UNSELECT";
/** Commands that take no arguments. */
const BARE: ReadonlySet<string> = new Set<BareName>([
  "CAPABILITY",
  "NOOP",
  "LOGOUT",
  "NAMESPACE",
  "IDLE",
  "CHECK",
  "CLOSE",
  "UNSELECT",
]);

type MailboxOnlyName =
  | "DELETE"
  | "SUBSCRIBE"
  | "UNSUBSCRIBE"
  | "MYRIGHTS"
  | "GETACL"
  | "GETQUOTAROOT";
/** Commands that take a Mailbox name alone. */
const MAILBOX_ONLY: readonly MailboxOnlyName[] = [
  "DELETE",
  "SUBSCRIBE",
  "UNSUBSCRIBE",
  "MYRIGHTS",
  "GETACL",
  "GETQUOTAROOT",
];

type Handler = (tag: string, name: string, uid: boolean) => P<Command>;
type KeyHandler = (name: string) => P<SearchKey>;

/**
 * Takes the leading nz-numbers of a section spec's dot-separated names as its part path,
 * leaving the rest in `names`.
 */
const partPath = (names: string[]): number[] => {
  const part: number[] = [];
  while (/^\d+$/u.test(names[0] ?? "")) {
    const n = names.shift() as string;
    if (!/^[1-9]\d{0,9}$/u.test(n) || Number(n) > MAX_NUMBER) {
      throw new ParseError("Invalid section part");
    }
    part.push(Number(n));
  }
  return part;
};

export interface ParserOptions {
  /** APPENDLIMIT: a non-synchronizing APPEND literal above it ends the connection unread. */
  appendLimit: number;
}

export class CommandParser {
  /** Bytes the parser examined, so tests can show its work linear in its input. */
  work = 0;

  private readonly options: ParserOptions;
  private readonly chunks: Uint8Array[] = [];
  private head = 0;
  private offset = 0;
  private readonly steps: Generator<Step, void, undefined>;
  private ended = false;
  private isAuthenticated = false;
  private expecting: { kind: "done" | "authenticate"; tag: string } | null =
    null;
  private appendAccepted = false;
  // The command being parsed.
  private tag: string | null = null;
  private lineBytes = 0;
  private literalBytes = 0;
  /** Whether the command's line, or the line before its literal, ended with CRLF. */
  private lineEnded = false;
  private depth = 0;
  /** The commands that take arguments, each parsed after the SP before them. */
  private readonly keyArguments: ReadonlyMap<string, KeyHandler> = new Map<
    string,
    KeyHandler
  >([
    ...[...STRING_KEYS].map((name): [string, KeyHandler] => [
      name,
      (key) => this.stringKey(key),
    ]),
    ...[...DATE_KEYS].map((name): [string, KeyHandler] => [
      name,
      (key) => this.dateKey(key),
    ]),
    ["HEADER", () => this.headerKey()],
    ["KEYWORD", (key) => this.keywordKey(key)],
    ["UNKEYWORD", (key) => this.keywordKey(key)],
    ["LARGER", (key) => this.sizeKey(key)],
    ["SMALLER", (key) => this.sizeKey(key)],
    ["UID", () => this.uidKey()],
    ["MODSEQ", () => this.modseqKey()],
    ["EMAILID", (key) => this.objectIdKey(key)],
    ["THREADID", (key) => this.objectIdKey(key)],
  ]);
  private readonly handlers: ReadonlyMap<string, Handler> = new Map<
    string,
    Handler
  >([
    ...MAILBOX_ONLY.map((name): [string, Handler] => [
      name,
      (tag) => this.mailboxOnly(tag, name),
    ]),
    ["SELECT", (tag, name) => this.select(tag, name)],
    ["EXAMINE", (tag, name) => this.select(tag, name)],
    ["CREATE", (tag) => this.create(tag)],
    ["RENAME", (tag) => this.rename(tag)],
    ["LISTRIGHTS", (tag) => this.listRights(tag)],
    ["SETACL", (tag) => this.setAcl(tag)],
    ["DELETEACL", (tag) => this.deleteAcl(tag)],
    ["LSUB", (tag) => this.lsub(tag)],
    ["STATUS", (tag) => this.status(tag)],
    ["EXPUNGE", (tag) => this.uidExpunge(tag)],
    ["LOGIN", (tag) => this.login(tag)],
    ["AUTHENTICATE", (tag) => this.authenticate(tag)],
    ["ENABLE", (tag) => this.enable(tag)],
    ["COMPRESS", (tag) => this.compress(tag)],
    ["ID", (tag) => this.id(tag)],
    ["LIST", (tag) => this.listCommand(tag)],
    ["GETQUOTA", (tag) => this.getQuota(tag)],
    ["SETQUOTA", (tag) => this.setQuota(tag)],
    ["SEARCH", (tag, _name, uid) => this.search(tag, uid)],
    ["SORT", (tag, _name, uid) => this.sort(tag, uid)],
    ["THREAD", (tag, _name, uid) => this.thread(tag, uid)],
    ["FETCH", (tag, _name, uid) => this.fetch(tag, uid)],
    ["STORE", (tag, _name, uid) => this.store(tag, uid)],
    ["COPY", (tag, name, uid) => this.copyMove(tag, name, uid)],
    ["MOVE", (tag, name, uid) => this.copyMove(tag, name, uid)],
  ]);

  constructor(options: ParserOptions) {
    this.options = options;
    this.steps = this.run();
  }

  /** Queues received bytes. */
  push(bytes: Uint8Array): void {
    if (!this.ended && bytes.length > 0) {
      if (this.head > 0 && this.head === this.chunks.length) {
        this.chunks.length = 0;
        this.head = 0;
      } else if (this.head > 64) {
        this.chunks.splice(0, this.head);
        this.head = 0;
      }
      this.chunks.push(bytes);
    }
  }

  /** Bytes received and not yet parsed. */
  get queued(): number {
    return this.retained - this.offset;
  }

  /** Bytes of the chunks the parser still holds, parsed or not. */
  get retained(): number {
    let bytes = 0;
    for (let i = this.head; i < this.chunks.length; i += 1) {
      bytes += this.chunks[i]?.length ?? 0;
    }
    return bytes;
  }

  /**
   * Takes the bytes received and not yet parsed, leaving none queued: after COMPRESS's OK they are
   * compressed (RFC 4978 §3), and the session pushes them back inflated.
   */
  takeQueued(): Uint8Array[] {
    const rest: Uint8Array[] = [];
    for (let i = this.head; i < this.chunks.length; i += 1) {
      const chunk = this.chunks[i] as Uint8Array;
      const from = i === this.head ? this.offset : 0;
      if (from < chunk.length) {
        rest.push(chunk.subarray(from));
      }
    }
    this.chunks.length = 0;
    this.head = 0;
    this.offset = 0;
    return rest;
  }

  /** Raises the literal cap from the pre-authentication one, after a successful login. */
  markAuthenticated(): void {
    this.isAuthenticated = true;
  }

  /** After `+` for an IDLE: the next line must be DONE. */
  expectDone(tag: string): void {
    this.expecting = { kind: "done", tag };
  }

  /** After `+` in AUTHENTICATE: the next line is the client's response. */
  expectAuthenticateResponse(tag: string): void {
    this.expecting = { kind: "authenticate", tag };
  }

  /** Takes the message literal of the last `append` event. */
  acceptAppend(): void {
    this.appendAccepted = true;
  }

  /** The next event, or null when more input is needed or the connection is to close. */
  next(): ParseEvent | null {
    if (this.ended) {
      return null;
    }
    const step = this.steps.next();
    if (step.done) {
      this.ended = true;
      return null;
    }
    return step.value === NEED ? null : step.value;
  }

  private *run(): Generator<Step, void, undefined> {
    let open = true;
    while (open) {
      this.tag = null;
      this.lineBytes = 0;
      this.literalBytes = 0;
      this.depth = 0;
      this.lineEnded = false;
      open = yield* this.step();
    }
  }

  /** One unit and its events; false once the connection is to close. */
  private *step(): P<boolean> {
    const { expecting } = this;
    this.expecting = null;
    let event: ParseEvent | null;
    try {
      event = yield* this.unit(expecting);
    } catch (error) {
      return yield* this.recover(error);
    }
    if (event) {
      yield event;
    }
    return true;
  }

  /** Answers a failed unit and skips the rest of it; false once the connection is to close. */
  private *recover(error: unknown): P<boolean> {
    if (!(error instanceof ParseError)) {
      throw error;
    }
    if (error.outcome === "bye") {
      yield { kind: "bye", text: error.message };
      return false;
    }
    yield {
      close: error.outcome === "close",
      code: error.code,
      kind: "bad",
      tag: this.tag,
      text: error.message,
    };
    const fatal =
      error.outcome === "close" || this.lineEnded
        ? null
        : yield* this.skipLine();
    if (fatal) {
      yield fatal;
    }
    return error.outcome !== "close" && fatal === null;
  }

  /** One command, or the line the session said comes next. */
  private *unit(expecting: CommandParser["expecting"]): P<ParseEvent | null> {
    if (expecting === null) {
      return yield* this.command();
    }
    this.tag = expecting.tag;
    return expecting.kind === "done"
      ? yield* this.done(expecting.tag)
      : yield* this.authenticateResponse(expecting.tag);
  }

  // Bytes.

  /** The next queued byte without taking it; -1 when none is queued. */
  private peek(): number {
    this.work += 1;
    while (this.head < this.chunks.length) {
      const chunk = this.chunks[this.head] as Uint8Array;
      if (this.offset < chunk.length) {
        return chunk[this.offset] as number;
      }
      this.head += 1;
      this.offset = 0;
    }
    return -1;
  }

  private *byte(): P<number> {
    let b = this.peek();
    while (b < 0) {
      yield NEED;
      b = this.peek();
    }
    return b;
  }

  /** Takes `n` bytes of the head chunk, and lets go of the chunk once it is used up. */
  private advance(n: number): void {
    this.offset += n;
    if (this.offset === this.chunks[this.head]?.length) {
      this.chunks[this.head] = EMPTY;
      this.head += 1;
      this.offset = 0;
    }
  }

  /** Takes the peeked byte as part of the command line. */
  private take(): void {
    this.advance(1);
    this.lineEnded = false;
    this.lineBytes += 1;
    if (this.lineBytes > LIMITS.line) {
      throw new ParseError("Command line too long", "close");
    }
  }

  /**
   * Takes `count` bytes outside the line count (literal content), copying them into `into`
   * when given, else yielding them as `appendData` when `emit`.
   */
  private *pass(
    count: number,
    into: Uint8Array | null,
    emit: boolean
  ): P<void> {
    let done = 0;
    while (done < count) {
      if (this.peek() < 0) {
        yield NEED;
        continue;
      }
      const chunk = this.chunks[this.head] as Uint8Array;
      const n = Math.min(chunk.length - this.offset, count - done);
      const bytes = chunk.subarray(this.offset, this.offset + n);
      this.advance(n);
      this.work += n;
      if (into) {
        into.set(bytes, done);
      } else if (emit) {
        yield { bytes, kind: "appendData" };
      }
      done += n;
    }
  }

  private *chars(accept: (b: number) => boolean): P<string> {
    let out = "";
    for (;;) {
      let b = this.peek();
      while (b < 0) {
        yield NEED;
        b = this.peek();
      }
      if (!accept(b)) {
        return out;
      }
      this.take();
      out += String.fromCodePoint(b);
    }
  }

  private *nonEmpty(accept: (b: number) => boolean, what: string): P<string> {
    const text = yield* this.chars(accept);
    if (text === "") {
      throw new ParseError(`Expected ${what}`);
    }
    return text;
  }

  private *expect(b: number, what: string): P<void> {
    if ((yield* this.byte()) !== b) {
      throw new ParseError(`Expected ${what}`);
    }
    this.take();
  }

  private *sp(): P<void> {
    yield* this.expect(SP, "SP");
  }

  private *crlf(): P<void> {
    yield* this.expect(CR, "CRLF");
    yield* this.expect(LF, "CRLF");
    this.lineEnded = true;
  }

  private *isNext(b: number): P<boolean> {
    return (yield* this.byte()) === b;
  }

  /** Takes `b` if it is next. */
  private *skip(b: number): P<boolean> {
    if (yield* this.isNext(b)) {
      this.take();
      return true;
    }
    return false;
  }

  private enter(): void {
    this.depth += 1;
    if (this.depth > LIMITS.depth) {
      throw new ParseError("Nested too deeply");
    }
  }

  private leave(): void {
    this.depth -= 1;
  }

  /**
   * Discards the rest of a bad command's line, and the literal a `{n+}` at its end announces
   * (RFC 7888 §3), then that literal's line in turn. Returns the event that ends the
   * connection when a line or literal passes its cap.
   */
  private *skipLine(): P<ParseEvent | null> {
    let tail = "";
    for (;;) {
      const b = yield* this.byte();
      this.advance(1);
      this.lineBytes += 1;
      if (this.lineBytes > LIMITS.line) {
        return {
          close: true,
          code: null,
          kind: "bad",
          tag: null,
          text: "Command line too long",
        };
      }
      if (b !== LF) {
        tail = lineTail(tail, b);
        continue;
      }
      const size = Number(LITERAL_AT_END.exec(tail)?.groups?.size ?? "-1");
      tail = "";
      if (size < 0) {
        this.lineEnded = true;
        return null;
      }
      if (size > this.literalCap()) {
        return { kind: "bye", text: "Literal too large" };
      }
      this.literalBytes += size;
      yield* this.pass(size, null, false);
    }
  }

  // Tokens.

  private literalCap(): number {
    return this.isAuthenticated
      ? Math.min(LIMITS.literal, LIMITS.commandLiterals - this.literalBytes)
      : Math.min(
          LIMITS.preAuthLiteral,
          LIMITS.preAuthCommandLiterals - this.literalBytes
        );
  }

  /** `{n}` or `{n+}` and its CRLF. */
  private *literalHeader(): P<{ size: number; sync: boolean }> {
    yield* this.expect(LBRACE, "literal");
    const digits = yield* this.nonEmpty(isDigit, "literal size");
    const sync = !(yield* this.skip(PLUS));
    yield* this.expect(0x7d, "}");
    yield* this.crlf();
    const value = significant(digits);
    const size = value.length > 15 ? Number.MAX_SAFE_INTEGER : Number(value);
    return { size, sync };
  }

  private *literal(): P<string> {
    const { size, sync } = yield* this.literalHeader();
    if (size > this.literalCap()) {
      if (!sync) {
        throw new ParseError("Literal too large", "bye");
      }
      throw new ParseError(
        "Literal too large",
        this.isAuthenticated ? "bad" : "close",
        "TOOBIG"
      );
    }
    if (sync) {
      yield { kind: "continue" };
    }
    this.literalBytes += size;
    const bytes = new Uint8Array(size);
    yield* this.pass(size, bytes, false);
    this.lineEnded = false;
    if (bytes.includes(0)) {
      throw new ParseError("NUL in literal");
    }
    return utf8.decode(bytes);
  }

  private *quoted(): P<string> {
    yield* this.expect(DQUOTE, "quoted string");
    const out: number[] = [];
    for (;;) {
      let b = yield* this.byte();
      if (b === DQUOTE) {
        this.take();
        return utf8.decode(new Uint8Array(out));
      }
      if (b === CR || b === LF || b === 0) {
        throw new ParseError("Unterminated quoted string");
      }
      this.take();
      if (b === BACKSLASH) {
        b = yield* this.byte();
        if (b !== DQUOTE && b !== BACKSLASH) {
          throw new ParseError("Bad escape in quoted string");
        }
        this.take();
      }
      out.push(b);
    }
  }

  private *string(): P<string> {
    const b = yield* this.byte();
    if (b === DQUOTE) {
      return yield* this.quoted();
    }
    if (b === LBRACE) {
      return yield* this.literal();
    }
    throw new ParseError("Expected string");
  }

  /** A string, or characters `accept` takes. */
  private *stringOr(accept: (b: number) => boolean, what: string): P<string> {
    const b = yield* this.byte();
    if (b === DQUOTE || b === LBRACE) {
      return yield* this.string();
    }
    return yield* this.nonEmpty(accept, what);
  }

  private *astring(): P<string> {
    return yield* this.stringOr(isAstringChar, "astring");
  }

  private *nstring(): P<string | null> {
    const b = yield* this.byte();
    if (b === DQUOTE || b === LBRACE) {
      return yield* this.string();
    }
    if ((yield* this.upperAtom()) !== "NIL") {
      throw new ParseError("Expected string or NIL");
    }
    return null;
  }

  private *atom(): P<string> {
    return yield* this.nonEmpty(isAtomChar, "atom");
  }

  private *upperAtom(): P<string> {
    return (yield* this.atom()).toUpperCase();
  }

  private *mailbox(): P<string> {
    const name = yield* this.astring();
    return name.toUpperCase() === "INBOX" ? "INBOX" : name;
  }

  /** list-mailbox: list characters (with `%` and `*`) or a string. */
  private *listMailbox(): P<string> {
    return yield* this.stringOr(isListChar, "mailbox pattern");
  }

  private *nzNumber(what: string): P<number> {
    const digits = yield* this.nonEmpty(isDigit, what);
    const n = digits.length > 10 ? Number.POSITIVE_INFINITY : Number(digits);
    if (n === 0 || n > MAX_NUMBER) {
      throw new ParseError(`${what} out of range`);
    }
    return n;
  }

  /**
   * A 63-bit number (`number64`), held at 2^53 - 1 above it: the store's sizes and change ids
   * never get there, so every comparison with them comes out the same.
   */
  private *number64(what: string): P<number> {
    const digits = significant(yield* this.nonEmpty(isDigit, what));
    if (
      digits.length > 19 ||
      (digits.length === 19 && digits > "9223372036854775807")
    ) {
      throw new ParseError(`${what} out of range`);
    }
    return Math.min(Number(digits), Number.MAX_SAFE_INTEGER);
  }

  private *modseq(zero: boolean): P<number> {
    const n = yield* this.number64("mod-sequence");
    if (n === 0 && !zero) {
      throw new ParseError("mod-sequence out of range");
    }
    return n;
  }

  private *sequenceSet(star = true): P<SequenceSet> {
    const text = yield* this.nonEmpty(isSetChar, "sequence set");
    const set = parseSequenceSet(text);
    if (
      set === null ||
      (!star && (text.includes("*") || set.kind === "saved"))
    ) {
      throw new ParseError("Invalid sequence set");
    }
    return set;
  }

  /** A flag: `\` atom or atom, as the store holds it. */
  private *flag(): P<StoreFlag | null> {
    const system = yield* this.skip(BACKSLASH);
    const name = yield* this.atom();
    // \Recent cannot be set (RFC 3501 §2.3.2); older migration tools send it anyway.
    if (system && name.toUpperCase() === "RECENT") {
      return null;
    }
    const flag = storeFlag(system ? `\\${name}` : name);
    if (flag === null) {
      throw new ParseError("Invalid flag");
    }
    return flag;
  }

  /** `(flag ...)`, without any \Recent. */
  private *flagList(): P<StoreFlag[]> {
    const flags = yield* this.list(() => this.flag(), true);
    return flags.filter((flag) => flag !== null);
  }

  /** A parenthesised list of `item`s separated by SP; `empty` allows `()`. */
  private *list<T>(item: () => P<T>, empty = false): P<T[]> {
    yield* this.expect(OPEN, "(");
    this.enter();
    const items: T[] = [];
    if (!(empty && (yield* this.skip(CLOSE)))) {
      items.push(yield* item());
      while (yield* this.separator()) {
        items.push(yield* item());
      }
    }
    this.leave();
    return items;
  }

  /** Between list items: true after SP, false after the closing `)`, in one look. */
  private *separator(): P<boolean> {
    const b = yield* this.byte();
    if (b !== SP && b !== CLOSE) {
      throw new ParseError("Expected SP or )");
    }
    this.take();
    return b === SP;
  }

  /** A list of atoms, each one of `allowed`, uppercased. */
  private *atomList<T extends string>(
    allowed: ReadonlySet<string>,
    what: string,
    empty: boolean
  ): P<T[]> {
    return yield* this.list(() => this.option<T>(allowed, what), empty);
  }

  private *option<T extends string>(
    allowed: ReadonlySet<string>,
    what: string
  ): P<T> {
    const option = yield* this.upperAtom();
    if (!allowed.has(option)) {
      throw new ParseError(`Unknown ${what}`);
    }
    return option as T;
  }

  // Commands.

  private *command(): P<ParseEvent | null> {
    const first = yield* this.byte();
    if (first === CR || first === LF || first === SP) {
      throw new ParseError("Expected a tag");
    }
    const tag = yield* this.nonEmpty(isTagChar, "tag");
    this.tag = tag;
    yield* this.sp();
    let name = yield* this.upperAtom();
    let uid = false;
    if (name === "UID") {
      uid = true;
      yield* this.sp();
      name = yield* this.upperAtom();
      if (!UID_COMMANDS.has(name)) {
        throw new ParseError("Unknown UID command");
      }
    }
    if (name === "APPEND") {
      return yield* this.append(tag);
    }
    const command = yield* this.body(tag, name, uid);
    yield* this.crlf();
    return { command, kind: "command" };
  }

  private *body(tag: string, name: string, uid: boolean): P<Command> {
    if (name === "EXPUNGE" && !uid) {
      return { name, tag, uids: null };
    }
    if (BARE.has(name)) {
      return { name: name as BareName, tag };
    }
    const handler = this.handlers.get(name);
    if (!handler) {
      throw new ParseError("Unknown command");
    }
    yield* this.sp();
    return yield* handler(tag, name, uid);
  }

  private *mailboxOnly(tag: string, name: string): P<Command> {
    return {
      mailbox: yield* this.mailbox(),
      name: name as MailboxOnlyName,
      tag,
    };
  }

  private *uidExpunge(tag: string): P<Command> {
    return { name: "EXPUNGE", tag, uids: yield* this.sequenceSet() };
  }

  private *login(tag: string): P<Command> {
    const user = yield* this.astring();
    yield* this.sp();
    return { name: "LOGIN", password: yield* this.astring(), tag, user };
  }

  private *enable(tag: string): P<Command> {
    const capabilities = [yield* this.upperAtom()];
    while (yield* this.skip(SP)) {
      capabilities.push(yield* this.upperAtom());
    }
    return { capabilities, name: "ENABLE", tag };
  }

  private *compress(tag: string): P<Command> {
    yield* this.option(COMPRESSION, "compression mechanism");
    return { name: "COMPRESS", tag };
  }

  private *rename(tag: string): P<Command> {
    const mailbox = yield* this.mailbox();
    yield* this.sp();
    return { mailbox, name: "RENAME", newName: yield* this.mailbox(), tag };
  }

  private *listRights(tag: string): P<Command> {
    const mailbox = yield* this.mailbox();
    yield* this.sp();
    const identifier = yield* this.astring();
    return { identifier, mailbox, name: "LISTRIGHTS", tag };
  }

  private *setAcl(tag: string): P<Command> {
    const mailbox = yield* this.mailbox();
    yield* this.sp();
    const identifier = yield* this.astring();
    yield* this.sp();
    const rights = yield* this.astring();
    return { identifier, mailbox, name: "SETACL", rights, tag };
  }

  private *deleteAcl(tag: string): P<Command> {
    const mailbox = yield* this.mailbox();
    yield* this.sp();
    const identifier = yield* this.astring();
    return { identifier, mailbox, name: "DELETEACL", tag };
  }

  private *lsub(tag: string): P<Command> {
    const reference = yield* this.mailbox();
    yield* this.sp();
    return { name: "LSUB", pattern: yield* this.listMailbox(), reference, tag };
  }

  private *status(tag: string): P<Command> {
    const mailbox = yield* this.mailbox();
    yield* this.sp();
    const items = yield* this.atomList<StatusItem>(
      STATUS_ITEMS,
      "STATUS item",
      false
    );
    return { items, mailbox, name: "STATUS", tag };
  }

  private *copyMove(tag: string, name: string, uid: boolean): P<Command> {
    const set = yield* this.sequenceSet();
    yield* this.sp();
    const mailbox = yield* this.mailbox();
    return { mailbox, name: name as "COPY" | "MOVE", set, tag, uid };
  }

  private *authenticate(tag: string): P<Command> {
    const mechanism = yield* this.upperAtom();
    let initialResponse: string | null = null;
    if (yield* this.skip(SP)) {
      const text = yield* this.nonEmpty(isBase64Char, "initial response");
      if (text !== "=" && !BASE64.test(text)) {
        throw new ParseError("Invalid base64");
      }
      initialResponse = text === "=" ? "" : text;
    }
    return { initialResponse, mechanism, name: "AUTHENTICATE", tag };
  }

  private *authenticateResponse(tag: string): P<ParseEvent> {
    const text = yield* this.chars(isResponseChar);
    yield* this.crlf();
    if (text === "*") {
      return { kind: "authenticateResponse", response: null, tag };
    }
    if (!BASE64.test(text)) {
      throw new ParseError("Invalid base64");
    }
    return { kind: "authenticateResponse", response: text, tag };
  }

  private *done(tag: string): P<ParseEvent> {
    const word = yield* this.chars(isAtomChar);
    yield* this.crlf();
    if (word.toUpperCase() !== "DONE") {
      throw new ParseError("Expected DONE");
    }
    return { kind: "done", tag };
  }

  private *id(tag: string): P<Command> {
    if (yield* this.isNext(OPEN)) {
      const params = yield* this.list(() => this.idParam(), true);
      return { name: "ID", params, tag };
    }
    if ((yield* this.upperAtom()) !== "NIL") {
      throw new ParseError("Expected ID parameters or NIL");
    }
    return { name: "ID", params: null, tag };
  }

  private *idParam(): P<[string, string | null]> {
    const field = yield* this.string();
    yield* this.sp();
    return [field, yield* this.nstring()];
  }

  private *select(tag: string, name: string): P<Command> {
    const mailbox = yield* this.mailbox();
    const params = { condstore: false, qresync: null as Qresync | null };
    if (yield* this.skip(SP)) {
      yield* this.list(() => this.selectParam(params));
    }
    return { ...params, mailbox, name: name as "SELECT" | "EXAMINE", tag };
  }

  private *selectParam(params: {
    condstore: boolean;
    qresync: Qresync | null;
  }): P<null> {
    const param = yield* this.upperAtom();
    if (param === "CONDSTORE") {
      params.condstore = true;
    } else if (param === "QRESYNC") {
      yield* this.sp();
      params.qresync = yield* this.qresync();
    } else {
      throw new ParseError("Unknown SELECT parameter");
    }
    return null;
  }

  /** `(uidvalidity modseq [known-uids] [(known-msns known-uids)])` (RFC 7162 §3.2.5). */
  private *qresync(): P<Qresync> {
    yield* this.expect(OPEN, "(");
    this.enter();
    const uidValidity = yield* this.nzNumber("UIDVALIDITY");
    yield* this.sp();
    const modseq = yield* this.modseq(false);
    let knownUids: SequenceSet | null = null;
    let seqMatch: Qresync["seqMatch"] = null;
    let more = yield* this.skip(SP);
    if (more && !(yield* this.isNext(OPEN))) {
      knownUids = yield* this.sequenceSet(false);
      more = yield* this.skip(SP);
    }
    if (more) {
      yield* this.expect(OPEN, "(");
      const msns = yield* this.sequenceSet(false);
      yield* this.sp();
      const uids = yield* this.sequenceSet(false);
      yield* this.expect(CLOSE, ")");
      seqMatch = { msns, uids };
    }
    yield* this.expect(CLOSE, ")");
    this.leave();
    return { knownUids, modseq, seqMatch, uidValidity };
  }

  private *create(tag: string): P<Command> {
    const mailbox = yield* this.mailbox();
    let use: string[] | null = null;
    if (yield* this.skip(SP)) {
      yield* this.expect(OPEN, "(");
      if ((yield* this.upperAtom()) !== "USE") {
        throw new ParseError("Unknown CREATE parameter");
      }
      yield* this.sp();
      use = yield* this.list(() => this.useAttribute(), true);
      yield* this.expect(CLOSE, ")");
    }
    return { mailbox, name: "CREATE", tag, use };
  }

  private *useAttribute(): P<string> {
    yield* this.expect(BACKSLASH, "special-use attribute");
    return `\\${yield* this.atom()}`;
  }

  private *getQuota(tag: string): P<Command> {
    return { name: "GETQUOTA", root: yield* this.astring(), tag };
  }

  /** SETQUOTA root (...): v1 always answers NO, so the limits are skipped, not parsed. */
  private *setQuota(tag: string): P<Command> {
    yield* this.astring();
    yield* this.sp();
    yield* this.expect(OPEN, "(");
    yield* this.chars((b) => b !== CLOSE && b !== CR && b !== LF);
    yield* this.expect(CLOSE, ")");
    return { name: "SETQUOTA", tag };
  }

  private *listCommand(tag: string): P<Command> {
    let selection: ListSelection[] = [];
    if (yield* this.isNext(OPEN)) {
      selection = yield* this.atomList<ListSelection>(
        LIST_SELECTION,
        "LIST selection option",
        true
      );
      if (
        selection.includes("RECURSIVEMATCH") &&
        !selection.includes("SUBSCRIBED")
      ) {
        throw new ParseError("RECURSIVEMATCH needs SUBSCRIBED");
      }
      yield* this.sp();
    }
    const reference = yield* this.mailbox();
    yield* this.sp();
    const patterns = (yield* this.isNext(OPEN))
      ? yield* this.list(() => this.listMailbox())
      : [yield* this.listMailbox()];
    const returns: ListReturn = {
      children: false,
      specialUse: false,
      status: null,
      subscribed: false,
    };
    if (yield* this.skip(SP)) {
      if ((yield* this.upperAtom()) !== "RETURN") {
        throw new ParseError("Expected RETURN");
      }
      yield* this.sp();
      yield* this.list(() => this.listReturn(returns), true);
    }
    return { name: "LIST", patterns, reference, returns, selection, tag };
  }

  private *listReturn(returns: ListReturn): P<null> {
    const option = yield* this.upperAtom();
    if (option === "SUBSCRIBED") {
      returns.subscribed = true;
    } else if (option === "CHILDREN") {
      returns.children = true;
    } else if (option === "SPECIAL-USE") {
      returns.specialUse = true;
    } else if (option === "STATUS") {
      yield* this.sp();
      returns.status = yield* this.atomList<StatusItem>(
        STATUS_ITEMS,
        "STATUS item",
        false
      );
    } else {
      throw new ParseError("Unknown LIST return option");
    }
    return null;
  }

  /** APPEND up to its message literal, which the session takes or refuses. */
  private *append(tag: string): P<ParseEvent | null> {
    yield* this.sp();
    const mailbox = yield* this.mailbox();
    yield* this.sp();
    let flags: StoreFlag[] | null = null;
    let date: number | null = null;
    if (yield* this.isNext(OPEN)) {
      flags = yield* this.flagList();
      yield* this.sp();
    }
    if (yield* this.isNext(DQUOTE)) {
      date = parseDateTime(yield* this.quoted());
      if (date === null) {
        throw new ParseError("Invalid date-time");
      }
      yield* this.sp();
    }
    const { size, sync } = yield* this.literalHeader();
    const limit = this.isAuthenticated
      ? this.options.appendLimit
      : LIMITS.preAuthLiteral;
    if (!sync && size > limit) {
      throw new ParseError("Message too large", "bye");
    }
    this.appendAccepted = false;
    yield {
      date,
      flags,
      kind: "append",
      mailbox,
      size,
      synchronizing: sync,
      tag,
    };
    return yield* this.appendLiteral(tag, size, sync);
  }

  /** The message literal of an APPEND, after the session took or refused it. */
  private *appendLiteral(
    tag: string,
    size: number,
    sync: boolean
  ): P<ParseEvent | null> {
    if (!this.appendAccepted) {
      // Refused and answered: a synchronizing literal never comes; a non-synchronizing one is
      // skipped with the rest of its line, which gets no second answer.
      if (sync) {
        return null;
      }
      yield* this.pass(size, null, false);
      this.lineEnded = false;
      return yield* this.skipLine();
    }
    this.appendAccepted = false;
    if (sync) {
      yield { kind: "continue" };
    }
    yield* this.pass(size, null, true);
    this.lineEnded = false;
    yield* this.crlf();
    return { kind: "appendDone", tag };
  }

  /** date: `d-Mon-yyyy`, bare or quoted, as UTC midnight. */
  private *date(): P<number> {
    const text = (yield* this.isNext(DQUOTE))
      ? yield* this.quoted()
      : yield* this.atom();
    const day = parseDate(text);
    if (day === null) {
      throw new ParseError("Invalid date");
    }
    return day;
  }

  private *search(tag: string, uid: boolean): P<Command> {
    let returns: SearchReturn[] | null = null;
    let charset: string | null = null;
    let word = yield* this.maybeWord();
    if (word?.toUpperCase() === "RETURN") {
      yield* this.sp();
      returns = yield* this.atomList<SearchReturn>(
        SEARCH_RETURNS,
        "SEARCH return option",
        true
      );
      yield* this.sp();
      word = yield* this.maybeWord();
    }
    if (word?.toUpperCase() === "CHARSET") {
      yield* this.sp();
      charset = yield* this.charset();
      yield* this.sp();
      word = yield* this.maybeWord();
    }
    const key = yield* this.searchKeys(word);
    return { charset, key, name: "SEARCH", returns, tag, uid };
  }

  /** SORT and UID SORT (RFC 5256 §5), with ESORT's RETURN (RFC 5267 §5). */
  private *sort(tag: string, uid: boolean): P<Command> {
    let returns: SortReturn[] | null = null;
    if (!(yield* this.isNext(OPEN))) {
      if ((yield* this.upperAtom()) !== "RETURN") {
        throw new ParseError("Expected sort criteria");
      }
      yield* this.sp();
      returns = yield* this.atomList<SortReturn>(
        SORT_RETURNS,
        "SORT return option",
        true
      );
      yield* this.sp();
    }
    const criteria = yield* this.list(() => this.sortCriterion());
    yield* this.sp();
    const charset = yield* this.charset();
    yield* this.sp();
    const key = yield* this.searchKeys(null);
    return { charset, criteria, key, name: "SORT", returns, tag, uid };
  }

  private *sortCriterion(): P<SortCriterion> {
    let key = yield* this.upperAtom();
    const reverse = key === "REVERSE";
    if (reverse) {
      yield* this.sp();
      key = yield* this.upperAtom();
    }
    if (!SORT_KEYS.has(key)) {
      throw new ParseError("Unknown sort criterion");
    }
    return { key: key as SortKey, reverse };
  }

  /** THREAD and UID THREAD (RFC 5256 §5). */
  private *thread(tag: string, uid: boolean): P<Command> {
    const algorithm = yield* this.option<ThreadAlgorithm>(
      THREAD_ALGORITHMS,
      "threading algorithm"
    );
    yield* this.sp();
    const charset = yield* this.charset();
    yield* this.sp();
    const key = yield* this.searchKeys(null);
    return { algorithm, charset, key, name: "THREAD", tag, uid };
  }

  /** A charset name, atom or quoted, lowercased. */
  private *charset(): P<string> {
    return (
      (yield* this.isNext(DQUOTE)) ? yield* this.quoted() : yield* this.atom()
    ).toLowerCase();
  }

  /** One or more search keys, ANDed; `read` is the first one's word when the caller took it. */
  private *searchKeys(read: string | null): P<SearchKey> {
    const keys = [yield* this.searchKey(read)];
    while (yield* this.skip(SP)) {
      keys.push(yield* this.searchKey(null));
    }
    return keys.length === 1 ? (keys[0] as SearchKey) : { keys, kind: "AND" };
  }

  /** The next search word, or null before a parenthesised list. */
  private *maybeWord(): P<string | null> {
    return (yield* this.isNext(OPEN))
      ? null
      : yield* this.nonEmpty(isWordChar, "search key");
  }

  /** One search key; `read` is its first word when the caller already took it. */
  private *searchKey(read: string | null): P<SearchKey> {
    const word = read ?? (yield* this.maybeWord());
    if (word === null) {
      return {
        keys: yield* this.list(() => this.searchKey(null)),
        kind: "AND",
      };
    }
    const name = word.toUpperCase();
    if (name === "NOT") {
      yield* this.sp();
      this.enter();
      const key = yield* this.searchKey(null);
      this.leave();
      return { key, kind: name };
    }
    if (name === "OR") {
      yield* this.sp();
      this.enter();
      const left = yield* this.searchKey(null);
      yield* this.sp();
      const right = yield* this.searchKey(null);
      this.leave();
      return { kind: name, left, right };
    }
    if (FLAG_KEYS.has(name)) {
      return { kind: name as "ALL" };
    }
    if (SET_WORD.test(word)) {
      const set = parseSequenceSet(word);
      if (set === null) {
        throw new ParseError("Invalid sequence set");
      }
      return { kind: "SEQUENCE", set };
    }
    yield* this.sp();
    return yield* this.keyArgument(name);
  }

  /** A search key that takes an argument, after its SP. */
  private *keyArgument(name: string): P<SearchKey> {
    const handler = this.keyArguments.get(name);
    if (!handler) {
      throw new ParseError("Unknown search key");
    }
    return yield* handler(name);
  }

  private *stringKey(name: string): P<SearchKey> {
    return { kind: name as "BCC", value: yield* this.astring() };
  }

  private *dateKey(name: string): P<SearchKey> {
    return { date: yield* this.date(), kind: name as "BEFORE" };
  }

  private *uidKey(): P<SearchKey> {
    return { kind: "UID", set: yield* this.sequenceSet() };
  }

  private *headerKey(): P<SearchKey> {
    const field = yield* this.astring();
    yield* this.sp();
    return { field, kind: "HEADER", value: yield* this.astring() };
  }

  private *keywordKey(name: string): P<SearchKey> {
    const keyword = storeKeyword(yield* this.atom());
    if (keyword === null) {
      throw new ParseError("Invalid keyword");
    }
    return { keyword, kind: name as "KEYWORD" };
  }

  private *sizeKey(name: string): P<SearchKey> {
    return { kind: name as "LARGER", size: yield* this.number64("size") };
  }

  private *objectIdKey(name: string): P<SearchKey> {
    const id = yield* this.atom();
    if (!OBJECT_ID.test(id)) {
      throw new ParseError("Invalid object id");
    }
    return { id, kind: name as "EMAILID" };
  }

  /** MODSEQ, after its per-flag entry (RFC 7162 §3.1.5), which narrows nothing here. */
  private *modseqKey(): P<SearchKey> {
    if (yield* this.isNext(DQUOTE)) {
      yield* this.quoted();
      yield* this.sp();
      const type = yield* this.upperAtom();
      if (type !== "PRIV" && type !== "SHARED" && type !== "ALL") {
        throw new ParseError("Invalid MODSEQ entry type");
      }
      yield* this.sp();
    }
    return { kind: "MODSEQ", modseq: yield* this.modseq(true) };
  }

  private *fetch(tag: string, uid: boolean): P<Command> {
    const set = yield* this.sequenceSet();
    yield* this.sp();
    const listed = yield* this.isNext(OPEN);
    const items = listed
      ? yield* this.fetchItems()
      : yield* this.fetchAttribute();
    // A lone PREVIEW's own modifiers look like the FETCH's: LAZY tells them apart (RFC 8970 §6).
    const [first] = items;
    const preview = !listed && first?.kind === "PREVIEW" ? first : null;
    const modifiers = { changedSince: null as number | null, vanished: false };
    if (yield* this.skip(SP)) {
      yield* this.list(() => this.fetchModifier(modifiers, preview));
      if (preview?.lazy === true && (yield* this.skip(SP))) {
        yield* this.list(() => this.fetchModifier(modifiers, null));
      }
      // RFC 7162 §3.2.6: VANISHED only in UID FETCH, and only with CHANGEDSINCE.
      if (modifiers.vanished && (!uid || modifiers.changedSince === null)) {
        throw new ParseError("VANISHED needs UID FETCH and CHANGEDSINCE");
      }
    }
    return { ...modifiers, items, name: "FETCH", set, tag, uid };
  }

  /** One fetch attribute or macro, not in parentheses. */
  private *fetchAttribute(): P<FetchItem[]> {
    const name = yield* this.nonEmpty(isNameChar, "fetch attribute");
    const macro = FETCH_MACROS[name.toUpperCase()];
    return macro
      ? macro.map((kind) => ({ kind }) as FetchItem)
      : [yield* this.fetchItem(name)];
  }

  private *fetchModifier(
    modifiers: { changedSince: number | null; vanished: boolean },
    preview: (FetchItem & { kind: "PREVIEW" }) | null
  ): P<null> {
    const modifier = yield* this.upperAtom();
    if (modifier === "LAZY" && preview !== null) {
      preview.lazy = true;
    } else if (modifier === "CHANGEDSINCE") {
      yield* this.sp();
      modifiers.changedSince = yield* this.modseq(false);
    } else if (modifier === "VANISHED") {
      modifiers.vanished = true;
    } else {
      throw new ParseError("Unknown FETCH modifier");
    }
    return null;
  }

  private *fetchItem(read: string | null): P<FetchItem> {
    const name = (
      read ?? (yield* this.nonEmpty(isNameChar, "fetch attribute"))
    ).toUpperCase();
    if (yield* this.isNext(LBRACKET)) {
      return yield* this.sectionItem(name);
    }
    if (name === "PREVIEW") {
      return { kind: name, lazy: false };
    }
    if (!SIMPLE_FETCH.has(name)) {
      throw new ParseError("Unknown fetch attribute");
    }
    return { kind: name } as FetchItem;
  }

  /** A parenthesised list of fetch attributes; PREVIEW may be followed by its modifiers. */
  private *fetchItems(): P<FetchItem[]> {
    yield* this.expect(OPEN, "(");
    this.enter();
    const items: FetchItem[] = [];
    let more = true;
    while (more) {
      const item = yield* this.fetchItem(null);
      items.push(item);
      more = yield* this.separator();
      if (more && item.kind === "PREVIEW" && (yield* this.isNext(OPEN))) {
        yield* this.atomList(PREVIEW_MODIFIERS, "PREVIEW modifier", false);
        item.lazy = true;
        more = yield* this.separator();
      }
    }
    this.leave();
    return items;
  }

  /** BODY[...], BODY.PEEK[...], BINARY[...], BINARY.PEEK[...] or BINARY.SIZE[...]. */
  private *sectionItem(name: string): P<FetchItem> {
    if (name === "BODY" || name === "BODY.PEEK") {
      const section = yield* this.section();
      return {
        kind: "BODY[]",
        partial: yield* this.partial(),
        peek: name === "BODY.PEEK",
        section,
      };
    }
    if (name !== "BINARY" && name !== "BINARY.PEEK" && name !== "BINARY.SIZE") {
      throw new ParseError("Unknown fetch attribute");
    }
    const { part, text } = yield* this.section();
    if (text !== null) {
      throw new ParseError("BINARY takes a part number only");
    }
    if (name === "BINARY.SIZE") {
      return { kind: name, part };
    }
    return {
      kind: "BINARY",
      part,
      partial: yield* this.partial(),
      peek: name === "BINARY.PEEK",
    };
  }

  /** `[section-spec]`: a part path of nz-numbers, then HEADER, HEADER.FIELDS[.NOT], TEXT or MIME. */
  private *section(): P<Section> {
    yield* this.expect(LBRACKET, "[");
    const spec = yield* this.chars(isAtomChar);
    if (spec.endsWith(".")) {
      throw new ParseError("Invalid section");
    }
    const names = spec.split(".");
    const part = partPath(names);
    const text = yield* this.sectionText(
      names.join(".").toUpperCase(),
      part.length > 0
    );
    yield* this.expect(RBRACKET, "]");
    return { part, text };
  }

  private *sectionText(name: string, inPart: boolean): P<Section["text"]> {
    if (name === "") {
      return null;
    }
    if (name === "HEADER.FIELDS" || name === "HEADER.FIELDS.NOT") {
      yield* this.sp();
      const fields = yield* this.list(() => this.fieldName());
      return { fields, kind: "HEADER.FIELDS", not: name.endsWith(".NOT") };
    }
    if (name === "HEADER" || name === "TEXT" || (name === "MIME" && inPart)) {
      return { kind: name };
    }
    throw new ParseError("Invalid section");
  }

  private *fieldName(): P<string> {
    const name = yield* this.astring();
    if (!FIELD_NAME.test(name)) {
      throw new ParseError("Invalid header field name");
    }
    return name;
  }

  private *partial(): P<Partial | null> {
    if (!(yield* this.skip(LT))) {
      return null;
    }
    const offset = yield* this.number64("offset");
    yield* this.expect(0x2e, ".");
    const length = yield* this.number64("length");
    if (length === 0) {
      throw new ParseError("Partial length must be positive");
    }
    yield* this.expect(0x3e, ">");
    return { length, offset };
  }

  private *store(tag: string, uid: boolean): P<Command> {
    const set = yield* this.sequenceSet();
    yield* this.sp();
    let unchangedSince: number | null = null;
    if (yield* this.skip(OPEN)) {
      if ((yield* this.upperAtom()) !== "UNCHANGEDSINCE") {
        throw new ParseError("Unknown STORE modifier");
      }
      yield* this.sp();
      unchangedSince = yield* this.modseq(true);
      yield* this.expect(CLOSE, ")");
      yield* this.sp();
    }
    const item = STORE_ITEM.exec(yield* this.upperAtom())?.groups;
    if (!item) {
      throw new ParseError("Expected FLAGS");
    }
    yield* this.sp();
    let flags: StoreFlag[];
    if (yield* this.isNext(OPEN)) {
      flags = yield* this.flagList();
    } else {
      const bare = [yield* this.flag()];
      while (yield* this.skip(SP)) {
        bare.push(yield* this.flag());
      }
      flags = bare.filter((flag) => flag !== null);
    }
    let operation: "replace" | "add" | "remove" = "replace";
    if (item.op === "+") {
      operation = "add";
    } else if (item.op === "-") {
      operation = "remove";
    }
    return {
      flags,
      name: "STORE",
      operation,
      set,
      silent: item.silent !== undefined,
      tag,
      uid,
      unchangedSince,
    };
  }
}
