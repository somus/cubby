import { describe, expect, it, vi } from "vitest";

import { applyPatch } from "../src/core/patch";
import { account, call, field, ok, request } from "./harness";

type Objects = Record<string, Record<string, unknown>>;

const createBook = async (a: ReturnType<typeof account>, name: string) => {
  const created = (await field(
    a,
    "AddressBook/set",
    { create: { b: { name } } },
    "created"
  )) as Objects;
  return String(created.b?.id);
};

const bookOf = (a: ReturnType<typeof account>) =>
  String(a.store.listAddressBooks()[0]?.id);

describe("applyPatch", () => {
  it("sets and removes at paths whose parents exist, and refuses the rest", () => {
    const object = { a: { "b/c": 1, d: [1, 2] }, e: 1 };
    expect(
      applyPatch(object, { "a/b~1c": 2, "a/x": "y", e: null }).unwrap()
    ).toEqual({ a: { "b/c": 2, d: [1, 2], x: "y" } });
    expect(object.e).toBe(1);
    for (const patch of [
      { "missing/x": 1 },
      { "a/d/0": 5 },
      { a: {}, "a/x": 1 },
    ]) {
      expect(applyPatch(object, patch)).toMatchObject({
        error: { type: "invalidPatch" },
      });
    }
  });
});

describe("applyPatch and the prototype", () => {
  it("refuses __proto__, constructor and prototype tokens and steps only into own keys", () => {
    for (const path of [
      "__proto__/polluted",
      "constructor/prototype/polluted",
      "a/__proto__",
      "toString/x",
    ]) {
      expect(
        applyPatch({ a: {} }, JSON.parse(`{"${path}": "yes"}`))
      ).toMatchObject({ error: { type: "invalidPatch" } });
    }
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
  });

  it("refuses addressBookIds beside an addressBookIds/<id> path", async () => {
    const a = account();
    const book = bookOf(a);
    const { id } = a.store
      .createCard({ addressBookIds: [book], card: {} })
      .unwrap();
    const set = await ok(a, "ContactCard/set", {
      update: {
        [id]: {
          addressBookIds: { [book]: true },
          [`addressBookIds/${book}`]: true,
        },
      },
    });
    expect(set.notUpdated).toMatchObject({ [id]: { type: "invalidPatch" } });
  });
});

describe("ContactCard/get and the Response budget", () => {
  it("refuses cards past the budget from their sizes, before any card's JSON is read", async () => {
    const a = account();
    const book = bookOf(a);
    const note = "x".repeat(250 * 1024);
    const ids = Array.from(
      { length: 70 },
      (_, i) =>
        a.store
          .createCard({
            addressBookIds: [book],
            card: { notes: { n: { note } }, uid: `big${i}` },
          })
          .unwrap().id
    );
    const exec = vi.spyOn(a.db, "exec");
    expect(await call(a, "ContactCard/get", { ids })).toMatchObject([
      "error",
      { type: "requestTooLarge" },
    ]);
    const rows = exec.mock.results.flatMap(
      (result) => result.value as Record<string, unknown>[]
    );
    expect(rows.length).toBeGreaterThan(0);
    expect(rows.filter((row) => "cardJson" in row)).toEqual([]);
    exec.mockRestore();
    expect(
      await field(a, "ContactCard/get", { ids: ids.slice(0, 2) }, "list")
    ).toHaveLength(2);
  });
});

describe("ContactCard", () => {
  it("creates with what the server set reported, and gets the card back with its books", async () => {
    const a = account();
    const book = bookOf(a);
    const { state } = await ok(a, "ContactCard/get", { ids: [] });
    const set = await ok(a, "ContactCard/set", {
      create: {
        c1: {
          addressBookIds: { [book]: true },
          emails: {
            e1: { address: "alice@example.com", contexts: { work: true } },
          },
          "example.com:x": { kept: [1, 2] },
          name: { full: "Alice Example" },
        },
        noBook: { name: { full: "x" } },
        withId: { addressBookIds: { [book]: true }, id: "5" },
      },
    });
    const created = (set.created as Objects).c1 ?? {};
    expect(created).toEqual({
      "@type": "Card",
      created: expect.any(String),
      id: expect.any(String),
      uid: expect.stringMatching(/^urn:uuid:/u),
      updated: expect.any(String),
      version: "1.0",
    });
    expect(set.notCreated).toMatchObject({
      noBook: { properties: ["addressBookIds"], type: "invalidProperties" },
      withId: { properties: ["id"], type: "invalidProperties" },
    });
    const id = String(created.id);
    const [card] = (await field(
      a,
      "ContactCard/get",
      { ids: [id, "999"] },
      "list"
    )) as Objects[];
    expect(card).toEqual({
      ...created,
      addressBookIds: { [book]: true },
      emails: {
        e1: { address: "alice@example.com", contexts: { work: true } },
      },
      "example.com:x": { kept: [1, 2] },
      name: { full: "Alice Example" },
    });
    expect(
      await field(
        a,
        "ContactCard/get",
        { ids: [id], properties: ["name", "phones"] },
        "list"
      )
    ).toEqual([{ id, name: { full: "Alice Example" } }]);
    expect(
      await ok(a, "ContactCard/changes", { sinceState: state })
    ).toMatchObject({
      created: [id],
      destroyed: [],
      updated: [],
    });
  });

  it("patches paths inside the card and its books, reporting the server's updated", async () => {
    const a = account();
    const book = bookOf(a);
    const other = await createBook(a, "Other");
    const created = await ok(a, "ContactCard/set", {
      create: {
        c: {
          addressBookIds: { [book]: true },
          emails: { e1: { address: "a@example.com" } },
          name: { full: "Alice" },
        },
      },
    });
    const id = String((created.created as Objects).c?.id);
    const update = await ok(a, "ContactCard/set", {
      update: {
        [id]: {
          [`addressBookIds/${other}`]: true,
          "emails/home1": { address: "home@example.com" },
          id,
          "name/full": "Alice Patched",
        },
        missing: { "name/full": "x" },
      },
    });
    expect(update.updated).toEqual({ [id]: { updated: expect.any(String) } });
    expect(update.notUpdated).toMatchObject({ missing: { type: "notFound" } });
    const [card] = (await field(
      a,
      "ContactCard/get",
      { ids: [id] },
      "list"
    )) as Objects[];
    expect(card).toMatchObject({
      addressBookIds: { [book]: true, [other]: true },
      emails: {
        e1: { address: "a@example.com" },
        home1: { address: "home@example.com" },
      },
      name: { full: "Alice Patched" },
    });
    const refused = await ok(a, "ContactCard/set", {
      update: {
        [id]: { "phones/p1/number": "1" },
      },
    });
    expect(refused.notUpdated).toMatchObject({
      [id]: { type: "invalidPatch" },
    });
    const uid = await ok(a, "ContactCard/set", {
      update: { [id]: { uid: "new" } },
    });
    expect(uid.notUpdated).toMatchObject({
      [id]: { properties: ["uid"], type: "invalidProperties" },
    });
    const books = await ok(a, "ContactCard/set", {
      update: {
        [id]: {
          [`addressBookIds/${book}`]: null,
          [`addressBookIds/${other}`]: null,
        },
      },
    });
    expect(books.notUpdated).toMatchObject({
      [id]: { properties: ["addressBookIds"] },
    });
  });

  it("puts a card in a book made earlier in the request, and a duplicate uid names the card", async () => {
    const a = account();
    const response = await request(a, [
      [
        "AddressBook/set",
        { accountId: a.id, create: { b: { name: "New" } } },
        "0",
      ],
      [
        "ContactCard/set",
        {
          accountId: a.id,
          create: {
            c: { addressBookIds: { "#b": true }, uid: "u1" },
            d: { addressBookIds: { "#b": true }, uid: "u1" },
          },
        },
        "1",
      ],
    ]);
    const set = response.methodResponses[1]?.[1] ?? {};
    const id = String((set.created as Objects).c?.id);
    expect(set.notCreated).toMatchObject({
      d: { existingId: id, type: "alreadyExists" },
    });
  });

  it("destroys, and a destroyed book takes its only cards with it", async () => {
    const a = account();
    const book = await createBook(a, "B");
    const set = await ok(a, "ContactCard/set", {
      create: { c: { addressBookIds: { [book]: true } } },
    });
    const id = String((set.created as Objects).c?.id);
    const { state } = await ok(a, "ContactCard/get", { ids: [] });
    expect(
      await field(a, "AddressBook/set", { destroy: [book] }, "notDestroyed")
    ).toMatchObject({ [book]: { type: "addressBookHasContents" } });
    await ok(a, "AddressBook/set", {
      destroy: [book],
      onDestroyRemoveContents: true,
    });
    expect(
      await ok(a, "ContactCard/changes", { sinceState: state })
    ).toMatchObject({
      destroyed: [id],
    });
    expect(
      await field(a, "ContactCard/set", { destroy: [id] }, "notDestroyed")
    ).toMatchObject({ [id]: { type: "notFound" } });
  });

  it("refuses a reader's writes", async () => {
    const reader = account("a2", "reader");
    expect(
      await call(reader, "ContactCard/set", { destroy: ["1"] })
    ).toMatchObject(["error", { type: "accountReadOnly" }]);
    expect(await field(reader, "ContactCard/get", {}, "list")).toEqual([]);
  });
});
