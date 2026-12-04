import type { ShareTarget } from "@cubby/store";
import { describe, expect, it } from "vitest";

import type { AccountBinding } from "../src/core/types";
import { account, call, ok, request, USING } from "./harness";
import type { Account } from "./harness";

const PRINCIPALS = "urn:ietf:params:jmap:principals";

const READ = {
  mayDelete: false,
  mayRead: true,
  mayShare: false,
  mayWrite: false,
};
const READ_WRITE = { ...READ, mayWrite: true };
const MANAGER = {
  mayDelete: true,
  mayRead: true,
  mayShare: true,
  mayWrite: true,
};

const targets = (...ids: string[]): Map<string, ShareTarget> =>
  new Map(ids.map((id) => [id, { userId: `user-${id}` }]));

/** The owner, as the Account DO binds them: sharing on, the edge's targets. */
const owner = (...principals: string[]): Account => {
  const a = account("a1");
  a.binding.sharing = {
    actor: {
      credential: { kind: "appPassword", label: "Bulwark" },
      principalId: "a1",
      role: "admin",
      userId: "user-a1",
    },
    enabled: true,
    targets: targets(...principals),
  };
  return a;
};

/** The same Account as a sharee with no Grant sees it: their shares read for each call. */
const sharee = (a: Account, principalId: string): Account => {
  const userId = `user-${principalId}`;
  const binding: AccountBinding = {
    ...a.binding,
    role: "reader",
    sharesOnly: true,
    sharing: {
      actor: { credential: null, principalId, role: null, userId },
      enabled: true,
      targets: targets("p-c", "p-d"),
    },
    subscriber: userId,
  };
  Object.defineProperty(binding, "shares", {
    enumerable: true,
    get: () => a.store.shareAccess(principalId, userId),
  });
  return { ...a, binding };
};

const defaultBook = (a: Account): string =>
  String(a.store.listAddressBooks()[0]?.id);

const card = (a: Account, books: string[], uid: string): string =>
  a.store
    .createCard({
      addressBookIds: books,
      card: { "@type": "Card", name: { full: uid }, uid, version: "1.0" },
    })
    .unwrap().id;

describe("AddressBook sharing", () => {
  it("takes Bulwark's one-sharee write with every key and lists it back", async () => {
    const a = owner("p-b");
    const book = defaultBook(a);
    const set = await ok(a, "AddressBook/set", {
      update: { [book]: { "shareWith/p-b": READ_WRITE } },
    });
    expect(Object.keys(set.updated as object)).toEqual([book]);
    const read = await ok(a, "AddressBook/get", { ids: [book] });
    const [got] = read.list as Record<string, unknown>[];
    expect(got?.shareWith).toEqual({ "p-b": READ_WRITE });
    expect(got?.myRights).toEqual({ ...MANAGER, mayDelete: false });
    // A right granted alone brings mayRead, and the stored value is reported.
    const alone = await ok(a, "AddressBook/set", {
      update: { [book]: { shareWith: { "p-b": { mayWrite: true } } } },
    });
    expect(alone.updated).toEqual({
      [book]: { shareWith: { "p-b": READ_WRITE } },
    });
    const removed = await ok(a, "AddressBook/set", {
      update: { [book]: { "shareWith/p-b": null } },
    });
    expect(removed.updated).toEqual({ [book]: null });
    expect(a.store.addressBookShares().size).toBe(0);
  });

  it("refuses an unknown Principal, the owner, and every share while sharing is off", async () => {
    const a = owner("p-b");
    const book = defaultBook(a);
    const refused = await ok(a, "AddressBook/set", {
      update: {
        [book]: { "shareWith/p-x": READ },
      },
    });
    expect(refused.notUpdated).toMatchObject({
      [book]: { properties: ["shareWith/p-x"], type: "invalidProperties" },
    });
    const self = await ok(a, "AddressBook/set", {
      update: { [book]: { "shareWith/a1": READ } },
    });
    expect(self.notUpdated).toMatchObject({
      [book]: { type: "invalidProperties" },
    });
    const created = await ok(a, "AddressBook/set", {
      create: { team: { name: "Team", shareWith: { "p-x": READ } } },
    });
    expect(created.notCreated).toMatchObject({
      team: { type: "invalidProperties" },
    });
    expect(a.store.listAddressBooks()).toHaveLength(1);
    const off = owner("p-b");
    if (off.binding.sharing) {
      off.binding.sharing.enabled = false;
    }
    const offBook = defaultBook(off);
    const forbidden = await ok(off, "AddressBook/set", {
      update: { [offBook]: { "shareWith/p-b": READ } },
    });
    expect(forbidden.notUpdated).toMatchObject({
      [offBook]: { type: "forbidden" },
    });
    const offRead = await ok(off, "AddressBook/get", {});
    const [listed] = offRead.list as Record<string, unknown>[];
    expect(listed?.myRights).toMatchObject({ mayShare: false });
  });

  it("makes no book when the shares of its create are over a cap; one within them is reported", async () => {
    const principals = Array.from({ length: 51 }, (_, n) => `p-${n}`);
    const a = owner(...principals);
    const all = Object.fromEntries(principals.map((id) => [id, READ]));
    const over = await ok(a, "AddressBook/set", {
      create: { team: { name: "Team", shareWith: all } },
    });
    expect(over.notCreated).toMatchObject({ team: { type: "overQuota" } });
    expect(a.store.listAddressBooks()).toHaveLength(1);
    expect(a.store.addressBookShares().size).toBe(0);
    const within = await ok(a, "AddressBook/set", {
      create: {
        team: { name: "Team", shareWith: { "p-0": { mayWrite: true } } },
      },
    });
    const created = (within.created as Record<string, Record<string, unknown>>)
      .team;
    expect(created?.shareWith).toEqual({ "p-0": READ_WRITE });
    expect(a.store.addressBookShares().get(String(created?.id))?.size).toBe(1);
  });

  it("shows a sharee only the books shared with them, with their own isSubscribed", async () => {
    const a = owner("p-b");
    const shared = defaultBook(a);
    const hidden = a.store.createAddressBook({ name: "Hidden" }).unwrap();
    await ok(a, "AddressBook/set", {
      update: { [shared]: { "shareWith/p-b": READ } },
    });
    const b = sharee(a, "p-b");
    const got = await ok(b, "AddressBook/get", {
      ids: [shared, hidden],
    });
    expect(got.notFound).toEqual([hidden]);
    expect(got.list).toEqual([
      expect.objectContaining({
        id: shared,
        isSubscribed: true,
        myRights: READ,
        shareWith: { "p-b": READ },
      }),
    ]);
    const unsubscribe = await ok(b, "AddressBook/set", {
      update: { [shared]: { isSubscribed: false } },
    });
    expect(unsubscribe.updated).toEqual({ [shared]: null });
    expect(a.store.getAddressBook(shared)?.isSubscribed).toBe(true);
    const rename = await ok(b, "AddressBook/set", {
      update: { [shared]: { name: "Mine" }, [hidden]: { isSubscribed: true } },
    });
    expect(rename.notUpdated).toMatchObject({
      [hidden]: { type: "notFound" },
      [shared]: { type: "forbidden" },
    });
    const made = await ok(b, "AddressBook/set", {
      create: { mine: { name: "Mine" } },
    });
    expect(made.notCreated).toMatchObject({ mine: { type: "forbidden" } });
  });

  it("lets a manager sharee narrow another's preset, but not give what they lack", async () => {
    const a = owner("p-b", "p-c");
    const book = a.store.createAddressBook({ name: "Team" }).unwrap();
    await ok(a, "AddressBook/set", {
      update: {
        [book]: {
          "shareWith/p-b": { ...READ, mayShare: true },
          "shareWith/p-c": MANAGER,
        },
      },
    });
    const b = sharee(a, "p-b");
    const narrowed = await ok(b, "AddressBook/set", {
      update: { [book]: { "shareWith/p-c": READ } },
    });
    expect(narrowed.updated).toEqual({ [book]: null });
    const widened = await ok(b, "AddressBook/set", {
      update: { [book]: { "shareWith/p-d": READ_WRITE } },
    });
    expect(widened.notUpdated).toMatchObject({ [book]: { type: "forbidden" } });
  });
});

const cardsSetup = async () => {
  const a = owner("p-b");
  const shared = defaultBook(a);
  const hidden = a.store.createAddressBook({ name: "Hidden" }).unwrap();
  await ok(a, "AddressBook/set", {
    update: { [shared]: { "shareWith/p-b": READ_WRITE } },
  });
  const { state } = await ok(sharee(a, "p-b"), "ContactCard/get", {
    ids: [],
  });
  const both = card(a, [shared, hidden], "both");
  const secret = card(a, [hidden], "secret");
  const mine = card(a, [shared], "mine");
  return {
    a,
    b: sharee(a, "p-b"),
    both,
    hidden,
    mine,
    secret,
    shared,
    state,
  };
};

describe("a sharee's cards", () => {
  it("reads only cards in shared books, with only those books", async () => {
    const { b, both, mine, secret, shared } = await cardsSetup();
    const all = await ok(b, "ContactCard/get", {
      properties: ["addressBookIds"],
    });
    expect(all.list).toEqual([
      { addressBookIds: { [shared]: true }, id: both },
      { addressBookIds: { [shared]: true }, id: mine },
    ]);
    const asked = await ok(b, "ContactCard/get", { ids: [secret, mine] });
    expect(asked.notFound).toEqual([secret]);
    const found = await ok(b, "ContactCard/query", {});
    expect(found.ids).toEqual([both, mine]);
    expect(found.total ?? null).toBeNull();
  });

  it("lists only visible cards in changes and queryChanges", async () => {
    const { a, b, both, mine, state, secret } = await cardsSetup();
    const changes = await ok(b, "ContactCard/changes", { sinceState: state });
    expect(changes.created).toEqual([both, mine]);
    const { queryState } = await ok(b, "ContactCard/query", {});
    a.store
      .replaceCard(secret, {
        addressBookIds:
          a.store.getCards([secret]).get(secret)?.addressBookIds ?? [],
        card: {
          "@type": "Card",
          name: { full: "x" },
          uid: "secret",
          version: "1.0",
        },
      })
      .unwrap();
    const later = await ok(b, "ContactCard/queryChanges", {
      sinceQueryState: queryState,
    });
    expect(later.removed).toEqual([]);
    expect(later.added).toEqual([]);
  });

  it("refuses a content change of a card also in an unseen book, naming no book", async () => {
    const { b, both, mine, hidden, shared } = await cardsSetup();
    const set = await ok(b, "ContactCard/set", {
      update: {
        [both]: { "name/full": "Changed" },
        [mine]: { "name/full": "Changed" },
      },
    });
    expect(Object.keys(set.updated as object)).toEqual([mine]);
    const refusal = (
      set.notUpdated as Record<string, { type: string; description: string }>
    )[both];
    expect(refusal?.type).toBe("forbidden");
    expect(refusal?.description).not.toContain(hidden);
    // Taking it out of the shared book is theirs to do; it stays in the hidden one.
    const moved = await ok(b, "ContactCard/set", {
      update: { [both]: { addressBookIds: {} } },
    });
    expect(moved.notUpdated).toBeNull();
    const created = await ok(b, "ContactCard/set", {
      create: {
        here: { addressBookIds: { [shared]: true }, name: { full: "New" } },
        there: { addressBookIds: { [hidden]: true }, name: { full: "No" } },
      },
    });
    expect(Object.keys(created.created as object)).toEqual(["here"]);
    expect(created.notCreated).toMatchObject({
      there: { properties: ["addressBookIds"], type: "invalidProperties" },
    });
    const destroyed = await ok(b, "ContactCard/set", { destroy: [mine] });
    expect(destroyed.destroyed).toEqual([mine]);
  });

  it("is refused methods of capabilities the Account does not give them", async () => {
    const { a, b } = await cardsSetup();
    b.binding.capabilities = new Set([
      "urn:ietf:params:jmap:core",
      "urn:ietf:params:jmap:contacts",
    ]);
    expect(await call(b, "Mailbox/get", {})).toMatchObject([
      "error",
      { type: "accountNotSupportedByMethod" },
    ]);
    expect(
      await call(b, "CalendarEvent/set", { sendSchedulingMessages: true })
    ).toMatchObject(["error", { type: "accountNotSupportedByMethod" }]);
    const scheduling = sharee(a, "p-b");
    expect(
      await call(scheduling, "CalendarEvent/set", {
        sendSchedulingMessages: true,
      })
    ).toMatchObject(["error", { type: "forbidden" }]);
  });
});

describe("ShareNotification", () => {
  it("refuses a filter date that is not a UTCDate", async () => {
    const a = account("a1");
    const using = [...USING, PRINCIPALS];
    const cases = [
      ["2026", "error"],
      ["March 7, 2026", "error"],
      ["2026-03-07T00:00:00+01:00", "error"],
      ["2026-03-07T00:00:00.5Z", "ShareNotification/query"],
    ] as const;
    const answers = await Promise.all(
      cases.map(([after]) =>
        request(
          a,
          [
            [
              "ShareNotification/query",
              { accountId: "a1", filter: { after } },
              "q",
            ],
          ],
          { using }
        )
      )
    );
    expect(answers.map((answer) => answer.methodResponses[0]?.[0])).toEqual(
      cases.map(([, name]) => name)
    );
  });

  it("is the owner's, read, queried by created and destroyed", async () => {
    const a = account("a1");
    for (const [id, created] of [
      ["n-2", 2000],
      ["n-1", 1000],
    ] as const) {
      a.store.addShareNotification({
        changedBy: { email: "b@example.com", name: "B", principalId: "p-b" },
        created,
        id,
        name: "Contacts",
        newRights: READ,
        objectAccountId: "a2",
        objectId: "1",
        objectType: "AddressBook",
        oldRights: null,
      });
    }
    const using = [...USING, PRINCIPALS];
    const { methodResponses } = await request(
      a,
      [
        [
          "ShareNotification/query",
          {
            accountId: "a1",
            sort: [{ isAscending: true, property: "created" }],
          },
          "q",
        ],
        [
          "ShareNotification/get",
          {
            "#ids": {
              name: "ShareNotification/query",
              path: "/ids",
              resultOf: "q",
            },
            accountId: "a1",
          },
          "g",
        ],
        ["ShareNotification/set", { accountId: "a1", destroy: ["n-1"] }, "s"],
      ],
      { using }
    );
    const [query, get, set] = methodResponses;
    expect(query?.[1].ids).toEqual(["n-1", "n-2"]);
    const list = (get?.[1].list ?? []) as Record<string, unknown>[];
    expect(list[0]).toEqual({
      changedBy: { email: "b@example.com", name: "B", principalId: "p-b" },
      created: "1970-01-01T00:00:01Z",
      id: "n-1",
      name: "Contacts",
      newRights: READ,
      objectAccountId: "a2",
      objectId: "1",
      objectType: "AddressBook",
      oldRights: null,
    });
    expect(set?.[1].destroyed).toEqual(["n-1"]);
    const delegate = { ...a, binding: { ...a.binding, subscriber: "user-x" } };
    const { methodResponses: refused } = await request(
      delegate,
      [["ShareNotification/get", { accountId: "a1" }, "g"]],
      { using }
    );
    expect(refused[0]).toMatchObject([
      "error",
      { type: "accountNotSupportedByMethod" },
      "g",
    ]);
  });
});
