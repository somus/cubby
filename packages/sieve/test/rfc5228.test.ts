/* oxlint-disable no-template-curly-in-string, unicorn/consistent-function-scoping -- Sieve scripts use ${...} variables; scenario helpers stay beside their cases */
import { describe, expect, it } from "vitest";

import { actionsOf, HEADERS, runScript } from "./helpers";

const EXTENDED_EXAMPLE = `#
# Example Sieve Filter
# Declare any optional features or extension used by the script
#
require ["fileinto"];

#
# Handle messages from known mailing lists
# Move messages from IETF filter discussion list to filter mailbox
#
if header :is "Sender" "owner-ietf-mta-filters@imc.org"
        {
        fileinto "filter";  # move to "filter" mailbox
        }
#
# Keep all messages to or from people in my company
#
elsif address :DOMAIN :is ["From", "To"] "example.com"
        {
        keep;               # keep in "In" mailbox
        }

#
# Try and catch unsolicited email.  If a message is not to me,
# or it contains a subject known to be spam, file it away.
#
elsif anyof (NOT address :all :contains
               ["To", "Cc", "Bcc"] "me@example.com",
             header :matches "subject"
               ["*make*money*fast*", "*university*dipl*mas*"])
        {
        fileinto "spam";   # move to "spam" mailbox
        }
else
        {
        # Move all other (non-company) mail to "personal"
        # mailbox.
        fileinto "personal";
        }
`;

const headers = (...lines: string[]): string => `${lines.join("\r\n")}\r\n`;

const filed = (result: ReturnType<typeof runScript>): string[] =>
  result.actions.map((a) => (a.type === "fileinto" ? a.mailbox : a.type));

describe("RFC 5228 section 9 extended example", () => {
  it("files the mailing list by Sender", () => {
    const result = runScript(EXTENDED_EXAMPLE, {
      record: {
        headerBlock: headers(
          "Sender: owner-ietf-mta-filters@imc.org",
          "To: me@example.com"
        ),
      },
    });
    expect(filed(result)).toEqual(["filter"]);
  });

  it("keeps company mail by domain", () => {
    const result = runScript(EXTENDED_EXAMPLE, {
      record: {
        headerBlock: headers(
          "From: Boss <boss@example.com>",
          "To: me@example.com"
        ),
      },
    });
    expect(filed(result)).toEqual(["keep"]);
    expect(result.implicitKeep).toBe(false);
  });

  it("files mail not addressed to me as spam", () => {
    expect(filed(runScript(EXTENDED_EXAMPLE))).toEqual(["spam"]);
  });

  it("files a spammy subject as spam", () => {
    const result = runScript(EXTENDED_EXAMPLE, {
      record: {
        headerBlock: headers(
          "From: a@b.example",
          "To: me@example.com.au",
          "Subject: MAKE lots of MONEY really FAST"
        ),
      },
    });
    expect(filed(result)).toEqual(["spam"]);
  });

  it("files everything else as personal", () => {
    const result = runScript(EXTENDED_EXAMPLE, {
      record: {
        headerBlock: headers(
          "From: a@b.example",
          "To: Me <me@example.com.au>",
          "Subject: lunch"
        ),
      },
    });
    expect(filed(result)).toEqual(["personal"]);
  });
});

describe("RFC 5228 core semantics", () => {
  it("applies the implicit keep when nothing is done", () => {
    const result = runScript("if false { discard; }");
    expect(result).toMatchObject({
      aborted: false,
      actions: [],
      implicitKeep: true,
      stopped: false,
    });
  });

  it("stop ends the script and keeps the implicit keep", () => {
    const result = runScript("stop; discard;");
    expect(result).toMatchObject({
      actions: [],
      implicitKeep: true,
      stopped: true,
    });
  });

  it("discard cancels the implicit keep", () => {
    const result = runScript("discard;");
    expect(actionsOf(result)).toEqual([{ type: "discard" }]);
    expect(result.implicitKeep).toBe(false);
  });

  it("an explicit keep is reported as an action", () => {
    expect(actionsOf(runScript("keep; keep;"))).toEqual([
      { keywords: [], type: "keep" },
    ]);
  });

  it("suppresses duplicate fileinto and redirect", () => {
    const result = runScript(
      'require "fileinto"; fileinto "Lists"; fileinto "Lists"; redirect "a@b.example"; redirect "A@B.example";'
    );
    expect(result.actions.map((a) => a.type)).toEqual(["fileinto", "redirect"]);
  });

  it("redirect cancels the implicit keep", () => {
    const result = runScript('redirect "<friend@example.net>";');
    expect(actionsOf(result)).toEqual([
      { address: "friend@example.net", copy: false, type: "redirect" },
    ]);
    expect(result.implicitKeep).toBe(false);
  });

  it("fileinto a missing mailbox warns and marks it", () => {
    const result = runScript('require "fileinto"; fileinto "Nope";');
    expect(actionsOf(result)).toEqual([
      {
        copy: false,
        create: false,
        exists: false,
        keywords: [],
        mailbox: "Nope",
        type: "fileinto",
      },
    ]);
    expect(result.warnings[0]?.message).toContain("does not exist");
  });

  it("header tests unfold, trim and MIME-decode values", () => {
    const result = runScript(`
if header :is "x-folded" "first part  second part" { discard; }
`);
    expect(result.implicitKeep).toBe(false);
    const decoded = runScript(
      'if header :is "X-Encoded" "Café crème" { discard; }'
    );
    expect(decoded.implicitKeep).toBe(false);
  });

  it("decodes windows-1252 encoded words as windows-1252", () => {
    const record = {
      headerBlock: headers("Subject: =?windows-1252?Q?=93hi=94_=80?="),
    };
    expect(
      runScript(
        'if header :is "subject" "\u201Chi\u201D \u20AC" { discard; }',
        { record }
      ).implicitKeep
    ).toBe(false);
  });

  it("aborts when a fileinto mailbox expands to the empty string", () => {
    const result = runScript(
      'require ["fileinto", "variables"]; set "m" ""; fileinto "${m}";'
    );
    expect(result).toMatchObject({
      aborted: true,
      actions: [],
      implicitKeep: true,
    });
    expect(result.errors[0]?.message).toBe("fileinto mailbox name is empty");
  });

  it("header :contains is case-insensitive by default and exact with i;octet", () => {
    expect(
      runScript('if header :contains "subject" "VERSION" { discard; }')
        .implicitKeep
    ).toBe(false);
    expect(
      runScript(
        'if header :contains :comparator "i;octet" "subject" "VERSION" { discard; }'
      ).implicitKeep
    ).toBe(true);
  });

  it("the empty key :contains every value but :is only the empty one", () => {
    expect(
      runScript('if header :contains "subject" "" { discard; }').implicitKeep
    ).toBe(false);
    expect(
      runScript('if header :is "subject" "" { discard; }').implicitKeep
    ).toBe(true);
  });

  it("escaped wildcards match themselves", () => {
    const record = { headerBlock: headers("Subject: what?*") };
    expect(
      runScript('if header :matches "subject" "what\\\\?\\\\*" { discard; }', {
        record,
      }).implicitKeep
    ).toBe(false);
    expect(
      runScript('if header :matches "subject" "what\\\\?\\\\*" { discard; }')
        .implicitKeep
    ).toBe(true);
  });

  it("address parts", () => {
    const test = (part: string, key: string): boolean =>
      !runScript(`if address ${part} :is "to" "${key}" { discard; }`)
        .implicitKeep;
    expect(test(":all", "roadrunner@acme.example.com")).toBe(true);
    expect(test(":localpart", "elmer")).toBe(true);
    expect(test(":domain", "acme.example.com")).toBe(true);
    expect(test(":domain", "Road Runner")).toBe(false);
  });

  it("address skips empty groups and non-address headers", () => {
    expect(
      runScript('if address :contains "cc" "" { discard; }').implicitKeep
    ).toBe(true);
    expect(
      runScript('if address :contains "subject" "acme" { discard; }')
        .implicitKeep
    ).toBe(true);
  });

  it("exists needs every header", () => {
    expect(
      runScript('if exists ["from", "date"] { discard; }').implicitKeep
    ).toBe(false);
    expect(
      runScript('if exists ["from", "x-nope"] { discard; }').implicitKeep
    ).toBe(true);
  });

  it("size :over and :under", () => {
    expect(runScript("if size :over 4K { discard; }").implicitKeep).toBe(true);
    expect(runScript("if size :over 4095 { discard; }").implicitKeep).toBe(
      false
    );
    expect(runScript("if size :under 4097 { discard; }").implicitKeep).toBe(
      false
    );
    expect(runScript("if size :under 4096 { discard; }").implicitKeep).toBe(
      true
    );
  });

  it("allof, anyof and not short-circuit left to right", () => {
    expect(
      runScript("if allof (true, not false) { discard; }").implicitKeep
    ).toBe(false);
    expect(runScript("if anyof (false, false) { discard; }").implicitKeep).toBe(
      true
    );
    const short = runScript(
      'if anyof (true, header :contains "subject" "x") { discard; }'
    );
    const long = runScript(
      'if anyof (false, header :contains "subject" "x") { discard; }'
    );
    expect(short.steps).toBeLessThan(long.steps);
  });

  it("envelope sees from and to as passed in", () => {
    const script = `require "envelope";
if envelope :localpart :is "to" "roadrunner+lists" { discard; }`;
    expect(runScript(script).implicitKeep).toBe(true);
    expect(
      runScript(script, { envelopeTo: "roadrunner+lists@acme.example.com" })
        .implicitKeep
    ).toBe(false);
    const nullSender = `require "envelope";
if envelope :all :is "from" "" { discard; }`;
    expect(runScript(nullSender, { envelopeFrom: "" }).implicitKeep).toBe(
      false
    );
    expect(runScript(nullSender).implicitKeep).toBe(true);
    expect(runScript(nullSender, { envelopeFrom: null }).implicitKeep).toBe(
      true
    );
  });

  it("the header block of the fixture parses", () => {
    expect(HEADERS).toContain("Subject:");
  });
});
