import { expect, test, vi } from "vitest";

import { TokenBucket } from "../../src/admin/cloudflare-budget";

test("the token bucket never lets concurrent waiters exceed the window cap", async () => {
  vi.useFakeTimers({ now: 0 });
  try {
    const bucket = new TokenBucket(5, 1000);
    const granted: number[] = [];
    const waiters = Array.from({ length: 20 }, () =>
      bucket.take().then(() => granted.push(Date.now()))
    );
    await vi.advanceTimersByTimeAsync(5000);
    await Promise.all(waiters);
    expect(granted).toHaveLength(20);
    const perWindow = new Map<number, number>();
    for (const at of granted) {
      const window = Math.floor(at / 1000);
      perWindow.set(window, (perWindow.get(window) ?? 0) + 1);
    }
    expect(Math.max(...perWindow.values())).toBe(5);
    expect(perWindow.size).toBe(4);
  } finally {
    vi.useRealTimers();
  }
});
