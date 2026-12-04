// A stand-in for Cloudflare's edge in front of `wrangler dev`, for the real-client runs. Measured on a
// deployed Worker, the edge buffers a chunked request and hands it to the Worker with a
// Content-Length and no Transfer-Encoding, and the upload endpoint relies on that: it answers 411
// to a body of unknown length, which only `wrangler dev` ever presents. aerc uploads the message it
// sends with chunked encoding, so without the edge's buffering no send could work locally. This
// proxy does that one thing: it reads each request body in full and forwards it with its length,
// without the hop-by-hop request headers, as a proxy does. Responses, EventSource streams included,
// pass through as they come: the bytes as sent (still encoded) and their headers, less the
// hop-by-hop ones. A client that goes away cancels the upstream request.
import type { DevServer } from "./server";
import type { TlsFiles } from "./tls";

/** Hop-by-hop headers (RFC 9110 §7.6.1) and Expect, which the edge drops; Proxy-* goes too. */
const HOP = new Set([
  "connection",
  "expect",
  "keep-alive",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
]);

/** A copy of `headers` without the hop-by-hop ones. */
const endToEnd = (headers: Headers): Headers =>
  new Headers(
    [...headers].filter(
      ([name]) => !(HOP.has(name) || name.startsWith("proxy-"))
    )
  );

export interface Edge {
  /** The server as clients see it through the edge: its origin and canonical host. */
  server: DevServer;
  stop: () => Promise<void>;
}

export const startEdge = (server: DevServer, tls: TlsFiles): Edge => {
  const forward = async (request: Request): Promise<Response> => {
    const url = new URL(request.url);
    const body =
      request.body === null ? undefined : await request.arrayBuffer();
    const upstream = await fetch(
      new URL(url.pathname + url.search, server.origin),
      {
        body,
        // The response's bytes as the Worker sent them, with their Content-Encoding and length.
        decompress: false,
        headers: endToEnd(request.headers),
        method: request.method,
        redirect: "manual",
        signal: request.signal,
        tls: { ca: tls.ca },
      }
    );
    return new Response(upstream.body, {
      headers: endToEnd(upstream.headers),
      status: upstream.status,
      statusText: upstream.statusText,
    });
  };
  const edge = Bun.serve({
    fetch: forward,
    hostname: "127.0.0.1",
    // EventSource streams stay open; the Worker's pings keep them alive, not a proxy timeout.
    idleTimeout: 0,
    port: 0,
    tls: { cert: Bun.file(tls.certPath), key: Bun.file(tls.keyPath) },
  });
  const canonicalHost = `localhost:${edge.port}`;
  const origin = `https://${canonicalHost}`;
  return {
    server: {
      ...server,
      canonicalHost,
      origin,
      request: (pathname, init = {}) =>
        fetch(new URL(pathname, origin), { ...init, tls: { ca: tls.ca } }),
    },
    stop: async () => {
      await edge.stop(true);
    },
  };
};
