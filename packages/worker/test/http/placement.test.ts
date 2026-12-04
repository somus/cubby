// Placing a caller's unplaced Accounts from a Session or push connection. Time is faked: the
// checks count which Accounts the caller comes back with as placed, never how long anything took.
import { afterEach, beforeEach, expect, test, vi } from "vitest";

import { internalContext } from "../../src/contracts";
import type { VerifiedCaller } from "../../src/contracts";
import type { Env } from "../../src/env";
import { placeAccounts } from "../../src/http/placement";
import { PLACEMENT_DEADLINE_MS } from "../../src/http/rpc-call";

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

const caller = {
  accounts: {
    slow: { isPersonal: true, isShared: false, name: "slow" },
    up: { isPersonal: false, isShared: true, name: "up" },
  },
  displayName: "",
  isOperator: false,
  kind: "sessionToken",
  objects: { slow: { unplaced: true }, up: { unplaced: true } },
  primaryAddress: "a@example.com",
  roles: { slow: "owner", up: "owner" },
  userId: "u",
} as unknown as VerifiedCaller;

test("a ping that never answers is abandoned at the deadline and the Account stays unplaced", async () => {
  const env = {
    ACCOUNT: {
      get: (id: string) => ({
        // oxlint-disable-next-line promise/avoid-new -- an object that never answers
        ping: () => (id === "slow" ? new Promise(() => {}) : Promise.resolve()),
      }),
      idFromName: (name: string) => name,
    },
  } as unknown as Env;
  let settled: VerifiedCaller | undefined;
  void placeAccounts(
    env,
    internalContext("marker", "request"),
    caller,
    "login"
  )?.then((placed) => {
    settled = placed;
    return placed;
  });
  await vi.advanceTimersByTimeAsync(PLACEMENT_DEADLINE_MS - 1);
  expect(settled).toBeUndefined();
  await vi.advanceTimersByTimeAsync(1);
  expect(settled?.objects).toEqual({ slow: { unplaced: true } });
});
