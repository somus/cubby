// fallow-ignore-file unused-class-member -- fetch, alarm and RPC methods are invoked by the Workers runtime
import {
  DirectoryStore,
  hashSecret,
  LATEST_SCHEMA_VERSION,
  migrate,
  newSessionToken,
  newWsTicket,
  scopedReach,
  sha256Hex,
  utcDay,
} from "@cubby/directory";
import type {
  AccountRoute,
  AccountView,
  Db,
  Json,
  ShareEdge,
  UserView,
} from "@cubby/directory";
import type { Role } from "@cubby/model";
import { durableObjectDb } from "@cubby/sql/durable-object";
import { EmailMessage } from "cloudflare:email";
import { DurableObject } from "cloudflare:workers";
import { z } from "zod";

import { raiseSequences } from "../account/move";
import { cloudflareBudget } from "../admin/cloudflare-budget";
import {
  continueRouting,
  reconcileDomain,
  syncDomainRouting,
} from "../admin/domains";
import { startsDirectoryJob } from "../admin/restore";
import { handleAdmin } from "../admin/service";
import type {
  AdminRequest,
  AdminResponse,
  DirectoryObject,
  SwitchState,
} from "../admin/types";
import { INTERNAL_HEADER, internalContext } from "../contracts";
import type {
  AccountObject,
  CallerIdentity,
  DirectoryRpc,
  InternalContext,
  PushCaller,
  PushDirectoryRpc,
  PushHubRpc,
  VerifiedCaller,
} from "../contracts";
import type { Env } from "../env";
import { account, directoryName, objectOf } from "../http/rpc";
import { advertisedCapabilities, capabilitiesForRole } from "../http/session";
import { metricsOf } from "../metrics/points";
import { analyticsSql, datasetName } from "../metrics/query";
import {
  alertAllowlist,
  outboundSandboxed,
  sandboxAllows,
  testAllowlist,
} from "../outbound/sandbox";
import { boundedBucket } from "../r2-deadline";
import { always, joinDuplicateCalls } from "../rpc-join";
import { StatusError } from "../status-error";
import { alertMessage } from "./alert-mail";
import { directoryDump } from "./backup";
import { removeAddressIdentities } from "./identities";
import {
  analyticsAlerts,
  confirmedAlerts,
  localConditions,
  nextUtcDay,
  runDirectoryJobs,
} from "./jobs";
import type { DirectoryJobServices } from "./jobs";
import { drainOutbox, enqueueEffects } from "./outbox";
import type { OutboxHandlers } from "./outbox";
import {
  credentialIdFor,
  liveCredential,
  putTicketCredential,
  takeTicketCredential,
} from "./push-caller";
import type { LiveCredential } from "./push-caller";
import {
  directoryFacts,
  holdsData,
  REPLAY_KEY,
  replayDone,
  replayFailure,
  replayProgress,
  replaySchema,
  replayStep,
  startReplay,
} from "./restore";
import type { DirectoryReplayRpc, ReplayMark } from "./restore";
import { quotaLimits, settingsRecord, settingsSnapshot } from "./settings";
import { forgetWorkerTables, migrateWorkerTables } from "./worker-schema";

/** The field that carries how to reach Accounts, left out when every one has the defaults. */
const objectsField = (
  objects: Record<string, AccountObject> | undefined
): { objects?: Record<string, AccountObject> } =>
  objects === undefined ? {} : { objects };

/**
 * A routing answer with how to reach its Account's object, read with it, in place of the row's
 * route, when that differs from the defaults: the caller reaches a moved Account's current object
 * without a referral.
 */
const routed = <T extends AccountRoute>(
  value: T
): Omit<T, keyof AccountRoute> & { object?: AccountObject } => {
  const { generation, locationHint, placed, ...rest } = value;
  const object = objectOf({
    generation,
    locationHint,
    placement: placed ? true : null,
  });
  return Object.keys(object).length > 0 ? { ...rest, object } : rest;
};

/** Rows one bulk RPC accepts; the Account chunks its posts to this size. */
const MAX_BULK_ROWS = 100;

/** How far back the Access login lists the share changes made on the User's Accounts (ADR 0031). */
const RECENT_SHARES_MS = 7 * 86_400_000;

/** A User as a notice names them: display name, or the primary Address when it is empty. */
const labelOf = (user: UserView): { name: string; email: string } => ({
  email: user.primaryAddress,
  name: user.displayName === "" ? user.primaryAddress : user.displayName,
});

/**
 * The storage key whose presence freezes the Directory for a switch (docs/ops/directory-switch.md).
 */
const FREEZE_KEY = "directory.freeze";

/** The storage key of the switch under way from this object, between its steps. */
const SWITCH_KEY = "directory.switch";

/** A write refused while frozen or awaiting activation: the edge answers 503 with Retry-After. */
const frozen = (): StatusError =>
  new StatusError(
    503,
    "directoryFrozen: the Directory takes no writes while it switches objects; retry shortly"
  );

/**
 * Any call to an object that is not the live Directory of its own build: a former Directory still
 * named by an old isolate after a deploy, a restore's target, a stray name. Retryable, so the old
 * isolate's caller tries again and soon reaches the live one.
 */
const notLive = (): StatusError =>
  new StatusError(
    503,
    "directoryNotLive: this is not the live Directory (DIRECTORY_NAME); retry shortly"
  );

/**
 * Admin writes a frozen Directory still takes, as `METHOD resource/id` or `METHOD resource/:id/action`:
 * the switch's own routes, and a deploy's bookkeeping and doctor's checks (the version record, the
 * token probe, a Domain check, whose findings the next reconcile writes again).
 */
const TAKEN_WHILE_FROZEN = new Set([
  "POST directory/freeze",
  "DELETE directory/freeze",
  "POST directory/switch",
  "POST directory/activate",
  "POST worker-versions/",
  "POST check-token/",
  "POST domains/:id/check",
]);

/** A settings patch of `deployment.version` alone, as deploy sends. */
const versionOnly = (body: unknown): boolean =>
  typeof body === "object" &&
  body !== null &&
  Object.keys(body).every((key) => key === "deployment.version");

/** Whether a frozen Directory takes this admin request: every read, and the writes above. */
const takenWhileFrozen = (request: AdminRequest): boolean => {
  const method = request.method.toUpperCase();
  if (method === "GET") {
    return true;
  }
  if (method === "PATCH" && request.resource === "settings") {
    return versionOnly(request.body);
  }
  return TAKEN_WHILE_FROZEN.has(
    request.action === undefined
      ? `${method} ${request.resource}/${request.id ?? ""}`
      : `${method} ${request.resource}/:id/${request.action}`
  );
};

const outboundRows = z
  .array(
    z.strictObject({
      accountId: z.string().min(1),
      providerMessageId: z.string().min(1),
      recipient: z.string().min(1),
      submissionId: z.string(),
    })
  )
  .max(MAX_BULK_ROWS);

const shareTokenRows = z
  .array(
    z.strictObject({
      accountId: z.string().min(1),
      expiresAt: z.number().int(),
      shareId: z.string().min(1),
      token: z.string().min(1),
    })
  )
  .max(MAX_BULK_ROWS);

/**
 * The Directory: the live one `DIRECTORY_NAME` names, or a restore's replay. Only internal calls
 * may reach its RPC surface.
 */
export class Directory
  extends DurableObject<Env>
  implements PushDirectoryRpc, DirectoryReplayRpc
{
  private readonly db: Db;
  private readonly store: DirectoryStore;
  private ready = false;
  /**
   * The replay mark is set (a restore's or switch's target). Not live, the object runs no job and
   * answers only the restore; live (a deploy named it), it serves reads and takes no write until
   * activation clears the mark.
   */
  private marked = false;
  /** Frozen for a switch: reads answer, writes are refused as retryable, and no job runs. */
  private frozen = false;
  /** Set while a `replayStep` runs, so a delete or another step cannot land under it. */
  private replaying = false;
  /** Set while a switch step runs from this object. */
  private switching = false;
  private jobRun: Promise<void> | null = null;
  private draining: Promise<number> | null = null;
  private drainAgain = false;
  /** Admin writes past the freeze check and not yet answered. */
  private readonly writes = new Set<Promise<AdminResponse>>();

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.db = durableObjectDb(ctx.storage);
    this.store = new DirectoryStore(this.db);
    ctx.blockConcurrencyWhile(async () => {
      try {
        const reached = migrate(this.db);
        migrateWorkerTables(this.db);
        this.ready = reached >= LATEST_SCHEMA_VERSION;
      } catch {
        console.error(
          JSON.stringify({
            outcome: "directoryMigrationFailed",
            requestId: "migration",
          })
        );
      }
      // Only the live Directory runs jobs: any other object, a replay or a
      // stray name, never arms its alarm, so it never writes the shared backup key. Nor does a
      // frozen one, or one awaiting activation; unfreezing or activating arms it.
      const marks = await ctx.storage.get([REPLAY_KEY, FREEZE_KEY]);
      this.marked = marks.has(REPLAY_KEY);
      this.frozen = marks.has(FREEZE_KEY);
      if (
        this.isLive() &&
        !this.writesRefused() &&
        (await ctx.storage.getAlarm()) === null
      ) {
        await ctx.storage.setAlarm(Date.now() + 300_000);
      }
    });
  }

  /** Frozen, or a switch's target awaiting activation: no write, no job, no outbox drain. */
  private writesRefused(): boolean {
    return this.frozen || this.marked;
  }

  /** Whether this is the object `DIRECTORY_NAME` names. */
  private isLive(): boolean {
    return this.ctx.id.equals(
      this.env.DIRECTORY.idFromName(directoryName(this.env))
    );
  }

  /** A restore's call: only the internal marker and a migrated schema are required. */
  private guardReplay(ctx: InternalContext): void {
    if (
      !ctx ||
      !this.env.INTERNAL_MARKER ||
      ctx.marker !== this.env.INTERNAL_MARKER
    ) {
      throw new Error("Invalid internal marker");
    }
    if (!this.ready) {
      throw new Error("Directory unavailable: schema migration failed");
    }
  }

  /**
   * Every call but a restore's or switch's own (`replayStep`, `discardReplay`, `prepareSwitch`,
   * `switchState`): answered only by the live Directory of this build.
   */
  private guard(ctx: InternalContext): void {
    this.guardReplay(ctx);
    if (!this.isLive()) {
      throw notLive();
    }
  }

  /** A call that writes: refused, retryably, while the Directory is frozen or awaits activation. */
  private guardWrite(ctx: InternalContext): void {
    this.guard(ctx);
    if (this.writesRefused()) {
      throw frozen();
    }
  }

  override fetch(request: Request): Promise<Response> {
    let ctx: InternalContext;
    try {
      ctx = JSON.parse(
        request.headers.get(INTERNAL_HEADER) ?? "null"
      ) as InternalContext;
    } catch {
      return Promise.resolve(new Response("Forbidden", { status: 403 }));
    }
    if (
      !ctx ||
      !this.env.INTERNAL_MARKER ||
      ctx.marker !== this.env.INTERNAL_MARKER
    ) {
      return Promise.resolve(new Response("Forbidden", { status: 403 }));
    }
    return Promise.resolve(
      new Response(this.ready ? "Not found" : "Directory unavailable", {
        status: this.ready ? 404 : 503,
      })
    );
  }

  /**
   * Session data for a User's current Roles and Object shares: Account names and the Session
   * `state` hash. An Account reached by shares alone is listed only while the User is subscribed
   * in it (RFC 9670 §1.4); one reached by a Grant always is (ADR 0031).
   */
  private async describeCaller(
    userId: string,
    roles: Record<string, Role>,
    shares: Record<string, ShareEdge> = {}
  ): Promise<Pick<VerifiedCaller, "accounts" | "sessionState" | "objects">> {
    const accounts: VerifiedCaller["accounts"] = {};
    const objects: Record<string, AccountObject> = {};
    const listed = [
      ...Object.keys(roles),
      ...Object.entries(shares)
        .filter(([id, edge]) => edge.subscribed && !Object.hasOwn(roles, id))
        .map(([id]) => id),
    ];
    for (const id of listed) {
      const found = this.store.getAccount(id);
      if (found.isOk()) {
        accounts[id] = {
          isPersonal: found.value.ownerUserId === userId,
          isShared: found.value.kind === "shared",
          name: found.value.displayName,
        };
        const object = objectOf(found.value);
        if (Object.keys(object).length > 0) {
          objects[id] = object;
        }
      }
    }
    const sessionState = await sha256Hex(
      JSON.stringify([
        Object.entries(roles).toSorted(),
        Object.entries(shares).toSorted(),
        accounts,
        advertisedCapabilities(settingsRecord(this.store), "", Date.now()),
        // Which capabilities each Role's Accounts advertise, so a change to that rule moves `state`.
        (["reader", "member", "admin"] satisfies Role[]).map((role) => [
          role,
          [...capabilitiesForRole(role)],
        ]),
      ])
    );
    return {
      accounts,
      sessionState,
      ...objectsField(Object.keys(objects).length > 0 ? objects : undefined),
    };
  }

  /** Who the User is to a JMAP call, with the Accounts `describeCaller` listed for the credential. */
  private identityOf(
    user: UserView,
    accounts: VerifiedCaller["accounts"],
    kind: VerifiedCaller["kind"],
    label: string | null
  ): CallerIdentity {
    return {
      accounts,
      ...(label === null ? {} : { credentialLabel: label }),
      displayName: user.displayName,
      isOperator: user.isOperator,
      kind,
      personalAddresses: this.store
        .listAddresses({ accountId: user.personalAccountId })
        .map((row) => row.address),
      primaryAddress: user.primaryAddress,
    };
  }

  async verifyCredential(
    ctx: InternalContext,
    secret: string
  ): Promise<VerifiedCaller | null> {
    this.guard(ctx);
    const hash = await hashSecret(secret);
    // Sign-in reads go on while frozen; only the hourly last-used stamp is skipped.
    const verified = this.store.verifyCredential(hash, {
      stamp: !this.writesRefused(),
    });
    if (verified.isErr()) {
      return null;
    }
    const { kind, user, roles, shares, label, scope } = verified.value;
    const credentialId = await credentialIdFor(this.db, kind, hash);
    const described = await this.describeCaller(user.id, roles, shares);
    return {
      ...described,
      ...this.identityOf(user, described.accounts, kind, label),
      ...(credentialId ? { credentialId } : {}),
      ...(scope === null ? {} : { scope }),
      principalId: user.personalAccountId,
      roles,
      shares,
      userId: user.id,
    };
  }

  /**
   * The User's current Roles, Session state and identity for their Push hub; null for a disabled or
   * unknown User, and, with `credentialId`, for a revoked, expired or another User's credential.
   * Without one the caller is the User's own, as a session token's.
   */
  async resolvePushCaller(
    ctx: InternalContext,
    credentialId?: string
  ): Promise<PushCaller | null> {
    this.guard(ctx);
    const { userId } = ctx;
    if (userId === null) {
      return null;
    }
    const user = this.store.getUser(userId);
    if (user.isErr() || user.value.disabled) {
      return null;
    }
    const live: LiveCredential | false =
      credentialId === undefined
        ? { kind: "sessionToken", label: null, scope: null }
        : await liveCredential(this.db, userId, credentialId, Date.now());
    if (live === false) {
      return null;
    }
    const all: Record<string, Role> = {};
    for (const grant of this.store.listGrantsForUser(userId)) {
      all[grant.accountId] = grant.role;
    }
    const { roles, shares } = scopedReach(
      live.scope,
      all,
      this.store.shareEdgesForUser(userId)
    );
    const { accounts, sessionState, objects } = await this.describeCaller(
      userId,
      roles,
      shares
    );
    return {
      identity: this.identityOf(user.value, accounts, live.kind, live.label),
      personalAccountId: user.value.personalAccountId,
      roles,
      sessionState,
      shares,
      ...objectsField(objects),
      ...(live.scope === null ? {} : { scope: live.scope }),
    };
  }

  listPrincipals(
    ctx: InternalContext,
    viewerUserId: string
  ): ReturnType<DirectoryRpc["listPrincipals"]> {
    this.guard(ctx);
    return Promise.resolve(this.store.visiblePrincipals(viewerUserId));
  }

  grantHolders(
    ctx: InternalContext,
    accountId: string
  ): ReturnType<DirectoryRpc["grantHolders"]> {
    this.guard(ctx);
    return Promise.resolve(this.store.grantHolders(accountId));
  }

  imapAccountNames(
    ctx: InternalContext,
    userId: string
  ): ReturnType<DirectoryRpc["imapAccountNames"]> {
    this.guard(ctx);
    return Promise.resolve(this.store.imapAccountNames(userId));
  }

  visibleSender(
    ctx: InternalContext,
    accountId: string,
    address: string
  ): ReturnType<DirectoryRpc["visibleSender"]> {
    this.guard(ctx);
    const owner = this.store.principalUser(accountId);
    return Promise.resolve(
      owner !== null &&
        this.store.principalOfAclIdentifier(owner.id, address) !== null
    );
  }

  principalRoute(
    ctx: InternalContext,
    principalId: string
  ): ReturnType<DirectoryRpc["principalRoute"]> {
    this.guard(ctx);
    const row = this.store.principalUser(principalId)
      ? this.store.getAccount(principalId)
      : null;
    return Promise.resolve(
      row?.isOk() && !row.value.disabled ? objectOf(row.value) : null
    );
  }

  shareTargets(
    ctx: InternalContext,
    viewerUserId: string,
    principalIds: string[]
  ): Promise<Record<string, string>> {
    this.guard(ctx);
    return Promise.resolve(
      this.store.shareTargets(viewerUserId, principalIds.slice(0, 500))
    );
  }

  aclTarget(
    ctx: InternalContext,
    viewerUserId: string,
    identifier: string
  ): ReturnType<DirectoryRpc["aclTarget"]> {
    this.guard(ctx);
    return Promise.resolve(this.store.aclTarget(viewerUserId, identifier));
  }

  sandboxDomains(
    ctx: InternalContext
  ): ReturnType<DirectoryRpc["sandboxDomains"]> {
    this.guard(ctx);
    return Promise.resolve(this.ownDomainNames());
  }

  /** Every Domain name, lowercased: the outbound sandbox's scope. */
  private ownDomainNames(): string[] {
    return this.store.listDomains().map((domain) => domain.name.toLowerCase());
  }

  resolveRecipient(
    ctx: InternalContext,
    address: string
  ): ReturnType<DirectoryRpc["resolveRecipient"]> {
    this.guard(ctx);
    const found = this.store.resolveRecipient(address);
    if (found.isErr()) {
      return Promise.resolve({ found: false, reason: "unknown" });
    }
    const { catchAll, settings, usageBytes, ...route } = routed(found.value);
    return Promise.resolve({
      ...route,
      catchAll,
      found: true,
      quotaHardBytes: quotaLimits(this.store, settings).quotaHardBytes,
      usageBytes,
    });
  }

  async loginExternal(
    ctx: InternalContext,
    email: string
  ): ReturnType<DirectoryRpc["loginExternal"]> {
    this.guardWrite(ctx);
    const secret = await newSessionToken();
    // Again after the await, so a freeze that landed meanwhile is kept.
    this.guardWrite(ctx);
    const user = this.store.findUserByExternalIdentity(email);
    if (
      user.isErr() ||
      this.store.createSessionToken(user.value.id, secret.hash).isErr()
    ) {
      return { error: "notLinked" };
    }
    return {
      // Shown at the Access login, so a share a stolen credential made is seen (ADR 0031).
      recentShares: this.store.recentShares(
        user.value.id,
        Date.now() - RECENT_SHARES_MS
      ),
      token: secret.secret,
      userId: user.value.id,
    };
  }

  /**
   * Records an Account's `share edge` job's word. When the User stops reaching the Account, or is
   * subscribed in it no more, an outbox row tells their hub and the Account (`leftShares`), drained
   * by the alarm. Never inline: the drain calls that Account and the User's hub, and a call back into
   * the Account while its job run waits on this one would lend the run that call's subrequest depth
   * (a Durable Object's subrequests count against its latest incoming request), deeper with every
   * `share edge` job until Cloudflare refuses at depth 16 (error 10034, seen on staging on
   * 2026-10-24 for erasures). An alarm starts its own chain.
   */
  async setShareEdge(
    ctx: InternalContext,
    accountId: string,
    principalId: string,
    edge: ShareEdge | null
  ): Promise<void> {
    this.guardWrite(ctx);
    if (this.applyShareEdge(accountId, principalId, edge)) {
      await this.alarmWithinASecond();
    }
  }

  /**
   * `setShareEdge`'s write and effects, also for each edge `keepShareEdges` drops; true when it
   * queued a `leftShares` row.
   */
  private applyShareEdge(
    accountId: string,
    principalId: string,
    edge: ShareEdge | null
  ): boolean {
    const at = Date.now();
    const set = this.store.setShareEdge(accountId, principalId, edge);
    // A Principal whose User is gone has nothing to keep; its Accounts forget it on their own.
    if (set.isErr()) {
      return false;
    }
    const { userId, before } = set.value;
    const was = before?.subscribed === true;
    const is = edge?.subscribed === true;
    if (before === null || (edge !== null && (!was || is))) {
      return false;
    }
    enqueueEffects(
      this.db,
      { leftShares: [{ accountId, gone: edge === null, userId }] },
      at
    );
    return true;
  }

  /** Brings the alarm within a second, unless it is set sooner. */
  private async alarmWithinASecond(): Promise<void> {
    const soon = Date.now() + 1000;
    const alarm = await this.ctx.storage.getAlarm();
    if (alarm === null || alarm > soon) {
      await this.ctx.storage.setAlarm(soon);
    }
  }

  async keepShareEdges(
    ctx: InternalContext,
    accountId: string,
    principalIds: string[]
  ): Promise<void> {
    this.guardWrite(ctx);
    const keep = new Set(principalIds);
    let left = false;
    for (const edge of this.store.shareEdgesForAccount(accountId)) {
      if (!keep.has(edge.principalId)) {
        left = this.applyShareEdge(accountId, edge.principalId, null) || left;
      }
    }
    if (left) {
      await this.alarmWithinASecond();
    }
  }

  routeShareNotice(
    ctx: InternalContext,
    notice: { accountId: string; to: string; by: string | null }
  ): ReturnType<DirectoryRpc["routeShareNotice"]> {
    this.guard(ctx);
    const user = this.store.principalUser(notice.to);
    const row = this.store.getAccount(notice.to);
    if (
      !user ||
      row.isErr() ||
      row.value.placement === null ||
      row.value.disabled
    ) {
      this.dropShareNotice(ctx, notice);
      return Promise.resolve(null);
    }
    const grant = this.store
      .listGrantsForUser(user.id)
      .find((entry) => entry.accountId === notice.accountId);
    return Promise.resolve({
      changedBy: this.changedBy(notice.by),
      object: objectOf(row.value),
      role: grant?.role ?? null,
    });
  }

  /**
   * Only the User's own first use may make their Account (ADR 0013): the toast is lost, the share
   * itself shows at their first login, and the audit log keeps the drop (ADR 0031).
   */
  private dropShareNotice(
    ctx: InternalContext,
    notice: { accountId: string; to: string }
  ): void {
    if (this.writesRefused()) {
      return;
    }
    this.store.appendAudit({
      action: "shareNoticeDropped",
      actorUserId: null,
      after: { from: notice.accountId, to: notice.to },
      requestId: ctx.requestId,
      resourceId: notice.accountId,
      resourceType: "objectShare",
    });
  }

  /** Who made a share change, as a ShareNotification names them; the Operator for none. */
  private changedBy(principalId: string | null): {
    name: string;
    email: string | null;
    principalId: string | null;
  } {
    const by =
      principalId === null ? null : this.store.principalUser(principalId);
    if (by === null) {
      return { email: null, name: "Operator", principalId: null };
    }
    return { ...labelOf(by), principalId: by.personalAccountId };
  }

  principalLabel(
    ctx: InternalContext,
    principalId: string
  ): Promise<{ name: string; email: string } | null> {
    this.guard(ctx);
    const user = this.store.principalUser(principalId);
    return Promise.resolve(user === null ? null : labelOf(user));
  }

  recordShareAudit(
    ctx: InternalContext,
    accountId: string,
    change: Parameters<DirectoryRpc["recordShareAudit"]>[2]
  ): Promise<void> {
    this.guardWrite(ctx);
    this.store.appendAudit({
      action: "share",
      actorUserId: change.actorUserId,
      after: {
        after: change.after,
        before: change.before,
        credential: change.credential as unknown as Json,
        kind: change.kind,
        name: change.name,
        objectId: change.objectId,
        principalId: change.principalId,
      },
      requestId: ctx.requestId,
      resourceId: accountId,
      resourceType: "objectShare",
    });
    return Promise.resolve();
  }

  async shareAlarmCopy(
    ctx: InternalContext,
    accountId: string,
    mail: { subject: string; text: string }
  ): Promise<void> {
    this.guard(ctx);
    const row = this.store.getAccount(accountId);
    const owner =
      row.isOk() && row.value.ownerUserId !== null
        ? this.store.getUser(row.value.ownerUserId)
        : null;
    if (!owner?.isOk()) {
      return;
    }
    const to = owner.value.externalIdentity;
    const own = new Set(
      this.store.listAddresses({ accountId }).map((entry) => entry.address)
    );
    const from = this.store.getSetting("alerts.from");
    if (own.has(to.toLowerCase())) {
      return;
    }
    if (typeof from !== "string") {
      console.warn(
        JSON.stringify({
          accountId,
          outcome: "shareAlarmCopySkipped",
          reason: "alerts.from is not set",
          requestId: ctx.requestId,
        })
      );
      return;
    }
    await this.jobServices(ctx).sendMail?.({ ...mail, from, to });
  }

  async logout(ctx: InternalContext, secret: string): Promise<void> {
    this.guardWrite(ctx);
    const hash = await hashSecret(secret);
    this.guardWrite(ctx);
    this.store.deleteSessionToken(hash);
  }

  createWsTicket(
    ctx: InternalContext,
    userId: string,
    credentialId?: string
  ): Promise<string> {
    this.guardWrite(ctx);
    if (ctx.userId !== userId) {
      throw new Error("WebSocket ticket caller mismatch");
    }
    const ticket = newWsTicket();
    this.db.transaction(() => {
      this.store.createWsTicket(userId, ticket).unwrap();
      if (credentialId !== undefined) {
        putTicketCredential(this.db, ticket, credentialId, Date.now());
      }
    });
    return Promise.resolve(ticket);
  }

  consumeWsTicket(
    ctx: InternalContext,
    ticket: string
  ): ReturnType<DirectoryRpc["consumeWsTicket"]> {
    this.guardWrite(ctx);
    return Promise.resolve(
      this.db.transaction(() => {
        const result = this.store.consumeWsTicket(ticket);
        const credentialId = takeTicketCredential(this.db, ticket);
        if (result.isErr()) {
          return null;
        }
        return credentialId === undefined
          ? result.value
          : { ...result.value, credentialId };
      })
    );
  }

  resolveShareToken(
    ctx: InternalContext,
    token: string
  ): ReturnType<DirectoryRpc["resolveShareToken"]> {
    this.guard(ctx);
    const result = this.store.resolveShareToken(token);
    return Promise.resolve(result.isOk() ? routed(result.value) : null);
  }

  putShareToken(
    ctx: InternalContext,
    row: Parameters<DirectoryRpc["putShareToken"]>[1]
  ): Promise<void> {
    this.guardWrite(ctx);
    this.store.putShareToken(row).unwrap();
    return Promise.resolve();
  }

  deleteShareToken(ctx: InternalContext, token: string): Promise<void> {
    this.guardWrite(ctx);
    this.store.deleteShareToken(token);
    return Promise.resolve();
  }

  putShareTokens(
    ctx: InternalContext,
    rows: Parameters<DirectoryRpc["putShareTokens"]>[1]
  ): Promise<void> {
    this.guardWrite(ctx);
    const parsed = shareTokenRows.safeParse(rows);
    if (!parsed.success) {
      throw new Error("Invalid Share token rows");
    }
    this.db.transaction(() => {
      for (const row of parsed.data) {
        this.store.putShareToken(row).unwrap();
      }
    });
    return Promise.resolve();
  }

  recordOutbounds(
    ctx: InternalContext,
    rows: Parameters<DirectoryRpc["recordOutbounds"]>[1]
  ): Promise<void> {
    this.guardWrite(ctx);
    const parsed = outboundRows.safeParse(rows);
    if (!parsed.success) {
      throw new Error("Invalid outbound rows");
    }
    this.db.transaction(() => {
      for (const row of parsed.data) {
        this.store.recordOutbound(row).unwrap();
      }
    });
    return Promise.resolve();
  }

  resolveOutbound(
    ctx: InternalContext,
    providerMessageId: string
  ): ReturnType<DirectoryRpc["resolveOutbound"]> {
    this.guard(ctx);
    const result = this.store.resolveOutbound(providerMessageId);
    return Promise.resolve(result.isOk() ? routed(result.value) : null);
  }

  reserveSends(
    ctx: InternalContext,
    domain: string,
    count: number
  ): ReturnType<DirectoryRpc["reserveSends"]> {
    this.guardWrite(ctx);
    const limit = (key: string, fallback: number) => {
      const value = this.store.getSetting(key);
      return typeof value === "number" ? value : fallback;
    };
    const domainItem = {
      count,
      key: domain,
      limit: limit("outbound.domainPerDay", 5000),
      scope: "domain" as const,
    };
    const serverItem = {
      count,
      key: "server",
      limit: limit("outbound.serverPerDay", 20_000),
      scope: "server" as const,
    };
    const result = this.store.reserveSends([domainItem, serverItem]);
    if (result.isOk()) {
      return Promise.resolve({ day: result.value.day, ok: true });
    }
    const item = result.error.description?.startsWith("server ")
      ? serverItem
      : domainItem;
    const now = Date.now();
    return Promise.resolve({
      limit: item.limit,
      ok: false,
      retryAfter: Math.ceil(
        (Date.parse(`${utcDay(now)}T00:00:00Z`) + 86_400_000 - now) / 1000
      ),
      scope: item.scope,
    });
  }

  releaseSends(
    ctx: InternalContext,
    domain: string,
    count: number,
    day: string = utcDay(Date.now())
  ): Promise<void> {
    this.guardWrite(ctx);
    if (!/^\d{4}-\d{2}-\d{2}$/u.test(day)) {
      throw new Error("releaseSends day must be a UTC YYYY-MM-DD day");
    }
    this.db.transaction(() => {
      this.store.releaseSend("domain", domain, day, count).unwrap();
      this.store.releaseSend("server", "server", day, count).unwrap();
    });
    return Promise.resolve();
  }

  /**
   * Records a suspension an Account raised, audited with no actor, and
   * pushes `sendingSuspended: true` through the outbox. Idempotent: an Account already recorded as
   * suspended is left alone, so the Account's retries add no audit rows. The next Directory alarm is
   * brought forward so the `suspended:<id>` alert goes out promptly.
   */
  async reportSuspension(
    ctx: InternalContext,
    accountId: string,
    reason: string
  ): Promise<void> {
    this.guardWrite(ctx);
    const found = this.store.getAccount(accountId);
    if (found.isErr() || found.value.settings.sendingSuspended === true) {
      return;
    }
    const now = Date.now();
    this.store
      .withAudit(
        {
          action: "suspend",
          actorUserId: null,
          requestId: ctx.requestId,
          resourceId: accountId,
          resourceType: "accounts",
        },
        () =>
          this.store
            .setAccountSettings(accountId, {
              sendingSuspended: true,
              suspendedAt: now,
              suspensionReason: reason.slice(0, 64),
            })
            .map(() => {
              enqueueEffects(this.db, { affectedAccountIds: [accountId] }, now);
              const after = this.store.getAccount(accountId).unwrap();
              return {
                after: structuredClone(after) as unknown as Json,
                before: structuredClone(found.value) as unknown as Json,
                value: after,
              };
            })
      )
      .unwrap();
    console.error(
      JSON.stringify({
        accountId,
        outcome: "sendingSuspended",
        reason,
        requestId: ctx.requestId,
      })
    );
    await this.ctx.storage.put("jobs.alertAt", 0);
    await this.alarmWithinASecond();
    this.ctx.waitUntil(this.drainOutbox(ctx));
  }

  updateUsage(
    ctx: InternalContext,
    accountId: string,
    usageBytes: number,
    at: number
  ): Promise<void> {
    this.guardWrite(ctx);
    // Its only error is an unknown Account: one erased since its post left has no usage to keep.
    this.store.updateUsage(accountId, usageBytes, at);
    return Promise.resolve();
  }

  /**
   * An Account's first use (ADR 0013, docs/adr/0013-durable-object-placement.md): the first record
   * of where it came from is kept, and the Account gets the settings snapshot it would have been
   * pushed. Only the object of the Account's current generation is answered; any other is not the
   * Account's.
   */
  accountPlaced(
    ctx: InternalContext,
    accountId: string,
    placement: Parameters<DirectoryRpc["accountPlaced"]>[2]
  ): ReturnType<DirectoryRpc["accountPlaced"]> {
    this.guardWrite(ctx);
    const row = this.store.getAccount(accountId);
    if (row.isErr() || row.value.generation !== placement.generation) {
      return Promise.resolve(null);
    }
    const recorded = this.store.recordPlacement(accountId, {
      at: Date.now(),
      colo:
        typeof placement.colo === "string" ? placement.colo.slice(0, 8) : null,
      continent:
        typeof placement.continent === "string"
          ? placement.continent.slice(0, 8)
          : null,
      via: String(placement.via).slice(0, 16),
    });
    const settings = recorded.isOk()
      ? settingsSnapshot(this.store, accountId)
      : null;
    if (!settings) {
      return Promise.resolve(null);
    }
    return Promise.resolve({
      identity: this.startingIdentity(row.value),
      settings,
    });
  }

  /**
   * The Identity an Account starts with: a Personal Account's owner's (ADR 0059), a Shared
   * Account's first Address under its display name (ADR 0067), or none for one with no Address.
   */
  private startingIdentity(
    row: AccountView
  ): { email: string; name: string } | null {
    if (row.ownerUserId !== null) {
      const owner = this.store.getUser(row.ownerUserId).unwrapOr(null);
      return owner
        ? { email: owner.primaryAddress, name: owner.displayName }
        : null;
    }
    const [first] = this.store.listAddresses({ accountId: row.id });
    return first ? { email: first.address, name: row.displayName } : null;
  }

  accountSettings(
    ctx: InternalContext,
    accountId: string
  ): ReturnType<DirectoryRpc["accountSettings"]> {
    this.guard(ctx);
    return Promise.resolve(settingsSnapshot(this.store, accountId));
  }

  vapid(ctx: InternalContext): ReturnType<DirectoryRpc["vapid"]> {
    this.guard(ctx);
    const publicKey = this.store.getSetting("vapid.publicKey");
    const privateJwk = this.store.getSetting("vapid.privateJwk");
    return Promise.resolve(
      typeof publicKey === "string" &&
        privateJwk !== null &&
        typeof privateJwk === "object" &&
        !Array.isArray(privateJwk)
        ? { privateJwk: privateJwk as unknown as JsonWebKey, publicKey }
        : null
    );
  }

  serverSettings(
    ctx: InternalContext,
    keys?: readonly string[]
  ): ReturnType<DirectoryRpc["serverSettings"]> {
    this.guard(ctx);
    const all = settingsRecord(this.store);
    return Promise.resolve(
      keys === undefined
        ? all
        : Object.fromEntries(
            keys
              .filter((key) => Object.hasOwn(all, key))
              .map((key) => [key, all[key]])
          )
    );
  }

  async admin(
    ctx: InternalContext,
    request: AdminRequest
  ): Promise<AdminResponse> {
    this.guard(ctx);
    if (this.writesRefused() && !takenWhileFrozen(request)) {
      throw frozen();
    }
    const result = await this.runAdmin(ctx, request);
    // Side effects were written to the outbox in the write's own transaction; drain them now and
    // let the alarm retry whatever fails. Replays of an idempotent request carry nothing to redo.
    this.ctx.waitUntil(this.drainOutbox(ctx));
    // A delete whose erasure is due now (`eraseAfterMs: 0`) is erased within a second, not at the
    // next tick; the job then keeps waking every second while erasures are due. A move starts
    // within a second too.
    if (
      startsDirectoryJob(request, result.status) ||
      (request.method === "DELETE" &&
        result.status < 300 &&
        this.store.hasDueErasure())
    ) {
      await this.alarmWithinASecond();
    }
    return result;
  }

  /**
   * Runs an admin request. A write already past the freeze check is kept in `writes` until it
   * answers, so a freeze waits for it and the switch's snapshot holds it. The switch's own routes
   * are not: the freeze is one of them.
   */
  private async runAdmin(
    ctx: InternalContext,
    request: AdminRequest
  ): Promise<AdminResponse> {
    const run = handleAdmin(this.store, this.env, ctx, request, this.db, {
      confirmedAlerts: (found) => confirmedAlerts(this.ctx.storage, found),
      directory: this.directoryObject(ctx),
      localAlerts: () => localConditions(this.store, this.ctx.storage, this.db),
    });
    if (
      request.method.toUpperCase() === "GET" ||
      request.resource === "directory"
    ) {
      return run;
    }
    this.writes.add(run);
    try {
      return await run;
    } finally {
      this.writes.delete(run);
    }
  }

  /**
   * What the switch routes need from this object (`../admin/restore.ts`). Freezing waits out a job
   * run, a drain and the admin writes under way, so nothing writes once it has answered.
   */
  private directoryObject(ctx: InternalContext): DirectoryObject {
    return {
      activate: async () => {
        await this.ctx.storage.delete(REPLAY_KEY);
        this.marked = false;
        await this.ctx.storage.setAlarm(Date.now() + 1000);
        return this.drainOutbox(ctx);
      },
      exclusive: async (step) => {
        if (this.switching) {
          return null;
        }
        this.switching = true;
        try {
          return await step();
        } finally {
          this.switching = false;
        }
      },
      freeze: async (on) => {
        if (on) {
          this.frozen = true;
          await this.ctx.storage.put(FREEZE_KEY, { at: Date.now() });
          await Promise.allSettled([
            this.jobRun,
            this.draining,
            ...this.writes,
          ]);
          return;
        }
        await this.ctx.storage.delete(FREEZE_KEY);
        this.frozen = false;
        if (!this.marked) {
          await this.ctx.storage.setAlarm(Date.now() + 1000);
        }
      },
      state: () => ({
        awaitingActivation: this.marked && this.isLive(),
        frozen: this.frozen,
        live: this.isLive(),
        name: directoryName(this.env),
        objectId: this.ctx.id.toString(),
        switching:
          this.ctx.storage.kv.get<SwitchState>(SWITCH_KEY)?.into ?? null,
      }),
      switchState: {
        get: () => this.ctx.storage.kv.get<SwitchState>(SWITCH_KEY),
        put: (state) => {
          if (state === null) {
            this.ctx.storage.kv.delete(SWITCH_KEY);
          } else {
            this.ctx.storage.kv.put(SWITCH_KEY, state);
          }
        },
      },
    };
  }

  /** One drain at a time; a request arriving mid-drain makes it run once more for its new rows. */
  private async drainOutbox(ctx: InternalContext): Promise<number> {
    // A frozen Directory, or one awaiting activation, calls no Account: its rows wait.
    if (this.writesRefused()) {
      return 0;
    }
    if (this.draining) {
      this.drainAgain = true;
      return this.draining;
    }
    const run = (async () => {
      let left = 0;
      do {
        this.drainAgain = false;
        // oxlint-disable-next-line no-await-in-loop -- reruns only after the previous pass ends
        left = await drainOutbox(
          this.db,
          this.outboxHandlers({ ...ctx, deferPosts: true })
        );
      } while (this.drainAgain);
      return left;
    })();
    this.draining = run;
    try {
      return await run;
    } finally {
      this.draining = null;
    }
  }

  private jobServices(ctx: InternalContext): DirectoryJobServices {
    return {
      alerts: () =>
        analyticsAlerts(
          analyticsSql(this.env, settingsRecord(this.store), cloudflareBudget),
          datasetName(this.env),
          Date.now(),
          ctx.requestId,
          this.store.getSetting("outbound.events") !== "off"
        ),
      metrics: metricsOf(this.env),
      reconcile: (domain) => reconcileDomain(this.store, this.env, domain),
      resumeRouting: (domain) =>
        continueRouting(this.store, this.env, ctx, domain, this.db, Date.now()),
      sendMail: async (mail) => {
        // The outbound sandbox covers alert mail too: an Operator's External identity is usually
        // outside the Directory's Domains, so on staging alert mail goes only to the Domains and to
        // the exact addresses of OUTBOUND_ALERT_RECIPIENTS and OUTBOUND_TEST_RECIPIENTS; any other
        // is dropped and logged.
        const allowlist = alertAllowlist(this.env);
        if (
          outboundSandboxed(this.env) &&
          !sandboxAllows(
            new Set(this.ownDomainNames()),
            new Set([...allowlist, ...testAllowlist(this.env)]),
            mail.to
          )
        ) {
          console.error(
            JSON.stringify({
              outcome: "alertMailOutsideSandbox",
              reason:
                allowlist.size === 0
                  ? "OUTBOUND_ALERT_RECIPIENTS is not set: alert mail outside the Domains and OUTBOUND_TEST_RECIPIENTS is dropped"
                  : "recipient is not in OUTBOUND_ALERT_RECIPIENTS or OUTBOUND_TEST_RECIPIENTS",
              requestId: ctx.requestId,
              subject: mail.subject,
            })
          );
          return;
        }
        await this.env.SEND.send(
          new EmailMessage(mail.from, mail.to, alertMessage(mail, Date.now()))
        );
      },
    };
  }

  /**
   * The Account's object as the Directory reaches it, or null while no object exists: nothing the
   * Directory does creates one (ADR 0013). Its first use takes the current settings,
   * so a pushed snapshot, a forgotten User or a removed Identity has nothing to change before it.
   */
  private placedAccount(accountId: string): ReturnType<typeof account> | null {
    const row = this.store.getAccount(accountId);
    if (row.isErr() || row.value.placement === null) {
      return null;
    }
    return account(this.env, accountId, objectOf(row.value));
  }

  private pushHub(userId: string): PushHubRpc {
    return this.env.PUSH_HUB.get(
      this.env.PUSH_HUB.idFromName(userId)
    ) as unknown as PushHubRpc;
  }

  private outboxHandlers(ctx: InternalContext): OutboxHandlers {
    return {
      forgetSharee: async (accountId, principalId) => {
        await this.placedAccount(accountId)?.forgetSharee(ctx, principalId);
      },
      leftShares: async (accountId, userId, gone, at) => {
        // A Grant keeps the Account in the User's Session and hub, and their own state there; a
        // share made again since leaves them as they are (ADR 0031).
        const granted = this.store
          .listGrantsForUser(userId)
          .some((grant) => grant.accountId === accountId);
        const edge = this.store.shareEdge(userId, accountId);
        if (granted || edge?.subscribed === true) {
          return;
        }
        const target = this.placedAccount(accountId);
        await Promise.all([
          this.pushHub(userId).dropAccount(ctx, accountId),
          ...(gone && edge === null && target
            ? [
                target.unregisterHub(ctx, userId),
                target.forgetUser(ctx, userId, at),
              ]
            : []),
        ]);
      },
      newGrant: async (accountId, userId, at) => {
        const target = this.placedAccount(accountId);
        if (this.store.shareEdge(userId, accountId) === null) {
          await target?.forgetUser(ctx, userId, at);
          return;
        }
        // With an Object share there too, what the User set stays; only their view widened, and
        // their hub registers the Account again as a Grant holder's.
        await Promise.all([
          target?.floorUser(ctx, userId),
          this.pushHub(userId).refreshAccount(ctx, accountId),
        ]);
      },
      removeIdentities: async (accountId, address) => {
        const target = this.placedAccount(accountId);
        if (target) {
          await removeAddressIdentities(target, ctx, accountId, address);
        }
      },
      revokeGrant: async (accountId, userId, at) => {
        const hub = this.pushHub(userId);
        const target = this.placedAccount(accountId);
        // A row retried after the User was granted the Account again leaves what they set since.
        const regranted = this.store
          .listGrantsForUser(userId)
          .some((grant) => grant.accountId === accountId);
        // With an Object share left, the User keeps the Account and their own state there; their
        // view shrank, and sending was the Grant's (ADR 0031).
        const edge = regranted ? null : this.store.shareEdge(userId, accountId);
        if (edge !== null) {
          // Subscribed, their hub keeps the Account but registers it again as a sharee's.
          await Promise.all([
            edge.subscribed
              ? hub.refreshAccount(ctx, accountId)
              : hub.dropAccount(ctx, accountId),
            ...(target
              ? [
                  target.floorUser(ctx, userId),
                  target.cancelHeldSends(ctx, userId, at),
                ]
              : []),
          ]);
          return;
        }
        await Promise.all([
          hub.dropAccount(ctx, accountId),
          ...(target
            ? [
                target.unregisterHub(ctx, userId),
                ...(regranted
                  ? []
                  : [
                      target.forgetUser(ctx, userId, at),
                      target.cancelHeldSends(ctx, userId, at),
                    ]),
              ]
            : []),
        ]);
      },
      routingRules: (domainId) =>
        syncDomainRouting(this.store, this.env, domainId),
      startIdentity: async (accountId, address) => {
        // An Account not yet used takes it with its first use (`accountPlaced`).
        const target = this.placedAccount(accountId);
        const row = this.store.getAccount(accountId);
        if (target && row.isOk()) {
          await target.startIdentity(ctx, {
            email: address,
            name: row.value.displayName,
          });
        }
      },
      settings: async (accountId) => {
        const settings = settingsSnapshot(this.store, accountId);
        const target = this.placedAccount(accountId);
        if (!(settings && target)) {
          return;
        }
        await target.applySettings(ctx, settings);
      },
    };
  }

  async runScheduled(ctx: InternalContext, now: number): Promise<void> {
    this.guard(ctx);
    if (this.writesRefused()) {
      return;
    }
    if (!this.jobRun) {
      this.jobRun = runDirectoryJobs(
        this.store,
        this.ctx.storage,
        this.env,
        { ...ctx, deferPosts: true },
        now,
        this.jobServices(ctx),
        this.db
      );
    }
    const pending = this.jobRun;
    try {
      await pending;
    } finally {
      // Retry admin side effects that failed or whose waitUntil was lost.
      try {
        await this.drainOutbox(ctx);
      } catch {
        // Rows stay pending and back off; the next alarm retries them.
      }
      if (this.jobRun === pending) {
        this.jobRun = null;
      }
      const next = await this.ctx.storage.get<number>("jobs.nextWakeAt");
      const current = await this.ctx.storage.getAlarm();
      if (next !== undefined && (current === null || next < current)) {
        await this.ctx.storage.setAlarm(Math.max(Date.now() + 1000, next));
      }
    }
  }

  /**
   * One step of the replay of the Directory's dump `from` names (a day, or a switch's snapshot) into
   * this object, a restore's target (docs/ops/directory-restore.md, ADR 0054). The first step needs
   * an empty object and writes the replay mark; a later one needs the mark of a replay of the same
   * `from`, and any other object that holds data or a mark is refused. From its first write the
   * object is replay-only: no alarm, no job, no call answered but the restore's, until a deploy
   * names it in `DIRECTORY_NAME`; it then serves reads and takes no write until activated. Its first
   * backup waits for the next UTC day, so it never replaces the day's dump. A done replay answers
   * its figures again.
   */
  async replayStep(
    ctx: InternalContext,
    from: string
  ): ReturnType<DirectoryReplayRpc["replayStep"]> {
    this.guardReplay(ctx);
    if (this.isLive()) {
      return { refused: "liveDirectory" };
    }
    if (this.replaying) {
      return { refused: "replayRunning" };
    }
    // Set before the first await, so a delete or another step arriving later is refused.
    this.replaying = true;
    try {
      const mark = await this.replayMark(from);
      if (typeof mark === "string") {
        return { refused: mark };
      }
      let state = mark.replay;
      if (state.phase !== "done") {
        // Bounded: a read past its deadline fails the step, and the next goes on from the last.
        state = await replayStep(
          this.db,
          boundedBucket(this.env.MAIL),
          this.env.BACKUP_KEY,
          state,
          (next) =>
            this.ctx.storage.kv.put(REPLAY_KEY, { ...mark, replay: next })
        );
      }
      if (state.phase !== "done") {
        return { pending: replayProgress(state) };
      }
      return {
        ...replayDone(state),
        facts: directoryFacts(this.db),
        objectId: this.ctx.id.toString(),
        startedAt: mark.startedAt,
      };
    } catch (error) {
      return { failed: replayFailure(error) };
    } finally {
      this.replaying = false;
    }
  }

  /**
   * The replay mark of a replay of `from`, written now in an empty object. Refused for an object
   * that holds data or the mark of another replay: `targetNotEmpty`; and for a replay of `from`
   * started at other schema versions than this build's: `replaySchema`.
   */
  private async replayMark(
    from: string
  ): Promise<
    ReplayMark | "backupNotFound" | "targetNotEmpty" | "replaySchema"
  > {
    const mark = await this.ctx.storage.get<ReplayMark>(REPLAY_KEY);
    if (mark !== undefined) {
      if (mark.replay.from !== from) {
        return "targetNotEmpty";
      }
      const { directory, worker } = replaySchema();
      const started = mark.replay.schema;
      return started.directory === directory && started.worker === worker
        ? mark
        : "replaySchema";
    }
    if (holdsData(this.db)) {
      return "targetNotEmpty";
    }
    // Checked once, before the mark: a later step's reader finds a dump gone since.
    if (!(await this.dumpExists(from))) {
      return "backupNotFound";
    }
    const startedAt = Date.now();
    const fresh: ReplayMark = { from, replay: startReplay(from), startedAt };
    await this.ctx.storage.put(REPLAY_KEY, fresh);
    this.marked = true;
    await this.ctx.storage.deleteAlarm();
    await this.ctx.storage.put("jobs.backupAt", nextUtcDay(startedAt));
    return fresh;
  }

  /** Whether the Directory dump `from` names is in R2. */
  private async dumpExists(from: string): Promise<boolean> {
    const dump = directoryDump(from);
    return (
      dump !== null &&
      (await boundedBucket(this.env.MAIL).head(dump.key)) !== null
    );
  }

  /**
   * Deletes this object's storage, a restore's target done with, and creates its empty schema
   * again, so the name can take another replay. Refused for the live Directory, while a replay runs,
   * and for an object that holds data without a replay mark (a former live Directory).
   */
  async discardReplay(
    ctx: InternalContext
  ): ReturnType<DirectoryReplayRpc["discardReplay"]> {
    this.guardReplay(ctx);
    if (this.isLive()) {
      return { refused: "liveDirectory" };
    }
    if (this.replaying) {
      return { refused: "replayRunning" };
    }
    if (
      (await this.ctx.storage.get(REPLAY_KEY)) === undefined &&
      holdsData(this.db)
    ) {
      return { refused: "notReplay" };
    }
    await this.ctx.storage.deleteAlarm();
    await this.ctx.storage.deleteAll();
    this.marked = false;
    this.frozen = false;
    forgetWorkerTables(this.db);
    migrate(this.db);
    migrateWorkerTables(this.db);
    return { discarded: true };
  }

  /**
   * A switch's post-steps on this object, its replayed target (docs/ops/directory-switch.md):
   * the AUTOINCREMENT marks of `audit` and `do_outbox`, which no dump carries, are
   * raised to the live Directory's, so no id it handed out is given again, and the switch is
   * audited here, where its record survives the activation. They run once: a rerun of the switch's
   * last step answers prepared again. The replay mark stays.
   */
  prepareSwitch(
    ctx: InternalContext,
    step: Parameters<DirectoryReplayRpc["prepareSwitch"]>[1]
  ): ReturnType<DirectoryReplayRpc["prepareSwitch"]> {
    this.guardReplay(ctx);
    if (this.isLive()) {
      return Promise.resolve({ refused: "liveDirectory" });
    }
    const mark = this.ctx.storage.kv.get<ReplayMark>(REPLAY_KEY);
    if (!(this.marked && mark)) {
      return Promise.resolve({ refused: "notReplay" });
    }
    if (mark.prepared) {
      return Promise.resolve({ prepared: true });
    }
    this.db.transaction(() => {
      this.ctx.storage.kv.put(REPLAY_KEY, { ...mark, prepared: true });
      raiseSequences(this.db, step.sequences);
      this.store.appendAudit({
        action: "directory/switch",
        actorUserId: ctx.userId,
        after: { from: step.from, sequences: step.sequences },
        requestId: ctx.requestId,
        resourceId: step.into,
        resourceType: "directory",
      });
    });
    return Promise.resolve({ prepared: true });
  }

  switchState(
    ctx: InternalContext
  ): ReturnType<DirectoryReplayRpc["switchState"]> {
    this.guardReplay(ctx);
    return Promise.resolve({
      holdsData: holdsData(this.db),
      marked: this.marked,
    });
  }

  override async alarm(): Promise<void> {
    // Only the live Directory runs jobs; any other object's alarm ends without arming another, as
    // does a frozen one's or one awaiting activation (unfreezing or activating arms it again).
    if (!this.isLive() || this.writesRefused()) {
      return;
    }
    const ctx = internalContext(this.env.INTERNAL_MARKER, crypto.randomUUID());
    try {
      if (!this.ready) {
        const reached = migrate(this.db);
        migrateWorkerTables(this.db);
        this.ready = reached >= LATEST_SCHEMA_VERSION;
      }
      await this.runScheduled(ctx, Date.now());
    } finally {
      // Only lowers the alarm: one armed during the run (a delete whose erasure is due now, a
      // move) is sooner than this run's `jobs.nextWakeAt`, which was computed before it.
      const next = await this.ctx.storage.get<number>("jobs.nextWakeAt");
      const at = Math.max(Date.now() + 1000, next ?? Date.now() + 300_000);
      const current = await this.ctx.storage.getAlarm();
      if (current === null || at < current) {
        await this.ctx.storage.setAlarm(at);
      }
    }
  }
}

// Attempts of one edge call share one execution.
joinDuplicateCalls(Directory, {
  grantHolders: always,
  imapAccountNames: always,
  listPrincipals: always,
  resolveOutbound: always,
  resolvePushCaller: always,
  resolveRecipient: always,
  resolveShareToken: always,
  sandboxDomains: always,
  serverSettings: always,
  vapid: always,
  verifyCredential: always,
});
