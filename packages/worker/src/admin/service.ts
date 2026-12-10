/* oxlint-disable complexity, no-nested-ternary, unicorn/no-lonely-if, unicorn/prefer-code-point, no-use-before-define, require-await, no-await-in-loop -- resource dispatch is intentionally centralized so authorization, audit and idempotency stay at one boundary */
// fallow-ignore-file boundary-violation -- the Worker admin layer is the Directory store's HTTP boundary
import {
  idempotencyFingerprint,
  newAppPassword,
  normalizeAddress,
  randomId,
} from "@cubby/directory";
import type {
  AccountView,
  Audited,
  Db,
  DirectoryStore,
  Json,
  JsonObject,
} from "@cubby/directory";
import { checkImportCreate, isReadOnlyMethod } from "@cubby/jmap";
import type { Role } from "@cubby/model";
import { Conflict, Result } from "@cubby/result";

import {
  importPrivateHostsAllowed,
  refuseImportHost,
} from "../account/import/host";
import type { AccountObject, InternalContext } from "../contracts";
import { enqueueEffects, readinessEffects } from "../directory/outbox";
import {
  isSecretSetting,
  redactSettings,
  settingsRecord,
} from "../directory/settings";
import {
  validateAccountSettingsPatch,
  validateServerSettingsPatch,
} from "../directory/settings-schema";
import { migrateWorkerTables } from "../directory/worker-schema";
import { base64url } from "../encoding";
import type { Env } from "../env";
import { account as accountRpc, locationHint, objectOf } from "../http/rpc";
import { regionOfColo } from "../metrics/placement";
import { analyticsSql, datasetName } from "../metrics/query";
import {
  alertAllowlist,
  outboundSandboxed,
  testAllowlist,
} from "../outbound/sandbox";
import { audited, auditContext } from "./audit";
import { CloudflareApiError, cloudflareClient } from "./cloudflare";
import type { CloudflareAdminClient, DomainCheck } from "./cloudflare";
import { cloudflareBudget } from "./cloudflare-budget";
import {
  addressRoutingEffects,
  applyStoredDomain,
  discoveryOf,
  discoveryWarnings,
  domainAddresses,
  plannedZone,
  planDomain,
  routingEffects,
  routingRefusal,
  setDomainCatchAll,
} from "./domains";
import {
  fromCloudflareError,
  fromError,
  json,
  object,
  problem,
  responseOf,
  unwrap,
} from "./http";
import { metricsView } from "./metrics";
import { objectSharesRoute } from "./object-shares";
import { placementRoute } from "./placement";
import { restoreRoute } from "./restore";
import type {
  AdminRequest,
  AdminResponse,
  AdminServices,
  GrantInput,
} from "./types";
import { listWorkerVersions, recordRunningVersion } from "./worker-versions";

const DAY = 86_400_000;
const WRITE_METHODS = new Set(["POST", "PATCH"]);
const SECRET_RESPONSE_RESOURCES = new Set([
  "app-passwords",
  "self-app-passwords",
]);
const idempotencyInFlight = new Map<
  string,
  { fingerprint: string; promise: Promise<AdminResponse> }
>();
const ROLES = new Set<Role>(["reader", "member", "admin"]);
/** The Account keys an admin of the Account may patch; docs/admin-api.md lists them. */
export const ACCOUNT_ADMIN_PATCHES = new Set([
  "displayName",
  "undoWindowSeconds",
  "spamThresholds",
  "shareLimit",
  "itipAutoAdd",
  "timeZone",
]);

const string = (body: JsonObject, key: string): string | null =>
  typeof body[key] === "string" ? body[key] : null;

/** The Grant `id` names, or the refusal: unknown, or a body naming another User or Account than its own. */
const grantNamed = (
  store: DirectoryStore,
  id: string,
  body: JsonObject
): Result<
  NonNullable<ReturnType<DirectoryStore["getGrant"]>>,
  AdminResponse
> => {
  const grant = store.getGrant(id);
  if (!grant) {
    return Result.err(problem(404, "notFound", `Unknown Grant ${id}`));
  }
  const accountId = string(body, "accountId");
  const userId = string(body, "userId");
  return (accountId && accountId !== grant.accountId) ||
    (userId && userId !== grant.userId)
    ? Result.err(
        problem(
          409,
          "grantTargetMismatch",
          "Grant id does not match the supplied User or Account"
        )
      )
    : Result.ok(grant);
};

const boolean = (body: JsonObject, key: string): boolean | undefined =>
  typeof body[key] === "boolean" ? body[key] : undefined;

/** Null, or a list of strings. */
const strings = (value: unknown): value is string[] | null =>
  value === null ||
  (Array.isArray(value) && value.every((item) => typeof item === "string"));

/**
 * An app password create's fields: its User and label, and its scope (ADR 0056, ADR 0065), read
 * only, the only Accounts it reaches and the only Permissions it holds, all fixed for its life. The
 * Directory checks the names.
 */
const appPasswordInput = (
  body: JsonObject,
  userId: string | null
):
  | {
      userId: string;
      label: string;
      scope: {
        readOnly: boolean;
        accountIds: string[] | null;
        allow: string[] | null;
      };
    }
  | AdminResponse => {
  const label = string(body, "label");
  if (!(userId && label)) {
    return problem(400, "invalidArguments", "userId and label are required");
  }
  const readOnly = body.readOnly ?? false;
  const accountIds = body.accountIds ?? null;
  const allow = body.allow ?? null;
  return typeof readOnly === "boolean" && strings(accountIds) && strings(allow)
    ? { label, scope: { accountIds, allow, readOnly }, userId }
    : problem(
        400,
        "invalidArguments",
        "readOnly must be a boolean, and accountIds and allow lists of names"
      );
};

const number = (body: JsonObject, key: string): number | undefined =>
  typeof body[key] === "number" && Number.isFinite(body[key])
    ? body[key]
    : undefined;

const READ_ONLY_SETTINGS = new Set([
  "deployment.directoryLocationHint",
  "deployment.environment",
  "deployment.outboundRecipientScope",
  "deployment.outboundAlertAllowlist",
  "deployment.outboundTestAllowlist",
]);

/**
 * Non-secret settings as one object keyed by dotted key, plus the read-only
 * `deployment.environment` (the Worker's `ENVIRONMENT` var) that deploy and doctor match,
 * `deployment.directoryLocationHint` (the `DIRECTORY_LOCATION_HINT` var as set, or null), which
 * doctor checks in production, and,
 * while the outbound sandbox is on, `deployment.outboundRecipientScope` (`own-domains`), which the
 * conformance harness requires before it runs against a deployed Worker, and
 * `deployment.outboundAlertAllowlist` and `deployment.outboundTestAllowlist`: whether alert mail,
 * or any send, has exact addresses outside the Domains (booleans; the addresses are secrets and
 * never shown).
 */
const publicSettings = (store: DirectoryStore, env: Env) => ({
  ...Object.fromEntries(
    store
      .listSettings()
      .filter(({ key }) => !isSecretSetting(key))
      .map(({ key, value }) => [key, value])
  ),
  "deployment.directoryLocationHint": env.DIRECTORY_LOCATION_HINT ?? null,
  "deployment.environment": env.ENVIRONMENT,
  ...(outboundSandboxed(env)
    ? {
        "deployment.outboundAlertAllowlist": alertAllowlist(env).size > 0,
        "deployment.outboundRecipientScope": "own-domains",
        "deployment.outboundTestAllowlist": testAllowlist(env).size > 0,
      }
    : {}),
});

const accountRole = (
  store: DirectoryStore,
  userId: string,
  accountId: string
): Role | null =>
  store.listGrantsForUser(userId).find((grant) => grant.accountId === accountId)
    ?.role ?? null;

/**
 * The Account holding an id-addressed Grant or Address, from the record itself, never a
 * caller-supplied one: an unknown record and another Account's both read as not permitted. Undefined
 * for the other resources.
 */
const recordAccountId = (
  store: DirectoryStore,
  resource: string,
  id: string
): string | null | undefined => {
  switch (resource) {
    case "grants": {
      return store.getGrant(id)?.accountId ?? null;
    }
    case "addresses": {
      return store.getAddress(id).unwrapOr(null)?.accountId ?? null;
    }
    default: {
      return undefined;
    }
  }
};

const accountIdFor = (
  store: DirectoryStore,
  request: AdminRequest
): string | null => {
  if (request.resource === "accounts") {
    return request.id ?? null;
  }
  const owner = request.id
    ? recordAccountId(store, request.resource, request.id)
    : undefined;
  if (owner !== undefined) {
    return owner;
  }
  const body = object(request.body);
  if (body && typeof body.accountId === "string") {
    return body.accountId;
  }
  return request.query?.accountId ?? null;
};

const validateAccountAdminPatch = (
  store: DirectoryStore,
  account: AccountView,
  body: JsonObject
): AdminResponse | null => {
  if (!Object.keys(body).every((key) => ACCOUNT_ADMIN_PATCHES.has(key))) {
    return problem(
      403,
      "forbidden",
      "This Account setting requires an Operator"
    );
  }
  if (body.displayName !== undefined && typeof body.displayName !== "string") {
    return problem(400, "invalidArguments", "displayName must be a string");
  }
  if (body.shareLimit !== undefined) {
    const { shareLimit } = body;
    if (
      typeof shareLimit !== "number" ||
      !Number.isSafeInteger(shareLimit) ||
      shareLimit < 0
    ) {
      return problem(
        400,
        "invalidArguments",
        "shareLimit must be a non-negative integer"
      );
    }
    const configured =
      account.settings.shareLimit ?? store.getSetting("shares.limit") ?? 500;
    if (typeof configured === "number" && shareLimit > configured) {
      return problem(
        403,
        "forbidden",
        "Account admins may only lower the Share limit"
      );
    }
  }
  if (body.undoWindowSeconds !== undefined) {
    const { undoWindowSeconds } = body;
    if (
      typeof undoWindowSeconds !== "number" ||
      !Number.isSafeInteger(undoWindowSeconds) ||
      undoWindowSeconds < 0
    ) {
      return problem(
        400,
        "invalidArguments",
        "undoWindowSeconds must be a non-negative integer"
      );
    }
    const maximum =
      store.getSetting("outbound.undoWindowMaximumSeconds") ?? 300;
    if (typeof maximum === "number" && undoWindowSeconds > maximum) {
      return problem(
        403,
        "forbidden",
        "undoWindowSeconds exceeds the server maximum"
      );
    }
  }
  if (body.spamThresholds !== undefined) {
    const thresholds = object(body.spamThresholds);
    if (
      !thresholds ||
      Object.keys(thresholds).length === 0 ||
      !Object.keys(thresholds).every(
        (key) => key === "suspicious" || key === "spam"
      ) ||
      Object.values(thresholds).some(
        (value) => typeof value !== "number" || !Number.isFinite(value)
      )
    ) {
      return problem(
        400,
        "invalidArguments",
        "spamThresholds accepts only finite suspicious and spam values"
      );
    }
    const current = object(account.settings.spamThresholds) ?? {};
    const suspicious = (thresholds.suspicious ??
      current.suspicious ??
      store.getSetting("spam.suspicious") ??
      3.5) as number;
    const spam = (thresholds.spam ??
      current.spam ??
      store.getSetting("spam.spam") ??
      6) as number;
    const minimum = store.getSetting("spam.thresholdMinimum");
    const maximum = store.getSetting("spam.thresholdMaximum");
    const lower = typeof minimum === "number" ? minimum : 0;
    const upper = typeof maximum === "number" ? maximum : 100;
    if (suspicious < lower || spam > upper || suspicious >= spam) {
      return problem(
        403,
        "forbidden",
        `spam thresholds must satisfy ${lower} <= suspicious < spam <= ${upper}`
      );
    }
  }
  return null;
};

/**
 * A Personal Account's Primary Address is its owner's sign-in name: of its admins, only the owner
 * moves or removes it (ADR 0070). The Operator is let through before this is asked.
 */
const primaryAddressRefusal = (
  store: DirectoryStore,
  userId: string,
  id: string
): AdminResponse | null => {
  const address = store.getAddress(id).unwrapOr(null);
  const ownerUserId = address
    ? store.getAccount(address.accountId).unwrapOr(null)?.ownerUserId
    : null;
  if (!address || !ownerUserId || ownerUserId === userId) {
    return null;
  }
  const owner = store.getUser(ownerUserId).unwrapOr(null);
  return owner?.primaryAddress.toLowerCase() === address.address.toLowerCase()
    ? problem(
        403,
        "forbidden",
        "Only the owner or an Operator may move or remove a Primary Address"
      )
    : null;
};

const authorize = (
  store: DirectoryStore,
  ctx: InternalContext,
  request: AdminRequest
): AdminResponse | null => {
  if (request.resource === "setup" || request.resource === "dev-seed") {
    // Both are reached only through the bootstrap token at the edge, never with a User.
    return ctx.userId === null
      ? null
      : problem(409, "alreadySetup", "Setup has already completed");
  }
  if (ctx.userId === null) {
    return problem(401, "unauthorized", "Authentication is required");
  }
  const actor = store.getUser(ctx.userId);
  if (actor.isErr() || actor.value.disabled) {
    return problem(401, "unauthorized", "Unknown caller");
  }
  if (request.resource === "self-app-passwords") {
    return null;
  }
  if (request.resource === "self-external-identity") {
    return request.method === "GET"
      ? null
      : problem(
          403,
          "forbidden",
          "External identity is read-only for the current User"
        );
  }
  if (actor.value.isOperator) {
    return null;
  }
  const accountId = accountIdFor(store, request);
  if (!accountId || accountRole(store, ctx.userId, accountId) !== "admin") {
    return problem(
      403,
      "forbidden",
      "Operator or Account admin permission is required"
    );
  }
  if (request.resource === "accounts") {
    if (request.method === "GET") {
      return null;
    }
    if (request.method === "PATCH") {
      const body = object(request.body);
      if (
        body &&
        Object.keys(body).every((key) => ACCOUNT_ADMIN_PATCHES.has(key))
      ) {
        const account = store.getAccount(accountId);
        if (account.isErr()) {
          return fromError(account.error);
        }
        return validateAccountAdminPatch(store, account.value, body);
      }
    }
  }
  if (
    request.resource === "addresses" &&
    request.id !== undefined &&
    request.method !== "GET"
  ) {
    const refusal = primaryAddressRefusal(store, ctx.userId, request.id);
    if (refusal) {
      return refusal;
    }
  }
  if (request.resource === "addresses" && request.action === "move") {
    // A move takes the Address from the Account checked above and gives it to the body's: its
    // admin must be one of both (ADR 0070). A missing target is the handler's 400.
    const target = object(request.body)?.accountId;
    return typeof target !== "string" ||
      accountRole(store, ctx.userId, target) === "admin"
      ? null
      : problem(
          403,
          "forbidden",
          "Operator or Account admin permission is required"
        );
  }
  if (["grants", "addresses", "shares"].includes(request.resource)) {
    return null;
  }
  return problem(403, "forbidden", "This operation requires an Operator");
};

/** The ids a JMAP argument names: a list, or the keys of a map. */
const idsOf = (value: unknown): string[] =>
  Array.isArray(value) ? value.map(String) : Object.keys(object(value) ?? {});

/** Every id an argument names, as not found. */
const allNotFound = (value: unknown) =>
  Object.fromEntries(idsOf(value).map((id) => [id, { type: "notFound" }]));

/**
 * What an Account never used answers, without creating it: nothing to list, and nothing to update
 * or destroy. Null for an Import start, which is its first use.
 */
const unusedAnswer = (
  accountId: string,
  name: string,
  args: JsonObject
): unknown => {
  if (name === "Import/set" && args.create !== undefined) {
    return null;
  }
  const answer = isReadOnlyMethod(name)
    ? { accountId, list: [], notFound: idsOf(args.ids), state: null }
    : {
        accountId,
        notDestroyed: allNotFound(args.destroy),
        notUpdated: allNotFound(args.update),
      };
  return { methodResponses: [[name, answer, "admin"]] };
};

/**
 * How an Import start reaches the never-used Account it creates (ADR 0013,
 * docs/adr/0013-durable-object-placement.md): with its recorded hint, else with the region of the
 * colo the Operator's request entered at, recorded first as its hint. A colo the table does not map
 * leaves it unhinted, and Cloudflare creates it near the Directory.
 */
const importStartReach = (
  store: DirectoryStore,
  accountId: string,
  reach: AccountObject,
  entry: InternalContext["entry"]
): AccountObject => {
  const region = reach.hint ? null : regionOfColo(entry?.colo ?? null);
  const hinted =
    region === null ? null : store.setUnplacedHint(accountId, region);
  return hinted?.isOk() ? objectOf(hinted.value) : reach;
};

/**
 * One JMAP method on an Account, with the Operator as `admin`. An Account whose object was never
 * used holds nothing, so a read, an update or a destruction is answered here without creating it
 * (ADR 0013); an Import start is its first use, `admin`, and creates it
 * (`importStartReach`). The call comes from the Directory, not from where the admin request
 * entered, so no entry colo goes with it and the placement records none.
 */
const accountJmap = (
  store: DirectoryStore,
  env: Env,
  ctx: InternalContext,
  accountId: string,
  name: string,
  args: JsonObject
): Promise<unknown> => {
  const row = store.getAccount(accountId);
  const reach = row.isOk() ? objectOf(row.value) : {};
  const local = reach.unplaced ? unusedAnswer(accountId, name, args) : null;
  if (local !== null) {
    return Promise.resolve(local);
  }
  const { entry, ...directoryCtx } = ctx;
  // Past `unusedAnswer`, a call to an Account never used is an Import start.
  const target = reach.unplaced
    ? importStartReach(store, accountId, reach, entry)
    : reach;
  return accountRpc(env, accountId, target).jmap(
    { ...directoryCtx, role: "admin", via: "admin" },
    {
      methodCalls: [[name, { accountId, ...args }, "admin"]],
      using: ["urn:ietf:params:jmap:core", "urn:cubby:ext"],
    }
  );
};

const jmapFailure = (
  value: unknown,
  expectedMethod: string
): AdminResponse | null => {
  const response = object(value);
  const methodResponses = response?.methodResponses;
  if (!Array.isArray(methodResponses)) {
    return problem(
      502,
      "accountProtocolError",
      "The Account returned an invalid JMAP response"
    );
  }
  const [method] = methodResponses;
  if (!Array.isArray(method) || typeof method[0] !== "string") {
    return problem(
      502,
      "accountProtocolError",
      "The Account returned no JMAP method response"
    );
  }
  if (method[0] === "error") {
    const error = object(method[1]);
    return problem(
      400,
      typeof error?.type === "string" ? error.type : "accountMethodError",
      `${expectedMethod} failed`
    );
  }
  return method[0] === expectedMethod
    ? null
    : problem(
        502,
        "accountProtocolError",
        `Expected ${expectedMethod}, received ${method[0]}`
      );
};

const generateVapid = async (): Promise<{
  privateJwk: JsonWebKey;
  publicKey: string;
}> => {
  const pair = (await crypto.subtle.generateKey(
    { name: "ECDSA", namedCurve: "P-256" },
    true,
    ["sign", "verify"]
  )) as CryptoKeyPair;
  const privateJwk = (await crypto.subtle.exportKey(
    "jwk",
    pair.privateKey
  )) as JsonWebKey;
  const raw = new Uint8Array(
    (await crypto.subtle.exportKey("raw", pair.publicKey)) as ArrayBuffer
  );
  return { privateJwk, publicKey: base64url(raw) };
};

const CLOUDFLARE_SETUP_SETTINGS = {
  cloudflareAccountId: "cloudflare.accountId",
  sendEventsQueueId: "cloudflare.sendEventsQueueId",
  workerName: "cloudflare.workerName",
} as const;

/** Setup step 4: plan the first Domain when Cloudflare is configured; never applies it. */
const planFirstDomain = async (
  store: DirectoryStore,
  env: Env,
  db: Db,
  domainId: string
): Promise<{ domain: unknown; domainPlan: unknown }> => {
  const domain = unwrap(store.getDomain(domainId));
  const settings = settingsRecord(store);
  // Setup has just written canonicalHost, so the discovery settings are there.
  const discovery = discoveryOf(settings);
  if (
    typeof settings["cloudflare.accountId"] !== "string" ||
    typeof settings["cloudflare.workerName"] !== "string" ||
    discovery === null
  ) {
    return {
      domain,
      domainPlan: {
        deferred: true,
        reason:
          "Run domain add after Cloudflare settings are configured to inspect and apply the plan",
      },
    };
  }
  try {
    const plan = await cloudflareClient(env, settings).plan(
      domain.name,
      discovery
    );
    if (domain.zoneId.startsWith("pending:")) {
      db.run(
        "UPDATE domains SET zoneId = ? WHERE id = ?",
        plan.zoneId,
        domainId
      );
    }
    return {
      domain: unwrap(store.recordDomainStep(domainId, plannedZone(plan))),
      domainPlan: plan,
    };
  } catch (error) {
    return {
      domain,
      domainPlan: {
        deferred: true,
        reason: `The first Domain plan failed; rerun domain add: ${error instanceof Error ? error.message : String(error)}`,
      },
    };
  }
};

interface BootstrapInput {
  body: JsonObject;
  canonicalHost: string;
  accessAudience: string;
  accessCertsUrl: string;
  domainName: string;
  address: { address: string; localPart: string };
}

const alreadySetUp = (store: DirectoryStore): boolean =>
  store.getSetting("setup.complete") === true || store.listUsers().length > 0;

/** Validates a setup body; shared by setup and the dev seed. */
const bootstrapInput = (value: unknown): BootstrapInput | AdminResponse => {
  const body = object(value);
  if (!body) {
    return problem(400, "invalidArguments", "A JSON object is required");
  }
  const canonicalHost = string(body, "canonicalHost");
  const accessAudience = string(body, "accessAudience");
  const accessCertsUrl = string(body, "accessCertsUrl");
  const domainName = string(body, "domain");
  const address = string(body, "address");
  if (!(
    canonicalHost &&
    accessAudience &&
    accessCertsUrl &&
    domainName &&
    address
  )) {
    return problem(
      400,
      "invalidArguments",
      "canonicalHost, accessAudience, accessCertsUrl, domain and address are required"
    );
  }
  const normalized = normalizeAddress(address);
  if (
    normalized.isErr() ||
    normalized.value.domain !== domainName.toLowerCase()
  ) {
    return problem(
      400,
      "invalidArguments",
      "The first Operator address must be on the first Domain"
    );
  }
  return {
    accessAudience,
    accessCertsUrl,
    address: normalized.value,
    body,
    canonicalHost,
    domainName,
  };
};

/**
 * Setup steps 1 to 3 and 5: the Operator, their Personal Account, Address and first app password,
 * the first Domain row, the VAPID pair and server settings. Runs inside the caller's transaction
 * and throws on any failure so the whole bootstrap rolls back.
 */
const writeBootstrap = (
  store: DirectoryStore,
  db: Db,
  ctx: InternalContext,
  request: AdminRequest,
  input: BootstrapInput,
  secrets: {
    issued: { hash: string; secret: string };
    vapid: { privateJwk: JsonWebKey; publicKey: string };
  }
) => {
  if (alreadySetUp(store)) {
    throw new Conflict({
      description: "Setup has already completed",
      reason: "alreadySetup",
    });
  }
  const { body, address } = input;
  const at = Date.now();
  const userId = randomId();
  const accountId = randomId();
  const added = store.addDomain(
    input.domainName,
    string(body, "zoneId") ?? `pending:${input.domainName}`
  );
  if (added.isErr()) {
    throw added.error;
  }
  const displayName = string(body, "displayName") ?? "";
  const externalIdentity = (
    string(body, "externalIdentity") ?? address.address
  ).toLowerCase();
  db.run(
    `INSERT INTO accounts (id, kind, ownerUserId, name, displayName, createdAt)
     VALUES (?, 'personal', ?, ?, ?, ?)`,
    accountId,
    userId,
    address.address,
    displayName || address.address,
    at
  );
  db.run(
    `INSERT INTO users (id, kind, isOperator, displayName, externalIdentity, personalAccountId, primaryAddress, createdAt)
     VALUES (?, 'human', 1, ?, ?, ?, ?, ?)`,
    userId,
    displayName,
    externalIdentity,
    accountId,
    address.address,
    at
  );
  db.run(
    "INSERT INTO addresses (address, localPart, domainId, accountId, createdAt) VALUES (?, ?, ?, ?, ?)",
    address.address,
    address.localPart,
    added.value.id,
    accountId,
    at
  );
  const password = store.createAppPassword(
    userId,
    "bootstrap",
    secrets.issued.hash
  );
  if (password.isErr()) {
    throw password.error;
  }
  for (const [key, settingValue] of Object.entries({
    accessAudience: input.accessAudience,
    accessCertsUrl: input.accessCertsUrl,
    canonicalHost: input.canonicalHost,
    "setup.complete": true,
    "vapid.privateJwk": secrets.vapid.privateJwk as unknown as Json,
    "vapid.publicKey": secrets.vapid.publicKey,
    ...Object.fromEntries(
      Object.entries(CLOUDFLARE_SETUP_SETTINGS).flatMap(([field, settingKey]) =>
        typeof body[field] === "string" ? [[settingKey, body[field]]] : []
      )
    ),
  })) {
    store.setSetting(key, settingValue as Json, userId);
  }
  enqueueEffects(db, { affectedAccountIds: [accountId] }, at);
  const user = unwrap(store.getUser(userId));
  const account = unwrap(store.getAccount(accountId));
  store.appendAudit({
    ...auditContext({ ...ctx, userId }, request, userId),
    after: json(user),
  });
  return {
    account,
    appPassword: secrets.issued.secret,
    domainId: added.value.id,
    user,
  };
};

const setup = async (
  store: DirectoryStore,
  env: Env,
  ctx: InternalContext,
  request: AdminRequest,
  db: Db
): Promise<AdminResponse> => {
  if (alreadySetUp(store)) {
    return problem(409, "alreadySetup", "Setup has already completed");
  }
  const input = bootstrapInput(request.body);
  if ("status" in input) {
    return input;
  }
  const secrets = {
    issued: await newAppPassword(),
    vapid: await generateVapid(),
  };
  // Create the Worker tables outside the write: a rolled-back first migration must not be cached.
  migrateWorkerTables(db);
  try {
    const value = db.transaction(() =>
      writeBootstrap(store, db, ctx, request, input, secrets)
    );
    const { domainId, ...created } = value;
    const planned = await planFirstDomain(store, env, db, domainId);
    return {
      body: { ...created, ...planned },
      status: 201,
    };
  } catch (error) {
    return fromError(error);
  }
};

/** The User fields `POST /admin/users` accepts; a problem when the placement hint is unknown. */
const userInput = (
  body: JsonObject
): Parameters<DirectoryStore["createUser"]>[0] | AdminResponse => {
  const address = string(body, "address");
  if (!address) {
    return problem(400, "invalidArguments", "address is required");
  }
  const hint = locationHint(body.locationHint);
  if (
    body.locationHint !== undefined &&
    body.locationHint !== null &&
    hint === undefined
  ) {
    return problem(
      400,
      "invalidArguments",
      "locationHint is not a supported placement hint"
    );
  }
  const displayName = string(body, "displayName");
  const externalIdentity = string(body, "externalIdentity");
  const isOperator = boolean(body, "isOperator");
  return {
    address,
    ...(displayName === null ? {} : { displayName }),
    ...(externalIdentity === null ? {} : { externalIdentity }),
    ...(body.kind === "human" || body.kind === "agent"
      ? { kind: body.kind }
      : {}),
    ...(isOperator === undefined ? {} : { isOperator }),
    ...(hint === undefined ? {} : { locationHint: hint }),
  };
};

/** `userInput`, refusing an address its Domain's Address rules could not route. */
const newUserInput = (
  store: DirectoryStore,
  body: JsonObject
): Parameters<DirectoryStore["createUser"]>[0] | AdminResponse => {
  const input = userInput(body);
  return "status" in input
    ? input
    : (routingRefusal(store, input.address) ?? input);
};

/** An Address that reached a Shared Account, which may make it its first Identity (ADR 0067). */
const sharedAddresses = (
  store: DirectoryStore,
  accountId: string,
  address: string
): { accountId: string; address: string }[] =>
  store.getAccount(accountId).unwrapOr(null)?.kind === "shared"
    ? [{ accountId, address }]
    : [];

/** `POST /admin/addresses`. */
const createAddress = (
  store: DirectoryStore,
  db: Db,
  ctx: InternalContext,
  request: AdminRequest,
  body: JsonObject
): AdminResponse => {
  const address = string(body, "address");
  const accountId = string(body, "accountId");
  if (!(address && accountId)) {
    return problem(
      400,
      "invalidArguments",
      "address and accountId are required"
    );
  }
  const refused = routingRefusal(store, address);
  if (refused) {
    return refused;
  }
  const result = audited(
    store,
    db,
    ctx,
    request,
    () =>
      store.addAddress(address, accountId).map((value) => ({
        after: json(value),
        resourceId: value.address,
        value,
      })),
    (value) => ({
      affectedAccountIds: [value.accountId],
      sharedAddresses: sharedAddresses(store, value.accountId, value.address),
      ...routingEffects(store, value.domainId),
    })
  );
  return responseOf(result, 201);
};

/** The Shared Account fields `POST /admin/accounts` accepts. */
const sharedAccountInput = (
  body: JsonObject
): Parameters<DirectoryStore["createSharedAccount"]>[0] | AdminResponse => {
  const name = string(body, "name");
  if (!name) {
    return problem(400, "invalidArguments", "name is required");
  }
  const hint = locationHint(body.locationHint);
  if (
    body.locationHint !== undefined &&
    body.locationHint !== null &&
    hint === undefined
  ) {
    return problem(
      400,
      "invalidArguments",
      "locationHint is not a supported placement hint"
    );
  }
  const displayName = string(body, "displayName");
  return {
    name,
    ...(displayName === null ? {} : { displayName }),
    ...(hint === undefined ? {} : { locationHint: hint }),
  };
};

const SEED_DOMAIN_STEPS = ["routing", "routed", "sending", "ready"] as const;
const MAX_SEED_USERS = 10;

/**
 * Local development fixture: bootstrap, a first Domain marked ready without any Cloudflare call,
 * Users and one Shared Account, in one transaction. The edge accepts only the bootstrap token and
 * only when `ENVIRONMENT` is `dev`.
 */
const seed = async (
  store: DirectoryStore,
  env: Env,
  ctx: InternalContext,
  request: AdminRequest,
  db: Db
): Promise<AdminResponse> => {
  if (env.ENVIRONMENT !== "dev") {
    return problem(403, "forbidden", "Seeding is only available in dev");
  }
  if (alreadySetUp(store)) {
    return problem(409, "alreadySetup", "Setup has already completed");
  }
  const body = object(request.body);
  const input = bootstrapInput(body?.setup);
  if ("status" in input) {
    return input;
  }
  const rawUsers = body?.users ?? [];
  if (!Array.isArray(rawUsers) || rawUsers.length > MAX_SEED_USERS) {
    return problem(
      400,
      "invalidArguments",
      `users must be an array of at most ${MAX_SEED_USERS} User bodies`
    );
  }
  const users: Parameters<DirectoryStore["createUser"]>[0][] = [];
  for (const raw of rawUsers) {
    const user = userInput(object(raw) ?? {});
    if ("status" in user) {
      return user;
    }
    users.push(user);
  }
  const account =
    body?.account === undefined || body.account === null
      ? null
      : sharedAccountInput(object(body.account) ?? {});
  if (account && "status" in account) {
    return account;
  }
  const secrets = {
    issued: await newAppPassword(),
    vapid: await generateVapid(),
  };
  // Create the Worker tables outside the write: a rolled-back first migration must not be cached.
  migrateWorkerTables(db);
  try {
    const value = db.transaction(() => {
      const created = writeBootstrap(store, db, ctx, request, input, secrets);
      const actor = { ...ctx, userId: created.user.id };
      for (const status of SEED_DOMAIN_STEPS) {
        unwrap(
          store.recordDomainStep(created.domainId, {
            detail: { seeded: true },
            name: status,
            status,
          })
        );
      }
      const seededUsers = users.map((user) => {
        const result = unwrap(store.createUser(user));
        store.appendAudit({
          ...auditContext(
            actor,
            { ...request, resource: "users" },
            result.user.id
          ),
          action: "seed",
          after: json(result.user),
        });
        return result;
      });
      const shared = account
        ? unwrap(store.createSharedAccount(account))
        : null;
      if (shared) {
        store.appendAudit({
          ...auditContext(
            actor,
            { ...request, resource: "accounts" },
            shared.id
          ),
          action: "seed",
          after: json(shared),
        });
      }
      enqueueEffects(
        db,
        {
          affectedAccountIds: [
            ...seededUsers.map((user) => user.account.id),
            ...(shared ? [shared.id] : []),
          ],
        },
        Date.now()
      );
      return {
        account: shared,
        appPassword: created.appPassword,
        domain: unwrap(store.getDomain(created.domainId)),
        operator: { account: created.account, user: created.user },
        users: seededUsers,
      };
    });
    return {
      body: value,
      status: 200,
    };
  } catch (error) {
    return fromError(error);
  }
};

/** `GET` lists the recorded versions; `POST` records the version this build runs as. */
const workerVersions = (
  store: DirectoryStore,
  env: Env,
  ctx: InternalContext,
  request: AdminRequest,
  db: Db
): AdminResponse => {
  const running = env.CF_VERSION_METADATA?.id;
  if (!running) {
    return problem(
      503,
      "versionMetadataUnavailable",
      "The Worker has no CF_VERSION_METADATA binding"
    );
  }
  if (request.id || request.action) {
    return problem(404, "notFound", "Unknown worker-versions route");
  }
  if (request.method === "GET") {
    return {
      body: { currentVersion: running, versions: listWorkerVersions(db) },
      status: 200,
    };
  }
  if (request.method !== "POST") {
    return problem(
      405,
      "invalidMethod",
      `Unsupported method ${request.method}`
    );
  }
  const known = store.getWorkerVersion(running);
  if (known.isOk()) {
    // Re-recording is a no-op that answers with the stored record.
    return responseOf(recordRunningVersion(store, running));
  }
  // The body's version is the caller's expectation; the record is always this build's own.
  return responseOf(
    audited(store, db, ctx, { ...request, id: running }, () =>
      recordRunningVersion(store, running).map((value) => ({
        after: json(value),
        value,
      }))
    )
  );
};

/** The properties `import/start` passes to Import/set create; the password is never echoed. */
export const IMPORT_START_KEYS = new Set([
  "host",
  "port",
  "username",
  "password",
  "folderMap",
]);

const REFUSAL_STATUS: Readonly<Record<string, number>> = {
  alreadyExists: 409,
  notFound: 404,
};

/**
 * The one-line message of an Import refused for its properties, naming them, with the reason when
 * that is one line too: the validator's own text runs to several.
 */
const invalidImportMessage = (
  properties: Json[],
  description: Json
): string => {
  const named = `Invalid import: ${properties.join(", ")}`;
  return typeof description === "string" && !description.includes("\n")
    ? `${named} (${description})`
    : named;
};

/** A SetError as an admin problem: its type as the code, with its properties and existingId. */
const refusal = (refused: JsonObject, method: string): AdminResponse => {
  const type = typeof refused.type === "string" ? refused.type : "invalid";
  const details: JsonObject = {};
  if (Array.isArray(refused.properties)) {
    details.properties = refused.properties;
  }
  if (typeof refused.existingId === "string") {
    details.existingId = refused.existingId;
  }
  const description =
    typeof refused.description === "string"
      ? refused.description
      : `${method} refused the Import`;
  return problem(
    REFUSAL_STATUS[type] ?? 400,
    type,
    type === "invalidProperties" && Array.isArray(refused.properties)
      ? invalidImportMessage(refused.properties, refused.description ?? null)
      : description,
    Object.keys(details).length > 0 ? details : undefined
  );
};

/** The first method response's arguments, or a problem for an error or a refused object. */
const importAnswer = (
  value: unknown,
  method: string,
  refusedKey?: "notCreated" | "notUpdated"
): { args: JsonObject } | { problem: AdminResponse } => {
  const failure = jmapFailure(value, method);
  if (failure) {
    return { problem: failure };
  }
  const methodResponses = object(value)?.methodResponses as unknown[];
  const args = object((methodResponses[0] as unknown[])[1]) ?? {};
  const refused = refusedKey
    ? object(Object.values(object(args[refusedKey]) ?? {})[0])
    : null;
  return refused ? { problem: refusal(refused, method) } : { args };
};

interface ImportCall {
  store: DirectoryStore;
  env: Env;
  ctx: InternalContext;
  request: AdminRequest;
  accountId: string;
  body: JsonObject;
}

const importStatus = async (call: ImportCall): Promise<AdminResponse> => {
  const answer = importAnswer(
    await accountJmap(
      call.store,
      call.env,
      call.ctx,
      call.accountId,
      "Import/get",
      {}
    ),
    "Import/get"
  );
  return "problem" in answer
    ? answer.problem
    : { body: { imports: answer.args.list ?? [] }, status: 200 };
};

const importCancel = async (call: ImportCall): Promise<AdminResponse> => {
  const importId = string(call.body, "importId");
  if (!importId) {
    return problem(400, "invalidArguments", "importId is required");
  }
  const answer = importAnswer(
    await accountJmap(
      call.store,
      call.env,
      call.ctx,
      call.accountId,
      "Import/set",
      {
        update: { [importId]: { status: "canceled" } },
      }
    ),
    "Import/set",
    "notUpdated"
  );
  if ("problem" in answer) {
    return answer.problem;
  }
  call.store.appendAudit({
    ...auditContext(call.ctx, call.request, call.accountId),
    after: { importId, status: "canceled" },
  });
  return { body: { importId, status: "canceled" }, status: 200 };
};

const importStart = async (call: ImportCall): Promise<AdminResponse> => {
  const create = Object.fromEntries(
    Object.entries(call.body).filter(([key]) => IMPORT_START_KEYS.has(key))
  );
  // Import/set's own checks of the object, before the start hints or wakes an Account never used.
  const checked = checkImportCreate(create, (host) =>
    refuseImportHost(host, importPrivateHostsAllowed(call.env))
  );
  if (checked.isErr()) {
    return refusal(checked.error as JsonObject, "Import/set");
  }
  const answer = importAnswer(
    await accountJmap(
      call.store,
      call.env,
      call.ctx,
      call.accountId,
      "Import/set",
      {
        create: { start: create },
      }
    ),
    "Import/set",
    "notCreated"
  );
  if ("problem" in answer) {
    return answer.problem;
  }
  const created = object(object(answer.args.created)?.start) ?? {};
  call.store.appendAudit({
    ...auditContext(call.ctx, call.request, call.accountId),
    after: {
      host: created.host ?? null,
      importId: created.id ?? null,
      username: created.username ?? null,
    },
  });
  return { body: created, status: 201 };
};

const IMPORT_ROUTES: Readonly<
  Record<string, (call: ImportCall) => Promise<AdminResponse>>
> = {
  "import/cancel": importCancel,
  "import/start": importStart,
  "import/status": importStatus,
};

/**
 * `POST /admin/accounts/:id/import/start|status|cancel`: the Account's Import methods
 * with the Operator as `admin`. Start and cancel are audited without the password. Null for any
 * other route.
 */
const accountImport = (
  store: DirectoryStore,
  env: Env,
  ctx: InternalContext,
  request: AdminRequest
): Promise<AdminResponse> | null => {
  const route =
    request.resource === "accounts" && request.action
      ? IMPORT_ROUTES[request.action]
      : undefined;
  if (!(route && request.id)) {
    return null;
  }
  if (request.method !== "POST") {
    return Promise.resolve(
      problem(405, "invalidMethod", `Use POST for ${request.action}`)
    );
  }
  const account = store.getAccount(request.id);
  if (account.isErr()) {
    return Promise.resolve(fromError(account.error));
  }
  return route({
    accountId: request.id,
    body: object(request.body) ?? {},
    ctx,
    env,
    request,
    store,
  });
};

/** The account-level Cloudflare token probe: needs no Domain. */
const checkToken = async (store: DirectoryStore, env: Env) => {
  try {
    return {
      body: await cloudflareClient(env, settingsRecord(store)).checkToken(),
      status: 200,
    };
  } catch (error) {
    return error instanceof CloudflareApiError
      ? fromCloudflareError(error)
      : problem(
          400,
          "cloudflareError",
          error instanceof Error ? error.message : String(error)
        );
  }
};

/**
 * `GET /admin/audit`. No `limit` or `beforeId` is passed, so the route answers the 100 newest
 * matching rows and older ones are out of reach over HTTP, though `listAudit` pages (up to 1,000).
 * A known gap.
 */
const auditList = (
  store: DirectoryStore,
  query: Record<string, string>
): AdminResponse => {
  const since = query.since ? Number(query.since) : undefined;
  const until = query.until ? Number(query.until) : undefined;
  if (
    [since, until].some(
      (value) => value !== undefined && !Number.isSafeInteger(value)
    )
  ) {
    return problem(
      400,
      "invalidArguments",
      "since and until must be integer epoch milliseconds"
    );
  }
  return {
    body: store.listAudit({
      ...(query.actor ? { actorUserId: query.actor } : {}),
      ...(query.action ? { action: query.action } : {}),
      ...(query.resourceType ? { resourceType: query.resourceType } : {}),
      ...(since === undefined ? {} : { since }),
      ...(until === undefined ? {} : { until }),
    }),
    status: 200,
  };
};

const list = async (
  store: DirectoryStore,
  env: Env,
  ctx: InternalContext,
  request: AdminRequest
): Promise<AdminResponse> => {
  switch (request.resource) {
    case "users": {
      return { body: store.listUsers(), status: 200 };
    }
    case "accounts": {
      return { body: store.listAccounts(), status: 200 };
    }
    case "addresses": {
      return {
        body: store.listAddresses({
          ...(request.query?.accountId
            ? { accountId: request.query.accountId }
            : {}),
          ...(request.query?.domainId
            ? { domainId: request.query.domainId }
            : {}),
        }),
        status: 200,
      };
    }
    case "domains": {
      return { body: store.listDomains(), status: 200 };
    }
    case "grants": {
      return {
        body: request.query?.accountId
          ? store.listGrantsForAccount(request.query.accountId)
          : request.query?.userId
            ? store.listGrantsForUser(request.query.userId)
            : problem(
                400,
                "invalidArguments",
                "accountId or userId is required"
              ).body,
        status: request.query?.accountId || request.query?.userId ? 200 : 400,
      };
    }
    case "app-passwords": {
      return request.query?.userId
        ? { body: store.listAppPasswords(request.query.userId), status: 200 }
        : problem(400, "invalidArguments", "userId is required");
    }
    case "self-app-passwords": {
      return {
        body: store.listAppPasswords(ctx.userId as string),
        status: 200,
      };
    }
    case "self-external-identity": {
      return responseOf(
        store
          .getUser(ctx.userId as string)
          .map((user) => ({ externalIdentity: user.externalIdentity }))
      );
    }
    case "settings": {
      return { body: publicSettings(store, env), status: 200 };
    }
    case "audit": {
      return auditList(store, request.query ?? {});
    }
    case "shares": {
      const accountId = request.query?.accountId;
      return accountId
        ? {
            body: await accountJmap(
              store,
              env,
              ctx,
              accountId,
              "Share/get",
              {}
            ),
            status: 200,
          }
        : problem(400, "invalidArguments", "accountId is required");
    }
    default: {
      return problem(404, "notFound", `Unknown resource ${request.resource}`);
    }
  }
};

const getOne = async (
  store: DirectoryStore,
  env: Env,
  ctx: InternalContext,
  request: AdminRequest
): Promise<AdminResponse> => {
  const id = request.id as string;
  switch (request.resource) {
    case "users": {
      return responseOf(store.getUser(id));
    }
    case "accounts": {
      return responseOf(store.getAccount(id));
    }
    case "addresses": {
      return responseOf(store.getAddress(id));
    }
    case "domains": {
      return responseOf(store.getDomain(id));
    }
    case "self-external-identity": {
      return responseOf(
        store
          .getUser(ctx.userId as string)
          .map((user) => ({ externalIdentity: user.externalIdentity }))
      );
    }
    case "shares": {
      const accountId = accountIdFor(store, request);
      return accountId
        ? {
            body: await accountJmap(store, env, ctx, accountId, "Share/get", {
              ids: [id],
            }),
            status: 200,
          }
        : problem(400, "invalidArguments", "accountId is required");
    }
    default: {
      return problem(404, "notFound", `Unknown resource ${request.resource}`);
    }
  }
};

/** `POST /admin/grants`: 201 when it created the Grant, 200 when it changed the Role of one. */
const createGrant = (
  store: DirectoryStore,
  db: Db,
  ctx: InternalContext,
  request: AdminRequest,
  body: JsonObject
): AdminResponse => {
  const input = body as unknown as GrantInput;
  if (!(
    typeof input.userId === "string" &&
    typeof input.accountId === "string" &&
    ROLES.has(input.role)
  )) {
    return problem(
      400,
      "invalidArguments",
      "userId, accountId and a valid role are required"
    );
  }
  let created = false;
  const result = audited(
    store,
    db,
    ctx,
    request,
    () =>
      store.grant(input.userId, input.accountId, input.role).map((value) => {
        ({ created } = value);
        return {
          after: json(value.grant),
          resourceId: value.grant.id ?? `${input.userId}:${input.accountId}`,
          value: value.grant,
        };
      }),
    // A new Grant starts from the default Mailbox subscriptions (ADR 0015,
    // docs/adr/0015-per-user-mailbox-state-and-buffered-limits.md).
    () => ({
      affectedAccountIds: [input.accountId],
      ...(created
        ? {
            createdGrants: [
              { accountId: input.accountId, userId: input.userId },
            ],
          }
        : {}),
    })
  );
  return responseOf(result, created ? 201 : 200);
};

const create = async (
  store: DirectoryStore,
  env: Env,
  ctx: InternalContext,
  request: AdminRequest,
  db: Db
): Promise<AdminResponse> => {
  const body = object(request.body);
  if (!body) {
    return problem(400, "invalidArguments", "A JSON object is required");
  }
  let result: Result<unknown, unknown>;
  switch (request.resource) {
    case "users": {
      const input = newUserInput(store, body);
      if ("status" in input) {
        return input;
      }
      result = audited(
        store,
        db,
        ctx,
        request,
        () =>
          store.createUser(input).map((value) => ({
            after: json(value.user),
            resourceId: value.user.id,
            value,
          })),
        (value) => ({
          affectedAccountIds: [value.account.id],
          ...addressRoutingEffects(store, input.address),
        })
      );
      break;
    }
    case "accounts": {
      const input = sharedAccountInput(body);
      if ("status" in input) {
        return input;
      }
      result = audited(store, db, ctx, request, () =>
        store.createSharedAccount(input).map((value) => ({
          after: json(value),
          resourceId: value.id,
          value,
        }))
      );
      break;
    }
    case "addresses": {
      return createAddress(store, db, ctx, request, body);
    }
    case "grants": {
      return createGrant(store, db, ctx, request, body);
    }
    case "app-passwords":
    case "self-app-passwords": {
      const input = appPasswordInput(
        body,
        request.resource === "self-app-passwords"
          ? (ctx.userId as string)
          : string(body, "userId")
      );
      if ("status" in input) {
        return input;
      }
      const { label, scope, userId } = input;
      const issued = await newAppPassword();
      result = audited(store, db, ctx, request, () =>
        store
          .createAppPassword(userId, label, issued.hash, scope)
          .map((value) => ({
            after: json(value),
            resourceId: value.id,
            value: { ...value, secret: issued.secret },
          }))
      );
      break;
    }
    case "domains": {
      const name = string(body, "name");
      if (!name) {
        return problem(400, "invalidArguments", "name is required");
      }
      const settings = settingsRecord(store);
      const discovery = discoveryOf(settings);
      if (discovery === null) {
        return problem(
          400,
          "settingsMissing",
          "canonicalHost is not configured"
        );
      }
      let client: CloudflareAdminClient;
      try {
        client = cloudflareClient(env, settings);
      } catch (error) {
        return problem(
          400,
          "cloudflareConfiguration",
          error instanceof Error ? error.message : String(error)
        );
      }
      try {
        return await planDomain(
          client,
          store,
          ctx,
          request,
          name,
          discovery,
          boolean(body, "apply") === true,
          db
        );
      } catch (error) {
        return fromCloudflareError(error);
      }
    }
    default: {
      return problem(404, "notFound", `Unknown resource ${request.resource}`);
    }
  }
  return responseOf(result, 201);
};

const patch = async (
  store: DirectoryStore,
  env: Env,
  ctx: InternalContext,
  request: AdminRequest,
  db: Db
): Promise<AdminResponse> => {
  const body = object(request.body);
  const id = request.id ?? "";
  if (!body || (!id && request.resource !== "settings")) {
    return problem(
      400,
      "invalidArguments",
      request.resource === "settings"
        ? "A JSON body is required"
        : "id and JSON body are required"
    );
  }
  let result: Result<unknown, unknown>;
  switch (request.resource) {
    case "users": {
      result = audited(store, db, ctx, request, () =>
        store
          .updateUser(id, {
            ...(string(body, "displayName") === null
              ? {}
              : { displayName: string(body, "displayName") as string }),
            ...(string(body, "externalIdentity") === null
              ? {}
              : {
                  externalIdentity: string(body, "externalIdentity") as string,
                }),
            ...(body.kind === "human" || body.kind === "agent"
              ? { kind: body.kind }
              : {}),
            ...(boolean(body, "isOperator") === undefined
              ? {}
              : { isOperator: boolean(body, "isOperator") }),
          })
          .map((value) => ({ after: json(value), value }))
      );
      break;
    }
    case "accounts": {
      if (
        body.displayName !== undefined &&
        typeof body.displayName !== "string"
      ) {
        return problem(400, "invalidArguments", "displayName must be a string");
      }
      const settings = Object.fromEntries(
        Object.entries(body).filter(([key]) => key !== "displayName")
      ) as JsonObject;
      const current = store.getAccount(id);
      const invalid = current.isOk()
        ? validateAccountSettingsPatch(store, current.value.settings, settings)
        : null;
      if (invalid) {
        return problem(400, invalid.code, invalid.message);
      }
      result = audited(
        store,
        db,
        ctx,
        request,
        () => {
          const before = store.getAccount(id);
          if (before.isErr()) {
            return Result.err(before.error);
          }
          if (typeof body.displayName === "string") {
            const renamed = store.setAccountDisplayName(id, body.displayName);
            if (renamed.isErr()) {
              return Result.err(renamed.error);
            }
          }
          const updated: ReturnType<DirectoryStore["setAccountSettings"]> =
            Object.keys(settings).length > 0
              ? store.setAccountSettings(id, settings)
              : Result.ok(before.value.settings);
          return updated.map(() => ({
            after: json(unwrap(store.getAccount(id))),
            before: json(before.value),
            value: unwrap(store.getAccount(id)),
          }));
        },
        { affectedAccountIds: [id] }
      );
      break;
    }
    case "grants": {
      const named = grantNamed(store, id, body);
      if (named.isErr()) {
        return named.error;
      }
      const persisted = named.value;
      const { role } = body;
      if (!(typeof role === "string" && ROLES.has(role as Role))) {
        return problem(400, "invalidArguments", "role is required");
      }
      result = audited(
        store,
        db,
        ctx,
        request,
        () =>
          store
            .grant(persisted.userId, persisted.accountId, role as Role)
            .map((value) => ({ after: json(value.grant), value: value.grant })),
        { affectedAccountIds: [persisted.accountId] }
      );
      break;
    }
    case "settings": {
      const readOnly = Object.keys(body).filter((key) =>
        READ_ONLY_SETTINGS.has(key)
      );
      if (readOnly.length > 0) {
        return problem(
          400,
          "readOnlySetting",
          `${readOnly.join(", ")} is read-only`
        );
      }
      const placementHint = body["placement.defaultLocationHint"];
      if (
        placementHint !== undefined &&
        placementHint !== null &&
        locationHint(placementHint) === undefined
      ) {
        return problem(
          400,
          "invalidArguments",
          "placement.defaultLocationHint is not a supported placement hint"
        );
      }
      const invalid = validateServerSettingsPatch(store, body);
      if (invalid) {
        return problem(400, invalid.code, invalid.message);
      }
      result = audited(
        store,
        db,
        ctx,
        request,
        () => {
          const before = Object.fromEntries(
            Object.keys(body).map((key) => [key, store.getSetting(key) ?? null])
          );
          for (const [key, value] of Object.entries(body)) {
            store.setSetting(key, value, ctx.userId);
          }
          return Result.ok({
            after: redactSettings(body),
            before: redactSettings(before),
            value: publicSettings(store, env),
          });
        },
        () => ({
          affectedAccountIds: store.listAccounts().map((account) => account.id),
        })
      );
      break;
    }
    default: {
      return problem(404, "notFound", `Unknown resource ${request.resource}`);
    }
  }
  return responseOf(result);
};

/** Null when a `Share/set` answer destroyed the share `id`; else its refusal, 404 for an unknown one. */
const shareNotDestroyed = (
  value: unknown,
  id: string
): AdminResponse | null => {
  // `jmapFailure` checked the answer has a Share/set method response first.
  const methodResponses = object(value)?.methodResponses as unknown[];
  const args = object((methodResponses[0] as unknown[])[1]) ?? {};
  if (Array.isArray(args.destroyed) && args.destroyed.includes(id)) {
    return null;
  }
  const type = object(object(args.notDestroyed)?.[id])?.type;
  return typeof type === "string" && type !== "notFound"
    ? problem(
        REFUSAL_STATUS[type] ?? 400,
        type,
        `Share/set refused to destroy ${id}`
      )
    : problem(404, "notFound", "No such share");
};

const remove = async (
  store: DirectoryStore,
  env: Env,
  ctx: InternalContext,
  request: AdminRequest,
  db: Db
): Promise<AdminResponse> => {
  const { id } = request;
  const body = object(request.body) ?? {};
  if (!id) {
    return problem(400, "invalidArguments", "id is required");
  }
  if (request.resource === "domains") {
    // DELETE is the remove action under its REST name.
    return action(
      store,
      env,
      ctx,
      { ...request, action: "remove", method: "POST" },
      db
    );
  }
  let result: Result<unknown, unknown>;
  switch (request.resource) {
    case "users": {
      const user = store.getUser(id);
      if (user.isErr()) {
        return fromError(user.error);
      }
      const targetGrants = store.listGrantsForAccount(
        user.value.personalAccountId
      );
      const heldGrants = store.listGrantsForUser(id);
      const shareeOf = store.shareEdgeAccountsOf(id);
      const revokedGrants = [...targetGrants, ...heldGrants]
        .map(({ accountId, userId }) => ({ accountId, userId }))
        .filter(
          (grant, index, all) =>
            all.findIndex(
              (candidate) =>
                candidate.accountId === grant.accountId &&
                candidate.userId === grant.userId
            ) === index
        );
      const affectedAccountIds = [
        ...new Set([
          user.value.personalAccountId,
          ...revokedGrants.map((grant) => grant.accountId),
        ]),
      ];
      result = audited(
        store,
        db,
        ctx,
        request,
        () =>
          store
            .deleteUser(
              id,
              number(body, "eraseAfterMs") === undefined
                ? {}
                : { eraseAfterMs: number(body, "eraseAfterMs") }
            )
            .map((value) => ({
              after: json(value),
              before: json(user.value),
              value,
            })),
        () => ({
          affectedAccountIds,
          // Each Account the User was shared in forgets their shares (ADR 0031).
          forgottenSharees: shareeOf.map((accountId) => ({
            accountId,
            principalId: user.value.personalAccountId,
          })),
          revokedGrants,
        })
      );
      break;
    }
    case "accounts": {
      const before = store.getAccount(id);
      const revokedGrants = store
        .listGrantsForAccount(id)
        .map(({ accountId, userId }) => ({ accountId, userId }));
      result = audited(
        store,
        db,
        ctx,
        request,
        () =>
          store
            .markAccountDisabled(
              id,
              number(body, "eraseAfterMs") === undefined
                ? {}
                : { eraseAfterMs: number(body, "eraseAfterMs") }
            )
            .map((value) => ({
              ...(before.isOk() ? { before: json(before.value) } : {}),
              after: json(value),
              value,
            })),
        () => ({ affectedAccountIds: [id], revokedGrants })
      );
      break;
    }
    case "addresses": {
      result = audited(
        store,
        db,
        ctx,
        request,
        () =>
          store
            .removeAddress(id)
            .map((value) => ({ before: json(value), value })),
        (value) => ({
          affectedAccountIds: [value.accountId],
          removedAddresses: [
            { accountId: value.accountId, address: value.address },
          ],
          ...routingEffects(store, value.domainId),
        })
      );
      break;
    }
    case "grants": {
      const named = grantNamed(store, id, body);
      if (named.isErr()) {
        return named.error;
      }
      const persisted = named.value;
      result = audited(
        store,
        db,
        ctx,
        request,
        () =>
          store
            .revoke(persisted.userId, persisted.accountId)
            .map((value) => ({ before: json(value), value: null })),
        {
          affectedAccountIds: [persisted.accountId],
          revokedGrants: [
            { accountId: persisted.accountId, userId: persisted.userId },
          ],
        }
      );
      break;
    }
    case "app-passwords": {
      result = audited(store, db, ctx, request, () =>
        store.revokeAppPassword(id).map(() => ({ value: null }))
      );
      break;
    }
    case "self-app-passwords": {
      result = audited(store, db, ctx, request, () =>
        store
          .revokeAppPassword(id, ctx.userId as string)
          .map(() => ({ value: null }))
      );
      break;
    }
    case "shares": {
      const accountId = accountIdFor(store, request);
      if (!accountId) {
        return problem(400, "invalidArguments", "accountId is required");
      }
      const value = await accountJmap(store, env, ctx, accountId, "Share/set", {
        destroy: [id],
      });
      const failure =
        jmapFailure(value, "Share/set") ?? shareNotDestroyed(value, id);
      if (failure) {
        return failure;
      }
      store.appendAudit({
        ...auditContext(ctx, request, id),
        before: { accountId, id },
      });
      return { body: value, status: 200 };
    }
    default: {
      return problem(404, "notFound", `Unknown resource ${request.resource}`);
    }
  }
  return responseOf(result);
};

/**
 * Authorizes `GET /admin/accounts/:id/trace?date=YYYY-MM-DD`,
 * Operator only, and names the R2 prefix the Worker streams; the date defaults to today (UTC).
 */
const traceDownload = (
  store: DirectoryStore,
  ctx: InternalContext,
  accountId: string,
  date = new Date().toISOString().slice(0, 10)
): AdminResponse => {
  if (!(ctx.userId && store.getUser(ctx.userId).unwrapOr(null)?.isOperator)) {
    return problem(403, "forbidden", "This operation requires an Operator");
  }
  if (!/^\d{4}-\d{2}-\d{2}$/u.test(date)) {
    return problem(400, "invalidArguments", "date must be YYYY-MM-DD");
  }
  const account = store.getAccount(accountId);
  if (account.isErr()) {
    return fromError(account.error);
  }
  return { body: { accountId, date }, status: 200 };
};

/** The Grants on an Account and, for a Personal one, those its owner holds, as JSON pairs. */
const grantPairs = (store: DirectoryStore, accountId: string): string[] => {
  const account = store.getAccount(accountId);
  const owner = account.isOk() ? account.value.ownerUserId : null;
  return [
    ...store.listGrantsForAccount(accountId),
    ...(owner === null ? [] : store.listGrantsForUser(owner)),
  ].map(({ accountId: grantAccountId, userId }) =>
    JSON.stringify({ accountId: grantAccountId, userId })
  );
};

/** `POST /admin/domains/:id/catch-all`: a Directory write alone, so it needs no Cloudflare client. */
const domainCatchAll = (
  store: DirectoryStore,
  db: Db,
  ctx: InternalContext,
  request: AdminRequest,
  id: string,
  body: JsonObject
): AdminResponse => {
  const { accountId } = body;
  if (!(typeof accountId === "string" || accountId === null)) {
    return problem(
      400,
      "invalidArguments",
      "accountId is required: an Account id, or null to clear"
    );
  }
  const domain = store.getDomain(id);
  return domain.isErr()
    ? fromError(domain.error)
    : setDomainCatchAll(store, db, ctx, request, domain.value, accountId);
};

const action = async (
  store: DirectoryStore,
  env: Env,
  ctx: InternalContext,
  request: AdminRequest,
  db: Db
): Promise<AdminResponse> => {
  const { id } = request;
  const actionName = request.action;
  const body = object(request.body) ?? {};
  if (!(id && actionName)) {
    return problem(400, "invalidArguments", "id and action are required");
  }
  if (
    request.method === "GET" &&
    request.resource === "accounts" &&
    actionName === "trace"
  ) {
    return traceDownload(store, ctx, id, request.query?.date);
  }
  // Every other action writes. A GET must never reach one: Account admins may GET any route of
  // their Account, and would otherwise run an Operator action such as hold or trace.
  if (request.method !== "POST") {
    return problem(405, "invalidMethod", `Use POST for ${actionName}`);
  }
  if (request.resource === "accounts") {
    let result: Result<unknown, unknown>;
    const accountWrite = <T>(fn: () => Result<Audited<T>, unknown>) =>
      audited(store, db, ctx, request, fn, { affectedAccountIds: [id] });
    switch (actionName) {
      case "undelete": {
        // Remembered Grants come back as new Grants, so their holders start from the default
        // subscriptions whether or not the delete's revoke had forgotten theirs yet.
        let restored: { accountId: string; userId: string }[] = [];
        result = audited(
          store,
          db,
          ctx,
          request,
          () => {
            const before = new Set(grantPairs(store, id));
            return store.undeleteAccount(id).map((value) => {
              restored = grantPairs(store, id)
                .filter((pair) => !before.has(pair))
                .map((pair) => JSON.parse(pair) as (typeof restored)[number]);
              return { after: json(value), value };
            });
          },
          () => ({ affectedAccountIds: [id], createdGrants: restored })
        );
        break;
      }
      case "hold": {
        result = accountWrite(() =>
          store
            .setHold(id, true)
            .map((value) => ({ after: json(value), value }))
        );
        break;
      }
      case "unhold": {
        result = accountWrite(() =>
          store
            .setHold(id, false)
            .map((value) => ({ after: json(value), value }))
        );
        break;
      }
      case "trace": {
        result = accountWrite(() =>
          store
            .setTrace(
              id,
              boolean(body, "enabled") === false
                ? null
                : Math.min(
                    number(body, "until") ?? Date.now() + DAY,
                    Date.now() + DAY
                  )
            )
            .map((value) => ({ after: json(value), value }))
        );
        break;
      }
      case "suspend": {
        result = accountWrite(() => {
          const before = store.getAccount(id);
          if (before.isErr()) {
            return Result.err(before.error);
          }
          // An Account already suspended keeps its own time and reason. The Account refuses sends
          // while its settings say so; only an unsuspend, raising unsuspendSeq, lifts it.
          if (before.value.settings.sendingSuspended !== true) {
            const settings = store.setAccountSettings(id, {
              sendingSuspended: true,
              suspendedAt: Date.now(),
              suspensionReason: "operator",
            });
            if (settings.isErr()) {
              return Result.err(settings.error);
            }
          }
          const after = unwrap(store.getAccount(id));
          return Result.ok({
            after: json(after),
            before: json(before.value),
            value: after,
          });
        });
        break;
      }
      case "unsuspend": {
        result = accountWrite(() => {
          const before = store.getAccount(id);
          if (before.isErr()) {
            return Result.err(before.error);
          }
          // A rising unsuspendSeq is what lets the Account clear its own latch.
          const seq = before.value.settings.unsuspendSeq;
          const settings = store.setAccountSettings(id, {
            sendingSuspended: false,
            suspendedAt: null,
            suspensionReason: null,
            unsuspendSeq:
              (typeof seq === "number" && Number.isSafeInteger(seq) ? seq : 0) +
              1,
          });
          if (settings.isErr()) {
            return Result.err(settings.error);
          }
          if (boolean(body, "revokeAppPasswords") === true) {
            const revoked = store.revokeAppPasswordsForAccountGrantees(id);
            if (revoked.isErr()) {
              return Result.err(revoked.error);
            }
          }
          return Result.ok({
            after: json(unwrap(store.getAccount(id))),
            before: json(before.value),
            value: unwrap(store.getAccount(id)),
          });
        });
        break;
      }
      default: {
        return problem(404, "notFound", `Unknown account action ${actionName}`);
      }
    }
    return responseOf(result);
  }
  if (request.resource === "addresses" && actionName === "move") {
    const accountId = string(body, "accountId");
    if (!accountId) {
      return problem(400, "invalidArguments", "accountId is required");
    }
    const before = store.getAddress(id);
    const result = audited(
      store,
      db,
      ctx,
      request,
      () =>
        store.moveAddress(id, accountId).map((value) => ({
          after: json(value.address),
          before: before.isOk() ? json(before.value) : undefined,
          value,
        })),
      (value) => ({
        affectedAccountIds: [...new Set([accountId, value.fromAccountId])],
        removedAddresses:
          value.fromAccountId === accountId
            ? []
            : [
                {
                  accountId: value.fromAccountId,
                  address: value.address.address,
                },
              ],
        sharedAddresses:
          value.fromAccountId === accountId
            ? []
            : sharedAddresses(store, accountId, value.address.address),
      })
    );
    return result.isErr()
      ? fromError(result.error)
      : { body: result.value, status: 200 };
  }
  if (request.resource === "domains" && actionName === "catch-all") {
    return domainCatchAll(store, db, ctx, request, id, body);
  }
  if (request.resource === "domains") {
    const settings = settingsRecord(store);
    let client: CloudflareAdminClient;
    try {
      client = cloudflareClient(env, settings);
    } catch (error) {
      return problem(
        400,
        "cloudflareError",
        error instanceof Error ? error.message : String(error)
      );
    }
    if (actionName === "check-token") {
      try {
        return { body: await client.checkToken(), status: 200 };
      } catch (error) {
        return fromCloudflareError(error);
      }
    }
    const domain = store.getDomain(id);
    if (domain.isErr()) {
      return fromError(domain.error);
    }
    if (actionName === "add") {
      return applyStoredDomain(client, store, ctx, request, domain.value, db);
    }
    if (actionName === "check") {
      let result: DomainCheck;
      try {
        result = await client.check(domain.value, () =>
          domainAddresses(store, id)
        );
      } catch (error) {
        return fromCloudflareError(error);
      }
      // Only drift is recorded; the warnings are reported with the row and never degrade it.
      const checked = audited(
        store,
        db,
        ctx,
        request,
        () =>
          store
            .recordDomainCheck(id, result.drift)
            .map((value) => ({ after: json(value), value })),
        (value) => readinessEffects(store, domain.value, value)
      );
      const warnings = [
        ...result.warnings,
        ...discoveryWarnings(domain.value, settings),
      ];
      return responseOf(checked.map((value) => ({ ...value, warnings })));
    }
    if (actionName === "remove") {
      if (store.listAddresses({ domainId: id }).length > 0) {
        return problem(
          409,
          "domainInUse",
          `Domain ${domain.value.name} still has Addresses`
        );
      }
      // Computed before the row goes; a Domain with Addresses cannot be removed, so this is
      // normally empty, but a removed ready Domain must leave every snapshot it was in.
      const removal = readinessEffects(store, domain.value, {
        id,
        status: "removed",
      });
      try {
        await client.remove(domain.value);
      } catch (error) {
        return fromCloudflareError(error);
      }
      return responseOf(
        audited<null, unknown>(
          store,
          db,
          ctx,
          request,
          () => {
            const marked = store.recordDomainStep(id, {
              name: "remove",
              status: "removing",
            });
            if (marked.isErr()) {
              return Result.err(marked.error);
            }
            return store
              .removeDomain(id)
              .map(() => ({ before: json(domain.value), value: null }));
          },
          removal
        )
      );
    }
  }
  return problem(404, "notFound", `Unknown action ${actionName}`);
};

/** Outside the Directory DO there is no job state: no local conditions, nothing to confirm against. */
const noServices: AdminServices = {
  confirmedAlerts: (found) => Promise.resolve(found),
  localAlerts: () => Promise.resolve([]),
};

const metrics = (
  store: DirectoryStore,
  env: Env,
  request: AdminRequest,
  services: AdminServices | undefined
): Promise<AdminResponse> =>
  metricsView(
    analyticsSql(env, settingsRecord(store), cloudflareBudget),
    datasetName(env),
    request.query ?? {},
    services ?? noServices,
    Date.now(),
    store.getSetting("outbound.events") !== "off"
  );

/** Routes about the deployment rather than a resource: the token probe and the metrics views. */
const serverRoute = (
  store: DirectoryStore,
  env: Env,
  request: AdminRequest,
  services: AdminServices | undefined
): Promise<AdminResponse> | null => {
  if (request.id || request.action) {
    return null;
  }
  if (request.resource === "check-token" && request.method === "POST") {
    return checkToken(store, env);
  }
  if (request.resource === "metrics" && request.method === "GET") {
    return metrics(store, env, request, services);
  }
  return null;
};

/**
 * Routes answered before any generic handling: the Import routes, the backup, restore and
 * Directory switch routes and the placement routes.
 */
const earlyRoute = (
  store: DirectoryStore,
  env: Env,
  ctx: InternalContext,
  request: AdminRequest,
  db: Db,
  services?: AdminServices
): AdminResponse | Promise<AdminResponse> | null =>
  accountImport(store, env, ctx, request) ??
  restoreRoute(store, env, ctx, request, db, services?.directory) ??
  placementRoute(store, env, ctx, request, db) ??
  objectSharesRoute(store, env, ctx, request);

const execute = async (
  store: DirectoryStore,
  env: Env,
  ctx: InternalContext,
  request: AdminRequest,
  db: Db,
  services?: AdminServices
): Promise<AdminResponse> => {
  if (request.resource === "setup") {
    return setup(store, env, ctx, request, db);
  }
  if (request.resource === "dev-seed") {
    return seed(store, env, ctx, request, db);
  }
  if (request.resource === "worker-versions") {
    return workerVersions(store, env, ctx, request, db);
  }
  const server = serverRoute(store, env, request, services);
  if (server) {
    return server;
  }
  const early = earlyRoute(store, env, ctx, request, db, services);
  if (early) {
    return early;
  }
  if (request.action) {
    return action(store, env, ctx, request, db);
  }
  if (request.method === "GET") {
    return request.id
      ? getOne(store, env, ctx, request)
      : list(store, env, ctx, request);
  }
  if (request.method === "POST") {
    return create(store, env, ctx, request, db);
  }
  if (request.method === "PATCH") {
    return patch(store, env, ctx, request, db);
  }
  if (request.method === "DELETE") {
    return remove(store, env, ctx, request, db);
  }
  return problem(405, "invalidMethod", `Unsupported method ${request.method}`);
};

export const handleAdmin = async (
  store: DirectoryStore,
  env: Env,
  ctx: InternalContext,
  request: AdminRequest,
  db: Db,
  services?: AdminServices
): Promise<AdminResponse> => {
  const denied = authorize(store, ctx, request);
  if (denied) {
    return denied;
  }
  const normalized = { ...request, method: request.method.toUpperCase() };
  const actor = ctx.userId;
  if (!(
    actor &&
    normalized.idempotencyKey &&
    WRITE_METHODS.has(normalized.method)
  )) {
    return execute(store, env, ctx, normalized, db, services);
  }
  if (SECRET_RESPONSE_RESOURCES.has(normalized.resource)) {
    return problem(
      400,
      "idempotencyNotSupported",
      "Idempotency-Key is not accepted on responses that reveal a secret"
    );
  }
  const path = `/admin/${normalized.resource}${normalized.id ? `/${normalized.id}` : ""}${normalized.action ? `/${normalized.action}` : ""}`;
  const bodyText = JSON.stringify(normalized.body ?? null);
  const fingerprint = await idempotencyFingerprint(
    normalized.method,
    path,
    bodyText
  );
  const replay = store.getIdempotent(
    actor,
    normalized.idempotencyKey,
    fingerprint
  );
  if (replay.isErr()) {
    return fromError(replay.error);
  }
  if (replay.value) {
    return { body: JSON.parse(replay.value.body), status: replay.value.status };
  }
  const inFlightKey = `${actor}\0${normalized.idempotencyKey}`;
  const pending = idempotencyInFlight.get(inFlightKey);
  if (pending) {
    return pending.fingerprint === fingerprint
      ? pending.promise
      : problem(
          409,
          "idempotencyMismatch",
          "This Idempotency-Key is already running for a different request"
        );
  }
  const promise = (async () => {
    const response = await execute(store, env, ctx, normalized, db, services);
    const stored = store.putIdempotent(
      actor,
      normalized.idempotencyKey as string,
      fingerprint,
      { body: JSON.stringify(response.body), status: response.status }
    );
    return stored.isErr() ? fromError(stored.error) : response;
  })();
  idempotencyInFlight.set(inFlightKey, { fingerprint, promise });
  try {
    return await promise;
  } finally {
    if (idempotencyInFlight.get(inFlightKey)?.promise === promise) {
      idempotencyInFlight.delete(inFlightKey);
    }
  }
};
