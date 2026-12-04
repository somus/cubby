// IMAP mailbox state (ADR 0035): the stored HIGHESTMODSEQ and size kept by every commit, the lazy
// fill, and the reads a session builds its MSN map, deltas and FETCH from, per viewer (ADR 0024).
import { IMAP_STRUCTURE_CAP } from "@cubby/model";
import { describe, expect, test } from "vitest";

import { FETCH_EXTRAS_BYTES } from "../src/imap/mailbox-imap";
import type { ImapViewer } from "../src/imap/mailbox-imap";
import type { ShareAccess } from "../src/sharing/object-shares";
import { position, setup } from "./helpers";
import type { Setup } from "./helpers";

const stored = (s: Setup, mailboxId: string) =>
  s.db.exec<{ highestModseq: number | null; totalSize: number | null }>(
    "SELECT highestModseq, totalSize FROM mailboxes WHERE id = ?",
    Number(mailboxId)
  )[0];

const OWNER: ImapViewer = { kind: "owner" };
const user = (userId: string): ImapViewer => ({ kind: "user", userId });

const hms = (s: Setup, mailboxId: string, viewer: ImapViewer = OWNER) =>
  s.store.mailboxUids(mailboxId, viewer)?.highestModseq;

describe("stored HIGHESTMODSEQ and totalSize", () => {
  test("a delivery, a keyword, a move and a destroy each set it to their change id and move the size", () => {
    const s = setup();
    const inbox = s.role("inbox");
    const archive = s.role("archive");
    const first = s.deliver({ size: 100 });
    s.deliver({ size: 50 });
    expect(s.store.mailboxUids(inbox, OWNER)).toMatchObject({
      highestModseq: s.counter(),
      totalSize: 150,
      uidNext: 3,
    });
    s.store.setKeywords(first, ["$flagged"], [], "jmap").unwrap();
    s.sound();
    expect(stored(s, inbox)).toEqual({
      highestModseq: s.counter(),
      totalSize: 150,
    });
    s.store.setMailboxes(first, [archive], "jmap").unwrap();
    s.sound();
    expect(stored(s, inbox)).toEqual({
      highestModseq: s.counter(),
      totalSize: 50,
    });
    // Archive was never read: its size stays null, its HIGHESTMODSEQ is the new uid's change.
    expect(stored(s, archive)).toEqual({
      highestModseq: s.counter(),
      totalSize: null,
    });
    expect(s.store.mailboxUids(archive, OWNER)?.totalSize).toBe(100);
    s.store.destroyEmail(first).unwrap();
    s.sound();
    expect(stored(s, archive)).toEqual({
      highestModseq: s.counter(),
      totalSize: 0,
    });
  });

  test("a swap that moves only the sizes records no Mailbox Change", () => {
    const s = setup();
    const inbox = s.role("inbox");
    const archive = s.role("archive");
    const small = s.deliver({ size: 10 }, [inbox]);
    const large = s.deliver({ size: 90 }, [archive]);
    const since = s.counter();
    for (const result of s.store.updateEmails(
      [
        [small, { mailboxIds: [archive] }],
        [large, { mailboxIds: [inbox] }],
      ],
      "jmap"
    )) {
      result.unwrap();
    }
    s.sound();
    expect(
      s.store.changesSince("Mailbox", position(since)).unwrap().updated
    ).toEqual([]);
    expect(s.store.mailboxUids(inbox, OWNER)?.totalSize).toBe(90);
  });

  test("one User's own $seen moves their HIGHESTMODSEQ alone; the owner's moves everyone's", () => {
    const s = setup();
    const inbox = s.role("inbox");
    const id = s.deliver();
    expect(hms(s, inbox)).toBe(s.counter());
    const before = s.counter();
    s.store.setKeywords(id, ["$seen"], [], "jmap", "a").unwrap();
    s.sound();
    expect(stored(s, inbox)?.highestModseq).toBe(before);
    expect(hms(s, inbox)).toBe(before);
    expect(hms(s, inbox, user("a"))).toBe(s.counter());
    expect(hms(s, inbox, user("b"))).toBe(before);
    s.store.setKeywords(id, ["$seen"], [], "jmap").unwrap();
    s.sound();
    expect(hms(s, inbox)).toBe(s.counter());
    expect(hms(s, inbox, user("b"))).toBe(s.counter());
  });

  test("the Mailboxes a commit stamped are named since a position; one User's own $seen names none", () => {
    const s = setup();
    const inbox = s.role("inbox");
    const archive = s.role("archive");
    const start = s.store.stampsSoFar();
    const id = s.deliver();
    expect(s.store.mailboxesStampedSince(start)).toEqual([inbox]);
    const moved = s.store.stampsSoFar();
    s.store.setMailboxes(id, [archive], "jmap").unwrap();
    expect(s.store.mailboxesStampedSince(moved).toSorted()).toEqual(
      [inbox, archive].toSorted()
    );
    const seen = s.store.stampsSoFar();
    s.store.setKeywords(id, ["$seen"], [], "jmap", "a").unwrap();
    expect(s.store.mailboxesStampedSince(seen)).toEqual([]);
    s.store.setKeywords(id, ["$flagged"], [], "jmap").unwrap();
    expect(s.store.mailboxesStampedSince(seen)).toEqual([archive]);
  });

  test("a forget raises the User's HIGHESTMODSEQ to their floor", () => {
    const s = setup();
    const inbox = s.role("inbox");
    const id = s.deliver();
    s.store.setKeywords(id, ["$seen"], [], "jmap", "a").unwrap();
    s.sound();
    s.clock.now += 10;
    s.store.forgetSeen("a", s.clock.now);
    s.sound();
    expect(hms(s, inbox, user("a"))).toBe(s.counter());
    expect(hms(s, inbox)).toBeLessThan(s.counter());
  });

  test("the first read fills both from the Memberships and Tombstones, and the guard holds after", () => {
    const s = setup();
    const inbox = s.role("inbox");
    const id = s.deliver({ size: 70 });
    s.deliver({ size: 30 });
    s.store.setMailboxes(id, [s.role("archive")], "jmap").unwrap();
    const removed = s.counter();
    s.db.run("UPDATE mailboxes SET highestModseq = NULL, totalSize = NULL");
    expect(s.store.mailboxUids(inbox, OWNER)).toMatchObject({
      highestModseq: removed,
      totalSize: 30,
    });
    expect(stored(s, inbox)).toEqual({ highestModseq: removed, totalSize: 30 });
    s.sound();
  });
});

describe("IMAP reads", () => {
  test("mailboxUids lists the UIDs with UIDVALIDITY and the Epoch; a sharee reads only a shared Mailbox", () => {
    const s = setup();
    const inbox = s.role("inbox");
    s.deliver();
    const second = s.deliver();
    s.deliver();
    s.store.setMailboxes(second, [s.role("archive")], "jmap").unwrap();
    const uids = s.store.mailboxUids(inbox, OWNER);
    expect([...(uids?.uids ?? [])]).toEqual([1, 3]);
    expect(uids?.epoch).toBe(1);
    expect(uids?.uidValidity).toBeGreaterThan(0);
    const access: ShareAccess = {
      principalId: "p",
      shares: new Map([[`Mailbox:${inbox}`, "lrs"]]),
      userId: "u",
    };
    const sharee: ImapViewer = { access, kind: "sharee" };
    expect(s.store.mailboxUids(inbox, sharee)?.uids.length).toBe(2);
    expect(s.store.mailboxUids(s.role("archive"), sharee)).toBeNull();
    expect(s.store.mailboxUids("999", OWNER)).toBeNull();
  });

  test("fetchMeta answers each present UID as the viewer has it", () => {
    const s = setup();
    const inbox = s.role("inbox");
    const id = s.deliver({ size: 42 }, [inbox], ["$flagged"]);
    s.store.setKeywords(id, ["$seen"], [], "jmap", "a").unwrap();
    const owner = s.store.fetchMeta(inbox, [1, 7], OWNER);
    expect(owner?.page).toEqual([
      expect.objectContaining({
        deleted: false,
        emailId: id,
        keywords: ["$flagged"],
        size: 42,
        uid: 1,
      }),
    ]);
    const own = s.store.fetchMeta(inbox, [1], user("a"))?.page[0];
    expect(own?.keywords).toEqual(["$flagged", "$seen"]);
    expect(own?.modseq).toBe(s.counter());
    expect(owner?.page[0]?.modseq).toBeLessThan(s.counter());
  });

  test("fetchMeta reads the structure and header block when asked; putStructure's backfill wins and moves no Change", () => {
    const s = setup();
    const inbox = s.role("inbox");
    const id = s.deliver();
    const plain = s.store.fetchMeta(inbox, [1], OWNER)?.page[0];
    expect(plain).not.toHaveProperty("structure");
    expect(plain).not.toHaveProperty("header");
    const asked = s.store.fetchMeta(inbox, [1], OWNER, {
      header: true,
      structure: true,
    })?.page[0];
    expect(JSON.parse(asked?.structure ?? "null")).toMatchObject({
      type: expect.any(String),
    });
    expect(asked?.header).toEqual({
      block: expect.any(String),
      truncated: false,
    });
    const counter = s.counter();
    const backfill = JSON.stringify({ imap: { header: 7 } });
    s.store.putStructure([{ emailId: id, json: "{}" }]);
    s.store.putStructure([
      { emailId: id, json: backfill },
      { emailId: "999", json: backfill },
      { emailId: "x", json: backfill },
    ]);
    s.sound();
    expect(s.counter()).toBe(counter);
    expect(
      s.store.fetchMeta(inbox, [1], OWNER, { structure: true })?.page[0]
        ?.structure
    ).toBe(backfill);
  });

  test("putStructure refuses a structure past IMAP_STRUCTURE_CAP", () => {
    const s = setup();
    const inbox = s.role("inbox");
    const id = s.deliver();
    const big = JSON.stringify({
      imap: { header: 0, md5: "x".repeat(IMAP_STRUCTURE_CAP) },
    });
    s.store.putStructure([{ emailId: id, json: big }]);
    const read = s.store.fetchMeta(inbox, [1], OWNER, { structure: true })
      ?.page[0];
    expect(read?.structure).not.toBe(big);
  });

  test("fetchMeta with extras pages by bytes, saying there is more", () => {
    const s = setup();
    const inbox = s.role("inbox");
    for (let i = 0; i < 4; i += 1) {
      s.deliver();
    }
    // Each header block a third of the byte budget: the page ends with the one that crosses it.
    const third = Math.ceil(FETCH_EXTRAS_BYTES / 3);
    s.db.run("UPDATE emails SET headerBlock = ?", "h".repeat(third));
    const paged = s.store.fetchMeta(inbox, [1, 2, 3, 4], OWNER, {
      header: true,
    });
    expect(paged?.page.map((m) => m.uid)).toEqual([1, 2, 3]);
    expect(paged?.more).toBe(true);
    const rest = s.store.fetchMeta(inbox, [4], OWNER, { header: true });
    expect(rest?.page.map((m) => m.uid)).toEqual([4]);
    expect(rest?.more).toBe(false);
    expect(s.store.fetchMeta(inbox, [1, 2, 3, 4], OWNER)).toMatchObject({
      more: false,
    });
    expect(s.store.fetchMeta(inbox, [1, 2, 3, 4], OWNER)?.page).toHaveLength(4);
  });

  test("mailboxDelta reports what left, what arrived and what changed since a MODSEQ", () => {
    const s = setup();
    const inbox = s.role("inbox");
    const a = s.deliver();
    const b = s.deliver();
    const start = s.store.mailboxUids(inbox, OWNER);
    if (!start) {
      throw new Error("no Inbox");
    }
    expect(
      s.store.mailboxDelta(inbox, OWNER, start.highestModseq, start.uidNext)
    ).toMatchObject({ added: [], present: null, vanished: [] });
    s.store.setKeywords(a, ["$flagged"], [], "jmap").unwrap();
    s.sound();
    s.store.setMailboxes(b, [s.role("archive")], "jmap").unwrap();
    s.sound();
    s.deliver();
    const delta = s.store.mailboxDelta(
      inbox,
      OWNER,
      start.highestModseq,
      start.uidNext
    );
    expect(delta).toMatchObject({
      added: [3],
      changed: {
        modseqs: new Float64Array([
          s.store.fetchMeta(inbox, [1], OWNER)?.page[0]?.modseq ?? 0,
        ]),
        uids: new Uint32Array([1]),
      },
      present: null,
      vanished: [2],
    });
    // A viewer's own $seen reaches only their delta.
    const mark = s.store.mailboxUids(inbox, user("v"));
    s.store.setKeywords(a, ["$seen"], [], "jmap", "v").unwrap();
    const changed = (viewer: ImapViewer, since = 0) => [
      ...(s.store.mailboxDelta(inbox, viewer, since, 4)?.changed.uids ?? []),
    ];
    expect(changed(OWNER, delta?.highestModseq)).toEqual([]);
    expect(changed(user("v"), mark?.highestModseq)).toEqual([1]);
  });

  test("below the retained history the delta lists every UID present and scans for changes", () => {
    const s = setup({ historyMaxRows: 1, tombstoneMaxRows: 1 });
    const inbox = s.role("inbox");
    const a = s.deliver();
    const b = s.deliver();
    const c = s.deliver();
    const since = s.store.mailboxUids(inbox, OWNER)?.highestModseq ?? 0;
    for (const write of [
      () => s.store.setMailboxes(b, [s.role("archive")], "jmap"),
      () => s.store.setMailboxes(c, [s.role("archive")], "jmap"),
      () => s.store.setKeywords(a, ["$flagged"], [], "jmap"),
    ]) {
      write().unwrap();
      s.sound();
    }
    s.deliver();
    s.store.pruneHistory();
    s.sound();
    expect(s.meta("tombstone_floor") - 1).toBeGreaterThan(since);
    const delta = s.store.mailboxDelta(inbox, OWNER, since, 4);
    expect(delta?.vanished).toBeNull();
    expect([...(delta?.present ?? [])]).toEqual([1, 4]);
    expect([...(delta?.changed.uids ?? [])]).toEqual([1]);
  });

  test("mailboxStates answers STATUS for many Mailboxes at once, readable ones only", () => {
    const s = setup();
    const inbox = s.role("inbox");
    const archive = s.role("archive");
    s.deliver({ size: 5 }, [inbox]);
    s.deliver({ size: 7 }, [archive], ["$seen"]);
    const states = s.store.mailboxStates([inbox, archive, "999"], OWNER);
    expect([...states.keys()]).toEqual([inbox, archive]);
    expect(states.get(inbox)).toMatchObject({
      messages: 1,
      totalSize: 5,
      unseen: 1,
    });
    expect(states.get(archive)).toMatchObject({
      messages: 1,
      totalSize: 7,
      unseen: 0,
    });
    const access: ShareAccess = {
      principalId: "p",
      shares: new Map([[`Mailbox:${archive}`, "lrs"]]),
      userId: "u",
    };
    expect([
      ...s.store
        .mailboxStates([inbox, archive], { access, kind: "sharee" })
        .keys(),
    ]).toEqual([archive]);
    s.sound();
  });

  test("UNSEEN counts the drafts without the viewer's $seen, which JMAP's unread leaves out", () => {
    const s = setup();
    const drafts = s.role("drafts");
    const draft = s.deliver({}, [drafts], ["$draft"]);
    s.deliver({}, [drafts], ["$draft", "$seen"]);
    s.deliver({}, [drafts]);
    const unseen = (viewer: ImapViewer) =>
      s.store.mailboxStates([drafts], viewer).get(drafts)?.unseen;
    expect(unseen(OWNER)).toBe(2);
    expect(unseen(user("a"))).toBe(2);
    // A's own $seen of the unseen draft counts for A alone.
    s.store.setKeywords(draft, ["$seen"], [], "jmap", "a").unwrap();
    s.sound();
    expect(unseen(user("a"))).toBe(1);
    expect(unseen(OWNER)).toBe(2);
    expect(unseen(user("b"))).toBe(2);
  });

  test("the owner's own marks are read under '', never under a User id", () => {
    const s = setup();
    const inbox = s.role("inbox");
    s.deliver();
    const floor = s.counter() + 5;
    s.db.run(
      "INSERT INTO email_states (subscriber, changeId, floorChange) VALUES ('', ?, ?)",
      floor,
      floor
    );
    expect(hms(s, inbox)).toBe(floor);
    expect(hms(s, inbox, user("owner-user"))).toBeLessThan(floor);
  });
});
