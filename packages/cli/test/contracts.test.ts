// The admin API the CLI depends on: every request a command makes must match a route of
// `admin-routes.json` (`METHOD[,METHOD] /path/:param` per entry), and every route there must be
// called by a command here (the worker-versions routes by deploy and rollback, which
// `deployment.test.ts` drives). The server answers each in its admin dispatch
// (`packages/worker/src/http/app.ts`, `packages/worker/src/admin/service.ts`), and
// `packages/worker/test/admin/cli-routes.test.ts` checks that it does; a new CLI request needs its
// route there first, then a row in the list.
import path from "node:path";

import { expect, test, vi } from "vitest";

import { runCli } from "../src/commands";
import ROUTES from "./admin-routes.json" with { type: "json" };

interface Route {
  method: string;
  path: string;
  pattern: RegExp;
}

const repository = path.resolve(import.meta.dirname, "../../..");

const toPattern = (route: string) =>
  new RegExp(
    `^${route
      .split("/")
      .map((segment) =>
        segment.startsWith(":")
          ? "[^/]+"
          : segment.replaceAll(/[.*+?^${}()|[\]\\]/gu, "\\$&")
      )
      .join("/")}$`,
    "u"
  );

const serverRoutes: Route[] = ROUTES.flatMap((entry) => {
  const [methods = "", route = ""] = entry.split(" ");
  return methods.split(",").map((method) => ({
    method,
    path: route,
    pattern: toPattern(route),
  }));
});

const commands = [
  "user list",
  "user get u1",
  "user create ada@example.com",
  'user patch u1 --data {"displayName":"Ada"}',
  "user delete u1",
  "account list",
  "account get a1",
  "account create support",
  'account patch a1 --data {"displayName":"S"}',
  "account delete a1",
  "account undelete a1",
  "account hold a1",
  "account unhold a1",
  "account trace on a1",
  "account trace off a1",
  "account trace get a1 --date 2026-12-09",
  "account suspend a1",
  "account unsuspend a1",
  "account import start a1 --host imap.example.net --username ada",
  "account import status a1",
  "account move a1 --region weur --detach",
  "account move a1 --cancel",
  "account move a1 --region weur",
  "account import cancel a1 --import-id i1",
  "account restore a1 --from 2026-10-01 --detach",
  "account restore a1 --at 2026-10-01T10:00:00Z --detach",
  "account restore a1 --cancel",
  "account restore a1 --undo",
  "account restore a1 --from 2026-10-01",
  "account backups a1",
  "account backup a1",
  "directory restore --from 2026-10-01 --into rehearsal",
  "directory restore --into rehearsal --cancel",
  "directory status",
  "directory switch --into weur-b",
  "directory switch --into weur-b --activate",
  "directory switch --into weur-b --rollback",
  "address list",
  "address create ada@example.com --account-id a1",
  "address move ada@example.com --account-id a1",
  "address delete ada@example.com",
  "address mobileconfig ada@example.com --out /nonexistent/ada.mobileconfig",
  "account canary-headers a1 --from a@example.com --to b@example.com",
  "domain add example.com",
  "domain list",
  "domain check example.com",
  "domain check-token example.com",
  "domain remove example.com",
  "domain set-catch-all example.com --account-id a1",
  "grant list",
  "grant create --user-id u1 --account-id a1 --role member",
  "grant patch g1 --user-id u1 --account-id a1 --role admin",
  "grant delete g1 --user-id u1 --account-id a1",
  "app-password list --user-id u1",
  "app-password create laptop --user-id u1",
  "app-password delete p1",
  "object-share list --account-id a1",
  "object-share delete --account-id a1 --kind Mailbox --object-id m1 --principal-id p1",
  "share list --account-id a1",
  "share delete s1 --account-id a1",
  "settings get",
  'settings patch --data {"a":1}',
  "audit list",
  "metrics",
  "doctor --env staging",
  "setup --canonical-host mail.example.com --access-audience aud --access-certs-url https://t.example.com/certs --domain example.com --address op@example.com",
  `dev seed ${path.join(repository, "packages/cli/fixtures/dev.json")}`,
];

const requestsOf = async (command: string) => {
  const requests: { method: string; path: string }[] = [];
  const fetcher = vi.fn<typeof fetch>().mockImplementation((input, init) => {
    const url = new URL(String(input));
    if (url.hostname === "localhost") {
      requests.push({ method: init?.method ?? "GET", path: url.pathname });
    }
    if (url.pathname === "/admin/domains") {
      return Promise.resolve(
        Response.json([{ id: "d1", name: "example.com", status: "ready" }])
      );
    }
    // A started move or restore runs until the next status read, so `follow` reads it once.
    const followed = /^\/admin\/accounts\/[^/]+\/(?<kind>move|restore)$/u.exec(
      url.pathname
    )?.groups?.kind;
    const running = { error: null, phase: "copying", progress: null };
    return Promise.resolve(
      Response.json(
        followed ? { [followed]: init?.method === "POST" ? running : null } : {}
      )
    );
  });
  const code = await runCli(command.split(" "), {
    env: {
      BOOTSTRAP_TOKEN: "boot",
      CLOUDFLARE_ACCOUNT_ID: "cf",
      CLOUDFLARE_API_TOKEN: "cf-token",
      CUBBY_ACCESS_APPLICATION_ID: "app",
      CUBBY_IMPORT_PASSWORD: "secret",
      CUBBY_TOKEN: "token",
      CUBBY_URL: "http://localhost:8787",
    },
    fetch: fetcher,
    sleep: () => Promise.resolve(),
    stderr: vi.fn(),
    stdout: vi.fn(),
  });
  // `canary-headers` goes on to the JMAP API, which is not this contract.
  return {
    code,
    requests: requests.filter((request) => request.path.startsWith("/admin/")),
  };
};

test.each(commands)("%s calls only listed admin routes", async (command) => {
  const { requests } = await requestsOf(command);
  expect(requests.length).toBeGreaterThan(0);
  for (const request of requests) {
    expect(
      serverRoutes.some(
        (route) =>
          route.method === request.method && route.pattern.test(request.path)
      ),
      `${request.method} ${request.path}`
    ).toBe(true);
  }
});

test("every listed route is called by a command", async () => {
  const results = await Promise.all(commands.map(requestsOf));
  const used = results.flatMap((result) => result.requests);
  const unused = serverRoutes.filter(
    (route) =>
      route.path !== "/admin/worker-versions" &&
      !used.some(
        (request) =>
          request.method === route.method && route.pattern.test(request.path)
      )
  );
  expect(unused.map((route) => `${route.method} ${route.path}`)).toEqual([]);
});
