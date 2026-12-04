// Principal/getAvailability (JMAP Calendars §2.2), answered at the edge as Principal/* is (ADR
// 0031): the Directory's Principals say whom the caller may name, the Operator's default and the
// caller's Grants and shares say whether they may ask, and the target's Account computes the busy
// time. Only times and statuses leave it: `event` is always null (docs/jmap-conformance.md FB1).
import type { PrincipalView } from "@cubby/directory";
import { availabilityArgs, availabilityList } from "@cubby/jmap";
import type { Args } from "@cubby/jmap";

import type {
  AccountObject,
  AccountRpc,
  InternalContext,
  VerifiedCaller,
} from "../contracts";
import type { FreeBusyLookup } from "../dav/outbox";
import type { Env } from "../env";
import { errorStatus } from "../status-error";
import {
  availabilityDefault,
  freeBusyAccess,
  principalsAccountError,
  visiblePrincipals,
} from "./principals";
import { account, directory } from "./rpc";
import { serverSettings } from "./server-settings";

/**
 * At most this many calls a User an hour, counted in each isolate on its own: an isolate's count
 * is not shared, so the limit is per isolate, never global (docs/jmap-conformance.md FB4).
 */
const CALLS_PER_HOUR = 600;
const HOUR_MS = 3_600_000;
/** Users an isolate counts at once; the oldest window goes first past it. */
const MAX_COUNTED_USERS = 10_000;

const windows = new Map<string, { start: number; calls: number }>();

/** Counts one call for the User; false once their hour's calls are spent. */
const withinRate = (userId: string, now: number): boolean => {
  const current = windows.get(userId);
  if (current && now - current.start < HOUR_MS) {
    current.calls += 1;
    return current.calls <= CALLS_PER_HOUR;
  }
  windows.delete(userId);
  if (windows.size >= MAX_COUNTED_USERS) {
    windows.delete(windows.keys().next().value ?? "");
  }
  windows.set(userId, { calls: 1, start: now });
  return true;
};

type Answer = [string, Record<string, unknown>];

const refusal = (type: string, description?: string): Answer => [
  "error",
  description === undefined ? { type } : { description, type },
];

/**
 * How to reach the target's Account: the caller's own route when they hold a Grant there and it
 * names a placed object, else the Directory's. A cached caller may still call an Account unplaced
 * that an earlier call of the same minute placed, the caller's own included.
 */
const routeOf = async (
  env: Env,
  ctx: InternalContext,
  caller: VerifiedCaller,
  principalId: string
): Promise<AccountObject | null> => {
  const cached = Object.hasOwn(caller.roles, principalId)
    ? (caller.objects?.[principalId] ?? {})
    : null;
  return cached !== null && cached.unplaced !== true
    ? cached
    : await directory(env).principalRoute(ctx, principalId);
};

/** What one Principal's free/busy came to: its busy periods, or why there are none to show. */
type Busy =
  | Awaited<ReturnType<AccountRpc["availability"]>>
  | "notFound"
  | "serverUnavailable";

/**
 * One Principal's busy periods in the window, as the caller may read them: `forbidden` without the
 * right, `rateLimit` past the caller's hour, and an empty list for an Account never used, which
 * this does not place. Principal/getAvailability and a CalDAV Outbox POST both ask through it.
 */
const busyOf = async (
  env: Env,
  ctx: InternalContext,
  caller: VerifiedCaller,
  principal: PrincipalView,
  window: { utcStart: number; utcEnd: number; maskUid?: string | null }
): Promise<Busy> => {
  const access = freeBusyAccess(
    caller,
    principal,
    availabilityDefault(await serverSettings(env, ctx))
  );
  if (access === "none") {
    return "forbidden";
  }
  // Counted once the cheap checks pass: only a call that may reach an Account costs one.
  if (!withinRate(caller.userId, Date.now())) {
    return "rateLimit";
  }
  const object = await routeOf(env, ctx, caller, principal.id);
  if (object === null) {
    return "notFound";
  }
  if (object.unplaced === true) {
    return [];
  }
  try {
    return await account(env, principal.id, object).availability(
      // The caller's Principal is their Personal Account.
      {
        ...ctx,
        principalId: caller.principalId,
        role: caller.roles[principal.id] ?? null,
      },
      { implicit: access === "default", ...window }
    );
  } catch (error) {
    return errorStatus(error) === 410 ? "notFound" : "serverUnavailable";
  }
};

const REFUSAL_TEXT: Record<string, string> = {
  forbidden: "no right to this Principal's free/busy",
  rateLimit: `at most ${CALLS_PER_HOUR} calls an hour`,
};

/**
 * Runs one Principal/getAvailability whose references are resolved, on the caller's Personal
 * Account. `forbidden` when the caller may not read the Principal's free/busy, so a client shows
 * "unknown" where an empty list would read "free"; an empty list for an Account never used.
 */
export const availabilityCall = async (
  env: Env,
  ctx: InternalContext,
  caller: VerifiedCaller,
  args: Args
): Promise<Answer> => {
  const refused = principalsAccountError(caller, args.accountId);
  if (refused !== null) {
    return refusal(refused);
  }
  const parsed = availabilityArgs(args);
  if (parsed.isErr()) {
    return ["error", parsed.error];
  }
  const { id, utcStart, utcEnd } = parsed.value;
  const visible = await visiblePrincipals(env, ctx, caller.userId);
  const principal = visible.find((candidate) => candidate.id === id);
  if (!principal) {
    return refusal("notFound");
  }
  const found = await busyOf(env, ctx, caller, principal, { utcEnd, utcStart });
  return typeof found === "string"
    ? refusal(found, REFUSAL_TEXT[found])
    : ["Principal/getAvailability", { list: availabilityList(found) }];
};

/**
 * The free/busy a CalDAV Outbox POST asks of each address (RFC 6638 §5), by the same rules as
 * Principal/getAvailability: a User the caller sees, found by their Primary Address, or the caller
 * by any of `own`, their calendar user addresses; `unknown` for any other address. The mask uid
 * applies to the caller's own busy time alone, as CalendarServer's does, so it probes no one else's.
 */
export const outboxFreeBusy = (
  env: Env,
  ctx: InternalContext,
  caller: VerifiedCaller
): FreeBusyLookup => {
  // Asked once a POST: its ATTENDEEs are looked up at once, and a cold cache would list each time.
  let listed: Promise<PrincipalView[]> | null = null;
  return async (address, window, own) => {
    listed ??= visiblePrincipals(env, ctx, caller.userId);
    const visible = await listed;
    const id = own.includes(address) ? caller.principalId : null;
    const principal = visible.find((candidate) =>
      id === null ? candidate.email === address : candidate.id === id
    );
    if (!principal) {
      return "unknown";
    }
    const found = await busyOf(env, ctx, caller, principal, {
      ...window,
      maskUid: id === null ? null : window.maskUid,
    });
    return found === "notFound" ? "unknown" : found;
  };
};
