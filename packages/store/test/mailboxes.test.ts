import { describe, expect, test } from "vitest";

import { verifyInvariants } from "../src/invariants/invariants";
import { setup } from "./helpers";

describe("createMailbox and updateMailbox", () => {
  test("create takes sortOrder and isSubscribed", () => {
    const { store, sound } = setup();
    const id = store
      .createMailbox("Work", null, { isSubscribed: false, sortOrder: 7 })
      .unwrap();
    sound();
    expect(store.listMailboxes().find((m) => m.id === id)).toMatchObject({
      isSubscribed: false,
      sortOrder: 7,
    });
    expect(store.createMailbox("Bad", null, { sortOrder: -1 })).toMatchObject({
      error: { _tag: "invalidProperties", properties: ["sortOrder"] },
    });
  });

  test("names are capped at 200 UTF-8 octets", () => {
    const { store } = setup();
    expect(store.createMailbox("é".repeat(100)).isOk()).toBe(true);
    expect(store.createMailbox("é".repeat(101))).toMatchObject({
      error: { _tag: "invalidProperties", properties: ["name"] },
    });
    expect(store.createMailbox("  ")).toMatchObject({
      error: { _tag: "invalidProperties" },
    });
  });

  test("an unknown parent is invalidProperties on parentId", () => {
    const { store } = setup();
    expect(store.createMailbox("Orphan", "999")).toMatchObject({
      error: { _tag: "invalidProperties", properties: ["parentId"] },
    });
  });

  test("an update writes one Mailbox updated Change; an unchanged patch writes nothing", () => {
    const { store, sound, counter, db } = setup();
    const id = store.createMailbox("Work").unwrap();
    sound();
    expect(
      store
        .updateMailbox(id, { isSubscribed: false, name: "Play", sortOrder: 3 })
        .isOk()
    ).toBe(true);
    sound();
    expect(
      db.exec(
        "SELECT type, objectId, op FROM changes WHERE changeId = ?",
        counter()
      )
    ).toEqual([{ objectId: id, op: "updated", type: "Mailbox" }]);
    expect(store.listMailboxes().find((m) => m.id === id)).toMatchObject({
      isSubscribed: false,
      name: "Play",
      sortOrder: 3,
    });
    const at = counter();
    expect(
      store.updateMailbox(id, { name: "Play", parentId: null }).isOk()
    ).toBe(true);
    expect(counter()).toBe(at);
  });

  test("a move re-checks the sibling name and refuses cycles", () => {
    const { store, db } = setup();
    const a = store.createMailbox("A").unwrap();
    const b = store.createMailbox("B", a).unwrap();
    const c = store.createMailbox("C", b).unwrap();
    const topB = store.createMailbox("B").unwrap();
    expect(verifyInvariants(db)).toEqual([]);
    expect(store.updateMailbox(b, { parentId: null })).toMatchObject({
      error: { _tag: "alreadyExists", existingId: topB },
    });
    expect(store.updateMailbox(a, { parentId: c })).toMatchObject({
      error: { _tag: "invalidProperties", properties: ["parentId"] },
    });
    expect(store.updateMailbox(a, { parentId: a })).toMatchObject({
      error: { _tag: "invalidProperties", properties: ["parentId"] },
    });
    expect(store.updateMailbox(c, { parentId: a }).isOk()).toBe(true);
    expect(verifyInvariants(db)).toEqual([]);
    expect(store.listMailboxes().find((m) => m.id === c)?.parentId).toBe(a);
  });

  test("nesting is limited to 10 levels, counting the moved subtree", () => {
    const { store } = setup();
    let parent: string | null = null;
    const chain: string[] = [];
    for (let depth = 1; depth <= 10; depth += 1) {
      parent = store.createMailbox(`L${depth}`, parent).unwrap();
      chain.push(parent);
    }
    expect(store.createMailbox("L11", parent)).toMatchObject({
      error: { _tag: "invalidProperties", properties: ["parentId"] },
    });
    const top = store.createMailbox("Top").unwrap();
    store.createMailbox("Child", top).unwrap();
    // Top has height 2, so it fits under level 8 but not under level 9.
    expect(
      store.updateMailbox(top, { parentId: chain[8] ?? null })
    ).toMatchObject({
      error: { _tag: "invalidProperties", properties: ["parentId"] },
    });
    expect(
      store.updateMailbox(top, { parentId: chain[7] ?? null }).isOk()
    ).toBe(true);
  });

  test("role Mailboxes cannot be renamed, moved or destroyed but may change sortOrder", () => {
    const { store, role } = setup();
    const work = store.createMailbox("Work").unwrap();
    expect(store.updateMailbox(role("inbox"), { name: "Box" })).toMatchObject({
      error: { _tag: "forbidden" },
    });
    expect(
      store.updateMailbox(role("inbox"), { parentId: work })
    ).toMatchObject({
      error: { _tag: "forbidden" },
    });
    expect(store.destroyMailbox(role("inbox"), true)).toMatchObject({
      error: { _tag: "forbidden" },
    });
    expect(
      store
        .updateMailbox(role("inbox"), { isSubscribed: false, sortOrder: 9 })
        .isOk()
    ).toBe(true);
    expect(store.updateMailbox("999", { sortOrder: 1 })).toMatchObject({
      error: { _tag: "notFound" },
    });
  });
});

describe("Mailbox ids and names", () => {
  test("ids are canonical decimals; the same parent id is not a move", () => {
    const { store, counter } = setup();
    const parent = store.createMailbox("Parent").unwrap();
    const child = store.createMailbox("Child", parent).unwrap();
    const at = counter();
    expect(store.updateMailbox(child, { parentId: parent }).isOk()).toBe(true);
    expect(counter()).toBe(at);
    expect(
      store.updateMailbox(child, { parentId: `0${parent}` })
    ).toMatchObject({
      error: { _tag: "invalidProperties", properties: ["parentId"] },
    });
    expect(store.getEmail("01")).toBeNull();
    expect(store.updateMailbox(`0${child}`, { sortOrder: 1 })).toMatchObject({
      error: { _tag: "notFound" },
    });
  });

  test("names are stored in NFC, so composed and decomposed spellings clash", () => {
    const { store } = setup();
    const id = store.createMailbox("Café").unwrap();
    expect(store.listMailboxes().find((m) => m.id === id)?.name).toBe("Café");
    expect(store.createMailbox("Café")).toMatchObject({
      error: { _tag: "alreadyExists", existingId: id },
    });
    const other = store.createMailbox("Other").unwrap();
    expect(store.updateMailbox(other, { name: "Café" })).toMatchObject({
      error: { _tag: "alreadyExists", existingId: id },
    });
  });

  test("no case variant of Inbox at the top level; allowed below it", () => {
    const { store, role } = setup();
    for (const name of ["inbox", "INBOX", "Inbox", "iNbOx"]) {
      expect(store.createMailbox(name)).toMatchObject({
        error: { _tag: "invalidProperties", properties: ["name"] },
      });
    }
    const nested = store.createMailbox("inbox", role("archive")).unwrap();
    expect(store.updateMailbox(nested, { parentId: null })).toMatchObject({
      error: { _tag: "invalidProperties", properties: ["name"] },
    });
    const top = store.createMailbox("Mail").unwrap();
    expect(store.updateMailbox(top, { name: "INBOX" })).toMatchObject({
      error: { _tag: "invalidProperties", properties: ["name"] },
    });
  });

  test("a new name with / is refused; a name that already holds one keeps it", () => {
    const { db, store } = setup();
    const refused = {
      error: { _tag: "invalidProperties", properties: ["name"] },
    };
    expect(store.createMailbox("a/b")).toMatchObject(refused);
    const top = store.createMailbox("Mail").unwrap();
    expect(store.updateMailbox(top, { name: "M/ail" })).toMatchObject(refused);
    // Stored before the rule: it still moves and sorts under its own name.
    db.run("UPDATE mailboxes SET name = 'x/y' WHERE id = ?", Number(top));
    const parent = store.createMailbox("Parent").unwrap();
    expect(store.updateMailbox(top, { parentId: parent }).isOk()).toBe(true);
    expect(store.updateMailbox(top, { name: "x/z" })).toMatchObject(refused);
  });

  test("the sibling-name unique index backs the check", () => {
    const { db } = setup();
    expect(() =>
      db.run(
        "INSERT INTO mailboxes (name, uidValidity, createdChange, updatedChange) VALUES ('Inbox', 1, 1, 1)"
      )
    ).toThrow(/UNIQUE/u);
  });

  test("the ancestor walk terminates even if the tree were cyclic", () => {
    const { store, db } = setup();
    const a = store.createMailbox("A").unwrap();
    const b = store.createMailbox("B", a).unwrap();
    // Corrupt the tree directly: UNION makes the recursive walk stop on a cycle.
    db.run(
      "UPDATE mailboxes SET parentId = ? WHERE id = ?",
      Number(b),
      Number(a)
    );
    const c = store.createMailbox("C").unwrap();
    expect(store.updateMailbox(c, { parentId: b }).isOk()).toBe(true);
  });
});
