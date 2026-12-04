import { describe, expect, it } from "vitest";

import { account, call, field, ok } from "./harness";

type Objects = Record<string, Record<string, unknown>>;

const rights = (mayWrite: boolean, mayDelete: boolean) => ({
  mayDelete,
  mayRead: true,
  mayShare: false,
  mayWrite,
});

describe("AddressBook", () => {
  it("lists the default book with its rights, and nothing is shared", async () => {
    const a = account();
    const list = (await field(a, "AddressBook/get", {}, "list")) as Objects[];
    expect(list).toEqual([
      {
        description: null,
        id: expect.any(String),
        isDefault: true,
        isSubscribed: true,
        myRights: rights(true, false),
        name: "Contacts",
        shareWith: null,
        sortOrder: 0,
      },
    ]);
    const reader = account("a2", "reader");
    expect(
      await field(
        reader,
        "AddressBook/get",
        { properties: ["myRights"] },
        "list"
      )
    ).toEqual([{ id: expect.any(String), myRights: rights(false, false) }]);
    expect(
      await call(a, "AddressBook/get", { properties: ["color"] })
    ).toMatchObject(["error", { type: "invalidArguments" }]);
  });

  it("creates with defaults reported, updates, and destroys with Changes", async () => {
    const a = account();
    const { state } = await ok(a, "AddressBook/get", { ids: [] });
    const set = await ok(a, "AddressBook/set", {
      create: {
        bad: { isDefault: true, name: "x" },
        empty: { name: "" },
        shared: { name: "x", shareWith: { p1: { mayRead: true } } },
        work: { name: "Work" },
      },
    });
    const created = set.created as Objects;
    const id = String(created.work?.id);
    expect(created.work).toEqual({
      description: null,
      id,
      isDefault: false,
      isSubscribed: true,
      myRights: rights(true, true),
      shareWith: null,
      sortOrder: 0,
    });
    expect(set.notCreated).toMatchObject({
      bad: { properties: ["isDefault"], type: "invalidProperties" },
      empty: { properties: ["name"], type: "invalidProperties" },
      shared: { type: "forbidden" },
    });
    const update = await ok(a, "AddressBook/set", {
      update: {
        [id]: {
          isDefault: false,
          myRights: rights(true, true),
          sortOrder: null,
        },
        missing: { name: "x" },
      },
    });
    expect(update.updated).toEqual({ [id]: null });
    expect(update.notUpdated).toMatchObject({ missing: { type: "notFound" } });
    await ok(a, "AddressBook/set", {
      update: { [id]: { description: "team", name: "Renamed" } },
    });
    expect(a.store.getAddressBook(id)).toMatchObject({
      description: "team",
      name: "Renamed",
    });
    const changes = await ok(a, "AddressBook/changes", { sinceState: state });
    expect(changes).toMatchObject({
      created: [id],
      destroyed: [],
      updated: [],
    });
    expect(
      await field(a, "AddressBook/set", { destroy: [id] }, "destroyed")
    ).toEqual([id]);
  });

  it("moves the default only when every change succeeded, and reports both books", async () => {
    const a = account();
    const [first] = a.store.listAddressBooks();
    const firstId = String(first?.id);
    const failed = await ok(a, "AddressBook/set", {
      create: { next: { name: "Next" }, wrong: { name: "" } },
      onSuccessSetIsDefault: "#next",
    });
    const nextId = String((failed.created as Objects).next?.id);
    expect(a.store.getAddressBook(nextId)?.isDefault).toBe(false);
    const moved = await ok(a, "AddressBook/set", {
      create: { new: { name: "New" } },
      onSuccessSetIsDefault: "#new",
    });
    const created = moved.created as Objects;
    expect(created.new).toMatchObject({
      isDefault: true,
      myRights: rights(true, false),
    });
    expect(moved.updated).toEqual({
      [firstId]: { isDefault: false, myRights: rights(true, true) },
    });
    const ignored = await ok(a, "AddressBook/set", {
      onSuccessSetIsDefault: "missing",
    });
    expect(ignored.updated).toBeNull();
    expect(
      await field(
        a,
        "AddressBook/set",
        { destroy: [String(created.new?.id)] },
        "notDestroyed"
      )
    ).toMatchObject({ [String(created.new?.id)]: { type: "forbidden" } });
  });

  it("refuses a reader's writes as accountReadOnly", async () => {
    const reader = account("a2", "reader");
    expect(
      await call(reader, "AddressBook/set", { create: { b: { name: "B" } } })
    ).toMatchObject(["error", { type: "accountReadOnly" }]);
  });
});
