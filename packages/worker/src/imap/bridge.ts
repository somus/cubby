// The WebSocket bridge (the IMAP and SMTP designs' 2.4): a thin front Worker,
// `wrangler.bridge.jsonc`, for the dev harness and a TLS-terminating relay. `GET /imap/bridge` with
// the bearer secret upgrades to a WebSocket whose first frame is `{secure, remoteAddress, service}`,
// as the relay asserts it, `service` "imap" (when absent) or "submission", with the relay's
// `certExpiresAt` (epoch ms) when it sends one; every frame after it is IMAP or SMTP bytes, piped
// to the Cubby Worker's `connect()` over the `IMAP` service binding behind the preamble, dialling
// the service's address. Off unless `IMAP_BRIDGE_SECRET` is set.
import { preamble, sameSecret } from "../mail-session/preamble";

interface BridgeEnv {
  IMAP: Fetcher;
  IMAP_PREAMBLE_SECRET: string;
  IMAP_BRIDGE_SECRET?: string;
}

const encoder = new TextEncoder();

const frameBytes = (data: string | ArrayBuffer): Uint8Array =>
  typeof data === "string" ? encoder.encode(data) : new Uint8Array(data);

/**
 * The address `connect()` takes each service on, as `PROTOCOLS` of
 * `mail-session/transport.ts` lists them; this Worker does not bundle that module.
 */
const ADDRESSES = new Map([
  ["imap", "imap:993"],
  ["submission", "submission:465"],
]);

/**
 * The relay's first frame, or null when it is not `{secure, remoteAddress, service?,
 * certExpiresAt?}`. `certExpiresAt` is optional, as the dev harness sends none; one that is not an
 * integer is dropped rather than failing the connection.
 */
export const asserted = (
  data: string | ArrayBuffer
): {
  secure: boolean;
  remoteAddress: string | null;
  certExpiresAt: number | null;
  address: string;
} | null => {
  try {
    const value = JSON.parse(new TextDecoder().decode(frameBytes(data))) as {
      secure?: unknown;
      remoteAddress?: unknown;
      service?: unknown;
      certExpiresAt?: unknown;
    };
    const address = ADDRESSES.get(String(value.service ?? "imap"));
    return typeof value.secure === "boolean" &&
      (value.remoteAddress === null ||
        typeof value.remoteAddress === "string") &&
      address !== undefined
      ? {
          address,
          certExpiresAt: Number.isSafeInteger(value.certExpiresAt)
            ? (value.certExpiresAt as number)
            : null,
          remoteAddress: value.remoteAddress,
          secure: value.secure,
        }
      : null;
  } catch {
    return null;
  }
};

/** The next frame, or null once the WebSocket closed. */
const nextFrame = (server: WebSocket): Promise<MessageEvent | null> =>
  // oxlint-disable-next-line promise/avoid-new -- settled by the first frame or the close
  new Promise((resolve) => {
    server.addEventListener("message", resolve, { once: true });
    server.addEventListener("close", () => resolve(null), { once: true });
  });

/** Pipes one WebSocket to one forwarded IMAP or SMTP connection, both ways, until either side closes. */
const bridge = async (server: WebSocket, env: BridgeEnv): Promise<void> => {
  const first = await nextFrame(server);
  const forwarded = first && asserted(first.data);
  if (!forwarded) {
    server.close(1008, "Expected {secure, remoteAddress, service}");
    return;
  }
  const { address, ...asserts } = forwarded;
  const socket = env.IMAP.connect(address);
  const writer = socket.writable.getWriter();
  const send = async (bytes: Uint8Array): Promise<void> => {
    try {
      await writer.write(bytes);
    } catch {
      server.close();
    }
  };
  // The stream queues writes in order, so no frame's write is awaited here.
  server.addEventListener("message", (event) => {
    send(frameBytes(event.data));
  });
  // The client gone: end the session's input, after the frames already queued, so it reads the end
  // and closes. `socket.close()` alone left the session's read waiting until its timeout, holding
  // a DATA buffer (workerd, 2026-10-25).
  server.addEventListener("close", async () => {
    try {
      await writer.close();
    } catch {
      await socket.close();
    }
  });
  send(
    encoder.encode(
      preamble(env.IMAP_PREAMBLE_SECRET, { ...asserts, source: "bridge" })
    )
  );
  try {
    for await (const chunk of socket.readable) {
      server.send(chunk);
    }
  } finally {
    server.close();
  }
};

export default {
  async fetch(
    request: Request,
    env: BridgeEnv,
    ctx: ExecutionContext
  ): Promise<Response> {
    const secret = env.IMAP_BRIDGE_SECRET;
    if (!secret || new URL(request.url).pathname !== "/imap/bridge") {
      return new Response("Not found", { status: 404 });
    }
    const bearer = request.headers.get("authorization") ?? "";
    if (!(await sameSecret(bearer, `Bearer ${secret}`))) {
      return new Response("Unauthorized", { status: 401 });
    }
    if (request.headers.get("upgrade")?.toLowerCase() !== "websocket") {
      return new Response("Expected a WebSocket", { status: 426 });
    }
    const [client, server] = Object.values(new WebSocketPair()) as [
      WebSocket,
      WebSocket,
    ];
    server.accept();
    // Binary frames as ArrayBuffer, not the standard's Blob, so they pass on without a read.
    server.binaryType = "arraybuffer";
    ctx.waitUntil(bridge(server, env));
    return new Response(null, { status: 101, webSocket: client });
  },
} satisfies ExportedHandler<BridgeEnv>;
