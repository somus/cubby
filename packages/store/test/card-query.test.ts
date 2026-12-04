import { describe, expect, test } from "vitest";

import { cardQueryIds, textPatterns } from "../src/contacts/card-query";
import type { CardFilter, CardSort } from "../src/contacts/card-query";
import { setup } from "./helpers";

const fixture = () => {
  const { store, db, clock } = setup();
  const main = String(store.listAddressBooks()[0]?.id);
  const work = store.createAddressBook({ name: "Work" }).unwrap();
  const add = (card: Record<string, unknown>, books = [main]) => {
    clock.now += 1000;
    return store.createCard({ addressBookIds: books, card }).unwrap().id;
  };
  const ann = add({
    emails: { e: { address: "ann.smith@example.com", label: "home" } },
    name: {
      components: [
        { kind: "given", value: "Ann" },
        { kind: "surname", value: "Smith" },
      ],
    },
    notes: { n: { note: "Met at the café" } },
    uid: "u-ann",
  });
  const bob = add(
    {
      name: {
        components: [
          { kind: "given", value: "Bob" },
          { kind: "surname", value: "Ånderson" },
        ],
      },
      organizations: { o: { name: "Smith & Co" } },
      phones: { p: { number: "+1-555-0100" } },
      uid: "u-bob",
    },
    [main, work]
  );
  const team = add(
    {
      kind: "group",
      members: { "u-ann": true },
      name: { full: "Team" },
      uid: "u-team",
    },
    [work]
  );
  const ids = (filter: CardFilter | null, sort: CardSort[] = []) => [
    ...cardQueryIds(db, filter, sort),
  ];
  return { ann, bob, ids, main, team, work };
};

describe("ContactCard query", () => {
  test("text matches every token as a word prefix, case and marks aside, and quoted phrases as words", () => {
    const { ann, bob, ids } = fixture();
    expect(ids({ text: "smi" })).toEqual([ann, bob]);
    expect(ids({ text: "ANN smi" })).toEqual([ann]);
    expect(ids({ text: "cafe" })).toEqual([ann]);
    expect(ids({ text: "anders" })).toEqual([bob]);
    expect(ids({ text: '"ann smith"' })).toEqual([ann]);
    expect(ids({ text: '"ann smi"' })).toEqual([]);
    expect(ids({ text: "555-01" })).toEqual([bob]);
    expect(ids({ text: "ann.smith@ex" })).toEqual([ann]);
    expect(ids({ text: "nobody" })).toEqual([]);
    expect(textPatterns(`a 'b c' "d \\" e" f'g`)).toEqual([
      " A",
      " B C ",
      " D E ",
      " F G",
    ]);
  });

  test("a field condition reads only that field", () => {
    const { ann, bob, ids } = fixture();
    expect(ids({ name: "smith" })).toEqual([ann]);
    expect(ids({ organization: "smith" })).toEqual([bob]);
    expect(ids({ "name/surname": "and" })).toEqual([bob]);
    expect(ids({ "name/given": "smith" })).toEqual([]);
    expect(ids({ email: "home" })).toEqual([ann]);
    expect(ids({ phone: "0100" })).toEqual([bob]);
    expect(ids({ note: "met" })).toEqual([ann]);
    expect(ids({ conditions: [{ name: "smith" }], operator: "NOT" })).toEqual(
      ids(null).filter((id) => id !== ann)
    );
    expect(
      ids({ conditions: [{ name: "ann" }, { phone: "555" }], operator: "OR" })
    ).toEqual([ann, bob]);
  });

  test("books, uid, kind, members and dates", () => {
    const { ann, bob, ids, team, work } = fixture();
    expect(ids({ inAddressBook: work })).toEqual([bob, team]);
    expect(ids({ inAddressBook: "999" })).toEqual([]);
    expect(ids({ uid: "u-bob" })).toEqual([bob]);
    expect(ids({ kind: "group" })).toEqual([team]);
    expect(ids({ hasMember: "u-ann" })).toEqual([team]);
    const second = Date.parse("2026-10-01T00:00:02Z");
    expect(ids({ createdBefore: second })).toEqual([ann]);
    expect(ids({ updatedAfter: second })).toEqual([bob, team]);
    expect(
      ids({ conditions: [{ inAddressBook: work }], operator: "NOT" })
    ).toEqual([ann]);
  });

  test("sorts by name parts with cards lacking one last, and by dates", () => {
    const { ann, bob, ids, team } = fixture();
    expect(
      ids(null, [{ isAscending: true, property: "name/surname" }])
    ).toEqual([bob, ann, team]);
    expect(ids(null, [{ isAscending: false, property: "name/given" }])).toEqual(
      [bob, ann, team]
    );
    expect(ids(null, [{ isAscending: false, property: "created" }])).toEqual([
      team,
      bob,
      ann,
    ]);
  });
});
