/* oxlint-disable no-template-curly-in-string -- Sieve scripts use ${...} variables */
import * as fc from "fast-check";
import { describe, expect, it } from "vitest";

import { compile, deserialize, parse, serialize } from "../src/index";
import { runScript } from "./helpers";

const REQUIRE =
  'require ["fileinto", "envelope", "relational", "comparator-i;ascii-numeric", "imap4flags", "vacation", "copy", "mailbox", "body", "variables", "date", "spamtest", "encoded-character"];\n';

const quote = (text: string): string =>
  `"${text.replaceAll("\\", "\\\\").replaceAll('"', '\\"')}"`;

const word = fc.stringMatching(/^[a-zA-Z0-9 *?@${}\\-]{0,12}$/u);
const str = word.map(quote);
const list = fc
  .array(str, { maxLength: 3, minLength: 1 })
  .map((items) => `[${items.join(", ")}]`);
const header = fc.constantFrom(
  '"subject"',
  '"from"',
  '["to", "cc"]',
  '"x-folded"',
  '"date"',
  '"${h}"'
);
const matchType = fc.constantFrom(
  "",
  ":is",
  ":contains",
  ":matches",
  ':value "ge"',
  ':count "eq" :comparator "i;ascii-numeric"',
  ':comparator "i;octet" :contains'
);
const addressPart = fc.constantFrom("", ":all", ":localpart", ":domain");

const leafTest = fc.oneof(
  fc.constant("true"),
  fc.constant("false"),
  fc.tuple(matchType, header, list).map(([m, h, k]) => `header ${m} ${h} ${k}`),
  fc
    .tuple(addressPart, matchType, list)
    .map(([p, m, k]) => `address ${p} ${m} ["from", "to"] ${k}`),
  fc
    .tuple(addressPart, matchType, list)
    .map(([p, m, k]) => `envelope ${p} ${m} "to" ${k}`),
  fc
    .tuple(fc.constantFrom(":over", ":under"), fc.nat(10_000))
    .map(([t, n]) => `size ${t} ${n}`),
  header.map((h) => `exists ${h}`),
  fc.tuple(matchType, list).map(([m, k]) => `body ${m} ${k}`),
  fc
    .tuple(
      matchType,
      fc.constantFrom('"year"', '"hour"', '"weekday"', '"iso8601"'),
      list
    )
    .map(([m, p, k]) => `currentdate ${m} ${p} ${k}`),
  fc.tuple(matchType, list).map(([m, k]) => `date ${m} "date" "julian" ${k}`),
  fc.tuple(matchType, str).map(([m, v]) => `spamtest ${m} ${v}`),
  fc.tuple(matchType, list).map(([m, k]) => `hasflag ${m} ${k}`),
  fc.tuple(matchType, list, list).map(([m, s, k]) => `string ${m} ${s} ${k}`)
);

const test: fc.Arbitrary<string> = fc.letrec((tie) => ({
  test: fc.oneof(
    { depthSize: "small", withCrossShrink: true },
    leafTest,
    tie("test").map((t) => `not ${t}`),
    fc
      .array(tie("test"), { maxLength: 3, minLength: 1 })
      .map((ts) => `anyof (${ts.join(", ")})`),
    fc
      .array(tie("test"), { maxLength: 3, minLength: 1 })
      .map((ts) => `allof (${ts.join(", ")})`)
  ),
})).test;

const action = fc.oneof(
  fc.constant("keep;"),
  fc.constant("discard;"),
  fc.constant("stop;"),
  str.map((s) => `fileinto ${s === '""' ? '"x"' : s};`),
  str.map((s) => `fileinto :copy :create ${s === '""' ? '"x"' : s};`),
  fc.constantFrom(
    'redirect "a@example.net";',
    'redirect :copy "${1}@example.net";'
  ),
  list.map((l) => `addflag ${l};`),
  list.map((l) => `setflag ${l};`),
  list.map((l) => `removeflag ${l};`),
  fc
    .tuple(
      fc.constantFrom("", ":lower", ":upper :length", ":quotewildcard"),
      str
    )
    .map(([m, v]) => `set ${m} "h" ${v};`),
  fc
    .tuple(fc.integer({ max: 100, min: 0 }), str)
    .map(([d, r]) => `vacation :days ${d} ${r};`)
);

const block: fc.Arbitrary<string> = fc.letrec((tie) => ({
  block: fc
    .array(
      fc.oneof(
        { depthSize: "small", withCrossShrink: true },
        action,
        fc
          .tuple(test, tie("block"), fc.option(tie("block")))
          .map(
            ([t, b, e]) =>
              `if ${t} {\n${b}\n}${e === null ? "" : ` else {\n${e}\n}`}`
          )
      ),
      { maxLength: 4 }
    )
    .map((commands) => commands.join("\n")),
})).block;

describe("property: random well-formed scripts", () => {
  it("parse, validate, round-trip and execute without throwing", () => {
    fc.assert(
      fc.property(
        block,
        fc.option(fc.double({ max: 10, min: 0, noNaN: true })),
        (body, spamScore) => {
          const source = REQUIRE + body;
          const compiled = compile(source);
          if (compiled.isErr()) {
            throw new Error(
              `${compiled.error.line}:${compiled.error.column} ${compiled.error.description}\n${source}`
            );
          }
          const back = deserialize(serialize(compiled.value));
          expect(back.isOk() && back.value).toEqual(compiled.value);
          const result = runScript(compiled.value, { spamScore });
          expect(result.steps).toBeGreaterThanOrEqual(0);
          if (result.aborted) {
            expect(result.actions).toEqual([]);
            expect(result.implicitKeep).toBe(true);
          }
        }
      ),
      { numRuns: 400 }
    );
  });

  it("parse never throws on arbitrary input", () => {
    fc.assert(
      fc.property(fc.string({ maxLength: 200 }), (source) => {
        const result = parse(source);
        if (result.isErr()) {
          expect(result.error.line).toBeGreaterThanOrEqual(1);
          expect(result.error.column).toBeGreaterThanOrEqual(1);
        }
      }),
      { numRuns: 1000 }
    );
  });

  it("compile never throws on token soup", () => {
    const token = fc.constantFrom(
      "if",
      "elsif",
      "else",
      "require",
      "keep",
      "fileinto",
      "header",
      "address",
      "not",
      "anyof",
      ":is",
      ":matches",
      ":count",
      ":copy",
      '"a"',
      '"subject"',
      '["a","b"]',
      "10K",
      "(",
      ")",
      "{",
      "}",
      ",",
      ";",
      "[",
      "]"
    );
    fc.assert(
      fc.property(fc.array(token, { maxLength: 30 }), (tokens) => {
        const result = compile(tokens.join(" "));
        expect(typeof result.isOk()).toBe("boolean");
      }),
      { numRuns: 2000 }
    );
  });
});
