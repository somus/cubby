// Production performance points: the wall time and SQL work of each JMAP
// method in a request, each inbound delivery and each job kind in an alarm slice, one point per flow
// and invocation, tagged with the Worker version so a deploy can be compared with the one before.
// Inside a Worker or Durable Object `Date.now()` advances only across I/O, so a flow that only runs
// SQL can read 0 ms: its statements and rows read measure its SQL, and its time only its R2, RPC and
// queue waits.
import type { SqlWork } from "@cubby/sql/durable-object";

import type { MetricOutcomes, Metrics } from "./points";

export type PerformanceFlow = MetricOutcomes["performance"];

/**
 * The most `performance` points one invocation writes. Analytics Engine keeps at most 250 points per
 * invocation and drops the rest silently, so this leaves room for the invocation's other points.
 * A request has at most 16 method calls and an alarm slice at most 16 jobs, so it is never reached;
 * past it, flows are folded into one point with the reason `other`.
 */
export const PERFORMANCE_POINT_LIMIT = 32;

interface Tally {
  flow: PerformanceFlow;
  reason: string;
  count: number;
  ms: number;
  statements: number;
  rowsRead: number;
}

/** Every method of a meter catches and logs its own failure: metering never fails a flow. */
export interface PerformanceMeter {
  /**
   * Starts measuring one call of a flow; the function returned ends it. Calls of the same flow and
   * reason add up into one point. `startedAt` dates the call's time from earlier than its work.
   */
  measure: (
    flow: PerformanceFlow,
    reason: string,
    startedAt?: number
  ) => () => void;
  /** Writes one point per flow and reason measured, then starts afresh. */
  flush: () => void;
}

export interface PerformanceContext {
  metrics: Metrics;
  /** The Account, when the caller has its id at hand. */
  accountId?: string;
  /** The colo the request entered Cloudflare at, for a JMAP request. */
  colo?: string;
  /** The Worker version id, or empty without the `version_metadata` binding. */
  version: string;
  /** The Db's cumulative work (`MeteredDb.work`). */
  work: () => SqlWork;
  /** Wall clock in ms; in a Durable Object it advances only across I/O. */
  now: () => number;
}

/** Logs a meter failure, which is never the measured flow's. */
const meterFailed = (error: unknown): void => {
  console.error(
    JSON.stringify({
      error: error instanceof Error ? error.name : "unknown",
      outcome: "performanceMeterFailed",
    })
  );
};

/** `fn`, with a throw caught, logged and answered by `fallback` (nothing for a void `fn`). */
const guarded =
  <Args extends unknown[], Value>(
    fn: (...args: Args) => Value,
    fallback?: Value
  ) =>
  (...args: Args): Value => {
    try {
      return fn(...args);
    } catch (error) {
      meterFailed(error);
      return fallback as Value;
    }
  };

const unmeasured = (): void => {
  // Measuring failed to start; there is nothing to end.
};

/**
 * Measures flows by the difference of the Db's work counters and the clock around each call. A
 * reading costs no statement. Work done by another operation while a measured call awaits is
 * counted with it; the Account queue serializes most operations, so that is rare.
 */
export const performanceMeter = (
  context: PerformanceContext
): PerformanceMeter => {
  const tallies = new Map<string, Tally>();
  const write = (tally: Tally): void =>
    context.metrics.count({
      ...(context.accountId === undefined
        ? {}
        : { accountId: context.accountId }),
      ...(context.colo === undefined ? {} : { colo: context.colo }),
      count: tally.count,
      metric: "performance",
      outcome: tally.flow,
      reason: tally.reason,
      rowsRead: tally.rowsRead,
      statements: tally.statements,
      value: tally.ms,
      version: context.version,
    });
  return {
    flush: guarded(() => {
      const all = [...tallies.values()];
      tallies.clear();
      const keep =
        all.length > PERFORMANCE_POINT_LIMIT
          ? PERFORMANCE_POINT_LIMIT - 1
          : all.length;
      const kept = all.slice(0, keep);
      const [first, ...rest] = all.slice(keep);
      for (const tally of kept) {
        write(tally);
      }
      if (first) {
        const other = { ...first, reason: "other" };
        for (const tally of rest) {
          other.count += tally.count;
          other.ms += tally.ms;
          other.rowsRead += tally.rowsRead;
          other.statements += tally.statements;
        }
        write(other);
      }
    }),
    measure: guarded((flow, reason, startedAt) => {
      const started = startedAt ?? context.now();
      const before = context.work();
      return guarded(() => {
        const after = context.work();
        const key = `${flow} ${reason}`;
        const tally = tallies.get(key) ?? {
          count: 0,
          flow,
          ms: 0,
          reason,
          rowsRead: 0,
          statements: 0,
        };
        tally.count += 1;
        tally.ms += context.now() - started;
        tally.statements += after.statements - before.statements;
        tally.rowsRead += after.rowsRead - before.rowsRead;
        tallies.set(key, tally);
      });
    }, unmeasured),
  };
};
