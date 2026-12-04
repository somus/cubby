// Properties: any Card reads back from its vCard, 3.0 or 4.0, as itself; every line is folded within
// 75 octets; and no text from the Card breaks the vCard's structure.
import * as fc from "fast-check";
import { describe, expect, test } from "vitest";

import { cardOf, vcardOf } from "../src/index";
import type { Card } from "../src/index";
import { card } from "./helpers";

const UNSAFE = new Set(["__proto__", "constructor", "prototype"]);
const dictionary = <T>(key: fc.Arbitrary<string>, value: fc.Arbitrary<T>) =>
  fc.dictionary(key, value, { maxKeys: 3, noNullPrototype: true });
const text = fc.string({ maxLength: 40, unit: "binary" });
const key = text.filter((each) => each !== "" && !UNSAFE.has(each));
const id = fc
  .stringMatching(/^[A-Za-z0-9_-]{1,8}$/u)
  .filter((each) => !UNSAFE.has(each));
const set = (...values: string[]) =>
  dictionary(fc.constantFrom(...values), fc.constant(true as const));

const common = {
  contexts: set("private", "work", "other", "x-custom"),
  label: fc.oneof(text, fc.constantFrom("Other", "HomePage", "Mobile")),
  pref: fc.integer({ max: 100, min: 1 }),
};

const partialDate = fc.record(
  {
    day: fc.integer({ max: 28, min: 1 }),
    month: fc.integer({ max: 12, min: 1 }),
    year: fc.integer({ max: 2100, min: 1900 }),
  },
  { requiredKeys: [] }
);
const timestamp = fc
  .date({
    max: new Date("2099-12-31T00:00:00Z"),
    min: new Date("1970-01-01T00:00:00Z"),
    noInvalidDate: true,
  })
  .map((date) => `${date.toISOString().slice(0, 19)}Z`);

const cardArbitrary: fc.Arbitrary<Card> = fc.record(
  {
    "@type": fc.constant("Card"),
    addresses: dictionary(
      id,
      fc.record(
        {
          components: fc.array(
            fc.record({
              kind: fc.constantFrom(
                "name",
                "locality",
                "region",
                "postcode",
                "country",
                "apartment"
              ),
              value: text.filter((each) => each !== ""),
            }),
            { maxLength: 3 }
          ),
          contexts: common.contexts,
          countryCode: fc.constantFrom("us", "de"),
          full: text,
          label: common.label,
          pref: common.pref,
        },
        { requiredKeys: [] }
      )
    ),
    anniversaries: dictionary(
      id,
      fc.record({
        date: fc.oneof(
          partialDate,
          timestamp.map((utc) => ({ "@type": "Timestamp", utc }))
        ),
        kind: fc.constantFrom("birth", "wedding", "death"),
      })
    ),
    emails: dictionary(
      id,
      fc.record(
        {
          address: text,
          contexts: common.contexts,
          label: common.label,
          pref: common.pref,
        },
        { requiredKeys: ["address"] }
      )
    ),
    // As JSON holds it (no -0), and without a key the reader refuses wherever it stands.
    "example.com:extra": fc
      .json({ maxDepth: 2 })
      .map((json): unknown => JSON.parse(json))
      .filter(
        (value) =>
          ![...UNSAFE].some((name) =>
            JSON.stringify(value).includes(`"${name}":`)
          )
      ),
    keywords: dictionary(key, fc.constant(true as const)),
    kind: fc.constantFrom("individual", "group", "org"),
    links: dictionary(
      id,
      fc.record(
        { contexts: common.contexts, label: common.label, uri: text },
        { requiredKeys: ["uri"] }
      )
    ),
    media: dictionary(
      id,
      fc.record({
        kind: fc.constant("photo"),
        uri: fc.oneof(
          fc
            .base64String({ maxLength: 40 })
            .map((data) => `data:image/png;base64,${data}`),
          fc.webUrl()
        ),
      })
    ),
    members: dictionary(key, fc.constant(true as const)),
    name: fc.record(
      {
        components: fc.array(
          fc.record({
            kind: fc.constantFrom(
              "given",
              "surname",
              "title",
              "credential",
              "given2",
              "surname2",
              "generation"
            ),
            value: text.filter((each) => each !== ""),
          }),
          { maxLength: 3 }
        ),
        full: text,
      },
      { requiredKeys: [] }
    ),
    notes: dictionary(id, fc.record({ note: text })),
    onlineServices: dictionary(
      id,
      fc.record(
        {
          label: common.label,
          pref: common.pref,
          service: text,
          uri: fc.webUrl(),
          user: text,
        },
        { requiredKeys: ["uri"] }
      )
    ),
    phones: dictionary(
      id,
      fc.record(
        {
          contexts: common.contexts,
          features: set(
            "mobile",
            "voice",
            "fax",
            "text",
            "main-number",
            "pager"
          ),
          label: common.label,
          number: text,
          pref: common.pref,
        },
        { requiredKeys: ["number"] }
      )
    ),
    relatedTo: dictionary(
      key,
      fc.record({
        relation: set("spouse", "friend", "child", "parent", "colleague"),
      })
    ),
    uid: text,
    updated: timestamp,
    vCardProps: fc.array(
      fc.tuple(
        fc.stringMatching(/^x-[a-z]{1,6}$/u),
        fc.constant({}),
        fc.constantFrom("unknown", "text"),
        text
      ),
      { maxLength: 3 }
    ),
    version: fc.constant("1.0"),
  },
  { requiredKeys: ["@type", "version"] }
);

describe("properties", () => {
  for (const version of ["3.0", "4.0"] as const) {
    test(`any Card reads back from vCard ${version} as itself, folded within 75 octets`, () => {
      const encoder = new TextEncoder();
      fc.assert(
        fc.property(cardArbitrary, (original) => {
          const written = vcardOf(original, version);
          const lines = written.split("\r\n");
          expect(lines.at(-1)).toBe("");
          for (const line of lines) {
            expect(encoder.encode(line).length).toBeLessThanOrEqual(75);
          }
          const physical = lines.filter((line) => !line.startsWith(" "));
          expect(physical.filter((line) => /^END:/iu.test(line))).toEqual([
            "END:VCARD",
          ]);
          expect(card(written)).toEqual(original);
        }),
        { numRuns: 300 }
      );
    });
  }

  test("any text read as a vCard is a Card or a refusal, never a throw", () => {
    fc.assert(
      fc.property(
        fc.array(fc.string({ maxLength: 60, unit: "binary" }), {
          maxLength: 20,
        }),
        (lines) => {
          const result = cardOf(
            ["BEGIN:VCARD", "VERSION:3.0", ...lines, "END:VCARD"].join("\r\n")
          );
          expect(result.isOk() || result.isErr()).toBe(true);
        }
      ),
      { numRuns: 300 }
    );
  });
});
