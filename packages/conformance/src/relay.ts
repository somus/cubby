import { readFile } from "node:fs/promises";

import type { TlsFiles } from "./tls";

/**
 * Host name the relay is published under. The Worker refuses push URLs whose host is `localhost`
 * or a literal private or loopback address, and that check stays as it is, so the relay is reached
 * through a public wildcard DNS name that resolves to 127.0.0.1. Override with
 * `CUBBY_PUSH_RELAY_HOST` (for example `127.0.0.1.sslip.io`, or a name in `/etc/hosts`).
 */
export const relayHost = (): string =>
  process.env.CUBBY_PUSH_RELAY_HOST ?? "127.0.0.1.nip.io";

export interface PushRelay {
  /** `https://<relayHost>:<port>`; `GET /new` opens a channel as smee.io does. */
  url: string;
  /** Number of POSTs received, for the run summary. */
  received: () => number;
  stop: () => Promise<void>;
}

const encoder = new TextEncoder();

/**
 * A local stand-in for smee.io, which the jmapio suite uses as its push callback relay. It speaks
 * the part of smee's protocol the suite uses: `GET /new` redirects to a fresh channel URL, `GET
 * <channel>` with `Accept: text/event-stream` streams a `ready` event and then one event per
 * POST, with the posted JSON under `body`, and `POST <channel>` is what the Worker's PushSubscription
 * delivery hits. It listens on 127.0.0.1 only, over HTTPS with the harness CA.
 */
export const startPushRelay = async (tls: TlsFiles): Promise<PushRelay> => {
  const listeners = new Map<
    string,
    Set<ReadableStreamDefaultController<Uint8Array>>
  >();
  const backlog = new Map<string, string[]>();
  let received = 0;
  let base = "";

  const send = (channel: string, frame: string) => {
    for (const controller of listeners.get(channel) ?? []) {
      try {
        controller.enqueue(encoder.encode(frame));
      } catch {
        listeners.get(channel)?.delete(controller);
      }
    }
  };

  const subscribe = (channel: string): Response => {
    let self: ReadableStreamDefaultController<Uint8Array> | undefined;
    const stream = new ReadableStream<Uint8Array>({
      cancel: () => {
        if (self) {
          listeners.get(channel)?.delete(self);
        }
      },
      start: (controller) => {
        self = controller;
        const set = listeners.get(channel) ?? new Set();
        set.add(controller);
        listeners.set(channel, set);
        controller.enqueue(encoder.encode("event: ready\ndata: {}\n\n"));
        for (const frame of backlog.get(channel) ?? []) {
          controller.enqueue(encoder.encode(frame));
        }
      },
    });
    return new Response(stream, {
      headers: {
        "cache-control": "no-cache",
        "content-type": "text/event-stream",
      },
    });
  };

  const deliver = async (channel: string, request: Request) => {
    received += 1;
    const text = await request.text();
    let body: unknown = text;
    try {
      body = JSON.parse(text);
    } catch {
      // Web Push bodies with `keys` are encrypted bytes; forward them as text.
    }
    const frame = `data: ${JSON.stringify({ body })}\n\n`;
    // A POST that lands before the suite's stream connects is replayed to it.
    backlog.set(channel, [...(backlog.get(channel) ?? []), frame]);
    send(channel, frame);
    return new Response(null, { status: 201 });
  };

  const server = Bun.serve({
    fetch: (request) => {
      const { pathname } = new URL(request.url);
      if (pathname === "/new" && request.method === "GET") {
        return Response.redirect(`${base}/${crypto.randomUUID()}`, 307);
      }
      const channel = pathname.slice(1);
      if (!/^[\w-]+$/u.test(channel)) {
        return new Response("not found", { status: 404 });
      }
      if (request.method === "GET") {
        return subscribe(channel);
      }
      if (request.method === "POST") {
        return deliver(channel, request);
      }
      return new Response("method not allowed", { status: 405 });
    },
    hostname: "127.0.0.1",
    // Event streams stay open for the whole run.
    idleTimeout: 0,
    port: 0,
    tls: {
      cert: await readFile(tls.certPath, "utf-8"),
      key: await readFile(tls.keyPath, "utf-8"),
    },
  });
  base = `https://${relayHost()}:${server.port}`;
  return {
    received: () => received,
    stop: async () => {
      for (const set of listeners.values()) {
        for (const controller of set) {
          try {
            controller.close();
          } catch {
            // Already closed by the client.
          }
        }
      }
      await server.stop(true);
    },
    url: base,
  };
};
