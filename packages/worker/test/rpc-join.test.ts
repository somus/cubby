// One execution per edge call in the called object (`src/rpc-join.ts`): attempts that share a
// callId join it. Each check counts executions, never time.
import { afterEach, describe, expect, test, vi } from "vitest";

import { deadline } from "../src/account/dqs";
import { internalContext } from "../src/contracts";
import type { InternalContext } from "../src/contracts";
import {
  always,
  joinDuplicateCalls,
  readOnlyJmap,
  readOnlyRequest,
} from "../src/rpc-join";

afterEach(() => {
  vi.useRealTimers();
});

const ctx = (callId?: string): InternalContext => ({
  ...internalContext("marker", "request"),
  ...(callId === undefined ? {} : { callId }),
});

/** An object whose methods count their executions; `read` answers after `ms` of fake time. */
const objectWith = (ms = 0) => {
  class Probe {
    runs = 0;
    failures = 0;

    async read(_ctx: InternalContext, value: string): Promise<string> {
      this.runs += 1;
      await deadline(ms, null).expired;
      return `${value}:${this.runs}`;
    }

    reply(
      _ctx: InternalContext,
      keys = false,
      size = 1024 * 1024
    ): Promise<unknown> {
      this.runs += 1;
      const text = "x".repeat(size);
      return Promise.resolve(keys ? { [text]: 0 } : text);
    }

    flaky(_ctx: InternalContext): Promise<string> {
      this.runs += 1;
      return this.runs === 1
        ? Promise.reject(new Error("storage reset"))
        : Promise.resolve("ok");
    }

    jmap(_ctx: InternalContext, _body: unknown): Promise<number> {
      this.runs += 1;
      return Promise.resolve(this.runs);
    }
  }
  joinDuplicateCalls(Probe, {
    flaky: always,
    jmap: readOnlyJmap,
    read: always,
    reply: always,
  });
  return new Probe();
};

describe("joined calls", () => {
  test("attempts of one call run once, and every attempt gets the result", async () => {
    vi.useFakeTimers();
    const probe = objectWith(1000);
    const first = probe.read(ctx("call-1"), "a");
    const hedge = probe.read(ctx("call-1"), "a");
    await vi.advanceTimersByTimeAsync(1000);
    expect(await Promise.all([first, hedge])).toEqual(["a:1", "a:1"]);
    expect(probe.runs).toBe(1);
  });

  test("a retry after the result was given gets the kept result, for 30 s", async () => {
    const probe = objectWith();
    expect(await probe.read(ctx("call-1"), "a")).toBe("a:1");
    expect(await probe.read(ctx("call-1"), "a")).toBe("a:1");
    expect(probe.runs).toBe(1);
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(Date.now() + 30_001);
    expect(await probe.read(ctx("call-1"), "a")).toBe("a:2");
  });

  test("another call or no callId each run", async () => {
    const probe = objectWith();
    await probe.read(ctx("call-1"), "a");
    await probe.read(ctx("call-2"), "a");
    await probe.read(ctx("call-3"), "b");
    await probe.read(ctx(), "a");
    await probe.read(ctx(), "a");
    expect(probe.runs).toBe(5);
  });

  test("the same callId from another request does not join", async () => {
    const probe = objectWith();
    await probe.read(ctx("call-1"), "a");
    await probe.read({ ...ctx("call-1"), requestId: "other" }, "a");
    await probe.read({ ...ctx("call-1"), userId: "someone-else" }, "a");
    expect(probe.runs).toBe(3);
  });

  test("a failed execution is not kept: the retry runs again", async () => {
    const probe = objectWith();
    await expect(probe.flaky(ctx("call-1"))).rejects.toThrow("storage reset");
    expect(await probe.flaky(ctx("call-1"))).toBe("ok");
    expect(probe.runs).toBe(2);
  });

  test("large request arguments still join one execution", async () => {
    const probe = objectWith();
    const body = {
      methodCalls: [["Core/echo", { text: "x".repeat(100_000) }, "0"]],
    };
    expect(
      await Promise.all([
        probe.jmap(ctx("large-call"), body),
        probe.jmap(ctx("large-call"), body),
      ])
    ).toEqual([1, 1]);
    expect(await probe.jmap(ctx("large-call"), body)).toBe(1);
    expect(probe.runs).toBe(1);
  });

  test("completed-call pressure never evicts a pending execution", async () => {
    vi.useFakeTimers();
    const probe = objectWith(1000);
    const first = probe.read(ctx("pending"), "pending");
    const body = { methodCalls: [["Mailbox/get", {}, "0"]] };
    for (let index = 0; index < 300; index += 1) {
      // oxlint-disable-next-line no-await-in-loop -- fill the completed cache while one call waits
      await probe.jmap(ctx(`completed-${index}`), body);
    }
    const hedge = probe.read(ctx("pending"), "pending");
    expect(probe.runs).toBe(301);
    await vi.runAllTimersAsync();
    expect(await hedge).toBe(await first);
  });

  test("a pending execution does not expire with completed replies", async () => {
    vi.useFakeTimers();
    const probe = objectWith(60_000);
    const first = probe.read(ctx("pending"), "pending");
    await vi.advanceTimersByTimeAsync(30_001);
    const hedge = probe.read(ctx("pending"), "pending");
    expect(probe.runs).toBe(1);
    await vi.runAllTimersAsync();
    expect(await hedge).toBe(await first);
    // Its completed reply gets a fresh replay window after the long queue wait.
    expect(await probe.read(ctx("pending"), "pending")).toBe(await first);
    expect(probe.runs).toBe(1);
  });

  test("an oversized reply still joins while pending but is not retained", async () => {
    const probe = objectWith();
    const body = { methodCalls: [["Mailbox/get", {}, "0"]] };
    expect(await probe.jmap(ctx("small"), body)).toBe(1);
    await Promise.all([
      probe.reply(ctx("large"), false, 8 * 1024 * 1024),
      probe.reply(ctx("large"), false, 8 * 1024 * 1024),
    ]);
    expect(probe.runs).toBe(2);
    await probe.reply(ctx("large"), false, 8 * 1024 * 1024);
    expect(probe.runs).toBe(3);
    expect(await probe.jmap(ctx("small"), body)).toBe(1);
  });

  test.each([false, true])(
    "reply retention counts large values and object keys (%s)",
    async (keys) => {
      const probe = objectWith();
      for (let index = 0; index < 8; index += 1) {
        // oxlint-disable-next-line no-await-in-loop -- retain distinct one-MiB replies in completion order
        await probe.reply(ctx(`reply-${index}`), keys);
      }
      expect(probe.runs).toBe(8);
      // The oldest replies cannot all remain in the eight-MiB retention budget.
      await probe.reply(ctx("reply-0"), keys);
      expect(probe.runs).toBe(9);
      await probe.reply(ctx("reply-7"), keys);
      expect(probe.runs).toBe(9);
    }
  );

  test("a JMAP request joins only when every method is read-only", async () => {
    const probe = objectWith();
    const read = { methodCalls: [["Email/get", {}, "0"]] };
    const write = { methodCalls: [["Email/set", {}, "0"]] };
    expect(await probe.jmap(ctx("call-1"), read)).toBe(1);
    expect(await probe.jmap(ctx("call-1"), read)).toBe(1);
    expect(await probe.jmap(ctx("call-2"), write)).toBe(2);
    expect(await probe.jmap(ctx("call-2"), write)).toBe(3);
  });
});

describe("read-only requests", () => {
  test.each([
    [
      {
        methodCalls: [
          ["Mailbox/get", {}, "0"],
          ["Core/echo", {}, "1"],
        ],
      },
      true,
    ],
    [{ methodCalls: [] }, false],
    ["not a request", false],
    [{ methodCalls: "nope" }, false],
    [{ methodCalls: [["Share/uploadUrl", {}, "0"]] }, false],
    [{ methodCalls: [["Nope/get", {}, "0"]] }, false],
    [
      {
        methodCalls: [
          ["Email/get", {}, "0"],
          ["Email/set", {}, "1"],
        ],
      },
      false,
    ],
  ])("%j is read-only: %s", (body, expected) => {
    expect(readOnlyRequest(body)).toBe(expected);
  });
});
