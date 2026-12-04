import { describe, expect, test } from "vitest";

import { EVERY_USER } from "../src/core/change-tracking";
import { collapse } from "../src/core/changes";
import { CHANGE_TYPES } from "../src/core/migrations";
import { AccountStore } from "../src/store";
import { record } from "./fixtures";
import { DAY, position, setup } from "./helpers";

const ok = <T>(result: {
  isOk: () => boolean;
  value?: T;
  error?: unknown;
}): T => {
  if (!result.isOk()) {
    throw new Error(`expected Ok, got ${JSON.stringify(result.error)}`);
  }
  return result.value as T;
};

describe("collapse", () => {
  test("created then anything is created; created then destroyed is omitted; destroyed beats updated", () => {
    expect(
      collapse([
        { changeId: 1, objectId: "a", op: "created" },
        { changeId: 2, objectId: "a", op: "updated" },
        { changeId: 1, objectId: "b", op: "created" },
        { changeId: 3, objectId: "b", op: "destroyed" },
        { changeId: 2, objectId: "c", op: "updated" },
        { changeId: 3, objectId: "c", op: "destroyed" },
        { changeId: 2, objectId: "d", op: "updated" },
        { changeId: 3, objectId: "d", op: "updated" },
      ])
    ).toEqual({ created: ["a"], destroyed: ["c"], updated: ["d"] });
  });
});

describe("changePositions", () => {
  test("snapshots match individual positions across delivery, scoped changes and a new Epoch", () => {
    const { store, db, role, meta } = setup();
    const snapshots = () => {
      for (const view of [EVERY_USER, null, "reader", "other"] as const) {
        expect(store.changePositions(view)).toEqual({
          ...Object.fromEntries(
            CHANGE_TYPES.map((type) => [
              type,
              store.changePosition(type, view).unwrap(),
            ])
          ),
          EmailDelivery: {
            changeId: meta("state_EmailDelivery") || 0,
            epoch: meta("epoch"),
            offset: null,
          },
        });
      }
    };
    snapshots();
    store
      .deliver(record(), {
        inbound: true,
        keywords: [],
        mailboxIds: [role("inbox")],
      })
      .unwrap();
    snapshots();
    const shared = store.changePositions();
    store
      .updateMailbox(role("inbox"), { isSubscribed: false }, "reader")
      .unwrap();
    snapshots();
    expect(store.changePositions()).toEqual(shared);
    expect(store.changePositions("reader").Mailbox).not.toEqual(shared.Mailbox);
    expect(store.changePositions("other")).toEqual(shared);
    store.updateMailbox(role("inbox"), { isSubscribed: false }, null).unwrap();
    snapshots();
    expect(store.changePositions(null).Mailbox).not.toEqual(
      store.changePositions("reader").Mailbox
    );
    db.run("UPDATE meta SET value = 2 WHERE key = 'epoch'");
    snapshots();
    expect(
      Object.values(store.changePositions()).every(({ epoch }) => epoch === 2)
    ).toBe(true);
  });

  test.each(["epoch", ...CHANGE_TYPES.map((type) => `state_${type}`)])(
    "refuses a snapshot missing required %s metadata",
    (key) => {
      const { store, db } = setup();
      db.run("DELETE FROM meta WHERE key = ?", key);
      expect(() => store.changePositions()).toThrow(`meta key ${key} missing`);
    }
  );

  test("defaults the optional EmailDelivery mark to zero", () => {
    const { store, db } = setup();
    db.run("DELETE FROM meta WHERE key = 'state_EmailDelivery'");
    expect(store.changePositions().EmailDelivery).toEqual(position(0));
  });

  test("treats stored NULL metadata as zero without confusing it with a missing key", () => {
    const { store, db } = setup();
    db.run(
      "INSERT INTO meta (key, value) VALUES ('state_EmailDelivery', NULL)"
    );
    db.run(
      "UPDATE meta SET value = NULL WHERE key = 'epoch' OR key LIKE 'state_%'"
    );
    expect(store.changePositions()).toEqual(
      Object.fromEntries(
        [...CHANGE_TYPES, "EmailDelivery"].map((type) => [
          type,
          { changeId: 0, epoch: 0, offset: null },
        ])
      )
    );
  });

  test("reports the first missing required key in snapshot order", () => {
    const { store, db } = setup();
    db.run("DELETE FROM meta WHERE key = 'epoch' OR key LIKE 'state_%'");
    expect(() => store.changePositions()).toThrow("meta key epoch missing");
    db.run("INSERT INTO meta (key, value) VALUES ('epoch', 1)");
    expect(() => store.changePositions()).toThrow(
      `meta key state_${CHANGE_TYPES[0]} missing`
    );
  });
});

describe("changePositionsSince", () => {
  test("answers the positions only once a commit or a new Epoch moved the mark", () => {
    const { store, db, role } = setup();
    const since = store.changeMark();
    expect(store.changePositionsSince(since)).toEqual({
      mark: since,
      positions: null,
    });
    store
      .deliver(record(), {
        inbound: true,
        keywords: [],
        mailboxIds: [role("inbox")],
      })
      .unwrap();
    const delivered = store.changeMark();
    expect(delivered).toEqual({ counter: since.counter + 1, epoch: 1 });
    expect(store.changePositionsSince(since)).toEqual({
      mark: delivered,
      positions: store.changePositions(),
    });
    db.run("UPDATE meta SET value = 2 WHERE key = 'epoch'");
    expect(store.changePositionsSince(delivered)).toEqual({
      mark: { ...delivered, epoch: 2 },
      positions: store.changePositions(),
    });
  });

  test("refuses a mark missing its metadata", () => {
    const { store, db } = setup();
    db.run("DELETE FROM meta WHERE key = 'change_counter'");
    expect(() => store.changeMark()).toThrow("missing");
  });
});

describe("changesSince", () => {
  test("positions only move for touched types", () => {
    const { store, deliver } = setup();
    expect(store.changePosition("Mailbox").unwrap()).toEqual(position(1));
    expect(store.changePosition("Email").unwrap()).toEqual(position(0));
    const id = deliver();
    expect(store.changePosition("Email").unwrap()).toEqual(position(2));
    store.setKeywords(id, ["$flagged"], [], "jmap");
    expect(store.changePosition("Email").unwrap()).toEqual(position(3));
    expect(store.changePosition("Mailbox").unwrap()).toEqual(position(2));
    expect(store.changePosition("Identity").unwrap()).toEqual(position(0));
  });

  test("the EmailDelivery state moves only when an inbound delivery stores a new Email", () => {
    const { store, deliver, role } = setup();
    expect(store.changePositions().EmailDelivery).toEqual(position(0));
    const draft = deliver();
    store.setKeywords(draft, ["$seen"], [], "jmap");
    expect(store.changePositions().EmailDelivery).toEqual(position(0));

    const inbound = (blobHash: string) =>
      ok<{ created: boolean }>(
        store.deliver(record({ blobHash }), {
          inbound: true,
          keywords: [],
          mailboxIds: [role("inbox")],
        })
      );
    expect(inbound("delivery-state-1").created).toBe(true);
    const delivered = store.changePositions().EmailDelivery;
    expect(delivered).toEqual(store.changePosition("Email").unwrap());

    // A keyword change, a destroy and a dedup of known bytes deliver nothing new.
    store.setKeywords(draft, ["$flagged"], [], "jmap");
    store.destroyEmail(draft);
    expect(inbound("delivery-state-1").created).toBe(false);
    expect(store.changePositions().EmailDelivery).toEqual(delivered);

    expect(inbound("delivery-state-2").created).toBe(true);
    expect(store.changePositions().EmailDelivery).not.toEqual(delivered);
    expect(store.changePosition("EmailDelivery").isErr()).toBe(true);
  });

  test("reports collapsed ids since a state", () => {
    const { store, deliver, sound } = setup();
    const kept = deliver();
    const gone = deliver();
    const since = store.changePosition("Email").unwrap();
    const fresh = deliver();
    store.setKeywords(kept, ["$flagged"], [], "jmap");
    sound();
    store.destroyEmail(gone);
    sound();
    store.destroyEmail(fresh);
    sound();
    expect(ok(store.changesSince("Email", since))).toEqual({
      created: [],
      destroyed: [gone],
      hasMore: false,
      next: store.changePosition("Email").unwrap(),
      updated: [kept],
    });
  });

  test("pages end on whole change ids", () => {
    const { store, deliver } = setup();
    const a = deliver();
    const b = deliver();
    store.setKeywords(a, ["$flagged"], [], "jmap");
    store.setKeywords(b, ["$flagged"], [], "jmap");
    const page = ok(store.changesSince("Email", position(1), 1));
    expect(page).toMatchObject({
      created: [a],
      hasMore: true,
      next: position(2),
    });
    const rest = ok(store.changesSince("Email", page.next, 10));
    expect(rest).toMatchObject({
      created: [b],
      hasMore: false,
      updated: [a],
    });
  });

  test("a trimmed page drops a partial trailing change id", () => {
    const { store, deliver, sound } = setup();
    deliver({ messageId: ["x1@x"], subject: "T" });
    deliver({
      from: [{ email: "other@q", name: null }],
      messageId: ["x2@x"],
      subject: "T",
      to: [],
    });
    const merger = deliver({ references: ["x1@x", "x2@x"], subject: "T" });
    sound();
    // Change 4 holds two Email rows (the moved Email and the new one); a limit of 2 from 1.2 sees
    // change 3 (one row) and half of change 4, so it stops after change 3.
    const page = ok(store.changesSince("Email", position(2), 2));
    expect(page).toMatchObject({ hasMore: true, next: position(3) });
    expect(ok(store.changesSince("Email", page.next, 2)).created).toContain(
      merger
    );
  });

  test("a change id larger than maxChanges is paged with the three-part state", () => {
    const { store } = setup();
    // initialize created six Mailboxes in change 1.
    const first = ok(store.changesSince("Mailbox", position(0), 2));
    expect(first).toMatchObject({ hasMore: true, next: position(1, 2) });
    expect(first.created).toHaveLength(2);
    const second = ok(store.changesSince("Mailbox", first.next, 2));
    expect(second).toMatchObject({ hasMore: true, next: position(1, 4) });
    const third = ok(store.changesSince("Mailbox", second.next, 2));
    expect(third).toMatchObject({ hasMore: false, next: position(1) });
    const all = [...first.created, ...second.created, ...third.created];
    expect(new Set(all).size).toBe(6);
    expect(store.changePosition("Mailbox").unwrap()).toEqual(position(1));
  });

  test("cannotCalculateChanges for another epoch, a future position or an empty paging one", () => {
    const { store } = setup();
    for (const state of [
      { changeId: 0, epoch: 2, offset: null },
      position(99),
      position(1, 0),
    ]) {
      expect(store.changesSince("Email", state)).toMatchObject({
        error: { _tag: "cannotCalculateChanges" },
      });
    }
  });
});

describe("pruneHistory", () => {
  test("drops whole change ids older than 30 days and refuses states before the cutoff", () => {
    const { store, deliver, clock, db, sound, meta, counter } = setup();
    deliver();
    deliver();
    store.setMailboxes(
      store.listEmailIds()[0] ?? "",
      [store.mailboxIdByRole("trash")],
      "jmap"
    );
    sound();
    clock.now += 31 * DAY;
    const third = deliver();
    const at = counter();
    expect(store.pruneHistory()).toBe(at - 1);
    sound();
    expect(counter()).toBe(at);
    expect(meta("oldest_change")).toBe(at);
    expect(db.exec("SELECT DISTINCT changeId FROM changes")).toEqual([
      { changeId: at },
    ]);
    expect(db.exec("SELECT * FROM tombstones")).toEqual([]);
    expect(store.changesSince("Email", position(at - 2))).toMatchObject({
      error: { _tag: "cannotCalculateChanges" },
    });
    expect(ok(store.changesSince("Email", position(at - 1)))).toMatchObject({
      created: [third],
    });
  });

  test("Tombstones keep their own row cap: other Changes never cut them, and the floor marks what is left", () => {
    const { store, deliver, db, sound, counter, meta, clock, role } = setup({
      historyMaxRows: 2,
    });
    const moved = [deliver(), deliver()].map((id) => {
      store.setMailboxes(id, [role("trash")], "jmap");
      sound();
      return counter();
    });
    for (let i = 0; i < 3; i += 1) {
      store.createIdentity({ email: `id${i}@example.test` }).unwrap();
      sound();
    }
    store.pruneHistory();
    sound();
    expect(meta("oldest_change")).toBeGreaterThan(moved[1] ?? 0);
    expect(meta("tombstone_floor")).toBe(1);
    const tombstones = () =>
      db
        .exec<{ changeId: number }>(
          "SELECT changeId FROM tombstones ORDER BY changeId"
        )
        .map((row) => row.changeId);
    expect(tombstones()).toEqual(moved);

    // One Tombstone allowed: the older change id goes, and the floor rises past it.
    new AccountStore(db, {
      historyMaxRows: 2,
      now: () => clock.now,
      tombstoneMaxRows: 1,
    }).pruneHistory();
    sound();
    expect(tombstones()).toEqual([moved[1]]);
    expect(meta("tombstone_floor")).toBe((moved[0] ?? 0) + 1);
  });

  test("keeps at most historyMaxRows rows, cutting at a change id boundary", () => {
    // A delivery writes four rows: Email, Thread, Inbox and the storage Quota.
    const { store, deliver, db, sound, counter } = setup({
      historyMaxRows: 9,
    });
    for (let i = 0; i < 4; i += 1) {
      deliver();
    }
    expect(store.pruneHistory()).toBe(counter() - 2);
    sound();
    expect(
      db.exec(
        "SELECT changeId, count(*) AS n FROM changes GROUP BY changeId ORDER BY changeId"
      )
    ).toEqual([
      { changeId: counter() - 1, n: 4 },
      { changeId: counter(), n: 4 },
    ]);
  });
});
