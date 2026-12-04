// The public mail path's probe: the Directory's alert job connects to `mail.host` on 993 and 465 as
// a client would, through the TLS relay (ADR 0058), and raises `mailHostUnreachable` when a port
// fails two probes in a row.
import { raceTimer } from "../timeout";
import { mailHost } from "./settings-schema";

/**
 * `connect()` of `cloudflare:sockets`, as far as the probe uses it. Its TLS ("on") checks the peer's
 * certificate against the host name, though the docs do not say so: measured on staging 2026-11-28,
 * a name resolving to the relay but absent from its certificate failed every probe with "proxy
 * request failed, cannot connect to the specified address". It exposes no peer certificate, so the
 * warning before an expiry is `certExpiringSoon`, from the expiry the relay reports per connection.
 */
export type ProbeConnect = (
  address: { hostname: string; port: number },
  options: { secureTransport: "on"; allowHalfOpen: false }
) => {
  opened: Promise<unknown>;
  readable: ReadableStream<Uint8Array>;
  writable: WritableStream<Uint8Array>;
  close: () => Promise<void>;
};

type ProbeSocket = ReturnType<ProbeConnect>;

/** Why a port failed: no greeting in time, a greeting of the wrong service, or any socket error. */
type ProbeReason = "timeout" | "badGreeting" | "connectFailed";

/** Each failing port's last reason and how many probes in a row it failed, under `PROBE_KEY`. */
type ProbeState = Record<string, { reason: ProbeReason; streak: number }>;

const PROBE_KEY = "jobs.mailHostProbe";
/** How long a port has to answer with its greeting, from the connect. */
const GREETING_DEADLINE = 10_000;
/** How long the probe waits for its socket to close after the farewell. */
const CLOSE_DEADLINE = 1000;
/** Bytes read before giving up on a greeting line. */
const MAX_GREETING = 512;

const SERVICES = [
  {
    farewell: "a LOGOUT\r\n",
    greeting: "* OK",
    port: 993,
    switch: "imap.enabled",
  },
  { farewell: "QUIT\r\n", greeting: "220", port: 465, switch: "smtp.enabled" },
] as const;

type Service = (typeof SERVICES)[number];

const readGreeting = async (
  reader: ReadableStreamDefaultReader<Uint8Array>,
  decoder: TextDecoder,
  line = ""
): Promise<string> => {
  if (line.includes("\n") || line.length >= MAX_GREETING) {
    return line;
  }
  const { done, value } = await reader.read();
  return done
    ? line
    : readGreeting(
        reader,
        decoder,
        line + decoder.decode(value, { stream: true })
      );
};

/** Reads the greeting and says goodbye; null when the greeting is the service's. Never throws. */
const exchange = async (
  socket: ProbeSocket,
  service: Service,
  requestId: string
): Promise<ProbeReason | null> => {
  try {
    await socket.opened;
    const reader = socket.readable.getReader();
    const greeting = await readGreeting(reader, new TextDecoder());
    reader.releaseLock();
    if (!greeting.startsWith(service.greeting)) {
      return "badGreeting";
    }
    const writer = socket.writable.getWriter();
    await writer.write(new TextEncoder().encode(service.farewell));
    writer.releaseLock();
    return null;
  } catch (error) {
    console.error(
      JSON.stringify({
        message: error instanceof Error ? error.message : String(error),
        outcome: "mailHostProbeFailed",
        port: service.port,
        requestId,
      })
    );
    return "connectFailed";
  }
};

const probePort = async (
  host: string,
  service: Service,
  connect: ProbeConnect,
  requestId: string
): Promise<ProbeReason | null> => {
  let socket: ProbeSocket;
  try {
    socket = connect(
      { hostname: host, port: service.port },
      { allowHalfOpen: false, secureTransport: "on" }
    );
  } catch {
    return "connectFailed";
  }
  const reason = await raceTimer(
    exchange(socket, service, requestId),
    GREETING_DEADLINE,
    "timeout" as const
  );
  await raceTimer(
    socket.close().catch(() => null),
    CLOSE_DEADLINE,
    null
  );
  return reason;
};

/**
 * Probes each port whose switch is on, when `mail.host` is set, and keeps each failing port's
 * streak; a port that passes, or is no longer probed, is cleared. `connect` is called only when
 * there is a port to probe.
 */
export const checkMailHost = async (
  storage: DurableObjectStorage,
  settings: Record<string, unknown>,
  connect: () => Promise<ProbeConnect>,
  requestId: string
): Promise<void> => {
  const host = mailHost(settings);
  const services = SERVICES.filter(
    (service) => settings[service.switch] === true
  );
  const previous = (await storage.get<ProbeState>(PROBE_KEY)) ?? {};
  const state: ProbeState = {};
  if (host !== null && services.length > 0) {
    const open = await connect();
    const reasons = await Promise.all(
      services.map((service) => probePort(host, service, open, requestId))
    );
    for (const [index, reason] of reasons.entries()) {
      const port = String(services[index]?.port);
      if (reason !== null) {
        state[port] = { reason, streak: (previous[port]?.streak ?? 0) + 1 };
      }
    }
  }
  await storage.put(PROBE_KEY, state);
};

/** `mailHostUnreachable:<port>:<reason>` for each port that failed its last two probes. */
export const mailHostConditions = async (
  storage: DurableObjectStorage
): Promise<string[]> =>
  Object.entries((await storage.get<ProbeState>(PROBE_KEY)) ?? {})
    .filter(([, failure]) => failure.streak >= 2)
    .map(([port, failure]) => `mailHostUnreachable:${port}:${failure.reason}`);
