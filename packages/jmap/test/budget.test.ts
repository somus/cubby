import * as fc from "fast-check";
import { describe, expect, it } from "vitest";

import {
  jsonSizer,
  meterSizer,
  RESPONSES_START,
  tupleSize,
} from "../src/core/budget";
import type { SizerMeter } from "../src/core/budget";
import { account, request } from "./harness";
import type { Account, Call } from "./harness";

const utf8 = (value: unknown): number =>
  new TextEncoder().encode(JSON.stringify(value)).length;

// Every class of code unit JSON.stringify treats apart: quote, backslash, the short and the
// \u00XX escapes, DEL, each UTF-8 width, lone and paired surrogates in either order.
const HOSTILE = [
  '"',
  "\\",
  "\b",
  "\t",
  "\n",
  "\f",
  "\r",
  "\u0000",
  "\u001F",
  "\u007F",
  "\u0080",
  "߿",
  "ࠀ",
  "￿",
  "\uD800",
  "\uDBFF",
  "\uDC00",
  "\uDFFF",
  "\uDE00\uD83D",
  "😀",
  "漢",
  "é",
  "a",
  " ",
  "~",
];

const hostileString = fc.string({
  unit: fc.oneof(
    fc.constantFrom(...HOSTILE),
    fc.string({ maxLength: 1, minLength: 1, unit: "binary" })
  ),
});

const { value: jsonValue } = fc.letrec<{ value: unknown }>((tie) => ({
  value: fc.oneof(
    { depthSize: "small", withCrossShrink: true },
    hostileString,
    fc.double(),
    fc.integer(),
    fc.boolean(),
    fc.constant(null),
    fc.array(fc.option(tie("value"), { nil: undefined })),
    fc.dictionary(
      hostileString,
      fc.oneof(
        fc.option(tie("value"), { nil: undefined }),
        fc.constant(() => 1)
      )
    )
  ),
}));

// Bulwark's Mailbox page: the newest 50 Emails with the list properties, and their Threads.
const mailboxPage = (a: Account): Call[] => [
  [
    "Email/query",
    {
      accountId: a.id,
      calculateTotal: true,
      filter: { inMailbox: a.role("inbox") },
      limit: 50,
      sort: [{ isAscending: false, property: "receivedAt" }],
    },
    "0",
  ],
  [
    "Email/get",
    {
      "#ids": { name: "Email/query", path: "/ids", resultOf: "0" },
      accountId: a.id,
      properties: [
        "id",
        "threadId",
        "mailboxIds",
        "keywords",
        "size",
        "receivedAt",
        "sentAt",
        "from",
        "to",
        "cc",
        "subject",
        "preview",
        "hasAttachment",
        "blobId",
      ],
    },
    "1",
  ],
  [
    "Thread/get",
    {
      "#ids": {
        name: "Email/get",
        path: "/list/*/threadId",
        resultOf: "1",
      },
      accountId: a.id,
    },
    "2",
  ],
];

describe("jsonSizer", () => {
  it("counts the UTF-8 bytes JSON.stringify writes for any JSON value", () => {
    fc.assert(
      fc.property(jsonValue, (value) => {
        expect(jsonSizer()(value)).toBe(utf8(value));
      }),
      { numRuns: 2000 }
    );
  });

  it("counts as null what JSON.stringify drops or cannot write, and a Date as an empty object", () => {
    const value = [undefined, () => 1, Symbol("s")];
    expect(jsonSizer()(value)).toBe(utf8(value));
    expect(jsonSizer()({ a: undefined, b: () => 1 })).toBe(utf8({}));
    // oxlint-disable-next-line unicorn/no-useless-undefined -- the value sized is undefined
    expect(jsonSizer()(undefined)).toBe(4);
    expect(jsonSizer()(10n)).toBe(4);
    expect(jsonSizer()({ at: new Date(0) })).toBe(utf8({ at: {} }));
  });

  it("counts strings longer than its scratch buffer, a code point split at every edge", () => {
    for (const filler of ["a", "é", "漢"]) {
      for (let pad = 0; pad < 4; pad += 1) {
        const value = `${filler.repeat(70_000 + pad)}😀\uD800"${"😀".repeat(20_000)}`;
        expect(jsonSizer()(value)).toBe(utf8(value));
      }
    }
  });

  it("counts a value shared by reference at every place it appears", () => {
    const shared = { text: "漢\n".repeat(10) };
    const value = [shared, { a: shared, b: [shared, shared] }];
    expect(jsonSizer()(value)).toBe(utf8(value));
  });
});

describe("meterSizer", () => {
  it("encodes no code unit to size an all-ASCII Mailbox page", async () => {
    const a = account();
    for (let i = 0; i < 50; i += 1) {
      a.deliver({ subject: `Report ${i}` });
    }
    const response = await request(a, mailboxPage(a));
    const meter: SizerMeter = { encoded: 0 };
    meterSizer(meter);
    try {
      const size = jsonSizer();
      const counted = response.methodResponses.reduce(
        (sum, [name, args, id]) => sum + tupleSize(size, name, args, id),
        RESPONSES_START
      );
      expect(counted).toBe(utf8(response.methodResponses));
    } finally {
      meterSizer(null);
      a.db.close();
    }
    expect(response.methodResponses.map(([name]) => name)).toEqual([
      "Email/query",
      "Email/get",
      "Thread/get",
    ]);
    expect(meter.encoded).toBe(0);
  });

  it("encodes only the strings that need it", () => {
    const meter: SizerMeter = { encoded: 0 };
    meterSizer(meter);
    try {
      jsonSizer()({ ascii: "plain text", quoted: 'a "b"', wide: "漢字" });
    } finally {
      meterSizer(null);
    }
    expect(meter.encoded).toBe('a "b"'.length + "漢字".length);
  });
});
