// Forgetting a User's own `$seen` when their Grant changes, its GC job, and a Restore's repair
// (ADR 0024).
import { describe, expect, test } from "vitest";

import { EVERY_USER } from "../src/core/change-tracking";
import { repairSeen, SEEN_GC_JOB } from "../src/mail/seen";
import { position, setup } from "./helpers";
import type { Setup } from "./helpers";

const unread = (s: Setup, userId: string, mailboxId: string) => {
  const found = s.store.listMailboxes(userId).find((m) => m.id === mailboxId);
  return [found?.unreadEmails, found?.unreadThreads];
};

const viewers = (s: Setup) =>
  s.db.exec(
    "SELECT viewerId, userId, retired FROM seen_viewers ORDER BY viewerId"
  );

describe("forgetting own $seen", () => {
  test("retires the viewer id, sets a floor, records the moved counts and queues the GC job", () => {
    const s = setup();
    const inbox = s.role("inbox");
    const ids = [s.deliver({ subject: "one" }), s.deliver({ subject: "two" })];
    for (const id of ids) {
      s.store.setKeywords(id, ["$seen"], [], "jmap", "a");
      s.sound();
    }
    s.store.setKeywords(ids[0] ?? "", ["$seen"], [], "jmap", "b");
    s.sound();
    expect(unread(s, "a", inbox)).toEqual([0, 0]);
    const state = s.store.changePosition("Email", "a").unwrap().changeId;
    const before = s.counter();

    s.clock.now += 1000;
    expect(s.store.forgetSeen("a", s.clock.now)).toBe(true);
    s.sound();
    const at = s.counter();
    expect(at).toBe(before + 1);
    expect(viewers(s)).toEqual([
      { retired: 1, userId: "a", viewerId: 1 },
      { retired: 0, userId: "b", viewerId: 2 },
    ]);
    expect(unread(s, "a", inbox)).toEqual([2, 2]);
    expect(unread(s, "b", inbox)).toEqual([1, 1]);
    expect(s.store.getEmail(ids[0] ?? "", "a")?.keywords).toEqual([]);
    expect(s.store.getEmail(ids[1] ?? "", "a")?.modseq).toBe(at);
    // Only "a" sees the forget: their Inbox moved, and their states before it are refused.
    expect(
      s.db.exec(
        "SELECT type, objectId, subscriber FROM (SELECT changeId, type, objectId, op, subscriber FROM changes UNION ALL SELECT changeId, type, objectId, op, subscriber FROM own_changes) WHERE changeId = ? ORDER BY type",
        at
      )
    ).toEqual([
      { objectId: ids[0], subscriber: "a", type: "Email" },
      { objectId: inbox, subscriber: "a", type: "Mailbox" },
    ]);
    expect(
      s.store.changesSince("Email", position(state), 10, "a").isErr()
    ).toBe(true);
    expect(s.store.changesSince("Email", position(at), 10, "a").isOk()).toBe(
      true
    );
    expect(s.store.changePosition("Email", EVERY_USER).unwrap().changeId).toBe(
      s.meta("state_Email")
    );
    expect(
      s.db.exec("SELECT kind FROM jobs WHERE kind = ?", SEEN_GC_JOB)
    ).toHaveLength(1);
    // Nothing left to forget.
    expect(s.store.forgetSeen("a", s.clock.now)).toBe(false);
    expect(s.counter()).toBe(at);

    // The GC job deletes the retired rows a slice at a time, its two pair counts and then its two
    // own rows, then the viewer id.
    for (let slice = 0; slice < 4; slice += 1) {
      expect(s.store.collectSeen(1)).toBe(true);
      s.sound();
    }
    expect(s.store.collectSeen(1)).toBe(true);
    expect(viewers(s)).toEqual([{ retired: 0, userId: "b", viewerId: 2 }]);
    expect(s.store.collectSeen(1)).toBe(false);
    s.sound();
    expect(s.counter()).toBe(at);
  });

  test("rows written at or after the Grant change stay, under a new viewer id", () => {
    const s = setup();
    const inbox = s.role("inbox");
    const old = s.deliver({ subject: "old" });
    const recent = s.deliver({ subject: "recent" });
    s.store.setKeywords(old, ["$seen"], [], "jmap", "a");
    s.sound();
    s.clock.now += 60_000;
    const grantChanged = s.clock.now;
    // Through a credential still cached for a minute after the new Grant.
    s.store.setKeywords(recent, ["$seen"], [], "jmap", "a");
    s.sound();
    expect(s.store.forgetSeen("a", grantChanged)).toBe(true);
    s.sound();
    expect(viewers(s)).toEqual([
      { retired: 1, userId: "a", viewerId: 1 },
      { retired: 0, userId: "a", viewerId: 2 },
    ]);
    expect(s.store.getEmail(recent, "a")?.keywords).toEqual(["$seen"]);
    expect(s.store.getEmail(old, "a")?.keywords).toEqual([]);
    expect(unread(s, "a", inbox)).toEqual([1, 1]);
  });

  test("a Restore's repair drops dangling rows and recounts every viewer id", () => {
    const s = setup();
    const inbox = s.role("inbox");
    const id = s.deliver();
    s.store.setKeywords(id, ["$seen"], [], "jmap", "a");
    s.sound();
    // A dump read the counts before the write and the row after it, and a row of a lost Email.
    s.db.run("UPDATE seen_counts SET unreadEmails = 0, unreadThreads = 0");
    s.db.run(
      "INSERT INTO user_seen (emailId, viewerId, seen, changeId) VALUES (999, 1, 1, 1)"
    );
    repairSeen(s.db, s.clock.now);
    expect(unread(s, "a", inbox)).toEqual([0, 0]);
    expect(s.db.exec("SELECT emailId FROM user_seen ORDER BY emailId")).toEqual(
      [{ emailId: Number(id) }]
    );
    s.sound();
  });
});
