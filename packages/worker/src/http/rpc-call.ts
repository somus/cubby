/* oxlint-disable max-classes-per-file -- the call and the error that ends it at the total bound */
// The attempts of one idempotent Durable Object call: one hedge at the attempt deadline, retries
// after retryable errors, and a total bound. The called object joins attempts while the execution
// is pending (`src/rpc-join.ts`), then replays completed replies while its bounded cache keeps them.
// A call with effects is sent once, with or without a bound (`callOnce`).
import { deadline } from "../account/dqs";
import type { MetricOutcomes } from "../metrics/points";

/**
 * How long the first attempt may go unanswered before one hedge starts beside it on a fresh stub.
 * Measured on staging (edge in Marseille, objects in Tokyo), a healthy call's p99 is 1.4 to 1.8 s,
 * so at 2 s fewer than 1% of healthy calls get a duplicate; in the incident of 2026-10-15 calls hung
 * 13 to 25 s before failing with "Network connection lost.". workerd #7607 hedged at 500 ms, about
 * ten times its in-region round trip; here 500 ms is twice the 250 ms median and would duplicate a
 * large share of healthy calls.
 */
export const ATTEMPT_DEADLINE_MS = 2000;
/** Attempts of one call, the first and the hedge included: Cloudflare's retry example makes 3. */
export const MAX_ATTEMPTS = 3;
/**
 * The longest a bounded call waits for any answer. Past it the call fails with a retryable
 * `RpcDeadlineError`, which the edge answers with a 503.
 */
export const TOTAL_DEADLINE_MS = MAX_ATTEMPTS * ATTEMPT_DEADLINE_MS;
/**
 * The longest a Session or push connection waits for the ping that places an Account
 * (`placement.ts`); a ping past it is abandoned and the Account is placed on its next use. The
 * post-deploy sweep waits as long for each ping, then retries the target later. On
 * staging on 2026-10-27 a fresh Account's object sometimes answered nothing for 2 to 4 minutes, and
 * its ping held the Session's `waitUntil` to the 30 s limit. A healthy call's p99 across
 * continents is under 2 s (`ATTEMPT_DEADLINE_MS`), which leaves room for a first ping to create the
 * object and its schema.
 */
export const PLACEMENT_DEADLINE_MS = 10_000;
/**
 * The longest a read that waits on an Account's operation queue waits for any answer (ADR 0042).
 * On staging, 2026-10-20 to 10-27, the longest healthy JMAP requests took 12.3 to 15.6 s (writes
 * of one client and the reads queued behind them); only 20 of about 132,680 went past 15 s, all in
 * incidents, when an object answered nothing for 2 to 4 minutes. 25 s is 1.6 times the longest
 * healthy one and answers before Bulwark's 30 s request timeout.
 */
export const READ_DEADLINE_MS = 25_000;
/**
 * The longest a caller waits for a write's answer; past it the write may still run, and the caller
 * reports its outcome unknown (ADR 0042). Above the longest R2 deadline a write's own work can
 * reach, `R2_CALL_TIMEOUT_MS` plus a 25 MiB message at 1 MB/s (`transferDeadline`, about 34 s), so
 * a write the Account is still finishing is not cut short.
 */
export const WRITE_DEADLINE_MS = 40_000;
/**
 * The longest inbound delivery waits for the Account to commit a message before it queues the
 * retry under the same delivery id (ADR 0042). A healthy `deliver` took 152 ms at p50 and 1.1 s at
 * most on staging, 2026-10-20 to 10-27.
 */
export const DELIVERY_DEADLINE_MS = 15_000;
/** Full-jitter backoff before a retry: up to 100 ms times 2^attempt, as in Cloudflare's example. */
const BACKOFF_BASE_MS = 100;
/** The window of the per-isolate hedge budget. */
const HEDGE_WINDOW_MS = 10_000;
/** Hedges allowed per window: a tenth of the calls, and never fewer than one a second. */
const HEDGE_SHARE = 0.1;
const HEDGE_FLOOR = 10;
/**
 * How long an object stays slow (its first attempt answered after the attempt deadline) or lost
 * (its first attempt had not answered when the call gave up). A slow object gets no hedge; a lost
 * one gets one attempt, with no hedge and no retry, until a call to it is answered.
 */
const MARK_MS = 30_000;
/** The most objects one isolate remembers as slow, and as lost. */
const MAX_MARKED = 1000;

/** A call that no attempt answered within its deadline. */
export class RpcDeadlineError extends Error {
  readonly retryable = true;

  constructor(method: string, ms: number) {
    super(`${method} gave no answer within ${ms} ms`);
    this.name = "RpcDeadlineError";
  }
}

/** The DO method a failed call ran and how many attempts it made, for the edge's 503 log. */
export interface RpcFault {
  method: string;
  attempts: number;
}
const faults = new WeakMap<object, RpcFault>();

/** What the wrapper recorded about an error a DO call threw; undefined for any other error. */
export const rpcFault = (error: unknown): RpcFault | undefined =>
  typeof error === "object" && error !== null ? faults.get(error) : undefined;

export const noteFault = (error: unknown, fault: RpcFault): void => {
  if (typeof error === "object" && error !== null) {
    faults.set(error, fault);
  }
};

/** Cloudflare's rule: retry an idempotent call on `.retryable`, never on `.overloaded`. */
const retryable = (error: unknown): boolean =>
  typeof error === "object" &&
  error !== null &&
  (error as { retryable?: unknown }).retryable === true &&
  (error as { overloaded?: unknown }).overloaded !== true;

/** What happened since the last step. */
export type StepEvent =
  | { kind: "answered" }
  | { kind: "failed"; retryable: boolean }
  | { kind: "hedge"; allowed: boolean }
  | { kind: "backoff" }
  | { kind: "total" };

/** What the call does next. */
export type StepAction =
  | "return"
  | "fail"
  | "timeout"
  | "start"
  | "backoff"
  | "wait";

/**
 * The call's decision, a pure function of the attempts started and still running, and of the most
 * it may start. A retryable failure starts nothing while another attempt is in flight; once none
 * is, a retry follows a backoff. The hedge starts only when allowed and attempts remain.
 */
export const step = (
  state: { started: number; running: number; limit: number },
  event: StepEvent
): StepAction => {
  switch (event.kind) {
    case "answered": {
      return "return";
    }
    case "total": {
      return "timeout";
    }
    case "backoff": {
      return "start";
    }
    case "hedge": {
      return event.allowed && state.started < state.limit ? "start" : "wait";
    }
    default: {
      if (!event.retryable) {
        return "fail";
      }
      if (state.running > 0) {
        return "wait";
      }
      return state.started < state.limit ? "backoff" : "fail";
    }
  }
};

/** Hedges per namespace in this isolate, and the objects recently found slow or lost. */
interface HedgeBudget {
  windowAt: number;
  calls: number;
  hedges: number;
  slow: Map<string, number>;
  lost: Map<string, number>;
}
const budgets = new WeakMap<object, HedgeBudget>();

/** The hedge budget of one namespace, its window rolled forward to `now`. */
const budgetOf = (namespace: object, now: number): HedgeBudget => {
  let budget = budgets.get(namespace);
  if (!budget || now - budget.windowAt >= HEDGE_WINDOW_MS) {
    budget = {
      calls: 0,
      hedges: 0,
      lost: budget?.lost ?? new Map(),
      slow: budget?.slow ?? new Map(),
      windowAt: now,
    };
    budgets.set(namespace, budget);
  }
  return budget;
};

/** Where a call goes, for its hedge budget and the memory of slow and lost objects. */
export interface CallTarget {
  namespace: object;
  object: string;
  /**
   * Whether a call that gives up unanswered marks the object lost. Only Accounts are: one stalled
   * object among many. The Directory is one object every request needs, whose hedges and retries
   * are worth more than the duplicates they spare.
   */
  losable: boolean;
}

type Mark = "slow" | "lost";

const isMarked = (target: CallTarget, mark: Mark): boolean => {
  const now = Date.now();
  const at = budgetOf(target.namespace, now)[mark].get(target.object);
  return at !== undefined && now - at < MARK_MS;
};

const noteMark = (target: CallTarget, mark: Mark): void => {
  if (mark === "lost" && !target.losable) {
    return;
  }
  const marks = budgetOf(target.namespace, Date.now())[mark];
  marks.delete(target.object);
  marks.set(target.object, Date.now());
  if (marks.size > MAX_MARKED) {
    marks.delete(marks.keys().next().value ?? "");
  }
};

/** An answer shows the object is alive: it is no longer lost. */
const noteAnswered = (target: CallTarget): void => {
  budgetOf(target.namespace, Date.now()).lost.delete(target.object);
};

const mayHedge = (target: CallTarget): boolean => {
  const budget = budgetOf(target.namespace, Date.now());
  return (
    !isMarked(target, "slow") &&
    budget.hedges < Math.max(HEDGE_FLOOR, budget.calls * HEDGE_SHARE)
  );
};

/** One idempotent call, as the wrapper describes it. */
export interface IdempotentSpec<T> {
  method: string;
  /** The longest the call waits for any answer. */
  deadlineMs: number;
  target: CallTarget;
  /** Starts attempt `index` (1-based) on its own stub. */
  attempt: (index: number) => Promise<T>;
  /** Counts a hedge, retry or deadline of this call. */
  count: (outcome: MetricOutcomes["rpcCalls"], count: number) => void;
}

/** One attempt's outcome, tagged with the attempt it belongs to. */
type Settled<T> =
  | { index: number; ok: true; value: T }
  | { index: number; ok: false; error: unknown };
type TimerEvent = "hedge" | "backoff" | "total";
type Timer = ReturnType<typeof deadline<TimerEvent>>;

const settle = async <T>(
  attempt: (index: number) => Promise<T>,
  index: number
): Promise<Settled<T>> => {
  try {
    return { index, ok: true, value: await attempt(index) };
  } catch (error) {
    return { error, index, ok: false };
  }
};

/**
 * Runs an idempotent call: the first attempt; one hedge on a fresh stub if it has not answered
 * within `ATTEMPT_DEADLINE_MS` and the budget allows; a retry after a jittered backoff when every
 * running attempt has failed retryably. At most `MAX_ATTEMPTS` start, and only the first for an
 * object found lost. The first answer wins.
 */
class IdempotentCall<T> {
  readonly #spec: IdempotentSpec<T>;
  readonly #running = new Map<number, Promise<Settled<T>>>();
  readonly #total: Timer;
  readonly #limit: number;
  #timer: Timer | null = null;
  #started = 0;
  #hedgeArmed: boolean;
  #sawDeadline = false;
  #hedges = 0;
  #retries = 0;

  constructor(spec: IdempotentSpec<T>) {
    this.#spec = spec;
    this.#total = deadline<TimerEvent>(spec.deadlineMs, "total");
    const lost = isMarked(spec.target, "lost");
    this.#limit = lost ? 1 : MAX_ATTEMPTS;
    this.#hedgeArmed = !lost;
    budgetOf(spec.target.namespace, Date.now()).calls += 1;
  }

  async run(): Promise<T> {
    let timedOut = false;
    this.#start();
    try {
      for (;;) {
        // oxlint-disable-next-line no-await-in-loop -- each turn waits for the first attempt or timer
        const outcome = await Promise.race([
          ...this.#running.values(),
          ...(this.#timer ? [this.#timer.expired] : []),
          this.#total.expired,
        ]);
        const event = this.#event(outcome);
        const action = step(
          {
            limit: this.#limit,
            running: this.#running.size,
            started: this.#started,
          },
          event
        );
        if (action === "timeout") {
          timedOut = true;
          // The first attempt never answered: the object is lost, not slow.
          if (this.#running.has(1)) {
            noteMark(this.#spec.target, "lost");
          }
          throw new RpcDeadlineError(this.#spec.method, this.#spec.deadlineMs);
        }
        if (
          typeof outcome !== "string" &&
          (action === "return" || action === "fail")
        ) {
          return this.#finish(outcome);
        }
        this.#act(action, event);
      }
    } catch (error) {
      noteFault(error, { attempts: this.#started, method: this.#spec.method });
      throw error;
    } finally {
      this.#timer?.cancel();
      this.#total.cancel();
      this.#report(timedOut);
    }
  }

  #start(): void {
    this.#started += 1;
    this.#running.set(this.#started, settle(this.#spec.attempt, this.#started));
    if (this.#hedgeArmed && !this.#timer) {
      this.#timer = deadline<TimerEvent>(ATTEMPT_DEADLINE_MS, "hedge");
    }
  }

  #event(outcome: Settled<T> | TimerEvent): StepEvent {
    if (outcome === "total") {
      return { kind: "total" };
    }
    if (outcome === "hedge" || outcome === "backoff") {
      this.#timer = null;
      if (outcome === "backoff") {
        return { kind: "backoff" };
      }
      this.#sawDeadline = true;
      const allowed = this.#hedgeArmed && mayHedge(this.#spec.target);
      this.#hedgeArmed = false;
      return { allowed, kind: "hedge" };
    }
    this.#running.delete(outcome.index);
    return outcome.ok
      ? { kind: "answered" }
      : { kind: "failed", retryable: retryable(outcome.error) };
  }

  #act(action: StepAction, event: StepEvent): void {
    if (action === "backoff") {
      this.#timer?.cancel();
      this.#timer = deadline<TimerEvent>(
        Math.random() * BACKOFF_BASE_MS * 2 ** this.#started,
        "backoff"
      );
    } else if (action === "start") {
      if (event.kind === "hedge") {
        this.#hedges += 1;
        budgetOf(this.#spec.target.namespace, Date.now()).hedges += 1;
      } else {
        this.#retries += 1;
      }
      this.#start();
    }
  }

  /** The winning answer, or the error that ends the call. */
  #finish(outcome: Settled<T>): T {
    if (!outcome.ok) {
      throw outcome.error;
    }
    noteAnswered(this.#spec.target);
    // The first attempt answered after the deadline: the object is slow, not lost.
    if (outcome.index === 1 && this.#sawDeadline) {
      noteMark(this.#spec.target, "slow");
    }
    return outcome.value;
  }

  #report(timedOut: boolean): void {
    if (this.#hedges > 0) {
      this.#spec.count("hedged", this.#hedges);
    }
    if (this.#retries > 0) {
      this.#spec.count("retried", this.#retries);
    }
    if (timedOut) {
      this.#spec.count("deadline", 1);
    }
  }
}

export const callIdempotent = <T>(spec: IdempotentSpec<T>): Promise<T> =>
  new IdempotentCall(spec).run();

/** A call with effects, sent once, as the wrapper describes it. */
export interface OnceSpec<T> {
  method: string;
  /** How long the caller waits before it gives up and the outcome is unknown. */
  deadlineMs: number;
  target: CallTarget;
  attempt: () => Promise<T>;
  /** Counts the deadline of this call. */
  count: (outcome: MetricOutcomes["rpcCalls"], count: number) => void;
}

const LATE = Symbol("late");

/**
 * Sends a call with effects once and waits for it at most `deadlineMs`. Past that it fails with an
 * `RpcDeadlineError` and the object is lost, though the call may still run: its outcome is unknown
 * to the caller.
 */
export const callOnce = async <T>(spec: OnceSpec<T>): Promise<T> => {
  const late = deadline(spec.deadlineMs, LATE);
  try {
    const answer = await Promise.race([spec.attempt(), late.expired]);
    if (answer === LATE) {
      noteMark(spec.target, "lost");
      spec.count("deadline", 1);
      throw new RpcDeadlineError(spec.method, spec.deadlineMs);
    }
    noteAnswered(spec.target);
    return answer;
  } catch (error) {
    noteFault(error, { attempts: 1, method: spec.method });
    throw error;
  } finally {
    late.cancel();
  }
};
