// The TLS relay: IMAP and SMTP submission clients connect over implicit TLS, and each accepted
// connection becomes one WebSocket to the bridge Worker (packages/worker/src/imap/bridge.ts), whose
// first frame names the service, the client's address and the certificate's expiry. The relay
// terminates TLS itself, so the first frame always says `secure: true`.
//
// One relay serves several mail hosts on one port: the name the client sends in TLS (SNI) picks the
// certificate and the bridge. It listens with node:tls, as Bun.listen takes a single certificate:
// Bun 1.4.4 rejects an array of `tls` objects there ("TLSOptions must be an object") and serves the
// one certificate whatever name the client sends, while node:tls's SNICallback picks one per name
// (measured 2026-11-30 with openssl s_client -servername).
import { createSecureContext, createServer } from "node:tls";
import type { SecureContext, Server, TLSSocket } from "node:tls";

/** The services the bridge forwards, as its first frame names them. */
export type MailService = "imap" | "submission";

/** PEM text of the certificate chain and its private key. */
export interface RelayTls {
  cert: string;
  key: string;
}

export interface RelayBridge {
  /** The bridge Worker's origin; the relay connects to `<bridgeUrl>/imap/bridge`. */
  bridgeUrl: string;
  bridgeSecret: string;
}

/** A mail host the relay serves: the name clients send, its certificate and its bridge. */
export interface RelayRoute extends RelayBridge {
  host: string;
  tls: RelayTls;
}

interface ListenOptions {
  hostname: string;
  /** 0 for a free port. */
  port: number;
  service: MailService;
  /** How long the bridge WebSocket may take to open before the client is closed; `BRIDGE_OPEN_MS`. */
  bridgeOpenMs: number;
  /** Called with one line per connection opened, refused and closed. */
  log?: (line: string) => void;
}

/**
 * Either named routes, a client naming none of them being refused, or one certificate and bridge for
 * every connection, whatever name it sends or none: a local harness, whose clients dial an address.
 */
export type RelayOptions = ListenOptions &
  ({ routes: RelayRoute[] } | (RelayBridge & { tls: RelayTls }));

export interface Relay {
  port: number;
  /**
   * New connections naming `route.host` get its certificate and bridge, a host not served yet
   * included; open ones keep what they started with. Throws, and keeps the old, when the certificate
   * does not parse; in the single form, always.
   */
  reload: (route: RelayRoute) => void;
  stop: () => void;
}

/** Client bytes the bridge WebSocket may queue before the relay stops reading from the client. */
const WS_BUFFER_HIGH = 1024 * 1024;
const WS_BUFFER_POLL_MS = 10;

/**
 * Open connections one client address may hold on one listener. Thunderbird keeps up to 5 IMAP
 * connections per account (`mail.server.default.max_cached_connections`) and Apple Mail several,
 * with a client that pushes more than the inbox holding one IDLE per folder; 20 leaves room for a
 * few devices and accounts behind one NAT address, while one address cannot hold hundreds of bridge
 * invocations open.
 */
const MAX_CONNECTIONS_PER_ADDRESS = 20;

/**
 * How long the bridge WebSocket may take to open. The Worker gives its own preamble the same 10 s
 * (`PREAMBLE_MS`, packages/worker/src/mail-session/transport.ts); a bridge slower than that is down,
 * and the client is closed rather than held with nothing answered.
 */
export const BRIDGE_OPEN_MS = 10_000;

/** A route as the listener holds it: the certificate new connections get, and the bridge. */
interface Served {
  bridge: RelayBridge;
  context: SecureContext;
}

/** Resumes reading from the client once the WebSocket has sent what it queued. */
const resumeWhenSent = (socket: TLSSocket, ws: WebSocket) => {
  if (ws.readyState !== WebSocket.OPEN) {
    return;
  }
  if (ws.bufferedAmount > WS_BUFFER_HIGH) {
    setTimeout(resumeWhenSent, WS_BUFFER_POLL_MS, socket, ws);
  } else {
    socket.resume();
  }
};

/**
 * Counts a connection from `address` in, unless it already holds the most it may or has no
 * address: Bun reports none for a client gone before open (seen 2026-11-27 from a scanner), and
 * with nothing to count or assert to the bridge it is refused.
 */
const admit = (connections: Map<string, number>, address: string): boolean => {
  const count = connections.get(address) ?? 0;
  if (!address || count >= MAX_CONNECTIONS_PER_ADDRESS) {
    return false;
  }
  connections.set(address, count + 1);
  return true;
};

/** Counts a closed connection from `address` out. */
const release = (connections: Map<string, number>, address: string) => {
  const left = (connections.get(address) ?? 1) - 1;
  if (left === 0) {
    connections.delete(address);
  } else {
    connections.set(address, left);
  }
};

/** Bridge bytes go to the client; while the client's socket is full, the WebSocket is paused. */
const pipeToClient = (socket: TLSSocket, ws: WebSocket) => {
  let paused = false;
  ws.addEventListener("message", (event) => {
    const { data } = event as MessageEvent<ArrayBuffer | string>;
    if (socket.write(typeof data === "string" ? data : new Uint8Array(data))) {
      return;
    }
    if (!paused) {
      paused = true;
      ws.pause();
      socket.once("drain", () => {
        paused = false;
        ws.resume();
      });
    }
  });
};

/**
 * Opens the bridge WebSocket for an admitted client and pipes the two: the first frame names the
 * service, the client's address and when the certificate it was served expires, and nothing is
 * read from the client until it is sent. Returns the WebSocket, closed when the client leaves.
 */
const pipeToBridge = (
  socket: TLSSocket,
  address: string,
  bridge: RelayBridge,
  options: ListenOptions
): WebSocket => {
  const { bridgeOpenMs, log, service } = options;
  // The certificate this connection was served, chosen by the name it sent.
  const certExpiresAt = socket.getX509Certificate()?.validToDate.getTime();
  // Nothing is read from the client until the bridge has its first frame.
  socket.pause();
  const ws = new WebSocket(`${bridge.bridgeUrl}/imap/bridge`, {
    headers: { authorization: `Bearer ${bridge.bridgeSecret}` },
  });
  ws.binaryType = "arraybuffer";
  const opening = setTimeout(() => {
    log?.(`${service} bridge timeout ${address}`);
    ws.close();
    socket.end();
  }, bridgeOpenMs);
  ws.addEventListener("open", () => {
    clearTimeout(opening);
    ws.send(
      JSON.stringify({
        certExpiresAt,
        remoteAddress: address,
        secure: true,
        service,
      })
    );
    socket.resume();
  });
  pipeToClient(socket, ws);
  // An error is always followed by close; the client's socket ends once what it holds is written.
  ws.addEventListener("close", () => {
    clearTimeout(opening);
    socket.end();
  });
  socket.on("data", (bytes: Buffer) => {
    ws.send(bytes);
    if (ws.bufferedAmount > WS_BUFFER_HIGH) {
      socket.pause();
      resumeWhenSent(socket, ws);
    }
  });
  return ws;
};

/** Pipes a connection that completed its handshake to `bridge`, logging its open and close. */
const serve = (
  socket: TLSSocket,
  bridge: RelayBridge,
  options: ListenOptions
) => {
  const { log, service } = options;
  const address = socket.remoteAddress ?? "";
  log?.(`${service} open ${address} ${socket.servername || "(none)"}`);
  // The client's reset is followed by close.
  socket.on("error", () => null);
  const ws = pipeToBridge(socket, address, bridge, options);
  socket.once("close", () => {
    log?.(`${service} close ${address}`);
    ws.close();
  });
};

/** The routes by the name clients send, lower case, each with the certificate new connections get. */
const routesByHost = (routes: RelayRoute[]): Map<string, Served> =>
  new Map(
    routes.map(({ bridgeSecret, bridgeUrl, host, tls }) => [
      host.toLowerCase(),
      {
        bridge: { bridgeSecret, bridgeUrl },
        context: createSecureContext(tls),
      },
    ])
  );

/**
 * The TLS server: a named route's certificate for the name a client sends, the handshake failing
 * for any other name or none; in the single form, its certificate for every connection.
 */
const tlsServer = (
  options: RelayOptions,
  routes: Map<string, Served>
): Server => {
  if (!("routes" in options)) {
    return createServer({ cert: options.tls.cert, key: options.tls.key });
  }
  return createServer({
    SNICallback: (name, done) => {
      const route = routes.get(name.toLowerCase());
      if (route) {
        done(null, route.context);
      } else {
        done(new Error("no route for the name"));
      }
    },
  });
};

/** Listens with implicit TLS and pipes each accepted connection to one bridge WebSocket. */
export const relay = (options: RelayOptions): Relay => {
  const { hostname, log, service } = options;
  /** Open connections per client address; a refused one is never counted. */
  const connections = new Map<string, number>();
  /** Every connection admitted and not yet closed, for `stop`. */
  const open = new Set<TLSSocket>();
  const routes =
    "routes" in options
      ? routesByHost(options.routes)
      : new Map<string, Served>();
  const single: RelayBridge | undefined =
    "routes" in options ? undefined : options;
  const bridgeFor = (name: string) =>
    single ?? routes.get(name.toLowerCase())?.bridge;
  const server = tlsServer(options, routes);
  server.on("connection", (socket: TLSSocket) => {
    const address = socket.remoteAddress ?? "";
    if (!admit(connections, address)) {
      log?.(`${service} refuse ${address}`);
      socket.destroy();
      return;
    }
    open.add(socket);
    socket.once("close", () => {
      open.delete(socket);
      release(connections, address);
    });
  });
  // A name with no route, or none, fails the handshake: nothing reaches a bridge.
  server.on("tlsClientError", (error, socket) => {
    log?.(
      `${service} refuse ${socket.remoteAddress} name ${socket.servername || "(none)"}: ${error.message}`
    );
  });
  server.on("secureConnection", (socket) => {
    const bridge = bridgeFor(socket.servername || "");
    // The handshake already refused a name with no route.
    if (bridge) {
      serve(socket, bridge, options);
    } else {
      socket.destroy();
    }
  });
  // Bun binds before listen returns, so the port is known at once (measured 2026-11-30, Bun 1.4.4);
  // a port in use fails later, as an unhandled `error` event that ends the process.
  server.listen(options.port, hostname);
  const { port } = server.address() as { port: number };
  return {
    port,
    reload: ({ bridgeSecret, bridgeUrl, host, tls }) => {
      if (single) {
        throw new Error("a single-certificate relay has no routes to reload");
      }
      // The SNICallback reads the map per handshake, so the listener stays.
      routes.set(host.toLowerCase(), {
        bridge: { bridgeSecret, bridgeUrl },
        context: createSecureContext(tls),
      });
    },
    stop: () => {
      server.close();
      for (const socket of open) {
        socket.destroy();
      }
    },
  };
};
