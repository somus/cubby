// The relay's entry: listens for IMAP (993) and SMTP submission (465) with implicit TLS for every
// mail host in the routes file, and re-reads their certificates on SIGHUP. Configuration comes from
// the environment and the routes file (README).
import path from "node:path";

import { BRIDGE_OPEN_MS, relay } from "./relay";
import type { MailService, Relay, RelayBridge, RelayTls } from "./relay";

/** How often a missing certificate is looked for again before the relay listens. */
const CERT_POLL_MS = 5000;

const fail = (message: string): never => {
  console.error(`cubby-relay: ${message}`);
  process.exit(1);
};

const required = (name: string): string =>
  process.env[name] || fail(`${name} is not set`);

const isBridge = (value: unknown): value is RelayBridge =>
  typeof value === "object" &&
  value !== null &&
  typeof (value as RelayBridge).bridgeUrl === "string" &&
  typeof (value as RelayBridge).bridgeSecret === "string";

/** The routes file: each mail host's bridge, `{"<host>": {"bridgeUrl", "bridgeSecret"}}`. */
const readRoutes = async (file: string): Promise<[string, RelayBridge][]> => {
  const entries = Object.entries(
    (await Bun.file(file).json()) as Record<string, unknown>
  );
  if (entries.length === 0) {
    fail(`${file} names no mail host`);
  }
  return entries.map(([host, bridge]) =>
    isBridge(bridge)
      ? [host, bridge]
      : fail(`${file}: ${host} needs a bridgeUrl and a bridgeSecret`)
  );
};

const routes = await readRoutes(required("ROUTES_FILE"));
/** certbot's layout: `<TLS_DIR>/<host>/fullchain.pem` and `privkey.pem`. */
const tlsDir = required("TLS_DIR");
const bridgeOpenMs = Number(
  process.env.BRIDGE_OPEN_TIMEOUT_MS || BRIDGE_OPEN_MS
);
const hostname = process.env.LISTEN_HOST || "0.0.0.0";
const ports: Record<MailService, number> = {
  imap: Number(process.env.IMAP_PORT || 993),
  submission: Number(process.env.SUBMISSION_PORT || 465),
};

const certFile = (host: string) => path.join(tlsDir, host, "fullchain.pem");

const readTls = async (host: string): Promise<RelayTls> => ({
  cert: await Bun.file(certFile(host)).text(),
  key: await Bun.file(path.join(tlsDir, host, "privkey.pem")).text(),
});

const hasCertificate = (host: string) => Bun.file(certFile(host)).exists();

let relays: Relay[] = [];

/**
 * Gives new connections naming `host` its certificate as the files now hold it, adding a host whose
 * first certificate came after the relay started listening.
 */
const reload = async (host: string, bridge: RelayBridge) => {
  if (!(await hasCertificate(host))) {
    return;
  }
  try {
    const route = { ...bridge, host, tls: await readTls(host) };
    for (const listener of relays) {
      listener.reload(route);
    }
    console.log(`certificate reloaded for ${host}`);
  } catch (error) {
    console.error(
      `certificate reload for ${host} failed, keeping the old one: ${error}`
    );
  }
};

// Registered before the wait, so certbot's first SIGHUP neither ends the process nor reloads early.
process.on("SIGHUP", async () => {
  await Promise.all(routes.map(([host, bridge]) => reload(host, bridge)));
});

/** The routes whose host has its certificate now. */
const withCertificates = async (): Promise<[string, RelayBridge][]> => {
  const present = await Promise.all(
    routes.map(([host]) => hasCertificate(host))
  );
  return routes.filter((_, index) => present[index]);
};

/**
 * The hosts with a certificate, once at least one has: one host's certificate that never comes
 * (its DNS-01 failing, say) holds back no other host. The rest are added by the SIGHUP certbot's
 * deploy hook sends when it writes theirs.
 */
const servable = async (): Promise<[string, RelayBridge][]> => {
  let ready = await withCertificates();
  if (ready.length === 0) {
    console.log("waiting for a certificate");
  }
  while (ready.length === 0) {
    // oxlint-disable-next-line no-await-in-loop -- polls until certbot writes one
    await Bun.sleep(CERT_POLL_MS);
    // oxlint-disable-next-line no-await-in-loop -- polls until certbot writes one
    ready = await withCertificates();
  }
  const served = new Set(ready.map(([host]) => host));
  for (const [host] of routes.filter(([name]) => !served.has(name))) {
    console.log(`waiting for the certificate of ${host}`);
  }
  return ready;
};

const ready = await servable();
const routeTls = await Promise.all(
  ready.map(async ([host, bridge]) => ({
    ...bridge,
    host,
    tls: await readTls(host),
  }))
);
relays = (["imap", "submission"] as const).map((service) => {
  const listener = relay({
    bridgeOpenMs,
    hostname,
    log: console.log,
    port: ports[service],
    routes: routeTls,
    service,
  });
  console.log(`${service} listening on ${hostname}:${listener.port}`);
  return listener;
});
