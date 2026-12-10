// Grant/get, /changes and /set (`urn:cubby:ext:grants`, ADR 0069), answered at the edge as
// Principal's are (ADR 0031): Grants live in the Directory, and the Account DO, which never reads
// it, takes no part. Every member of an Account reads its Grants; an admin's changes go through the
// admin API's Grant routes as the caller, so they are checked, audited and pushed as
// `/admin/grants` writes are.
import { sha256Hex } from "@cubby/directory";
import {
  DEFAULT_LIMITS,
  GRANT_METHODS,
  grantPlan,
  jmapError,
  OWNER_GRANT_ID,
  setResponse,
} from "@cubby/jmap";
import type { Args, GrantWrite, JmapError, Listing } from "@cubby/jmap";

import type { AdminRequest, AdminResponse } from "../admin/types";
import type { InternalContext, VerifiedCaller } from "../contracts";
import type { Env } from "../env";
import { forgetCredentials, reaches } from "./auth";
import { forgetPrincipals } from "./principals";
import { directory } from "./rpc";

/** The Account's Grants as Grant objects, and their state: a hash of the list, which keeps no history. */
const listingFor = async (
  env: Env,
  ctx: InternalContext,
  accountId: string
): Promise<Listing> => {
  const holders = await directory(env).grantHolders(ctx, accountId);
  return {
    accountId,
    limits: DEFAULT_LIMITS,
    objects: holders.map((holder) => ({
      email: holder.email,
      id: holder.id ?? OWNER_GRANT_ID,
      isOwner: holder.id === null,
      name: holder.name,
      principalId: holder.principalId,
      role: holder.role,
    })),
    state: await sha256Hex(JSON.stringify(holders)),
  };
};

/**
 * The error a Grant method's `accountId` answers, or null for an Account the caller holds a Role
 * on. A sharee's Account lacks the capability (`accountNotSupportedByMethod`): an Object share shows
 * no Grants.
 */
const grantsAccountError = (
  caller: VerifiedCaller,
  accountId: unknown
): string | null => {
  if (typeof accountId !== "string") {
    return "invalidArguments";
  }
  if (Object.hasOwn(caller.roles, accountId)) {
    return null;
  }
  return reaches(caller, accountId)
    ? "accountNotSupportedByMethod"
    : "accountNotFound";
};

/**
 * Whether the caller may change the Account's Grants: an admin by Role, the owner included, or the
 * Operator with an unscoped credential, as `/admin/grants` allows; a scoped app password never
 * gains a right its Role does not give (ADR 0056, ADR 0065).
 */
const mayWrite = (caller: VerifiedCaller, accountId: string): boolean =>
  caller.roles[accountId] === "admin" ||
  (caller.isOperator && caller.scope === undefined);

/**
 * The admin request one planned change makes; null for a create naming no Principal the caller may
 * see (`users`, from `shareTargets`).
 */
const adminRequest = (
  write: GrantWrite,
  accountId: string,
  users: Record<string, string>
): AdminRequest | null => {
  if (write.kind !== "create") {
    return {
      body:
        write.kind === "update"
          ? { accountId, role: write.role }
          : { accountId },
      id: write.id,
      method: write.kind === "update" ? "PATCH" : "DELETE",
      resource: "grants",
    };
  }
  const userId = users[write.principalId];
  return userId === undefined
    ? null
    : {
        body: { accountId, role: write.role, userId },
        method: "POST",
        resource: "grants",
      };
};

/** The SetError for an admin refusal: its problem code where JMAP has a type for it, else by status. */
const refusalOf = (response: AdminResponse): JmapError => {
  const { code, message } = response.body as {
    code?: unknown;
    message?: unknown;
  };
  const description = typeof message === "string" ? message : undefined;
  if (code === "grantCap") {
    return jmapError("overQuota", description);
  }
  if (code === "grantTargetMismatch" || response.status === 404) {
    return jmapError("notFound", description);
  }
  if (response.status === 400) {
    return jmapError("invalidProperties", description, {
      properties: ["role"],
    });
  }
  return response.status === 403 || response.status === 409
    ? jmapError("forbidden", description)
    : jmapError("serverFail", description);
};

const NO_PRINCIPAL = jmapError(
  "invalidProperties",
  "no Principal the caller may see has this id",
  { properties: ["principalId"] }
);

const OUTCOME_UNKNOWN = jmapError(
  "serverFail",
  "outcome unknown; read Grant/get before repeating the change"
);

/** What each planned change did: a Grant id per creation id, the ids updated and destroyed, and refusals. */
interface Outcomes {
  created: Record<string, string>;
  updated: string[];
  destroyed: string[];
  notCreated: Record<string, JmapError>;
  notUpdated: Record<string, JmapError>;
  notDestroyed: Record<string, JmapError>;
}

const refuse = (outcomes: Outcomes, write: GrantWrite, error: JmapError) => {
  if (write.kind === "create") {
    outcomes.notCreated[write.creationId] = error;
  } else if (write.kind === "update") {
    outcomes.notUpdated[write.id] = error;
  } else {
    outcomes.notDestroyed[write.id] = error;
  }
};

const succeed = (outcomes: Outcomes, write: GrantWrite, body: unknown) => {
  if (write.kind === "create") {
    outcomes.created[write.creationId] = String((body as { id?: unknown }).id);
  } else if (write.kind === "update") {
    outcomes.updated.push(write.id);
  } else {
    outcomes.destroyed.push(write.id);
  }
};

/**
 * Runs the planned changes in order, each one admin request as the caller; a create names a
 * Principal the caller may see (`shareTargets`, as `shareWith` does). A change whose request failed
 * without an answer is `serverFail`, and the next still runs.
 */
const runWrites = async (
  env: Env,
  ctx: InternalContext,
  caller: VerifiedCaller,
  accountId: string,
  writes: readonly GrantWrite[],
  outcomes: Outcomes
): Promise<void> => {
  const principalIds = writes.flatMap((write) =>
    write.kind === "create" ? [write.principalId] : []
  );
  const users =
    principalIds.length === 0
      ? {}
      : await directory(env).shareTargets(ctx, caller.userId, principalIds);
  const actor = { ...ctx, userId: caller.userId };
  for (const write of writes) {
    const request = adminRequest(write, accountId, users);
    if (request === null) {
      refuse(outcomes, write, NO_PRINCIPAL);
      continue;
    }
    let response: AdminResponse;
    try {
      // oxlint-disable-next-line no-await-in-loop -- the changes run in the order the call names them
      response = await directory(env).admin(actor, request);
    } catch {
      refuse(outcomes, write, OUTCOME_UNKNOWN);
      continue;
    }
    if (response.status < 300) {
      succeed(outcomes, write, response.body);
    } else {
      refuse(outcomes, write, refusalOf(response));
    }
  }
};

const FORBIDDEN = jmapError(
  "forbidden",
  "only an admin of the Account, or the Operator, changes its Grants"
);

/**
 * A Grant/set: planned over the Account's Grants, then written by an admin, each change refused
 * `forbidden` for anyone else. A read-only app password writes nothing (ADR 0056). The created
 * Grants' server-set properties and the new state are read once the writes are done.
 */
const setGrants = async (
  env: Env,
  ctx: InternalContext,
  caller: VerifiedCaller,
  args: Args
): Promise<[string, Record<string, unknown>]> => {
  if (caller.scope?.readOnly === true) {
    return ["error", { type: "accountReadOnly" }];
  }
  const accountId = String(args.accountId);
  const before = await listingFor(env, ctx, accountId);
  const plan = grantPlan(args, before);
  if (plan.isErr()) {
    return ["error", plan.error];
  }
  const { writes, ...refused } = plan.value;
  const outcomes: Outcomes = {
    ...refused,
    created: {},
    destroyed: [],
    updated: [],
  };
  if (mayWrite(caller, accountId)) {
    await runWrites(env, ctx, caller, accountId, writes, outcomes);
  } else {
    for (const write of writes) {
      refuse(outcomes, write, FORBIDDEN);
    }
  }
  const changed =
    Object.keys(outcomes.created).length +
      outcomes.updated.length +
      outcomes.destroyed.length >
    0;
  if (changed) {
    // As `adminCall` after an admin write: this isolate's cached callers and Principals may hold
    // the old Roles. Other isolates follow within their 60 s.
    forgetCredentials(env);
    forgetPrincipals(env);
  }
  const after = changed ? await listingFor(env, ctx, accountId) : before;
  const byId = new Map(after.objects.map((grant) => [grant.id, grant]));
  return [
    "Grant/set",
    setResponse({
      accountId,
      created: Object.fromEntries(
        Object.entries(outcomes.created).map(([creationId, id]) => {
          const grant = byId.get(id);
          return [
            creationId,
            { email: grant?.email, id, isOwner: false, name: grant?.name },
          ];
        })
      ),
      destroyed: outcomes.destroyed,
      newState: after.state,
      notCreated: outcomes.notCreated,
      notDestroyed: outcomes.notDestroyed,
      notUpdated: outcomes.notUpdated,
      oldState: before.state,
      updated: Object.fromEntries(outcomes.updated.map((id) => [id, null])),
    }),
  ];
};

export const GRANT_SET = "Grant/set";

/** The Grant methods the edge answers, by name. */
export const GRANT_METHOD_NAMES: readonly string[] = [
  ...Object.keys(GRANT_METHODS),
  GRANT_SET,
];

/**
 * Runs one Grant method call whose references are resolved: its response's name and arguments, or
 * `error` and the method error.
 */
export const grantCall = async (
  env: Env,
  ctx: InternalContext,
  caller: VerifiedCaller,
  name: string,
  args: Args
): Promise<[string, Record<string, unknown>]> => {
  const refused = grantsAccountError(caller, args.accountId);
  if (refused !== null) {
    return ["error", { type: refused }];
  }
  if (name === GRANT_SET) {
    return setGrants(env, ctx, caller, args);
  }
  const handler = GRANT_METHODS[name];
  if (!handler) {
    return ["error", { type: "unknownMethod" }];
  }
  const result = handler(
    args,
    await listingFor(env, ctx, String(args.accountId))
  );
  return result.isErr() ? ["error", result.error] : [name, result.value];
};
