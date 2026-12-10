/* oxlint-disable promise/prefer-await-to-then, promise/no-nesting -- promise tails serialize requests and post-commit work without blocking the caller */
import {
  bufferedLimits,
  CALENDARS,
  CONTACTS,
  CORE,
  DEFAULT_LIMITS,
  destroyCardOriginals,
  destroyEventOriginals,
  ceilingOf,
  destroyOriginals,
  emailPushMatches,
  handleRequest,
  knownParts,
  lacking,
  MAIL,
  mayUpload,
  MAX_BUFFERED,
  MAX_STREAMED,
  METHODS,
  mimeBuilder,
  parseAllowance,
  readSourceCards,
  readSourceEvents,
  RESPONSE_BUDGET,
  RESPONSES_START,
  setResponse,
  stateOf,
  statesMovedSince,
  statesOf,
} from "@cubby/jmap";
import type {
  AccountBinding,
  JmapResponse,
  Limits,
  ParseAllowance,
  PreparedImports,
  RemoteAccount,
} from "@cubby/jmap";
import { SEND_ONLY, sendOnly } from "@cubby/model";
import type { DeliveryRecord, Permission } from "@cubby/model";
import { Result } from "@cubby/result";
import { durableObjectDb } from "@cubby/sql/durable-object";
import type { MeteredDb } from "@cubby/sql/durable-object";
import {
  ACCOUNT_ID,
  AccountStore,
  busyPeriods,
  calendarLetters,
  dataKinds,
  EVERY_USER,
  imapAppendTarget,
  intersect,
  LATEST_SCHEMA_VERSION,
  migrate,
  ownStateTypes,
  parseCardBlobId,
  READ_ONLY_LETTERS,
  roleLetters,
  schemaVersion,
  searchBudget,
  union,
} from "@cubby/store";
import type {
  AvailabilityRefusal,
  BusyPeriod,
  ChangeMark,
  ImapViewer,
  Letters,
  OwnStateType,
  ShareAccess,
  ShareKind,
  ShareView,
  StateView,
  Subscriber,
} from "@cubby/store";
import { EmailMessage } from "cloudflare:email";
import { DurableObject } from "cloudflare:workers";

import { settleFakeRecovery } from "../backup/bookmarks";
import { internalContext } from "../contracts";
import type {
  AccountRpc,
  AccountSettings,
  AccountStateChange,
  CallMarks,
  CardCopyRead,
  EventCopyRead,
  CopyDestroyResult,
  CopySourceRead,
  DeliverOptions,
  DirectoryRpc,
  EmailPushQuery,
  EmailPushRead,
  InboundEnvelope,
  InternalContext,
  MoveCommand,
  MoveExportPage,
  MoveExportRequest,
  MoveState,
  PushHubRpc,
  SendEvent,
  ShareDownloadClaim,
  UploadRecord,
} from "../contracts";
import { DAV_CONTRACT, davWrites } from "../dav/ops";
import type { DavOp, DavResult } from "../dav/ops";
import type { Env } from "../env";
import {
  account,
  accountIdOf,
  directoryStub,
  MOVED_PREFIX,
  RpcDeadlineError,
} from "../http/rpc";
import { capabilitiesForRole, capabilityNames } from "../http/session";
import { capabilityAllows, issueCapability } from "../imap/copy-capability";
import { IMAP_CONTRACT, imapWrites, opLacks } from "../imap/ops";
import type {
  CopyInMessage,
  ImapAnswer,
  ImapOp,
  ImapResult,
  Refusal,
} from "../imap/ops";
import { faultOf } from "../mail-session/session";
import { performanceMeter } from "../metrics/performance";
import type { PerformanceMeter } from "../metrics/performance";
import { metricsOf } from "../metrics/points";
import { outboundSandboxed, testAllowlist } from "../outbound/sandbox";
import { boundedBucket } from "../r2-deadline";
import {
  always,
  joinDuplicateCalls,
  readOnlyJmap,
  readOnlyRequest,
} from "../rpc-join";
import { SMTP_CONTRACT, smtpWrites } from "../smtp/ops";
import type { SmtpOp, SmtpResult, SmtpSubmitResult } from "../smtp/ops";
import { errorDetail, errorStatus, StatusError } from "../status-error";
import { raceTimer } from "../timeout";
import { retainUnheld, revivedDeleted } from "./blob-holds";
import { blobAccess } from "./blobs";
import { answerDav } from "./dav";
import { deliverMessage, peekActiveSieve, recordedDelivery } from "./delivery";
import { dqsConfig, dqsLookup } from "./dqs";
import type { DqsLookup } from "./dqs";
import {
  actorOf,
  answerImap,
  cappedViewer,
  heldLetters,
  imapViewer,
  liftedRights,
  refusalOf,
  subscriberOf,
} from "./imap";
import {
  accountImportHooks,
  CLEANUP_STEPS,
  IMPORT_STEPS,
  importLease,
  localImportAccount,
  stepError,
} from "./import/account";
import type { ImportStepRequest, ImportStepResult } from "./import/account";
import { ImportAdmission } from "./import/admission";
import { cancelImports, reconcileImports } from "./import/job";
import {
  commitAppend,
  commitCopies,
  LEASE_WAITED_OUT,
  nothingPrepared,
  planImports,
  prepareAppend,
  prepareCopies,
  prepareImports,
} from "./import/prepare";
import type { ImportPlan } from "./import/prepare";
import { importHooks } from "./import/runner";
import type { ImportMessage } from "./import/runner";
import {
  PURGE_HELD_JOB,
  runJobs,
  SHARE_TOKEN_JOB,
  USAGE_REPORT_JOB,
} from "./jobs";
import { ownStateHubs } from "./mailbox-states";
import { quotaCrossings, storageFull } from "./metrics";
import { MOVE_META } from "./move";
import { MoveController } from "./move-controller";
import type { MoveSteps, RunOperation } from "./move-controller";
import {
  ACCOUNT_DO_SCHEMA_VERSION,
  DAY,
  enqueue,
  meta,
  migrateAccount,
  putMeta,
  seedJobs,
} from "./persistence";
import { Pitr, PITR_DONE, PITR_MARKED_AT, PITR_MARKER } from "./pitr";
import type { RestoreDraftPayload } from "./send";
import { updateSendEvent } from "./send-job";
import { SHARE_WRITING_METHODS } from "./share-writers";
import { changeForHub, typesOfKinds } from "./sharing";
import { sievePartHeaders } from "./sieve-inputs";
import { discardMime, sentCopyOf, smtpPreflight, smtpSubmit } from "./smtp";
import { spamInputs } from "./spam-inputs";
import type { SpamInputs } from "./spam-inputs";
import {
  cancelHeldSends,
  cancelPendingSends,
  mergeSuspension,
} from "./suspension";
import { appendTrace, traceCalls, traceResponse } from "./trace";

/** How soon a job run that could not check for a pending recovery tries again. */
const PITR_CHECK_RETRY_MS = 30_000;

/** Test only: smaller backup frames, in the dev environment (`Env`). */
const backupKnobs = (env: Env): { backupFrameBytes?: number } => {
  const bytes = Number(env.BACKUP_FRAME_BYTES);
  return env.ENVIRONMENT === "dev" && Number.isInteger(bytes) && bytes > 0
    ? { backupFrameBytes: bytes }
    : {};
};

/** The colo the request behind a call entered Cloudflare at, if the edge said. */
const entryColo = (ctx: InternalContext): string | null =>
  ctx.entry?.colo ?? null;

/**
 * The limits the Session advertises for its `maxSizeUpload`: `maxSizeBlobSet`, and the largest
 * Upload Email/import takes.
 */
const accountLimits = (settings: AccountSettings): Limits =>
  settings.maxSizeUpload === undefined
    ? DEFAULT_LIMITS
    : {
        ...DEFAULT_LIMITS,
        maxSizeBlobSet: bufferedLimits(settings.maxSizeUpload).maxSizeBlobSet,
        maxSizeUpload: settings.maxSizeUpload,
      };

/** A refusal while the Account is moving: retryable, so the edge and the retry queue try again. */
const moving = (): StatusError =>
  new StatusError(503, "accountMoving: the Account is moving; retry shortly");

/** A failed migration is retried lazily by the next request at most this often. */
const MIGRATION_RETRY_MS = 30_000;

/**
 * From this many wakes with the migration still pending, the wake counts `stuck`, which alerts: two
 * wakes before did not finish it, as when it resets the isolate every time (ADR 0052).
 */
const MIGRATION_STUCK_WAKES = 3;

/** A `copyIn` refusal: its target Mailbox gone is `[TRYCREATE]`, not the source's NONEXISTENT. */
const targetRefusal = (error: { _tag: string }): Refusal =>
  error._tag === "notFound" ? "noTarget" : refusalOf(error);
const MINUTE_MS = 60_000;
/**
 * Principal/getAvailability calls one Account answers a minute, from all callers together: Bulwark
 * asks once per attendee as an event's time settles, so two a second is far above one team's use,
 * and bounds what other Users can make this object expand (docs/jmap-conformance.md FB4).
 */
const AVAILABILITY_CALLS_PER_MINUTE = 120;
/** A read for a failure log, which must not throw itself. */
const orNull = <T>(read: () => T): T | null => {
  try {
    return read();
  } catch {
    return null;
  }
};
/** A Push hub post that has not settled by then counts as a failed delivery. */
const HUB_POST_TIMEOUT_MS = 5000;
/** Past this many touched Mailboxes a StateChange names none, meaning any (ADR 0034). */
const MAX_CHANGED_MAILBOXES = 64;

const TIMED_OUT = Symbol("timed out");

/**
 * A retryable fault's description for the client. Only a copy source's call has a deadline in a
 * method, and the RPC method it names is not the client's.
 */
const faultDetail = (fault: Error): string =>
  fault instanceof RpcDeadlineError
    ? "the source Account did not answer in time"
    : errorDetail(fault);

const withTimeout = async <T>(promise: Promise<T>, ms: number): Promise<T> => {
  const result = await raceTimer(promise, ms, TIMED_OUT);
  if (result === TIMED_OUT) {
    throw new Error("timeout");
  }
  return result;
};

/**
 * One JMAP run's limits: what remains of the Request's response budget, the parse allowance, and
 * whether it is one call of an edge Request (`AccountRpc.jmap`, `edgeCall`).
 */
type JmapRun = [number, ParseAllowance, boolean];

/** A run's Response, as against the request-level problem it may answer instead. */
const isJmapResponse = (reply: unknown): reply is JmapResponse =>
  typeof reply === "object" && reply !== null && "methodResponses" in reply;

/**
 * An edge call's answer: its `marks`, and of the creation ids only those the run added to the ones
 * its body sent, all the edge needs back.
 */
const edgeAnswer = (
  body: unknown,
  { createdIds, ...response }: JmapResponse,
  marks: CallMarks
): JmapResponse & { marks: CallMarks } => {
  const sent = (body as { createdIds?: Record<string, string> }).createdIds;
  const added =
    createdIds &&
    Object.fromEntries(
      Object.entries(createdIds).filter(
        ([id, value]) =>
          !(sent && Object.hasOwn(sent, id) && sent[id] === value)
      )
    );
  return { ...response, ...(added ? { createdIds: added } : {}), marks };
};

/** The response budget an edge call asked for, kept within the whole Request's budget. */
const responseBudget = (asked: number | undefined): number =>
  typeof asked === "number" && Number.isFinite(asked)
    ? Math.min(RESPONSE_BUDGET, Math.max(RESPONSES_START, Math.floor(asked)))
    : RESPONSE_BUDGET;

/**
 * The context a copy's source Account is called with. Ownership and the reach by shares were
 * decided for the calling Account, so the source must not read them as its own: it gets the
 * caller's Role there, and whether they hold a share beside it (`InternalContext.shareEdges`).
 */
const sourceContext = (
  ctx: InternalContext,
  sourceId: string,
  role: NonNullable<InternalContext["role"]>
): InternalContext => {
  const {
    access: _access,
    entry: _entry,
    objects: _objects,
    ownsAccount: _owned,
    shareEdge: _edge,
    shareKinds: _kinds,
    ...rest
  } = ctx;
  return ctx.shareEdges?.includes(sourceId) === true
    ? { ...rest, role, shareEdge: true }
    : { ...rest, role };
};

const WRITER_ROLES = new Set(["member", "admin"]);

/**
 * The implicit set response refusing a copy's destroy of `ids` here: too many ids, or a caller
 * whose Role on this Account cannot destroy (each id `forbidden`); null when it may go ahead.
 * `current` gives the set's name and the state it reports.
 */
const refusedDestroy = (
  ctx: InternalContext,
  accountId: string,
  ids: readonly string[],
  current: () => [name: string, state: string]
): CopyDestroyResult | null => {
  if (ids.length > DEFAULT_LIMITS.maxObjectsInSet) {
    return ["error", { type: "requestTooLarge" }];
  }
  const role = ctx.roles?.[accountId];
  if (role && WRITER_ROLES.has(role)) {
    return null;
  }
  const [name, state] = current();
  return [
    name,
    setResponse({
      accountId,
      created: null,
      destroyed: null,
      newState: state,
      notCreated: null,
      notDestroyed: Object.fromEntries(
        ids.map((id) => [
          id,
          {
            description: "Destroying needs the member or admin Role",
            type: "forbidden",
          },
        ])
      ),
      notUpdated: null,
      oldState: state,
      updated: null,
    }),
  ];
};

const refuseWrite = (): Promise<never> =>
  Promise.reject(new Error("a copy source is read-only"));

/**
 * Uploading needs `member` or `admin` on the Account, and of a restricted app password what
 * Blob/upload needs (ADR 0065).
 */
const requireWriter = (ctx: InternalContext): void => {
  if (ctx.role === null || !WRITER_ROLES.has(ctx.role)) {
    throw new StatusError(403, "Uploading needs the member or admin Role");
  }
  if (!mayUpload(ctx.allow)) {
    throw new StatusError(403, "This app password may not upload");
  }
};

/**
 * What a restricted app password keeps of an Object share's letters (ADR 0065): a Mailbox share's
 * all, which Mail caps by its Permissions where it reads them (`mailboxRightsOf`, IMAP's ceiling),
 * and an Address book's or a Calendar's what its Permissions leave (`ceilingOf`).
 */
const restrictedLetters = (
  key: string,
  letters: Letters,
  allow: readonly Permission[]
): Letters => {
  const kind = key.slice(0, key.indexOf(":")) as ShareKind;
  return kind === "Mailbox"
    ? letters
    : intersect(letters, ceilingOf(kind, allow));
};

/** Whether an alarm set at `current`, if any, fires by `time`. */
const firesBy = (current: number | null, time: number): boolean =>
  current !== null && current <= time;

/** An operation `#run` queues, with the settings and the Epoch it starts in. */
type OperationAction<T> = (
  settings: AccountSettings,
  epoch: number
) => T | Promise<T>;

interface RunOptions {
  control?: boolean;
  alarm?: boolean;
  /** Capture token pre-images only for operations that can create, re-date or remove Shares. */
  shares?: boolean;
  /** Writes nothing, so a move's hold lets it through. */
  read?: boolean;
  /**
   * The erasure's `deleteAll`: no recovery check and no posts after it, since its storage and its
   * Directory row are going. It calls no other Worker: a post back into the Directory while the
   * Directory's job run waits on it would lend that call's subrequest depth to the run's next
   * calls (a Durable Object's subrequests count against its latest incoming request), and erasing
   * Account after Account then nests deeper until Cloudflare refuses at depth 16 (seen on staging
   * on 2026-10-24 as error 10034).
   */
  erase?: boolean;
  /**
   * Posts the changes Directory loop calls left (`#owePosts`): the alarm's own operations, and a
   * move's hold, which promises the pushes of the operations before it.
   */
  owed?: boolean;
}

interface OperationSnapshot {
  shares: ShareView[] | null;
  /** Where the Changes stood: the states every User sees moved only if this did. */
  mark: ChangeMark;
  /** Where the record of moved Subscriber states stood (`AccountStore.movesSoFar`). */
  moves: number;
  /** Where the record of stamped Mailboxes stood (`AccountStore.stampsSoFar`). */
  stamps: number;
  usage: number;
}

/** The capability each shared collection type serves its sharees. */
const KIND_CAPABILITIES: Readonly<Record<string, string>> = {
  AddressBook: CONTACTS,
  Calendar: CALENDARS,
  Mailbox: MAIL,
};

/**
 * The capabilities an Account serves a caller with Object shares alone (ADR 0031): those of the
 * types shared with them, Contacts for Address books and Calendars for Calendars, as the edge's
 * index or the shares table says, so a share revoked a moment ago still answers `notFound`. Every
 * other method is `accountNotSupportedByMethod`, so nothing of the Account but what is shared can
 * be read; Blob is not served, so a sharee neither uploads into the Account nor copies into it.
 */
const shareeCapabilities = (
  ctx: InternalContext,
  shares: ShareAccess | undefined
): Set<string> =>
  new Set([
    CORE,
    // A Calendar shared for free/busy alone serves no Calendars method (JMAP Calendars 4.1).
    ...[
      ...dataKinds(ctx.shareKinds ?? []),
      ...[...(shares?.shares ?? [])]
        .filter(([, letters]) => letters.includes("l"))
        .map(([key]) => key.split(":")[0]),
    ].flatMap((kind) => {
      const capability = KIND_CAPABILITIES[kind ?? ""];
      return capability === undefined ? [] : [capability];
    }),
  ]);

/** Whether the call has a User who reaches the Account: by a Grant, or by Object shares alone. */
const reaches = (ctx: InternalContext): boolean =>
  ctx.role !== null || ctx.access === "shares";

/**
 * What a call's binding needs of Object shares (ADR 0031): the caller's shares when they reach the
 * Account by them, a sharee's capabilities, and who writes a `shareWith` and whom it may name.
 */
const sharingBinding = (
  ctx: InternalContext,
  settings: AccountSettings,
  shares: ShareAccess | undefined
): Pick<
  AccountBinding,
  "capabilities" | "shares" | "sharesOnly" | "sharing"
> => {
  const sharesOnly = ctx.access === "shares";
  return {
    ...(sharesOnly ? { capabilities: shareeCapabilities(ctx, shares) } : {}),
    ...(shares === undefined ? {} : { shares }),
    sharesOnly,
    sharing: {
      actor: actorOf(ctx),
      enabled: settings.sharingObjects !== false,
      targets: new Map(Object.entries(ctx.shareTargets ?? {})),
    },
  };
};

/** The calling User as the edge named them (`AccountBinding.caller`); none for a call with no User. */
const callerBinding = (
  ctx: InternalContext
): Pick<AccountBinding, "caller"> => {
  if (ctx.userId === null) {
    return {};
  }
  return {
    caller: {
      addresses: ctx.callerAddresses ?? [],
      email: ctx.callerName?.email ?? null,
      name: ctx.callerName?.name ?? ctx.userId,
      principalId: ctx.principalId ?? null,
    },
  };
};

const mayChangeShares = (body: unknown): boolean => {
  const calls = (body as { methodCalls?: unknown } | null)?.methodCalls;
  return (
    Array.isArray(calls) &&
    calls.some(
      (call) => Array.isArray(call) && SHARE_WRITING_METHODS.has(call[0])
    )
  );
};

/**
 * A send-only app password (ADR 0065) reaches SMTP submission alone, over SMTP or HTTP
 * (`POST /submit`); the edge and IMAP refuse it at login.
 */
const refuseSendOnly = (ctx: InternalContext): void => {
  if (ctx.via !== "smtp" && ctx.via !== "httpSubmit" && sendOnly(ctx.allow)) {
    throw new StatusError(403, SEND_ONLY);
  }
};

/** One Account, with serialized operations so an R2 deletion cannot race a new blob reference. */
export class Account extends DurableObject<Env> implements AccountRpc {
  readonly #db: MeteredDb;
  readonly #store: AccountStore;
  #ready = false;
  /** The Account id once read (`#accountId`). */
  #id: string | null = null;
  #migrationRetryAt = 0;
  #operations: Promise<unknown> = Promise.resolve();
  /**
   * How many cross-Account calls (`readForCopy`, `destroyForCopy` of a copy source) the current
   * operation is awaiting. While above 0, `destroyForCopy` cannot wait for the queue (see there).
   */
  #remoteWaits = 0;
  /** The lease an Email/import preparation holds until its commits are done (`#prepared`). */
  readonly #imports = new ImportAdmission();
  #notifications: Promise<unknown> = Promise.resolve();
  /** The snapshot before the first Directory loop call not posted yet (`#owePosts`). */
  #owed: OperationSnapshot | null = null;
  /** Emails inbound delivery stored since the last post to the hubs, for email push. */
  #delivered: string[] = [];
  #captures: Promise<unknown> = Promise.resolve();
  readonly #sendMime = new Map<number, Uint8Array>();
  /** Move state and steps, read at wake. */
  readonly #moves: MoveController;
  /** A point-in-time recovery's mark and settle. */
  readonly #pitr: Pitr;
  /** Free/busy calls on this Account in the current minute, from every caller and isolate. */
  #availabilityCalls = { calls: 0, start: 0 };
  /**
   * False until the Account has its settings: a new Account takes them from the Directory on its
   * first use (`#settle`), an older one had them pushed.
   */
  #hasSettings = false;
  #settling: Promise<void> | null = null;
  /**
   * The time of the last usage post. Each post's is later, also within a millisecond, where
   * `Date.now()` repeats, since the Directory keeps the post with the latest time.
   */
  #usageAt = 0;
  /** The move state was read at this wake already (`#replayingRestore`); `#initialize` reuses it. */
  #moveStateFresh = false;
  /** Until when a failed recovery check holds this instance's jobs back (`#runJobs`). */
  #jobsHeldUntil = 0;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.#db = durableObjectDb(ctx.storage);
    this.#store = new AccountStore(this.#db, {
      databaseSize: () => ctx.storage.sql.databaseSize,
    });
    const run: RunOperation = (operationCtx, action, options) =>
      this.#run(operationCtx, action, options);
    this.#moves = new MoveController({
      armAlarm: () => this.#armAlarm(),
      db: this.#db,
      env: () => this.env,
      generation: () => this.#generation(),
      hasSettings: () => this.#hasSettings,
      nameAccountId: () => this.#nameAccountId(),
      notifications: () => this.#notifications,
      objectName: ctx.id.name,
      run,
      settingsKnown: (known) => {
        this.#hasSettings = known;
      },
      storage: ctx.storage,
      store: this.#store,
      system: (requestId) => this.#system(requestId),
    });
    this.#pitr = new Pitr({
      abort: (reason) => ctx.abort(reason),
      awaitsMove: () => this.#moves.awaitsMove(),
      db: this.#db,
      env: () => this.env,
      forgetHold: () => this.#moves.forgetHold(),
      generation: () => this.#generation(),
      nameAccountId: () => this.#nameAccountId(),
      run,
      storage: ctx.storage,
    });
    ctx.blockConcurrencyWhile(async () => {
      await settleFakeRecovery(ctx.storage, env, () => {
        this.#db.run("DELETE FROM meta WHERE key = ?", PITR_MARKER);
      });
      if (this.#replayingRestore()) {
        // The store is at the dump's schema version until the replay ends; it migrates then.
        this.#ready = true;
        return;
      }
      await this.#countMigrationWake();
      if (this.#initialize()) {
        await this.#armAlarm().catch(() => {
          console.error(JSON.stringify({ outcome: "alarmArmFailed" }));
        });
      }
    });
  }

  /**
   * Counts wakes with a store or Worker migration pending in `meta.migration_wakes`.
   * Flushes before migrating so work the runtime cuts short (CPU limit, reset) is still counted;
   * a count above one means earlier wakes did not finish it, and is logged; from
   * `MIGRATION_STUCK_WAKES` on, it alerts.
   */
  async #countMigrationWake(): Promise<void> {
    const version = schemaVersion(this.#db);
    if (version === 0) {
      return;
    }
    const doVersion = Number(meta(this.#db, "do_schema_version") ?? 0);
    if (
      version >= LATEST_SCHEMA_VERSION &&
      doVersion >= ACCOUNT_DO_SCHEMA_VERSION
    ) {
      return;
    }
    const wakes = Number(meta(this.#db, "migration_wakes") ?? 0) + 1;
    putMeta(this.#db, "migration_wakes", wakes);
    await this.ctx.storage.sync();
    if (wakes > 1) {
      metricsOf(this.env).count({
        accountId: this.#nameAccountId(),
        metric: "accountMigrations",
        outcome: wakes >= MIGRATION_STUCK_WAKES ? "stuck" : "retried",
        reason: String(version),
        value: wakes,
      });
      console.error(
        JSON.stringify({
          accountId: this.#nameAccountId(),
          doSchemaVersion: doVersion,
          outcome: "accountMigrationRetried",
          schemaVersion: version,
          targetDoSchemaVersion: ACCOUNT_DO_SCHEMA_VERSION,
          targetVersion: LATEST_SCHEMA_VERSION,
          wakes,
        })
      );
    }
  }

  /**
   * Applies pending migrations. A failure leaves the object answering 503; the next request after
   * `MIGRATION_RETRY_MS` retries, so a transient fault does not wait for an eviction.
   */
  #initialize(): boolean {
    this.#migrationRetryAt = Date.now() + MIGRATION_RETRY_MS;
    let failure: unknown;
    try {
      migrate(this.#db);
      migrateAccount(this.#db);
      const { name } = this.ctx.id;
      const id =
        name === undefined ? meta(this.#db, "account_id") : accountIdOf(name);
      if (typeof id !== "string") {
        throw new TypeError("Account namespace name missing");
      }
      if (this.#moveStateFresh) {
        this.#moveStateFresh = false;
      } else {
        this.#loadMoveState();
      }
      // A former object, a move's target, or any later generation not activated by a move holds
      // no Account of its own to set up.
      if (!this.#moves.awaitsMove()) {
        this.#store.initialize(id);
        if (!this.#store.settings().disabled) {
          seedJobs(this.#db, Date.now());
        }
      }
      this.#ready = schemaVersion(this.#db) >= LATEST_SCHEMA_VERSION;
      if (this.#ready) {
        this.#db.run("DELETE FROM meta WHERE key = 'migration_wakes'");
      }
    } catch (error) {
      this.#ready = false;
      failure = error;
    }
    if (!this.#ready) {
      this.#migrationFailed(failure);
    }
    return this.#ready;
  }

  /** Whether this is a restore's target replaying a dump, at the dump's schema version. */
  #replayingRestore(): boolean {
    // A restore's target is always a later generation; generation 0 reads nothing here. A later
    // one reads its move state now, the one statement `#initialize` would make anyway.
    if (this.#generation() === 0) {
      return false;
    }
    try {
      this.#loadMoveState();
    } catch {
      // No `meta` table yet: a fresh object, no restore.
      return false;
    }
    this.#moveStateFresh = true;
    return this.#moves.replaying();
  }

  /** The Account id this object's name carries (a moved Account's object is `<id>-g<n>`). */
  #nameAccountId(): string {
    return accountIdOf(this.ctx.id.name ?? "");
  }

  /** Reads the move state and whether the Account has its settings, in one statement. */
  #loadMoveState(): void {
    const rows = this.#db.exec<{ key: string; value: string | number }>(
      `SELECT key, CASE key WHEN 'settings_json' THEN '' ELSE value END AS value FROM meta
       WHERE key IN (?, ?, ?, ?, ?, ?, ?, ?, 'settings_json')`,
      MOVE_META.hold,
      MOVE_META.holdAt,
      MOVE_META.movedTo,
      MOVE_META.import,
      MOVE_META.placement,
      PITR_MARKER,
      PITR_MARKED_AT,
      PITR_DONE
    );
    const found = new Map(rows.map((row) => [row.key, row.value]));
    this.#pitr.load(found);
    this.#moves.load(found);
    this.#hasSettings =
      found.has("settings_json") || found.has(MOVE_META.placement);
  }

  /** Logs and counts a wake whose migration did not reach the latest schema version. */
  #migrationFailed(failure: unknown): void {
    const version = orNull(() => schemaVersion(this.#db));
    const wakes = orNull(() => meta(this.#db, "migration_wakes"));
    metricsOf(this.env).count({
      accountId: this.#nameAccountId(),
      metric: "accountMigrations",
      outcome: "failed",
      reason: version === null ? "" : String(version),
      value: Number(wakes ?? 0),
    });
    console.error(
      JSON.stringify({
        accountId: this.#nameAccountId(),
        error: failure instanceof Error ? failure.name : undefined,
        message:
          failure instanceof Error ? failure.message.slice(0, 200) : undefined,
        outcome: "accountMigrationFailed",
        schemaVersion: version,
        status: 503,
        targetVersion: LATEST_SCHEMA_VERSION,
        wakes,
      })
    );
  }

  /** Every background promise is caught and logged; nothing escapes `waitUntil` unobserved. */
  #background(
    promise: Promise<unknown>,
    outcome: string,
    requestId: string
  ): void {
    this.ctx.waitUntil(
      promise.catch(() => {
        console.error(
          JSON.stringify({
            accountId: meta(this.#db, "account_id"),
            outcome,
            requestId,
          })
        );
      })
    );
  }

  /**
   * A post to the Directory that must not be lost (it refuses writes with a 503 while it is frozen
   * for a switch): one that fails is logged and queued as a job, which retries until acknowledged.
   * The job reads what it posts when it runs, so one queued usage report serves every failure.
   */
  #posted(
    promise: Promise<unknown>,
    outcome: string,
    requestId: string,
    kind: typeof USAGE_REPORT_JOB | typeof SHARE_TOKEN_JOB,
    payload: unknown = {}
  ): void {
    const retried = async (): Promise<void> => {
      try {
        await promise;
      } catch (error) {
        if (
          kind !== USAGE_REPORT_JOB ||
          this.#db.exec("SELECT 1 FROM jobs WHERE kind = ? LIMIT 1", kind)
            .length === 0
        ) {
          enqueue(this.#db, kind, Date.now(), payload);
          await this.#armAlarm();
        }
        throw error;
      }
    };
    this.#background(retried(), outcome, requestId);
  }

  /** Context for posts the Account makes on its own behalf: no caller identity is forwarded. */
  #system(requestId: string): InternalContext {
    return internalContext(this.env.INTERNAL_MARKER, requestId);
  }

  /**
   * The Account id, read once an instance: `store.initialize` writes it only into an empty store,
   * erasure writes back the one it read, and a move or restore copies the Account's own.
   */
  #accountId(): string {
    if (this.#id === null) {
      const id = meta(this.#db, "account_id");
      if (typeof id !== "string") {
        throw new StatusError(503, "Account is not initialized");
      }
      this.#id = id;
    }
    return this.#id;
  }

  /**
   * Refuses a call the move state does not allow: every call on a former object, which names the
   * generation that replaced it; every call on a target, or on any later generation, before a move
   * activates it; and every write while a move holds the Account. Move steps check their own state
   * instead.
   */
  #refuseWhileMoving(read: boolean): void {
    const movedTo = this.#moves.movedTo();
    if (movedTo !== null) {
      throw new Error(`${MOVED_PREFIX}${movedTo}`);
    }
    if (
      this.#moves.awaitsMove() ||
      (!read && (this.#moves.held() || this.#pitr.pausedUntil > Date.now()))
    ) {
      throw moving();
    }
  }

  #guard(ctx: InternalContext, control = false, read = false): AccountSettings {
    if (!this.env.INTERNAL_MARKER || ctx.marker !== this.env.INTERNAL_MARKER) {
      // A deployment or secret fault, never a client's: no status, so the edge answers 503.
      console.error(
        JSON.stringify({
          outcome: "internalMarkerRejected",
          requestId: ctx.requestId,
        })
      );
      throw new Error("Invalid internal marker");
    }
    refuseSendOnly(ctx);
    if (
      !this.#ready &&
      Date.now() >= this.#migrationRetryAt &&
      this.#initialize()
    ) {
      this.#background(this.#armAlarm(), "alarmArmFailed", ctx.requestId);
    }
    if (!this.#ready) {
      throw new StatusError(503, "Account migration unavailable");
    }
    this.#refuseWhileMoving(read);
    const settings = this.#store.settings();
    if (settings.disabled && !control) {
      throw new StatusError(410, "Account disabled");
    }
    return settings;
  }

  /** Spamhaus DQS lookups, or null when no key and resolver are configured. */
  #dqs(settings: AccountSettings): DqsLookup | null {
    return dqsLookup(
      this.#db,
      dqsConfig(this.env.DQS_KEY, settings),
      (url, init) => fetch(url, init)
    );
  }

  #directory(): DirectoryRpc {
    return directoryStub(this.env) as unknown as DirectoryRpc;
  }

  /**
   * Every type's state as `view` takes it: a Subscriber's Mailbox and Email states are the ones that
   * User sees (ADR 0015, ADR 0024).
   */
  #state(view: StateView = EVERY_USER): AccountStateChange {
    return {
      accountId: this.#accountId(),
      changed: statesOf(this.#store, view),
    };
  }

  #usage(): number {
    return this.#store.usedBytes();
  }

  /**
   * One alarm at the earliest due job. A disabled Account runs no jobs, so it is armed at most daily
   * (its jobs stay due) and not at all once it has none, as after `deleteAll`.
   *
   * A request only ever moves the alarm earlier: an alarm already set at or before the wanted time is
   * kept, so steady traffic cannot keep postponing an overdue job. The alarm handler passes
   * `consumed`, since the alarm it ran is spent and the next one is set from the jobs alone.
   */
  async #armAlarm(consumed = false): Promise<void> {
    const next = this.#db.exec<{ dueAt: number | null }>(
      "SELECT min(dueAt) AS dueAt FROM jobs"
    )[0]?.dueAt;
    if (next === null || next === undefined) {
      await this.ctx.storage.deleteAlarm();
      return;
    }
    const now = Date.now();
    const due = Math.max(now + 1000, next);
    const current = consumed ? null : await this.ctx.storage.getAlarm();
    // An alarm by both times stays whether or not the Account is disabled.
    if (firesBy(current, Math.min(due, now + DAY))) {
      return;
    }
    const wanted = this.#store.settings().disabled ? now + DAY : due;
    if (!firesBy(current, wanted)) {
      await this.ctx.storage.setAlarm(wanted);
    }
  }

  /**
   * Posts to every hub concurrently, each bounded by a timeout; failures are counted per hub. A hub
   * in `own` gets its User's Mailbox state with the change; one with nothing to hear is skipped.
   */
  async #postChanges(
    requestId: string,
    change: AccountStateChange,
    own: ReadonlyMap<string, Record<string, string>>
  ): Promise<void> {
    this.#db.run(
      "DELETE FROM do_subscribers WHERE registeredAt <= ? OR failures >= 3",
      Date.now() - 7 * DAY
    );
    const posts = this.#db
      .exec<{
        hubId: string;
        registeredAt: number;
        types: string | null;
        failures: number;
      }>("SELECT hubId, registeredAt, types, failures FROM do_subscribers")
      .map(({ types, failures, ...hub }) => {
        const states = own.get(hub.hubId);
        // A User's own state moved without a stamp (their `$seen`), or a lost post may have named
        // a Mailbox this one does not: the change names none, meaning any.
        const { mailboxIds: _mailboxIds, ...anyMailbox } = change;
        const named = states === undefined && failures === 0;
        return {
          ...hub,
          change: changeForHub(
            named
              ? change
              : { ...anyMailbox, changed: { ...change.changed, ...states } },
            types
          ),
        };
      })
      .filter((post) => Object.keys(post.change.changed).length > 0);
    const hubs = posts.map(({ hubId, registeredAt }) => ({
      hubId,
      registeredAt,
    }));
    const system = this.#system(requestId);
    const results = await Promise.allSettled(
      posts.map((post) => {
        const hub = this.env.PUSH_HUB.get(
          this.env.PUSH_HUB.idFromName(post.hubId)
        ) as unknown as PushHubRpc;
        return withTimeout(
          Promise.resolve().then(() => hub.stateChange(system, post.change)),
          HUB_POST_TIMEOUT_MS
        );
      })
    );
    let failed = 0;
    for (const [index, result] of results.entries()) {
      const hub = hubs[index];
      if (!hub) {
        continue;
      }
      if (result.status === "fulfilled") {
        this.#db.run(
          "UPDATE do_subscribers SET lastOk = ?, failures = 0 WHERE hubId = ? AND registeredAt = ?",
          Date.now(),
          hub.hubId,
          hub.registeredAt
        );
        continue;
      }
      failed += 1;
      this.#db.run(
        "UPDATE do_subscribers SET failures = failures + 1 WHERE hubId = ? AND registeredAt = ?",
        hub.hubId,
        hub.registeredAt
      );
      this.#db.run(
        "DELETE FROM do_subscribers WHERE hubId = ? AND failures >= 3",
        hub.hubId
      );
    }
    if (failed > 0) {
      console.error(
        JSON.stringify({
          accountId: change.accountId,
          failed,
          hubs: hubs.length,
          outcome: "pushPostFailed",
          requestId,
        })
      );
    }
  }

  /**
   * Posts Directory share-token changes only for Shares created, destroyed or re-dated. Objects of
   * Shares a request destroyed go to a durable `share delete` job; in an alarm the `share expiry`
   * job has already deleted both copies before destroying each row.
   */
  #postShareChanges(
    requestId: string,
    accountId: string,
    before: readonly ShareView[],
    alarm: boolean
  ): void {
    const system = this.#system(requestId);
    const directory = this.#directory();
    const current = this.#store.listShares();
    const previous = new Map(before.map((share) => [share.id, share]));
    for (const share of current) {
      const old = previous.get(share.id);
      if (old?.token === share.token && old.expiresAt === share.expiresAt) {
        continue;
      }
      this.#posted(
        directory.putShareToken(system, {
          accountId,
          expiresAt: share.expiresAt,
          shareId: share.id,
          token: share.token,
        }),
        "shareTokenPostFailed",
        requestId,
        SHARE_TOKEN_JOB,
        { shareId: share.id, token: share.token }
      );
    }
    const live = new Set(current.map((share) => share.id));
    const removed = before.filter((share) => !live.has(share.id));
    for (const share of removed) {
      this.#posted(
        directory.deleteShareToken(system, share.token),
        "shareTokenPostFailed",
        requestId,
        SHARE_TOKEN_JOB,
        { shareId: share.id, token: share.token }
      );
    }
    if (!alarm && removed.length > 0) {
      // Synchronous, so the alarm armed next sees the job. The operation has committed, so a failed
      // insert is only logged; reconcile reports the orphan.
      try {
        enqueue(this.#db, "share delete", Date.now(), {
          tokens: removed.map((share) => share.token),
        });
      } catch {
        console.error(
          JSON.stringify({
            accountId,
            outcome: "shareObjectDeleteFailed",
            requestId,
          })
        );
      }
    }
  }

  /** What the post-operation effects compare against: taken just before an operation writes. */
  #snapshot(shares = false): OperationSnapshot {
    return {
      mark: this.#store.changeMark(),
      moves: this.#store.movesSoFar(),
      shares: shares ? this.#store.listShares() : null,
      stamps: this.#store.stampsSoFar(),
      usage: this.#usage(),
    };
  }

  /**
   * The hubs that must get their User's own Mailbox or Email state rather than the one every User
   * sees, with those states (ADR 0015, ADR 0024): the Users whose own state of a type the operation
   * moved, that type alone, and after an Epoch change every hub, both types, since a User's own mark
   * may then pass the shared state. Hubs are named by User id; the owner's is the one registered as
   * owning the Account, or the calling owner's. Reads nothing when no own state moved and the
   * Epoch did not change.
   */
  #ownStates(
    ctx: InternalContext,
    before: OperationSnapshot,
    after: ChangeMark
  ): Map<string, Record<string, string>> {
    const own = new Map<string, Record<string, string>>();
    const moved = this.#store.ownStatesMovedSince(before.moves);
    const everyHub = before.mark.epoch !== after.epoch;
    if (moved.size === 0 && !everyHub) {
      return own;
    }
    const hubs = this.#db.exec<{ hubId: string; owner: number }>(
      "SELECT hubId, owner FROM do_subscribers"
    );
    for (const [hubId, subscriber] of ownStateHubs(
      hubs,
      new Set(moved.keys()),
      everyHub,
      ctx
    )) {
      const types = everyHub
        ? ownStateTypes(subscriber)
        : (moved.get(subscriber) ?? []);
      own.set(hubId, this.#ownStatesOf(subscriber, types));
    }
    return own;
  }

  /** The User's own states of `types`, as a StateChange carries them. */
  #ownStatesOf(
    subscriber: Subscriber,
    types: readonly OwnStateType[]
  ): Record<string, string> {
    return Object.fromEntries(
      types.map((type) => [type, stateOf(this.#store, type, subscriber)])
    );
  }

  /**
   * The StateChange of an operation, with the Emails inbound delivery stored in it for the hubs'
   * email push (ADR 0030), taking them leaves none for the next, and the Mailboxes it touched for
   * IMAP sessions (ADR 0034), unless there are too many to list.
   */
  #changeOf(
    accountId: string,
    changed: AccountStateChange["changed"],
    stamps: number
  ): AccountStateChange {
    const delivered = this.#delivered.splice(0);
    const mailboxIds = this.#store.mailboxesStampedSince(stamps);
    return {
      accountId,
      changed,
      ...(delivered.length > 0 ? { delivered } : {}),
      ...(mailboxIds.length <= MAX_CHANGED_MAILBOXES ? { mailboxIds } : {}),
    };
  }

  /**
   * The effects of every operation once it has written: the StateChange posted to Push hubs, the
   * Directory's usage figure, Share token changes and the alarm. `#run` and a `destroyForCopy` that
   * bypasses the queue share it.
   */
  async #afterOperation(
    ctx: InternalContext,
    before: OperationSnapshot,
    usage: number,
    alarm = false
  ): Promise<void> {
    const { requestId } = ctx;
    // A control call or a send event can cancel jobs between alarm slices.
    for (const jobId of this.#sendMime.keys()) {
      if (
        this.#db.exec("SELECT 1 FROM jobs WHERE id = ?", jobId).length === 0
      ) {
        this.#sendMime.delete(jobId);
      }
    }
    const { changed, mark } = statesMovedSince(this.#store, before.mark);
    const accountId = this.#accountId();
    const own = this.#ownStates(ctx, before, mark);
    const change = this.#changeOf(accountId, changed, before.stamps);
    if (Object.keys(changed).length > 0 || own.size > 0) {
      // Hub posts stay ordered per Account; a slow hub delays only the post chain, never a request.
      this.#notifications = this.#notifications.then(() =>
        this.#postChanges(requestId, change, own)
      );
      this.#background(this.#notifications, "pushPostFailed", requestId);
      this.#notifications = this.#notifications.catch(() => {
        // Logged above; the chain must keep running.
      });
    }
    if (before.usage !== usage) {
      this.#usageAt = Math.max(Date.now(), this.#usageAt + 1);
      this.#posted(
        this.#directory().updateUsage(
          this.#system(requestId),
          accountId,
          usage,
          this.#usageAt
        ),
        "usagePostFailed",
        requestId,
        USAGE_REPORT_JOB
      );
    }
    if (changed.Share && before.shares) {
      this.#postShareChanges(requestId, accountId, before.shares, alarm);
    } else if (changed.Share) {
      // A Share changed in an operation that took no Share snapshot: its token is not posted.
      console.error(
        JSON.stringify({
          accountId,
          outcome: "shareChangeUnposted",
          requestId,
        })
      );
    }
    await this.#armAlarm(alarm);
  }

  #run<T>(
    ctx: InternalContext,
    action: OperationAction<T>,
    options: RunOptions = {}
  ): Promise<T> {
    // Check the boundary before scheduling anything, including when a prior operation is still running.
    this.#guard(ctx, options.control, options.read);
    return this.#enqueue(ctx, action, options);
  }

  /** `#run` for a caller that has just checked the boundary itself, with nothing awaited since. */
  #enqueue<T>(
    ctx: InternalContext,
    action: OperationAction<T>,
    {
      control = false,
      alarm = false,
      shares = false,
      read = false,
      erase = false,
      owed = false,
    }: RunOptions
  ): Promise<T> {
    const pending = this.#operations.then(async () => {
      await this.#settle(ctx);
      // Again in the queue: an operation before this one may have changed the settings or moves.
      const settings = this.#guard(ctx, control, read);
      // A write on recovered storage whose recovery the Directory has not finished takes the
      // facts first (`Pitr.recoveryBeforeWrite`); the job run checks for itself.
      const recovery =
        read || alarm || erase ? null : await this.#pitr.recoveryBeforeWrite();
      const before = this.#snapshot(shares || recovery !== null);
      const after = async (): Promise<void> => {
        if (erase) {
          this.#owed = null;
          await this.#armAlarm();
          return;
        }
        const from = await this.#postsFrom(ctx, before, alarm || owed, read);
        if (from === null && read) {
          return;
        }
        // Read once: nothing between here and the usage post writes.
        const usage = this.#usage();
        // From this operation's own snapshot: an owed one spans operations that counted theirs.
        this.#countQuotaCrossings(settings, before.usage, usage);
        if (from === null) {
          return;
        }
        try {
          await this.#afterOperation(ctx, from, usage, alarm);
        } catch (error) {
          // Counted, but not refused as over quota: the operation itself may have committed.
          this.#countStorageFull(error);
          throw error;
        }
      };
      try {
        if (recovery !== null) {
          await this.#pitr.pitrSettleBeforeWrite(recovery);
        }
        // The Epoch the action starts in: the snapshot's, unless settling the recovery moved it.
        const { epoch } =
          recovery === null ? before.mark : this.#store.changeMark();
        return await action(settings, epoch);
      } catch (error) {
        throw this.#storageFullRefusal(error);
      } finally {
        await after();
      }
    });
    this.#operations = pending.catch(() => {
      // The caller receives the rejection; later operations must still run.
    });
    return pending;
  }

  /**
   * A Directory loop's call (`InternalContext.deferPosts`) posts nothing: the snapshot before the
   * first such call is kept and the alarm set due now, and the alarm posts every change since. Only
   * the alarm's chain and a move's hold take it (`RunOptions.owed`): any other operation may itself
   * be awaited by another object's loop. Kept in memory, as the posts themselves are best effort.
   */
  async #owePosts(before: OperationSnapshot): Promise<void> {
    this.#owed ??= before;
    await this.ctx.storage.setAlarm(Date.now());
  }

  /**
   * What an operation's posts compare against, or null when it posts nothing. An operation that
   * takes the owed snapshot (`RunOptions.owed`) compares against it; otherwise a Directory loop's
   * call leaves its changes to the alarm, and a read of one has none.
   */
  async #postsFrom(
    ctx: InternalContext,
    before: OperationSnapshot,
    owed: boolean,
    read: boolean
  ): Promise<OperationSnapshot | null> {
    if (owed) {
      return this.#takeOwed(before);
    }
    if (ctx.deferPosts) {
      if (!read) {
        await this.#owePosts(before);
      }
      return null;
    }
    return before;
  }

  /**
   * Posts the owed changes where the alarm runs no job: under a move's hold or a recovery's pause,
   * and during a pull-import slice. A former object or a move's target refuses the operation and
   * posts nothing, so the snapshot goes; the posts are best effort.
   */
  async #postOwed(ctx: InternalContext): Promise<void> {
    if (this.#owed === null) {
      return;
    }
    await this.#run(ctx, () => null, {
      control: true,
      owed: true,
      read: true,
    }).catch(() => {
      this.#owed = null;
    });
  }

  /** The owed snapshot if any, with `before`'s Shares if it took none. */
  #takeOwed(before: OperationSnapshot): OperationSnapshot {
    const owed = this.#owed;
    this.#owed = null;
    return owed === null
      ? before
      : { ...owed, shares: owed.shares ?? before.shares };
  }

  /**
   * The first use of an Account that has never had its settings (ADR 0013,
   * docs/adr/0013-durable-object-placement.md): one call to the Directory records where the use
   * came from and returns the settings to start with. Only a call whose caller marked it as a first
   * use (`ctx.via`) does this; concurrent first calls share it. An Account the Directory does not
   * know answers 410.
   */
  async #settle(ctx: InternalContext): Promise<void> {
    if (this.#hasSettings || ctx.via === undefined) {
      return;
    }
    const { via } = ctx;
    this.#settling ??= (async () => {
      const placement = {
        colo: ctx.entry?.colo ?? null,
        continent: ctx.entry?.continent ?? null,
        via,
      };
      const start = await this.#directory().accountPlaced(
        this.#system(ctx.requestId),
        this.#accountId(),
        { ...placement, generation: this.#generation() }
      );
      if (!start) {
        throw new StatusError(410, "Account not found");
      }
      // A settings push that arrived meanwhile is newer than this snapshot.
      const pushed = this.#hasSettings;
      const { identity, settings } = start;
      this.#db.transaction(() => {
        if (!pushed) {
          this.#applySettingsNow(this.#store.settings(), settings);
        }
        // An Account starts with an Identity, so a mail client can send at once (ADRs 0059, 0067).
        // The placement below commits with it, so a retried first use cannot add a second; a Shared
        // Account's `startIdentity` that ran before this first use already made it.
        if (identity && this.#store.listIdentities().length === 0) {
          this.#store.createIdentity(identity).unwrap();
        }
        putMeta(
          this.#db,
          MOVE_META.placement,
          JSON.stringify({ ...placement, at: Date.now() })
        );
      });
      this.#hasSettings = true;
    })().finally(() => {
      this.#settling = null;
    });
    await this.#settling;
  }

  /** Counts a usage rise through the soft or hard quota limit. */
  #countQuotaCrossings(
    settings: AccountSettings,
    before: number,
    after: number
  ): void {
    for (const outcome of quotaCrossings(settings, before, after)) {
      metricsOf(this.env).count({
        accountId: this.#accountId(),
        metric: "quotaCrossings",
        outcome,
      });
    }
  }

  /** Counts a transaction that failed because the object's storage is full, an Operator alert. */
  #countStorageFull(error: unknown): boolean {
    if (!storageFull(error)) {
      return false;
    }
    metricsOf(this.env).count({
      accountId: this.#accountId(),
      metric: "sqliteFull",
      outcome: "full",
    });
    return true;
  }

  /**
   * An operation's error as the caller should see it. `SQLITE_FULL` is counted and answered as a
   * 507 `overQuota` refusal; the email handler rejects the message as mailbox full on it. Any other
   * error is passed on as it is.
   */
  #storageFullRefusal(error: unknown): unknown {
    return this.#countStorageFull(error)
      ? new StatusError(507, "overQuota: the Account's storage is full")
      : error;
  }

  /** Runs a cross-Account call of the current operation, counted in `#remoteWaits`. */
  async #awaitRemote<T>(call: () => Promise<T>): Promise<T> {
    this.#remoteWaits += 1;
    try {
      return await call();
    } finally {
      this.#remoteWaits -= 1;
    }
  }

  /**
   * A source Account for Email/copy and Blob/copy served by another Account DO. The source checks
   * the Role in the context it receives; bytes are read from R2 under its prefix, never written.
   */
  #remoteAccount(
    ctx: InternalContext,
    accountId: string,
    sourceId: string
  ): RemoteAccount | null {
    const role = ctx.roles?.[sourceId];
    if (sourceId === accountId || !role) {
      return null;
    }
    // Sent once, as on a plain stub, to the source's current object. The caller's view of whether
    // the source was ever used may be up to a minute old, so it is called either way; if this is
    // its first use, it is this JMAP request's (`via`), and the source settles. It is made from
    // this object, not from where the request entered, so no entry colo goes with it.
    const stub = account(this.env, sourceId, ctx.objects?.[sourceId]);
    const remote = sourceContext(ctx, sourceId, role);
    const source = blobAccess(this.env.MAIL, sourceId);
    return {
      accountId: sourceId,
      blobs: {
        ...(source.measure ? { measure: source.measure } : {}),
        ...(source.open ? { open: source.open } : {}),
        read: source.read,
        readRange: source.readRange,
        ...(source.size ? { size: source.size } : {}),
        ...(source.sizeBound ? { sizeBound: source.sizeBound } : {}),
        storeMessage: refuseWrite,
      },
      destroyCards: (ids, ifInState) =>
        this.#awaitRemote(() =>
          stub.destroyCardsForCopy(remote, {
            cardIds: [...ids],
            ifInState: ifInState ?? null,
          })
        ),
      destroyEmails: (ids, ifInState) =>
        this.#awaitRemote(() =>
          stub.destroyForCopy(remote, {
            emailIds: [...ids],
            ifInState: ifInState ?? null,
          })
        ),
      destroyEvents: (ids, ifInState) =>
        this.#awaitRemote(() =>
          stub.destroyEventsForCopy(remote, {
            eventIds: [...ids],
            ifInState: ifInState ?? null,
          })
        ),
      readCards: async (ids) => {
        const read = await this.#awaitRemote(() =>
          stub.readCardsForCopy(remote, { cardIds: [...ids] })
        );
        if (!read.ok) {
          return null;
        }
        return "tooLarge" in read
          ? "tooLarge"
          : { cards: read.cards, state: read.state };
      },
      readEmails: async (ids) => {
        const read = await this.#awaitRemote(() =>
          stub.readForCopy(remote, { emailIds: [...ids] })
        );
        return read.ok ? { emails: read.emails, state: read.state } : null;
      },
      readEvents: async (ids) => {
        const read = await this.#awaitRemote(() =>
          stub.readEventsForCopy(remote, { eventIds: [...ids] })
        );
        if (!read.ok) {
          return null;
        }
        return "tooLarge" in read
          ? "tooLarge"
          : { events: read.events, state: read.state };
      },
      role,
    };
  }

  /**
   * Destroys the originals of a cross-Account Email/copy (RFC 8621 §4.7) or ContactCard/copy
   * (RFC 9610 §3.6), after `refusedDestroy`'s checks, as one transaction. It runs through the
   * operation queue, so it never lands inside another operation of this Account, between its
   * `ifInState` check and its writes. The one exception is an operation that is itself awaiting a
   * cross-Account call (`#remoteWaits`): queueing behind it could deadlock two Accounts moving mail
   * to each other, so the destroy runs at once, as one synchronous transaction that re-checks each
   * id, and its post-operation effects follow.
   */
  async #destroyForCopy(
    ctx: InternalContext,
    ids: readonly string[],
    current: () => [name: string, state: string],
    destroy: (accountId: string) => CopyDestroyResult
  ): Promise<CopyDestroyResult> {
    this.#guard(ctx);
    const body = () => {
      const accountId = this.#accountId();
      return (
        refusedDestroy(ctx, accountId, ids, current) ??
        this.#db.transaction(() => destroy(accountId))
      );
    };
    if (this.#remoteWaits === 0) {
      return this.#run(ctx, body);
    }
    const before = this.#snapshot();
    const result = body();
    await this.#afterOperation(ctx, before, this.#usage());
    return result;
  }

  destroyForCopy(
    ctx: InternalContext,
    request: { emailIds: string[]; ifInState?: string | null }
  ): Promise<CopyDestroyResult> {
    return this.#destroyForCopy(
      ctx,
      request.emailIds,
      () => ["Email/set", stateOf(this.#store, "Email", subscriberOf(ctx))],
      (accountId) =>
        destroyOriginals(
          { accountId, store: this.#store, subscriber: subscriberOf(ctx) },
          request.emailIds,
          request.ifInState
        )
    );
  }

  /** This Account as a ContactCard/copy source: its store, in the caller's view of its states. */
  #cardSource(ctx: InternalContext) {
    const shares = this.#shareAccess(ctx);
    return {
      store: this.#store,
      subscriber: subscriberOf(ctx),
      ...(shares === undefined ? {} : { shares }),
    };
  }

  destroyCardsForCopy(
    ctx: InternalContext,
    request: { cardIds: string[]; ifInState?: string | null }
  ): Promise<CopyDestroyResult> {
    return this.#destroyForCopy(
      ctx,
      request.cardIds,
      () => [
        "ContactCard/set",
        stateOf(
          this.#store,
          "ContactCard",
          this.#shareAccess(ctx) === undefined ? undefined : subscriberOf(ctx)
        ),
      ],
      (accountId) =>
        destroyCardOriginals(
          { accountId, ...this.#cardSource(ctx) },
          request.cardIds,
          request.ifInState
        )
    );
  }

  destroyEventsForCopy(
    ctx: InternalContext,
    request: { eventIds: string[]; ifInState?: string | null }
  ): Promise<CopyDestroyResult> {
    return this.#destroyForCopy(
      ctx,
      request.eventIds,
      () => [
        "CalendarEvent/set",
        stateOf(this.#store, "CalendarEvent", subscriberOf(ctx)),
      ],
      (accountId) =>
        destroyEventOriginals(
          { accountId, store: this.#store, subscriber: subscriberOf(ctx) },
          request.eventIds,
          request.ifInState
        )
    );
  }

  /**
   * Whether the caller may read this Account as another Account's copy source (or the download
   * route's): read-only and outside the operation queue, so two Accounts copying from each other
   * cannot deadlock. A source never used before settles first, as a queued call would: the call
   * that created its object is its first use (ADR 0013).
   */
  async #readable(ctx: InternalContext): Promise<boolean> {
    this.#guard(ctx, false, true);
    if (!this.#hasSettings && ctx.via !== undefined) {
      await this.#settle(ctx);
      this.#guard(ctx, false, true);
    }
    return ctx.role !== null;
  }

  async readForCopy(
    ctx: InternalContext,
    request: { emailIds: string[] }
  ): Promise<CopySourceRead> {
    if (!(await this.#readable(ctx))) {
      return { ok: false };
    }
    const emails: Extract<CopySourceRead, { ok: true }>["emails"] = {};
    const ids = request.emailIds.slice(0, DEFAULT_LIMITS.maxObjectsInSet);
    // The caller's own `$seen` goes with the copy (ADR 0024).
    const found = ids.map((id) => this.#store.getEmail(id, subscriberOf(ctx)));
    // What each message's parse opens, for the target's parse allowance (ADR 0047).
    const stored = this.#store.storedParts(
      found.flatMap((email) => (email ? [email.blobHash] : []))
    );
    for (const [i, id] of ids.entries()) {
      const email = found[i];
      const known = email && stored.get(email.blobHash);
      emails[id] = email
        ? {
            blobHash: email.blobHash,
            keywords: [...email.keywords],
            receivedAt: email.receivedAt,
            ...(known ? { parts: knownParts(known) } : {}),
          }
        : null;
    }
    return {
      emails,
      ok: true,
      state: stateOf(this.#store, "Email", subscriberOf(ctx)),
    };
  }

  /** Read-only and outside the operation queue, as `readForCopy`; never the Account's first use. */
  availability(
    ctx: InternalContext,
    request: {
      utcStart: number;
      utcEnd: number;
      implicit: boolean;
      maskUid?: string | null;
    }
  ): Promise<BusyPeriod[] | AvailabilityRefusal | "rateLimit"> {
    this.#guard(ctx, false, true);
    // Global by construction: every caller of this Account's free/busy reaches this one object.
    const now = Date.now();
    if (now - this.#availabilityCalls.start >= MINUTE_MS) {
      this.#availabilityCalls = { calls: 0, start: now };
    }
    this.#availabilityCalls.calls += 1;
    if (this.#availabilityCalls.calls > AVAILABILITY_CALLS_PER_MINUTE) {
      return Promise.resolve("rateLimit");
    }
    return Promise.resolve(
      busyPeriods(this.#db, {
        held: union(
          roleLetters(ctx.role),
          request.implicit ? calendarLetters({ mayReadFreeBusy: true }) : ""
        ),
        maskUid: request.maskUid ?? null,
        principalId: ctx.principalId ?? null,
        window: { after: request.utcStart, before: request.utcEnd },
      })
    );
  }

  /**
   * The delivered Emails each EmailPush query matches, as Email/get returns them with its
   * properties, for the context's User (draft-ietf-jmap-emailpush-03 §3, §4). The filters are
   * decided over the delivered ids alone; one request then reads every query's Emails, one call
   * each. A hub asks at most one query per subscription, 16 (ADR 0008), which is also
   * `maxCallsInRequest`; a query past that reads nothing. A request that answers no call is
   * `ok: false`, which the hub counts.
   */
  async emailPush(
    ctx: InternalContext,
    request: { emailIds: string[]; queries: EmailPushQuery[] }
  ): Promise<EmailPushRead> {
    if (!(await this.#readable(ctx))) {
      return { ok: false };
    }
    const accountId = this.#accountId();
    const subscriber = subscriberOf(ctx);
    const queries = request.queries.slice(0, DEFAULT_LIMITS.maxCallsInRequest);
    // The filters of one request split one budget (ADR 0043, ADR 0048) in equal shares, so one
    // filter's dear headers cannot leave another's nothing, whatever their order.
    const share = searchBudget().pages / Math.max(1, queries.length);
    const matches = (query: EmailPushQuery, index: number): string[] => {
      const ids = emailPushMatches(
        this.#db,
        subscriber,
        request.emailIds,
        query.filter,
        { pages: share }
      );
      if (ids === null) {
        // A stored filter this server no longer decides matches none, once per delivery.
        console.warn(
          JSON.stringify({
            accountId,
            outcome: "emailPushFilterRefused",
            query: index,
            requestId: ctx.requestId,
          })
        );
      }
      return ids ?? [];
    };
    const response = (await this.jmap(ctx, {
      methodCalls: queries.map((query, index) => [
        "Email/get",
        { accountId, ids: matches(query, index), properties: query.properties },
        String(index),
      ]),
      using: [CORE, MAIL],
    })) as { methodResponses?: [string, Record<string, unknown>, string][] };
    if (!response.methodResponses) {
      return { ok: false };
    }
    const gets = response.methodResponses.filter(
      ([name]) => name === "Email/get"
    );
    const emails = request.queries.map((_, index) => {
      const get = gets.find((call) => call[2] === String(index));
      return (get?.[1].list ?? []) as Record<string, unknown>[];
    });
    const state = gets[0]?.[1].state;
    return {
      emails,
      ok: true,
      state:
        typeof state === "string"
          ? state
          : stateOf(this.#store, "Email", subscriber),
    };
  }

  /** `readForCopy` for ContactCard/copy (`readSourceCards`). */
  async readCardsForCopy(
    ctx: InternalContext,
    request: { cardIds: string[] }
  ): Promise<CardCopyRead> {
    if (!(await this.#readable(ctx))) {
      return { ok: false };
    }
    const read = readSourceCards(
      this.#cardSource(ctx),
      request.cardIds.slice(0, DEFAULT_LIMITS.maxObjectsInSet)
    );
    return read === "tooLarge"
      ? { ok: true, tooLarge: true }
      : { ok: true, ...read, cards: { ...read.cards } };
  }

  /** `readForCopy` for CalendarEvent/copy (`readSourceEvents`). */
  async readEventsForCopy(
    ctx: InternalContext,
    request: { eventIds: string[] }
  ): Promise<EventCopyRead> {
    if (!(await this.#readable(ctx))) {
      return { ok: false };
    }
    const read = readSourceEvents(
      { store: this.#store, subscriber: subscriberOf(ctx) },
      request.eventIds.slice(0, DEFAULT_LIMITS.maxObjectsInSet)
    );
    return read === "tooLarge"
      ? { ok: true, tooLarge: true }
      : { ok: true, ...read, events: { ...read.events } };
  }

  /**
   * A JMAP request. The boundary is checked synchronously. A request whose Email/import calls name
   * Uploads to prepare goes through `#prepared`; any other joins the queue at once, keeping arrival
   * order.
   */
  jmap(
    ctx: InternalContext,
    body: unknown,
    options: { responseBudget?: number; edgeCall?: boolean } = {}
  ): Promise<unknown> {
    const read = readOnlyRequest(body);
    const guarded = this.#guard(ctx, false, read);
    const budget = responseBudget(options.responseBudget);
    const run = { read, shares: mayChangeShares(body) };
    // One request's parses share one allowance: the Email/import preparation's and the methods'.
    const parses = parseAllowance();
    const limits: JmapRun = [budget, parses, options.edgeCall === true];
    const action =
      (prepared?: PreparedImports): OperationAction<unknown> =>
      (settings, epoch) =>
        this.#jmap(ctx, body, settings, epoch, limits, prepared);
    const plan = this.#planImports(ctx, body, guarded, parses);
    if (plan === null || plan.tasks.length === 0) {
      // The boundary was checked above, with nothing awaited since.
      return this.#enqueue(
        ctx,
        action(plan === null ? undefined : nothingPrepared(plan)),
        run
      );
    }
    return this.#prepared(ctx, body, limits, (prepared) =>
      this.#run(ctx, action(prepared), run)
    );
  }

  /**
   * What the request's Email/import calls would prepare, from the store alone (`planImports`):
   * nothing for a restricted app password that may not import, which the run refuses.
   */
  #planImports(
    ctx: InternalContext,
    body: unknown,
    settings: AccountSettings,
    parses: ParseAllowance
  ): ImportPlan | null {
    return ctx.role === null ||
      lacking(ctx.allow, METHODS.get("Email/import")?.needs.all) !== null
      ? null
      : planImports(
          body,
          {
            accountId: this.#accountId(),
            blobs: blobAccess(this.env.MAIL, this.#accountId()),
            db: this.#db,
            role: ctx.role,
            store: this.#store,
          },
          { limits: accountLimits(settings), now: Date.now, parses }
        );
  }

  /**
   * A request with Uploads to prepare. It waits for the Account's import lease (`ImportAdmission`),
   * then reads, writes and parses them before it joins the queue, so the Account answers other
   * requests meanwhile; the store commits still run in the queue, in creation order. The lease is
   * held until the commits and `#retainPrepared` are done, on every path, so one preparation's
   * reads and records are all an Account holds outside the queue. A request that waits `LEASE_WAIT`
   * for the lease runs unprepared in the queue, one message at a time. A preparation ends at
   * `PREPARE_DEADLINE` with what it has, so an R2 operation that never settles does not keep the lease.
   */
  async #prepared(
    ctx: InternalContext,
    body: unknown,
    limits: JmapRun,
    unprepared: (prepared?: PreparedImports) => Promise<unknown>
  ): Promise<unknown> {
    const release = await this.#imports.acquire();
    if (!release) {
      // Its creations over the buffered limit are refused retryably (`LEASE_WAITED_OUT`).
      return unprepared(LEASE_WAITED_OUT);
    }
    try {
      // Checked and planned again under the lease: the Account may have changed while it waited.
      const plan = this.#planImports(ctx, body, this.#guard(ctx), limits[1]);
      if (plan === null || plan.tasks.length === 0) {
        // Nothing to prepare any more: hand the lease on before queueing. The release in `finally`
        // then does nothing, as a second call of it always does.
        release();
        return await unprepared(
          plan === null ? undefined : nothingPrepared(plan)
        );
      }
      const prepared = await prepareImports(plan);
      let retained = false;
      try {
        return await this.#run(
          ctx,
          async (settings, epoch) => {
            try {
              return await this.#jmap(
                ctx,
                body,
                settings,
                epoch,
                limits,
                prepared
              );
            } finally {
              retained = true;
              this.#retainPrepared(ctx, prepared.written);
            }
          },
          { shares: mayChangeShares(body) }
        );
      } finally {
        if (!retained && prepared.written.length > 0) {
          await this.#retainRefused(ctx, prepared.written);
        }
      }
    } finally {
      // Every path, including the one above that released already.
      release();
    }
  }

  /**
   * `#retainPrepared` for a request the queue refused before it ran, as when the Account was
   * disabled during its preparation: a control operation, so the writes still get their rows. When
   * even that cannot run (the store is unavailable), the objects are left for the reconciliation.
   */
  async #retainRefused(
    ctx: InternalContext,
    written: PreparedImports["written"]
  ): Promise<void> {
    try {
      await this.#run(ctx, () => this.#retainPrepared(ctx, written), {
        control: true,
      });
    } catch {
      console.error(
        JSON.stringify({
          objects: written.length,
          outcome: "importRetainRefused",
          requestId: ctx.requestId,
        })
      );
    }
  }

  /**
   * Gives each object an import's preparation wrote that no Email kept a refcount-0 row
   * (`retainUnheld`). On a full store the rows cannot be written: that is counted as `SQLITE_FULL`
   * and the request's answer stands, since its commits have run; the objects are left for the blob
   * reconcile to report, as after a crash between the writes and the commits.
   */
  #retainPrepared(
    ctx: InternalContext,
    written: PreparedImports["written"]
  ): void {
    try {
      retainUnheld(this.#db, this.#store, written, Date.now());
    } catch (error) {
      if (!this.#countStorageFull(error)) {
        throw error;
      }
      console.error(
        JSON.stringify({
          accountId: this.#accountId(),
          objects: written.length,
          outcome: "importRetainFull",
          requestId: ctx.requestId,
        })
      );
    }
  }

  /**
   * The caller's Object shares here, when they reach the Account by them (`AccountBinding.shares`);
   * a read-only app password's only read (ADR 0056), a restricted one's within its Permissions
   * (`restrictedLetters`).
   */
  #shareAccess(ctx: InternalContext): ShareAccess | undefined {
    const { principalId, userId } = ctx;
    if (
      principalId === undefined ||
      userId === null ||
      (ctx.access !== "shares" && ctx.shareEdge !== true)
    ) {
      return undefined;
    }
    const access = this.#store.shareAccess(principalId, userId);
    const { allow } = ctx;
    if (ctx.readOnly !== true && allow === undefined) {
      return access;
    }
    return {
      ...access,
      shares: new Map(
        [...access.shares].map(([key, letters]) => [
          key,
          allow === undefined
            ? intersect(letters, READ_ONLY_LETTERS)
            : restrictedLetters(key, letters, allow),
        ])
      ),
    };
  }

  /**
   * A JMAP run. An edge call's answer also carries where the Changes stood as it started and ended,
   * so the edge can tell a write between two calls of its Request (ADR 0049), and in `createdIds`
   * only the ids it added.
   */
  async #jmap(
    ctx: InternalContext,
    body: unknown,
    settings: AccountSettings,
    epoch: number,
    limits: JmapRun,
    preparedImports?: PreparedImports
  ): Promise<unknown> {
    if (!limits[2]) {
      return this.#runJmap(ctx, body, settings, epoch, limits, preparedImports);
    }
    const start = this.#store.changeMark();
    const reply = await this.#runJmap(
      ctx,
      body,
      settings,
      epoch,
      limits,
      preparedImports
    );
    return isJmapResponse(reply)
      ? edgeAnswer(body, reply, { end: this.#store.changeMark(), start })
      : reply;
  }

  async #runJmap(
    ctx: InternalContext,
    body: unknown,
    settings: AccountSettings,
    epoch: number,
    [budget, parses]: JmapRun,
    preparedImports?: PreparedImports
  ): Promise<unknown> {
    const accountId = this.#accountId();
    const directory = this.#directory();
    const performance = this.#performance(accountId, entryColo(ctx));
    const role = ctx.role ?? "reader";
    const binding: AccountBinding = {
      accountId,
      addresses: new Set(settings.addresses),
      blobs: blobAccess(this.env.MAIL, accountId),
      ...callerBinding(ctx),
      // Sieve methods on a non-admin's Account are accountNotSupportedByMethod, as the Session says.
      capabilities: capabilitiesForRole(role),
      db: this.#db,
      imports: importHooks(
        { accountId, db: this.#db, env: this.env },
        ctx.userId ?? null
      ),
      mimeBuilder,
      outbound: {
        release: (domain, count, day) =>
          directory.releaseSends(ctx, domain, count, day),
        reserve: async (domain, count) => {
          const result = await directory.reserveSends(ctx, domain, count);
          return result.ok
            ? Result.ok({ day: result.day })
            : Result.err({
                description: `${result.scope} recipient limit; retry in ${result.retryAfter}s`,
                type: "rateLimit",
              });
        },
      },
      // An undo's draft the request may not parse any more (ADR 0047): the job stores it.
      restoreLater: (draft, ids) => {
        enqueue(this.#db, "restore draft", Date.now(), {
          draft,
          ...ids,
        } satisfies RestoreDraftPayload);
      },
      revivedDeleted: (message) =>
        revivedDeleted(this.#db, this.#store, message),
      role,
      ...(ctx.allow ? { allow: ctx.allow } : {}),
      ...(ctx.readOnly === true ? { readOnly: true as const } : {}),
      sharedAccount: ctx.sharedAccount === true,
      store: this.#store,
      subscriber: subscriberOf(ctx),
      // Read once for the call, and only for a caller reaching the Account by shares, so a
      // revocation applies at once and no owner or Grant call pays for it (the review's S4).
      ...sharingBinding(ctx, settings, this.#shareAccess(ctx)),
      ...(preparedImports ? { preparedImports } : {}),
      ...(settings.canonicalHost
        ? { shareBaseUrl: `https://${settings.canonicalHost}` }
        : {}),
    };
    // The rows written when the method under way started (`onFault`).
    let methodWrites = 0;
    const result = await handleRequest(
      JSON.stringify(body),
      {
        account: (id) => (id === accountId && reaches(ctx) ? binding : null),
        remoteAccount: (id) => this.#remoteAccount(ctx, accountId, id),
        sessionState: String(epoch),
      },
      {
        // Every capability the Session advertises, so `using` may name websocket or webpush-vapid.
        capabilities: capabilityNames,
        limits: accountLimits(settings),
        methods: METHODS,
        now: Date.now,
        onFault: (error, method) => {
          const full = this.#countStorageFull(error);
          // A retryable refusal, such as an R2 call past its deadline (`R2_CALL_TIMEOUT_MS`) or a
          // copy source's read past its own (`RpcDeadlineError`), is `serverUnavailable` only when
          // the method wrote nothing: a retry after a creation it committed would make that
          // creation twice, so that is a `serverFail`.
          const unavailable =
            !full &&
            (errorStatus(error) === 503 || error instanceof RpcDeadlineError) &&
            this.#db.work().rowsWritten === methodWrites;
          let outcome = full ? "storageFull" : "serverFail";
          if (unavailable) {
            outcome = "serverUnavailable";
          }
          console.error(
            JSON.stringify({
              accountId,
              ...faultOf(error),
              method,
              outcome,
              requestId: ctx.requestId,
            })
          );
          // A full store is answered as over quota, not as a fault.
          if (full) {
            return {
              description: "the Account's storage is full",
              type: "overQuota",
            };
          }
          return unavailable && error instanceof Error
            ? { description: faultDetail(error), type: "serverUnavailable" }
            : undefined;
        },
        onMethod: (method) => {
          methodWrites = this.#db.work().rowsWritten;
          return performance.measure("method", method);
        },
        parseAllowance: parses,
        responseBudget: budget,
      }
    );
    performance.flush();
    this.#capture(settings, {
      calls: traceCalls(body),
      outcome: result.isOk() ? "response" : "requestError",
      requestId: ctx.requestId,
      result: traceResponse(result.isOk() ? result.value : result.error),
    });
    return result.isOk() ? result.value : result.error;
  }

  deliver(
    ctx: InternalContext,
    record: DeliveryRecord,
    envelope: InboundEnvelope,
    options: DeliverOptions = {}
  ): ReturnType<AccountRpc["deliver"]> {
    if (!this.#hasSettings && ctx.via !== undefined) {
      // A first delivery reads the spam inputs with the settings the first use brings.
      this.#guard(ctx);
      return this.#settle(ctx).then(() =>
        this.deliver(ctx, record, envelope, options)
      );
    }
    // The boundary is checked synchronously, then ZIP listings and DQS answers, and for a Sieve
    // script that tests :mime :anychild its part headers, are read before the delivery
    // transaction opens. The active script is read first, without writing, and runs as read: one
    // activated meanwhile applies from the next delivery. A repeat of a recorded delivery id skips
    // the lookups: `deliverMessage` answers it with the recorded outcome.
    const settings = this.#guard(ctx);
    const started = Date.now();
    const onDiagnostic = (code: string) =>
      console.warn(
        JSON.stringify({
          accountId: this.#accountId(),
          code,
          requestId: ctx.requestId,
        })
      );
    const repeat =
      options.deliveryId !== undefined &&
      recordedDelivery(this.#db, options.deliveryId) !== null;
    const active = repeat ? null : peekActiveSieve(this.#store, onDiagnostic);
    // Built at the first read, once: the Account id may cost a statement.
    let access: ReturnType<typeof blobAccess> | undefined;
    const blobs = () => {
      access ??= blobAccess(this.env.MAIL, this.#accountId());
      return access;
    };
    const inputs: Promise<SpamInputs> = repeat
      ? Promise.resolve({})
      : spamInputs(
          record,
          "inbound",
          (offset, length) =>
            blobs().readRange(record.blobHash, offset, length),
          this.#dqs(settings),
          ctx.requestId
        );
    const partHeaders = active?.partHeaders
      ? sievePartHeaders(
          record,
          (range) =>
            blobs().open?.(`b${record.blobHash}`, range) ??
            Promise.resolve(null),
          ctx.requestId
        )
      : null;
    return Promise.all([inputs, partHeaders]).then(([read, parts]) =>
      this.#run(ctx, (current) => {
        // The time runs from the call's arrival; the work is the delivery's own, in the queue.
        const performance = this.#performance();
        const delivered = performance.measure("delivery", "deliver", started);
        const result = deliverMessage(
          this.#db,
          this.#store,
          record,
          envelope,
          current,
          Date.now(),
          onDiagnostic,
          {
            deliveryId: options.deliveryId,
            inputs: read,
            partHeaders: parts,
            script: active?.script,
          }
        );
        delivered();
        performance.flush();
        if (result.outcome === "stored" && !repeat) {
          this.#delivered.push(result.emailId);
        }
        this.#capture(current, {
          band: result.spamBand ?? null,
          outcome: result.outcome,
          requestId: ctx.requestId,
          retry: envelope.retry,
          sieveAction: result.sieveAction ?? null,
          size: record.size,
          type: "delivery",
        });
        return result;
      })
    );
  }

  recordUpload(
    ctx: InternalContext,
    upload: UploadRecord
  ): ReturnType<AccountRpc["recordUpload"]> {
    // The marker is checked first: a forged one is a deployment fault, not a Role refusal.
    this.#guard(ctx);
    requireWriter(ctx);
    return this.#run(ctx, (settings) => {
      const previous =
        this.#db.exec<{ size: number }>(
          "SELECT size FROM uploads WHERE blobId = ?",
          upload.blobId
        )[0]?.size ?? 0;
      if (this.#usage() + upload.size - previous > settings.quotaSoftBytes) {
        return { error: "overQuota", ok: false };
      }
      try {
        this.#store.recordUpload(upload).unwrap();
      } catch (error) {
        // A full store refuses the Upload as over quota, so the edge deletes its object.
        if (this.#countStorageFull(error)) {
          return { error: "overQuota", ok: false };
        }
        throw error;
      }
      return { ok: true };
    });
  }

  mayUpload(ctx: InternalContext, size: number | null): Promise<boolean> {
    // The marker is checked first: a forged one is a deployment fault, not a Role refusal.
    this.#guard(ctx);
    requireWriter(ctx);
    return this.#run(
      ctx,
      (settings) =>
        (size === null || (Number.isSafeInteger(size) && size >= 0)) &&
        this.#usage() + (size ?? 0) <= settings.quotaSoftBytes
    );
  }

  applySettings(
    ctx: InternalContext,
    settings: AccountSettings
  ): Promise<void> {
    return this.#run(
      ctx,
      (previous) => {
        this.#applySettingsNow(previous, settings);
        this.#hasSettings = true;
      },
      { control: true }
    );
  }

  /** Writes a settings snapshot and what follows from it; `applySettings` and `#settle` share it. */
  #applySettingsNow(
    previous: AccountSettings,
    settings: AccountSettings
  ): void {
    const merged = mergeSuspension(this.#db, settings, Date.now());
    this.#store.writeSettings(merged);
    if (
      previous.hold &&
      !settings.hold &&
      this.#db.exec("SELECT 1 FROM jobs WHERE kind = ? LIMIT 1", PURGE_HELD_JOB)
        .length === 0
    ) {
      // Nothing caps the Emails a hold keeps, so a job releases them a page a run (ADR 0050).
      // A disabled Account runs it once it is enabled again; an erasure deletes the held rows itself.
      enqueue(this.#db, PURGE_HELD_JOB, Date.now());
    }
    if (settings.disabled) {
      this.#db.run("DELETE FROM do_subscribers");
      this.#sendMime.clear();
      // A disabled Account runs no jobs, so its import job could not delete the credential.
      cancelImports(this.#store, Date.now());
    } else {
      // Re-seeds a restored or emptied store; a no-op for kinds already queued.
      seedJobs(this.#db, Date.now());
      // A restored Import has no credential; a quota pause may have room now.
      reconcileImports(this.#db, this.#store, Date.now());
    }
    if (merged.sendingSuspended) {
      cancelPendingSends(this.#db, this.#store, Date.now());
      this.#sendMime.clear();
    }
  }

  registerHub(
    ctx: InternalContext,
    hubId: string
  ): Promise<AccountStateChange> {
    return this.#run(ctx, () => {
      // A sharee's hub hears only the types their shares show (ADR 0031).
      const edge =
        ctx.access === "shares" && ctx.principalId !== undefined
          ? this.#store.shareEdge(ctx.principalId)
          : null;
      const types =
        ctx.access === "shares"
          ? JSON.stringify(typesOfKinds(edge?.kinds ?? []))
          : null;
      this.#db.run(
        "INSERT INTO do_subscribers(hubId, registeredAt, failures, owner, types) VALUES (?, ?, 0, ?, ?) ON CONFLICT(hubId) DO UPDATE SET registeredAt = excluded.registeredAt, failures = 0, owner = excluded.owner, types = excluded.types",
        hubId,
        Date.now(),
        Number(ctx.ownsAccount === true && ctx.userId === hubId),
        types
      );
      // A sharee's hub starts from the states of what it may hear (`changeForHub`).
      return changeForHub(this.#state(subscriberOf(ctx)), types);
    });
  }

  unregisterHub(ctx: InternalContext, hubId: string): Promise<void> {
    return this.#run(
      ctx,
      () => {
        this.#db.run("DELETE FROM do_subscribers WHERE hubId = ?", hubId);
      },
      { control: true }
    );
  }

  forgetUser(
    ctx: InternalContext,
    userId: string,
    before: number
  ): Promise<void> {
    return this.#run(
      ctx,
      () => {
        this.#store.forgetSubscriber(userId, before);
        this.#store.forgetSeen(userId, before);
        this.#store.forgetCalendarState(userId, before);
      },
      { control: true }
    );
  }

  cancelHeldSends(
    ctx: InternalContext,
    userId: string,
    before: number
  ): Promise<void> {
    return this.#run(
      ctx,
      () => {
        cancelHeldSends(this.#db, this.#store, userId, before, Date.now());
      },
      { control: true }
    );
  }

  addShareNotification(
    ctx: InternalContext,
    notice: Parameters<AccountRpc["addShareNotification"]>[1]
  ): Promise<void> {
    return this.#run(ctx, () => {
      this.#store.addShareNotification(notice);
    });
  }

  forgetSharee(ctx: InternalContext, principalId: string): Promise<void> {
    return this.#run(
      ctx,
      () => {
        this.#store.forgetSharee(principalId);
      },
      { control: true }
    );
  }

  floorUser(ctx: InternalContext, userId: string): Promise<void> {
    return this.#run(
      ctx,
      () => {
        this.#store.floorUser(userId);
      },
      { control: true }
    );
  }

  startIdentity(
    ctx: InternalContext,
    identity: Parameters<AccountRpc["startIdentity"]>[1]
  ): Promise<void> {
    return this.#run(
      ctx,
      () => {
        // Checked in the Account, which alone knows its Identities: a retried row or a later
        // Address finds this one, or one an admin made, and adds none (ADR 0067).
        if (this.#store.listIdentities().length === 0) {
          this.#store.createIdentity(identity).unwrap();
        }
      },
      { control: true }
    );
  }

  listObjectShares(
    ctx: InternalContext
  ): ReturnType<AccountRpc["listObjectShares"]> {
    return this.#run(ctx, () => this.#store.listObjectShares(), {
      control: true,
      read: true,
    });
  }

  revokeObjectShare(
    ctx: InternalContext,
    share: Parameters<AccountRpc["revokeObjectShare"]>[1]
  ): Promise<boolean> {
    return this.#run(
      ctx,
      () =>
        this.#store.revokeObjectShare({
          ...share,
          kind: share.kind as ShareKind,
        }),
      { control: true }
    );
  }

  currentState(ctx: InternalContext): Promise<AccountStateChange> {
    return this.#run(ctx, () => this.#state(subscriberOf(ctx)), {
      read: true,
    });
  }

  /**
   * One IMAP op (ADR 0034) in the operation queue. An op of another contract version is answered
   * `stale`, unread, so a session of another deploy ends.
   */
  imap(ctx: InternalContext, op: ImapOp): Promise<ImapResult> {
    if (op.contract !== IMAP_CONTRACT) {
      this.#guard(ctx, false, true);
      return Promise.resolve({ stale: true });
    }
    // A sharee's viewer reads their shares, so it is made in the queue; a restricted app password
    // holds it within its ceiling (`cappedViewer`).
    const viewer = () => imapViewer(ctx, () => this.#shareAccess(ctx));
    if (op.op === "append") {
      return this.#imapAppend(ctx, op, () =>
        liftedRights(ctx, viewer(), { letters: "sw", mailboxId: op.mailboxId })
      );
    }
    if (op.op === "copyIn") {
      return this.#imapCopyIn(ctx, op, () => cappedViewer(ctx, viewer()));
    }
    const answered = this.#run(
      ctx,
      (settings, epoch) =>
        answerImap(
          this.#store,
          ctx,
          op,
          viewer(),
          epoch,
          settings.sharingObjects !== false
        ),
      { read: !imapWrites(op) }
    );
    return op.op === "fetchMeta" && op.forCopy === true
      ? this.#withCapability(ctx, op, answered)
      : answered;
  }

  /**
   * A cross-Account COPY's read in its source (ADR 0040): the page the caller may read, with this
   * Account's signature over its messages for the target to check.
   */
  async #withCapability(
    ctx: InternalContext,
    op: Extract<ImapOp, { op: "fetchMeta" }>,
    answered: Promise<ImapResult>
  ): Promise<ImapResult> {
    const answer = (await answered) as ImapAnswer<"fetchMeta">;
    if ("missing" in answer) {
      return answer;
    }
    // What each message's parse opens, for the target's parse allowance (ADR 0047).
    const stored = this.#store.storedParts(
      answer.page.map((message) => message.blobHash)
    );
    for (const message of answer.page) {
      const known = stored.get(message.blobHash);
      if (known) {
        message.parts = knownParts(known);
      }
    }
    const capability = await issueCapability(
      this.env.INTERNAL_MARKER,
      {
        mailboxId: op.mailboxId,
        sourceAccountId: this.#accountId(),
        userId: ctx.userId,
      },
      answer.page.map((message) => message.blobHash),
      Date.now()
    );
    return { ...answer, capability };
  }

  /**
   * One DAV op (ADR 0061) in the operation queue, one Account request whose work its pages bound:
   * at most `DAV_PAGE` resources a listing, sync page or multiget, and `DAV_MULTIGET_BYTES` of
   * card JSON a multiget. An op of another contract version is answered `stale`, unread.
   */
  dav(ctx: InternalContext, op: DavOp): Promise<DavResult> {
    if (op.contract !== DAV_CONTRACT) {
      this.#guard(ctx, false, true);
      return Promise.resolve({ stale: true });
    }
    return this.#run(ctx, () => answerDav(this.#store, this.#db, ctx, op), {
      read: !davWrites(op),
    });
  }

  /**
   * One SMTP op in the operation queue: a preflight reads, a submit commits a Submission, a discard
   * releases MIME no submit took. An op of another contract version is answered `stale`. Each runs on
   * a disabled Account, so a submit can refuse it as a suspension the session can answer.
   */
  smtp(ctx: InternalContext, op: SmtpOp): Promise<SmtpResult> {
    if (op.contract !== SMTP_CONTRACT) {
      // A session of another deploy: MIME it put for a submit is discarded, the rest unread.
      const { mimeHash, size } = op as { mimeHash?: unknown; size?: unknown };
      if (typeof mimeHash !== "string" || typeof size !== "number") {
        this.#guard(ctx, false, true);
        return Promise.resolve({ stale: true });
      }
      return this.#run(
        ctx,
        () => {
          discardMime(this.#store, mimeHash, size, Date.now());
          return { stale: true } as const;
        },
        { control: true }
      );
    }
    if (op.op === "preflight") {
      return this.#run(
        ctx,
        (settings) =>
          smtpPreflight(this.#store, this.#db, settings, ctx, op, Date.now()),
        { control: true, read: true }
      );
    }
    if (op.op === "discard") {
      return this.#run(
        ctx,
        () => {
          discardMime(this.#store, op.mimeHash, op.size, Date.now());
          return { discarded: true } as const;
        },
        { control: true }
      );
    }
    return this.#smtpSubmit(ctx, op);
  }

  /** An SMTP submit, a Shared Account's Sent copy read and parsed before the queue (ADR 0068). */
  async #smtpSubmit(
    ctx: InternalContext,
    op: Extract<SmtpOp, { op: "submit" }>
  ): Promise<SmtpSubmitResult> {
    const sentCopy = await sentCopyOf(
      blobAccess(this.env.MAIL, this.#accountId()),
      ctx,
      op,
      Date.now()
    );
    return this.#run(
      ctx,
      (settings) =>
        smtpSubmit(
          {
            createdBy: subscriberOf(ctx),
            ctx,
            db: this.#db,
            directory: this.#directory(),
            marker: this.env.INTERNAL_MARKER ?? "",
            now: Date.now(),
            sentCopy,
            settings,
            store: this.#store,
          },
          op
        ),
      { control: true }
    );
  }

  /**
   * IMAP APPEND of the Upload the session streamed its literal into (worker README, "Importing a
   * message from an Upload"): the Upload recorded in the queue, as the upload route records one;
   * then prepared under the import lease outside it, and committed, its writes retained and the
   * Upload ended in it.
   */
  async #imapAppend(
    ctx: InternalContext,
    op: Extract<ImapOp, { op: "append" }>,
    rightsOf: () => { viewer: ImapViewer; held: Letters }
  ): Promise<ImapAnswer<"append">> {
    const { blobId } = op.upload;
    let appender: ImapViewer = { kind: "owner" };
    const recorded = await this.#run(ctx, (_settings, epoch) => {
      // APPEND needs `i` on the Mailbox, from the Role or a Mailbox share (ADR 0057 R11), as the
      // store's `appendIn` holds it again; refused here as it would be, before the literal is
      // prepared. A read-only app password is refused first (ADR 0056), as is a restricted one
      // without mail:compose (ADR 0065), which `i` alone does not show.
      if (ctx.readOnly === true || opLacks(ctx.allow, "append")) {
        return { epoch, refused: "noPerm" as const };
      }
      const { viewer, held } = rightsOf();
      appender = viewer;
      const target = imapAppendTarget(op.mailboxId, viewer, held);
      if (target.isErr()) {
        return { epoch, refused: refusalOf(target.error) };
      }
      return { epoch, refused: this.#recordAppendUpload(op.upload) };
    });
    if (recorded.refused !== null) {
      // No row names the object: delete it, as the upload route does.
      await this.#deleteUpload(blobId);
      return { epoch: recorded.epoch, refused: recorded.refused };
    }
    let ended = false;
    const release = await this.#imports.acquire();
    try {
      if (!release) {
        return { epoch: recorded.epoch, refused: "retry" };
      }
      const prepared = await prepareAppend(
        {
          blobs: blobAccess(this.env.MAIL, this.#accountId()),
          store: this.#store,
        },
        blobId,
        {
          limits: accountLimits(this.#guard(ctx)),
          now: Date.now,
          viewer: appender,
        }
      );
      // The Upload carried the literal only: once prepared, its object goes, and its row and
      // counted bytes with the commit.
      const deleted = await this.#deleteUpload(blobId);
      let retained = false;
      try {
        return await this.#run(ctx, (_settings, epoch) => {
          try {
            const { outcome } = prepared;
            const { viewer, held } = rightsOf();
            const committed = outcome.isOk()
              ? commitAppend(
                  { db: this.#db, store: this.#store },
                  outcome.value,
                  {
                    flags: op.flags,
                    letters: held,
                    mailboxId: op.mailboxId,
                    receivedAt: op.receivedAt,
                    viewer,
                  }
                )
              : outcome;
            return committed.isOk()
              ? committed.value
              : { epoch, refused: refusalOf(committed.error) };
          } finally {
            retained = true;
            this.#retainPrepared(ctx, prepared.written);
            this.#endUpload(blobId, deleted);
            ended = true;
          }
        });
      } finally {
        if (!retained && prepared.written.length > 0) {
          await this.#retainRefused(ctx, prepared.written);
        }
      }
    } finally {
      release?.();
      if (!ended) {
        // A lease waited out, a preparation that threw, a commit the queue refused.
        await this.#endUploadLater(ctx, blobId);
      }
    }
  }

  /**
   * The target side of a cross-Account COPY or MOVE (ADR 0040). The source's capability is checked
   * first, so no byte is read of a message the caller was not shown there; then, in the queue, the
   * Mailbox and `i`, and which messages it holds a live copy of already. The others are streamed
   * from the source's R2 prefix into this Account's and parsed under the import lease outside the
   * queue, as many as the preparation's deadline and budget allow; then all are committed in the
   * queue, its writes retained there. No call reaches the source Account.
   */
  async #imapCopyIn(
    ctx: InternalContext,
    op: Extract<ImapOp, { op: "copyIn" }>,
    viewerOf: () => ImapViewer
  ): Promise<ImapAnswer<"copyIn">> {
    if (!ACCOUNT_ID.test(op.sourceAccountId)) {
      throw new StatusError(400, "invalid source Account");
    }
    const allowed = await capabilityAllows(
      this.env.INTERNAL_MARKER,
      {
        mailboxId: op.sourceMailboxId,
        sourceAccountId: op.sourceAccountId,
        userId: ctx.userId,
      },
      op.capability,
      op.messages.map((m) => m.blobHash),
      Date.now()
    );
    const checked = await this.#run(ctx, (_settings, epoch) => {
      // A read-only app password copies nothing in (ADR 0056), nor a restricted one without
      // mail:compose (ADR 0065).
      if (!allowed || ctx.readOnly === true || opLacks(ctx.allow, "copyIn")) {
        return { epoch, refused: "noPerm" as const };
      }
      const viewer = viewerOf();
      const held = this.#store.copiesHeld(
        op.mailboxId,
        viewer,
        heldLetters(ctx, viewer),
        op.messages
      );
      return held.isOk()
        ? { epoch, held: held.value }
        : { epoch, refused: targetRefusal(held.error) };
    });
    if ("refused" in checked) {
      return { epoch: checked.epoch, refused: checked.refused };
    }
    const { held } = checked;
    if (held.every((uid) => uid > 0)) {
      return this.#commitCopyIn(ctx, op, viewerOf, {
        prepared: held.map(() => null),
        refused: null,
        written: [],
      });
    }
    const release = await this.#imports.acquire();
    if (!release) {
      return { epoch: checked.epoch, refused: "retry" };
    }
    try {
      const prepared = await prepareCopies(
        {
          blobs: blobAccess(this.env.MAIL, this.#accountId()),
          store: this.#store,
        },
        blobAccess(this.env.MAIL, op.sourceAccountId),
        op.messages.map((m, i) => ({
          hash: m.blobHash,
          held: (held[i] ?? 0) > 0,
          parts: m.parts,
          receivedAt: m.receivedAt,
          size: m.size,
        })),
        { limits: accountLimits(this.#guard(ctx)), now: Date.now }
      );
      return await this.#commitCopyIn(ctx, op, viewerOf, prepared);
    } finally {
      release();
    }
  }

  /** `copyIn`'s commit of what `prepareCopies` made, in the queue, its writes retained there. */
  async #commitCopyIn(
    ctx: InternalContext,
    op: Extract<ImapOp, { op: "copyIn" }>,
    viewerOf: () => ImapViewer,
    { prepared, refused, written }: Awaited<ReturnType<typeof prepareCopies>>
  ): Promise<ImapAnswer<"copyIn">> {
    let retained = false;
    try {
      return await this.#run(ctx, (_settings, epoch) => {
        try {
          const viewer = viewerOf();
          const done = commitCopies(
            { db: this.#db, store: this.#store },
            prepared.map((record, i) => {
              const message = op.messages[i] as CopyInMessage;
              return { ...message, record };
            }),
            {
              letters: heldLetters(ctx, viewer),
              mailboxId: op.mailboxId,
              viewer,
            }
          );
          if (done.committed.isErr()) {
            return { epoch, refused: targetRefusal(done.committed.error) };
          }
          const stop = done.refused ?? refused;
          return stop === null
            ? done.committed.value
            : { ...done.committed.value, refused: refusalOf(stop) };
        } finally {
          retained = true;
          this.#retainPrepared(ctx, written);
        }
      });
    } finally {
      if (!retained && written.length > 0) {
        await this.#retainRefused(ctx, written);
      }
    }
  }

  /** The Upload of an APPEND recorded under the soft limit; a full store is over quota, as for the upload route. */
  #recordAppendUpload(upload: {
    blobId: string;
    sha256: string;
    size: number;
  }): Refusal | null {
    try {
      const recorded = this.#store.recordUpload(upload);
      return recorded.isOk() ? null : refusalOf(recorded.error);
    } catch (error) {
      if (this.#countStorageFull(error)) {
        return "overQuota";
      }
      throw error;
    }
  }

  #uploadKey(blobId: string): string {
    return `acct/${this.#accountId()}/up/${blobId.slice(1)}`;
  }

  /**
   * Deletes an Upload's object; false when R2 failed or did not answer within `R2_CALL_TIMEOUT_MS`,
   * and the expiry job is left to. A delete that lands late deletes what was meant to go.
   */
  async #deleteUpload(blobId: string): Promise<boolean> {
    try {
      await boundedBucket(this.env.MAIL).delete(this.#uploadKey(blobId));
      return true;
    } catch {
      return false;
    }
  }

  /**
   * Ends an Upload whose object is gone: its row and counted bytes now (`expireUploads`). With the
   * object still there, the expiry job deletes both within the hour.
   */
  #endUpload(blobId: string, deleted: boolean): void {
    this.#store.expireUpload(blobId);
    if (deleted) {
      this.#store.expireUploads([blobId]);
    }
  }

  /** `#endUpload` outside an operation, as a control one; a store that cannot run it leaves it to the job. */
  async #endUploadLater(ctx: InternalContext, blobId: string): Promise<void> {
    const deleted = await this.#deleteUpload(blobId);
    try {
      await this.#run(ctx, () => this.#endUpload(blobId, deleted), {
        control: true,
      });
    } catch {
      // The row's expiry ends it within a day.
    }
  }

  sendEvent(
    ctx: InternalContext,
    event: SendEvent,
    submissionId: string
  ): Promise<void> {
    return this.#run(ctx, () =>
      updateSendEvent(this.#db, this.#store, event, submissionId)
    );
  }

  /** Read-only and outside the operation queue, as `readForCopy`. */
  async readCardMedia(
    ctx: InternalContext,
    blobId: string
  ): Promise<Uint8Array | null> {
    if (await this.#readable(ctx)) {
      return this.#store.cardMedia(blobId);
    }
    // A sharee reads a photo only of a card in a book shared with them (ADR 0031).
    const shares = ctx.access === "shares" ? this.#shareAccess(ctx) : undefined;
    const card = parseCardBlobId(blobId);
    return shares !== undefined &&
      card !== null &&
      this.#store.shareeCardIds(shares, [String(card.cardId)]).length > 0
      ? this.#store.cardMedia(blobId)
      : null;
  }

  async shareeMayRead(ctx: InternalContext, hash: string): Promise<boolean> {
    // Settles a first use as `#readable` does; a caller with a Role reads every blob already.
    if (await this.#readable(ctx)) {
      return false;
    }
    const shares = ctx.access === "shares" ? this.#shareAccess(ctx) : undefined;
    return shares !== undefined && this.#store.shareeBlobVisible(shares, hash);
  }

  claimShareDownload(
    ctx: InternalContext,
    shareId: string
  ): Promise<ShareDownloadClaim> {
    return this.#run(ctx, (): ShareDownloadClaim => {
      const share = this.#store.getShare(shareId);
      if (!share) {
        return { ok: false, reason: "notFound" };
      }
      if (this.#store.recordShareDownload(shareId).isErr()) {
        return {
          ok: false,
          reason: share.expiresAt <= Date.now() ? "expired" : "exhausted",
        };
      }
      return {
        downloadCount: share.downloadCount + 1,
        expiresAt: share.expiresAt,
        maxDownloads: share.maxDownloads,
        name: share.name,
        ok: true,
        shareId,
        size: share.size,
        token: share.token,
        type: share.type,
      };
    });
  }

  deleteAll(ctx: InternalContext): Promise<void> {
    return this.#run(
      ctx,
      async () => {
        // Erasure is decided by the Directory, which refuses it under hold, so a stale cached hold
        // must not block it.
        const id = this.#accountId();
        const epoch = Number(meta(this.#db, "epoch"));
        this.#sendMime.clear();
        await this.ctx.storage.deleteAll();
        migrate(this.#db);
        migrateAccount(this.#db);
        putMeta(this.#db, "epoch", epoch + 1);
        this.#store.initialize(id);
        // An erased Account keeps no Addresses or other personal settings.
        this.#store.writeSettings({
          ...this.#store.settings(),
          disabled: true,
        });
        // No jobs are seeded and the alarm is removed (#armAlarm finds no jobs): an erased Account
        // stays quiet.
      },
      { control: true, erase: true }
    );
  }

  /** The backup job runs now, and writes a dump even when nothing changed since the last one. */
  runBackup(ctx: InternalContext): Promise<{ dueAt: number }> {
    return this.#run(
      ctx,
      () => {
        const dueAt = Date.now();
        this.#db.run("DELETE FROM meta WHERE key = 'do_backup_counter'");
        if (
          this.#db.run("UPDATE jobs SET dueAt = ? WHERE kind = 'backup'", dueAt)
            .changes === 0
        ) {
          enqueue(this.#db, "backup", dueAt);
        }
        return { dueAt };
      },
      { control: true }
    );
  }

  /** A control call, so the post-deploy sweep can wake a disabled Account without a 410. */
  ping(ctx: InternalContext): Promise<{ schemaVersion: number }> {
    return this.#run(
      ctx,
      () => ({
        schemaVersion:
          schemaVersion(this.#db) +
          Number(meta(this.#db, "do_schema_version") ?? 0),
      }),
      { control: true, read: true }
    );
  }

  /**
   * A meter for this invocation's performance points. The Account id is passed where the caller has
   * read it already: reading it here would add a statement.
   */
  #performance(accountId?: string, colo?: string | null): PerformanceMeter {
    return performanceMeter({
      ...(accountId === undefined ? {} : { accountId }),
      ...(colo ? { colo } : {}),
      metrics: metricsOf(this.env),
      now: Date.now,
      version: this.env.CF_VERSION_METADATA?.id ?? "",
      work: () => this.#db.work(),
    });
  }

  #capture(settings: AccountSettings, line: unknown): void {
    const now = Date.now();
    if (settings.traceUntil === null || settings.traceUntil <= now) {
      return;
    }
    const id = this.#accountId();
    this.#captures = this.#captures
      .then(() => appendTrace(boundedBucket(this.env.MAIL), id, line, now))
      .catch(() => {
        console.error(
          JSON.stringify({ accountId: id, outcome: "traceFailed" })
        );
      });
    this.ctx.waitUntil(this.#captures);
  }

  /**
   * The alarm while a move is under way, true when it took the alarm: a move's target copies, a
   * former object has nothing to run, and a held source runs no job until the move commits or is
   * given up.
   */
  async #moveAlarm(): Promise<boolean> {
    const taken = await this.#moves.alarm();
    if (taken !== null) {
      return taken;
    }
    // A recovery's mark: no job runs on storage the recovery is about to replace.
    if (this.#pitr.pausedUntil > Date.now()) {
      await this.ctx.storage.setAlarm(this.#pitr.pausedUntil);
      return true;
    }
    return false;
  }

  override async alarm(): Promise<void> {
    const ctx = internalContext(this.env.INTERNAL_MARKER, crypto.randomUUID());
    await this.#postOwed(ctx);
    if (await this.#moveAlarm()) {
      return;
    }
    await this.#runJobs(ctx);
    if (this.#jobsHeldUntil > Date.now()) {
      // The recovery check failed: the next run is later, not at once with the due jobs.
      await this.ctx.storage.setAlarm(this.#jobsHeldUntil);
    }
  }

  /** Checks the internal marker and the migration, as `#guard` does, for move steps. */
  #checkMoveCaller(ctx: InternalContext): void {
    if (!this.env.INTERNAL_MARKER || ctx.marker !== this.env.INTERNAL_MARKER) {
      throw new Error("Invalid internal marker");
    }
    if (!this.#ready) {
      throw new StatusError(503, "Account migration unavailable");
    }
  }

  /** This object's own generation, from its name. */
  #generation(): number {
    const match = /-g(?<generation>\d+)$/u.exec(this.ctx.id.name ?? "");
    return match?.groups?.generation ? Number(match.groups.generation) : 0;
  }

  move(ctx: InternalContext, command: MoveCommand): Promise<MoveState> {
    this.#checkMoveCaller(ctx);
    const step = this.#moveSteps()[command.step] as
      | ((ctx: InternalContext, command: MoveCommand) => Promise<MoveState>)
      | undefined;
    if (!step) {
      throw new StatusError(400, "moveUnknownStep");
    }
    return step(ctx, command);
  }

  /** Each move step's handler (`MoveCommand`), the source's and the target's. */
  #moveSteps(): MoveSteps {
    return { ...this.#moves.steps(), ...this.#pitr.steps() };
  }

  moveExport(
    ctx: InternalContext,
    request: MoveExportRequest
  ): Promise<MoveExportPage> {
    this.#checkMoveCaller(ctx);
    return this.#moves.exportPage(request);
  }

  /**
   * Posts every type's state to every registered hub, each hub's User with their own Mailbox
   * state: after a restore the Epoch changed, so clients learn of it and resynchronize (their
   * earlier states are answered `cannotCalculateChanges`).
   */
  #announceStates(requestId: string): void {
    const after = this.#state();
    const hubs = this.#db.exec<{ hubId: string; owner: number }>(
      "SELECT hubId, owner FROM do_subscribers"
    );
    const own = new Map<string, Record<string, string>>();
    for (const [hubId, subscriber] of ownStateHubs(hubs, new Set(), true, {
      userId: null,
    })) {
      own.set(hubId, this.#ownStatesOf(subscriber, ownStateTypes(subscriber)));
    }
    this.#notifications = this.#notifications.then(() =>
      this.#postChanges(requestId, after, own)
    );
    this.#background(this.#notifications, "pushPostFailed", requestId);
    this.#notifications = this.#notifications.catch(() => {
      // Logged above; the chain must keep running.
    });
  }

  /**
   * A step of a pull Import from its queue consumer (ADR 0051), as one operation under the
   * consumer's lease (`importLease`). A step that only cleans up runs for a disabled Account too.
   */
  importStep(
    ctx: InternalContext,
    request: ImportStepRequest
  ): Promise<ImportStepResult> {
    this.#checkMoveCaller(ctx);
    if (!IMPORT_STEPS.has(request.step)) {
      throw new StatusError(400, "importUnknownStep");
    }
    return this.#run(
      ctx,
      () => {
        const now = Date.now();
        const lease = importLease(this.#db, request, now);
        if (lease === "leased") {
          return { value: "leased" };
        }
        if (lease === null) {
          return { lost: true };
        }
        const steps = localImportAccount(
          this.#store,
          request.importId,
          accountImportHooks(this.#db, now)
        );
        try {
          const step = steps[request.step] as (...args: unknown[]) => unknown;
          return { lease, value: step(...request.args) };
        } catch (error) {
          return stepError(error);
        }
      },
      { control: CLEANUP_STEPS.has(request.step), owed: true }
    );
  }

  /** Asks the import queue's consumer to run the Import `importId` (ADR 0051). */
  #enqueueImport(importId: string, requestId: string): void {
    // The import limit (ADR 0047): the Directory's snapshot's `maxSizeUpload` up to MAX_STREAMED;
    // before the first snapshot, the buffered limit.
    const settings: AccountSettings = this.#store.settings();
    const sent = this.env.IMPORT_QUEUE.send({
      accountId: this.#accountId(),
      generation: this.#generation(),
      importId,
      maxSize: Math.min(settings.maxSizeUpload ?? MAX_BUFFERED, MAX_STREAMED),
    } satisfies ImportMessage);
    // A lost send is asked again when the job's lease passes (`SLICE_LEASE`).
    this.#background(sent, "importEnqueueFailed", requestId);
  }

  /** Runs the due jobs as one alarm operation. */
  async #runJobs(ctx: InternalContext): Promise<void> {
    await this.#run(
      ctx,
      async (settings) => {
        if (settings.disabled) {
          return;
        }
        // The first job run of an instance may be on recovered storage whose jobs (sends of the
        // recovered time) must not run before the recovery's facts are applied. If that cannot
        // be told (R2 unreadable, the facts failing to apply), no job runs: the alarm asks again.
        try {
          await this.#pitr.settlePendingRecovery();
        } catch (error) {
          this.#pitr.pitrCheckFailed(error);
          this.#jobsHeldUntil = Date.now() + PITR_CHECK_RETRY_MS;
          return;
        }
        const accountId = this.#accountId();
        const performance = this.#performance(accountId);
        try {
          await runJobs({
            accountId,
            announceStates: () => this.#announceStates(ctx.requestId),
            backupKey: this.env.BACKUP_KEY,
            ...backupKnobs(this.env),
            blobs: blobAccess(this.env.MAIL, this.#accountId()),
            // Every job's R2 call has a deadline: one that never settles fails the job, which
            // backs off, and frees the queue.
            bucket: boundedBucket(this.env.MAIL),
            db: this.#db,
            delivered: (emailId) => this.#delivered.push(emailId),
            directory: this.#directory(),
            dqs: this.#dqs(settings),
            flush: () => this.ctx.storage.sync(),
            internal: ctx,
            metrics: metricsOf(this.env),
            now: Date.now(),
            performance,
            reachAccount: (id, object) => account(this.env, id, object),
            ...(this.env.MAIL_REPLICA
              ? { replica: boundedBucket(this.env.MAIL_REPLICA) }
              : {}),
            ...(outboundSandboxed(this.env)
              ? {
                  sandboxAddresses: testAllowlist(this.env),
                  sandboxDomains: () => this.#directory().sandboxDomains(ctx),
                }
              : {}),
            send: (mailFrom, recipient, raw) =>
              this.env.SEND.send(
                new EmailMessage(
                  mailFrom,
                  recipient,
                  new Blob([new Uint8Array(raw)]).stream()
                )
              ),
            sendMime: this.#sendMime,
            settings,
            startImport: (importId) =>
              this.#enqueueImport(importId, ctx.requestId),
            store: this.#store,
            waitUntil: (promise) => this.ctx.waitUntil(promise),
          });
        } finally {
          performance.flush();
        }
      },
      { alarm: true, control: true, shares: true }
    );
  }
}

// Attempts of one edge call share one execution.
joinDuplicateCalls(Account, {
  currentState: always,
  imap: (args) => !imapWrites(args[1]),
  jmap: readOnlyJmap,
  mayUpload: always,
  smtp: (args) => !smtpWrites(args[1]),
});
