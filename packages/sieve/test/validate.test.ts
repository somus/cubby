/* oxlint-disable no-template-curly-in-string, unicorn/consistent-function-scoping -- Sieve scripts use ${...} variables; scenario helpers stay beside their cases */
import { describe, expect, it } from "vitest";

import { compile, parse, SUPPORTED_EXTENSIONS, validate } from "../src/index";
import { compileError, compileOk } from "./helpers";

describe("validate", () => {
  it("advertises exactly the supported extensions", () => {
    expect(SUPPORTED_EXTENSIONS).toEqual([
      "fileinto",
      "envelope",
      "encoded-character",
      "comparator-i;ascii-numeric",
      "relational",
      "imap4flags",
      "reject",
      "ereject",
      "vacation",
      "spamtest",
      "spamtestplus",
      "copy",
      "mailbox",
      "body",
      "variables",
      "date",
      "subaddress",
      "index",
      "mailboxid",
      "special-use",
      "mime",
      "duplicate",
      "enotify",
      "vacation-seconds",
    ]);
  });

  it.each([
    ['require "regex";', 1, 9, 'unsupported extension "regex"'],
    ['require ["fileinto", "editheader"];', 1, 22, "editheader"],
    ['require "include";', 1, 9, "include"],
    ['require "extracttext";', 1, 9, "extracttext"],
    ['fileinto "x";', 1, 1, 'requires "fileinto"'],
    ['if envelope "to" "a@b.c" { keep; }', 1, 4, 'requires "envelope"'],
    ['require "fileinto";\nfileinto :copy "x";', 2, 10, 'requires "copy"'],
    ['require "fileinto";\nfileinto :create "x";', 2, 10, 'requires "mailbox"'],
    ['keep :flags "\\\\Seen";', 1, 6, 'requires "imap4flags"'],
    [
      'if header :count "ge" "to" "2" { keep; }',
      1,
      11,
      'requires "relational"',
    ],
    ['set "a" "b";', 1, 1, 'requires "variables"'],
    ['vacation "away";', 1, 1, 'requires "vacation"'],
    ['reject "no";', 1, 1, 'requires "reject"'],
    ['if body "x" { keep; }', 1, 4, 'requires "body"'],
    ['if currentdate "year" "2026" { keep; }', 1, 4, 'requires "date"'],
    ['if spamtest "5" { keep; }', 1, 4, 'requires "spamtest"'],
    ["frobnicate;", 1, 1, 'unknown command "frobnicate"'],
    ["if frob { keep; }", 1, 4, 'unknown test "frob"'],
    [
      'if header :regex "a" "b" { keep; }',
      1,
      11,
      "unknown tagged argument :regex",
    ],
    ['keep "x";', 1, 6, "takes 0 positional arguments"],
    ['if header "a" { keep; }', 1, 4, "takes 2 positional arguments, found 1"],
    ["redirect;", 1, 1, "takes 1 positional argument"],
    [
      'if header :is :contains "a" "b" { keep; }',
      1,
      15,
      ":contains conflicts with :is",
    ],
    ['if header :is :is "a" "b" { keep; }', 1, 15, ":is given more than once"],
    [
      'if address :all :domain "to" "b" { keep; }',
      1,
      17,
      ":domain conflicts with :all",
    ],
    ['if header "a" :is "b" { keep; }', 1, 15, "must come before positional"],
    ["if size 100 { keep; }", 1, 4, "size needs :over or :under"],
    ['if size :over "100" { keep; }', 1, 15, "must be a number"],
    ["if size :over :under 1 { keep; }", 1, 15, ":under conflicts with :over"],
    [
      'if header :comparator "i;klingon" "a" "b" { keep; }',
      1,
      11,
      "unknown comparator",
    ],
    [
      'if header :comparator "i;ascii-numeric" "a" "1" { keep; }',
      1,
      11,
      'requires "comparator-i;ascii-numeric"',
    ],
    [
      'require "comparator-i;ascii-numeric";\nif header :contains :comparator "i;ascii-numeric" "a" "1" { keep; }',
      2,
      11,
      "does not support :contains",
    ],
    [
      'require "relational";\nif header :value "gte" "a" "1" { keep; }',
      2,
      11,
      "invalid relational operator",
    ],
    ['keep;\nrequire "fileinto";', 2, 1, "require must come before"],
    ["elsif true { keep; }", 1, 1, "elsif without a preceding if"],
    [
      "if true { keep; } else { keep; } else { keep; }",
      1,
      34,
      "else without a preceding if",
    ],
    ["if true keep;", 1, 9, "does not take a test"],
    ["if true;", 1, 1, "needs a block"],
    ["keep { stop; }", 1, 1, "does not take a block"],
    ["if (true, false) { keep; }", 1, 1, "exactly one test"],
    ["if not (true, false) { keep; }", 1, 4, "not takes exactly one test"],
    ["if allof true { keep; }", 1, 4, "allof takes a test list"],
    ['if header "bad name" "x" { keep; }', 1, 11, "invalid header name"],
    ['redirect "not an address";', 1, 10, "invalid redirect address"],
    [
      'require "envelope";\nif envelope "auth" "x" { keep; }',
      2,
      13,
      "unsupported envelope part",
    ],
    ['require "variables";\nset "1" "x";', 2, 5, "invalid variable name"],
    [
      'require "variables";\nset :lower :upper "a" "b";',
      2,
      12,
      ":upper conflicts with :lower",
    ],
    [
      'require "variables";\nset :lower "a";',
      2,
      1,
      "takes 2 positional arguments",
    ],
    [
      'require "variables";\nif header :is "a" "${env.x}" { keep; }',
      2,
      19,
      "unknown variable namespace",
    ],
    [
      'require "date";\nif date :zone "+0100" :originalzone "date" "year" "2026" { keep; }',
      2,
      23,
      ":originalzone conflicts with :zone",
    ],
    [
      'require "date";\nif date :zone "0100" "date" "year" "2026" { keep; }',
      2,
      9,
      "invalid time zone",
    ],
    [
      'require "date";\nif currentdate "fortnight" "1" { keep; }',
      2,
      16,
      "unknown date part",
    ],
    [
      'require "date";\nif currentdate :originalzone "year" "1" { keep; }',
      2,
      16,
      "unknown tagged argument :originalzone",
    ],
    [
      'require "spamtest";\nif spamtest :percent "50" { keep; }',
      2,
      13,
      'requires "spamtestplus"',
    ],
    [
      'require "imap4flags";\nsetflag "var" "\\\\Seen";',
      2,
      1,
      'requires "variables"',
    ],
    [
      'require "encoded-character";\nif header :is "a" "${unicode:110000}" { keep; }',
      2,
      19,
      "invalid unicode code point",
    ],
    ['require "vacation";\nvacation :days "7" "x";', 2, 16, "must be a number"],
    [
      'require "vacation";\nvacation :seconds 60 "x";',
      2,
      10,
      ':seconds requires "vacation-seconds"',
    ],
    [
      'require "vacation";\nvacation :from "nobody" "x";',
      2,
      10,
      "invalid :from address",
    ],
  ])("rejects %j at %i:%i", (source, line, column, message) => {
    const error = compileError(source);
    expect({ column: error.column, line: error.line }).toEqual({
      column,
      line,
    });
    expect(error.description).toContain(message);
  });

  it("accepts the base comparators in require without advertising them", () => {
    compileOk(
      'require ["comparator-i;octet", "comparator-i;ascii-casemap"]; keep;'
    );
  });

  it("accepts spamtestplus for :percent", () => {
    compileOk('require "spamtestplus";\nif spamtest :percent "50" { keep; }');
  });

  it("validates against the enabled list passed in", () => {
    const tree = parse('require "vacation"; vacation "x";');
    expect(tree.isOk()).toBe(true);
    if (tree.isOk()) {
      expect(validate(tree.value, ["fileinto"]).isErr()).toBe(true);
      expect(validate(tree.value).isOk()).toBe(true);
    }
  });

  it("allows variable references where constants would be checked", () => {
    compileOk(
      'require "variables";\nset "a" "x@example.com";\nredirect "${a}";'
    );
    compileOk(
      'require ["variables", "date"];\nif currentdate "${part}" "1" { keep; }'
    );
  });

  it("decodes encoded characters only when required", () => {
    const decoded = compileOk(
      'require ["encoded-character", "fileinto"];\nfileinto "${hex:41 42}${unicode:263a}${hex:zz}";'
    );
    expect(decoded.commands[0]).toMatchObject({ mailbox: "AB☺${hex:zz}" });
    const literal = compileOk('require "fileinto";\nfileinto "${hex:41}";');
    expect(literal.commands[0]).toMatchObject({ mailbox: "${hex:41}" });
  });

  it("orders set modifiers by precedence", () => {
    const script = compileOk(
      'require "variables";\nset :length :upperfirst :lower "a" "b";'
    );
    expect(script.commands[0]).toMatchObject({
      modifiers: ["lower", "upperfirst", "length"],
    });
  });

  it("compiles if, elsif and else into one command", () => {
    const script = compileOk(
      "if false { stop; } elsif true { keep; } else { discard; }"
    );
    expect(script.commands).toHaveLength(1);
    expect(script.commands[0]).toMatchObject({
      branches: [{ test: { type: "false" } }, { test: { type: "true" } }],
      otherwise: [{ type: "discard" }],
      type: "if",
    });
  });

  it("returns invalidSieve errors as Results", () => {
    const result = compile('require "regex";');
    expect(result.isErr()).toBe(true);
    if (result.isErr()) {
      expect(result.error._tag).toBe("invalidSieve");
    }
  });
});
