import { spawnSync } from "node:child_process";
import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { EventEmitter } from "node:events";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";

import { Result } from "@cubby/result";
import { describe, expect, test, vi } from "vitest";

import { runCli } from "../src/commands";
import {
  payloadDigest,
  relaySources,
  shellQuote,
  sshHost,
  writeScript,
} from "../src/relay-deploy";
import type { Probe, RemoteHost, RemoteResult } from "../src/relay-deploy";

const BRIDGE_SECRET = "bridge-secret-value";
const DNS_TOKEN = "dns-token-value";
const DIR = "/home/ops/cubby-relay";

interface FakeHost {
  /** Files in the relay directory by name, with their mode. */
  files: Map<string, { content: string; mode: string }>;
  /** Mail hosts whose certificate certbot has written. */
  certificates: Set<string>;
  docker: "ready" | "missing";
  scripts: string[];
  ups: string[];
  /** Whether a deploy holds the lock, and the deploy run each temporary file name carried. */
  locked: boolean;
  runs: string[];
}

const ok = (stdout = ""): RemoteResult => ({ exitCode: 0, stderr: "", stdout });

type Handler = (
  host: FakeHost,
  script: string,
  input?: string
) => RemoteResult | undefined;

const prepare: Handler = (host, script) => {
  if (!script.includes("command -v docker")) {
    return;
  }
  return host.docker === "missing"
    ? {
        exitCode: 3,
        stderr: "docker is not installed: install Docker Engine",
        stdout: "",
      }
    : ok(`${DIR}\n${host.files.has("certbot.env") ? "certbot.env\n" : ""}`);
};

const readRoutes: Handler = (host, script) =>
  script.startsWith("if [ -f")
    ? ok(host.files.get("routes.json")?.content ?? "")
    : undefined;

const write: Handler = (host, script, input = "") => {
  const groups =
    /cat > '[^']*\/\.(?<name>[^'/]+)\.(?<run>[0-9a-f]{12})\.next'[\s\S]*\nchmod (?<mode>\d+) /u.exec(
      script
    )?.groups;
  if (!(groups?.name && groups.mode && groups.run)) {
    return;
  }
  // The host's own check, which the script makes before replacing anything.
  const { bytes, sha256 } = payloadDigest(input);
  expect(script).toContain(`!= ${bytes} ]`);
  expect(script).toContain(`!= ${sha256} ]`);
  expect(host.locked).toBe(true);
  host.runs.push(groups.run);
  const before = host.files.get(groups.name);
  if (before?.content === input && before.mode === groups.mode) {
    return ok();
  }
  host.files.set(groups.name, { content: input, mode: groups.mode });
  return ok("changed\n");
};

const composeUp: Handler = (host, script) => {
  const up = /docker compose up -d.*/u.exec(script);
  if (!up) {
    return;
  }
  host.ups.push(up[0]);
  return ok();
};

const certificate: Handler = (host, script) => {
  const mailHost = /live\/(?<mailHost>[^/]+)\/fullchain\.pem/u.exec(script)
    ?.groups?.mailHost;
  if (mailHost === undefined) {
    return;
  }
  return host.certificates.has(mailHost)
    ? ok()
    : { exitCode: 1, stderr: "", stdout: "" };
};

/**
 * A host that interprets the scripts `relay deploy` sends by their shape: enough of a shell to
 * record each file written with its mode, the Compose commands and the certificate checks.
 */
const fakeHost = (
  initial: Partial<FakeHost> = {}
): FakeHost & { remote: (target: string) => RemoteHost } => {
  const host: FakeHost = {
    certificates: new Set(),
    docker: "ready",
    files: new Map(),
    locked: false,
    runs: [],
    scripts: [],
    ups: [],
    ...initial,
  };
  const run = (script: string, input?: string): RemoteResult => {
    host.scripts.push(script);
    for (const handler of [
      prepare,
      readRoutes,
      write,
      composeUp,
      certificate,
    ]) {
      const result = handler(host, script, input);
      if (result) {
        return result;
      }
    }
    throw new Error(`unexpected script: ${script}`);
  };
  return Object.assign(host, {
    remote: (target: string): RemoteHost => {
      expect(target).toBe("ops@relay.example.net");
      return {
        hold: (script) => {
          expect(script).toContain("flock -n 9");
          if (host.locked) {
            return Promise.resolve({
              exitCode: 75,
              stderr:
                "another relay deploy holds the lock on /home/ops/cubby-relay",
              stdout: "",
            });
          }
          host.locked = true;
          return Promise.resolve({
            release: () => {
              host.locked = false;
              return Promise.resolve();
            },
          });
        },
        run: (script, input) => Promise.resolve(run(script, input)),
      };
    },
  });
};

const sources = (composeYaml: string, relayJs: string) => () =>
  Promise.resolve(Result.ok({ composeYaml, relayJs }));

const greetings: Probe = (_address, port) =>
  Promise.resolve({
    greeting:
      port === 993
        ? "* OK [CAPABILITY IMAP4rev1] cubby IMAP ready"
        : "220 cubby ESMTP",
  });

const deploy = async (
  host: ReturnType<typeof fakeHost>,
  args: string[],
  probe: Probe = greetings
) => {
  const stdout = vi.fn();
  const stderr = vi.fn();
  const code = await runCli(
    ["relay", "deploy", "--ssh", "ops@relay.example.net", ...args],
    {
      env: { BRIDGE_SECRET, DNS_TOKEN },
      relay: {
        probe,
        remote: host.remote,
        sources: sources("services: {}\n", "// relay\n"),
      },
      sleep: () => {
        // certbot writes the pending certificates while the CLI waits.
        const routes = host.files.get("routes.json")?.content ?? "{}";
        for (const name of Object.keys(JSON.parse(routes) as object)) {
          host.certificates.add(name);
        }
        return Promise.resolve();
      },
      stderr,
      stdout,
    }
  );
  const printed = [...stdout.mock.calls, ...stderr.mock.calls]
    .flat()
    .join("\n");
  return { code, printed, stderr, stdout };
};

const firstRoute = [
  "--mail-host",
  "imap.staging.example.com",
  "--bridge-url",
  "https://imap-bridge.staging.example.com",
  "--bridge-secret-env",
  "BRIDGE_SECRET",
  "--dns-token-env",
  "DNS_TOKEN",
];

describe("relay deploy", () => {
  test("a first deploy writes the files with their modes, starts Compose, waits for the certificate and probes both ports", async () => {
    const host = fakeHost();
    const { code, printed, stdout } = await deploy(host, firstRoute);

    expect(code).toBe(0);
    expect(
      [...host.files.entries()].map(([name, file]) => [name, file.mode])
    ).toEqual([
      ["compose.yaml", "644"],
      [".env", "600"],
      ["relay.js", "644"],
      ["routes.json", "600"],
      ["certbot.env", "600"],
    ]);
    expect(JSON.parse(host.files.get("routes.json")?.content ?? "")).toEqual({
      "imap.staging.example.com": {
        bridgeSecret: BRIDGE_SECRET,
        bridgeUrl: "https://imap-bridge.staging.example.com",
      },
    });
    expect(host.files.get("certbot.env")?.content).toBe(
      `CF_DNS_TOKEN=${DNS_TOKEN}\n`
    );
    expect(host.files.get(".env")?.content).toBe(`RELAY_DIR=${DIR}\n`);
    expect(host.scripts[0]).toContain("mkdir -p 'cubby-relay'");
    expect(host.ups).toEqual(["docker compose up -d --force-recreate"]);
    const report = stdout.mock.calls.flat().join("\n");
    expect(report).toContain("imap.staging.example.com");
    expect(report).toContain("ok: * OK");
    expect(report).toContain("ok: 220 cubby ESMTP");
    // Secrets go only on standard input: no script and no output line carries one.
    for (const secret of [BRIDGE_SECRET, DNS_TOKEN]) {
      expect(host.scripts.join("\n")).not.toContain(secret);
      expect(printed).not.toContain(secret);
    }
  });

  test("a rerun with nothing changed rewrites nothing and recreates no container", async () => {
    const host = fakeHost();
    await deploy(host, firstRoute);
    const { code } = await deploy(host, firstRoute);

    expect(code).toBe(0);
    expect(host.ups).toEqual([
      "docker compose up -d --force-recreate",
      "docker compose up -d",
    ]);
    // Each deploy names its temporary files after itself, and gives the lock back.
    expect(new Set(host.runs).size).toBe(2);
    expect(host.locked).toBe(false);
  });

  test("a second environment's route is added beside the first, whose secret the deployer need not hold", async () => {
    const host = fakeHost();
    await deploy(host, firstRoute);
    const { code } = await deploy(host, [
      "--mail-host",
      "IMAP.example.com",
      "--bridge-url",
      "https://imap-bridge.example.com/ignored-path",
      "--bridge-secret-command",
      "printf other-secret",
    ]);

    expect(code).toBe(0);
    expect(JSON.parse(host.files.get("routes.json")?.content ?? "")).toEqual({
      "imap.example.com": {
        bridgeSecret: "other-secret",
        bridgeUrl: "https://imap-bridge.example.com",
      },
      "imap.staging.example.com": {
        bridgeSecret: BRIDGE_SECRET,
        bridgeUrl: "https://imap-bridge.staging.example.com",
      },
    });
    // certbot.env is kept, and the change recreates the containers so both read the new routes.
    expect(host.files.get("certbot.env")?.content).toBe(
      `CF_DNS_TOKEN=${DNS_TOKEN}\n`
    );
    expect(host.ups.at(-1)).toBe("docker compose up -d --force-recreate");
  });

  test("a deploy while another holds the lock writes nothing", async () => {
    const host = fakeHost({ locked: true });
    const { code, stderr } = await deploy(host, firstRoute);

    expect(code).toBe(1);
    expect(stderr.mock.calls.flat().join("\n")).toContain(
      "another relay deploy holds the lock"
    );
    expect(host.files.size).toBe(0);
  });

  test("a failed step under the lock gives the lock back", async () => {
    const host = fakeHost();
    host.files.set("routes.json", { content: "not json", mode: "600" });
    const { code, printed } = await deploy(host, firstRoute);

    expect(code).toBe(2);
    expect(printed).toContain("routes.json on the host is not");
    expect(printed).not.toContain("not json");
    expect(host.locked).toBe(false);
  });

  test("a host without Docker is explained and left untouched", async () => {
    const host = fakeHost({ docker: "missing" });
    const { code, stderr } = await deploy(host, firstRoute);

    expect(code).toBe(1);
    expect(stderr.mock.calls.flat().join("\n")).toContain(
      "docker is not installed"
    );
    expect(host.files.size).toBe(0);
  });

  test("a first deploy without the DNS token is refused before any file is written", async () => {
    const host = fakeHost();
    const { code, stderr } = await deploy(host, firstRoute.slice(0, 6));

    expect(code).toBe(2);
    expect(stderr.mock.calls.flat().join("\n")).toContain("no certbot.env");
    expect(host.files.size).toBe(0);
  });

  test("a route without its secret's source is refused before the host is reached", async () => {
    const host = fakeHost();
    const { code } = await deploy(host, firstRoute.slice(0, 4));

    expect(code).toBe(2);
    expect(host.scripts).toEqual([]);
  });

  test("a failed probe exits 1 with the hint", async () => {
    const host = fakeHost();
    const { code, stderr, stdout } = await deploy(host, firstRoute, () =>
      Promise.resolve({ failure: "connect ECONNREFUSED" })
    );

    expect(code).toBe(1);
    expect(stdout.mock.calls.flat().join("\n")).toContain(
      "failed: connect ECONNREFUSED"
    );
    expect(stderr.mock.calls.flat().join("\n")).toContain("firewall");
  });

  test("a certificate that never comes is reported without probing", async () => {
    const host = fakeHost();
    const probe = vi.fn<Probe>();
    const stdout = vi.fn();
    const stderr = vi.fn();
    const code = await runCli(
      ["relay", "deploy", "--ssh", "ops@relay.example.net", ...firstRoute],
      {
        env: { BRIDGE_SECRET, DNS_TOKEN },
        relay: {
          probe,
          remote: host.remote,
          sources: sources("", ""),
        },
        sleep: () => Promise.resolve(),
        stderr,
        stdout,
      }
    );

    expect(code).toBe(1);
    expect(probe).not.toHaveBeenCalled();
    expect(stdout.mock.calls.flat().join("\n")).toContain("missing");
    expect(stderr.mock.calls.flat().join("\n")).toContain(
      "logs --tail 50 certbot"
    );
  });
});

test("a release binary deploys the relay it embeds, without a checkout", async () => {
  const embedded = { composeYaml: "services: {}\n", relayJs: "// relay\n" };
  vi.stubGlobal("CUBBY_RELAY", embedded);
  try {
    expect(await relaySources()).toEqual(Result.ok(embedded));
  } finally {
    vi.unstubAllGlobals();
  }
});

test("outside a release binary, where nothing defines the embedded relay, it falls back to the checkout", async () => {
  await expect(relaySources()).resolves.toBeDefined();
});

test("shellQuote keeps a single quote inside one argument", () => {
  expect(shellQuote("it's")).toBe(`'it'\\''s'`);
});

const sha256sumMissing =
  spawnSync("sh", ["-c", "command -v sha256sum"]).status !== 0;

/** Runs the upload script for routes.json in `dir` with `sent` on its input, as ssh would. */
const upload = (dir: string, content: string, sent: string) =>
  spawnSync(
    "sh",
    ["-c", writeScript(dir, "routes.json", "600", "0a1b2c3d4e5f", content)],
    {
      encoding: "utf-8",
      input: sent,
    }
  );

describe.skipIf(sha256sumMissing)("the upload script, run by sh", () => {
  test("replaces the file with a whole upload, and leaves it alone when the bytes are the same", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "relay-upload-"));
    try {
      const first = upload(dir, '{"a":1}\n', '{"a":1}\n');
      const again = upload(dir, '{"a":1}\n', '{"a":1}\n');

      expect([first.status, first.stdout]).toEqual([0, "changed\n"]);
      expect([again.status, again.stdout]).toEqual([0, ""]);
      expect(await readFile(path.join(dir, "routes.json"), "utf-8")).toBe(
        '{"a":1}\n'
      );
      expect(await readdir(dir)).toEqual(["routes.json"]);
    } finally {
      await rm(dir, { force: true, recursive: true });
    }
  });

  test("refuses an upload cut short or altered and keeps the old file", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "relay-upload-"));
    try {
      await writeFile(path.join(dir, "routes.json"), "old\n");
      const whole = '{"imap.example.com":{"bridgeSecret":"s"}}\n';
      const cut = upload(dir, whole, whole.slice(0, 10));
      const altered = upload(dir, whole, whole.replace("s", "t"));

      for (const result of [cut, altered]) {
        expect(result.status).toBe(4);
        expect(result.stderr).toContain("routes.json arrived incomplete");
      }
      expect(await readFile(path.join(dir, "routes.json"), "utf-8")).toBe(
        "old\n"
      );
      expect(await readdir(dir)).toEqual(["routes.json"]);
    } finally {
      await rm(dir, { force: true, recursive: true });
    }
  });
});

/** A child process for `sshHost`: records what is written to its input, and exits on cue. */
const fakeChild = () => {
  // oxlint-disable-next-line unicorn/prefer-event-target -- a ChildProcess is a Node EventEmitter
  const child = new EventEmitter() as ChildProcessWithoutNullStreams;
  const stdin = new PassThrough();
  let input = "";
  stdin.on("data", (chunk: Buffer) => {
    input += chunk.toString("utf-8");
  });
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  Object.assign(child, { stderr, stdin, stdout });
  return { child, input: () => input, stderr, stdout };
};

describe("sshHost", () => {
  test("sends the payload on ssh's input and keeps it out of the arguments", async () => {
    const { child, input, stdout } = fakeChild();
    const start = vi.fn(() => child);
    const result = sshHost("ops@relay.example.net", start).run(
      "cat > secret-file",
      BRIDGE_SECRET
    );
    child.stdin.on("finish", () => {
      stdout.end("changed\n");
      child.emit("close", 0);
    });

    expect(await result).toEqual({
      exitCode: 0,
      stderr: "",
      stdout: "changed\n",
    });
    expect(input()).toBe(BRIDGE_SECRET);
    const [command, args] = start.mock.calls[0] as unknown as [
      string,
      string[],
    ];
    expect(command).toBe("ssh");
    expect(args).toEqual([
      "-T",
      "-o",
      "ConnectTimeout=15",
      "--",
      "ops@relay.example.net",
      `sh -c ${shellQuote("cat > secret-file")}`,
    ]);
    expect(args.join(" ")).not.toContain(BRIDGE_SECRET);
  });

  test("holds a script after its first line until released", async () => {
    const { child, stdout } = fakeChild();
    const held = sshHost("ops@relay.example.net", () => child).hold(
      "echo locked; cat"
    );
    stdout.write("locked\n");
    const lock = await held;
    expect("release" in lock).toBe(true);

    let ended = false;
    child.stdin.on("finish", () => {
      ended = true;
      child.emit("close", 0);
    });
    await (lock as { release: () => Promise<void> }).release();
    expect(ended).toBe(true);
  });

  test("returns the result of a held script that exits first", async () => {
    const { child, stderr } = fakeChild();
    const held = sshHost("ops@relay.example.net", () => child).hold("exit 75");
    stderr.end("another relay deploy holds the lock\n");
    setImmediate(() => child.emit("close", 75));

    expect(await held).toMatchObject({ exitCode: 75 });
  });
});
