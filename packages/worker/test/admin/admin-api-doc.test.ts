// docs/admin-api.md describes the admin HTTP API. Its Routes table must name every route the CLI
// calls and every route the HTTP layer declares under /admin, /account and /auth, and each route in
// it must reach a handler of the admin dispatch. A body or query table's required fields must be the
// ones the dispatch refuses a request without. The dispatch is code, not a route table, so a route
// it answers that nothing names cannot be found here.
import { readFileSync } from "node:fs";
import path from "node:path";

import { afterEach, describe, expect, test } from "vitest";

import {
  ACCOUNT_ADMIN_PATCHES,
  IMPORT_START_KEYS,
} from "../../src/admin/service";
import { app } from "../../src/http/app";
import { cleanUp, dispatch, reachesHandler, stubCloudflare } from "./support";

afterEach(cleanUp);

const read = (relative: string) =>
  readFileSync(path.resolve(import.meta.dirname, relative), "utf-8");

const DOC = read("../../../../docs/admin-api.md");
const CLI_ROUTES = JSON.parse(
  read("../../../cli/test/admin-routes.json")
) as string[];

/** The cells of a Markdown table row, backticks removed. */
const cells = (line: string): string[] =>
  line
    .split("|")
    .slice(1, -1)
    .map((cell) => cell.trim().replaceAll("`", ""));

/** `METHOD /path` for each row of the Routes table. */
const documented = (() => {
  const start = DOC.indexOf("\n## Routes\n");
  const end = DOC.indexOf("\n## ", start + 1);
  return DOC.slice(start, end)
    .split("\n")
    .filter((line) => /^\| `[A-Z]+` \|/u.test(line))
    .map((line) => {
      const [method = "", route = ""] = cells(line);
      return `${method} ${route}`;
    });
})();

/** The rows (`field`, `type`, `required`) of each `#### \`METHOD /path\` body|query` table. */
const fieldTables = [
  ...DOC.matchAll(/^#### `(?<route>[A-Z]+ \S+)` (?<kind>body|query)$/gmu),
].map((match) => {
  const after = DOC.slice((match.index ?? 0) + match[0].length);
  const lines = after.split("\n").slice(1);
  const table = lines
    .slice(lines.findIndex((line) => line.startsWith("|")))
    .filter((line, i, all) =>
      all.slice(0, i + 1).every((l) => l.startsWith("|"))
    );
  return {
    fields: table.slice(2).map((line) => {
      const [field = "", type = "", required = ""] = cells(line);
      return { field, required: required === "yes", type };
    }),
    kind: match.groups?.kind as "body" | "query",
    route: match.groups?.route ?? "",
  };
});

test("the Routes table names every route the CLI calls", () => {
  const cli = CLI_ROUTES.flatMap((entry) => {
    const [methods = "", route = ""] = entry.split(" ");
    return methods.split(",").map((method) => `${method} ${route}`);
  });
  expect(cli.filter((route) => !documented.includes(route))).toEqual([]);
});

test("the Routes table names every route the HTTP layer declares", () => {
  const declared = app.routes
    .filter(
      ({ method, path: route }) =>
        method !== "ALL" &&
        /^\/(?:admin|account|auth)\//u.test(route) &&
        !route.includes("*")
    )
    .map(({ method, path: route }) => `${method} ${route}`);
  expect(declared.length).toBeGreaterThan(0);
  expect(declared.filter((route) => !documented.includes(route))).toEqual([]);
  // The /auth routes are answered there alone, never by the dispatch.
  expect(
    documented.filter(
      (route) => route.includes(" /auth/") && !declared.includes(route)
    )
  ).toEqual([]);
});

/** The dispatch's name for a route: `/account/<resource>` is its `self-<resource>`. */
const dispatchRoute = (route: string): string =>
  route.replace(/^\/account\//u, "/admin/self-");

describe("each documented route reaches a handler", () => {
  const routes = documented
    .filter((route) => !route.includes(" /auth/"))
    .map((route): [string, string] => {
      const [method = "", target = ""] = route.split(" ");
      return [method, target];
    });
  test.each(routes)("%s %s", async (method, route) => {
    expect(await reachesHandler(method, dispatchRoute(route))).toBe(true);
  });
});

// A value for every required field, so the required fields alone make a complete request. Ids are
// the bootstrap's own (`dispatch`): the Operator, their Account and the Domain example.com.
const SAMPLES: Record<string, Record<string, unknown>> = {
  "DELETE /admin/directory/restore": { into: "rehearsal" },
  "DELETE /admin/object-shares/:accountId": {
    kind: "Mailbox",
    objectId: "m1",
    principalId: "p1",
  },
  "DELETE /admin/shares/:id": { accountId: "@account" },
  "GET /admin/app-passwords": { userId: "@user" },
  "GET /admin/shares": { accountId: "@account" },
  "GET /admin/shares/:id": { accountId: "@account" },
  "PATCH /admin/grants/:id": { role: "reader" },
  "POST /account/app-passwords": { label: "client" },
  "POST /admin/accounts": { name: "team" },
  "POST /admin/accounts/:id/import/cancel": { importId: "i1" },
  "POST /admin/accounts/:id/import/start": {
    host: "imap.example.com",
    password: "secret",
    username: "alice",
  },
  "POST /admin/accounts/:id/move": { region: "weur" },
  "POST /admin/addresses": {
    accountId: "@account",
    address: "team@example.com",
  },
  "POST /admin/addresses/:address/move": { accountId: "@account" },
  "POST /admin/app-passwords": { label: "client", userId: "@user" },
  "POST /admin/directory/restore": { from: "2026-12-01", into: "rehearsal" },
  "POST /admin/directory/switch": { into: "rehearsal" },
  "POST /admin/domains": { name: "example.org" },
  "POST /admin/domains/:id/catch-all": { accountId: "@account" },
  "POST /admin/grants": {
    accountId: "@account",
    role: "reader",
    userId: "@user",
  },
  "POST /admin/users": { address: "new@example.com" },
};

// Tables this check cannot judge: fields checked by setup and the dev seed, which run before any
// User exists, and a query that needs one of two fields, which a required column cannot say.
const UNCHECKED = new Set([
  "POST /admin/setup",
  "POST /admin/dev/seed",
  "GET /admin/grants",
]);

describe("each table's required fields are what the dispatch requires", () => {
  const tables = fieldTables
    .filter((table) => !UNCHECKED.has(table.route))
    .map((table): [string, (typeof fieldTables)[number]] => [
      `${table.route} ${table.kind}`,
      table,
    ]);
  test.each(tables)("%s", async (_name, table) => {
    stubCloudflare();
    const [method = "", route = ""] = table.route.split(" ");
    const required = table.fields
      .filter((field) => field.required)
      .map((field) => field.field);
    const sample = SAMPLES[table.route] ?? {};
    expect(
      required.filter((field) => !(field in sample)),
      "fields with no sample value"
    ).toEqual([]);
    const answer = async (fields: string[]) => {
      const values = Object.fromEntries(
        fields.map((field) => [field, sample[field]])
      );
      const response = await dispatch(
        method,
        dispatchRoute(route),
        table.kind === "body"
          ? { body: values }
          : { query: values as Record<string, string> }
      ).catch(String);
      return typeof response === "string" ? 500 : response.status;
    };
    expect(await answer(required), "the required fields alone").not.toBe(400);
    const without = await Promise.all(
      required.map(async (field) => [
        field,
        await answer(required.filter((other) => other !== field)),
      ])
    );
    expect(Object.fromEntries(without), "each required field left out").toEqual(
      Object.fromEntries(required.map((field) => [field, 400]))
    );
  });
});

test("the Account admin keys are ACCOUNT_ADMIN_PATCHES", () => {
  const marker = DOC.indexOf("<!-- account admin patch keys -->");
  const keys = DOC.slice(marker)
    .split("\n")
    .slice(1)
    .filter((line, i, all) =>
      all.slice(0, i + 1).every((l) => l.startsWith("- "))
    )
    .map((line) => line.slice(2).replaceAll("`", ""));
  expect(keys.toSorted()).toEqual([...ACCOUNT_ADMIN_PATCHES].toSorted());
});

test("the import/start fields are IMPORT_START_KEYS", () => {
  const table = fieldTables.find(
    (candidate) => candidate.route === "POST /admin/accounts/:id/import/start"
  );
  expect(table?.fields.map((field) => field.field).toSorted()).toEqual(
    [...IMPORT_START_KEYS].toSorted()
  );
});
