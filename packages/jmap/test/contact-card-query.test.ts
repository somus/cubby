import { describe, expect, it } from "vitest";

import { account, call, ok, request } from "./harness";

let seeded = 0;
const seed = (a: ReturnType<typeof account>, n: number) => {
  const book = String(a.store.listAddressBooks()[0]?.id);
  return Array.from(
    { length: n },
    (_, i) =>
      a.store
        .createCard({
          addressBookIds: [book],
          card: { name: { full: `Person ${i}` }, uid: `u${(seeded += 1)}` },
        })
        .unwrap().id
  );
};

describe("ContactCard/query", () => {
  it("pages every card as Bulwark 1.16.0 does, by position and limit with no sort", async () => {
    const a = account();
    const ids = seed(a, 7);
    const pages: string[] = [];
    for (let position = 0; ;) {
      // oxlint-disable-next-line no-await-in-loop -- one page after another, as the client pages
      const page = await ok(a, "ContactCard/query", { limit: 3, position });
      pages.push(...(page.ids as string[]));
      if ((page.ids as string[]).length < 3) {
        break;
      }
      position += 3;
    }
    expect(pages).toEqual(ids);
    expect(
      await ok(a, "ContactCard/query", { calculateTotal: true, limit: 2 })
    ).toMatchObject({
      canCalculateChanges: true,
      ids: ids.slice(0, 2),
      total: 7,
    });
  });

  it("searches by text and chains ContactCard/get to the ids, as Bulwark's search does", async () => {
    const a = account();
    const ids = seed(a, 12);
    const response = await request(a, [
      [
        "ContactCard/query",
        { accountId: a.id, filter: { text: "person 1" }, limit: 50 },
        "0",
      ],
      [
        "ContactCard/get",
        {
          "#ids": { name: "ContactCard/query", path: "/ids", resultOf: "0" },
          accountId: a.id,
          properties: ["name"],
        },
        "1",
      ],
    ]);
    // "1" is a word prefix of "1", "10" and "11".
    expect(response.methodResponses[0]?.[1].ids).toEqual([
      ids[1],
      ids[10],
      ids[11],
    ]);
    expect(response.methodResponses[1]?.[1].list).toHaveLength(3);
  });

  it("refuses unknown filters and sorts, and i;ascii-casemap on a name part", async () => {
    const a = account();
    for (const [args, type] of [
      [{ filter: { colour: "red" } }, "unsupportedFilter"],
      [
        { filter: { conditions: [{ x: 1 }], operator: "AND" } },
        "unsupportedFilter",
      ],
      [{ filter: { createdBefore: "yesterday" } }, "invalidArguments"],
      [
        { filter: { updatedAfter: "2026-13-01T00:00:00Z" } },
        "invalidArguments",
      ],
      [{ sort: [{ property: "name" }] }, "unsupportedSort"],
      [
        { sort: [{ collation: "i;ascii-casemap", property: "name/given" }] },
        "unsupportedSort",
      ],
    ] as const) {
      // oxlint-disable-next-line no-await-in-loop -- one refusal after another
      expect(await call(a, "ContactCard/query", args)).toMatchObject([
        "error",
        { type },
      ]);
    }
    expect(
      await ok(a, "ContactCard/query", {
        sort: [{ collation: "i;ascii-casemap", property: "created" }],
      })
    ).toMatchObject({ ids: [] });
  });
});

describe("ContactCard/queryChanges", () => {
  it("adds a created card at its index and removes a destroyed one", async () => {
    const a = account();
    const [first] = seed(a, 2);
    const args = {
      filter: { inAddressBook: String(a.store.listAddressBooks()[0]?.id) },
      sort: [{ isAscending: true, property: "created" }],
    };
    const { queryState } = await ok(a, "ContactCard/query", args);
    expect(
      await ok(a, "ContactCard/queryChanges", {
        ...args,
        sinceQueryState: queryState,
      })
    ).toMatchObject({ added: [], newQueryState: queryState, removed: [] });
    const [added] = seed(a, 1);
    a.store.destroyCard(String(first)).unwrap();
    expect(
      await ok(a, "ContactCard/queryChanges", {
        ...args,
        sinceQueryState: queryState,
      })
    ).toMatchObject({
      added: [{ id: added, index: 1 }],
      removed: [first],
    });
  });
});
