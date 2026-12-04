// A bare SMTP client over implicit TLS for the smtp suite's transcripts and checks: it writes
// exactly the bytes it is given (bare LFs, smuggling shapes, pipelined batches) and reads reply
// lines one at a time, so a check sees the server's every line in order.
/* oxlint-disable no-await-in-loop -- reply lines are read one at a time */

/** One connection: bytes out as given, reply lines in as they arrive. */
export interface SmtpWire {
  write: (bytes: string | Uint8Array) => void;
  /** The next reply line without its CRLF, or null once the server closed the connection. */
  line: (timeoutMs?: number) => Promise<string | null>;
  /** The next whole reply (its lines up to the one with a space after the code). */
  reply: (timeoutMs?: number) => Promise<{ code: number; lines: string[] }>;
  close: () => void;
}

const LINE_TIMEOUT_MS = 30_000;

/**
 * Where a check connects: the local listener (`address` 127.0.0.1, `host` localhost, the harness
 * CA as `ca`), or a deployed Worker's mail host (`address` and `host` both `mail.host`, no `ca`:
 * the system roots).
 */
export interface MailEndpoint {
  address: string;
  host: string;
  port: number;
  ca: string | undefined;
}

/** Opens a TLS connection to the endpoint, verifying its certificate for `host`. */
export const openWire = async ({
  address,
  ca,
  host,
  port,
}: MailEndpoint): Promise<SmtpWire> => {
  const decoder = new TextDecoder();
  let buffered = "";
  let closed = false;
  let wake: (() => void) | null = null;
  const notify = () => {
    wake?.();
    wake = null;
  };
  const pending: Uint8Array[] = [];
  const socket = await Bun.connect({
    hostname: address,
    port,
    socket: {
      close: () => {
        closed = true;
        notify();
      },
      data: (_socket, bytes) => {
        buffered += decoder.decode(bytes, { stream: true });
        notify();
      },
      drain: (open) => {
        while (pending.length > 0) {
          const head = pending[0] as Uint8Array;
          const written = open.write(head);
          if (written < head.byteLength) {
            pending[0] = head.subarray(written);
            return;
          }
          pending.shift();
        }
      },
      error: () => {
        closed = true;
        notify();
      },
    },
    tls: { ca, serverName: host },
  });
  /** Resolves at the next data or close event, or after `ms`. */
  const input = (ms: number) =>
    // oxlint-disable-next-line promise/avoid-new -- woken by the next data or close event
    new Promise<void>((resolve) => {
      wake = resolve;
      setTimeout(resolve, ms);
    });
  const line = async (timeoutMs = LINE_TIMEOUT_MS): Promise<string | null> => {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const end = buffered.indexOf("\r\n");
      if (end !== -1) {
        const text = buffered.slice(0, end);
        buffered = buffered.slice(end + 2);
        return text;
      }
      if (closed) {
        return null;
      }
      const left = deadline - Date.now();
      if (left <= 0) {
        throw new Error(`no reply line within ${timeoutMs / 1000} s`);
      }
      await input(left);
    }
  };
  return {
    close: () => socket.end(),
    line,
    reply: async (timeoutMs) => {
      const lines: string[] = [];
      for (;;) {
        const text = await line(timeoutMs);
        if (text === null) {
          throw new Error(
            `the connection closed mid-reply after ${JSON.stringify(lines)}`
          );
        }
        lines.push(text);
        if (text[3] !== "-") {
          return { code: Number(text.slice(0, 3)), lines };
        }
      }
    },
    write: (bytes) => {
      const data =
        typeof bytes === "string" ? new TextEncoder().encode(bytes) : bytes;
      if (pending.length > 0) {
        pending.push(data);
        return;
      }
      const written = socket.write(data);
      if (written < data.byteLength) {
        pending.push(data.subarray(written));
      }
    },
  };
};

/** Whether `text` matches `pattern`, where `*` stands for any run of characters. */
const globMatch = (pattern: string, text: string): boolean =>
  new RegExp(
    `^${pattern
      .split("*")
      .map((part) => part.replaceAll(/[$()+.?[\\\]^{|}]/gu, String.raw`\$&`))
      .join(".*")}$`,
    "su"
  ).test(text);

/**
 * One transcript step. `send` bytes are written as they come (consecutive ones go out in one
 * batch, as a pipelining client sends them); `expect` reads one reply line and matches it;
 * `closed` expects the server to close the connection.
 */
export type Step =
  | { kind: "send"; bytes: string }
  | { kind: "expect"; pattern: string; line: number }
  | { kind: "closed"; line: number };

const ESCAPES: Record<string, string> = {
  "0": "\0",
  "\\": "\\",
  n: "\n",
  r: "\r",
};

const unescape = (text: string): string =>
  text.replaceAll(/\\(?<code>[0rn\\])/gu, (_all, code: string) => {
    const value = ESCAPES[code];
    if (value === undefined) {
      throw new Error(`unknown escape \\${code}`);
    }
    return value;
  });

/**
 * Parses a transcript. Lines are `C: text` (sent with CRLF), `C< text` (sent as written after
 * the escapes `\r`, `\n`, `\0` and `\\`, without CRLF), `S: pattern` (one reply line), `S: <closed>`,
 * and `C* n text` or `S* n pattern`, repeated n times with `{n}` the 1-based repetition. `#` lines
 * and blank lines are comments. `{name}` is replaced from `vars` everywhere.
 */
export const parseTranscript = (
  text: string,
  vars: Record<string, string>
): Step[] => {
  const steps: Step[] = [];
  const fill = (value: string, n?: number) =>
    value.replaceAll(/\{(?<name>[a-z0-9:]+)\}/gu, (_all, name: string) => {
      if (name === "n" && n !== undefined) {
        return String(n);
      }
      const found = vars[name];
      if (found === undefined) {
        throw new Error(`unknown variable {${name}}`);
      }
      return found;
    });
  const step = (tag: string, body: string, line: number, n?: number) => {
    if (tag === "C:") {
      steps.push({ bytes: `${fill(body, n)}\r\n`, kind: "send" });
    } else if (tag === "C<") {
      steps.push({ bytes: unescape(fill(body, n)), kind: "send" });
    } else if (body === "<closed>") {
      steps.push({ kind: "closed", line });
    } else {
      steps.push({ kind: "expect", line, pattern: fill(body, n) });
    }
  };
  for (const [index, raw] of text.split("\n").entries()) {
    const line = index + 1;
    if (raw.trim() === "" || raw.startsWith("#")) {
      continue;
    }
    const repeat = /^(?<tag>[CS])\* (?<count>\d+) (?<body>.*)$/u.exec(raw);
    if (repeat?.groups) {
      const { tag = "", count = "", body = "" } = repeat.groups;
      for (let n = 1; n <= Number(count); n += 1) {
        step(`${tag}:`, body, line, n);
      }
      continue;
    }
    const tag = raw.slice(0, 2);
    // A bare `C:` sends an empty line.
    if (
      !["C:", "C<", "S:"].includes(tag) ||
      (raw.length > 2 && raw[2] !== " ")
    ) {
      throw new Error(`line ${line}: expected C:, C<, S:, C* or S*`);
    }
    step(tag, raw.slice(3), line);
  }
  return steps;
};

/** How a reply line `got` (null once the server closed) fails `step`, or null when it matches. */
const mismatch = (
  step: Exclude<Step, { kind: "send" }>,
  got: string | null
): string | null => {
  const seen = got === null ? "the connection closed" : JSON.stringify(got);
  if (step.kind === "closed") {
    return got === null
      ? null
      : `line ${step.line}: expected the connection closed, got ${seen}`;
  }
  return got !== null && globMatch(step.pattern, got)
    ? null
    : `line ${step.line}: expected ${JSON.stringify(step.pattern)}, got ${seen}`;
};

/** Runs a transcript on a fresh connection; returns the first mismatch, or null when it all matched. */
export const runTranscript = async (
  steps: Step[],
  endpoint: MailEndpoint
): Promise<string | null> => {
  const wire = await openWire(endpoint);
  let batch = "";
  try {
    for (const step of steps) {
      if (step.kind === "send") {
        batch += step.bytes;
        continue;
      }
      wire.write(batch);
      batch = "";
      const got = await wire.line().catch((error: unknown) => {
        const message = error instanceof Error ? error.message : String(error);
        throw new Error(`line ${step.line}: ${message}`);
      });
      const failed = mismatch(step, got);
      if (failed !== null) {
        return failed;
      }
    }
    return null;
  } finally {
    wire.close();
  }
};
