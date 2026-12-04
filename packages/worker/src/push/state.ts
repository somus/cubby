import type { Role } from "@cubby/model";

import { STANDARD_CHANGE_TYPES } from "../contracts";
import type { AccountStateChange, PushCaller } from "../contracts";
import { MAX_WEB_PUSH_PLAINTEXT_BYTES } from "./crypto";

export type Changed = Record<string, AccountStateChange["changed"]>;
export interface StateFrame {
  "@type": "StateChange";
  changed: Changed;
  pushState: string;
}

const STANDARD_TYPES: ReadonlySet<string> = new Set(STANDARD_CHANGE_TYPES);

/**
 * Every Account a User's hub hears of: their Grants' Roles, and null for each Account they reach by
 * Object shares alone while subscribed in it (ADR 0031, RFC 9670 §1.4). The Account itself keeps a
 * sharee's hub to the types their shares show.
 */
export const reachOf = (
  caller: Pick<PushCaller, "roles" | "shares">
): Record<string, Role | null> => ({
  ...Object.fromEntries(
    Object.entries(caller.shares ?? {})
      .filter(([, edge]) => edge.subscribed)
      .map(([id]) => [id, null])
  ),
  ...caller.roles,
});

/** The Accounts a change may come from: any record keyed by Account id. */
type Reach = Readonly<Record<string, unknown>>;

/**
 * A reach kept to the Accounts an app password's scope names (ADR 0056); all of it when the
 * connection has no scope, or one that names no Accounts.
 */
export const withinScope = (
  reach: Reach,
  accountIds: readonly string[] | null | undefined
): Reach =>
  accountIds === null || accountIds === undefined
    ? reach
    : Object.fromEntries(
        Object.entries(reach).filter(([id]) => accountIds.includes(id))
      );

const keepAccounts = (
  changed: Changed,
  roles: Reach,
  keepType: (type: string) => boolean
): Changed =>
  Object.fromEntries(
    Object.entries(changed)
      .filter(([id]) => Object.hasOwn(roles, id))
      .map(([id, states]) => [
        id,
        Object.fromEntries(
          Object.entries(states).filter(([type]) => keepType(type))
        ),
      ])
      .filter(([, states]) => Object.keys(states as object).length > 0)
  );

/** Drops Accounts the caller cannot reach; every type is kept (a snapshot filtered per client later). */
export const filterAccounts = (changed: Changed, roles: Reach): Changed =>
  keepAccounts(changed, roles, () => true);

/**
 * Keeps the caller's Accounts and the client's types. `null` ("all types") means every RFC-defined
 * type; Cubby's own types (`Share`, `Import`) reach only clients that name them.
 * An empty result means nothing is sent.
 */
export const filterChanged = (
  changed: Changed,
  roles: Reach,
  types: readonly string[] | null
): Changed =>
  keepAccounts(changed, roles, (type) =>
    types === null ? STANDARD_TYPES.has(type) : types.includes(type)
  );

/**
 * Latest-state-wins merge of `source` into `target`. State RPCs and queued posts can carry states out
 * of order, so `<epoch>.<changeId>` strings compare numerically and an older state never replaces a
 * newer one; any other state shape is taken from `source`.
 */
export const mergeLatest = (target: Changed, source: Changed): Changed => {
  for (const [id, states] of Object.entries(source)) {
    const current = target[id] ?? {};
    for (const [type, state] of Object.entries(states)) {
      const name = type as keyof typeof current;
      const previous = current[name];
      if (
        previous &&
        /^\d+\.\d+$/u.test(previous) &&
        /^\d+\.\d+$/u.test(state)
      ) {
        const [oldEpoch = 0n, oldChange = 0n] = previous.split(".").map(BigInt);
        const [epoch = 0n, change = 0n] = state.split(".").map(BigInt);
        if (epoch < oldEpoch || (epoch === oldEpoch && change < oldChange)) {
          continue;
        }
      }
      current[name] = state;
    }
    target[id] = current;
  }
  return target;
};

const encoder = new TextEncoder();

/** Fit complete type states into single-record Web Push payloads (4096 bytes including overhead). */
export const splitState = (frame: StateFrame): StateFrame[] => {
  const frames: StateFrame[] = [];
  let current: StateFrame = { ...frame, changed: {} };
  for (const [id, states] of Object.entries(frame.changed)) {
    for (const [type, state] of Object.entries(states)) {
      const candidate: StateFrame = {
        ...frame,
        changed: {
          ...current.changed,
          [id]: { ...current.changed[id], [type]: state },
        },
      };
      if (
        encoder.encode(JSON.stringify(candidate)).length >
        MAX_WEB_PUSH_PLAINTEXT_BYTES
      ) {
        if (Object.keys(current.changed).length > 0) {
          frames.push(current);
        }
        current = { ...frame, changed: { [id]: { [type]: state } } };
      } else {
        current = candidate;
      }
    }
  }
  if (Object.keys(current.changed).length > 0) {
    frames.push(current);
  }
  return frames;
};
