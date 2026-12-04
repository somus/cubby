/* oxlint-disable unicorn/consistent-function-scoping -- scenario helpers stay beside their cases */
import { pushScanner } from "@cubby/mime";
import type { HeaderField } from "@cubby/mime";
import { describe, expect, it } from "vitest";

import { examinesParts, LIMITS } from "../src/index";
import type { PartField } from "../src/index";
import { compileError, compileOk, runScript } from "./helpers";

const CRLF = "\r\n";
const entity = (headers: readonly string[], body: string): string =>
  `${headers.join(CRLF)}${CRLF}${CRLF}${body}`;
const multipart = (
  type: string,
  boundary: string,
  parts: readonly string[]
): { header: string; body: string } => ({
  body: `${parts.map((part) => `--${boundary}${CRLF}${part}${CRLF}`).join("")}--${boundary}--${CRLF}`,
  header: `Content-Type: multipart/${type}; boundary="${boundary}"`,
});

/** A message's header block and every entity's fields, as delivery hands them to the run. */
const delivered = (
  raw: string
): { headerBlock: string; partHeaders: PartField[][] } => {
  const headers = new Map<string, HeaderField[]>();
  const scanner = pushScanner({ containers: true, headers });
  scanner.push(new TextEncoder().encode(raw));
  scanner.end();
  return {
    headerBlock: `${raw.slice(0, raw.indexOf(`${CRLF}${CRLF}`))}${CRLF}`,
    partHeaders: [...headers.values()],
  };
};

const message = (top: readonly string[], parts: readonly string[]): string => {
  const mixed = multipart("mixed", "outer", parts);
  return entity(
    ["From: a@example.org", "Subject: parts", ...top, mixed.header],
    mixed.body
  );
};

const TEXT = entity(["Content-Type: text/plain"], "hello");
const attachment = (...headers: string[]): string =>
  entity(["Content-Transfer-Encoding: base64", ...headers], "JVBERi0=");

const PDF = attachment(
  'Content-Type: application/pdf; name="report.pdf"',
  'Content-Disposition: attachment; filename="report.pdf"'
);

const run = (
  source: string,
  raw: string,
  partHeaders?: PartField[][] | null
) => {
  const { headerBlock, partHeaders: scanned } = delivered(raw);
  return runScript(source, {
    partHeaders: partHeaders === undefined ? scanned : partHeaders,
    record: { headerBlock },
  });
};
const holds = (test: string, raw: string): boolean =>
  !run(
    `require ["mime", "relational", "comparator-i;ascii-numeric", "variables"]; if ${test} { discard; }`,
    raw
  ).implicitKeep;

describe("mime (RFC 5703 §4): Bulwark's attachment rules", () => {
  // lib/sieve/generator.ts, "attachment" conditions: has_any, and has_type with extensions.
  const HAS_ANY =
    'header :mime :anychild :contains "Content-Disposition" "attachment"';
  const HAS_PDF =
    'header :mime :anychild :matches ["Content-Disposition", "Content-Type"] "*.pdf*"';
  const HAS_PDF_OR_XML =
    'header :mime :anychild :matches ["Content-Disposition", "Content-Type"] ["*.pdf*", "*.xml*"]';

  it("compiles the script Bulwark writes for an attachment rule", () => {
    const script = `require ["comparator-i;ascii-numeric", "fileinto", "mime", "relational", "spamtestplus"];

# Rule: Attachments
if allof(${HAS_ANY}, not spamtest :percent :value "ge" :comparator "i;ascii-numeric" "50") {
    fileinto "Attachments";
}

# Rule: PDFs
if allof(${HAS_PDF}, not spamtest :percent :value "ge" :comparator "i;ascii-numeric" "50") {
    fileinto "Invoices";
    stop;
}
`;
    const result = run(script, message([], [TEXT, PDF]));
    expect(result.errors).toEqual([]);
    expect(
      result.actions.map((action) => (action as { mailbox: string }).mailbox)
    ).toEqual(["Attachments", "Invoices"]);
  });

  it("finds an attachment in any part, and none in a text-only message", () => {
    expect(holds(HAS_ANY, message([], [TEXT, PDF]))).toBe(true);
    expect(holds(HAS_ANY, message([], [TEXT]))).toBe(false);
    expect(
      holds(
        HAS_ANY,
        message([], [entity(["Content-Disposition: inline"], "x")])
      )
    ).toBe(false);
  });

  it.each([
    [
      "a quoted filename",
      attachment('Content-Disposition: attachment; filename="Q3 report.PDF"'),
    ],
    [
      "an RFC 2231 filename",
      attachment(
        "Content-Disposition: attachment; filename*=UTF-8''r%C3%A9sum%C3%A9.pdf"
      ),
    ],
    [
      "a name in Content-Type only",
      attachment(
        "Content-Type: application/octet-stream; name=invoice.pdf",
        "Content-Disposition: attachment"
      ),
    ],
    [
      "an RFC 2047 name",
      attachment(
        'Content-Type: application/pdf; name="=?UTF-8?B?w6l0w6kucGRm?="',
        "Content-Disposition: attachment"
      ),
    ],
  ])("matches a .pdf by %s", (_name, part) => {
    expect(holds(HAS_PDF, message([], [TEXT, part]))).toBe(true);
    expect(holds(HAS_PDF_OR_XML, message([], [TEXT, part]))).toBe(true);
  });

  it("does not match another extension", () => {
    const docx = attachment(
      'Content-Disposition: attachment; filename="notes.docx"'
    );
    expect(holds(HAS_PDF, message([], [TEXT, docx]))).toBe(false);
  });
});

describe("mime (RFC 5703 §4): MIMEOPTS", () => {
  const RAW = message(
    [],
    [
      TEXT,
      attachment(
        "Content-Type: image/PNG; name=a.png",
        "Content-Disposition: attachment; filename*0*=UTF-8''r%C3%A9sum; filename*1*=%C3%A9.pdf; size=10"
      ),
    ]
  );

  it("reads the top level without :anychild and every part with it", () => {
    expect(holds('header :mime :type "Content-Type" "multipart"', RAW)).toBe(
      true
    );
    expect(holds('header :mime :type "Content-Type" "image"', RAW)).toBe(false);
    expect(
      holds('header :mime :anychild :type "Content-Type" "image"', RAW)
    ).toBe(true);
    expect(
      holds('header :mime :anychild :subtype "Content-Type" "png"', RAW)
    ).toBe(true);
    expect(
      holds(
        'header :mime :anychild :contenttype "Content-Type" "image/png"',
        RAW
      )
    ).toBe(true);
    expect(
      holds('header :mime :anychild :contenttype "Content-Type" "image"', RAW)
    ).toBe(false);
  });

  it("reads a Content-Disposition's disposition, with a blank subtype", () => {
    expect(
      holds(
        'header :mime :anychild :type "Content-Disposition" "attachment"',
        RAW
      )
    ).toBe(true);
    expect(
      holds(
        'header :mime :anychild :contenttype "Content-Disposition" "attachment"',
        RAW
      )
    ).toBe(true);
    expect(
      holds('header :mime :anychild :subtype "Content-Disposition" ""', RAW)
    ).toBe(true);
  });

  it("decodes RFC 2231 continuations in :param", () => {
    expect(
      holds(
        'header :mime :anychild :param "filename" "Content-Disposition" "résumé.pdf"',
        RAW
      )
    ).toBe(true);
    expect(
      holds(
        'header :mime :anychild :param ["size", "filename"] "Content-Disposition" "10"',
        RAW
      )
    ).toBe(true);
    expect(
      holds('header :mime :anychild :param "NAME" "Content-Type" "a.png"', RAW)
    ).toBe(true);
  });

  it("counts the fields that parsed, or the parameters found", () => {
    const count = (option: string, header: string, n: string): boolean =>
      holds(
        `header :mime :anychild ${option} :count "eq" :comparator "i;ascii-numeric" "${header}" "${n}"`,
        RAW
      );
    expect(count(':param "filename"', "Content-Disposition", "1")).toBe(true);
    expect(count(':param "none"', "Content-Disposition", "0")).toBe(true);
    expect(count(":type", "Content-Type", "1")).toBe(true);
    // Subject is not a MIME field: :type compares "" but counts nothing.
    expect(holds('header :mime :type "Subject" ""', RAW)).toBe(true);
    expect(
      holds(
        'header :mime :type :count "eq" :comparator "i;ascii-numeric" "Subject" "0"',
        RAW
      )
    ).toBe(true);
  });

  it("gives a Content-Type without a subtype no :type", () => {
    const broken = message([], [entity(["Content-Type: text"], "x")]);
    expect(
      holds('header :mime :anychild :type :matches "Content-Type" "*"', broken)
    ).toBe(true);
    expect(
      holds(
        'header :mime :anychild :type :matches "Content-Type" "text"',
        broken
      )
    ).toBe(false);
  });
});

describe("mime (RFC 5703 §4): address and exists", () => {
  it("reads any field as addresses with :mime (the RFC examples)", () => {
    const raw = message(
      ["Content-From: Tim <tim@example.com>"],
      [entity(["Content-Type: text/plain", "Content-MD5: abc"], "x")]
    );
    expect(
      holds('address :mime :is :all "content-from" "tim@example.com"', raw)
    ).toBe(true);
    expect(
      holds('address :is :all "content-from" "tim@example.com"', raw)
    ).toBe(false);
    expect(holds('exists :mime :anychild "content-md5"', raw)).toBe(true);
    expect(holds('exists :mime "content-md5"', raw)).toBe(false);
    expect(holds('exists :mime :anychild ["content-md5", "x-none"]', raw)).toBe(
      false
    );
  });
});

describe("mime (RFC 5703 §4): structure", () => {
  it("reaches parts of nested multiparts, and the multiparts' own headers", () => {
    const inner = multipart("alternative", "inner", [
      entity(["Content-Type: text/plain"], "plain"),
      entity(["Content-Type: text/html", "X-Deep: yes"], "<p>html</p>"),
    ]);
    const raw = message(
      [],
      [entity([inner.header, "X-Container: alt"], inner.body)]
    );
    expect(holds('header :mime :anychild "X-Deep" "yes"', raw)).toBe(true);
    expect(holds('header :mime :anychild "X-Container" "alt"', raw)).toBe(true);
    expect(
      holds('header :mime :anychild :subtype "Content-Type" "alternative"', raw)
    ).toBe(true);
  });

  it("examines a message/rfc822 part's own header, not the message inside it", () => {
    const raw = message(
      [],
      [
        entity(
          ["Content-Type: message/rfc822", "X-Outer: part"],
          entity(["Subject: inner", "X-Inner: yes"], "body")
        ),
      ]
    );
    expect(holds('header :mime :anychild "X-Outer" "part"', raw)).toBe(true);
    expect(holds('exists :mime :anychild "X-Inner"', raw)).toBe(false);
  });

  it("reads a single-part message as one entity", () => {
    const raw = entity(
      ["Subject: one", 'Content-Type: application/pdf; name="a.pdf"'],
      "x"
    );
    expect(
      holds('header :mime :anychild :param "name" "Content-Type" "a.pdf"', raw)
    ).toBe(true);
  });
});

describe("mime (RFC 5703 §4): bounds", () => {
  const manyParts = (count: number): string =>
    message(
      [],
      Array.from({ length: count }, (_, i) =>
        entity(["Content-Type: text/plain", `X-N: ${i}`], "x")
      )
    );

  const ENTITY_CAP = `the message has 1001 MIME entities; :anychild examines the first ${LIMITS.maxMimeEntities}`;

  it("examines the first 256 entities, a step each, and warns about the rest", () => {
    // The message itself is the first entity, so part i is entity i + 2.
    const within = run(
      'require "mime"; if header :mime :anychild "X-N" "254" { discard; }',
      manyParts(1000)
    );
    expect(within.implicitKeep).toBe(false);
    const past = run(
      'require "mime"; if header :mime :anychild "X-N" "255" { discard; }',
      manyParts(1000)
    );
    expect(past.implicitKeep).toBe(true);
    expect(past.warnings.map((warning) => warning.message)).toEqual([
      ENTITY_CAP,
    ]);
    // 256 entities examined, each a step, each with one X-N value compared.
    expect(past.steps).toBeGreaterThanOrEqual(2 * LIMITS.maxMimeEntities);
    expect(past.steps).toBeLessThan(2 * LIMITS.maxMimeEntities + 10);
  });

  it("stops a test at 1,024 header fields across entities", () => {
    const wide = message(
      [],
      Array.from({ length: 200 }, (_, i) =>
        entity(
          [
            "Content-Type: text/plain",
            ...Array.from({ length: 9 }, (_field, k) => `X-F${k}: ${i}`),
          ],
          "x"
        )
      )
    );
    const test = (n: number) =>
      run(
        `require "mime"; if header :mime :anychild "X-F0" "${n}" { discard; }`,
        wide
      );
    // 10 fields a part: the message's 3 and 102 parts fit in 1,024, the next does not.
    expect(test(101).implicitKeep).toBe(false);
    const past = test(102);
    expect(past.implicitKeep).toBe(true);
    expect(past.warnings.map((warning) => warning.message)).toEqual([
      `:anychild examines at most ${LIMITS.maxMimeFieldsPerTest} header fields per test; the rest of the message was not examined`,
    ]);
  });

  it("still rejects past 5,000 empty parts under Bulwark's rules", () => {
    // 5,000 empty parts are about 55 KB here; examined in full, two :anychild tests would pass
    // the step budget, and the abort would drop the reject.
    const raw = message(
      [],
      Array.from({ length: 5000 }, () => "")
    );
    expect(raw.length).toBeLessThan(60_000);
    const result = run(
      `require ["fileinto", "mime", "reject"];
if header :mime :anychild :contains "Content-Disposition" "attachment" { fileinto "Attachments"; }
if header :mime :anychild :matches ["Content-Disposition", "Content-Type"] "*.pdf*" { fileinto "Invoices"; }
if address :is "from" "a@example.org" { reject "not from you"; }`,
      raw
    );
    expect(result.aborted).toBe(false);
    expect(result.actions.map((action) => action.type)).toEqual(["reject"]);
    expect(result.warnings.map((warning) => warning.message)).toContain(
      `the message has 5001 MIME entities; :anychild examines the first ${LIMITS.maxMimeEntities}`
    );
  });

  it("reads within the scanner's header budget past a 100 KiB part header", () => {
    const long = entity(
      [
        "Content-Type: text/plain",
        `X-Long: ${"a".repeat(100 * 1024)}`,
        "X-After: 1",
      ],
      "x"
    );
    const result = run(
      'require "mime"; if header :mime :anychild :contains "X-Long" "aaa" { discard; }',
      message([], [long])
    );
    expect(result.errors).toEqual([]);
    expect(result.steps).toBeLessThan(100);
  });

  it("survives nesting past the scanner's depth", () => {
    let body = entity(["Content-Type: text/plain", "X-Deepest: yes"], "x");
    for (let depth = 0; depth < 100; depth += 1) {
      const level = multipart("mixed", `b${depth}`, [body]);
      body = entity([level.header], level.body);
    }
    const result = run(
      'require "mime"; if exists :mime :anychild "X-Deepest" { discard; }',
      body
    );
    expect(result.errors).toEqual([]);
    // Past MAX_DEPTH the rest is one opaque leaf, so its headers are not read.
    expect(result.implicitKeep).toBe(true);
  });

  it("examines the message header only, with a warning, when part headers are unavailable", () => {
    const raw = message(["X-Top: here"], [TEXT, PDF]);
    const missing = run(
      'require "mime"; if header :mime :anychild "X-Top" "here" { discard; } if header :mime :anychild :contains "Content-Disposition" "attachment" { keep; }',
      raw,
      null
    );
    expect(missing.implicitKeep).toBe(false);
    expect(missing.actions.map((action) => action.type)).toEqual(["discard"]);
    expect(missing.warnings.map((warning) => warning.message)).toEqual([
      "MIME part headers are unavailable; :anychild examines the message header only",
    ]);
  });
});

describe("mime (RFC 5703 §4): validation", () => {
  it.each([
    ['if header :mime "a" "b" { keep; }', 'requires "mime"', false],
    ['if header :anychild "a" "b" { keep; }', ":anychild needs :mime", true],
    ['if header :type "a" "b" { keep; }', ":type needs :mime", true],
    ['if header :param ["x"] "a" "b" { keep; }', ":param needs :mime", true],
    [
      'if header :mime :type :subtype "a" "b" { keep; }',
      ":subtype conflicts with :type",
      true,
    ],
    [
      'if header :mime :param "a" "b" { keep; }',
      "takes 2 positional arguments, found 1",
      true,
    ],
    [
      'if address :mime :type "a" "b" { keep; }',
      "unknown tagged argument :type",
      true,
    ],
    [
      'if exists :mime :param ["x"] "a" { keep; }',
      "unknown tagged argument :param",
      true,
    ],
    ['if exists :anychild "a" { keep; }', ":anychild needs :mime", true],
    [
      'require "envelope"; if envelope :mime "to" "a" { keep; }',
      "unknown tagged argument :mime",
      true,
    ],
  ])("refuses %s", (source, expected, withMime) => {
    const prefix =
      withMime && !source.startsWith("require") ? 'require "mime"; ' : "";
    expect(compileError(`${prefix}${source}`).description).toContain(expected);
  });

  it("refuses :index with :mime, which RFC 5703 leaves undefined", () => {
    expect(
      compileError(
        'require ["mime", "index"]; if header :mime :index 1 "a" "b" { keep; }'
      ).description
    ).toContain(":index cannot be combined with :mime");
  });
});

describe("examinesParts", () => {
  it("is true when any test, at any depth, uses :mime :anychild", () => {
    const parts = (source: string): boolean =>
      examinesParts(compileOk(`require ["mime", "fileinto"]; ${source}`));
    expect(parts('if exists :mime :anychild "x" { keep; }')).toBe(true);
    expect(
      parts(
        'if true { if false { keep; } else { if not anyof (false, address :mime :anychild "a" "b") { keep; } } }'
      )
    ).toBe(true);
    expect(
      parts('if false { keep; } elsif header :mime :anychild "a" "b" { keep; }')
    ).toBe(true);
    expect(parts('if header :mime :type "Content-Type" "text" { keep; }')).toBe(
      false
    );
    expect(parts('fileinto "x";')).toBe(false);
  });
});
