// Which hubs get their User's own Mailbox state (ADR 0015,
// docs/adr/0015-per-user-mailbox-state-and-buffered-limits.md).
import { expect, test } from "vitest";

import { ownStateHubs } from "../../src/account/mailbox-states";

const hubs = [
  { hubId: "owner", owner: 1 },
  { hubId: "reader", owner: 0 },
  { hubId: "member", owner: 0 },
];
const system = { ownsAccount: false, userId: null };

test("only the hubs of Users whose own state moved get it", () => {
  expect(ownStateHubs(hubs, new Set(["reader"]), false, system)).toEqual(
    new Map([["reader", "reader"]])
  );
  expect(ownStateHubs(hubs, new Set(), false, system)).toEqual(new Map());
});

test("the owner's state goes to the hub registered as the owner's, even from a call with no User", () => {
  expect(ownStateHubs(hubs, new Set([null]), false, system)).toEqual(
    new Map([["owner", null]])
  );
  // A hub registered before it said so is the owner's when the owner calls.
  const unmarked = hubs.map((hub) => ({ ...hub, owner: 0 }));
  expect(
    ownStateHubs(unmarked, new Set([null]), false, {
      ownsAccount: true,
      userId: "owner",
    })
  ).toEqual(new Map([["owner", null]]));
});

test("after an Epoch change every hub gets its own User's state", () => {
  expect(ownStateHubs(hubs, new Set(), true, system)).toEqual(
    new Map([
      ["owner", null],
      ["reader", "reader"],
      ["member", "member"],
    ])
  );
});
