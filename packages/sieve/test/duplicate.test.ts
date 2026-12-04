import { describe, expect, it } from "vitest";

import { LIMITS } from "../src/index";
import type { DuplicateKey } from "../src/index";
import { actionsOf, compileError, HEADERS, runScript } from "./helpers";

const DAYS = 86_400;

/** A store of earlier runs' ids: what the host's `duplicateSeen` reads. */
const seenIds = (...keys: DuplicateKey[]) => {
  const looked: DuplicateKey[] = [];
  return {
    looked,
    seen: (key: DuplicateKey): boolean => {
      looked.push(key);
      return keys.some((k) => k.handle === key.handle && k.id === key.id);
    },
  };
};

const withHeaders = (...lines: string[]): { headerBlock: string } => ({
  headerBlock: `${lines.join("\r\n")}\r\n`,
});

describe("duplicate (RFC 7352)", () => {
  it("runs the RFC's first example: a second copy of a Message-ID is filed apart", () => {
    const script = `require ["duplicate", "fileinto", "mailbox"];
if duplicate { fileinto :create "Trash/Duplicate"; }`;
    const first = runScript(script);
    expect(first.implicitKeep).toBe(true);
    expect(first.duplicates).toEqual([
      { handle: "", id: "<1@desert.example.org>", seconds: 7 * DAYS },
    ]);
    const store = seenIds({ handle: "", id: "<1@desert.example.org>" });
    const second = runScript(script, { duplicateSeen: store.seen });
    expect(actionsOf(second)).toMatchObject([
      { mailbox: "Trash/Duplicate", type: "fileinto" },
    ]);
    // Seen without :last: the expiry is not refreshed, so nothing is recorded.
    expect(second.duplicates).toEqual([]);
  });

  it("runs the RFC's alert example with :uniqueid from a match variable", () => {
    const script = `require ["duplicate", "variables", "imap4flags", "fileinto"];
if header :matches "subject" "ALERT: *" {
  if duplicate :seconds 60 :uniqueid "\${1}" { setflag "\\\\seen"; }
  fileinto "Alerts";
}`;
    const record = withHeaders(
      "Subject: ALERT: disk full",
      "Message-ID: <a@x>"
    );
    const first = runScript(script, { record });
    expect(first.duplicates).toEqual([
      { handle: "", id: "disk full", seconds: 60 },
    ]);
    expect(actionsOf(first)).toEqual([
      {
        copy: false,
        create: false,
        exists: false,
        keywords: [],
        mailbox: "Alerts",
        type: "fileinto",
      },
    ]);
    const again = runScript(script, {
      duplicateSeen: seenIds({ handle: "", id: "disk full" }).seen,
      record,
    });
    expect(actionsOf(again)).toMatchObject([{ keywords: ["$seen"] }]);
  });

  it("runs the RFC's handle example: handles keep separate lists", () => {
    const script = `require ["duplicate", "fileinto", "mailbox"];
if duplicate :header "X-Event-ID" :handle "notifier" { discard; }
if duplicate :header "X-Ticket-ID" :handle "support" { fileinto :create "Support/Duplicate"; }`;
    const record = withHeaders("X-Event-ID: 42", "X-Ticket-ID: 42");
    const store = seenIds({ handle: "support", id: "42" });
    const result = runScript(script, { duplicateSeen: store.seen, record });
    expect(store.looked).toEqual([
      { handle: "notifier", id: "42" },
      { handle: "support", id: "42" },
    ]);
    expect(actionsOf(result)).toMatchObject([
      { mailbox: "Support/Duplicate", type: "fileinto" },
    ]);
    expect(result.duplicates).toEqual([
      { handle: "notifier", id: "42", seconds: 7 * DAYS },
    ]);
  });

  it("is false and records nothing without the field, and reads the first of several", () => {
    const missing = runScript(
      'require "duplicate"; if duplicate { discard; }',
      {
        duplicateSeen: () => true,
        record: withHeaders("Subject: no id"),
      }
    );
    expect(missing.implicitKeep).toBe(true);
    expect(missing.duplicates).toEqual([]);
    const twice = runScript('require "duplicate"; if duplicate { discard; }', {
      record: withHeaders("Message-ID: <first@x>", "Message-ID: <second@x>"),
    });
    expect(twice.duplicates.map((d) => d.id)).toEqual(["<first@x>"]);
  });

  it("unfolds and trims the field, and keeps its case", () => {
    const result = runScript(
      'require "duplicate"; if duplicate :header "x-id" { discard; }',
      { record: withHeaders("X-Id:  AbC", "\tDeF  ") }
    );
    expect(result.duplicates.map((d) => d.id)).toEqual(["AbC\tDeF"]);
    const lower = runScript(
      'require "duplicate"; if duplicate :header "x-id" { discard; }',
      {
        duplicateSeen: seenIds({ handle: "", id: "abc" }).seen,
        record: withHeaders("X-Id: ABC"),
      }
    );
    expect(lower.implicitKeep).toBe(true);
  });

  it("is false for an invalid field name, which is no compile error", () => {
    const result = runScript(
      `require ["duplicate", "variables"]; set "h" "bad name"; if duplicate :header "\${h}" { discard; }`,
      { duplicateSeen: () => true }
    );
    expect(result.implicitKeep).toBe(true);
    expect(result.duplicates).toEqual([]);
  });

  it("is false for :seconds 0, and clamps a larger value silently", () => {
    const zero = runScript(
      'require "duplicate"; if duplicate :seconds 0 { discard; }',
      { duplicateSeen: () => true }
    );
    expect(zero.implicitKeep).toBe(true);
    expect(zero.duplicates).toEqual([]);
    const long = runScript(
      'require "duplicate"; if duplicate :seconds 1G { discard; }'
    );
    expect(long.duplicates[0]?.seconds).toBe(LIMITS.duplicateSecondsMax);
    expect(long.warnings).toEqual([]);
  });

  it("with :last refreshes the expiry of an id seen before", () => {
    const result = runScript(
      'require "duplicate"; if duplicate :last :seconds 3600 { discard; }',
      { duplicateSeen: () => true }
    );
    expect(result.implicitKeep).toBe(false);
    expect(result.duplicates).toEqual([
      { handle: "", id: "<1@desert.example.org>", seconds: 3600 },
    ]);
  });

  it("does not count an id seen earlier in the same run, and records it once", () => {
    const result = runScript(
      'require "duplicate"; if duplicate :seconds 60 { discard; } if duplicate :seconds 120 { discard; }'
    );
    expect(result.implicitKeep).toBe(true);
    expect(result.duplicates).toEqual([
      { handle: "", id: "<1@desert.example.org>", seconds: 120 },
    ]);
  });

  it("records nothing when the run aborts", () => {
    const result = runScript(
      `require ["duplicate", "fileinto", "variables"]; if not duplicate { set "m" ""; fileinto "\${m}"; }`
    );
    expect(result.aborted).toBe(true);
    expect(result.duplicates).toEqual([]);
  });

  it("records on a reject, which finishes the run", () => {
    const result = runScript(
      'require ["duplicate", "reject"]; if not duplicate { reject "no"; }'
    );
    expect(result.aborted).toBe(false);
    expect(result.duplicates).toHaveLength(1);
  });

  it(`looks up at most ${LIMITS.maxDuplicateTests} tests a run; later ones are false`, () => {
    const tests = Array.from(
      { length: LIMITS.maxDuplicateTests + 2 },
      (_, i) => `if duplicate :uniqueid "id${i}" { addflag "seen${i}"; }`
    ).join("\n");
    const store = seenIds();
    const result = runScript(`require ["duplicate", "imap4flags"];\n${tests}`, {
      duplicateSeen: () => true,
    });
    expect(result.keywords).toHaveLength(LIMITS.maxDuplicateTests);
    expect(result.warnings.map((w) => w.message)).toEqual([
      `a run evaluates at most ${LIMITS.maxDuplicateTests} duplicate tests; later ones are false`,
    ]);
    const counted = runScript(
      `require ["duplicate", "imap4flags"];\n${tests}`,
      {
        duplicateSeen: store.seen,
      }
    );
    expect(store.looked).toHaveLength(LIMITS.maxDuplicateTests);
    expect(counted.duplicates).toHaveLength(LIMITS.maxDuplicateTests);
  });

  it("refuses :header with :uniqueid, positional arguments and a missing require", () => {
    expect(
      compileError(
        'require "duplicate"; if duplicate :header "a" :uniqueid "b" { keep; }'
      ).description
    ).toContain(":uniqueid conflicts with :header");
    expect(
      compileError('require "duplicate"; if duplicate "x" { keep; }')
        .description
    ).toContain("duplicate takes 0 positional arguments");
    expect(compileError("if duplicate { keep; }").description).toContain(
      'requires "duplicate"'
    );
    expect(
      compileError('require "duplicate"; if duplicate :seconds "1" { keep; }')
        .description
    ).toContain(":seconds must be a number");
  });

  it("keeps the fixture's Message-ID as the default id", () => {
    expect(HEADERS).toContain("Message-ID: <1@desert.example.org>");
  });
});
