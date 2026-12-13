/* oxlint-disable no-await-in-loop -- ordered fan-out bounds subrequests and preserves retry order */
import type { RequestProblem } from "@cubby/jmap";
import { utf8Length } from "@cubby/mime";
import { PERMISSIONS, sendOnly } from "@cubby/model";
import type { Role } from "@cubby/model";
import { DurableObject } from "cloudflare:workers";
import { z } from "zod";

import { INTERNAL_HEADER, internalContext } from "../contracts";
import type {
  AccountObject,
  AccountRpc,
  AccountStateChange,
  EmailPushQuery,
  EmailPushRead,
  InternalContext,
  PushCaller,
  PushContext,
  PushDirectoryRpc,
  PushMethodsRpc,
} from "../contracts";
import type { Env } from "../env";
import { parseJson } from "../http/jmap";
import { account, directory } from "../http/rpc";
import { MAX_REQUEST } from "../http/session";
import { metricsOf } from "../metrics/points";
import type { MetricPoint, Metrics } from "../metrics/points";
import { raceTimer } from "../timeout";
import { dispatchPushRequest } from "./dispatch";
import { emailPushFrames, requested } from "./email-push";
import type { EmailPushFrame } from "./email-push";
import { EventSourceConnection, pingInterval } from "./eventsource";
import {
  filterAccounts,
  filterChanged,
  mergeLatest,
  reachOf,
  splitState,
  withinScope,
} from "./state";
import type { Changed, StateFrame } from "./state";
import { PUSH_SCHEMA_VERSION, PushStore } from "./store";
import type { PushJob } from "./store";
import { PushSubscriptions, subscriptionExpired } from "./subscriptions";
import type { EmailPushConfig, Subscription } from "./subscriptions";
import { importVapidKeys, postPush } from "./web-push";

const HOUR = 3_600_000;
/**
 * Request frames the hub runs at once across all of a User's sockets, and how many more may wait
 * for one to finish. Each running Request may hold up to the response budget; a waiting one holds
 * only its text, at most `maxSizeRequest`.
 */
const MAX_RUNNING_REQUESTS = 2;
const WAITING_REQUESTS = 2;
/** A frame up to this size is parsed on arrival, to tell push enable and disable from a Request. */
const PEEK_FRAME = 1_048_576;
const DAY = 86_400_000;
/**
 * How long the hub trusts its caller snapshot and server settings: the edge caches' 60 s (ADR 0002).
 * A Grant revocation drops the Account at once through `dropAccount`.
 */
const CACHE_MS = 60_000;
/** Account register/unregister and state calls run at most this many at a time. */
const ACCOUNT_CONCURRENCY = 4;
const POST_RETRY_DELAYS = [60_000, 300_000, 1_800_000];
/**
 * Delivered Email ids an Account's email push holds while a round is due, and EmailPush posts one
 * subscription queues; past these the oldest ids, and the newest posts, are dropped. The
 * EmailDelivery StateChange still reaches the subscription.
 */
const MAX_PENDING_EMAILS = 256;
const MAX_EMAIL_PUSH_JOBS = 8;
/**
 * The tag of an IMAP session's watcher (`/imap/watch`, ADR 0034): counted against
 * `imap.maxConnections`, apart from JMAP push's sockets and streams, and told only which Mailboxes
 * changed.
 */
const IMAP_TAG = "imap";

/** A queued post: a StateChange, or an EmailPush (draft-ietf-jmap-emailpush-03 §3). */
type QueuedPayload = StateFrame | EmailPushFrame;

/** One EmailPushConfig's question to the Account: its filter and properties. */
const keyOf = (query: EmailPushQuery): string =>
  JSON.stringify([query.filter, query.properties]);

/** The verified subscriptions that ask email push of an Account, each with its config there. */
const wantingEmailPush = (
  subscriptions: readonly Subscription[],
  accountId: string
): { config: EmailPushConfig; sub: Subscription }[] =>
  subscriptions.flatMap((sub) => {
    const config = sub.verified ? sub.emailPush?.[accountId] : undefined;
    return config ? [{ config, sub }] : [];
  });

const isEmailPushJob = (job: PushJob): boolean =>
  (JSON.parse(job.payload) as QueuedPayload)["@type"] === "EmailPush";

/** 30 s doubling per consecutive failure, capped at one hour. */
const failureBackoff = (failures: number): number =>
  Math.min(HOUR, 30_000 * 2 ** Math.min(Math.max(0, failures - 1), 7));

/** Optional `version_metadata` binding; without it a deploy cannot be detected on wake. */
const workerVersion = (env: Env): string | undefined =>
  env.CF_VERSION_METADATA?.id;

/** A change of Worker version or hub schema forces re-registration with every Account. */
const registrationStamp = (env: Env): string =>
  `${PUSH_SCHEMA_VERSION}:${workerVersion(env) ?? ""}`;

/** How long a delivery round waits on the Directory before it fails and leaves the change to the alarm. */
const REVALIDATION_TIMEOUT_MS = 10_000;
/** How long an email push round waits on an Account before it counts a failure and moves on. */
const EMAIL_PUSH_TIMEOUT_MS = 10_000;

/** The `pushPosts` point of one post, by how far it got and the push service's status. */
const pushPostPoint = (
  stage: "directory" | "vapid" | "posted",
  status: number
): MetricPoint => {
  if (stage !== "posted") {
    return { metric: "pushPosts", outcome: "notPosted", reason: stage };
  }
  const reason = status === 0 ? "error" : `${Math.floor(status / 100)}xx`;
  if (status >= 200 && status < 300) {
    return { metric: "pushPosts", outcome: "delivered", reason };
  }
  return {
    metric: "pushPosts",
    outcome: status === 404 || status === 410 ? "gone" : "failed",
    reason,
  };
};

const TIMED_OUT = Symbol("timed out");

/** Runs `run` over `items` with at most `limit` in flight. */
const eachLimit = async <T>(
  items: readonly T[],
  limit: number,
  run: (item: T) => Promise<void>
): Promise<void> => {
  let next = 0;
  const worker = async (): Promise<void> => {
    while (next < items.length) {
      const item = items[next] as T;
      next += 1;
      await run(item);
    }
  };
  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, worker)
  );
};
/** `personalAccountId` when present, kept out when absent, as an exact optional property needs. */
const personalAccount = (source: {
  personalAccountId?: string | undefined;
}): { personalAccountId?: string } =>
  source.personalAccountId === undefined
    ? {}
    : { personalAccountId: source.personalAccountId };

/** The Accounts a caller reaches by Object shares, as a field, left out when there are none. */
const sharesField = (source: {
  shares?: PushCaller["shares"] | undefined;
}): Pick<PushCaller, "shares"> =>
  source.shares === undefined ? {} : { shares: source.shares };

/** How to reach each Account, as a field: zod's optional members carry undefined, these do not. */
const objectsField = (
  objects:
    | Record<
        string,
        {
          generation?: number | undefined;
          hint?: AccountObject["hint"] | undefined;
          unplaced?: true | undefined;
        }
      >
    | undefined
): Pick<PushCaller, "objects"> =>
  objects === undefined
    ? {}
    : {
        objects: Object.fromEntries(
          Object.entries(objects).map(
            ([id, { generation, hint, unplaced }]) => [
              id,
              {
                ...(generation === undefined ? {} : { generation }),
                ...(hint === undefined ? {} : { hint }),
                ...(unplaced === undefined ? {} : { unplaced }),
              },
            ]
          )
        ),
      };

/** An app password's scope (ADR 0056) as a field, left out when the credential has none. */
const scopeField = (source: {
  scope?: PushCaller["scope"] | undefined;
}): Pick<PushCaller, "scope"> =>
  source.scope === undefined ? {} : { scope: source.scope };

/** Keeps from `id`-keyed entries those not revoked. */
const unrevoked = <T>(
  entries: Record<string, T>,
  revoked: ReadonlySet<string>
): Record<string, T> =>
  Object.fromEntries(
    Object.entries(entries).filter(([id]) => !revoked.has(id))
  );

/** A forwarded caller without the Accounts revoked since its credential was verified. */
const withoutRevoked = (
  caller: CallerSnapshot,
  revoked: ReadonlySet<string>
): CallerSnapshot => ({
  ...caller,
  roles: unrevoked(caller.roles, revoked),
  ...sharesField({
    shares:
      caller.shares === undefined
        ? undefined
        : unrevoked(caller.shares, revoked),
  }),
});

/**
 * The caller HTTP forwarded with the context, or null. A caller without `personalAccountId`
 * (a scope that leaves the Personal Account out, ADR 0056) cannot tell the Account it owns, so it is read again from
 * the Directory (ADR 0015, docs/adr/0015-per-user-mailbox-state-and-buffered-limits.md).
 */
const forwardedCaller = (ctx: PushContext): CallerSnapshot | null =>
  ctx.roles &&
  typeof ctx.sessionState === "string" &&
  ctx.personalAccountId !== undefined
    ? {
        at: Date.now(),
        personalAccountId: ctx.personalAccountId,
        roles: ctx.roles,
        sessionState: ctx.sessionState,
        ...(ctx.objects === undefined ? {} : { objects: ctx.objects }),
        ...sharesField(ctx),
        ...scopeField(ctx),
      }
    : null;

/** Whether a caller still waits for an Account's first use. */
const awaitsPlacement = (caller: Pick<PushCaller, "objects">): boolean =>
  Object.values(caller.objects ?? {}).some((object) => object.unplaced);

/** A caller's `objects` as a field, left out when every Account is at its defaults. */
const nonEmptyObjects = (
  objects: PushCaller["objects"]
): Pick<PushCaller, "objects"> =>
  objects === undefined || Object.keys(objects).length === 0 ? {} : { objects };

/** The `objects` the hub holds, and their age while one of them still waits for its first use. */
const heldObjects = (
  placed: CallerSnapshot | undefined
): Pick<CallerSnapshot, "objects"> & { at?: number } =>
  placed === undefined
    ? {}
    : {
        ...(awaitsPlacement(placed) ? { at: placed.at } : {}),
        ...nonEmptyObjects(placed.objects),
      };

/** A caller's identity as a field, left out when the Directory has not told it. */
const identityField = (
  caller: Pick<PushCaller, "identity">
): Pick<PushCaller, "identity"> =>
  caller.identity === undefined ? {} : { identity: caller.identity };

/**
 * A caller HTTP forwarded, with what only the hub holds of it. A method call forwards no `objects`
 * (the edge's cached caller can lag a placement by 60 s), so those the hub holds are kept, and with
 * an Account still unplaced among them their age too, so the cache turns and the Directory is asked.
 * The identity read for the credential is kept while the Session state it was read under stands.
 */
const carried = (
  forwarded: CallerSnapshot,
  held: CallerSnapshot | undefined,
  placed: CallerSnapshot | undefined
): CallerSnapshot => {
  const { objects: sent, ...rest } = forwarded;
  return {
    ...rest,
    ...(sent === undefined ? heldObjects(placed) : nonEmptyObjects(sent)),
    ...(held?.sessionState === forwarded.sessionState
      ? identityField(held)
      : {}),
  };
};

/** Takes a revoked Account out of a cached caller, in place. */
const forgetAccount = (caller: CallerSnapshot, accountId: string): void => {
  Reflect.deleteProperty(caller.roles, accountId);
  Reflect.deleteProperty(caller.shares ?? {}, accountId);
  Reflect.deleteProperty(caller.identity?.accounts ?? {}, accountId);
};

/** A credential's caller as the User's own: no credential's kind or label is the User's. */
const userWide = (caller: CallerSnapshot): CallerSnapshot => {
  if (caller.identity === undefined) {
    return caller;
  }
  const { credentialLabel: _label, ...identity } = caller.identity;
  return { ...caller, identity: { ...identity, kind: "sessionToken" } };
};

/**
 * How the hub reaches an Account, or null for one with no object yet: the hub is no first use, so
 * it neither registers with it nor reads its state until a first use has placed it.
 */
const objectFor = (
  caller: Pick<PushCaller, "objects"> | null | undefined,
  id: string
): AccountObject | null => {
  const object = caller?.objects?.[id] ?? {};

  return object.unplaced === true ? null : object;
};

/** How the hub reaches an Account it registers with or leaves: never one with no object yet. */
const reach = (
  caller: Pick<PushCaller, "objects"> | null | undefined,
  id: string
): AccountObject => objectFor(caller, id) ?? {};

/**
 * The Roles the hub registers for, and the Accounts that wait: one with no object yet is left
 * until a first use places it.
 */
const registrable = (
  caller: PushCaller | null
): { desired: Record<string, Role | null>; unplaced: string[] } => {
  const roles = caller ? reachOf(caller) : {};
  const unplaced = Object.keys(roles).filter(
    (id) => objectFor(caller, id) === null
  );
  return {
    desired: Object.fromEntries(
      Object.entries(roles).filter(([id]) => !unplaced.includes(id))
    ),
    unplaced,
  };
};

/** An Account still waiting for its first use is looked at again once the caller cache turns. */
const waitForPlacement = (unplaced: readonly string[]): number =>
  unplaced.length > 0 ? Date.now() + CACHE_MS : 0;

/** A cached caller younger than the cache period that knows the User's Personal Account. */
const usable = (cached: CallerSnapshot | undefined): cached is CallerSnapshot =>
  cached?.personalAccountId !== undefined && Date.now() - cached.at < CACHE_MS;

const contextSchema = z.object({
  credentialId: z.string().min(1).max(256).optional(),
  marker: z.string(),
  objects: z
    .record(
      z.string(),
      z.object({
        generation: z.number().int().nonnegative().optional(),
        hint: z
          .enum([
            "wnam",
            "enam",
            "sam",
            "weur",
            "eeur",
            "apac",
            "apac-ne",
            "apac-se",
            "oc",
            "afr",
            "me",
          ])
          .optional(),
        unplaced: z.literal(true).optional(),
      })
    )
    .optional(),
  personalAccountId: z.string().min(1).max(128).optional(),
  requestId: z.string(),
  role: z.enum(["reader", "member", "admin"]).nullable(),
  roles: z.record(z.string(), z.enum(["reader", "member", "admin"])).optional(),
  scope: z
    .object({
      accountIds: z.array(z.string()).nullable(),
      allow: z.array(z.enum(PERMISSIONS)).nullable(),
      readOnly: z.boolean(),
    })
    .optional(),
  sessionState: z.string().optional(),
  shares: z
    .record(
      z.string(),
      z.object({ kinds: z.array(z.string()), subscribed: z.boolean() })
    )
    .optional(),
  userId: z.string().min(1).max(128),
});

/**
 * The context a connection opens with. zod's optional properties include undefined; spreading only
 * the present fields keeps the RPC exact.
 */
const connectionContext = (
  data: z.infer<typeof contextSchema>
): PushContext => ({
  ...internalContext(data.marker, data.requestId, data.userId, data.role),
  ...(data.roles ? { roles: data.roles } : {}),
  // The edge placed the caller's Accounts before it forwarded the connection, so these are
  // current, none included; a method call's are not sent, and the hub keeps those it holds.
  ...objectsField(data.objects ?? {}),
  ...sharesField(data),
  ...(data.sessionState === undefined
    ? {}
    : { sessionState: data.sessionState }),
  ...personalAccount(data),
  ...scopeField(data),
  ...(data.credentialId ? { credentialId: data.credentialId } : {}),
});

const pushEnable = z.object({
  "@type": z.literal("WebSocketPushEnable"),
  dataTypes: z.array(z.string().max(256)).max(32).nullable(),
  pushState: z.string().optional(),
});
interface CallerSnapshot extends PushCaller {
  at: number;
}
/** Lives for one drain only, so rotation and failed lookups are retried by the next batch. */
interface PostBatch {
  vapid?: ReturnType<PushDirectoryRpc["vapid"]>;
  signingKeys?: ReturnType<typeof importVapidKeys>;
}
interface SocketState {
  opened: number;
  userId: string;
  credentialId?: string;
  /** The only Accounts the socket's app password reaches, when its scope names them (ADR 0056). */
  accountIds?: string[];
  types: string[] | null;
  pushEnabled: boolean;
  pushState: string;
  pushVersion?: number;
}
const positiveSetting = (
  settings: Record<string, unknown>,
  key: string,
  fallback: number
): number => {
  const value = settings[key];
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0
    ? value
    : fallback;
};

interface Connection {
  close: () => void;
  opened: number;
}

/** A hibernatable socket as a connection the caps count, closed past them with 1008. */
const socketOf = (socket: WebSocket): Connection => ({
  close: () => socket.close(1008, "Connection limit"),
  opened: (socket.deserializeAttachment() as { opened: number }).opened,
});

/** Closes the oldest of `connections` past `limit`. */
const closeOldest = (connections: Connection[], limit: number): void => {
  for (const connection of connections
    .toSorted((a, b) => a.opened - b.opened)
    .slice(0, Math.max(0, connections.length - limit))) {
    connection.close();
  }
};

/** One hub per User. SQLite owns subscriptions, registration leases and the post outbox. */
export class PushHub extends DurableObject<Env> implements PushMethodsRpc {
  private readonly store: PushStore;
  private ready = false;
  private readonly streams = new Map<string, EventSourceConnection>();
  private readonly openingStreams = new Map<string, Changed>();
  private readonly latest: Changed = {};
  private readonly credentialCallers = new Map<string, CallerSnapshot>();
  /** Request frames running now, across every socket. */
  private runningRequests = 0;
  /** Request frames waiting for one of those to finish, in arrival order. */
  private waitingRequests: {
    socket: WebSocket;
    resolve: (slot: "run" | "closed") => void;
  }[] = [];
  private caller: CallerSnapshot | undefined;
  private userId: string | undefined;
  private settings: Record<string, unknown> = {};
  private settingsAt = 0;
  private registrationRun: Promise<void> = Promise.resolve();
  private posts: Promise<void> | null = null;
  private delivery: Promise<void> | null = null;
  /** Email push rounds, in order; each settles within `EMAIL_PUSH_TIMEOUT_MS` of its Account calls. */
  private emailPushing: Promise<void> = Promise.resolve();
  /**
   * Whether `pendingEmails` may hold ids: set by `stateChange` when it keeps some, and on wake, so a
   * round reads the set only then.
   */
  private emailsPending = true;
  /** A field so tests can shorten it. */
  private revalidationTimeoutMs = REVALIDATION_TIMEOUT_MS;
  /** A field so tests can shorten it. */
  private emailPushTimeoutMs = EMAIL_PUSH_TIMEOUT_MS;
  /** Subscription id to the id of the job whose POST is in flight. */
  private readonly activePosts = new Map<string, string>();
  private rolesGeneration = 0;
  /** The `rolesGeneration` the latest reconcile started from. */
  private reconciledGeneration = 0;
  private revoked = new Set<string>();

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.store = new PushStore(ctx.storage);
    ctx.blockConcurrencyWhile(async () => {
      try {
        this.store.migrate();
        this.userId = this.store.meta<string>("userId");
        this.caller = this.store.meta<CallerSnapshot>("caller");
        this.revoked = new Set(this.store.meta<string[]>("revoked"));
        this.ready = true;
        ctx.setWebSocketAutoResponse(
          new WebSocketRequestResponsePair("ping", "pong")
        );
        const stamp = registrationStamp(env);
        if (this.store.meta<string>("registrationStamp") !== stamp) {
          this.store.setMeta("registrationStamp", stamp);
          if (this.userId) {
            // A deploy or schema change: re-register once. An ordinary wake does not.
            this.store.setMeta("registeredAt", 0);
            await ctx.storage.setAlarm(Date.now() + 1);
          }
        }
      } catch {
        this.ready = false;
        console.error(
          JSON.stringify({
            outcome: "pushMigrationFailed",
            requestId: "migration",
          })
        );
      }
    });
  }

  private guard(ctx: InternalContext): void {
    if (
      !ctx ||
      !this.env.INTERNAL_MARKER ||
      ctx.marker !== this.env.INTERNAL_MARKER
    ) {
      throw new Error("Invalid internal marker");
    }
    if (!this.ready) {
      throw new Error("PushHub unavailable: schema migration failed");
    }
  }

  private context(credentialId?: string): PushContext {
    return {
      ...internalContext(
        this.env.INTERNAL_MARKER,
        crypto.randomUUID(),
        this.userId ?? null
      ),
      ...(credentialId ? { credentialId } : {}),
    };
  }

  private bindUser(ctx: PushContext): void {
    if (!ctx.userId || (this.userId && this.userId !== ctx.userId)) {
      throw new Error("PushHub caller mismatch");
    }
    this.userId = ctx.userId;
    this.store.setMeta("userId", ctx.userId);
  }

  /**
   * Keeps a resolved caller for its credential, and as the hub's User-wide caller unless it is a
   * scoped app password's (ADR 0056): `this.caller` is the User's whole reach, which the hub
   * registers with and every connection is cut from.
   */
  private keepCaller(
    caller: CallerSnapshot,
    credentialId: string | undefined
  ): CallerSnapshot {
    if (caller.scope === undefined) {
      this.caller = userWide(caller);
      this.store.setMeta("caller", this.caller);
    }
    if (credentialId) {
      this.credentialCallers.set(credentialId, caller);
    }
    return caller;
  }

  /** Keeps a caller HTTP forwarded, with the `objects` and identity the hub holds for it. */
  private keepForwarded(
    forwarded: CallerSnapshot,
    cached: CallerSnapshot | undefined,
    credentialId: string | undefined
  ): CallerSnapshot {
    return this.keepCaller(
      carried(
        withoutRevoked(forwarded, this.revoked),
        cached,
        this.caller ?? cached
      ),
      credentialId
    );
  }

  /**
   * The caller's roles, from the forwarded `PushContext` when HTTP supplied them, else from the
   * Directory under the 60-second cache. `fresh` bypasses the cache (hourly revalidation).
   */
  private async resolveCaller(
    ctx: PushContext,
    fresh = false
  ): Promise<CallerSnapshot | null> {
    this.bindUser(ctx);
    const forwarded = fresh ? null : forwardedCaller(ctx);
    const cached = ctx.credentialId
      ? this.credentialCallers.get(ctx.credentialId)
      : this.caller;
    if (forwarded) {
      return this.keepForwarded(forwarded, cached, ctx.credentialId);
    }
    if (!fresh && usable(cached)) {
      return cached;
    }
    const generation = this.rolesGeneration;
    const caller = await directory(this.env).resolvePushCaller(
      ctx,
      ctx.credentialId
    );
    if (generation !== this.rolesGeneration) {
      return this.resolveCaller(ctx, fresh);
    }
    if (!caller) {
      if (ctx.credentialId) {
        this.credentialCallers.delete(ctx.credentialId);
      }
      return null;
    }
    const snapshot = { ...caller, at: Date.now() };
    // Only an authoritative Directory lookup can clear a revocation fence after a new Grant.
    for (const id of Object.keys(reachOf(snapshot))) {
      this.revoked.delete(id);
    }
    this.store.setMeta("revoked", [...this.revoked]);
    return this.keepCaller(snapshot, ctx.credentialId);
  }

  /**
   * A connecting caller, with its scope on the context the connection opens with. A scoped
   * connection is cut from the User's whole reach, so that is resolved too while it is stale.
   */
  private async connectingContext(
    ctx: PushContext
  ): Promise<PushContext | null> {
    const caller = await this.resolveCaller(ctx);
    // A send-only app password (ADR 0065) reaches SMTP alone; the edge refuses it first.
    if (!caller || sendOnly(caller.scope?.allow)) {
      return null;
    }
    if (caller.scope === undefined) {
      return ctx;
    }
    if (!usable(this.caller)) {
      await this.resolveCaller(this.context());
    }
    return { ...ctx, scope: caller.scope };
  }

  private async loadSettings(): Promise<void> {
    if (Date.now() - this.settingsAt >= CACHE_MS) {
      this.settings = await directory(this.env).serverSettings(this.context());
      this.settingsAt = Date.now();
    }
  }

  override async fetch(request: Request): Promise<Response> {
    let decoded: unknown;
    try {
      decoded = JSON.parse(request.headers.get(INTERNAL_HEADER) ?? "null");
    } catch {
      return new Response("Forbidden", { status: 403 });
    }
    const parsed = contextSchema.safeParse(decoded);
    if (
      !parsed.success ||
      !this.env.INTERNAL_MARKER ||
      parsed.data.marker !== this.env.INTERNAL_MARKER
    ) {
      return new Response("Forbidden", { status: 403 });
    }
    if (!this.ready) {
      return new Response("PushHub unavailable", { status: 503 });
    }
    const url = new URL(request.url);
    if (
      request.method !== "GET" ||
      !["/jmap/eventsource", "/jmap/ws", "/imap/watch"].includes(url.pathname)
    ) {
      return new Response("Not found", { status: 404 });
    }
    const ctx = connectionContext(parsed.data);
    try {
      const connecting = await this.connectingContext(ctx);
      if (!connecting) {
        return new Response("Forbidden", { status: 403 });
      }
      await this.loadSettings();
      return await this.open(url, request, connecting);
    } catch {
      console.error(
        JSON.stringify({
          outcome: "pushConnectFailed",
          requestId: ctx.requestId,
        })
      );
      return new Response("PushHub unavailable", { status: 503 });
    }
  }

  /** The connection a path opens: an IMAP watcher, a JMAP WebSocket or an EventSource stream. */
  private open(
    url: URL,
    request: Request,
    ctx: PushContext
  ): Promise<Response> {
    if (url.pathname === "/imap/watch") {
      return this.openWatch(request, ctx);
    }
    return url.pathname === "/jmap/ws"
      ? this.openSocket(request, ctx)
      : this.openStream(url, ctx);
  }

  /** The open JMAP push sockets: every socket but the IMAP watchers. */
  private sockets(): WebSocket[] {
    return this.ctx
      .getWebSockets()
      .filter(
        (socket) =>
          socket.readyState === WebSocket.OPEN && !this.isWatcher(socket)
      );
  }

  /** The open IMAP watchers. */
  private watchers(): WebSocket[] {
    return this.ctx
      .getWebSockets(IMAP_TAG)
      .filter((socket) => socket.readyState === WebSocket.OPEN);
  }

  private isWatcher(socket: WebSocket): boolean {
    return this.ctx.getTags(socket).includes(IMAP_TAG);
  }

  /**
   * Closes the oldest connections past each cap: JMAP sockets and streams against
   * `push.maxConnections`, IMAP watchers against `imap.maxConnections`, so neither kind evicts
   * the other.
   */
  private enforceLimit(): void {
    closeOldest(
      [
        ...[...this.streams.values()].map((stream) => ({
          close: () => stream.close(),
          opened: stream.opened,
        })),
        ...this.sockets().map(socketOf),
      ],
      positiveSetting(this.settings, "push.maxConnections", 16)
    );
    closeOldest(
      this.watchers().map(socketOf),
      positiveSetting(this.settings, "imap.maxConnections", 24)
    );
  }

  private async fullState(ctx: PushContext): Promise<StateFrame> {
    const caller = await this.resolveCaller(this.context(ctx.credentialId));
    const changed: Changed = {};
    if (caller) {
      // An unavailable Account is left out of the snapshot; its next change still reaches the client.
      await eachLimit(
        Object.entries(reachOf(caller)),
        ACCOUNT_CONCURRENCY,
        async ([id, role]) => {
          const object = objectFor(caller, id);
          if (object === null) {
            return;
          }
          try {
            // The owner's Mailbox state differs from other Users' (ADR 0015).
            const { via: _via, ...withoutUse } = ctx;
            const state = await account(this.env, id, object).currentState({
              ...withoutUse,
              ownsAccount: id === caller.personalAccountId,
              role,
            });
            if (this.caller && Object.hasOwn(reachOf(this.caller), id)) {
              changed[id] = state.changed;
            }
          } catch {
            this.metrics.count({
              accountId: id,
              metric: "pushAccountFailures",
              outcome: "currentState",
            });
            console.error(
              JSON.stringify({
                accountId: id,
                outcome: "pushCurrentStateFailed",
                requestId: ctx.requestId,
              })
            );
          }
        }
      );
    }
    mergeLatest(changed, this.latest);
    // `latest` holds every Account of the User's: a scoped caller sees only its own (ADR 0056).
    return {
      "@type": "StateChange",
      changed: filterAccounts(
        changed,
        withinScope(
          this.caller ? reachOf(this.caller) : {},
          ctx.scope?.accountIds
        )
      ),
      pushState: this.store.nextState(),
    };
  }

  private async openStream(url: URL, ctx: PushContext): Promise<Response> {
    const rawTypes = url.searchParams.get("types") ?? "*";
    const closeAfter = url.searchParams.get("closeafter") || "no";
    const ping = url.searchParams.get("ping") || "30";
    if (
      !["no", "state"].includes(closeAfter) ||
      !/^\d+$/u.test(ping) ||
      !Number.isSafeInteger(Number(ping))
    ) {
      return new Response("Invalid EventSource parameters", { status: 400 });
    }
    const types =
      rawTypes === "*" || rawTypes === "" ? null : rawTypes.split(",");
    const interval = pingInterval(
      Number(ping),
      positiveSetting(this.settings, "push.minPingSeconds", 30)
    );
    const id = crypto.randomUUID();
    const stream = new EventSourceConnection(
      id,
      Date.now(),
      types,
      closeAfter === "state",
      interval,
      () =>
        withinScope(
          this.caller ? reachOf(this.caller) : {},
          ctx.scope?.accountIds
        ),
      () => {
        this.streams.delete(id);
        this.openingStreams.delete(id);
        this.background(this.reconcile());
      },
      ctx.credentialId
    );
    this.streams.set(id, stream);
    this.openingStreams.set(id, {});
    this.enforceLimit();
    await this.reconcileForConnect(ctx.requestId);
    try {
      const frame = await this.fullState(ctx);
      const buffered = this.openingStreams.get(id) ?? {};
      mergeLatest(frame.changed, buffered);
      this.openingStreams.delete(id);
      // Changes that raced the snapshot make it count as an incremental state for closeafter.
      stream.send(frame, Object.keys(buffered).length === 0);
    } catch (error) {
      stream.close();
      throw error;
    }
    return new Response(stream.stream.readable, {
      headers: {
        "Cache-Control": "no-cache, no-transform",
        "Content-Type": "text/event-stream",
      },
    });
  }

  private async openSocket(
    request: Request,
    ctx: PushContext
  ): Promise<Response> {
    if (
      request.headers.get("upgrade")?.toLowerCase() !== "websocket" ||
      !request.headers
        .get("sec-websocket-protocol")
        ?.split(",")
        .map((value) => value.trim())
        .includes("jmap")
    ) {
      return new Response("JMAP WebSocket upgrade required", { status: 400 });
    }
    const pair = new WebSocketPair();
    const { 0: client, 1: server } = pair;
    const state: SocketState = {
      opened: Date.now(),
      pushEnabled: false,
      pushState: "0",
      types: null,
      userId: ctx.userId ?? "",
      ...(ctx.credentialId ? { credentialId: ctx.credentialId } : {}),
      ...(ctx.scope?.accountIds ? { accountIds: ctx.scope.accountIds } : {}),
    };
    server.serializeAttachment(state);
    // Eleven supported types exceed the ten-tag platform cap; exact filters live in the attachment.
    this.ctx.acceptWebSocket(server, [`user:${state.userId}`]);
    this.enforceLimit();
    await this.reconcileForConnect(ctx.requestId);
    return new Response(null, {
      headers: { "Sec-WebSocket-Protocol": "jmap" },
      status: 101,
      webSocket: client,
    });
  }

  /**
   * An IMAP session's watcher (ADR 0034): hibernatable, its pings answered by the
   * auto-response, and opening it registers the hub with every Account the User reaches, so a User
   * with no JMAP push hears changes too.
   */
  private async openWatch(
    request: Request,
    ctx: PushContext
  ): Promise<Response> {
    if (request.headers.get("upgrade")?.toLowerCase() !== "websocket") {
      return new Response("WebSocket upgrade required", { status: 400 });
    }
    const { 0: client, 1: server } = new WebSocketPair();
    server.serializeAttachment({ opened: Date.now() });
    this.ctx.acceptWebSocket(server, [IMAP_TAG]);
    this.enforceLimit();
    // Registered again even where the meta lists them: an Account drops a subscriber after three
    // failed posts without telling the hub, and a session must not wait a day to be heard.
    this.store.setMeta("registrationRetry", [
      ...new Set([
        ...(this.store.meta<string[]>("registrationRetry") ?? []),
        ...(this.store.meta<string[]>("registered") ?? []),
      ]),
    ]);
    await this.reconcileForConnect(ctx.requestId, server);
    return new Response(null, { status: 101, webSocket: client });
  }

  override async webSocketMessage(
    socket: WebSocket,
    message: string | ArrayBuffer
  ): Promise<void> {
    if (!this.readable(socket, message)) {
      return;
    }
    // A small frame is parsed on arrival, so a push enable or disable never waits and a refused
    // Request names its id. A larger one is taken for a Request and parsed only once it may run.
    let frame: Record<string, unknown> | undefined;
    if (message.length <= PEEK_FRAME) {
      frame = PushHub.frameOf(socket, message);
      if (!frame) {
        return;
      }
      if (frame["@type"] !== "Request") {
        await this.runFrame(socket, frame);
        return;
      }
    }
    let id = typeof frame?.id === "string" ? frame.id : undefined;
    if (this.runningRequests >= MAX_RUNNING_REQUESTS) {
      // A waiting frame holds only its text.
      frame = undefined;
    }
    const admitted = await this.requestSlot(socket);
    if (admitted === "refused") {
      PushHub.socketError(socket, "limit", id, {
        limit: "maxConcurrentRequests",
      });
      return;
    }
    if (admitted === "closed") {
      return;
    }
    try {
      frame ??= PushHub.frameOf(socket, message);
      if (frame) {
        id = typeof frame.id === "string" ? frame.id : undefined;
        await this.runFrame(socket, frame, id);
      }
    } finally {
      this.releaseSlot();
    }
  }

  /**
   * Whether a frame is JMAP text within the request size; any other is answered here. A watcher's
   * frames are never JMAP: it sends only pings, which the auto-response answers.
   */
  private readable(
    socket: WebSocket,
    message: string | ArrayBuffer
  ): message is string {
    if (this.isWatcher(socket)) {
      return false;
    }
    if (typeof message !== "string") {
      socket.close(1003, "Text frames required");
      return false;
    }
    if (utf8Length(message) > MAX_REQUEST) {
      PushHub.socketError(socket, "limit", undefined, {
        limit: "maxSizeRequest",
      });
      return false;
    }
    return true;
  }

  /**
   * Takes one of the hub's running Request slots, across every socket of the User: each running
   * Request may hold up to the response budget while it waits on an Account. With none free the
   * frame waits, first come first served, while fewer than `WAITING_REQUESTS` already do; past that
   * it is refused. A waiting frame whose socket closes is dropped.
   */
  private requestSlot(
    socket: WebSocket
  ): Promise<"run" | "refused" | "closed"> {
    if (this.runningRequests < MAX_RUNNING_REQUESTS) {
      this.runningRequests += 1;
      return Promise.resolve("run");
    }
    if (this.waitingRequests.length >= WAITING_REQUESTS) {
      return Promise.resolve("refused");
    }
    // oxlint-disable-next-line promise/avoid-new -- the waiter is settled later by releaseSlot or dropWaiting
    return new Promise((resolve) => {
      this.waitingRequests.push({ resolve, socket });
    });
  }

  /** Hands a finished Request's slot to the first frame still waiting on an open socket. */
  private releaseSlot(): void {
    this.runningRequests -= 1;
    while (this.waitingRequests.length > 0) {
      const next = this.waitingRequests.shift();
      if (next?.socket.readyState === WebSocket.OPEN) {
        this.runningRequests += 1;
        next.resolve("run");
        return;
      }
      next?.resolve("closed");
    }
  }

  /** Drops the frames a closed socket left waiting. */
  private dropWaiting(socket: WebSocket): void {
    const kept: typeof this.waitingRequests = [];
    for (const waiting of this.waitingRequests) {
      if (waiting.socket === socket) {
        waiting.resolve("closed");
      } else {
        kept.push(waiting);
      }
    }
    this.waitingRequests = kept;
  }

  /** Parses a frame's text, once its shape is within bounds; answers the socket and returns nothing when it is not an object. */
  private static frameOf(
    socket: WebSocket,
    message: string
  ): Record<string, unknown> | undefined {
    const parsed = parseJson(message);
    if (parsed.isErr()) {
      PushHub.socketProblem(socket, parsed.error);
      return undefined;
    }
    if (
      !parsed.value ||
      typeof parsed.value !== "object" ||
      Array.isArray(parsed.value)
    ) {
      PushHub.socketError(socket, "notRequest");
      return undefined;
    }
    return parsed.value as Record<string, unknown>;
  }

  /** Runs one parsed frame for the socket's caller; a failure inside the hub is answered 503. */
  private async runFrame(
    socket: WebSocket,
    frame: Record<string, unknown>,
    id = typeof frame.id === "string" ? frame.id : undefined
  ): Promise<void> {
    const state = socket.deserializeAttachment() as SocketState;
    const ctx = this.context(state.credentialId);
    try {
      const caller = await this.resolveCaller(ctx);
      if (!caller) {
        socket.close(1008, "Credentials expired");
        return;
      }
      await this.handleFrame(socket, frame, ctx, caller, state, id);
    } catch {
      // RFC 8620 has no request-level server-failure type; `limit` with 503 tells the client the
      // request was not processed and may be retried later.
      PushHub.socketError(socket, "limit", id, {
        detail: "The request could not be processed now; retry later",
        limit: "maxConcurrentRequests",
        status: 503,
      });
    }
  }

  private async handleFrame(
    socket: WebSocket,
    frame: Record<string, unknown>,
    ctx: PushContext,
    caller: PushCaller,
    state: SocketState,
    id: string | undefined
  ): Promise<void> {
    if (frame["@type"] === "WebSocketPushDisable") {
      state.pushEnabled = false;
      state.pushVersion = (state.pushVersion ?? 0) + 1;
      socket.serializeAttachment(state);
    } else if (frame["@type"] === "WebSocketPushEnable") {
      const enabled = pushEnable.safeParse(frame);
      if (!enabled.success) {
        PushHub.socketError(socket, "notRequest", id);
        return;
      }
      state.types = enabled.data.dataTypes;
      state.pushEnabled = false;
      state.pushVersion = (state.pushVersion ?? 0) + 1;
      // A hibernatable socket's attachment is capped at 16 KiB (ADR 0008); a `dataTypes` list that
      // would pass it is refused rather than lost.
      if (new TextEncoder().encode(JSON.stringify(state)).length >= 16_384) {
        PushHub.socketError(socket, "notRequest", id);
        return;
      }
      socket.serializeAttachment(state);
      const full = await this.fullState(ctx);
      const current = socket.deserializeAttachment() as SocketState;
      if (current.pushVersion === state.pushVersion) {
        mergeLatest(full.changed, this.latest);
        state.pushEnabled = true;
        socket.serializeAttachment(state);
        this.sendSocket(socket, full);
      }
    } else if (
      frame["@type"] === "Request" &&
      (frame.id === undefined || typeof frame.id === "string")
    ) {
      await this.runRequest(socket, frame, ctx, caller, id);
    } else {
      PushHub.socketError(socket, "notRequest", id);
    }
  }

  /**
   * Runs a Request frame and answers it. A caller HTTP forwarded says what the User reaches but not
   * who they are, so it is read from the Directory first.
   */
  private async runRequest(
    socket: WebSocket,
    frame: Record<string, unknown>,
    ctx: PushContext,
    caller: PushCaller,
    id: string | undefined
  ): Promise<void> {
    const known =
      caller.identity === undefined
        ? await this.resolveCaller(ctx, true)
        : caller;
    const identity = known?.identity;
    if (!(known && identity)) {
      socket.close(1008, "Credentials expired");
      return;
    }
    const result = await dispatchPushRequest(
      frame,
      this.env,
      ctx,
      { ...known, identity },
      (name, args, emailPush) => this.pushMethod(ctx, name, args, emailPush)
    );
    const requestId = id === undefined ? {} : { requestId: id };
    socket.send(
      JSON.stringify(
        result.isOk()
          ? { ...result.value, "@type": "Response", ...requestId }
          : { ...result.error, "@type": "RequestError", ...requestId }
      )
    );
  }

  /** A request-level problem as an RFC 8887 `RequestError`, with no `requestId`: the frame did not parse. */
  private static socketProblem(
    socket: WebSocket,
    problem: RequestProblem
  ): void {
    if (socket.readyState === WebSocket.OPEN) {
      socket.send(JSON.stringify({ "@type": "RequestError", ...problem }));
    }
  }

  /** RFC 8887 `RequestError`: an RFC 7807 problem with an RFC 8620 request-level type. */
  private static socketError(
    socket: WebSocket,
    type: "limit" | "notJSON" | "notRequest",
    id?: string,
    extra: Record<string, unknown> = {}
  ): void {
    if (socket.readyState === WebSocket.OPEN) {
      socket.send(
        JSON.stringify({
          "@type": "RequestError",
          status: 400,
          type: `urn:ietf:params:jmap:error:${type}`,
          ...extra,
          ...(id === undefined ? {} : { requestId: id }),
        })
      );
    }
  }

  private sendSocket(socket: WebSocket, frame: StateFrame): void {
    const state = socket.deserializeAttachment() as SocketState;
    if (!state.pushEnabled) {
      return;
    }
    const changed = filterChanged(
      frame.changed,
      withinScope(this.caller ? reachOf(this.caller) : {}, state.accountIds),
      state.types
    );
    if (Object.keys(changed).length === 0) {
      return;
    }
    try {
      socket.send(JSON.stringify({ ...frame, changed }));
      state.pushState = frame.pushState;
      socket.serializeAttachment(state);
    } catch {
      socket.close(1011, "Push delivery failed");
    }
  }

  override async webSocketClose(
    socket: WebSocket,
    code: number
  ): Promise<void> {
    socket.close([1005, 1006, 1015].includes(code) ? 1000 : code);
    this.dropWaiting(socket);
    await this.reconcileForConnect("websocket-close");
  }
  override async webSocketError(socket: WebSocket): Promise<void> {
    socket.close(1011, "WebSocket error");
    this.dropWaiting(socket);
    await this.reconcileForConnect("websocket-error");
  }

  private prune(): void {
    const now = Date.now();
    for (const sub of this.store.list()) {
      if (subscriptionExpired(sub, now)) {
        this.store.delete(sub.id);
      }
    }
  }

  /** `opening`: the IMAP watcher this reconcile opens for, which resyncs on its own (catchUp). */
  private reconcile(opening?: WebSocket): Promise<void> {
    const previous = this.registrationRun;
    const run = async (): Promise<void> => {
      try {
        await previous;
      } catch {
        /* A failed attempt must not poison later registration changes. */
      }
      await this.reconcileNow(opening);
    };
    this.registrationRun = run();
    return this.registrationRun;
  }

  /** Connection paths never fail because registration failed; the alarm retries it. */
  private async reconcileForConnect(
    requestId: string,
    opening?: WebSocket
  ): Promise<void> {
    try {
      await this.reconcile(opening);
    } catch {
      this.metrics.count({
        metric: "hubRegistrationFailures",
        outcome: "reconcile",
      });
      console.error(
        JSON.stringify({ outcome: "pushReconcileFailed", requestId })
      );
      await this.ctx.storage.setAlarm(Date.now() + CACHE_MS);
    }
  }

  /**
   * Brings Account registrations in line with the User's roles. Each Account is registered or
   * unregistered on its own, a few at a time; a failure is logged, counted and retried from the
   * alarm with backoff, and never blocks the others. Registered Accounts are re-registered daily or
   * after a deploy or schema change (`registeredAt` reset to 0 on wake).
   */
  private async reconcileNow(opening?: WebSocket): Promise<void> {
    this.reconciledGeneration = this.rolesGeneration;
    if (!this.userId || !this.ready) {
      return;
    }
    const { userId } = this;
    this.prune();
    const live =
      this.streams.size + this.sockets().length + this.watchers().length > 0 ||
      this.store.list().some((sub) => sub.verified);
    let caller = live ? await this.resolveCaller(this.context()) : null;
    // A caller the edge forwarded can predate an Account's first use by up to 60 s, as an IMAP
    // watch's does when the client logs in just after it: the Directory is asked before the
    // Account is left to wait for the cache to turn, or its changes reach no watcher meanwhile.
    if (caller !== null && awaitsPlacement(caller)) {
      caller = await this.resolveCaller(this.context(), true);
    }
    const { desired, unplaced } = registrable(caller);
    const registered = new Set(this.store.meta<string[]>("registered"));
    const retry = new Set(this.store.meta<string[]>("registrationRetry"));
    const expired =
      Date.now() - (this.store.meta<number>("registeredAt") ?? 0) >= DAY;
    let failures = 0;
    const failed = (id: string, action: "register" | "unregister"): void => {
      failures += 1;
      this.metrics.count({
        accountId: id,
        metric: "hubRegistrationFailures",
        outcome: action,
      });
      console.error(
        JSON.stringify({
          accountId: id,
          outcome:
            action === "register"
              ? "pushRegisterFailed"
              : "pushUnregisterFailed",
          requestId: "push-registration",
        })
      );
    };
    await eachLimit(
      [...registered].filter((id) => !Object.hasOwn(desired, id)),
      ACCOUNT_CONCURRENCY,
      async (id) => {
        try {
          await account(this.env, id, reach(caller, id)).unregisterHub(
            this.context(),
            userId
          );
          registered.delete(id);
          retry.delete(id);
          this.store.setMeta("registered", [...registered]);
          this.metrics.count({
            accountId: id,
            metric: "hubRegistrationsDropped",
            outcome: "unregistered",
          });
        } catch {
          failed(id, "unregister");
        }
      }
    );
    await eachLimit(
      Object.entries(desired).filter(
        ([id]) => expired || !registered.has(id) || retry.has(id)
      ),
      ACCOUNT_CONCURRENCY,
      async ([id, role]) => {
        try {
          const state = await account(
            this.env,
            id,
            reach(caller, id)
          ).registerHub(
            {
              ...this.context(),
              ownsAccount: id === caller?.personalAccountId,
              role,
              // A sharee's hub hears only what their shares show (ADR 0031).
              ...(role === null && caller?.personalAccountId !== undefined
                ? {
                    access: "shares" as const,
                    principalId: caller.personalAccountId,
                  }
                : {}),
            },
            userId
          );
          this.catchUp(id, state.changed, !registered.has(id), opening);
          registered.add(id);
          retry.delete(id);
          this.store.setMeta("registered", [...registered]);
        } catch {
          retry.add(id);
          failed(id, "register");
        }
      }
    );
    this.store.setMeta("registrationRetry", [
      ...new Set([
        ...[...retry].filter((id) => Object.hasOwn(desired, id)),
        ...this.retriesSinceReconcile(),
      ]),
    ]);
    if (expired) {
      this.store.setMeta("registeredAt", Date.now());
    }
    if (failures > 0) {
      const streak = (this.store.meta<number>("registrationFailures") ?? 0) + 1;
      this.store.setMeta("registrationFailures", streak);
      this.store.setMeta(
        "registrationRetryAt",
        Date.now() + failureBackoff(streak)
      );
    } else {
      this.store.setMeta("registrationFailures", 0);
      this.store.setMeta("registrationRetryAt", waitForPlacement(unplaced));
    }
    await this.armAlarm();
  }

  /**
   * Queues a registration's states for the types this hub has already sent for the Account, so a
   * state that moved while the hub was not registered, such as a new epoch after a restore, reaches
   * its clients; a state they already have moves nothing. An Account the hub has sent nothing for
   * since waking is skipped, so a daily re-registration does not wake every client. After an
   * eviction `latest` is empty, so a client can keep an old-epoch state until that type moves again
   * or the client reconnects. An Account registered anew (`added`) is told to the IMAP watchers
   * whatever was sent: one that opened before a late registration heard nothing meanwhile. The
   * watcher being opened is left out, as it resyncs once open.
   */
  private catchUp(
    accountId: string,
    changed: AccountStateChange["changed"],
    added: boolean,
    opening?: WebSocket
  ): void {
    if (added) {
      this.sendWatchers(accountId, changed, undefined, opening);
    }
    const sent = this.latest[accountId] ?? {};
    const known = Object.fromEntries(
      Object.entries(changed).filter(([type]) => Object.hasOwn(sent, type))
    );
    if (Object.keys(known).length === 0) {
      return;
    }
    const pending = this.store.meta<Changed>("pendingChanges") ?? {};
    mergeLatest(pending, { [accountId]: known });
    this.store.setMeta("pendingChanges", pending);
    // A state that moved unheard may be any Mailbox's.
    if (!added) {
      this.sendWatchers(accountId, known);
    }
    this.background(this.deliverChanges());
  }

  /** Now, while a drop or refresh is newer than the latest reconcile's start: it waits for another. */
  private reconcileDue(): number[] {
    return this.reconciledGeneration === this.rolesGeneration
      ? []
      : [Date.now()];
  }

  /**
   * The retry entries a refresh added while the reconcile ran, after it read them; none when no
   * drop or refresh came.
   */
  private retriesSinceReconcile(): string[] {
    return this.reconciledGeneration === this.rolesGeneration
      ? []
      : (this.store.meta<string[]>("registrationRetry") ?? []);
  }

  private async armAlarm(): Promise<void> {
    const times = this.reconcileDue();
    if ((this.store.meta<string[]>("registered") ?? []).length > 0) {
      times.push((this.store.meta<number>("registeredAt") ?? 0) + DAY);
    }
    const retryAt = this.store.meta<number>("registrationRetryAt") ?? 0;
    if (retryAt > 0) {
      times.push(retryAt);
    }
    if (
      Object.keys(this.store.meta<Changed>("pendingChanges") ?? {}).length > 0
    ) {
      const changesRetryAt = this.store.meta<number>("changesRetryAt") ?? 0;
      times.push(changesRetryAt > 0 ? changesRetryAt : Date.now() + CACHE_MS);
    }
    const subscriptions = this.store.list();
    for (const sub of subscriptions) {
      times.push(sub.expires);
      if (!sub.verified) {
        times.push(sub.createdAt + DAY);
      }
    }
    if (
      subscriptions.some((sub) => sub.verified) ||
      this.streams.size + this.sockets().length > 0
    ) {
      // Credentials are revalidated hourly; a due post revalidates its own on the way out. The
      // first connection was authenticated just now, so the hour starts there.
      let revalidatedAt = this.store.meta<number>("revalidatedAt");
      if (revalidatedAt === undefined) {
        revalidatedAt = Date.now();
        this.store.setMeta("revalidatedAt", revalidatedAt);
      }
      times.push(revalidatedAt + HOUR);
    }
    times.push(...this.store.heads().map((job) => job.due));
    await (times.length > 0
      ? this.ctx.storage.setAlarm(Math.max(Date.now() + 1, Math.min(...times)))
      : this.ctx.storage.deleteAlarm());
  }

  /**
   * Resolves every credential behind a live connection (and, with `subscriptions`, every verified
   * Web Push subscription) and closes or deletes what resolves to null. Lookups use the 60-second
   * cache unless `fresh`. Returns the number of lookups that failed; those keep their connections.
   */
  private async revalidate(
    fresh: boolean,
    subscriptions: boolean
  ): Promise<number> {
    const sockets = new Map<string, WebSocket[]>();
    for (const socket of this.sockets()) {
      const key =
        (socket.deserializeAttachment() as SocketState).credentialId ?? "";
      sockets.set(key, [...(sockets.get(key) ?? []), socket]);
    }
    const streams = new Map<string, EventSourceConnection[]>();
    for (const stream of this.streams.values()) {
      if (!this.openingStreams.has(stream.id)) {
        const key = stream.credentialId ?? "";
        streams.set(key, [...(streams.get(key) ?? []), stream]);
      }
    }
    const verified = subscriptions
      ? this.store.list().filter((sub) => sub.verified)
      : [];
    const keys = new Set([
      ...sockets.keys(),
      ...streams.keys(),
      ...verified.map((sub) => sub.credentialId),
    ]);
    const revoked = new Set<string>();
    let failures = 0;
    await eachLimit([...keys], ACCOUNT_CONCURRENCY, async (key) => {
      try {
        if (
          !(await this.resolveCaller(this.context(key || undefined), fresh))
        ) {
          revoked.add(key);
        }
      } catch {
        failures += 1;
        console.error(
          JSON.stringify({
            outcome: "pushRevalidateFailed",
            requestId: "push-revalidate",
          })
        );
      }
    });
    for (const key of revoked) {
      for (const socket of sockets.get(key) ?? []) {
        socket.close(1008, "Credentials revoked");
      }
      for (const stream of streams.get(key) ?? []) {
        stream.close();
      }
    }
    for (const sub of verified) {
      if (revoked.has(sub.credentialId)) {
        this.store.delete(sub.id);
      }
    }
    if (revoked.size > 0) {
      this.metrics.count({
        count: revoked.size,
        metric: "pushCredentialsRevoked",
        outcome: "revoked",
      });
    }
    return failures;
  }

  private get metrics(): Metrics {
    return metricsOf(this.env);
  }

  private background(promise: Promise<unknown>): void {
    this.ctx.waitUntil(this.observeBackground(promise));
  }

  private async observeBackground(promise: Promise<unknown>): Promise<void> {
    try {
      await promise;
    } catch {
      this.metrics.count({
        metric: "pushBackgroundFailures",
        outcome: "failure",
      });
      console.error(
        JSON.stringify({ outcome: "pushBackgroundFailed", requestId: "push" })
      );
      await this.armBy(Date.now() + CACHE_MS);
    }
  }

  /**
   * Sets the alarm to `at` unless one is already set no later, so a stream of state changes or
   * failed rounds cannot postpone a retry indefinitely.
   */
  private async armBy(at: number): Promise<void> {
    const current = await this.ctx.storage.getAlarm();
    if (current === null || current > at) {
      await this.ctx.storage.setAlarm(at);
    }
  }

  /**
   * Acknowledges as soon as the change is coalesced into the persisted pending set: the Account's
   * post must not wait on Directory revalidation, or a slow Directory makes it drop the hub. Fan-out
   * runs in the background, behind revalidation, so a revoked credential still receives nothing.
   */
  async stateChange(
    ctx: InternalContext,
    change: AccountStateChange
  ): Promise<void> {
    this.guard(ctx);
    if (!this.userId) {
      return;
    }
    const pending = this.store.meta<Changed>("pendingChanges") ?? {};
    mergeLatest(pending, { [change.accountId]: change.changed });
    this.store.setMeta("pendingChanges", pending);
    // IMAP watchers hear each change at once, apart from the JMAP round and its revalidation:
    // the hint carries no data, and each session checks its own credential.
    this.sendWatchers(change.accountId, change.changed, change.mailboxIds);
    // Only an Account some subscription asks email push of keeps its delivered ids; the set is
    // held in memory, so other deliveries read and write nothing more.
    if (
      change.delivered &&
      this.store.emailPushAccounts().has(change.accountId)
    ) {
      const emails =
        this.store.meta<Record<string, string[]>>("pendingEmails") ?? {};
      emails[change.accountId] = [
        ...(emails[change.accountId] ?? []),
        ...change.delivered,
      ].slice(-MAX_PENDING_EMAILS);
      this.store.setMeta("pendingEmails", emails);
      this.emailsPending = true;
    }
    // A safety net for an eviction or a failure mid-delivery; delivery re-arms from the full
    // schedule once it ends.
    await this.armBy(Date.now() + CACHE_MS);
    this.background(this.deliverChanges());
  }

  /** One delivery at a time; changes arriving meanwhile coalesce and are taken by its next round. */
  private deliverChanges(): Promise<void> {
    if (this.delivery) {
      return this.delivery;
    }
    const run = async (): Promise<void> => {
      try {
        await this.runDeliveries();
        this.store.setMeta("changesRetryAt", 0);
      } catch (error) {
        // A retry already scheduled stays: repeated failed rounds must not push it back.
        const now = Date.now();
        const scheduled = this.store.meta<number>("changesRetryAt") ?? 0;
        this.store.setMeta(
          "changesRetryAt",
          scheduled > now ? scheduled : now + CACHE_MS
        );
        throw error;
      } finally {
        this.delivery = null;
        await this.armAlarm();
      }
    };
    this.delivery = run();
    return this.delivery;
  }

  private async runDeliveries(): Promise<void> {
    while (
      Object.keys(this.store.meta<Changed>("pendingChanges") ?? {}).length > 0
    ) {
      // A credential revoked since its cache entry expired must not receive these changes. A hung
      // Directory fails the round after the timeout, and a credential whose lookup failed fails it
      // at once: the user-level roles say nothing about that credential, so the pending set stays
      // for the alarm's retry rather than reaching a connection that may be revoked.
      const caller = await raceTimer(
        (async () => {
          if ((await this.revalidate(false, false)) > 0) {
            throw new Error("push credential revalidation failed");
          }
          return this.resolveCaller(this.context());
        })(),
        this.revalidationTimeoutMs,
        TIMED_OUT
      );
      if (caller === TIMED_OUT) {
        throw new Error("Directory revalidation timed out");
      }
      // Taken after the awaits, so changes coalesced meanwhile ride this round too.
      const pending = this.store.meta<Changed>("pendingChanges") ?? {};
      this.store.setMeta("pendingChanges", {});
      const emails = this.takePendingEmails();
      if (!caller) {
        continue;
      }
      for (const [accountId, changed] of Object.entries(pending)) {
        // A dropped Account is out of the caller's reach; its change is ignored.
        if (Object.hasOwn(reachOf(caller), accountId)) {
          this.fanOut(caller, accountId, changed);
        }
      }
      // Web Push posts drain on their own, so a slow endpoint never holds back the next round.
      this.background(this.drainPosts());
      // Email push waits on the Account, so it runs off this chain, one round after another.
      const previous = this.emailPushing;
      const run = async (): Promise<void> => {
        try {
          await previous;
        } catch {
          /* Counted by `background`; a failed round must not stop the next. */
        }
        await this.emailPushRound(caller, emails);
      };
      this.emailPushing = run();
      this.background(this.emailPushing);
    }
  }

  private fanOut(
    caller: PushCaller,
    accountId: string,
    changed: AccountStateChange["changed"]
  ): void {
    const previous: Record<string, string | undefined> = {
      ...this.latest[accountId],
    };
    mergeLatest(this.latest, { [accountId]: changed });
    // Only the types that moved (RFC 8620 §7.1): a client watching one type, such as EmailDelivery,
    // must not hear of every other change. A state older than one already sent moves nothing.
    const moved = Object.fromEntries(
      Object.entries(this.latest[accountId] ?? {}).filter(
        ([type, state]) => previous[type] !== state
      )
    );
    if (Object.keys(moved).length === 0) {
      return;
    }
    const frame: StateFrame = {
      "@type": "StateChange",
      changed: { [accountId]: moved },
      pushState: this.store.nextState(),
    };
    for (const stream of this.streams.values()) {
      const opening = this.openingStreams.get(stream.id);
      if (opening) {
        mergeLatest(opening, frame.changed);
      } else {
        stream.send(frame);
      }
    }
    for (const socket of this.sockets()) {
      this.sendSocket(socket, frame);
    }
    this.enqueuePosts(frame, caller);
  }

  /**
   * Tells each IMAP watcher an Account the User reaches moved its Emails or Mailboxes, with the
   * Mailboxes touched when known: a session whose selected Mailbox is not among them skips its
   * delta (ADR 0034). One text for every watcher but `except`.
   */
  private sendWatchers(
    accountId: string,
    moved: AccountStateChange["changed"],
    mailboxIds?: readonly string[],
    except?: WebSocket
  ): void {
    if (
      (moved.Email === undefined && moved.Mailbox === undefined) ||
      !this.caller ||
      !Object.hasOwn(reachOf(this.caller), accountId)
    ) {
      return;
    }
    const watchers = this.watchers().filter((watcher) => watcher !== except);
    if (watchers.length === 0) {
      return;
    }
    const text = JSON.stringify({
      accountId,
      changed: moved,
      ...(mailboxIds === undefined ? {} : { mailboxIds }),
    });
    for (const watcher of watchers) {
      try {
        watcher.send(text);
      } catch {
        watcher.close(1011, "Push delivery failed");
      }
    }
  }

  /**
   * Queues EmailPush posts for the Emails just delivered to an Account (draft-ietf-jmap-emailpush-03
   * §3, §4): the Account decides each subscription's filter and reads its properties as the User
   * sees them, one call for every distinct config. A failed call is counted and its Emails are not
   * pushed; the EmailDelivery StateChange still goes out.
   */
  private async emailPushes(
    caller: PushCaller,
    accountId: string,
    ids: string[]
  ): Promise<void> {
    const object = objectFor(caller, accountId);
    const wanting = wantingEmailPush(this.store.list(), accountId);
    if (object === null || wanting.length === 0) {
      return;
    }
    const queries = new Map(
      wanting.map(({ config }) => [
        keyOf(config),
        { filter: config.filter, properties: config.properties },
      ])
    );
    const read = await this.readEmailPush(caller, accountId, object, {
      emailIds: ids,
      queries: [...queries.values()],
    });
    if (!read) {
      return;
    }
    const keys = [...queries.keys()];
    for (const { config, sub } of wanting) {
      const emails = read.emails[keys.indexOf(keyOf(config))] ?? [];
      if (emails.length > 0) {
        this.enqueueEmailPush(
          sub.id,
          accountId,
          read.state,
          emails.map((email) => requested(email, config.properties))
        );
      }
    }
  }

  /** The Account's answer as the User, or null when the call failed (counted). */
  private async readEmailPush(
    caller: PushCaller,
    accountId: string,
    object: AccountObject,
    request: Parameters<AccountRpc["emailPush"]>[1]
  ): Promise<Extract<EmailPushRead, { ok: true }> | null> {
    let read: EmailPushRead | typeof TIMED_OUT = { ok: false };
    try {
      read = await raceTimer(
        account(this.env, accountId, object).emailPush(
          {
            ...this.context(),
            ownsAccount: accountId === caller.personalAccountId,
            role: caller.roles[accountId] ?? null,
          },
          request
        ),
        this.emailPushTimeoutMs,
        TIMED_OUT
      );
    } catch {
      // Counted below with a refusal and a timeout.
    }
    if (read === TIMED_OUT || !read.ok) {
      this.metrics.count({
        accountId,
        metric: "pushAccountFailures",
        outcome: "emailPush",
      });
      console.error(
        JSON.stringify({
          accountId,
          outcome: "pushEmailPushFailed",
          requestId: "push-email",
        })
      );
      return null;
    }
    return read;
  }

  /**
   * The delivered ids `stateChange` kept for email push, taken for this round; nothing is read
   * unless some were kept since the last round, or since waking.
   */
  private takePendingEmails(): Record<string, string[]> {
    if (!this.emailsPending) {
      return {};
    }
    this.emailsPending = false;
    const emails =
      this.store.meta<Record<string, string[]>>("pendingEmails") ?? {};
    if (Object.keys(emails).length > 0) {
      this.store.setMeta("pendingEmails", {});
    }
    return emails;
  }

  /**
   * Email push for each Account of the round the caller still reaches, then a drain and the alarm,
   * so posts it queued go out whether or not a drain was running.
   */
  private async emailPushRound(
    caller: PushCaller,
    emails: Record<string, string[]>
  ): Promise<void> {
    if (Object.keys(emails).length === 0) {
      return;
    }
    for (const [accountId, ids] of Object.entries(emails)) {
      if (Object.hasOwn(caller.roles, accountId)) {
        await this.emailPushes(caller, accountId, ids);
      }
    }
    // A drain that started before these were queued may have passed them.
    await this.posts;
    this.background(this.drainPosts());
    await this.armAlarm();
  }

  /**
   * Batches Emails into the subscription's queued EmailPush for the Account when one waits, else
   * into new posts, each within the push channel's size (§3); at most `MAX_EMAIL_PUSH_JOBS` wait.
   */
  private enqueueEmailPush(
    subscriptionId: string,
    accountId: string,
    state: string,
    emails: Record<string, unknown>[]
  ): void {
    const inFlight = this.activePosts.get(subscriptionId);
    const waiting = this.store
      .jobsFor(subscriptionId)
      .filter((job) => job.id !== inFlight && isEmailPushJob(job));
    const queued = waiting.findLast(
      (job) =>
        (JSON.parse(job.payload) as EmailPushFrame).accountId === accountId
    );
    const frames = emailPushFrames(accountId, state, [
      ...(queued ? (JSON.parse(queued.payload) as EmailPushFrame).emails : []),
      ...emails,
    ]);
    if (queued) {
      const [first] = frames.splice(0, 1);
      this.store.putJob({ ...queued, payload: JSON.stringify(first) });
    }
    const room = Math.max(0, MAX_EMAIL_PUSH_JOBS - waiting.length);
    for (const frame of frames.slice(0, room)) {
      this.store.putJob({
        attempt: 0,
        due: Date.now(),
        id: crypto.randomUUID(),
        payload: JSON.stringify(frame),
        subscriptionId,
      });
    }
    if (frames.length > room) {
      console.warn(
        JSON.stringify({
          accountId,
          dropped: frames.length - room,
          outcome: "pushEmailPushQueueFull",
          requestId: "push-email",
        })
      );
    }
  }

  /**
   * At most one queued job per subscription besides the one in flight: new changes merge into it,
   * latest state winning, and it keeps its attempt count and backoff. States a dropped post still
   * owed the subscription ride along.
   */
  private enqueuePosts(frame: StateFrame, caller: PushCaller): void {
    this.prune();
    const owed = this.store.owed();
    for (const sub of this.store.list().filter((value) => value.verified)) {
      const moved = filterChanged(frame.changed, reachOf(caller), sub.types);
      if (Object.keys(moved).length === 0) {
        continue;
      }
      const changed = mergeLatest(owed[sub.id] ?? {}, moved);
      this.store.setOwed(sub.id, {});
      const inFlight = this.activePosts.get(sub.id);
      const queued = this.store
        .jobsFor(sub.id)
        .findLast((job) => job.id !== inFlight && !isEmailPushJob(job));
      if (queued) {
        const pending = JSON.parse(queued.payload) as StateFrame;
        this.store.putJob({
          ...queued,
          payload: JSON.stringify({
            ...frame,
            changed: mergeLatest(pending.changed, changed),
          }),
        });
      } else {
        this.store.putJob({
          attempt: 0,
          due: Date.now(),
          id: crypto.randomUUID(),
          payload: JSON.stringify({ ...frame, changed }),
          subscriptionId: sub.id,
        });
      }
    }
  }

  async dropAccount(ctx: InternalContext, accountId: string): Promise<void> {
    this.guard(ctx);
    this.rolesGeneration += 1;
    this.revoked.add(accountId);
    this.store.setMeta("revoked", [...this.revoked]);
    Reflect.deleteProperty(this.latest, accountId);
    this.forgetPending("pendingChanges", accountId);
    this.forgetPending("pendingEmails", accountId);
    if (this.caller) {
      forgetAccount(this.caller, accountId);
      this.store.setMeta("caller", this.caller);
    }
    for (const caller of this.credentialCallers.values()) {
      forgetAccount(caller, accountId);
    }
    for (const stream of this.streams.values()) {
      stream.dropAccount(accountId);
      // A backpressured write cannot be retracted; close it on revocation.
      stream.close();
    }
    for (const [id, changed] of Object.entries(this.store.owed())) {
      Reflect.deleteProperty(changed, accountId);
      this.store.setOwed(id, changed);
    }
    this.dropAccountJobs(accountId);
    // The alarm's reconcile queues behind in-flight registrations, so an older register cannot undo
    // revocation.
    await this.reconcileFromAlarm();
  }

  /**
   * The User still reaches the Account, but by a Grant where it was by shares alone or the other
   * way round (ADR 0031): every cached caller is read again from the Directory and
   * the Account registered again, so its StateChanges, delivered Email ids and EmailPush follow
   * the reach the User has now.
   */
  async refreshAccount(ctx: InternalContext, accountId: string): Promise<void> {
    this.guard(ctx);
    this.rolesGeneration += 1;
    if (this.caller) {
      this.caller = { ...this.caller, at: 0 };
      this.store.setMeta("caller", this.caller);
    }
    this.credentialCallers.clear();
    const retry = new Set([
      ...(this.store.meta<string[]>("registrationRetry") ?? []),
      accountId,
    ]);
    this.store.setMeta("registrationRetry", [...retry]);
    await this.reconcileFromAlarm();
  }

  /**
   * Leaves the reconcile to the alarm, for the Directory's calls: its outbox and its post-deploy
   * sweep call hub after hub in one run, and a hub calling back into the Directory (its User's roles)
   * or on to an Account while that run waits would lend the run that call's subrequest depth (a
   * Durable Object's subrequests count against its latest incoming request), deeper with every hub
   * until Cloudflare refuses at depth 16 (error 10034, seen on staging on 2026-10-24 for erasures).
   * An alarm starts its own chain.
   */
  private async reconcileFromAlarm(): Promise<void> {
    await this.armBy(Date.now());
  }

  /** Removes an Account from a pending set the hub keeps in its meta. */
  private forgetPending(
    key: "pendingChanges" | "pendingEmails",
    accountId: string
  ): void {
    const pending = this.store.meta<Record<string, unknown>>(key);
    if (pending && Object.hasOwn(pending, accountId)) {
      Reflect.deleteProperty(pending, accountId);
      this.store.setMeta(key, pending);
    }
  }

  /** Takes a dropped Account out of every queued post: its states, and its EmailPush posts. */
  private dropAccountJobs(accountId: string): void {
    for (const job of this.store.jobs()) {
      const queued = JSON.parse(job.payload) as QueuedPayload;
      if (queued["@type"] === "EmailPush") {
        if (queued.accountId === accountId) {
          this.store.deleteJob(job.id);
        }
        continue;
      }
      Reflect.deleteProperty(queued.changed, accountId);
      if (Object.keys(queued.changed).length === 0) {
        this.store.deleteJob(job.id);
      } else {
        this.store.putJob({ ...job, payload: JSON.stringify(queued) });
      }
    }
  }

  /**
   * Post-deploy sweep. With the version binding the constructor already reset registration when the
   * version changed; without it a deploy cannot be told from a wake, so the sweep forces it.
   */
  async ping(ctx: InternalContext): Promise<void> {
    this.guard(ctx);
    if (workerVersion(this.env) === undefined) {
      this.store.setMeta("registeredAt", 0);
    }
    await this.reconcileFromAlarm();
  }

  async pushMethod(
    ctx: PushContext,
    name: string,
    args: Record<string, unknown>,
    emailPush = false
  ): Promise<{ name: string; args: Record<string, unknown> }> {
    this.guard(ctx);
    const caller = ctx.credentialId ? await this.resolveCaller(ctx) : null;
    if (!ctx.credentialId || !caller) {
      return { args: { type: "forbidden" }, name: "error" };
    }
    await this.loadSettings();
    const subscriptions = new PushSubscriptions(
      this.store,
      {
        changed: () => this.reconcile(),
        verify: (sub) => this.verifySubscription(sub),
      },
      Math.min(16, positiveSetting(this.settings, "push.maxSubscriptions", 16))
    );
    const result = await subscriptions.execute(
      name,
      args,
      ctx.credentialId,
      Date.now(),
      { accounts: new Set(Object.keys(caller.roles)), emailPush }
    );
    await this.armAlarm();
    return result.isOk()
      ? { args: result.value, name }
      : { args: result.error, name: "error" };
  }

  /**
   * Each post is counted once: `delivered` on a 2xx, `gone` on a 404 or 410, else `failed` with its
   * status class, or `error` when the push service could not be reached. A post given up before any
   * request (no VAPID key or contact, or the Directory unreachable) is `notPosted`.
   */
  private async post(
    sub: Subscription,
    payload: unknown,
    batch: PostBatch = {},
    urgency?: string
  ): Promise<number> {
    let status = 0;
    let stage: "directory" | "vapid" | "posted" = "directory";
    try {
      const vapid = await (batch.vapid ??= directory(this.env).vapid(
        this.context()
      ));
      stage = "vapid";
      if (!vapid) {
        throw new Error("VAPID key is not configured");
      }
      stage = "directory";
      await this.loadSettings();
      stage = "vapid";
      const host = this.settings.canonicalHost;
      let subject = this.settings["push.vapidSubject"];
      if (typeof subject !== "string" && typeof host === "string") {
        subject = `https://${host.replace(/^https?:\/\//u, "")}`;
      }
      if (typeof subject !== "string") {
        throw new TypeError("VAPID contact is not configured");
      }
      stage = "posted";
      const signingKeys = await (batch.signingKeys ??= importVapidKeys(vapid));
      ({ status } = await postPush(
        sub,
        payload,
        signingKeys,
        subject,
        urgency
      ));
      return status;
    } finally {
      this.metrics.count(pushPostPoint(stage, status));
    }
  }

  private async verifySubscription(sub: Subscription): Promise<void> {
    try {
      const status = await this.post(sub, {
        "@type": "PushVerification",
        pushSubscriptionId: sub.id,
        verificationCode: sub.verificationCode,
      });
      if (status === 404 || status === 410) {
        this.store.delete(sub.id);
      }
    } catch {
      // Counted by `post`; the subscription stays unverified.
    }
    // RFC 8620 forbids any subsequent POST until this code has been echoed.
  }

  private drainPosts(): Promise<void> {
    if (this.posts) {
      return this.posts;
    }
    const run = async (): Promise<void> => {
      try {
        await this.runPosts();
      } finally {
        this.posts = null;
      }
    };
    this.posts = run();
    return this.posts;
  }

  private async runPosts(): Promise<void> {
    const batch: PostBatch = {};
    // One request at a time, with a bounded alarm continuation for larger fan-outs.
    for (let sent = 0; sent < 16; sent += 1) {
      const job = this.store.heads().find((value) => value.due <= Date.now());
      if (!job) {
        break;
      }
      this.activePosts.set(job.subscriptionId, job.id);
      try {
        await this.processPost(job, batch);
      } finally {
        this.activePosts.delete(job.subscriptionId);
      }
    }
    await this.reconcile();
  }

  private async processPost(job: PushJob, batch: PostBatch): Promise<void> {
    const sub = this.store.get(job.subscriptionId);
    if (!sub || !sub.verified || sub.expires <= Date.now()) {
      this.store.deleteJob(job.id);
      return;
    }
    const caller = await this.resolveCaller(this.context(sub.credentialId));
    if (!caller) {
      this.store.delete(sub.id);
      return;
    }
    const payload = JSON.parse(job.payload) as QueuedPayload;
    if (payload["@type"] === "EmailPush") {
      await this.postEmailPush(job, sub, caller, payload, batch);
      return;
    }
    const queued = payload;
    const [frame] = splitState({
      ...queued,
      changed: filterChanged(queued.changed, reachOf(caller), sub.types),
    });
    if (!frame) {
      this.store.deleteJob(job.id);
      return;
    }
    const sent = await this.attempt(job, sub, frame, batch);
    if (!sent) {
      return;
    }
    const { current, status } = sent;
    if (status >= 200 && status < 300) {
      this.settle(current, PushHub.undelivered(current, frame), 0, Date.now());
    } else if (job.attempt >= POST_RETRY_DELAYS.length) {
      this.drop(current);
    } else {
      this.settle(
        current,
        (JSON.parse(current.payload) as StateFrame).changed,
        job.attempt + 1,
        Date.now() + (POST_RETRY_DELAYS[job.attempt] ?? HOUR)
      );
    }
  }

  /**
   * Posts a job's payload. Null when the job went meanwhile, or when the push service said the
   * subscription is gone (404 or 410), which deletes it; else the job as it is now, and the status,
   * 0 when the post failed before any answer (counted by `post`).
   */
  private async attempt(
    job: PushJob,
    sub: Subscription,
    payload: unknown,
    batch: PostBatch,
    urgency?: string
  ): Promise<{ current: PushJob; status: number } | null> {
    let status = 0;
    try {
      status = await this.post(sub, payload, batch, urgency);
    } catch {
      // Counted by `post`.
    }
    const current = this.store.job(job.id);
    if (current && (status === 404 || status === 410)) {
      this.store.delete(sub.id);
      return null;
    }
    return current ? { current, status } : null;
  }

  /**
   * Posts one EmailPush with its config's urgency, while the subscription still asks email push of
   * the Account and its credential still reaches it. A failed post is retried like a StateChange;
   * once the retries run out it is dropped, as the EmailDelivery state already told the client.
   */
  private async postEmailPush(
    job: PushJob,
    sub: Subscription,
    caller: PushCaller,
    frame: EmailPushFrame,
    batch: PostBatch
  ): Promise<void> {
    const config = sub.emailPush?.[frame.accountId];
    if (!config || !Object.hasOwn(caller.roles, frame.accountId)) {
      this.store.deleteJob(job.id);
      return;
    }
    const sent = await this.attempt(job, sub, frame, batch, config.urgency);
    if (!sent) {
      return;
    }
    const delivered = sent.status >= 200 && sent.status < 300;
    if (delivered || job.attempt >= POST_RETRY_DELAYS.length) {
      this.store.deleteJob(job.id);
    } else {
      this.store.putJob({
        ...sent.current,
        attempt: job.attempt + 1,
        due: Date.now() + (POST_RETRY_DELAYS[job.attempt] ?? HOUR),
      });
    }
  }

  /**
   * Drops a post whose retries ran out. Its states fold into the job queued behind it, or are owed to
   * the subscription's next post, so a type that does not move again is still sent once.
   */
  private drop(job: PushJob): void {
    const { changed } = JSON.parse(job.payload) as StateFrame;
    const successor = this.store
      .jobsFor(job.subscriptionId)
      .find((value) => value.id !== job.id && !isEmailPushJob(value));
    this.ctx.storage.transactionSync(() => {
      this.store.deleteJob(job.id);
      if (successor) {
        const next = JSON.parse(successor.payload) as StateFrame;
        this.store.putJob({
          ...successor,
          payload: JSON.stringify({
            ...next,
            changed: mergeLatest(changed, next.changed),
          }),
        });
      } else {
        this.store.setOwed(
          job.subscriptionId,
          mergeLatest(this.store.owed()[job.subscriptionId] ?? {}, changed)
        );
      }
    });
  }

  /** The job's states minus those just delivered (a payload split over several posts). */
  private static undelivered(job: PushJob, delivered: StateFrame): Changed {
    const { changed } = JSON.parse(job.payload) as StateFrame;
    for (const [id, states] of Object.entries(delivered.changed)) {
      for (const [type, state] of Object.entries(states)) {
        const current = changed[id];
        if (current && current[type as keyof typeof current] === state) {
          Reflect.deleteProperty(current, type);
        }
      }
      if (Object.keys(changed[id] ?? {}).length === 0) {
        Reflect.deleteProperty(changed, id);
      }
    }
    return changed;
  }

  /**
   * Puts what remains of a finished post back in the queue. When changes queued up behind it, the
   * remainder folds into that successor (newer states win) so the subscription keeps one queued job.
   */
  private settle(
    job: PushJob,
    remaining: Changed,
    attempt: number,
    due: number
  ): void {
    const successor = this.store
      .jobsFor(job.subscriptionId)
      .find((value) => value.id !== job.id && !isEmailPushJob(value));
    if (Object.keys(remaining).length === 0) {
      this.store.deleteJob(job.id);
      return;
    }
    if (!successor) {
      const frame = JSON.parse(job.payload) as StateFrame;
      this.store.putJob({
        ...job,
        attempt,
        due,
        payload: JSON.stringify({ ...frame, changed: remaining }),
      });
      return;
    }
    const next = JSON.parse(successor.payload) as StateFrame;
    this.ctx.storage.transactionSync(() => {
      this.store.deleteJob(job.id);
      this.store.putJob({
        ...successor,
        attempt: Math.max(successor.attempt, attempt),
        due: Math.max(successor.due, due),
        payload: JSON.stringify({
          ...next,
          changed: mergeLatest(remaining, next.changed),
        }),
      });
    });
  }

  /**
   * Prunes, revalidates credentials hourly, retries registration and drains due posts. Whatever
   * fails, the alarm is re-armed; consecutive failures back off from 30 s to one hour.
   */
  override async alarm(): Promise<void> {
    if (!this.ready) {
      throw new Error("PushHub unavailable: schema migration failed");
    }
    let failed = false;
    const step = async (name: string, run: () => Promise<unknown>) => {
      try {
        await run();
      } catch {
        failed = true;
        console.error(
          JSON.stringify({
            outcome: `pushAlarm${name}Failed`,
            requestId: "push-alarm",
          })
        );
      }
    };
    try {
      this.prune();
      const now = Date.now();
      if (now - (this.store.meta<number>("revalidatedAt") ?? 0) >= HOUR) {
        await step("Revalidate", async () => {
          if ((await this.revalidate(true, true)) > 0) {
            throw new Error("Credential revalidation incomplete");
          }
          this.store.setMeta("revalidatedAt", now);
        });
      }
      await step("Reconcile", () => this.reconcile());
      // Not awaited: a hung Directory lookup must not hold the alarm; delivery re-arms on failure.
      this.background(this.deliverChanges());
      await step("Posts", () => this.drainPosts());
    } finally {
      const failures = failed
        ? (this.store.meta<number>("alarmFailures") ?? 0) + 1
        : 0;
      this.store.setMeta("alarmFailures", failures);
      try {
        await this.armAlarm();
      } finally {
        if (failures > 0) {
          this.metrics.count({
            metric: "pushAlarmFailures",
            outcome: "failure",
          });
          await this.ctx.storage.setAlarm(
            Date.now() + failureBackoff(failures)
          );
        }
      }
    }
  }
}
