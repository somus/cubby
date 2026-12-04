// The placement report and the move route's choices (src/admin/placement.ts), with the Analytics
// Engine SQL API and the GraphQL Analytics API faked at fetch.
import { DirectoryStore, migrate } from "@cubby/directory";
import { openNodeDb } from "@cubby/sql/node";
import { afterEach, describe, expect, test, vi } from "vitest";

import { handleAdmin } from "../../src/admin/service";
import type { InternalContext } from "../../src/contracts";
import { moveRow } from "../../src/directory/moves";
import type { Env } from "../../src/env";
import {
  entryColos,
  regionOfColo,
  regionsDrift,
} from "../../src/metrics/placement";

const databases: ReturnType<typeof openNodeDb>[] = [];
afterEach(() => {
  vi.unstubAllGlobals();
  for (const db of databases.splice(0)) {
    db.close();
  }
});

const env = {
  CLOUDFLARE_API_TOKEN: "token",
  ENVIRONMENT: "staging",
} as unknown as Env;

/** A Directory with an Operator, a used Account entering at MRS and one never used. */
const setup = () => {
  const db = openNodeDb();
  databases.push(db);
  migrate(db);
  const store = new DirectoryStore(db);
  const domain = store.addDomain("example.test", "zone").unwrap();
  for (const status of ["routing", "routed"] as const) {
    store.recordDomainStep(domain.id, { name: status, status }).unwrap();
  }
  const operator = store
    .createUser({ address: "op@example.test", isOperator: true })
    .unwrap();
  const far = store.createUser({ address: "far@example.test" }).unwrap();
  const unused = store.createUser({ address: "new@example.test" }).unwrap();
  for (const [id, colo] of [
    [operator.account.id, "MRS"],
    [far.account.id, "NRT"],
  ] as const) {
    store
      .recordPlacement(id, { at: 1, colo, continent: "EU", via: "login" })
      .unwrap();
  }
  store.setSetting("cloudflare.accountId", "1".repeat(32), null);
  store.setSetting("cloudflare.workerName", "cubby-staging", null);
  const ctx: InternalContext = {
    marker: "m",
    requestId: "r",
    role: null,
    userId: operator.user.id,
  };
  return { ctx, db, far, operator, store, unused };
};

/** Fakes both Cloudflare APIs: entry colos per Account, and the colo that ran each object. */
const cloudflare = (
  entries: { account: string; colo: string; requests: number }[],
  observed: { name: string; coloCode: string; requests: number }[]
) => {
  const fetcher = vi.fn((input: string) => {
    if (input.endsWith("/analytics_engine/sql")) {
      return Promise.resolve(Response.json({ data: entries }));
    }
    return Promise.resolve(
      Response.json({
        data: {
          viewer: {
            accounts: [
              {
                durableObjectsInvocationsAdaptiveGroups: observed.map(
                  (group) => ({
                    dimensions: { coloCode: group.coloCode, name: group.name },
                    sum: { requests: group.requests },
                  })
                ),
              },
            ],
          },
        },
        errors: null,
      })
    );
  });
  vi.stubGlobal("fetch", fetcher);
  return fetcher;
};

describe("colo regions", () => {
  test("map colos to hint regions, India to apac-se, and leave unknown colos out", () => {
    expect(regionOfColo("MRS")).toBe("weur");
    expect(regionOfColo("kix")).toBe("apac-ne");
    expect(regionOfColo("BOM")).toBe("apac-se");
    expect(regionOfColo("SIN")).toBe("apac-se");
    expect(regionOfColo("ZZZ")).toBeNull();
    expect(regionsDrift("apac-ne", "weur")).toBe(true);
    expect(regionsDrift("weur", "eeur")).toBe(false);
    expect(regionsDrift("enam", "wnam")).toBe(false);
    expect(regionsDrift("apac-ne", "apac-se")).toBe(true);
  });

  test("entry colos keep only Account ids and colo codes, most requests first", async () => {
    const sql = vi.fn((_query: string) =>
      Promise.resolve([
        { account: "abc", colo: "MRS", requests: 30.2 },
        { account: "abc", colo: "SIN", requests: 3 },
        { account: "x'; DROP", colo: "MRS", requests: 1 },
        { account: "abc", colo: "bad colo", requests: 1 },
      ])
    );
    const found = await entryColos(sql, "cubby_staging", Date.UTC(2026, 9, 16));
    expect(found.get("abc")).toEqual([
      { colo: "MRS", requests: 30 },
      { colo: "SIN", requests: 3 },
    ]);
    expect(found.size).toBe(1);
    expect(String(sql.mock.calls[0]?.[0])).toContain(
      "startsWith(index1, 'performance:method:')"
    );
    // The SQL API refuses `accountId` as an alias: it is a reserved word there.
    expect(String(sql.mock.calls[0]?.[0])).not.toContain("AS accountId");
    await expect(entryColos(sql, "x; DROP", 0)).rejects.toThrow();
  });
});

describe("GET /admin/placement", () => {
  test("reports where each object runs, where requests enter, and a move for the far one", async () => {
    const { ctx, db, far, operator, store, unused } = setup();
    const fetcher = cloudflare(
      [
        { account: far.account.id, colo: "MRS", requests: 90 },
        { account: far.account.id, colo: "CDG", requests: 10 },
        { account: operator.account.id, colo: "MRS", requests: 5 },
      ],
      [
        { coloCode: "KIX", name: far.account.id, requests: 100 },
        { coloCode: "MRS", name: operator.account.id, requests: 5 },
      ]
    );
    const response = await handleAdmin(
      store,
      env,
      ctx,
      { method: "GET", resource: "placement" },
      db
    );
    expect(response.status).toBe(200);
    const body = response.body as {
      accounts: Record<string, unknown>[];
      entryColos: string;
      observed: string;
    };
    expect(body).toMatchObject({ entryColos: "read", observed: "read" });
    const byId = new Map(body.accounts.map((row) => [row.id, row]));
    expect(byId.get(far.account.id)).toMatchObject({
      drift: true,
      entry: { colo: "MRS", region: "weur", requests: 100, share: 0.9 },
      observed: { colo: "KIX", invocations: 100 },
      placedRegion: "apac-ne",
      placedRegionFrom: "observed",
      suggestion: `cubby account move ${far.account.id} --region weur`,
    });
    expect(byId.get(operator.account.id)).toMatchObject({
      drift: false,
      placedRegion: "weur",
    });
    expect(byId.get(unused.account.id)).toMatchObject({
      createdFrom: null,
      drift: false,
      observed: null,
      placedRegion: null,
    });
    // One GraphQL query names only the objects that exist.
    const graphql = JSON.stringify(
      fetcher.mock.calls.find(([url]) => url.endsWith("/graphql"))
    );
    expect(graphql).toContain(far.account.id);
    expect(graphql).not.toContain(unused.account.id);
  });

  test("a move's state is the Operator's to read, not the Account admin's", async () => {
    const { ctx, db, far, store } = setup();
    const request = {
      action: "move",
      id: far.account.id,
      method: "GET",
      resource: "accounts",
    } as const;
    expect(
      await handleAdmin(
        store,
        env,
        { ...ctx, userId: far.user.id },
        request,
        db
      )
    ).toMatchObject({ body: { code: "forbidden" }, status: 403 });
    expect(await handleAdmin(store, env, ctx, request, db)).toMatchObject({
      body: { move: null },
      status: 200,
    });
  });

  test("without the Cloudflare APIs it reports the first-use colo and says what it could not read", async () => {
    const { ctx, db, far, store } = setup();
    const response = await handleAdmin(
      store,
      { ENVIRONMENT: "staging" } as unknown as Env,
      ctx,
      { method: "GET", resource: "placement" },
      db
    );
    const body = response.body as {
      accounts: Record<string, unknown>[];
      entryColos: string;
      observed: string;
    };
    expect(body).toMatchObject({
      entryColos: "notConfigured",
      observed: "notConfigured",
    });
    expect(
      body.accounts.find((row) => row.id === far.account.id)
    ).toMatchObject({
      drift: false,
      observed: "notObserved",
      placedRegion: "apac-ne",
      placedRegionFrom: "createdFrom",
    });
  });
});

const move = (
  s: ReturnType<typeof setup>,
  id: string,
  region: unknown,
  worker: Env = env
) =>
  handleAdmin(
    s.store,
    worker,
    s.ctx,
    {
      action: "move",
      body: { region },
      id,
      method: "POST",
      resource: "accounts",
    },
    s.db
  );

describe("POST /admin/accounts/:id/move", () => {
  test("auto picks the region most requests enter, and needs entry colos", async () => {
    const s = setup();
    cloudflare([{ account: s.far.account.id, colo: "MRS", requests: 9 }], []);
    const started = await move(s, s.far.account.id, "auto");
    expect(started.status).toBe(202);
    expect(moveRow(s.db, s.far.account.id)).toMatchObject({
      fromGeneration: 0,
      phase: "holding",
      region: "weur",
      toGeneration: 1,
    });
    const without = await move(s, s.operator.account.id, "auto", {
      ENVIRONMENT: "staging",
    } as unknown as Env);
    expect(without).toMatchObject({
      body: { code: "noEntryData" },
      status: 409,
    });
    expect(
      s.store.listAudit({ action: "move" }).map((row) => row.resourceId)
    ).toEqual([s.far.account.id]);
  });

  test("an unknown region is refused, a hint already recorded asks for nothing", async () => {
    const s = setup();
    expect(await move(s, s.far.account.id, "mars")).toStrictEqual({
      body: {
        code: "invalidArguments",
        message: "region must be a location hint or auto",
      },
      status: 400,
    });
    s.db.run(
      "UPDATE accounts SET locationHint = 'weur' WHERE id = ?",
      s.far.account.id
    );
    expect(await move(s, s.far.account.id, "weur")).toMatchObject({
      body: { state: "inRegion" },
      status: 200,
    });
    expect(moveRow(s.db, s.far.account.id)).toBeNull();
  });

  test("an Account never used takes the hint, and a deleted one is refused", async () => {
    const s = setup();
    expect(await move(s, s.unused.account.id, "apac-se")).toMatchObject({
      body: { account: { locationHint: "apac-se" }, state: "unplaced" },
      status: 200,
    });
    s.store.deleteUser(s.far.user.id).unwrap();
    expect(await move(s, s.far.account.id, "weur")).toMatchObject({
      body: { code: "accountDisabled" },
      status: 409,
    });
  });
});
