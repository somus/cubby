// The mail entry (ADR 0034, ADR 0036, ADR 0064): one `connect(socket)` handler for IMAP and SMTP
// submission, fed by a service binding (tests, and the WebSocket bridge of `imap/bridge.ts`, which
// the public TLS relay of ADR 0058 reaches) or, where `SPECTRUM_EDGE_TLS` is set, by Spectrum
// applications on 993 and 465 that end TLS at Cloudflare's edge. TLS ends before the Worker: the
// runtime has no server-side TLS. A binding's caller asserts the client's address and TLS in a
// preamble line (`preamble.ts`), and picks the protocol by the address it dials: `imap:993` or
// `submission:465`.
import type { Env } from "../env";
import { imapConnect } from "../imap/transport";
import { metricsOf } from "../metrics/points";
import { smtpConnect } from "../smtp/transport";
import { ipAddress, parsePreamble } from "./preamble";

export interface MailTransport {
  readable: ReadableStream<Uint8Array>;
  writable: WritableStream<Uint8Array>;
  /** TLS from the client to the edge, as the source asserts it. */
  secure: boolean;
  remoteAddress: string | null;
  source: "spectrum" | "binding" | "bridge";
  close: () => Promise<void>;
}

/** The address a binding caller dials for each protocol; any other is closed unanswered. */
const PROTOCOLS = new Map<
  string,
  (transport: MailTransport, env: Env) => Promise<void>
>([
  ["imap:993", imapConnect],
  ["submission:465", smtpConnect],
]);

/** The protocol of each Spectrum application's edge port. */
const SPECTRUM_PORTS = new Map<
  string,
  (transport: MailTransport, env: Env) => Promise<void>
>([
  ["993", imapConnect],
  ["465", smtpConnect],
]);

/** The preamble's cap and how long it may take, before which nothing is answered. */
const PREAMBLE_BYTES = 1024;
const PREAMBLE_MS = 10_000;

/**
 * Records the relay certificate's expiry its preamble reports, one Analytics Engine point per
 * connection, which the alert job reads as `certExpiringSoon`.
 */
const reportCertificate = (env: Env, certExpiresAt: number | null) => {
  if (certExpiresAt !== null) {
    metricsOf(env).count({
      metric: "relayCertificate",
      outcome: "reported",
      value: certExpiresAt,
    });
  }
};

/** The socket as a transport once its preamble checks out; null otherwise. */
const bindingTransport = async (
  socket: Socket,
  env: Env
): Promise<MailTransport | null> => {
  const reader = socket.readable.getReader();
  let held = new Uint8Array();
  let timer: ReturnType<typeof setTimeout> | undefined;
  // oxlint-disable-next-line promise/avoid-new -- settled by the timer
  const timeout = new Promise<null>((resolve) => {
    timer = setTimeout(() => resolve(null), PREAMBLE_MS);
  });
  try {
    while (!held.includes(0x0a)) {
      if (held.length > PREAMBLE_BYTES) {
        return null;
      }
      // oxlint-disable-next-line no-await-in-loop -- the preamble arrives in as many chunks as it does
      const read = await Promise.race([reader.read(), timeout]);
      if (read === null || read.done) {
        return null;
      }
      const next = new Uint8Array(held.length + read.value.length);
      next.set(held);
      next.set(read.value, held.length);
      held = next;
    }
  } finally {
    clearTimeout(timer);
  }
  const end = held.indexOf(0x0a);
  const line = new TextDecoder()
    .decode(held.subarray(0, end))
    .replace(/\r$/u, "");
  const forwarded = await parsePreamble(line, env.IMAP_PREAMBLE_SECRET);
  if (forwarded === null) {
    return null;
  }
  const { certExpiresAt, ...asserts } = forwarded;
  reportCertificate(env, certExpiresAt);
  const rest = held.slice(end + 1);
  const readable = new ReadableStream<Uint8Array>({
    cancel: (reason) => reader.cancel(reason),
    pull: async (controller) => {
      const { done, value } = await reader.read();
      if (done) {
        controller.close();
      } else {
        controller.enqueue(value);
      }
    },
    start: (controller) => {
      if (rest.length > 0) {
        controller.enqueue(rest);
      }
    },
  });
  return {
    close: () => socket.close(),
    readable,
    writable: socket.writable,
    ...asserts,
  };
};

/**
 * The client's IP in a Spectrum socket's `remoteAddress`, given as `203.0.113.7:12345` (Workers
 * `connect()` docs, 2026-11-19); IPv6 is taken as `[2001:db8::1]:12345`, a form the docs do not
 * show. Null for anything else, so it shares no rate-limit key.
 */
const spectrumClient = (address: string | undefined): string | null => {
  const match = /^(?:\[(?<v6>[^\]]+)\]|(?<v4>[^:]+)):\d+$/u.exec(address ?? "");
  return ipAddress(match?.groups?.v6 ?? match?.groups?.v4);
};

/**
 * The `connect` handler: one IMAP or SMTP session per forwarded connection. A binding's socket
 * names the address its caller dialled as `localAddress` (workerd, 2026-10-25); a Spectrum socket
 * names the edge's `<ip>:<port>` and the client's address (Workers `connect()` docs, 2026-11-19).
 * Spectrum cannot say whether it ended TLS, so `SPECTRUM_EDGE_TLS` asserts it for every one.
 */
export const mailConnect = async (socket: Socket, env: Env): Promise<void> => {
  const { localAddress, remoteAddress } = await socket.opened;
  const bound = PROTOCOLS.get(localAddress ?? "");
  if (bound !== undefined) {
    const transport = await bindingTransport(socket, env);
    if (transport !== null) {
      await bound(transport, env);
      return;
    }
  } else if (env.SPECTRUM_EDGE_TLS === "1") {
    const port = /:(?<port>\d+)$/u.exec(localAddress ?? "")?.groups?.port;
    const served = SPECTRUM_PORTS.get(port ?? "");
    if (served !== undefined) {
      await served(
        {
          close: () => socket.close(),
          readable: socket.readable,
          remoteAddress: spectrumClient(remoteAddress),
          secure: true,
          source: "spectrum",
          writable: socket.writable,
        },
        env
      );
      return;
    }
  }
  await socket.close().catch(() => {
    // Already closed.
  });
};
