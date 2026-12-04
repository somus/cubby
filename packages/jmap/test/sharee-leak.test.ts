// No id, count or content of an Address book or card a sharee cannot read leaves any method
// (ADR 0031; RFC 9610 §2, RFC 8621 §9.5): a property test over random books, cards and shares,
// calling every registered method with every id there is.
import * as fc from "fast-check";
import { describe, expect, it } from "vitest";

import type { AccountBinding } from "../src/core/types";
import { METHODS } from "../src/methods";
import { account, request, USING } from "./harness";
import type { Account, Call } from "./harness";

const CORE = "urn:ietf:params:jmap:core";
const CONTACTS = "urn:ietf:params:jmap:contacts";
const PRINCIPALS = "urn:ietf:params:jmap:principals";
/** RFC 8620 `maxCallsInRequest`. */
const CALLS_PER_REQUEST = 16;

interface World {
  /** For each of 4 extra books, whether it is shared with the sharee, and with what rights. */
  shared: ("none" | "lr" | "lrwite")[];
  /** For each card, the books (0 = default, 1..4 the extra ones) it is in. */
  cards: number[][];
  /** Cards the owner moves after the sharee's first look, by index, and to which books. */
  moves: [card: number, books: number[]][];
}

const booksArbitrary = fc.uniqueArray(fc.integer({ max: 4, min: 0 }), {
  maxLength: 3,
  minLength: 1,
});

const worldOf: fc.Arbitrary<World> = fc.record({
  cards: fc.array(booksArbitrary, { maxLength: 12, minLength: 1 }),
  moves: fc.array(fc.tuple(fc.integer({ max: 11, min: 0 }), booksArbitrary), {
    maxLength: 6,
  }),
  shared: fc.array(fc.constantFrom("none", "lr", "lrwite"), {
    maxLength: 4,
    minLength: 4,
  }) as fc.Arbitrary<World["shared"]>,
});

/** The sharee's view of `owner`, their shares read for each call, as the Account binds them. */
const asSharee = (owner: Account): Account => {
  const binding: AccountBinding = {
    ...owner.binding,
    capabilities: new Set([CORE, CONTACTS]),
    role: "reader",
    sharesOnly: true,
    subscriber: "user-p",
  };
  Object.defineProperty(binding, "shares", {
    enumerable: true,
    get: () => owner.store.shareAccess("p", "user-p"),
  });
  return { ...owner, binding };
};

/** The properties whose values are ids, or lists of ids or of objects with one. */
const ID_PROPERTIES = new Set([
  "id",
  "ids",
  "created",
  "updated",
  "destroyed",
  "added",
  "removed",
  "existingId",
]);

const idOf = (entry: unknown): string | null => {
  if (typeof entry === "string") {
    return entry;
  }
  return entry && typeof entry === "object" && "id" in entry
    ? String((entry as { id: unknown }).id)
    : null;
};

/** The ids one property names directly, into `into`. */
const addIds = (key: string, item: unknown, into: Set<string>): void => {
  if (ID_PROPERTIES.has(key)) {
    for (const entry of Array.isArray(item) ? item : [item]) {
      const id = idOf(entry);
      if (id !== null) {
        into.add(id);
      }
    }
  }
  if (key === "addressBookIds" && item && typeof item === "object") {
    for (const book of Object.keys(item)) {
      into.add(`book:${book}`);
    }
  }
};

/** Every id a response names: in id properties, and each `addressBookIds` key as `book:<id>`. */
const idsIn = (value: unknown, into = new Set<string>()): Set<string> => {
  if (Array.isArray(value)) {
    for (const item of value) {
      idsIn(item, into);
    }
  } else if (value && typeof value === "object") {
    for (const [key, item] of Object.entries(value)) {
      addIds(key, item, into);
      idsIn(item, into);
    }
  }
  return into;
};

/** The owner's books and cards for a world, shared as it says. */
const seed = (owner: Account, world: World) => {
  const { store } = owner;
  const books = [
    String(store.listAddressBooks()[0]?.id),
    ...[1, 2, 3, 4].map((n) =>
      store.createAddressBook({ name: `Book ${n}` }).unwrap()
    ),
  ];
  for (const [index, rights] of world.shared.entries()) {
    if (rights !== "none") {
      store
        .setAddressBookShares(
          books[index + 1] ?? "",
          [{ letters: rights, principalId: "p" }],
          {
            actor: {
              credential: null,
              principalId: "a1",
              role: "admin",
              userId: "owner",
            },
            targets: new Map([["p", { userId: "user-p" }]]),
          }
        )
        .unwrap();
    }
  }
  const cards = world.cards.map(
    (inBooks, n) =>
      store
        .createCard({
          addressBookIds: inBooks.map((b) => books[b] ?? ""),
          card: {
            "@type": "Card",
            name: { full: `Person ${n}` },
            uid: `u${n}`,
            version: "1.0",
          },
        })
        .unwrap().id
  );
  const readable = new Set(
    books.filter((_, index) => (world.shared[index - 1] ?? "none") !== "none")
  );
  const visible = () =>
    new Set(
      cards.filter((id) =>
        (store.getCards([id]).get(id)?.addressBookIds ?? []).some((b) =>
          readable.has(b)
        )
      )
    );
  return { books, cards, readable, visible };
};

/** The arguments every method gets: every id, and the sharee's states where it takes one. */
const argsFor = (
  name: string,
  ids: string[],
  states: { book: string; card: string; query: string }
): Record<string, unknown> => ({
  accountId: "a1",
  ids,
  ...(name.endsWith("/changes")
    ? {
        sinceState: name.startsWith("AddressBook") ? states.book : states.card,
      }
    : {}),
  ...(name.endsWith("/queryChanges")
    ? { calculateTotal: true, sinceQueryState: states.query }
    : {}),
  ...(name === "ContactCard/query"
    ? { calculateTotal: true, filter: { text: "Person" } }
    : {}),
});

/** Every registered method, in Requests of 16 calls; each answer with the method that made it. */
const callEvery = async (
  sharee: Account,
  ids: string[],
  states: { book: string; card: string; query: string }
): Promise<[method: string, name: string, args: Record<string, unknown>][]> => {
  const calls: Call[] = [...METHODS.keys()].map((name, n) => [
    name,
    argsFor(name, ids, states),
    `m${n}`,
  ]);
  const batches = Array.from(
    { length: Math.ceil(calls.length / CALLS_PER_REQUEST) },
    (_, n) => calls.slice(n * CALLS_PER_REQUEST, (n + 1) * CALLS_PER_REQUEST)
  );
  const responses = await Promise.all(
    batches.map((batch) =>
      request(sharee, batch, { using: [...USING, PRINCIPALS] })
    )
  );
  return responses
    .flatMap((response) => response.methodResponses)
    .map(([name, args], index) => [calls[index]?.[0] ?? "", name, args]);
};

const sortedIds = (list: unknown): string[] =>
  [...new Set((list as { id: string }[]).map((entry) => entry.id))].toSorted();

/** The sharee's first look: the states their later calls start from. */
const firstLook = async (sharee: Account) => {
  const first = await request(
    sharee,
    [
      ["AddressBook/get", { accountId: "a1" }, "b"],
      ["ContactCard/get", { accountId: "a1" }, "c"],
      ["ContactCard/query", { accountId: "a1" }, "q"],
    ],
    { using: [CORE, CONTACTS] }
  );
  const [bookGet, cardGet, cardQuery] = first.methodResponses;
  return {
    book: String(bookGet?.[1].state),
    card: String(cardGet?.[1].state),
    query: String(cardQuery?.[1].queryState),
  };
};

/**
 * The owner's moves of the world, and every card readable at any moment from the first look on:
 * those, and no other, may be reported.
 */
const moveCards = (
  owner: Account,
  world: World,
  seeded: ReturnType<typeof seed>
): Set<string> => {
  const { books, cards, visible } = seeded;
  const everSeen = visible();
  for (const [index, inBooks] of world.moves) {
    const id = cards[index % cards.length] ?? "";
    const current = owner.store.getCards([id]).get(id);
    owner.store
      .replaceCard(id, {
        addressBookIds: inBooks.map((b) => books[b] ?? ""),
        card: current?.card,
      })
      .unwrap();
    for (const card of visible()) {
      everSeen.add(card);
    }
  }
  return everSeen;
};

/** Whether a response may name the id: a book the sharee reads, or a card they have read. */
const mayName = (
  id: string,
  seeded: ReturnType<typeof seed>,
  everSeen: ReadonlySet<string>
): boolean => {
  if (id.startsWith("book:")) {
    return seeded.readable.has(id.slice(5));
  }
  return (
    !seeded.cards.includes(id) || seeded.books.includes(id) || everSeen.has(id)
  );
};

/** An id no book or card has: what an invisible one must answer like. */
const MISSING = "9999";

type SetAnswer = Record<string, Record<string, unknown> | null | undefined>;

/** A book the sharee may add cards to, if any. */
const writableBook = (
  seeded: ReturnType<typeof seed>,
  world: World
): string | undefined =>
  seeded.books.find((_, index) => world.shared[index - 1] === "lrwite");

/** The sharee's writes over every id: a card per owner uid, then updates and destroys of all. */
const writeEvery = async (
  sharee: Account,
  seeded: ReturnType<typeof seed>,
  world: World
): Promise<[method: string, args: SetAnswer][]> => {
  const { books, cards } = seeded;
  const into = writableBook(seeded, world) ?? books[0] ?? "";
  const create = Object.fromEntries(
    world.cards.map((_, n) => [
      `k${n}`,
      {
        addressBookIds: { [into]: true },
        name: { full: "Same uid" },
        uid: `u${n}`,
      },
    ])
  );
  const each = (ids: string[], patch: Record<string, unknown>) =>
    Object.fromEntries([...ids, MISSING].map((id) => [id, patch]));
  const response = await request(
    sharee,
    [
      ["ContactCard/set", { accountId: "a1", create }, "c"],
      [
        "ContactCard/set",
        { accountId: "a1", update: each(cards, { "name/full": "Renamed" }) },
        "u",
      ],
      [
        "AddressBook/set",
        {
          accountId: "a1",
          update: each(books, {
            "shareWith/q": { mayRead: true },
          }),
        },
        "s",
      ],
      [
        "ContactCard/set",
        { accountId: "a1", destroy: [...cards, MISSING] },
        "d",
      ],
      [
        "AddressBook/set",
        { accountId: "a1", destroy: [...books.slice(1), MISSING] },
        "x",
      ],
    ],
    { using: [CORE, CONTACTS] }
  );
  return response.methodResponses.map(([name, args]) => [
    name,
    args as SetAnswer,
  ]);
};

/** Each refusal of an id the sharee cannot see is the refusal of one that does not exist. */
const refusedAsMissing = (
  answer: SetAnswer,
  ids: readonly string[],
  hidden: (id: string) => boolean
): void => {
  const refused = {
    ...answer.notUpdated,
    ...answer.notDestroyed,
  } as Record<string, unknown>;
  // The id itself may appear in the description; nothing else may differ.
  const shape = (id: string) =>
    JSON.stringify(refused[id] ?? null).replaceAll(id, "<id>");
  for (const id of ids.filter(hidden)) {
    expect(shape(id), `${id} answers as missing`).toBe(shape(MISSING));
  }
};

/** A created card's uid clash with a card the sharee cannot see is told taken, with no id. */
const uidsTaken = (
  created: SetAnswer | undefined,
  seeded: ReturnType<typeof seed>,
  seen: ReadonlySet<string>
): void => {
  for (const [n, refusal] of Object.entries(created?.notCreated ?? {})) {
    const holder = seeded.cards[Number(n.slice(1))] ?? "";
    if (!seen.has(holder)) {
      expect(refusal).toMatchObject({
        properties: ["uid"],
        type: "invalidProperties",
      });
    }
  }
};

/**
 * The sharee's writes (`writeEvery`): a taken uid names only a card they see, and each invisible
 * id is refused exactly as a missing one.
 */
const checkWrites = async (
  sharee: Account,
  seeded: ReturnType<typeof seed>,
  world: World,
  everSeen: ReadonlySet<string>
): Promise<void> => {
  const seen = seeded.visible();
  const writes = await writeEvery(sharee, seeded, world);
  for (const [method, args] of writes) {
    expect(method).not.toBe("error");
    for (const id of idsIn({ ...args, notFound: [] })) {
      expect(mayName(id, seeded, everSeen), `${method} names ${id}`).toBe(true);
    }
  }
  const [created, updated, shared, destroyed, booksDestroyed] = writes.map(
    ([, args]) => args
  );
  if (writableBook(seeded, world) !== undefined) {
    uidsTaken(created, seeded, seen);
  }
  const hiddenCard = (id: string) => !seen.has(id);
  const hiddenBook = (id: string) => !seeded.readable.has(id);
  refusedAsMissing(updated ?? {}, seeded.cards, hiddenCard);
  refusedAsMissing(destroyed ?? {}, seeded.cards, hiddenCard);
  refusedAsMissing(shared ?? {}, seeded.books, hiddenBook);
  refusedAsMissing(booksDestroyed ?? {}, seeded.books.slice(1), hiddenBook);
};

describe("a sharee sees nothing they cannot read", () => {
  it("holds for every method, before and after the owner's changes", async () => {
    await fc.assert(
      fc.asyncProperty(worldOf, async (world) => {
        const owner = account("a1");
        const seeded = seed(owner, world);
        const sharee = asSharee(owner);
        const states = await firstLook(sharee);
        const everSeen = moveCards(owner, world, seeded);
        const answers = await callEvery(
          sharee,
          [...seeded.books, ...seeded.cards],
          states
        );
        // Only Contacts methods, and Core/echo, answer a sharee at all; echo returns its own call.
        const answered = answers.filter(
          ([method, name]) => name !== "error" && method !== "Core/echo"
        );
        for (const [method, , args] of answered) {
          expect(method).toMatch(/^(?:AddressBook|ContactCard)\//u);
          for (const id of idsIn({ ...args, notFound: [] })) {
            expect(mayName(id, seeded, everSeen), `${method} names ${id}`).toBe(
              true
            );
          }
        }
        const answer = (method: string) =>
          answered.find(([name]) => name === method)?.[2] ?? {};
        const seen = seeded.visible();
        expect(answer("ContactCard/query").total).toBe(seen.size);
        expect(sortedIds(answer("AddressBook/get").list)).toEqual(
          [...seeded.readable].toSorted()
        );
        expect(sortedIds(answer("ContactCard/get").list)).toEqual(
          [...seen].toSorted()
        );
        await checkWrites(sharee, seeded, world, everSeen);
      }),
      { numRuns: 40 }
    );
  });
});
