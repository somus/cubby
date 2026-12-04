/* oxlint-disable no-template-curly-in-string, unicorn/consistent-function-scoping -- Sieve scripts use ${...} variables; scenario helpers stay beside their cases */
import { describe, expect, it } from "vitest";

import type { VacationLookup } from "../src/index";
import { actionsOf, runScript } from "./helpers";

const headers = (...lines: string[]): string => `${lines.join("\r\n")}\r\n`;
const matched = (result: ReturnType<typeof runScript>): boolean =>
  !result.implicitKeep;

describe("fileinto (RFC 5228)", () => {
  it("files into an existing mailbox", () => {
    const result = runScript('require "fileinto"; fileinto "Lists";');
    expect(actionsOf(result)).toEqual([
      {
        copy: false,
        create: false,
        exists: true,
        keywords: [],
        mailbox: "Lists",
        type: "fileinto",
      },
    ]);
    expect(result.warnings).toEqual([]);
  });
});

describe("copy (RFC 3894)", () => {
  it(":copy keeps the implicit keep for fileinto and redirect", () => {
    const result = runScript(
      'require ["fileinto", "copy"]; fileinto :copy "Lists"; redirect :copy "archive@example.net";'
    );
    expect(result.implicitKeep).toBe(true);
    expect(actionsOf(result)).toEqual([
      {
        copy: true,
        create: false,
        exists: true,
        keywords: [],
        mailbox: "Lists",
        type: "fileinto",
      },
      { address: "archive@example.net", copy: true, type: "redirect" },
    ]);
  });
});

describe("mailbox (RFC 5490)", () => {
  it("fileinto :create targets a missing mailbox without a warning", () => {
    const result = runScript(
      'require ["fileinto", "mailbox"]; fileinto :create "New/Sub";'
    );
    expect(actionsOf(result)).toEqual([
      {
        copy: false,
        create: true,
        exists: false,
        keywords: [],
        mailbox: "New/Sub",
        type: "fileinto",
      },
    ]);
    expect(result.warnings).toEqual([]);
  });

  it("mailboxexists needs every name", () => {
    const script = (names: string): string =>
      `require ["mailbox", "fileinto"]; if mailboxexists ${names} { discard; }`;
    expect(matched(runScript(script('["INBOX", "Lists"]')))).toBe(true);
    expect(matched(runScript(script('["INBOX", "Nope"]')))).toBe(false);
  });
});

describe("relational (RFC 5231) with i;ascii-numeric (RFC 4790)", () => {
  const message = headers(
    "Received: one",
    "Received: two",
    "Subject: example",
    "To: foo@example.com, baz@example.com",
    "Cc: qux@example.com"
  );
  const test = (expression: string): boolean =>
    matched(
      runScript(
        `require ["relational", "comparator-i;ascii-numeric"]; if ${expression} { discard; }`,
        {
          record: { headerBlock: message },
        }
      )
    );

  it("runs the RFC 5231 section 6 examples", () => {
    expect(
      test(
        'address :count "ge" :comparator "i;ascii-numeric" ["to", "cc"] ["3"]'
      )
    ).toBe(true);
    expect(
      test(
        'anyof (address :count "ge" :comparator "i;ascii-numeric" ["to"] ["3"], address :count "ge" :comparator "i;ascii-numeric" ["cc"] ["3"])'
      )
    ).toBe(false);
    expect(
      test(
        'header :count "ge" :comparator "i;ascii-numeric" ["received"] ["3"]'
      )
    ).toBe(false);
    expect(
      test(
        'header :count "ge" :comparator "i;ascii-numeric" ["received", "subject"] ["3"]'
      )
    ).toBe(true);
    expect(
      test(
        'header :count "ge" :comparator "i;ascii-numeric" ["to", "cc"] ["3"]'
      )
    ).toBe(false);
  });

  it("runs the RFC 5231 section 7 extended example", () => {
    const script = `require ["relational", "comparator-i;ascii-numeric", "fileinto"];
if header :value "lt" :comparator "i;ascii-numeric" ["x-priority"] ["3"] { fileinto "Priority"; }
elsif address :count "gt" :comparator "i;ascii-numeric" ["to"] ["5"] { fileinto "SPAM"; }
elsif address :value "gt" :all :comparator "i;ascii-casemap" ["from"] ["M"] { fileinto "From N-Z"; }
else { fileinto "From A-M"; }
if allof (address :count "eq" :comparator "i;ascii-numeric" ["to", "cc"] ["1"],
          address :all :comparator "i;ascii-casemap" ["to", "cc"] ["me@foo.example.com"]) {
  fileinto "Only me";
}`;
    const mailboxes = (headerBlock: string): string[] =>
      runScript(script, { mailboxes: [], record: { headerBlock } }).actions.map(
        (a) => (a.type === "fileinto" ? a.mailbox : a.type)
      );
    expect(mailboxes(headers("X-Priority: 1", "From: a@x.example"))).toEqual([
      "Priority",
    ]);
    expect(
      mailboxes(
        headers("To: a@x, b@x, c@x, d@x, e@x, f@x", "From: a@x.example")
      )
    ).toEqual(["SPAM"]);
    expect(
      mailboxes(headers("From: zed@x.example", "To: me@foo.example.com"))
    ).toEqual(["From N-Z", "Only me"]);
    expect(
      mailboxes(headers("From: al@x.example", "X-Priority: none"))
    ).toEqual(["From A-M"]);
  });

  it("treats strings without leading digits as positive infinity", () => {
    const value = (v: string, op: string, key: string): boolean =>
      matched(
        runScript(
          `require ["relational", "comparator-i;ascii-numeric", "variables"]; if string :value "${op}" :comparator "i;ascii-numeric" "${v}" "${key}" { discard; }`
        )
      );
    expect(value("abc", "gt", "99999999999999999999")).toBe(true);
    expect(value("abc", "eq", "xyz")).toBe(true);
    expect(value("007", "eq", "7")).toBe(true);
    expect(value("10 apples", "gt", "9")).toBe(true);
    expect(
      value(
        "123456789012345678901234567890",
        "gt",
        "123456789012345678901234567889"
      )
    ).toBe(true);
    expect(value("2", "ne", "2")).toBe(false);
    expect(value("2", "le", "2")).toBe(true);
  });

  it(":is with i;ascii-numeric compares numbers", () => {
    expect(test('header :is :comparator "i;ascii-numeric" "subject" "0"')).toBe(
      false
    );
    const record = { headerBlock: headers("X-Count: 0042") };
    expect(
      matched(
        runScript(
          'require "comparator-i;ascii-numeric"; if header :is :comparator "i;ascii-numeric" "x-count" "42" { discard; }',
          { record }
        )
      )
    ).toBe(true);
  });
});

describe("imap4flags (RFC 5232)", () => {
  it("snapshots the internal flags on keep and fileinto, and reports the final set", () => {
    const result = runScript(`require ["imap4flags", "fileinto"];
setflag "\\\\Seen Work";
fileinto "Lists";
addflag ["\\\\Flagged", "work"];
removeflag "\\\\Seen";
keep;
addflag "Later";`);
    expect(actionsOf(result)).toEqual([
      {
        copy: false,
        create: false,
        exists: true,
        keywords: ["$seen", "work"],
        mailbox: "Lists",
        type: "fileinto",
      },
      { keywords: ["work", "$flagged"], type: "keep" },
    ]);
    expect(result.keywords).toEqual(["work", "$flagged", "later"]);
  });

  it(":flags overrides the internal variable and drops flags with no keyword", () => {
    const result = runScript(
      'require "imap4flags"; addflag "x"; keep :flags ["\\\\Deleted \\\\Answered", "\\\\Draft $Label"];'
    );
    expect(actionsOf(result)).toEqual([
      { keywords: ["$answered", "$draft", "$label"], type: "keep" },
    ]);
    expect(result.warnings.map((w) => w.message)).toEqual([
      'flag "\\\\Deleted" has no keyword equivalent and was dropped',
    ]);
  });

  it("hasflag matches and counts the internal flags", () => {
    const test = (expression: string): boolean =>
      matched(
        runScript(
          `require ["imap4flags", "relational", "comparator-i;ascii-numeric"]; setflag "A B \\\\Seen"; if ${expression} { discard; }`
        )
      );
    expect(test('hasflag "b"')).toBe(true);
    expect(test('hasflag :comparator "i;octet" "b"')).toBe(false);
    expect(test('hasflag :contains "seen"')).toBe(true);
    expect(test('hasflag ["c", "a"]')).toBe(true);
    expect(test('hasflag :count "eq" :comparator "i;ascii-numeric" "3"')).toBe(
      true
    );
  });

  it("runs the RFC 5232 section 9 example (with its typos corrected)", () => {
    // The RFC text uses "anyof address" without a list and "remove" for "removeflag".
    const script = `require ["fileinto", "imap4flags", "variables"];
if size :over 1M {
  addflag "MyFlags" "Big";
  if header :is "From" "boss@company.example.com" { addflag "MyFlags" "\\\\Flagged"; }
  fileinto :flags "\${MyFlags}" "Big messages";
}
if header :is "From" "grandma@example.net" {
  addflag "MyFlags" ["\\\\Answered", "$MDNSent"];
  fileinto :flags "\${MyFlags}" "GrandMa";
}
if header :is "Sender" "owner-ietf-mta-filters@example.org" {
  set "MyFlags" "\\\\Flagged $Work";
  keep :flags "\${MyFlags}";
} elsif address :domain :is ["From", "To"] "company.example.com" {
  keep :flags "\${MyFlags}";
} elsif anyof (not address :all :contains ["To", "Cc"] "me@company.example.com",
               header :matches "subject" ["*make*money*fast*", "*university*dipl*mas*"]) {
  removeflag "MyFlags" "\\\\Flagged";
  fileinto :flags "\${MyFlags}" "spam";
} else {
  fileinto :flags "\${MyFlags}" "personal";
}`;
    const big = runScript(script, {
      mailboxes: [],
      record: {
        headerBlock: headers(
          "From: boss@company.example.com",
          "To: me@company.example.com"
        ),
        size: 2_000_000,
      },
    });
    expect(actionsOf(big)).toEqual([
      {
        copy: false,
        create: false,
        exists: false,
        keywords: ["big", "$flagged"],
        mailbox: "Big messages",
        type: "fileinto",
      },
      { keywords: ["big", "$flagged"], type: "keep" },
    ]);
    const grandma = runScript(script, {
      mailboxes: [],
      record: {
        headerBlock: headers(
          "From: grandma@example.net",
          "To: me@company.example.com",
          "Subject: hi"
        ),
      },
    });
    expect(actionsOf(grandma)).toEqual([
      {
        copy: false,
        create: false,
        exists: false,
        keywords: ["$answered", "$mdnsent"],
        mailbox: "GrandMa",
        type: "fileinto",
      },
      { keywords: ["$answered", "$mdnsent"], type: "keep" },
    ]);
  });
});

describe("reject and ereject (RFC 5429)", () => {
  it("reject cancels the implicit keep and carries the reason", () => {
    const result = runScript('require "reject"; reject "Not here";');
    expect(actionsOf(result)).toEqual([{ reason: "Not here", type: "reject" }]);
    expect(result.implicitKeep).toBe(false);
  });

  it("ereject works the same way", () => {
    expect(actionsOf(runScript('require "ereject"; ereject "No";'))).toEqual([
      { reason: "No", type: "ereject" },
    ]);
  });

  it.each([
    'require ["reject", "fileinto"]; fileinto "Lists"; reject "x";',
    'require "reject"; reject "x"; keep;',
    'require "reject"; redirect "a@b.example"; reject "x";',
    'require ["reject", "vacation"]; vacation "away"; reject "x";',
    'require ["reject", "ereject"]; reject "x"; ereject "y";',
  ])("aborts on an incompatible combination: %s", (script) => {
    const result = runScript(script);
    expect(result).toMatchObject({
      aborted: true,
      actions: [],
      implicitKeep: true,
    });
    expect(result.errors[0]?.message).toContain("cannot be combined");
  });

  it("vacation conflicts with reject whatever vacationSeen answers", () => {
    const script =
      'require ["reject", "vacation"]; vacation "away"; reject "x";';
    for (const seen of [true, false]) {
      const result = runScript(script, { seen: () => seen });
      expect(result.aborted).toBe(true);
      expect(result.errors[0]?.message).toBe(
        "reject cannot be combined with vacation"
      );
    }
    const noSender = runScript(script, { envelopeFrom: "" });
    expect(noSender.aborted).toBe(true);
  });

  it("discard and reject may combine", () => {
    expect(runScript('require "reject"; discard; reject "x";').aborted).toBe(
      false
    );
  });
});

describe("vacation (RFC 5230)", () => {
  it("emits a request with defaults and a stable handle", () => {
    const lookups: VacationLookup[] = [];
    const result = runScript('require "vacation"; vacation "I am away";', {
      seen: (lookup) => {
        lookups.push(lookup);
        return false;
      },
    });
    const [action] = actionsOf(result);
    expect(action).toMatchObject({
      addresses: [],
      from: null,
      mime: false,
      reason: "I am away",
      seconds: 604_800,
      sender: "coyote@desert.example.org",
      subject: null,
      type: "vacation",
    });
    expect(lookups).toEqual([
      {
        handle: expect.stringMatching(/^auto-[0-9a-f]{8}$/u),
        seconds: 604_800,
        sender: "coyote@desert.example.org",
      },
    ]);
    expect(result.implicitKeep).toBe(true);
    const again = runScript('require "vacation"; vacation "I am away";');
    expect(again.actions[0]).toMatchObject({ handle: lookups[0]?.handle });
  });

  it("passes every argument and clamps :days to 1..30", () => {
    const result = runScript(`require "vacation";
vacation :days 90 :subject "Out" :from "Me <me@acme.example.com>" :addresses ["me@acme.example.com", "alias@acme.example.com"] :mime :handle "trip" text:
Content-Type: text/plain

Back soon.
.
;`);
    expect(actionsOf(result)).toEqual([
      {
        addresses: ["me@acme.example.com", "alias@acme.example.com"],
        from: "Me <me@acme.example.com>",
        handle: "trip",
        mime: true,
        reason: "Content-Type: text/plain\r\n\r\nBack soon.\r\n",
        seconds: 2_592_000,
        sender: "coyote@desert.example.org",
        subject: "Out",
        type: "vacation",
      },
    ]);
    expect(
      runScript('require "vacation"; vacation :days 0 "x";').actions[0]
    ).toMatchObject({ seconds: 86_400 });
  });

  it("hands the expanded :addresses to the caller for the To/Cc skip check", () => {
    const result = runScript(
      'require ["vacation", "variables"]; set "d" "acme.example.com"; vacation :addresses ["me@${d}", "alias@${d}"] "x";'
    );
    expect(result.actions[0]).toMatchObject({
      addresses: ["me@acme.example.com", "alias@acme.example.com"],
    });
  });

  it("leaves the dedup decision to vacationSeen", () => {
    const result = runScript('require "vacation"; vacation :days 3 "x";', {
      seen: () => true,
    });
    expect(result.actions).toEqual([]);
    expect(result.warnings[0]?.message).toContain(
      "already received a reply within 3 days"
    );
  });

  it("skips without an envelope sender", () => {
    const result = runScript('require "vacation"; vacation "x";', {
      envelopeFrom: "",
    });
    expect(result.actions).toEqual([]);
    expect(result.warnings[0]?.message).toContain("no envelope sender");
  });

  it("a second vacation is a runtime error", () => {
    const result = runScript('require "vacation"; vacation "x"; vacation "y";');
    expect(result.aborted).toBe(true);
  });
});

describe("spamtest (RFC 5235)", () => {
  const test = (
    expression: string,
    spamScore: number | null,
    capability = "spamtest"
  ): boolean =>
    matched(
      runScript(
        `require ["${capability}", "relational", "comparator-i;ascii-numeric"]; if ${expression} { discard; }`,
        { spamScore }
      )
    );

  it("maps the 0 to 10 score onto 1 to 10, with 0 for untested", () => {
    expect(
      test('spamtest :value "eq" :comparator "i;ascii-numeric" "1"', 0)
    ).toBe(true);
    expect(
      test('spamtest :value "eq" :comparator "i;ascii-numeric" "5"', 5.9)
    ).toBe(true);
    expect(
      test('spamtest :value "ge" :comparator "i;ascii-numeric" "6"', 6)
    ).toBe(true);
    expect(
      test('spamtest :value "ge" :comparator "i;ascii-numeric" "6"', 5.99)
    ).toBe(false);
    expect(test('spamtest "10"', 10)).toBe(true);
    expect(
      test('spamtest :value "eq" :comparator "i;ascii-numeric" "0"', null)
    ).toBe(true);
  });

  it(":count tells whether the message was tested", () => {
    expect(
      test('spamtest :count "eq" :comparator "i;ascii-numeric" "0"', null)
    ).toBe(true);
    expect(
      test('spamtest :count "eq" :comparator "i;ascii-numeric" "1"', 3)
    ).toBe(true);
  });

  it(":percent maps to 0 to 100 under spamtestplus", () => {
    const plus = "spamtestplus";
    expect(
      test(
        'spamtest :percent :value "eq" :comparator "i;ascii-numeric" "37"',
        3.7,
        plus
      )
    ).toBe(true);
    expect(
      test(
        'spamtest :percent :value "eq" :comparator "i;ascii-numeric" "100"',
        10,
        plus
      )
    ).toBe(true);
    expect(
      test(
        'spamtest :percent :value "eq" :comparator "i;ascii-numeric" "0"',
        null,
        plus
      )
    ).toBe(true);
  });
});

describe("body (RFC 5173)", () => {
  it(":text matches the decoded text and is the default", () => {
    expect(
      matched(
        runScript('require "body"; if body :contains "anvils" { discard; }')
      )
    ).toBe(true);
    expect(
      matched(
        runScript(
          'require "body"; if body :text :matches "*rocket*" { discard; }'
        )
      )
    ).toBe(true);
    expect(
      matched(
        runScript('require "body"; if body :contains "Subject" { discard; }')
      )
    ).toBe(false);
  });

  it(":raw matches the undecoded body of the raw message", () => {
    const raw = new Uint8Array(
      Array.from(
        "Subject: x\r\n\r\n=E2=98=BA quoted",
        (c) => c.codePointAt(0) ?? 0
      )
    );
    expect(
      matched(
        runScript(
          'require "body"; if body :raw :contains "=E2=98=BA" { discard; }',
          { raw }
        )
      )
    ).toBe(true);
    expect(
      matched(
        runScript(
          'require "body"; if body :raw :contains "Subject" { discard; }',
          { raw }
        )
      )
    ).toBe(false);
    expect(
      matched(
        runScript(
          'require "body"; if body :raw :contains "anvils" { discard; }'
        )
      )
    ).toBe(true);
  });

  it(":raw treats a message that starts with a blank line as all body", () => {
    const raw = Uint8Array.from(
      "\r\nfirst line\r\n\r\nsecond",
      (c) => c.codePointAt(0) ?? 0
    );
    expect(
      matched(
        runScript(
          'require "body"; if body :raw :contains "first line" { discard; }',
          { raw }
        )
      )
    ).toBe(true);
  });

  it(":content matches text types against the decoded text only", () => {
    expect(
      matched(
        runScript(
          'require "body"; if body :content "text" :contains "anvils" { discard; }'
        )
      )
    ).toBe(true);
    expect(
      matched(
        runScript(
          'require "body"; if body :content "image/png" :contains "anvils" { discard; }'
        )
      )
    ).toBe(false);
  });
});

describe("date and currentdate (RFC 5260)", () => {
  const dateTest = (expression: string, options = {}): boolean =>
    matched(
      runScript(
        `require ["date", "relational"]; if ${expression} { discard; }`,
        options
      )
    );

  it("extracts every date part from the Date header in UTC by default", () => {
    const parts: Record<string, string> = {
      date: "2026-10-13",
      day: "13",
      hour: "08",
      iso8601: "2026-10-13T08:30:45Z",
      julian: "61326",
      minute: "30",
      month: "10",
      second: "45",
      std11: "Tue, 13 Oct 2026 08:30:45 +0000",
      time: "08:30:45",
      weekday: "2",
      year: "2026",
      zone: "+0000",
    };
    for (const [part, value] of Object.entries(parts)) {
      expect(dateTest(`date :is "date" "${part}" "${value}"`), part).toBe(true);
    }
  });

  it("honours :originalzone, :zone and the injected local zone", () => {
    expect(dateTest('date :originalzone "date" "hour" "10"')).toBe(true);
    expect(dateTest('date :originalzone "date" "zone" "+0200"')).toBe(true);
    expect(
      dateTest(
        'date :zone "-0500" "date" "iso8601" "2026-10-13T03:30:45-05:00"'
      )
    ).toBe(true);
    expect(dateTest('date :zone "+0530" "date" "time" "14:00:45"')).toBe(true);
    expect(dateTest('date "date" "hour" "09"', { zone: 60 })).toBe(true);
  });

  it("reads the date after the last semicolon of a Received field", () => {
    expect(dateTest('date "received" "time" "09:15:00"')).toBe(true);
  });

  it("is false for a missing or invalid date and counts 0", () => {
    const record = {
      headerBlock: headers("Date: Fri, 31 Feb 2026 10:00:00 +0000"),
    };
    expect(dateTest('date :is "date" "year" "2026"', { record })).toBe(false);
    expect(
      matched(
        runScript(
          'require ["date", "relational", "comparator-i;ascii-numeric"]; if date :count "eq" :comparator "i;ascii-numeric" "date" "year" "0" { discard; }',
          { record }
        )
      )
    ).toBe(true);
    expect(dateTest('date :is "x-none" "year" "2026"')).toBe(false);
  });

  it("parses obsolete zones and two-digit years", () => {
    const record = { headerBlock: headers("Date: 1 Jan 99 23:59 EST") };
    expect(
      dateTest('date "date" "iso8601" "1999-01-02T04:59:00Z"', { record })
    ).toBe(true);
  });

  it("currentdate uses the injected clock", () => {
    const now = new Date("2026-07-04T23:30:00Z");
    expect(
      dateTest('currentdate :value "ge" "date" "2026-07-01"', { now })
    ).toBe(true);
    expect(
      dateTest('currentdate :zone "+0100" "date" "2026-07-05"', { now })
    ).toBe(true);
    expect(dateTest('currentdate "weekday" "6"', { now })).toBe(true);
    expect(
      matched(
        runScript(
          'require ["date", "relational", "comparator-i;ascii-numeric"]; if currentdate :count "eq" :comparator "i;ascii-numeric" "year" "1" { discard; }'
        )
      )
    ).toBe(true);
  });

  it("runs the RFC 5260 business hours example", () => {
    const script = `require ["date", "relational"];
if anyof(currentdate :is "weekday" "0", currentdate :is "weekday" "6",
         currentdate :value "lt" "hour" "09", currentdate :value "ge" "hour" "17")
{ redirect "pager@example.com"; }`;
    expect(
      runScript(script, { now: new Date("2026-10-13T12:00:00Z") }).actions
    ).toEqual([]);
    expect(
      runScript(script, { now: new Date("2026-10-13T18:00:00Z") }).actions
    ).toHaveLength(1);
  });
});

describe("encoded-character (RFC 5228 2.4.2.4)", () => {
  it("decodes hex and unicode sequences before matching", () => {
    const record = { headerBlock: headers("Subject: ☺ smile") };
    expect(
      matched(
        runScript(
          'require "encoded-character"; if header :is "subject" "${unicode:263A}${hex:20}smile" { discard; }',
          { record }
        )
      )
    ).toBe(true);
  });
});
