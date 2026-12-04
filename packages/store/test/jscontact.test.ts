import { describe, expect, test } from "vitest";

import {
  checkCard,
  deriveCardColumns,
  foldWords,
  searchFormOf,
  utcDateTimeOf,
} from "../src/contacts/jscontact";

const card = (extra: Record<string, unknown> = {}) => ({
  "@type": "Card",
  uid: "urn:uuid:1",
  version: "1.0",
  ...extra,
});

const refused = (extra: Record<string, unknown>) => {
  const result = checkCard(card(extra));
  return result.isErr() ? result.error.properties : [];
};

describe("checkCard", () => {
  test("types the registered properties and names the top-level ones it refuses", () => {
    expect(checkCard(card({ name: { full: "Ann" } })).isOk()).toBe(true);
    expect(refused({ name: {} })).toEqual(["name"]);
    expect(refused({ emails: { e1: { label: "work" } } })).toEqual(["emails"]);
    expect(refused({ emails: { "not an id": { address: "a@b" } } })).toEqual([
      "emails",
    ]);
    expect(refused({ phones: { p: { number: "1", pref: 0 } } })).toEqual([
      "phones",
    ]);
    expect(refused({ created: "2026-10-01T00:00:00.000Z" })).toEqual([
      "created",
    ]);
    expect(refused({ kind: "Individual" })).toEqual(["kind"]);
    expect(refused({ members: { "urn:uuid:2": true } })).toEqual(["members"]);
    expect(
      checkCard(card({ kind: "group", members: { "urn:uuid:2": true } })).isOk()
    ).toBe(true);
    expect(
      refused({ emails: { e: { "@type": "Phone", address: "a@b" } } })
    ).toEqual(["emails"]);
    expect(refused({ version: "2.0" })).toEqual(["version"]);
    expect(checkCard({ uid: "x", version: "1.0" })).toMatchObject({
      error: { properties: ["@type"] },
    });
  });

  test("keeps unknown, vendor and vCard properties, and refuses badly named ones", () => {
    const kept = card({
      emails: {
        e1: { address: "a@example.com", vCardParams: { "x-foo": "Bar" } },
      },
      "example.com:flag": { deep: [1, { a: null }] },
      someUnknownProperty: true,
      vCardProps: [["x-foo", { group: "item1" }, "unknown", "World!"]],
    });
    const result = checkCard(kept);
    expect(result.isOk() && JSON.stringify(result.value)).toBe(
      JSON.stringify(kept)
    );
    // Most names of Object.prototype's members are unknown properties like any other; the three
    // that reach a prototype are refused, as names and as map keys.
    expect(refused({ hasOwnProperty: 1, toString: "x", valueOf: 1 })).toEqual(
      []
    );
    expect(
      refused(
        JSON.parse('{"constructor": "x", "prototype": 1, "__proto__": 1}')
      )
    ).toEqual(["constructor", "prototype", "__proto__"]);
    expect(
      refused(
        JSON.parse(
          '{"emails": {"__proto__": {"address": "a@b"}}, "phones": {"constructor": {"number": "1"}}}'
        )
      )
    ).toEqual(["emails", "phones"]);
    // Set members and keys at any depth, vendor properties' included.
    expect(
      refused(
        JSON.parse(
          '{"keywords": {"__proto__": true}, "emails": {"e": {"address": "a@b", "contexts": {"constructor": true}}}, "name": {"full": "A", "sortAs": {"prototype": "x"}}, "example.com:x": [{"__proto__": 1}]}'
        )
      )
    ).toEqual(["keywords", "emails", "name", "example.com:x"]);
    expect(refused({ Uid: "x" })).toEqual(["Uid"]);
    expect(refused({ extra: 1 })).toEqual(["extra"]);
    expect(refused({ "bad/name": 1 })).toEqual(["bad/name"]);
    expect(refused({ "example.com:a~b": 1 })).toEqual(["example.com:a~b"]);
  });

  test("bounds nesting and keys", () => {
    let deep: unknown = 1;
    for (let i = 0; i < 20; i += 1) {
      deep = { x: deep };
    }
    expect(checkCard(card({ "example.com:deep": deep })).isErr()).toBe(true);
    const wide = Object.fromEntries(
      Array.from({ length: 2001 }, (_, i) => [`k${i}`, true])
    );
    expect(checkCard(card({ keywords: wide })).isErr()).toBe(true);
  });
});

describe("derived columns", () => {
  test("come from the Card: kind, times, name keys, addresses and folded text", () => {
    const columns = deriveCardColumns(
      card({
        emails: {
          a: { address: "Ann@Example.com" },
          b: { address: "ann@example.com", label: "home" },
        },
        name: {
          components: [
            { kind: "given", value: "Ánn" },
            { kind: "surname", value: "Smith" },
          ],
        },
        organizations: { o: { name: "Acme", units: [{ name: "R&D" }] } },
        updated: "2026-10-02T00:00:00Z",
      }),
      { created: 5, updated: 6 }
    );
    expect(columns).toMatchObject({
      created: 5,
      emails: ["ann@example.com"],
      givenKey: "ÁNN".normalize("NFKD"),
      kind: "individual",
      surname2Key: null,
      surnameKey: "SMITH",
      uid: "urn:uuid:1",
      updated: Date.parse("2026-10-02T00:00:00Z"),
    });
    expect(columns.searchText).toBe(
      " ANN EXAMPLE COM  ANN EXAMPLE COM  HOME  ANN SMITH  ACME  R D "
    );
  });

  test("folding drops case and marks, and splits on anything but letters and digits", () => {
    expect(foldWords("Çé-dille_x 12ab")).toEqual(["CE", "DILLE", "X", "12AB"]);
    expect(searchFormOf([])).toBe(" ");
    expect(utcDateTimeOf(Date.parse("2026-10-01T00:00:00.120Z"))).toBe(
      "2026-10-01T00:00:00.12Z"
    );
    expect(utcDateTimeOf(Date.parse("2026-10-01T00:00:10.000Z"))).toBe(
      "2026-10-01T00:00:10Z"
    );
  });
});
