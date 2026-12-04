import { describe, expect, it } from "vitest";

import {
  decodeText,
  headerValue,
  parseAddressList,
  parseDelivery,
  parseMessageIds,
  parseStructured,
  partHeaders,
  splitHeaderFields,
} from "../src/index";
import { fixture } from "./fixtures/corpus";

const BLOCK = [
  "Received: from a by b; Tue, 13 Oct 2026 10:00:00 +0000",
  "Subject: =?UTF-8?Q?caf=C3=A9?=",
  "X-Tag: one",
  "x-tag:  two,",
  "\tfolded",
  "To: Team: Ann <ann@example.com>, bob@example.com;, carol@example.com,",
  " =?UTF-8?Q?J=C3=BCrgen?= <j@example.de>",
  "",
].join("\r\n");

describe("header helpers", () => {
  it("splits fields, keeping raw text and unfolding values", () => {
    const fields = splitHeaderFields(BLOCK);
    expect(fields.map((f) => f.name)).toEqual([
      "received",
      "subject",
      "x-tag",
      "x-tag",
      "to",
    ]);
    expect(fields[3]?.raw).toBe("x-tag:  two,\r\n\tfolded\r\n");
    expect(fields[3]?.value).toBe("two,\tfolded");
  });

  it("headerValue returns the last instance, or all in order, unfolded and untrimmed", () => {
    expect(headerValue(BLOCK, "X-TAG")).toBe("  two,\tfolded");
    expect(headerValue(BLOCK, "x-tag", { all: true })).toEqual([
      " one",
      "  two,\tfolded",
    ]);
    expect(headerValue(BLOCK, "missing")).toBeNull();
    expect(headerValue(BLOCK, "missing", { all: true })).toEqual([]);
    expect(decodeText(headerValue(BLOCK, "subject") ?? "")).toBe("café");
  });

  it("parseAddressList flattens groups by default", () => {
    expect(parseAddressList(headerValue(BLOCK, "to") ?? "")).toEqual([
      { email: "ann@example.com", name: "Ann" },
      { email: "bob@example.com", name: null },
      { email: "carol@example.com", name: null },
      { email: "j@example.de", name: "Jürgen" },
    ]);
  });

  it("parseAddressList returns RFC 8621 GroupedAddresses when grouped", () => {
    expect(
      parseAddressList(headerValue(BLOCK, "to") ?? "", { grouped: true })
    ).toEqual([
      {
        addresses: [
          { email: "ann@example.com", name: "Ann" },
          { email: "bob@example.com", name: null },
        ],
        name: "Team",
      },
      {
        addresses: [
          { email: "carol@example.com", name: null },
          { email: "j@example.de", name: "Jürgen" },
        ],
        name: null,
      },
    ]);
    expect(parseAddressList("a@x, b@y", { grouped: true })).toEqual([
      {
        addresses: [
          { email: "a@x", name: null },
          { email: "b@y", name: null },
        ],
        name: null,
      },
    ]);
  });

  it("parseAddressList drops an obsolete route and the space around @, and reads no mailbox out of a comment", () => {
    expect(parseAddressList("<@relay:john@x>")).toEqual([
      { email: "john@x", name: null },
    ]);
    expect(parseAddressList("john @ example.com")).toEqual([
      { email: "john@example.com", name: null },
    ]);
    expect(parseAddressList("(john@example.com)")).toEqual([
      { email: "", name: "john@example.com" },
    ]);
  });

  it("parses message ids and structured values", () => {
    expect(parseMessageIds(" <a@x> (c) <b@y>")).toEqual(["a@x", "b@y"]);
    const ct = parseStructured(
      'Text/Plain; Charset="ISO-8859-1"; format=flowed (comment)'
    );
    expect(ct.value).toBe("text/plain");
    // Parameter values keep their case.
    expect(ct.params.get("charset")).toBe("ISO-8859-1");
    expect(ct.params.get("format")).toBe("flowed");
  });
});

describe("partHeaders", () => {
  it("returns the fields of a nested leaf by partId", () => {
    const { raw } = fixture("nested");
    const img = partHeaders(raw, "1.2");
    expect(img?.map((f) => f.name)).toEqual([
      "content-type",
      "content-id",
      "content-disposition",
      "content-transfer-encoding",
    ]);
    expect(img?.find((f) => f.name === "content-id")?.value).toBe("<logo@x>");
    const csv = partHeaders(raw, "2");
    expect(csv?.[0]?.value).toBe('text/csv; name="data.csv"');
  });

  it("agrees with the partIds in bodyStructure and returns null for unknown ids", () => {
    const { raw } = fixture("mixed-attachments");
    const rec = parseDelivery(
      raw,
      { from: null, to: "a@b" },
      "h",
      "2026-10-13T00:00:00.000Z"
    );
    for (const p of rec.bodyStructure.subParts ?? []) {
      expect(partHeaders(raw, p.partId ?? "")).not.toBeNull();
    }
    expect(partHeaders(raw, "9")).toBeNull();
    expect(partHeaders(raw, "")).toBeNull();
  });

  it("part 1 of a single-part message is the message header", () => {
    const { raw } = fixture("plain");
    expect(
      partHeaders(raw, "1")?.find((f) => f.name === "subject")?.value
    ).toBe("Plain hello");
  });
});

/** Deterministic pseudo-random numbers (Park-Miller). */
const prng = (seed: number) => {
  let state = seed;
  return (): number => {
    state = (state * 48_271) % 2_147_483_647;
    return state;
  };
};

/** The pre-budget splitter, kept as the reference the bounded one must match. */
const referenceSplit = (input: string) => {
  const fields: { name: string | null; raw: string }[] = [];
  for (const line of input.match(/[^\n]*\n|[^\n]+$/gu) ?? []) {
    const last = fields.at(-1);
    if ((line.startsWith(" ") || line.startsWith("\t")) && last) {
      last.raw += line;
      continue;
    }
    const name = /^(?<n>[!-9;-~]+)[ \t]*:/u.exec(line)?.groups?.n ?? null;
    fields.push({ name: name?.toLowerCase() ?? null, raw: line });
  }
  return fields;
};

describe("splitHeaderFields", () => {
  it("splits as the line-by-line splitter did", () => {
    const pieces = ["A: 1", " cont", "\tcont", "", "junk", "B : 2", "\r", ":x"];
    const random = prng(7);
    for (let n = 0; n < 500; n += 1) {
      const lines = Array.from(
        { length: random() % 8 },
        () => pieces[random() % pieces.length]
      );
      const input = lines.join(random() % 2 === 0 ? "\n" : "\r\n");
      expect(
        splitHeaderFields(input).map(({ name, raw }) => ({ name, raw }))
      ).toEqual(referenceSplit(input));
    }
  });
});
