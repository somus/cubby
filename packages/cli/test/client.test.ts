/* oxlint-disable typescript/no-non-null-assertion, unicorn/no-await-expression-member, no-bitwise -- assertions inspect known mock calls, Results and filesystem mode bits */
import {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, expect, test, vi } from "vitest";

import {
  createClient,
  exitCode,
  resolveProfile,
  saveProfile,
} from "../src/client";
import { formatOutput } from "../src/output";

const profile = { token: "test-secret", url: "https://mail.example.com" };
const directories: string[] = [];
const temporary = async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "cubby-cli-"));
  directories.push(directory);
  return path.join(directory, "profiles.json");
};
afterEach(async () => {
  await Promise.all(
    directories.splice(0).map((directory) => rm(directory, { recursive: true }))
  );
});

test.each(["POST", "PATCH"] as const)(
  "%s adds bearer, JSON and UUID idempotency",
  async (method) => {
    const fetcher = vi
      .fn<typeof fetch>()
      .mockResolvedValue(Response.json({ id: "u1" }));
    const result = await createClient(profile, { fetch: fetcher }).request({
      body: { displayName: "Ada" },
      method,
      path: "/admin/users",
      query: { actor: "a & b", missing: undefined },
    });
    expect(result.isOk()).toBe(true);
    const [url, init] = fetcher.mock.calls[0]!;
    expect(String(url)).toBe(
      "https://mail.example.com/admin/users?actor=a+%26+b"
    );
    expect(new Headers(init?.headers).get("Authorization")).toBe(
      "Bearer test-secret"
    );
    expect(new Headers(init?.headers).get("Idempotency-Key")).toMatch(
      /^[\da-f-]{36}$/u
    );
    expect(init?.body).toBe('{"displayName":"Ada"}');
    expect(init?.redirect).toBe("error");
  }
);

test.each(["/admin/app-passwords", "/account/app-passwords"])(
  "secret create %s excludes idempotency",
  async (route) => {
    const fetcher = vi
      .fn<typeof fetch>()
      .mockResolvedValue(Response.json({ secret: "once" }));
    await createClient(profile, { fetch: fetcher }).request({
      body: { label: "cli" },
      method: "POST",
      path: route,
    });
    expect(
      new Headers(fetcher.mock.calls[0]![1]?.headers).has("Idempotency-Key")
    ).toBe(false);
  }
);

test.each(["GET", "DELETE"] as const)(
  "%s has no idempotency header",
  async (method) => {
    const fetcher = vi
      .fn<typeof fetch>()
      .mockResolvedValue(new Response(null, { status: 204 }));
    expect(
      (
        await createClient(profile, { fetch: fetcher }).request({
          method,
          path: "/admin/users/u1",
        })
      ).unwrap()
    ).toBeNull();
    expect(
      new Headers(fetcher.mock.calls[0]![1]?.headers).has("Idempotency-Key")
    ).toBe(false);
  }
);

test("maps problem JSON and rejects cross-origin credential forwarding", async () => {
  const fetcher = vi
    .fn<typeof fetch>()
    .mockResolvedValue(
      Response.json(
        { code: "conflict", details: ["address"], message: "Already exists" },
        { status: 409 }
      )
    );
  expect(
    (
      await createClient(profile, { fetch: fetcher }).request({
        method: "POST",
        path: "/admin/users",
      })
    ).match({ err: (error) => error, ok: () => null })
  ).toEqual({
    code: "conflict",
    details: ["address"],
    message: "Already exists",
    status: 409,
  });
  await expect(
    createClient(profile, { fetch: fetcher }).request({
      method: "GET",
      path: "https://attacker.example/",
    })
  ).rejects.toThrow("origin");
  expect(fetcher).toHaveBeenCalledTimes(1);
});

test("non-JSON HTTP errors do not leak response body", async () => {
  const fetcher = vi
    .fn<typeof fetch>()
    .mockResolvedValue(new Response("private secret", { status: 502 }));
  const result = await createClient(profile, { fetch: fetcher }).request({
    method: "GET",
    path: "/admin/users",
  });
  expect(result.match({ err: (error) => error, ok: () => null })).toMatchObject(
    {
      code: "invalidResponse",
      status: 502,
    }
  );
  expect(JSON.stringify(result)).not.toContain("private secret");
});

test.each([
  [400, 2],
  [401, 3],
  [403, 4],
  [404, 5],
  [409, 6],
  [422, 6],
  [429, 7],
  [501, 1],
  [503, 1],
])("HTTP %i exits %i", (status, code) => {
  expect(exitCode(status)).toBe(code);
});

test("environment pair takes precedence; partial environment never mixes credentials", async () => {
  expect(
    (
      await resolveProfile({
        env: { CUBBY_TOKEN: profile.token, CUBBY_URL: profile.url },
        path: "/missing",
      })
    ).unwrap()
  ).toEqual(profile);
  expect(
    (
      await resolveProfile({
        env: { CUBBY_URL: profile.url },
        path: "/missing",
      })
    ).isErr()
  ).toBe(true);
});

test("profiles select default and explicit names and save privately", async () => {
  const file = await temporary();
  expect((await saveProfile("production", profile, file)).isOk()).toBe(true);
  await saveProfile("staging", { ...profile, token: "staging" }, file);
  expect((await resolveProfile({ env: {}, path: file })).unwrap()).toEqual({
    ...profile,
    name: "production",
  });
  expect(
    (await resolveProfile({ env: {}, path: file, profile: "staging" })).unwrap()
      .token
  ).toBe("staging");
  expect((await stat(file)).mode & 0o777).toBe(0o600);
  expect(JSON.parse(await readFile(file, "utf-8")).profiles.production).toEqual(
    profile
  );
});

test("missing/malformed profiles and unsafe URLs fail validation", async () => {
  const file = await temporary();
  expect((await resolveProfile({ env: {}, path: file })).isErr()).toBe(true);
  await writeFile(file, "not json");
  expect((await resolveProfile({ env: {}, path: file })).isErr()).toBe(true);
  expect(
    (
      await resolveProfile({
        env: {
          CUBBY_TOKEN: "token",
          CUBBY_URL: "https://user:password@example.com",
        },
      })
    ).isErr()
  ).toBe(true);
});

test("tables preserve columns and neutralize terminal controls; JSON preserves data", () => {
  const rows = [
    { id: "a", name: "Ada" },
    { id: "long", name: "Lin\nX" },
  ];
  expect(formatOutput(rows)).toBe("id    name\na     Ada\nlong  Lin X");
  expect(JSON.parse(formatOutput(rows, true))).toEqual(rows);
  expect(formatOutput([])).toBe("No results.");
});

test("an explicit idempotency key replaces the random one, except for secret creation", async () => {
  const fetcher = vi
    .fn<typeof fetch>()
    .mockImplementation(() => Promise.resolve(Response.json({})));
  const client = createClient(profile, {
    fetch: fetcher,
    idempotencyKey: "retry-1",
  });
  await client.request({ body: {}, method: "POST", path: "/admin/users" });
  await client.request({
    body: { label: "x" },
    method: "POST",
    path: "/admin/app-passwords",
  });
  expect(
    new Headers(fetcher.mock.calls[0]![1]?.headers).get("Idempotency-Key")
  ).toBe("retry-1");
  expect(
    new Headers(fetcher.mock.calls[1]![1]?.headers).has("Idempotency-Key")
  ).toBe(false);
});

test("every request carries a timeout signal and a timeout becomes a readable problem", async () => {
  const fetcher = vi.fn<typeof fetch>().mockImplementation((_url, init) => {
    expect(init?.signal).toBeInstanceOf(AbortSignal);
    // oxlint-disable-next-line promise/avoid-new -- a fetch that settles only when aborted
    return new Promise((_resolve, reject) => {
      init?.signal?.addEventListener("abort", () =>
        reject(init.signal?.reason)
      );
    });
  });
  const result = await createClient(profile, {
    fetch: fetcher,
    timeoutMs: 20,
  }).request({ method: "GET", path: "/admin/users" });
  expect(result.match({ err: (error) => error, ok: () => null })).toMatchObject(
    { code: "timeout", status: 504 }
  );
});

test("network failures become problems instead of exceptions", async () => {
  const fetcher = vi
    .fn<typeof fetch>()
    .mockRejectedValue(new TypeError("fetch failed: token=secret"));
  const result = await createClient(profile, { fetch: fetcher }).request({
    method: "GET",
    path: "/admin/users",
  });
  expect(result.match({ err: (error) => error, ok: () => null })).toMatchObject(
    { code: "networkError" }
  );
  expect(JSON.stringify(result)).not.toContain("secret");
});

test("HTML 5xx pages produce a readable error naming status and type", async () => {
  const fetcher = vi.fn<typeof fetch>().mockResolvedValue(
    new Response("<html>Bad gateway</html>", {
      headers: { "Content-Type": "text/html; charset=utf-8" },
      status: 503,
    })
  );
  const result = await createClient(profile, { fetch: fetcher }).request({
    method: "GET",
    path: "/admin/users",
  });
  expect(result.match({ err: (error) => error, ok: () => null })).toEqual({
    code: "invalidResponse",
    message: "Server returned a non-JSON response (HTTP 503, text/html)",
    status: 503,
  });
});

test("profile URLs with a path prefix are rejected rather than truncated", async () => {
  const result = await resolveProfile({
    env: {
      CUBBY_TOKEN: "token",
      CUBBY_URL: "https://mail.example.com/cubby",
    },
  });
  expect(result.isErr()).toBe(true);
  expect(
    (
      await resolveProfile({
        env: {
          CUBBY_TOKEN: "token",
          CUBBY_URL: "https://mail.example.com/",
        },
      })
    ).isOk()
  ).toBe(true);
});

test("deploy-style resolution ignores CUBBY_URL and CUBBY_TOKEN", async () => {
  const file = await temporary();
  await saveProfile("staging", profile, file);
  const resolved = await resolveProfile({
    env: { CUBBY_TOKEN: "other", CUBBY_URL: "https://other.example.com" },
    ignoreEnvironment: true,
    path: file,
    profile: "staging",
  });
  expect(resolved.unwrap()).toEqual({ ...profile, name: "staging" });
});

test("saving tightens an existing config directory and readers warn about readable files", async () => {
  const file = await temporary();
  const directory = path.join(path.dirname(file), "config");
  await mkdir(directory, { mode: 0o755 });
  const target = path.join(directory, "profiles.json");
  await saveProfile("production", profile, target);
  expect((await stat(directory)).mode & 0o777).toBe(0o700);
  const warn = vi.fn();
  await resolveProfile({ env: {}, path: target, warn });
  expect(warn).not.toHaveBeenCalled();
  await chmod(target, 0o644);
  await resolveProfile({ env: {}, path: target, warn });
  expect(warn).toHaveBeenCalledWith(expect.stringContaining("chmod 600"));
});

test("a profile reads its token from an environment variable or a command's trimmed stdout", async () => {
  const file = await temporary();
  await writeFile(
    file,
    JSON.stringify({
      profiles: {
        command: {
          tokenCommand: "printf '  from-command\\n'",
          url: profile.url,
        },
        variable: { tokenEnv: "STAGING_TOKEN", url: profile.url },
      },
    }),
    { mode: 0o600 }
  );
  expect(
    (
      await resolveProfile({
        env: { STAGING_TOKEN: " from-env\n" },
        path: file,
        profile: "variable",
      })
    ).unwrap()
  ).toEqual({ name: "variable", token: "from-env", url: profile.url });
  expect(
    (
      await resolveProfile({
        env: {},
        ignoreEnvironment: true,
        path: file,
        profile: "command",
      })
    ).unwrap()
  ).toEqual({ name: "command", token: "from-command", url: profile.url });
  // Saving another profile keeps the stored source, never the token it resolved to.
  await saveProfile("other", profile, file);
  expect(JSON.parse(await readFile(file, "utf-8")).profiles).toMatchObject({
    command: { tokenCommand: "printf '  from-command\\n'" },
    variable: { tokenEnv: "STAGING_TOKEN" },
  });
});

test("a failing or empty token source is a clear problem that echoes no output", async () => {
  const file = await temporary();
  await writeFile(
    file,
    JSON.stringify({
      profiles: {
        empty: { tokenCommand: "printf '  \\n'", url: profile.url },
        failing: {
          tokenCommand: "echo leaked-secret; echo leaked-error >&2; exit 3",
          url: profile.url,
        },
        unset: { tokenEnv: "MISSING_TOKEN", url: profile.url },
      },
    }),
    { mode: 0o600 }
  );
  const problem = async (name: string) =>
    (await resolveProfile({ env: {}, path: file, profile: name })).match({
      err: (error) => error,
      ok: () => null,
    });
  const failing = await problem("failing");
  expect(failing).toMatchObject({
    code: "invalidArguments",
    message:
      "The tokenCommand of profile 'failing' exited with status 3; it runs with no input, so a command that prompts fails",
  });
  expect(JSON.stringify(failing)).not.toContain("leaked");
  expect(await problem("empty")).toMatchObject({
    message: "The tokenCommand of profile 'empty' printed no token",
  });
  expect(await problem("unset")).toMatchObject({
    message:
      "Profile 'unset' reads its token from MISSING_TOKEN, which is unset or empty",
  });
});

test.skipIf(process.platform === "win32")(
  "a tokenCommand that prompts reads end of input and fails at once",
  async () => {
    const file = await temporary();
    await writeFile(
      file,
      JSON.stringify({
        profiles: {
          // Waits on its input, as a password prompt does; an open stdin would hold it for 30 s.
          prompting: {
            tokenCommand:
              "printf 'Password: ' >&2; read -r secret && printf '%s' \"$secret\"",
            url: profile.url,
          },
        },
      }),
      { mode: 0o600 }
    );
    const resolved = await resolveProfile({
      env: {},
      path: file,
      profile: "prompting",
    });
    const error = resolved.match({ err: (value) => value, ok: () => null });
    expect(error).toMatchObject({
      code: "invalidArguments",
      message:
        "The tokenCommand of profile 'prompting' exited with status 1; it runs with no input, so a command that prompts fails",
    });
    expect(JSON.stringify(error)).not.toContain("Password");
  },
  // Well under the 30 s timeout: the test fails if the command waits for input.
  5000
);

test.skipIf(process.platform === "win32").each([0o620, 0o602])(
  "a tokenCommand is refused while profiles.json has mode %o, which other users can write",
  async (mode) => {
    const file = await temporary();
    await writeFile(
      file,
      JSON.stringify({
        profiles: {
          command: { tokenCommand: "printf token", url: profile.url },
          literal: profile,
        },
      })
    );
    const run = vi.fn(() => Promise.resolve({ stdout: "token" }));
    const command = () =>
      resolveProfile({
        env: {},
        path: file,
        profile: "command",
        runCommand: run,
      });
    await chmod(file, mode);
    expect(
      (await command()).match({ err: (value) => value.message, ok: () => null })
    ).toBe(
      `Profile 'command' has a tokenCommand, but ${file} can be written by other users; run chmod 600 on it`
    );
    expect(run).not.toHaveBeenCalled();
    // A literal token runs nothing, so the file's mode only warns.
    expect(
      (await resolveProfile({ env: {}, path: file, profile: "literal" })).isOk()
    ).toBe(true);
    await chmod(file, 0o600);
    expect((await command()).unwrap().token).toBe("token");
  }
);

test("a profile gives exactly one token source", async () => {
  const resolved = await Promise.all(
    [
      { url: profile.url },
      { token: "x", tokenEnv: "X", url: profile.url },
      { tokenCommand: "true", tokenEnv: "X", url: profile.url },
    ].map(async (stored) => {
      const file = await temporary();
      await writeFile(file, JSON.stringify({ profiles: { default: stored } }));
      return resolveProfile({ env: {}, path: file });
    })
  );
  expect(resolved.map((result) => result.isErr())).toEqual([true, true, true]);
});
