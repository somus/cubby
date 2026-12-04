// The harness side of the Bulwark run's browser: starts `src/bulwark/driver.mjs` under Node with
// the allowlisted environment, and sends it one Playwright step at a time over stdin, reading each
// answer from stdout (see the driver for the protocol).
import { createHash, X509Certificate } from "node:crypto";
import { readFile } from "node:fs/promises";
import path from "node:path";

import { runEnv } from "../env";
import { log } from "../suite";
import type { TlsFiles } from "../tls";

const DRIVER = path.resolve(import.meta.dir, "driver.mjs");

/** One Playwright step: its operation and arguments (see `ops` in the driver). */
type Args = Record<string, unknown>;

export interface Browser {
  call: <T = unknown>(op: string, args?: Args) => Promise<T>;
  /** Closes Chromium and ends the driver. */
  stop: () => Promise<void>;
}

/**
 * The base64 SHA-256 of the leaf certificate's public key, which Chromium is told to accept
 * (`--ignore-certificate-errors-spki-list`): the only certificate it trusts beyond its own roots.
 */
const spkiHash = async (certPath: string): Promise<string> => {
  const certificate = new X509Certificate(await readFile(certPath));
  const der = certificate.publicKey.export({ format: "der", type: "spki" });
  return createHash("sha256").update(der).digest("base64");
};

export interface BrowserOptions {
  /** `node_modules`' parent, where playwright-core is installed. */
  modulesDir: string;
  /** PLAYWRIGHT_BROWSERS_PATH: where Chromium is installed. */
  browsersDir: string;
  /** The JMAP origin (the edge stand-in), whose traffic goes to the wire log. */
  jmapOrigin: string;
  wirePath: string;
  tls: TlsFiles;
  /** A directory for the driver's HOME and temporary files. */
  home: string;
}

/** One answer from the driver. */
interface Answer {
  id: number;
  value?: unknown;
  error?: string;
}

/** The complete lines at the start of `buffer`, and the rest. */
const splitLines = (buffer: string): [string[], string] => {
  const parts = buffer.split("\n");
  const rest = parts.pop() ?? "";
  return [parts, rest];
};

/** A call waiting for its answer. */
interface Pending {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  promise: Promise<unknown>;
}

/** Starts the driver and its Chromium; resolves once the browser is up. */
export const startBrowser = async (
  options: BrowserOptions
): Promise<Browser> => {
  const child = Bun.spawn(
    [
      "node",
      DRIVER,
      JSON.stringify({
        jmapOrigin: options.jmapOrigin,
        modulesDir: options.modulesDir,
        spki: await spkiHash(options.tls.certPath),
        wirePath: options.wirePath,
      }),
    ],
    {
      cwd: options.home,
      env: runEnv({
        HOME: options.home,
        PLAYWRIGHT_BROWSERS_PATH: options.browsersDir,
        TMPDIR: options.home,
      }),
      stderr: "pipe",
      stdin: "pipe",
      stdout: "pipe",
    }
  );
  const waiting = new Map<number, Pending>();
  let next = 1;
  let ended = false;
  const stderr = new Response(child.stderr).text();
  /** Settles the call one answer line is for. */
  const settle = (line: string) => {
    const message = JSON.parse(line) as Answer;
    const pending = waiting.get(message.id);
    waiting.delete(message.id);
    if (message.error === undefined) {
      pending?.resolve(message.value);
    } else {
      pending?.reject(new Error(message.error));
    }
  };
  const reader = (async () => {
    const decoder = new TextDecoder();
    let buffer = "";
    for await (const chunk of child.stdout) {
      const [complete, rest] = splitLines(
        buffer + decoder.decode(chunk, { stream: true })
      );
      buffer = rest;
      for (const line of complete) {
        settle(line);
      }
    }
    ended = true;
    const output = await stderr;
    const detail = output.trim().split("\n").slice(-5).join("\n");
    for (const pending of waiting.values()) {
      pending.reject(new Error(`the browser driver exited: ${detail}`));
    }
    waiting.clear();
  })();
  const ready = Promise.withResolvers<unknown>();
  waiting.set(0, ready);
  const call = <T>(op: string, args: Args = {}): Promise<T> => {
    if (ended) {
      return Promise.reject(new Error("the browser driver has exited"));
    }
    const id = next;
    next += 1;
    const answer = Promise.withResolvers<unknown>();
    waiting.set(id, answer);
    child.stdin.write(`${JSON.stringify({ args, id, op })}\n`);
    child.stdin.flush();
    return answer.promise as Promise<T>;
  };
  await ready.promise;
  return {
    call,
    stop: async () => {
      if (!ended) {
        await call("close").catch(() => null);
        child.stdin.end();
      }
      const exited = await Promise.race([
        child.exited.then(() => true),
        Bun.sleep(5000).then(() => false),
      ]);
      if (!exited) {
        log("WARNING: the browser driver did not exit; killing it.");
        child.kill("SIGKILL");
      }
      await reader;
    },
  };
};
