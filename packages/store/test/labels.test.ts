import { describe, expect, test } from "vitest";

import { setup } from "./helpers";

const sorted = (ids: string[]) => [...ids].toSorted();

describe("label rules", () => {
  test("delivery to Inbox files the Email only in the Inbox", () => {
    const { store, role, deliver } = setup();
    const id = deliver();
    expect(store.getEmail(id)?.mailboxIds).toEqual([role("inbox")]);
  });

  test("delivery to several Mailboxes files the Email in each, and in nothing else", () => {
    const { store, role, deliver, sound } = setup();
    const work = store.createMailbox("Work");
    if (work.isErr()) {
      throw work.error;
    }
    sound();
    const id = deliver({}, [role("archive"), work.value]);
    sound();
    expect(sorted(store.getEmail(id)?.mailboxIds ?? [])).toEqual(
      sorted([role("archive"), work.value])
    );
  });

  test("delivery to Junk files the Email only in Junk", () => {
    const { store, role, deliver } = setup();
    const id = deliver({}, [role("junk"), role("inbox")]);
    expect(store.getEmail(id)?.mailboxIds).toEqual([role("junk")]);
  });

  test("moving to Trash removes every other Membership with a Tombstone each", () => {
    const { store, role, deliver, db, sound } = setup();
    const label = store.createMailbox("Work");
    if (label.isErr()) {
      throw label.error;
    }
    sound();
    const id = deliver({}, [role("inbox"), label.value]);
    expect(
      store.setMailboxes(id, [role("trash"), role("inbox")], "jmap").isOk()
    ).toBe(true);
    sound();
    expect(store.getEmail(id)?.mailboxIds).toEqual([role("trash")]);
    const tombstones = db.exec<{ mailboxId: number }>(
      "SELECT mailboxId FROM tombstones ORDER BY mailboxId"
    );
    expect(tombstones.map((t) => String(t.mailboxId))).toEqual(
      sorted([role("inbox"), label.value])
    );
  });

  test("moving out of Trash sets the target alone and issues fresh uids", () => {
    const { store, role, deliver, db, sound } = setup();
    const id = deliver();
    const uidOf = () =>
      db.exec<{ uid: number }>(
        "SELECT uid FROM memberships WHERE emailId = ? AND mailboxId = ?",
        Number(id),
        Number(role("inbox"))
      )[0]?.uid;
    const uidBefore = uidOf();
    store.setMailboxes(id, [role("trash")], "jmap");
    sound();
    store.setMailboxes(id, [role("inbox")], "jmap");
    sound();
    expect(store.getEmail(id)?.mailboxIds).toEqual([role("inbox")]);
    expect(uidOf()).toBeGreaterThan(uidBefore ?? Number.POSITIVE_INFINITY);
  });

  test("removing one label removes only that Membership and keeps the other uids", () => {
    const { store, role, deliver, db, sound } = setup();
    const work = store.createMailbox("Work");
    if (work.isErr()) {
      throw work.error;
    }
    sound();
    const id = deliver({}, [role("inbox"), work.value]);
    const before = db.exec<{ mailboxId: number; uid: number }>(
      "SELECT mailboxId, uid FROM memberships WHERE emailId = ? AND mailboxId <> ? ORDER BY mailboxId",
      Number(id),
      Number(work.value)
    );
    store.setMailboxes(id, [role("inbox")], "jmap");
    sound();
    const after = db.exec<{ mailboxId: number; uid: number }>(
      "SELECT mailboxId, uid FROM memberships WHERE emailId = ? ORDER BY mailboxId",
      Number(id)
    );
    expect(after).toEqual(before);
  });

  test("invalid targets are refused and change nothing", () => {
    const { store, role, deliver, counter, sound } = setup();
    const id = deliver();
    const at = counter();
    expect(store.setMailboxes(id, [], "jmap")).toMatchObject({
      error: { _tag: "invalidProperties" },
    });
    expect(
      store.setMailboxes(id, [role("trash"), role("junk")], "jmap")
    ).toMatchObject({
      error: { _tag: "invalidProperties" },
    });
    expect(store.setMailboxes(id, ["999"], "jmap")).toMatchObject({
      error: { _tag: "notFound" },
    });
    expect(store.setMailboxes("999", [role("inbox")], "jmap")).toMatchObject({
      error: { _tag: "notFound" },
    });
    expect(counter()).toBe(at);
    sound();
  });

  test("a no-op move writes nothing", () => {
    const { store, role, deliver, counter } = setup();
    const id = deliver();
    const at = counter();
    expect(store.setMailboxes(id, [role("inbox")], "jmap").isOk()).toBe(true);
    expect(counter()).toBe(at);
  });

  test("$seen and $draft drive the unread counters", () => {
    const { store, role, deliver, sound } = setup();
    const id = deliver();
    const inbox = () =>
      store.listMailboxes().find((m) => m.id === role("inbox"));
    expect(inbox()).toMatchObject({
      totalEmails: 1,
      totalThreads: 1,
      unreadEmails: 1,
      unreadThreads: 1,
    });
    store.setKeywords(id, ["$seen"], [], "jmap");
    sound();
    expect(inbox()).toMatchObject({ unreadEmails: 0, unreadThreads: 0 });
    store.setKeywords(id, [], ["$seen"], "jmap");
    sound();
    store.setKeywords(id, ["$draft"], [], "jmap");
    sound();
    expect(inbox()).toMatchObject({ unreadEmails: 0, unreadThreads: 0 });
  });

  test("keywords are lowercased, validated and cannot be added and removed at once", () => {
    const { store, deliver } = setup();
    const id = deliver();
    expect(store.setKeywords(id, ["$Flagged"], [], "jmap").isOk()).toBe(true);
    expect(store.getEmail(id)?.keywords).toEqual(["$flagged"]);
    expect(store.setKeywords(id, ["bad keyword"], [], "jmap")).toMatchObject({
      error: { _tag: "invalidProperties" },
    });
    expect(store.setKeywords(id, ["a"], ["a"], "jmap")).toMatchObject({
      error: { _tag: "invalidProperties" },
    });
  });

  test("destroying an Email removes every Membership with Tombstones and releases the blob into grace", () => {
    const { store, deliver, db, clock, sound } = setup();
    const id = deliver({ blobHash: "h-destroy" });
    expect(store.destroyEmail(id).isOk()).toBe(true);
    sound();
    expect(store.getEmail(id)).toBeNull();
    expect(
      db.exec("SELECT * FROM tombstones WHERE emailId = ?", Number(id))
    ).toHaveLength(1);
    expect(
      db.exec(
        "SELECT refcount, deleteAfter FROM blobs WHERE hash = 'h-destroy'"
      )
    ).toEqual([{ deleteAfter: clock.now + 7 * 86_400_000, refcount: 0 }]);
  });
});

describe("Mailbox lifecycle", () => {
  test("role Mailboxes cannot be destroyed", () => {
    const { store, role } = setup();
    expect(store.destroyMailbox(role("inbox"), true)).toMatchObject({
      error: { _tag: "forbidden" },
    });
  });

  test("a Mailbox with children or Emails is refused unless asked to remove Emails", () => {
    const { store, role, deliver, sound, db } = setup();
    const parent = store.createMailbox("Parent");
    if (parent.isErr()) {
      throw parent.error;
    }
    sound();
    const child = store.createMailbox("Child", parent.value);
    if (child.isErr()) {
      throw child.error;
    }
    sound();
    expect(store.destroyMailbox(parent.value, true)).toMatchObject({
      error: { _tag: "mailboxHasChild" },
    });
    const id = deliver({}, [role("inbox"), child.value]);
    const only = deliver({ blobHash: "h-only" }, [child.value]);
    expect(store.destroyMailbox(child.value, false)).toMatchObject({
      error: { _tag: "mailboxHasEmail" },
    });
    expect(store.destroyMailbox(child.value, true).isOk()).toBe(true);
    sound();
    // RFC 8621 §2.5: an Email whose only Mailbox it was is destroyed; another keeps its others.
    expect(store.getEmail(id)?.mailboxIds).toEqual([role("inbox")]);
    expect(store.getEmail(only)).toBeNull();
    expect(
      db.exec(
        "SELECT * FROM tombstones WHERE mailboxId = ?",
        Number(child.value)
      )
    ).toHaveLength(2);
  });

  test("names are unique among siblings; uidValidity is the creating change id", () => {
    const { store, counter } = setup();
    const a = store.createMailbox("Work");
    if (a.isErr()) {
      throw a.error;
    }
    expect(
      store.listMailboxes().find((m) => m.id === a.value)?.uidValidity
    ).toBe(counter());
    expect(store.createMailbox("Work")).toMatchObject({
      error: { _tag: "alreadyExists", existingId: a.value },
    });
    expect(store.createMailbox("")).toMatchObject({
      error: { _tag: "invalidProperties" },
    });
    expect(store.updateMailbox(a.value, { name: "Play" }).isOk()).toBe(true);
    expect(store.createMailbox("Work").isOk()).toBe(true);
  });

  test("initialize is idempotent", () => {
    const { store, counter } = setup();
    const at = counter();
    store.initialize("account-1");
    expect(counter()).toBe(at);
    expect(store.listMailboxes().map((m) => m.role)).toEqual([
      "inbox",
      "drafts",
      "sent",
      "trash",
      "junk",
      "archive",
    ]);
  });
});

describe("updateEmail", () => {
  test("keywords and Mailboxes change in one transaction with one change id", () => {
    const { store, role, deliver, sound, counter, db } = setup();
    const id = deliver();
    const before = counter();
    expect(
      store
        .updateEmail(
          id,
          {
            addKeywords: ["$seen", "$flagged"],
            mailboxIds: [role("archive")],
          },
          "jmap"
        )
        .isOk()
    ).toBe(true);
    sound();
    expect(counter()).toBe(before + 1);
    const email = store.getEmail(id);
    expect(email?.keywords).toEqual(["$flagged", "$seen"]);
    expect(email?.mailboxIds).toEqual([role("archive")]);
    expect(
      db.exec(
        "SELECT count(*) AS n FROM tombstones WHERE emailId = ?",
        Number(id)
      )
    ).toEqual([{ n: 1 }]);
  });

  test("an invalid part refuses the whole update", () => {
    const { store, role, deliver, counter, sound } = setup();
    const id = deliver();
    const at = counter();
    expect(
      store.updateEmail(
        id,
        { addKeywords: ["$seen"], mailboxIds: ["999"] },
        "jmap"
      )
    ).toMatchObject({
      error: { _tag: "notFound" },
    });
    expect(
      store.updateEmail(
        id,
        {
          addKeywords: ["bad keyword"],
          mailboxIds: [role("archive")],
        },
        "jmap"
      )
    ).toMatchObject({ error: { _tag: "invalidProperties" } });
    expect(
      store.updateEmail(
        id,
        { mailboxIds: [role("trash"), role("junk")] },
        "jmap"
      )
    ).toMatchObject({
      error: { _tag: "invalidProperties" },
    });
    expect(counter()).toBe(at);
    expect(store.getEmail(id)?.keywords).toEqual([]);
    expect(store.getEmail(id)?.mailboxIds).toEqual([role("inbox")]);
    sound();
  });

  test("an update that changes nothing writes nothing", () => {
    const { store, role, deliver, counter } = setup();
    const id = deliver({}, [role("inbox")], ["$seen"]);
    const at = counter();
    expect(
      store
        .updateEmail(
          id,
          {
            addKeywords: ["$seen"],
            mailboxIds: [role("inbox")],
            removeKeywords: ["$flagged"],
          },
          "jmap"
        )
        .isOk()
    ).toBe(true);
    expect(counter()).toBe(at);
  });
});
