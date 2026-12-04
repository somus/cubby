// The Durable Object call policy. Time is faked: each check counts stubs made, attempts started and
// points counted, never how long anything took.
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

import { deadline } from "../../src/account/dqs";
import { internalContext } from "../../src/contracts";
import type { InternalContext } from "../../src/contracts";
import type { Env } from "../../src/env";
import {
  account,
  directory,
  directoryStub,
  RpcDeadlineError,
  rpcFault,
} from "../../src/http/rpc";
import {
  ATTEMPT_DEADLINE_MS,
  MAX_ATTEMPTS,
  READ_DEADLINE_MS,
  step,
  TOTAL_DEADLINE_MS,
  WRITE_DEADLINE_MS,
} from "../../src/http/rpc-call";

const ctx = internalContext("marker", "request");

beforeEach(() => {
  vi.useFakeTimers();
  // The longest backoff, so a retry starts at a known time.
  vi.spyOn(Math, "random").mockReturnValue(1);
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

/** A workerd-style transport error. */
const lost = (flags: { overloaded?: boolean } = {}) =>
  Object.assign(new Error("Network connection lost."), {
    retryable: true,
    ...flags,
  });

// oxlint-disable-next-line promise/avoid-new -- a call that never answers
const never = () => new Promise<never>(() => {});

/** An answer that arrives `ms` after the attempt starts. */
const after = (ms: number, value: unknown) => () => deadline(ms, value).expired;

/** An attempt that fails with `fault`, after `ms`. */
const failing =
  (fault: unknown, ms = 0) =>
  async (): Promise<never> => {
    await deadline(ms, null).expired;
    throw fault;
  };

/**
 * A namespace whose every stub answers `method` with the next of `answers`, in the order the
 * attempts start. It records the stubs made, with their options, and the context of every call.
 */
const namespace = (method: string, answers: (() => Promise<unknown>)[]) => {
  const counts = { calls: 0, stubs: 0 };
  const contexts: InternalContext[] = [];
  const options: unknown[] = [];
  const get = (_id: unknown, option?: unknown) => {
    counts.stubs += 1;
    options.push(option);
    return {
      [method]: (context: InternalContext) => {
        contexts.push(context);
        const answer = answers[counts.calls] ?? never;
        counts.calls += 1;
        return answer();
      },
    };
  };
  return {
    contexts,
    counts,
    ns: { get, idFromName: (name: string) => name },
    options,
  };
};

/** A METRICS binding that keeps its points. */
const dataset = () => {
  const points: AnalyticsEngineDataPoint[] = [];
  return {
    binding: {
      writeDataPoint: (point: AnalyticsEngineDataPoint) => points.push(point),
    },
    counted: () =>
      points.map((point) => [
        point.indexes?.[0],
        point.blobs?.[2],
        point.blobs?.[3],
        point.doubles?.[0],
      ]),
  };
};

const directoryOf = (
  method: string,
  answers: (() => Promise<unknown>)[],
  hint?: string
) => {
  const made = namespace(method, answers);
  const metrics = dataset();
  return {
    ...made,
    metrics,
    rpc: directory({
      DIRECTORY: made.ns,
      DIRECTORY_LOCATION_HINT: hint,
      METRICS: metrics.binding,
    } as unknown as Env),
  };
};

const accountOf = (
  method: string,
  answers: (() => Promise<unknown>)[],
  hint?: DurableObjectLocationHint
) => {
  const made = namespace(method, answers);
  const metrics = dataset();
  return {
    ...made,
    metrics,
    rpc: account(
      { ACCOUNT: made.ns, METRICS: metrics.binding } as unknown as Env,
      "a",
      hint ? { hint } : {}
    ),
  };
};

/** Settles `promise` into a value or an error without an unhandled rejection. */
const outcome = async (
  promise: Promise<unknown>
): Promise<{ value: unknown } | { error: unknown }> => {
  try {
    return { value: await promise };
  } catch (error) {
    return { error };
  }
};

const state = (started: number, running: number, limit = MAX_ATTEMPTS) => ({
  limit,
  running,
  started,
});

describe("the step decision", () => {
  test("an answer returns, the total bound times out, a backoff starts the retry", () => {
    expect(step(state(1, 0), { kind: "answered" })).toBe("return");
    expect(step(state(2, 1), { kind: "total" })).toBe("timeout");
    expect(step(state(1, 0), { kind: "backoff" })).toBe("start");
  });

  test("the hedge starts only when allowed and attempts remain", () => {
    expect(step(state(1, 1), { allowed: true, kind: "hedge" })).toBe("start");
    expect(step(state(1, 1), { allowed: false, kind: "hedge" })).toBe("wait");
    expect(step(state(MAX_ATTEMPTS, 1), { allowed: true, kind: "hedge" })).toBe(
      "wait"
    );
  });

  test("a retryable failure waits for an attempt in flight, else backs off until attempts run out", () => {
    const failed = { kind: "failed", retryable: true } as const;
    expect(step(state(2, 1), failed)).toBe("wait");
    expect(step(state(1, 0), failed)).toBe("backoff");
    expect(step(state(MAX_ATTEMPTS, 0), failed)).toBe("fail");
    expect(step(state(1, 1), { kind: "failed", retryable: false })).toBe(
      "fail"
    );
  });

  test("a call limited to one attempt neither hedges nor retries", () => {
    expect(step(state(1, 1, 1), { allowed: true, kind: "hedge" })).toBe("wait");
    expect(step(state(1, 0, 1), { kind: "failed", retryable: true })).toBe(
      "fail"
    );
  });
});

describe("idempotent calls", () => {
  test("a retryable error is retried on a fresh stub, and the retry is counted", async () => {
    const { counts, metrics, rpc } = directoryOf("serverSettings", [
      failing(lost()),
      () => Promise.resolve({ canonicalHost: "mail.example.com" }),
    ]);
    const result = outcome(rpc.serverSettings(ctx));
    await vi.advanceTimersByTimeAsync(200);
    expect(await result).toEqual({
      value: { canonicalHost: "mail.example.com" },
    });
    // The wrapper's own stub, one fresh stub for the next call after the failure, one for the retry.
    expect(counts).toEqual({ calls: 2, stubs: 3 });
    expect(metrics.counted()).toEqual([
      ["rpcCalls", "retried", "serverSettings", 1],
    ]);
    expect(vi.getTimerCount()).toBe(0);
  });

  test("an overloaded error is not retried", async () => {
    const error = lost({ overloaded: true });
    const { counts, rpc } = directoryOf("verifyCredential", [failing(error)]);
    const result = outcome(rpc.verifyCredential(ctx, "secret"));
    await vi.advanceTimersByTimeAsync(0);
    expect(await result).toEqual({ error });
    expect(counts.calls).toBe(1);
    expect(rpcFault(error)).toEqual({
      attempts: 1,
      method: "verifyCredential",
    });
    expect(vi.getTimerCount()).toBe(0);
  });

  test("an error that is not retryable is not retried", async () => {
    const error = new Error("410 Account disabled");
    const { counts, rpc } = accountOf("currentState", [failing(error)]);
    const result = outcome(rpc.currentState(ctx));
    await vi.advanceTimersByTimeAsync(0);
    expect(await result).toEqual({ error });
    expect(counts.calls).toBe(1);
  });

  test("a call fails once each of its attempts failed retryably", async () => {
    const errors = [lost(), lost(), lost()];
    const { counts, rpc } = directoryOf(
      "resolveShareToken",
      errors.map((error) => failing(error))
    );
    const result = outcome(rpc.resolveShareToken(ctx, "token"));
    await vi.advanceTimersByTimeAsync(1000);
    expect(await result).toEqual({ error: errors[2] });
    expect(counts.calls).toBe(MAX_ATTEMPTS);
    expect(rpcFault(errors[2])).toEqual({
      attempts: MAX_ATTEMPTS,
      method: "resolveShareToken",
    });
    expect(vi.getTimerCount()).toBe(0);
  });

  test("a hung attempt gets one hedge at the deadline, on a fresh stub with the same callId", async () => {
    const { contexts, counts, metrics, rpc } = directoryOf("serverSettings", [
      never,
      () => Promise.resolve({ answered: 2 }),
    ]);
    const result = outcome(rpc.serverSettings(ctx));
    await vi.advanceTimersByTimeAsync(ATTEMPT_DEADLINE_MS - 1);
    expect(counts.calls).toBe(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(await result).toEqual({ value: { answered: 2 } });
    expect(counts).toEqual({ calls: 2, stubs: 2 });
    const [first, second] = contexts;
    expect(first?.callId).toEqual(expect.any(String));
    expect(second?.callId).toBe(first?.callId);
    expect(first?.requestId).toBe(ctx.requestId);
    expect(metrics.counted()).toEqual([
      ["rpcCalls", "hedged", "serverSettings", 1],
    ]);
  });

  test("each call has its own callId", async () => {
    const { contexts, rpc } = directoryOf("vapid", [
      () => Promise.resolve(null),
      () => Promise.resolve(null),
    ]);
    await rpc.vapid(ctx);
    await rpc.vapid(ctx);
    expect(contexts[0]?.callId).not.toBe(contexts[1]?.callId);
  });

  test("a slow attempt that answers first still wins, and the object then gets no hedge", async () => {
    const { counts, rpc } = directoryOf("serverSettings", [
      after(ATTEMPT_DEADLINE_MS + 100, { answered: 1 }),
      never,
      never,
    ]);
    const result = outcome(rpc.serverSettings(ctx));
    await vi.advanceTimersByTimeAsync(ATTEMPT_DEADLINE_MS + 100);
    expect(await result).toEqual({ value: { answered: 1 } });
    expect(counts.calls).toBe(2);
    // Slow, not lost: the next call to it waits without a duplicate.
    const next = outcome(rpc.serverSettings(ctx));
    await vi.advanceTimersByTimeAsync(TOTAL_DEADLINE_MS);
    expect(counts.calls).toBe(3);
    expect(await next).toEqual({ error: expect.any(RpcDeadlineError) });
  });

  test("a retryable failure while the hedge is in flight starts nothing; the hedge answers", async () => {
    const { counts, rpc } = directoryOf("verifyCredential", [
      failing(lost(), ATTEMPT_DEADLINE_MS + 100),
      after(500, { userId: "u" }),
    ]);
    const result = outcome(rpc.verifyCredential(ctx, "secret"));
    await vi.advanceTimersByTimeAsync(ATTEMPT_DEADLINE_MS + 500);
    expect(await result).toEqual({ value: { userId: "u" } });
    expect(counts.calls).toBe(2);
  });

  test("a losing attempt that fails after the winner raises no unhandled rejection", async () => {
    const unhandled = vi.fn();
    process.on("unhandledRejection", unhandled);
    try {
      const { rpc } = directoryOf("serverSettings", [
        failing(new Error("late"), ATTEMPT_DEADLINE_MS + 1000),
        () => Promise.resolve({ answered: 2 }),
      ]);
      const result = outcome(rpc.serverSettings(ctx));
      await vi.advanceTimersByTimeAsync(ATTEMPT_DEADLINE_MS + 2000);
      expect(await result).toEqual({ value: { answered: 2 } });
      await vi.runAllTimersAsync();
      expect(unhandled).not.toHaveBeenCalled();
    } finally {
      process.off("unhandledRejection", unhandled);
    }
  });

  test("the total bound fails a bounded call that no attempt answers, after one hedge", async () => {
    const { counts, metrics, rpc } = directoryOf("verifyCredential", []);
    const result = outcome(rpc.verifyCredential(ctx, "secret"));
    await vi.advanceTimersByTimeAsync(TOTAL_DEADLINE_MS - 1);
    expect(counts.calls).toBe(2);
    await vi.advanceTimersByTimeAsync(1);
    const { error } = (await result) as { error: unknown };
    expect(error).toBeInstanceOf(RpcDeadlineError);
    expect((error as RpcDeadlineError).retryable).toBe(true);
    expect(rpcFault(error)).toEqual({
      attempts: 2,
      method: "verifyCredential",
    });
    expect(metrics.counted()).toEqual([
      ["rpcCalls", "hedged", "verifyCredential", 1],
      ["rpcCalls", "deadline", "verifyCredential", 1],
    ]);
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(TOTAL_DEADLINE_MS);
    expect(counts.calls).toBe(2);
  });

  test("the isolate's hedge budget stops hedges past one a second when calls are few", async () => {
    const { counts, rpc } = directoryOf("resolveRecipient", []);
    for (let call = 0; call < 11; call += 1) {
      void outcome(rpc.resolveRecipient(ctx, `r${call}@example.com`));
    }
    await vi.advanceTimersByTimeAsync(ATTEMPT_DEADLINE_MS);
    // Eleven calls, ten hedges: the floor of one a second over the 10 s window.
    expect(counts.calls).toBe(21);
  });

  test("currentState waits on the Account queue: hedged once, answered up to the read deadline", async () => {
    const { counts, rpc } = accountOf("currentState", [
      after(READ_DEADLINE_MS - 1, { accountId: "a", changed: {} }),
    ]);
    const result = outcome(rpc.currentState(ctx));
    await vi.advanceTimersByTimeAsync(READ_DEADLINE_MS - 1);
    expect(await result).toEqual({ value: { accountId: "a", changed: {} } });
    expect(counts.calls).toBe(2);
  });

  test("a queued read no attempt answers fails at the read deadline, and the object is then lost", async () => {
    const { counts, metrics, rpc } = accountOf("currentState", []);
    const result = outcome(rpc.currentState(ctx));
    await vi.advanceTimersByTimeAsync(READ_DEADLINE_MS - 1);
    expect(counts.calls).toBe(2);
    await vi.advanceTimersByTimeAsync(1);
    const { error } = (await result) as { error: unknown };
    expect(error).toBeInstanceOf(RpcDeadlineError);
    expect(metrics.counted()).toEqual([
      ["rpcCalls", "hedged", "currentState", 1],
      ["rpcCalls", "deadline", "currentState", 1],
    ]);
    // Lost: the next call gets one attempt, no hedge, until the mark expires.
    const next = outcome(rpc.currentState(ctx));
    await vi.advanceTimersByTimeAsync(READ_DEADLINE_MS);
    expect(counts.calls).toBe(3);
    expect(await next).toEqual({ error: expect.any(RpcDeadlineError) });
  });

  test("a lost object's call is not retried after a retryable error, and the mark lasts 30 s", async () => {
    const error = lost();
    const { counts, rpc } = accountOf("mayUpload", [
      never,
      never,
      failing(error),
      failing(lost()),
      () => Promise.resolve(true),
    ]);
    void outcome(rpc.mayUpload(ctx, 1));
    await vi.advanceTimersByTimeAsync(READ_DEADLINE_MS);
    expect(counts.calls).toBe(2);
    const failed = outcome(rpc.mayUpload(ctx, 1));
    await vi.advanceTimersByTimeAsync(1000);
    expect(await failed).toEqual({ error });
    expect(counts.calls).toBe(3);
    // 30 s after it was found lost, the object gets its retry again.
    await vi.advanceTimersByTimeAsync(30_000 - 1000);
    const retried = outcome(rpc.mayUpload(ctx, 1));
    await vi.advanceTimersByTimeAsync(1000);
    expect(await retried).toEqual({ value: true });
    expect(counts.calls).toBe(5);
  });

  test("an answer clears the lost mark at once", async () => {
    const { counts, rpc } = accountOf("mayUpload", [
      never,
      never,
      () => Promise.resolve(true),
      failing(lost()),
      () => Promise.resolve(true),
    ]);
    void outcome(rpc.mayUpload(ctx, 1));
    await vi.advanceTimersByTimeAsync(READ_DEADLINE_MS);
    // Lost: one attempt, which answers.
    expect(await rpc.mayUpload(ctx, 1)).toBe(true);
    expect(counts.calls).toBe(3);
    // Alive again: a retryable failure is retried, well within the 30 s mark.
    const retried = outcome(rpc.mayUpload(ctx, 1));
    await vi.advanceTimersByTimeAsync(1000);
    expect(await retried).toEqual({ value: true });
    expect(counts.calls).toBe(5);
  });

  test("a call past its deadline leaves the next call a fresh stub", async () => {
    const { counts, rpc } = accountOf("mayUpload", [
      never,
      never,
      () => Promise.resolve(true),
    ]);
    void outcome(rpc.mayUpload(ctx, 1));
    await vi.advanceTimersByTimeAsync(READ_DEADLINE_MS);
    // The shared stub, the hedge's, and the shared stub's replacement.
    expect(counts.stubs).toBe(3);
    expect(await rpc.mayUpload(ctx, 1)).toBe(true);
    expect(counts).toEqual({ calls: 3, stubs: 3 });
  });

  test("the Directory is never marked lost: its next call is hedged again", async () => {
    const { counts, rpc } = directoryOf("verifyCredential", []);
    void outcome(rpc.verifyCredential(ctx, "secret"));
    await vi.advanceTimersByTimeAsync(TOTAL_DEADLINE_MS);
    expect(counts.calls).toBe(2);
    void outcome(rpc.verifyCredential(ctx, "secret"));
    await vi.advanceTimersByTimeAsync(ATTEMPT_DEADLINE_MS);
    expect(counts.calls).toBe(4);
  });

  test("a call that failed fast leaves the object unmarked", async () => {
    const errors = [lost(), lost(), lost()];
    const { counts, rpc } = accountOf("mayUpload", [
      ...errors.map((error) => failing(error)),
      never,
      () => Promise.resolve(true),
    ]);
    const first = outcome(rpc.mayUpload(ctx, 1));
    await vi.advanceTimersByTimeAsync(1000);
    expect(await first).toEqual({ error: errors[2] });
    const next = outcome(rpc.mayUpload(ctx, 1));
    await vi.advanceTimersByTimeAsync(ATTEMPT_DEADLINE_MS);
    expect(await next).toEqual({ value: true });
    expect(counts.calls).toBe(5);
  });

  test("fresh stubs keep the location hint", async () => {
    const { options, rpc } = accountOf(
      "mayUpload",
      [never, () => Promise.resolve(true)],
      "weur"
    );
    const result = outcome(rpc.mayUpload(ctx, 1));
    await vi.advanceTimersByTimeAsync(ATTEMPT_DEADLINE_MS);
    expect(await result).toEqual({ value: true });
    expect(options).toEqual([
      { locationHint: "weur" },
      { locationHint: "weur" },
    ]);
  });
});

describe("the Directory's placement", () => {
  test("every stub, a retry's fresh one too, carries DIRECTORY_LOCATION_HINT", async () => {
    const { options, rpc } = directoryOf(
      "verifyCredential",
      [never, () => Promise.resolve(null)],
      "weur"
    );
    const result = outcome(rpc.verifyCredential(ctx, "secret"));
    await vi.advanceTimersByTimeAsync(ATTEMPT_DEADLINE_MS);
    expect(await result).toEqual({ value: null });
    expect(options).toEqual([
      { locationHint: "weur" },
      { locationHint: "weur" },
    ]);
  });

  test("DIRECTORY_NAME names the live object, `directory` while unset or empty", () => {
    const named: string[] = [];
    const env = {
      DIRECTORY: {
        get: () => ({}),
        idFromName: (name: string) => named.push(name),
      },
    } as unknown as Env;
    directoryStub(env);
    directoryStub({ ...env, DIRECTORY_NAME: "" });
    directoryStub({ ...env, DIRECTORY_NAME: "directory-2" });
    directoryStub(env, "rehearsal");
    expect(named).toEqual([
      "directory",
      "directory",
      "directory-2",
      "rehearsal",
    ]);
  });

  test("an unknown DIRECTORY_LOCATION_HINT passes no hint and is logged once", () => {
    const logged = vi.spyOn(console, "error").mockImplementation(() => {
      // Kept out of the test output.
    });
    const { ns, options } = namespace("runScheduled", []);
    const env = {
      DIRECTORY: ns,
      DIRECTORY_LOCATION_HINT: "moon-1",
    } as unknown as Env;
    directoryStub(env);
    directoryStub(env);
    expect(options).toEqual([undefined, undefined]);
    expect(logged.mock.calls).toEqual([
      [
        JSON.stringify({
          outcome: "directoryLocationHintUnknown",
          value: "moon-1",
        }),
      ],
    ]);
  });
});

describe("JMAP requests", () => {
  const read = {
    methodCalls: [
      ["Mailbox/get", { accountId: "a" }, "0"],
      ["Email/query", { accountId: "a" }, "1"],
    ],
    using: [],
  };
  const write = {
    methodCalls: [
      ["Email/get", { accountId: "a" }, "0"],
      ["Email/set", { accountId: "a" }, "1"],
    ],
    using: [],
  };

  test.each(["Email/get", "Import/get", "Import/changes"])(
    "a read-only %s request is retried",
    async (name) => {
      const { counts, rpc } = accountOf("jmap", [
        failing(lost()),
        () => Promise.resolve({ methodResponses: [] }),
      ]);
      const result = outcome(
        rpc.jmap(ctx, {
          ...read,
          methodCalls: [[name, { accountId: "a" }, "0"]],
        })
      );
      await vi.advanceTimersByTimeAsync(200);
      expect(await result).toEqual({ value: { methodResponses: [] } });
      expect(counts.calls).toBe(2);
    }
  );

  test.each([
    ["a write", write],
    ["Import/set", { methodCalls: [["Import/set", {}, "0"]] }],
    ["no calls", { methodCalls: [], using: [] }],
    ["a body that is not a Request", "nope"],
    ["Share/uploadUrl", { methodCalls: [["Share/uploadUrl", {}, "0"]] }],
    ["an unregistered name", { methodCalls: [["Nope/get", {}, "0"]] }],
  ])(
    "a request with %s is sent once, never hedged, with no callId",
    async (_case, body) => {
      const error = lost();
      const { contexts, counts, rpc } = accountOf("jmap", [failing(error)]);
      const forwarded = { ...ctx, callId: "forwarded" };
      const result = outcome(rpc.jmap(forwarded, body));
      await vi.advanceTimersByTimeAsync(TOTAL_DEADLINE_MS * 2);
      expect(await result).toEqual({ error });
      expect(rpcFault(error)).toEqual({ attempts: 1, method: "jmap" });
      expect(counts.calls).toBe(1);
      expect(contexts[0]).not.toHaveProperty("callId");
      const hung = accountOf("jmap", []);
      void outcome(hung.rpc.jmap(ctx, body));
      await vi.advanceTimersByTimeAsync(TOTAL_DEADLINE_MS * 2);
      expect(hung.counts.calls).toBe(1);
    }
  );

  test("a read-only request is hedged once but not cut off at the bounded calls' deadline", async () => {
    const { counts, rpc } = accountOf("jmap", [
      after(TOTAL_DEADLINE_MS * 3, { long: true }),
    ]);
    const result = outcome(rpc.jmap(ctx, read));
    await vi.advanceTimersByTimeAsync(TOTAL_DEADLINE_MS * 3);
    expect(await result).toEqual({ value: { long: true } });
    expect(counts.calls).toBe(2);
  });
});

describe("calls with effects", () => {
  test("a write no answer comes for fails at the write deadline, and the object is then lost", async () => {
    const { counts, metrics, rpc } = accountOf("jmap", []);
    const write = { methodCalls: [["Email/set", { accountId: "a" }, "0"]] };
    const result = outcome(rpc.jmap(ctx, write));
    await vi.advanceTimersByTimeAsync(WRITE_DEADLINE_MS - 1);
    expect(counts.calls).toBe(1);
    await vi.advanceTimersByTimeAsync(1);
    const { error } = (await result) as { error: unknown };
    expect(error).toBeInstanceOf(RpcDeadlineError);
    expect(rpcFault(error)).toEqual({ attempts: 1, method: "jmap" });
    expect(metrics.counted()).toEqual([["rpcCalls", "deadline", "jmap", 1]]);
    expect(vi.getTimerCount()).toBe(0);
    // A read of the lost object gets one attempt and no hedge.
    void outcome(
      rpc.jmap(ctx, { methodCalls: [["Email/get", { accountId: "a" }, "0"]] })
    );
    await vi.advanceTimersByTimeAsync(ATTEMPT_DEADLINE_MS * 2);
    expect(counts.calls).toBe(2);
  });

  test("a write past its deadline leaves a fresh stub, and its answer later clears the lost mark", async () => {
    const write = { methodCalls: [["Email/set", { accountId: "a" }, "0"]] };
    const read = { methodCalls: [["Email/get", { accountId: "a" }, "0"]] };
    const { counts, rpc } = accountOf("jmap", [
      never,
      () => Promise.resolve({ methodResponses: [] }),
      never,
      () => Promise.resolve({ methodResponses: [] }),
    ]);
    void outcome(rpc.jmap(ctx, write));
    await vi.advanceTimersByTimeAsync(WRITE_DEADLINE_MS);
    expect(counts.stubs).toBe(2);
    await rpc.jmap(ctx, write);
    expect(counts).toEqual({ calls: 2, stubs: 2 });
    // Answered, so no longer lost: a hung read is hedged again.
    const hedged = outcome(rpc.jmap(ctx, read));
    await vi.advanceTimersByTimeAsync(ATTEMPT_DEADLINE_MS);
    expect(await hedged).toEqual({ value: { methodResponses: [] } });
    expect(counts.calls).toBe(4);
  });

  test("a write answered before its deadline leaves no timer", async () => {
    const { rpc } = accountOf("recordUpload", [() => Promise.resolve(true)]);
    await rpc.recordUpload(ctx, {} as never);
    expect(vi.getTimerCount()).toBe(0);
  });

  test("are never retried, and the next call gets a fresh stub", async () => {
    const error = lost();
    const { counts, rpc } = directoryOf("updateUsage", [
      failing(error),
      () => Promise.resolve(),
    ]);
    const first = outcome(rpc.updateUsage(ctx, "a", 1, 1));
    await vi.advanceTimersByTimeAsync(0);
    expect(await first).toEqual({ error });
    await vi.advanceTimersByTimeAsync(TOTAL_DEADLINE_MS);
    expect(counts).toEqual({ calls: 1, stubs: 2 });
    expect(rpcFault(error)).toEqual({ attempts: 1, method: "updateUsage" });
    await rpc.updateUsage(ctx, "a", 1, 1);
    expect(counts).toEqual({ calls: 2, stubs: 2 });
  });

  test("share one stub while they succeed", async () => {
    const { counts, rpc } = accountOf("deliver", [
      () => Promise.resolve({}),
      () => Promise.resolve({}),
    ]);
    await rpc.deliver(ctx, {} as never, {} as never);
    await rpc.deliver(ctx, {} as never, {} as never);
    expect(counts).toEqual({ calls: 2, stubs: 1 });
  });

  test("a failed hedge leaves the shared stub in place", async () => {
    const { counts, rpc } = directoryOf("serverSettings", [
      after(ATTEMPT_DEADLINE_MS + 100, { answered: 1 }),
      failing(lost()),
    ]);
    const result = outcome(rpc.serverSettings(ctx));
    await vi.advanceTimersByTimeAsync(ATTEMPT_DEADLINE_MS + 100);
    expect(await result).toEqual({ value: { answered: 1 } });
    // The wrapper's stub and the hedge's; the hedge's failure made no third.
    expect(counts.stubs).toBe(2);
  });

  test("a wrapped stub is not a thenable", async () => {
    const { rpc } = accountOf("deliver", []);
    expect(await Promise.resolve(rpc)).toBe(rpc);
  });
});

/** Objects by name: each answers `deliver` with its name, or refuses as a former object. */
const objects = (moved: Record<string, number>) => {
  const named: string[] = [];
  const get = (id: string, option?: unknown) => ({
    deliver: () => {
      named.push(`${id}${option ? " hinted" : ""}`);
      const next = moved[id];
      return next === undefined
        ? Promise.resolve(id)
        : Promise.reject(new Error(`accountMoved:${next}`));
    },
  });
  return {
    env: {
      ACCOUNT: { get, idFromName: (name: string) => name },
    } as unknown as Env,
    named,
  };
};

describe("a moved Account's former object", () => {
  test("refers a call it did not run to the new generation, which this isolate then calls first", async () => {
    const { env, named } = objects({ "acct-1": 2 });
    const first = account(env, "acct-1", { hint: "weur" });
    await expect(first.deliver(ctx, {} as never, {} as never)).resolves.toBe(
      "acct-1-g2"
    );
    // The hint applies only to the object a call may create: the stale one, not the referral.
    expect(named).toEqual(["acct-1 hinted", "acct-1-g2"]);
    named.length = 0;
    await account(env, "acct-1").deliver(ctx, {} as never, {} as never);
    expect(named).toEqual(["acct-1-g2"]);
  });

  test("never goes back to an older generation, and stops after three referrals", async () => {
    const back = objects({ "acct-2-g3": 1 });
    await expect(
      account(back.env, "acct-2", { generation: 3 }).deliver(
        ctx,
        {} as never,
        {} as never
      )
    ).rejects.toThrow("503 accountReferral: generation 3 referred to 1");
    const loop = objects({
      "acct-3": 1,
      "acct-3-g1": 2,
      "acct-3-g2": 3,
      "acct-3-g3": 4,
    });
    // The referral not followed leaves as another error, which no caller further out follows.
    await expect(
      account(loop.env, "acct-3").deliver(ctx, {} as never, {} as never)
    ).rejects.toThrow("503 accountReferral: generation 3 referred to 4");
    expect(loop.named).toHaveLength(4);
  });

  test.each([
    "Error: accountMoved:2",
    "copy source failed: accountMoved:2",
    "accountMoved:2 (wrapped)",
  ])(
    "follows only a refusal that is the whole message, not %j",
    async (message) => {
      const named: string[] = [];
      const wrapped = {
        ACCOUNT: {
          get: (name: string) => ({
            deliver: () => {
              named.push(name);
              return Promise.reject(new Error(message));
            },
          }),
          idFromName: (name: string) => name,
        },
      } as unknown as Env;
      await expect(
        account(wrapped, "acct-4").deliver(ctx, {} as never, {} as never)
      ).rejects.toThrow(message);
      expect(named).toEqual(["acct-4"]);
    }
  );
});
