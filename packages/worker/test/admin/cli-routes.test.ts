// Every admin route the CLI calls (`packages/cli/test/admin-routes.json`, the list its contract test
// holds the CLI's requests to) reaches a handler of the admin dispatch, so a route renamed or dropped
// on the server fails here.
import { readFileSync } from "node:fs";
import path from "node:path";

import { afterEach, expect, test } from "vitest";

import { cleanUp, reachesHandler } from "./support";

afterEach(cleanUp);

const ROUTES = JSON.parse(
  readFileSync(
    path.resolve(import.meta.dirname, "../../../cli/test/admin-routes.json"),
    "utf-8"
  )
) as string[];

const cases = ROUTES.flatMap((entry) => {
  const [methods = "", route = ""] = entry.split(" ");
  return methods.split(",").map((method): [string, string] => [method, route]);
});

test.each(cases)("%s %s reaches a handler", async (method, route) => {
  expect(await reachesHandler(method, route)).toBe(true);
});
