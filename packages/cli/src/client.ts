import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  chmod,
  mkdir,
  readFile,
  rename,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { homedir } from "node:os";
import pathModule from "node:path";
import { promisify } from "node:util";

import { Result } from "@cubby/result";
import { z } from "zod";

export interface CliProblem {
  code: string;
  message: string;
  status: number;
  details?: unknown;
}

export const invalid = (message: string): CliProblem => ({
  code: "invalidArguments",
  message,
  status: 400,
});

export const DEFAULT_TIMEOUT_MS = 30_000;
const LOOPBACK = new Set(["localhost", "127.0.0.1", "[::1]"]);

export const isLoopback = (hostname: string): boolean => LOOPBACK.has(hostname);

const profileSchema = z.object({
  token: z
    .string()
    .min(1)
    .regex(/^[^\r\n]+$/u),
  url: z.url().refine((value) => {
    const url = new URL(value);
    return (
      (url.protocol === "https:" ||
        (url.protocol === "http:" && isLoopback(url.hostname))) &&
      !url.username &&
      !url.password &&
      !url.search &&
      !url.hash &&
      url.pathname === "/"
    );
  }, "Use an HTTPS origin (HTTP only on loopback) without credentials, path, query or fragment"),
});
export type Profile = z.infer<typeof profileSchema>;
/**
 * A stored profile names its app password one way: literally (`token`), by environment variable
 * (`tokenEnv`) or by a command whose trimmed stdout it is (`tokenCommand`).
 */
const storedProfileSchema = z
  .object({
    token: profileSchema.shape.token.optional(),
    tokenCommand: z.string().trim().min(1).optional(),
    tokenEnv: z.string().trim().min(1).optional(),
    url: profileSchema.shape.url,
  })
  .refine(
    (value) =>
      [value.token, value.tokenEnv, value.tokenCommand].filter(
        (source) => source !== undefined
      ).length === 1,
    "Give exactly one of token, tokenEnv and tokenCommand"
  );
type StoredProfile = z.infer<typeof storedProfileSchema>;
const profilesSchema = z.object({
  default: z.string().optional(),
  profiles: z.record(z.string(), storedProfileSchema),
});
const profilePath = () =>
  pathModule.join(homedir(), ".config", "cubby", "profiles.json");

type Warn = (message: string) => void;

const readProfiles = async (path: string, warn?: Warn) => {
  let text: string;
  try {
    text = await readFile(path, "utf-8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return Result.ok({ profiles: {} } as z.infer<typeof profilesSchema>);
    }
    throw error;
  }
  const info = warn && process.platform !== "win32" ? await stat(path) : null;
  // oxlint-disable-next-line no-bitwise -- POSIX permission bits
  if (info && (info.mode & 0o077) !== 0) {
    warn?.(`Warning: ${path} is readable by other users; run chmod 600 on it.`);
  }
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    return Result.err(invalid("profiles.json is not valid JSON"));
  }
  const parsed = profilesSchema.safeParse(data);
  return parsed.success
    ? Result.ok(parsed.data)
    : Result.err(
        invalid(
          "profiles.json must contain { default?, profiles: { name: { url, token | tokenEnv | tokenCommand } } } with origin-only URLs"
        )
      );
};

/** How long a `tokenCommand` may run, and how much it may print. */
const TOKEN_COMMAND_TIMEOUT_MS = 30_000;
const TOKEN_COMMAND_MAX_BYTES = 64 * 1024;

/**
 * Runs a profile's `tokenCommand` through the shell; resolves its stdout, or why it failed in words
 * that never carry the command, its output or its stderr.
 */
export type TokenCommandRunner = (
  command: string
) => Promise<{ stdout: string } | { failure: string }>;

const execFileAsync = promisify(execFile);

/** Why a token command failed, from the error's code and signal only. */
const commandFailure = (error: unknown): string => {
  const { code, killed, signal } = (error ?? {}) as {
    code?: unknown;
    killed?: boolean;
    signal?: unknown;
  };
  if (code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER") {
    return `printed more than ${TOKEN_COMMAND_MAX_BYTES / 1024} KiB`;
  }
  if (killed === true) {
    return `did not finish within ${TOKEN_COMMAND_TIMEOUT_MS / 1000} s`;
  }
  if (typeof code === "number") {
    return `exited with status ${code}`;
  }
  return typeof signal === "string"
    ? `was stopped by ${signal}`
    : "could not be run";
};

export const runTokenCommand: TokenCommandRunner = async (command) => {
  const windows = process.platform === "win32";
  try {
    const running = execFileAsync(
      windows ? "cmd.exe" : "/bin/sh",
      windows ? ["/d", "/s", "/c", `"${command}"`] : ["-c", command],
      {
        encoding: "utf-8",
        maxBuffer: TOKEN_COMMAND_MAX_BYTES,
        timeout: TOKEN_COMMAND_TIMEOUT_MS,
        windowsHide: true,
        // cmd.exe parses its own command line: /s /c takes the quoted rest as written.
        windowsVerbatimArguments: true,
      }
    );
    // No input: a command that prompts reads end of file and fails now, not at the timeout.
    running.child.stdin?.end();
    const { stdout } = await running;
    return { stdout };
  } catch (error) {
    // The error's message carries the command, its output and its stderr, so it is never read.
    return { failure: commandFailure(error) };
  }
};

/** True when a file other users may write is about to be run from; POSIX only. */
const writableByOthers = async (path: string): Promise<boolean> => {
  if (process.platform === "win32") {
    return false;
  }
  const { mode } = await stat(path);
  // oxlint-disable-next-line no-bitwise -- POSIX permission bits
  return (mode & 0o022) !== 0;
};

/** The stored profile's app password from its source; a problem never echoes a value or output. */
const profileToken = async (
  name: string,
  stored: StoredProfile,
  env: NodeJS.ProcessEnv,
  source: { path: string; run: TokenCommandRunner }
): Promise<Result<Profile, CliProblem>> => {
  let token: string | undefined = stored.token;
  if (stored.tokenEnv !== undefined) {
    token = env[stored.tokenEnv]?.trim();
    if (!token) {
      return Result.err(
        invalid(
          `Profile '${name}' reads its token from ${stored.tokenEnv}, which is unset or empty`
        )
      );
    }
  } else if (stored.tokenCommand !== undefined) {
    // Another user who can write the file could make the CLI run their command.
    if (await writableByOthers(source.path)) {
      return Result.err(
        invalid(
          `Profile '${name}' has a tokenCommand, but ${source.path} can be written by other users; run chmod 600 on it`
        )
      );
    }
    const output = await source.run(stored.tokenCommand);
    if ("failure" in output) {
      return Result.err(
        invalid(
          `The tokenCommand of profile '${name}' ${output.failure}; it runs with no input, so a command that prompts fails`
        )
      );
    }
    token = output.stdout.trim();
    if (!token) {
      return Result.err(
        invalid(`The tokenCommand of profile '${name}' printed no token`)
      );
    }
  }
  const parsed = profileSchema.safeParse({ token, url: stored.url });
  return parsed.success
    ? Result.ok(parsed.data)
    : Result.err(
        invalid(`Profile '${name}' has a token that is not one line of text`)
      );
};

export interface ResolvedProfile extends Profile {
  /** Profile name, or undefined when CUBBY_URL/CUBBY_TOKEN supplied the credential. */
  name?: string;
}

export const resolveProfile = async (
  options: {
    profile?: string;
    env?: NodeJS.ProcessEnv;
    path?: string;
    /** Deploy and its doctor child ignore CUBBY_URL/CUBBY_TOKEN and use the named profile only. */
    ignoreEnvironment?: boolean;
    warn?: Warn;
    /** Runs a `tokenCommand`; the shell by default. */
    runCommand?: TokenCommandRunner;
  } = {}
): Promise<Result<ResolvedProfile, CliProblem>> => {
  const env = options.env ?? process.env;
  if (
    !options.ignoreEnvironment &&
    (env.CUBBY_URL !== undefined || env.CUBBY_TOKEN !== undefined)
  ) {
    const parsed = profileSchema.safeParse({
      token: env.CUBBY_TOKEN,
      url: env.CUBBY_URL,
    });
    return parsed.success
      ? Result.ok(parsed.data)
      : Result.err(
          invalid("Set both CUBBY_URL (an origin without path) and CUBBY_TOKEN")
        );
  }
  const path = options.path ?? profilePath();
  const loaded = await readProfiles(path, options.warn);
  if (loaded.isErr()) {
    return loaded;
  }
  const name = options.profile ?? loaded.value.default ?? "default";
  const stored = loaded.value.profiles[name];
  if (!stored) {
    return Result.err(
      invalid(
        `Profile '${name}' does not exist; set CUBBY_URL and CUBBY_TOKEN or create a profile`
      )
    );
  }
  const profile = await profileToken(name, stored, env, {
    path,
    run: options.runCommand ?? runTokenCommand,
  });
  return profile.map((value) => ({ ...value, name }));
};

export const saveProfile = async (
  name: string,
  profile: Profile,
  path = profilePath()
): Promise<Result<void, CliProblem>> => {
  const checked = profileSchema.safeParse(profile);
  if (!checked.success || !name.trim()) {
    return Result.err(invalid("Invalid profile"));
  }
  const loaded = await readProfiles(path);
  if (loaded.isErr()) {
    return loaded;
  }
  const profiles = { ...loaded.value.profiles, [name]: checked.data };
  const directory = pathModule.dirname(path);
  await mkdir(directory, { mode: 0o700, recursive: true });
  // mkdir leaves an existing directory's mode alone; tighten it explicitly.
  await chmod(directory, 0o700);
  const temporary = `${path}.${randomUUID()}.tmp`;
  await writeFile(
    temporary,
    `${JSON.stringify({ default: loaded.value.default ?? name, profiles }, null, 2)}\n`,
    { flag: "wx", mode: 0o600 }
  );
  try {
    await rename(temporary, path);
  } catch (error) {
    await rm(temporary, { force: true });
    throw error;
  }
  await chmod(path, 0o600);
  return Result.ok();
};

export interface ApiRequest {
  method: "GET" | "POST" | "PATCH" | "DELETE";
  path: string;
  body?: unknown;
  query?: Record<string, string | undefined>;
  /** A non-JSON body to ask for: a success answers it as text, a failure stays a JSON problem. */
  accept?: string;
}

export interface ClientOptions {
  fetch?: typeof fetch;
  timeoutMs?: number;
  /** Sent on POST and PATCH instead of a random key (never on app-password creation). */
  idempotencyKey?: string;
}

const secretCreation = (path: string) => path.endsWith("/app-passwords");

/** Maps a thrown fetch failure to a problem without echoing request data. */
export const transportProblem = (
  error: unknown,
  timeoutMs: number
): CliProblem =>
  error instanceof Error &&
  (error.name === "TimeoutError" || error.name === "AbortError")
    ? {
        code: "timeout",
        message: `No response within ${Math.round(timeoutMs / 1000)} s; use --timeout to wait longer`,
        status: 504,
      }
    : {
        code: "networkError",
        message: "Could not reach the server; check the URL and connectivity",
        status: 502,
      };

/** Parses a response body as JSON; HTML or text bodies become a readable problem without leaking content. */
export const readJson = async (
  response: Response
): Promise<Result<unknown, CliProblem>> => {
  const text = await response.text();
  if (!text) {
    return Result.ok(null);
  }
  try {
    return Result.ok(JSON.parse(text));
  } catch {
    const type = response.headers.get("Content-Type")?.split(";")[0];
    return Result.err({
      code: "invalidResponse",
      message: `Server returned a non-JSON response (HTTP ${response.status}${type ? `, ${type}` : ""})`,
      status: response.ok ? 502 : response.status,
    });
  }
};

/** The request's URL on the profile's origin, which a path may never leave. */
const adminUrl = (profile: Profile, input: ApiRequest): URL => {
  const url = new URL(input.path, profile.url);
  if (url.origin !== new URL(profile.url).origin) {
    throw new Error("Admin request escaped configured origin");
  }
  for (const [key, value] of Object.entries(input.query ?? {})) {
    if (value !== undefined) {
      url.searchParams.set(key, value);
    }
  }
  return url;
};

export const createClient = (profile: Profile, options: ClientOptions = {}) => {
  const fetcher = options.fetch ?? fetch;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  return {
    profile,
    request: async <T = unknown>(
      input: ApiRequest
    ): Promise<Result<T, CliProblem>> => {
      const url = adminUrl(profile, input);
      const headers = new Headers({
        Accept: input.accept ?? "application/json",
        Authorization: `Bearer ${profile.token}`,
      });
      if (
        (input.method === "POST" || input.method === "PATCH") &&
        !secretCreation(input.path)
      ) {
        headers.set("Idempotency-Key", options.idempotencyKey ?? randomUUID());
      }
      const init: RequestInit = {
        headers,
        method: input.method,
        redirect: "error",
        signal: AbortSignal.timeout(timeoutMs),
      };
      if (input.body !== undefined) {
        init.body = JSON.stringify(input.body);
        headers.set("Content-Type", "application/json");
      }
      let response: Response;
      let parsed: Result<unknown, CliProblem>;
      try {
        response = await fetcher(url, init);
        if (input.accept !== undefined && response.ok) {
          return Result.ok((await response.text()) as T);
        }
        parsed = await readJson(response);
      } catch (error) {
        return Result.err(transportProblem(error, timeoutMs));
      }
      if (parsed.isErr()) {
        return parsed;
      }
      if (response.ok) {
        return Result.ok(parsed.value as T);
      }
      const problem = z
        .object({
          code: z.string(),
          details: z.unknown().optional(),
          message: z.string(),
        })
        .safeParse(parsed.value);
      return Result.err(
        problem.success
          ? { ...problem.data, status: response.status }
          : {
              code: "httpError",
              message: `HTTP ${response.status}`,
              status: response.status,
            }
      );
    },
  };
};

export type AdminClient = Pick<ReturnType<typeof createClient>, "request">;

export const exitCode = (status: number): number => {
  switch (status) {
    case 400: {
      return 2;
    }
    case 401: {
      return 3;
    }
    case 403: {
      return 4;
    }
    case 404: {
      return 5;
    }
    case 409:
    case 422: {
      return 6;
    }
    case 429: {
      return 7;
    }
    default: {
      return 1;
    }
  }
};
