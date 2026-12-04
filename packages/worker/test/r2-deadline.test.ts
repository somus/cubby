import { afterEach, describe, expect, it, vi } from "vitest";

import { boundedBucket, R2_CALL_TIMEOUT_MS } from "../src/r2-deadline";
import { errorStatus } from "../src/status-error";

// oxlint-disable-next-line promise/avoid-new -- an R2 call that never settles
const never = (): Promise<never> => new Promise(() => {});

/** `promise`'s outcome so far: "pending", "resolved" or its rejection. */
const outcome = (promise: Promise<unknown>): (() => unknown) => {
  let settled: unknown = "pending";
  void (async () => {
    try {
      await promise;
      settled = "resolved";
    } catch (error) {
      settled = error;
    }
  })();
  return () => settled;
};

describe("boundedBucket", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("fails a list that never settles with a retryable 503 at R2_CALL_TIMEOUT_MS", async () => {
    vi.useFakeTimers();
    const bucket = boundedBucket({ list: never } as unknown as R2Bucket);
    const listed = outcome(bucket.list({ prefix: "acct/" }));
    await vi.advanceTimersByTimeAsync(R2_CALL_TIMEOUT_MS - 1);
    expect(listed()).toBe("pending");
    await vi.advanceTimersByTimeAsync(1);
    expect(errorStatus(listed())).toBe(503);
  });

  it("deletes a key list in batches of 100, each with its own deadline", async () => {
    vi.useFakeTimers();
    const batches: number[] = [];
    const bucket = boundedBucket({
      delete: async (keys: string[]) => {
        batches.push(keys.length);
        // Each batch takes most of a call's deadline: the whole list takes far longer than one.
        // oxlint-disable-next-line promise/avoid-new -- a batch that takes its time
        await new Promise((resolve) => {
          setTimeout(resolve, R2_CALL_TIMEOUT_MS - 100);
        });
      },
    } as unknown as R2Bucket);
    const keys = Array.from({ length: 250 }, (_, index) => `acct/a/${index}`);
    const deleted = outcome(bucket.delete(keys));
    await vi.advanceTimersByTimeAsync(3 * R2_CALL_TIMEOUT_MS);
    expect(deleted()).toBe("resolved");
    expect(batches).toEqual([100, 100, 50]);
  });

  it("fails a delete whose batch never settles, and sends no batch after it", async () => {
    vi.useFakeTimers();
    let calls = 0;
    const bucket = boundedBucket({
      delete: () => {
        calls += 1;
        return never();
      },
    } as unknown as R2Bucket);
    const deleted = outcome(
      bucket.delete(Array.from({ length: 250 }, (_, index) => `k${index}`))
    );
    await vi.advanceTimersByTimeAsync(R2_CALL_TIMEOUT_MS);
    expect(errorStatus(deleted())).toBe(503);
    expect(calls).toBe(1);
  });

  it("gives a multipart part its size at 1 MB/s past the call's deadline", async () => {
    vi.useFakeTimers();
    const bucket = boundedBucket({
      resumeMultipartUpload: () => ({ uploadPart: never }),
    } as unknown as R2Bucket);
    const part = outcome(
      bucket
        .resumeMultipartUpload("acct/a/backup", "upload")
        .uploadPart(1, new Uint8Array(2_000_000))
    );
    await vi.advanceTimersByTimeAsync(R2_CALL_TIMEOUT_MS + 1999);
    expect(part()).toBe("pending");
    await vi.advanceTimersByTimeAsync(1);
    expect(errorStatus(part())).toBe(503);
  });
});
