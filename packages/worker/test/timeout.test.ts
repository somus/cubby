import { once } from "node:events";

import { afterEach, beforeEach, expect, test, vi } from "vitest";

import { raceTimer, withTimeout } from "../src/timeout";

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

test("leaves no timer pending once the work settles, answered or failed", async () => {
  expect(await withTimeout(10_000, () => Promise.resolve("answer"))).toBe(
    "answer"
  );
  expect(vi.getTimerCount()).toBe(0);
  await expect(
    withTimeout(10_000, () => Promise.reject(new Error("refused")))
  ).rejects.toThrow("refused");
  expect(vi.getTimerCount()).toBe(0);
});

test("aborts work that outlasts the deadline with a TimeoutError", async () => {
  // Work that ends only when it is aborted.
  const result = withTimeout(10_000, async (signal) => {
    await once(signal, "abort");
    throw signal.reason;
  });
  const timedOut = expect(result).rejects.toMatchObject({
    name: "TimeoutError",
  });
  await vi.advanceTimersByTimeAsync(9999);
  expect(vi.getTimerCount()).toBe(1);
  await vi.advanceTimersByTimeAsync(1);
  await timedOut;
  expect(vi.getTimerCount()).toBe(0);
});

test("a race leaves no timer pending once it settles, answered, failed or late", async () => {
  expect(await raceTimer(Promise.resolve("answer"), 10_000, "late")).toBe(
    "answer"
  );
  expect(vi.getTimerCount()).toBe(0);
  await expect(
    raceTimer(Promise.reject(new Error("refused")), 10_000, "late")
  ).rejects.toThrow("refused");
  expect(vi.getTimerCount()).toBe(0);
  // oxlint-disable-next-line promise/avoid-new -- a promise that never settles
  const late = raceTimer(new Promise<never>(() => {}), 10_000, "late");
  expect(vi.getTimerCount()).toBe(1);
  await vi.advanceTimersByTimeAsync(10_000);
  expect(await late).toBe("late");
  expect(vi.getTimerCount()).toBe(0);
});
