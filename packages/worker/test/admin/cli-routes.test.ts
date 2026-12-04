// Every admin route the CLI calls (`packages/cli/test/admin-routes.json`, the list its contract test
// holds the CLI's requests to) reaches a handler of the admin dispatch. A route the dispatch does not
// know answers as a route of a name no route has does, that name aside: so a route renamed or
// dropped on the server fails here, whatever its error says.
import { readFileSync } from "node:fs";
import path from "node:path";

import { afterEach, expect, test } from "vitest";

import { handleAdmin } from "../../src/admin/service";
import {
  bootstrap,
  cleanUp,
  cloudflareEnv,
  configureCloudflare,
  stubCloudflare,
} from "./support";

afterEach(cleanUp);

const ROUTES = JSON.parse(
  readFileSync(
    path.resolve(import.meta.dirname, "../../../cli/test/admin-routes.json"),
    "utf-8"
  )
) as string[];

const NO_ROUTE = "no-such-route";

const cases = ROUTES.flatMap((entry) => {
  const [methods = "", route = ""] = entry.split(" ");
  return methods.split(",").map((method): [string, string] => [method, route]);
});

/** The dispatch's answer to `METHOD /admin/...`, split as the Worker's HTTP layer splits a path. */
const answer = async (method: string, route: string) => {
  const { ctx, db, result, store } = await bootstrap();
  configureCloudflare(store, result.user.id);
  // A path parameter names the bootstrap's own record, so a lookup by id finds one.
  const ids: Record<string, string> = {
    accounts: result.account.id,
    addresses: "operator@example.com",
    domains: result.domain.id,
    users: result.user.id,
  };
  const [resource = "", id, ...actions] = route
    .split("/")
    .slice(2)
    .map((segment, i, all) =>
      segment.startsWith(":") ? (ids[all[i - 1] ?? ""] ?? "x1") : segment
    );
  const response = await handleAdmin(
    store,
    cloudflareEnv,
    ctx,
    {
      // The Directory routes check their target before their action.
      body: { into: "rehearsal" },
      method,
      query: {},
      resource,
      ...(id === undefined ? {} : { id }),
      ...(actions.length > 0 ? { action: actions.join("/") } : {}),
    },
    db
  ).catch(String);
  return JSON.stringify(response);
};

test.each(cases)("%s %s reaches a handler", async (method, route) => {
  stubCloudflare();
  // `/admin/dev/seed` has an HTTP route of its own, which names the resource `dev-seed`.
  const segments = route
    .replace(/^\/admin\/dev\/seed$/u, "/admin/dev-seed")
    .split("/");
  const last = segments.findLastIndex(
    (segment) => segment !== "" && !segment.startsWith(":")
  );
  const name = segments[last] ?? "";
  const renamed = segments.with(last, NO_ROUTE).join("/");
  const known = await answer(method, segments.join("/"));
  const unknown = await answer(method, renamed);
  expect(known).not.toBe(unknown.replaceAll(NO_ROUTE, name));
});
