/* oxlint-disable no-await-in-loop -- admin writes in these tests are ordered requests */
import type { DirectoryStore } from "@cubby/directory";
import type { openNodeDb } from "@cubby/sql/node";
import { afterEach, describe, expect, test, vi } from "vitest";

import { CloudflareHttpAdminClient } from "../../src/admin/cloudflare";
import { continueRouting, syncDomainRouting } from "../../src/admin/domains";
import { handleAdmin } from "../../src/admin/service";
import type { AdminRequest } from "../../src/admin/types";
import { drainOutbox, pendingEffects } from "../../src/directory/outbox";
import { settingsSnapshot } from "../../src/directory/settings";
import {
  anonymous,
  bootstrap,
  cleanUp,
  cloudflareEnv,
  configureCloudflare,
  env,
  examplePlan,
  ok,
  setup,
  stubCloudflare,
} from "./support";
import type { Route } from "./support";

// The fake Cloudflare answers every call, and this file's calls together pass the isolate's
// 1,190-per-5-minutes budget, which would make the later tests wait; cloudflare-budget.test.ts
// covers the budget.
vi.mock("../../src/admin/cloudflare-budget", () => ({
  cloudflareBudget: () => Promise.resolve(),
}));

afterEach(cleanUp);

describe("domain provisioning seam", () => {
  test("probes the production Cloudflare permissions without treating validation as denial", async () => {
    const fetchMock = vi.fn(
      (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
        const url = String(input);
        if (url.endsWith("/accounts/account/email/sending/send")) {
          expect(init).toMatchObject({ body: "{}", method: "POST" });
          return Promise.resolve(
            Response.json(
              {
                errors: [{ code: 10_000, message: "missing required fields" }],
                result: null,
                success: false,
              },
              { status: 400 }
            )
          );
        }
        if (url.endsWith("/zones?per_page=1")) {
          return Promise.resolve(
            Response.json({ result: [{ id: "zone" }], success: true })
          );
        }
        return Promise.resolve(Response.json({ result: {}, success: true }));
      }
    );
    vi.stubGlobal("fetch", fetchMock);
    const client = new CloudflareHttpAdminClient(
      "token",
      "account",
      "worker",
      "queue"
    );

    const checked = await client.checkToken();

    expect(checked).toMatchObject({
      missing: [],
      ok: true,
      sendingEnabled: true,
    });
    expect(checked.checks["email-sending.send"]).toEqual({
      code: 10_000,
      message: "missing required fields",
      ok: true,
    });
    expect(fetchMock).toHaveBeenCalledWith(
      "https://api.cloudflare.com/client/v4/user/tokens/verify",
      expect.any(Object)
    );
  });

  test("creates Email Sending event subscriptions with the scoped source", async () => {
    const fetchMock = vi.fn((): Promise<Response> =>
      Promise.resolve(
        Response.json({ result: { id: "subscription" }, success: true })
      )
    );
    vi.stubGlobal("fetch", fetchMock);
    const client = new CloudflareHttpAdminClient(
      "token",
      "account",
      "worker",
      "queue"
    );

    expect(await client.createEventSubscription(examplePlan)).toEqual({
      id: "subscription",
    });
    // The lookup for an existing subscription comes first; the POST creates it.
    const [url, init] = fetchMock.mock.calls.find(
      (call) => (call as unknown as [string, RequestInit])[1]?.method === "POST"
    ) as unknown as [string, RequestInit];
    expect(url).toBe(
      "https://api.cloudflare.com/client/v4/accounts/account/event_subscriptions/subscriptions"
    );
    expect(JSON.parse(init.body as string)).toMatchObject({
      destination: { queue_id: "queue", type: "queues.queue" },
      source: {
        domain: "example.com",
        type: "email.sending",
        zone_id: "zone-example.com",
      },
    });
  });

  test("stops retrying a rate-limited Cloudflare call after three retries", async () => {
    const fetchMock = vi.fn((): Promise<Response> =>
      Promise.resolve(
        Response.json(
          { errors: [{ code: 971, message: "rate limited" }], success: false },
          { headers: { "retry-after": "0" }, status: 429 }
        )
      )
    );
    vi.stubGlobal("fetch", fetchMock);
    const client = new CloudflareHttpAdminClient(
      "token",
      "account",
      "worker",
      "queue"
    );
    await expect(
      client.createEventSubscription(examplePlan)
    ).rejects.toMatchObject({
      code: 971,
    });
    expect(fetchMock).toHaveBeenCalledTimes(4);
  });
});

describe("domain removal and subdomains", () => {
  test("removing a planned Domain sends no Cloudflare request", async () => {
    const { ctx, db, store } = await bootstrap();
    configureCloudflare(store, ctx.userId as string);
    const planned = store.addDomain("other.example", "zone-2").unwrap();
    const calls = stubCloudflare();
    const removed = await handleAdmin(
      store,
      cloudflareEnv,
      ctx,
      {
        action: "remove",
        id: planned.id,
        method: "POST",
        resource: "domains",
      },
      db
    );
    expect(removed.status).toBe(200);
    expect(calls).toEqual([]);
    expect(store.getDomain(planned.id).isErr()).toBe(true);
  });

  test("DELETE removes a Domain as the remove action does", async () => {
    const { ctx, db, result, store } = await bootstrap();
    configureCloudflare(store, ctx.userId as string);
    const planned = store.addDomain("other.example", "zone-2").unwrap();
    stubCloudflare();
    const send = (id: string) =>
      handleAdmin(
        store,
        cloudflareEnv,
        ctx,
        { id, method: "DELETE", resource: "domains" },
        db
      );

    expect(await send(planned.id)).toEqual({ body: null, status: 200 });
    expect(store.getDomain(planned.id).isErr()).toBe(true);
    expect(store.listAudit({ resourceType: "domains" })[0]).toMatchObject({
      action: "remove",
      resourceId: planned.id,
    });
    // The setup Domain holds the Operator's Address.
    expect(await send(result.domain.id)).toMatchObject({
      body: { code: "domainInUse" },
      status: 409,
    });
  });

  test("sets and clears the catch-all without Cloudflare credentials, and requires accountId", async () => {
    const { ctx, db, result, store } = await bootstrap();
    const calls = stubCloudflare();
    const catchAll = (body: Record<string, unknown>) =>
      handleAdmin(
        store,
        env,
        ctx,
        {
          action: "catch-all",
          body,
          id: result.domain.id,
          method: "POST",
          resource: "domains",
        },
        db
      );

    expect(await catchAll({ accountId: result.account.id })).toMatchObject({
      body: { catchAllAccountId: result.account.id },
      status: 200,
    });
    for (const body of [{}, { accountId: 1 }]) {
      expect(await catchAll(body)).toEqual({
        body: {
          code: "invalidArguments",
          message: "accountId is required: an Account id, or null to clear",
        },
        status: 400,
      });
    }
    expect(store.getDomain(result.domain.id).unwrap().catchAllAccountId).toBe(
      result.account.id
    );
    expect(await catchAll({ accountId: null })).toMatchObject({
      body: { catchAllAccountId: null },
      status: 200,
    });
    expect(calls).toEqual([]);
  });

  test("tears down zone routing only for an apex Domain whose row records enabling it", async () => {
    const { ctx, db, store } = await bootstrap();
    configureCloudflare(store, ctx.userId as string);
    const enabled = (name: string, detail: Record<string, boolean>) => {
      const domain = store.addDomain(name, `zone-${name}`).unwrap();
      store
        .recordDomainStep(domain.id, {
          detail,
          name: "enable-routing",
          status: "routing",
        })
        .unwrap();
      return domain.id;
    };
    const apex = enabled("apex.example", {
      subdomain: false,
      wasEnabled: false,
    });
    const sub = enabled("mail.sub.example", {
      subdomain: true,
      wasEnabled: false,
    });
    const preexisting = enabled("kept.example", {
      subdomain: false,
      wasEnabled: true,
    });
    const calls = stubCloudflare();
    for (const id of [apex, sub, preexisting]) {
      const removed = await handleAdmin(
        store,
        cloudflareEnv,
        ctx,
        {
          action: "remove",
          id,
          method: "POST",
          resource: "domains",
        },
        db
      );
      expect(removed.status).toBe(200);
    }
    // The subdomain Domain lists its zone's rules to delete any it owns; nothing else is touched.
    expect(calls).toEqual([
      {
        body: null,
        method: "DELETE",
        path: "/zones/zone-apex.example/email/routing/dns",
      },
      {
        body: null,
        method: "GET",
        path: "/zones/zone-mail.sub.example/email/routing/rules?page=1&per_page=50",
      },
    ]);
  });

  test("plans a hostname below the zone apex and enables routing for that name", async () => {
    const { ctx, db, store } = await bootstrap();
    configureCloudflare(store, ctx.userId as string);
    const calls = stubCloudflare((path) => {
      if (path === "/zones?name=example.com") {
        return ok([{ id: "zone-1", name: "example.com" }]);
      }
      if (path === "/zones/zone-1/email/routing") {
        return ok({ enabled: true, status: "ready" });
      }
      if (path === "/zones/zone-1/email/routing/rules/catch_all") {
        return ok({ actions: [{ type: "drop" }], enabled: false });
      }
      if (path === "/zones/zone-1/email/sending/subdomains") {
        return ok({ tag: "sending-1" });
      }
      if (path.includes("event_subscriptions")) {
        return ok({ id: "subscription-1" });
      }
      if (path === "/zones/zone-1/workers/routes") {
        return ok({ id: "route-1" });
      }
      if (path === "/zones/zone-1/dns_records") {
        return ok({ content: "x", id: "srv-1", name: "x", type: "SRV" });
      }
    });
    const added = await handleAdmin(
      store,
      cloudflareEnv,
      ctx,
      {
        body: { apply: true, name: "mail.example.com" },
        method: "POST",
        resource: "domains",
      },
      db
    );
    expect(added).toMatchObject({
      body: {
        domain: { status: "ready" },
        plan: {
          conflicts: [],
          name: "mail.example.com",
          zoneName: "example.com",
        },
      },
      status: 200,
    });
    expect(
      calls.find(
        (call) =>
          call.method === "POST" &&
          call.path === "/zones/zone-1/email/routing/dns"
      )
    ).toMatchObject({ body: { name: "mail.example.com" } });
  });

  test.each([
    { enabled: true, posted: undefined, status: "ready" },
    // Routing that was off stays `routing` until Cloudflare reports it ready.
    { enabled: false, posted: {}, status: "routing" },
  ])(
    "enables routing for a zone apex without naming it, and not at all when it is on (on: $enabled)",
    async ({ enabled, posted, status }) => {
      const { ctx, db, store } = await bootstrap();
      configureCloudflare(store, ctx.userId as string);
      const calls = stubCloudflare((path) => {
        if (path === "/zones?name=example.com") {
          return ok([{ id: "zone-1", name: "example.com" }]);
        }
        if (path === "/zones/zone-1/email/routing") {
          return ok({ enabled, status: "ready" });
        }
        if (path === "/zones/zone-1/email/routing/rules/catch_all") {
          return ok({ actions: [{ type: "drop" }], enabled: false });
        }
        if (path === "/zones/zone-1/email/sending/subdomains") {
          return ok({ tag: "sending-1" });
        }
        if (path.includes("event_subscriptions")) {
          return ok({ id: "subscription-1" });
        }
        if (path === "/zones/zone-1/workers/routes") {
          return ok({ id: "route-1" });
        }
        if (path === "/zones/zone-1/dns_records") {
          return ok({ content: "x", id: "srv-1", name: "x", type: "SRV" });
        }
      });
      const added = await handleAdmin(
        store,
        cloudflareEnv,
        ctx,
        {
          body: { apply: true, name: "example.com" },
          method: "POST",
          resource: "domains",
        },
        db
      );
      expect(added).toMatchObject({ body: { domain: { status } } });
      expect(
        calls.find(
          (call) =>
            call.method === "POST" &&
            call.path === "/zones/zone-1/email/routing/dns"
        )?.body
      ).toEqual(posted);
    }
  );

  test("returns 422 when Cloudflare refuses routing for a subdomain", async () => {
    const { ctx, db, store } = await bootstrap();
    configureCloudflare(store, ctx.userId as string);
    stubCloudflare((path, init) => {
      if (path === "/zones?name=example.com") {
        return ok([{ id: "zone-1", name: "example.com" }]);
      }
      if (
        path === "/zones/zone-1/email/routing/dns" &&
        init?.method === "POST"
      ) {
        return Response.json(
          { errors: [{ code: 2008, message: "unsupported" }], success: false },
          { status: 400 }
        );
      }
      if (path === "/zones/zone-1/email/routing") {
        return ok({ enabled: false });
      }
      if (path.endsWith("/catch_all")) {
        return ok({ enabled: false });
      }
    });
    const added = await handleAdmin(
      store,
      cloudflareEnv,
      ctx,
      {
        body: { apply: true, name: "mail.example.com" },
        method: "POST",
        resource: "domains",
      },
      db
    );
    expect(added).toMatchObject({
      body: {
        code: "domainConflicts",
        details: [{ code: 2008, type: "EMAIL_ROUTING_SCOPE" }],
      },
      status: 422,
    });
  });

  test("setup stores Cloudflare settings and plans the first Domain", async () => {
    const { db, store } = setup();
    stubCloudflare((path) => {
      if (path === "/zones?name=example.com") {
        return ok([{ id: "zone-real", name: "example.com" }]);
      }
      if (path.endsWith("/email/routing")) {
        return ok({ enabled: false });
      }
      if (path.endsWith("/catch_all")) {
        return ok({ enabled: false });
      }
    });
    const response = await handleAdmin(
      store,
      cloudflareEnv,
      anonymous,
      {
        body: {
          accessAudience: "audience",
          accessCertsUrl: "https://access.example/certs",
          address: "operator@example.com",
          canonicalHost: "mail.example.com",
          cloudflareAccountId: "account",
          domain: "example.com",
          sendEventsQueueId: "queue",
          workerName: "cubby",
        },
        method: "POST",
        resource: "setup",
      },
      db
    );
    expect(response).toMatchObject({
      body: {
        domain: { status: "planned", zoneId: "zone-real" },
        domainPlan: { conflicts: [], zoneId: "zone-real" },
      },
      status: 201,
    });
    expect(store.getSetting("cloudflare.workerName")).toBe("cubby");
    expect(store.getSetting("cloudflare.sendEventsQueueId")).toBe("queue");
  });
});

const collection = (path: string): string | null => {
  if (path.startsWith("/zones/zone-1/email/sending/subdomains")) {
    return "subdomains";
  }
  if (path.includes("/event_subscriptions/subscriptions")) {
    return "subscriptions";
  }
  if (path.startsWith("/zones/zone-1/workers/routes")) {
    return "routes";
  }
  if (/^\/zones\/zone-1\/dns_records\?type=(?:SRV|AAAA)&/u.test(path)) {
    return "dns";
  }
  return path === "/zones/zone-1/dns_records" ? "dns" : null;
};

/** GET and DELETE on one DNS record the fake made; 404 once it is gone. */
const oneRecord = (
  records: Record<string, unknown>[],
  path: string,
  method: string
): Response | undefined => {
  const id = /^\/zones\/zone-1\/dns_records\/(?<id>[^/?]+)$/u.exec(path)?.groups
    ?.id;
  if (!id) {
    return;
  }
  const index = records.findIndex((record) => record.id === id);
  if (index === -1) {
    return Response.json(
      {
        errors: [{ code: 81_044, message: "Record does not exist" }],
        success: false,
      },
      { status: 404 }
    );
  }
  if (method === "DELETE") {
    records.splice(index, 1);
    return ok({ id });
  }
  return ok(records[index]);
};

/** A list of the DNS records the fake made at one name, of one type when the query names it. */
const byName = (
  records: Record<string, unknown>[],
  path: string
): Response | undefined => {
  const query =
    /^\/zones\/zone-1\/dns_records\?(?:type=(?<type>[A-Z]+)&)?name=(?<name>[^&]+)$/u.exec(
      path
    )?.groups;
  return query?.name === undefined
    ? undefined
    : ok(
        records.filter(
          (record) =>
            record.name === decodeURIComponent(query.name as string) &&
            (query.type === undefined || record.type === query.type)
        )
      );
};

/** One DNS record by id, or the records at one name. */
const dnsRoute = (
  records: Record<string, unknown>[],
  path: string,
  method: string
): Response | undefined =>
  byName(records, path) ?? oneRecord(records, path, method);

/** A stateful Cloudflare: list endpoints show what POSTs created. */
const fakeCloudflare = (
  options: {
    loseFirstCreate?: boolean;
    routingReady?: () => boolean;
    /** Answers first, before the fake's own routes. */
    route?: Route;
  } = {}
) => {
  const created: Record<string, Record<string, unknown>[]> = {
    dns: [],
    routes: [],
    subdomains: [],
    subscriptions: [],
  };
  const lost = new Set<string>();
  const posts: string[] = [];
  /** The body of each POST, by collection, as Cubby sent it. */
  const bodies: Record<string, Record<string, unknown>[]> = {};
  const routes: Route[] = options.route ? [options.route] : [];
  // fallow-ignore-next-line complexity -- the fake zone's routes, moved from service.test.ts
  stubCloudflare(...routes, (path, init) => {
    if (path === "/zones?name=example.com") {
      return ok([{ id: "zone-1", name: "example.com" }]);
    }
    if (path === "/zones/zone-1/email/routing") {
      return (options.routingReady?.() ?? true)
        ? ok({ enabled: true, status: "ready" })
        : ok({ enabled: true, status: "unconfigured" });
    }
    if (path.endsWith("/catch_all")) {
      return ok({ enabled: false });
    }
    const record = dnsRoute(created.dns ?? [], path, init?.method ?? "GET");
    if (record) {
      return record;
    }
    const kind = collection(path);
    if (!kind) {
      return;
    }
    const items = created[kind] ?? [];
    if (init?.method !== "POST") {
      return ok(items);
    }
    posts.push(kind);
    const body = JSON.parse(String(init.body)) as Record<string, unknown>;
    bodies[kind] = [...(bodies[kind] ?? []), body];
    const item = {
      ...body,
      content: body.content ?? "",
      id: `${kind}-${items.length + 1}`,
      tag: `${kind}-${items.length + 1}`,
    };
    items.push(item);
    if (options.loseFirstCreate && !lost.has(kind)) {
      // The resource exists remotely, but the response never reaches Cubby.
      lost.add(kind);
      return Response.json(
        {
          errors: [{ code: 10_000, message: "connection reset" }],
          success: false,
        },
        { status: 502 }
      );
    }
    return ok(item);
  });
  return { bodies, created, posts };
};

describe("domain provisioning resumability", () => {
  test("adopts resources created before an interruption instead of duplicating them", async () => {
    const { ctx, db, store } = await bootstrap();
    configureCloudflare(store, ctx.userId as string);
    const cloudflare = fakeCloudflare({ loseFirstCreate: true });
    const request = {
      body: { apply: true, name: "mail.example.com" },
      method: "POST",
      resource: "domains",
    } as const;
    const first = await handleAdmin(store, cloudflareEnv, ctx, request, db);
    expect(first.status).toBe(503);
    const failed = store.findDomain("mail.example.com").unwrap();
    expect(failed.status).toBe("routed");
    expect(failed.lastError).toContain("connection reset");
    expect(failed.stepResults["sending-subdomain"]).toMatchObject({
      at: expect.any(Number),
      error: expect.stringContaining("connection reset"),
      ok: false,
    });
    let response = first;
    for (let run = 0; run < 5 && response.status !== 200; run += 1) {
      response = await handleAdmin(store, cloudflareEnv, ctx, request, db);
    }
    expect(response).toMatchObject({
      body: { domain: { status: "ready" } },
      status: 200,
    });
    // dns holds the placeholder; routes, the jmap, autoconfig, carddav and caldav routes.
    for (const [kind, count] of [
      ["subdomains", 1],
      ["subscriptions", 1],
      ["dns", 1],
      ["routes", 4],
    ] as const) {
      expect(cloudflare.created[kind], kind).toHaveLength(count);
      expect(
        cloudflare.posts.filter((post) => post === kind),
        kind
      ).toHaveLength(count);
    }
    const ready = store.findDomain("mail.example.com").unwrap();
    expect(ready).toMatchObject({
      eventSubscriptionId: "subscriptions-1",
      sendingSubdomainId: "subdomains-1",
    });
    // No SRV record for JMAP or CardDAV: Cloudflare would rewrite its proxied target (ADR 0062).
    expect(cloudflare.bodies.dns?.some((body) => body.type === "SRV")).toBe(
      false
    );
    expect(ready.createdRecords).toEqual([
      expect.objectContaining({
        id: "routes-1",
        name: "mail.example.com/.well-known/jmap*",
        type: "WORKER_ROUTE",
      }),
      expect.objectContaining({
        id: "routes-2",
        name: "mail.example.com/.well-known/autoconfig/*",
        type: "WORKER_ROUTE",
      }),
      expect.objectContaining({
        id: "routes-3",
        name: "mail.example.com/.well-known/carddav*",
        type: "WORKER_ROUTE",
      }),
      expect.objectContaining({
        id: "routes-4",
        name: "mail.example.com/.well-known/caldav*",
        type: "WORKER_ROUTE",
      }),
      expect.objectContaining({ id: "dns-1", type: "AAAA" }),
    ]);
  });

  test("publishes the IMAP and submission SRV records only while each is on, and a rerun adds one turned on later", async () => {
    const { ctx, db, store } = await bootstrap();
    configureCloudflare(store, ctx.userId as string);
    const userId = ctx.userId as string;
    store.setSetting("smtp.enabled", true, userId);
    store.setSetting("mail.host", "imap.example.net", userId);
    const cloudflare = fakeCloudflare();
    const request: AdminRequest = {
      body: { apply: true, name: "mail.example.com" },
      method: "POST",
      resource: "domains",
    };
    const srvNames = () =>
      store
        .findDomain("mail.example.com")
        .unwrap()
        .createdRecords.filter(
          (record) => (record as { type?: unknown }).type === "SRV"
        )
        .map((record) => (record as { name?: unknown }).name);
    expect(
      await handleAdmin(store, cloudflareEnv, ctx, request, db)
    ).toMatchObject({ body: { domain: { status: "ready" } }, status: 200 });
    expect(srvNames()).toEqual(["_submissions._tcp.mail.example.com"]);
    // Cloudflare takes an SRV record's fields in `data` only, and refuses a `content` string.
    expect(cloudflare.bodies.dns?.[0]).toEqual({
      data: { port: 465, priority: 0, target: "imap.example.net", weight: 1 },
      name: "_submissions._tcp.mail.example.com",
      type: "SRV",
    });
    const check = (): Promise<unknown> =>
      handleAdmin(
        store,
        cloudflareEnv,
        ctx,
        {
          action: "check",
          id: store.findDomain("mail.example.com").unwrap().id,
          method: "POST",
          resource: "domains",
        },
        db
      ).then((response) => response.body);
    expect(await check()).toMatchObject({ warnings: [] });
    // IMAP turned on after the Domain is ready: doctor's check names the missing record, and a
    // rerun of --apply publishes it without touching the rest.
    store.setSetting("imap.enabled", true, userId);
    expect(await check()).toMatchObject({
      warnings: [
        "_imaps._tcp.mail.example.com (SRV) is not published; rerun domain add --apply",
      ],
    });
    // The dry run of a ready Domain lists only what the apply would create.
    const dryRun = await handleAdmin(
      store,
      cloudflareEnv,
      ctx,
      { ...request, body: { apply: false, name: "mail.example.com" } },
      db
    );
    expect(
      (dryRun.body as { plan: { create: { name: string }[] } }).plan.create.map(
        (planned) => planned.name
      )
    ).toEqual(["_imaps._tcp.mail.example.com"]);
    const posts = cloudflare.posts.length;
    expect(
      await handleAdmin(store, cloudflareEnv, ctx, request, db)
    ).toMatchObject({ body: { domain: { status: "ready" } }, status: 200 });
    expect(cloudflare.posts.slice(posts)).toEqual(["dns"]);
    expect(cloudflare.bodies.dns?.at(-1)).toEqual({
      data: { port: 993, priority: 0, target: "imap.example.net", weight: 1 },
      name: "_imaps._tcp.mail.example.com",
      type: "SRV",
    });
    expect(srvNames()).toEqual([
      "_submissions._tcp.mail.example.com",
      "_imaps._tcp.mail.example.com",
    ]);
    expect(await check()).toMatchObject({ warnings: [] });
    // A recorded record deleted from the zone is listed again, as the apply recreates it.
    const imaps = cloudflare.created.dns?.find(
      (item) => item.name === "_imaps._tcp.mail.example.com"
    ) as Record<string, unknown>;
    cloudflare.created.dns?.splice(cloudflare.created.dns.indexOf(imaps), 1);
    const afterDelete = await handleAdmin(
      store,
      cloudflareEnv,
      ctx,
      { ...request, body: { apply: false, name: "mail.example.com" } },
      db
    );
    expect(
      (
        afterDelete.body as { plan: { create: { name: string }[] } }
      ).plan.create.map((planned) => planned.name)
    ).toEqual(["_imaps._tcp.mail.example.com"]);
    const before = cloudflare.posts.length;
    expect(
      await handleAdmin(store, cloudflareEnv, ctx, request, db)
    ).toMatchObject({ body: { domain: { status: "ready" } }, status: 200 });
    expect(cloudflare.posts.slice(before)).toEqual(["dns"]);
    expect(srvNames()).toContain("_imaps._tcp.mail.example.com");
    expect(await check()).toMatchObject({ warnings: [] });
    // A mail host changed after publishing is reported, not rewritten.
    store.setSetting("mail.host", "mx.example.net", userId);
    expect(await check()).toMatchObject({
      warnings: [
        "_imaps._tcp.mail.example.com points at imap.example.net, not mx.example.net; edit its target in the Cloudflare dashboard",
        "_submissions._tcp.mail.example.com points at imap.example.net, not mx.example.net; edit its target in the Cloudflare dashboard",
      ],
    });
  });

  test("publishes no IMAP or submission SRV record while mail.host is unset, whatever the switches", async () => {
    const { ctx, db, store } = await bootstrap();
    configureCloudflare(store, ctx.userId as string);
    // The switches also gate the bridge, so a bridge-only deployment has them on (ADR 0045).
    store.setSetting("imap.enabled", true, ctx.userId as string);
    store.setSetting("smtp.enabled", true, ctx.userId as string);
    const cloudflare = fakeCloudflare();
    expect(
      await handleAdmin(
        store,
        cloudflareEnv,
        ctx,
        {
          body: { apply: true, name: "mail.example.com" },
          method: "POST",
          resource: "domains",
        },
        db
      )
    ).toMatchObject({ body: { domain: { status: "ready" } }, status: 200 });
    expect(cloudflare.bodies.dns?.some((body) => body.type === "SRV")).toBe(
      false
    );
  });

  test("reports disabled Email Sending as a dashboard action and records it", async () => {
    const { ctx, db, store } = await bootstrap();
    configureCloudflare(store, ctx.userId as string);
    stubCloudflare((path, init) => {
      if (path === "/zones?name=example.com") {
        return ok([{ id: "zone-1", name: "example.com" }]);
      }
      if (path === "/zones/zone-1/email/routing") {
        return ok({ enabled: true, status: "ready" });
      }
      if (path.endsWith("/catch_all")) {
        return ok({ enabled: false });
      }
      if (
        path === "/zones/zone-1/email/sending/subdomains" &&
        init?.method === "POST"
      ) {
        return Response.json(
          { errors: [{ code: 2036, message: "not enabled" }], success: false },
          { status: 403 }
        );
      }
    });
    const response = await handleAdmin(
      store,
      cloudflareEnv,
      ctx,
      {
        body: { apply: true, name: "mail.example.com" },
        method: "POST",
        resource: "domains",
      },
      db
    );
    expect(response).toMatchObject({
      body: { code: "emailSendingDisabled" },
      status: 409,
    });
    expect(store.findDomain("mail.example.com").unwrap().lastError).toContain(
      "enable Email Sending in the dashboard"
    );
  });

  test("pushes settings to every Account on the Domain when it becomes ready or degrades", async () => {
    const { ctx, db, result, store } = await bootstrap();
    configureCloudflare(store, ctx.userId as string);
    fakeCloudflare();
    db.run("DELETE FROM do_outbox");
    const applied = await handleAdmin(
      store,
      cloudflareEnv,
      ctx,
      {
        action: "add",
        id: result.domain.id,
        method: "POST",
        resource: "domains",
      },
      db
    );
    expect(applied).toMatchObject({
      body: { domain: { status: "ready" } },
      status: 200,
    });
    expect(settingsSnapshot(store, result.account.id)?.sendingDomains).toEqual([
      "example.com",
    ]);
    expect(pendingEffects(db)).toEqual([
      expect.objectContaining({
        accountId: result.account.id,
        kind: "settings",
      }),
    ]);
    db.run("DELETE FROM do_outbox");
    stubCloudflare((path) =>
      path === "/zones/zone-1/email/routing"
        ? ok({ enabled: false, status: "unconfigured" })
        : undefined
    );
    const checked = await handleAdmin(
      store,
      cloudflareEnv,
      ctx,
      {
        action: "check",
        id: result.domain.id,
        method: "POST",
        resource: "domains",
      },
      db
    );
    expect(checked).toMatchObject({ body: { status: "degraded" } });
    expect(pendingEffects(db)).toHaveLength(1);
    expect(settingsSnapshot(store, result.account.id)?.sendingDomains).toEqual(
      []
    );
  });

  test("polls routing once per apply and lets the alarm continue for up to 10 minutes", async () => {
    const { ctx, db, store } = await bootstrap();
    configureCloudflare(store, ctx.userId as string);
    let ready = false;
    const cloudflare = fakeCloudflare({ routingReady: () => ready });
    const added = await handleAdmin(
      store,
      cloudflareEnv,
      ctx,
      {
        body: { apply: true, name: "mail.example.com" },
        method: "POST",
        resource: "domains",
      },
      db
    );
    expect(added).toMatchObject({ body: { resume: true }, status: 202 });
    const waiting = store.findDomain("mail.example.com").unwrap();
    expect(waiting.stepResults["routing-wait"]).toMatchObject({ ok: true });
    const now = Date.now();
    expect(
      await continueRouting(store, cloudflareEnv, ctx, waiting, db, now)
    ).toBe(true);
    ready = true;
    expect(
      await continueRouting(store, cloudflareEnv, ctx, waiting, db, now)
    ).toBe(false);
    expect(store.findDomain("mail.example.com").unwrap().status).toBe("ready");
    expect(cloudflare.posts).toContain("routes");
  });

  test("records a routing timeout once after 10 minutes and stops polling", async () => {
    const { ctx, db, store } = await bootstrap();
    configureCloudflare(store, ctx.userId as string);
    fakeCloudflare({ routingReady: () => false });
    await handleAdmin(
      store,
      cloudflareEnv,
      ctx,
      {
        body: { apply: true, name: "mail.example.com" },
        method: "POST",
        resource: "domains",
      },
      db
    );
    const waiting = store.findDomain("mail.example.com").unwrap();
    const later = Date.now() + 11 * 60_000;
    expect(
      await continueRouting(store, cloudflareEnv, ctx, waiting, db, later)
    ).toBe(false);
    const timedOut = store.findDomain("mail.example.com").unwrap();
    expect(timedOut).toMatchObject({
      lastError: expect.stringContaining("within 10 minutes"),
      status: "routing",
    });
    const audits = store.listAudit({ resourceType: "domains" }).length;
    await continueRouting(store, cloudflareEnv, ctx, timedOut, db, later);
    expect(store.listAudit({ resourceType: "domains" })).toHaveLength(audits);
  });
});

const PLACEHOLDER = {
  comment: "cubby[cubby]: .well-known/jmap placeholder",
  content: "100::",
  name: "mail.example.com",
  proxied: true,
  ttl: 1,
  type: "AAAA",
};

/**
 * `mail.example.com` applied against the fake, whose own records at the name are `existing` beside
 * the ones Cubby creates, and whose records at `*.example.com` are `wildcard`.
 */
const placeholderDomain = async (
  existing: Record<string, unknown>[] = [],
  options: { wildcard?: Record<string, unknown>[]; workerName?: string } = {}
) => {
  const state = await bootstrap();
  configureCloudflare(state.store, state.ctx.userId as string);
  if (options.workerName) {
    state.store.setSetting(
      "cloudflare.workerName",
      options.workerName,
      state.ctx.userId as string
    );
  }
  const cloudflare: ReturnType<typeof fakeCloudflare> = fakeCloudflare({
    route: (path) => {
      if (path === "/zones/zone-1/dns_records?name=*.example.com") {
        return ok(options.wildcard ?? []);
      }
      return path === "/zones/zone-1/dns_records?name=mail.example.com"
        ? ok([
            ...existing,
            ...(cloudflare.created.dns ?? []).filter(
              (record) => record.name === "mail.example.com"
            ),
          ])
        : undefined;
    },
  });
  const domainRequest = (action?: "check" | "remove"): AdminRequest =>
    action
      ? {
          action,
          id: state.store.findDomain("mail.example.com").unwrap().id,
          method: "POST",
          resource: "domains",
        }
      : {
          body: { apply: true, name: "mail.example.com" },
          method: "POST",
          resource: "domains",
        };
  const added = await handleAdmin(
    state.store,
    cloudflareEnv,
    state.ctx,
    domainRequest(),
    state.db
  );
  const send = (action?: "check" | "remove") =>
    handleAdmin(
      state.store,
      cloudflareEnv,
      state.ctx,
      domainRequest(action),
      state.db
    );
  return { ...state, added, cloudflare, send };
};

/** Plans, or applies, the apex Domain. */
const apexRequest = (apply: boolean): AdminRequest => ({
  body: apply ? { apply, name: "example.com" } : { name: "example.com" },
  method: "POST",
  resource: "domains",
});

describe("records Cloudflare made on the Domain's own name", () => {
  const sendingRecords = [
    {
      content: "cf-bounce.mx.cloudflare.net",
      id: "bounce-mx",
      name: "cf-bounce.example.com",
      type: "MX",
    },
    {
      content: '"v=spf1 include:_spf.mx.cloudflare.net ~all"',
      id: "bounce-spf",
      name: "cf-bounce.example.com",
      type: "TXT",
    },
    {
      content: '"v=DKIM1; h=sha256; k=rsa; p=key"',
      id: "dkim",
      name: "cf2024-1._domainkey.example.com",
      type: "TXT",
    },
  ];

  test("adopts Email Routing's SPF and Email Sending's records, leaves DMARC alone, and applies", async () => {
    const { ctx, db, store } = await bootstrap();
    configureCloudflare(store, ctx.userId as string);
    const cloudflare = fakeCloudflare();
    cloudflare.created.dns?.push(
      {
        content: '"v=spf1 include:_spf.mx.cloudflare.net ~all"',
        id: "spf",
        name: "example.com",
        type: "TXT",
      },
      {
        content: '"v=DMARC1; p=reject"',
        id: "dmarc",
        name: "_dmarc.example.com",
        type: "TXT",
      },
      ...sendingRecords
    );
    cloudflare.created.subdomains?.push({
      dkim_selector: "cf-bounce",
      enabled: true,
      name: "Example.com",
      return_path_domain: "cf-bounce.example.com",
      tag: "sending-1",
    });
    const planned = await handleAdmin(
      store,
      cloudflareEnv,
      ctx,
      apexRequest(false),
      db
    );
    expect(planned).toMatchObject({
      body: { plan: { conflicts: [], warnings: [] } },
    });
    let response = await handleAdmin(
      store,
      cloudflareEnv,
      ctx,
      apexRequest(true),
      db
    );
    for (let run = 0; run < 5 && response.status !== 200; run += 1) {
      response = await handleAdmin(
        store,
        cloudflareEnv,
        ctx,
        apexRequest(true),
        db
      );
    }
    expect(response).toMatchObject({
      body: { domain: { status: "ready" } },
      status: 200,
    });
    expect(cloudflare.posts).not.toContain("subdomains");
    expect(store.findDomain("example.com").unwrap().sendingSubdomainId).toBe(
      "sending-1"
    );
  });

  test("an SPF without Email Routing's include warns; Email Sending's names with no sending subdomain for the Domain conflict", async () => {
    const { ctx, db, store } = await bootstrap();
    configureCloudflare(store, ctx.userId as string);
    const cloudflare = fakeCloudflare();
    cloudflare.created.dns?.push({
      content: '"v=spf1 include:_spf.google.com -all"',
      id: "spf",
      name: "example.com",
      type: "TXT",
    });
    cloudflare.created.subdomains?.push({
      name: "mail.example.com",
      tag: "sending-other",
    });
    const planned = await handleAdmin(
      store,
      cloudflareEnv,
      ctx,
      apexRequest(false),
      db
    );
    expect(planned).toMatchObject({
      body: {
        plan: {
          conflicts: [],
          warnings: [
            expect.stringContaining(
              "does not include Email Routing's _spf.mx.cloudflare.net"
            ),
          ],
        },
      },
    });
    cloudflare.created.dns?.push(...sendingRecords);
    const reason = "a reserved Email Sending record already exists";
    const refused = await handleAdmin(
      store,
      cloudflareEnv,
      ctx,
      apexRequest(true),
      db
    );
    expect(refused).toMatchObject({
      body: {
        code: "domainConflicts",
        details: [
          { id: "bounce-mx", reason },
          { id: "bounce-spf", reason },
          { id: "dkim", reason },
        ],
      },
      status: 422,
    });
  });
});

describe("the .well-known/jmap placeholder record", () => {
  test("is planned, created proxied with the Worker's comment, and recorded when the name has no address", async () => {
    const { added, cloudflare, store } = await placeholderDomain();
    expect(added).toMatchObject({
      body: {
        domain: { status: "ready" },
        plan: {
          create: expect.arrayContaining([
            { content: "100::", name: "mail.example.com", type: "AAAA" },
          ]),
        },
      },
      status: 200,
    });
    expect(cloudflare.bodies.dns).toContainEqual(PLACEHOLDER);
    const domain = store.findDomain("mail.example.com").unwrap();
    const placeholder = expect.objectContaining({ id: "dns-1", type: "AAAA" });
    expect(domain.createdRecords).toContainEqual(placeholder);
    expect(domain.stepResults.discovery).toMatchObject({
      detail: { records: expect.arrayContaining([placeholder]) },
      ok: true,
    });
  });

  test.each(["A", "AAAA", "CNAME"])(
    "is neither planned nor created beside an existing %s record",
    async (type) => {
      const { added, cloudflare, store } = await placeholderDomain([
        {
          content: type === "CNAME" ? "site.example.net" : "192.0.2.1",
          id: "site",
          name: "mail.example.com",
          proxied: true,
          type,
        },
      ]);
      expect(added).toMatchObject({
        body: { domain: { status: "ready" } },
        status: 200,
      });
      const { create } = (
        added.body as { plan: { create: { type: string }[] } }
      ).plan;
      expect(create.map((record) => record.type)).toEqual([
        "WORKER_ROUTE",
        "WORKER_ROUTE",
        "WORKER_ROUTE",
        "WORKER_ROUTE",
      ]);
      expect(cloudflare.bodies.dns).toBeUndefined();
      expect(
        store
          .findDomain("mail.example.com")
          .unwrap()
          .createdRecords.some(
            (record) => (record as { type?: unknown } | null)?.type === "AAAA"
          )
      ).toBe(false);
    }
  );

  test("check warns about a missing or changed placeholder and never records it as drift", async () => {
    const { cloudflare, send } = await placeholderDomain();
    expect(await send("check")).toMatchObject({
      body: { lastError: null, status: "ready", warnings: [] },
    });
    const record = cloudflare.created.dns?.find(
      (item) => item.type === "AAAA"
    ) as Record<string, unknown>;
    record.proxied = false;
    expect(await send("check")).toMatchObject({
      body: {
        lastError: null,
        status: "ready",
        warnings: [
          "The .well-known/jmap placeholder record for mail.example.com is changed: no longer proxied; rerun domain add --apply",
        ],
      },
    });
    cloudflare.created.dns?.splice(cloudflare.created.dns.indexOf(record), 1);
    expect(await send("check")).toMatchObject({
      body: {
        lastError: null,
        status: "ready",
        warnings: [
          "The .well-known/jmap placeholder record for mail.example.com is missing; rerun domain add --apply",
        ],
      },
    });
  });

  test("a Domain whose placeholder is missing stays ready and keeps sending", async () => {
    const { ctx, db, result, store } = await bootstrap();
    configureCloudflare(store, ctx.userId as string);
    const cloudflare = fakeCloudflare({
      route: (path) =>
        path === "/zones/zone-1/email/routing/rules/catch_all"
          ? ok({
              actions: [{ type: "worker", value: ["cubby"] }],
              enabled: true,
            })
          : undefined,
    });
    const domainRequest = (action: "add" | "check"): AdminRequest => ({
      action,
      id: result.domain.id,
      method: "POST",
      resource: "domains",
    });
    expect(
      await handleAdmin(store, cloudflareEnv, ctx, domainRequest("add"), db)
    ).toMatchObject({ body: { domain: { status: "ready" } }, status: 200 });
    const placeholder = cloudflare.created.dns?.find(
      (item) => item.type === "AAAA"
    );
    expect(placeholder).toMatchObject({ name: "example.com" });
    cloudflare.created.dns?.splice(
      cloudflare.created.dns.indexOf(placeholder as Record<string, unknown>),
      1
    );
    db.run("DELETE FROM do_outbox");
    const checked = await handleAdmin(
      store,
      cloudflareEnv,
      ctx,
      domainRequest("check"),
      db
    );
    expect(checked).toMatchObject({
      body: {
        lastError: null,
        status: "ready",
        warnings: [expect.stringContaining("is missing")],
      },
      status: 200,
    });
    expect(pendingEffects(db)).toEqual([]);
    expect(store.findDomain("example.com").unwrap().status).toBe("ready");
    expect(settingsSnapshot(store, result.account.id)?.sendingDomains).toEqual([
      "example.com",
    ]);
  });

  test("check warns when an address record now sits beside the placeholder", async () => {
    const { cloudflare, send } = await placeholderDomain();
    cloudflare.created.dns?.push({
      content: "192.0.2.1",
      id: "site",
      name: "mail.example.com",
      type: "A",
    });
    expect(await send("check")).toMatchObject({
      body: {
        lastError: null,
        status: "ready",
        warnings: [
          "mail.example.com now has its own A 192.0.2.1 beside the .well-known/jmap placeholder AAAA 100::; delete the placeholder (record dns-1) so its traffic is not split",
        ],
      },
    });
  });

  test("a rerun of --apply recreates a deleted placeholder and records the new one", async () => {
    const { cloudflare, send, store } = await placeholderDomain();
    const record = cloudflare.created.dns?.find(
      (item) => item.type === "AAAA"
    ) as Record<string, unknown>;
    cloudflare.created.dns?.splice(cloudflare.created.dns.indexOf(record), 1);
    expect(await send()).toMatchObject({
      body: { domain: { status: "ready" } },
      status: 200,
    });
    expect(cloudflare.bodies.dns?.map((body) => body.type)).toEqual([
      "AAAA",
      "AAAA",
    ]);
    const placeholders = store
      .findDomain("mail.example.com")
      .unwrap()
      .createdRecords.filter(
        (item) => (item as { type?: unknown } | null)?.type === "AAAA"
      );
    expect(placeholders).toEqual([
      expect.objectContaining({ id: "dns-1", type: "AAAA" }),
    ]);
    expect(cloudflare.created.dns?.at(-1)).toMatchObject({ id: "dns-1" });
    expect(await send("check")).toMatchObject({ body: { warnings: [] } });
  });

  test("a rerun of --apply drops the entry of a placeholder that is no longer Cubby's", async () => {
    const { cloudflare, send, store } = await placeholderDomain();
    const record = cloudflare.created.dns?.find(
      (item) => item.type === "AAAA"
    ) as Record<string, unknown>;
    // The owner turned it into their site's record: it is theirs now, and stays.
    record.comment = "website";
    record.content = "2001:db8::1";
    expect(await send()).toMatchObject({ status: 200 });
    expect(cloudflare.bodies.dns?.map((body) => body.type)).toEqual(["AAAA"]);
    expect(cloudflare.created.dns).toContain(record);
    expect(
      store
        .findDomain("mail.example.com")
        .unwrap()
        .createdRecords.some(
          (item) => (item as { type?: unknown } | null)?.type === "AAAA"
        )
    ).toBe(false);
    expect(await send("check")).toMatchObject({ body: { warnings: [] } });
  });

  test("a wildcard address one label up counts as the name's address only while the name has no record", async () => {
    const wildcard = [
      {
        content: "192.0.2.1",
        id: "site",
        name: "*.example.com",
        proxied: true,
        type: "A",
      },
    ];
    const covered = await placeholderDomain([], { wildcard });
    expect(
      (
        covered.added.body as { plan: { create: { type: string }[] } }
      ).plan.create.map((record) => record.type)
    ).toEqual(["WORKER_ROUTE", "WORKER_ROUTE", "WORKER_ROUTE", "WORKER_ROUTE"]);
    expect(covered.cloudflare.bodies.dns).toBeUndefined();
    // A record of its own at the name, of any type, means the wildcard no longer answers for it.
    const own = await placeholderDomain(
      [
        {
          content: "route1.mx.cloudflare.net",
          id: "mx",
          name: "mail.example.com",
          type: "MX",
        },
      ],
      { wildcard }
    );
    expect(own.cloudflare.bodies.dns?.map((body) => body.type)).toEqual([
      "AAAA",
    ]);
  });

  test("the placeholder comment stays within 100 characters and is still adopted for a long Worker name", async () => {
    const workerName = "w".repeat(63);
    const { cloudflare, send, store } = await placeholderDomain([], {
      workerName,
    });
    const body = cloudflare.bodies.dns?.find((item) => item.type === "AAAA");
    expect(String(body?.comment)).toHaveLength(100);
    expect(String(body?.comment).startsWith(`cubby[${workerName}]: `)).toBe(
      true
    );
    expect(await send()).toMatchObject({ status: 200 });
    expect(await send("check")).toMatchObject({ body: { warnings: [] } });
    expect(
      cloudflare.bodies.dns?.filter((item) => item.type === "AAAA")
    ).toHaveLength(1);
    expect(
      store
        .findDomain("mail.example.com")
        .unwrap()
        .createdRecords.filter(
          (item) => (item as { type?: unknown } | null)?.type === "AAAA"
        )
    ).toEqual([expect.objectContaining({ id: "dns-1" })]);
  });

  test("domain remove deletes the placeholder only while Cubby still owns it", async () => {
    const owned = await placeholderDomain();
    expect(await owned.send("remove")).toMatchObject({ status: 200 });
    expect(owned.cloudflare.created.dns).toEqual([]);

    const taken = await placeholderDomain();
    const record = taken.cloudflare.created.dns?.find(
      (item) => item.type === "AAAA"
    ) as Record<string, unknown>;
    // The owner turned it into their own record: it is theirs now.
    record.comment = "website";
    record.content = "2001:db8::1";
    expect(await taken.send("remove")).toMatchObject({ status: 200 });
    expect(taken.cloudflare.created.dns).toEqual([record]);
  });

  test("a Domain made ready without one gets it on its next apply, and a rerun adds no other", async () => {
    const { cloudflare, send, store } = await placeholderDomain();
    const domain = store.findDomain("mail.example.com").unwrap();
    store
      .setDomainCreatedRecords(
        domain.id,
        domain.createdRecords.filter(
          (record) => (record as { type?: unknown } | null)?.type !== "AAAA"
        )
      )
      .unwrap();
    cloudflare.created.dns?.splice(0);
    expect(await send()).toMatchObject({
      body: { domain: { status: "ready" } },
      status: 200,
    });
    expect(await send()).toMatchObject({ status: 200 });
    expect(cloudflare.bodies.dns?.map((body) => body.type)).toEqual([
      "AAAA",
      "AAAA",
    ]);
    const ready = store.findDomain("mail.example.com").unwrap();
    expect(ready.createdRecords).toContainEqual(
      expect.objectContaining({ id: "dns-1", type: "AAAA" })
    );
    expect(ready.stepResults.discovery).toMatchObject({
      detail: {
        records: expect.arrayContaining([
          expect.objectContaining({ type: "AAAA" }),
        ]),
      },
    });
  });
});

interface FakeRule {
  id: string;
  name: string;
  enabled: boolean;
  matchers: { type: string; field?: string; value?: string }[];
  actions: { type: string; value?: string[] }[];
}

const workerRule = (id: string, address: string, name: string): FakeRule => ({
  actions: [{ type: "worker", value: ["cubby"] }],
  enabled: true,
  id,
  matchers: [{ field: "to", type: "literal", value: address }],
  name,
});

/**
 * The zone's Email Routing rules for the fake: listed in pages, created, updated and deleted. Rule
 * creation past `limit` is refused as Cloudflare's cap would be.
 */
const routingRules = (
  options: { rules?: FakeRule[]; subaddressing?: boolean; limit?: number } = {}
) => {
  const rules = [...(options.rules ?? [])];
  /** `onList` runs once, as the next rule list is answered: another write landing mid-sync. */
  const hooks: { onList?: () => void } = {};
  /**
   * Rules another writer creates just ahead of ours, by address: each lands as the create for its
   * address is answered with Cloudflare's duplicate refusal.
   */
  const raced = new Map<string, FakeRule>();
  /** Every request the fake answers, since this route sees each one first. */
  const calls: { body: unknown; method: string; path: string }[] = [];
  let next = 1;
  /** GET, PUT and DELETE on one rule. */
  const oneRule = (
    path: string,
    method: string,
    init: RequestInit | undefined
  ): Response | undefined => {
    const id = /^\/zones\/zone-1\/email\/routing\/rules\/(?<id>[^/?]+)$/u.exec(
      path
    )?.groups?.id;
    if (!id) {
      return;
    }
    const index = rules.findIndex((rule) => rule.id === id);
    if (method === "DELETE") {
      if (index !== -1) {
        rules.splice(index, 1);
      }
      return ok({ id });
    }
    if (method === "PUT" && index !== -1) {
      const body = JSON.parse(String(init?.body)) as Omit<FakeRule, "id">;
      rules[index] = { ...body, id };
      return ok(rules[index]);
    }
  };
  const listPage = (path: string): Response | undefined => {
    const page =
      /^\/zones\/zone-1\/email\/routing\/rules\?page=(?<page>\d+)&per_page=(?<size>\d+)$/u.exec(
        path
      )?.groups;
    if (!page) {
      return;
    }
    const { onList } = hooks;
    delete hooks.onList;
    onList?.();
    const size = Number(page.size);
    const start = (Number(page.page) - 1) * size;
    return ok(rules.slice(start, start + size));
  };
  const createRule = (init: RequestInit | undefined): Response => {
    const body = JSON.parse(String(init?.body)) as Omit<FakeRule, "id">;
    const duplicate = raced.get(body.matchers[0]?.value ?? "");
    if (duplicate) {
      rules.push(duplicate);
      return Response.json(
        {
          errors: [{ code: 2014, message: "Duplicated Zone rule" }],
          success: false,
        },
        { status: 400 }
      );
    }
    if (rules.length >= (options.limit ?? Number.POSITIVE_INFINITY)) {
      return Response.json(
        {
          errors: [{ code: 2020, message: "rule limit reached" }],
          success: false,
        },
        { status: 400 }
      );
    }
    const rule = { ...body, id: `rule-${next}` };
    next += 1;
    rules.push(rule);
    return ok(rule);
  };
  const settings = {
    enabled: true,
    status: "ready",
    support_subaddress: options.subaddressing ?? true,
  };
  const record = (path: string, init: RequestInit | undefined): string => {
    const method = init?.method ?? "GET";
    calls.push({
      body: typeof init?.body === "string" ? JSON.parse(init.body) : null,
      method,
      path,
    });
    return method;
  };
  const route: Route = (path, init) => {
    const method = record(path, init);
    if (path === "/zones/zone-1/email/routing") {
      return ok(settings);
    }
    if (path === "/zones/zone-1/email/routing/rules" && method === "POST") {
      return createRule(init);
    }
    return listPage(path) ?? oneRule(path, method, init);
  };
  return { calls, hooks, raced, route, rules };
};

const ruleAddresses = (rules: FakeRule[]) =>
  rules.map((rule) => `${rule.name} -> ${rule.matchers[0]?.value}`).toSorted();

const touchesCatchAll = (calls: { path: string }[]) =>
  calls.some((call) => call.path.includes("catch_all"));

/** Drains the outbox the way the Directory does, running rule syncs through the service. */
const drainRouting = (
  db: ReturnType<typeof openNodeDb>,
  store: DirectoryStore
) =>
  drainOutbox(db, {
    forgetSharee: () => Promise.resolve(),
    leftShares: () => Promise.resolve(),
    newGrant: () => Promise.resolve(),
    removeIdentities: () => Promise.resolve(),
    revokeGrant: () => Promise.resolve(),
    routingRules: (domainId) =>
      syncDomainRouting(store, cloudflareEnv, domainId),
    settings: () => Promise.resolve(),
    startIdentity: () => Promise.resolve(),
  });

/** A ready `mail.example.com`, provisioned through the admin API against the fake. */
const subdomainReady = async (
  options: Parameters<typeof routingRules>[0] = {}
) => {
  const state = await bootstrap();
  configureCloudflare(state.store, state.ctx.userId as string);
  const zone = routingRules(options);
  fakeCloudflare({ route: zone.route });
  const added = await handleAdmin(
    state.store,
    cloudflareEnv,
    state.ctx,
    {
      body: { apply: true, name: "mail.example.com" },
      method: "POST",
      resource: "domains",
    },
    state.db
  );
  return { ...state, added, zone };
};

/** A hostname long enough that a 45-character local part takes an address past 90 characters. */
const LONG_HOST = "a-long-hostname-for-address-rules.example.com";

describe("subdomain Domains route by Address rules", () => {
  test("an apex Domain still sets the zone catch-all and never lists rules", async () => {
    const { ctx, db, result, store } = await bootstrap();
    configureCloudflare(store, ctx.userId as string);
    const zone = routingRules();
    fakeCloudflare({ route: zone.route });
    const applied = await handleAdmin(
      store,
      cloudflareEnv,
      ctx,
      {
        action: "add",
        id: result.domain.id,
        method: "POST",
        resource: "domains",
      },
      db
    );
    expect(applied).toMatchObject({
      body: {
        domain: { status: "ready" },
        plan: { routing: "catchAll", warnings: [] },
      },
      status: 200,
    });
    expect(
      zone.calls.filter((call) => call.path.includes("catch_all"))
    ).toEqual([
      expect.objectContaining({ method: "GET" }),
      expect.objectContaining({
        body: expect.objectContaining({ matchers: [{ type: "all" }] }),
        method: "PUT",
      }),
    ]);
    expect(
      zone.calls.some((call) => call.path.includes("/routing/rules?"))
    ).toBe(false);
    expect(
      store.findDomain("example.com").unwrap().stepResults["routing-ready"]
    ).toMatchObject({ detail: { wasConfigured: false } });
    // Address writes on the apex queue no rule sync.
    db.run("DELETE FROM do_outbox");
    await handleAdmin(
      store,
      cloudflareEnv,
      ctx,
      {
        body: { accountId: result.account.id, address: "more@example.com" },
        method: "POST",
        resource: "addresses",
      },
      db
    );
    expect(pendingEffects(db).map((row) => row.kind)).toEqual(["settings"]);
  });

  test("provisions by Address rules, warns that subaddressing is off, and never calls the catch-all endpoint", async () => {
    const { added, store, zone } = await subdomainReady({
      subaddressing: false,
    });
    expect(added).toMatchObject({
      body: {
        domain: { status: "ready" },
        plan: {
          catchAllTarget: null,
          conflicts: [],
          routing: "rules",
          subaddressing: false,
          warnings: [expect.stringContaining("subaddressing is off")],
        },
      },
      status: 200,
    });
    expect(touchesCatchAll(zone.calls)).toBe(false);
    const domain = store.findDomain("mail.example.com").unwrap();
    expect(domain.stepResults["routing-ready"]).toMatchObject({
      detail: { created: 0, routing: "rules" },
      ok: true,
    });
    expect(zone.rules).toEqual([]);
  });

  test("Address create, move and delete keep one owned rule per Address through the outbox", async () => {
    const { ctx, db, result, store, zone } = await subdomainReady();
    const foreign = workerRule("foreign-1", "info@example.com", "apex info");
    zone.rules.push(foreign);
    db.run("DELETE FROM do_outbox");
    const domainId = store.findDomain("mail.example.com").unwrap().id;
    for (const address of ["alice@mail.example.com", "bob@MAIL.example.com"]) {
      const created = await handleAdmin(
        store,
        cloudflareEnv,
        ctx,
        {
          body: { accountId: result.account.id, address },
          method: "POST",
          resource: "addresses",
        },
        db
      );
      expect(created.status).toBe(201);
    }
    // Two writes, one coalesced sync row for the Domain.
    expect(
      pendingEffects(db).filter((row) => row.kind === "routingRules")
    ).toEqual([expect.objectContaining({ domainId, kind: "routingRules" })]);
    expect(await drainRouting(db, store)).toBe(0);
    expect(ruleAddresses(zone.rules)).toEqual([
      "apex info -> info@example.com",
      "cubby[cubby]: alice@mail.example.com -> alice@mail.example.com",
      "cubby[cubby]: bob@mail.example.com -> bob@mail.example.com",
    ]);
    expect(
      zone.rules.find(
        (rule) => rule.name === "cubby[cubby]: alice@mail.example.com"
      )
    ).toMatchObject({
      actions: [{ type: "worker", value: ["cubby"] }],
      enabled: true,
      matchers: [
        { field: "to", type: "literal", value: "alice@mail.example.com" },
      ],
    });

    // A move keeps the Address, so it queues no sync.
    const shared = store
      .createSharedAccount({ displayName: "Team", name: "team" })
      .unwrap();
    const moved = await handleAdmin(
      store,
      cloudflareEnv,
      ctx,
      {
        action: "move",
        body: { accountId: shared.id },
        id: "bob@mail.example.com",
        method: "POST",
        resource: "addresses",
      },
      db
    );
    expect(moved.status).toBe(200);
    expect(pendingEffects(db).some((row) => row.kind === "routingRules")).toBe(
      false
    );

    const deleted = await handleAdmin(
      store,
      cloudflareEnv,
      ctx,
      {
        body: {},
        id: "alice@mail.example.com",
        method: "DELETE",
        resource: "addresses",
      },
      db
    );
    expect(deleted.status).toBe(200);
    await drainRouting(db, store);
    expect(ruleAddresses(zone.rules)).toEqual([
      "apex info -> info@example.com",
      "cubby[cubby]: bob@mail.example.com -> bob@mail.example.com",
    ]);
    expect(zone.rules).toContain(foreign);
    expect(touchesCatchAll(zone.calls)).toBe(false);
  });

  test("a User created on the Domain gets a rule; one past the limit or too long is refused", async () => {
    const { ctx, db, result, store, zone } = await subdomainReady();
    db.run("DELETE FROM do_outbox");
    const user = await handleAdmin(
      store,
      cloudflareEnv,
      ctx,
      {
        body: { address: "carol@mail.example.com", displayName: "Carol" },
        method: "POST",
        resource: "users",
      },
      db
    );
    expect(user.status).toBe(201);
    await drainRouting(db, store);
    expect(ruleAddresses(zone.rules)).toEqual([
      "cubby[cubby]: carol@mail.example.com -> carol@mail.example.com",
    ]);

    // A literal matcher takes 90 characters; a long hostname leaves less room for the local part.
    const long = store.addDomain(LONG_HOST, "zone-1").unwrap();
    for (const status of ["routing", "routed"] as const) {
      store
        .recordDomainStep(long.id, {
          detail:
            status === "routing" ? { subdomain: true } : { routing: "rules" },
          name: status === "routing" ? "enable-routing" : "routing-ready",
          status,
        })
        .unwrap();
    }
    const tooLong = await handleAdmin(
      store,
      cloudflareEnv,
      ctx,
      {
        body: {
          accountId: result.account.id,
          address: `${"x".repeat(45)}@${LONG_HOST}`,
        },
        method: "POST",
        resource: "addresses",
      },
      db
    );
    expect(tooLong).toMatchObject({
      body: { code: "routingAddressTooLong" },
      status: 422,
    });
    const fits = await handleAdmin(
      store,
      cloudflareEnv,
      ctx,
      {
        body: {
          accountId: result.account.id,
          address: `${"x".repeat(44)}@${LONG_HOST}`,
        },
        method: "POST",
        resource: "addresses",
      },
      db
    );
    expect(fits.status).toBe(201);

    for (let index = 1; index < 200; index += 1) {
      store
        .addAddress(`user${index}@mail.example.com`, result.account.id)
        .unwrap();
    }
    for (const request of [
      {
        body: {
          accountId: result.account.id,
          address: "late@mail.example.com",
        },
        resource: "addresses",
      },
      { body: { address: "late@mail.example.com" }, resource: "users" },
    ]) {
      const refused = await handleAdmin(
        store,
        cloudflareEnv,
        ctx,
        { ...request, method: "POST" },
        db
      );
      expect(refused).toMatchObject({
        body: { code: "routingRuleLimit" },
        status: 409,
      });
    }
    expect(store.getAddress("late@mail.example.com").isErr()).toBe(true);
  });

  test("a sync Cloudflare refuses fails the outbox row, which retries", async () => {
    const { ctx, db, result, store, zone } = await subdomainReady({ limit: 0 });
    db.run("DELETE FROM do_outbox");
    await handleAdmin(
      store,
      cloudflareEnv,
      ctx,
      {
        body: {
          accountId: result.account.id,
          address: "dave@mail.example.com",
        },
        method: "POST",
        resource: "addresses",
      },
      db
    );
    expect(await drainRouting(db, store)).toBe(1);
    expect(pendingEffects(db)).toEqual([
      expect.objectContaining({
        attempts: 1,
        kind: "routingRules",
        lastError: expect.stringContaining(
          "Cloudflare refused the routing rule for dave@mail.example.com"
        ),
      }),
    ]);
    expect(zone.rules).toEqual([]);
  });

  test("a create refused as a duplicate succeeds only on an identical Cubby rule", async () => {
    const { ctx, db, result, store, zone } = await subdomainReady();
    db.run("DELETE FROM do_outbox");
    const identical = workerRule(
      "raced-1",
      "dave@mail.example.com",
      "cubby[cubby]: dave@mail.example.com"
    );
    const foreign = workerRule(
      "raced-2",
      "erin@mail.example.com",
      "someone else's"
    );
    const otherWorker = {
      ...workerRule(
        "raced-3",
        "frank@mail.example.com",
        "cubby[cubby]: frank@mail.example.com"
      ),
      actions: [{ type: "worker", value: ["other"] }],
    };
    for (const rule of [identical, foreign, otherWorker]) {
      zone.raced.set(rule.matchers[0]?.value ?? "", rule);
    }
    store.addAddress("erin@mail.example.com", result.account.id).unwrap();
    store.addAddress("frank@mail.example.com", result.account.id).unwrap();
    await handleAdmin(
      store,
      cloudflareEnv,
      ctx,
      {
        body: {
          accountId: result.account.id,
          address: "dave@mail.example.com",
        },
        method: "POST",
        resource: "addresses",
      },
      db
    );
    expect(await drainRouting(db, store)).toBe(1);
    const [failed] = pendingEffects(db);
    expect(failed?.lastError).not.toContain("dave@mail.example.com");
    for (const address of ["erin@mail.example.com", "frank@mail.example.com"]) {
      expect(failed?.lastError).toContain(
        `Cloudflare refused the routing rule for ${address}: Cloudflare 2014`
      );
    }
    expect(zone.rules).toEqual(
      expect.arrayContaining([identical, foreign, otherWorker])
    );
  });

  test("check repairs missing, stale and broken owned rules, leaves foreign ones, and degrades on a foreign rule for an Address", async () => {
    const { ctx, db, result, store, zone } = await subdomainReady();
    const domainId = store.findDomain("mail.example.com").unwrap().id;
    for (const local of ["erin", "frank", "gail"]) {
      store.addAddress(`${local}@mail.example.com`, result.account.id).unwrap();
    }
    const broken = {
      ...workerRule(
        "owned-2",
        "frank@mail.example.com",
        "cubby[cubby]: frank@mail.example.com"
      ),
      enabled: false,
    };
    const foreignOther = workerRule(
      "foreign-2",
      "sales@mail.example.com",
      "someone else's"
    );
    const foreignApex = workerRule(
      "foreign-3",
      "erin@example.com",
      "apex erin"
    );
    zone.rules.push(
      workerRule(
        "owned-1",
        "gone@mail.example.com",
        "cubby[cubby]: gone@mail.example.com"
      ),
      broken,
      workerRule(
        "owned-3",
        "gail@mail.example.com",
        "cubby[cubby]: gail@mail.example.com"
      ),
      workerRule(
        "owned-4",
        "gail@mail.example.com",
        "cubby[cubby]: gail@mail.example.com"
      ),
      foreignOther,
      foreignApex
    );
    const check = () =>
      handleAdmin(
        store,
        cloudflareEnv,
        ctx,
        { action: "check", id: domainId, method: "POST", resource: "domains" },
        db
      );
    expect(await check()).toMatchObject({
      body: { lastError: null, status: "ready" },
      status: 200,
    });
    expect(ruleAddresses(zone.rules)).toEqual([
      "apex erin -> erin@example.com",
      "cubby[cubby]: erin@mail.example.com -> erin@mail.example.com",
      "cubby[cubby]: frank@mail.example.com -> frank@mail.example.com",
      "cubby[cubby]: gail@mail.example.com -> gail@mail.example.com",
      "someone else's -> sales@mail.example.com",
    ]);
    expect(zone.rules.find((rule) => rule.id === "owned-2")).toMatchObject({
      enabled: true,
    });
    expect(zone.rules).toContain(foreignOther);
    expect(zone.rules).toContain(foreignApex);

    // A foreign rule now routes one of the Addresses: reported as drift, never edited.
    const hijack = workerRule(
      "foreign-4",
      "erin@mail.example.com",
      "manual erin"
    );
    zone.rules.push(hijack);
    expect(await check()).toMatchObject({
      body: {
        lastError: expect.stringContaining(
          "erin@mail.example.com is routed by a rule Cubby did not create"
        ),
        status: "degraded",
      },
    });
    expect(zone.rules).toContain(hijack);
    expect(touchesCatchAll(zone.calls)).toBe(false);
  });

  test("owns only rules whose name, matcher and action all name this Worker; never touches the rest", async () => {
    const { ctx, db, result, store, zone } = await subdomainReady();
    const domainId = store.findDomain("mail.example.com").unwrap().id;
    const staging = {
      ...workerRule(
        "staging-1",
        "old@mail.example.com",
        "cubby[cubby-staging]: old@mail.example.com"
      ),
      actions: [{ type: "worker", value: ["cubby-staging"] }],
    };
    // Named for this Worker, but pointing at another one: not ours to "repair".
    const misnamedTarget = {
      ...workerRule(
        "other-1",
        "stray@mail.example.com",
        "cubby[cubby]: stray@mail.example.com"
      ),
      actions: [{ type: "worker", value: ["someone-else"] }],
    };
    // Our name, but for another address than its matcher names.
    const wrongName = workerRule(
      "other-2",
      "spare@mail.example.com",
      "cubby[cubby]: else@mail.example.com"
    );
    const legacyLooking = workerRule(
      "hand-1",
      "hand@mail.example.com",
      "cubby: hand@mail.example.com"
    );
    const handMade = workerRule(
      "hand-2",
      "desk@mail.example.com",
      "front desk"
    );
    const foreign = [
      staging,
      misnamedTarget,
      wrongName,
      legacyLooking,
      handMade,
    ];
    zone.rules.push(...structuredClone(foreign));
    const writes = () =>
      zone.calls.filter(
        (call) => call.method !== "GET" && call.path.includes("/routing/rules")
      );
    const before = writes().length;
    const check = () =>
      handleAdmin(
        store,
        cloudflareEnv,
        ctx,
        { action: "check", id: domainId, method: "POST", resource: "domains" },
        db
      );
    // None is an Address: each is left exactly as it was, and the Domain stays ready.
    expect(await check()).toMatchObject({
      body: { lastError: null, status: "ready" },
    });
    expect(zone.rules).toEqual(foreign);

    // Addresses those rules match are conflicts, reported, never overwritten.
    store.addAddress("old@mail.example.com", result.account.id).unwrap();
    store.addAddress("stray@mail.example.com", result.account.id).unwrap();
    const drift = await check();
    expect(drift).toMatchObject({ body: { status: "degraded" } });
    const { lastError } = (drift as { body: { lastError: string } }).body;
    expect(lastError).toContain(
      "old@mail.example.com is routed by a rule Cubby did not create"
    );
    expect(lastError).toContain(
      "stray@mail.example.com is routed by a rule Cubby did not create"
    );
    expect(zone.rules).toEqual(foreign);
    expect(writes()).toHaveLength(before);
  });

  test("a rule another sync creates while check lists the rules is not deleted as stale", async () => {
    const { ctx, db, result, store, zone } = await subdomainReady();
    const domainId = store.findDomain("mail.example.com").unwrap().id;
    // While check lists the rules, an Address is created and its outbox sync makes its rule.
    zone.hooks.onList = () => {
      store.addAddress("new@mail.example.com", result.account.id).unwrap();
      zone.rules.push(
        workerRule(
          "owned-new",
          "new@mail.example.com",
          "cubby[cubby]: new@mail.example.com"
        )
      );
    };
    const checked = await handleAdmin(
      store,
      cloudflareEnv,
      ctx,
      { action: "check", id: domainId, method: "POST", resource: "domains" },
      db
    );
    expect(checked).toMatchObject({
      body: { lastError: null, status: "ready" },
    });
    expect(ruleAddresses(zone.rules)).toEqual([
      "cubby[cubby]: new@mail.example.com -> new@mail.example.com",
    ]);
    expect(
      zone.calls.some(
        (call) => call.method === "DELETE" && call.path.endsWith("/owned-new")
      )
    ).toBe(false);
  });

  test("apply queues one more sync with routed, covering an Address made while step 3 ran", async () => {
    const { db, result, store, zone } = await subdomainReady();
    const domainId = store.findDomain("mail.example.com").unwrap().id;
    expect(
      pendingEffects(db).filter((row) => row.kind === "routingRules")
    ).toEqual([expect.objectContaining({ domainId, kind: "routingRules" })]);
    // An Address written while step 3 synced, before routed was recorded, queued no sync of its own.
    store.addAddress("early@mail.example.com", result.account.id).unwrap();
    expect(await drainRouting(db, store)).toBe(0);
    expect(ruleAddresses(zone.rules)).toEqual([
      "cubby[cubby]: early@mail.example.com -> early@mail.example.com",
    ]);
  });

  test("plan reports a foreign rule on the hostname as a conflict but not a catch-all elsewhere", async () => {
    const { ctx, db, store } = await bootstrap();
    configureCloudflare(store, ctx.userId as string);
    const zone = routingRules({
      rules: [
        workerRule("foreign-1", "info@example.com", "apex info"),
        {
          ...workerRule("foreign-2", "old@mail.example.com", "old"),
          enabled: false,
        },
      ],
    });
    fakeCloudflare({ route: zone.route });
    const request = {
      body: { apply: true, name: "mail.example.com" },
      method: "POST",
      resource: "domains",
    } as const;
    // The apex rule and a disabled rule on the hostname are no conflict.
    const planned = await handleAdmin(
      store,
      cloudflareEnv,
      ctx,
      {
        ...request,
        body: { name: "mail.example.com" },
      },
      db
    );
    expect(planned).toMatchObject({
      body: { plan: { conflicts: [], routing: "rules" } },
    });
    zone.rules.push(
      workerRule("foreign-3", "help@mail.example.com", "manual help"),
      // Another deployment's rule on the same hostname is foreign too.
      {
        ...workerRule(
          "foreign-4",
          "ops@mail.example.com",
          "cubby[cubby-staging]: ops@mail.example.com"
        ),
        actions: [{ type: "worker", value: ["cubby-staging"] }],
      }
    );
    const refused = await handleAdmin(store, cloudflareEnv, ctx, request, db);
    expect(refused).toMatchObject({
      body: {
        code: "domainConflicts",
        details: [
          {
            id: "foreign-3",
            name: "help@mail.example.com",
            type: "EMAIL_ROUTING_RULE",
          },
          {
            content: "cubby-staging",
            id: "foreign-4",
            name: "ops@mail.example.com",
            type: "EMAIL_ROUTING_RULE",
          },
        ],
      },
      status: 422,
    });
    expect(touchesCatchAll(zone.calls)).toBe(false);
  });

  test("plan warns when the zone is near Cloudflare's rule cap, counting rules on every hostname", async () => {
    const { ctx, db, store } = await bootstrap();
    configureCloudflare(store, ctx.userId as string);
    const zone = routingRules({
      rules: Array.from({ length: 180 }, (_, index) =>
        index % 2 === 0
          ? workerRule(
              `owned-${index}`,
              `u${index}@mail.example.com`,
              `cubby[cubby]: u${index}@mail.example.com`
            )
          : workerRule(`apex-${index}`, `u${index}@example.com`, "by hand")
      ),
    });
    fakeCloudflare({ route: zone.route });
    const planned = await handleAdmin(
      store,
      cloudflareEnv,
      ctx,
      {
        body: { name: "mail.example.com" },
        method: "POST",
        resource: "domains",
      },
      db
    );
    expect(planned).toMatchObject({
      body: {
        plan: {
          warnings: [
            expect.stringContaining("180 of Cloudflare's 200 routing rules"),
          ],
        },
      },
    });
    // 180 rules take four pages of 50.
    expect(
      zone.calls.filter((call) => call.path.includes("/routing/rules?page="))
    ).toHaveLength(4);
  });

  test("a planned subdomain Domain already refuses a Catch-all Account", async () => {
    const { ctx, db, result, store } = await bootstrap();
    configureCloudflare(store, ctx.userId as string);
    const zone = routingRules();
    fakeCloudflare({ route: zone.route });
    const planned = await handleAdmin(
      store,
      cloudflareEnv,
      ctx,
      {
        body: { name: "mail.example.com" },
        method: "POST",
        resource: "domains",
      },
      db
    );
    expect(planned).toMatchObject({
      body: { domain: { status: "planned" }, plan: { routing: "rules" } },
      status: 201,
    });
    const domain = store.findDomain("mail.example.com").unwrap();
    expect(domain.stepResults.plan).toMatchObject({
      detail: { routing: "rules", zoneName: "example.com" },
    });
    expect(
      await handleAdmin(
        store,
        cloudflareEnv,
        ctx,
        {
          action: "catch-all",
          body: { accountId: result.account.id },
          id: domain.id,
          method: "POST",
          resource: "domains",
        },
        db
      )
    ).toMatchObject({ body: { code: "catchAllUnsupported" }, status: 422 });
    expect(store.getDomain(domain.id).unwrap().catchAllAccountId).toBeNull();
  });

  test("step 3 re-checks the limits and creates no rule when an Address can't be routed", async () => {
    const { ctx, db, result, store } = await bootstrap();
    configureCloudflare(store, ctx.userId as string);
    const zone = routingRules();
    fakeCloudflare({ route: zone.route });
    const request = {
      body: { name: LONG_HOST },
      method: "POST",
      resource: "domains",
    } as const;
    await handleAdmin(store, cloudflareEnv, ctx, request, db);
    const { id } = store.findDomain(LONG_HOST).unwrap();
    // Written straight to the row, as setup writes the first Operator's Address on a planned Domain.
    const long = `${"x".repeat(45)}@${LONG_HOST}`;
    for (const address of [long, `ok@${LONG_HOST}`]) {
      db.run(
        "INSERT INTO addresses (address, localPart, domainId, accountId, createdAt) VALUES (?, ?, ?, ?, ?)",
        address,
        address.split("@")[0] ?? "",
        id,
        result.account.id,
        0
      );
    }
    expect(
      await handleAdmin(
        store,
        cloudflareEnv,
        ctx,
        { ...request, body: { apply: true, name: LONG_HOST } },
        db
      )
    ).toMatchObject({
      body: {
        code: "routingAddressTooLong",
        message: expect.stringContaining(
          `${long} is longer than the 90 characters`
        ),
      },
      status: 409,
    });
    expect(store.getDomain(id).unwrap()).toMatchObject({
      lastError: expect.stringContaining(long),
      status: "routing",
    });
    expect(zone.rules).toEqual([]);
  });

  test("a subdomain Domain routed by the catch-all before Address rules stays on the catch-all", async () => {
    const { ctx, db, result, store } = await bootstrap();
    configureCloudflare(store, ctx.userId as string);
    const zone = routingRules();
    fakeCloudflare({ route: zone.route });
    const legacy = store.addDomain(LONG_HOST, "zone-1").unwrap();
    for (const step of [
      {
        detail: { response: {}, subdomain: true, wasEnabled: true },
        name: "enable-routing",
        status: "routing",
      },
      {
        detail: { response: {}, wasConfigured: false },
        name: "routing-ready",
        status: "routed",
      },
      { name: "sending-subdomain", status: "sending" },
      { name: "discovery", status: "ready" },
    ] as const) {
      store.recordDomainStep(legacy.id, step).unwrap();
    }
    db.run("DELETE FROM do_outbox");
    // No rule limits: a 91-character Address is fine for the catch-all.
    const created = await handleAdmin(
      store,
      cloudflareEnv,
      ctx,
      {
        body: {
          accountId: result.account.id,
          address: `${"x".repeat(45)}@${LONG_HOST}`,
        },
        method: "POST",
        resource: "addresses",
      },
      db
    );
    expect(created.status).toBe(201);
    expect(pendingEffects(db).some((row) => row.kind === "routingRules")).toBe(
      false
    );
    const catchAll = await handleAdmin(
      store,
      cloudflareEnv,
      ctx,
      {
        action: "catch-all",
        body: { accountId: result.account.id },
        id: legacy.id,
        method: "POST",
        resource: "domains",
      },
      db
    );
    expect(catchAll.status).toBe(200);
    await handleAdmin(
      store,
      cloudflareEnv,
      ctx,
      { action: "check", id: legacy.id, method: "POST", resource: "domains" },
      db
    );
    expect(touchesCatchAll(zone.calls)).toBe(true);
    expect(
      zone.calls.some((call) => call.path.includes("/routing/rules?"))
    ).toBe(false);
  });

  test("counts the rule cap per zone: foreign rules elsewhere in the zone and planned creations", async () => {
    const { ctx, db, result, store, zone } = await subdomainReady({
      rules: Array.from({ length: 198 }, (_, index) =>
        workerRule(`apex-${index}`, `a${index}@example.com`, `apex ${index}`)
      ),
    });
    db.run("DELETE FROM do_outbox");
    for (const local of ["one", "two", "three"]) {
      store.addAddress(`${local}@mail.example.com`, result.account.id).unwrap();
    }
    await handleAdmin(
      store,
      cloudflareEnv,
      ctx,
      {
        body: {
          accountId: result.account.id,
          address: "four@mail.example.com",
        },
        method: "POST",
        resource: "addresses",
      },
      db
    );
    // Room for two of the four creations; the rest are reported, and the row retries.
    expect(await drainRouting(db, store)).toBe(1);
    expect(zone.rules).toHaveLength(200);
    expect(pendingEffects(db)).toEqual([
      expect.objectContaining({
        kind: "routingRules",
        lastError: expect.stringContaining(
          "the zone already has Cloudflare's 200 routing rules"
        ),
      }),
    ]);
    // Only Cubby's own rules on the hostname were written.
    expect(
      zone.calls.filter(
        (call) =>
          call.method !== "GET" &&
          call.path.includes("/routing/rules") &&
          call.method !== "POST"
      )
    ).toEqual([]);
  });

  test("refuses an Address once the zone's rules Domains hold 200 Addresses between them", async () => {
    const { ctx, db, result, store } = await subdomainReady();
    const other = store.addDomain("lists.example.com", "zone-1").unwrap();
    for (const step of [
      {
        detail: { subdomain: true },
        name: "enable-routing",
        status: "routing",
      },
      { detail: { routing: "rules" }, name: "routing-ready", status: "routed" },
    ] as const) {
      store.recordDomainStep(other.id, step).unwrap();
    }
    for (let index = 0; index < 100; index += 1) {
      store
        .addAddress(`m${index}@mail.example.com`, result.account.id)
        .unwrap();
      store
        .addAddress(`l${index}@lists.example.com`, result.account.id)
        .unwrap();
    }
    expect(
      await handleAdmin(
        store,
        cloudflareEnv,
        ctx,
        {
          body: {
            accountId: result.account.id,
            address: "late@mail.example.com",
          },
          method: "POST",
          resource: "addresses",
        },
        db
      )
    ).toMatchObject({ body: { code: "routingRuleLimit" }, status: 409 });
  });

  test("a rule list past the page guard fails the sync instead of passing as complete", async () => {
    const { ctx, db, result, store, zone } = await subdomainReady();
    const domainId = store.findDomain("mail.example.com").unwrap().id;
    store.addAddress("pat@mail.example.com", result.account.id).unwrap();
    zone.rules.push(
      ...Array.from({ length: 40 * 50 }, (_, index) =>
        workerRule(`apex-${index}`, `a${index}@example.com`, "by hand")
      )
    );
    const checked = await handleAdmin(
      store,
      cloudflareEnv,
      ctx,
      { action: "check", id: domainId, method: "POST", resource: "domains" },
      db
    );
    expect(checked).toMatchObject({
      body: {
        lastError: expect.stringContaining("run past 40 pages of 50"),
        status: "degraded",
      },
    });
    expect(zone.rules).toHaveLength(2000);
  });

  test("refuses a Catch-all Account and removes only owned rules with the Domain", async () => {
    const { ctx, db, result, store, zone } = await subdomainReady();
    const domainId = store.findDomain("mail.example.com").unwrap().id;
    const catchAll = await handleAdmin(
      store,
      cloudflareEnv,
      ctx,
      {
        action: "catch-all",
        body: { accountId: result.account.id },
        id: domainId,
        method: "POST",
        resource: "domains",
      },
      db
    );
    expect(catchAll).toMatchObject({
      body: { code: "catchAllUnsupported" },
      status: 422,
    });
    const foreign = workerRule(
      "foreign-1",
      "info@mail.example.com",
      "manual info"
    );
    zone.rules.push(
      workerRule(
        "owned-1",
        "left@mail.example.com",
        "cubby[cubby]: left@mail.example.com"
      ),
      foreign
    );
    const removed = await handleAdmin(
      store,
      cloudflareEnv,
      ctx,
      { action: "remove", id: domainId, method: "POST", resource: "domains" },
      db
    );
    expect(removed.status).toBe(200);
    expect(zone.rules).toEqual([foreign]);
  });
});

describe("discovery records already in the zone", () => {
  const applyRequest: AdminRequest = {
    body: { apply: true, name: "mail.example.com" },
    method: "POST",
    resource: "domains",
  };
  const ready = async () => {
    const state = await bootstrap();
    configureCloudflare(state.store, state.ctx.userId as string);
    const cloudflare = fakeCloudflare();
    const apply = () =>
      handleAdmin(
        state.store,
        cloudflareEnv,
        state.ctx,
        applyRequest,
        state.db
      );
    const check = () =>
      handleAdmin(
        state.store,
        cloudflareEnv,
        state.ctx,
        {
          action: "check",
          id: state.store.findDomain("mail.example.com").unwrap().id,
          method: "POST",
          resource: "domains",
        },
        state.db
      );
    const recorded = () =>
      state.store.findDomain("mail.example.com").unwrap().createdRecords as {
        id: string;
        name: string;
        type: string;
      }[];
    return { ...state, apply, check, cloudflare, recorded };
  };

  test("an SRV record whose target only contains Cubby's, or another target, is neither adopted nor joined", async () => {
    const { apply, cloudflare, recorded, store, ctx } = await ready();
    store.setSetting("mail.host", "imap.example.net", ctx.userId as string);
    store.setSetting("imap.enabled", true, ctx.userId as string);
    store.setSetting("smtp.enabled", true, ctx.userId as string);
    cloudflare.created.dns?.push(
      {
        data: { port: 993, target: "imap.example.net.evil.test" },
        id: "theirs-imaps",
        name: "_imaps._tcp.mail.example.com",
        type: "SRV",
      },
      {
        data: { port: 465, target: "smtp.other.test" },
        id: "theirs-submissions",
        name: "_submissions._tcp.mail.example.com",
        type: "SRV",
      }
    );
    const applied = await apply();
    expect(applied).toMatchObject({
      body: {
        domain: { status: "ready" },
        plan: {
          warnings: expect.arrayContaining([
            expect.stringContaining(
              "_imaps._tcp.mail.example.com already has an SRV record (993 imap.example.net.evil.test)"
            ),
            expect.stringContaining(
              "_submissions._tcp.mail.example.com already has an SRV record (465 smtp.other.test)"
            ),
          ]),
        },
      },
      status: 200,
    });
    expect(cloudflare.bodies.dns?.some((body) => body.type === "SRV")).toBe(
      false
    );
    expect(recorded().some((record) => record.type === "SRV")).toBe(false);
  });

  test("an autoconfig route bound to another Worker is left alone and apply still completes", async () => {
    const { apply, cloudflare, recorded } = await ready();
    cloudflare.created.routes?.push({
      id: "theirs",
      pattern: "mail.example.com/.well-known/autoconfig/*",
      script: "their-worker",
    });
    expect(await apply()).toMatchObject({
      body: {
        domain: { status: "ready" },
        plan: {
          warnings: expect.arrayContaining([
            "The Worker route mail.example.com/.well-known/autoconfig/* is bound to their-worker, not cubby; it is left as it is",
          ]),
        },
      },
      status: 200,
    });
    expect(cloudflare.bodies.routes).toEqual([
      { pattern: "mail.example.com/.well-known/jmap*", script: "cubby" },
      { pattern: "mail.example.com/.well-known/carddav*", script: "cubby" },
      { pattern: "mail.example.com/.well-known/caldav*", script: "cubby" },
    ]);
    expect(
      recorded().filter((record) => record.type === "WORKER_ROUTE")
    ).toEqual([
      expect.objectContaining({ id: "routes-2" }),
      expect.objectContaining({ id: "routes-3" }),
      expect.objectContaining({ id: "routes-4" }),
    ]);
    // A rerun on the ready Domain completes the same way.
    expect(await apply()).toMatchObject({ status: 200 });
  });

  test("a ready Domain with only the jmap records gains the autoconfig route on a rerun", async () => {
    const { apply, cloudflare, recorded, store } = await ready();
    expect(await apply()).toMatchObject({ status: 200 });
    // As a Domain set up before the autoconfig route existed.
    const autoconfig = "mail.example.com/.well-known/autoconfig/*";
    cloudflare.created.routes?.splice(
      cloudflare.created.routes.findIndex(
        (route) => route.pattern === autoconfig
      ),
      1
    );
    const { id } = store.findDomain("mail.example.com").unwrap();
    store
      .setDomainCreatedRecords(
        id,
        recorded().filter((record) => record.name !== autoconfig)
      )
      .unwrap();
    const posts = cloudflare.posts.length;
    expect(await apply()).toMatchObject({
      body: { domain: { status: "ready" } },
      status: 200,
    });
    expect(cloudflare.posts.slice(posts)).toEqual(["routes"]);
    expect(recorded().map((record) => record.name)).toContain(autoconfig);
  });

  test("a ready Domain set up before CardDAV gains its route on a rerun", async () => {
    const { apply, check, cloudflare, recorded, store } = await ready();
    expect(await apply()).toMatchObject({ status: 200 });
    // As a Domain set up before the CardDAV route existed.
    const carddav = "mail.example.com/.well-known/carddav*";
    cloudflare.created.routes?.splice(
      cloudflare.created.routes.findIndex((route) => route.pattern === carddav),
      1
    );
    const { id } = store.findDomain("mail.example.com").unwrap();
    store
      .setDomainCreatedRecords(
        id,
        recorded().filter((record) => record.name !== carddav)
      )
      .unwrap();
    expect(await check()).toMatchObject({
      body: { warnings: [expect.stringContaining(`${carddav} (`)] },
    });
    const posts = cloudflare.posts.length;
    expect(await apply()).toMatchObject({
      body: { domain: { status: "ready" } },
      status: 200,
    });
    expect(cloudflare.posts.slice(posts)).toEqual(["routes"]);
    expect(recorded().map((record) => record.name)).toContain(carddav);
    expect(await check()).toMatchObject({ body: { warnings: [] } });
  });

  test("a rerun drops the recorded JMAP and CardDAV SRV entries, in the zone or not, and creates neither", async () => {
    const { apply, check, cloudflare, recorded, store } = await ready();
    expect(await apply()).toMatchObject({ status: 200 });
    // As a Domain set up before ADR 0062: both records recorded, the CardDAV one since deleted.
    const jmap = {
      data: { port: 443, target: "mail.example.com" },
      id: "old-jmap",
      name: "_jmap._tcp.mail.example.com",
      type: "SRV",
    };
    const carddavs = {
      data: { port: 443, target: "mail.example.com" },
      id: "old-carddavs",
      name: "_carddavs._tcp.mail.example.com",
      type: "SRV",
    };
    cloudflare.created.dns?.push(jmap);
    const { id } = store.findDomain("mail.example.com").unwrap();
    store.setDomainCreatedRecords(id, [...recorded(), jmap, carddavs]).unwrap();
    expect(await check()).toMatchObject({
      body: {
        warnings: [
          "_carddavs._tcp.mail.example.com (SRV old-carddavs) is missing; rerun domain add --apply",
        ],
      },
    });
    const posts = cloudflare.posts.length;
    const applied = await apply();
    expect(applied).toMatchObject({
      body: { domain: { status: "ready" } },
      status: 200,
    });
    expect(
      (applied.body as { plan: { warnings: string[] } }).plan.warnings.filter(
        (warning) => warning.includes("._tcp.")
      )
    ).toEqual([]);
    expect(cloudflare.posts.slice(posts)).toEqual([]);
    const names = recorded().map((record) => record.name);
    expect(names).not.toContain(jmap.name);
    expect(names).not.toContain(carddavs.name);
    // The record left in the zone is no longer Cubby's to check or delete.
    expect(cloudflare.created.dns).toContainEqual(jmap);
    expect(await check()).toMatchObject({ body: { warnings: [] } });
  });

  test("a CardDAV route bound to another Worker is left alone with a warning", async () => {
    const { apply, cloudflare, recorded } = await ready();
    cloudflare.created.routes?.push({
      id: "theirs",
      pattern: "mail.example.com/.well-known/carddav*",
      script: "their-worker",
    });
    expect(await apply()).toMatchObject({
      body: {
        domain: { status: "ready" },
        plan: {
          warnings: expect.arrayContaining([
            "The Worker route mail.example.com/.well-known/carddav* is bound to their-worker, not cubby; it is left as it is",
          ]),
        },
      },
      status: 200,
    });
    expect(
      cloudflare.bodies.routes?.map((route) => route.pattern)
    ).not.toContain("mail.example.com/.well-known/carddav*");
    expect(recorded().map((record) => record.id)).not.toContain("theirs");
  });

  test("a recorded SRV record deleted by hand is a warning, not drift, and a rerun makes it again", async () => {
    const { apply, check, cloudflare, ctx, recorded, store } = await ready();
    const userId = ctx.userId as string;
    store.setSetting("mail.host", "imap.example.net", userId);
    store.setSetting("imap.enabled", true, userId);
    store.setSetting("smtp.enabled", true, userId);
    expect(await apply()).toMatchObject({ status: 200 });
    const srv = cloudflare.created.dns?.find(
      (record) => record.type === "SRV"
    ) as Record<string, unknown>;
    cloudflare.created.dns?.splice(cloudflare.created.dns.indexOf(srv), 1);
    expect(await check()).toMatchObject({
      body: {
        lastError: null,
        status: "ready",
        warnings: [
          `_imaps._tcp.mail.example.com (SRV ${String(srv.id)}) is missing; rerun domain add --apply`,
        ],
      },
    });
    expect(await apply()).toMatchObject({ status: 200 });
    const srvs = recorded().filter((record) => record.type === "SRV");
    expect(srvs.map((record) => record.name)).toEqual([
      "_submissions._tcp.mail.example.com",
      "_imaps._tcp.mail.example.com",
    ]);
    expect(srvs.map((record) => record.id)).not.toContain(srv.id);
    expect(await check()).toMatchObject({ body: { warnings: [] } });
  });

  test("an IMAP SRV record deleted after IMAP is turned off loses its entry on the next rerun", async () => {
    const { apply, check, cloudflare, ctx, recorded, store } = await ready();
    const userId = ctx.userId as string;
    store.setSetting("mail.host", "imap.example.net", userId);
    store.setSetting("imap.enabled", true, userId);
    expect(await apply()).toMatchObject({ status: 200 });
    const imaps = cloudflare.created.dns?.find(
      (record) => record.name === "_imaps._tcp.mail.example.com"
    ) as Record<string, unknown>;
    store.setSetting("imap.enabled", false, userId);
    cloudflare.created.dns?.splice(cloudflare.created.dns.indexOf(imaps), 1);
    expect(await check()).toMatchObject({
      body: {
        status: "ready",
        warnings: [expect.stringContaining("_imaps._tcp.mail.example.com")],
      },
    });
    expect(await apply()).toMatchObject({ status: 200 });
    expect(recorded().map((record) => record.name)).not.toContain(
      "_imaps._tcp.mail.example.com"
    );
    expect(await check()).toMatchObject({ body: { warnings: [] } });
  });
});
