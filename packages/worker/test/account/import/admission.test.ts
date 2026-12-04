// The Account's Email/import lease: one holder, granted in arrival order, with a bounded wait.
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  ImportAdmission,
  LEASE_WAIT,
} from "../../../src/account/import/admission";

afterEach(() => {
  vi.useRealTimers();
});

describe("ImportAdmission", () => {
  it("grants one lease at a time, to the waiters in arrival order", async () => {
    const admission = new ImportAdmission();
    const order: string[] = [];
    const first = await admission.acquire();
    const waiting = ["second", "third"].map(async (name) => {
      const release = await admission.acquire();
      order.push(name);
      return release;
    });
    await Promise.resolve();
    expect(order).toEqual([]);
    first?.();
    const second = await waiting[0];
    expect(order).toEqual(["second"]);
    // Releasing twice hands on nothing more.
    first?.();
    await Promise.resolve();
    expect(order).toEqual(["second"]);
    second?.();
    const third = await waiting[1];
    expect(order).toEqual(["second", "third"]);
    third?.();
    expect(await admission.acquire()).toBeTypeOf("function");
  });

  it("answers null to a request that waited LEASE_WAIT, and skips it on release", async () => {
    vi.useFakeTimers();
    const admission = new ImportAdmission();
    const held = await admission.acquire();
    const late = admission.acquire();
    await vi.advanceTimersByTimeAsync(LEASE_WAIT - 1);
    const next = admission.acquire();
    await vi.advanceTimersByTimeAsync(1);
    expect(await late).toBeNull();
    held?.();
    // The lease went to the request still waiting, so a new one waits again.
    const release = await next;
    expect(release).toBeTypeOf("function");
    let granted = false;
    const after = admission.acquire().then((r) => {
      granted = true;
      return r;
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(granted).toBe(false);
    release?.();
    expect(await after).toBeTypeOf("function");
  });
});
