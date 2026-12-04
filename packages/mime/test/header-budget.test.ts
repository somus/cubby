import type { BodyPart } from "@cubby/model";
import { describe, expect, it } from "vitest";

import { ADDRESS_LIST_CAP } from "../src/address";
import type { HeaderMeter } from "../src/headers";
import {
  MESSAGE_HEADERS,
  meterHeaders,
  PART_HEADER,
  readHeader,
  TEXT_FIELD_CAP,
  TOP_HEADER,
} from "../src/headers";
import {
  budgetsReached,
  parseDeliverySafe,
  partHeaders,
  splitHeaderFields,
} from "../src/index";
import { HEADER_CAP } from "../src/parse";
import { CRLF, entity, multipartBody, utf8 } from "./fixtures/build";
import { CLOUDFLARE_HEADERS } from "./fixtures/corpus";

const parse = (raw: Uint8Array) =>
  parseDeliverySafe(
    raw,
    { from: "s@example.net", to: "r@example.org" },
    "h",
    "2026-10-14T00:00:00.000Z"
  );

const leaves = (part: BodyPart): BodyPart[] =>
  part.subParts ? part.subParts.flatMap(leaves) : [part];

const text = (bytes: Uint8Array): string => new TextDecoder().decode(bytes);

/** The bytes a leaf's offset and length point at, as text. */
const bodyOf = (raw: Uint8Array, part: BodyPart): string =>
  text(raw.subarray(part.offset, part.offset + part.length));

const bodyStart = (raw: Uint8Array): number =>
  text(raw).indexOf("\r\n\r\n") + 4;

/**
 * The most bytes header reading may walk per byte of the whole header (finding its end twice,
 * judging its charset: 3), and per byte read into fields (walking its lines, decoding, then
 * splitting, copying and unfolding the fields: 5).
 */
const SCANNED_PER_BYTE = 4;
const READ_PER_BYTE = 8;

describe("top-level header budget", () => {
  it("reads 500,000 short fields only as far as the field budget", () => {
    const raw = utf8(
      `From: s@example.net${CRLF}To: r@example.org${CRLF}${"X:a\r\n".repeat(500_000)}${CRLF}body`
    );
    const meter: HeaderMeter = { read: 0, scanned: 0 };
    meterHeaders(meter);
    let parsed: ReturnType<typeof parse>;
    try {
      parsed = parse(raw);
    } finally {
      meterHeaders(null);
    }
    const { record, warnings } = parsed;
    // Work, not time: a loaded machine cannot fail these.
    expect(meter.scanned).toBeLessThanOrEqual(SCANNED_PER_BYTE * raw.length);
    expect(meter.read).toBeLessThanOrEqual(
      READ_PER_BYTE * utf8(record.headerBlock).length
    );
    expect(record.headerTruncated).toBe(true);
    expect(splitHeaderFields(record.headerBlock)).toHaveLength(
      TOP_HEADER.fields
    );
    expect(text(raw).startsWith(record.headerBlock)).toBe(true);
    expect(record.from).toEqual([{ email: "s@example.net", name: null }]);
    expect(record.to).toEqual([{ email: "r@example.org", name: null }]);
    expect(warnings).toEqual([
      `header over budget: read ${TOP_HEADER.fields} fields, ${utf8(record.headerBlock).length} of ${raw.length - 6} bytes`,
    ]);
    // The body is where the bytes say, whatever was read of the header.
    expect(record.bodyStructure.offset).toBe(raw.length - 4);
    expect(record.ftsText).toBe("body");
  });

  // A search per line cost 16 times a byte's step: 12M one-byte lines took 545 ms whole (host, Bun
  // 1.4.4, 2026-10-28).
  it("finds the end of a header of short lines a step per byte", () => {
    const raw = utf8(`Subject: x${CRLF}${"a\n".repeat(1_000_000)}${CRLF}body`);
    const meter: HeaderMeter = { read: 0, scanned: 0 };
    meterHeaders(meter);
    let parsed: ReturnType<typeof parse>;
    try {
      parsed = parse(raw);
    } finally {
      meterHeaders(null);
    }
    expect(meter.scanned).toBeLessThanOrEqual(SCANNED_PER_BYTE * raw.length);
    expect(parsed.record.ftsText).toBe("body");
  });

  it("stores the same fields the typed properties are read from", () => {
    const raw = utf8(
      entity(
        [
          "Subject: first",
          ...Array.from({ length: 2000 }, (_, i) => `X-Pad-${i}: x`),
          "Subject: past the budget",
          "To: late@example.org",
        ],
        "body"
      )
    );
    const { record } = parse(raw);
    expect(record.subject).toBe("first");
    expect(record.to).toEqual([]);
    expect(record.headerBlock).not.toContain("past the budget");
  });

  it("cuts before a long folded field that is not the first, never inside it", () => {
    const folded = Array.from({ length: 20_000 }, () => ` ${"y".repeat(20)}`);
    const raw = utf8(
      entity(
        [
          "Subject: kept",
          `X-Long: start${CRLF}${folded.join(CRLF)}`,
          "To: a@example.org",
        ],
        "body"
      )
    );
    const { record, warnings } = parse(raw);
    expect(record.headerBlock).toBe(`Subject: kept${CRLF}`);
    expect(record.subject).toBe("kept");
    expect(record.to).toEqual([]);
    expect(record.bodyStructure.offset).toBe(bodyStart(raw));
    expect(warnings[0]).toMatch(/^header over budget: read 1 fields/u);
  });

  it("cuts a first field over the byte budget mid-field and decodes only a bounded part", () => {
    const words = Array.from({ length: 40_000 }, () => "=?utf-8?Q?=C3=A9?=");
    const raw = utf8(
      entity([`Subject: ${words.join(`${CRLF} `)}`, "To: a@example.org"], "x")
    );
    const { record, warnings } = parse(raw);
    expect(record.headerTruncated).toBe(true);
    expect(utf8(record.headerBlock).length).toBe(HEADER_CAP);
    expect(warnings).toContain(
      `subject: over ${TEXT_FIELD_CAP} characters, decoded in part`
    );
    const subject = record.subject ?? "";
    expect(subject.length).toBeGreaterThan(1000);
    expect(subject.length).toBeLessThan(TEXT_FIELD_CAP);
    expect(new Set(subject)).toEqual(new Set(["é"]));
  });

  it("bounds a single field folded over a hundred thousand lines by its bytes", () => {
    const raw = utf8(
      entity([`X-Folded: a${CRLF}${" b\r\n".repeat(100_000)} c`], "body")
    );
    const { record } = parse(raw);
    expect(utf8(record.headerBlock).length).toBeLessThanOrEqual(HEADER_CAP);
    expect(splitHeaderFields(record.headerBlock)).toHaveLength(1);
    expect(record.bodyStructure.offset).toBe(bodyStart(raw));
  });

  it("reads a long To or Cc list up to the address parser's cap", () => {
    const list = Array.from(
      { length: 6000 },
      (_, i) => `"User ${i}" <u${i}@example.org>`
    ).join(`,${CRLF} `);
    const raw = utf8(
      entity(
        ["From: s@example.net", `To: ${list}`, `Cc: c@example.org`],
        "body"
      )
    );
    const { record, warnings } = parse(raw);
    expect(record.headerTruncated).toBe(false);
    expect(warnings).toEqual([
      `to: address list over ${ADDRESS_LIST_CAP} characters, read in part`,
    ]);
    expect(record.to.length).toBeGreaterThan(1000);
    expect(record.to.length).toBeLessThan(6000);
    expect(record.to.every((a, i) => a.email === `u${i}@example.org`)).toBe(
      true
    );
    expect(record.cc).toEqual([{ email: "c@example.org", name: null }]);
  });

  it("keeps the trusted Cloudflare block, which comes first, when padding follows", () => {
    const raw = utf8(
      entity(
        [
          ...CLOUDFLARE_HEADERS,
          "From: s@example.net",
          ...Array.from({ length: 5000 }, (_, i) => `X-Pad-${i}: x`),
        ],
        "body"
      )
    );
    const { record } = parseDeliverySafe(
      raw,
      { from: "s@example.net", to: "r@example.org" },
      "h",
      "2026-10-14T00:00:00.000Z",
      { trustAuth: true }
    );
    expect(record.headerTruncated).toBe(true);
    expect(record.auth).toMatchObject({
      cfSpamScore: 2,
      dkim: "pass",
      dmarc: "pass",
      spf: "pass",
    });
  });

  it("degrades a header of non-field lines or one endless line without throwing", () => {
    for (const header of [
      Array.from({ length: 50_000 }, () => "no colon here").join(CRLF),
      "x".repeat(2_000_000),
    ]) {
      const raw = utf8(`${header}\r\n\r\nbody`);
      const { record, warnings } = parse(raw);
      expect(record.headerTruncated).toBe(true);
      expect(utf8(record.headerBlock).length).toBeLessThanOrEqual(HEADER_CAP);
      expect(record.bodyStructure.offset).toBe(raw.length - 4);
      expect(warnings[0]).toMatch(/^header over budget/u);
    }
  });

  it("judges UTF-8 on the whole header, not on the part that was kept", () => {
    // A byte order mark and Bcc, with the one byte that is not UTF-8 past the cut: the
    // header is windows-1252, so the mark is text and the line no field, in the stored block
    // and in the typed fields alike.
    const raw = Uint8Array.from([
      0xef,
      0xbb,
      0xbf,
      ...utf8(`Bcc: hidden@example.org${CRLF}`),
      ...utf8(`X-Pad: ${"p".repeat(HEADER_CAP)}${CRLF}`),
      ...utf8("X-Bad: "),
      0xff,
      ...utf8(`${CRLF}${CRLF}body`),
    ]);
    const { record } = parse(raw);
    expect(record.headerBlock).toBe(`ï»¿Bcc: hidden@example.org${CRLF}`);
    expect(splitHeaderFields(record.headerBlock)[0]?.name).toBeNull();
    expect(record.bcc).toEqual([]);
  });

  it("backs a mid-field cut off to a character boundary only in a UTF-8 header", () => {
    const value = "€".repeat(100_000);
    const asUtf8 = parse(utf8(entity([`X-Long: ${value}`], "x"))).record;
    expect(asUtf8.headerBlock).not.toContain("�");
    expect(utf8(asUtf8.headerBlock).length).toBeGreaterThan(HEADER_CAP - 3);
    expect(utf8(asUtf8.headerBlock).length).toBeLessThanOrEqual(HEADER_CAP);
    // The same bytes with one invalid byte later on are windows-1252, cut exactly.
    const bytes = Uint8Array.from([
      ...utf8(`X-Long: ${value}${CRLF}X-Bad: `),
      0xff,
      ...utf8(`${CRLF}${CRLF}x`),
    ]);
    expect(parse(bytes).record.headerBlock).toHaveLength(HEADER_CAP);
  });
});

const message = (parts: string[]) =>
  utf8(
    entity(
      ["From: s@example.net", "Content-Type: multipart/mixed; boundary=b"],
      multipartBody("b", parts)
    )
  );

describe("part header budget", () => {
  it("reads a part's header bomb only as far as its own budget", () => {
    const bomb = entity(
      [
        "Content-Type: text/html; charset=utf-8",
        ...Array.from({ length: 10_000 }, (_, i) => `X-Pad-${i}: x`),
        "Content-Disposition: attachment; filename=late.bin",
      ],
      "<p>bomb</p>"
    );
    const after = entity(
      ["Content-Type: application/pdf", "Content-Disposition: attachment"],
      "pdf"
    );
    const raw = message([bomb, after]);
    const { record, warnings } = parse(raw);
    const [first, second] = leaves(record.bodyStructure);
    expect(first).toMatchObject({ charset: "utf-8", type: "text/html" });
    expect(first?.disposition).toBeNull();
    expect(bodyOf(raw, first as BodyPart)).toBe("<p>bomb</p>");
    expect(second).toMatchObject({
      disposition: "attachment",
      type: "application/pdf",
    });
    expect(bodyOf(raw, second as BodyPart)).toBe("pdf");
    expect(record.ftsText).toBe("bomb");
    expect(warnings).toEqual([
      "part headers over budget: 1 read in part or not at all",
    ]);
    expect(partHeaders(raw, "1")).toHaveLength(PART_HEADER.fields);
  });

  it("falls back to the default type when Content-Type is past the part's budget", () => {
    const late = entity(
      [
        ...Array.from(
          { length: PART_HEADER.fields },
          (_, i) => `X-Pad-${i}: x`
        ),
        "Content-Type: image/png",
      ],
      "data"
    );
    const { record } = parse(message([late]));
    expect(leaves(record.bodyStructure)[0]?.type).toBe("text/plain");
  });

  it("turns parts past the message's budget into octet-stream, offsets intact", () => {
    const perPart = 200;
    const count = Math.ceil(MESSAGE_HEADERS.fields / perPart) + 20;
    const parts = Array.from({ length: count }, (_part, i) =>
      entity(
        [
          "Content-Type: text/plain; charset=utf-8",
          ...Array.from({ length: perPart - 1 }, (_, k) => `X-${k}: x`),
        ],
        `part ${i}`
      )
    );
    const raw = message(parts);
    const { record, warnings } = parse(raw);
    const all = leaves(record.bodyStructure);
    expect(all).toHaveLength(count);
    for (const [i, part] of all.entries()) {
      expect(bodyOf(raw, part)).toBe(`part ${i}`);
    }
    const read = all.filter((p) => p.type === "text/plain");
    const unread = all.filter((p) => p.type === "application/octet-stream");
    expect(read.length + unread.length).toBe(count);
    expect(read.length).toBeLessThanOrEqual(
      Math.ceil(MESSAGE_HEADERS.fields / perPart)
    );
    expect(unread.length).toBeGreaterThan(19);
    expect(record.attachmentParts).toEqual(
      expect.arrayContaining(unread.map((p) => p.partId))
    );
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toMatch(/^part headers over budget: \d+ read in part/u);
  });

  it("finds an 8-bit boundary in the Content-Type field's own bytes", () => {
    // "b", 0xE9, "b": windows-1252 "béb".
    const boundary = [0x62, 0xe9, 0x62];
    const raw = Uint8Array.from([
      ...utf8("Content-Type: multipart/mixed; boundary="),
      ...boundary,
      ...utf8(`${CRLF}${CRLF}--`),
      ...boundary,
      ...utf8(`${CRLF}Content-Type: text/plain${CRLF}${CRLF}inner${CRLF}--`),
      ...boundary,
      ...utf8(`--${CRLF}`),
    ]);
    const { record } = parse(raw);
    expect(record.bodyStructure.type).toBe("multipart/mixed");
    expect(record.ftsText).toBe("inner");
  });
});

describe("readHeader", () => {
  it("counts every line that starts a field, junk lines included", () => {
    const header = utf8(`A: 1${CRLF}junk${CRLF} folded${CRLF}B: 2${CRLF}`);
    const read = readHeader(header, 0, header.length, {
      bytes: 1000,
      fields: 2,
    });
    expect(read.fields.map((f) => f.name)).toEqual(["a", null]);
    expect(read.starts).toEqual([0, 6]);
    expect(read.cut).toBe(text(header).indexOf("B:"));
    expect(read.truncated).toBe(true);
  });

  it("reads nothing from a budget already spent", () => {
    const header = utf8(`A: 1${CRLF}`);
    const read = readHeader(header, 0, header.length, { bytes: 0, fields: 0 });
    expect(read).toMatchObject({ bytes: 0, fields: [], truncated: true });
  });
});

describe("budgetsReached", () => {
  it("names each budget a parse's warnings report, once, without their text", () => {
    expect(
      budgetsReached([
        "header over budget: read 1024 fields, 5165 of 2500055 bytes",
        "part headers over budget: 3 read in part or not at all",
        "to: address list over 65536 characters, read in part",
        "reply-to: address list over 65536 characters, read in part",
        "subject: over 65536 characters, decoded in part",
        "html over 1048576 characters; converted its start only",
        "cut 2 links longer than 16384 characters",
        "dropped 3 links not using http, https or mailto",
      ])
    ).toEqual([
      "header",
      "partHeaders",
      "addressList",
      "subject",
      "html",
      "url",
    ]);
    expect(budgetsReached(["from failed: Error: x"])).toEqual([]);
  });
});
