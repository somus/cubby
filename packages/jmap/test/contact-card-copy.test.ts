import { describe, expect, it } from "vitest";

import { destroyCardOriginals, handleRequest, readSourceCards } from "../src";
import type { RemoteAccount } from "../src";
import type { AccountBinding } from "../src/core/types";
import { account, config, ok, request, USING } from "./harness";
import type { Account } from "./harness";

const PHOTO = `data:image/jpeg;base64,${btoa("ÿØÿphoto")}`;

const refuse = () => Promise.reject(new Error("not for cards"));

/** A RemoteAccount over a local test Account for ContactCard/copy, recording what was asked. */
const remoteOf = (source: Account, allowed = true) => {
  const asked: (readonly string[])[] = [];
  const remote: RemoteAccount = {
    accountId: source.id,
    blobs: source.blobs,
    destroyCards: (ids, ifInState) =>
      Promise.resolve(destroyCardOriginals(source.binding, ids, ifInState)),
    destroyEmails: refuse,
    destroyEvents: refuse,
    readCards: (ids) => {
      asked.push(ids);
      return Promise.resolve(
        allowed ? readSourceCards(source.binding, ids) : null
      );
    },
    readEmails: refuse,
    readEvents: refuse,
    role: source.binding.role,
  };
  return { asked, remote };
};

const runAll = async (
  target: Account,
  remote: RemoteAccount,
  args: Record<string, unknown>
): Promise<[string, Record<string, unknown>][]> => {
  const result = await handleRequest(
    JSON.stringify({
      methodCalls: [
        ["ContactCard/copy", { accountId: target.id, ...args }, "c"],
      ],
      using: USING,
    }),
    {
      account: (id) => (id === target.id ? target.binding : null),
      remoteAccount: (id) => (id === remote.accountId ? remote : null),
      sessionState: "s",
    },
    config()
  );
  return result
    .unwrap()
    .methodResponses.map(([name, response]) => [name, response]);
};

const run = async (
  target: Account,
  remote: RemoteAccount,
  args: Record<string, unknown>
) => {
  const [first] = await runAll(target, remote, args);
  return first ?? ["none", {}];
};

const seed = (source: Account, card: Record<string, unknown> = {}) =>
  source.store
    .createCard({
      addressBookIds: [String(source.store.listAddressBooks()[0]?.id)],
      card: {
        "example.com:kept": { deep: [1] },
        media: { p: { kind: "photo", uri: PHOTO } },
        name: { full: "Ann" },
        uid: "urn:uuid:ann",
        ...card,
      },
    })
    .unwrap().id;

const defaultBook = (target: Account) =>
  String(target.store.listAddressBooks().find((book) => book.isDefault)?.id);

describe("ContactCard/copy", () => {
  it("reads the source once and creates each copy with the item's properties over the original's", async () => {
    const source = account("src", "reader");
    const target = account("dst", "member");
    const ann = seed(source);
    const bob = seed(source, { name: { full: "Bob" }, uid: "urn:uuid:bob" });
    const other = target.store.createAddressBook({ name: "Other" }).unwrap();
    const { asked, remote } = remoteOf(source);
    const [name, result] = await run(target, remote, {
      create: {
        a: { addressBookIds: { [other]: true }, id: ann },
        b: { id: bob, name: { full: "Robert" } },
        missing: { id: "999" },
      },
      fromAccountId: source.id,
    });
    expect(name).toBe("ContactCard/copy");
    expect(asked).toEqual([[ann, bob, "999"]]);
    expect(result).toMatchObject({
      fromAccountId: source.id,
      notCreated: { missing: { type: "notFound" } },
    });
    const created = result.created as Record<string, { id: string }>;
    const a = created.a?.id ?? "";
    const b = created.b?.id ?? "";
    const copies = target.store.getCards([a, b]);
    expect(copies.get(a)).toMatchObject({
      addressBookIds: [other],
      card: {
        "example.com:kept": { deep: [1] },
        media: { p: { kind: "photo", uri: PHOTO } },
        name: { full: "Ann" },
        uid: "urn:uuid:ann",
      },
    });
    expect(copies.get(b)).toMatchObject({
      addressBookIds: [defaultBook(target)],
      card: { name: { full: "Robert" }, uid: "urn:uuid:bob" },
    });
    // The source is unchanged, and a second copy of the same uid is alreadyExists.
    expect(source.store.getCards([ann, bob]).size).toBe(2);
    const [, again] = await run(target, remote, {
      create: { a: { id: ann } },
      fromAccountId: source.id,
    });
    expect(again.notCreated).toMatchObject({
      a: { existingId: a, type: "alreadyExists" },
    });
  });

  it("answers each copy of one call as if made alone: a later copy sees an earlier one's uid", async () => {
    const source = account("src", "reader");
    const target = account("dst", "member");
    const bob = seed(source, { name: { full: "Bob" }, uid: "urn:uuid:bob" });
    const { remote } = remoteOf(source);
    const [, result] = await run(target, remote, {
      create: {
        a: { id: bob },
        b: { id: bob },
        c: { addressBookIds: { 999: true }, id: bob, uid: "urn:uuid:other" },
        d: { id: bob, uid: "urn:uuid:other" },
      },
      fromAccountId: source.id,
    });
    const created = result.created as Record<string, { id: string }>;
    expect(Object.keys(created)).toEqual(["a", "d"]);
    expect(result.notCreated).toMatchObject({
      b: { existingId: created.a?.id, type: "alreadyExists" },
      c: { properties: ["addressBookIds"], type: "invalidProperties" },
    });
    expect(target.store.listCardIds()).toHaveLength(2);
  });

  it("copies from a local source Account too, and onSuccessDestroyOriginal destroys the originals there", async () => {
    const source = account("src", "member");
    const target = account("dst", "member");
    const ann = seed(source);
    const result = await request(
      [target, source],
      [
        [
          "ContactCard/copy",
          {
            accountId: target.id,
            create: { a: { id: ann } },
            fromAccountId: source.id,
            onSuccessDestroyOriginal: true,
          },
          "c",
        ],
      ]
    );
    const [copy, destroy] = result.methodResponses;
    expect(copy?.[0]).toBe("ContactCard/copy");
    expect(destroy).toEqual([
      "ContactCard/set",
      expect.objectContaining({ accountId: source.id, destroyed: [ann] }),
      "c",
    ]);
    expect(source.store.getCards([ann]).size).toBe(0);
  });

  it("onSuccessDestroyOriginal asks a remote source, and a reader there copies nothing", async () => {
    const writer = account("src", "member");
    const target = account("dst", "member");
    const ann = seed(writer);
    const all = await runAll(target, remoteOf(writer).remote, {
      create: { a: { id: ann } },
      fromAccountId: writer.id,
      onSuccessDestroyOriginal: true,
    });
    expect(all[1]).toEqual([
      "ContactCard/set",
      expect.objectContaining({ destroyed: [ann] }),
    ]);
    const reader = account("ro", "reader");
    const kept = seed(reader);
    expect(
      await run(target, remoteOf(reader).remote, {
        create: { a: { id: kept } },
        fromAccountId: reader.id,
        onSuccessDestroyOriginal: true,
      })
    ).toMatchObject(["error", { type: "accountReadOnly" }]);
    expect(reader.store.getCards([kept]).size).toBe(1);
  });

  it("reads the source's state as the caller sees it there, when they hold a share beside their Grant", async () => {
    const owner = account("src", "admin");
    owner.binding.sharing = {
      actor: {
        credential: null,
        principalId: "src",
        role: "admin",
        userId: "user-src",
      },
      enabled: true,
      targets: new Map([["p-b", { userId: "user-p-b" }]]),
    };
    const book = String(owner.store.listAddressBooks()[0]?.id);
    const ann = seed(owner);
    // A share change moves only its sharee's ContactCard state (ADR 0031).
    await ok(owner, "AddressBook/set", {
      update: {
        [book]: {
          "shareWith/p-b": {
            mayDelete: false,
            mayRead: true,
            mayShare: false,
            mayWrite: true,
          },
        },
      },
    });
    // The same Account as a member who also holds the share: their own state, with its floor.
    const binding: AccountBinding = {
      ...owner.binding,
      role: "member",
      subscriber: "user-p-b",
    };
    Object.defineProperty(binding, "shares", {
      enumerable: true,
      get: () => owner.store.shareAccess("p-b", "user-p-b"),
    });
    const source = { ...owner, binding };
    const { state } = await ok(source, "ContactCard/get", { ids: [] });
    const { state: everyUser } = await ok(owner, "ContactCard/get", {
      ids: [],
    });
    expect(state).not.toBe(everyUser);
    const target = account("dst", "member");
    const responses = await runAll(target, remoteOf(source).remote, {
      create: { a: { id: ann } },
      destroyFromIfInState: state,
      fromAccountId: source.id,
      ifFromInState: state,
      onSuccessDestroyOriginal: true,
    });
    expect(responses.map(([name]) => name)).toEqual([
      "ContactCard/copy",
      "ContactCard/set",
    ]);
    expect(responses[1]?.[1]).toMatchObject({
      destroyed: [ann],
      oldState: state,
    });
  });

  it("refuses cards past the copy's bound from their sizes, and a source that refuses the caller", async () => {
    const source = account("src", "reader");
    const target = account("dst", "member");
    const note = "x".repeat(250 * 1024);
    const ids = Array.from({ length: 40 }, (_, i) =>
      seed(source, { media: {}, notes: { n: { note } }, uid: `u${i}` })
    );
    expect(
      await run(target, remoteOf(source).remote, {
        create: Object.fromEntries(ids.map((id) => [`c${id}`, { id }])),
        fromAccountId: source.id,
      })
    ).toMatchObject(["error", { type: "requestTooLarge" }]);
    expect(
      await run(target, remoteOf(source, false).remote, {
        create: {},
        fromAccountId: source.id,
      })
    ).toMatchObject(["error", { type: "fromAccountNotFound" }]);
  });
});
