/* oxlint-disable unicorn/consistent-function-scoping -- scenario helpers stay beside their cases */
import { describe, expect, it } from "vitest";

import { actionsOf, compileError, runScript } from "./helpers";

const headers = (...lines: string[]): string => `${lines.join("\r\n")}\r\n`;
const matched = (result: ReturnType<typeof runScript>): boolean =>
  !result.implicitKeep;

describe("subaddress (RFC 5233)", () => {
  // RFC 5233 §4's example, with the redirect left out.
  const RFC_EXAMPLE = `require ["envelope", "subaddress", "fileinto"];
if envelope :user "to" "postmaster" { fileinto "inbox.postmaster"; stop; }
if envelope :detail "to" "mta-filters" { fileinto "inbox.ietf-mta-filters"; }`;
  const filed = (envelopeTo: string): unknown[] =>
    actionsOf(runScript(RFC_EXAMPLE, { envelopeTo })).map(
      (action) => (action as { mailbox: string }).mailbox
    );

  it("runs the RFC example", () => {
    expect(filed("postmaster+anything@example.com")).toEqual([
      "inbox.postmaster",
    ]);
    expect(filed("postmaster@example.com")).toEqual(["inbox.postmaster"]);
    expect(filed("ken+mta-filters@example.com")).toEqual([
      "inbox.ietf-mta-filters",
    ]);
    expect(filed("ken@example.com")).toEqual([]);
  });

  const detail = (envelopeTo: string | null, test: string): boolean =>
    matched(
      runScript(
        `require ["envelope", "subaddress", "relational", "comparator-i;ascii-numeric"]; if ${test} { discard; }`,
        { envelopeTo }
      )
    );

  it("gives an address without a + no detail, so it matches no key", () => {
    expect(detail("ken@example.com", 'envelope :detail "to" ""')).toBe(false);
    expect(
      detail("ken@example.com", 'envelope :detail :matches "to" "*"')
    ).toBe(false);
    expect(
      detail("ken@example.com", 'not envelope :detail :matches "to" "*"')
    ).toBe(true);
    expect(detail("ken@example.com", 'envelope :user "to" "ken"')).toBe(true);
  });

  it("splits at the first + and keeps an empty detail", () => {
    expect(detail("ken+@example.com", 'envelope :detail "to" ""')).toBe(true);
    expect(detail("ken+@example.com", 'envelope :user "to" "ken"')).toBe(true);
    expect(detail("a+b+c@example.com", 'envelope :user "to" "a"')).toBe(true);
    expect(detail("a+b+c@example.com", 'envelope :detail "to" "b+c"')).toBe(
      true
    );
  });

  it("reads the null reverse path as an empty user and no detail", () => {
    const from = (test: string): boolean =>
      matched(
        runScript(
          `require ["envelope", "subaddress"]; if ${test} { discard; }`,
          { envelopeFrom: "" }
        )
      );
    expect(from('envelope :user "from" ""')).toBe(true);
    expect(from('envelope :detail :matches "from" "*"')).toBe(false);
  });

  it("leaves addresses without a detail out of :count", () => {
    const record = {
      headerBlock: headers(
        "From: a@example.org",
        "To: one+x@example.com, two@example.com, three+y@example.com"
      ),
    };
    const count = (n: string): boolean =>
      matched(
        runScript(
          `require ["subaddress", "relational", "comparator-i;ascii-numeric"];
           if address :detail :count "eq" :comparator "i;ascii-numeric" "to" "${n}" { discard; }`,
          { record }
        )
      );
    expect(count("2")).toBe(true);
    expect(count("3")).toBe(false);
  });

  it("applies to header addresses", () => {
    const result = runScript(
      'require "subaddress"; if address :user "to" "roadrunner" { discard; }'
    );
    expect(matched(result)).toBe(true);
  });

  it('needs "subaddress" in require', () => {
    expect(
      compileError('if address :detail "to" "x" { keep; }').description
    ).toContain('requires "subaddress"');
  });
});

describe("index (RFC 5260 §6)", () => {
  const RECEIVED = headers(
    "Received: from c by d; Mon, 26 Feb 2007 10:00:00 -0500",
    "Received: from a by b; Mon, 26 Feb 2007 08:00:00 -0500",
    "Received: from y by z; Sun, 25 Feb 2007 08:00:00 -0500",
    "X-A: one",
    "X-B: two",
    "X-A: three",
    "To: first@example.com, second@example.com",
    "Cc: cc@example.com",
    "To: third@example.com"
  );
  const test = (source: string): boolean =>
    matched(
      runScript(
        `require ["index", "date", "relational", "comparator-i;ascii-numeric"]; if ${source} { discard; }`,
        { record: { headerBlock: RECEIVED } }
      )
    );

  it("runs the RFC example: the second Received field's date", () => {
    expect(
      test(
        'date :value "gt" :index 2 :zone "-0500" "received" "iso8601" "2007-02-26T07:00:00-05:00"'
      )
    ).toBe(true);
    expect(
      test(
        'date :value "gt" :index 2 :zone "-0500" "received" "iso8601" "2007-02-26T09:00:00-05:00"'
      )
    ).toBe(false);
  });

  it("counts from the bottom with :last", () => {
    expect(
      test('date :index 1 :last :zone "-0500" "received" "date" "2007-02-25"')
    ).toBe(true);
    expect(test('header :index 1 :last :is "x-a" "three"')).toBe(true);
    expect(test('header :index 2 :last :is "x-a" "one"')).toBe(true);
  });

  it("counts every field of the first name before the next", () => {
    // ["x-b", "x-a"] lists x-b's one field, then x-a's two.
    expect(test('header :index 1 :is ["x-b", "x-a"] "two"')).toBe(true);
    expect(test('header :index 2 :is ["x-b", "x-a"] "one"')).toBe(true);
    expect(test('header :index 3 :is ["x-b", "x-a"] "three"')).toBe(true);
  });

  it("counts address fields, not the addresses in one field", () => {
    expect(test('address :index 1 :is "to" "second@example.com"')).toBe(true);
    expect(test('address :index 2 :is "to" "third@example.com"')).toBe(true);
    expect(test('address :index 2 :is "to" "second@example.com"')).toBe(false);
    expect(test('address :index 2 :is ["to", "cc"] "third@example.com"')).toBe(
      true
    );
  });

  it("gives no value past the last field", () => {
    expect(test('header :index 4 :matches "x-a" "*"')).toBe(false);
    expect(test('not header :index 4 :matches "x-a" "*"')).toBe(true);
    expect(test('header :index 2147483647 :last :matches "x-a" "*"')).toBe(
      false
    );
    expect(
      test(
        'header :index 4 :count "eq" :comparator "i;ascii-numeric" "x-a" "0"'
      )
    ).toBe(true);
  });

  it("picks one field of 1,024 within a few steps", () => {
    const many = headers(
      ...Array.from({ length: 1024 }, (_, i) => `X-Many: value ${i}`)
    );
    const result = runScript(
      'require "index"; if header :index 1 :last :is "x-many" "value 1023" { discard; }',
      { record: { headerBlock: many } }
    );
    expect(matched(result)).toBe(true);
    expect(result.steps).toBeLessThan(10);
  });

  it.each([
    ['if header :index 0 :is "x" "y" { keep; }', ":index counts from 1"],
    ['if header :last :is "x" "y" { keep; }', ":last needs :index"],
    ['if header :index 1 :index 2 :is "x" "y" { keep; }', "more than once"],
    ['if header :index "1" :is "x" "y" { keep; }', "must be a number"],
    [
      'require "envelope"; if envelope :index 1 "to" "y" { keep; }',
      "unknown tagged argument :index",
    ],
    [
      'require "date"; if currentdate :index 1 "year" "2026" { keep; }',
      "unknown tagged argument :index",
    ],
  ])("refuses %s", (source, message) => {
    const prefix = source.startsWith("require") ? "" : 'require "index"; ';
    expect(compileError(`${prefix}${source}`).description).toContain(message);
  });

  it('needs "index" in require', () => {
    expect(
      compileError('if header :index 1 :is "x" "y" { keep; }').description
    ).toContain('requires "index"');
  });
});
