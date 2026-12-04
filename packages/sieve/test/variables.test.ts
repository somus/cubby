/* oxlint-disable no-template-curly-in-string, unicorn/consistent-function-scoping -- Sieve scripts use ${...} variables; scenario helpers stay beside their cases */
import { describe, expect, it, vi } from "vitest";

import { hasVariableRef, interpolate } from "../src/strings";
import { runScript } from "./helpers";

const headers = (...lines: string[]): string => `${lines.join("\r\n")}\r\n`;

/** Runs a script and returns the mailbox of its last fileinto. */
const mailbox = (script: string, headerBlock?: string): string | undefined => {
  const result = runScript(`require ["fileinto", "variables"];\n${script}`, {
    mailboxes: [],
    ...(headerBlock ? { record: { headerBlock } } : {}),
  });
  const last = result.actions.at(-1);
  return last?.type === "fileinto" ? last.mailbox : undefined;
};

describe("variables (RFC 5229)", () => {
  it("expands variables case-insensitively, unknown ones to the empty string", () => {
    expect(
      mailbox('set "company" "ACME"; fileinto "${full}|${company}|${COMPANY}";')
    ).toBe("|ACME|ACME");
  });

  it("leaves illegal references verbatim and expands in one pass", () => {
    expect(
      mailbox(
        'set "company" "ACME"; fileinto "&%${}!|${doh!}|${BAD${Company}|${President, ${Company} Inc.}";'
      )
    ).toBe("&%${}!|${doh!}|${BADACME|${President, ACME Inc.}");
    expect(mailbox('set "a" "${b}"; set "b" "x"; fileinto "[${a}]";')).toBe(
      "[]"
    );
    expect(mailbox('set "b" "x"; set "a" "\\${b}"; fileinto "[${a}]";')).toBe(
      "[x]"
    );
  });

  it("does not re-expand a value that contains a reference", () => {
    expect(
      mailbox(
        'set "dollar" "$"; set "text" "regarding ${dollar}{beep}"; fileinto "${text}";'
      )
    ).toBe("regarding ${beep}");
  });

  it("applies modifiers in precedence order", () => {
    const cases: [string, string][] = [
      ['set "b" "${a}";', "juMBlEd lETteRS"],
      ['set :length "b" "${a}";', "15"],
      ['set :lower "b" "${a}";', "jumbled letters"],
      ['set :upper "b" "${a}";', "JUMBLED LETTERS"],
      ['set :upperfirst "b" "${a}";', "JuMBlEd lETteRS"],
      ['set :lowerfirst "b" "Hello";', "hello"],
      ['set :upperfirst :lower "b" "${a}";', "Jumbled letters"],
      ['set :quotewildcard "b" "Rock*?\\\\";', "Rock\\*\\?\\\\"],
      ['set :length :quotewildcard "b" "a*";', "3"],
    ];
    for (const [set, expected] of cases) {
      expect(
        mailbox(`set "a" "juMBlEd lETteRS"; ${set} fileinto "\${b}";`),
        set
      ).toBe(expected);
    }
  });

  it("sets match variables from :matches with non-greedy wildcards", () => {
    const subject = headers("Subject: [acme-users] [fwd] version 1.0 is out");
    expect(
      mailbox(
        'if header :matches "Subject" "[*] *" { fileinto "${1}|${2}|${0}"; }',
        subject
      )
    ).toBe(
      "acme-users|[fwd] version 1.0 is out|[acme-users] [fwd] version 1.0 is out"
    );
    const list = headers("List-ID: ACME users <acme-users@lists.example.com>");
    expect(
      mailbox(
        'if header :matches "List-ID" "*<*@*" { fileinto "INBOX.lists.${2}"; }',
        list
      )
    ).toBe("INBOX.lists.acme-users");
  });

  it("follows the RFC 5229 address example", () => {
    const to = headers("To: coyote@ACME.Example.COM");
    expect(
      mailbox(
        'if address :matches ["To", "Cc"] ["coyote@**.com", "wile@**.com"] { fileinto "${0}|${1}|${2}"; }',
        to
      )
    ).toBe("coyote@ACME.Example.COM||ACME.Example");
  });

  it("captures ? as one character and keeps leading zeros out of the index", () => {
    const subject = headers("Subject: ab-cd");
    expect(
      mailbox(
        'if header :matches "subject" "?b*?" { fileinto "${1}.${2}.${03}.${9}"; }',
        subject
      )
    ).toBe("a.-c.d.");
  });

  it("keeps match variables from the last successful match only", () => {
    expect(
      mailbox(`if header :matches "subject" "[*]*" { set "x" "1"; }
if header :matches "subject" "nomatch*" { set "x" "2"; }
if anyof (true, header :matches "from" "*") { fileinto "\${1}"; }`)
    ).toBe("acme-users");
  });

  it("supports the string test, with :count ignoring empty strings", () => {
    const result =
      runScript(`require ["variables", "relational", "comparator-i;ascii-numeric"];
set "a" "x"; set "b" "";
if string :count "eq" :comparator "i;ascii-numeric" ["\${a}", "\${b}"] "1" { discard; }`);
    expect(result.implicitKeep).toBe(false);
    expect(
      runScript(
        'require "variables"; set "v" "Hello"; if string :is "${v}" "hello" { discard; }'
      ).implicitKeep
    ).toBe(false);
  });

  it("truncates long values", () => {
    const result = runScript(`require ["variables", "fileinto"];
set "a" "0123456789abcdef";
${'set "a" "${a}${a}";\n'.repeat(14)}
fileinto "\${a}";`);
    const [action] = result.actions;
    expect(action?.type === "fileinto" && action.mailbox.length).toBe(32_768);
  });

  it("caps interpolation while expanding, so many references stay cheap", () => {
    const refs = "${a}".repeat(12_000);
    const result = runScript(`require ["variables", "fileinto"];
set "a" "0123456789abcdef";
${'set "a" "${a}${a}";\n'.repeat(11)}
fileinto "${refs}";`);
    const [action] = result.actions;
    expect(action?.type === "fileinto" && action.mailbox.length).toBe(32_768);
    // Expansion stops at the cap: one 32 KiB value fills it, so one lookup of 12,000 is made.
    const variables = new Map([["a", "x".repeat(32_768)]]);
    const lookup = vi.spyOn(variables, "get");
    expect(interpolate(refs, variables, [], 32_768)).toHaveLength(32_768);
    expect(lookup).toHaveBeenCalledTimes(1);
  });

  it("never splits a surrogate pair when truncating", () => {
    const result = runScript(`require ["variables", "fileinto"];
set "b" "\u{1F600}";
${'set "b" "${b}${b}";\n'.repeat(14)}
set "c" "x\${b}";
fileinto "\${c}";`);
    const [action] = result.actions;
    const filed = action?.type === "fileinto" ? action.mailbox : "";
    expect(filed).toHaveLength(32_767);
    expect(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/u.test(filed)).toBe(false);
    expect(/(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/u.test(filed)).toBe(false);
  });

  it("uses named variables for imap4flags", () => {
    const result = runScript(`require ["variables", "imap4flags"];
addflag "mine" ["a", "b"];
removeflag "mine" "A";
keep :flags "\${mine}";
if hasflag "mine" "b" { stop; }
discard;`);
    expect(result.actions).toMatchObject([{ keywords: ["b"], type: "keep" }]);
    expect(result.stopped).toBe(true);
  });

  it("interpolates into header names and keys", () => {
    const result = runScript(
      'require "variables"; set "h" "subject"; set "k" "VERSION"; if header :contains "${h}" "${k}" { discard; }'
    );
    expect(result.implicitKeep).toBe(false);
  });

  it("reads a string of unclosed references once", () => {
    // Characters every `indexOf` passes over: a count, so the same on any machine.
    const scanned = (text: string): number => {
      const { indexOf } = String.prototype;
      let chars = 0;
      vi.spyOn(String.prototype, "indexOf").mockImplementation(function counted(
        this: string,
        search: string,
        from?: number
      ) {
        const at = indexOf.call(this, search, from);
        chars +=
          (at === -1 ? this.length : at) -
          Math.min(this.length, Math.max(0, from ?? 0));
        return at;
      });
      try {
        expect(hasVariableRef(text)).toBe(false);
      } finally {
        vi.restoreAllMocks();
      }
      return chars;
    };
    const text = (count: number) => `${"${ ".repeat(count)}}`;
    const work = scanned(text(4000));
    expect(work).toBeLessThanOrEqual(2 * text(4000).length);
    expect(scanned(text(8000))).toBeLessThanOrEqual(2 * work + 8);
  });
});
