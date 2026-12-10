// Stubs for the Directory and Account Durable Objects, with their call policy: an idempotent call
// may be hedged and retried on fresh stubs (`rpc-call.ts`), and the called object joins its
// attempts into one execution (`../rpc-join.ts`); any other call runs once, most of them within a
// deadline past which their outcome is unknown.
import type { AdminRequest, AdminResponse } from "../admin/types";
import type {
  AccountObject,
  AccountRpc,
  InternalContext,
  PushDirectoryRpc,
} from "../contracts";
import { davWrites } from "../dav/ops";
import type { Env } from "../env";
import { imapWrites } from "../imap/ops";
import { metricsOf, noMetrics } from "../metrics/points";
import type { MetricOutcomes, Metrics } from "../metrics/points";
import { readOnlyRequest } from "../rpc-join";
import { smtpWrites } from "../smtp/ops";
import { StatusError } from "../status-error";
import {
  callIdempotent,
  callOnce,
  DELIVERY_DEADLINE_MS,
  noteFault,
  READ_DEADLINE_MS,
  RpcDeadlineError,
  TOTAL_DEADLINE_MS,
  WRITE_DEADLINE_MS,
} from "./rpc-call";
import type { CallTarget } from "./rpc-call";

export { RpcDeadlineError, rpcFault } from "./rpc-call";

export interface AdminRpc extends PushDirectoryRpc {
  admin: (
    ctx: InternalContext,
    request: AdminRequest
  ) => Promise<AdminResponse>;
}

export const locationHint = (
  value: unknown
): DurableObjectLocationHint | undefined => {
  switch (value) {
    case "wnam":
    case "enam":
    case "sam":
    case "weur":
    case "eeur":
    case "apac":
    case "apac-ne":
    case "apac-se":
    case "oc":
    case "afr":
    case "me": {
      return value;
    }
    default: {
      return undefined;
    }
  }
};

/**
 * An idempotent call is hedged and retried: `bounded` by `TOTAL_DEADLINE_MS` when nothing in the
 * object queues it, so that no answer by then means a lost call, and `queued`, bounded by
 * `READ_DEADLINE_MS`, when it waits on the Account's operation queue. A call with effects is sent
 * once: a `write` made for a client is given up after `WRITE_DEADLINE_MS`, its outcome then
 * unknown, and a `delivery` after `DELIVERY_DEADLINE_MS`, when it is retried under the same
 * delivery id; `once`, a job's call that its own loop retries, waits as long as the transport does.
 */
type Policy = "once" | "write" | "delivery" | "bounded" | "queued";
type PolicyOf = Policy | ((args: readonly unknown[]) => Policy);

/** How long each policy waits for an answer; null for no bound. */
const DEADLINE_MS: Record<Policy, number | null> = {
  bounded: TOTAL_DEADLINE_MS,
  delivery: DELIVERY_DEADLINE_MS,
  once: null,
  queued: READ_DEADLINE_MS,
  write: WRITE_DEADLINE_MS,
};

/**
 * Every Directory method's policy. The reads run outside any queue; the object joins their attempts
 * by `callId` (`directory-do.ts`). `verifyCredential` also moves a credential's `lastUsedAt` at most
 * hourly, to the time it runs, so a late duplicate writes the same thing. `accountSettings` has no
 * caller at the edge and runs once.
 */
const DIRECTORY_POLICY = {
  accountPlaced: "once",
  accountSettings: "once",
  aclTarget: "bounded",
  admin: "once",
  consumeWsTicket: "once",
  createWsTicket: "once",
  deleteShareToken: "once",
  grantHolders: "bounded",
  imapAccountNames: "bounded",
  keepShareEdges: "once",
  listPrincipals: "bounded",
  loginExternal: "once",
  logout: "once",
  principalLabel: "bounded",
  principalRoute: "bounded",
  putShareToken: "once",
  putShareTokens: "once",
  recordOutbounds: "once",
  recordShareAudit: "once",
  releaseSends: "once",
  reportSuspension: "once",
  reserveSends: "once",
  resolveOutbound: "bounded",
  resolvePushCaller: "bounded",
  resolveRecipient: "bounded",
  resolveShareToken: "bounded",
  routeShareNotice: "bounded",
  runScheduled: "once",
  sandboxDomains: "bounded",
  serverSettings: "bounded",
  setShareEdge: "once",
  shareAlarmCopy: "once",
  shareTargets: "bounded",
  updateUsage: "once",
  vapid: "bounded",
  verifyCredential: "bounded",
  visibleSender: "bounded",
} as const satisfies Record<keyof AdminRpc, PolicyOf>;

/**
 * Every Account method's policy. Most idempotent ones wait on the Account's operation queue behind
 * whatever runs there; the object joins their attempts by `callId` (`account-do.ts`). A JMAP
 * request is idempotent only when every method is registered read-only. An IMAP op is idempotent
 * unless it writes (ADR 0034), and so is a DAV op (ADR 0061). An SMTP preflight is a read; a submit runs once, and the session
 * retries an ambiguous one itself under the same `submitKey`. Another Account's copy reads run
 * outside the source's queue but inside the target's, so they are `bounded`, and its destroy of the
 * originals is a `write`, so a stalled source cannot hold the target's queue past either deadline.
 * `deliver` is retried under its delivery id, which the Account checks in the commit's transaction.
 * A call with effects that the Directory, a Push hub or a job makes runs `once`, and its own loop
 * retries it (ADR 0042). `ping` may wait for a long migration, so each caller bounds it itself.
 */
const ACCOUNT_POLICY = {
  addShareNotification: "once",
  applySettings: "once",
  availability: "bounded",
  cancelHeldSends: "once",
  claimShareDownload: "write",
  currentState: "queued",
  dav: (args) => (davWrites(args[1]) ? "write" : "queued"),
  deleteAll: "once",
  deliver: "delivery",
  destroyCardsForCopy: "write",
  destroyEventsForCopy: "write",
  destroyForCopy: "write",
  emailPush: "queued",
  floorUser: "once",
  forgetSharee: "once",
  forgetUser: "once",
  imap: (args) => (imapWrites(args[1]) ? "write" : "queued"),
  importStep: "once",
  jmap: (args) => (readOnlyRequest(args[1]) ? "queued" : "write"),
  listObjectShares: "queued",
  mayUpload: "queued",
  move: "once",
  moveExport: "once",
  ping: "once",
  readCardMedia: "bounded",
  readCardsForCopy: "bounded",
  readEventsForCopy: "bounded",
  readForCopy: "bounded",
  recordUpload: "write",
  registerHub: "once",
  revokeObjectShare: "once",
  runBackup: "once",
  sendEvent: "once",
  shareeMayRead: "bounded",
  smtp: (args) => (smtpWrites(args[1]) ? "write" : "queued"),
  startIdentity: "once",
  unregisterHub: "once",
} as const satisfies Record<keyof AccountRpc, PolicyOf>;

const policyOf = (
  policies: Record<string, PolicyOf>,
  method: string,
  args: readonly unknown[]
): Policy => {
  const policy = Object.hasOwn(policies, method) ? policies[method] : "once";
  return typeof policy === "function" ? policy(args) : (policy ?? "once");
};

/**
 * The call's context with a fresh `callId` for an idempotent call, which every attempt shares, and
 * none for a call sent once, so a forwarded context cannot make the object join it.
 */
const withCallId = (args: unknown[], idempotent: boolean): unknown[] => {
  const [ctx, ...rest] = args as [InternalContext, ...unknown[]];
  if (typeof ctx !== "object" || ctx === null) {
    return args;
  }
  const { callId: _previous, ...context } = ctx;
  return [
    idempotent ? { ...context, callId: crypto.randomUUID() } : context,
    ...rest,
  ];
};

type Method = (...args: unknown[]) => Promise<unknown>;

interface Guard<T> {
  make: () => T;
  policies: Record<string, PolicyOf>;
  target: CallTarget;
  metrics: Metrics;
  /** Runs for every attempt sent, hedges and retries included: a subrequest each. */
  onAttempt?: () => void;
}

/**
 * A stub that applies its policy to each method call. Calls share one stub, so their order holds as
 * on a plain stub, until a call on it fails or passes its deadline: the next call then gets a fresh
 * stub, as Cloudflare advises after any error. A hedge or retry runs on a fresh stub of its own.
 */
const guarded = <T extends object>(guard: Guard<T>): T => {
  let stub = guard.make();
  const invoke = async (target: T, method: string, args: unknown[]) => {
    guard.onAttempt?.();
    try {
      const run = Reflect.get(target, method) as Method;
      return await Reflect.apply(run, target, args);
    } catch (error) {
      if (target === stub) {
        stub = guard.make();
      }
      throw error;
    }
  };
  const call = async (method: string, given: unknown[]): Promise<unknown> => {
    const kind = policyOf(guard.policies, method, given);
    const idempotent = kind === "bounded" || kind === "queued";
    const args = withCallId(given, idempotent);
    const deadlineMs = DEADLINE_MS[kind];
    const count = (outcome: MetricOutcomes["rpcCalls"], times: number) =>
      guard.metrics.count({
        count: times,
        metric: "rpcCalls",
        outcome,
        reason: method,
      });
    const used = stub;
    try {
      if (idempotent && deadlineMs !== null) {
        return await callIdempotent({
          attempt: (index) =>
            invoke(index === 1 ? stub : guard.make(), method, args),
          count,
          deadlineMs,
          method,
          target: guard.target,
        });
      }
      if (deadlineMs !== null) {
        return await callOnce({
          attempt: () => invoke(stub, method, args),
          count,
          deadlineMs,
          method,
          target: guard.target,
        });
      }
    } catch (error) {
      // A call past its deadline may have left the connection wedged: the next call gets a fresh one.
      if (error instanceof RpcDeadlineError && stub === used) {
        stub = guard.make();
      }
      throw error;
    }
    try {
      return await invoke(stub, method, args);
    } catch (error) {
      noteFault(error, { attempts: 1, method });
      throw error;
    }
  };
  // `then` stays undefined, so an awaited or returned stub is never taken for a promise.
  return new Proxy({} as T, {
    get: (_target, key) =>
      typeof key === "string" && key !== "then"
        ? (...args: unknown[]) => call(key, args)
        : undefined,
  });
};

const metricsFor = (env: Env): Metrics =>
  env.METRICS ? metricsOf(env) : noMetrics;

/** Set once this isolate has logged an unknown `DIRECTORY_LOCATION_HINT`. */
let unknownDirectoryHintLogged = false;

/**
 * The live Directory object's name: `DIRECTORY_NAME`, else (unset or empty) `directory`
 * (docs/ops/directory-switch.md).
 */
export const directoryName = (env: Env): string =>
  env.DIRECTORY_NAME || "directory";

/**
 * The live Directory object, or the one named `name` (a Directory restore's target). Every caller
 * passes `DIRECTORY_LOCATION_HINT`, because only the call that creates the object places it, and
 * that may be a cron tick as well as setup (ADR 0013, docs/adr/0013-durable-object-placement.md).
 * An unknown value is logged once per isolate and passes no hint.
 */
export const directoryStub = (
  env: Env,
  name: string = directoryName(env)
): DurableObjectStub => {
  const value = env.DIRECTORY_LOCATION_HINT;
  const hint = locationHint(value);
  if (
    value !== undefined &&
    hint === undefined &&
    !unknownDirectoryHintLogged
  ) {
    unknownDirectoryHintLogged = true;
    console.error(
      JSON.stringify({ outcome: "directoryLocationHintUnknown", value })
    );
  }
  return env.DIRECTORY.get(
    env.DIRECTORY.idFromName(name),
    hint ? { locationHint: hint } : undefined
  );
};

export const directory = (env: Env): AdminRpc =>
  guarded<AdminRpc>({
    make: () => directoryStub(env) as unknown as AdminRpc,
    metrics: metricsFor(env),
    policies: DIRECTORY_POLICY,
    target: {
      losable: false,
      namespace: env.DIRECTORY,
      object: directoryName(env),
    },
  });

/** The Durable Object name of an Account at a generation: the id at 0, `<id>-g<n>` after a move. */
export const accountObjectName = (id: string, generation = 0): string =>
  generation > 0 ? `${id}-g${generation}` : id;

/** The Account id an object name belongs to. */
export const accountIdOf = (name: string): string =>
  name.replace(/-g\d+$/u, "");

/**
 * The refusal of an Account's former object after a move (docs/ops/account-move.md): the
 * call did nothing there, and the generation now serving the Account is in the message.
 */
export const MOVED_PREFIX = "accountMoved:";
const MOVED = new RegExp(`^${MOVED_PREFIX}(?<generation>\\d+)$`, "u");

/**
 * The generation a former object named in its refusal; null for any other error. The refusal is
 * the whole message: an error that only mentions one, or wraps it, is no referral.
 */
const movedTo = (error: unknown): number | null => {
  if (!(error instanceof Error)) {
    return null;
  }
  const match = MOVED.exec(error.message);
  return match?.groups?.generation ? Number(match.groups.generation) : null;
};

/** The most generations one isolate remembers from refusals. */
const MAX_GENERATIONS = 10_000;
/** Generations this isolate learned from former objects' refusals, so it calls the new one first. */
const generations = new Map<string, number>();

const learnGeneration = (id: string, generation: number): void => {
  if ((generations.get(id) ?? 0) >= generation) {
    return;
  }
  generations.delete(id);
  if (generations.size >= MAX_GENERATIONS) {
    generations.delete(generations.keys().next().value ?? "");
  }
  generations.set(id, generation);
};

/** A former object refers at most this many times before the call fails. */
const MAX_REDIRECTS = 3;

const accountStub = (
  env: Env,
  id: string,
  generation: number,
  hint?: DurableObjectLocationHint,
  onAttempt?: () => void
): AccountRpc => {
  const name = accountObjectName(id, generation);
  return guarded<AccountRpc>({
    make: () =>
      env.ACCOUNT.get(
        env.ACCOUNT.idFromName(name),
        hint ? { locationHint: hint } : undefined
      ) as unknown as AccountRpc,
    metrics: metricsFor(env),
    policies: ACCOUNT_POLICY,
    target: { losable: true, namespace: env.ACCOUNT, object: name },
    ...(onAttempt ? { onAttempt } : {}),
  });
};

/**
 * An Account's Durable Object, at the generation `object` names or a later one this isolate has
 * learned. The hint applies only if this call creates the object. A former object refuses every
 * call with the generation that replaced it, having done nothing, so the call is sent again there,
 * whatever its policy. `onAttempt` runs for every attempt the calls send, redirects included, for
 * a caller that meters its subrequests (an IMAP session).
 */
export const account = (
  env: Env,
  id: string,
  object: AccountObject = {},
  onAttempt?: () => void
): AccountRpc => {
  let generation = Math.max(object.generation ?? 0, generations.get(id) ?? 0);
  let stub = accountStub(env, id, generation, object.hint, onAttempt);
  const call = async (method: string, args: unknown[]): Promise<unknown> => {
    for (let redirects = 0; ; redirects += 1) {
      try {
        const run = Reflect.get(stub, method) as Method;
        // oxlint-disable-next-line no-await-in-loop -- a redirect sends the call again, in turn
        return await Reflect.apply(run, stub, args);
      } catch (error) {
        const next = movedTo(error);
        if (next === null) {
          throw error;
        }
        // A referral not followed leaves as another error, so no caller further out (the edge
        // around an Account that called this one) takes it for its own Account's.
        if (next <= generation || redirects >= MAX_REDIRECTS) {
          throw new StatusError(
            503,
            `accountReferral: generation ${generation} referred to ${next}; retry`
          );
        }
        learnGeneration(id, next);
        generation = next;
        stub = accountStub(env, id, generation, undefined, onAttempt);
      }
    }
  };
  // `then` stays undefined, so an awaited or returned stub is never taken for a promise.
  return new Proxy({} as AccountRpc, {
    get: (_target, key) =>
      typeof key === "string" && key !== "then"
        ? (...args: unknown[]) => call(key, args)
        : undefined,
  });
};

/** The Directory's description of an Account, as callers route to it (`AccountObject`). */
export const objectOf = (row: {
  generation: number;
  locationHint: string | null;
  placement: unknown;
}): AccountObject => {
  const hint = locationHint(row.locationHint);
  return {
    ...(row.generation > 0 ? { generation: row.generation } : {}),
    ...(hint ? { hint } : {}),
    ...(row.placement === null ? { unplaced: true as const } : {}),
  };
};
