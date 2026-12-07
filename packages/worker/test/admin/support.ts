// Shared fixtures of the admin service and Domain tests: a migrated Directory, the bootstrap through
// the setup route, and a stubbed Cloudflare API.
import { DirectoryStore, migrate } from "@cubby/directory";
import { openNodeDb } from "@cubby/sql/node";
import { expect, vi } from "vitest";

import type { DomainPlan } from "../../src/admin/cloudflare";
import { handleAdmin } from "../../src/admin/service";
import type { InternalContext } from "../../src/contracts";
import type { Env } from "../../src/env";

export const env = {
  ACCOUNT: {
    get: () => ({ jmap: () => Promise.resolve({ methodResponses: [] }) }),
    idFromName: (name: string) => name,
  },
} as unknown as Env;

/** A planned catch-all Domain, as the Cloudflare client's `plan` returns it. */
export const examplePlan: DomainPlan = {
  catchAllTarget: null,
  conflicts: [],
  create: [],
  name: "example.com",
  records: [],
  routing: "catchAll",
  routingEnabled: false,
  subaddressing: false,
  warnings: [],
  zoneId: "zone-example.com",
  zoneName: "example.com",
};

export const anonymous: InternalContext = {
  marker: "internal",
  requestId: "request-setup",
  role: null,
  userId: null,
};

const databases: ReturnType<typeof openNodeDb>[] = [];

const unresolved = (_value: unknown): never => {
  throw new Error("Deferred promise resolved before initialization");
};

export const deferred = <T>() => {
  let release: (value: T) => void = unresolved;
  // oxlint-disable-next-line promise/avoid-new -- tests need explicit control over an in-flight RPC
  const promise = new Promise<T>((resolve) => {
    release = resolve;
  });
  return { promise, release };
};

export const setup = () => {
  const db = openNodeDb();
  databases.push(db);
  migrate(db);
  return { db, store: new DirectoryStore(db) };
};

/** Unstubs fetch and closes the Directory databases `setup` opened; run after each test. */
export const cleanUp = () => {
  vi.unstubAllGlobals();
  for (const db of databases.splice(0)) {
    db.close();
  }
};

export const bootstrap = async () => {
  const state = setup();
  const response = await handleAdmin(
    state.store,
    env,
    anonymous,
    {
      body: {
        accessAudience: "audience",
        accessCertsUrl: "https://access.example/certs",
        address: "operator@example.com",
        canonicalHost: "mail.example.com",
        displayName: "Operator",
        domain: "example.com",
        zoneId: "zone-1",
      },
      method: "POST",
      resource: "setup",
    },
    state.db
  );
  expect(response.status).toBe(201);
  const result = response.body as {
    account: { id: string };
    appPassword: string;
    domain: { id: string; status: string };
    domainPlan: { deferred: boolean; reason: string };
    user: { id: string };
  };
  const ctx: InternalContext = {
    marker: "internal",
    requestId: "request-admin",
    role: null,
    userId: result.user.id,
  };
  return { ...state, ctx, result };
};

export const cloudflareEnv = {
  ...env,
  CLOUDFLARE_API_TOKEN: "token",
} as unknown as Env;

export type Route = (
  path: string,
  init: RequestInit | undefined
) => Response | undefined;

/** Stubs the Cloudflare API: the first route that answers wins; the default is an empty success. */
export const stubCloudflare = (...routes: Route[]) => {
  const calls: { method: string; path: string; body: unknown }[] = [];
  const fetchMock = vi.fn(
    (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      const path = String(input).replace(
        "https://api.cloudflare.com/client/v4",
        ""
      );
      calls.push({
        body: typeof init?.body === "string" ? JSON.parse(init.body) : null,
        method: init?.method ?? "GET",
        path,
      });
      for (const route of routes) {
        const answer = route(path, init);
        if (answer) {
          return Promise.resolve(answer);
        }
      }
      return Promise.resolve(Response.json({ result: [], success: true }));
    }
  );
  vi.stubGlobal("fetch", fetchMock);
  return calls;
};

export const ok = (result: unknown) => Response.json({ result, success: true });

export const configureCloudflare = (store: DirectoryStore, userId: string) => {
  store.setSetting("cloudflare.accountId", "account", userId);
  store.setSetting("cloudflare.workerName", "cubby", userId);
  store.setSetting("cloudflare.sendEventsQueueId", "queue", userId);
};

export const makeDomainReady = (store: DirectoryStore, domainId: string) => {
  for (const status of ["routing", "routed"] as const) {
    expect(
      store.recordDomainStep(domainId, { name: status, status }).isOk()
    ).toBe(true);
  }
};

/**
 * The dispatch's answer to `METHOD /admin/...` on a fresh bootstrap with Cloudflare configured,
 * split as the Worker's HTTP layer splits a path. A path parameter names the bootstrap's own record,
 * (and a Grant of the Operator on a Shared Account), so a lookup by id finds one; any other is `x1`. In a body or query, the values `@user` and
 * `@account` stand for the Operator's id and their Account's.
 */
export const dispatch = async (
  method: string,
  route: string,
  request: { body?: unknown; query?: Record<string, string> } = {}
) => {
  const { ctx, db, result, store } = await bootstrap();
  configureCloudflare(store, result.user.id);
  const team = store.createSharedAccount({ name: "team" }).unwrap();
  const { grant } = store.grant(result.user.id, team.id, "reader").unwrap();
  const ids: Record<string, string> = {
    accounts: result.account.id,
    addresses: "operator@example.com",
    domains: result.domain.id,
    grants: grant.id ?? "",
    users: result.user.id,
  };
  const [resource = "", id, ...actions] = route
    .split("/")
    .slice(2)
    .map((segment, i, all) =>
      segment.startsWith(":") ? (ids[all[i - 1] ?? ""] ?? "x1") : segment
    );
  const named: Record<string, string> = {
    "@account": result.account.id,
    "@user": result.user.id,
  };
  const fill = <T>(values: T): T =>
    typeof values === "object" && values !== null
      ? (Object.fromEntries(
          Object.entries(values).map(([key, value]) => [
            key,
            typeof value === "string" ? (named[value] ?? value) : value,
          ])
        ) as T)
      : values;
  return await handleAdmin(
    store,
    cloudflareEnv,
    ctx,
    {
      body: fill(request.body),
      method,
      query: fill(request.query ?? {}),
      resource,
      ...(id === undefined ? {} : { id }),
      ...(actions.length > 0 ? { action: actions.join("/") } : {}),
    },
    db
  );
};

const NO_ROUTE = "no-such-route";

/**
 * Whether `METHOD /admin/...` reaches a handler of the admin dispatch: a route the dispatch does not
 * know answers as a route of a name no route has does, that name aside, whatever its error says.
 */
export const reachesHandler = async (
  method: string,
  route: string
): Promise<boolean> => {
  stubCloudflare();
  // `/admin/dev/seed` has an HTTP route of its own, which names the resource `dev-seed`.
  const segments = route
    .replace(/^\/admin\/dev\/seed$/u, "/admin/dev-seed")
    .split("/");
  const last = segments.findLastIndex(
    (segment) => segment !== "" && !segment.startsWith(":")
  );
  const name = segments[last] ?? "";
  const answer = async (path: string) =>
    JSON.stringify(
      // The Directory routes check their target before their action.
      await dispatch(method, path, { body: { into: "rehearsal" } }).catch(
        String
      )
    );
  const known = await answer(segments.join("/"));
  const unknown = await answer(segments.with(last, NO_ROUTE).join("/"));
  return known !== unknown.replaceAll(NO_ROUTE, name);
};
