/**
 * Internal contracts between the Worker's modules. Every Durable Object RPC method takes an
 * `InternalContext` as its first argument and must reject it when `marker` differs from
 * `env.INTERNAL_MARKER`.
 *
 * Module owners implement the interface named for their class. Changing a contract means telling the
 * owners of both sides; additions are fine, renames and removals are not.
 */
import type {
  AppPasswordScope,
  GrantHolder,
  ImapAccountName,
  PrincipalView,
  RecentShare,
  ShareEdge,
} from "@cubby/directory";
import type { DeliveryRecord, Permission, Role } from "@cubby/model";
import type { SpamWeights } from "@cubby/spam";
import { CHANGE_TYPES } from "@cubby/store";
import type {
  AccountSettings as StoreAccountSettings,
  AvailabilityRefusal,
  BusyPeriod,
  ChangeMark,
  ChangeType,
  ShareAuditPayload,
  ShareCredential,
  ShareNotificationView,
} from "@cubby/store";

import type {
  ImportStepRequest,
  ImportStepResult,
} from "./account/import/account";
import type { DavOp, DavResult } from "./dav/ops";
import type { ImapOp, ImapResult } from "./imap/ops";
import type { SmtpOp, SmtpResult } from "./smtp/ops";

/** Carried on every Worker-to-DO and DO-to-DO call. Never trusted from an external request. */
export interface InternalContext {
  marker: string;
  /** Generated at the edge, logged everywhere. */
  requestId: string;
  /** The calling User, when a User is behind the call. */
  userId: string | null;
  /** The caller's Role on the target Account, resolved by the Worker from the Directory. */
  role: Role | null;
  /**
   * The caller's Role on every Account they can reach, set by the Worker on every forwarded JMAP
   * call. `role` stays authoritative for the called Account; an Account DO reads this map only to
   * authorize reading another Account it calls for the same request (the source of `Email/copy` and
   * `Blob/copy`, which needs at least `reader`). Absent on internal calls with no User behind them.
   */
  roles?: Record<string, Role>;
  /**
   * The called Account is the calling User's Personal Account. Set by the Worker on every forwarded
   * JMAP call; the Account reads and writes the owner's `isSubscribed` (the Mailbox row) when it is
   * true or no User is behind the call, else that User's own (ADR 0015,
   * docs/adr/0015-per-user-mailbox-state-and-buffered-limits.md).
   */
  ownsAccount?: boolean;
  /**
   * The called Account is a Shared Account, which no User owns. Set by the Worker on every forwarded
   * JMAP call; a Calendar's and an event's per-user values are written differently there (docs/
   * jmap-conformance.md CAL2), and a Grant holder is subscribed to a Mailbox (M8), a Calendar
   * (CAL2) and an Address book (K2) by default.
   */
  sharedAccount?: boolean;
  /**
   * Set by the edge's call wrapper (`src/http/rpc.ts`) on a call it may send more than once: fresh
   * for each call, the same on each of its attempts. The called object joins pending executions
   * and replays retained replies by `callId` (`src/rpc-join.ts`). Never taken from a client.
   */
  callId?: string;
  /**
   * Set by the Directory on the calls of its job run and its outbox drain, which call Account after
   * Account: the Account posts what such a call changed (its usage, Share tokens and StateChanges)
   * from its own alarm. A post back into the Directory, or to a hub that asks it for the User's
   * roles, while the run waits would lend the run that post's subrequest depth (a Durable Object's
   * subrequests count against its latest incoming request), deeper with every Account until
   * Cloudflare refuses at depth 16 (error 10034).
   */
  deferPosts?: true;
  /**
   * Where the request behind the call entered Cloudflare (`request.cf.colo`, `request.cf.continent`),
   * set by the edge on every request it serves. The Account tags its performance points with the
   * colo, and records both when the call is its first use.
   */
  entry?: { colo: string | null; continent: string | null };
  /**
   * The kind of first use this call is, set by the caller that may create the Account's Durable
   * Object: the edge's JMAP, upload, Session and push paths, inbound delivery and the admin writes
   * that need the Account. An Account that has never been used takes its settings from the Directory
   * on the first call carrying it, and records its placement there (ADR 0013,
   * docs/adr/0013-durable-object-placement.md).
   */
  via?: PlacementVia;
  /**
   * How to reach the caller's Accounts (`VerifiedCaller.objects`), set by the edge on JMAP calls,
   * so an Account copying from another reaches the source's object without a referral, and does
   * not call one never used.
   */
  objects?: Record<string, AccountObject>;
  /**
   * The caller reaches the Account by Object shares alone, with no Grant (ADR 0031): `role` is null
   * and the Account answers from what its shares table gives `principalId`.
   */
  access?: "shares";
  /** The caller's Principal id, their Personal Account's id; set by the edge on every JMAP call. */
  principalId?: string;
  /** The caller holds an Object share on the Account beside a Grant: their rights are the union. */
  shareEdge?: true;
  /**
   * The Accounts the caller holds Object shares in (the keys of `VerifiedCaller.shares`), set by
   * the edge on every JMAP call, so an Account that calls a copy's source can tell it of the
   * caller's share there (`shareEdge`).
   */
  shareEdges?: string[];
  /**
   * The collection kinds the Directory's index says the caller holds shares of here, as the edge
   * read it (up to 60 s old): with shares alone, the types the Account serves them.
   */
  shareKinds?: string[];
  /**
   * The Addresses of the caller's Personal Account (`VerifiedCaller.personalAddresses`), for a
   * sharee's own Participant identities in a shared Calendar (`docs/jmap-conformance.md` item CAL8).
   */
  callerAddresses?: string[];
  /**
   * The caller's display name and Primary Address, set by the edge on every JMAP call: the name of
   * a sharee's Participant identities and of who made a change in a CalendarEventNotification.
   */
  callerName?: { name: string; email: string };
  /**
   * The Principals a call's `shareWith` writes name that the caller may see, resolved by the edge
   * against `listPrincipals`, with their User ids. A key outside it is no Principal.
   */
  shareTargets?: Record<string, { userId: string }>;
  /** The credential behind the call, for the audit of a share change and the owner's notice. */
  credential?: ShareCredential;
  /**
   * The caller's app password writes nothing (ADR 0056), being read only or restricted by `allow`
   * (ADR 0065): their Role here is already a reader's, and the Account reads their Object shares
   * here as reads alone.
   */
  readOnly?: true;
  /** The only Permissions the caller's app password holds (ADR 0065); absent when unrestricted. */
  allow?: readonly Permission[];
}

/** What made an Account's first use (ADR 0013). */
export type PlacementVia =
  | "login"
  | "jmap"
  | "upload"
  | "eventSource"
  | "delivery"
  | "admin"
  | "imap"
  | "smtp"
  | "httpSubmit"
  | "dav";

/**
 * How a caller reaches one Account's Durable Object: its `generation` names the object (the Account
 * id at 0, `<id>-g<n>` after a move), `hint` is the location hint it is created with, and `unplaced`
 * says no object has been used yet, so only a first use may call it. Absent fields are the
 * defaults: generation 0, no hint, placed.
 */
export interface AccountObject {
  generation?: number;
  hint?: DurableObjectLocationHint;
  unplaced?: true;
}

/** Cubby's own data types (`urn:cubby:ext`); pushed only to clients that name them. */
type ExtensionChangeTypeName = Extract<ChangeType, "Share" | "Import">;

/**
 * The RFC-defined types (RFC 8620, 8621, 9425, 9661) among the change types, with RFC 8621 §1.5's
 * push-only `EmailDelivery`. A push client that asks for all types (WebSocket `dataTypes: null`,
 * EventSource `types=*`, a PushSubscription with `types: null`) receives only these.
 */
export const STANDARD_CHANGE_TYPES = [
  ...CHANGE_TYPES.filter(
    (type): type is Exclude<ChangeType, ExtensionChangeTypeName> =>
      type !== "Share" && type !== "Import"
  ),
  "EmailDelivery" as const,
];

/** JMAP change types that can appear in a StateChange. */
export type ChangeTypeName = ChangeType | "EmailDelivery";

/** `<epoch>.<changeId>` per type that moved; posted by an Account DO to each registered hub. */
export interface AccountStateChange {
  accountId: string;
  changed: Partial<Record<ChangeTypeName, string>>;
  /**
   * The Emails inbound delivery stored in the operations this post covers, oldest first; absent when
   * there were none. A hub whose subscriptions ask for email push turns them into EmailPush objects.
   */
  delivered?: string[];
  /**
   * The Mailboxes whose Memberships, Tombstones or member Emails the operations changed, for IMAP
   * sessions watching through the hub (ADR 0034); absent means any, past 64 or where a
   * User's own state moved.
   */
  mailboxIds?: string[];
}

/** What one EmailPushConfig asks of an Account (draft-ietf-jmap-emailpush-03 §4). */
export interface EmailPushQuery {
  filter: Record<string, unknown> | null;
  properties: string[];
}

/**
 * The delivered Emails each query matched, in query order, each as Email/get returns it with that
 * query's properties, as the caller's User sees them; `state` is that User's Email state. `ok: false`
 * when the caller has no Role here.
 */
export type EmailPushRead =
  | { ok: false }
  | { ok: true; emails: Record<string, unknown>[][]; state: string };

/** Facts an Account adds to a delivery result; every field is optional. */
export interface DeliverFacts {
  /** The verdict band of the spam score, for logs and metrics. */
  spamBand?: "clean" | "suspicious" | "spam";
  /** The deciding Sieve action: none, keep, fileinto, redirect, discard or reject. */
  sieveAction?: string;
  /**
   * The Account's blob delete job removed this hash's object within the last day, possibly after
   * the Worker wrote it for this delivery: the Worker must write the bytes again.
   */
  repairBlob?: true;
}

/**
 * `blobWasNew` on a discard or reject is always false: the Account keeps an unreferenced object
 * for its blob delete job (refcount-0 row due in an hour) instead of letting the Worker delete it.
 */
export type DeliverResult = DeliverFacts &
  (
    | {
        outcome: "stored";
        emailId: string;
        threadId: string;
        blobWasNew: boolean;
      }
    | { outcome: "duplicate"; emailId: string }
    | { outcome: "discard"; blobWasNew: boolean }
    | { outcome: "reject"; blobWasNew: boolean; reason: string }
  );

/** Options of one `deliver` call. */
export interface DeliverOptions {
  /**
   * Assigned once per inbound message by the email handler, before its first Account call, and
   * carried by its retry message. The Account records the outcome under it in the delivery's
   * transaction and answers a repeat with the recorded outcome, so a retry of a delivery that
   * already committed repeats none of its effects.
   */
  deliveryId?: string;
}

export interface InboundEnvelope {
  mailFrom: string;
  /** Original RCPT TO including any `+tag`. */
  rcptTo: string;
  /**
   * True on the retry path: a Sieve reject becomes a logged discard (ADR 0005,
   * docs/adr/0005-inbound-commit-point-is-r2.md).
   */
  retry: boolean;
}

/**
 * Per-Account settings pushed by the Directory and cached in `meta.settings_json`:
 * the store's settings and what only the Worker reads.
 */
export interface AccountSettings extends StoreAccountSettings {
  /**
   * Spam signal weights the Operator set (`spam.weights.<name>` server settings), clamped into their
   * bounds. Missing weights use the `@cubby/spam` defaults.
   */
  spamWeights?: Partial<SpamWeights>;
  /**
   * The DNS-over-HTTPS resolver for DQS lookups, from `spam.dqsResolver`. The
   * key is never here: the Account reads the `DQS_KEY` Worker secret from its own `env`.
   */
  dqsResolver?: string;
  /**
   * Incremented by the Directory on every Operator unsuspend. An Account clears its local suspension
   * latch only when this moves past the value it last recorded, so a stale snapshot that still says
   * `sendingSuspended: false` cannot lift a suspension the Account raised itself.
   */
  unsuspendSeq?: number;
  /**
   * The Session's advertised `maxSizeUpload` (the `maxSizeUpload` server setting, default 100 MB),
   * which the Account uses as RFC 9404 `maxSizeBlobSet`.
   */
  maxSizeUpload?: number;
}

export interface SendEvent {
  providerMessageId: string;
  recipient: string;
  kind:
    | "delivered"
    | "deferred"
    | "bounced"
    | "failed"
    | "rejected"
    | "complaint";
  detail: string | null;
  at: number;
}

export type ShareDownloadClaim =
  | {
      ok: true;
      shareId: string;
      /** The Share object is `acct/<accountId>/share/<token>`. */
      token: string;
      name: string;
      type: string;
      size: number;
      expiresAt: number;
      maxDownloads: number | null;
      /** Including this claim. */
      downloadCount: number;
    }
  | { ok: false; reason: "notFound" | "expired" | "exhausted" };

/** What a source Account gives Email/copy and Blob/copy. */
export type CopySourceRead =
  | {
      ok: true;
      /** The source's Email state string, for `ifFromInState`. */
      state: string;
      /**
       * Per requested Email id; null when unknown. `parts`: what its message's parse opens, from
       * its stored structure, for the target's parse allowance (ADR 0047).
       */
      emails: Record<
        string,
        {
          blobHash: string;
          receivedAt: string;
          keywords: string[];
          parts?: number;
        } | null
      >;
    }
  | { ok: false };

/** `CardCopyRead` for CalendarEvent/copy (`readSourceEvents`). */
export type EventCopyRead =
  | {
      ok: true;
      state: string;
      events: Record<string, Record<string, unknown> | "private" | null>;
    }
  | { ok: true; tooLarge: true }
  | { ok: false };

/**
 * What a source Account gives ContactCard/copy: its ContactCard state and each Card as stored (null
 * when unknown), or `tooLarge` when their JSON passes the copy's bound, measured by their sizes.
 */
export type CardCopyRead =
  | {
      ok: true;
      state: string;
      cards: Record<string, Record<string, unknown> | null>;
    }
  | { ok: true; tooLarge: true }
  | { ok: false };

/**
 * The implicit `Email/set` response of an Email/copy `onSuccessDestroyOriginal` whose source is
 * this Account (RFC 8621 §4.7), as a method response tuple: `["Email/set", args]` with `destroyed`
 * and `notDestroyed`, or `["error", { type: "stateMismatch" }]` for a stale `destroyFromIfInState`.
 */
export type CopyDestroyResult = [name: string, args: Record<string, unknown>];

export interface UploadRecord {
  /** `u<random>` */
  blobId: string;
  size: number;
  sha256: string;
}

/**
 * One step of moving an Account to a new Durable Object (docs/ops/account-move.md), sent by the
 * Directory's move job. `to` is the generation the move creates. The source (the current
 * object) takes `hold`, `counts`, `live`, `commit`, `release` and `wipe`; the target (`<id>-g<to>`)
 * takes `import`, `restore`, `status`, `activate` and `discard`. Every step is idempotent.
 *
 * A restore (docs/ops/account-restore.md) is a move with a target built from a dump (`restore` with
 * `dump`) or, for an undo, from a former object's tables (`restore` with `source`), and that takes
 * the held source's `live` facts. `counts` with `former` asks a former object, which refuses every
 * other call, for its counts, so an undo can check its copy. The point-in-time steps run on the
 * Account's own object (`to` is its generation): `pitrMark` records a recovery about to start,
 * stops writes, writes the live facts to R2 and answers an undo bookmark; `pitrRestore` arranges
 * the recovery and restarts the object (answering `restored`, the facts applied, once its storage
 * predates the mark); `pitrFinish` applies the facts if that has not happened; `pitrUnmark` gives
 * up a mark no recovery used.
 */
export type MoveCommand =
  | { step: "hold"; to: number }
  | { step: "counts"; to: number; former?: true }
  | { step: "live"; to: number; since: number }
  | { step: "referenced"; to: number; hashes: string[] }
  | { step: "commit"; to: number }
  | { step: "release"; to: number }
  | { step: "wipe"; to: number }
  | { step: "import"; to: number; source: string }
  | {
      step: "restore";
      to: number;
      /** The held object serving the Account. */
      live: string;
      dump?: { key: string; date: string };
      /** A former object whose tables an undo copies. */
      source?: string;
      /** When the restored data was taken, for an undo (a dump says itself). */
      since?: number;
      recoverNewer?: boolean;
    }
  | { step: "status"; to: number }
  | { step: "activate"; to: number }
  | { step: "discard"; to: number }
  | { step: "pitrMark"; to: number; id: string; since: number }
  | {
      step: "pitrRestore";
      to: number;
      id: string;
      at?: number;
      bookmark?: string;
    }
  | { step: "pitrFinish"; to: number; id: string }
  | { step: "pitrUnmark"; to: number; id: string };

/**
 * What a restored store takes from the object that served the Account when the restore began: its
 * Epoch, AUTOINCREMENT marks, Push hub registrations, queued `send`
 * job ids, and its Submissions that may have been pending in the restored data.
 */
export interface LiveFacts {
  epoch: number;
  /** When the object began serving (its placement's time): an undo's data is from then. */
  activatedAt?: number;
  /** The id counters in `meta` (`next_email_id`, `next_thread_id`, `change_counter`). */
  counters: Record<string, number>;
  sequences: Record<string, number>;
  subscribers: Record<string, string | number | null>[];
  /** The queued `send` jobs, with the progress their payload records. */
  sendJobs: {
    id: number;
    payloadJson: string;
    dueAt: number;
    attempts: number;
  }[];
  /** The message holds of those jobs. */
  sendHolds: { jobId: number; hash: string; size: number }[];
  /** Sending state of the newest Submissions (state columns only, a bounded number of bytes). */
  submissions: Record<string, string | number | null>[];
  /** Ids of the live Shares; a restored Share absent here was revoked. */
  shares: string[];
  /** Status of every live Import. */
  imports: { id: string; status: string }[];
  /** How many Emails the live object held. */
  emails: number;
}

/** What a restore's scan of the Account's R2 prefix found (`RestoreReport` in src/account). */
export interface RestoreScan {
  unreferenced: number;
  newer: number;
  newerInbound: number;
  recovered: number;
  sendsDropped?: number;
}

/** Where one side of a move stands. */
export interface MoveState {
  state:
    | "held"
    | "committed"
    | "released"
    | "wiped"
    | "copying"
    | "copied"
    | "active"
    | "failed"
    | "discarded"
    | "marked"
    | "restored";
  /** The source's table plan digest, so the target can check both run the same schema. */
  plan?: string;
  /** Row counts per table, from `counts`. */
  counts?: Record<string, number>;
  /** The AUTOINCREMENT high-water marks (`sqlite_sequence`), from `counts`. */
  sequences?: Record<string, number>;
  /** From `live`. */
  live?: LiveFacts;
  /** From `referenced`: the hashes asked about that the held object's Emails reference. */
  referenced?: string[];
  /** From `pitrMark`: a bookmark of the object just after the mark, to undo the recovery with. */
  undoBookmark?: string;
  /** From `pitrFinish`: what the recovered store lacks that the live object had. */
  applied?: { sendsDropped: number; emailsDropped: number };
  /** The target's copy so far. */
  progress?: {
    tables: number;
    tablesDone: number;
    rows: number;
    bytes: number;
    pages: number;
    slices: number;
    /** A restore's build stage, and what its scan found. */
    stage?: "replay" | "finish" | "scan";
    report?: RestoreScan;
  };
  /** Why the copy failed. */
  error?: string;
}

/** One page the target asks of the source: rows of `table` after the keyset position `after`. */
export interface MoveExportRequest {
  to: number;
  /** Asks a former object (an undo's source), which no hold is needed to keep still. */
  former?: true;
  table: number;
  after: (string | number | null)[] | null;
  maxRows: number;
  maxBytes: number;
}

/** Rows of one table in keyset order, each `[rowid?, ...columns]`, and the digest of their JSON. */
export interface MoveExportPage {
  plan: string;
  table: number;
  name: string;
  rows: (string | number | null)[][];
  /** The keyset position after the last row; null when the table is done. */
  next: (string | number | null)[] | null;
  /** SHA-256 hex of `JSON.stringify(rows)`. */
  digest: string;
  bytes: number;
}

/** Where the Account's Changes stood as one call of an edge Request started and ended there. */
export interface CallMarks {
  start: ChangeMark;
  end: ChangeMark;
}

/** Implemented by `Account` (src/account). Called by http, inbound, outbound, push and the Directory. */
export interface AccountRpc {
  /**
   * Runs one JMAP Request body (already parsed JSON) for the caller in `ctx`. The edge sends each
   * call of a Request alone (ADR 0049) with what remains of that Request's response budget as
   * `responseBudget` (see `ServerConfig.responseBudget`; otherwise the whole budget applies) and
   * `edgeCall`: the answer then carries the call's `CallMarks` as `marks`, and in `createdIds` only
   * the ids the call added.
   */
  jmap: (
    ctx: InternalContext,
    body: unknown,
    options?: { responseBudget?: number; edgeCall?: boolean }
  ) => Promise<unknown>;
  /**
   * Runs the pre-transaction hooks (dedup, spam, Sieve, placement), then one transaction. Never
   * reads R2.
   */
  deliver: (
    ctx: InternalContext,
    record: DeliveryRecord,
    envelope: InboundEnvelope,
    options?: DeliverOptions
  ) => Promise<DeliverResult>;
  /** The Worker streamed an Upload into R2; record it and count its bytes. `overQuota` when above the soft limit. */
  recordUpload: (
    ctx: InternalContext,
    upload: UploadRecord
  ) => Promise<{ ok: true } | { ok: false; error: "overQuota" }>;
  /** Pre-check used by the upload endpoint before streaming. */
  mayUpload: (ctx: InternalContext, size: number | null) => Promise<boolean>;
  applySettings: (
    ctx: InternalContext,
    settings: AccountSettings
  ) => Promise<void>;
  registerHub: (
    ctx: InternalContext,
    hubId: string
  ) => Promise<AccountStateChange>;
  unregisterHub: (ctx: InternalContext, hubId: string) => Promise<void>;
  /**
   * Forgets a User's Mailbox subscriptions written before `before` (epoch ms, the Directory's time
   * of the Grant change), when their Grant is revoked or created: a new Grant starts from the
   * defaults, and a late or retried call never deletes what the User set under a newer Grant.
   * Records no Change: no User who can still read the Account sees these rows. Runs on a disabled
   * Account too.
   */
  forgetUser: (
    ctx: InternalContext,
    userId: string,
    before: number
  ) => Promise<void>;
  /**
   * A revoked Grant: cancels the held Submissions the User made before `before` (the Directory's time
   * of the revocation) that have not gone out, returning their drafts (ADR 0022). Runs on a
   * disabled Account too.
   */
  cancelHeldSends: (
    ctx: InternalContext,
    userId: string,
    before: number
  ) => Promise<void>;
  /** Current state string of every type, for the hub's full-state message. */
  currentState: (ctx: InternalContext) => Promise<AccountStateChange>;
  /** One IMAP session op (ADR 0034, `src/imap/ops.ts`). */
  imap: (ctx: InternalContext, op: ImapOp) => Promise<ImapResult>;
  /** One SMTP session op, a preflight or a submit (`src/smtp/ops.ts`). */
  smtp: (ctx: InternalContext, op: SmtpOp) => Promise<SmtpResult>;
  /** One CardDAV op of the owner's address books (ADR 0061, `src/dav/ops.ts`). */
  dav: (ctx: InternalContext, op: DavOp) => Promise<DavResult>;
  /**
   * Records a ShareNotification another Account's `share notice` job sends to this Personal
   * Account's Principal (RFC 9670 §5), once: a repeated id adds nothing.
   */
  addShareNotification: (
    ctx: InternalContext,
    notice: ShareNotificationView
  ) => Promise<void>;
  /**
   * The Directory forgets a deleted User: every Object share of their Principal here goes, with
   * their own state, and no one is told (ADR 0031). Runs on a disabled Account too.
   */
  forgetSharee: (ctx: InternalContext, principalId: string) => Promise<void>;
  /**
   * A User's view of the Account changed in a way no Change records, a Grant made or revoked beside
   * Object shares (ADR 0031): their earlier states of the types a sharee sees part of
   * are not answered. Their subscriptions and `$seen` stay.
   */
  floorUser: (ctx: InternalContext, userId: string) => Promise<void>;
  /**
   * A Shared Account's first Identity, for an Address added to it (ADR 0067): made only while the
   * Account has no Identity at all, so a retried call or a later Address adds none.
   */
  startIdentity: (
    ctx: InternalContext,
    identity: { email: string; name: string }
  ) => Promise<void>;
  /** Every Object share of the Account, for the Operator's `object-shares` resource. Read-only. */
  listObjectShares: (ctx: InternalContext) => Promise<ObjectShareRow[]>;
  /** The Operator revokes one Object share (`object-shares`); false when there was none. */
  revokeObjectShare: (
    ctx: InternalContext,
    share: Pick<ObjectShareRow, "kind" | "objectId" | "principalId">
  ) => Promise<boolean>;
  /**
   * For a Push hub: which of the `delivered` Emails each EmailPush query matches, read as the
   * caller's User (Role from the context, `$seen` their own). Read-only.
   */
  emailPush: (
    ctx: InternalContext,
    request: { emailIds: string[]; queries: EmailPushQuery[] }
  ) => Promise<EmailPushRead>;
  /**
   * Principal/getAvailability (JMAP Calendars §2.2) on this Personal Account's owner: their busy
   * time in [utcStart, utcEnd) epoch ms, as the caller may read it. The caller's letters come from
   * `ctx.role`, their Calendar shares (`ctx.principalId`), and `implicit`, the Operator's default
   * (`availability.default`). Read-only; never a first use. `rateLimit` past the calls the Account
   * answers a minute from all callers together. `maskUid` leaves out the event of that uid.
   */
  availability: (
    ctx: InternalContext,
    request: {
      utcStart: number;
      utcEnd: number;
      implicit: boolean;
      maskUid?: string | null;
    }
  ) => Promise<BusyPeriod[] | AvailabilityRefusal | "rateLimit">;
  sendEvent: (
    ctx: InternalContext,
    event: SendEvent,
    submissionId: string
  ) => Promise<void>;
  /**
   * Claims one download of a Share before its bytes are streamed:
   * in one transaction it checks `expiresAt` and `maxDownloads` and increments `downloadCount`, so
   * concurrent requests can never exceed the limit. `ok: false` answers 404.
   */
  claimShareDownload: (
    ctx: InternalContext,
    shareId: string
  ) => Promise<ShareDownloadClaim>;
  /**
   * The photo a `k` blobId names, from the card that holds it inline (RFC 9610 §3), for the
   * download route; null for any other blobId, a stale one, or a context with no Role. Read-only.
   */
  readCardMedia: (
    ctx: InternalContext,
    blobId: string
  ) => Promise<Uint8Array | null>;
  /**
   * Whether a sharee (`access: "shares"`) may download the stored message `hash` or one of its
   * parts: a visible Email is that message (ADR 0033). False for any other caller. Read-only.
   */
  shareeMayRead: (ctx: InternalContext, hash: string) => Promise<boolean>;
  /**
   * Called by another Account DO that is copying from this one for the same request, with `role`
   * set to the caller's Role here (from `InternalContext.roles`). Read-only; `ok: false` when the
   * context carries no Role. The bytes are then read from R2 under this Account's prefix by the
   * caller.
   */
  readForCopy: (
    ctx: InternalContext,
    request: { emailIds: string[] }
  ) => Promise<CopySourceRead>;
  /**
   * Called by another Account DO after its Email/copy from this one, with `onSuccessDestroyOriginal`,
   * created copies of `emailIds`. The caller's Role here comes from `InternalContext.roles`; below
   * `member` every id is `notDestroyed` with `forbidden`. Runs through this Account's operation
   * queue as one synchronous transaction, destroying through the normal Email destroy path only the
   * ids that still exist; `ifInState` is the copy's `destroyFromIfInState`. Only while this
   * Account's current operation is itself awaiting a cross-Account call does it run at once instead,
   * so two Accounts moving mail to each other cannot deadlock. The usual post-operation effects
   * (push, usage, alarm) follow.
   */
  destroyForCopy: (
    ctx: InternalContext,
    request: { emailIds: string[]; ifInState?: string | null }
  ) => Promise<CopyDestroyResult>;
  /** `readForCopy` for ContactCard/copy: the listed cards, bounded by their stored sizes. */
  readCardsForCopy: (
    ctx: InternalContext,
    request: { cardIds: string[] }
  ) => Promise<CardCopyRead>;
  /** `readForCopy` for CalendarEvent/copy: the listed events, bounded by their stored sizes. */
  readEventsForCopy: (
    ctx: InternalContext,
    request: { eventIds: string[] }
  ) => Promise<EventCopyRead>;
  /** `destroyCardsForCopy` for CalendarEvent/copy's originals. */
  destroyEventsForCopy: (
    ctx: InternalContext,
    request: { eventIds: string[]; ifInState?: string | null }
  ) => Promise<CopyDestroyResult>;
  /**
   * `destroyForCopy` for ContactCard/copy's originals, under the same Role check, queue and
   * deadlock rule; the result is the implicit `ContactCard/set` response.
   */
  destroyCardsForCopy: (
    ctx: InternalContext,
    request: { cardIds: string[]; ifInState?: string | null }
  ) => Promise<CopyDestroyResult>;
  /**
   * Erasure: the Directory's erasing flag is authoritative, so the cached hold does not refuse it,
   * and an erased Account keeps only default settings marked disabled, with no Addresses. It never
   * serves again, so its emptied id counters reuse no id a client saw. A restore builds a new
   * object instead (`move` step `restore`).
   */
  deleteAll: (ctx: InternalContext) => Promise<void>;
  /**
   * Wakes the object so migrations run (post-deploy sweep); answers a disabled Account too. The
   * version is the store's plus the Worker's `do_` migrations, as `SCHEMA_VERSIONS.Account`.
   */
  ping: (ctx: InternalContext) => Promise<{ schemaVersion: number }>;
  /**
   * Makes the nightly `backup` job due now (`POST /admin/accounts/:id/backup`); answers when it is
   * due. The job's skip rule still holds: an unchanged store writes no new dump.
   */
  runBackup: (ctx: InternalContext) => Promise<{ dueAt: number }>;
  /** A step of a move (`MoveCommand`), from the Directory's move job only. */
  move: (ctx: InternalContext, command: MoveCommand) => Promise<MoveState>;
  /**
   * A page of the held source's tables, read outside the operation queue: nothing writes while the
   * hold lasts. Called only by the move's target.
   */
  moveExport: (
    ctx: InternalContext,
    request: MoveExportRequest
  ) => Promise<MoveExportPage>;
  /**
   * A step of a pull Import (`ImportAccount`), from its queue consumer only, as one operation;
   * refused once the consumer's lease was taken over or expired (ADR 0051).
   */
  importStep: (
    ctx: InternalContext,
    request: ImportStepRequest
  ) => Promise<ImportStepResult>;
}

/** One Object share as the Operator lists it (`object-shares`). */
export interface ObjectShareRow {
  kind: string;
  objectId: string;
  principalId: string;
  rights: string;
}

/** Implemented by `PushHub` (src/push). Called by Account DOs and the Directory. */
export interface PushHubRpc {
  /** Posted after every committed Account transaction, under `waitUntil`. */
  stateChange: (
    ctx: InternalContext,
    change: AccountStateChange
  ) => Promise<void>;
  /** A Grant was revoked or an Account deleted: stop forwarding that Account. */
  dropAccount: (ctx: InternalContext, accountId: string) => Promise<void>;
  /** The User reaches the Account by a Grant now where it was by shares alone, or the reverse. */
  refreshAccount: (ctx: InternalContext, accountId: string) => Promise<void>;
  /** Wake for the post-deploy sweep and re-registration. */
  ping: (ctx: InternalContext) => Promise<void>;
}

/**
 * Implemented by `Directory` (src/directory). The HTTP layer talks to it for authentication and
 * Session data; Account DOs post facts to it under `waitUntil`. Admin writes also go through it; the
 * admin router (src/admin) owns their shape.
 */
export interface DirectoryRpc {
  /** Verifies an app password or session token by its canonical secret. Null when unknown or expired. */
  verifyCredential: (
    ctx: InternalContext,
    secret: string
  ) => Promise<VerifiedCaller | null>;
  /** Uncached inbound lookup (ADR 0002, docs/adr/0002-single-directory-durable-object.md). */
  resolveRecipient: (
    ctx: InternalContext,
    address: string
  ) => Promise<RecipientResolution>;
  /** Access login: external identity to User, issuing a session token. */
  loginExternal: (
    ctx: InternalContext,
    email: string
  ) => Promise<
    | {
        token: string;
        userId: string;
        /** Object shares made on the User's Accounts in the last 7 days (ADR 0031). */
        recentShares: RecentShare[];
      }
    | { error: "notLinked" }
  >;
  logout: (ctx: InternalContext, secret: string) => Promise<void>;
  /** `credentialId` is the issuing credential's `VerifiedCaller.credentialId`, kept with the ticket. */
  createWsTicket: (
    ctx: InternalContext,
    userId: string,
    credentialId?: string
  ) => Promise<string>;
  consumeWsTicket: (
    ctx: InternalContext,
    ticket: string
  ) => Promise<{ userId: string; credentialId?: string } | null>;
  resolveShareToken: (
    ctx: InternalContext,
    token: string
  ) => Promise<{
    accountId: string;
    shareId: string;
    expiresAt: number;
    /** How to reach the Account's object, when it differs from the defaults. */
    object?: AccountObject;
  } | null>;
  putShareToken: (
    ctx: InternalContext,
    row: {
      token: string;
      accountId: string;
      shareId: string;
      expiresAt: number;
    }
  ) => Promise<void>;
  deleteShareToken: (ctx: InternalContext, token: string) => Promise<void>;
  /** Up to 100 Share tokens in one transaction; the Account's daily re-post. */
  putShareTokens: (
    ctx: InternalContext,
    rows: {
      token: string;
      accountId: string;
      shareId: string;
      expiresAt: number;
    }[]
  ) => Promise<void>;
  /** Records up to 100 accepted recipients in one transaction; an upsert, so a retry may repeat rows. */
  recordOutbounds: (
    ctx: InternalContext,
    rows: {
      providerMessageId: string;
      accountId: string;
      submissionId: string;
      recipient: string;
    }[]
  ) => Promise<void>;
  resolveOutbound: (
    ctx: InternalContext,
    providerMessageId: string
  ) => Promise<{
    accountId: string;
    submissionId: string;
    recipients: string[];
    /** How to reach the Account's object, when it differs from the defaults. */
    object?: AccountObject;
  } | null>;
  /** Reserves recipients against today's (UTC) ceilings; `day` is the UTC day reserved on. */
  reserveSends: (
    ctx: InternalContext,
    domain: string,
    count: number
  ) => Promise<
    | { ok: true; day: string }
    | {
        ok: false;
        scope: "domain" | "server";
        limit: number;
        retryAfter: number;
      }
  >;
  /** Releases a reservation on the UTC `day` that `reserveSends` returned; today when absent. */
  releaseSends: (
    ctx: InternalContext,
    domain: string,
    count: number,
    day?: string
  ) => Promise<void>;
  /**
   * An Account DO suspended its own sending; `reason` is the trigger:
   * `outboundRisk`, `complaint`, `rejections` or `bounceRate`. Retried by the Account until it
   * resolves, so it must be idempotent. The Directory records the suspension, alerts, and pushes
   * `sendingSuspended: true` in the Account's settings until an Operator unsuspends.
   */
  reportSuspension: (
    ctx: InternalContext,
    accountId: string,
    reason: string
  ) => Promise<void>;
  /**
   * The Account's usage as of `at`, the time it took the figure; a post that arrives after one with
   * a later `at` is ignored, so posts crossing regions out of order cannot leave an older figure.
   */
  updateUsage: (
    ctx: InternalContext,
    accountId: string,
    usageBytes: number,
    at: number
  ) => Promise<void>;
  /**
   * Every Domain name the Directory holds, lowercased: the outbound sandbox's scope
   * (`src/outbound/sandbox.ts`), asked once per send job run only while the sandbox is on.
   */
  sandboxDomains: (ctx: InternalContext) => Promise<string[]>;
  /**
   * An Account's first use: records where it came from, once, and returns
   * the settings snapshot the Account starts with and the Identity it starts with: for a Personal
   * Account, the owner's display name and Primary Address; for a Shared Account with an Address,
   * its first Address and its display name (ADR 0067). Null for an Account the Directory
   * does not know, or when `generation`, the calling object's, is not the one the Account is at.
   */
  accountPlaced: (
    ctx: InternalContext,
    accountId: string,
    placement: {
      colo: string | null;
      continent: string | null;
      via: PlacementVia;
      generation: number;
    }
  ) => Promise<{
    settings: AccountSettings;
    identity: { email: string; name: string } | null;
  } | null>;
  /** Settings snapshot for one Account, as pushed to it on change. */
  accountSettings: (
    ctx: InternalContext,
    accountId: string
  ) => Promise<AccountSettings | null>;
  vapid: (
    ctx: InternalContext
  ) => Promise<{ publicKey: string; privateJwk: JsonWebKey } | null>;
  /**
   * Server-wide settings relevant to push limits and the Session. With
   * `keys`, only those settings: the edge names the few it reads, so no secret leaves the Directory.
   */
  serverSettings: (
    ctx: InternalContext,
    keys?: readonly string[]
  ) => Promise<Record<string, unknown>>;
  /**
   * The Principals a User may see under `principals.visibility`, by Primary Address (ADR 0031). The
   * edge answers Principal methods from it, cached per isolate for 60 s.
   */
  listPrincipals: (
    ctx: InternalContext,
    viewerUserId: string
  ) => Promise<PrincipalView[]>;
  /**
   * Who holds a Grant on an Account, the owner's implicit one first (ADR 0069): the edge asks it for
   * a member's Grant/get and an admin's IMAP GETACL, having checked the caller's Role there.
   */
  grantHolders: (
    ctx: InternalContext,
    accountId: string
  ) => Promise<GrantHolder[]>;
  /**
   * What names each Account the User reaches, but their own, in IMAP's Other Users and Shared
   * namespaces (ADR 0038): asked by an IMAP session whose caller reaches another Account.
   */
  imapAccountNames: (
    ctx: InternalContext,
    userId: string
  ) => Promise<ImapAccountName[]>;
  /**
   * Whether `address` is an Address of a User the owner of the Personal Account `accountId` may see
   * under `principals.visibility`: a known sender for inbound iMIP (ADR 0032). False for a Shared
   * Account, which no User owns.
   */
  visibleSender: (
    ctx: InternalContext,
    accountId: string,
    address: string
  ) => Promise<boolean>;
  /**
   * How to reach a Principal's Personal Account, for Principal/getAvailability by a caller with no
   * Grant there; null for an id that names no enabled User's Account.
   */
  principalRoute: (
    ctx: InternalContext,
    principalId: string
  ) => Promise<AccountObject | null>;
  /**
   * An Account's `share edge` job: the Principal's reach of it as the Account's records say now, or
   * null when they have no share there any more. The Directory keeps it for the Session, routing and
   * push, and, when the Principal stops reaching the Account and holds no Grant on it, drops it from
   * their Push hub and forgets their own state there (ADR 0031).
   */
  setShareEdge: (
    ctx: InternalContext,
    accountId: string,
    principalId: string,
    edge: ShareEdge | null
  ) => Promise<void>;
  /**
   * After a restore or a move: the Principals the Account's records name. Edges to the Account of
   * any other Principal are dropped, as `setShareEdge` with null drops one.
   */
  keepShareEdges: (
    ctx: InternalContext,
    accountId: string,
    principalIds: string[]
  ) => Promise<void>;
  /**
   * Where a `share notice` job sends a ShareNotification: the sharee's Personal Account, who made
   * the change, and the sharee's Role there by a Grant (their effective rights are the union). Null
   * when the Account was never used or is deleted, and the Directory records the dropped notice
   * (ADR 0031): a deleted Account refuses it until erased, so a retry could not land.
   */
  routeShareNotice: (
    ctx: InternalContext,
    notice: { accountId: string; to: string; by: string | null }
  ) => Promise<{
    object: AccountObject;
    changedBy: {
      name: string;
      email: string | null;
      principalId: string | null;
    };
    role: Role | null;
  } | null>;
  /** Records one share change in the audit log (`share audit` job). Idempotent enough: a repeat is a second row. */
  recordShareAudit: (
    ctx: InternalContext,
    accountId: string,
    change: ShareAuditPayload
  ) => Promise<void>;
  /** The User a Principal is, by display name and primary Address, for the owner's notice; null for none. */
  principalLabel: (
    ctx: InternalContext,
    principalId: string
  ) => Promise<{ name: string; email: string } | null>;
  /**
   * The owner's notice of a new or widened share, copied to their External identity when it is
   * not one of their Addresses (ADR 0031), through the alert mail. A Shared Account has no owner
   * and gets none.
   */
  shareAlarmCopy: (
    ctx: InternalContext,
    accountId: string,
    mail: { subject: string; text: string }
  ) => Promise<void>;
  /**
   * The Users the Principals a `shareWith` write names are, of those `viewerUserId` may see under
   * `principals.visibility` (ADR 0031): asked only for a Request that writes `shareWith`.
   */
  shareTargets: (
    ctx: InternalContext,
    viewerUserId: string,
    principalIds: string[]
  ) => Promise<Record<string, string>>;
  /**
   * The Principal and User an IMAP SETACL's identifier names, of those `viewerUserId` may see: the
   * identifier GETACL prints (`aclTarget`); null for any other.
   */
  aclTarget: (
    ctx: InternalContext,
    viewerUserId: string,
    identifier: string
  ) => Promise<{ principalId: string; userId: string } | null>;
  /** `scheduled()` entry points. */
  runScheduled: (ctx: InternalContext, now: number) => Promise<void>;
}

export interface VerifiedCaller {
  /** Personal Account Addresses accepted by Basic authentication. */
  personalAddresses?: string[];
  kind: "appPassword" | "sessionToken";
  /** The app password's label, for the audit of share changes; absent for a session token. */
  credentialLabel?: string;
  /**
   * The Accounts the User reaches by Object shares (ADR 0031), with no Grant there or beside one.
   * The Session lists one with no Grant only while `subscribed`.
   */
  shares?: Record<string, ShareEdge>;
  userId: string;
  primaryAddress: string;
  displayName: string;
  isOperator: boolean;
  /** Account id to Role for every enabled Account the User can reach. */
  roles: Record<string, Role>;
  /**
   * Account display names and kinds, for the Session document: `isPersonal` for the User's own
   * Personal Account, `isShared` for a Shared Account (no owner, so no Principal owns it).
   */
  accounts: Record<
    string,
    { name: string; isPersonal: boolean; isShared: boolean }
  >;
  /**
   * How to reach each Account's Durable Object, for the Accounts that differ from the defaults (a
   * moved generation, a hint, or no object yet). Not part of the Session `state`.
   */
  objects?: Record<string, AccountObject>;
  /** Hash of the Grant rows and capability set (Session `state`). */
  sessionState: string;
  /**
   * The User's Principal id, their Personal Account's id, which names them as a sharee even when
   * the credential's scope leaves that Account out of `accounts`.
   */
  principalId: string;
  /**
   * The app password's scope (ADR 0056), present only when it takes rights away: `roles`,
   * `shares` and `accounts` are already within it.
   */
  scope?: AppPasswordScope;
  /**
   * Opaque id of the presented credential, forwarded as `PushContext.credentialId`. It is not the
   * secret and cannot authenticate; only `PushDirectoryRpc.resolvePushCaller` interprets it.
   */
  credentialId?: string;
}

export type RecipientResolution =
  | {
      found: true;
      accountId: string;
      catchAll: boolean;
      usageBytes: number;
      quotaHardBytes: number;
      /** How to reach the Account's object, when it differs from the defaults. */
      object?: AccountObject;
    }
  | { found: false; reason: "unknown" };

/**
 * The `DELIVERY_RETRY` queue message: a delivery that failed transiently after its R2 write
 * (ADR 0005).
 */
export interface DeliveryRetryMessage {
  accountId: string;
  blobHash: string;
  envelope: InboundEnvelope;
  size: number;
  /** The delivery id the email handler assigned (`DeliverOptions`). */
  deliveryId: string;
  /**
   * How the email handler reached the Account (`RecipientResolution.object`), so a retry that is
   * the Account's first use creates it with its hint. A later move is followed by the redirect.
   */
  object?: AccountObject;
  /**
   * When this delivery arrived (ISO 8601). The raw object's metadata may belong to an earlier
   * delivery of the same bytes.
   */
  receivedAt: string;
}

/** Internal header name used when a call must go through `fetch` (streams, WebSockets). */
export const INTERNAL_HEADER = "x-cubby-internal";

export const internalContext = (
  marker: string,
  requestId: string,
  userId: string | null = null,
  role: Role | null = null
): InternalContext => ({ marker, requestId, role, userId });

/** Authenticated push forwarding data. Never accept these fields from an external header. */
export interface PushContext extends InternalContext {
  sessionState?: string;
  /** Forwarded with `roles`, as `PushCaller.shares`. */
  shares?: Record<string, ShareEdge>;
  /** Forwarded with `roles`, as `PushCaller.objects`. */
  objects?: Record<string, AccountObject>;
  /** Forwarded with `roles` and `sessionState`, as `PushCaller.personalAccountId`. */
  personalAccountId?: string;
  /** Forwarded with `roles`, as `PushCaller.scope`. */
  scope?: AppPasswordScope;
  /** Opaque credential id or server-HMAC of the credential, never the secret itself. */
  credentialId?: string;
}

/**
 * Who a caller is, beside what they reach: what a JMAP call needs to answer over the Push hub's
 * WebSocket as it does over HTTP. `accounts` is within the credential's scope, as `roles` is.
 */
export type CallerIdentity = Pick<
  VerifiedCaller,
  | "accounts"
  | "credentialLabel"
  | "displayName"
  | "isOperator"
  | "kind"
  | "personalAddresses"
  | "primaryAddress"
>;

export interface PushCaller {
  /**
   * From the Directory only: a caller HTTP forwarded has none, and the hub resolves the caller
   * again before it runs a WebSocket JMAP call for it.
   */
  identity?: CallerIdentity;
  roles: Record<string, Role>;
  /**
   * The Accounts the User reaches by Object shares alone and is subscribed in (ADR 0031): their
   * hub registers with them and forwards only the types the shares show.
   */
  shares?: Record<string, ShareEdge>;
  /** As `VerifiedCaller.objects`: the hub skips an Account with no object yet. */
  objects?: Record<string, AccountObject>;
  sessionState: string;
  /** The User's Personal Account, so a WebSocket JMAP call can set `ownsAccount`. */
  personalAccountId?: string;
  /**
   * The credential's scope (ADR 0056) when it has one: `roles` and `shares` are already within it.
   * A scoped caller is never the hub's User-wide caller.
   */
  scope?: AppPasswordScope;
}

/** Directory integration required for tickets, grant refresh and credential revocation. */
export interface PushDirectoryRpc extends DirectoryRpc {
  resolvePushCaller: (
    ctx: InternalContext,
    credentialId?: string
  ) => Promise<PushCaller | null>;
}

/** User-scoped methods are routed here before Account dispatch, with no accountId. */
export interface PushMethodsRpc extends PushHubRpc {
  pushMethod: (
    ctx: PushContext,
    name: string,
    args: Record<string, unknown>,
    emailPush: boolean
  ) => Promise<{ name: string; args: Record<string, unknown> }>;
}
