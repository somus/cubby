import { beforeEach, describe, expect, test, vi } from "vitest";

import type { DevServer } from "../../src/server";
import { newRunPrefix } from "../../src/staging/names";
import { sweepStale } from "../../src/staging/staging";

// The backoff between resends of a failed admin call is not waited out.
vi.mock("node:timers/promises", () => ({
  setTimeout: () => Promise.resolve(),
}));

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const NOW = Date.now();
const OLD = newRunPrefix(NOW - 7 * HOUR, () => 0.25);
const FRESH = newRunPrefix(NOW - HOUR, () => 0.75);
const DOMAIN = "staging.example";

interface UserRow {
  id: string;
  isOperator: boolean;
  personalAccountId: string;
  primaryAddress: string;
}

interface AccountRow {
  id: string;
  name: string;
  disabled: boolean;
  eraseAfter: number | null;
  erasing: boolean;
}

const account = (
  id: string,
  name: string,
  state: Partial<AccountRow> = {}
): AccountRow => ({
  disabled: false,
  eraseAfter: null,
  erasing: false,
  id,
  name,
  ...state,
});

const user = (id: string, local: string, isOperator = false): UserRow => ({
  id,
  isOperator,
  personalAccountId: `p-${id}`,
  primaryAddress: `${local}@${DOMAIN}`,
});

/**
 * A fake staging admin API over fixed rows: records every call, and answers the deletes, the
 * undelete and the revokes (the first delete of `flaky` fails with a 500).
 */
const fakeStaging = (rows: {
  users: UserRow[];
  accounts: AccountRow[];
  passwords: { id: string; label: string }[];
  flaky?: string;
}) => {
  const calls: string[] = [];
  let flakyFailed = false;
  const request = vi.fn((pathname: string, init: RequestInit = {}) => {
    const method = init.method ?? "GET";
    calls.push(`${method} ${pathname}`);
    if (method === "GET" && pathname === "/admin/users") {
      return Promise.resolve(Response.json(rows.users));
    }
    if (method === "GET" && pathname === "/admin/accounts") {
      return Promise.resolve(Response.json(rows.accounts));
    }
    if (method === "GET" && pathname.startsWith("/admin/app-passwords?")) {
      return Promise.resolve(Response.json(rows.passwords));
    }
    if (
      method === "DELETE" &&
      pathname === `/admin/users/${rows.flaky}` &&
      !flakyFailed
    ) {
      flakyFailed = true;
      return Promise.resolve(new Response("unavailable", { status: 500 }));
    }
    return Promise.resolve(new Response(null, { status: 204 }));
  });
  const server = { origin: "https://mail.staging.example", request };
  return {
    calls,
    request,
    target: {
      operatorToken: "operator-token",
      server: server as unknown as DevServer,
    },
  };
};

beforeEach(() => {
  // The sweep logs each row it retires or skips.
  vi.spyOn(process.stderr, "write").mockReturnValue(true);
  return () => vi.restoreAllMocks();
});

describe("the sweep of earlier staging runs", () => {
  test("retires only stale run names, never an Operator, a catch-all or another name", async () => {
    const users = [
      user("admin", "admin", true),
      user("alice", "alice"),
      user("bob", "bob"),
      user("stale-a", `${OLD}basic-a`),
      user("stale-jt", `${OLD}bearer-jt-19a2b3c4d5e-4242-7`),
      user("promoted", `${OLD}basic-b`, true),
      user("fresh", `${FRESH}basic-a`),
      user("old-format", `ct-${(NOW - 7 * HOUR).toString(36)}a9f3-basic-a`),
      user("near-miss", `x${OLD}basic-a`),
      user("late", `${OLD}probe`),
    ];
    const accounts = [
      ...users.map((row) =>
        account(row.personalAccountId, row.primaryAddress.split("@")[0] ?? "")
      ),
      account("shared-stale", `${OLD}basic-shared`),
      account("shared-fresh", `${FRESH}basic-shared`),
      account("shared-catch-all", `${OLD}bearer-shared`),
      account("shared-due", `${OLD}probe-shared`, {
        disabled: true,
        eraseAfter: NOW - 1000,
      }),
    ];
    // A suite deleted this one with the default window: it is undeleted, then deleted at once.
    const late = accounts.find((row) => row.id === "p-late");
    Object.assign(late ?? {}, { disabled: true, eraseAfter: NOW + 30 * DAY });
    const fake = fakeStaging({
      accounts,
      flaky: "late",
      passwords: [
        { id: "pw-stale", label: `${OLD}operator` },
        { id: "pw-fresh", label: `${FRESH}operator` },
        { id: "pw-cli", label: "cli" },
      ],
      users,
    });

    const line = await sweepStale(
      fake.target,
      "admin",
      [{ catchAllAccountId: "shared-catch-all" }, { catchAllAccountId: null }],
      NOW
    );

    const writes = fake.calls.filter((call) => !call.startsWith("GET "));
    expect(writes.toSorted()).toEqual(
      [
        "DELETE /admin/users/stale-a",
        "DELETE /admin/users/stale-jt",
        "POST /admin/accounts/p-late/undelete",
        // The delete after the undelete failed once and was tried again.
        "DELETE /admin/users/late",
        "DELETE /admin/users/late",
        "DELETE /admin/accounts/shared-stale",
        "DELETE /admin/app-passwords/pw-stale",
      ].toSorted()
    );
    for (const call of fake.request.mock.calls) {
      const [pathname, init] = call as [string, RequestInit | undefined];
      if (init?.method === "DELETE" && !pathname.includes("app-passwords")) {
        expect(JSON.parse(String(init.body))).toEqual({ eraseAfterMs: 0 });
      }
    }
    expect(line).toBe(
      "sweep: retired 4 Users and Shared Accounts left by earlier runs, 1 already being erased, skipped 2 (Operator or catch-all); revoked 1 Operator app passwords"
    );
  });

  test("counts a delete that fails, rather than calling it retired", async () => {
    const users = [user("stale-a", `${OLD}basic-a`)];
    const fake = fakeStaging({
      accounts: users.map((row) => account(row.personalAccountId, "a")),
      passwords: [],
      users,
    });
    fake.request.mockImplementation((pathname: string, init = {}) =>
      Promise.resolve(
        init.method === "DELETE"
          ? new Response("unavailable", { status: 503 })
          : Response.json(pathname === "/admin/users" ? users : [])
      )
    );
    const line = await sweepStale(fake.target, "admin", [], NOW);
    expect(line).toBe(
      `sweep: retired 0 Users and Shared Accounts left by earlier runs; revoked 0 Operator app passwords; FAILED for User ${OLD}basic-a@${DOMAIN} (stale-a)`
    );
  });
});

/** A fetch error as Bun throws it. */
const fetchError = (code: string) =>
  Object.assign(new TypeError(`${code}: connection failed`), { code });

describe("admin calls that fail below HTTP", () => {
  test("a GET or DELETE is resent after a reset; a POST only when its connection never opened", async () => {
    const users = [user("late", `${OLD}probe`)];
    const fake = fakeStaging({
      accounts: [
        account("p-late", "late", {
          disabled: true,
          eraseAfter: NOW + 30 * DAY,
        }),
      ],
      passwords: [],
      users,
    });
    const answer = fake.request.getMockImplementation();
    const failures = new Map([
      ["GET /admin/users", [fetchError("ECONNRESET")]],
      ["POST /admin/accounts/p-late/undelete", [fetchError("ECONNREFUSED")]],
      ["DELETE /admin/users/late", [fetchError("ECONNRESET")]],
    ]);
    fake.request.mockImplementation((pathname: string, init = {}) => {
      const call = `${init.method ?? "GET"} ${pathname}`;
      const error = failures.get(call)?.shift();
      if (error) {
        fake.calls.push(call);
        return Promise.reject(error);
      }
      return answer?.(pathname, init) ?? Promise.reject(new Error("no fake"));
    });
    const line = await sweepStale(fake.target, "admin", [], NOW);
    expect(fake.calls).toEqual([
      "GET /admin/users",
      "GET /admin/users",
      "GET /admin/accounts",
      "POST /admin/accounts/p-late/undelete",
      "POST /admin/accounts/p-late/undelete",
      "DELETE /admin/users/late",
      "DELETE /admin/users/late",
      "GET /admin/app-passwords?userId=admin",
    ]);
    expect(line).toBe(
      "sweep: retired 1 Users and Shared Accounts left by earlier runs; revoked 0 Operator app passwords"
    );

    // A POST that may have reached the server is not sent again.
    fake.calls.length = 0;
    failures.set("POST /admin/accounts/p-late/undelete", [
      fetchError("ECONNRESET"),
    ]);
    await sweepStale(fake.target, "admin", [], NOW);
    expect(fake.calls.filter((call) => call.startsWith("POST "))).toEqual([
      "POST /admin/accounts/p-late/undelete",
    ]);
  });
});
