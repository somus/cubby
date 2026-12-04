import { Modified } from "@cubby/result";
// Per-User `$seen` writes and counts (ADR 0024): a User other than the owner sets their own row, and
// their counters follow it, while the shared Keyword, the Email's MODSEQ and every other User stay.
import { describe, expect, test } from "vitest";

import { setup } from "./helpers";
import type { Setup } from "./helpers";

/** A User's unread counters of a Mailbox: the Mailbox's plus their difference. */
const unread = (s: Setup, userId: string | null, mailboxId: string) =>
  s.db.exec<{ emails: number; threads: number }>(
    `SELECT mb.unreadEmails + coalesce(c.unreadEmails, 0) AS emails,
       mb.unreadThreads + coalesce(c.unreadThreads, 0) AS threads
     FROM mailboxes mb
       LEFT JOIN seen_viewers v ON v.userId = ? AND v.retired = 0
       LEFT JOIN seen_counts c ON c.viewerId = v.viewerId AND c.mailboxId = mb.id
     WHERE mb.id = ?`,
    userId,
    Number(mailboxId)
  )[0];

const rows = (s: Setup) =>
  s.db.exec(
    `SELECT v.userId, s.emailId, s.seen FROM user_seen s JOIN seen_viewers v ON v.viewerId = s.viewerId
     ORDER BY v.userId, s.emailId`
  );

const changesAfter = (s: Setup, changeId: number) =>
  s.db.exec<{
    type: string;
    objectId: string;
    op: string;
    subscriber: string | null;
  }>(
    "SELECT type, objectId, op, subscriber FROM (SELECT changeId, type, objectId, op, subscriber FROM changes UNION ALL SELECT changeId, type, objectId, op, subscriber FROM own_changes) WHERE changeId > ? ORDER BY type, objectId",
    changeId
  );

const updatedChange = (s: Setup, id: string) =>
  s.db.exec<{ updatedChange: number }>(
    "SELECT updatedChange FROM emails WHERE id = ?",
    Number(id)
  )[0]?.updatedChange;

describe("own $seen writes", () => {
  test("a User's $seen is their row: the shared Keyword, the Email's MODSEQ and the owner's counts stay", () => {
    const s = setup();
    const inbox = s.role("inbox");
    const id = s.deliver();
    const before = s.counter();
    const emailState = s.meta("state_Email");
    expect(s.store.setKeywords(id, ["$seen"], [], "jmap", "a").isOk()).toBe(
      true
    );
    s.sound();
    expect(rows(s)).toEqual([{ emailId: Number(id), seen: 1, userId: "a" }]);
    expect(
      s.db.exec("SELECT keyword FROM keywords WHERE emailId = ?", Number(id))
    ).toEqual([]);
    expect(updatedChange(s, id)).toBe(before);
    expect(s.meta("state_Email")).toBe(emailState);
    // One Change for "a" alone of the Email and of the Inbox, whose counts moved for them only.
    expect(changesAfter(s, before)).toEqual([
      { objectId: id, op: "updated", subscriber: "a", type: "Email" },
      { objectId: inbox, op: "updated", subscriber: "a", type: "Mailbox" },
    ]);
    expect(unread(s, null, inbox)).toEqual({ emails: 1, threads: 1 });
    expect(unread(s, "a", inbox)).toEqual({ emails: 0, threads: 0 });
    expect(unread(s, "b", inbox)).toEqual({ emails: 1, threads: 1 });
    expect(s.db.exec("SELECT subscriber, changeId FROM email_states")).toEqual([
      { changeId: s.counter(), subscriber: "a" },
    ]);
    // Setting it again changes nothing.
    const again = s.counter();
    s.store.setKeywords(id, ["$seen"], [], "jmap", "a");
    expect(s.counter()).toBe(again);
  });

  test("a row equal to the shared value stays, so a later shared change does not move that User", () => {
    const s = setup();
    const inbox = s.role("inbox");
    const id = s.deliver({}, [inbox], ["$seen"]);
    // The base says read; "a" keeps it unread, "b" says read explicitly.
    s.store.setKeywords(id, [], ["$seen"], "jmap", "a");
    s.sound();
    s.store.setKeywords(id, ["$seen"], [], "jmap", "b");
    s.sound();
    expect(rows(s)).toEqual([{ emailId: Number(id), seen: 0, userId: "a" }]);
    s.store.setKeywords(id, [], ["$seen"], "jmap", "b");
    s.sound();
    s.store.setKeywords(id, ["$seen"], [], "jmap", "b");
    s.sound();
    expect(rows(s)).toEqual([
      { emailId: Number(id), seen: 0, userId: "a" },
      { emailId: Number(id), seen: 1, userId: "b" },
    ]);
    // The owner flips the shared value: only Users without a row follow it.
    s.store.setKeywords(id, [], ["$seen"], "jmap");
    s.sound();
    expect(unread(s, null, inbox)).toEqual({ emails: 1, threads: 1 });
    expect(unread(s, "a", inbox)).toEqual({ emails: 1, threads: 1 });
    expect(unread(s, "b", inbox)).toEqual({ emails: 0, threads: 0 });
    expect(unread(s, "c", inbox)).toEqual({ emails: 1, threads: 1 });
    s.store.setKeywords(id, ["$seen"], [], "jmap");
    s.sound();
    expect(unread(s, "a", inbox)).toEqual({ emails: 1, threads: 1 });
    expect(unread(s, "b", inbox)).toEqual({ emails: 0, threads: 0 });
  });

  test("an update of $seen and another Keyword is one shared Change, with the row and the shared Keyword", () => {
    const s = setup();
    const id = s.deliver();
    const before = s.counter();
    s.store.updateEmail(
      id,
      { addKeywords: ["$seen", "$flagged"] },
      "jmap",
      "a"
    );
    s.sound();
    expect(rows(s)).toEqual([{ emailId: Number(id), seen: 1, userId: "a" }]);
    expect(
      s.db.exec("SELECT keyword FROM keywords WHERE emailId = ?", Number(id))
    ).toEqual([{ keyword: "$flagged" }]);
    expect(updatedChange(s, id)).toBe(s.counter());
    expect(changesAfter(s, before)).toEqual([
      { objectId: id, op: "updated", subscriber: null, type: "Email" },
      {
        objectId: s.role("inbox"),
        op: "updated",
        subscriber: "a",
        type: "Mailbox",
      },
    ]);
  });

  test("a draft never counts unread, whoever reads it", () => {
    const s = setup();
    const drafts = s.role("drafts");
    const id = s.deliver({}, [drafts], ["$draft"]);
    const before = s.counter();
    s.store.setKeywords(id, ["$seen"], [], "jmap", "a");
    s.sound();
    expect(unread(s, "a", drafts)).toEqual({ emails: 0, threads: 0 });
    // The Email changed for "a"; their counts did not.
    expect(changesAfter(s, before)).toEqual([
      { objectId: id, op: "updated", subscriber: "a", type: "Email" },
    ]);
  });

  test("counts follow a move, a destroy and the Thread's other Emails, and the rows go with their Email", () => {
    const s = setup();
    const inbox = s.role("inbox");
    const archive = s.role("archive");
    const first = s.deliver({ messageId: ["t1@x"], subject: "Topic" });
    const reply = s.deliver({
      inReplyTo: ["t1@x"],
      messageId: ["t2@x"],
      subject: "Re: Topic",
    });
    s.store.setKeywords(first, ["$seen"], [], "jmap", "a");
    s.sound();
    expect(unread(s, "a", inbox)).toEqual({ emails: 1, threads: 1 });
    s.store.setKeywords(reply, ["$seen"], [], "jmap", "a");
    s.sound();
    expect(unread(s, "a", inbox)).toEqual({ emails: 0, threads: 0 });
    expect(unread(s, null, inbox)).toEqual({ emails: 2, threads: 1 });

    // A new reply makes the Thread unread for "a" again.
    const late = s.deliver({
      inReplyTo: ["t2@x"],
      messageId: ["t3@x"],
      subject: "Re: Topic",
    });
    expect(unread(s, "a", inbox)).toEqual({ emails: 1, threads: 1 });

    s.store.setMailboxes(first, [archive], "jmap");
    s.sound();
    expect(unread(s, "a", archive)).toEqual({ emails: 0, threads: 0 });
    expect(unread(s, null, archive)).toEqual({ emails: 1, threads: 1 });

    s.store.destroyEmail(late);
    s.sound();
    expect(unread(s, "a", inbox)).toEqual({ emails: 0, threads: 0 });
    s.store.destroyEmail(reply);
    s.sound();
    expect(rows(s)).toEqual([{ emailId: Number(first), seen: 1, userId: "a" }]);
    expect(unread(s, "a", inbox)).toEqual({ emails: 0, threads: 0 });
  });

  test("one User's change leaves another's counts and rows alone", () => {
    const s = setup();
    const inbox = s.role("inbox");
    const id = s.deliver();
    s.store.setKeywords(id, ["$seen"], [], "jmap", "a");
    s.sound();
    const b = s.counter();
    s.store.setKeywords(id, ["$seen"], [], "jmap", "b");
    s.sound();
    expect(changesAfter(s, b).map((c) => c.subscriber)).toEqual(["b", "b"]);
    s.store.setKeywords(id, [], ["$seen"], "jmap", "a");
    s.sound();
    expect(unread(s, "a", inbox)).toEqual({ emails: 1, threads: 1 });
    expect(unread(s, "b", inbox)).toEqual({ emails: 0, threads: 0 });
  });

  test("a destroyed Mailbox takes its own counts with it", () => {
    const s = setup();
    const work = s.store.createMailbox("Work").unwrap();
    s.sound();
    const id = s.deliver({}, [work, s.role("inbox")]);
    s.store.setKeywords(id, ["$seen"], [], "jmap", "a");
    s.sound();
    s.store.destroyMailbox(work, true).unwrap();
    s.sound();
    expect(
      s.db.exec(
        "SELECT mailboxId FROM seen_counts WHERE mailboxId = ?",
        Number(work)
      )
    ).toEqual([]);
  });
});

describe("MODSEQ per User and unchangedSince", () => {
  test("an own change raises only that User's MODSEQ and their Mailboxes' highestChange", () => {
    const s = setup();
    const inbox = s.role("inbox");
    const work = s.store.createMailbox("Work").unwrap();
    s.sound();
    const id = s.deliver({}, [inbox, work]);
    const delivered = updatedChange(s, id) ?? 0;
    s.store.setKeywords(id, ["$seen"], [], "jmap", "a");
    s.sound();
    const own = s.counter();
    expect(
      s.db.exec(
        "SELECT mailboxId, highestChange FROM seen_counts ORDER BY mailboxId"
      )
    ).toEqual([
      { highestChange: own, mailboxId: Number(inbox) },
      { highestChange: own, mailboxId: Number(work) },
    ]);
    const update = (viewer: string | null, unchangedSince: number) =>
      s.store.updateEmail(
        id,
        { addKeywords: ["$flagged"], unchangedSince },
        "imap",
        viewer
      );
    // "a" sees MODSEQ `own`, everyone else the Email's.
    const refused = update("a", own - 1);
    // An error is iterable for Result.gen, so its fields are compared.
    expect(
      refused.isErr() &&
        Modified.is(refused.error) && {
          description: refused.error.description,
          modseq: refused.error.modseq,
        }
    ).toEqual({
      description: `Email ${id} changed at MODSEQ ${own}`,
      modseq: own,
    });
    expect(s.counter()).toBe(own);
    expect(update("b", delivered).isOk()).toBe(true);
    s.sound();
    // The shared change passed "a"'s own one; their MODSEQ is the Email's again.
    const shared = s.counter();
    expect(update("a", shared - 1).isErr()).toBe(true);
    expect(update("a", shared).isOk()).toBe(true);
    s.sound();
  });

  test("an unchanged update is still refused when the MODSEQ passed unchangedSince", () => {
    const s = setup();
    const id = s.deliver({}, [s.role("inbox")], ["$seen"]);
    const at = updatedChange(s, id) ?? 0;
    const result = s.store.updateEmail(
      id,
      { addKeywords: ["$seen"], unchangedSince: at - 1 },
      "imap"
    );
    expect(result.isErr() && result.error._tag).toBe("modified");
  });
});
