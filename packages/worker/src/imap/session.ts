// One IMAP connection (ADR 0034): the state machine over packages/imap's parser and writer, the
// MSN map, the session meter and limits. Every store read and write is one `imap()` op on the
// Account; bodies come from R2 here. Commands run strictly in order, and the MSN map moves only
// where RFC 9051 §7.5.1 allows: SELECT, the end of NOOP, CHECK, EXPUNGE, UID EXPUNGE and an
// APPEND to the selected Mailbox, inside IDLE, and the session's own MOVE, reported at once.
// The User's Push hub says when the selected Mailbox may have changed (`watch.ts`).
/* oxlint-disable max-classes-per-file -- the session and the errors that end its commands */
import {
  CommandParser,
  continuation,
  decodeMailboxName,
  displayFlags,
  esearchResponse,
  MAILBOX_FLAGS,
  orderedRanges,
  rangesOf,
  resolveSet,
  ResponseWriter,
  statusResponse,
  threadResponse,
  vanishedResponse,
  WRITER_PERMANENT_FLAGS,
} from "@cubby/imap";
import type {
  Command,
  EsearchResult,
  FetchItem,
  ParseEvent,
  Qresync,
  Ranges,
  ResponseCode,
  SearchKey,
  SequenceSet,
  StatusItem,
  StoreFlag,
} from "@cubby/imap";
import { SEND_ONLY, sendOnly } from "@cubby/model";
import type { Role } from "@cubby/model";
import { FETCH_META_PAGE, objectId, roleLetters } from "@cubby/store";
import type {
  Expunged,
  FetchExtras,
  FlagPatch,
  MailboxDelta,
  MailboxImapState,
  MailboxUids,
  MessageField,
  MessageFields,
  MessageMeta,
} from "@cubby/store";

import { blobAccess } from "../account/blobs";
import type { AccountRpc, InternalContext, VerifiedCaller } from "../contracts";
import { accountContext, personalAccount } from "../http/jmap";
import type { SharedDeps } from "../mail-session/deps";
import { attemptLogin } from "../mail-session/login";
import { closeConnection, faultOf } from "../mail-session/session";
import type { MailTransport } from "../mail-session/transport";
import { errorStatus } from "../status-error";
import {
  aclChange,
  aclRights,
  grantRights,
  listRights,
  ownerRights,
  shareless,
  storage,
} from "./acl";
import { InflatingReader, sessionDeflate } from "./compress";
import type { ZlibPump } from "./compress";
import {
  BinaryRefusedError,
  checkBinary,
  fetchItems,
  fetchMessages,
} from "./fetch";
import type { FetchHost } from "./fetch";
import { plainCredentials } from "./login";
import {
  accountOf,
  accountPrefixes,
  canonicalName,
  DELIMITER,
  listAttributes,
  listMailboxes,
  listMatches,
  netUnicode,
  OTHER_USERS,
  patternTest,
  SHARED_FOLDERS,
} from "./mailboxes";
import type { AccountName, Listed, ListMatch } from "./mailboxes";
import {
  accountMap,
  goneFrom,
  lowerBound,
  mapFits,
  msnRanges,
  msnTargets,
  nextMap,
  uidTargets,
  vanishedWithin,
} from "./msn-map";
import type { Target } from "./msn-map";
import { IMAP_CONTRACT, imapWrites, opLacks } from "./ops";
import type {
  CopyInMessage,
  ImapAnswer,
  ImapMailbox,
  ImapOp,
  Refusal,
} from "./ops";
import { mailboxSearchKey } from "./search";
import { sortFields, sortOrder } from "./sort";
import { THREAD_FIELDS, threadsOf } from "./thread";
import { HubWatch } from "./watch";
import type { WatchChange } from "./watch";

/** What a session needs from the Worker; tests and the perf suite pass their own. */
export interface SessionDeps extends SharedDeps {
  /** The Account's stub; `attempt` runs for every attempt it sends, hedges, retries and redirects too. */
  account: (
    caller: VerifiedCaller,
    accountId: string,
    attempt: () => void
  ) => Pick<AccountRpc, "imap">;
  bucket: R2Bucket;
  /** APPENDLIMIT: `maxSizeUpload`, at most 25 MiB (`MAX_STREAMED`). */
  appendLimit: number;
  /** The Worker's `limits.subrequests`, which the session meter renews before. */
  subrequests: number;
  /** The names of the Accounts the caller reaches beside their own (`imapAccountNames`). */
  accountNames: (caller: VerifiedCaller) => Promise<AccountName[]>;
  /** The Principals the caller may see, whose identifiers GETACL prints (`listPrincipals`). */
  principals: (
    caller: VerifiedCaller
  ) => Promise<{ id: string; email: string }[]>;
  /** The Principal and User a SETACL's identifier names, of those the caller may see (`aclTarget`). */
  aclTarget: (
    caller: VerifiedCaller,
    identifier: string
  ) => Promise<{ principalId: string; userId: string } | null>;
  /** Who holds a Grant on an Account, whom GETACL lists with their Role's rights (`grantHolders`). */
  grantHolders: (
    accountId: string
  ) => Promise<
    { id: string | null; principalId: string; email: string; role: Role }[]
  >;
  /** The bytes of MSN maps every session of the isolate may hold (`ISOLATE_MAP_BYTES`). */
  mapBudget: number;
  /**
   * Opens a watch on the caller's Push hub (`/imap/watch`); without one, an IDLE polls. Tests
   * pass their own socket.
   */
  watch?: (caller: VerifiedCaller) => Promise<WebSocket | null>;
  /** IDLE's clocks; `IDLE_TIMERS` unless a test shortens them. */
  idle?: IdleTimers;
}

/** Before authentication a connection has this long to log in. */
const PRE_AUTH_MS = 60_000;
/** RFC 9051 §5.4's autologout floor: 30 minutes without a command. */
const AUTOLOGOUT_MS = 30 * 60_000;

/** IDLE's clocks, in milliseconds (ADR 0034). */
export interface IdleTimers {
  /** `* OK Still here` and a ping to the hub, for NAT and the edge's idle timeout. */
  keepalive: number;
  /** The credential and `imap.enabled` checked again: the hub's hourly check is too slow (D1). */
  revalidate: number;
  /** A delta while the hub watch is down. */
  poll: number;
  /** No byte from the client this long ends the IDLE with BYE; clients renew it every 29 minutes. */
  timeout: number;
}

/** When each of IDLE's clocks is next due, and when the client last sent a byte. */
interface IdleDue {
  heard: number;
  keepalive: number;
  poll: number;
  revalidate: number;
}

const IDLE_TIMERS: IdleTimers = {
  keepalive: 120_000,
  poll: 60_000,
  revalidate: 60_000,
  timeout: AUTOLOGOUT_MS,
};
/** Failed logins on one connection before it closes. */
const MAX_FAILURES = 3;
/** The session renews at a command boundary past this share of the subrequest cap. */
const RENEW_AT = 0.9;
/** Mid-command, past this share it ends at once rather than reach the cap. */
const HARD_AT = 0.98;
/** The UIDVALIDITY a 32-bit field can carry; a change id past it is refused (ADR 0035). */
const MAX_UID_VALIDITY = 4_294_967_295;
/** Calls a cross-Account MOVE's source removal gets before its NO: removing twice is harmless. */
const MOVE_OUT_ATTEMPTS = 3;

const CAPABILITIES = [
  "IMAP4rev1",
  "IMAP4rev2",
  "LITERAL+",
  "ID",
  "ENABLE",
  "NAMESPACE",
  "UNSELECT",
  "CONDSTORE",
  "QRESYNC",
  "LIST-EXTENDED",
  "LIST-STATUS",
  "SPECIAL-USE",
  "CHILDREN",
  "STATUS=SIZE",
  "OBJECTID",
  "PREVIEW",
  "ESEARCH",
  "SORT",
  "SORT=DISPLAY",
  "ESORT",
  "THREAD=ORDEREDSUBJECT",
  "THREAD=REFERENCES",
  "UIDPLUS",
  "MOVE",
  "IDLE",
  "ACL",
  "RIGHTS=texk",
  "QUOTA",
  "QUOTA=RES-STORAGE",
];

/** Why a write ended the session: it failed without a definite answer (ADR 0034). */
const WRITE_UNKNOWN = "Write outcome unknown";

/** Each refusal of a write as its NO; a missing Mailbox is the caller's code (`[TRYCREATE]` for a target). */
const REFUSALS: Readonly<
  Record<Exclude<Refusal, "nonexistent">, [ResponseCode["code"], string]>
> = {
  alreadyExists: ["ALREADYEXISTS", "Mailbox already exists"],
  cannot: ["CANNOT", "Not possible"],
  hasChildren: ["HASCHILDREN", "Mailbox has children"],
  invalid: ["CANNOT", "Not accepted"],
  limit: ["LIMIT", "Too many share changes today"],
  noPerm: ["NOPERM", "Permission denied"],
  noTarget: ["TRYCREATE", "No such mailbox"],
  overQuota: ["OVERQUOTA", "Over quota"],
  retry: ["UNAVAILABLE", "Try again"],
  rights: [
    "CANNOT",
    "A share holds l and r, and t and e, together, and never p or a",
  ],
  shareCap: ["LIMIT", "Too many shares"],
  tooLarge: ["TOOBIG", "Message too large"],
};

/** Whether a FETCH item reads a body without PEEK, which sets `\Seen` (RFC 9051 §6.4.5). */
const setsSeen = (item: FetchItem): boolean =>
  ((item.kind === "BODY[]" || item.kind === "BINARY") && !item.peek) ||
  item.kind === "RFC822" ||
  item.kind === "RFC822.TEXT";

/** A STORE's or APPEND's flags as the store's patch. */
const flagPatch = (
  flags: readonly StoreFlag[],
  mode: FlagPatch["mode"]
): FlagPatch => ({
  deleted: flags.some((f) => "deleted" in f),
  keywords: flags.flatMap((f) => ("keyword" in f ? [f.keyword] : [])),
  mode,
});

/** A name as CREATE and RENAME take it: INBOX in any case, without a trailing delimiter (RFC 9051 §6.3.4). */
const newName = (name: string): string =>
  canonicalName(name).replace(/\/+$/u, "");

/** Ends the session with `* BYE [code] text`, before anything else is written. */
class EndSessionError extends Error {
  override readonly name = "EndSessionError";
  readonly code: ResponseCode["code"] | null;
  constructor(text: string, code: ResponseCode["code"] | null = "UNAVAILABLE") {
    super(text);
    this.code = code;
  }
}

/** The Account did not answer a read: the command is answered `NO [UNAVAILABLE]`. */
class UnansweredError extends Error {
  override readonly name = "UnansweredError";
  /** The status of a refusal the Account raised, as 403 for a caller it no longer serves. */
  readonly status: number | null;
  constructor(status: number | null = null) {
    super("Unanswered");
    this.status = status;
  }
}

/** How many Accounts a namespace read lists at once. */
const LIST_CONCURRENCY = 6;

/** A command the client got wrong: answered `BAD`. */
class BadCommandError extends Error {
  override readonly name = "BadCommandError";
}

type State = "notAuthenticated" | "authenticated" | "selected" | "logout";

type Of<N extends Command["name"]> = Command & { name: N };

/** A command's handler: whether it wrote its own tagged answer, else OK follows. */
type Handler = (command: Command) => boolean | Promise<boolean>;

interface Selected {
  accountId: string;
  mailboxId: string;
  readOnly: boolean;
  /** The caller's RFC 4314 letters on it: CLOSE expunges only with `e`. */
  letters: string;
  uidValidity: number;
  uidNext: number;
  /** The highest MODSEQ whose changes this session has reported or absorbed. */
  knownModseq: number;
  /** The MSN map: UIDs ascending, MSN = index + 1. */
  uids: Uint32Array;
  /** The FLAGS list the client was sent, by lowercased flag: SELECT's, then each new Keyword. */
  flags: Map<string, string>;
  /** SEARCHRES's `$` (RFC 9051 §6.4.4.1): the UIDs the last SEARCH with SAVE saved. */
  saved: Ranges;
  /**
   * The MODSEQ each of the session's own STOREs answered with FLAGS since the last sync point, by
   * UID: the delta lists those messages again, and FLAGS already sent at that MODSEQ are not
   * reported twice (ADR 0035).
   */
  sent: Map<number, number>;
}

const ANY_STATE = new Set(["CAPABILITY", "NOOP", "LOGOUT", "ID"]);
const NOT_AUTHENTICATED = new Set(["LOGIN", "AUTHENTICATE"]);
const SELECTED_ONLY = new Set([
  "CHECK",
  "CLOSE",
  "UNSELECT",
  "EXPUNGE",
  "SEARCH",
  "SORT",
  "THREAD",
  "FETCH",
  "STORE",
  "COPY",
  "MOVE",
]);

/** Whether a command is valid in a state (RFC 9051 §6). */
const validIn = (name: string, state: State): boolean => {
  if (ANY_STATE.has(name)) {
    return true;
  }
  if (NOT_AUTHENTICATED.has(name)) {
    return state === "notAuthenticated";
  }
  if (SELECTED_ONLY.has(name)) {
    return state === "selected";
  }
  return state === "authenticated" || state === "selected";
};

type SelectAnswer = MailboxUids & { delta: MailboxDelta | null };

/** Why a SELECT is refused, as a response code and text; null when it is not. */
const selectRefusal = (
  answer: ImapAnswer<"select"> | null,
  mapBudget: number
): [ResponseCode["code"], string] | null => {
  if (answer === null || "missing" in answer) {
    return ["NONEXISTENT", "No such mailbox"];
  }
  if (answer.uidValidity > MAX_UID_VALIDITY) {
    return ["SERVERBUG", "UIDVALIDITY out of range"];
  }
  return mapFits(answer.uids.byteLength, mapBudget)
    ? null
    : ["LIMIT", "Server busy, try again"];
};

/**
 * Whether a FETCH marks what it reads `\Seen`: a body read without PEEK, never in EXAMINE, nor
 * without `s` (RFC 4314 §4).
 */
const marksSeen = (selected: Selected, items: readonly FetchItem[]): boolean =>
  !selected.readOnly && selected.letters.includes("s") && items.some(setsSeen);

/** The letter each flag needs (RFC 4314 §4): `\Seen` `s`, `\Deleted` `t`, any other `w`. */
const FLAG_LETTER: Readonly<Record<string, string>> = {
  "\\Deleted": "t",
  "\\Seen": "s",
};

/**
 * PERMANENTFLAGS: the flags the letters write (RFC 3501 §7.1), so `\Seen` alone for a reader and
 * every flag for a member; none read-only.
 */
const permanentFlags = (
  readOnly: boolean,
  letters: string
): readonly string[] =>
  readOnly
    ? []
    : WRITER_PERMANENT_FLAGS.filter((flag) =>
        letters.includes(FLAG_LETTER[flag] ?? "w")
      );

/** Whether a SEARCH names MODSEQ, a CONDSTORE-enabling key (RFC 7162 §3.1). */
const usesModseq = (key: SearchKey): boolean => {
  switch (key.kind) {
    case "MODSEQ": {
      return true;
    }
    case "NOT": {
      return usesModseq(key.key);
    }
    case "OR": {
      return usesModseq(key.left) || usesModseq(key.right);
    }
    case "AND": {
      return key.keys.some(usesModseq);
    }
    default: {
      return false;
    }
  }
};

/** The largest MODSEQ, without spreading what may be 100k values into arguments. */
const highest = (modseqs: readonly number[]): number => {
  let max = 0;
  for (const m of modseqs) {
    max = Math.max(max, m);
  }
  return max;
};

/**
 * ESEARCH's MODSEQ (RFC 4731 §3.2): of the message MIN or MAX returns when it asks for one alone,
 * the higher of the two for MIN and MAX alone, else the highest of the matches.
 */
const esearchModseq = (
  asked: readonly string[],
  modseqs: readonly number[]
): number => {
  if (asked.includes("ALL") || asked.includes("COUNT")) {
    return highest(modseqs);
  }
  const min = asked.includes("MIN") ? (modseqs[0] as number) : 0;
  const max = asked.includes("MAX") ? (modseqs.at(-1) as number) : 0;
  return Math.max(min, max);
};

/**
 * MIN, MAX and MODSEQ, which only a search with matches answers. SAVE alone under IMAP4rev1 returns
 * no message, so it has no MODSEQ: a mod-sequence is never 0 (RFC 7162 §7).
 */
const extremes = (
  asked: readonly string[],
  numbers: readonly number[],
  modseqs: readonly number[] | null
): Partial<EsearchResult> => {
  const modseq = modseqs === null ? 0 : esearchModseq(asked, modseqs);
  return {
    ...(asked.includes("MIN") ? { min: numbers[0] as number } : {}),
    ...(asked.includes("MAX") ? { max: numbers.at(-1) as number } : {}),
    ...(modseq > 0 ? { modseq } : {}),
  };
};

/**
 * ESEARCH's answer of what RETURN asks (RFC 4731 §3.1): `RETURN ()` is ALL. A SORT's `numbers` are
 * in its order, so MIN and MAX are its first and last and ALL keeps the order (RFC 5267 §3.1).
 */
const esearchOf = (
  command: Of<"SEARCH" | "SORT">,
  numbers: readonly number[],
  modseqs: readonly number[] | null
): EsearchResult => {
  const asked: readonly string[] = command.returns?.length
    ? command.returns
    : ["ALL"];
  const all = command.name === "SORT" ? orderedRanges : rangesOf;
  return {
    tag: command.tag,
    uid: command.uid,
    ...(asked.includes("COUNT") ? { count: numbers.length } : {}),
    ...(asked.includes("ALL") ? { all: all(numbers) } : {}),
    ...(numbers.length > 0 ? extremes(asked, numbers, modseqs) : {}),
  };
};

/**
 * What SAVE keeps of a search's matched UIDs, ascending (RFC 9051 §6.4.4.1): all of them, but only
 * the MIN's and MAX's messages when those are asked without ALL or COUNT.
 */
const savedOf = (asked: readonly string[], uids: readonly number[]): Ranges => {
  if (uids.length === 0) {
    return [];
  }
  const ends = asked.includes("ALL") || asked.includes("COUNT") ? [] : uids;
  const min = asked.includes("MIN") ? ends.slice(0, 1) : [];
  const max = asked.includes("MAX") ? ends.slice(-1) : [];
  const kept = min.length + max.length > 0 ? [...min, ...max] : uids;
  return rangesOf([...new Set(kept)]);
};

/** The charsets SEARCH takes, as `[BADCHARSET]` names them (RFC 9051 §6.4.4). */
// oxlint-disable-next-line unicorn/text-encoding-identifier-case -- IMAP names charsets in upper case
const SEARCH_CHARSETS = ["US-ASCII", "UTF-8"];

/** What a promise gives, or null when it fails or there is none. */
const settled = async <T>(
  promise: Promise<T> | undefined
): Promise<T | true | null> => {
  try {
    return (await promise) ?? true;
  } catch {
    return null;
  }
};

/**
 * A name level as given: decoded from modified UTF-7, or under IMAP4rev2 (`utf8`) taken as it is if
 * it is Net-Unicode, refused rather than normalized otherwise (N7); null when refused.
 */
const levelOf = (level: string, utf8: boolean): string | null => {
  if (!utf8) {
    return decodeMailboxName(level);
  }
  return netUnicode(level) ? level : null;
};

/** The deepest listed name the first levels of `parts` make, and how many levels it takes. */
const deepestListed = (
  names: readonly Listed[],
  parts: readonly string[]
): { at: number; parent: Listed | undefined } => {
  for (let at = parts.length - 1; at > 0; at -= 1) {
    const path = parts.slice(0, at).join(DELIMITER);
    const parent = names.find((m) => m.name === path);
    if (parent) {
      return { at, parent };
    }
  }
  return { at: 0, parent: undefined };
};

/**
 * Where a new name goes: in the Account of the deepest existing Mailbox or Account level its levels
 * name, under that Mailbox, the rest made as levels (RFC 9051 §6.3.4), each decoded from modified
 * UTF-7, or taken as it is once IMAP4rev2 is on (`utf8`); in the Personal Account when none. Null
 * under a namespace's own level, which is no Account's. BAD for a level that is not modified UTF-7,
 * or empty.
 */
const placeOf = (
  names: readonly Listed[],
  name: string,
  personal: string,
  utf8: boolean
): { accountId: string; parentId: string | null; names: string[] } | null => {
  const parts = name.split(DELIMITER);
  const { at, parent } = deepestListed(names, parts);
  if (parent?.noselect === true && parent.accountId === "") {
    return null;
  }
  const levels = parts.slice(at).map((level) => levelOf(level, utf8));
  if (levels.some((level) => level === null || level === "")) {
    throw new BadCommandError("Invalid mailbox name");
  }
  if (parent === undefined) {
    return { accountId: personal, names: levels as string[], parentId: null };
  }
  return {
    accountId: parent.accountId,
    names: levels as string[],
    parentId: parent.noselect ? null : parent.id,
  };
};

/**
 * After a page of the session's own STORE or EXPUNGE, reported as it went: when the Mailbox's
 * HIGHESTMODSEQ before it was the one the session knew, no other change came between, so the
 * session knows everything up to the write's and the next delta reads nothing of it (ADR 0034).
 * Otherwise `knownModseq` stays, and the next sync point reads the whole delta.
 */
const absorb = (
  selected: Selected,
  write: { from: number; highestModseq: number }
): void => {
  if (write.from === selected.knownModseq) {
    selected.knownModseq = write.highestModseq;
  }
};

/** The source UIDs a COPY or MOVE placed and each one's UID in the target, for COPYUID. */
interface CopiedPage {
  source: number[];
  target: number[];
  uidValidity: number;
}

/** The source UIDs a COPY or MOVE placed, each with its UID in the target. */
const placedOf = (answer: CopiedPage): CopiedPage => {
  const source: number[] = [];
  const target: number[] = [];
  for (const [i, uid] of answer.source.entries()) {
    const to = answer.target[i] ?? 0;
    if (to > 0) {
      source.push(uid);
      target.push(to);
    }
  }

  return { source, target, uidValidity: answer.uidValidity };
};

/** COPYUID (RFC 4315 §3) of what was placed; null when nothing was. */
const copyUid = (placed: CopiedPage): ResponseCode | null =>
  placed.source.length === 0
    ? null
    : {
        code: "COPYUID",
        destination: placed.target,
        source: placed.source,
        uidValidity: placed.uidValidity,
      };

/** A cross-Account COPY's or MOVE's progress over its pages. */
interface CopyRun {
  copied: CopiedPage;
  move: boolean;
}

/**
 * The Account a verified login's session holds, or why it has none. A send-only app password
 * reaches SMTP alone (ADR 0065); an authzid names a Shared Account the User holds a Grant on
 * (`sharedId`), refused alike whatever else it names (ADR 0071); without one the session is the
 * Personal Account's, or, for a password scoped to that alone, the one Shared Account it reaches by
 * Grant (ADR 0072).
 */
const sessionAccount = (
  caller: VerifiedCaller,
  authzid: string,
  sharedId: string | null
): { accountId: string; shared: boolean } | { refusal: string } => {
  if (sendOnly(caller.scope?.allow)) {
    return { refusal: SEND_ONLY };
  }
  if (authzid !== "") {
    return sharedId === null
      ? { refusal: "Not authorized to act as that account" }
      : { accountId: sharedId, shared: true };
  }
  const accountId = personalAccount(caller).personalAccountId;
  if (accountId !== undefined) {
    return { accountId, shared: false };
  }
  const [only, ...more] = caller.scope?.accountIds ?? [];
  return only !== undefined &&
    more.length === 0 &&
    caller.accounts[only]?.isShared === true &&
    caller.roles[only] !== undefined
    ? { accountId: only, shared: true }
    : {
        refusal:
          "This app password reaches neither the Personal Account nor exactly one Shared Account",
      };
};

export class ImapSession implements FetchHost {
  readonly w = new ResponseWriter();
  readonly #transport: MailTransport;
  readonly #deps: SessionDeps;
  readonly #parser: CommandParser;
  readonly #reader: ReadableStreamDefaultReader<Uint8Array>;
  readonly #writer: WritableStreamDefaultWriter<Uint8Array>;
  readonly #started = Date.now();
  #state: State = "notAuthenticated";
  #login: { username: string; password: string } | null = null;
  #caller: VerifiedCaller | null = null;
  /**
   * The Personal namespace: the login's Personal Account, or the Shared Account its authzid names
   * (ADR 0071).
   */
  #accountId = "";
  /** Whether the session acts as a Shared Account, which then is its only Account (ADR 0071). */
  #actsAsShared = false;
  readonly #rpcs = new Map<string, Pick<AccountRpc, "imap">>();
  #failures = 0;
  #condstore = false;
  #qresync = false;
  /** `ENABLE IMAP4rev2` (RFC 9051 Appendix E): UTF-8 names, ESEARCH, no RECENT, BINARY, DELETED. */
  #rev2 = false;
  /** Each Account's Epoch, as its first answer gave it. */
  readonly #epochs = new Map<string, number>();
  #names: Listed[] | null = null;
  /** The names of the caller's other Accounts, at the Session state they were read in. */
  #accounts: { state: string; names: AccountName[] } | null = null;
  /**
   * Other Accounts' Mailboxes, kept while the hub watch is open and reports no Mailbox change
   * there, at the Session state they were read in.
   */
  #lists: { state: string; byAccount: Map<string, ImapMailbox[]> } | null =
    null;
  /** Mailbox changes the hub reported, so a list read across one is not kept. */
  #listMoves = 0;
  #selected: Selected | null = null;
  #client: string | null = null;
  #watch: HubWatch | null = null;
  /** Whether the selected Mailbox may have changed since the last delta, as the hub said. */
  #dirty = true;
  #idling = false;
  /** Settles the wait for input, for a change in IDLE or the end of the session. */
  #wake: (() => void) | null = null;
  /** Why the session ends at its next wait: the hub's connection cap. */
  #ending: EndSessionError | null = null;
  /** A read of the socket a wait gave up on, kept so its bytes are not lost. */
  #pending: Promise<ReadableStreamReadResult<Uint8Array>> | null = null;
  /** COMPRESS=DEFLATE's streams once it is on (RFC 4978): the client's bytes in, the session's out. */
  #inflate: InflatingReader | null = null;
  #deflate: ZlibPump | null = null;
  readonly #meter = { bytes: 0, commands: 0, subrequests: 0 };
  readonly #handlers: Record<Command["name"], Handler> = {
    AUTHENTICATE: (c) => this.#authenticate(c as Of<"AUTHENTICATE">),
    CAPABILITY: () => this.#capability(),
    CHECK: () => this.#noop(),
    CLOSE: () => this.#closeMailbox(),
    COMPRESS: (c) => this.#compress(c),
    COPY: (c) => this.#copyMove(c as Of<"COPY">),
    CREATE: (c) => this.#create(c as Of<"CREATE">),
    DELETE: (c) => this.#delete(c as Of<"DELETE">),
    DELETEACL: (c) => this.#setAcl(c as Of<"DELETEACL">),
    ENABLE: (c) => this.#enable(c as Of<"ENABLE">),
    EXAMINE: (c) => this.#select(c as Of<"EXAMINE">),
    EXPUNGE: (c) => this.#expunge(c as Of<"EXPUNGE">),
    FETCH: (c) => this.#fetch(c as Of<"FETCH">),
    GETACL: (c) => this.#getAcl(c as Of<"GETACL">),
    GETQUOTA: (c) => this.#getQuota(c as Of<"GETQUOTA">),
    GETQUOTAROOT: (c) => this.#getQuotaRoot(c as Of<"GETQUOTAROOT">),
    ID: (c) => this.#id(c as Of<"ID">),
    IDLE: (c) => this.#idle(c),
    LIST: (c) => this.#list(c as Of<"LIST">),
    LISTRIGHTS: (c) => this.#listRights(c as Of<"LISTRIGHTS">),
    LOGIN: (c) => this.#loginCommand(c as Of<"LOGIN">),
    LOGOUT: () => this.#logout(),
    LSUB: (c) => this.#lsub(c as Of<"LSUB">),
    MOVE: (c) => this.#copyMove(c as Of<"MOVE">),
    MYRIGHTS: (c) => this.#myRights(c as Of<"MYRIGHTS">),
    NAMESPACE: () => this.#namespace(),
    NOOP: () => this.#noop(),
    RENAME: (c) => this.#rename(c as Of<"RENAME">),
    SEARCH: (c) => this.#search(c as Of<"SEARCH">),
    SELECT: (c) => this.#select(c as Of<"SELECT">),
    SETACL: (c) => this.#setAcl(c as Of<"SETACL">),
    SETQUOTA: (c) => this.#setQuota(c),
    SORT: (c) => this.#sort(c as Of<"SORT">),
    STATUS: (c) => this.#status(c as Of<"STATUS">),
    STORE: (c) => this.#store(c as Of<"STORE">),
    SUBSCRIBE: (c) => this.#subscribe(c as Of<"SUBSCRIBE">),
    THREAD: (c) => this.#thread(c as Of<"THREAD">),
    UNSELECT: () => this.#unselect(),
    UNSUBSCRIBE: (c) => this.#subscribe(c as Of<"UNSUBSCRIBE">),
  };

  constructor(transport: MailTransport, deps: SessionDeps) {
    this.#transport = transport;
    this.#deps = deps;
    this.#parser = new CommandParser({ appendLimit: deps.appendLimit });
    this.#reader = transport.readable.getReader();
    this.#writer = transport.writable.getWriter();
  }

  /** Runs the connection to its end, then closes it. */
  async run(): Promise<void> {
    let reason = "logout";
    try {
      const code = {
        capabilities: this.#capabilities(),
        code: "CAPABILITY",
      } as const;
      statusResponse(this.w, null, "OK", code, "cubby IMAP ready");
      await this.flush();
      reason = await this.#loop();
    } catch (error) {
      reason = await this.#ended(error);
    } finally {
      await this.#close(reason);
    }
  }

  /** Commands until LOGOUT or the end of input; the reason for the log. */
  async #loop(): Promise<string> {
    while (this.#state !== "logout") {
      const event = this.#parser.next();
      if (event !== null) {
        // oxlint-disable-next-line no-await-in-loop -- commands run strictly in order
        await this.#handle(event);
        // oxlint-disable-next-line no-await-in-loop -- each command's responses before the next
        await this.flush();
        // oxlint-disable-next-line no-await-in-loop -- input is read only when the parser needs it
      } else if (!(await this.#read())) {
        return "closed";
      }
    }
    return "logout";
  }

  async #close(reason: string): Promise<void> {
    this.#watch?.close();
    this.#inflate?.close();
    this.#deflate?.close();
    this.#deselect();
    this.#deps.log({
      bytes: this.#meter.bytes,
      client: this.#client,
      commands: this.#meter.commands,
      accountId: this.#accountId === "" ? null : this.#accountId,
      outcome: "imapSession",
      reason,
      sessionId: this.#deps.sessionId,
      source: this.#transport.source,
      subrequests: this.#meter.subrequests,
      userId: this.#caller?.userId ?? null,
    });
    await closeConnection(this.#writer, this.#transport);
  }

  /** Answers the error that ended the session with BYE when it can; the reason for the log. */
  async #ended(error: unknown): Promise<string> {
    if (!(error instanceof EndSessionError)) {
      this.#deps.log({
        ...faultOf(error),
        outcome: "imapFault",
        sessionId: this.#deps.sessionId,
      });
    }
    const bye =
      error instanceof EndSessionError
        ? error
        : new EndSessionError("Internal error", "SERVERBUG");
    try {
      this.w.take();
      const code =
        bye.code === null ? null : ({ code: bye.code } as ResponseCode);
      statusResponse(this.w, null, "BYE", code, bye.message);
      await this.flush();
    } catch {
      // The peer is gone.
    }
    return bye.message;
  }

  /** Reads one chunk into the parser; false at the end of input. */
  async #read(): Promise<boolean> {
    const deadline =
      this.#state === "notAuthenticated"
        ? Math.max(0, this.#started + PRE_AUTH_MS - Date.now())
        : AUTOLOGOUT_MS;
    const got = await this.#wait(deadline);
    if (got === "timer") {
      throw new EndSessionError("Autologout", null);
    }
    return got !== "end";
  }

  /**
   * Waits up to `ms` for input, which goes to the parser, or a wake; a read the wait gave up on is
   * kept for the next. Throws the session's end once the hub has closed its watch for the cap.
   */
  async #wait(ms: number): Promise<"read" | "end" | "timer" | "wake"> {
    if (this.#ending) {
      throw this.#ending;
    }
    this.#pending ??= this.#input();
    let timer: ReturnType<typeof setTimeout> | undefined;
    // oxlint-disable-next-line promise/avoid-new -- settled by the timer
    const timeout = new Promise<"timer">((resolve) => {
      timer = setTimeout(() => resolve("timer"), ms);
    });
    // oxlint-disable-next-line promise/avoid-new -- settled by a wake
    const woken = new Promise<"wake">((resolve) => {
      this.#wake = () => resolve("wake");
    });
    try {
      const got = await Promise.race([this.#pending, timeout, woken]);
      if (this.#ending) {
        throw this.#ending;
      }
      if (got === "timer" || got === "wake") {
        return got;
      }
      this.#pending = null;
      if (got.done) {
        return "end";
      }
      this.#parser.push(got.value);
      return "read";
    } finally {
      clearTimeout(timer);
      this.#wake = null;
    }
  }

  /** The client's next bytes, inflated once COMPRESS is on; a corrupt stream ends the session. */
  async #input(): Promise<ReadableStreamReadResult<Uint8Array>> {
    if (this.#inflate === null) {
      return this.#reader.read();
    }
    try {
      return await this.#inflate.read();
    } catch {
      throw new EndSessionError("Invalid compressed data", "CLIENTBUG");
    }
  }

  /** Sends what the writer holds: a response batch, which ends a deflate block once COMPRESS is on. */
  async flush(): Promise<void> {
    const bytes = this.w.take();
    if (bytes.length > 0) {
      this.#meter.bytes += bytes.length;
      await this.#send(bytes, true);
    }
  }

  /** Writes `bytes` to the client, deflated once COMPRESS is on; `end` sync-flushes the deflate. */
  async #send(bytes: Uint8Array, end: boolean): Promise<void> {
    const deflate = this.#deflate;
    if (deflate === null) {
      await this.#writer.write(bytes);
      return;
    }
    deflate.write(bytes, end);
    for (
      let out = await deflate.next();
      out !== null;
      // oxlint-disable-next-line no-await-in-loop -- the deflate's output in order
      out = await deflate.next()
    ) {
      // oxlint-disable-next-line no-await-in-loop -- backpressure: one chunk at a time
      await this.#writer.write(out);
    }
  }

  async pipe(body: ReadableStream<Uint8Array>, length: number): Promise<void> {
    let sent = 0;
    const reader = body.getReader();
    try {
      while (sent < length) {
        // oxlint-disable-next-line no-await-in-loop -- a stream is read chunk by chunk
        const { done, value } = await reader.read();
        if (done) {
          break;
        }
        const chunk = value.subarray(0, length - sent);
        sent += chunk.length;
        this.#meter.bytes += chunk.length;
        // oxlint-disable-next-line no-await-in-loop -- backpressure: one chunk at a time
        await this.#send(chunk, false);
      }
    } catch {
      // R2 broke off mid-body: the literal cannot be finished.
      throw new EndSessionError("Message unavailable");
    } finally {
      await reader.cancel().catch(() => {
        // Read to its end already.
      });
    }
    if (sent < length) {
      // The literal promised more bytes than the object held: the stream cannot be resynced.
      throw new EndSessionError("Message unavailable");
    }
    if (this.#deflate !== null) {
      await this.#send(new Uint8Array(), true);
    }
  }

  // ---------------------------------------------------------------- meter and RPC

  /** Counts subrequests; past the hard share of the cap the session ends at once. */
  #spend(n: number): void {
    this.#meter.subrequests += n;
    if (this.#meter.subrequests > this.#deps.subrequests * HARD_AT) {
      throw new EndSessionError("Session renewal");
    }
  }

  /** Each attempt the Account's stub sends, hedges, retries and redirects included. */
  readonly #attempt = (): void => {
    this.#meter.subrequests += 1;
  };

  #context(accountId: string): InternalContext {
    const caller = this.#caller as VerifiedCaller;
    const base: InternalContext = {
      marker: this.#deps.marker,
      requestId: `${this.#deps.sessionId}:${this.#meter.commands}`,
      role: null,
      userId: caller.userId,
    };
    return { ...accountContext(base, caller, accountId), via: "imap" };
  }

  /** The Account's stub, made at its first op. */
  #rpcOf(accountId: string): Pick<AccountRpc, "imap"> {
    let rpc = this.#rpcs.get(accountId);
    if (rpc === undefined) {
      rpc = this.#deps.account(
        this.#caller as VerifiedCaller,
        accountId,
        this.#attempt
      );
      this.#rpcs.set(accountId, rpc);
    }
    return rpc;
  }

  /**
   * One op on an Account, the selected Mailbox's unless named. A stale contract or a moved Epoch
   * or UIDVALIDITY ends the session (ADR 0034); a read the Account did not answer fails the
   * command; a write that fails without a definite answer ends the session, since whether it
   * happened is unknown.
   */
  async #op<O extends ImapOp["op"]>(
    op: Omit<Extract<ImapOp, { op: O }>, "contract">,
    accountId = this.#selected?.accountId ?? this.#accountId
  ): Promise<ImapAnswer<O>> {
    // A restricted app password is refused what its Permissions do not allow before the call, as
    // the Account refuses it again (ADR 0065).
    if (opLacks((this.#caller as VerifiedCaller).scope?.allow, op.op)) {
      return { epoch: 0, refused: "noPerm" } as ImapAnswer<O>;
    }
    this.#spend(0);
    let result: unknown;
    try {
      result = await this.#rpcOf(accountId).imap(this.#context(accountId), {
        ...op,
        contract: IMAP_CONTRACT,
      } as ImapOp);
    } catch (error) {
      throw this.#failed(op.op, error);
    }
    if ((result as { stale?: boolean }).stale === true) {
      throw new EndSessionError("Server updated");
    }
    const answer = result as ImapAnswer<O> & { epoch: number };
    this.#checkEpoch(accountId, answer.epoch);
    // A COPY or MOVE answers the target's UIDVALIDITY beside the source's state.
    const state = "sourceState" in answer ? answer.sourceState : answer;
    if ("mailboxId" in op && "uidValidity" in state) {
      this.#checkUidValidity(
        accountId,
        op.mailboxId as string,
        state.uidValidity
      );
    }
    return answer;
  }

  /** What a failed op ends: the session for a write, else the command. */
  #failed(op: string, error: unknown): Error {
    // The runtime refused a subrequest past the invocation's cap: renew rather than fail.
    if (
      error instanceof Error &&
      /too many subrequests/iu.test(error.message)
    ) {
      return new EndSessionError("Session renewal");
    }
    // A StatusError is a refusal the Account raised before any work (disabled, moving): definite.
    if (imapWrites({ op }) && errorStatus(error) === null) {
      return new EndSessionError(WRITE_UNKNOWN);
    }
    this.#deps.log({
      ...faultOf(error),
      op,
      outcome: "imapReadFailed",
      sessionId: this.#deps.sessionId,
    });
    return new UnansweredError(errorStatus(error));
  }

  #checkEpoch(accountId: string, epoch: number): void {
    const known = this.#epochs.get(accountId);
    if (known === undefined) {
      this.#epochs.set(accountId, epoch);
    } else if (epoch !== known) {
      throw new EndSessionError("Account restored");
    }
  }

  /** A Restore raised the selected Mailbox's UIDVALIDITY: its UIDs mean other messages now. */
  #checkUidValidity(
    accountId: string,
    mailboxId: string,
    uidValidity: number
  ): void {
    const selected = this.#selected;
    if (
      selected?.accountId === accountId &&
      selected.mailboxId === mailboxId &&
      uidValidity !== selected.uidValidity
    ) {
      throw new EndSessionError("Mailbox reset");
    }
  }

  async fetchMeta(
    uids: number[],
    extras: FetchExtras
  ): Promise<{ page: MessageMeta[]; more: boolean }> {
    const selected = this.#selected as Selected;
    const answer = await this.#op<"fetchMeta">({
      extras,
      mailboxId: selected.mailboxId,
      op: "fetchMeta",
      uids,
    });
    return "missing" in answer ? { more: false, page: [] } : answer;
  }

  putStructure(fills: { emailId: string; json: string }[]): Promise<void> {
    return this.#doneAgainLater("imapPutStructureFailed", () =>
      this.#op<"putStructure">({ fills, op: "putStructure" })
    );
  }

  /**
   * A write idempotent in effect, `putStructure` and `seen`: one whose outcome is unknown is
   * logged, not the end of the session, since the next FETCH of the message does it again (ADR
   * 0034).
   */
  async #doneAgainLater(
    outcome: string,
    write: () => Promise<unknown>
  ): Promise<void> {
    try {
      await write();
    } catch (error) {
      const unknown =
        error instanceof EndSessionError && error.message === WRITE_UNKNOWN;
      if (!(unknown || error instanceof UnansweredError)) {
        throw error;
      }
      this.#deps.log({ outcome, sessionId: this.#deps.sessionId });
    }
  }

  async read(
    blobHash: string,
    range?: { offset: number; length: number }
  ): Promise<R2ObjectBody | null> {
    this.#spend(1);
    const key = `acct/${(this.#selected as Selected).accountId}/${blobHash}`;
    try {
      return await this.#deps.bucket.get(key, range ? { range } : undefined);
    } catch {
      // Mid-FETCH, a response is already open: the session ends rather than break the stream.
      throw new EndSessionError("Message unavailable");
    }
  }

  objectId(kind: "Email" | "Thread" | "Mailbox", id: string): string {
    return this.#objectIdIn(
      this.#selected?.accountId ?? this.#accountId,
      kind,
      id
    );
  }

  #objectIdIn(
    accountId: string,
    kind: "Email" | "Thread" | "Mailbox",
    id: string
  ): string {
    const epoch = this.#epochs.get(accountId) ?? 0;
    return objectId({ epoch, id: accountId }, kind, id);
  }

  /**
   * A FLAGS response before a message shows a Keyword the session's FLAGS list lacks: clients keep
   * the list (RFC 9051 §7.3.5), and SELECT's names only the system flags and the display table.
   */
  announce(flags: readonly string[]): void {
    const known = this.#selected?.flags;
    if (known === undefined || flags.every((f) => known.has(f.toLowerCase()))) {
      return;
    }
    for (const f of flags) {
      known.set(f.toLowerCase(), f);
    }
    this.w
      .untagged()
      .atom("FLAGS")
      .atoms([...known.values()])
      .end();
  }

  // ---------------------------------------------------------------- dispatch

  async #handle(event: ParseEvent): Promise<void> {
    switch (event.kind) {
      case "command": {
        await this.#command(event.command);
        return;
      }
      case "continue": {
        continuation(this.w, "Ready");
        return;
      }
      case "append": {
        await this.#append(event);
        return;
      }
      case "authenticateResponse": {
        await this.#authenticateResponse(event.tag, event.response);
        return;
      }
      case "bad": {
        const code = event.code === null ? null : { code: event.code };
        statusResponse(this.w, event.tag, "BAD", code, event.text);
        this.#state = event.close ? "logout" : this.#state;
        return;
      }
      case "bye": {
        throw new EndSessionError(event.text, "TOOBIG");
      }
      default:
      // `appendData`, `appendDone` and `done` follow only an APPEND or IDLE the session took.
    }
  }

  async #command(command: Command): Promise<void> {
    this.#meter.commands += 1;
    const { name, tag } = command;
    if (!validIn(name, this.#state)) {
      statusResponse(
        this.w,
        tag,
        "BAD",
        null,
        `${name} is not valid in this state`
      );
      return;
    }
    if (this.#state !== "notAuthenticated") {
      await this.#revalidate();
    }
    try {
      const answered = await this.#handlers[name](command);
      if (!answered) {
        statusResponse(this.w, tag, "OK", null, `${name} completed`);
      }
    } catch (error) {
      this.#refused(tag, error);
    }
  }

  /** A command's failure as its tagged answer, or the end of the session. */
  #refused(tag: string, error: unknown): void {
    if (error instanceof UnansweredError) {
      this.w.take();
      statusResponse(this.w, tag, "NO", { code: "UNAVAILABLE" }, "Try again");
    } else if (error instanceof BadCommandError) {
      this.w.take();
      statusResponse(this.w, tag, "BAD", null, error.message);
    } else {
      throw error;
    }
  }

  /**
   * Renews the session past its share of the subrequest cap, ends it once the Operator turns IMAP
   * off, and checks the credential through the 60 s cache before every command (ADR 0034).
   * A Directory that does not answer ends the session as unavailable, not as a server bug.
   */
  async #revalidate(): Promise<void> {
    if (this.#meter.subrequests > this.#deps.subrequests * RENEW_AT) {
      throw new EndSessionError("Session renewal");
    }
    const login = this.#login as { username: string; password: string };
    this.#spend(2);
    let checked: [boolean, VerifiedCaller | null];
    try {
      checked = await Promise.all([
        this.#deps.enabled(),
        this.#deps.verify(login.username, login.password),
      ]);
    } catch {
      throw new EndSessionError("Try again later");
    }
    const [enabled, caller] = checked;
    if (!enabled) {
      throw new EndSessionError("IMAP is not enabled");
    }
    if (caller === null || caller.userId !== this.#caller?.userId) {
      throw new EndSessionError("Credential revoked", null);
    }
    this.#reached(caller);
  }

  /**
   * Takes the caller a revalidation read: the namespace map is read again once their Grants or
   * shares moved, and a Grant or the shares on the selected Mailbox's Account revoked end the
   * session (ADR 0034).
   */
  #reached(caller: VerifiedCaller): void {
    if (caller.sessionState !== this.#caller?.sessionState) {
      this.#names = null;
    }
    this.#caller = caller;
    const account = this.#selected?.accountId ?? this.#accountId;
    const revoked = this.#actsAsShared
      ? caller.roles[this.#accountId] === undefined
      : account !== this.#accountId && !this.#others().includes(account);
    if (revoked) {
      throw new EndSessionError("Access revoked", null);
    }
  }

  // ---------------------------------------------------------------- any state

  #capabilities(): string[] {
    if (this.#state !== "notAuthenticated") {
      return [
        ...CAPABILITIES,
        `APPENDLIMIT=${this.#deps.appendLimit}`,
        "COMPRESS=DEFLATE",
      ];
    }
    // No plaintext logins (docs/imap-conformance.md X3): without TLS no AUTH= and LOGINDISABLED.
    return this.#transport.secure
      ? [...CAPABILITIES, "SASL-IR", "AUTH=PLAIN"]
      : [...CAPABILITIES, "LOGINDISABLED"];
  }

  #capability(): boolean {
    this.w.untagged().atom("CAPABILITY");
    for (const c of this.#capabilities()) {
      this.w.atom(c);
    }
    this.w.end();
    return false;
  }

  async #noop(): Promise<boolean> {
    if (this.#selected !== null) {
      await this.#sync();
    }
    return false;
  }

  /**
   * COMPRESS DEFLATE (RFC 4978 §3): the tagged OK goes out as it is, and everything after its CRLF
   * is deflated, a sync flush ending each response batch. What the client sent behind the command
   * is already compressed, so the parser's queue is inflated with the rest of its input.
   */
  async #compress(command: Command): Promise<boolean> {
    if (this.#deflate !== null) {
      const code = { code: "COMPRESSIONACTIVE" } as const;
      statusResponse(this.w, command.tag, "NO", code, "DEFLATE is active");
      return true;
    }
    statusResponse(this.w, command.tag, "OK", null, "DEFLATE active");
    await this.flush();
    this.#deflate = sessionDeflate();
    this.#inflate = new InflatingReader(
      this.#reader,
      this.#parser.takeQueued()
    );
    return true;
  }

  #logout(): boolean {
    statusResponse(this.w, null, "BYE", null, "Logging out");
    this.#state = "logout";
    return false;
  }

  /** ID (RFC 2971): the client's name is kept for the session's log line. */
  #id(command: Of<"ID">): boolean {
    const name = command.params?.find(
      ([key]) => key.toLowerCase() === "name"
    )?.[1];
    this.#client = name ? name.replaceAll(/[^ -~]/gu, "?").slice(0, 64) : null;
    this.w.untagged().atom("ID").open().string("name").string("cubby");
    this.w.close().end();
    return false;
  }

  /**
   * CONDSTORE on for a CONDSTORE-enabling command. The first one with a Mailbox selected answers
   * its HIGHESTMODSEQ (RFC 7162 §3.1), the highest the session has reported.
   */
  #enableCondstore(enabling: boolean): void {
    if (!enabling || this.#condstore) {
      return;
    }
    this.#condstore = true;
    if (this.#selected !== null) {
      const code = {
        code: "HIGHESTMODSEQ",
        value: this.#selected.knownModseq,
      } as const;
      statusResponse(this.w, null, "OK", code, "Highest");
    }
  }

  /**
   * ENABLE (RFC 9051 §6.3.1): CONDSTORE, QRESYNC, which implies CONDSTORE (RFC 7162 §3.2.3), and
   * IMAP4rev2, which turns UTF-8 on: quoted strings and Mailbox names from then on.
   */
  #enable(command: Of<"ENABLE">): boolean {
    if (this.#state !== "authenticated") {
      throw new BadCommandError("ENABLE is valid only before SELECT");
    }
    const asked = command.capabilities;
    const qresync = asked.includes("QRESYNC") && !this.#qresync;
    const condstore =
      (asked.includes("CONDSTORE") || qresync) && !this.#condstore;
    this.#qresync ||= qresync;
    this.#condstore ||= condstore;
    const rev2 = this.#enableRev2(asked);
    const enabled = [
      ["CONDSTORE", condstore],
      ["QRESYNC", qresync],
      ["IMAP4rev2", rev2],
    ] as const;
    this.w.untagged().atom("ENABLED");
    for (const [c] of enabled.filter(([, now]) => now)) {
      this.w.atom(c);
    }
    this.w.end();
    return false;
  }

  /**
   * IMAP4rev2 on, when asked and not yet: quoted strings and Mailbox names are UTF-8 from here, so
   * the names, rendered in modified UTF-7, are read again. Whether it was turned on now.
   */
  #enableRev2(asked: readonly string[]): boolean {
    if (this.#rev2 || !asked.includes("IMAP4REV2")) {
      return false;
    }
    this.#rev2 = true;
    this.w.utf8 = true;
    this.#names = null;
    return true;
  }

  // ---------------------------------------------------------------- authentication

  #loginCommand(command: Of<"LOGIN">): Promise<boolean> {
    return this.#loginWith(command.tag, command.user, command.password);
  }

  /** A login, as the Shared Account `authzid` names when it is not "" (ADR 0071). */
  async #loginWith(
    tag: string,
    username: string,
    password: string,
    authzid = ""
  ): Promise<boolean> {
    if (!this.#transport.secure) {
      statusResponse(
        this.w,
        tag,
        "NO",
        { code: "PRIVACYREQUIRED" },
        "TLS is required"
      );
      return true;
    }
    this.#spend(1);
    let outcome: Awaited<ReturnType<typeof attemptLogin>>;
    let sharedId: string | null = null;
    try {
      outcome = await attemptLogin(
        this.#deps.limits,
        "imap",
        this.#transport.remoteAddress,
        username,
        () => this.#deps.verify(username, password)
      );
      if (outcome.kind === "ok" && authzid !== "") {
        sharedId = await this.#sharedAccountOf(outcome.caller, authzid);
      }
    } catch {
      // The Directory or the limiter did not answer: no verdict on the credential.
      statusResponse(
        this.w,
        tag,
        "NO",
        { code: "UNAVAILABLE" },
        "Try again later"
      );
      return true;
    }
    if (outcome.kind !== "ok") {
      await this.#loginFailed(tag, outcome.kind === "limited");
      return true;
    }
    const target = sessionAccount(outcome.caller, authzid, sharedId);
    if ("refusal" in target) {
      // The password was right; this is no failed login.
      statusResponse(
        this.w,
        tag,
        "NO",
        { code: "AUTHORIZATIONFAILED" },
        target.refusal
      );
      return true;
    }
    this.#actsAsShared = target.shared;
    this.#loggedIn(tag, outcome.caller, target.accountId, {
      password,
      username,
    });
    return true;
  }

  /**
   * The Shared Account an authzid names: by its label in Shared Folders, its oldest Address, in
   * any case, when the caller holds a Grant there within their app password's scope; else null.
   */
  async #sharedAccountOf(
    caller: VerifiedCaller,
    authzid: string
  ): Promise<string | null> {
    this.#spend(1);
    const names = await this.#deps.accountNames(caller);
    const wanted = authzid.toLowerCase();
    const named = names.find(
      (n) => n.kind === "shared" && n.address?.toLowerCase() === wanted
    );
    return named !== undefined &&
      caller.accounts[named.accountId]?.isShared === true &&
      caller.roles[named.accountId] !== undefined
      ? named.accountId
      : null;
  }

  #loggedIn(
    tag: string,
    caller: VerifiedCaller,
    accountId: string,
    login: { username: string; password: string }
  ): void {
    this.#login = login;
    this.#caller = caller;
    this.#accountId = accountId;
    this.#state = "authenticated";
    this.#parser.markAuthenticated();
    this.#deps.metric("login", accountId);
    this.#startWatch(caller);
    const code = {
      capabilities: this.#capabilities(),
      code: "CAPABILITY",
    } as const;
    statusResponse(this.w, tag, "OK", code, "Logged in");
  }

  async #loginFailed(tag: string, limited: boolean): Promise<void> {
    this.#deps.metric("failure", null);
    if (limited) {
      await scheduler.wait(this.#deps.limitedDelayMs);
      statusResponse(
        this.w,
        tag,
        "NO",
        { code: "UNAVAILABLE" },
        "Too many failures"
      );
    } else {
      const code = { code: "AUTHENTICATIONFAILED" } as const;
      statusResponse(this.w, tag, "NO", code, "Invalid credentials");
    }
    this.#failures += 1;
    if (this.#failures >= MAX_FAILURES) {
      await this.flush();
      throw new EndSessionError("Too many failures", null);
    }
  }

  async #authenticate(command: Of<"AUTHENTICATE">): Promise<boolean> {
    const { initialResponse, mechanism, tag } = command;
    if (!this.#transport.secure) {
      statusResponse(
        this.w,
        tag,
        "NO",
        { code: "PRIVACYREQUIRED" },
        "TLS is required"
      );
    } else if (mechanism !== "PLAIN") {
      statusResponse(
        this.w,
        tag,
        "NO",
        { code: "CANNOT" },
        "Unsupported mechanism"
      );
    } else if (initialResponse === null) {
      // The empty challenge (RFC 4959): the client's next line is its response.
      continuation(this.w, "");
      this.#parser.expectAuthenticateResponse(tag);
    } else {
      await this.#plain(tag, initialResponse);
    }
    return true;
  }

  async #authenticateResponse(
    tag: string,
    response: string | null
  ): Promise<void> {
    if (response === null) {
      statusResponse(this.w, tag, "BAD", null, "Authentication cancelled");
      return;
    }
    await this.#plain(tag, response);
  }

  async #plain(tag: string, response: string): Promise<void> {
    const credentials = plainCredentials(response);
    if (credentials === null) {
      statusResponse(this.w, tag, "BAD", null, "Invalid PLAIN response");
      return;
    }
    await this.#loginWith(
      tag,
      credentials.username,
      credentials.password,
      credentials.authzid
    );
  }

  // ---------------------------------------------------------------- the hub watch and IDLE

  /** Opens the watch on the User's Push hub, in the background: the login does not wait for it. */
  #startWatch(caller: VerifiedCaller): void {
    const open = this.#deps.watch;
    if (open === undefined) {
      return;
    }
    this.#watch = new HubWatch(
      () => {
        this.#spend(1);
        return open(caller);
      },
      {
        change: (change) => this.#changed(change),
        fatal: (error) => {
          if (!(error instanceof EndSessionError)) {
            return false;
          }
          this.#end(error);
          return true;
        },
        limit: () =>
          this.#end(new EndSessionError("Too many connections", "LIMIT")),
        resync: () => this.#changed(null),
      }
    );
    this.#watch.start();
  }

  /** Ends the session at its next wait, or at once while it waits. */
  #end(error: EndSessionError): void {
    this.#ending ??= error;
    this.#wake?.();
  }

  /**
   * A change the hub reported, or null when the watch dropped or came back: the selected Mailbox
   * needs a delta unless the change names other Mailboxes (ADR 0034), and a moved Mailbox
   * state makes the namespace map stale. In IDLE the delta runs at once; otherwise at the next sync
   * point, however many changes came.
   */
  #changed(change: WatchChange | null): void {
    if (change === null || change.changed.Mailbox !== undefined) {
      this.#mailboxesMoved(change?.accountId ?? null);
    }
    if (change === null || this.#touches(change)) {
      this.#dirty = true;
      if (this.#idling) {
        this.#wake?.();
      }
    }
  }

  /**
   * The namespace map is read again, and the kept list of the Account whose Mailboxes moved is
   * dropped: every kept list when the watch dropped or came back (`accountId` null).
   */
  #mailboxesMoved(accountId: string | null): void {
    this.#names = null;
    this.#listMoves += 1;
    if (accountId === null) {
      this.#lists = null;
    } else {
      this.#lists?.byAccount.delete(accountId);
    }
  }

  /** Whether a change may touch the selected Mailbox: one naming no Mailbox may touch any. */
  #touches(change: WatchChange): boolean {
    const selected = this.#selected;
    if (
      change.accountId !== (selected?.accountId ?? this.#accountId) ||
      change.changed.Email === undefined
    ) {
      return false;
    }
    return (
      selected === null ||
      change.mailboxIds?.includes(selected.mailboxId) !== false
    );
  }

  /**
   * IDLE (RFC 2177): changes to the selected Mailbox as they come, until DONE. The credential and
   * `imap.enabled` are checked every minute, `* OK Still here` goes out every two, a delta runs
   * every minute while the hub watch is down, and 30 minutes without a client byte end the session.
   */
  async #idle(command: Command): Promise<boolean> {
    const timers = this.#deps.idle ?? IDLE_TIMERS;
    continuation(this.w, "idling");
    await this.flush();
    this.#parser.expectDone(command.tag);
    this.#idling = true;
    const now = Date.now();
    const due: IdleDue = {
      heard: now,
      keepalive: now + timers.keepalive,
      poll: now + timers.poll,
      revalidate: now + timers.revalidate,
    };
    try {
      for (;;) {
        // oxlint-disable-next-line no-await-in-loop -- one delta at a time
        await this.#idleSync();
        const event = this.#parser.next();
        if (event !== null) {
          // oxlint-disable-next-line no-await-in-loop -- IDLE ends here
          return await this.#idleEnded(command.tag, event);
        }
        // oxlint-disable-next-line no-await-in-loop -- input, a wake or the next clock
        const got = await this.#wait(this.#idleWait(due, timers));
        if (got === "end") {
          return true;
        }
        // oxlint-disable-next-line no-await-in-loop -- the clocks before the next wait
        await this.#idleClocks(due, timers, got === "read");
      }
    } finally {
      this.#idling = false;
    }
  }

  /**
   * NOOP's delta, once a change marked the selected Mailbox, and again while a change reported
   * during one marks it anew: no wait is listening then.
   */
  async #idleSync(): Promise<void> {
    while (this.#dirty && this.#selected !== null) {
      // oxlint-disable-next-line no-await-in-loop -- one delta after another
      await this.#committed(() => this.#sync());
      // oxlint-disable-next-line no-await-in-loop -- its responses before the next
      await this.flush();
    }
  }

  /** How long IDLE may wait for input before a clock is due; the poll only while the watch is down. */
  #idleWait(due: IdleDue, timers: IdleTimers): number {
    const poll =
      this.#watch?.connected === true ? Number.POSITIVE_INFINITY : due.poll;
    const next = Math.min(
      due.keepalive,
      due.revalidate,
      due.heard + timers.timeout,
      poll
    );
    return Math.max(0, next - Date.now());
  }

  /** What IDLE's clocks owe once a wait ends: the timeout, the credential, the keepalive, the poll. */
  async #idleClocks(
    due: IdleDue,
    timers: IdleTimers,
    heard: boolean
  ): Promise<void> {
    const now = Date.now();
    if (heard) {
      due.heard = now;
    } else if (now >= due.heard + timers.timeout) {
      throw new EndSessionError("IDLE timeout", null);
    }
    if (now >= due.revalidate) {
      await this.#revalidate();
      due.revalidate = now + timers.revalidate;
    }
    if (now >= due.keepalive) {
      statusResponse(this.w, null, "OK", null, "Still here");
      await this.flush();
      this.#watch?.ping();
      due.keepalive = now + timers.keepalive;
    }
    if (this.#watch?.connected !== true && now >= due.poll) {
      this.#dirty = true;
      due.poll = now + timers.poll;
    }
  }

  /** DONE ends the IDLE with its tagged OK; any other line is its BAD. */
  async #idleEnded(tag: string, event: ParseEvent): Promise<boolean> {
    if (event.kind === "done") {
      statusResponse(this.w, tag, "OK", null, "IDLE completed");
    } else {
      await this.#handle(event);
    }
    return true;
  }

  // ---------------------------------------------------------------- mailboxes

  /**
   * NAMESPACE (RFC 2342): the Personal namespace, and Other Users and Shared each while the caller
   * reaches an Account listed there (ADR 0038).
   */
  async #namespace(): Promise<boolean> {
    const names =
      this.#others().length === 0
        ? []
        : (this.#names ?? (await this.#refreshNames()));
    this.w.untagged().atom("NAMESPACE").open().open();
    this.w.string("").string(DELIMITER).close().close();
    for (const namespace of [OTHER_USERS, SHARED_FOLDERS]) {
      if (names.some((m) => m.accountId === "" && m.name === namespace)) {
        this.w.open().open().string(`${namespace}${DELIMITER}`);
        this.w.string(DELIMITER).close().close();
      } else {
        this.w.atom("NIL");
      }
    }
    this.w.end();
    return false;
  }

  /**
   * The Accounts the caller reaches beside their own: by a Grant, or by Mailbox shares they are
   * subscribed in, as the Session lists them (ADR 0031).
   */
  #others(): string[] {
    // A session acting as a Shared Account lists that Account alone (ADR 0071).
    if (this.#actsAsShared) {
      return [];
    }
    const caller = this.#caller as VerifiedCaller;
    const shared = Object.entries(caller.shares ?? {}).flatMap(([id, edge]) =>
      edge.subscribed && edge.kinds.includes("Mailbox") ? [id] : []
    );
    return [...new Set([...Object.keys(caller.roles), ...shared])].filter(
      (id) => id !== this.#accountId
    );
  }

  /** The Directory's names of the caller's other Accounts, read again when their Session state moves. */
  async #accountNames(): Promise<AccountName[]> {
    const caller = this.#caller as VerifiedCaller;
    if (this.#accounts?.state !== caller.sessionState) {
      this.#spend(1);
      const names = await this.#deps
        .accountNames(caller)
        .catch((error: unknown) => {
          throw this.#failed("accountNames", error);
        });
      this.#accounts = { names, state: caller.sessionState };
    }
    return this.#accounts.names;
  }

  /**
   * The namespace map (ADR 0038): the Personal Account's Mailboxes read again, and every other
   * reachable Account's, from the kept lists while the hub watch says they did not move.
   */
  async #refreshNames(): Promise<Listed[]> {
    const others = this.#others();
    const names = others.length === 0 ? [] : await this.#accountNames();
    const prefixes = accountPrefixes(
      names.filter((n) => others.includes(n.accountId))
    );
    const [mine, theirs] = await Promise.all([
      this.#listOf(this.#accountId),
      this.#otherLists([...prefixes.keys()]),
    ]);
    const subtrees = [
      { accountId: this.#accountId, mailboxes: mine ?? [], prefix: "" },
      ...[...prefixes].flatMap(([accountId, prefix]) => {
        const mailboxes = theirs.get(accountId) ?? [];
        return mailboxes.length === 0 ? [] : [{ accountId, mailboxes, prefix }];
      }),
    ];
    this.#names = listMailboxes(subtrees, [...prefixes.values()], this.#rev2);
    return this.#names;
  }

  /**
   * Other Accounts' Mailboxes, at most `LIST_CONCURRENCY` read at once; one kept from an earlier
   * read is used while the hub watch is open, since it reports each Mailbox change.
   */
  async #otherLists(ids: string[]): Promise<Map<string, ImapMailbox[]>> {
    const state = (this.#caller as VerifiedCaller).sessionState;
    if (this.#lists?.state !== state || this.#watch?.connected !== true) {
      this.#lists = { byAccount: new Map(), state };
    }
    const kept = this.#lists.byAccount;
    const read = new Map(
      ids.flatMap((id) => {
        const list = kept.get(id);
        return list === undefined ? [] : [[id, list] as const];
      })
    );
    const missing = ids.filter((id) => !read.has(id));
    const batches = Array.from(
      { length: Math.ceil(missing.length / LIST_CONCURRENCY) },
      (_, i) => missing.slice(i * LIST_CONCURRENCY, (i + 1) * LIST_CONCURRENCY)
    );
    await this.#readBatches(batches, read, kept);
    return read;
  }

  /**
   * Batches of other Accounts' lists, one after another, into `read`, and into `kept` unless the
   * hub reported a Mailbox change while they were read, which they may predate.
   */
  async #readBatches(
    batches: readonly string[][],
    read: Map<string, ImapMailbox[]>,
    kept: Map<string, ImapMailbox[]>
  ): Promise<void> {
    const [batch, ...rest] = batches;
    if (batch === undefined) {
      return;
    }
    const moved = this.#listMoves;
    const lists = await Promise.all(batch.map((id) => this.#listOf(id)));
    for (const [j, id] of batch.entries()) {
      read.set(id, lists[j] ?? []);
      if (moved === this.#listMoves) {
        kept.set(id, lists[j] ?? []);
      }
    }
    await this.#readBatches(rest, read, kept);
  }

  /**
   * An Account's Mailboxes. One that refuses the caller (403: the Grant or share is gone) lists
   * nothing; one that does not answer fails the command, since a client takes a folder missing
   * from LIST for deleted.
   */
  async #listOf(accountId: string): Promise<ImapMailbox[] | null> {
    try {
      const { mailboxes } = await this.#op<"list">({ op: "list" }, accountId);
      return mailboxes;
    } catch (error) {
      if (
        accountId !== this.#accountId &&
        error instanceof UnansweredError &&
        error.status === 403
      ) {
        return null;
      }
      throw error;
    }
  }

  /** The Mailbox a rendered name names, reading the namespace again once on a miss. */
  async #resolve(name: string): Promise<Listed | null> {
    const wanted = canonicalName(name);
    const find = (names: readonly Listed[]) =>
      names.find((m) => m.name === wanted && !m.noselect) ?? null;
    return find(this.#names ?? []) ?? find(await this.#refreshNames());
  }

  /** The state of each listed Mailbox, one `status` call per Account. */
  async #states(
    listed: readonly Listed[],
    items: readonly StatusItem[]
  ): Promise<Map<Listed, MailboxImapState>> {
    const out = new Map<Listed, MailboxImapState>();
    const accounts = new Set(listed.map((m) => m.accountId));
    await Promise.all(
      [...accounts].map(async (accountId) => {
        const of = listed.filter((m) => m.accountId === accountId);
        const { states } = await this.#op<"status">(
          {
            deleted: items.includes("DELETED"),
            deletedStorage: items.includes("DELETED-STORAGE"),
            mailboxIds: of.map((m) => m.id),
            op: "status",
          },
          accountId
        );
        for (const [id, state] of states) {
          this.#checkUidValidity(accountId, id, state.uidValidity);
          const m = of.find((n) => n.id === id);
          if (m) {
            out.set(m, state);
          }
        }
      })
    );
    return out;
  }

  #writeStatus(
    m: Listed,
    state: MailboxImapState,
    items: readonly StatusItem[]
  ): void {
    const values: Record<StatusItem, () => void> = {
      APPENDLIMIT: () => this.w.number(this.#deps.appendLimit),
      DELETED: () => this.w.number(state.deleted ?? 0),
      // In KiB, as QUOTA's STORAGE (RFC 9208 §5.1), rounded up.
      "DELETED-STORAGE": () =>
        this.w.number(Math.ceil((state.deletedSize ?? 0) / 1024)),
      HIGHESTMODSEQ: () => this.w.number(state.highestModseq),
      MAILBOXID: () =>
        this.w
          .open()
          .atom(this.#objectIdIn(m.accountId, "Mailbox", m.id))
          .close(),
      MESSAGES: () => this.w.number(state.messages),
      RECENT: () => this.w.number(0),
      SIZE: () => this.w.number(state.totalSize),
      UIDNEXT: () => this.w.number(state.uidNext),
      UIDVALIDITY: () => this.w.number(state.uidValidity),
      UNSEEN: () => this.w.number(state.unseen),
    };
    this.w.untagged().atom("STATUS").string(m.name).open();
    for (const item of items) {
      this.w.atom(item);
      values[item]();
    }
    this.w.close().end();
  }

  #statusItems(items: readonly StatusItem[]): readonly StatusItem[] {
    if (items.includes("DELETED") && !this.#rev2) {
      throw new BadCommandError("STATUS DELETED needs IMAP4rev2");
    }
    // HIGHESTMODSEQ is a CONDSTORE-enabling item (RFC 7162 §3.1).
    this.#enableCondstore(items.includes("HIGHESTMODSEQ"));
    return items;
  }

  async #status(command: Of<"STATUS">): Promise<boolean> {
    const asked = this.#statusItems(command.items);
    const m = await this.#resolve(command.mailbox);
    const states = m === null ? new Map() : await this.#states([m], asked);
    const state = m === null ? undefined : states.get(m);
    if (m === null || state === undefined) {
      const code = { code: "NONEXISTENT" } as const;
      statusResponse(this.w, command.tag, "NO", code, "No such mailbox");
      return true;
    }
    this.#writeStatus(m, state, asked);
    return false;
  }

  async #list(command: Of<"LIST">): Promise<boolean> {
    const { patterns, reference, returns } = command;
    if (patterns.length === 1 && patterns[0] === "") {
      // The delimiter and root of the reference (RFC 9051 §6.3.9).
      this.w.untagged().atom("LIST").atoms(["\\Noselect"]);
      this.w.string(DELIMITER).string("").end();
      return false;
    }
    const status = returns.status && this.#statusItems(returns.status);
    const names = await this.#refreshNames();
    const matched = listMatches(names, command.selection, reference, patterns);
    const states = status
      ? await this.#states(
          matched.flatMap(({ m }) => (m.noselect ? [] : [m])),
          status
        )
      : new Map<Listed, MailboxImapState>();
    const subscribed =
      command.selection.includes("SUBSCRIBED") || returns.subscribed;
    for (const match of matched) {
      this.#listLine(match, subscribed);
      const state = states.get(match.m);
      if (status && state) {
        this.#writeStatus(match.m, state, status);
      }
    }
    return false;
  }

  /** `* LIST (attributes) "/" name`, with CHILDINFO for a subscribed descendant (RFC 5258). */
  #listLine({ how, m }: ListMatch, subscribed: boolean): void {
    this.w.untagged().atom("LIST").atoms(listAttributes(m, subscribed));
    this.w.string(DELIMITER).string(m.name);
    if (how === "childinfo") {
      this.w.open().string("CHILDINFO").open().string("SUBSCRIBED");
      this.w.close().close();
    }
    this.w.end();
  }

  /**
   * LSUB: the subscribed names the pattern matches, and `\Noselect` for an unsubscribed one it
   * matches whose subscribed descendant it does not, as `%` stops above it (RFC 3501 §6.3.9).
   */
  async #lsub(command: Of<"LSUB">): Promise<boolean> {
    const test = patternTest(command.reference, command.pattern);
    const names = await this.#refreshNames();
    const above = (m: Listed): boolean =>
      m.subscribedChild &&
      names.some(
        (c) =>
          c.subscribed &&
          c.name.startsWith(`${m.name}${DELIMITER}`) &&
          !test(c.name)
      );
    for (const m of names) {
      if (test(m.name) && (m.subscribed || above(m))) {
        this.w
          .untagged()
          .atom("LSUB")
          .atoms(m.subscribed ? [] : ["\\Noselect"]);
        this.w.string(DELIMITER).string(m.name).end();
      }
    }
    return false;
  }

  // ---------------------------------------------------------------- SELECT and sync

  #deselect(): void {
    if (this.#selected !== null) {
      accountMap(this.#selected.uids, new Uint32Array());
      this.#selected = null;
    }
  }

  /** UNSELECT, and CLOSE once it has expunged: no untagged response, and no expunge. */
  #unselect(): boolean {
    this.#deselect();
    this.#state = "authenticated";
    return false;
  }

  /**
   * What SELECT and EXAMINE answer before their tagged OK (RFC 9051 §6.3.2, RFC 7162, RFC 8474):
   * under IMAP4rev2 the Mailbox's LIST and no RECENT, under IMAP4rev1 `* 0 RECENT`.
   */
  #selectResponses(
    selected: Selected,
    m: Listed,
    answer: { highestModseq: number },
    permanent: readonly string[]
  ): void {
    const { w } = this;
    const ok = (code: ResponseCode, text: string) =>
      statusResponse(w, null, "OK", code, text);
    w.untagged().atom("FLAGS").atoms(MAILBOX_FLAGS).end();
    ok({ code: "PERMANENTFLAGS", flags: permanent }, "Flags permitted");
    w.untagged().number(selected.uids.length).atom("EXISTS").end();
    if (this.#rev2) {
      w.untagged().atom("LIST").atoms(listAttributes(m, false));
      w.string(DELIMITER).string(m.name).end();
    } else {
      w.untagged().number(0).atom("RECENT").end();
    }
    ok({ code: "UIDVALIDITY", value: selected.uidValidity }, "UIDs valid");
    ok({ code: "UIDNEXT", value: selected.uidNext }, "Predicted next UID");
    ok({ code: "HIGHESTMODSEQ", value: answer.highestModseq }, "Highest");
    ok(
      { code: "MAILBOXID", id: this.objectId("Mailbox", selected.mailboxId) },
      "Ok"
    );
  }

  /**
   * Leaves the selected Mailbox for another: `[CLOSED]` once QRESYNC (RFC 7162 §3.2.11) or IMAP4rev2
   * (RFC 9051 §6.3.2) is on.
   */
  #closeForSelect(): void {
    if (this.#selected === null) {
      return;
    }
    this.#deselect();
    this.#state = "authenticated";
    if (this.#qresync || this.#rev2) {
      const code = { code: "CLOSED" } as const;
      statusResponse(this.w, null, "OK", code, "Previous mailbox closed");
    }
  }

  /** The Mailbox SELECT names with its UIDs; null once its NO is written. */
  async #opened(
    command: Of<"SELECT" | "EXAMINE">
  ): Promise<{ m: Listed; answer: SelectAnswer } | null> {
    const m = await this.#resolve(command.mailbox);
    const answer =
      m &&
      (await this.#op<"select">(
        {
          mailboxId: m.id,
          op: "select",
          since: command.qresync?.modseq ?? null,
        },
        m.accountId
      ));
    const refusal = selectRefusal(answer, this.#deps.mapBudget);
    if (
      refusal !== null ||
      m === null ||
      answer === null ||
      "missing" in answer
    ) {
      const [code, text] = refusal ?? ["NONEXISTENT", "No such mailbox"];
      statusResponse(this.w, command.tag, "NO", { code } as ResponseCode, text);
      return null;
    }
    return { answer, m };
  }

  async #select(command: Of<"SELECT" | "EXAMINE">): Promise<boolean> {
    if (command.qresync !== null && !this.#qresync) {
      throw new BadCommandError("QRESYNC is not enabled");
    }
    this.#condstore ||= command.condstore;
    this.#closeForSelect();
    // A change reported from here on may postdate the state SELECT reads: it marks the new map.
    this.#dirty = false;
    const opened = await this.#opened(command);
    if (opened !== null) {
      await this.#enter(command, opened.m, opened.answer);
    }
    return true;
  }

  /** Makes the Mailbox SELECT read the selected one, and answers it. */
  async #enter(
    command: Of<"SELECT" | "EXAMINE">,
    m: Listed,
    answer: SelectAnswer
  ): Promise<void> {
    const letters = m.rights;
    const selected: Selected = {
      accountId: m.accountId,
      flags: new Map(MAILBOX_FLAGS.map((f) => [f.toLowerCase(), f])),
      knownModseq: answer.highestModseq,
      letters,
      mailboxId: m.id,
      // A read-only app password selects as EXAMINE does (ADR 0056), as do letters that change
      // nothing of the selected Mailbox's messages (none of `s`, `w`, `t`, `e`), a restricted
      // password's within its Permissions (ADR 0065).
      readOnly:
        command.name === "EXAMINE" ||
        !/[swte]/u.test(letters) ||
        (this.#caller as VerifiedCaller).scope?.readOnly === true,
      saved: [],
      sent: new Map(),
      uidNext: answer.uidNext,
      uidValidity: answer.uidValidity,
      uids: answer.uids,
    };
    accountMap(new Uint32Array(), answer.uids);
    this.#selected = selected;
    this.#state = "selected";
    const permanent = permanentFlags(selected.readOnly, letters);
    this.#selectResponses(selected, m, answer, permanent);
    const { qresync, tag } = command;
    if (qresync?.uidValidity === answer.uidValidity && answer.delta) {
      const { delta } = answer;
      await this.#committed(() => this.#resync(selected, qresync, delta));
    }
    statusResponse(
      this.w,
      tag,
      "OK",
      {
        code: selected.readOnly ? "READ-ONLY" : "READ-WRITE",
      },
      `${command.name} completed`
    );
  }

  /**
   * Runs what follows responses the client may already hold: a read the Account does not answer
   * then ends the session, since a tagged NO would leave the client's view and the map apart.
   */
  async #committed(run: () => Promise<void>): Promise<void> {
    await this.flush();
    try {
      await run();
    } catch (error) {
      throw error instanceof UnansweredError
        ? new EndSessionError("Mailbox unavailable")
        : error;
    }
  }

  /** SELECT's QRESYNC answer (RFC 7162 §3.2.5): VANISHED (EARLIER), then the changed flags. */
  async #resync(
    selected: Selected,
    qresync: Qresync,
    delta: MailboxDelta
  ): Promise<void> {
    // Without known UIDs, every UID below UIDNEXT (RFC 7162 §3.2.5).
    const known: Ranges =
      qresync.knownUids?.kind === "set"
        ? resolveSet(qresync.knownUids.ranges, selected.uidNext)
        : [[1, Math.max(1, selected.uidNext - 1)]];
    const vanished = vanishedWithin(delta, known);
    if (vanished.length > 0) {
      vanishedResponse(this.w, vanished, true);
    }
    await this.#flags(selected, delta.changed.uids);
  }

  /** `* n FETCH (UID u FLAGS (...) MODSEQ (m))` for each listed UID still in the map. */
  async #flags(selected: Selected, changed: Uint32Array): Promise<void> {
    const targets = [...changed].filter(
      (uid) => selected.uids[lowerBound(selected.uids, uid)] === uid
    );
    for (let i = 0; i < targets.length; i += FETCH_META_PAGE) {
      // oxlint-disable-next-line no-await-in-loop -- pages in order
      const { page } = await this.fetchMeta(
        targets.slice(i, i + FETCH_META_PAGE),
        {}
      );
      for (const meta of page) {
        const msn = lowerBound(selected.uids, meta.uid) + 1;
        const flags = displayFlags(meta.keywords, meta.deleted);
        this.announce(flags);
        this.w.untagged().number(msn).atom("FETCH").open();
        this.w.atom("UID").number(meta.uid);
        this.w.atom("FLAGS").atoms(flags);
        if (this.#condstore) {
          this.w.atom("MODSEQ").open().number(meta.modseq).close();
        }
        this.w.close().end();
      }
      // oxlint-disable-next-line no-await-in-loop -- each page sent before the next is read
      await this.flush();
    }
  }

  /** `* VANISHED` once QRESYNC is on, else `* n EXPUNGE` from the highest MSN down. */
  #reportGone(map: Uint32Array, gone: ReadonlySet<number>): void {
    if (gone.size === 0) {
      return;
    }
    if (this.#qresync) {
      vanishedResponse(
        this.w,
        rangesOf([...gone].toSorted((a, b) => a - b)),
        false
      );
      return;
    }
    for (let i = map.length - 1; i >= 0; i -= 1) {
      if (gone.has(map[i] as number)) {
        this.w
          .untagged()
          .number(i + 1)
          .atom("EXPUNGE")
          .end();
      }
    }
  }

  /**
   * A sync point (NOOP, CHECK): what changed since `knownModseq`, intersected with the map, so a
   * report names only messages the client holds (ADR 0035); `knownModseq` moves only once
   * all of it is written.
   */
  async #sync(): Promise<void> {
    const selected = this.#selected as Selected;
    this.#dirty = false;
    const delta = await this.#op<"delta">({
      mailboxId: selected.mailboxId,
      op: "delta",
      since: selected.knownModseq,
      uidNext: selected.uidNext,
    });
    if ("missing" in delta) {
      throw new EndSessionError("Mailbox deleted", null);
    }
    const map = selected.uids;
    const gone = goneFrom(map, delta);
    const last = map.at(-1) ?? 0;
    const added = delta.added.filter((uid) => uid > last);
    // The map grows only within the isolate's budget, decided before anything is reported.
    if (!mapFits((added.length - gone.size) * 4, this.#deps.mapBudget)) {
      throw new EndSessionError("Server busy, reconnect");
    }
    this.#reportGone(map, gone);
    if (gone.size > 0 || added.length > 0) {
      selected.uids = nextMap(map, gone, added);
      accountMap(map, selected.uids);
    }
    if (added.length > 0) {
      this.w.untagged().number(selected.uids.length).atom("EXISTS").end();
    }
    // The map has moved: the flag changes follow, or the session ends.
    const { modseqs, uids } = delta.changed;
    const unsent = uids.filter(
      (uid, i) => selected.sent.get(uid) !== modseqs[i]
    );
    await this.#committed(() => this.#flags(selected, unsent));
    selected.sent.clear();
    selected.knownModseq = delta.highestModseq;
    selected.uidNext = delta.uidNext;
  }

  // ---------------------------------------------------------------- SEARCH

  /** The UID ranges a set names: by UID, or by MSN through the map; `$` the saved UIDs. */
  #uidRanges(set: SequenceSet, uid: boolean): Ranges {
    const { saved, uids: map } = this.#selected as Selected;
    if (set.kind === "saved") {
      return saved;
    }
    return uid
      ? resolveSet(set.ranges, map.at(-1) ?? 0)
      : msnRanges(map, resolveSet(set.ranges, map.length));
  }

  /**
   * SEARCH and UID SEARCH (RFC 9051 §6.4.4) through the store's Mailbox search, answered as
   * `* SEARCH` or, with RETURN or under IMAP4rev2, ESEARCH (RFC 4731); with a MODSEQ key, the
   * matches' highest MODSEQ (RFC 7162 §3.1.5). Under IMAP4rev2, SAVE keeps the matches for `$`, a
   * NO saves none, and SAVE alone answers no ESEARCH. UIDs the session has not reported yet are left
   * out until a sync point.
   */
  async #search(command: Of<"SEARCH">): Promise<boolean> {
    if (this.#saves(command)) {
      (this.#selected as Selected).saved = [];
    }
    const found = await this.#matches(command, []);
    if (found === null) {
      return true;
    }
    this.#searchAnswer(command, found.uids, found.modseqs);
    return false;
  }

  /**
   * The matches of a SEARCH's, SORT's or THREAD's keys that the map holds, ascending by UID, with
   * their MODSEQs under a MODSEQ key and the `fields` asked of each; null once the command was
   * answered NO: a charset other than US-ASCII and UTF-8, the search's limits, or a Mailbox gone.
   */
  async #matches(
    command: Of<"SEARCH" | "SORT" | "THREAD">,
    fields: readonly MessageField[]
  ): Promise<{
    uids: number[];
    modseqs: number[] | null;
    fields: MessageFields[];
  } | null> {
    const selected = this.#selected as Selected;
    const key = mailboxSearchKey(
      command,
      (set, uid) => this.#uidRanges(set, uid),
      selected.accountId
    );
    if (key === null) {
      const code = {
        charsets: SEARCH_CHARSETS,
        code: "BADCHARSET",
      } as const;
      statusResponse(this.w, command.tag, "NO", code, "Unsupported charset");
      return null;
    }
    this.#enableCondstore(usesModseq(command.key));
    const answer = await this.#op<"search">({
      key,
      mailboxId: selected.mailboxId,
      op: "search",
      ...(fields.length > 0 ? { fields: [...fields] } : {}),
    });
    if ("limit" in answer || "missing" in answer) {
      const [code, text] =
        "limit" in answer
          ? (["LIMIT", "Search too broad"] as const)
          : (["NONEXISTENT", "No such mailbox"] as const);
      statusResponse(this.w, command.tag, "NO", { code }, text);
      return null;
    }
    const map = selected.uids;
    const heldAt = answer.uids.flatMap((uid, i) =>
      map[lowerBound(map, uid)] === uid ? [i] : []
    );
    return {
      fields: heldAt.map((i) => answer.fields?.[i] ?? {}),
      modseqs:
        answer.modseqs && heldAt.map((i) => answer.modseqs?.[i] as number),
      uids: heldAt.map((i) => answer.uids[i] as number),
    };
  }

  /** The matches' message numbers: UIDs, or MSNs through the map. */
  #numbers(uid: boolean, uids: readonly number[]): number[] {
    const { uids: map } = this.#selected as Selected;
    return uid ? [...uids] : uids.map((u) => lowerBound(map, u) + 1);
  }

  /**
   * SORT and UID SORT (RFC 5256 §3, RFC 5957), answered `* SORT` or, with RETURN, ESEARCH (ESORT,
   * RFC 5267 §3); with a MODSEQ key, the matches' highest MODSEQ (RFC 7162 §3.1.9, §3.1.10).
   */
  async #sort(command: Of<"SORT">): Promise<boolean> {
    const found = await this.#matches(command, sortFields(command.criteria));
    if (found === null) {
      return true;
    }
    const order = sortOrder(found.fields, command.criteria);
    const numbers = this.#numbers(command.uid, found.uids);
    const sorted = order.map((i) => numbers[i] as number);
    const modseqs =
      found.modseqs && order.map((i) => found.modseqs?.[i] as number);
    if (command.returns === null) {
      this.#searchResponse("SORT", sorted, modseqs);
    } else {
      esearchResponse(this.w, esearchOf(command, sorted, modseqs));
    }
    return false;
  }

  /** THREAD and UID THREAD (RFC 5256 §3); a MODSEQ key changes nothing in it (RFC 7162 §3.1.9). */
  async #thread(command: Of<"THREAD">): Promise<boolean> {
    const found = await this.#matches(
      command,
      THREAD_FIELDS[command.algorithm]
    );
    if (found === null) {
      return true;
    }
    const numbers = this.#numbers(command.uid, found.uids);
    threadResponse(this.w, threadsOf(command.algorithm, numbers, found.fields));
    return false;
  }

  /** Whether a SEARCH saves its result for `$`: RETURN (SAVE) under IMAP4rev2. */
  #saves(command: Of<"SEARCH">): boolean {
    return this.#rev2 && command.returns?.includes("SAVE") === true;
  }

  /**
   * A SEARCH's answer of the UIDs the map holds: `* SEARCH` under IMAP4rev1 without RETURN, else
   * ESEARCH, and none for SAVE alone, which only keeps them for `$` (RFC 9051 §6.4.4.1).
   */
  #searchAnswer(
    command: Of<"SEARCH">,
    held: readonly number[],
    modseqs: readonly number[] | null
  ): void {
    const selected = this.#selected as Selected;
    const numbers = this.#numbers(command.uid, held);
    const returns = command.returns ?? [];
    const save = this.#saves(command);
    if (save) {
      selected.saved = savedOf(returns, held);
    }
    if (command.returns === null && !this.#rev2) {
      this.#searchResponse("SEARCH", numbers, modseqs);
    } else if (!(save && returns.length === 1)) {
      esearchResponse(this.w, esearchOf(command, numbers, modseqs));
    }
  }

  /**
   * `* SEARCH n...` or `* SORT n...`, with the matches' highest `(MODSEQ m)` after them (RFC 7162
   * §3.1.5, §3.1.9).
   */
  #searchResponse(
    name: "SEARCH" | "SORT",
    numbers: readonly number[],
    modseqs: readonly number[] | null
  ): void {
    this.w.untagged().atom(name);
    for (const n of numbers) {
      this.w.number(n);
    }
    if (modseqs !== null && numbers.length > 0) {
      this.w.open().atom("MODSEQ").number(highest(modseqs)).close();
    }
    this.w.end();
  }

  // ---------------------------------------------------------------- FETCH

  /** The messages a set names, ascending: by MSN, or by UID intersected with the map. */
  #targets(set: SequenceSet, uid: boolean): Target[] {
    const { saved, uids: map } = this.#selected as Selected;
    if (set.kind === "saved") {
      // `$`: what the last SEARCH with SAVE saved, of which the map still holds (RFC 9051 §6.4.4.1).
      return uidTargets(map, saved);
    }
    if (uid) {
      return uidTargets(map, resolveSet(set.ranges, map.at(-1) ?? 0));
    }
    // `1:*` in an empty Mailbox names no message: answered OK with no data, as clients that fetch
    // `1:*` after SELECT expect, where an explicit number past the end is BAD (RFC 9051 §9).
    if (map.length === 0 && set.ranges.flat().includes("*")) {
      return [];
    }
    const ranges = resolveSet(set.ranges, map.length);
    if ((ranges.at(-1)?.[1] ?? 0) > map.length) {
      throw new BadCommandError("Invalid message sequence number");
    }
    return msnTargets(map, ranges);
  }

  async #fetch(command: Of<"FETCH">): Promise<boolean> {
    if (
      !this.#rev2 &&
      command.items.some((i) => i.kind === "BINARY" || i.kind === "BINARY.SIZE")
    ) {
      throw new BadCommandError("BINARY needs IMAP4rev2");
    }
    try {
      await this.#fetchItems(command);
    } catch (error) {
      if (!(error instanceof BinaryRefusedError)) {
        throw error;
      }
      const code = { code: error.code } as const;
      statusResponse(this.w, command.tag, "NO", code, error.message);
      return true;
    }
    return false;
  }

  /** FETCH's answers; a BINARY the FETCH must refuse throws `BinaryRefusedError`. */
  async #fetchItems(command: Of<"FETCH">): Promise<void> {
    const items = fetchItems(command);
    // Under QRESYNC every FETCH answer carries UID: RFC 7162 §3.2.4 asks it of the implicit `\Seen`
    // (whose MODSEQ comes with FLAGS), and clients that track a Mailbox by UID, ImapTest among them,
    // expect it on every one.
    if (this.#qresync && !items.some((i) => i.kind === "UID")) {
      items.unshift({ kind: "UID" });
    }
    // MODSEQ is a CONDSTORE-enabling item (RFC 7162 §3.1).
    this.#enableCondstore(items.some((i) => i.kind === "MODSEQ"));
    const targets = this.#targets(command.set, command.uid);
    if (command.vanished && command.changedSince !== null) {
      await this.#fetchVanished(command.set, command.changedSince);
    }
    const options = {
      changedSince: command.changedSince,
      modseq: this.#condstore,
    };
    // A body read without PEEK sets `\Seen` on each page before reading it, so the answer carries
    // it and a page never read stays unseen (`marksSeen`).
    if (!marksSeen(this.#selected as Selected, items)) {
      await fetchMessages(this, targets, items, options);
      return;
    }
    if (!items.some((i) => i.kind === "FLAGS")) {
      items.push({ kind: "FLAGS" });
    }
    // A BINARY to refuse is refused before any `\Seen` is set.
    await checkBinary(this, targets, items);
    for (let i = 0; i < targets.length; i += FETCH_META_PAGE) {
      const page = targets.slice(i, i + FETCH_META_PAGE);
      // oxlint-disable-next-line no-await-in-loop -- each page marked, then read, in order
      await this.#markSeen(page);
      // oxlint-disable-next-line no-await-in-loop -- pages in order
      await fetchMessages(this, page, items, options);
    }
  }

  /** UID FETCH's VANISHED (RFC 7162 §3.2.6): the set's UIDs removed since CHANGEDSINCE. */
  async #fetchVanished(set: SequenceSet, since: number): Promise<void> {
    if (!this.#qresync) {
      throw new BadCommandError("QRESYNC is not enabled");
    }
    if (set.kind === "saved") {
      return;
    }
    const selected = this.#selected as Selected;
    const delta = await this.#op<"delta">({
      mailboxId: selected.mailboxId,
      op: "delta",
      since,
      uidNext: selected.uidNext,
    });
    if ("missing" in delta) {
      return;
    }
    const vanished = vanishedWithin(
      delta,
      resolveSet(set.ranges, selected.uidNext)
    );
    if (vanished.length > 0) {
      vanishedResponse(this.w, vanished, true);
    }
  }

  /** The `seen` write of a page of a non-PEEK body FETCH. */
  #markSeen(page: readonly Target[]): Promise<void> {
    const { mailboxId } = this.#selected as Selected;
    const uids = page.map((t) => t.uid);
    return this.#doneAgainLater("imapSeenFailed", () =>
      this.#op<"seen">({ mailboxId, op: "seen", uids })
    );
  }

  // ---------------------------------------------------------------- writes

  /** A write's refusal as its tagged NO, or untagged with `tag` null. */
  #refuse(
    tag: string | null,
    refused: Refusal,
    missing: "NONEXISTENT" | "TRYCREATE" = "NONEXISTENT"
  ): true {
    const [code, text] =
      refused === "nonexistent"
        ? ([missing, "No such mailbox"] as const)
        : REFUSALS[refused];
    statusResponse(this.w, tag, "NO", { code } as ResponseCode, text);
    return true;
  }

  /** The tagged NO of a write in a Mailbox selected read-only (EXAMINE). */
  #readOnly(tag: string): true {
    // A read-only or restricted app password is refused as every write of its is (ADR 0056, ADR
    // 0065).
    const { scope } = this.#caller as VerifiedCaller;
    if (scope?.readOnly === true || scope?.allow) {
      statusResponse(
        this.w,
        tag,
        "NO",
        { code: "NOPERM" },
        "Permission denied"
      );
    } else {
      statusResponse(this.w, tag, "NO", null, "Mailbox is read-only");
    }
    return true;
  }

  /**
   * The session's own expunges, reported at once and taken out of the map (ADR 0035); the
   * next delta's Tombstones for them fall outside the map and are never reported again.
   */
  #removeOwn(selected: Selected, expunged: readonly number[]): void {
    const map = selected.uids;
    const gone = new Set(
      expunged.filter((uid) => map[lowerBound(map, uid)] === uid)
    );
    if (gone.size === 0) {
      return;
    }
    this.#reportGone(map, gone);
    selected.uids = nextMap(map, gone, []);
    accountMap(map, selected.uids);
  }

  /**
   * STORE and UID STORE (RFC 9051 §6.4.6), a page at a time: an untagged FETCH for each message
   * stored, FLAGS unless `.SILENT`, MODSEQ under CONDSTORE even with it (RFC 7162 §3.1.3); the
   * messages UNCHANGEDSINCE left alone in `[MODIFIED]`, those the Keyword cap did in `NO [LIMIT]`,
   * the earlier pages' too when a later page is refused.
   */
  async #store(command: Of<"STORE">): Promise<boolean> {
    const selected = this.#selected as Selected;
    // UNCHANGEDSINCE is a CONDSTORE-enabling modifier (RFC 7162 §3.1).
    this.#enableCondstore(command.unchangedSince !== null);
    if (selected.readOnly) {
      return this.#readOnly(command.tag);
    }
    const targets = this.#targets(command.set, command.uid);
    const patch = flagPatch(command.flags, command.operation);
    const left = { limited: [] as number[], modified: [] as number[] };
    let refused: Refusal | null = null;
    for (let i = 0; i < targets.length; i += FETCH_META_PAGE) {
      // oxlint-disable-next-line no-await-in-loop -- pages in order, each answered before the next
      const answer = await this.#op<"store">({
        mailboxId: selected.mailboxId,
        op: "store",
        patch,
        uids: targets.slice(i, i + FETCH_META_PAGE).map((t) => t.uid),
        unchangedSince: command.unchangedSince,
      });
      if ("refused" in answer) {
        ({ refused } = answer);
        break;
      }
      this.#stored(command, answer.stored);
      absorb(selected, answer);
      left.limited.push(...answer.limited);
      left.modified.push(...answer.modified);
    }
    return this.#storeAnswer(command, left, refused);
  }

  /**
   * A STORE's tagged answer, after the pages stored or one refused: the messages the pages before
   * left alone in `NO [LIMIT]` and `[MODIFIED]`, the refusal's code beside them.
   */
  #storeAnswer(
    command: Of<"STORE">,
    left: { limited: number[]; modified: number[] },
    refused: Refusal | null
  ): boolean {
    const map = (this.#selected as Selected).uids;
    const numbers = (uids: number[]) =>
      command.uid ? uids : uids.map((uid) => lowerBound(map, uid) + 1);
    if (left.limited.length > 0) {
      const text = `Too many keywords on ${numbers(left.limited).join(",")}`;
      // With [MODIFIED] too, which the tagged response carries (RFC 7162 §3.1.3), or a later
      // page's refusal, the LIMIT goes untagged before it.
      const tag =
        left.modified.length > 0 || refused !== null ? null : command.tag;
      statusResponse(this.w, tag, "NO", { code: "LIMIT" }, text);
    }
    if (left.modified.length === 0) {
      return refused === null
        ? left.limited.length > 0
        : this.#refuse(command.tag, refused);
    }
    const code = { code: "MODIFIED", set: rangesOf(numbers(left.modified)) };
    if (refused !== null) {
      // A later page refused after earlier ones left messages modified: RFC 7162 §3.1.3 puts
      // [MODIFIED] in the tagged response, a NO as well as an OK (its Example 10), so the
      // refusal's own code goes in an untagged NO before it, a warning (RFC 9051 §7.1.2).
      this.#refuse(null, refused);
    }
    statusResponse(
      this.w,
      command.tag,
      refused === null ? "OK" : "NO",
      code as ResponseCode,
      "Conditional STORE failed"
    );
    return true;
  }

  /** The untagged FETCH answers of the messages a STORE stored. */
  #stored(command: Of<"STORE">, stored: readonly MessageMeta[]): void {
    const { sent, uids: map } = this.#selected as Selected;
    if (command.silent && !this.#condstore) {
      return;
    }
    for (const meta of stored) {
      const flags = displayFlags(meta.keywords, meta.deleted);
      if (!command.silent) {
        this.announce(flags);
      }
      this.w
        .untagged()
        .number(lowerBound(map, meta.uid) + 1)
        .atom("FETCH")
        .open();
      // Under QRESYNC every untagged FETCH carries UID and MODSEQ (RFC 7162 §3.2.4).
      if (command.uid || this.#qresync) {
        this.w.atom("UID").number(meta.uid);
      }
      if (!command.silent) {
        // Only FLAGS the client was sent count as reported: a `.SILENT` STORE's message may hold
        // another session's change the next sync point must still report.
        sent.set(meta.uid, meta.modseq);
        this.w.atom("FLAGS").atoms(flags);
      }
      if (this.#condstore) {
        this.w.atom("MODSEQ").open().number(meta.modseq).close();
      }
      this.w.close().end();
    }
  }

  /**
   * EXPUNGE, and UID EXPUNGE of the UIDs it names that the map holds (RFC 4315): each removal
   * reported at once, as EXPUNGE or, under QRESYNC, VANISHED; then a sync point, so other
   * sessions' expunges and flag changes come before the tagged OK.
   */
  async #expunge(command: Of<"EXPUNGE">): Promise<boolean> {
    const selected = this.#selected as Selected;
    if (selected.readOnly) {
      return this.#readOnly(command.tag);
    }
    // RFC 4314 §4: EXPUNGE needs `e`, with nothing to expunge too.
    if (!selected.letters.includes("e")) {
      return this.#refuse(command.tag, "noPerm");
    }
    const uids =
      command.uids === null
        ? await this.#deletedUids(selected)
        : this.#targets(command.uids, true).map((t) => t.uid);
    const refused = await this.#expungePages(selected, uids, true);
    if (refused !== null) {
      return this.#refuse(command.tag, refused);
    }
    await this.#syncAfterWrite();
    return false;
  }

  /**
   * The UIDs an EXPUNGE without a set removes: the Mailbox's `\Deleted`, read first so the expunge
   * can go a page at a time.
   */
  async #deletedUids(selected: Selected): Promise<number[]> {
    const answer = await this.#op<"search">({
      key: { kind: "deleted" },
      mailboxId: selected.mailboxId,
      op: "search",
    });
    return "uids" in answer ? answer.uids : [];
  }

  /**
   * Expunges `uids` a page at a time, so no call into the Account removes more than a page, and a
   * page again from the UID a call left (`next`), its destroy budget spent; with `report`, each
   * call's removals at once. The first refusal, or null.
   */
  async #expungePages(
    selected: Selected,
    uids: readonly number[],
    report: boolean
  ): Promise<Refusal | null> {
    for (let i = 0; i < uids.length; i += FETCH_META_PAGE) {
      let page = uids.slice(i, i + FETCH_META_PAGE);
      while (page.length > 0) {
        // oxlint-disable-next-line no-await-in-loop -- calls in order, each reported before the next
        const answer = await this.#op<"expunge">({
          mailboxId: selected.mailboxId,
          op: "expunge",
          uids: page,
        });
        if ("refused" in answer) {
          return answer.refused;
        }
        if (report) {
          this.#removeOwn(selected, answer.expunged);
        }
        absorb(selected, answer);
        const { next } = answer;
        page = next === undefined ? [] : page.filter((uid) => uid >= next);
      }
    }
    return null;
  }

  /**
   * CLOSE (RFC 9051 §6.4.1): a silent expunge, no EXPUNGE or VANISHED, and none at all in a Mailbox
   * selected by EXAMINE or without the `e` right; a refusal is no error either.
   */
  async #closeMailbox(): Promise<boolean> {
    const selected = this.#selected as Selected;
    if (!selected.readOnly && selected.letters.includes("e")) {
      await this.#expungePages(
        selected,
        await this.#deletedUids(selected),
        false
      );
    }
    return this.#unselect();
  }

  /**
   * COPY and MOVE (RFC 9051 §6.4.7, RFC 6851), by MSN or UID, a page at a time, with COPYUID (RFC
   * 4315): COPY's in its tagged OK; MOVE's in an untagged OK per page, then that page's expunges.
   */
  async #copyMove(command: Of<"COPY" | "MOVE">): Promise<boolean> {
    const selected = this.#selected as Selected;
    const move = command.name === "MOVE";
    if (move && selected.readOnly) {
      return this.#readOnly(command.tag);
    }
    const into = await this.#resolve(command.mailbox);
    if (into === null) {
      return this.#refuse(command.tag, "nonexistent", "TRYCREATE");
    }
    const uids = this.#targets(command.set, command.uid).map((t) => t.uid);
    if (into.accountId !== selected.accountId) {
      return this.#copyAcross(command.tag, into, uids, move);
    }
    const copied: CopiedPage = { source: [], target: [], uidValidity: 0 };
    for (let i = 0; i < uids.length; i += FETCH_META_PAGE) {
      // oxlint-disable-next-line no-await-in-loop -- pages in order, each reported before the next
      const answer = await this.#op<"copyMove">({
        mailboxId: selected.mailboxId,
        move,
        op: "copyMove",
        target: { accountId: into.accountId, mailboxId: into.id },
        uids: uids.slice(i, i + FETCH_META_PAGE),
      });
      if ("refused" in answer) {
        return this.#refuse(command.tag, answer.refused);
      }
      this.#checkUidValidity(into.accountId, into.id, answer.uidValidity);
      const page = placedOf(answer);
      if (move) {
        this.#moved(selected, page, answer.expunged);
      } else {
        copied.source.push(...page.source);
        copied.target.push(...page.target);
        copied.uidValidity = answer.uidValidity;
      }
    }
    if (move) {
      return false;
    }
    statusResponse(
      this.w,
      command.tag,
      "OK",
      copyUid(copied),
      "COPY completed"
    );
    return true;
  }

  /**
   * COPY and MOVE into another Account (ADR 0040): the caller's letters checked here first, `i` on
   * the target from their Role (`#creates`) and, for MOVE, `t` and `e` on the source, as each store
   * checks them again. A page at a time, the source's messages are read (`fetchMeta` for a copy,
   * with the source's capability), then copied in the target (`copyIn`), which may take them in
   * several calls, each after a read of its own; for MOVE, each call's copies then leave the source
   * (`expunge` with `moved`), so a message is never in neither Mailbox. A source removal that fails
   * is tried again, then answered `NO [UNAVAILABLE]`: the copies stay in both.
   */
  async #copyAcross(
    tag: string,
    into: Listed,
    uids: readonly number[],
    move: boolean
  ): Promise<boolean> {
    const selected = this.#selected as Selected;
    if (
      !this.#creates(into) ||
      (move &&
        !(selected.letters.includes("t") && selected.letters.includes("e")))
    ) {
      return this.#refuse(tag, "noPerm");
    }
    const copied: CopiedPage = { source: [], target: [], uidValidity: 0 };
    for (let i = 0; i < uids.length; i += FETCH_META_PAGE) {
      // oxlint-disable-next-line no-await-in-loop -- pages in order, each reported before the next
      const refused = await this.#copyPage(
        selected,
        into,
        uids.slice(i, i + FETCH_META_PAGE),
        { copied, move }
      );
      if (refused !== null) {
        return this.#refuse(tag, refused);
      }
    }
    if (move) {
      return false;
    }
    statusResponse(this.w, tag, "OK", copyUid(copied), "COPY completed");
    return true;
  }

  /**
   * One page of a cross-Account COPY or MOVE: calls (`#copyCall`) until the target has taken every
   * message still in the source; the first refusal, or null.
   */
  async #copyPage(
    selected: Selected,
    into: Listed,
    uids: readonly number[],
    run: CopyRun
  ): Promise<Refusal | null> {
    let pending = uids;
    while (pending.length > 0) {
      // oxlint-disable-next-line no-await-in-loop -- the target takes them in order
      const step = await this.#copyCall(selected, into, pending, run);
      if ("refused" in step) {
        return step.refused;
      }
      ({ pending } = step);
    }
    return null;
  }

  /**
   * One `copyIn` call: a read of the messages still to copy, with the source's capability, then
   * the target's copies; for MOVE they then leave the source. The UIDs left for the next call, or
   * why the page ends: a refusal, a call that took none (`retry`), or nothing left to read (null).
   */
  async #copyCall(
    selected: Selected,
    into: Listed,
    pending: readonly number[],
    run: CopyRun
  ): Promise<{ pending: number[] } | { refused: Refusal | null }> {
    const read = await this.#op<"fetchMeta">({
      extras: {},
      forCopy: true,
      mailboxId: selected.mailboxId,
      op: "fetchMeta",
      uids: [...pending],
    });
    if ("missing" in read) {
      return { refused: "nonexistent" };
    }
    if (read.page.length === 0 || read.capability === undefined) {
      return { refused: null };
    }
    const answer = await this.#op<"copyIn">(
      {
        capability: read.capability,
        mailboxId: into.id,
        messages: read.page.map((meta) => this.#copyMessage(selected, meta)),
        op: "copyIn",
        sourceAccountId: selected.accountId,
        sourceMailboxId: selected.mailboxId,
      },
      into.accountId
    );
    if (!("uids" in answer)) {
      return { refused: answer.refused };
    }
    const refused = await this.#copiedIn(selected, run, read.page, answer);
    return refused === null
      ? { pending: read.page.slice(answer.uids.length).map((meta) => meta.uid) }
      : { refused };
  }

  /**
   * What a `copyIn` call made: for MOVE its copies leave the source, for COPY they join the
   * COPYUID. Why the page ends: a refusal, or `retry` for a call that took none; else null.
   */
  async #copiedIn(
    selected: Selected,
    run: CopyRun,
    read: readonly MessageMeta[],
    answer: { uids: number[]; uidValidity: number; refused?: Refusal }
  ): Promise<Refusal | null> {
    const page = {
      source: read.slice(0, answer.uids.length).map((meta) => meta.uid),
      target: answer.uids,
      uidValidity: answer.uidValidity,
    };
    if (run.move) {
      const left = await this.#moveOut(selected, page);
      if (left !== null) {
        return left;
      }
    } else {
      run.copied.source.push(...page.source);
      run.copied.target.push(...page.target);
      run.copied.uidValidity = page.uidValidity;
    }
    return answer.refused ?? (page.source.length === 0 ? "retry" : null);
  }

  /** What `copyIn` takes of one source message: its EMAILID and THREADID as this session shows them. */
  #copyMessage(selected: Selected, meta: MessageMeta): CopyInMessage {
    const { accountId } = selected;
    return {
      blobHash: meta.blobHash,
      keywords: meta.keywords,
      objectIds: meta.objectIds ?? {
        emailId: this.#objectIdIn(accountId, "Email", meta.emailId),
        threadId: this.#objectIdIn(accountId, "Thread", meta.threadId),
      },
      parts: meta.parts,
      receivedAt: new Date(meta.receivedAt).toISOString(),
      size: meta.size,
    };
  }

  /**
   * A cross-Account MOVE's copies leave the source: COPYUID in an untagged OK, then the removals
   * (RFC 6851 §4.3). Removing by UID again is harmless, so an outcome unknown is tried again up to
   * `MOVE_OUT_ATTEMPTS` times, then answered `retry`: the copies stay in both Mailboxes, and any
   * removal that did happen reaches the client at the next sync point, its UIDs still in the map.
   * A UID already gone from the source counts as removed, as after an attempt whose answer was
   * lost; one still there (a protected share notice) is `cannot`.
   */
  async #moveOut(
    selected: Selected,
    page: CopiedPage
  ): Promise<Refusal | null> {
    if (page.source.length === 0) {
      return null;
    }
    for (let attempt = 1; attempt <= MOVE_OUT_ATTEMPTS; attempt += 1) {
      // oxlint-disable-next-line no-await-in-loop -- one attempt after another
      const left = await this.#moveAttempt(selected, page);
      if (left !== "unknown") {
        return left;
      }
    }
    this.#deps.log({
      op: "expunge",
      outcome: "imapMoveOutFailed",
      sessionId: this.#deps.sessionId,
      uids: page.source.length,
    });
    return "retry";
  }

  /**
   * One attempt at a MOVE's source removal, in as many calls as their destroy budgets take
   * (`next`): its COPYUID and the removals reported, then null, or `cannot` for a UID still there;
   * its refusal; or `unknown` when the outcome is. The calls are absorbed only once reported, so a
   * removal an attempt did not report is read at the next sync point.
   */
  async #moveAttempt(
    selected: Selected,
    page: CopiedPage
  ): Promise<Refusal | null | "unknown"> {
    const answers: Expunged[] = [];
    let left = page.source;
    while (left.length > 0) {
      let answer: ImapAnswer<"expunge">;
      try {
        // oxlint-disable-next-line no-await-in-loop -- each call takes up where the last stopped
        answer = await this.#op<"expunge">({
          mailboxId: selected.mailboxId,
          moved: true,
          op: "expunge",
          uids: left,
        });
      } catch (error) {
        if (
          error instanceof EndSessionError &&
          error.message === WRITE_UNKNOWN
        ) {
          return "unknown";
        }
        throw error;
      }
      if ("refused" in answer) {
        return answer.refused;
      }
      answers.push(answer);
      const { next } = answer;
      left = next === undefined ? [] : left.filter((uid) => uid >= next);
    }
    const removed = new Set(
      answers.flatMap((answer) => [...answer.expunged, ...(answer.gone ?? [])])
    );
    this.#moved(
      selected,
      page,
      page.source.filter((uid) => removed.has(uid))
    );
    // The removals are in the map now: sent before the next page's read, whose failure answers
    // NO and drops what the writer still holds.
    await this.flush();
    for (const answer of answers) {
      absorb(selected, answer);
    }
    return page.source.every((uid) => removed.has(uid)) ? null : "cannot";
  }

  /** One page of a MOVE: its COPYUID in an untagged OK, then its expunges (RFC 6851 §4.3). */
  #moved(
    selected: Selected,
    page: CopiedPage,
    expunged: readonly number[]
  ): void {
    const code = copyUid(page);
    if (code !== null) {
      statusResponse(this.w, null, "OK", code, "Moved");
    }
    this.#removeOwn(selected, expunged);
  }

  /**
   * APPEND (RFC 9051 §6.3.12, RFC 4315's APPENDUID): refused before its literal past APPENDLIMIT
   * (`[TOOBIG]`), for a missing Mailbox (`[TRYCREATE]`) or without the `i` right; else the literal
   * streams into a recorded Upload and the Account imports it as a new message (`docs/imap-conformance.md` W4).
   */
  async #append(event: Extract<ParseEvent, { kind: "append" }>): Promise<void> {
    this.#meter.commands += 1;
    const { tag } = event;
    if (this.#state === "notAuthenticated") {
      statusResponse(
        this.w,
        tag,
        "BAD",
        null,
        "APPEND is not valid in this state"
      );
      return;
    }
    await this.#revalidate();
    try {
      await this.#appendMessage(event);
    } catch (error) {
      this.#refused(tag, error);
    }
  }

  /** The Mailbox an APPEND may go to; null once its NO is written, before the literal. */
  async #appendTarget(
    event: Extract<ParseEvent, { kind: "append" }>
  ): Promise<Listed | null> {
    if (event.size > this.#deps.appendLimit) {
      this.#refuse(event.tag, "tooLarge");
      return null;
    }
    const into = await this.#resolve(event.mailbox);
    if (into === null) {
      this.#refuse(event.tag, "nonexistent", "TRYCREATE");
      return null;
    }
    // The caller's letters on it, from their Role or share (ADR 0057 R11), and of a restricted app
    // password mail:compose, which `i` alone does not show (ADR 0065); the Account has the last word.
    if (
      !into.rights.includes("i") ||
      opLacks((this.#caller as VerifiedCaller).scope?.allow, "append")
    ) {
      this.#refuse(event.tag, "noPerm");
      return null;
    }
    return into;
  }

  /**
   * Whether the caller copies new Emails into a Mailbox (the target of a COPY or MOVE across
   * Accounts): `i` there, from their Role. A Mailbox share's `i` creates by APPEND alone, as the
   * store holds it (`createsIn`).
   */
  #creates(into: Listed): boolean {
    const role = (this.#caller as VerifiedCaller).roles[into.accountId];
    return (
      into.rights.includes("i") &&
      role !== undefined &&
      roleLetters(role).includes("i")
    );
  }

  async #appendMessage(
    event: Extract<ParseEvent, { kind: "append" }>
  ): Promise<void> {
    const { tag } = event;
    const into = await this.#appendTarget(event);
    if (into === null) {
      return;
    }
    this.#parser.acceptAppend();
    const upload = await this.#upload(event.size, into.accountId);
    if (upload === null) {
      this.#refuse(tag, "retry");
    }
    if (upload !== null && upload !== "bad") {
      await this.#appended(event, into, upload);
    }
  }

  /** The Account's import of an uploaded APPEND literal, answered with APPENDUID or its refusal. */
  async #appended(
    event: Extract<ParseEvent, { kind: "append" }>,
    into: Listed,
    upload: { blobId: string; sha256: string; size: number }
  ): Promise<void> {
    const { tag } = event;
    const patch = flagPatch(event.flags ?? [], "add");
    const answer = await this.#op<"append">(
      {
        flags: { deleted: patch.deleted, keywords: [...patch.keywords] },
        mailboxId: into.id,
        op: "append",
        receivedAt: new Date(event.date ?? Date.now()).toISOString(),
        upload,
      },
      into.accountId
    );
    if ("refused" in answer) {
      this.#refuse(tag, answer.refused, "TRYCREATE");
      return;
    }
    const selected = this.#selected;
    if (
      selected?.accountId === into.accountId &&
      selected.mailboxId === into.id
    ) {
      await this.#syncAfterWrite();
    }
    const code = {
      code: "APPENDUID",
      uidValidity: answer.uidValidity,
      uids: [[answer.uid, answer.uid]],
    } as const;
    statusResponse(this.w, tag, "OK", code, "APPEND completed");
  }

  /**
   * Streams an accepted APPEND literal into a new Upload. Null when R2 failed, the rest of the
   * literal read and dropped; `bad` when the line did not end after the literal, its BAD written.
   * The Upload of either, or of a connection closed mid-literal, is deleted.
   */
  async #upload(
    size: number,
    accountId: string
  ): Promise<{ blobId: string; sha256: string; size: number } | "bad" | null> {
    const { readable, writable } = new TransformStream<
      Uint8Array,
      Uint8Array
    >();
    const abort = new AbortController();
    const store = blobAccess(this.#deps.bucket, accountId).storeUploadStream;
    this.#spend(1);
    const storing = settled(store?.(readable, size, abort.signal));
    let ended: "done" | "failed" | ParseEvent;
    try {
      ended = await this.#pumpLiteral(writable.getWriter());
    } catch (error) {
      abort.abort();
      throw error;
    }
    if (ended !== "done") {
      abort.abort();
    }
    const stored = await storing;
    if (typeof ended === "object") {
      await this.#handle(ended);
      return "bad";
    }
    return ended === "failed" || stored === true ? null : stored;
  }

  /**
   * An accepted APPEND literal into `writer`: its continuation, then each chunk as the parser
   * yields it, to the literal's end; `failed` when the writer refused a chunk, or the event that
   * came in place of the end.
   */
  async #pumpLiteral(
    writer: WritableStreamDefaultWriter<Uint8Array>
  ): Promise<"done" | "failed" | ParseEvent> {
    let failed = false;
    /* oxlint-disable no-await-in-loop -- one literal's events, in order, at the client's pace */
    for (;;) {
      const event = await this.#nextEvent();
      if (event.kind === "continue") {
        continuation(this.w, "Ready");
        await this.flush();
      } else if (event.kind === "appendData") {
        // The parser reuses its chunk after the next `next()`: the put gets a copy.
        failed ||=
          (await settled(writer.write(new Uint8Array(event.bytes)))) === null;
      } else if (event.kind === "appendDone") {
        failed ||= (await settled(writer.close())) === null;
        return failed ? "failed" : "done";
      } else {
        return event;
      }
    }
    /* oxlint-enable no-await-in-loop */
  }

  /** The parser's next event, reading the connection until there is one. */
  async #nextEvent(): Promise<ParseEvent> {
    for (;;) {
      const event = this.#parser.next();
      if (event !== null) {
        return event;
      }
      // oxlint-disable-next-line no-await-in-loop -- input is read only when the parser needs it
      if (!(await this.#read())) {
        throw new EndSessionError("Connection closed", null);
      }
    }
  }

  /** A sync point after a write that happened: a delta the Account does not answer waits for the next. */
  async #syncAfterWrite(): Promise<void> {
    try {
      await this.#sync();
    } catch (error) {
      if (!(error instanceof UnansweredError)) {
        throw error;
      }
    }
  }

  // ---------------------------------------------------------------- Mailbox writes

  /** One Mailbox write; the namespace is read again before the next command names a Mailbox. */
  async #mailboxSet(
    tag: string,
    set: Extract<ImapOp, { op: "mailboxSet" }>["set"],
    accountId: string
  ): Promise<boolean> {
    const answer = await this.#op<"mailboxSet">(
      { op: "mailboxSet", set },
      accountId
    );
    this.#lists?.byAccount.delete(accountId);
    this.#names = null;
    return "refused" in answer ? this.#refuse(tag, answer.refused) : false;
  }

  /** CREATE (RFC 9051 §6.3.4); with USE (RFC 6154) `NO [USEATTR]`: roles are fixed (M3). */
  async #create(command: Of<"CREATE">): Promise<boolean> {
    if (command.use !== null && command.use.length > 0) {
      const code = { code: "USEATTR" } as const;
      statusResponse(
        this.w,
        command.tag,
        "NO",
        code,
        "Special-use roles are fixed"
      );
      return true;
    }
    const names = await this.#refreshNames();
    const name = newName(command.mailbox);
    if (names.some((m) => m.name === name)) {
      return this.#refuse(command.tag, "alreadyExists");
    }
    const place = placeOf(names, name, this.#accountId, this.#rev2);
    if (place === null) {
      return this.#refuse(command.tag, "cannot");
    }
    const { accountId, ...at } = place;
    return this.#mailboxSet(
      command.tag,
      { action: "create", ...at },
      accountId
    );
  }

  /** DELETE (RFC 9051 §6.3.5): its Emails go as Mailbox/set's `onDestroyRemoveEmails` takes them. */
  async #delete(command: Of<"DELETE">): Promise<boolean> {
    const m = await this.#resolve(command.mailbox);
    if (m === null) {
      return this.#refuse(command.tag, "nonexistent");
    }
    return this.#mailboxSet(
      command.tag,
      { action: "destroy", mailboxId: m.id },
      m.accountId
    );
  }

  /**
   * RENAME (RFC 9051 §6.3.6): MAILBOXID and UIDs stay (RFC 8474 §4); missing levels above the new
   * name are made. `RENAME INBOX`, which moves its messages, is `NO [CANNOT]` in v1 (`docs/imap-conformance.md` N4).
   */
  async #rename(command: Of<"RENAME">): Promise<boolean> {
    const names = await this.#refreshNames();
    const from = names.find(
      (m) => m.name === canonicalName(command.mailbox) && !m.noselect
    );
    if (from === undefined) {
      return this.#refuse(command.tag, "nonexistent");
    }
    if (from.name === "INBOX") {
      const code = { code: "CANNOT" } as const;
      statusResponse(
        this.w,
        command.tag,
        "NO",
        code,
        "RENAME INBOX is not supported"
      );
      return true;
    }
    const name = newName(command.newName);
    if (names.some((m) => m.name === name)) {
      return this.#refuse(command.tag, "alreadyExists");
    }
    // Under itself would make the levels between, then refuse the move as a cycle.
    if (name.startsWith(`${from.name}${DELIMITER}`)) {
      const code = { code: "CANNOT" } as const;
      statusResponse(
        this.w,
        command.tag,
        "NO",
        code,
        "Cannot rename a mailbox under itself"
      );
      return true;
    }
    // RENAME moves no Mailbox between Accounts, nor under a namespace's own level.
    const place = placeOf(names, name, this.#accountId, this.#rev2);
    if (place?.accountId !== from.accountId) {
      return this.#refuse(command.tag, "cannot");
    }
    const { accountId, ...at } = place;
    return this.#mailboxSet(
      command.tag,
      { action: "rename", mailboxId: from.id, ...at },
      accountId
    );
  }

  /** SUBSCRIBE and UNSUBSCRIBE: the caller's own `isSubscribed` (ADR 0015). */
  async #subscribe(command: Of<"SUBSCRIBE" | "UNSUBSCRIBE">): Promise<boolean> {
    const m = await this.#resolve(command.mailbox);
    if (m === null) {
      return this.#refuse(command.tag, "nonexistent");
    }
    const answer = await this.#op<"subscribe">(
      {
        mailboxId: m.id,
        op: "subscribe",
        subscribed: command.name === "SUBSCRIBE",
      },
      m.accountId
    );
    this.#names = null;
    this.#lists?.byAccount.delete(m.accountId);
    return "refused" in answer
      ? this.#refuse(command.tag, answer.refused)
      : false;
  }

  // ---------------------------------------------------------------- ACL and QUOTA reads

  /** MYRIGHTS (RFC 4314 §3.5): the caller's letters on the Mailbox, from their Role or share. */
  async #myRights(command: Of<"MYRIGHTS">): Promise<boolean> {
    const m = await this.#resolve(command.mailbox);
    if (m === null) {
      return this.#refuse(command.tag, "nonexistent");
    }
    this.w.untagged().atom("MYRIGHTS").string(m.name);
    this.w.atom(aclRights(m.rights)).end();
    return false;
  }

  /** The ACL identifier of the User owning an Account; null for a Shared Account, which has none. */
  #ownerOf(accountId: string): string | null {
    if (accountId === this.#accountId) {
      return this.#actsAsShared
        ? null
        : (this.#caller as VerifiedCaller).primaryAddress.toLowerCase();
    }
    const name = this.#accounts?.names.find((n) => n.accountId === accountId);
    return name?.kind === "personal" ? name.address : null;
  }

  /**
   * GETACL (RFC 4314 §3.3), for a caller holding `a`: a Personal Account's owner with every right,
   * then each Grant holder with their Role's rights there (ADR 0069), then each other Object share
   * of the Mailbox (ADR 0038). SETACL still writes only shares: a Grant is changed by Grant/set.
   */
  async #getAcl(command: Of<"GETACL">): Promise<boolean> {
    const m = await this.#resolve(command.mailbox);
    const answer =
      m && (await this.#op<"acl">({ mailboxId: m.id, op: "acl" }, m.accountId));
    if (m === null || answer === null || "missing" in answer) {
      return this.#refuse(command.tag, "nonexistent");
    }
    if ("refused" in answer) {
      return this.#refuse(command.tag, answer.refused);
    }
    const entries = await this.#aclEntries(m, answer.shares);
    this.w.untagged().atom("ACL").string(m.name);
    for (const [identifier, rights] of entries) {
      this.w.string(identifier).atom(aclRights(rights));
    }
    this.w.end();
    return false;
  }

  /**
   * GETACL's identifiers and letters: the owner's; each Grant holder's, their Role's letters with
   * any share's of theirs, as their MYRIGHTS shows them (`grantRights`); then each other share's by
   * its sharee's identifier, leaving out a Principal the caller may not see, as unknown (ADR 0031).
   */
  async #aclEntries(
    m: Listed,
    shares: readonly [string, string][]
  ): Promise<[string, string][]> {
    const listed = await this.#grantHolders(m.accountId);
    const holders = listed.filter((holder) => holder.id !== null);
    const shared = new Map(shares);
    const others = shares.filter(
      ([id]) => !holders.some((holder) => holder.principalId === id)
    );
    const principals = others.length === 0 ? [] : await this.#principals();
    const owner = this.#ownerOf(m.accountId);
    return [
      ...(owner === null
        ? []
        : [[owner, ownerRights(m.hasRole)] as [string, string]]),
      ...holders.map((holder): [string, string] => [
        holder.email,
        grantRights(
          holder.role,
          shared.get(holder.principalId) ?? "",
          m.hasRole
        ),
      ]),
      ...others.flatMap(([id, letters]): [string, string][] => {
        const email = principals.find((p) => p.id === id)?.email;
        return email === undefined ? [] : [[email, letters]];
      }),
    ];
  }

  async #grantHolders(
    accountId: string
  ): Promise<Awaited<ReturnType<SessionDeps["grantHolders"]>>> {
    this.#spend(1);
    try {
      return await this.#deps.grantHolders(accountId);
    } catch (error) {
      throw this.#failed("grantHolders", error);
    }
  }

  async #principals(): Promise<{ id: string; email: string }[]> {
    this.#spend(1);
    try {
      return await this.#deps.principals(this.#caller as VerifiedCaller);
    } catch (error) {
      throw this.#failed("principals", error);
    }
  }

  /**
   * SETACL and DELETEACL (RFC 4314 §3.1, §3.2), for a holder of `a` on the Mailbox: one User's
   * Mailbox share, by the identifier GETACL prints, written as JMAP's `shareWith` writes it (ADR
   * 0057 slice 8). A DELETEACL is a SETACL of no rights. `anyone`, a negative identifier and the
   * owner's are no share's, so `[CANNOT]`; one naming no User the caller may see, `[NONEXISTENT]`.
   */
  async #setAcl(command: Of<"SETACL" | "DELETEACL">): Promise<boolean> {
    const change = aclChange(
      command.identifier,
      command.name === "SETACL" ? command.rights : ""
    );
    if ("bad" in change) {
      statusResponse(this.w, command.tag, "BAD", null, change.bad);
      return true;
    }
    const m = await this.#administered(command);
    const target = m && (await this.#sharee(command.tag, change.identifier, m));
    if (!(m && target)) {
      return true;
    }
    const { letters, mode } = change;
    const answer = await this.#op<"setAcl">(
      { ...target, letters, mailboxId: m.id, mode, op: "setAcl" },
      m.accountId
    );
    return "refused" in answer
      ? this.#refuse(command.tag, answer.refused)
      : false;
  }

  /**
   * The Principal and User a SETACL's identifier names on `m`, of those the caller may see
   * (`aclTarget`); null once its NO is written.
   */
  async #sharee(
    tag: string,
    identifier: string,
    m: Listed
  ): Promise<{ principalId: string; userId: string } | null> {
    if (shareless(identifier, this.#ownerOf(m.accountId))) {
      const code = { code: "CANNOT" } as const;
      statusResponse(this.w, tag, "NO", code, "No share for that identifier");
      return null;
    }
    this.#spend(1);
    let target: { principalId: string; userId: string } | null;
    try {
      target = await this.#deps.aclTarget(
        this.#caller as VerifiedCaller,
        identifier
      );
    } catch (error) {
      throw this.#failed("aclTarget", error);
    }
    if (target === null) {
      const code = { code: "NONEXISTENT" } as const;
      statusResponse(this.w, tag, "NO", code, "No such user");
    }
    return target;
  }

  /**
   * The Mailbox an ACL command names, when the caller holds `a` on it (RFC 4314 §4); null once its
   * NO is written.
   */
  async #administered(command: {
    tag: string;
    mailbox: string;
  }): Promise<Listed | null> {
    const m = await this.#resolve(command.mailbox);
    if (m === null) {
      this.#refuse(command.tag, "nonexistent");
      return null;
    }
    if (!m.rights.includes("a")) {
      this.#refuse(command.tag, "noPerm");
      return null;
    }
    return m;
  }

  /**
   * LISTRIGHTS (RFC 4314 §3.4), for a caller holding `a` on the Mailbox; an empty identifier is BAD,
   * as SETACL's is.
   */
  async #listRights(command: Of<"LISTRIGHTS">): Promise<boolean> {
    if (command.identifier === "") {
      statusResponse(this.w, command.tag, "BAD", null, "Empty identifier");
      return true;
    }
    const m = await this.#administered(command);
    if (m === null) {
      return true;
    }
    const [required, ...optional] = listRights(
      command.identifier,
      this.#ownerOf(m.accountId)
    );
    this.w.untagged().atom("LISTRIGHTS").string(m.name);
    this.w.string(command.identifier).string(required ?? "");
    for (const rights of optional) {
      this.w.atom(rights);
    }
    this.w.end();
    return false;
  }

  /** `* QUOTA root (STORAGE used limit)` (RFC 9208 §4.2.1). */
  #writeQuota(root: string, quota: { used: number; limit: number }): void {
    const [used, limit] = storage(quota);
    this.w.untagged().atom("QUOTA").string(root).open();
    this.w.atom("STORAGE").number(used).number(limit).close().end();
  }

  /** The Account's quota, or null when the caller is shown none: a sharee (ADR 0038). */
  async #quotaOf(
    accountId: string
  ): Promise<{ used: number; limit: number } | null> {
    const { quota } = await this.#op<"quota">({ op: "quota" }, accountId);
    return quota;
  }

  /**
   * GETQUOTAROOT (RFC 9208 §4.1.2): each Account is one quota root, "" for the Personal Account,
   * else its level's name; the name need not exist yet.
   */
  async #getQuotaRoot(command: Of<"GETQUOTAROOT">): Promise<boolean> {
    const names = this.#names ?? (await this.#refreshNames());
    const root = accountOf(
      names,
      canonicalName(command.mailbox),
      this.#accountId
    );
    const quota = root && (await this.#quotaOf(root.accountId));
    this.w.untagged().atom("QUOTAROOT").string(command.mailbox);
    if (root && quota) {
      this.w.string(root.root).end();
      this.#writeQuota(root.root, quota);
    } else {
      this.w.end();
    }
    return false;
  }

  /** GETQUOTA (RFC 9208 §4.1.1) of a root GETQUOTAROOT names. */
  async #getQuota(command: Of<"GETQUOTA">): Promise<boolean> {
    const names = this.#names ?? (await this.#refreshNames());
    const root = accountOf(names, command.root, this.#accountId);
    const quota =
      root?.root === command.root ? await this.#quotaOf(root.accountId) : null;
    if (quota === null) {
      const code = { code: "NONEXISTENT" } as const;
      statusResponse(this.w, command.tag, "NO", code, "No such quota root");
      return true;
    }
    this.#writeQuota(command.root, quota);
    return false;
  }

  /** SETQUOTA: quotas are the Operator's, and QUOTASET is not advertised (RFC 9208 §4.1.3). */
  #setQuota(command: Command): boolean {
    const code = { code: "NOPERM" } as const;
    statusResponse(
      this.w,
      command.tag,
      "NO",
      code,
      "Quotas are set by the Operator"
    );
    return true;
  }
}
