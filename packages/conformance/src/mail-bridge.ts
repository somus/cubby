// The local mail bridge: IMAP and SMTP submission clients reach `wrangler dev`'s `connect()` the way
// they reach the public relay (ADR 0058), over implicit TLS on a TCP port. The local listener is the production
// relay (@cubby/relay) with the harness CA's leaf certificate: each connection becomes one
// WebSocket to the bridge Worker. The bridge runs as a second config inside Cubby's own `wrangler
// dev`, since a service binding across processes carries no `connect()` socket; a small front
// `wrangler dev` (src/bridge-worker.mjs) is what the listener reaches, and it also queues send events.
/* oxlint-disable no-await-in-loop -- readiness is polled one request at a time */
import { randomBytes } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";

import { BRIDGE_OPEN_MS, relay } from "@cubby/relay";
import type { MailService } from "@cubby/relay";

import { runEnv } from "./env";
import { WORKER_DIR } from "./paths";
import { readyPort, spawnLogged } from "./server";
import type { DevServerOptions } from "./server";
import type { TlsFiles } from "./tls";

/** The bridge prepared beside a run's `wrangler dev`, before either starts. */
export interface BridgeSetup {
  dir: string;
  secret: string;
  registry: string;
  /** The bridge's, which the harness's own Workers take too. */
  compatibilityDate: string;
  /** What Cubby's `wrangler dev` takes so the bridge and the event queue run beside it. */
  server: Pick<DevServerOptions, "configs" | "vars" | "env">;
}

/** A running front, ready for listeners. */
export interface MailBridge {
  /** Listens on 127.0.0.1:`port` (a free port for 0) with implicit TLS; returns the port and a stop. */
  listen: (
    service: MailService,
    port: number
  ) => { port: number; stop: () => void };
  /** Queues one event on Cubby's send-event queue, as Email Sending's subscription would. */
  sendEvent: (event: unknown) => Promise<void>;
  stop: () => Promise<void>;
}

const BRIDGE_NAME = "cubby-imap-bridge";
const EVENTS_NAME = "cubby-conformance-events";
const HELPER = path.join(import.meta.dirname, "bridge-worker.mjs");
/** Cubby's dev send-event queue (`packages/worker/wrangler.jsonc`). */
const SEND_EVENTS_QUEUE = "cubby-dev-send-events";

const secret = () => randomBytes(24).toString("base64url");

const writeConfig = async (file: string, config: object): Promise<string> => {
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, `${JSON.stringify(config, null, 2)}\n`);
  return file;
};

/**
 * Writes the bridge's config (`wrangler.bridge.jsonc` with its entry made absolute) and its local
 * secrets, and the event queue's helper, under `dir`. Each `wrangler dev` of the run shares a
 * registry of its own, so a run never binds to another checkout's `wrangler dev`.
 */
export const prepareBridge = async (dir: string): Promise<BridgeSetup> => {
  const bridge = Bun.JSONC.parse(
    await readFile(path.join(WORKER_DIR, "wrangler.bridge.jsonc"), "utf-8")
  ) as { main: string; compatibility_date: string };
  const preamble = secret();
  const setup = {
    compatibilityDate: bridge.compatibility_date,
    dir,
    registry: path.join(dir, "registry"),
    secret: secret(),
  };
  const bridgeConfig = await writeConfig(
    path.join(dir, "bridge", "wrangler.json"),
    { ...bridge, $schema: undefined, main: path.join(WORKER_DIR, bridge.main) }
  );
  // A second config reads its secrets from the `.dev.vars` beside it; `--env-file` serves the first.
  await writeFile(
    path.join(dir, "bridge", ".dev.vars"),
    `IMAP_PREAMBLE_SECRET=${preamble}\nIMAP_BRIDGE_SECRET=${setup.secret}\n`,
    { mode: 0o600 }
  );
  const eventsConfig = await writeConfig(
    path.join(dir, "events", "wrangler.json"),
    {
      compatibility_date: setup.compatibilityDate,
      main: HELPER,
      name: EVENTS_NAME,
      queues: {
        producers: [{ binding: "SEND_EVENTS", queue: SEND_EVENTS_QUEUE }],
      },
    }
  );
  return {
    ...setup,
    server: {
      configs: [bridgeConfig, eventsConfig],
      env: { WRANGLER_REGISTRY_PATH: setup.registry },
      vars: { IMAP_PREAMBLE_SECRET: preamble },
    },
  };
};

/** Posts one event to the helper Worker, which queues it on Cubby's send-event queue. */
const queueEvent = async (url: string, event: unknown): Promise<void> => {
  const response = await fetch(`${url}/send-event`, {
    body: JSON.stringify(event),
    method: "POST",
  });
  if (response.status !== 204) {
    throw new Error(
      `queueing a send event: HTTP ${response.status} ${await response.text()}`
    );
  }
};

/**
 * Starts the front `wrangler dev` once Cubby's (started with `setup.server`) runs, and resolves
 * when it reaches the bridge.
 */
export const startBridge = async (
  setup: BridgeSetup,
  tls: TlsFiles
): Promise<MailBridge> => {
  const pem = {
    cert: await readFile(tls.certPath, "utf-8"),
    key: await readFile(tls.keyPath, "utf-8"),
  };
  const config = await writeConfig(
    path.join(setup.dir, "front", "wrangler.json"),
    {
      compatibility_date: setup.compatibilityDate,
      main: HELPER,
      name: "cubby-conformance-front",
      services: [
        { binding: "BRIDGE", service: BRIDGE_NAME },
        { binding: "EVENTS", service: EVENTS_NAME },
      ],
    }
  );
  const logPath = path.join(setup.dir, "front.log");
  const { exitCode, stop } = spawnLogged(
    [
      path.join(WORKER_DIR, "node_modules/.bin/wrangler"),
      "dev",
      "-c",
      config,
      "--ip",
      "127.0.0.1",
      "--port",
      "0",
      "--inspector-port",
      "0",
      "--persist-to",
      path.join(setup.dir, "front-state"),
      "--show-interactive-dev-session=false",
    ],
    {
      cwd: setup.dir,
      env: runEnv({
        CI: "1",
        CLOUDFLARE_INCLUDE_PROCESS_ENV: "false",
        WRANGLER_REGISTRY_PATH: setup.registry,
        WRANGLER_SEND_METRICS: "false",
      }),
    },
    logPath
  );
  // Ready once the bridge answers through the front: 401 to an upgrade without its bearer.
  const deadline = Date.now() + 90_000;
  while (Date.now() < deadline && exitCode() === null) {
    const port = await readyPort(logPath);
    const url = `http://127.0.0.1:${port}`;
    const status =
      port === undefined
        ? 0
        : await fetch(`${url}/imap/bridge`)
            .then((response) => response.status)
            .catch(() => 0);
    if (status === 401) {
      return {
        listen: (service, listenPort) =>
          relay({
            bridgeOpenMs: BRIDGE_OPEN_MS,
            bridgeSecret: setup.secret,
            bridgeUrl: url,
            hostname: "127.0.0.1",
            port: listenPort,
            service,
            tls: pem,
          }),
        sendEvent: (event) => queueEvent(url, event),
        stop,
      };
    }
    await Bun.sleep(500);
  }
  await stop();
  throw new Error(`the bridge front did not reach the bridge; see ${logPath}`);
};
