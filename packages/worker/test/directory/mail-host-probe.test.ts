import { afterEach, describe, expect, test, vi } from "vitest";

import {
  checkMailHost,
  mailHostConditions,
} from "../../src/directory/mail-host-probe";
import type { ProbeConnect } from "../../src/directory/mail-host-probe";

const memoryStorage = () => {
  const data = new Map<string, unknown>();
  return {
    get: (key: string) => Promise.resolve(structuredClone(data.get(key))),
    put: (key: string, value: unknown) => {
      data.set(key, structuredClone(value));
      return Promise.resolve();
    },
  } as unknown as DurableObjectStorage;
};

/** A server per port: its greeting, null for one that never speaks, or an error to fail the connect. */
type Server = string | null | Error;

const fakeConnect = (servers: Record<number, Server>) => {
  const written: Record<number, string> = {};
  const connect = vi.fn<ProbeConnect>(({ port }) => {
    const server = servers[port];
    const opened =
      server instanceof Error ? Promise.reject(server) : Promise.resolve({});
    // Handled by the probe; marked here so the rejection is not reported before it awaits it.
    opened.catch(() => null);
    return {
      close: () => Promise.resolve(),
      opened,
      readable: new ReadableStream<Uint8Array>({
        start: (controller) => {
          if (typeof server === "string") {
            controller.enqueue(new TextEncoder().encode(server));
          }
        },
      }),
      writable: new WritableStream<Uint8Array>({
        write: (chunk) => {
          written[port] = new TextDecoder().decode(chunk);
        },
      }),
    };
  });
  return { connect, written };
};

const ON = {
  "imap.enabled": true,
  "mail.host": "mail.example.com",
  "smtp.enabled": true,
};

const probeTwice = async (
  settings: Record<string, unknown>,
  connect: ProbeConnect
) => {
  const storage = memoryStorage();
  await checkMailHost(storage, settings, () => Promise.resolve(connect), "r");
  await checkMailHost(storage, settings, () => Promise.resolve(connect), "r");
  return mailHostConditions(storage);
};

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("mail host probe", () => {
  test("passes on the right greetings over TLS and says goodbye", async () => {
    const { connect, written } = fakeConnect({
      465: "220 mail.example.com ESMTP\r\n",
      993: "* OK [CAPABILITY IMAP4rev1] ready\r\n",
    });
    expect(await probeTwice(ON, connect)).toEqual([]);
    expect(connect).toHaveBeenCalledWith(
      { hostname: "mail.example.com", port: 993 },
      { allowHalfOpen: false, secureTransport: "on" }
    );
    expect(written).toEqual({ 465: "QUIT\r\n", 993: "a LOGOUT\r\n" });
  });

  test("raises a port only when two probes in a row fail it, and clears it when it passes", async () => {
    const storage = memoryStorage();
    const down = fakeConnect({ 465: "220 ok\r\n", 993: "220 not imap\r\n" });
    await checkMailHost(storage, ON, () => Promise.resolve(down.connect), "r");
    expect(await mailHostConditions(storage)).toEqual([]);
    await checkMailHost(storage, ON, () => Promise.resolve(down.connect), "r");
    expect(await mailHostConditions(storage)).toEqual([
      "mailHostUnreachable:993:badGreeting",
    ]);
    const up = fakeConnect({ 465: "220 ok\r\n", 993: "* OK\r\n" });
    await checkMailHost(storage, ON, () => Promise.resolve(up.connect), "r");
    expect(await mailHostConditions(storage)).toEqual([]);
  });

  test("a connect, DNS or TLS error fails the port", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const { connect } = fakeConnect({
      465: new Error("TLS handshake failed: certificate has expired"),
      993: "* OK\r\n",
    });
    expect(await probeTwice(ON, connect)).toEqual([
      "mailHostUnreachable:465:connectFailed",
    ]);
  });

  test("a port with no greeting in 10 seconds times out", async () => {
    vi.useFakeTimers();
    const storage = memoryStorage();
    const { connect } = fakeConnect({ 465: null, 993: "* OK\r\n" });
    const probe = async () => {
      const done = checkMailHost(
        storage,
        ON,
        () => Promise.resolve(connect),
        "r"
      );
      await vi.advanceTimersByTimeAsync(10_000);
      await done;
    };
    await probe();
    await probe();
    expect(await mailHostConditions(storage)).toEqual([
      "mailHostUnreachable:465:timeout",
    ]);
  });

  test("probes nothing without mail.host, and only the ports whose switch is on", async () => {
    const opened = vi.fn(() => Promise.resolve(fakeConnect({}).connect));
    const storage = memoryStorage();
    await checkMailHost(
      storage,
      { "imap.enabled": true, "smtp.enabled": true },
      opened,
      "r"
    );
    await checkMailHost(
      storage,
      { "mail.host": "mail.example.com" },
      opened,
      "r"
    );
    expect(opened).not.toHaveBeenCalled();
    const { connect } = fakeConnect({ 993: "* OK\r\n" });
    await checkMailHost(
      storage,
      { "imap.enabled": true, "mail.host": "mail.example.com" },
      () => Promise.resolve(connect),
      "r"
    );
    expect(connect).toHaveBeenCalledOnce();
    expect(connect.mock.calls[0]?.[0].port).toBe(993);
  });
});
