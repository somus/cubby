// Runs the relay's entry and a stub bridge as Bun children (vitest runs in Node) and drives the
// relay with a Node TLS client.
import { execFileSync, spawn } from "node:child_process";
import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { X509Certificate } from "node:crypto";
import { once } from "node:events";
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:net";
import type { AddressInfo, Socket } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { connect } from "node:tls";
import type { TLSSocket } from "node:tls";

import { afterAll, beforeAll, describe, expect, test } from "vitest";

/** The two mail hosts the relay serves, each with its own bridge, secret and certificate. */
const HOSTS = {
  production: "imap.a.test",
  staging: "imap.staging.a.test",
} as const;
type Route = keyof typeof HOSTS;
const SECRETS: Record<Route, string> = {
  production: "production-bridge-secret",
  staging: "staging-bridge-secret",
};

/** A Bun child and the lines it has printed, with a wait for the next one that matches. */
const child = (script: string, env: Record<string, string>) => {
  const proc = spawn("bun", [path.join(import.meta.dirname, script)], {
    env: { PATH: process.env.PATH ?? "", ...env },
  });
  const lines: string[] = [];
  const waiters: { match: (line: string) => boolean; resolve: () => void }[] =
    [];
  createInterface({ input: proc.stdout }).on("line", (line) => {
    lines.push(line);
    for (const waiter of waiters.filter((w) => w.match(line))) {
      waiters.splice(waiters.indexOf(waiter), 1);
      waiter.resolve();
    }
  });
  const waitFor = async (match: (line: string) => boolean): Promise<string> => {
    const seen = lines.find(match);
    if (seen !== undefined) {
      return seen;
    }
    // oxlint-disable-next-line promise/avoid-new -- settled by the child's output
    await new Promise<void>((resolve) => {
      waiters.push({ match, resolve });
    });
    return lines.find(match) as string;
  };
  return { lines, proc, waitFor };
};

const freePort = async (): Promise<number> => {
  const server = createServer().listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address() as AddressInfo;
  server.close();
  await once(server, "close");
  return port;
};

const dir = mkdtempSync(path.join(tmpdir(), "cubby-relay-"));
const tlsDir = path.join(dir, "live");
const routesFile = path.join(dir, "routes.json");
const certFile = (route: Route) =>
  path.join(tlsDir, HOSTS[route], "fullchain.pem");
const keyFile = (route: Route) =>
  path.join(tlsDir, HOSTS[route], "privkey.pem");

let stubs: Record<Route, ReturnType<typeof child>>;
let relay: ReturnType<typeof child>;
let ports: { imap: number; submission: number };

const relayEnv = (listen: typeof ports) => ({
  IMAP_PORT: String(listen.imap),
  LISTEN_HOST: "127.0.0.1",
  ROUTES_FILE: routesFile,
  SUBMISSION_PORT: String(listen.submission),
  TLS_DIR: tlsDir,
});

/** Connects naming `route`'s host, trusting only its certificate. */
const dial = async (port: number, route: Route = "production") => {
  const socket = connect({
    ca: readFileSync(certFile(route)),
    host: "127.0.0.1",
    port,
    servername: HOSTS[route],
  });
  await once(socket, "secureConnect");
  return socket;
};

const read = async (socket: TLSSocket): Promise<string> =>
  ((await once(socket, "data")) as [Buffer])[0].toString();

const stubEvents = (route: Route = "production") =>
  stubs[route].lines.slice(1).map((line) => JSON.parse(line) as object);

/**
 * Waits for `route`'s stub to print the frame `text`. Its lines come over its stdout, a pipe apart
 * from the TLS socket the echo comes back on, so a line can arrive after the echo or after the next
 * test's clearStubs (measured 2026-12-01 on Linux x86_64, Bun 1.4.4: 8 runs in 10).
 */
const stubSaw = (route: Route, text: string) =>
  stubs[route].waitFor((line) => line.includes(JSON.stringify(text)));

const clearStubs = () => {
  for (const stub of Object.values(stubs)) {
    stub.lines.splice(1);
  }
};

const first = (service: string, certExpiresAt: number) => ({
  first: { certExpiresAt, remoteAddress: "127.0.0.1", secure: true, service },
});

/** Writes a fresh self-signed certificate for `route`'s host valid for `days`; returns its expiry. */
const issue = (route: Route, days: number): number => {
  mkdirSync(path.dirname(certFile(route)), { recursive: true });
  execFileSync(
    "openssl",
    [
      "req",
      "-x509",
      "-newkey",
      "ec",
      "-pkeyopt",
      "ec_paramgen_curve:prime256v1",
      "-nodes",
      "-days",
      String(days),
      "-subj",
      `/CN=${HOSTS[route]}`,
      "-addext",
      `subjectAltName=DNS:${HOSTS[route]}`,
      "-keyout",
      keyFile(route),
      "-out",
      certFile(route),
    ],
    { stdio: "ignore" }
  );
  return new X509Certificate(
    readFileSync(certFile(route))
  ).validToDate.getTime();
};

/** Starts a stub bridge for `route`; returns it and its origin. */
const startStub = async (route: Route) => {
  const stub = child("stub-bridge.ts", { STUB_SECRET: SECRETS[route] });
  const { port } = JSON.parse(
    await stub.waitFor((line) => line.includes('"port"'))
  ) as { port: number };
  return { stub, url: `http://127.0.0.1:${port}` };
};

/** The routes file naming each host's bridge at `urls`. */
const writeRoutes = (urls: Record<Route, string>) => {
  writeFileSync(
    routesFile,
    JSON.stringify(
      Object.fromEntries(
        (Object.keys(HOSTS) as Route[]).map((route) => [
          HOSTS[route],
          { bridgeSecret: SECRETS[route], bridgeUrl: urls[route] },
        ])
      )
    )
  );
};

/** Connects naming `servername`, or no name when it is undefined; resolves once refused. */
const refused = async (port: number, servername?: string) => {
  const socket = connect({
    host: "127.0.0.1",
    port,
    rejectUnauthorized: false,
    ...(servername === undefined ? {} : { servername }),
  });
  const failed = Promise.withResolvers<Error>();
  socket.on("error", failed.resolve);
  socket.on("secureConnect", () =>
    failed.reject(new Error("the handshake completed"))
  );
  return await failed.promise;
};

let certExpiresAt: Record<Route, number>;

beforeAll(async () => {
  certExpiresAt = {
    production: issue("production", 1),
    staging: issue("staging", 3),
  };
  const [production, staging] = await Promise.all([
    startStub("production"),
    startStub("staging"),
  ]);
  stubs = { production: production.stub, staging: staging.stub };
  writeRoutes({ production: production.url, staging: staging.url });
  ports = { imap: await freePort(), submission: await freePort() };
  relay = child("../src/main.ts", relayEnv(ports));
  await relay.waitFor((line) => line.startsWith("submission listening"));
});

afterAll(() => {
  for (const stub of Object.values(stubs ?? {})) {
    stub.proc.kill();
  }
  relay?.proc.kill();
  rmSync(dir, { force: true, recursive: true });
});

describe("relay", () => {
  test("names the service and client, pipes both ways, and closes the bridge when the client leaves", async () => {
    const socket = await dial(ports.imap);
    // Sent before the bridge WebSocket can be open: held until the first frame has gone.
    socket.write("a1 NOOP\r\n");
    expect(await read(socket)).toBe("echo:a1 NOOP\r\n");
    socket.end();
    await stubs.production.waitFor((line) => line.includes('"closed"'));
    expect(stubEvents()).toEqual([
      first("imap", certExpiresAt.production),
      { data: "a1 NOOP\r\n" },
      { closed: true },
    ]);
    await relay.waitFor((line) => line === "imap close 127.0.0.1");
    expect(relay.lines).toContain(`imap open 127.0.0.1 ${HOSTS.production}`);
    expect(relay.lines.join("\n")).not.toContain(SECRETS.production);
  });

  test("closes the client when the bridge closes, after its last bytes", async () => {
    clearStubs();
    const socket = await dial(ports.submission);
    socket.write("quit\r\n");
    let received = "";
    socket.on("data", (bytes: Buffer) => {
      received += bytes.toString();
    });
    await once(socket, "close");
    // Else the stub's close line can land after the next test's clearStubs (stubSaw).
    await stubs.production.waitFor((line) => line.includes('"closed"'));
    expect(received).toBe("bye\r\n");
    expect(stubEvents()[0]).toEqual(
      first("submission", certExpiresAt.production)
    );
  });

  test("serves each host its own certificate and bridge, chosen by the name the client sends", async () => {
    clearStubs();
    const staging = await dial(ports.imap, "staging");
    expect(staging.getPeerX509Certificate()?.subject).toBe(
      `CN=${HOSTS.staging}`
    );
    staging.write("s1\r\n");
    expect(await read(staging)).toBe("echo:s1\r\n");
    const production = await dial(ports.imap, "production");
    expect(production.getPeerX509Certificate()?.subject).toBe(
      `CN=${HOSTS.production}`
    );
    production.write("p1\r\n");
    expect(await read(production)).toBe("echo:p1\r\n");
    await Promise.all([
      stubSaw("staging", "s1\r\n"),
      stubSaw("production", "p1\r\n"),
    ]);
    expect(stubEvents("staging")).toEqual([
      first("imap", certExpiresAt.staging),
      { data: "s1\r\n" },
    ]);
    expect(stubEvents("production")).toEqual([
      first("imap", certExpiresAt.production),
      { data: "p1\r\n" },
    ]);
    staging.end();
    production.end();
  });

  test("refuses a client naming no route or no name at all, before any bridge", async () => {
    await Promise.all([
      stubs.production.waitFor((line) => line.includes('"closed"')),
      stubs.staging.waitFor((line) => line.includes('"closed"')),
    ]);
    clearStubs();
    await refused(ports.imap, "imap.other.test");
    await refused(ports.submission);
    await relay.waitFor((line) =>
      line.startsWith("imap refuse 127.0.0.1 name imap.other.test")
    );
    await relay.waitFor((line) =>
      line.startsWith("submission refuse 127.0.0.1 name (none)")
    );
    expect(stubEvents("production")).toEqual([]);
    expect(stubEvents("staging")).toEqual([]);
  });

  test("reloads each host's certificate on SIGHUP without dropping open sessions, and asserts its expiry", async () => {
    const open = await dial(ports.imap);
    open.write("before\r\n");
    expect(await read(open)).toBe("echo:before\r\n");
    const renewed = issue("production", 2);
    expect(renewed).toBeGreaterThan(certExpiresAt.production);
    relay.proc.kill("SIGHUP");
    await Promise.all(
      [HOSTS.staging, HOSTS.production].map((host) =>
        relay.waitFor((line) => line === `certificate reloaded for ${host}`)
      )
    );
    open.write("after\r\n");
    expect(await read(open)).toBe("echo:after\r\n");
    await stubSaw("production", "after\r\n");
    clearStubs();
    const fresh = await dial(ports.imap);
    fresh.write("new\r\n");
    expect(await read(fresh)).toBe("echo:new\r\n");
    const staging = await dial(ports.imap, "staging");
    staging.write("new\r\n");
    expect(await read(staging)).toBe("echo:new\r\n");
    await Promise.all([
      stubSaw("production", "new\r\n"),
      stubSaw("staging", "new\r\n"),
    ]);
    expect(stubEvents()[0]).toEqual(first("imap", renewed));
    expect(stubEvents("staging")[0]).toEqual(
      first("imap", certExpiresAt.staging)
    );
    open.end();
    fresh.end();
    staging.end();
  });

  test("closes a client's 21st connection at once while its 20 stay open, and counts a closed one out", async () => {
    await relay.waitFor((line) => line === "submission close 127.0.0.1");
    clearStubs();
    const held = await Promise.all(
      Array.from({ length: 20 }, async (_, index) => {
        const socket = await dial(ports.submission);
        socket.write(`${index}\r\n`);
        expect(await read(socket)).toBe(`echo:${index}\r\n`);
        return socket;
      })
    );
    const over = connect({ host: "127.0.0.1", port: ports.submission });
    // Settled by the close, after the reset's error.
    const closed21 = Promise.withResolvers<boolean>();
    over.on("error", () => null);
    over.on("close", (hadError) => closed21.resolve(hadError));
    await closed21.promise;
    await relay.waitFor((line) => line === "submission refuse 127.0.0.1");
    const firsts = stubEvents().filter((event) => "first" in event);
    expect(firsts).toHaveLength(20);
    const last = held.at(-1) as TLSSocket;
    last.write("still\r\n");
    expect(await read(last)).toBe("echo:still\r\n");
    const closes = () =>
      relay.lines.filter((line) => line === "submission close 127.0.0.1")
        .length;
    const closed = closes();
    held[0]?.end();
    await relay.waitFor(() => closes() > closed);
    const again = await dial(ports.submission);
    again.write("again\r\n");
    expect(await read(again)).toBe("echo:again\r\n");
    for (const socket of [...held, again]) {
      socket.end();
    }
  });

  test("closes the client and the WebSocket when the bridge never completes the upgrade", async () => {
    // A bridge that accepts the TCP connection and never answers the upgrade request.
    const bridgeSockets: Socket[] = [];
    const silent = createServer((socket) => {
      bridgeSockets.push(socket.resume());
    }).listen(0, "127.0.0.1");
    await once(silent, "listening");
    const { port } = silent.address() as AddressInfo;
    const listen = { imap: await freePort(), submission: await freePort() };
    const hangingRoutes = path.join(dir, "hanging.json");
    writeFileSync(
      hangingRoutes,
      JSON.stringify({
        [HOSTS.production]: {
          bridgeSecret: SECRETS.production,
          bridgeUrl: `http://127.0.0.1:${port}`,
        },
      })
    );
    const hanging = child("../src/main.ts", {
      ...relayEnv(listen),
      BRIDGE_OPEN_TIMEOUT_MS: "300",
      ROUTES_FILE: hangingRoutes,
    });
    try {
      await hanging.waitFor((line) => line.startsWith("submission listening"));
      const socket = await dial(listen.imap);
      const started = Date.now();
      await once(socket.resume(), "close");
      expect(Date.now() - started).toBeGreaterThanOrEqual(250);
      expect(hanging.lines).toContain("imap bridge timeout 127.0.0.1");
      const [bridgeSide] = bridgeSockets;
      if (bridgeSide && !bridgeSide.closed) {
        await once(bridgeSide, "close");
      }
    } finally {
      hanging.proc.kill();
      silent.close();
    }
  });

  test("listens for the hosts it has a certificate for, and adds another once its certificate comes", async () => {
    // Its own certificate directory, holding staging's certificate only, as on a first start whose
    // production DNS-01 has not completed.
    const lateDir = path.join(dir, "late");
    const place = (route: Route) => {
      mkdirSync(path.join(lateDir, HOSTS[route]), { recursive: true });
      for (const file of [certFile(route), keyFile(route)]) {
        copyFileSync(
          file,
          path.join(lateDir, HOSTS[route], path.basename(file))
        );
      }
    };
    place("staging");
    const late = { imap: await freePort(), submission: await freePort() };
    const started = child("../src/main.ts", {
      ...relayEnv(late),
      TLS_DIR: lateDir,
    });
    try {
      await started.waitFor((line) => line.startsWith("submission listening"));
      expect(started.lines).toContain(
        `waiting for the certificate of ${HOSTS.production}`
      );
      await refused(late.imap, HOSTS.production);
      const staging = await dial(late.imap, "staging");
      staging.write("staging\r\n");
      expect(await read(staging)).toBe("echo:staging\r\n");
      staging.end();
      await once(staging, "close");
      place("production");
      started.proc.kill("SIGHUP");
      await started.waitFor(
        (line) => line === `certificate reloaded for ${HOSTS.production}`
      );
      const production = await dial(late.imap);
      production.write("production\r\n");
      expect(await read(production)).toBe("echo:production\r\n");
      production.end();
      // Closed before the relay is killed, which would reset it with no one listening for the error.
      await once(production, "close");
    } finally {
      started.proc.kill();
    }
  });

  test("refuses to start without a required variable", async () => {
    const proc: ChildProcessWithoutNullStreams = spawn(
      "bun",
      [path.join(import.meta.dirname, "../src/main.ts")],
      { env: { PATH: process.env.PATH ?? "", TLS_DIR: tlsDir } }
    );
    let stderr = "";
    proc.stderr.on("data", (bytes: Buffer) => {
      stderr += bytes.toString();
    });
    const [code] = (await once(proc, "exit")) as [number];
    expect(code).toBe(1);
    expect(stderr).toContain("ROUTES_FILE is not set");
  });
});
