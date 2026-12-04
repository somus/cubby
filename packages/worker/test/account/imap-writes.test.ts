// The Account's side of the IMAP writes (`answerImap`): the letters it passes for a Role, the
// sharee's cut in the store, and each refusal as the session's, a protected share notice's and a
// role Mailbox's as a plain NO rather than `[NOPERM]`.
import { parseDelivery } from "@cubby/mime";
import type { Role } from "@cubby/model";
import { openNodeDb } from "@cubby/sql/node";
import type { NodeDb } from "@cubby/sql/node";
import { AccountStore, migrate } from "@cubby/store";
import type { ImapViewer } from "@cubby/store";
import { afterEach, expect, test } from "vitest";

import { answerImap } from "../../src/account/imap";
import { migrateAccount } from "../../src/account/persistence";
import { internalContext } from "../../src/contracts";
import { IMAP_CONTRACT } from "../../src/imap/ops";
import type { ImapOp } from "../../src/imap/ops";

const NOW = Date.parse("2026-10-25T12:00:00Z");
const OWNER: ImapViewer = { kind: "owner" };
const ACCOUNT = "a1";

const opened: NodeDb[] = [];
afterEach(() => {
  for (const db of opened.splice(0)) {
    db.close();
  }
});

const setup = () => {
  const db = openNodeDb();
  opened.push(db);
  migrate(db);
  migrateAccount(db);
  const store = new AccountStore(db, { now: () => NOW });
  store.initialize(ACCOUNT);
  const inbox = store.mailboxIdByRole("inbox");
  const raw = new TextEncoder().encode(
    "From: a@example.org\r\nSubject: s\r\nMessage-ID: <m@example.org>\r\n\r\nbody\r\n"
  );
  const { emailId } = store
    .deliver(
      parseDelivery(
        raw,
        { from: null, to: null },
        "hash-1",
        new Date(NOW).toISOString()
      ),
      { keywords: [], mailboxIds: [inbox] }
    )
    .unwrap();
  /** One write as a caller of `role`, read as `viewer`. */
  const write = (
    op: Record<string, unknown>,
    role: Role | null = "admin",
    viewer: ImapViewer = OWNER
  ) =>
    answerImap(
      store,
      { ...internalContext("m", "r", "u1", role), ownsAccount: true },
      { contract: IMAP_CONTRACT, ...op } as ImapOp,
      viewer,
      1,
      store.settings().sharingObjects !== false
    );
  return { db, emailId, inbox, store, write };
};

const flag = (keyword: string) => ({
  deleted: false,
  keywords: [keyword],
  mode: "add",
});

test("a reader's writes are refused but for their own \\Seen, a sharee's past \\Seen and the flags", () => {
  const { inbox, store, write } = setup();
  const store1 = (keyword: string, role: Role | null, viewer?: ImapViewer) =>
    write(
      {
        mailboxId: inbox,
        op: "store",
        patch: flag(keyword),
        uids: [1],
        unchangedSince: null,
      },
      role,
      viewer
    );
  expect(store1("$flagged", "reader")).toEqual({ epoch: 1, refused: "noPerm" });
  expect(store1("$seen", "reader")).toMatchObject({ stored: [{ uid: 1 }] });
  const sharee: ImapViewer = {
    access: {
      principalId: "p-s",
      shares: new Map([[`Mailbox:${inbox}`, "lrsw"]]),
      userId: "user-s",
    },
    kind: "sharee",
  };
  // Whatever the letters passed, a share of `l r s w` writes `\Seen` and the other flags only
  // (ADR 0057): no `\Deleted` without `t`, no EXPUNGE without `e`.
  expect(store1("$seen", null, sharee)).toMatchObject({
    stored: [{ keywords: ["$seen"], uid: 1 }],
  });
  expect(store1("$flagged", "admin", sharee)).toMatchObject({
    stored: [{ keywords: ["$flagged", "$seen"], uid: 1 }],
  });
  expect(
    write(
      {
        mailboxId: inbox,
        op: "store",
        patch: { deleted: true, keywords: [], mode: "add" },
        uids: [1],
        unchangedSince: null,
      },
      "admin",
      sharee
    )
  ).toEqual({ epoch: 1, refused: "noPerm" });
  expect(
    write({ mailboxId: inbox, op: "expunge", uids: null }, "admin", sharee)
  ).toEqual({ epoch: 1, refused: "noPerm" });
  // With `t e` too, both are theirs.
  const removes: ImapViewer = {
    ...sharee,
    access: {
      ...sharee.access,
      shares: new Map([[`Mailbox:${inbox}`, "lrswite"]]),
    },
  };
  expect(
    write(
      {
        mailboxId: inbox,
        op: "store",
        patch: { deleted: true, keywords: [], mode: "add" },
        uids: [1],
        unchangedSince: null,
      },
      "admin",
      removes
    )
  ).toMatchObject({ stored: [{ deleted: true, uid: 1 }] });
  expect(
    write({ mailboxId: inbox, op: "expunge", uids: null }, "reader")
  ).toEqual({ epoch: 1, refused: "noPerm" });
  expect(
    write({ mailboxId: inbox, op: "expunge", uids: null }, "admin", removes)
  ).toMatchObject({ expunged: [1] });
  expect(
    write(
      {
        op: "mailboxSet",
        set: { action: "create", names: ["x"], parentId: null },
      },
      "reader"
    )
  ).toEqual({ epoch: 1, refused: "noPerm" });
  expect(store.listMailboxes().some((m) => m.name === "x")).toBe(false);
});

test("a protected share notice cannot be moved: a plain NO, not NOPERM", () => {
  const { emailId, inbox, store, write } = setup();
  store.protectEmail(emailId, NOW + 60_000);
  const move = (role: Role) =>
    write(
      {
        mailboxId: inbox,
        move: true,
        op: "copyMove",
        target: {
          accountId: ACCOUNT,
          mailboxId: store.mailboxIdByRole("trash"),
        },
        uids: [1],
      },
      role
    );
  expect(move("admin")).toEqual({ epoch: 1, refused: "cannot" });
  expect(move("reader")).toEqual({ epoch: 1, refused: "noPerm" });
});

/** A write of Mailboxes, and a Mailbox's id by name (empty when there is none). */
const mailboxes = (s: ReturnType<typeof setup>) => ({
  id: (name: string) =>
    s.store.listMailboxes().find((m) => m.name === name)?.id ?? "",
  set: (set: Record<string, unknown>) => s.write({ op: "mailboxSet", set }),
});

test("Mailbox writes: levels made, a role Mailbox and a parent refused", () => {
  const s = setup();
  const { id, set } = mailboxes(s);
  expect(set({ action: "create", names: ["a", "b"], parentId: null })).toEqual({
    epoch: 1,
  });
  expect(s.store.listMailboxes().find((m) => m.id === id("b"))).toMatchObject({
    parentId: id("a"),
  });
  expect(set({ action: "destroy", mailboxId: id("a") })).toEqual({
    epoch: 1,
    refused: "hasChildren",
  });
  expect(set({ action: "destroy", mailboxId: s.inbox })).toEqual({
    epoch: 1,
    refused: "cannot",
  });
  expect(
    set({
      action: "rename",
      mailboxId: id("b"),
      names: ["c", "d"],
      parentId: null,
    })
  ).toEqual({ epoch: 1 });
  expect(s.store.listMailboxes().find((m) => m.id === id("d"))).toMatchObject({
    parentId: id("c"),
  });
  expect(
    s.write({ mailboxId: id("d"), op: "subscribe", subscribed: false })
  ).toEqual({ epoch: 1 });
  expect(s.store.listMailboxes().find((m) => m.id === id("d"))).toMatchObject({
    isSubscribed: false,
  });
});

test("a refused last level, or a refused move, keeps none of the levels made before it", () => {
  const s = setup();
  const { id, set } = mailboxes(s);
  set({ action: "create", names: ["c", "d"], parentId: null });
  expect(
    set({ action: "create", names: ["e", "f", ""], parentId: null })
  ).toEqual({
    epoch: 1,
    refused: "invalid",
  });
  expect(
    set({
      action: "rename",
      mailboxId: id("c"),
      names: ["g", "c"],
      parentId: id("d"),
    })
  ).toEqual({ epoch: 1, refused: "invalid" });
  expect(["e", "f", "g"].map(id)).toEqual(["", "", ""]);
});

test("a CREATE through shares into the owner's reserve of the Account's 500 shares is LIMIT, as SETACL's", () => {
  const { store, write } = setup();
  const operator = {
    actor: {
      credential: null,
      operator: true,
      principalId: null,
      role: null,
      userId: null,
    },
  };
  const fill = (mailboxId: string, principalIds: string[]) =>
    store
      .setMailboxShares(
        mailboxId,
        principalIds.map((principalId) => ({ letters: "lrsk", principalId })),
        {
          ...operator,
          targets: new Map(
            principalIds.map((id) => [id, { userId: `${id}-user` }])
          ),
        }
      )
      .unwrap();
  const parent = store.createMailbox("Parent").unwrap();
  // 50 shares on each of 8 Mailboxes, the sharee's one of the parent's: 100 free, so the child's 50
  // copies would take from the owner's reserve, which a sharee may not (ADR 0057 D13).
  const ids = Array.from({ length: 49 }, (_, i) => `p${i}`);
  fill(parent, ["p-s", ...ids]);
  for (let n = 1; n < 8; n += 1) {
    fill(store.createMailbox(`Full ${n}`).unwrap(), ["p-s", ...ids]);
  }
  const sharee: ImapViewer = {
    access: {
      principalId: "p-s",
      shares: new Map([[`Mailbox:${parent}`, "lrsk"]]),
      userId: "p-s-user",
    },
    kind: "sharee",
  };
  expect(
    write(
      {
        op: "mailboxSet",
        set: { action: "create", names: ["Child"], parentId: parent },
      },
      null,
      sharee
    )
  ).toEqual({ epoch: 1, refused: "shareCap" });
});

test("SETACL writes one share through shareWith's store path: its modifiers, letters stored exactly, the caps and the day's changes", () => {
  const { store, write } = setup();
  const folder = store.createMailbox("Folder").unwrap();
  const setAcl = (
    principalId: string,
    mode: "replace" | "add" | "remove",
    letters: string,
    role: Role | null = "admin"
  ) =>
    write(
      {
        letters,
        mailboxId: folder,
        mode,
        op: "setAcl",
        principalId,
        userId: `${principalId}-user`,
      },
      role
    );
  const shares = () => store.mailboxShares().get(folder);
  const ok = { epoch: 1 };
  expect(setAcl("p1", "replace", "srl")).toEqual(ok);
  expect(shares()).toEqual(new Map([["p1", "lrs"]]));
  expect(setAcl("p1", "add", "wkxte")).toEqual(ok);
  expect(shares()).toEqual(new Map([["p1", "lrswkxte"]]));
  expect(setAcl("p1", "remove", "xtep")).toEqual(ok);
  expect(shares()).toEqual(new Map([["p1", "lrswk"]]));
  // What a share cannot hold exactly is refused, never widened or narrowed (RFC 4314 §2).
  const refusals: ["replace" | "add" | "remove", string][] = [
    ["replace", "w"],
    ["replace", "lrst"],
    ["replace", "lrsp"],
    ["replace", "lrsa"],
    ["add", "e"],
    ["remove", "r"],
  ];
  for (const [mode, letters] of refusals) {
    expect(setAcl("p1", mode, letters)).toEqual({ ...ok, refused: "rights" });
  }
  expect(shares()).toEqual(new Map([["p1", "lrswk"]]));
  // Only a holder of `a` gives shares (ADR 0057 D5).
  expect(setAcl("p1", "replace", "", "member")).toEqual({
    ...ok,
    refused: "noPerm",
  });
  // A Mailbox holds at most 50 sharees: the 51st is past the cap.
  for (let i = 2; i <= 50; i += 1) {
    expect(setAcl(`p${i}`, "replace", "lr")).toEqual(ok);
  }
  expect(setAcl("p51", "replace", "lr")).toEqual({
    ...ok,
    refused: "shareCap",
  });
  // A removal of no share changes nothing; of one, frees its place.
  expect(setAcl("p51", "remove", "lr")).toEqual(ok);
  expect(setAcl("p50", "replace", "")).toEqual(ok);
  expect(shares()?.size).toBe(49);
  // Each change counts against the day's 100.
  let answer = setAcl("p2", "add", "s");
  for (let i = 0; i < 100 && !("refused" in answer); i += 1) {
    answer = setAcl("p2", i % 2 === 0 ? "remove" : "add", "s");
  }
  expect(answer).toEqual({ ...ok, refused: "limit" });
  // With sharing switched off no one holds `a`: LIST and MYRIGHTS show none, and GETACL and
  // SETACL are refused as for any caller without it, as JMAP's mayShare is false.
  const rights = () =>
    (
      write({ op: "list" }) as { mailboxes: { id: string; rights: string }[] }
    ).mailboxes.find((m) => m.id === folder)?.rights;
  expect(rights()).toContain("a");
  store.writeSettings({ ...store.settings(), sharingObjects: false });
  expect(rights()).toBe("lrswipkxte");
  expect(write({ mailboxId: folder, op: "acl" })).toEqual({
    ...ok,
    refused: "noPerm",
  });
  expect(setAcl("p3", "replace", "")).toEqual({ ...ok, refused: "noPerm" });
});

test("a sharee's SUBSCRIBE moves their Directory edge, and a Mailbox they no longer read is NONEXISTENT, as in JMAP", () => {
  const { db, inbox, store } = setup();
  const hidden = store.createMailbox("Hidden").unwrap();
  const sharee: ImapViewer = {
    access: {
      principalId: "p-s",
      shares: new Map([[`Mailbox:${inbox}`, "lrs"]]),
      userId: "user-s",
    },
    kind: "sharee",
  };
  const subscribe = (mailboxId: string) =>
    answerImap(
      store,
      { ...internalContext("m", "r", "user-s"), access: "shares" },
      { contract: IMAP_CONTRACT, mailboxId, op: "subscribe", subscribed: true },
      sharee,
      1,
      true
    );
  db.run("DELETE FROM jobs");
  expect(subscribe(hidden)).toEqual({ epoch: 1, refused: "nonexistent" });
  expect(
    store.listMailboxes("user-s").find((m) => m.id === hidden)
  ).toMatchObject({
    isSubscribed: false,
  });
  expect(subscribe(inbox)).toEqual({ epoch: 1 });
  expect(
    db.exec<{ payloadJson: string }>(
      "SELECT payloadJson FROM jobs WHERE kind = 'share edge'"
    )
  ).toHaveLength(1);
});
