// `cubby relay deploy`: puts the TLS relay (packages/relay, ADR 0058) on any host reachable over SSH
// and runs it with Docker Compose, then waits for each mail host's certificate and probes 993 and
// 465 with its name (ADR 0060). Secrets travel only on ssh's standard input, never in an argument.
/* oxlint-disable no-await-in-loop -- each step runs over one SSH host, in order */
import { execFile, spawn } from "node:child_process";
import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { connect } from "node:tls";
import { promisify } from "node:util";

import { Result } from "@cubby/result";
import { z } from "zod";

import { invalid } from "./client";
import type { CliProblem } from "./client";

export interface RemoteResult {
  exitCode: number;
  stderr: string;
  stdout: string;
}

/** The relay's host: runs a POSIX shell script there, with `input` on its standard input. */
export type RemoteShell = (
  script: string,
  input?: string
) => Promise<RemoteResult>;

/**
 * Starts a script on the host and keeps it running: resolves `release`, which ends its input and
 * waits for it to exit, once it prints its first line, or its result when it ends before that.
 */
type RemoteHold = (
  script: string
) => Promise<{ release: () => Promise<void> } | RemoteResult>;

export interface RemoteHost {
  run: RemoteShell;
  hold: RemoteHold;
}

/** What a client sees on `port` of `address` naming `servername`: its greeting, or why it failed. */
export type Probe = (
  address: string,
  port: number,
  servername: string
) => Promise<{ greeting: string } | { failure: string }>;

interface Route {
  bridgeSecret: string;
  bridgeUrl: string;
}

export interface RelayDeployOptions {
  /** The remote directory (RELAY_DIR), relative to the login's home or absolute. */
  dir: string;
  remote: RemoteHost;
  probe: Probe;
  /** The built relay.js and packages/relay/compose.yaml, as the files will hold them. */
  relayJs: string;
  composeYaml: string;
  /** A route to add or replace, the others on the host being kept; null for none. */
  route: (Route & { mailHost: string }) | null;
  /** CF_DNS_TOKEN for certbot.env, null to keep the host's; required when the host has none. */
  dnsToken: string | null;
  progress: (line: string) => void;
  sleep: (ms: number) => Promise<void>;
  /** How long a mail host's first certificate may take; default 5 minutes. */
  certificateWaitMs?: number;
}

export interface RelayHostReport {
  mailHost: string;
  bridgeUrl: string;
  certificate: "present" | "missing";
  imap: string;
  submission: string;
}

const CERTIFICATE_WAIT_MS = 5 * 60_000;
const CERTIFICATE_POLL_MS = 10_000;
const PORTS = { imap: 993, submission: 465 } as const;

const routesSchema = z.record(
  z.string(),
  z.object({ bridgeSecret: z.string().min(1), bridgeUrl: z.url() })
);

/** One argument for a POSIX shell, single-quoted. */
export const shellQuote = (value: string): string =>
  `'${value.replaceAll("'", `'\\''`)}'`;

const failed = (step: string, result: RemoteResult): CliProblem => ({
  code: "relayDeployFailed",
  // stderr only: no script prints a secret, while stdout may carry routes.json.
  message: `${step} failed (exit ${result.exitCode})${result.stderr.trim() ? `: ${result.stderr.trim().slice(-500)}` : ""}`,
  status: 500,
});

/** What `writeScript` checks an upload against: its length in bytes and its SHA-256, in hex. */
export const payloadDigest = (content: string) => ({
  bytes: Buffer.byteLength(content),
  sha256: createHash("sha256").update(content).digest("hex"),
});

/**
 * Writes `name` in the directory from standard input, replacing it only when its bytes differ and
 * printing `changed` when it did, and gives it `mode` either way. An upload whose length or SHA-256
 * is not `content`'s (an ssh cut off mid-file, which `cat` takes for the end) is refused and
 * removed, leaving the old file. `run` makes the temporary file this deploy's own.
 */
export const writeScript = (
  dir: string,
  name: string,
  mode: string,
  run: string,
  content: string
): string => {
  const file = shellQuote(`${dir}/${name}`);
  const next = shellQuote(`${dir}/.${name}.${run}.next`);
  const { bytes, sha256 } = payloadDigest(content);
  return [
    "set -e",
    "umask 077",
    `trap 'rm -f ${next.replaceAll("'", `'\\''`)}' EXIT`,
    `cat > ${next}`,
    `if [ "$(wc -c < ${next} | tr -d ' ')" != ${bytes} ] || [ "$(sha256sum < ${next} | cut -d ' ' -f 1)" != ${sha256} ]; then`,
    `  echo ${shellQuote(`${name} arrived incomplete; the old file is kept`)} >&2`,
    "  exit 4",
    "fi",
    `chmod ${mode} ${next}`,
    `if ! cmp -s ${next} ${file}; then mv ${next} ${file}; echo changed; fi`,
    `chmod ${mode} ${file}`,
  ].join("\n");
};

/**
 * Takes the relay directory's deploy lock and holds it while its input stays open: one deploy reads,
 * merges and replaces routes.json at a time. flock releases it when the shell exits, as it does
 * when the CLI or its connection dies, so no lock outlives its deploy.
 */
const lockScript = (dir: string): string => `set -e
cd ${shellQuote(dir)}
exec 9>>.deploy.lock
if ! flock -n 9; then
  echo ${shellQuote(`another relay deploy holds the lock on ${dir}; run again once it has finished`)} >&2
  exit 75
fi
echo locked
cat >/dev/null
`;

const PREPARE = `set -e
if ! command -v docker >/dev/null 2>&1; then
  echo "docker is not installed: install Docker Engine with the Compose plugin (https://docs.docker.com/engine/install/)" >&2
  exit 3
fi
if ! docker compose version >/dev/null 2>&1; then
  echo "docker compose is missing: install the Compose plugin (https://docs.docker.com/compose/install/linux/)" >&2
  exit 3
fi
for tool in flock sha256sum; do
  if ! command -v "$tool" >/dev/null 2>&1; then
    echo "$tool is not installed (util-linux and coreutils have them)" >&2
    exit 3
  fi
done
if ! docker info >/dev/null 2>&1; then
  echo "this login cannot reach the Docker daemon: add it to the docker group (sudo usermod -aG docker \\$USER) and log in again" >&2
  exit 3
fi
`;

type Routes = z.infer<typeof routesSchema>;

/** Checks Docker, makes the directory (mode 700) and returns its absolute path. */
const prepareHost = async (
  remote: RemoteShell,
  dir: string,
  dnsToken: string | null
): Promise<Result<string, CliProblem>> => {
  const quoted = shellQuote(dir);
  const prepared = await remote(
    `${PREPARE}umask 077\nmkdir -p ${quoted}\nchmod 700 ${quoted}\ncd ${quoted}\npwd\nif [ -f certbot.env ]; then echo certbot.env; fi\n`
  );
  if (prepared.exitCode !== 0) {
    return Result.err(failed("Checking Docker on the host", prepared));
  }
  const [absolute, certbotEnv] = prepared.stdout.trim().split("\n");
  if (!absolute?.startsWith("/")) {
    return Result.err(
      invalid("The host did not report the relay directory's path")
    );
  }
  if (certbotEnv === undefined && dnsToken === null) {
    return Result.err(
      invalid(
        "The host has no certbot.env yet: pass --dns-token-command or --dns-token-env with a Cloudflare token for Zone DNS Edit on the mail hosts' zone"
      )
    );
  }
  return Result.ok(absolute);
};

/** The host's routes.json, empty when there is none; never echoed, since it holds the secrets. */
const readRoutes = async (
  remote: RemoteShell,
  dir: string
): Promise<Result<Routes, CliProblem>> => {
  const file = shellQuote(`${dir}/routes.json`);
  const current = await remote(`if [ -f ${file} ]; then cat ${file}; fi`);
  if (current.exitCode !== 0) {
    return Result.err(failed("Reading routes.json", current));
  }
  if (!current.stdout.trim()) {
    return Result.ok({});
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(current.stdout);
  } catch {
    parsed = undefined;
  }
  const routes = routesSchema.safeParse(parsed);
  return routes.success
    ? Result.ok(routes.data)
    : Result.err(
        invalid(
          `${dir}/routes.json on the host is not {"<mail host>": {"bridgeUrl", "bridgeSecret"}}; fix or remove it`
        )
      );
};

/** Writes each file whose bytes differ; returns the names of those it replaced. */
const writeFiles = async (
  remote: RemoteShell,
  dir: string,
  files: [name: string, mode: string, content: string][]
): Promise<Result<string[], CliProblem>> => {
  const run = randomBytes(6).toString("hex");
  const changed: string[] = [];
  for (const [name, mode, content] of files) {
    const written = await remote(
      writeScript(dir, name, mode, run, content),
      content
    );
    if (written.exitCode !== 0) {
      return Result.err(failed(`Writing ${name}`, written));
    }
    if (written.stdout.includes("changed")) {
      changed.push(name);
    }
  }
  return Result.ok(changed);
};

/** Whether certbot has written `mailHost`'s certificate, polling until `waitMs` has passed. */
const waitForCertificate = async (
  options: RelayDeployOptions,
  dir: string,
  mailHost: string
): Promise<boolean> => {
  const check = `cd ${shellQuote(dir)} && docker compose exec -T relay test -s ${shellQuote(`/etc/letsencrypt/live/${mailHost}/fullchain.pem`)}`;
  const written = async () => {
    const result = await options.remote.run(check);
    return result.exitCode === 0;
  };
  if (await written()) {
    return true;
  }
  options.progress(`waiting for the certificate of ${mailHost}`);
  const waitMs = options.certificateWaitMs ?? CERTIFICATE_WAIT_MS;
  for (let waited = 0; waited < waitMs; waited += CERTIFICATE_POLL_MS) {
    await options.sleep(CERTIFICATE_POLL_MS);
    if (await written()) {
      return true;
    }
  }
  return false;
};

/** What a client of `mailHost` gets on `port`. */
const probeLine = async (
  probe: Probe,
  mailHost: string,
  port: number
): Promise<string> => {
  const outcome = await probe(mailHost, port, mailHost);
  return "greeting" in outcome
    ? `ok: ${outcome.greeting.slice(0, 60)}`
    : `failed: ${outcome.failure}`;
};

/** The files of the relay directory, as `writeFiles` takes them; certbot.env only when given. */
const relayFiles = (
  options: RelayDeployOptions,
  dir: string,
  routes: Routes
): [name: string, mode: string, content: string][] => [
  ["compose.yaml", "644", options.composeYaml],
  // Docker Compose reads RELAY_DIR from the .env beside compose.yaml.
  [".env", "600", `RELAY_DIR=${dir}\n`],
  ["relay.js", "644", options.relayJs],
  ["routes.json", "600", `${JSON.stringify(routes, null, 2)}\n`],
  ...(options.dnsToken === null
    ? []
    : [
        ["certbot.env", "600", `CF_DNS_TOKEN=${options.dnsToken}\n`] as [
          string,
          string,
          string,
        ],
      ]),
];

/** A mail host's row: its certificate, then what clients get on 993 and 465 once it is there. */
const hostReport = async (
  options: RelayDeployOptions,
  dir: string,
  mailHost: string,
  route: Route
): Promise<RelayHostReport> => {
  if (!(await waitForCertificate(options, dir, mailHost))) {
    return {
      bridgeUrl: route.bridgeUrl,
      certificate: "missing",
      imap: "not probed",
      mailHost,
      submission: "not probed",
    };
  }
  const [imap, submission] = await Promise.all([
    probeLine(options.probe, mailHost, PORTS.imap),
    probeLine(options.probe, mailHost, PORTS.submission),
  ]);
  return {
    bridgeUrl: route.bridgeUrl,
    certificate: "present",
    imap,
    mailHost,
    submission,
  };
};

/**
 * Under the deploy lock: merges the route into the host's routes, writes the files and starts or
 * recreates the containers. Returns the routes the relay now serves.
 */
const updateRelay = async (
  options: RelayDeployOptions,
  dir: string
): Promise<Result<Routes, CliProblem>> => {
  const { progress, remote } = options;
  const existing = await readRoutes(remote.run, dir);
  if (existing.isErr()) {
    return existing;
  }
  const routes = { ...existing.value };
  if (options.route) {
    const { mailHost, ...route } = options.route;
    routes[mailHost.toLowerCase()] = route;
  }
  if (Object.keys(routes).length === 0) {
    return Result.err(
      invalid(
        "The relay has no route yet: pass --mail-host, --bridge-url and the bridge secret's source"
      )
    );
  }
  const changed = await writeFiles(
    remote.run,
    dir,
    relayFiles(options, dir, routes)
  );
  if (changed.isErr()) {
    return changed;
  }
  const recreate = changed.value.length > 0;
  progress(
    recreate
      ? `${dir}: wrote ${changed.value.join(", ")}`
      : `${dir}: files unchanged`
  );
  // The relay and certbot read routes.json, relay.js and certbot.env when they start, and a
  // replaced bind-mounted file reaches a container only when it is created again.
  const up = await remote.run(
    `set -e\ncd ${shellQuote(dir)}\ndocker compose up -d${recreate ? " --force-recreate" : ""}\n`
  );
  if (up.exitCode !== 0) {
    return Result.err(failed("docker compose up", up));
  }
  progress(recreate ? "relay and certbot (re)created" : "relay running");
  return Result.ok(routes);
};

/**
 * Deploys the relay. Idempotent: an unchanged file is not rewritten, the containers are recreated
 * only when a file changed, and the certificates live in a Compose volume that recreation keeps.
 */
export const deployRelay = async (
  options: RelayDeployOptions
): Promise<Result<RelayHostReport[], CliProblem>> => {
  const { remote } = options;
  const prepared = await prepareHost(remote.run, options.dir, options.dnsToken);
  if (prepared.isErr()) {
    return prepared;
  }
  const dir = prepared.value;
  const lock = await remote.hold(lockScript(dir));
  if (!("release" in lock)) {
    return Result.err(failed("Taking the deploy lock", lock));
  }
  let routes: Result<Routes, CliProblem>;
  try {
    routes = await updateRelay(options, dir);
  } finally {
    await lock.release();
  }
  if (routes.isErr()) {
    return routes;
  }
  const reports: RelayHostReport[] = [];
  for (const [mailHost, route] of Object.entries(routes.value)) {
    reports.push(await hostReport(options, dir, mailHost, route));
  }
  return Result.ok(reports);
};

/** What to check for each kind of failure in a report, one line each; none when it is healthy. */
export const relayHints = (reports: RelayHostReport[]): string[] => [
  ...(reports.some((report) => report.certificate === "missing")
    ? [
        "A certificate did not come: read `docker compose logs --tail 50 certbot` in the relay directory (the DNS token's zone and permission, Let's Encrypt's rate limits).",
      ]
    : []),
  ...(reports.some(
    (report) =>
      report.certificate === "present" &&
      !(report.imap.startsWith("ok") && report.submission.startsWith("ok"))
  )
    ? [
        "A probe failed: check the mail host's DNS-only A record points at the host, that every firewall allows TCP 993 and 465 (ufw, the provider's), that no Fail2Ban jail banned this address, and `docker compose logs --tail 50 relay`.",
      ]
    : []),
];

/** The part of `spawn` the ssh host uses, replaced in tests. */
export type Spawn = (
  command: string,
  args: string[],
  options: { stdio: ["pipe", "pipe", "pipe"] }
) => ChildProcessWithoutNullStreams;

/**
 * Runs scripts on `target` (`user@host` or an ssh config alias) with the system's ssh. The script
 * is ssh's last argument and holds no secret; anything secret goes as input, on ssh's stdin.
 */
export const sshHost = (target: string, start: Spawn = spawn): RemoteHost => {
  const open = (script: string) => {
    // The remote login shell joins and parses the command, so the script goes in as one quoted sh -c.
    const child = start(
      "ssh",
      [
        "-T",
        "-o",
        "ConnectTimeout=15",
        "--",
        target,
        `sh -c ${shellQuote(script)}`,
      ],
      { stdio: ["pipe", "pipe", "pipe"] }
    );
    const output = { stderr: "", stdout: "" };
    child.stdout.setEncoding("utf-8").on("data", (chunk: string) => {
      output.stdout += chunk;
    });
    child.stderr.setEncoding("utf-8").on("data", (chunk: string) => {
      output.stderr += chunk;
    });
    // oxlint-disable-next-line promise/avoid-new -- settled by the child's exit
    const exited = new Promise<RemoteResult>((resolve) => {
      child.on("error", (error) => {
        resolve({ ...output, exitCode: 255, stderr: `ssh: ${error.message}` });
      });
      child.on("close", (code) => {
        resolve({ ...output, exitCode: code ?? 255 });
      });
    });
    return { child, exited, output };
  };
  return {
    hold: (script) => {
      const { child, exited, output } = open(script);
      // oxlint-disable-next-line promise/avoid-new -- settled by the first line or the exit
      const ready = new Promise<{ release: () => Promise<void> }>((resolve) => {
        child.stdout.on("data", () => {
          if (output.stdout.includes("\n")) {
            resolve({
              release: async () => {
                child.stdin.end();
                await exited;
              },
            });
          }
        });
      });
      return Promise.race([ready, exited]);
    },
    run: (script, input) => {
      const { child, exited } = open(script);
      child.stdin.end(input ?? "");
      return exited;
    },
  };
};

const PROBE_TIMEOUT_MS = 20_000;

/** Dials with TLS naming `servername`, verifies the certificate, and reads the first line. */
export const tlsProbe: Probe = (address, port, servername) =>
  // oxlint-disable-next-line promise/avoid-new -- settled by the socket's events
  new Promise((resolve) => {
    const socket = connect({ host: address, port, servername });
    let received = "";
    const finish = (outcome: { greeting: string } | { failure: string }) => {
      socket.destroy();
      resolve(outcome);
    };
    socket.setTimeout(PROBE_TIMEOUT_MS, () => {
      finish({
        failure: `no greeting within ${PROBE_TIMEOUT_MS / 1000} s`,
      });
    });
    socket.setEncoding("utf-8");
    socket.on("data", (chunk: string) => {
      received += chunk;
      const [line] = received.split("\r\n");
      if (received.includes("\r\n") && line !== undefined) {
        finish({ greeting: line });
      }
    });
    socket.on("error", (error) => {
      finish({ failure: error.message });
    });
    socket.on("end", () => {
      finish({ failure: "closed before a greeting" });
    });
  });

const execFileAsync = promisify(execFile);

/** The repository root of a checkout this CLI runs from, which has the relay's source. */
const checkoutRoot = path.resolve(import.meta.dirname, "../../..");

/** relay.js and compose.yaml, defined by scripts/build-release.ts in a release binary. */
declare const CUBBY_RELAY: { composeYaml: string; relayJs: string } | undefined;

/** The release binary's embedded relay, or else relay.js built and compose.yaml read from the checkout. */
export const relaySources = async (): Promise<
  Result<{ composeYaml: string; relayJs: string }, CliProblem>
> => {
  // oxlint-disable-next-line unicorn/no-typeof-undefined -- undeclared outside a release binary
  if (typeof CUBBY_RELAY !== "undefined") {
    return Result.ok(CUBBY_RELAY);
  }
  const relay = path.join(checkoutRoot, "packages/relay");
  let composeYaml: string;
  try {
    composeYaml = await readFile(path.join(relay, "compose.yaml"), "utf-8");
  } catch {
    return Result.err(
      invalid(
        "relay deploy runs from a release binary or a Cubby checkout (bun run packages/cli/src/index.ts relay deploy ...): packages/relay is not beside this CLI"
      )
    );
  }
  const out = await mkdtemp(path.join(tmpdir(), "cubby-relay-"));
  try {
    const outfile = path.join(out, "relay.js");
    await execFileAsync(
      process.execPath,
      [
        "build",
        path.join(relay, "src/main.ts"),
        "--target=bun",
        "--outfile",
        outfile,
      ],
      { cwd: checkoutRoot }
    );
    return Result.ok({
      composeYaml,
      relayJs: await readFile(outfile, "utf-8"),
    });
  } catch (error) {
    return Result.err({
      code: "relayBuildFailed",
      message: `bun build of packages/relay failed: ${(error as { stderr?: string }).stderr?.trim() ?? String(error)}`,
      status: 500,
    });
  } finally {
    await rm(out, { force: true, recursive: true });
  }
};
