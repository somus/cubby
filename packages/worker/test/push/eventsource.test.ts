import { afterEach, describe, expect, test, vi } from "vitest";

import {
  EventSourceConnection,
  pingInterval,
} from "../../src/push/eventsource";
import type { StateFrame } from "../../src/push/state";

const decoder = new TextDecoder();

const frame = (
  pushState: string,
  changed: StateFrame["changed"]
): StateFrame => ({
  "@type": "StateChange",
  changed,
  pushState,
});

const readText = async (
  reader: ReadableStreamDefaultReader<Uint8Array>
): Promise<string> => {
  const value = await reader.read();
  expect(value.done).toBe(false);
  return decoder.decode(value.value);
};

afterEach(() => {
  vi.useRealTimers();
});

describe("EventSourceConnection", () => {
  test("coalesces only the frames waiting behind a slow write", async () => {
    const connection = new EventSourceConnection(
      "stream",
      1,
      null,
      false,
      0,
      () => ({ account: "admin" }),
      vi.fn()
    );
    const reader = connection.stream.readable.getReader();

    connection.send(frame("1", { account: { Email: "1.1" } }));
    connection.send(frame("2", { account: { Mailbox: "1.2" } }));
    connection.send(frame("3", { account: { Email: "1.3" } }));

    const first = await readText(reader);
    const second = await readText(reader);
    expect(first).toContain("id: 1");
    expect(first).toContain('"Email":"1.1"');
    expect(second).toContain("id: 3");
    expect(second).toContain('"Mailbox":"1.2"');
    expect(second).toContain('"Email":"1.3"');
    connection.close();
  });

  test("leaves Cubby types out of an all-types stream", async () => {
    const connection = new EventSourceConnection(
      "stream",
      1,
      null,
      false,
      0,
      () => ({ account: "admin" }),
      vi.fn()
    );
    const reader = connection.stream.readable.getReader();

    connection.send(frame("1", { account: { Share: "1.1" } }));
    connection.send(frame("2", { account: { Email: "1.2", Share: "1.2" } }));

    const first = await readText(reader);
    expect(first).toContain("id: 2");
    expect(first).toContain('"Email":"1.2"');
    expect(first).not.toContain("Share");
    connection.close();
  });

  test("never lets an older queued state overwrite a newer one", async () => {
    const connection = new EventSourceConnection(
      "stream",
      1,
      null,
      false,
      0,
      () => ({ account: "admin" }),
      vi.fn()
    );
    const reader = connection.stream.readable.getReader();

    connection.send(frame("1", { account: { Email: "1.1" } }));
    connection.send(frame("2", { account: { Email: "1.9" } }));
    connection.send(frame("3", { account: { Email: "1.4" } }));

    expect(await readText(reader)).toContain('"Email":"1.1"');
    const second = await readText(reader);
    expect(second).toContain('"Email":"1.9"');
    expect(second).not.toContain('"Email":"1.4"');
    connection.close();
  });

  test("applies current role and type filters before writing", async () => {
    const connection = new EventSourceConnection(
      "stream",
      1,
      ["Email"],
      false,
      0,
      () => ({ accessible: "reader" }),
      vi.fn()
    );
    const reader = connection.stream.readable.getReader();

    connection.send(
      frame("4", {
        accessible: { Email: "1.4", Mailbox: "1.3" },
        hidden: { Email: "2.4" },
      })
    );

    const text = await readText(reader);
    expect(text).toContain('"accessible":{"Email":"1.4"}');
    expect(text).not.toContain("Mailbox");
    expect(text).not.toContain("hidden");
    connection.close();
  });

  test("closes after the first incremental state, not the connect snapshot, when closeafter is state", async () => {
    const onClose = vi.fn();
    const connection = new EventSourceConnection(
      "stream",
      1,
      null,
      true,
      0,
      () => ({ account: "member" }),
      onClose
    );
    const reader = connection.stream.readable.getReader();

    connection.send(frame("5", { account: { Email: "1.5" } }), true);
    expect(await readText(reader)).toContain("id: 5");
    expect(onClose).not.toHaveBeenCalled();

    connection.send(frame("6", { account: { Email: "1.6" } }));
    expect(await readText(reader)).toContain("id: 6");
    await expect(reader.read()).resolves.toEqual({
      done: true,
      value: undefined,
    });
    expect(onClose).toHaveBeenCalledOnce();
  });

  test("emits id-less pings at the configured interval and closes on cancellation", async () => {
    vi.useFakeTimers();
    const onClose = vi.fn();
    const connection = new EventSourceConnection(
      "stream",
      1,
      null,
      false,
      30,
      () => ({ account: "admin" }),
      onClose
    );
    const reader = connection.stream.readable.getReader();

    const firstPing = readText(reader);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(await firstPing).toBe(
      'event: ping\ndata: {"interval":30,"pushState":"0"}\n\n'
    );
    const secondPing = readText(reader);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(await secondPing).not.toContain("id:");

    await reader.cancel();
    await vi.waitFor(() => expect(onClose).toHaveBeenCalledOnce());
  });

  test("clamps ping to the configured server minimum and one hour, keeping 0 as off", () => {
    expect(pingInterval(0, 30)).toBe(0);
    expect(pingInterval(5, 30)).toBe(30);
    expect(pingInterval(45, 30)).toBe(45);
    expect(pingInterval(10, 10)).toBe(10);
    expect(pingInterval(5, 10)).toBe(10);
    expect(pingInterval(86_400, 30)).toBe(3600);
    // A minimum above 30, stored before the admin API checked it, counts as 30 (RFC 8620 §7.3).
    expect(pingInterval(5, 120)).toBe(30);
    expect(pingInterval(45, 120)).toBe(45);
    expect(pingInterval(0, 120)).toBe(0);
  });
});
