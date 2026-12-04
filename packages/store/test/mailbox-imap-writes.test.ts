// IMAP writes (ADR 0035): STORE by UID with `\Deleted` and per-message UNCHANGEDSINCE, EXPUNGE,
// COPY and MOVE within the Account, and APPEND's own Email, each one transaction the guard checks.
import { describe, expect, test } from "vitest";

import { imapAppendTarget } from "../src/imap/imap-write-store";
import type { FlagPatch, ImapViewer } from "../src/imap/mailbox-imap";
import { destroyBudget } from "../src/mail/destroy-budget";
import { MAX_KEYWORDS } from "../src/mail/email-store";
import { record } from "./fixtures";
import { DAY, position, setup } from "./helpers";
import type { Setup } from "./helpers";

const OWNER: ImapViewer = { kind: "owner" };
const user = (userId: string): ImapViewer => ({ kind: "user", userId });
const ALL = "lrswipkxte";
const READER = "lrs";
const ACCOUNT = "account-1";

const add = (keywords: string[], deleted = false): FlagPatch => ({
  deleted,
  keywords,
  mode: "add",
});

/** The Mailbox's message with `uid` as `viewer` FETCHes it. */
const fetch = (
  s: Setup,
  mailboxId: string,
  uid: number,
  viewer: ImapViewer = OWNER
) => s.store.fetchMeta(mailboxId, [uid], viewer)?.page[0];

const uidsOf = (s: Setup, mailboxId: string) => [
  ...(s.store.mailboxUids(mailboxId, OWNER)?.uids ?? []),
];

/** A sharee of the Inbox and the Archive with "lrs": reading and their own `\Seen` (ADR 0033). */
const sharee = (s: Setup): ImapViewer => ({
  access: {
    principalId: "p-s",
    shares: new Map([
      [`Mailbox:${s.role("inbox")}`, "lrs"],
      [`Mailbox:${s.role("archive")}`, "lrs"],
    ]),
    userId: "user-s",
  },
  kind: "sharee",
});

describe("updateByUids", () => {
  test("stores Keywords and \\Deleted, answering each message's flags and MODSEQ after", () => {
    const s = setup();
    const inbox = s.role("inbox");
    const id = s.deliver();
    s.deliver();
    const since = s.counter();
    const stored = s.store
      .updateByUids(inbox, [1, 9], add(["$flagged"], true), OWNER, ALL)
      .unwrap();
    s.sound();
    expect(stored.stored).toEqual([
      expect.objectContaining({
        deleted: true,
        keywords: ["$flagged"],
        modseq: s.counter(),
        uid: 1,
      }),
    ]);
    expect(stored.highestModseq).toBe(s.counter());
    expect(stored.from).toBeLessThan(stored.highestModseq);
    // `\Deleted` is the Membership's, never a Keyword, and moves the Email's MODSEQ for JMAP too.
    expect(s.store.getEmail(id)?.keywords).toEqual(["$flagged"]);
    expect(
      s.store.changesSince("Email", position(since)).unwrap().updated
    ).toEqual([id]);
    s.store
      .updateByUids(
        inbox,
        [1],
        { deleted: true, keywords: [], mode: "remove" },
        OWNER,
        ALL
      )
      .unwrap();
    s.sound();
    expect(fetch(s, inbox, 1)).toMatchObject({
      deleted: false,
      keywords: ["$flagged"],
      modseq: s.counter(),
    });
  });

  test("a User's \\Seen is their own; FLAGS replaces only what the letters write", () => {
    const s = setup();
    const inbox = s.role("inbox");
    s.deliver({}, [inbox], ["$flagged"]);
    s.store.updateByUids(inbox, [1], add(["$seen"]), user("a"), ALL).unwrap();
    s.sound();
    expect(fetch(s, inbox, 1, user("a"))?.keywords).toEqual([
      "$flagged",
      "$seen",
    ]);
    expect(fetch(s, inbox, 1)?.keywords).toEqual(["$flagged"]);
    // A reader's FLAGS (\Seen \Answered) writes their \Seen alone: $flagged and $answered need `w`.
    const replaced = s.store
      .updateByUids(
        inbox,
        [1],
        { deleted: true, keywords: ["$answered"], mode: "replace" },
        user("b"),
        READER
      )
      .unwrap();
    s.sound();
    expect(replaced.stored[0]).toMatchObject({
      deleted: false,
      keywords: ["$flagged"],
    });
    expect(
      s.store.updateByUids(
        inbox,
        [1],
        add(["$flagged"], true),
        user("b"),
        READER
      )
    ).toMatchObject({ error: { _tag: "forbidden" } });
    // A writer's FLAGS (\Seen) clears $flagged.
    s.store
      .updateByUids(
        inbox,
        [1],
        { deleted: false, keywords: ["$seen"], mode: "replace" },
        OWNER,
        ALL
      )
      .unwrap();
    s.sound();
    expect(fetch(s, inbox, 1)?.keywords).toEqual(["$seen"]);
  });

  test("UNCHANGEDSINCE is decided per message: the passing ones are stored, the others named", () => {
    const s = setup();
    const inbox = s.role("inbox");
    s.deliver();
    const later = s.deliver();
    const known = s.store.mailboxUids(inbox, OWNER)?.highestModseq ?? 0;
    s.store.setKeywords(later, ["$answered"], [], "jmap").unwrap();
    s.sound();
    const stored = s.store
      .updateByUids(inbox, [1, 2], add(["$flagged"]), OWNER, ALL, known)
      .unwrap();
    s.sound();
    expect(stored.modified).toEqual([2]);
    expect(stored.stored.map((m) => [m.uid, m.keywords])).toEqual([
      [1, ["$flagged"]],
    ]);
    expect(fetch(s, inbox, 2)?.keywords).toEqual(["$answered"]);
  });

  test("a message the Keyword cap would pass is left alone and named", () => {
    const s = setup();
    const inbox = s.role("inbox");
    const full = Array.from({ length: MAX_KEYWORDS - 1 }, (_, i) => `k${i}`);
    s.deliver({}, [inbox], full);
    s.deliver();
    const stored = s.store
      .updateByUids(inbox, [1, 2], add(["extra"]), OWNER, ALL)
      .unwrap();
    s.sound();
    expect(stored.limited).toEqual([1]);
    expect(stored.stored.map((m) => m.uid)).toEqual([2]);
  });
});

describe("expunge", () => {
  test("removes the \\Deleted Memberships; an Email in no other Mailbox is destroyed", () => {
    const s = setup();
    const inbox = s.role("inbox");
    const alone = s.deliver();
    const labelled = s.deliver({}, [inbox, s.role("archive")]);
    s.deliver();
    s.store.updateByUids(inbox, [1, 2, 3], add([], true), OWNER, ALL).unwrap();
    s.sound();
    // STATUS DELETED counts them, only when asked.
    const archive = s.role("archive");
    const states = s.store.mailboxStates([inbox, archive], OWNER, true);
    expect(states.get(inbox)?.deleted).toBe(3);
    expect(states.get(archive)?.deleted).toBe(0);
    expect(s.store.mailboxStates([inbox], OWNER).get(inbox)?.deleted).toBe(
      undefined
    );
    // STATUS DELETED-STORAGE: their octets, only when asked.
    const sizes = s.db
      .exec<{ size: number }>(
        "SELECT e.size FROM memberships m JOIN emails e ON e.id = m.emailId WHERE m.mailboxId = ? AND m.deleted = 1",
        Number(inbox)
      )
      .reduce((sum, row) => sum + row.size, 0);
    const storage = s.store.mailboxStates([inbox, archive], OWNER, false, true);
    expect(storage.get(inbox)?.deletedSize).toBe(sizes);
    expect(storage.get(archive)?.deletedSize).toBe(0);
    expect(storage.get(inbox)?.deleted).toBe(undefined);
    expect(s.store.expunge(inbox, [1, 2], OWNER, READER)).toMatchObject({
      error: { _tag: "forbidden" },
    });
    const since = s.counter();
    const before = s.store.mailboxStates([inbox], OWNER).get(inbox);
    const expunged = s.store.expunge(inbox, [1, 2], OWNER, ALL).unwrap();
    s.sound();
    expect(expunged.expunged).toEqual([1, 2]);
    // The HIGHESTMODSEQ before the write, beside the one after it.
    expect(expunged.from).toBe(before?.highestModseq);
    expect(expunged.highestModseq).toBeGreaterThan(expunged.from);
    expect(uidsOf(s, inbox)).toEqual([3]);
    const changes = s.store.changesSince("Email", position(since)).unwrap();
    expect(changes.destroyed).toEqual([alone]);
    expect(changes.updated).toEqual([labelled]);
    expect(s.store.getEmail(labelled)?.mailboxIds).toEqual([s.role("archive")]);
    // EXPUNGE takes the rest still marked.
    expect(s.store.expunge(inbox, null, OWNER, ALL).unwrap().expunged).toEqual([
      3,
    ]);
    s.sound();
  });
});

describe("copyByUids and moveByUids", () => {
  test("COPY adds a Membership of the same Email with a new UID, or reports the one it holds", () => {
    const s = setup();
    const inbox = s.role("inbox");
    const archive = s.role("archive");
    const id = s.deliver({}, [inbox], ["$flagged"]);
    const both = s.deliver({}, [inbox, archive]);
    const target = { accountId: ACCOUNT, mailboxId: archive };
    const letters = { source: ALL, target: ALL };
    const copied = s.store
      .copyByUids(inbox, [1, 2, 7], target, OWNER, letters)
      .unwrap();
    s.sound();
    expect(copied).toMatchObject({
      expunged: [],
      source: [1, 2],
      target: [2, 1],
    });
    expect(s.store.getEmail(id)?.mailboxIds.toSorted()).toEqual(
      [inbox, archive].toSorted()
    );
    expect(s.store.getEmail(both)?.mailboxIds).toHaveLength(2);
    // The copy shares the original's Keywords.
    s.store.updateByUids(archive, [2], add(["$answered"]), OWNER, ALL).unwrap();
    expect(fetch(s, inbox, 1)?.keywords).toEqual(["$answered", "$flagged"]);
    s.sound();
  });

  test("a COPY onto a \\Deleted Membership clears it, so the next EXPUNGE keeps the copy", () => {
    const s = setup();
    const inbox = s.role("inbox");
    const archive = s.role("archive");
    s.deliver({}, [inbox, archive]);
    s.store.updateByUids(archive, [1], add([], true), OWNER, ALL).unwrap();
    s.sound();
    const before = fetch(s, archive, 1)?.modseq ?? 0;
    const copied = s.store
      .copyByUids(
        inbox,
        [1],
        { accountId: ACCOUNT, mailboxId: archive },
        OWNER,
        { source: ALL, target: ALL }
      )
      .unwrap();
    s.sound();
    expect(copied.target).toEqual([1]);
    expect(fetch(s, archive, 1)).toMatchObject({ deleted: false });
    expect(fetch(s, archive, 1)?.modseq).toBeGreaterThan(before);
    expect(
      s.store.expunge(archive, null, OWNER, ALL).unwrap().expunged
    ).toEqual([]);
  });

  test("COPY into Trash leaves that one Mailbox; out of Trash leaves Trash", () => {
    const s = setup();
    const inbox = s.role("inbox");
    const trash = s.role("trash");
    const id = s.deliver();
    const letters = { source: ALL, target: ALL };
    const into = s.store
      .copyByUids(
        inbox,
        [1],
        { accountId: ACCOUNT, mailboxId: trash },
        OWNER,
        letters
      )
      .unwrap();
    s.sound();
    expect(into.expunged).toEqual([1]);
    expect(s.store.getEmail(id)?.mailboxIds).toEqual([trash]);
    const out = s.store
      .copyByUids(
        trash,
        [1],
        { accountId: ACCOUNT, mailboxId: inbox },
        OWNER,
        letters
      )
      .unwrap();
    s.sound();
    expect(out).toMatchObject({ expunged: [1], target: [2] });
    expect(s.store.getEmail(id)?.mailboxIds).toEqual([inbox]);
  });

  test("MOVE leaves a Tombstone in the source and maps each UID for COPYUID", () => {
    const s = setup();
    const inbox = s.role("inbox");
    const archive = s.role("archive");
    s.deliver();
    s.deliver();
    const letters = { source: ALL, target: ALL };
    const target = { accountId: ACCOUNT, mailboxId: archive };
    expect(
      s.store.moveByUids(inbox, [1], target, OWNER, {
        source: "lrsi",
        target: ALL,
      })
    ).toMatchObject({ error: { _tag: "forbidden" } });
    const known = s.store.mailboxUids(inbox, OWNER);
    const moved = s.store
      .moveByUids(inbox, [1, 2], target, OWNER, letters)
      .unwrap();
    s.sound();
    // The source's state after the MOVE, from the same transaction.
    expect(moved.sourceState).toEqual(
      s.store.mailboxStates([inbox], OWNER).get(inbox)
    );
    expect(moved.sourceState).toMatchObject({
      highestModseq: s.counter(),
      messages: 0,
    });
    expect(moved).toMatchObject({
      expunged: [1, 2],
      source: [1, 2],
      target: [1, 2],
    });
    expect(
      s.store.mailboxDelta(
        inbox,
        OWNER,
        known?.highestModseq ?? 0,
        known?.uidNext ?? 0
      )?.vanished
    ).toEqual([1, 2]);
    expect(
      s.store.moveByUids(
        inbox,
        [1],
        { accountId: "elsewhere", mailboxId: archive },
        OWNER,
        letters
      )
    ).toMatchObject({ error: { _tag: "cannot" } });
  });
});

describe("appendIn", () => {
  test("always a new Email with a fresh UID and exactly the flags asked, even for stored bytes", () => {
    const s = setup();
    const drafts = s.role("drafts");
    const first = s.deliver({ blobHash: "draft-bytes" }, [drafts], ["$seen"]);
    const appended = s.store
      .appendIn(
        record({ blobHash: "draft-bytes" }),
        drafts,
        { deleted: true, keywords: ["$draft", "$flagged"] },
        OWNER,
        ALL
      )
      .unwrap();
    s.sound();
    expect(appended.uid).toBe(2);
    expect(appended.emailId).not.toBe(first);
    expect(fetch(s, drafts, 2)).toMatchObject({
      deleted: true,
      keywords: ["$draft", "$flagged"],
    });
    expect(fetch(s, drafts, 1)?.keywords).toEqual(["$seen"]);
    expect(
      s.db.exec("SELECT refcount FROM blobs WHERE hash = 'draft-bytes'")
    ).toEqual([{ refcount: 2 }]);
    expect(
      s.store.appendIn(
        record(),
        drafts,
        { deleted: false, keywords: [] },
        OWNER,
        READER
      )
    ).toMatchObject({ error: { _tag: "forbidden" } });
  });

  test("the draft save, APPEND new, STORE \\Deleted old, UID EXPUNGE old, keeps the new draft", () => {
    for (const bytes of ["same", "changed"]) {
      const s = setup();
      const drafts = s.role("drafts");
      const old = s.store
        .appendIn(
          record({ blobHash: "draft-1" }),
          drafts,
          { deleted: false, keywords: ["$draft", "$seen"] },
          OWNER,
          ALL
        )
        .unwrap();
      s.sound();
      const saved = s.store
        .appendIn(
          record({ blobHash: bytes === "same" ? "draft-1" : "draft-2" }),
          drafts,
          { deleted: false, keywords: ["$draft", "$seen"] },
          OWNER,
          ALL
        )
        .unwrap();
      s.sound();
      expect(saved.uid).toBe(old.uid + 1);
      s.store
        .updateByUids(drafts, [old.uid], add([], true), OWNER, ALL)
        .unwrap();
      s.sound();
      expect(
        s.store.expunge(drafts, [old.uid], OWNER, ALL).unwrap().expunged
      ).toEqual([old.uid]);
      s.sound();
      expect(uidsOf(s, drafts)).toEqual([saved.uid]);
      expect(s.store.getEmail(old.emailId)).toBeNull();
      expect(fetch(s, drafts, saved.uid)).toMatchObject({
        deleted: false,
        emailId: saved.emailId,
        keywords: ["$draft", "$seen"],
      });
      expect(
        s.db.exec("SELECT refcount FROM blobs WHERE hash = 'draft-1'")
      ).toEqual([{ refcount: bytes === "same" ? 1 : 0 }]);
    }
  });
});

describe("cross-Account COPY and MOVE (ADR 0040)", () => {
  const kept = { emailId: "Esource_7", threadId: "Tsource_3" };
  const copyOf = (blobHash: string, withRecord = true) => ({
    blobHash,
    keywords: [],
    objectIds: kept,
    record: withRecord ? record({ blobHash }) : null,
  });

  test("appendCopies makes new Emails with fresh UIDs, the source's ids for IMAP and the Keywords the letters write", () => {
    const s = setup();
    const inbox = s.role("inbox");
    const held = s.deliver({ blobHash: "held" });
    const copied = s.store
      .appendCopies(
        [
          {
            blobHash: "held",
            keywords: ["$flagged", "$seen"],
            objectIds: kept,
            record: record({ blobHash: "held" }),
          },
          {
            blobHash: "new",
            keywords: [],
            objectIds: { emailId: "Esource_8", threadId: "Tsource_8" },
            record: record({ blobHash: "new" }),
          },
        ],
        inbox,
        user("b"),
        "lrsi"
      )
      .unwrap();
    s.sound();
    expect(copied.uids).toEqual([2, 3]);
    const copy = fetch(s, inbox, 2, OWNER);
    // A new Email even for bytes the Account holds; `$flagged` needs `w`, which `lrsi` lacks.
    expect(copy?.emailId).not.toBe(held);
    expect(copy?.objectIds).toEqual(kept);
    expect(copy?.keywords).toEqual(["$seen"]);
    expect(fetch(s, inbox, 1)?.objectIds).toBeUndefined();
    // JMAP keeps its own ids.
    expect(s.store.getEmail(copy?.emailId ?? "")?.id).toBe(copy?.emailId);
    expect(
      s.store
        .mailboxSearch(
          inbox,
          OWNER,
          { id: null, kind: "emailId", objectId: "Esource_7" },
          { headerValues: () => [] }
        )
        .unwrap().uids
    ).toEqual([2]);
    expect(
      s.store.appendCopies(
        [
          {
            blobHash: record().blobHash,
            keywords: [],
            objectIds: kept,
            record: record(),
          },
        ],
        inbox,
        OWNER,
        READER
      )
    ).toMatchObject({ error: { _tag: "forbidden" } });
  });

  test("expunge with moved removes the listed UIDs, \\Deleted or not, and needs t", () => {
    const s = setup();
    const inbox = s.role("inbox");
    const archive = s.role("archive");
    const gone = s.deliver();
    const kept2 = s.deliver({}, [inbox, archive]);
    expect(s.store.expunge(inbox, [1, 2], OWNER, "lre", true)).toMatchObject({
      error: { _tag: "forbidden" },
    });
    const removed = s.store.expunge(inbox, [1, 2], OWNER, ALL, true).unwrap();
    s.sound();
    expect(removed.expunged).toEqual([1, 2]);
    expect(removed.gone).toEqual([]);
    expect(s.store.getEmail(gone)).toBeNull();
    expect(s.store.getEmail(kept2)?.mailboxIds).toEqual([archive]);
    // Tried again, as after an answer lost: nothing left to remove, and each UID is gone.
    const again = s.store.expunge(inbox, [2, 1], OWNER, ALL, true).unwrap();
    expect(again).toMatchObject({ expunged: [], gone: [1, 2] });
  });

  test("an expunge stops where its destroy budget is spent and names the next UID", () => {
    const s = setup();
    const inbox = s.role("inbox");
    const archive = s.role("archive");
    for (let i = 0; i < 4; i += 1) {
      s.deliver();
    }
    // In another Mailbox too, so its removal destroys nothing and costs no budget.
    s.deliver({}, [inbox, archive]);
    s.store
      .updateByUids(inbox, [1, 2, 3, 4, 5], add([], true), OWNER, ALL)
      .unwrap();
    s.sound();
    const first = s.store
      .expunge(inbox, [5, 4, 3, 2, 1], OWNER, ALL, false, destroyBudget(3))
      .unwrap();
    s.sound();
    expect(first).toMatchObject({ expunged: [1, 2, 3], next: 4 });
    const rest = s.store
      .expunge(inbox, null, OWNER, ALL, false, destroyBudget(2))
      .unwrap();
    expect(rest.expunged).toEqual([4, 5]);
    expect(rest.next).toBeUndefined();
    s.sound();
    // A MOVE's source removal answers as gone only the UIDs it reached.
    for (let i = 0; i < 4; i += 1) {
      s.deliver();
    }
    const moved = s.store
      .expunge(inbox, [6, 7, 8, 9, 1], OWNER, ALL, true, destroyBudget(3))
      .unwrap();
    s.sound();
    expect(moved).toMatchObject({ expunged: [6, 7, 8], gone: [1], next: 9 });
  });

  test("a repeated copy answers the live copy of the same kept EMAILID and bytes, \\Deleted cleared", () => {
    const s = setup();
    const inbox = s.role("inbox");
    const first = s.store
      .appendCopies([copyOf("bytes")], inbox, OWNER, ALL)
      .unwrap();
    s.sound();
    s.store.updateByUids(inbox, first.uids, add([], true), OWNER, ALL).unwrap();
    s.sound();
    expect(s.store.copiesHeld(inbox, OWNER, ALL, [copyOf("bytes")])).toEqual(
      expect.objectContaining({ value: first.uids })
    );
    // Without a record, as the caller sends one it found held; twice in one call, one copy.
    const again = s.store
      .appendCopies(
        [copyOf("bytes", false), copyOf("bytes")],
        inbox,
        OWNER,
        ALL
      )
      .unwrap();
    s.sound();
    expect(again.uids).toEqual([first.uids[0], first.uids[0]]);
    expect(fetch(s, inbox, first.uids[0] ?? 0)?.deleted).toBe(false);
    expect(uidsOf(s, inbox)).toEqual(first.uids);
    // Other bytes under the same id are another message; a held copy gone stops the run there.
    const other = s.store
      .appendCopies(
        [copyOf("other"), copyOf("missing", false), copyOf("later")],
        inbox,
        OWNER,
        ALL
      )
      .unwrap();
    s.sound();
    expect(other.uids).toEqual([2]);
    expect(
      s.store.copiesHeld(inbox, OWNER, READER, [copyOf("bytes")])
    ).toMatchObject({ error: { _tag: "forbidden" } });
    expect(s.store.copiesHeld("999", OWNER, ALL, [])).toMatchObject({
      error: { _tag: "notFound" },
    });
  });
});

describe("rights", () => {
  test("a sharee writes only their own \\Seen, whatever letters the caller passes", () => {
    const s = setup();
    const inbox = s.role("inbox");
    s.deliver();
    const viewer = sharee(s);
    expect(
      s.store.updateByUids(inbox, [1], add(["$flagged"], true), viewer, ALL)
    ).toMatchObject({ error: { _tag: "forbidden" } });
    const since = s.counter();
    const stored = s.store
      .updateByUids(inbox, [1], add(["$seen", "$flagged"], true), viewer, ALL)
      .unwrap();
    s.sound();
    expect(stored.stored[0]).toMatchObject({
      deleted: false,
      keywords: ["$seen"],
    });
    expect(fetch(s, inbox, 1)?.keywords).toEqual([]);
    expect(
      s.store.changesSince("Email", position(since)).unwrap().updated
    ).toEqual([]);
  });

  test("a sharee and a reader can neither EXPUNGE, COPY, MOVE nor APPEND", () => {
    const s = setup();
    const inbox = s.role("inbox");
    const archive = s.role("archive");
    s.deliver();
    s.store.updateByUids(inbox, [1], add([], true), OWNER, ALL).unwrap();
    s.sound();
    const target = { accountId: ACCOUNT, mailboxId: archive };
    const refused = { error: { _tag: "forbidden" } };
    for (const [viewer, letters] of [
      [sharee(s), ALL],
      [user("b"), READER],
    ] as const) {
      const both = { source: letters, target: letters };
      expect(s.store.expunge(inbox, null, viewer, letters)).toMatchObject(
        refused
      );
      expect(
        s.store.copyByUids(inbox, [1], target, viewer, both)
      ).toMatchObject(refused);
      expect(
        s.store.moveByUids(inbox, [1], target, viewer, both)
      ).toMatchObject(refused);
      expect(
        s.store.appendIn(
          record({ blobHash: "appended" }),
          inbox,
          { deleted: false, keywords: [] },
          viewer,
          letters
        )
      ).toMatchObject(refused);
    }
    expect(uidsOf(s, inbox)).toEqual([1]);
    expect(uidsOf(s, archive)).toEqual([]);
    s.sound();
  });
});

/**
 * A sharee holding `letters` on each of `mailboxIds` (ADR 0057), with their shares read as the
 * Account reads them (`shareAccess`, which drops `i` on Trash and Junk).
 */
const shareeOf = (
  s: Setup,
  shares: readonly [mailboxId: string, letters: string][]
): ImapViewer => {
  for (const [mailboxId, letters] of shares) {
    s.store
      .setMailboxShares(mailboxId, [{ letters, principalId: "p-s" }], {
        actor: {
          credential: null,
          principalId: ACCOUNT,
          role: "admin",
          userId: "user-owner",
        },
        targets: new Map([["p-s", { userId: "user-s" }]]),
      })
      .unwrap();
    s.sound();
  }
  return { access: s.store.shareAccess("p-s", "user-s"), kind: "sharee" };
};

/** The Mailboxes an Email is in, by id. */
const mailboxesOf = (s: Setup, emailId: string) =>
  s.store.getEmail(emailId)?.mailboxIds.toSorted();

describe("adding and removing through a Mailbox share (ADR 0057 slice 3)", () => {
  test("STORE \\Deleted needs t, EXPUNGE e, and EXPUNGE leaves the Memberships the sharee cannot see", () => {
    const s = setup();
    const inbox = s.role("inbox");
    const hidden = s.store.createMailbox("Hidden").unwrap();
    s.sound();
    const both = s.deliver({}, [inbox, hidden]);
    const alone = s.deliver({}, [inbox]);
    const reads = shareeOf(s, [[inbox, "lrs"]]);
    expect(
      s.store.updateByUids(inbox, [1, 2], add([], true), reads, ALL)
    ).toMatchObject({ error: { _tag: "forbidden" } });
    expect(s.store.expunge(inbox, null, reads, ALL)).toMatchObject({
      error: { _tag: "forbidden" },
    });
    const removes = shareeOf(s, [[inbox, "lrste"]]);
    s.store.updateByUids(inbox, [1, 2], add([], true), removes, ALL).unwrap();
    s.sound();
    const since = s.counter();
    const expunged = s.store.expunge(inbox, null, removes, ALL).unwrap();
    s.sound();
    expect(expunged.expunged).toEqual([1, 2]);
    // The hidden Membership stays, with the Email; the one with none left is destroyed (D3).
    expect(mailboxesOf(s, both)).toEqual([hidden]);
    expect(s.store.getEmail(alone)).toBeNull();
    expect(
      s.db.exec(
        "SELECT mailboxId FROM tombstones WHERE emailId = ? AND changeId > ?",
        Number(both),
        since
      )
    ).toEqual([{ mailboxId: Number(inbox) }]);
  });

  test("COPY needs i on the target, MOVE t e on the source too, and the hidden Membership stays", () => {
    const s = setup();
    const inbox = s.role("inbox");
    const archive = s.role("archive");
    const hidden = s.store.createMailbox("Hidden").unwrap();
    s.sound();
    const id = s.deliver({}, [inbox, hidden]);
    const target = { accountId: ACCOUNT, mailboxId: archive };
    const adds = shareeOf(s, [
      [inbox, "lrs"],
      [archive, "lrsi"],
    ]);
    const both = { source: ALL, target: ALL };
    expect(s.store.moveByUids(inbox, [1], target, adds, both)).toMatchObject({
      error: { _tag: "forbidden" },
    });
    s.store.copyByUids(inbox, [1], target, adds, both).unwrap();
    s.sound();
    expect(mailboxesOf(s, id)).toEqual([inbox, archive, hidden].toSorted());
    const moves = shareeOf(s, [
      [inbox, "lrsite"],
      [archive, "lrsi"],
    ]);
    // Already in the Archive: the MOVE takes it out of the Inbox only.
    s.store.moveByUids(inbox, [1], target, moves, both).unwrap();
    s.sound();
    expect(mailboxesOf(s, id)).toEqual([archive, hidden].toSorted());
    // A hidden target is not found, as one that does not exist.
    expect(
      s.store.copyByUids(
        archive,
        [1],
        { accountId: ACCOUNT, mailboxId: hidden },
        moves,
        both
      )
    ).toMatchObject({ error: { _tag: "notFound" } });
  });

  test("a COPY onto a \\Deleted Membership clears it only with t on the target (W3)", () => {
    const s = setup();
    const inbox = s.role("inbox");
    const archive = s.role("archive");
    s.sound();
    const id = s.deliver({}, [inbox, archive]);
    s.store.updateByUids(archive, [1], add([], true), OWNER, ALL).unwrap();
    s.sound();
    const target = { accountId: ACCOUNT, mailboxId: archive };
    const both = { source: ALL, target: ALL };
    const adds = shareeOf(s, [
      [inbox, "lrs"],
      [archive, "lrsi"],
    ]);
    s.store.copyByUids(inbox, [1], target, adds, both).unwrap();
    s.sound();
    expect(fetch(s, archive, 1)?.deleted).toBe(true);
    const clears = shareeOf(s, [[archive, "lrsite"]]);
    s.store.copyByUids(inbox, [1], target, clears, both).unwrap();
    s.sound();
    expect(fetch(s, archive, 1)?.deleted).toBe(false);
    expect(mailboxesOf(s, id)).toEqual([inbox, archive].toSorted());
  });

  test("a MOVE onto a \\Deleted Membership clears it only with t on the target (W3)", () => {
    const s = setup();
    const inbox = s.role("inbox");
    const archive = s.role("archive");
    const other = s.store.createMailbox("Other").unwrap();
    s.sound();
    const first = s.deliver({}, [inbox, archive]);
    const second = s.deliver({}, [other, archive]);
    s.store.updateByUids(archive, [1, 2], add([], true), OWNER, ALL).unwrap();
    s.sound();
    const target = { accountId: ACCOUNT, mailboxId: archive };
    const both = { source: ALL, target: ALL };
    const adds = shareeOf(s, [
      [inbox, "lrsite"],
      [archive, "lrsi"],
    ]);
    s.store.moveByUids(inbox, [1], target, adds, both).unwrap();
    s.sound();
    expect(mailboxesOf(s, first)).toEqual([archive]);
    expect(fetch(s, archive, 1)?.deleted).toBe(true);
    const clears = shareeOf(s, [
      [other, "lrsite"],
      [archive, "lrsite"],
    ]);
    s.store.moveByUids(other, [1], target, clears, both).unwrap();
    s.sound();
    expect(mailboxesOf(s, second)).toEqual([archive]);
    expect(fetch(s, archive, 2)?.deleted).toBe(false);
  });

  test("no share gives i on Trash or Junk (D2); a COPY out of them needs t e there", () => {
    const s = setup();
    const inbox = s.role("inbox");
    const trash = s.role("trash");
    const hidden = s.store.createMailbox("Hidden").unwrap();
    s.sound();
    s.deliver({}, [inbox, hidden]);
    const trashed = s.deliver({}, [trash]);
    const viewer = shareeOf(s, [
      [inbox, "lrsite"],
      [trash, "lrsi"],
    ]);
    const rights = new Map(
      s.store.imapMailboxes(viewer, ALL).map((m) => [m.id, m.rights])
    );
    expect(rights.get(trash)).toBe("lrs");
    expect(rights.get(inbox)).toBe("lrsite");
    const both = { source: ALL, target: ALL };
    const toTrash = { accountId: ACCOUNT, mailboxId: trash };
    for (const write of [
      s.store.copyByUids(inbox, [1], toTrash, viewer, both),
      s.store.moveByUids(inbox, [1], toTrash, viewer, both),
    ]) {
      expect(write).toMatchObject({ error: { _tag: "forbidden" } });
    }
    // Out of Trash into the Inbox takes it out of Trash (M5): a removal there.
    const toInbox = { accountId: ACCOUNT, mailboxId: inbox };
    expect(s.store.copyByUids(trash, [1], toInbox, viewer, both)).toMatchObject(
      { error: { _tag: "forbidden" } }
    );
    expect(mailboxesOf(s, trashed)).toEqual([trash]);
    const removes = shareeOf(s, [[trash, "lrsite"]]);
    s.store.copyByUids(trash, [1], toInbox, removes, both).unwrap();
    s.sound();
    expect(mailboxesOf(s, trashed)).toEqual([inbox]);
  });

  test("the Account's APPEND check answers as appendIn: a Mailbox unshared since is not found, one without i forbidden", () => {
    const s = setup();
    const inbox = s.role("inbox");
    const archive = s.role("archive");
    const viewer = shareeOf(s, [
      [inbox, "lrsi"],
      [archive, "lrs"],
    ]);
    const append = (mailboxId: string, as: ImapViewer) =>
      s.store.appendIn(
        record({ blobHash: `checked-${mailboxId}` }),
        mailboxId,
        { deleted: false, keywords: [] },
        as,
        ALL
      );
    expect(imapAppendTarget(inbox, viewer, ALL).isOk()).toBe(true);
    expect(imapAppendTarget(archive, viewer, ALL)).toMatchObject({
      error: { _tag: "forbidden" },
    });
    expect(append(archive, viewer)).toMatchObject({
      error: { _tag: "forbidden" },
    });
    // The share revoked after the session resolved the Mailbox: both answer it as nonexistent.
    const revoked: ImapViewer = {
      access: { principalId: "p-s", shares: new Map(), userId: "user-s" },
      kind: "sharee",
    };
    for (const answer of [
      imapAppendTarget(inbox, revoked, ALL),
      append(inbox, revoked),
    ]) {
      expect(answer).toMatchObject({ error: { _tag: "notFound" } });
    }
  });

  test("a sharee's APPEND threads over the mail they see: by visible Message-IDs alone, so a hidden Email's Message-ID or subject gives a new Thread (R12)", () => {
    const s = setup();
    const inbox = s.role("inbox");
    const hidden = s.store.createMailbox("Hidden").unwrap();
    s.sound();
    const viewer = shareeOf(s, [[inbox, "lrsi"]]);
    const secret = s.deliver({ messageId: ["s1@corp"], subject: "Layoffs" }, [
      hidden,
    ]);
    const shown = s.deliver({ messageId: ["w1@corp"], subject: "Weekly" }, [
      inbox,
    ]);
    const threadOf = (id: string) => s.store.getEmail(id)?.threadId;
    const append = (
      as: ImapViewer,
      overrides: Parameters<typeof record>[0]
    ) => {
      const appended = s.store
        .appendIn(
          record({ blobHash: `thread-${String(s.counter())}`, ...overrides }),
          inbox,
          { deleted: false, keywords: [] },
          as,
          ALL
        )
        .unwrap();
      s.sound();
      return appended.threadId;
    };
    const reply = { inReplyTo: ["s1@corp"], subject: "Re: Layoffs" };
    expect(append(viewer, reply)).not.toBe(threadOf(secret));
    expect(append(viewer, { subject: "Layoffs" })).not.toBe(threadOf(secret));
    expect(
      append(viewer, { inReplyTo: ["w1@corp"], subject: "Re: Weekly" })
    ).toBe(threadOf(shown));
    // A visible Email's subject and sender alone thread nothing for them.
    expect(append(viewer, { subject: "Weekly" })).not.toBe(threadOf(shown));
    // The owner's APPEND of the same reply joins the hidden Email's Thread.
    expect(append(OWNER, reply)).toBe(threadOf(secret));
  });

  test("a share's i appends (slice 5), \\Seen the caller's own and shared flags only with w, but copies nothing in from another Account", () => {
    const s = setup();
    const inbox = s.role("inbox");
    const archive = s.role("archive");
    const trash = s.role("trash");
    const hidden = s.store.createMailbox("Hidden").unwrap();
    s.sound();
    const viewer = shareeOf(s, [
      [inbox, "lrsite"],
      [archive, "lrswi"],
      [trash, "lrsite"],
    ]);
    const reader: ImapViewer = {
      access: s.store.shareAccess("p-s", "user-s"),
      kind: "user",
      userId: "user-s",
    };
    const flags = { deleted: true, keywords: ["$seen", "$flagged"] };
    const append = (mailboxId: string, as: ImapViewer, letters: string) => {
      const appended = s.store.appendIn(
        record({ blobHash: `appended-${mailboxId}-${as.kind}` }),
        mailboxId,
        flags,
        as,
        letters
      );
      s.sound();
      return appended;
    };
    const intoInbox = append(inbox, viewer, ALL).unwrap();
    const intoArchive = append(archive, viewer, ALL).unwrap();
    const byReader = append(archive, reader, READER).unwrap();
    // `\Seen` is theirs, never the owner's; `$flagged` needs w, `\Deleted` t.
    expect(s.store.getEmail(intoInbox.emailId)?.keywords).toEqual([]);
    expect(fetch(s, inbox, intoInbox.uid, viewer)).toMatchObject({
      deleted: true,
      keywords: ["$seen"],
    });
    for (const { emailId, uid } of [intoArchive, byReader]) {
      expect(s.store.getEmail(emailId)?.keywords).toEqual(["$flagged"]);
      expect(fetch(s, archive, uid, viewer)).toMatchObject({
        deleted: false,
        keywords: ["$flagged", "$seen"],
      });
    }
    // Never Trash (D2), and a Mailbox they do not see does not exist.
    expect(append(trash, viewer, ALL)).toMatchObject({
      error: { _tag: "forbidden" },
    });
    expect(append(hidden, viewer, ALL)).toMatchObject({
      error: { _tag: "notFound" },
    });
    const copy = {
      blobHash: "new",
      objectIds: { emailId: "Esource_8", threadId: "Tsource_8" },
    };
    for (const [as, letters] of [
      [viewer, ALL],
      [reader, READER],
    ] as const) {
      expect(s.store.copiesHeld(inbox, as, letters, [copy])).toMatchObject({
        error: { _tag: "forbidden" },
      });
    }
    expect(uidsOf(s, trash)).toEqual([]);
  });
});

const GRACE = 7 * DAY;

/** One pass of the blob delete job at `now`, each due blob's object deleted. */
const blobJob = (s: Setup, now: number) => {
  // A pass's first page releases the due sharee charges as well.
  const { hashes } = s.store.purgeContentBlobs(now);
  s.sound();
  for (const hash of hashes) {
    s.store.confirmBlobDeleted(hash, now);
    s.sound();
  }
};

/** A sharee of the Inbox with i, a Mailbox they cannot see, and an APPEND as either. */
const besideHidden = () => {
  const s = setup();
  const inbox = s.role("inbox");
  const hidden = s.store.createMailbox("Hidden").unwrap();
  s.sound();
  const viewer = shareeOf(s, [[inbox, "lrsi"]]);
  const append = (as: ImapViewer, overrides: Parameters<typeof record>[0]) => {
    const appended = s.store
      .appendIn(
        record(overrides),
        inbox,
        { deleted: false, keywords: [] },
        as,
        ALL
      )
      .unwrap();
    s.sound();
    return appended;
  };
  const refOf = (messageId: string) =>
    s.db.exec<{ threadId: number }>(
      "SELECT threadId FROM thread_refs WHERE messageId = ?",
      messageId
    )[0]?.threadId;
  const threadOf = (id: string) => Number(s.store.getEmail(id)?.threadId);
  const destroy = (id: string) => {
    s.store.destroyEmail(id).unwrap();
    s.sound();
  };
  return { append, destroy, hidden, refOf, s, threadOf, viewer };
};

/** A step of a sharee's life with one message: its copies, the clock, the blob job and a hold. */
type Act =
  | { create: string }
  | { destroy: string }
  | { days: number }
  | { job: "pass" | "page" | "confirm" }
  | { hold: boolean };

/**
 * The blob delete job at the clock: a whole pass, or its first page alone, whose due hashes
 * `confirm` deletes later, as the job does after its R2 deletes. Answers the hashes left pending.
 */
const jobStep = (
  s: Setup,
  kind: "pass" | "page" | "confirm",
  pending: readonly string[]
): string[] => {
  if (kind === "pass") {
    blobJob(s, s.clock.now);
    return [];
  }
  if (kind === "page") {
    const { hashes } = s.store.purgeContentBlobs(s.clock.now);
    s.sound();
    return hashes;
  }
  for (const hash of pending) {
    if (s.store.canDeleteBlob(hash, s.clock.now)) {
      s.store.confirmBlobDeleted(hash, s.clock.now);
      s.sound();
    }
  }
  return [];
};

/** What else holds the message's bytes from the start, hidden from the sharee. */
type Holder = "none" | "email" | "submission" | "sieve";

const holdBytes = (s: Setup, hidden: string, holder: Holder): void => {
  if (holder === "email") {
    s.deliver({ blobHash: "bytes", size: 70 }, [hidden]);
  } else if (holder === "sieve") {
    s.store
      .createSieveScript({
        astJson: "{}",
        blobHash: "bytes",
        blobSize: 70,
        name: "script",
        scriptText: "keep;",
      })
      .unwrap();
  } else if (holder === "submission") {
    const identityId = s.store
      .createIdentity({ email: "me@example.test" })
      .unwrap();
    s.sound();
    s.store
      .createSubmission({
        emailId: null,
        envelope: { mailFrom: { email: "me@example.test", parameters: null } },
        holdUntil: null,
        identityId,
        messageId: "m@client.example",
        mimeHash: "bytes",
        mimeSize: 70,
        origin: "smtp",
        recipients: ["a@example.net"],
        threadId: null,
        undoWindowSeconds: 0,
      })
      .unwrap();
  }
  s.sound();
};

/**
 * The usage after each act of a sharee's copies of one 70-byte message, `holder` holding it from
 * the start. The blob delete job runs at the clock; lifting a hold releases it.
 */
const usageSequence = (holder: Holder, acts: readonly Act[]) => {
  const { append, destroy, hidden, s, viewer } = besideHidden();
  holdBytes(s, hidden, holder);
  const start = s.meta("used_bytes");
  const copies = new Map<string, string>();
  let pending: string[] = [];
  return acts.map((act) => {
    if ("create" in act) {
      copies.set(
        act.create,
        append(viewer, { blobHash: "bytes", size: 70 }).emailId
      );
    } else if ("destroy" in act) {
      destroy(copies.get(act.destroy) ?? "");
    } else if ("days" in act) {
      s.clock.now += act.days * DAY;
    } else if ("job" in act) {
      pending = jobStep(s, act.job, pending);
    } else {
      s.store.writeSettings({ ...s.store.settings(), hold: act.hold });
      s.store.purgeHeld();
      s.sound();
    }
    return s.meta("used_bytes") - start;
  });
};

const JOB = { job: "pass" } as const;

const SEQUENCES: Record<string, readonly Act[]> = {
  "a hold, then its end": [
    { hold: true },
    { create: "a" },
    { create: "b" },
    { destroy: "a" },
    { days: 1 },
    { create: "c" },
    { destroy: "b" },
    { days: 8 },
    JOB,
    { hold: false },
    { destroy: "c" },
    { days: 6 },
    JOB,
    { days: 1 },
    JOB,
  ],
  "a re-create in the grace period": [
    { create: "a" },
    { destroy: "a" },
    { days: 1 },
    { create: "b" },
    { days: 7 },
    JOB,
    { destroy: "b" },
    { days: 6 },
    JOB,
    { days: 1 },
    JOB,
  ],
  "one copy": [
    { create: "a" },
    { destroy: "a" },
    { days: 6 },
    JOB,
    { days: 1 },
    JOB,
  ],
  "two copies, the first destroyed first": [
    { create: "a" },
    { create: "b" },
    { destroy: "a" },
    { days: 2 },
    { destroy: "b" },
    { days: 5 },
    JOB,
    { days: 2 },
    JOB,
  ],
  "two copies, the second destroyed first": [
    { create: "a" },
    { create: "b" },
    { destroy: "b" },
    { days: 2 },
    { destroy: "a" },
    { days: 5 },
    JOB,
    { days: 2 },
    JOB,
  ],
};

describe("a sharee's create beside hidden mail (ADR 0057 slice 5)", () => {
  test("a hidden Email's Message-ID keeps its Thread: later mail citing it joins the hidden one", () => {
    const { append, destroy, hidden, refOf, s, threadOf, viewer } =
      besideHidden();
    const secret = s.deliver({ messageId: ["x@corp"], subject: "Plan" }, [
      hidden,
    ]);
    const copy = append(viewer, {
      blobHash: "copy",
      messageId: ["x@corp"],
      subject: "Plan",
    });
    expect(Number(copy.threadId)).not.toBe(threadOf(secret));
    expect(refOf("x@corp")).toBe(threadOf(secret));
    const reply = s.deliver(
      { inReplyTo: ["x@corp"], messageId: ["r@corp"], subject: "Re: Plan" },
      [hidden]
    );
    expect(threadOf(reply)).toBe(threadOf(secret));
    // The original gone, its Thread lives on in the reply and keeps the row.
    destroy(secret);
    expect(refOf("x@corp")).toBe(threadOf(reply));
    // That Thread's rows go with it, the sharee's copy taking none.
    destroy(reply);
    expect(refOf("x@corp")).toBeUndefined();
    destroy(copy.emailId);
    expect(refOf("x@corp")).toBeUndefined();
  });

  test("destroying the original hands the row to the copy; destroying the copy first leaves it", () => {
    const { append, destroy, hidden, refOf, s, threadOf, viewer } =
      besideHidden();
    const secret = s.deliver({ messageId: ["x@corp"] }, [hidden]);
    const copy = append(viewer, { blobHash: "copy", messageId: ["x@corp"] });
    destroy(secret);
    expect(refOf("x@corp")).toBe(Number(copy.threadId));
    destroy(copy.emailId);
    expect(refOf("x@corp")).toBeUndefined();

    const again = s.deliver({ messageId: ["y@corp"] }, [hidden]);
    const second = append(viewer, {
      blobHash: "second",
      messageId: ["y@corp"],
    });
    destroy(second.emailId);
    expect(refOf("y@corp")).toBe(threadOf(again));
    destroy(again);
    expect(refOf("y@corp")).toBeUndefined();
  });

  test("an owner's Email of a sharee's Message-ID takes the row, and keeps it past a later sharee copy", () => {
    const { append, refOf, s, threadOf, viewer } = besideHidden();
    const first = append(viewer, { blobHash: "first", messageId: ["z@corp"] });
    expect(refOf("z@corp")).toBe(Number(first.threadId));
    const owners = s.deliver({ messageId: ["z@corp"], subject: "Other" });
    expect(refOf("z@corp")).toBe(threadOf(owners));
    append(viewer, { blobHash: "later", messageId: ["z@corp"] });
    expect(refOf("z@corp")).toBe(threadOf(owners));
  });

  test("a sharee's create moves usage by exactly its size, wherever its bytes are held", () => {
    const { append, destroy, hidden, s, viewer } = besideHidden();
    const used = () => s.meta("used_bytes");
    const charged = (size: number, overrides: Parameters<typeof record>[0]) => {
      const before = used();
      const made = append(viewer, { size, ...overrides });
      expect(used() - before).toBe(size);
      return made;
    };
    charged(50, { blobHash: "fresh" });
    s.deliver({ blobHash: "held", size: 70 }, [hidden]);
    charged(70, { blobHash: "held" });
    destroy(s.deliver({ blobHash: "grace", size: 30 }, [hidden]));
    charged(30, { blobHash: "grace" });
    s.store
      .createSieveScript({
        astJson: "{}",
        blobHash: "script",
        blobSize: 40,
        name: "script",
        scriptText: "keep;",
      })
      .unwrap();
    s.sound();
    charged(40, { blobHash: "script" });
    const identityId = s.store
      .createIdentity({ email: "me@example.test" })
      .unwrap();
    s.sound();
    s.store
      .createSubmission({
        emailId: null,
        envelope: { mailFrom: { email: "me@example.test", parameters: null } },
        holdUntil: null,
        identityId,
        messageId: "m@client.example",
        mimeHash: "submitted",
        mimeSize: 60,
        origin: "smtp",
        recipients: ["a@example.net"],
        threadId: null,
        undoWindowSeconds: 0,
      })
      .unwrap();
    s.sound();
    charged(60, { blobHash: "submitted" });
    // Email/set create takes the same path: bytes held only where they cannot see.
    s.deliver({ blobHash: "created", size: 20 }, [hidden]);
    const before = used();
    const created = s.store.deliver(record({ blobHash: "created", size: 20 }), {
      keywords: [],
      mailboxIds: [s.role("inbox")],
      sharee: { readable: [Number(s.role("inbox"))], userId: "user-s" },
    });
    expect(created.unwrap().created).toBe(true);
    s.sound();
    expect(used() - before).toBe(20);
  });

  test("the owner's APPEND of held bytes adds nothing, as before", () => {
    const { append, hidden, s } = besideHidden();
    s.deliver({ blobHash: "held", size: 70 }, [hidden]);
    const before = s.meta("used_bytes");
    append(OWNER, { blobHash: "held", size: 70 });
    expect(s.meta("used_bytes")).toBe(before);
  });

  test("destroying the original or the copy first leaves usage exact, held or not", () => {
    for (const [order, hold] of [
      ["original", false],
      ["copy", false],
      ["original", true],
      ["copy", true],
    ] as const) {
      const { append, destroy, hidden, s, viewer } = besideHidden();
      s.store.writeSettings({ ...s.store.settings(), hold });
      const start = s.meta("used_bytes");
      const original = s.deliver({ blobHash: "held", size: 70 }, [hidden]);
      const copy = append(viewer, { blobHash: "held", size: 70 }).emailId;
      expect(s.meta("used_bytes")).toBe(start + 140);
      const [first, second] =
        order === "original" ? [original, copy] : [copy, original];
      destroy(first);
      destroy(second);
      // The blob and the copy's charge both stay until the grace after the destroy (or the hold).
      expect(s.meta("used_bytes")).toBe(start + 140);
      if (hold) {
        s.clock.now += 8 * DAY;
        blobJob(s, s.clock.now);
        expect(s.meta("used_bytes")).toBe(start + 140);
        s.store.writeSettings({ ...s.store.settings(), hold: false });
        s.store.purgeHeld();
        s.sound();
      }
      blobJob(s, s.clock.now + GRACE);
      // A shadow whose blob was due waits for its delete, so the next pass removes it.
      blobJob(s, s.clock.now + GRACE);
      expect(s.meta("used_bytes")).toBe(start);
    }
  });

  test.each(Object.keys(SEQUENCES))(
    "usage moves through %s as for a message only the sharee holds, whatever hidden mail holds it",
    (name) => {
      const acts = SEQUENCES[name] ?? [];
      const fresh = usageSequence("none", acts);
      expect(fresh.at(-2)).toBeGreaterThan(0);
      expect(fresh.at(-1)).toBe(0);
      expect(usageSequence("email", acts)).toEqual(fresh);
    }
  );

  test("a re-create while the job deletes the blob ends as for a message only the sharee holds", () => {
    const acts: readonly Act[] = [
      { create: "a" },
      { destroy: "a" },
      { days: 8 },
      { job: "page" },
      { create: "b" },
      { job: "confirm" },
      { destroy: "b" },
      { days: 8 },
      JOB,
    ];
    const fresh = usageSequence("none", acts);
    const held = usageSequence("email", acts);
    // Between the job's first page and its delete of the blob, the shadow of held bytes has gone
    // and new bytes' blob not yet; a create there revives the blob and the shadow alike.
    expect([fresh[3], held[3]]).toEqual([70, 0]);
    expect(held.slice(4)).toEqual(fresh.slice(4));
    expect(fresh.at(-1)).toBe(0);
  });

  test.each(["submission", "sieve"] as const)(
    "usage moves as for a message only the sharee holds when a hidden %s holds it, over 38 days of passes",
    (holder) => {
      const weeks: Act[] = [];
      for (let week = 0; week < 5; week += 1) {
        weeks.push({ days: 7 }, JOB, { days: 1 }, JOB);
      }
      for (const acts of [
        [{ create: "a" }, { destroy: "a" }, { days: 6 }, JOB, ...weeks],
        [
          { create: "a" },
          { create: "b" },
          { destroy: "b" },
          { days: 2 },
          { destroy: "a" },
          ...weeks,
        ],
        [
          { create: "a" },
          { destroy: "a" },
          { days: 1 },
          { create: "b" },
          { days: 7 },
          JOB,
          { destroy: "b" },
          ...weeks,
        ],
      ] satisfies Act[][]) {
        const fresh = usageSequence("none", acts);
        expect(fresh.at(-1)).toBe(0);
        expect(usageSequence(holder, acts)).toEqual(fresh);
      }
    }
  );
});

describe("a Mailbox destroyed while a session has it selected", () => {
  test("STORE, EXPUNGE, COPY and MOVE are not found and write nothing", () => {
    const s = setup();
    const label = s.store.createMailbox("Bulk").unwrap();
    s.sound();
    for (let i = 0; i < 260; i += 1) {
      s.deliver({}, [label, s.role("inbox")]);
    }
    // Past one slice, so the job still holds Memberships of the gone Mailbox.
    s.store.destroyMailbox(label, true).unwrap();
    s.sound();
    const uid = 260;
    const at = s.counter();
    const archive = { accountId: ACCOUNT, mailboxId: s.role("archive") };
    const back = { accountId: ACCOUNT, mailboxId: label };
    const letters = { source: ALL, target: ALL };
    const notFound = { error: { _tag: "notFound" } };
    expect(
      s.store.updateByUids(label, [uid], add(["$flagged"], true), OWNER, ALL)
    ).toMatchObject(notFound);
    expect(s.store.expunge(label, [uid], OWNER, ALL, true)).toMatchObject(
      notFound
    );
    expect(
      s.store.copyByUids(label, [uid], archive, OWNER, letters)
    ).toMatchObject(notFound);
    expect(
      s.store.moveByUids(label, [uid], archive, OWNER, letters)
    ).toMatchObject(notFound);
    expect(
      s.store.copyByUids(s.role("inbox"), [1], back, OWNER, letters)
    ).toMatchObject(notFound);
    expect(s.counter()).toBe(at);
    s.sound();
  });
});
