// FETCH rendering: the RFC 9051 examples byte for byte, sections resolved to the bytes they name,
// and, for any structure and any header values, output that never throws and that a strict
// client parser reads as the grammar's `body` and `envelope`, nothing escaping its line.
import type { BodyPart, ImapAddress, ImapEnvelope } from "@cubby/model";
import * as fc from "fast-check";
import { describe, expect, it } from "vitest";

import {
  binarySection,
  headerFields,
  partialSpan,
  ResponseWriter,
  sectionRange,
  storedHeader,
  writeBodyStructure,
  writeEnvelope,
  writeFetchItem,
} from "../src/index";
import type { Section } from "../src/index";
import { bytes } from "./helpers";
import { checkBody, checkEnvelope, readFetch } from "./response-reader";

const decoder = new TextDecoder();

const part = (fields: Partial<BodyPart> & { type: string }): BodyPart => ({
  charset: null,
  cid: null,
  disposition: null,
  encoding: "7bit",
  language: null,
  length: 0,
  location: null,
  name: null,
  offset: 0,
  partId: "1",
  size: 0,
  subParts: null,
  ...fields,
});

const fetchLine = (write: (w: ResponseWriter) => void): Uint8Array => {
  const w = new ResponseWriter();
  w.untagged().atom("1").atom("FETCH").open();
  write(w);
  w.close().end();
  return w.take();
};

const rendered = (write: (w: ResponseWriter) => void): string =>
  decoder.decode(fetchLine(write)).slice("* 1 FETCH (".length, -3);

/** FETCH PREVIEW of `text`, rendered by a writer with or without UTF-8 enabled. */
const preview = (text: string, utf8 = false): string => {
  const w = new ResponseWriter(utf8);
  writeFetchItem(
    w,
    { kind: "PREVIEW", lazy: true },
    { preview: text, receivedAt: 0, size: 1 }
  );
  return decoder.decode(w.take());
};

const ENVELOPE: ImapEnvelope = {
  bcc: [],
  cc: [
    { host: "CNRI.Reston.VA.US", mailbox: "minutes", name: null },
    { host: "MIT.EDU", mailbox: "KLENSIN", name: "John Klensin" },
  ],
  date: "Wed, 17 Jul 1996 02:23:25 -0700 (PDT)",
  from: [{ host: "cac.washington.edu", mailbox: "gray", name: "Terry Gray" }],
  inReplyTo: null,
  messageId: "<B27397-0100000@cac.washington.edu>",
  replyTo: [],
  sender: [],
  subject: "IMAP4rev1 WG mtg summary and minutes",
  to: [{ host: "cac.washington.edu", mailbox: "imap", name: null }],
};

describe("the RFC 9051 §7.5.2 examples", () => {
  it("ENVELOPE, Sender and Reply-To defaulting to From", () => {
    expect(rendered((w) => writeEnvelope(w, ENVELOPE))).toBe(
      '("Wed, 17 Jul 1996 02:23:25 -0700 (PDT)" "IMAP4rev1 WG mtg summary and minutes" (("Terry Gray" NIL "gray" "cac.washington.edu")) (("Terry Gray" NIL "gray" "cac.washington.edu")) (("Terry Gray" NIL "gray" "cac.washington.edu")) ((NIL NIL "imap" "cac.washington.edu")) ((NIL NIL "minutes" "CNRI.Reston.VA.US")("John Klensin" NIL "KLENSIN" "MIT.EDU")) NIL NIL "<B27397-0100000@cac.washington.edu>")'
    );
  });

  const mixed = part({
    partId: null,
    subParts: [
      part({
        imap: { header: 0, lines: 23, params: [["charset", "US-ASCII"]] },
        length: 1152,
        type: "text/plain",
      }),
      part({
        cid: "960723163407.20117h@cac.washington.edu",
        encoding: "base64",
        imap: {
          description: "Compiler diff",
          header: 0,
          lines: 73,
          params: [
            ["charset", "US-ASCII"],
            ["name", "cc.diff"],
          ],
        },
        length: 4554,
        type: "text/plain",
      }),
    ],
    type: "multipart/mixed",
  });

  it("BODY of a multipart", () => {
    expect(rendered((w) => writeBodyStructure(w, mixed, false))).toBe(
      '(("TEXT" "PLAIN" ("CHARSET" "US-ASCII") NIL NIL "7BIT" 1152 23)("TEXT" "PLAIN" ("CHARSET" "US-ASCII" "NAME" "cc.diff") "<960723163407.20117h@cac.washington.edu>" "Compiler diff" "BASE64" 4554 73) "MIXED")'
    );
  });

  it("BODYSTRUCTURE with extension data, the default charset of a text part", () => {
    const text = part({
      imap: { header: 0, lines: 92 },
      length: 3028,
      type: "text/plain",
    });
    expect(rendered((w) => writeBodyStructure(w, text, true))).toBe(
      '("TEXT" "PLAIN" ("CHARSET" "US-ASCII") NIL NIL "7BIT" 3028 92 NIL NIL NIL NIL)'
    );
    expect(rendered((w) => writeBodyStructure(w, mixed, true))).toBe(
      '(("TEXT" "PLAIN" ("CHARSET" "US-ASCII") NIL NIL "7BIT" 1152 23 NIL NIL NIL NIL)("TEXT" "PLAIN" ("CHARSET" "US-ASCII" "NAME" "cc.diff") "<960723163407.20117h@cac.washington.edu>" "Compiler diff" "BASE64" 4554 73 NIL NIL NIL NIL) "MIXED" NIL NIL NIL NIL)'
    );
  });

  it("an attachment's disposition, languages and location; a message/rfc822 part", () => {
    const pdf = part({
      disposition: "attachment",
      encoding: "base64",
      imap: {
        dispositionParams: [["filename", "a.pdf"]],
        header: 0,
        md5: "abc=",
        params: [["name", "a.pdf"]],
      },
      language: ["en", "de"],
      length: 10,
      location: "https://x.example/a.pdf",
      type: "application/pdf",
    });
    expect(rendered((w) => writeBodyStructure(w, pdf, true))).toBe(
      '("APPLICATION" "PDF" ("NAME" "a.pdf") NIL NIL "BASE64" 10 "abc=" ("ATTACHMENT" ("FILENAME" "a.pdf")) ("en" "de") "https://x.example/a.pdf")'
    );
    const inner = part({
      imap: { header: 20, lines: 1 },
      length: 5,
      offset: 40,
      type: "text/plain",
    });
    const message = part({
      imap: { body: inner, envelope: ENVELOPE, header: 0, lines: 3 },
      length: 25,
      offset: 20,
      type: "message/rfc822",
    });
    const out = rendered((w) => writeBodyStructure(w, message, false));
    expect(out).toMatch(
      /^\("MESSAGE" "RFC822" NIL NIL NIL "7BIT" 25 \("Wed, 17 Jul/u
    );
    expect(out).toMatch(
      / \("TEXT" "PLAIN" \("CHARSET" "US-ASCII"\) NIL NIL "7BIT" 5 1\) 3\)$/u
    );
    // Not scanned (transfer-encoded): an empty envelope and body keep the grammar.
    const opaque = part({
      encoding: "base64",
      imap: { header: 0, lines: 2 },
      length: 8,
      type: "message/rfc822",
    });
    expect(rendered((w) => writeBodyStructure(w, opaque, false))).toBe(
      '("MESSAGE" "RFC822" NIL NIL NIL "BASE64" 8 (NIL NIL NIL NIL NIL NIL NIL NIL NIL NIL) ("TEXT" "PLAIN" ("CHARSET" "US-ASCII") NIL NIL "7BIT" 0 0) 2)'
    );
  });

  it("a non-ASCII parameter goes out as an RFC 2231 extended value unless UTF-8 is enabled", () => {
    const pdf = part({
      disposition: "attachment",
      imap: {
        dispositionParams: [["filename", "Grüße (1).pdf"]],
        header: 0,
        params: [["name", "é"]],
      },
      type: "application/pdf",
    });
    expect(rendered((w) => writeBodyStructure(w, pdf, true))).toBe(
      `("APPLICATION" "PDF" ("NAME*" "utf-8''%C3%A9") NIL NIL "7BIT" 0 NIL ("ATTACHMENT" ("FILENAME*" "utf-8''Gr%C3%BC%C3%9Fe%20%281%29.pdf")) NIL NIL)`
    );
    const w = new ResponseWriter(true);
    writeBodyStructure(w, pdf, false);
    expect(decoder.decode(w.take())).toBe(
      '("APPLICATION" "PDF" ("NAME" "é") NIL NIL "7BIT" 0)'
    );
  });

  it("a source route is the address's second field", () => {
    const from = [
      { host: "domain", mailbox: "user", name: null, route: "@route" },
    ];
    expect(
      rendered((w) => writeEnvelope(w, { ...ENVELOPE, cc: [], from, to: [] }))
    ).toContain(
      '((NIL "@route" "user" "domain")) ((NIL "@route" "user" "domain")) ((NIL "@route" "user" "domain")) NIL NIL NIL'
    );
  });

  it("a header value that cannot be quoted goes out as a literal", () => {
    const out = rendered((w) =>
      writeEnvelope(w, { ...ENVELOPE, subject: 'a "quoted"\r\n* 2 EXPUNGE' })
    );
    expect(out).toContain(' {23}\r\na "quoted"\r\n* 2 EXPUNGE (');
  });

  it("RFC822.SIZE and INTERNALDATE come from the row", () => {
    const message = {
      receivedAt: Date.UTC(1996, 6, 17, 9, 44, 25),
      size: 4286,
    };
    expect(
      rendered((w) => {
        writeFetchItem(w, { kind: "RFC822.SIZE" }, message);
        writeFetchItem(w, { kind: "INTERNALDATE" }, message);
      })
    ).toBe('RFC822.SIZE 4286 INTERNALDATE "17-Jul-1996 09:44:25 +0000"');
    expect(
      writeFetchItem(new ResponseWriter(), { kind: "FLAGS" }, message)
    ).toBe(false);
    expect(() =>
      writeFetchItem(new ResponseWriter(), { kind: "ENVELOPE" }, message)
    ).toThrow();
  });

  it("PREVIEW is a string, empty for no text, its UTF-8 a literal without UTF8=ACCEPT", () => {
    expect(preview("Hello there")).toBe('PREVIEW "Hello there"');
    expect(preview("")).toBe('PREVIEW ""');
    expect(preview("Grüße")).toBe("PREVIEW {7}\r\nGrüße");
    expect(preview("Grüße", true)).toBe('PREVIEW "Grüße"');
    expect(() =>
      writeFetchItem(
        new ResponseWriter(),
        { kind: "PREVIEW", lazy: false },
        { receivedAt: 0, size: 1 }
      )
    ).toThrow();
  });
});

// A message laid out as the RFC 9051 §6.4.5 example's parts: HEADER, then a multipart/mixed TEXT
// with 1 text, 2 application, and 3 a message/rfc822 holding a multipart/mixed of 3.1 and 3.2.
const RAW = [
  "Subject: x\r\nContent-Type: multipart/mixed; boundary=b\r\n\r\n",
  "--b\r\n\r\none\r\n",
  "--b\r\nContent-Type: application/octet-stream\r\n\r\nAAAA\r\n",
  "--b\r\nContent-Type: message/rfc822\r\n\r\n",
  "Subject: in\r\nContent-Type: multipart/mixed; boundary=c\r\n\r\n",
  "--c\r\n\r\ntwo\r\n--c\r\nContent-Type: image/png\r\n\r\nPNG\r\n--c--\r\n",
  "--b--\r\n",
].join("");
const at = (s: string): number => RAW.indexOf(s);

const leaf = (
  type: string,
  body: string,
  header: number,
  lines?: number
): BodyPart =>
  part({
    imap: { header, ...(lines === undefined ? {} : { lines }) },
    length: body.length,
    offset: at(body),
    type,
  });

const innerRoot = part({
  imap: { header: at("--c\r\n\r\ntwo") - at("Subject: in") },
  length: at("--b--") - 2 - at("--c\r\n\r\ntwo"),
  offset: at("--c\r\n\r\ntwo"),
  partId: null,
  subParts: [
    leaf("text/plain", "two", 2, 0),
    leaf("image/png", "PNG", "Content-Type: image/png\r\n\r\n".length),
  ],
  type: "multipart/mixed",
});
const ROOT = part({
  imap: { header: at("--b\r\n\r\none") },
  length: RAW.length - at("--b\r\n\r\none"),
  offset: at("--b\r\n\r\none"),
  partId: null,
  subParts: [
    leaf("text/plain", "one", 2, 0),
    leaf(
      "application/octet-stream",
      "AAAA",
      "Content-Type: application/octet-stream\r\n\r\n".length
    ),
    part({
      imap: {
        body: innerRoot,
        envelope: { ...ENVELOPE, subject: "in" },
        header: "Content-Type: message/rfc822\r\n\r\n".length,
        lines: 7,
      },
      length: at("--b--") - 2 - at("Subject: in"),
      offset: at("Subject: in"),
      type: "message/rfc822",
    }),
  ],
  type: "multipart/mixed",
});

const sectionText = (section: Section): string | null => {
  const range = sectionRange(ROOT, RAW.length, section);
  if (range === null) {
    return null;
  }
  const raw = RAW.slice(range.offset, range.offset + range.length);
  return range.fields
    ? decoder.decode(
        headerFields(bytes(raw), range.fields.names, range.fields.not)
      )
    : raw;
};

/** A single-part message whose body is 8 encoded bytes at 20, decoding to 6. */
const encoded = (fields: Partial<BodyPart>): BodyPart =>
  part({ length: 8, offset: 20, size: 6, type: "text/plain", ...fields });

const s = (path: number[], text: Section["text"] = null): Section => ({
  part: path,
  text,
});

describe("sections resolve to the bytes they name", () => {
  it("of the message, its parts, and the message a message/rfc822 part holds", () => {
    expect(sectionText(s([]))).toBe(RAW);
    expect(sectionText(s([], { kind: "HEADER" }))).toBe(
      "Subject: x\r\nContent-Type: multipart/mixed; boundary=b\r\n\r\n"
    );
    expect(sectionText(s([], { kind: "TEXT" }))).toBe(
      RAW.slice(at("--b\r\n\r\none"))
    );
    expect(sectionText(s([1]))).toBe("one");
    expect(sectionText(s([1], { kind: "MIME" }))).toBe("\r\n");
    expect(sectionText(s([2], { kind: "MIME" }))).toBe(
      "Content-Type: application/octet-stream\r\n\r\n"
    );
    expect(sectionText(s([3], { kind: "HEADER" }))).toBe(
      "Subject: in\r\nContent-Type: multipart/mixed; boundary=c\r\n\r\n"
    );
    expect(sectionText(s([3], { kind: "TEXT" }))).toBe(
      "--c\r\n\r\ntwo\r\n--c\r\nContent-Type: image/png\r\n\r\nPNG\r\n--c--"
    );
    expect(sectionText(s([3, 1]))).toBe("two");
    expect(sectionText(s([3, 2]))).toBe("PNG");
    expect(sectionText(s([3, 2], { kind: "MIME" }))).toBe(
      "Content-Type: image/png\r\n\r\n"
    );
    expect(
      sectionText(
        s([3], { fields: ["subject"], kind: "HEADER.FIELDS", not: false })
      )
    ).toBe("Subject: in\r\n\r\n");
    expect(
      sectionText(
        s([], { fields: ["SUBJECT"], kind: "HEADER.FIELDS", not: true })
      )
    ).toBe("Content-Type: multipart/mixed; boundary=b\r\n\r\n");
  });

  it("is null for a part that is not there, or a HEADER of a part that holds no message", () => {
    expect(sectionText(s([4]))).toBeNull();
    expect(sectionText(s([1, 1]))).toBeNull();
    expect(sectionText(s([2], { kind: "HEADER" }))).toBeNull();
    expect(sectionText(s([3, 3]))).toBeNull();
    expect(sectionText(s([], { kind: "MIME" }))).toBeNull();
  });

  it("of a single-part message: part 1 is its body", () => {
    const raw = "Subject: a\r\n\r\nhello\r\n";
    const root = part({
      imap: { header: 14, lines: 1 },
      length: 7,
      offset: 14,
      type: "text/plain",
    });
    expect(sectionRange(root, raw.length, s([1]))).toEqual({
      length: 7,
      offset: 14,
    });
    expect(sectionRange(root, raw.length, s([1], { kind: "MIME" }))).toEqual({
      length: 14,
      offset: 0,
    });
    expect(sectionRange(root, raw.length, s([2]))).toBeNull();
  });

  it("BINARY: the whole message as stored, a part with the encoding to undo, an unknown CTE", () => {
    expect(binarySection(ROOT, RAW.length, [])).toEqual({
      decode: null,
      length: RAW.length,
      offset: 0,
      size: RAW.length,
    });
    expect(binarySection(ROOT, RAW.length, [1])).toEqual({
      decode: null,
      length: 3,
      offset: at("one"),
      size: 3,
    });
    expect(binarySection(encoded({ encoding: "base64" }), 40, [1])).toEqual({
      decode: "base64",
      length: 8,
      offset: 20,
      size: 6,
    });
    expect(binarySection(encoded({ encoding: "qp" }), 40, [1])).toEqual(
      expect.objectContaining({ decode: "qp", size: 6 })
    );
    expect(
      binarySection(
        encoded({ imap: { encoding: "Binary", header: 0 } }),
        40,
        [1]
      )
    ).toEqual(expect.objectContaining({ decode: null, size: 8 }));
    expect(
      binarySection(
        encoded({ imap: { encoding: "x-uuencode", header: 0 } }),
        40,
        [1]
      )
    ).toBe("unknown");
    expect(binarySection(ROOT, RAW.length, [4])).toBeNull();
    // Only a leaf: not a multipart, nor a message/rfc822.
    expect(binarySection(ROOT, RAW.length, [3])).toBe("notLeaf");
    expect(binarySection(ROOT, RAW.length, [3, 1])).toEqual(
      expect.objectContaining({ decode: null, size: 3 })
    );
  });

  it("partial ranges clip to the section", () => {
    expect(partialSpan(10, null)).toEqual({ length: 10, start: 0 });
    expect(partialSpan(10, { length: 4, offset: 3 })).toEqual({
      length: 4,
      start: 3,
    });
    expect(partialSpan(10, { length: 40, offset: 8 })).toEqual({
      length: 2,
      start: 8,
    });
    expect(partialSpan(10, { length: 4, offset: 30 })).toEqual({
      length: 0,
      start: 10,
    });
  });

  it("the stored header block gives back the header and its blank line", () => {
    expect(decoder.decode(storedHeader("Subject: é\r\n", 15))).toBe(
      "Subject: é\r\n\r\n"
    );
    expect(decoder.decode(storedHeader("Subject: a\n", 12))).toBe(
      "Subject: a\n\n"
    );
    expect(decoder.decode(storedHeader("Subject: a\r\n", 12))).toBe(
      "Subject: a\r\n"
    );
  });

  it("HEADER.FIELDS keeps folded fields whole and drops lines that start no field", () => {
    const header = bytes(
      "To: a,\r\n b\r\nnot a field\r\nX-A : 1\r\nSubject: s\r\n\r\n"
    );
    expect(decoder.decode(headerFields(header, ["to", "x-a"], false))).toBe(
      "To: a,\r\n b\r\nX-A : 1\r\n\r\n"
    );
    expect(decoder.decode(headerFields(header, ["to", "x-a"], true))).toBe(
      "Subject: s\r\n\r\n"
    );
  });
});

// Arbitrary structures and header values: hostile strings, any depth within a few levels.
const nasty = fc.oneof(
  fc.string({
    unit: fc.constantFrom(
      '"',
      "\\",
      "\r",
      "\n",
      "\0",
      "{",
      "}",
      " ",
      "(",
      ")",
      "é",
      "a",
      "{5}\r\n"
    ),
  }),
  fc.string()
);
const pairs = fc.option(fc.array(fc.tuple(nasty, nasty), { maxLength: 3 }), {
  nil: undefined,
});
const address: fc.Arbitrary<ImapAddress> = fc.record(
  {
    host: fc.option(nasty, { nil: null }),
    mailbox: fc.option(nasty, { nil: null }),
    name: fc.option(nasty, { nil: null }),
    route: nasty,
  },
  { requiredKeys: ["host", "mailbox", "name"] }
);
const addresses = fc.array(address, { maxLength: 3 });
const envelope: fc.Arbitrary<ImapEnvelope> = fc.record({
  bcc: addresses,
  cc: addresses,
  date: fc.option(nasty, { nil: null }),
  from: addresses,
  inReplyTo: fc.option(nasty, { nil: null }),
  messageId: fc.option(nasty, { nil: null }),
  replyTo: addresses,
  sender: addresses,
  subject: fc.option(nasty, { nil: null }),
  to: addresses,
});
const TYPES = [
  "text/plain",
  "text/html",
  "image/png",
  "message/rfc822",
  'x/"y\\',
  "application/x é",
];

const { tree } = fc.letrec<{ tree: BodyPart; leaf: BodyPart; multi: BodyPart }>(
  (tie) => ({
    leaf: fc
      .record({
        body: fc.option(tie("tree"), { depthSize: "small", nil: undefined }),
        cid: fc.option(nasty, { nil: null }),
        description: fc.option(nasty, { nil: undefined }),
        disposition: fc.option(nasty, { nil: null }),
        dispositionParams: pairs,
        encoding: fc.constantFrom(
          "7bit",
          "8bit",
          "base64",
          "qp"
        ) as fc.Arbitrary<BodyPart["encoding"]>,
        env: fc.option(envelope, { nil: undefined }),
        language: fc.option(fc.array(nasty, { maxLength: 3 }), { nil: null }),
        length: fc.nat(1000),
        lines: fc.option(fc.nat(100), { nil: undefined }),
        location: fc.option(nasty, { nil: null }),
        md5: fc.option(nasty, { nil: undefined }),
        offset: fc.nat(1000),
        params: pairs,
        rawEncoding: fc.option(nasty, { nil: undefined }),
        type: fc.constantFrom(...TYPES),
      })
      .map((r) => {
        const imap: NonNullable<BodyPart["imap"]> = { header: 3 };
        for (const [key, value] of [
          ["description", r.description],
          ["dispositionParams", r.dispositionParams],
          ["md5", r.md5],
          ["params", r.params],
          ["encoding", r.rawEncoding],
          ["lines", r.lines],
          ["envelope", r.env],
          ["body", r.body],
        ] as const) {
          if (value !== undefined) {
            Object.assign(imap, { [key]: value });
          }
        }
        return part({
          cid: r.cid,
          disposition: r.disposition,
          encoding: r.encoding,
          imap,
          language: r.language,
          length: r.length,
          location: r.location,
          offset: r.offset + 3,
          type: r.type,
        });
      }),
    multi: fc
      .record({
        params: pairs,
        parts: fc.array(tie("tree"), { maxLength: 3 }),
        subtype: fc.constantFrom("mixed", "alternative", 'x"y'),
      })
      .map((r) =>
        part({
          imap: { header: 3, ...(r.params ? { params: r.params } : {}) },
          offset: 3,
          partId: null,
          subParts: r.parts,
          type: `multipart/${r.subtype}`,
        })
      ),
    tree: fc.oneof({ depthSize: "small" }, tie("leaf"), tie("multi")),
  })
);

/** A message's shape, laid out into a structure whose offsets are those of real bytes. */
type Shape =
  | { kind: "leaf"; header: number; body: number }
  | { kind: "multi"; header: number; gap: number; parts: Shape[] }
  | { kind: "message"; header: number; inner: Shape };

const { shape } = fc.letrec<{ shape: Shape }>((tie) => ({
  shape: fc.oneof(
    { depthSize: "small" },
    fc.record({
      body: fc.nat(40),
      header: fc.nat(20),
      kind: fc.constant("leaf" as const),
    }),
    fc.record({
      gap: fc.integer({ max: 9, min: 1 }),
      header: fc.integer({ max: 20, min: 1 }),
      kind: fc.constant("multi" as const),
      parts: fc.array(tie("shape"), { maxLength: 3 }),
    }),
    fc.record({
      header: fc.integer({ max: 20, min: 1 }),
      inner: tie("shape"),
      kind: fc.constant("message" as const),
    })
  ),
}));

/** `shape` laid out from `start`: its part and where it ends. */
const laidOut = (
  layout: Shape,
  start: number
): { part: BodyPart; end: number } => {
  const offset = start + layout.header;
  const imap = { header: layout.header };
  if (layout.kind === "leaf") {
    return {
      end: offset + layout.body,
      part: part({
        imap: { ...imap, lines: 0 },
        length: layout.body,
        offset,
        type: "text/plain",
      }),
    };
  }
  if (layout.kind === "message") {
    const inner = laidOut(layout.inner, offset);
    return {
      end: inner.end,
      part: part({
        imap: { ...imap, body: inner.part, envelope: ENVELOPE, lines: 0 },
        length: inner.end - offset,
        offset,
        type: "message/rfc822",
      }),
    };
  }
  const subParts: BodyPart[] = [];
  let cursor = offset;
  for (const child of layout.parts) {
    const laid = laidOut(child, cursor + layout.gap);
    subParts.push(laid.part);
    cursor = laid.end;
  }
  cursor += layout.gap;
  return {
    end: cursor,
    part: part({
      imap,
      length: cursor - offset,
      offset,
      partId: null,
      subParts,
      type: "multipart/mixed",
    }),
  };
};

type Span = { offset: number; length: number } | null;

const checkWithin = (r: Span, size: number): void => {
  if (r !== null) {
    expect(r.offset).toBeGreaterThanOrEqual(0);
    expect(r.length).toBeGreaterThanOrEqual(0);
    expect(r.offset + r.length).toBeLessThanOrEqual(size);
  }
};

/** A part's MIME header ends where the part starts, and starts inside its parent. */
const checkMime = (own: Span, mime: Span, parent: Span): void => {
  if (own && mime && parent) {
    expect(mime.offset + mime.length).toBe(own.offset);
    expect(mime.offset).toBeGreaterThanOrEqual(parent.offset);
  }
};

/** A message's HEADER and TEXT split its bytes. */
const checkMessage = (own: Span, header: Span, body: Span): void => {
  if (own && header && body) {
    expect(header.offset).toBe(own.offset);
    expect(header.offset + header.length).toBe(body.offset);
    expect(body.offset + body.length).toBe(own.offset + own.length);
  }
};

describe("rendering any structure and any header values", () => {
  it("never throws, and a strict parser reads the grammar's body and envelope back", () => {
    fc.assert(
      fc.property(tree, envelope, fc.boolean(), (root, env, utf8) => {
        const w = new ResponseWriter(utf8);
        w.untagged().atom("1").atom("FETCH").open();
        writeFetchItem(
          w,
          { kind: "BODYSTRUCTURE" },
          { receivedAt: 0, size: 1, structure: root }
        );
        writeFetchItem(
          w,
          { kind: "BODY" },
          { receivedAt: 0, size: 1, structure: root }
        );
        writeFetchItem(
          w,
          { kind: "ENVELOPE" },
          { envelope: env, receivedAt: 0, size: 1 }
        );
        w.close().end();
        const items = readFetch(w.take());
        expect(items.map((v) => (v.kind === "atom" ? v.text : null))).toEqual([
          "BODYSTRUCTURE",
          null,
          "BODY",
          null,
          "ENVELOPE",
          null,
        ]);
        checkBody(items[1], true);
        checkBody(items[3], false);
        checkEnvelope(items[5]);
      }),
      { numRuns: 1500 }
    );
  });

  it("resolves any section to a range or null, never throwing", () => {
    const section = fc.record({
      part: fc.array(fc.integer({ max: 4, min: 1 }), { maxLength: 4 }),
      text: fc.option(
        fc.oneof(
          fc.constantFrom(
            { kind: "HEADER" as const },
            { kind: "TEXT" as const },
            { kind: "MIME" as const }
          ),
          fc.record({
            fields: fc.array(nasty),
            kind: fc.constant("HEADER.FIELDS" as const),
            not: fc.boolean(),
          })
        ),
        { nil: null }
      ),
    });
    fc.assert(
      fc.property(tree, section, (root, sec) => {
        const range = sectionRange(root, 5000, sec);
        if (range !== null) {
          expect(
            Number.isInteger(range.offset) && Number.isInteger(range.length)
          ).toBe(true);
        }
      }),
      { numRuns: 1000 }
    );
  });

  it("places every section of a laid-out message inside the message and inside its parent", () => {
    fc.assert(
      fc.property(
        shape,
        fc.array(fc.integer({ max: 3, min: 1 }), { maxLength: 4 }),
        (layout, path) => {
          const { part: root, end: size } = laidOut(layout, 0);
          const range = (text: Section["text"], of = path) =>
            sectionRange(root, size, { part: of, text });
          const own = range(null);
          const parent =
            path.length === 0
              ? { length: size, offset: 0 }
              : range(null, path.slice(0, -1));
          for (const text of [
            null,
            { kind: "MIME" as const },
            { kind: "HEADER" as const },
            { kind: "TEXT" as const },
          ]) {
            checkWithin(range(text), size);
          }
          checkMime(
            own,
            path.length > 0 ? range({ kind: "MIME" }) : null,
            parent
          );
          checkMessage(own, range({ kind: "HEADER" }), range({ kind: "TEXT" }));
        }
      ),
      { numRuns: 1000 }
    );
  });
});
