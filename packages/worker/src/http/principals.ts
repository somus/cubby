// Principal/* (RFC 9670), answered at the edge (ADR 0031): the Directory lists the Principals a
// User may see, and the Account DO, which never reads the Directory, takes no part. Each runs only
// on the caller's Personal Account, the one with the `principals` account capability.
import { sha256Hex } from "@cubby/directory";
import type { PrincipalView } from "@cubby/directory";
import { CALENDARS, DEFAULT_LIMITS, PRINCIPAL_METHODS } from "@cubby/jmap";
import type { Args, Listing } from "@cubby/jmap";
import { dataKinds } from "@cubby/store";

import type { InternalContext, VerifiedCaller } from "../contracts";
import {
  AVAILABILITY_DEFAULTS,
  DEFAULT_AVAILABILITY,
} from "../directory/settings-schema";
import type { AvailabilityDefault } from "../directory/settings-schema";
import type { Env } from "../env";
import { directory } from "./rpc";
import { serverSettings } from "./server-settings";
import { advertisedCapabilities, sessionAccount } from "./session";

/** How long an isolate answers from a User's Principal list: the caller cache's 60 s (`auth.ts`). */
const PRINCIPALS_TTL_MS = 60_000;

interface CachedPrincipals {
  expiresAt: number;
  principals: PrincipalView[];
}
const caches = new WeakMap<object, Map<string, CachedPrincipals>>();
/** Bumped by every clear, so a read already in flight cannot store what the clear dropped. */
const generations = new WeakMap<object, number>();

const cacheOf = (env: Env): Map<string, CachedPrincipals> => {
  let cache = caches.get(env.DIRECTORY);
  if (!cache) {
    cache = new Map();
    caches.set(env.DIRECTORY, cache);
  }
  return cache;
};

/** The Principals `userId` may see, from this isolate's cache or the Directory. */
export const visiblePrincipals = async (
  env: Env,
  ctx: InternalContext,
  userId: string
): Promise<PrincipalView[]> => {
  const hit = cacheOf(env).get(userId);
  if (hit && hit.expiresAt > Date.now()) {
    return hit.principals;
  }
  const generation = generations.get(env.DIRECTORY) ?? 0;
  const principals = await directory(env).listPrincipals(ctx, userId);
  if ((generations.get(env.DIRECTORY) ?? 0) === generation) {
    const cache = cacheOf(env);
    if (cache.size >= 1000) {
      cache.delete(cache.keys().next().value ?? "");
    }
    cache.set(userId, {
      expiresAt: Date.now() + PRINCIPALS_TTL_MS,
      principals,
    });
  }
  return principals;
};

/** Drops this isolate's Principal lists, after an admin write that may have changed one. */
export const forgetPrincipals = (env: Env): void => {
  generations.set(env.DIRECTORY, (generations.get(env.DIRECTORY) ?? 0) + 1);
  caches.delete(env.DIRECTORY);
};

/** The Operator's `availability.default`, or its default when unset or unknown. */
export const availabilityDefault = (
  settings: Record<string, unknown>
): AvailabilityDefault =>
  AVAILABILITY_DEFAULTS.find(
    (known) => known === settings["availability.default"]
  ) ?? DEFAULT_AVAILABILITY;

/**
 * How the caller may read a Principal's free/busy (`docs/jmap-conformance.md` item FB2): on every
 * Calendar by a Grant on their Personal Account or by the Operator's default (the Users of the
 * caller's Domains, as the Directory reads them for `principals.visibility`, or every User), on
 * the Calendars shared with the caller alone (`mayReadFreeBusy`), or not at all. Over HTTP and
 * WebSocket alike: everything it reads is the Directory's or the caller's Grants and shares.
 */
export const freeBusyAccess = (
  caller: Pick<VerifiedCaller, "roles" | "shares">,
  principal: PrincipalView,
  policy: AvailabilityDefault
): "grant" | "default" | "shares" | "none" => {
  if (Object.hasOwn(caller.roles, principal.id)) {
    return "grant";
  }
  if (policy === "all" || (policy === "domain" && principal.sameDomain)) {
    return "default";
  }
  return caller.shares?.[principal.id]?.kinds.includes("Calendar") === true
    ? "shares"
    : "none";
};

/**
 * A Principal as RFC 9670 §2 renders it. Its `accounts` and its Calendars `accountId` name its
 * Personal Account only when the caller reaches it, by a Grant or a Calendar share; it may receive
 * invitations at its Primary Address, says whether the caller may ask its availability, and that
 * Calendars may be shared with it while the Operator lets Users share.
 */
const renderPrincipal = (
  principal: PrincipalView,
  caller: VerifiedCaller,
  personalAccountId: string,
  accountCapabilities: Record<string, unknown>,
  settings: { sharing: boolean; policy: AvailabilityDefault }
): Record<string, unknown> => {
  const role = caller.roles[principal.id] ?? null;
  // An Account shared with the caller is theirs to find here even while it is out of their Session
  // (RFC 9670 §1.4); free/busy alone is no access to its data (JMAP Calendars 2.1).
  const edgeKinds = caller.shares?.[principal.id]?.kinds ?? [];
  const kinds = dataKinds(edgeKinds);
  const reached = role !== null || kinds.length > 0;
  const calendarsReached = role !== null || kinds.includes("Calendar");
  const account = () =>
    sessionAccount(
      principal.id,
      {
        isPersonal: principal.id === personalAccountId,
        isShared: false,
        name: principal.accountName,
      },
      role,
      personalAccountId,
      accountCapabilities,
      edgeKinds,
      caller.scope
    );
  return {
    accounts: reached ? { [principal.id]: account() } : null,
    capabilities: {
      [CALENDARS]: {
        accountId: calendarsReached ? principal.id : null,
        calendarAddress: `mailto:${principal.email}`,
        mayGetAvailability:
          freeBusyAccess(caller, principal, settings.policy) !== "none",
        // A Calendar may be shared with any other Principal the caller sees (ADR 0031).
        mayShareWith: settings.sharing && principal.id !== personalAccountId,
      },
    },
    description: null,
    email: principal.email,
    id: principal.id,
    name: principal.name,
    timeZone: principal.timeZone,
    type: "individual",
  };
};

/** The list a Principal method answers from. */
const listingFor = async (
  env: Env,
  ctx: InternalContext,
  caller: VerifiedCaller,
  accountId: string
): Promise<Listing> => {
  const base = { accountId, limits: DEFAULT_LIMITS };
  const principals = await visiblePrincipals(env, ctx, caller.userId);
  const settings = await serverSettings(env, ctx);
  const { accountCapabilities } = advertisedCapabilities(
    settings,
    "",
    Date.now()
  );
  const sharing = settings["sharing.objects"] !== "off";
  const policy = availabilityDefault(settings);
  return {
    ...base,
    objects: principals.map((principal) =>
      renderPrincipal(principal, caller, accountId, accountCapabilities, {
        policy,
        sharing,
      })
    ),
    // What else a Principal shows (its `accounts`, `mayGetAvailability`, `mayShareWith`) follows the
    // caller's Session, the Operator's default and their sharing switch.
    state: await sha256Hex(
      JSON.stringify([principals, caller.sessionState, policy, sharing])
    ),
  };
};

/**
 * The error a Principal method's `accountId` answers, or null for the caller's Personal Account,
 * the only one with the `principals` account capability.
 */
export const principalsAccountError = (
  caller: VerifiedCaller,
  accountId: unknown
): string | null => {
  if (typeof accountId !== "string") {
    return "invalidArguments";
  }
  if (!Object.hasOwn(caller.roles, accountId)) {
    return "accountNotFound";
  }
  return caller.accounts[accountId]?.isPersonal === true
    ? null
    : "accountNotSupportedByMethod";
};

const PRINCIPAL_SET = "Principal/set";

/**
 * The `timeZone` an update of the caller's own Principal names, when it names nothing else: the
 * one change a Principal/set makes (docs/jmap-conformance.md SH1). Undefined otherwise.
 */
const ownTimeZone = (
  args: Args,
  accountId: string
): { value: unknown } | undefined => {
  const { update } = args as { update?: unknown };
  if (
    typeof update !== "object" ||
    update === null ||
    !Object.hasOwn(update, accountId)
  ) {
    return undefined;
  }
  const patch = (update as Record<string, unknown>)[accountId];
  if (typeof patch !== "object" || patch === null) {
    return undefined;
  }
  const keys = Object.keys(patch);
  return keys.length === 1 && keys[0] === "timeZone"
    ? { value: (patch as { timeZone: unknown }).timeZone }
    : undefined;
};

/**
 * A Principal/set answer, all `forbidden`, with the caller's own `timeZone` written when the call
 * names it: the Personal Account's `timeZone` setting, through the admin API's Account patch as its
 * owner, so it is checked, audited and pushed to the Account as an admin's is. The new state is
 * this isolate's; another's follows within the Principal cache's 60 s.
 */
const withOwnTimeZone = async (
  env: Env,
  ctx: InternalContext,
  caller: VerifiedCaller,
  args: Args,
  response: Record<string, unknown>
): Promise<Record<string, unknown>> => {
  const accountId = String(args.accountId);
  const zone = ownTimeZone(args, accountId);
  if (zone === undefined) {
    return response;
  }
  const { [accountId]: _own, ...others } = (response.notUpdated ??
    {}) as Record<string, unknown>;
  const written = await directory(env).admin(
    { ...ctx, userId: caller.userId },
    {
      body: { timeZone: zone.value },
      id: accountId,
      method: "PATCH",
      resource: "accounts",
    }
  );
  if (written.status !== 200) {
    const refused =
      written.status === 400
        ? { properties: ["timeZone"], type: "invalidProperties" }
        : { type: "serverFail" };
    return { ...response, notUpdated: { ...others, [accountId]: refused } };
  }
  forgetPrincipals(env);
  const { state } = await listingFor(env, ctx, caller, accountId);
  return {
    ...response,
    newState: state,
    notUpdated: Object.keys(others).length === 0 ? null : others,
    updated: { [accountId]: null },
  };
};

/**
 * Runs one call of `PRINCIPAL_METHODS` whose references are resolved: its response's name and
 * arguments, or `error` and the method error.
 */
export const principalCall = async (
  env: Env,
  ctx: InternalContext,
  caller: VerifiedCaller,
  name: string,
  args: Args
): Promise<[string, Record<string, unknown>]> => {
  const refused = principalsAccountError(caller, args.accountId);
  if (refused !== null) {
    return ["error", { type: refused }];
  }
  const accountId = String(args.accountId);
  const handler = PRINCIPAL_METHODS[name];
  if (!handler) {
    return ["error", { type: "unknownMethod" }];
  }
  // A restricted app password's Principal/set is judged by its Permissions at the edge (ADR 0065).
  if (name === PRINCIPAL_SET && caller.scope?.readOnly === true) {
    return ["error", { type: "accountReadOnly" }];
  }
  const result = handler(args, await listingFor(env, ctx, caller, accountId));
  if (result.isErr()) {
    return ["error", result.error];
  }
  return [
    name,
    name === PRINCIPAL_SET
      ? await withOwnTimeZone(env, ctx, caller, args, result.value)
      : result.value,
  ];
};
