import { describe, expect, it } from "vitest";

import { compile, deserialize, LIMITS, serialize } from "../src/index";
import { compileOk, runScript } from "./helpers";

const SCRIPT = `require ["fileinto", "variables", "relational", "comparator-i;ascii-numeric", "imap4flags", "date", "body", "vacation", "copy", "mailbox", "envelope", "spamtest", "reject"];
if allof (header :matches "subject" "[*]*", not exists "x-spam", envelope :domain "from" "desert.example.org") {
  set :lower "s" "\${1}";
  addflag "\\\\Seen";
  fileinto :copy :create :flags ["$a"] "Lists";
} elsif anyof (body :raw :contains "x", date :value "ge" :originalzone "date" "hour" "09",
               currentdate :zone "+0100" "year" "2026", spamtest :count "eq" "1", size :over 1K,
               hasflag "x", string "a" "b", mailboxexists "INBOX", address :all "from" "x") {
  vacation :days 3 :subject "away" :addresses ["a@b.example"] "gone";
  redirect "a@b.example";
} else { discard; keep; stop; }`;

/** A script using the extensions added after COMPILED_VERSION 1 was fixed, each as an optional field. */
const TIER_ONE = `require ["envelope", "subaddress", "index", "date", "fileinto", "mailboxid", "special-use", "mime"];
if anyof (envelope :detail "to" "shop", address :user :index 1 :last "from" "coyote",
          header :index 2 :contains "received" "mx", date :index 1 "date" "year" "2026",
          mailboxidexists "7", specialuse_exists "Junk" "\\\\Junk", specialuse_exists "\\\\Trash",
          header :mime :anychild :contains "Content-Disposition" "attachment",
          header :mime :param ["filename", "name"] :matches "Content-Type" "*.pdf",
          header :mime :type "Content-Type" "multipart", address :mime :anychild "content-from" "a@b.c",
          exists :mime :anychild "content-md5") {
  fileinto :mailboxid "7" "Lists";
  fileinto :specialuse "\\\\Junk" "Spam";
}`;

/** A script using the tier 2 extensions (ADR 0026), each as an optional test or command. */
const TIER_TWO = `require ["duplicate", "variables", "enotify", "vacation-seconds"];
set :encodeurl "q" "a b";
if anyof (duplicate, duplicate :handle "h" :header "x-id" :seconds 60 :last,
          duplicate :uniqueid "\${1}", valid_notify_method "mailto:a@example.com",
          notify_method_capability :is "mailto:a@example.com" "online" "maybe") {
  notify :from "me@example.org" :importance "1" :options ["k=v"] :message "\${q}" "mailto:a@example.com";
  notify "mailto:b@example.com";
  vacation :seconds 7200 "away";
  discard;
}`;

/** What master compiled at d4cc84ee, before the extensions above: a form stored then. */
const MASTER_SOURCE =
  'require ["fileinto", "envelope", "date", "relational"]; if anyof (address :localpart "from" "coyote", envelope :domain "to" "acme.example.com", header :contains "subject" "fwd", date :value "ge" "date" "year" "2026") { fileinto "Lists"; }';
const MASTER_FORM =
  '{"commands":[{"branches":[{"block":[{"column":220,"line":1,"copy":false,"create":false,"flags":null,"mailbox":"Lists","type":"fileinto"}],"test":{"column":60,"line":1,"operands":[{"column":67,"line":1,"headers":["from"],"keys":["coyote"],"match":{"comparator":"i;ascii-casemap","matchType":{"type":"is"}},"part":"localpart","type":"address"},{"column":103,"line":1,"envelopeParts":["to"],"keys":["acme.example.com"],"match":{"comparator":"i;ascii-casemap","matchType":{"type":"is"}},"part":"domain","type":"envelope"},{"column":145,"line":1,"headers":["subject"],"keys":["fwd"],"match":{"comparator":"i;ascii-casemap","matchType":{"type":"contains"}},"type":"header"},{"column":179,"line":1,"datePart":"year","header":"date","keys":["2026"],"match":{"comparator":"i;ascii-casemap","matchType":{"relation":"ge","type":"value"}},"type":"date","zone":{"type":"local"}}],"type":"anyof"}}],"column":57,"line":1,"otherwise":null,"type":"if"}],"extensions":["fileinto","envelope","date","relational"],"version":1}';

type Path = (string | number)[];

const paths = (value: unknown, prefix: Path = []): Path[] => {
  if (Array.isArray(value)) {
    return [prefix, ...value.flatMap((item, i) => paths(item, [...prefix, i]))];
  }
  if (typeof value === "object" && value !== null) {
    return [
      prefix,
      ...Object.entries(value).flatMap(([k, v]) => paths(v, [...prefix, k])),
    ];
  }
  return [prefix];
};

const replaced = (json: string, path: Path, next: unknown): unknown => {
  const copy: unknown = JSON.parse(json);
  let node = copy as Record<string | number, unknown>;
  for (const key of path.slice(0, -1)) {
    node = node[key] as Record<string | number, unknown>;
  }
  const last = path.at(-1);
  if (last !== undefined) {
    node[last] = next;
  }
  return copy;
};

describe("stored compiled scripts", () => {
  it.each([
    ["the base extensions", SCRIPT],
    ["the tier 1 extensions", TIER_ONE],
    ["the tier 2 extensions", TIER_TWO],
  ])("round-trip through deserialize with %s", (_name, source) => {
    const compiled = compileOk(source);
    const json = serialize(compiled);
    const back = deserialize(json);
    expect(back.isOk() && back.value).toEqual(compiled);
    expect(back.isOk() && serialize(back.value)).toBe(json);
  });

  it("load a form stored before the tier 1 extensions, which compiles the same today", () => {
    const stored = deserialize(MASTER_FORM);
    expect(stored.isOk()).toBe(true);
    expect(serialize(compileOk(MASTER_SOURCE))).toBe(MASTER_FORM);
    expect(stored.isOk() && runScript(stored.value).implicitKeep).toBe(false);
  });

  it("refuses text that is not JSON", () => {
    expect(deserialize("{").isErr()).toBe(true);
  });

  it.each([SCRIPT, TIER_ONE, TIER_TWO])(
    "fail closed on every tampered field instead of throwing in execute",
    (source) => {
      const compiled = compileOk(source);
      const bad: unknown[] = [null, 42, Number.NaN, "zz", true, [], {}, [{}]];
      let refused = 0;
      let accepted = 0;
      for (const path of paths(compiled).filter((p) => p.length > 0)) {
        for (const value of bad) {
          const json = JSON.stringify(
            replaced(serialize(compiled), path, value)
          );
          const result = deserialize(json);
          if (result.isErr()) {
            refused += 1;
            expect(result.error._tag).toBe("invalidSieve");
          } else {
            accepted += 1;
            expect(() => runScript(result.value)).not.toThrow();
          }
        }
      }
      expect(refused).toBeGreaterThan(accepted);
    }
  );

  it.each([
    [
      "an unknown command",
      {
        commands: [{ column: 1, line: 1, type: "frobnicate" }],
        extensions: [],
        version: 1,
      },
    ],
    [
      "an unknown test",
      {
        commands: [
          {
            branches: [
              { block: [], test: { column: 1, line: 1, type: "regex" } },
            ],
            column: 1,
            line: 1,
            otherwise: null,
            type: "if",
          },
        ],
        extensions: [],
        version: 1,
      },
    ],
    [
      "a missing field",
      {
        commands: [{ column: 1, line: 1, type: "fileinto" }],
        extensions: [],
        version: 1,
      },
    ],
    [
      "an unknown comparator",
      {
        commands: [
          {
            branches: [
              {
                block: [],
                test: {
                  column: 1,
                  headers: ["a"],
                  keys: ["b"],
                  line: 1,
                  match: { comparator: "i;klingon", matchType: { type: "is" } },
                  type: "header",
                },
              },
            ],
            column: 1,
            line: 1,
            otherwise: null,
            type: "if",
          },
        ],
        extensions: [],
        version: 1,
      },
    ],
    [
      "a prototype key as a type",
      {
        commands: [{ column: 1, line: 1, type: "constructor" }],
        extensions: [],
        version: 1,
      },
    ],
    ["another version", { commands: [], extensions: [], version: 2 }],
    [
      "an extension this build does not support",
      { commands: [], extensions: ["fileinto", "regex"], version: 1 },
    ],
    ["no commands or extensions", { version: 1 }],
    ["an array at the top", []],
  ])("refuses %s", (_name, value) => {
    expect(deserialize(JSON.stringify(value)).isErr()).toBe(true);
  });

  it("refuses blocks nested past the limit", () => {
    let block: unknown[] = [{ column: 1, line: 1, type: "keep" }];
    for (let i = 0; i < LIMITS.maxNestingDepth + 1; i += 1) {
      block = [
        {
          branches: [{ block, test: { column: 1, line: 1, type: "true" } }],
          column: 1,
          line: 1,
          otherwise: null,
          type: "if",
        },
      ];
    }
    expect(
      deserialize(
        JSON.stringify({ commands: block, extensions: [], version: 1 })
      ).isErr()
    ).toBe(true);
  });
});

const sizedSource = (bytes: number): string => {
  const tail = "\nkeep;";
  return `#${"x".repeat(bytes - 1 - tail.length)}${tail}`;
};
const nestedTests = (depth: number): string =>
  `if ${"not ".repeat(depth - 1)}true { keep; }`;
const nestedLists = (depth: number): string =>
  `if ${"anyof (".repeat(depth - 1)}true${")".repeat(depth - 1)} { keep; }`;
const nestedBlocks = (depth: number): string =>
  `${"if true {".repeat(depth)}keep;${"}".repeat(depth)}`;

describe("source bounds", () => {
  it("accepts a script of exactly 64 KB and refuses one byte more", () => {
    expect(sizedSource(65_536)).toHaveLength(65_536);
    expect(compile(sizedSource(65_536)).isOk()).toBe(true);
    const over = compile(sizedSource(65_537));
    expect(over.isErr() && over.error.description).toContain(
      "exceeds 65536 bytes"
    );
  });

  it("counts UTF-8 bytes, not characters", () => {
    const source = `#${"é".repeat(32_766)}\nkeep;`;
    expect(source.length).toBeLessThan(65_536);
    expect(compile(source).isErr()).toBe(true);
  });

  it("accepts tests nested 16 deep and refuses 17", () => {
    expect(compile(nestedTests(16)).isOk()).toBe(true);
    const over = compile(nestedTests(17));
    expect(over.isErr() && over.error.description).toContain(
      "tests nested deeper than 16"
    );
    expect(compile(nestedLists(16)).isOk()).toBe(true);
    expect(compile(nestedLists(17)).isErr()).toBe(true);
  });

  it("accepts blocks nested 16 deep and refuses 17", () => {
    expect(compile(nestedBlocks(16)).isOk()).toBe(true);
    const over = compile(nestedBlocks(17));
    expect(over.isErr() && over.error.description).toContain(
      "blocks nested deeper than 16"
    );
  });

  it("counts test depth separately from block depth", () => {
    const source = `${"if true {".repeat(15)}if ${"not ".repeat(15)}true { keep; }${"}".repeat(15)}`;
    expect(compile(source).isOk()).toBe(true);
  });
});
