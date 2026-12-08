// The context every method runs in, and what the caller (the Account Durable Object) supplies.
import type { DeliveryRecord, Permission, Role } from "@cubby/model";
import type { Result } from "@cubby/result";
import type {
  AccountStore,
  Db,
  DestroyBudget,
  DestroyedDraft,
  SearchBudget,
  ShareAccess,
  ShareActor,
  ShareTarget,
  Subscriber,
} from "@cubby/store";

import { MAX_BUFFERED } from "./buffered";
import type { JmapError } from "./errors";
import type { ParseAllowance } from "./parse-allowance";

/** Server limits advertised in the Session. */
export interface Limits {
  maxCallsInRequest: number;
  maxObjectsInGet: number;
  maxObjectsInSet: number;
  /**
   * The `limit` of a /query that gives none or null, and the maximum one. RFC 8620 §5.5 would clamp
   * a null limit to the maximum; 50 is kept because aerc 0.22 omits `limit`, and a command on
   * every marked message fetches their whole Threads in one Thread/get then Email/get of every
   * emailId, which can pass `maxObjectsInGet` once its query returns 500 ids.
   */
  queryDefaultLimit: number;
  queryMaxLimit: number;
  /** Default and maximum `maxChanges` of a /changes. */
  defaultMaxChanges: number;
  maxMaxChanges: number;
  /** Email/import accepts at most this many Emails per call. */
  maxImport: number;
  /**
   * RFC 9404 `maxSizeBlobSet`: the largest blob Blob/upload or Blob/copy creates, and the most bytes
   * Blob/get returns inline for one blob. The methods never go above `MAX_BUFFERED`, the default; a
   * lower `maxSizeUpload` lowers it.
   */
  maxSizeBlobSet?: number;
  /**
   * The Session's `maxSizeUpload`: the largest Upload Email/import takes when the blob access can
   * stream one (`BlobAccess.streamUpload`); without it, or without streaming, the buffered limit.
   */
  maxSizeUpload?: number;
}

export const DEFAULT_LIMITS: Limits = {
  defaultMaxChanges: 1024,
  maxCallsInRequest: 16,
  maxImport: 50,
  maxMaxChanges: 4096,
  maxObjectsInGet: 500,
  maxObjectsInSet: 500,
  maxSizeBlobSet: MAX_BUFFERED,
  queryDefaultLimit: 50,
  queryMaxLimit: 500,
};

/**
 * Blob access for one Account, supplied by the caller (R2 in production).
 * Every method resolves `null` for an unknown blob.
 */
export interface BlobAccess {
  /** Writes an Upload; the method layer records its quota usage after the write. */
  storeUpload?: (
    bytes: Uint8Array
  ) => Promise<{ blobId: string; size: number; sha256: string }>;
  /**
   * `storeUpload` from a stream of exactly `size` bytes, hashed on the way, so none of it is held.
   * The object's metadata has no SHA-256, known only once the put has begun; the record holds it.
   * Once `signal` aborts, the stream and the put are abandoned, an object the put still landed is
   * deleted, and it rejects with the signal's reason.
   */
  storeUploadStream?: (
    body: ReadableStream<Uint8Array>,
    size: number,
    signal?: AbortSignal
  ) => Promise<{ blobId: string; size: number; sha256: string }>;
  /**
   * Copies the source's decoded bytes to the Share key with the supplied metadata. `meta.size` is
   * the source size from `size`, so the copy can stream with a known length.
   */
  copyToShare?: (
    blobId: string,
    token: string,
    meta: { shareId: string; name: string; type: string; size: number }
  ) => Promise<void>;
  /**
   * Deletes the Share copy at `token` after its store commit failed. Without it the object is left
   * for reconciliation.
   */
  deleteShareCopy?: (token: string) => Promise<void>;
  /**
   * The byte size of any blobId of this Account without reading its bytes (R2 `head`; for a part,
   * its decoded size), or `null` for an unknown blob. `undefined` means the size is not cheaply
   * known (an encoded part): the caller bounds it with `sizeBound` before reading it.
   */
  size?: (blobId: string) => Promise<number | null | undefined>;
  /**
   * At least the decoded size of a blobId, without reading its bytes, or `null` for an unknown blob.
   * For an encoded part it is a bound from the encoded length: base64 decodes to at most three
   * quarters of it, quoted-printable to at most all of it. Buffered methods refuse a blob whose
   * bound passes their limit unread (ADR 0015,
   * docs/adr/0015-per-user-mailbox-state-and-buffered-limits.md).
   */
  sizeBound?: (blobId: string) => Promise<number | null>;
  /**
   * The exact decoded size of a blobId, counted while streaming its bytes so none are held; `null`
   * for an unknown blob. Share create uses it for an encoded part, which `size` cannot answer.
   */
  measure?: (blobId: string) => Promise<number | null>;
  /** `length` bytes at `offset` of the stored message `hash` (`acct/<accountId>/<hash>`). */
  readRange: (
    hash: string,
    offset: number,
    length: number
  ) => Promise<Uint8Array | null>;
  /** The bytes of any blobId of this Account: `b<hash>`, `u<random>` or a decoded `p...` part. */
  read: (blobId: string) => Promise<Uint8Array | null>;
  /**
   * One read of a blob as a stream, so none of it is held: a `b`, `u` or `s` object, or a part
   * blobId's decoded bytes; null for an unknown blob. `range` reads `length` bytes (at least one) at
   * `offset` of a whole object, cut at its end; a part blobId takes no range.
   */
  open?: (
    blobId: string,
    range?: { offset: number; length: number }
  ) => Promise<ReadableStream<Uint8Array> | null>;
  /**
   * Stores raw bytes under their content hash and returns the hash (lowercase base32 sha256).
   * `kind` labels the object's metadata: a delivered or created `message` (the default), a Sieve
   * script source or a Submission's final MIME. When `stored(hash)` answers true the object is
   * already in R2 and kept, so the put is skipped and the first write's metadata stays. With
   * `scratch` the bytes then go to a fresh scratch key instead, deleted once they land, so the call
   * takes a write's time without touching the stored object.
   */
  storeMessage: (
    raw: Uint8Array,
    options?: {
      kind?: "message" | "sieve" | "submission";
      stored?: (hash: string) => boolean;
      scratch?: boolean;
    }
  ) => Promise<{ hash: string; size: number }>;
  /**
   * Streams the Upload `upload.blobId`, whose size and SHA-256 were recorded when it was made, into
   * the message key of that hash, parsing it on the way as the import path does (no envelope, no
   * trusted authentication results); null when the Upload is missing. Memory does not grow with
   * the message. The hash is listed in `written` before the put starts. With `store: false` (a
   * content root already holds the hash) nothing is listed or put: the Upload is only parsed and
   * its hash checked; with `store: "scratch"` it is put, checked by its hash, into a fresh scratch
   * key deleted once it lands, and nothing is listed, so the call takes a write's time. Throws
   * `UploadDigestError` when the Upload does not match its record and `StreamDeadlineError` past
   * the message's scaled deadline, both terminal; any other error is an R2 fault that a retry can
   * get past.
   */
  streamUpload?: (
    upload: { blobId: string; sha256: string; size: number },
    written: { hash: string; size: number }[],
    options: {
      receivedAt: string;
      /** False to parse only, "scratch" to put to a scratch key; true by default. */
      store?: boolean | "scratch";
      /** Tests only: the deadline in milliseconds. */
      deadline?: number;
    }
  ) => Promise<StreamedMessage | null>;
  /**
   * `streamUpload` from any stored message whose SHA-256 is known: one read of `source.open()`,
   * another Account's message for Email/copy, streamed into this Account's message key of
   * `source.sha256` and parsed on the way, or with `store: false` only parsed and hashed. With
   * `trustAuth` its authentication results are read, as Email/copy reads them. Null when the source
   * is missing; it throws as `streamUpload` does.
   */
  streamMessage?: (
    source: {
      open: () => Promise<ReadableStream<Uint8Array> | null>;
      sha256: string;
      size: number;
    },
    written: { hash: string; size: number }[],
    options: {
      receivedAt: string;
      store?: boolean;
      trustAuth?: boolean;
      /** Tests only: the deadline in milliseconds. */
      deadline?: number;
    }
  ) => Promise<StreamedMessage | null>;
}

/** One Upload read, stored under its content hash and parsed before the Account's commit. */
export interface PreparedMessage {
  hash: string;
  size: number;
  /** Parsed without placement; the commit sets `receivedAt`. */
  record: DeliveryRecord;
  /**
   * When the plan was made, for a hash every root held at zero refs then and the preparation wrote
   * again: the commit revives its row, unless the blob delete job removed it since.
   */
  revivedSince?: number;
}

/** The Email/import Uploads the Account prepared for one request before its commits. */
export interface PreparedImports {
  /** The prepared message of an Upload, or undefined: the commit then reads and writes it itself. */
  take: (blobId: string) => PreparedMessage | undefined;
  /**
   * Why an Upload over the buffered limit has no prepared message, as the commit's SetError:
   * `rateLimit` when a retry can prepare it, else the terminal refusal.
   */
  refusal: (blobId: string) => JmapError;
  /**
   * Every object the preparation wrote. One no Email holds after the request (a refused creation, a
   * failed request) is the caller's to make eligible for the blob delete job.
   */
  written: readonly { hash: string; size: number }[];
}

/** A message streamed into its key (`BlobAccess.streamUpload`, `streamMessage`), parsed on the way. */
export interface StreamedMessage {
  hash: string;
  size: number;
  record: DeliveryRecord;
  warnings: string[];
}

/** Limits Email/set passes to the MIME builder. */
export interface MimeBuildOptions {
  /**
   * The draft limit (`draftAttachmentLimit`, `urn:cubby:ext` `maxSizeAttachmentsPerDraft`): the
   * most decoded bytes of blob-sourced parts one draft may carry, counted per occurrence and checked
   * before any blob is read. It is above the advertised `maxSizeAttachmentsPerEmail`, the send cap,
   * and at most `MAX_DRAFT_ATTACHMENTS`, so the generated message fits `MAX_BUFFERED`.
   */
  maxSizeAttachments?: number;
  /**
   * Called with about the size of the message, once every blob is sized and before any is read; an
   * error it returns refuses the build, as the request's parse allowance does (ADR 0047).
   */
  admit?: (size: number) => JmapError | null;
}

/**
 * Builds the raw RFC 5322 bytes of a draft from an Email/set create object (RFC 8621 §4.6),
 * reading any referenced blobIds through `blobs`. Supplied by the caller; without one, Email/set
 * create is refused.
 */
export interface MimeBuilder {
  build: (
    email: Readonly<Record<string, unknown>>,
    blobs: BlobAccess,
    options?: MimeBuildOptions
  ) => Promise<Result<Uint8Array, JmapError>>;
}

type ReservationResult =
  | Result<void, JmapError>
  | Result<{ day: string }, JmapError>;

/** What Import/set needs of the Worker that runs the pull. */
export interface ImportHooks {
  /** Why another Import may not start now (a rate limit), or null; records the start when not. */
  admit: () => Promise<string | null>;
  /** Why the pull may not connect to `host` (lowercased), or null when it may. */
  refuseHost: (host: string) => string | null;
  /** The password sealed for the Account's storage, bound to the Import's id. */
  seal: (importId: string, password: string) => Promise<string>;
  /** Schedules the Account's import job, once a create or a resume is written. */
  wake: () => void;
}

/**
 * One Account as the request sees it. Optional hooks fail closed: a method that needs a missing one
 * answers `serverFail`, "<hook> is not configured" (Identity/set create without `addresses` is
 * `forbidden`). R2 writes through `blobs` precede the synchronous store commit that references them;
 * a refused commit can leave an unreferenced object for reconciliation. The caller serializes each
 * Account's asynchronous mutations in its operation gate.
 */
export interface AccountBinding {
  accountId: string;
  role: Role;
  /**
   * The only Permissions the caller's app password holds (ADR 0065), absent when unrestricted: the
   * dispatcher refuses a call its method's needs are not met for, and a `/set` each object.
   */
  allow?: readonly Permission[];
  /** A read-only app password's call (ADR 0056): a Mailbox's `myRights` keep only the read rights. */
  readOnly?: true;
  store: AccountStore;
  /**
   * Whose `isSubscribed` Mailbox methods read and write (RFC 8621 §2, per User): the calling User's
   * id, or null (the default) for the Personal Account's owner and calls with no User behind them.
   */
  subscriber?: Subscriber;
  /**
   * The Account is a Shared Account, which no User owns (docs/jmap-conformance.md CAL2: who
   * writes a Calendar's shared name and an event's owner's copy; M8, CAL2 and K2: a Grant holder is
   * subscribed to a Mailbox, a Calendar and an Address book by default). False by default.
   */
  sharedAccount?: boolean;
  /**
   * The caller's Object shares here, read once for the call, when they reach the Account by shares
   * (ADR 0031): alone, with `role` null, or beside a Grant, whose rights they add to. Absent for the
   * owner and for a Grant holder with no share, whose calls never read the shares table.
   */
  shares?: ShareAccess;
  /**
   * The caller has no Grant here, only Object shares: `role` is then a stand-in that gives nothing,
   * and only what `shares` gives is theirs.
   */
  sharesOnly?: boolean;
  /**
   * What a `shareWith` write needs: whether the Operator lets Users share (`sharing.objects`), who
   * writes, and the Principals the edge resolved for the call (`InternalContext.shareTargets`).
   * Without it every `shareWith` write is `forbidden`.
   */
  sharing?: {
    enabled: boolean;
    actor: ShareActor;
    targets: ReadonlyMap<string, ShareTarget>;
  };
  /**
   * The calling User as the edge names them: their Principal id, display name, Primary Address and
   * the Addresses of their Personal Account. A sharee's Participant identities in a shared Calendar
   * are their own Addresses (ADR 0031, conformance item CAL8), and a change made by a User other
   * than the owner names them in its CalendarEventNotification (JMAP Calendars 7).
   */
  caller?: {
    principalId: string | null;
    name: string;
    email: string | null;
    addresses: readonly string[];
  };
  /** The same database the store runs on; the JMAP layer only reads through it. */
  db: Db;
  /**
   * Without it the methods that read blobs (Email/import, Email/copy on either Account, Email/parse,
   * Email/get for body values or part headers) answer `serverFail`. A configured reader with no bytes
   * for a stored message is a data fault: that body value is empty with `isEncodingProblem: true`.
   */
  blobs?: BlobAccess;
  mimeBuilder?: MimeBuilder;
  /**
   * The Account's Addresses from the Directory, lowercased. When present, Identity/set create refuses
   * any other address with forbiddenFrom.
   */
  addresses?: ReadonlySet<string>;
  /** Capabilities this Account supports; every capability when absent. */
  capabilities?: ReadonlySet<string>;
  /**
   * Atomic Domain and server recipient reservations; EmailSubmission/set create answers `serverFail`
   * without them. `reserve` checks and reserves both budgets: a refusal is a wire error (normally
   * `rateLimit`), a platform fault throws. Success carries the Directory's UTC reservation `day`,
   * persisted as the Submission's `reservationDay` and passed back to `release` by cancellation and
   * failed creation. The caller calls `markSubmissionReservationReleased` only after a release
   * succeeds, so a failed one is retried; suspension releases only recipients without a provider id.
   * A timeout after the Directory applied a release stays ambiguous: the counter API has no
   * reservation id.
   */
  outbound?: {
    reserve: (
      domain: string,
      count: number
    ) => ReservationResult | Promise<ReservationResult>;
    release: (
      domain: string,
      count: number,
      day?: string
    ) => void | Promise<void>;
  };
  /** Structured operational log (names and counts, never message content); console.log when absent. */
  log?: (event: string, fields: Record<string, unknown>) => void;
  /**
   * The Email/import Uploads `prepareImports` read, wrote and parsed for this request before it
   * entered the Account's serialised section.
   */
  preparedImports?: PreparedImports;
  /**
   * Whether the blob delete job removed the object of a prepared message whose row its preparation
   * revived (`revivedSince`) since then: its row is gone, or the job recorded the hash as deleted
   * since. Email/import refuses such a message retryably.
   */
  revivedDeleted?: (message: PreparedMessage) => boolean;
  /**
   * Queues the store of a draft an undo destroyed (`restoreDraft`) for the Account's job, as a
   * failed send's is, when the request may not parse it any more (ADR 0047).
   */
  restoreLater?: (
    draft: DestroyedDraft,
    ids: { emailId: string; submissionId: string }
  ) => void;
  /**
   * The server-side pull import's Worker side; Import/set create is refused without it.
   */
  imports?: ImportHooks;
  /** Canonical origin for public Share links, e.g. https://mail.example.org. */
  shareBaseUrl?: string;
  /** Multipart upload support is advertised only when this hook is configured. */
  shareUploadUrl?: (input: {
    accountId: string;
    name: string;
    type: string;
    size: number;
  }) => Promise<Result<Record<string, unknown>, JmapError>>;
}

/** What Email/copy needs of one source Email (RFC 8621 §4.7). */
export interface RemoteEmail {
  blobHash: string;
  receivedAt: string;
  keywords: readonly string[];
  /** The parts its message's scan opens, from its stored structure (`knownParts`). */
  parts?: number;
}

/**
 * An Account of the caller that another process serves (another Durable Object), usable only as
 * the source of Email/copy and Blob/copy. The only write is `destroyEmails`, which the source
 * authorizes itself.
 */
export interface RemoteAccount {
  accountId: string;
  /** The caller's Role on the source, from the forwarded roles; the source still checks it itself. */
  role: Role;
  /** Read access to the source's blobs; its write members are never called. */
  blobs: BlobAccess;
  /**
   * Asks the source Account, which checks the caller's Role itself, for its Email state and the
   * listed Emails (null for an unknown id). Null when the source refuses the caller.
   */
  readEmails: (ids: readonly string[]) => Promise<{
    state: string;
    emails: Readonly<Record<string, RemoteEmail | null>>;
  } | null>;
  /**
   * Email/copy `onSuccessDestroyOriginal` (RFC 8621 §4.7): the source destroys the listed Emails
   * that still exist and answers the implicit Email/set response, or `["error", stateMismatch]`
   * for a stale `destroyFromIfInState`. Ids it refuses (the caller's Role there cannot destroy) are
   * `notDestroyed` with `forbidden`. Rejects only on a platform fault.
   */
  destroyEmails: (
    ids: readonly string[],
    ifInState: string | null | undefined
  ) => Promise<[string, Args]>;
  /**
   * ContactCard/copy (RFC 9610 §3.6): the source's ContactCard state and the listed cards' Cards,
   * as stored (null for an unknown id); `tooLarge` when their JSON passes `COPY_CARD_BYTES`, read
   * by their sizes alone. Null when the source refuses the caller.
   */
  readCards: (ids: readonly string[]) => Promise<
    | {
        state: string;
        cards: Readonly<Record<string, Record<string, unknown> | null>>;
      }
    | "tooLarge"
    | null
  >;
  /**
   * CalendarEvent/copy (JMAP Calendars 5.10): the source's CalendarEvent state and the listed
   * events as the caller may copy them (null when it may not see one, "private" when it sees only
   * its metadata); `tooLarge` past the copy budget, read by sizes alone. Null when the source
   * refuses the caller.
   */
  readEvents: (ids: readonly string[]) => Promise<
    | {
        state: string;
        events: Readonly<
          Record<string, Record<string, unknown> | "private" | null>
        >;
      }
    | "tooLarge"
    | null
  >;
  /** `destroyEmails` for CalendarEvent/copy's originals: the implicit CalendarEvent/set response. */
  destroyEvents: (
    ids: readonly string[],
    ifInState: string | null | undefined
  ) => Promise<[string, Args]>;
  /** `destroyEmails` for ContactCard/copy's originals: the implicit ContactCard/set response. */
  destroyCards: (
    ids: readonly string[],
    ifInState: string | null | undefined
  ) => Promise<[string, Args]>;
}

/** What a method handler sees for one call. */
export interface MethodContext extends AccountBinding {
  now: () => number;
  limits: Limits;
  /** This call's result-argument budget, excluding its tuple envelope; supplied by the dispatcher. */
  responseBudget?: {
    remaining: number;
    /** Shared JSON size cache. Only measure values that will not change afterwards. */
    size: (value: unknown) => number;
  };
  /**
   * What the run's full-text searches may still read (`SEARCH_PAGES`), shared by every call of the
   * run, which is one request into the Account; supplied by the dispatcher. A call without it has
   * its own.
   */
  searchBudget?: SearchBudget;
  /**
   * What the run may still destroy (`destroyBudget`), shared by every call of the run as
   * `searchBudget` is; supplied by the dispatcher. A call without it has its own.
   */
  destroyBudget?: DestroyBudget;
  /**
   * What the run may still parse (`parseAllowance`), shared by every call of the run as
   * `searchBudget` is; supplied by the dispatcher. A call without it has its own.
   */
  parseAllowance?: ParseAllowance;
  /** Creation ids to server ids for the whole request (RFC 8620 §3.3). */
  createdIds: Map<string, string>;
  /** Another Account of the same caller, for Email/copy; null when the caller cannot reach it. */
  account: (accountId: string) => AccountBinding | null;
  /** A source Account served elsewhere, tried when `account` returns null; copy methods only. */
  remoteAccount?: (accountId: string) => RemoteAccount | null;
  /** The Request's `using` capabilities. */
  using?: ReadonlySet<string>;
  /** Appends an implicit response after this call's own, as /copy does for onSuccessDestroyOriginal. */
  emit: (name: string, args: Record<string, unknown>) => void;
}

export type Args = Record<string, unknown>;
export type MethodResult = Result<Args, JmapError>;

/**
 * The Permissions a restricted app password needs for a call (ADR 0065): `all` of them for any
 * call; one of `any` when given; for a `/set`, what each `create`, `update` and `destroy` adds, per
 * object; and what `when` adds for each argument or property a call sets. The dispatcher and the
 * edge check `all` and `any` (`restrictedRefusal`); each `/set` checks the rest per object.
 */
export interface MethodNeeds {
  readonly all: readonly Permission[];
  readonly any?: readonly Permission[];
  readonly create?: readonly Permission[];
  readonly update?: readonly Permission[];
  readonly destroy?: readonly Permission[];
  readonly when?: Readonly<Record<string, readonly Permission[]>>;
}

/** What a method that changes nothing needs. */
export const READ_NEEDS: MethodNeeds = { all: ["read"] };

/**
 * A registered method. `readOnly` marks a method that changes nothing in the Account (no row, no
 * object, no job), so the edge may run it again when a call to the Account is lost (ADR 0013,
 * docs/adr/0013-durable-object-placement.md). A method without it is treated as a write. `needs`
 * classifies every method for a restricted app password (ADR 0065).
 */
export type MethodDefinition = {
  readOnly?: true;
  needs: MethodNeeds;
  /**
   * A second capability whose presence in `using` also admits the method: CalendarEvent/parse is
   * `urn:ietf:params:jmap:calendars:parse`'s, and Bulwark names only the calendars capability
   * (docs/jmap-conformance.md item CAL14).
   */
  alsoUsing?: string;
} & (
  | {
      kind: "account";
      capability: string;
      handler: (
        args: Args,
        ctx: MethodContext
      ) => MethodResult | Promise<MethodResult>;
    }
  | {
      kind: "plain";
      capability: string;
      handler: (args: Args) => MethodResult | Promise<MethodResult>;
    }
);
