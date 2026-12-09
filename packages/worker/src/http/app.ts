/* oxlint-disable node/callback-return -- Hono next() is awaited before response headers are finalized */
import { SEND_ONLY, sendOnly } from "@cubby/model";
import { Hono } from "hono";
import type { Context } from "hono";
import { cors } from "hono/cors";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import { createRemoteJWKSet, errors, jwtVerify } from "jose";

import { traceDay } from "../account/trace";
import type { AdminRequest } from "../admin/types";
import { INTERNAL_HEADER, internalContext } from "../contracts";
import type {
  InternalContext,
  PushContext,
  VerifiedCaller,
} from "../contracts";
import { serveDav } from "../dav/carddav";
import { DAV_CONTRACT, DAV_PAGE } from "../dav/ops";
import type { DavOp } from "../dav/ops";
import { canonicalHostName } from "../directory/settings-schema";
import type { Env } from "../env";
import { SMTP_DATA_BYTES } from "../mail-session/memory";
import { resolveAddress, sandboxCheck } from "../smtp/transport";
import { errorDetail, errorStatus, StatusError } from "../status-error";
import {
  authenticate,
  callerReaching,
  forgetCredentials,
  invalidateCredential,
  unauthorized,
} from "./auth";
import { autoconfig } from "./autoconfig";
import { outboxFreeBusy } from "./availability";
import { download, share, upload } from "./blobs";
import {
  accountContext,
  forwardJmap,
  isJsonContentType,
  parseJson,
  problemResponse,
  pushContext,
  readBody,
} from "./jmap";
import { placeAccounts } from "./placement";
import { forgetPrincipals } from "./principals";
import { account, directory, rpcFault } from "./rpc";
import {
  forgetServerSettings,
  freshSettings,
  serverSettings,
} from "./server-settings";
import { sessionDocument } from "./session";
import { submitMessage } from "./submit";

interface HttpEnv {
  Bindings: Env;
  Variables: {
    internal: InternalContext;
    caller: VerifiedCaller;
    secret: string;
  };
}
const app = new Hono<HttpEnv>();
const keySets = new Map<string, ReturnType<typeof createRemoteJWKSet>>();
const corsOptions = {
  allowHeaders: ["Authorization", "Content-Type"],
  allowMethods: ["GET", "POST", "OPTIONS"],
  // A browser client reads no other header: without this it cannot see when to retry a 429 or 503.
  exposeHeaders: ["Retry-After"],
  origin: "*",
};

/** The admin and account APIs' answer to a write whose body is not typed JSON. */
const notJson = () =>
  Response.json(
    {
      code: "notJSON",
      message: "The request content type is not application/json",
    },
    { status: 400 }
  );

/**
 * Reads a write's JSON body; an empty body reads as `{}`. A body must be typed `application/json`,
 * tested as JMAP tests it, and a body-less write may name no other type: an HTML form can only send
 * `text/plain`, urlencoded or multipart, so no form reaches the admin or account API.
 */
const readJsonBody = async (
  request: Request
): Promise<{ value: unknown } | Response> => {
  const type = request.headers.get("content-type");
  if (type !== null && !isJsonContentType(type)) {
    return notJson();
  }
  const body = await readBody(request);
  if (body.isErr()) {
    return body.error;
  }
  if (!body.value) {
    return { value: {} };
  }
  if (type === null) {
    return notJson();
  }
  // The JMAP API's shape bound applies here too: a body past it is the same 413 problem.
  const parsed = parseJson(body.value);
  if (parsed.isOk()) {
    return { value: parsed.value };
  }
  return parsed.error.status === 413
    ? problemResponse(parsed.error)
    : Response.json(
        { code: "invalidArguments", message: "Invalid JSON" },
        { status: 400 }
      );
};

const adminRequest = async (
  request: Request,
  resource: string,
  id?: string,
  action?: string
): Promise<AdminRequest | Response> => {
  let body: unknown;
  if (["POST", "PATCH", "DELETE"].includes(request.method)) {
    const read = await readJsonBody(request);
    if (read instanceof Response) {
      return read;
    }
    body = read.value;
  }
  const key = request.headers.get("Idempotency-Key");
  return {
    method: request.method,
    resource,
    ...(id === undefined ? {} : { id }),
    ...(action === undefined ? {} : { action }),
    body,
    query: Object.fromEntries(new URL(request.url).searchParams),
    ...(key ? { idempotencyKey: key } : {}),
    clientIp: request.headers.get("cf-connecting-ip") ?? "unknown",
  };
};

/** Hands an EventSource or WebSocket to the caller's Push hub with their credential identity. */
const forwardPush = (
  request: Request,
  env: Env,
  ctx: PushContext
): Promise<Response> => {
  const headers = new Headers(request.headers);
  headers.delete("authorization");
  headers.set(INTERNAL_HEADER, JSON.stringify(ctx));
  const url = new URL(request.url);
  url.searchParams.delete("ticket");
  return env.PUSH_HUB.get(env.PUSH_HUB.idFromName(ctx.userId ?? "")).fetch(
    new Request(url, { headers, method: request.method })
  );
};

app.use("*", async (c, next) => {
  // Where the request entered Cloudflare travels with every call it makes.
  const { cf } = c.req.raw;
  c.set("internal", {
    ...internalContext(c.env.INTERNAL_MARKER, crypto.randomUUID()),
    entry: {
      colo: typeof cf?.colo === "string" ? cf.colo : null,
      continent: typeof cf?.continent === "string" ? cf.continent : null,
    },
  });
  await next();
  if (c.res.status !== 101) {
    c.header("X-Request-Id", c.get("internal").requestId);
  }
});
/** Whether the request names an Origin other than its own. */
const foreignOrigin = (request: Request): boolean => {
  const origin = request.headers.get("origin");
  return origin !== null && origin !== new URL(request.url).origin;
};
/**
 * A browser's cross-site request: an Origin other than this host's, or Fetch Metadata naming another
 * site. A browser sends one or both on every write; the CLI and other non-browser clients send
 * neither and pass.
 */
const crossSite = (request: Request): boolean => {
  const site = request.headers.get("sec-fetch-site");
  return (
    foreignOrigin(request) ||
    (site !== null && site !== "same-origin" && site !== "none")
  );
};
// Basic credentials a browser has cached ride along on a cross-site form post, so the admin and
// account APIs take writes from their own origin or from non-browser clients only.
const sameOriginWrites = async (
  c: Context<HttpEnv>,
  next: () => Promise<void>
) => {
  if (
    !["GET", "HEAD", "OPTIONS"].includes(c.req.method) &&
    crossSite(c.req.raw)
  ) {
    return c.json(
      {
        code: "forbidden",
        message: "Cross-origin writes are refused",
      },
      403
    );
  }
  await next();
};
app.use("/admin/*", sameOriginWrites);
app.use("/account/*", sameOriginWrites);
app.use("/jmap/*", cors(corsOptions));
app.use("/.well-known/jmap", cors(corsOptions));
/** How much of a fault's message the `requestFailed` log keeps. */
const FAULT_MESSAGE_LIMIT = 200;
/** A flag workerd sets on a Durable Object call's error, or null when it is absent. */
const faultFlag = (fault: Error, name: string): boolean | null => {
  const value: unknown = (fault as unknown as Record<string, unknown>)[name];
  return typeof value === "boolean" ? value : null;
};
/**
 * Runs one admin or account request on the Directory and answers with its result. A write may
 * change a setting, a credential or a Grant, so this isolate forgets its copies once the call ends,
 * even when it threw: the write may have committed and lost its reply. A User's own account write
 * (`userId`) drops only that User's cached credentials. Other isolates keep theirs for up to their
 * TTL (ADR 0002, docs/adr/0002-single-directory-durable-object.md).
 */
const adminCall = async (
  env: Env,
  ctx: InternalContext,
  request: AdminRequest,
  scope: { userId?: string } = {}
): Promise<Response> => {
  try {
    const result = await directory(env).admin(ctx, request);
    return Response.json(result.body, { status: result.status });
  } finally {
    if (request.method !== "GET") {
      if (scope.userId === undefined) {
        forgetServerSettings(env);
        forgetPrincipals(env);
      }
      forgetCredentials(env, scope.userId);
    }
  }
};
/** A 403 problem for a browser request the JMAP paths refuse before reading it. */
const refusedProblem = (detail: string): Response =>
  Response.json(
    { detail, status: 403, type: "about:blank" },
    { headers: { "content-type": "application/problem+json" }, status: 403 }
  );
// CORS does not apply to a WebSocket and a browser attaches cached Basic credentials to the upgrade,
// so another site could otherwise read and write the mailbox. Browsers use a ticket; non-browser
// clients send no Origin.
app.use("/jmap/ws", async (c, next) => {
  if (!c.req.query("ticket") && foreignOrigin(c.req.raw)) {
    return refusedProblem(
      "a WebSocket from another origin must authenticate with a ticket"
    );
  }
  await next();
});
/**
 * Fetch modes a script's own request has: a browser client sets its Authorization itself, which
 * makes a cross-origin request `cors`. A form, `sendBeacon` or a `no-cors` fetch carries only
 * ambient credentials.
 */
const SCRIPTED_MODES = new Set(["cors", "same-origin"]);
const scriptedPosts = async (
  c: Context<HttpEnv>,
  next: () => Promise<void>
) => {
  const mode = c.req.header("sec-fetch-mode");
  if (
    c.req.method === "POST" &&
    mode !== undefined &&
    !SCRIPTED_MODES.has(mode)
  ) {
    return refusedProblem(
      "a form, beacon or no-cors request cannot write here"
    );
  }
  await next();
};
app.use("/jmap/api", scriptedPosts);
app.use("/jmap/upload/*", scriptedPosts);
app.use("/jmap/ws-ticket", scriptedPosts);
/**
 * What the `requestFailed` log says about a fault: its name and the head of its message (a DO reset,
 * a lost connection), workerd's flags, and the DO method with its attempts, which tell a lost call
 * from an overload. Never the request, its body or a secret.
 */
const faultFields = (fault: Error): Record<string, unknown> => {
  const rpc = rpcFault(fault);
  return {
    faultMessage: String(fault.message).slice(0, FAULT_MESSAGE_LIMIT),
    faultName: fault.name,
    ...Object.fromEntries(
      ["durableObjectReset", "overloaded", "remote", "retryable"].map(
        (flag) => [flag, faultFlag(fault, flag)]
      )
    ),
    rpcAttempts: rpc?.attempts ?? null,
    rpcMethod: rpc?.method ?? null,
  };
};
/** A lost or timed-out Durable Object call is worth retrying soon. */
const retryHeaders = (fault: Error): Record<string, string> =>
  rpcFault(fault) !== undefined || faultFlag(fault, "retryable") === true
    ? { "Retry-After": "1" }
    : {};
app.onError((fault, c) => {
  // A DO refusal (disabled Account, hold, Role, migration) keeps its status as a problem response.
  const status = errorStatus(fault);
  // The colo says where the request entered.
  console.error(
    JSON.stringify({
      colo: c.req.raw.cf?.colo ?? null,
      ...faultFields(fault),
      outcome: "requestFailed",
      requestId: c.get("internal").requestId,
      ...(status === null ? {} : { status }),
    })
  );
  if (status !== null) {
    return c.body(
      JSON.stringify({
        detail: errorDetail(fault),
        status,
        type: "about:blank",
      }),
      status as ContentfulStatusCode,
      {
        "content-type": "application/problem+json",
        // A refusal for now (a migration, a move's hold): the client may try again shortly.
        ...(status === 503 ? { "Retry-After": "2" } : {}),
      }
    );
  }
  return c.json(
    {
      code: "unavailable",
      message: "Service temporarily unavailable",
    },
    503,
    retryHeaders(fault)
  );
});

app.post("/auth/login", async (c) => {
  const assertion = c.req.header("Cf-Access-Jwt-Assertion");
  if (!assertion) {
    return unauthorized(c.req.raw, c.env);
  }
  // Read now, never from the cache: a rotated or removed Access audience takes effect at once.
  const settings = await freshSettings(c.env, c.get("internal"), [
    "accessAudience",
    "accessCertsUrl",
  ]);
  if (
    typeof settings.accessCertsUrl !== "string" ||
    typeof settings.accessAudience !== "string"
  ) {
    return c.json(
      {
        code: "accessNotConfigured",
        message: "Access is not configured",
      },
      503
    );
  }
  const url = new URL(settings.accessCertsUrl);
  if (url.protocol !== "https:") {
    return c.json(
      {
        code: "accessNotConfigured",
        message: "Access certs URL must use HTTPS",
      },
      503
    );
  }
  let keys = keySets.get(url.href);
  if (!keys) {
    keys = createRemoteJWKSet(url);
    keySets.set(url.href, keys);
  }
  let email: string;
  try {
    const { payload } = await jwtVerify(assertion, keys, {
      algorithms: ["RS256"],
      audience: settings.accessAudience,
      issuer: url.origin,
    });
    if (typeof payload.email !== "string" || !payload.exp) {
      return unauthorized(c.req.raw, c.env);
    }
    ({ email } = payload);
  } catch (error) {
    if (error instanceof errors.JOSEError) {
      return unauthorized(c.req.raw, c.env);
    }
    throw error;
  }
  const result = await directory(c.env).loginExternal(c.get("internal"), email);
  return "error" in result
    ? c.json(
        {
          code: "notLinked",
          message: "External identity is not linked",
        },
        403
      )
    : c.json(result);
});

/** True when the request presents the bootstrap token; it never enters the credential cache. */
const presentsBootstrapToken = (request: Request, env: Env): boolean => {
  const provided =
    /^Bearer (?<secret>.+)$/iu.exec(request.headers.get("authorization") ?? "")
      ?.groups?.secret ?? "";
  return Boolean(env.BOOTSTRAP_TOKEN) && provided === env.BOOTSTRAP_TOKEN;
};

/** A bootstrap write (setup, the dev seed): authorized by the bootstrap token alone. */
const bootstrapCall = async (
  c: Context<HttpEnv>,
  resource: "setup" | "dev-seed"
): Promise<Response> => {
  if (!presentsBootstrapToken(c.req.raw, c.env)) {
    return unauthorized(c.req.raw, c.env);
  }
  const parsed = await readJsonBody(c.req.raw);
  if (parsed instanceof Response) {
    return parsed;
  }
  return adminCall(c.env, c.get("internal"), {
    body: parsed.value,
    method: "POST",
    resource,
  });
};

app.post("/admin/setup", (c) => bootstrapCall(c, "setup"));

// Local fixtures only: refused outright in deployed environments, before the token is examined.
app.post("/admin/dev/seed", async (c) => {
  if (c.env.ENVIRONMENT !== "dev") {
    return c.json(
      {
        code: "forbidden",
        message: "Seeding is only available in dev",
      },
      403
    );
  }
  return await bootstrapCall(c, "dev-seed");
});

app.get("/s/:token/:name", (c) =>
  share(
    c.req.raw,
    c.env,
    c.get("internal"),
    c.req.param("token"),
    c.req.param("name")
  )
);

// Unauthenticated, as Thunderbird asks before it has a password; the answer names no address.
app.get("/.well-known/autoconfig/mail/config-v1.1.xml", (c) =>
  autoconfig(c.req.raw, c.env, c.get("internal"))
);

// RFC 6764 §5, unauthenticated as Apple's apps first ask it: the DAV root on the canonical host,
// which a Domain's own `/.well-known/carddav*` and `/.well-known/caldav*` routes cannot reach.
const davWellKnown = async (c: Context<HttpEnv>) => {
  const settings = await serverSettings(c.env, c.get("internal"));
  const host = canonicalHostName(settings);
  return c.redirect(host === null ? "/dav/" : `https://${host}/dav/`, 301);
};
app.all("/.well-known/carddav", davWellKnown);
app.all("/.well-known/carddav/*", davWellKnown);
app.all("/.well-known/caldav", davWellKnown);
app.all("/.well-known/caldav/*", davWellKnown);

app.use("*", async (c, next) => {
  if (c.req.path === "/jmap/ws" && c.req.query("ticket")) {
    const ticket = await directory(c.env).consumeWsTicket(
      c.get("internal"),
      c.req.query("ticket") ?? ""
    );
    if (!ticket) {
      return unauthorized(c.req.raw, c.env);
    }
    // The hub resolves Roles itself, checking the ticket's issuing credential is still live.
    return forwardPush(c.req.raw, c.env, {
      ...c.get("internal"),
      userId: ticket.userId,
      ...(ticket.credentialId === undefined
        ? {}
        : { credentialId: ticket.credentialId }),
    });
  }
  const auth = await authenticate(c.req.raw, c.env, c.get("internal"));
  if (!auth) {
    return unauthorized(c.req.raw, c.env);
  }
  c.set("caller", auth.caller);
  c.set("secret", auth.secret);
  c.set("internal", { ...c.get("internal"), userId: auth.caller.userId });
  await next();
});

// A scoped app password (ADR 0056) has no Operator or Account admin powers: the admin API
// authorizes from the User's own Roles, which the scope would not narrow.
app.use("/admin/*", async (c, next) => {
  if (c.get("caller").scope !== undefined) {
    return c.json(
      {
        code: "forbidden",
        message: "A scoped app password cannot use the admin API",
      },
      403
    );
  }
  await next();
});

// A send-only app password (ADR 0065) reaches SMTP submission alone, over SMTP or `POST /submit`:
// everything else behind this gate refuses it, DAV in the plain text of its other credential
// refusal. After the admin gate, so the admin API keeps its own answer.
app.use("*", async (c, next) => {
  if (
    sendOnly(c.get("caller").scope?.allow) &&
    !(c.req.method === "POST" && c.req.path === "/submit")
  ) {
    return c.req.path === "/dav" || c.req.path.startsWith("/dav/")
      ? c.text(SEND_ONLY, 403)
      : c.json({ code: "forbidden", message: SEND_ONLY }, 403);
  }
  await next();
});

app.get("/.well-known/jmap", async (c) => {
  // A Session is the owner's sign-in: an Account never used is placed from here, off the answer.
  const placing = placeAccounts(
    c.env,
    c.get("internal"),
    c.get("caller"),
    "login"
  );
  if (placing) {
    c.executionCtx.waitUntil(placing);
  }
  return c.json(
    sessionDocument(
      c.get("caller"),
      await serverSettings(c.env, c.get("internal")),
      new URL(c.req.url).origin
    )
  );
});
// SMTP submission of one raw message over HTTP (`src/http/submit.ts`).
app.post("/submit", (c) => {
  const internal = c.get("internal");
  const caller = c.get("caller");
  return submitMessage(c.req.raw, caller, {
    account: (accountId) =>
      account(c.env, accountId, caller.objects?.[accountId]),
    bucket: c.env.MAIL,
    context: (accountId) => ({
      ...accountContext(internal, caller, accountId),
      via: "httpSubmit",
    }),
    memoryBudget: SMTP_DATA_BYTES,
    requestId: internal.requestId,
    resolve: (address) => resolveAddress(c.env, internal, address),
    sandbox: () => sandboxCheck(c.env, internal),
  });
});
app.post("/jmap/api", (c) =>
  forwardJmap(
    c.req.raw,
    c.env,
    c.get("internal"),
    c.get("caller"),
    c.get("secret")
  )
);
/** The caller for a route on one Account: asked of the Directory again when the cached one does not reach it. */
const callerOn = (
  c: Context<HttpEnv>,
  accountId: string
): Promise<VerifiedCaller> =>
  callerReaching(c.env, c.get("internal"), c.get("secret"), c.get("caller"), [
    accountId,
  ]);
app.post("/jmap/upload/:accountId", async (c) => {
  const accountId = c.req.param("accountId");
  const caller = await callerOn(c, accountId);
  return upload(
    c.req.raw,
    c.env,
    {
      ...c.get("internal"),
      role: caller.roles[accountId] ?? null,
      ...(caller.scope?.allow ? { allow: caller.scope.allow } : {}),
      via: "upload",
    },
    accountId,
    caller.objects?.[accountId]
  );
});
/**
 * A download's caller on one Account: their Role there, or, reaching it by Object shares alone,
 * their Principal, for the photos of the cards shared with them (ADR 0031).
 */
const downloadContext = (
  internal: InternalContext,
  caller: VerifiedCaller,
  accountId: string
): InternalContext => {
  const role = caller.roles[accountId] ?? null;
  const sharee = role === null && caller.shares?.[accountId] !== undefined;
  return {
    ...internal,
    role,
    ...(caller.scope?.allow ? { allow: caller.scope.allow } : {}),
    ...(sharee
      ? { access: "shares" as const, principalId: caller.principalId }
      : {}),
  };
};
const downloadRoute = async (c: Context<HttpEnv>, name: string) => {
  const accountId = c.req.param("accountId") ?? "";
  const caller = await callerOn(c, accountId);
  return download(
    c.req.raw,
    c.env,
    downloadContext(c.get("internal"), caller, accountId),
    accountId,
    c.req.param("blobId") ?? "",
    name,
    caller.objects?.[accountId]
  );
};
app.get("/jmap/download/:accountId/:blobId/:name", (c) =>
  downloadRoute(c, c.req.param("name"))
);
// RFC 8620 §6.2 lets a client expand {name} to the empty string (meli 0.8.13 does), which leaves
// the path ending in a slash.
app.get("/jmap/download/:accountId/:blobId/", (c) => downloadRoute(c, ""));
/**
 * An EventSource or WebSocket of a User whose Account was never used places it first, so the hub
 * finds an object to register with; the hub itself never creates one (ADR 0013,
 * docs/adr/0013-durable-object-placement.md).
 */
const pushRoute = async (c: Context<HttpEnv>) => {
  const caller = c.get("caller");
  const placed = await placeAccounts(
    c.env,
    c.get("internal"),
    caller,
    "eventSource"
  );
  return forwardPush(
    c.req.raw,
    c.env,
    pushContext(c.get("internal"), placed ?? caller)
  );
};
app.get("/jmap/eventsource", pushRoute);
app.get("/jmap/ws", pushRoute);
app.post("/jmap/ws-ticket", async (c) => {
  if (!/^Bearer /iu.test(c.req.header("authorization") ?? "")) {
    return c.json(
      {
        code: "forbidden",
        message: "Bearer credential required",
      },
      403
    );
  }
  return c.json({
    ticket: await directory(c.env).createWsTicket(
      c.get("internal"),
      c.get("caller").userId,
      c.get("caller").credentialId
    ),
  });
});
app.post("/auth/logout", async (c) => {
  if (c.get("caller").kind !== "sessionToken") {
    return c.json(
      { code: "forbidden", message: "Session token required" },
      403
    );
  }
  try {
    await directory(c.env).logout(c.get("internal"), c.get("secret"));
  } finally {
    // Revocation may have committed even when its reply was lost.
    await invalidateCredential(c.env, c.get("secret"));
  }
  return c.body(null, 204);
});

app.all("/account/*", async (c) => {
  if (c.get("caller").kind !== "sessionToken") {
    return c.json(
      { code: "forbidden", message: "Session token required" },
      403
    );
  }
  const [resource, id] = c.req.path.split("/").slice(2);
  if (resource !== "app-passwords" && resource !== "external-identity") {
    return c.notFound();
  }
  const parsed = await adminRequest(c.req.raw, `self-${resource}`, id);
  if (parsed instanceof Response) {
    return parsed;
  }
  return adminCall(c.env, c.get("internal"), parsed, {
    userId: c.get("caller").userId,
  });
});
/**
 * CalDAV and CardDAV on the caller's own Personal Account (ADR 0061), behind the same gate as JMAP:
 * Basic with an app password, its scope applied. A scope that leaves the Personal Account out is
 * refused everything. A stale op contract is a 503 with Retry-After, as any refusal for now is.
 */
const davRoute = async (c: Context<HttpEnv>): Promise<Response> => {
  const caller = c.get("caller");
  const accountId = caller.principalId;
  if (caller.accounts[accountId]?.isPersonal !== true) {
    return c.text(
      "This app password does not reach your Personal Account",
      403
    );
  }
  const ctx: InternalContext = {
    ...accountContext(c.get("internal"), caller, accountId),
    via: "dav",
  };
  const rpc = account(c.env, accountId, caller.objects?.[accountId]);
  return await serveDav(
    c.req.raw,
    {
      accountId,
      displayName: caller.displayName || caller.primaryAddress,
      freeBusy: outboxFreeBusy(c.env, ctx, caller),
      readOnly: caller.scope?.readOnly === true,
      ...(caller.scope?.allow ? { allow: caller.scope.allow } : {}),
    },
    async (op) => {
      const result = await rpc.dav(ctx, {
        ...op,
        contract: DAV_CONTRACT,
      } as DavOp);
      if ("stale" in result) {
        throw new StatusError(
          503,
          "davStale: the Account runs another deploy; retry"
        );
      }
      return result;
    },
    DAV_PAGE
  );
};
const DAV_METHODS = [
  "OPTIONS",
  "PROPFIND",
  "PROPPATCH",
  "REPORT",
  "GET",
  "HEAD",
  "PUT",
  "DELETE",
  "MOVE",
];
app.on(DAV_METHODS, ["/dav", "/dav/*"], davRoute);
// MKCOL is 403 and every other method 405, answered by the same route after the gate.
app.all("/dav", davRoute);
app.all("/dav/*", davRoute);
// Captures stream from R2 here; the Directory only authorizes (Operator) and checks the Account.
app.get("/admin/accounts/:id/trace", async (c) => {
  const id = c.req.param("id");
  const parsed = await adminRequest(c.req.raw, "accounts", id, "trace");
  if (parsed instanceof Response) {
    return parsed;
  }
  const result = await directory(c.env).admin(c.get("internal"), parsed);
  if (result.status !== 200) {
    return Response.json(result.body, { status: result.status });
  }
  const { date } = result.body as { date: string };
  return new Response(traceDay(c.env.MAIL, id, date), {
    headers: {
      "cache-control": "private, no-store",
      "content-disposition": `attachment; filename="trace-${id}-${date}.jsonl"`,
      "content-type": "application/x-ndjson",
    },
  });
});
app.all("/admin/*", async (c) => {
  const [resource = "", rawId, ...actions] = new URL(c.req.url).pathname
    .split("/")
    .slice(2);
  // The `self-` resources are the session-token-only `/account/*` API's internal names: through
  // here an app password could mint, list and revoke app passwords of its own.
  if (resource.startsWith("self-")) {
    return c.json(
      {
        code: "notFound",
        message: `Unknown resource ${resource}`,
      },
      404
    );
  }
  const id = rawId === undefined ? undefined : decodeURIComponent(rawId);
  const parsed = await adminRequest(
    c.req.raw,
    resource,
    id,
    actions.length > 0 ? actions.join("/") : undefined
  );
  if (parsed instanceof Response) {
    return parsed;
  }
  return adminCall(c.env, c.get("internal"), parsed);
});

export { app };
