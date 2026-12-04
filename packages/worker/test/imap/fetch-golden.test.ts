// ENVELOPE and BODYSTRUCTURE of real-world message shapes, from the record delivery stores (the
// scanner's IMAP fields) through the renderer, as the session will compose them: golden output,
// BODY[HEADER] from the stored header block a byte-exact prefix of the message whenever the
// record says it is exact, and the Worker's backfill of old mail the same as delivery.
import {
  ResponseWriter,
  sectionRange,
  storedHeader,
  writeFetchItem,
} from "@cubby/imap";
import {
  deliveryParser,
  imapEnvelope,
  imapStructure,
  parseDeliverySafe,
  splitHeaderFields,
} from "@cubby/mime";
import { describe, expect, it } from "vitest";

const encoder = new TextEncoder();
const decoder = new TextDecoder();

const crlf = (lines: readonly string[]): Uint8Array =>
  encoder.encode(lines.join("\r\n"));
const latin1 = (text: string): Uint8Array =>
  Uint8Array.from([...text].map((c) => c.codePointAt(0) ?? 0));

/** What a FETCH of ENVELOPE and BODYSTRUCTURE answers for a message delivered as `raw`. */
const fetched = (raw: Uint8Array): string => {
  const parser = deliveryParser(
    { from: null, to: null },
    "h",
    "2026-10-25T00:00:00Z"
  );
  parser.push(raw);
  const { record } = parser.end();
  const message = {
    envelope: imapEnvelope(splitHeaderFields(record.headerBlock)),
    receivedAt: 0,
    size: record.size,
    structure: record.bodyStructure,
  };
  const w = new ResponseWriter();
  w.untagged().atom("1").atom("FETCH").open();
  writeFetchItem(w, { kind: "ENVELOPE" }, message);
  writeFetchItem(w, { kind: "BODYSTRUCTURE" }, message);
  w.close().end();
  return decoder.decode(w.take());
};

const RFC_HEADER = [
  "Date: Wed, 17 Jul 1996 02:23:25 -0700 (PDT)",
  "From: Terry Gray <gray@cac.washington.edu>",
  "Subject: IMAP4rev1 WG mtg summary and minutes",
  "To: imap@cac.washington.edu",
  "Cc: minutes@CNRI.Reston.VA.US, John Klensin <KLENSIN@MIT.EDU>",
  "Message-Id: <B27397-0100000@cac.washington.edu>",
  "MIME-Version: 1.0",
];

const SHAPES: Record<string, Uint8Array> = {
  "bare-LF mail": encoder.encode(
    "From: a@example.com\nSubject: bare\nContent-Type: text/plain\n\none\ntwo\nthree\n"
  ),
  "encoded-word and 8-bit headers": latin1(
    [
      'From: "Müller, Jürgen" <jm@example.de>',
      "To: =?utf-8?q?Ren=C3=A9?= <rene@example.fr>",
      "Subject: =?utf-8?b?w6TDtsO8?= café",
      "Content-Type: text/plain; charset=iso-8859-1",
      "Content-Transfer-Encoding: 8bit",
      "",
      "Grüße",
      "",
    ].join("\r\n")
  ),
  "malformed MIME": crlf([
    "From: broken",
    "Subject: broken",
    "Content-Type: multipart/mixed",
    "",
    "no boundary at all",
    "",
  ]),
  "mixed with attachments": crlf([
    "From: a@example.com",
    "To: Undisclosed recipients:;",
    "Subject: report",
    'Content-Type: multipart/mixed; boundary="mix"',
    "",
    "preamble",
    "--mix",
    "Content-Type: text/plain",
    "",
    "See attached.",
    "--mix",
    'Content-Type: application/pdf; name="r.pdf"',
    "Content-Transfer-Encoding: base64",
    'Content-Disposition: attachment; filename="r.pdf"',
    "Content-ID: <r1@example.com>",
    "Content-Description: the report",
    "Content-Language: en",
    "",
    "JVBERi0xLjQK",
    "--mix",
    "Content-Type: image/png",
    "Content-Transfer-Encoding: base64",
    "Content-Disposition: inline",
    "Content-Location: https://example.com/a.png",
    "",
    "iVBORw0K",
    "--mix--",
    "epilogue",
  ]),
  "multipart/alternative": crlf([
    "From: a@example.com",
    "Subject: alt",
    'Content-Type: multipart/alternative; boundary="alt"',
    "",
    "--alt",
    "Content-Type: text/plain; charset=utf-8; format=flowed",
    "Content-Transfer-Encoding: quoted-printable",
    "",
    "Hello =C3=A9",
    "--alt",
    "Content-Type: text/html; charset=utf-8",
    "",
    "<p>Hello</p>",
    "<p>again</p>",
    "--alt--",
    "",
  ]),
  "nested message/rfc822": crlf([
    "From: a@example.com",
    "Subject: Fwd: hi",
    'Content-Type: multipart/mixed; boundary="out"',
    "",
    "--out",
    "Content-Type: text/plain",
    "",
    "forwarding",
    "--out",
    "Content-Type: message/rfc822",
    "",
    "From: =?iso-8859-1?q?J=F6rg?= <jorg@example.de>",
    "Subject: hi",
    'Content-Type: multipart/alternative; boundary="in"',
    "",
    "--in",
    "Content-Type: text/plain",
    "",
    "inner",
    "--in--",
    "--out--",
    "",
  ]),
  "simple text": crlf([
    ...RFC_HEADER,
    "Content-Type: TEXT/PLAIN; CHARSET=US-ASCII",
    "",
    "line one",
    "line two",
    "",
  ]),
  "unclosed multipart": crlf([
    "From: x@y",
    'Content-Type: multipart/mixed; boundary="b"',
    "",
    "--b",
    "Content-Type: text/plain",
    "",
    "never closed",
  ]),
};

describe("ENVELOPE and BODYSTRUCTURE of real-world shapes", () => {
  it("simple text: the RFC 9051 envelope, Dovecot's text part", () => {
    expect(fetched(SHAPES["simple text"] as Uint8Array)).toMatchInlineSnapshot(`
      "* 1 FETCH (ENVELOPE ("Wed, 17 Jul 1996 02:23:25 -0700 (PDT)" "IMAP4rev1 WG mtg summary and minutes" (("Terry Gray" NIL "gray" "cac.washington.edu")) (("Terry Gray" NIL "gray" "cac.washington.edu")) (("Terry Gray" NIL "gray" "cac.washington.edu")) ((NIL NIL "imap" "cac.washington.edu")) ((NIL NIL "minutes" "CNRI.Reston.VA.US")("John Klensin" NIL "KLENSIN" "MIT.EDU")) NIL NIL "<B27397-0100000@cac.washington.edu>") BODYSTRUCTURE ("TEXT" "PLAIN" ("CHARSET" "US-ASCII") NIL NIL "7BIT" 20 2 NIL NIL NIL NIL))
      "
    `);
  });

  it("multipart/alternative", () => {
    expect(fetched(SHAPES["multipart/alternative"] as Uint8Array))
      .toMatchInlineSnapshot(`
      "* 1 FETCH (ENVELOPE (NIL "alt" ((NIL NIL "a" "example.com")) ((NIL NIL "a" "example.com")) ((NIL NIL "a" "example.com")) NIL NIL NIL NIL NIL) BODYSTRUCTURE (("TEXT" "PLAIN" ("CHARSET" "utf-8" "FORMAT" "flowed") NIL NIL "QUOTED-PRINTABLE" 12 0 NIL NIL NIL NIL)("TEXT" "HTML" ("CHARSET" "utf-8") NIL NIL "7BIT" 26 1 NIL NIL NIL NIL) "ALTERNATIVE" ("BOUNDARY" "alt") NIL NIL NIL))
      "
    `);
  });

  it("mixed with attachments", () => {
    expect(fetched(SHAPES["mixed with attachments"] as Uint8Array))
      .toMatchInlineSnapshot(`
      "* 1 FETCH (ENVELOPE (NIL "report" ((NIL NIL "a" "example.com")) ((NIL NIL "a" "example.com")) ((NIL NIL "a" "example.com")) ((NIL NIL "Undisclosed recipients" NIL)(NIL NIL NIL NIL)) NIL NIL NIL NIL) BODYSTRUCTURE (("TEXT" "PLAIN" ("CHARSET" "US-ASCII") NIL NIL "7BIT" 13 0 NIL NIL NIL NIL)("APPLICATION" "PDF" ("NAME" "r.pdf") "<r1@example.com>" "the report" "BASE64" 12 NIL ("ATTACHMENT" ("FILENAME" "r.pdf")) "en" NIL)("IMAGE" "PNG" NIL NIL NIL "BASE64" 8 NIL ("INLINE" NIL) NIL "https://example.com/a.png") "MIXED" ("BOUNDARY" "mix") NIL NIL NIL))
      "
    `);
  });

  it("nested message/rfc822", () => {
    expect(fetched(SHAPES["nested message/rfc822"] as Uint8Array))
      .toMatchInlineSnapshot(`
      "* 1 FETCH (ENVELOPE (NIL "Fwd: hi" ((NIL NIL "a" "example.com")) ((NIL NIL "a" "example.com")) ((NIL NIL "a" "example.com")) NIL NIL NIL NIL NIL) BODYSTRUCTURE (("TEXT" "PLAIN" ("CHARSET" "US-ASCII") NIL NIL "7BIT" 10 0 NIL NIL NIL NIL)("MESSAGE" "RFC822" NIL NIL NIL "7BIT" 163 (NIL "hi" (("=?iso-8859-1?q?J=F6rg?=" NIL "jorg" "example.de")) (("=?iso-8859-1?q?J=F6rg?=" NIL "jorg" "example.de")) (("=?iso-8859-1?q?J=F6rg?=" NIL "jorg" "example.de")) NIL NIL NIL NIL NIL) (("TEXT" "PLAIN" ("CHARSET" "US-ASCII") NIL NIL "7BIT" 5 0 NIL NIL NIL NIL) "ALTERNATIVE" ("BOUNDARY" "in") NIL NIL NIL) 8 NIL NIL NIL NIL) "MIXED" ("BOUNDARY" "out") NIL NIL NIL))
      "
    `);
  });

  it("malformed MIME: a multipart without a boundary is text, an unclosed one ends with the message", () => {
    expect(fetched(SHAPES["malformed MIME"] as Uint8Array))
      .toMatchInlineSnapshot(`
      "* 1 FETCH (ENVELOPE (NIL "broken" ((NIL NIL "broken" "MISSING_DOMAIN")) ((NIL NIL "broken" "MISSING_DOMAIN")) ((NIL NIL "broken" "MISSING_DOMAIN")) NIL NIL NIL NIL NIL) BODYSTRUCTURE ("TEXT" "PLAIN" ("CHARSET" "US-ASCII") NIL NIL "7BIT" 20 1 NIL NIL NIL NIL))
      "
    `);
    expect(fetched(SHAPES["unclosed multipart"] as Uint8Array))
      .toMatchInlineSnapshot(`
      "* 1 FETCH (ENVELOPE (NIL NIL ((NIL NIL "x" "y")) ((NIL NIL "x" "y")) ((NIL NIL "x" "y")) NIL NIL NIL NIL NIL) BODYSTRUCTURE (("TEXT" "PLAIN" ("CHARSET" "US-ASCII") NIL NIL "7BIT" 12 0 NIL NIL NIL NIL) "MIXED" ("BOUNDARY" "b") NIL NIL NIL))
      "
    `);
  });

  it("encoded words stay encoded; 8-bit bytes go out in a literal", () => {
    expect(fetched(SHAPES["encoded-word and 8-bit headers"] as Uint8Array))
      .toMatchInlineSnapshot(`
      "* 1 FETCH (ENVELOPE (NIL {26}
      =?utf-8?b?w6TDtsO8?= café (({16}
      Müller, Jürgen NIL "jm" "example.de")) (({16}
      Müller, Jürgen NIL "jm" "example.de")) (({16}
      Müller, Jürgen NIL "jm" "example.de")) (("=?utf-8?q?Ren=C3=A9?=" NIL "rene" "example.fr")) NIL NIL NIL NIL) BODYSTRUCTURE ("TEXT" "PLAIN" ("CHARSET" "iso-8859-1") NIL NIL "8BIT" 7 1 NIL NIL NIL NIL))
      "
    `);
  });

  it("bare-LF mail: lines counted at LF, sizes as stored", () => {
    expect(fetched(SHAPES["bare-LF mail"] as Uint8Array))
      .toMatchInlineSnapshot(`
      "* 1 FETCH (ENVELOPE (NIL "bare" ((NIL NIL "a" "example.com")) ((NIL NIL "a" "example.com")) ((NIL NIL "a" "example.com")) NIL NIL NIL NIL NIL) BODYSTRUCTURE ("TEXT" "PLAIN" ("CHARSET" "US-ASCII") NIL NIL "7BIT" 14 3 NIL NIL NIL NIL))
      "
    `);
  });
});

describe("for every shape", () => {
  it("BODY[HEADER] from the stored header block is a byte-exact prefix of BODY[] when it is exact", () => {
    const exactness: Record<string, boolean> = {};
    for (const [name, raw] of Object.entries(SHAPES)) {
      const { record } = parseDeliverySafe(
        raw,
        { from: null, to: null },
        "h",
        "t"
      );
      const root = record.bodyStructure;
      const range = sectionRange(root, record.size, {
        part: [],
        text: { kind: "HEADER" },
      });
      expect(range, name).toEqual({ length: root.offset, offset: 0 });
      const exact = root.imap?.headerExact === true && !record.headerTruncated;
      exactness[name] = exact;
      if (exact) {
        expect(storedHeader(record.headerBlock, root.offset), name).toEqual(
          raw.subarray(0, root.offset)
        );
      }
    }
    expect(Object.values(exactness).filter((e) => !e).length).toBe(1);
    expect(exactness["encoded-word and 8-bit headers"]).toBe(false);
  });

  it("RFC822.SIZE is the size of BODY[], and the backfill is what delivery stored", () => {
    for (const [name, raw] of Object.entries(SHAPES)) {
      const { record } = parseDeliverySafe(
        raw,
        { from: null, to: null },
        "h",
        "t"
      );
      expect(record.size, name).toBe(raw.length);
      expect(
        sectionRange(record.bodyStructure, record.size, {
          part: [],
          text: null,
        }),
        name
      ).toEqual({
        length: raw.length,
        offset: 0,
      });
      expect(imapStructure(raw), name).toEqual(record.bodyStructure);
    }
  });
});
