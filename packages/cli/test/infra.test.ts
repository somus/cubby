import { describe, expect, test } from "vitest";

import { runInfrastructure } from "../src/infra";

interface RecordedRequest {
  body?: unknown;
  headers: Headers;
  method: string;
  redirect?: RequestInit["redirect"];
  url: string;
}

const response = (
  result: unknown,
  status = 200,
  resultInfo?: { page: number; total_pages: number }
): Response =>
  Response.json(
    status >= 400
      ? { errors: [result], success: false }
      : { errors: [], result, result_info: resultInfo, success: true },
    { status }
  );

interface FakeState {
  accessAudience?: string;
  analytics?: "disabled" | "error" | "missing" | "ready" | "unauthorized";
  bucketExists?: boolean;
  /** Where Cloudflare reports the existing bucket; R2 answers in capitals. */
  bucketLocation?: string;
  lifecycleRules?: unknown[];
  /** A queue's consumers as Cloudflare lists them; the ones the Wrangler config makes when left out. */
  queueConsumers?: Record<string, { dead_letter_queue?: string }[]>;
  queuePages?: string[][];
  queues?: string[];
  /** The message retention every listed queue reports; 14 days when left out. */
  queueRetention?: number;
  replicaExists?: boolean;
}

/** The consumers the Worker's Wrangler config gives a queue. */
const configured = (queue_name: string) => {
  if (queue_name.endsWith("-delivery-retry")) {
    return [{ dead_letter_queue: queue_name.replace(/-retry$/u, "-dlq") }];
  }
  return queue_name.endsWith("-send-events")
    ? [{ dead_letter_queue: `${queue_name}-dlq` }]
    : [{}];
};

/** The fake Queues list, paged by `queuePages` or one page of `queues`. */
const queueList = (state: FakeState | undefined, url: string): Response => {
  const listed = (queue_name: string) => ({
    consumers: state?.queueConsumers?.[queue_name] ?? configured(queue_name),
    queue_id: `id-${queue_name}`,
    queue_name,
    settings: { message_retention_period: state?.queueRetention ?? 1_209_600 },
  });
  const page = Number(new URL(url).searchParams.get("page"));
  const pages = state?.queuePages ?? [state?.queues ?? []];
  return response((pages[page - 1] ?? []).map(listed), 200, {
    page,
    total_pages: pages.length,
  });
};

/** The fake Queues API: list, create and update; null for any other request. */
const queueRoute = (
  state: FakeState | undefined,
  { body, method, url }: RecordedRequest
): Response | null => {
  if (url.includes("/queues?per_page=100")) {
    return queueList(state, url);
  }
  if (url.endsWith("/queues") && method === "POST") {
    const { queue_name } = body as { queue_name: string };
    return response({ queue_id: `id-${queue_name}`, queue_name });
  }
  if (/\/queues\/id-[^/?]+$/u.test(url) && method === "PATCH") {
    return response(body);
  }
  return null;
};

/** A bucket's read: 404 when the state says it does not exist. */
const bucketAnswer = (exists: boolean | undefined, bucket: object): Response =>
  exists === false
    ? response({ code: 10_006, message: "not found" }, 404)
    : response(bucket);

/** The fake R2 bucket API: read the primary or the replica, create one; null for any other request. */
const bucketRoute = (
  state: FakeState,
  { body, method, url }: RecordedRequest
): Response | null => {
  if (method === "POST" && url.endsWith("/r2/buckets")) {
    const { locationHint, name } = body as {
      locationHint?: string;
      name: string;
    };
    return response({ location: locationHint, name });
  }
  if (method !== "GET") {
    return null;
  }
  if (url.endsWith("/r2/buckets/cubby-staging")) {
    return bucketAnswer(state.bucketExists, {
      location: state.bucketLocation,
      name: "cubby-staging",
    });
  }
  if (url.endsWith("/r2/buckets/replica")) {
    return bucketAnswer(state.replicaExists, { name: "replica" });
  }
  return null;
};

/** The fake Analytics Engine SQL API, answering as the account's state says. */
const analyticsAnswer = (analytics: FakeState["analytics"]): Response => {
  switch (analytics) {
    case "missing": {
      return new Response("Unknown table cubby_staging", { status: 422 });
    }
    case "error": {
      return new Response("Unable to authorize", { status: 403 });
    }
    case "disabled": {
      return response(
        { code: 10_089, message: "You need to enable Analytics Engine." },
        400
      );
    }
    case "unauthorized": {
      return new Response("Authentication error", { status: 401 });
    }
    default: {
      return Response.json({ data: [], rows: 0 });
    }
  }
};

const fakeCloudflare = (state?: FakeState) => {
  const requests: RecordedRequest[] = [];
  // oxlint-disable-next-line complexity, require-await -- compact fake API router
  const fetcher = (async (input, init) => {
    const url = String(input);
    const method = init?.method ?? "GET";
    const request: RecordedRequest = {
      headers: new Headers(init?.headers),
      method,
      redirect: init?.redirect,
      url,
    };
    if (init?.body !== undefined && typeof init.body === "string") {
      request.body = init.body.startsWith("{")
        ? (JSON.parse(init.body) as unknown)
        : init.body;
    }
    requests.push(request);

    const bucket = bucketRoute(state ?? {}, request);
    if (bucket !== null) {
      return bucket;
    }
    if (url.endsWith("/lifecycle") && method === "GET") {
      return response({ rules: state?.lifecycleRules ?? [] });
    }
    if (url.endsWith("/lifecycle") && method === "PUT") {
      return response({});
    }
    const queues = queueRoute(state, request);
    if (queues !== null) {
      return queues;
    }
    if (url.endsWith("/access/apps/access-app")) {
      return response({
        aud: state?.accessAudience ?? "audience",
        id: "access-app",
      });
    }
    if (url.endsWith("/analytics_engine/sql")) {
      return analyticsAnswer(state?.analytics);
    }
    throw new Error(`unexpected request: ${method} ${url}`);
  }) as typeof fetch;
  return { fetcher, requests };
};

const baseOptions = {
  accessApplicationId: "access-app",
  accessAudience: "audience",
  accountId: "account",
  apply: false,
  env: "staging",
  token: "secret-token",
} as const;

describe("runInfrastructure", () => {
  test("checks resources without mutating them", async () => {
    const { fetcher, requests } = fakeCloudflare({
      queues: ["cubby-staging-delivery-retry"],
    });

    const result = await runInfrastructure({ ...baseOptions, fetch: fetcher });

    expect(
      requests.every(
        (request) =>
          request.method === "GET" ||
          request.url.endsWith("/analytics_engine/sql")
      )
    ).toBe(true);
    expect(requests.every((request) => request.redirect === "error")).toBe(
      true
    );
    expect(result.resources).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ kind: "r2-lifecycle", status: "drift" }),
        expect.objectContaining({
          kind: "queue",
          name: "cubby-staging-delivery-dlq",
          status: "missing",
        }),
        expect.objectContaining({
          kind: "access-application",
          status: "ready",
        }),
        expect.objectContaining({
          kind: "analytics-engine",
          name: "cubby_staging",
          status: "ready",
        }),
      ])
    );
    expect(
      requests.find((request) => request.url.endsWith("/analytics_engine/sql"))
        ?.body
    ).toBe("SELECT 1 FROM cubby_staging LIMIT 1");
  });

  test("discovers queues on every page before creating any", async () => {
    const { fetcher, requests } = fakeCloudflare({
      queuePages: [
        ["unrelated"],
        [
          "cubby-staging-delivery-retry",
          "cubby-staging-delivery-dlq",
          "cubby-staging-send-events",
          "cubby-staging-send-events-dlq",
          "cubby-staging-import",
        ],
      ],
    });

    await runInfrastructure({
      ...baseOptions,
      apply: true,
      fetch: fetcher,
    });

    expect(
      requests.filter((request) => request.url.includes("/queues?"))
    ).toHaveLength(2);
    expect(
      requests.some(
        (request) =>
          request.method === "POST" && request.url.endsWith("/queues")
      )
    ).toBe(false);
  });

  test("reports a queue no Worker consumes, and a consumer that dead-letters elsewhere", async () => {
    const queues = [
      "cubby-staging-delivery-retry",
      "cubby-staging-delivery-dlq",
      "cubby-staging-send-events",
      "cubby-staging-send-events-dlq",
      "cubby-staging-import",
    ];
    const { fetcher } = fakeCloudflare({
      queueConsumers: {
        "cubby-staging-delivery-retry": [
          { dead_letter_queue: "cubby-production-delivery-dlq" },
        ],
        "cubby-staging-import": [],
        "cubby-staging-send-events": [{}],
      },
      queues,
    });
    const report = await runInfrastructure({ ...baseOptions, fetch: fetcher });
    expect(
      report.resources.filter((resource) => resource.kind === "queue")
    ).toEqual([
      {
        detail:
          "its consumer dead-letters into cubby-production-delivery-dlq, not cubby-staging-delivery-dlq: set dead_letter_queue in the deployed Wrangler config and deploy",
        kind: "queue",
        name: "cubby-staging-delivery-retry",
        status: "drift",
      },
      { kind: "queue", name: "cubby-staging-delivery-dlq", status: "ready" },
      {
        detail:
          "its consumer dead-letters into no queue, not cubby-staging-send-events-dlq: set dead_letter_queue in the deployed Wrangler config and deploy",
        kind: "queue",
        name: "cubby-staging-send-events",
        status: "drift",
      },
      {
        kind: "queue",
        name: "cubby-staging-send-events-dlq",
        status: "ready",
      },
      {
        detail:
          "no Worker consumes cubby-staging-import: the deployed Wrangler config names other queues; set its queue names to this environment's and deploy",
        kind: "queue",
        name: "cubby-staging-import",
        status: "drift",
      },
    ]);

    // `setup infra` runs before the first deploy, when no queue has a consumer yet.
    const applied = fakeCloudflare({
      queueConsumers: { "cubby-staging-import": [] },
      queues,
    });
    const provisioned = await runInfrastructure({
      ...baseOptions,
      apply: true,
      fetch: applied.fetcher,
    });
    expect(
      provisioned.resources.filter((resource) => resource.kind === "queue")
    ).toEqual(queues.map((name) => ({ kind: "queue", name, status: "ready" })));
  });

  test("reports a queue at the default retention as drift and sets 14 days on apply", async () => {
    const queues = [
      "cubby-staging-delivery-retry",
      "cubby-staging-delivery-dlq",
      "cubby-staging-send-events",
      "cubby-staging-send-events-dlq",
      "cubby-staging-import",
    ];
    const checked = fakeCloudflare({ queueRetention: 345_600, queues });
    const report = await runInfrastructure({
      ...baseOptions,
      fetch: checked.fetcher,
    });
    expect(
      report.resources.filter((resource) => resource.kind === "queue")
    ).toEqual(
      queues.map((name) => ({
        detail:
          "message retention must be 1209600 seconds (14 days), so retries dead-letter before Queues deletes the message",
        kind: "queue",
        name,
        status: "drift",
      }))
    );
    expect(checked.requests.some((request) => request.method === "PATCH")).toBe(
      false
    );

    const applied = fakeCloudflare({ queueRetention: 345_600, queues });
    const updated = await runInfrastructure({
      ...baseOptions,
      apply: true,
      fetch: applied.fetcher,
    });
    expect(
      updated.resources.filter((resource) => resource.kind === "queue")
    ).toEqual(
      queues.map((name) => ({ kind: "queue", name, status: "updated" }))
    );
    expect(
      applied.requests.filter((request) => request.method === "PATCH")
    ).toHaveLength(5);
    expect(
      applied.requests.some(
        (request) =>
          request.method === "POST" && request.url.endsWith("/queues")
      )
    ).toBe(false);
  });

  test("reports a missing Analytics Engine dataset", async () => {
    const { fetcher } = fakeCloudflare({ analytics: "missing", queues: [] });

    const result = await runInfrastructure({ ...baseOptions, fetch: fetcher });

    expect(result.resources).toContainEqual({
      detail:
        "Unknown table cubby_staging; make sure Analytics Engine is enabled at https://dash.cloudflare.com/account/workers/analytics-engine, or the deploy fails with code 10089",
      kind: "analytics-engine",
      name: "cubby_staging",
      status: "missing",
    });
  });

  test("reports unsupported creation when applying a missing Analytics Engine dataset", async () => {
    const { fetcher } = fakeCloudflare({ analytics: "missing", queues: [] });

    const result = await runInfrastructure({
      ...baseOptions,
      apply: true,
      fetch: fetcher,
    });

    expect(result.resources).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          detail: expect.stringContaining(
            "no documented dataset provisioning API"
          ),
          kind: "analytics-engine",
          name: "cubby_staging",
          status: "unsupported",
        }),
      ])
    );
  });

  test("records Analytics Engine query failures and keeps the rest of the report", async () => {
    const { fetcher } = fakeCloudflare({ analytics: "error", queues: [] });

    const result = await runInfrastructure({ ...baseOptions, fetch: fetcher });

    expect(result.resources).toContainEqual({
      detail:
        "CLOUDFLARE_API_TOKEN cannot query Analytics Engine for account account; check that CLOUDFLARE_ACCOUNT_ID (or --account-id) names the right account and that the token has the Account Analytics Read permission on it (analytics_engine_query_failed: Unable to authorize)",
      kind: "analytics-engine",
      name: "cubby_staging",
      status: "error",
    });
    expect(result.resources.some((item) => item.kind === "queue")).toBe(true);
  });

  test("names the dashboard page when Analytics Engine is not enabled", async () => {
    for (const apply of [false, true]) {
      const { fetcher } = fakeCloudflare({ analytics: "disabled", queues: [] });

      // oxlint-disable-next-line no-await-in-loop -- one run per mode
      const result = await runInfrastructure({
        ...baseOptions,
        apply,
        fetch: fetcher,
      });

      expect(result.resources).toContainEqual({
        detail:
          "Analytics Engine is not enabled on this Cloudflare account, so a deploy with the METRICS binding fails with code 10089; enable it at https://dash.cloudflare.com/account/workers/analytics-engine (10089: You need to enable Analytics Engine.)",
        kind: "analytics-engine",
        name: "cubby_staging",
        status: "error",
      });
    }
  });

  test("asks for Account Analytics Read when the token is refused", async () => {
    const { fetcher } = fakeCloudflare({
      analytics: "unauthorized",
      queues: [],
    });

    const result = await runInfrastructure({ ...baseOptions, fetch: fetcher });

    expect(result.resources).toContainEqual(
      expect.objectContaining({
        detail: expect.stringContaining("Account Analytics Read"),
        kind: "analytics-engine",
        status: "error",
      })
    );
  });

  test("HTML 5xx pages and timeouts become error resources, not exceptions", async () => {
    const { fetcher: base } = fakeCloudflare({ queues: [] });
    // oxlint-disable-next-line require-await -- fault fixture
    const fetcher = (async (input, init) => {
      const url = String(input);
      if (url.includes("/queues")) {
        return new Response("<html>502 Bad Gateway</html>", {
          headers: { "Content-Type": "text/html" },
          status: 502,
        });
      }
      if (url.includes("/access/apps/")) {
        const error = new Error("timed out");
        error.name = "TimeoutError";
        throw error;
      }
      expect(init?.signal).toBeInstanceOf(AbortSignal);
      return base(input, init);
    }) as typeof fetch;

    const result = await runInfrastructure({ ...baseOptions, fetch: fetcher });

    expect(result.resources).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          detail: expect.stringContaining("non-JSON response (HTTP 502)"),
          kind: "queue",
          status: "error",
        }),
        expect.objectContaining({
          detail: expect.stringContaining("timeout"),
          kind: "access-application",
          status: "error",
        }),
        expect.objectContaining({
          kind: "analytics-engine",
          status: "ready",
        }),
      ])
    );
  });

  test("reports per-Account retention as server jobs, never as lifecycle rules", async () => {
    const { fetcher } = fakeCloudflare({ queues: [] });
    const result = await runInfrastructure({ ...baseOptions, fetch: fetcher });
    expect(
      result.resources
        .filter((item) => item.kind === "account-retention")
        .map((item) => [item.name, item.status])
    ).toEqual([
      ["acct/<id>/up/", "server-jobs"],
      ["acct/<id>/trace/", "server-jobs"],
      ["acct/<id>/backup/", "server-jobs"],
    ]);
  });

  test("creates missing resources and preserves unrelated lifecycle rules", async () => {
    const unrelated = {
      conditions: { prefix: "archive/" },
      deleteObjectsTransition: {
        condition: { maxAge: 123, type: "Age" },
      },
      enabled: true,
      id: "user-archive-rule",
    };
    const { fetcher, requests } = fakeCloudflare({
      lifecycleRules: [unrelated],
      queues: [],
      replicaExists: false,
    });

    await runInfrastructure({
      ...baseOptions,
      apply: true,
      fetch: fetcher,
      replicaBucket: "replica",
    });

    const lifecyclePut = requests.find(
      (request) =>
        request.method === "PUT" && request.url.endsWith("/lifecycle")
    );
    expect(lifecyclePut?.body).toMatchObject({
      rules: expect.arrayContaining([
        unrelated,
        expect.objectContaining({
          conditions: { prefix: "directory/backup/" },
          deleteObjectsTransition: {
            condition: { maxAge: 7_776_000, type: "Age" },
          },
        }),
        expect.objectContaining({
          abortMultipartUploadsTransition: {
            condition: { maxAge: 86_400, type: "Age" },
          },
          conditions: { prefix: "" },
        }),
      ]),
    });
    expect(
      requests.filter(
        (request) =>
          request.method === "POST" && request.url.endsWith("/queues")
      )
    ).toHaveLength(5);
    // Each new queue then gets the 14-day retention, which the create call cannot set.
    const retention = requests.filter((request) => request.method === "PATCH");
    expect(retention.map((request) => request.url)).toEqual(
      [
        "delivery-retry",
        "delivery-dlq",
        "send-events",
        "send-events-dlq",
        "import",
      ].map(
        (name) =>
          `https://api.cloudflare.com/client/v4/accounts/account/queues/id-cubby-staging-${name}`
      )
    );
    for (const request of retention) {
      expect(request.body).toEqual({
        settings: { message_retention_period: 1_209_600 },
      });
    }
    expect(
      requests.find(
        (request) =>
          request.method === "POST" && request.url.endsWith("/r2/buckets")
      )?.body
    ).toEqual({ locationHint: "eeur", name: "replica" });
    expect(
      requests.every(
        (request) =>
          request.headers.get("Authorization") === "Bearer secret-token"
      )
    ).toBe(true);
  });

  test("creates a missing primary bucket before setting lifecycle", async () => {
    const { fetcher, requests } = fakeCloudflare({
      bucketExists: false,
      queues: [],
    });

    await runInfrastructure({
      ...baseOptions,
      apply: true,
      fetch: fetcher,
    });

    expect(
      requests.find(
        (request) =>
          request.method === "POST" && request.url.endsWith("/r2/buckets")
      )?.body
    ).toEqual({ name: "cubby-staging" });
    expect(
      requests.some(
        (request) =>
          request.method === "GET" && request.url.endsWith("/lifecycle")
      )
    ).toBe(false);
    expect(
      requests.some(
        (request) =>
          request.method === "PUT" && request.url.endsWith("/lifecycle")
      )
    ).toBe(true);
  });

  test("creates the primary bucket at the location hint and reports where it is", async () => {
    const { fetcher, requests } = fakeCloudflare({
      bucketExists: false,
      queues: [],
      replicaExists: false,
    });

    const result = await runInfrastructure({
      ...baseOptions,
      apply: true,
      fetch: fetcher,
      locationHint: "weur",
      replicaBucket: "replica",
    });

    expect(
      requests
        .filter(
          (request) =>
            request.method === "POST" && request.url.endsWith("/r2/buckets")
        )
        .map((request) => request.body)
    ).toEqual([
      { locationHint: "weur", name: "cubby-staging" },
      { locationHint: "eeur", name: "replica" },
    ]);
    expect(result.resources).toContainEqual({
      kind: "r2-bucket",
      location: "weur",
      name: "cubby-staging",
      status: "created",
    });
  });

  test("gives the replica one rule, expiring every object 7 days after upload, and checks it", async () => {
    const expiry = {
      conditions: { prefix: "" },
      deleteObjectsTransition: {
        condition: { maxAge: 604_800, type: "Age" },
      },
      enabled: true,
      id: "cubby-replica-expiry",
    };
    const { fetcher, requests } = fakeCloudflare({ queues: [] });
    const applied = await runInfrastructure({
      ...baseOptions,
      apply: true,
      fetch: fetcher,
      replicaBucket: "replica",
    });
    expect(
      requests.find(
        (request) =>
          request.method === "PUT" &&
          request.url.endsWith("/r2/buckets/replica/lifecycle")
      )?.body
    ).toEqual({ rules: [expiry] });
    expect(applied.resources).toContainEqual({
      kind: "r2-lifecycle",
      name: "replica",
      status: "updated",
    });

    const checked = await runInfrastructure({
      ...baseOptions,
      fetch: fakeCloudflare({ lifecycleRules: [expiry], queues: [] }).fetcher,
      replicaBucket: "replica",
    });
    expect(checked.resources).toContainEqual({
      kind: "r2-lifecycle",
      name: "replica",
      status: "ready",
    });
  });

  test("reports an existing bucket's location", async () => {
    const { fetcher } = fakeCloudflare({ bucketLocation: "APAC", queues: [] });

    const result = await runInfrastructure({ ...baseOptions, fetch: fetcher });

    expect(result.resources).toContainEqual({
      kind: "r2-bucket",
      location: "APAC",
      name: "cubby-staging",
      status: "ready",
    });
  });

  test("plans lifecycle without reading it when the primary bucket is missing", async () => {
    const { fetcher, requests } = fakeCloudflare({
      bucketExists: false,
      queues: [],
    });

    const result = await runInfrastructure({ ...baseOptions, fetch: fetcher });

    expect(requests.some((request) => request.url.endsWith("/lifecycle"))).toBe(
      false
    );
    expect(result.resources).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ kind: "r2-bucket", status: "missing" }),
        expect.objectContaining({ kind: "r2-lifecycle", status: "drift" }),
      ])
    );
  });

  test("does not update lifecycle when all managed rules match", async () => {
    const day = 86_400;
    const lifecycleRules = [
      {
        conditions: { prefix: "directory/backup/" },
        deleteObjectsTransition: {
          condition: { maxAge: 90 * day, type: "Age" },
        },
        enabled: true,
        id: "cubby-directory-backup-retention",
      },
      {
        abortMultipartUploadsTransition: {
          condition: { maxAge: day, type: "Age" },
        },
        conditions: { prefix: "" },
        enabled: true,
        id: "cubby-abort-multipart",
      },
    ];
    const { fetcher, requests } = fakeCloudflare({
      lifecycleRules,
      queues: [],
    });

    await runInfrastructure({
      ...baseOptions,
      apply: true,
      fetch: fetcher,
    });

    expect(requests.some((request) => request.method === "PUT")).toBe(false);
  });

  test("reports Access audience drift", async () => {
    const { fetcher } = fakeCloudflare({ accessAudience: "other", queues: [] });

    const result = await runInfrastructure({ ...baseOptions, fetch: fetcher });

    expect(result.resources).toContainEqual({
      detail: "expected audience audience, got other",
      kind: "access-application",
      name: "access-app",
      status: "drift",
    });
  });

  test("records Cloudflare API failures per resource", async () => {
    // oxlint-disable-next-line require-await, consistent-function-scoping -- local fault fixture
    const fetcher = (async (_input, _init) =>
      response({ code: 9109, message: "token invalid" }, 403)) as typeof fetch;

    const result = await runInfrastructure({ ...baseOptions, fetch: fetcher });

    expect(result.resources[0]).toEqual({
      detail: "9109: token invalid",
      kind: "r2-bucket",
      name: "cubby-staging",
      status: "error",
    });
    expect(
      result.resources.filter((item) => item.status === "error").length
    ).toBeGreaterThan(3);
  });
});
