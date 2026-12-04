/* oxlint-disable no-template-curly-in-string, unicorn/consistent-function-scoping -- Sieve scripts use ${...} variables; scenario helpers stay beside their cases */
import { describe, expect, it } from "vitest";

import { actionsOf, compileError, runScript } from "./helpers";

const matched = (result: ReturnType<typeof runScript>): boolean =>
  !result.implicitKeep;

const fileinto = (overrides: Record<string, unknown>): unknown => ({
  copy: false,
  create: false,
  exists: true,
  keywords: [],
  mailbox: "Lists",
  type: "fileinto",
  ...overrides,
});

describe("mailboxid (RFC 9042)", () => {
  it("files by an id that exists, the name standing in", () => {
    const result = runScript(
      'require ["fileinto", "mailboxid"]; fileinto :mailboxid "7" "Old name";'
    );
    expect(actionsOf(result)).toEqual([
      fileinto({ mailbox: "Old name", mailboxId: "7" }),
    ]);
    expect(result.warnings).toEqual([]);
  });

  it("falls back to the name when no Mailbox has the id", () => {
    expect(
      actionsOf(
        runScript(
          'require ["fileinto", "mailboxid"]; fileinto :mailboxid "99" "Lists";'
        )
      )
    ).toEqual([fileinto({})]);
    const missing = runScript(
      'require ["fileinto", "mailboxid"]; fileinto :mailboxid "99" "Nowhere";'
    );
    expect(actionsOf(missing)).toEqual([
      fileinto({ exists: false, mailbox: "Nowhere" }),
    ]);
    expect(missing.warnings[0]?.message).toContain("filing to Inbox");
  });

  it("creates the named Mailbox, not the id, with :create", () => {
    // RFC 9042 §4.1's example: the host creates "INBOX.no-such-folder" under a new id.
    const result = runScript(
      'require ["fileinto", "mailboxid", "mailbox"]; fileinto :mailboxid "Fnosuch" :create "INBOX.no-such-folder";'
    );
    expect(actionsOf(result)).toEqual([
      fileinto({
        create: true,
        exists: false,
        mailbox: "INBOX.no-such-folder",
      }),
    ]);
    expect(result.warnings).toEqual([]);
  });

  it("expands variables in the id", () => {
    const result = runScript(
      'require ["fileinto", "mailboxid", "variables"]; set "id" "7"; fileinto :mailboxid "${id}" "Other";'
    );
    expect(actionsOf(result)).toEqual([
      fileinto({ mailbox: "Other", mailboxId: "7" }),
    ]);
  });

  it("mailboxidexists needs every id", () => {
    const test = (ids: string): boolean =>
      matched(
        runScript(
          `require "mailboxid"; if mailboxidexists ${ids} { discard; }`,
          { mailboxIds: ["7", "8"] }
        )
      );
    expect(test('["7", "8"]')).toBe(true);
    expect(test('"7"')).toBe(true);
    expect(test('["7", "9"]')).toBe(false);
    expect(test('[""]')).toBe(false);
  });

  it("is a compile error together with :specialuse", () => {
    expect(
      compileError(
        'require ["fileinto", "mailboxid", "special-use"]; fileinto :mailboxid "7" :specialuse "\\\\Junk" "x";'
      ).description
    ).toContain(":specialuse conflicts with :mailboxid");
  });

  it.each([
    [
      'require "fileinto"; fileinto :mailboxid "7" "x";',
      'requires "mailboxid"',
    ],
    ['if mailboxidexists "7" { keep; }', 'requires "mailboxid"'],
    [
      'require ["fileinto", "mailboxid"]; fileinto :mailboxid ["7", "8"] "x";',
      "must be a string",
    ],
    [
      'require ["fileinto", "mailboxid"]; fileinto :mailboxid "x";',
      "takes 1 positional argument, found 0",
    ],
  ])("refuses %s", (source, message) => {
    expect(compileError(source).description).toContain(message);
  });
});

describe("special-use (RFC 8579)", () => {
  it("files into the Mailbox with the attribute (the RFC example)", () => {
    const result = runScript(
      'require "fileinto"; require "special-use"; fileinto :specialuse "\\\\Junk" "Spam";'
    );
    expect(actionsOf(result)).toEqual([
      fileinto({ mailbox: "Spam", specialUse: "\\Junk" }),
    ]);
    expect(result.warnings).toEqual([]);
  });

  it("falls back to the name for an attribute no Mailbox has", () => {
    expect(
      actionsOf(
        runScript(
          'require ["fileinto", "special-use", "mailbox"]; fileinto :specialuse "\\\\Flagged" :create "Spam";'
        )
      )
    ).toEqual([fileinto({ create: true, exists: false, mailbox: "Spam" })]);
  });

  it("refuses an invalid constant attribute and warns about one from a variable", () => {
    expect(
      compileError(
        'require ["fileinto", "special-use"]; fileinto :specialuse "Junk" "Spam";'
      ).description
    ).toContain('invalid special-use attribute "Junk"');
    const result = runScript(
      'require ["fileinto", "special-use", "variables"]; set "a" "Junk"; fileinto :specialuse "${a}" "Lists";'
    );
    expect(actionsOf(result)).toEqual([fileinto({})]);
    expect(result.warnings[0]?.message).toContain(
      'invalid special-use attribute "Junk"'
    );
  });

  it("specialuse_exists needs every attribute, on one Mailbox when one is named", () => {
    const test = (args: string): boolean =>
      matched(
        runScript(
          `require ["special-use", "variables"]; set "box" "Junk"; if specialuse_exists ${args} { discard; }`,
          { specialUse: { "\\junk": "Junk", "\\trash": "Trash" } }
        )
      );
    expect(test('"\\\\Junk"')).toBe(true);
    expect(test('"\\\\junk"')).toBe(true);
    expect(test('["\\\\Junk", "\\\\Trash"]')).toBe(true);
    expect(test('["\\\\Junk", "\\\\Archive"]')).toBe(false);
    expect(test('"Junk" "\\\\Junk"')).toBe(true);
    expect(test('"${box}" "\\\\Junk"')).toBe(true);
    expect(test('"Junk" ["\\\\Junk", "\\\\Trash"]')).toBe(false);
    expect(test('"Trash" "\\\\Junk"')).toBe(false);
  });

  it.each([
    ['if specialuse_exists "Junk" { keep; }', 'requires "special-use"'],
    [
      'require "special-use"; if specialuse_exists "Junk" { keep; }',
      'invalid special-use attribute "Junk"',
    ],
    [
      'require "special-use"; if specialuse_exists "a" "b" "\\\\Junk" { keep; }',
      "takes 1 or 2 positional arguments, found 3",
    ],
    [
      'require "special-use"; if specialuse_exists "\\\\Ju nk" { keep; }',
      "invalid special-use attribute",
    ],
  ])("refuses %s", (source, message) => {
    expect(compileError(source).description).toContain(message);
  });
});
