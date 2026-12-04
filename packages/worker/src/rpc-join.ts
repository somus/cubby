// Join pending calls in the called Durable Object. The
// edge's wrapper may hedge or retry on a fresh connection with the same trusted callId. Pending
// attempts share one execution; completed replies are replayed while the bounded cache keeps them.
import { isReadOnlyMethod } from "@cubby/jmap";

import type { InternalContext } from "./contracts";
import { metricsOf } from "./metrics/points";
import { RpcReplies } from "./rpc-replies";

interface JoinedCalls {
  pending: Map<string, Promise<unknown>>;
  replies: RpcReplies;
}

const tables = new WeakMap<object, JoinedCalls>();

/**
 * The trusted wrapper creates a fresh callId for each logical call, independent of the request's
 * size. Include the method and complete caller context so different requests or authorization
 * contexts never share results. Arguments need not be retained or serialized into the key.
 */
const identity = (method: string, args: readonly unknown[]): string | null => {
  const [ctx] = args as [InternalContext | undefined];
  return typeof ctx?.callId === "string" ? JSON.stringify([method, ctx]) : null;
};

const tableOf = (object: object): JoinedCalls => {
  let table = tables.get(object);
  if (!table) {
    table = { pending: new Map(), replies: new RpcReplies() };
    tables.set(object, table);
  }
  return table;
};

/** Finished calls leave the pending map; failed executions are never cached. */
const track = (
  table: JoinedCalls,
  key: string,
  result: Promise<unknown>
): Promise<unknown> => {
  const finish = async (): Promise<unknown> => {
    try {
      const value = await result;
      table.replies.keep(key, value);
      return value;
    } finally {
      table.pending.delete(key);
    }
  };
  const pending = finish();
  table.pending.set(key, pending);
  return pending;
};

type Method = (...args: unknown[]) => unknown;

/** The object's metrics, when it has the binding. */
const countJoin = (object: object, method: string): void => {
  const { env } = object as { env?: { METRICS?: AnalyticsEngineDataset } };
  if (env?.METRICS) {
    metricsOf({ METRICS: env.METRICS }).count({
      metric: "rpcCalls",
      outcome: "joined",
      reason: method,
    });
  }
};

/**
 * Wraps each named method of a Durable Object class so that attempts of one call join a single
 * execution. `joinable` decides from the arguments whether a call may join at all (a JMAP request
 * only when it is read-only). Without a `callId` the method runs as before. The wrapper starts the
 * execution synchronously, so a call still enters the object's queue in arrival order.
 */
export const joinDuplicateCalls = <T extends object>(
  target: { prototype: T },
  methods: Partial<
    Record<keyof T & string, (args: readonly unknown[]) => boolean>
  >
): void => {
  for (const [method, joinable] of Object.entries(methods) as [
    string,
    (args: readonly unknown[]) => boolean,
  ][]) {
    const original = Reflect.get(target.prototype, method) as Method;
    const joined = function joined(this: object, ...args: unknown[]): unknown {
      const key = joinable(args) ? identity(method, args) : null;
      if (key === null) {
        return Reflect.apply(original, this, args);
      }
      const table = tableOf(this);
      const pending = table.pending.get(key);
      if (pending) {
        countJoin(this, method);
        return pending;
      }
      const kept = table.replies.get(key);
      if (kept) {
        countJoin(this, method);
        return Promise.resolve(kept.value);
      }
      const run = async (): Promise<unknown> =>
        await Reflect.apply(original, this, args);
      return track(table, key, run());
    };
    Object.defineProperty(target.prototype, method, {
      configurable: true,
      value: joined,
      writable: true,
    });
  }
};

/** Joins every call that carries a `callId`. */
export const always = (): boolean => true;

/**
 * A JMAP Request whose every method is registered as read-only (`isReadOnlyMethod`). JMAP has no
 * idempotency mechanism, so a Request with any other method, an unknown or extension one included,
 * is sent once and never joined.
 */
export const readOnlyRequest = (body: unknown): boolean => {
  const calls =
    typeof body === "object" && body !== null
      ? (body as { methodCalls?: unknown }).methodCalls
      : undefined;
  return (
    Array.isArray(calls) &&
    calls.length > 0 &&
    calls.every(
      (call) =>
        Array.isArray(call) &&
        typeof call[0] === "string" &&
        isReadOnlyMethod(call[0])
    )
  );
};

/** `jmap(ctx, body, options)` joins only a read-only Request. */
export const readOnlyJmap = (args: readonly unknown[]): boolean =>
  readOnlyRequest(args[1]);
