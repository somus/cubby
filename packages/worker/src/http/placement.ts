// First use of an Account from the edge (ADR 0013, docs/adr/0013-durable-object-placement.md). An
// Account's Durable Object is created by the first call that reaches it, and stays where that call
// came from. The Directory never makes that call; the owner's Session, push connection, JMAP
// request or upload does, or an inbound delivery. This module places the caller's Accounts that
// have no object yet on a Session or a push connection; JMAP requests and uploads place theirs by
// calling them.
import { deadline } from "../account/dqs";
import type {
  AccountObject,
  InternalContext,
  PlacementVia,
  VerifiedCaller,
} from "../contracts";
import type { Env } from "../env";
import { account } from "./rpc";
import { PLACEMENT_DEADLINE_MS } from "./rpc-call";

/** The caller with `unplaced` dropped for the Accounts in `placed`. */
const withPlaced = (
  caller: VerifiedCaller,
  placed: ReadonlySet<string>
): VerifiedCaller => {
  const objects: Record<string, AccountObject> = {};
  for (const [id, object] of Object.entries(caller.objects ?? {})) {
    const { unplaced: _unplaced, ...rest } = object;
    const kept = placed.has(id) ? rest : object;
    if (Object.keys(kept).length > 0) {
      objects[id] = kept;
    }
  }
  return { ...caller, objects };
};

/**
 * Places every Account of the caller that has no object yet, by calling it with `via`; null when
 * there is none. Resolves to the caller as it is then, so a push hub is told which Accounts it may
 * call. A placement that fails or misses `PLACEMENT_DEADLINE_MS` is left for the next use. A
 * caller cached from before the placement (up to 60 s) calls the Account again, which then has
 * nothing to do.
 */
export const placeAccounts = (
  env: Env,
  ctx: InternalContext,
  caller: VerifiedCaller,
  via: PlacementVia
): Promise<VerifiedCaller> | null => {
  const pending = Object.entries(caller.objects ?? {}).filter(
    ([, object]) => object.unplaced === true
  );
  if (pending.length === 0) {
    return null;
  }
  return (async () => {
    const late = deadline(PLACEMENT_DEADLINE_MS, false);
    let answered: boolean[];
    try {
      answered = await Promise.all(
        pending.map(([id, object]) =>
          Promise.race([
            account(env, id, object)
              .ping({
                ...ctx,
                ownsAccount: caller.accounts[id]?.isPersonal === true,
                role: caller.roles[id] ?? null,
                userId: caller.userId,
                via,
              })
              .then(() => true)
              .catch(() => false),
            late.expired,
          ])
        )
      );
    } finally {
      late.cancel();
    }
    const placed = new Set(
      pending.filter((_entry, index) => answered[index]).map(([id]) => id)
    );
    return withPlaced(caller, placed);
  })();
};
