// JMAP state strings over the store's change positions.
import { describe, expect, it } from "vitest";

import { stateOf } from "../src/mail/common";
import {
  formatState,
  getChanges,
  parseState,
  stateChangeId,
  statesMovedSince,
  statesOf,
} from "../src/mail/state";
import { account, call } from "./harness";

describe("state strings", () => {
  it("are <epoch>.<changeId>, or with an offset the three-part paging form", () => {
    expect(formatState({ changeId: 184_201, epoch: 3, offset: null })).toBe(
      "3.184201"
    );
    expect(formatState({ changeId: 1, epoch: 1, offset: 2 })).toBe("1.1.2");
    for (const state of ["3.184201", "1.1.2", "0.0"]) {
      expect(formatState(parseState(state).unwrap())).toBe(state);
    }
  });

  it("refuses a malformed state with cannotCalculateChanges", () => {
    for (const state of [
      "nope",
      "1",
      "1.",
      "1.2.3.4",
      "1.x",
      "",
      `1.${"9".repeat(17)}`,
    ]) {
      expect(parseState(state)).toMatchObject({
        error: {
          _tag: "cannotCalculateChanges",
          description: "malformed state",
        },
      });
    }
  });

  it("reads the change id of a state from its leading <epoch>.<changeId> alone", () => {
    expect(stateChangeId("1.5")).toBe(5);
    expect(stateChangeId("1.5.2")).toBe(5);
    expect(stateChangeId("1.5abc")).toBe(5);
    expect(stateChangeId("malformed")).toBeUndefined();
  });

  it("move only for touched types, and every push type reads in one snapshot", () => {
    const a = account();
    expect(stateOf(a.store, "Email")).toBe("1.0");
    expect(stateOf(a.store, "Mailbox")).toBe("1.1");
    a.deliver();
    expect(stateOf(a.store, "Email")).toBe("1.2");
    expect(stateOf(a.store, "Identity")).toBe("1.0");
    expect(statesOf(a.store)).toMatchObject({
      Email: "1.2",
      EmailDelivery: "1.0",
      Identity: "1.0",
      Mailbox: "1.2",
    });
    a.db.close();
  });

  it("moved since a mark: exactly the states that differ from the ones read at the mark", () => {
    const a = account();
    const expectMoved = (change: () => void) => {
      const before = statesOf(a.store);
      const since = a.store.changeMark();
      change();
      const after = statesOf(a.store);
      expect(statesMovedSince(a.store, since)).toEqual({
        changed: Object.fromEntries(
          Object.entries(after).filter(
            ([type, state]) => before[type] !== state
          )
        ),
        mark: a.store.changeMark(),
      });
    };
    expectMoved(() => {});
    expectMoved(() => a.deliver());
    expectMoved(() =>
      a.db.run("UPDATE meta SET value = value + 1 WHERE key = 'epoch'")
    );
    a.db.close();
  });
});

describe("getChanges", () => {
  it("pages a change id larger than maxChanges with the three-part state", () => {
    const a = account();
    // initialize created six Mailboxes in change 1.
    const first = getChanges(a.store, "Mailbox", "1.0", 2).unwrap();
    expect(first).toMatchObject({
      hasMoreChanges: true,
      newState: "1.1.2",
      oldState: "1.0",
    });
    const second = getChanges(a.store, "Mailbox", first.newState, 2).unwrap();
    expect(second).toMatchObject({ hasMoreChanges: true, newState: "1.1.4" });
    const third = getChanges(a.store, "Mailbox", second.newState, 2).unwrap();
    expect(third).toMatchObject({ hasMoreChanges: false, newState: "1.1" });
    expect(
      new Set([...first.created, ...second.created, ...third.created]).size
    ).toBe(6);
    a.db.close();
  });

  it("answers /changes with the response keys in their wire order, newState last", async () => {
    const a = account();
    a.deliver();
    const answers = await Promise.all(
      ["1.0", stateOf(a.store, "Email")].map((sinceState) =>
        call(a, "Email/changes", { sinceState })
      )
    );
    for (const [name, args] of answers) {
      expect(name).toBe("Email/changes");
      expect(Object.keys(args)).toEqual([
        "accountId",
        "created",
        "destroyed",
        "hasMoreChanges",
        "oldState",
        "updated",
        "newState",
      ]);
    }
    a.db.close();
  });

  it("is cannotCalculateChanges for a malformed state, another epoch or a future state", async () => {
    const a = account();
    const answers = await Promise.all(
      ["nope", "2.0", "1.99", "1.1.0"].map((sinceState) =>
        call(a, "Email/changes", { sinceState })
      )
    );
    for (const [name, args] of answers) {
      expect([name, args.type]).toEqual(["error", "cannotCalculateChanges"]);
    }
    a.db.close();
  });
});
