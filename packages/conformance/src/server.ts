/* oxlint-disable no-await-in-loop -- readiness is polled one request at a time */
import { randomBytes } from "node:crypto";
import { createWriteStream } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { finished } from "node:stream/promises";
import type { ReadableStreamDefaultReader } from "node:stream/web";
import { setTimeout as sleep } from "node:timers/promises";

import type { Subprocess } from "bun";

import { runEnv } from "./env";
import { WORKER_DIR } from "./paths";
import type { TlsFiles } from "./tls";

/** A running `wrangler dev` for `packages/worker`, over HTTPS with the harness CA. */
export interface DevServer {
  /** `https://localhost:<port>`, the canonical host the Session advertises. */
  origin: string;
  /** `localhost:<port>`, the `canonicalHost` setting. */
  canonicalHost: string;
  bootstrapToken: string;
  /** The wrangler log, for failure reports. */
  logPath: string;
  /** `fetch` against the server, trusting the harness CA. */
  request: (pathname: string, init?: RequestInit) => Promise<Response>;
  stop: () => Promise<void>;
}

export interface DevServerOptions {
  /** Per-run directory: Durable Object, R2 and queue state, the env file and the log. */
  dir: string;
  tls: TlsFiles;
  /** Listening port; a free one when omitted. */
  port?: number;
  /**
   * Extra Worker variables for the env file, such as the test-only `IMPORT_ALLOW_PRIVATE_HOSTS`
   * the Dovecot import test sets. Never a real secret.
   */
  vars?: Record<string, string>;
  /**
   * More Worker configs, relative to `packages/worker`, run beside Cubby in the same `wrangler
   * dev` and reached only through its service bindings, such as `wrangler.bridge.jsonc`.
   */
  configs?: string[];
  /** Extra process variables for wrangler itself, such as `WRANGLER_REGISTRY_PATH`. */
  env?: Record<string, string>;
  readyTimeoutMs?: number;
}

/**
 * The port a `wrangler dev` started with `--port 0` listens on, from the `Ready on` line of its
 * log; undefined until it has written it. Wrangler binds a port the kernel picks: one picked here
 * first could be taken by another process before wrangler binds it.
 */
export const readyPort = async (
  logPath: string
): Promise<number | undefined> => {
  const log = await readFile(logPath, "utf-8").catch(() => "");
  const port = /Ready on https?:\/\/\S+:(?<port>\d+)/u.exec(log)?.groups?.port;
  return port === undefined ? undefined : Number(port);
};

/**
 * The children `spawnLogged` started that have not exited. When the harness process exits with one
 * not stopped (a signal while the child starts, an error that ends the process), it asks the child
 * to end on the way out.
 */
const running = new Set<Subprocess>();
process.on("exit", () => {
  for (const child of running) {
    child.kill("SIGINT");
  }
});

/** SIGKILLs `root` and every process under it, read from one snapshot of the process table. */
const killTree = (root: number): void => {
  const rows = Bun.spawnSync(["ps", "-A", "-o", "pid=,ppid="])
    .stdout.toString()
    .trim()
    .split("\n")
    .map((line) => line.trim().split(/\s+/u).map(Number));
  const tree = [root];
  for (const pid of tree) {
    tree.push(
      ...rows.filter(([, ppid]) => ppid === pid).map(([child = 0]) => child)
    );
  }
  for (const pid of tree) {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      // It has exited since the table was read.
    }
  }
};

/** Writes what `reader` reads to `log` until the stream ends or is cancelled. */
const pipeTo = async (
  reader: ReadableStreamDefaultReader<Uint8Array<ArrayBuffer>>,
  log: NodeJS.WritableStream
): Promise<void> => {
  for (;;) {
    const { done, value } = await reader.read();
    if (done) {
      return;
    }
    log.write(value);
  }
};

/**
 * Spawns a long-running child with its output written to `logPath`. `stop` asks it to end with
 * SIGINT, kills it and every process under it after `graceMs`, waits at most 5 s more for its
 * output, and closes the log; a second call waits for the first. Killing the whole tree matters for
 * wrangler: `.bin/wrangler` is a Node wrapper around wrangler's CLI, which runs workerd, and both
 * outlive a killed parent (seen 2026-10-26).
 */
export const spawnLogged = (
  command: string[],
  options: { cwd: string; env: Record<string, string> },
  logPath: string,
  graceMs = 10_000
): { exitCode: () => number | null; stop: () => Promise<void> } => {
  const log = createWriteStream(logPath);
  const child = Bun.spawn(command, {
    ...options,
    onExit: (exited) => {
      running.delete(exited);
    },
    stderr: "pipe",
    stdin: "ignore",
    stdout: "pipe",
  });
  running.add(child);
  const readers = [child.stdout, child.stderr].map((stream) =>
    stream.getReader()
  );
  const piping = Promise.all(readers.map((reader) => pipeTo(reader, log)));
  const halt = async () => {
    child.kill("SIGINT");
    // The timers are unreferenced: one that lost its race must not keep the harness running.
    const exited = await Promise.race([
      child.exited.then(() => true),
      sleep(graceMs, false, { ref: false }),
    ]);
    if (!exited) {
      killTree(child.pid);
      await child.exited;
    }
    // A process the child started and the kill missed may still hold the pipes.
    const drained = await Promise.race([
      piping.then(() => true).catch(() => true),
      sleep(5000, false, { ref: false }),
    ]);
    if (!drained) {
      await Promise.all(readers.map((reader) => reader.cancel()));
    }
    await piping.catch(() => null);
    log.end();
    await finished(log);
  };
  let stopping: Promise<void> | undefined;
  return {
    exitCode: () => child.exitCode,
    stop: () => {
      stopping ??= halt();
      return stopping;
    },
  };
};

const randomSecret = () => randomBytes(24).toString("base64url");

const logTail = async (logPath: string): Promise<string> => {
  const text = await readFile(logPath, "utf-8").catch(() => "");
  return text.split("\n").slice(-40).join("\n");
};

/**
 * Starts `wrangler dev` with fresh local state and freshly generated local secrets (never real
 * ones), and resolves once the Worker answers. `INTERNAL_MARKER`, `BOOTSTRAP_TOKEN` and
 * `BACKUP_KEY` come from an env file in `dir`; `ENVIRONMENT` stays `dev` from `wrangler.jsonc`, which
 * is what enables `POST /admin/dev/seed`.
 */
export const startDevServer = async (
  options: DevServerOptions
): Promise<DevServer> => {
  const { configs = [], dir, tls } = options;
  await mkdir(dir, { recursive: true });
  const bootstrapToken = randomSecret();
  const envFile = path.join(dir, "worker.env");
  await writeFile(
    envFile,
    [
      `INTERNAL_MARKER=${randomSecret()}`,
      `BOOTSTRAP_TOKEN=${bootstrapToken}`,
      `BACKUP_KEY=${randomBytes(32).toString("base64")}`,
      ...Object.entries(options.vars ?? {}).map(
        ([key, value]) => `${key}=${value}`
      ),
      "",
    ].join("\n"),
    { mode: 0o600 }
  );
  const logPath = path.join(dir, "wrangler.log");
  const { exitCode, stop } = spawnLogged(
    [
      path.join(WORKER_DIR, "node_modules/.bin/wrangler"),
      "dev",
      ...["wrangler.jsonc", ...configs].flatMap((config) => ["-c", config]),
      "--ip",
      "127.0.0.1",
      "--port",
      String(options.port ?? 0),
      "--inspector-port",
      "0",
      "--local-protocol",
      "https",
      "--https-key-path",
      tls.keyPath,
      "--https-cert-path",
      tls.certPath,
      "--persist-to",
      path.join(dir, "state"),
      "--env-file",
      envFile,
      "--show-interactive-dev-session=false",
      "--log-level",
      "info",
    ],
    {
      cwd: WORKER_DIR,
      // Miniflare passes NODE_EXTRA_CA_CERTS to workerd, so the Worker trusts the push relay.
      // The Worker's secrets come from the env file alone: wrangler adds no process variables
      // (CLOUDFLARE_INCLUDE_PROCESS_ENV=false), and wrangler 4 skips `--env-file` altogether unless
      // CLOUDFLARE_LOAD_DEV_VARS_FROM_DOT_ENV is true; with `--env-file` given it reads no
      // `.dev.vars` or `.env`. Both are set here, never inherited.
      env: runEnv({
        CI: "1",
        CLOUDFLARE_INCLUDE_PROCESS_ENV: "false",
        CLOUDFLARE_LOAD_DEV_VARS_FROM_DOT_ENV: "true",
        NODE_EXTRA_CA_CERTS: tls.caPath,
        WRANGLER_SEND_METRICS: "false",
        ...options.env,
      }),
    },
    logPath
  );
  const deadline = Date.now() + (options.readyTimeoutMs ?? 90_000);
  while (Date.now() < deadline) {
    if (exitCode() !== null) {
      await stop();
      throw new Error(
        `wrangler dev exited with ${exitCode()}:\n${await logTail(logPath)}`
      );
    }
    const port = await readyPort(logPath);
    if (port !== undefined) {
      const origin = `https://localhost:${port}`;
      const request = (pathname: string, init: RequestInit = {}) =>
        fetch(new URL(pathname, origin), { ...init, tls: { ca: tls.ca } });
      // Readiness is the Worker itself answering: an unauthenticated well-known request is a 401.
      const status = await request("/.well-known/jmap")
        .then((response) => response.status)
        .catch(() => 0);
      if (status === 401) {
        return {
          bootstrapToken,
          canonicalHost: `localhost:${port}`,
          logPath,
          origin,
          request,
          stop,
        };
      }
    }
    await Bun.sleep(500);
  }
  await stop();
  throw new Error(
    `wrangler dev was not ready in time:\n${await logTail(logPath)}`
  );
};
