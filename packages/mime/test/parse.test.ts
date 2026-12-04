import type { BodyPart } from "@cubby/model";
import PostalMime from "postal-mime";
import { describe, expect, it } from "vitest";

import { decodePart, parseDelivery, partText, TEXT_CAP } from "../src/index";
import { CRLF, entity, utf8 } from "./fixtures/build";
import { corpus, fixture, PDF, PNG } from "./fixtures/corpus";

const ENV = { from: "bounce@sender.example", to: "Jose+News@example.com" };
const RECEIVED = "2026-10-13T10:00:02.000Z";

const parse = (raw: Uint8Array) => parseDelivery(raw, ENV, "hash0", RECEIVED);

const leaves = (part: BodyPart): BodyPart[] =>
  part.subParts ? part.subParts.flatMap(leaves) : [part];

const find = (root: BodyPart, id: string): BodyPart => {
  const p = leaves(root).find((l) => l.partId === id);
  if (!p) {
    throw new Error(`no part ${id}`);
  }
  return p;
};

// postal-mime normalizes text line breaks to LF.
const lf = (s: string): string => s.replaceAll("\r\n", "\n");

const sameBytes = (a: Uint8Array, b: Uint8Array): boolean =>
  a.length === b.length && a.every((v, i) => v === b[i]);

describe("offsets", () => {
  for (const f of corpus()) {
    it(`${f.name}: each leaf's offset and length cover exactly its encoded body`, () => {
      const rec = parse(f.raw);
      for (const [id, encoded] of Object.entries(f.parts)) {
        const p = find(rec.bodyStructure, id);
        const slice = f.raw.subarray(p.offset, p.offset + p.length);
        expect(new TextDecoder().decode(slice)).toBe(encoded);
      }
    });
  }
});

describe("round trip against postal-mime", () => {
  for (const f of corpus()) {
    it(`${f.name}: decodePart of every leaf matches postal-mime`, async () => {
      const rec = parse(f.raw);
      const email = await PostalMime.parse(f.raw, {
        forceRfc822Attachments: true,
      });
      const all = leaves(rec.bodyStructure);
      const used = new Set<BodyPart>();
      for (const att of email.attachments) {
        const match = all.find(
          (l) =>
            !used.has(l) && l.type === att.mimeType && l.name === att.filename
        );
        expect(
          match,
          `leaf for attachment ${att.filename} ${att.mimeType}`
        ).toBeDefined();
        if (!match) {
          continue;
        }
        used.add(match);
        const mine = decodePart(
          f.raw.subarray(match.offset, match.offset + match.length),
          match.encoding
        );
        const theirs = new Uint8Array(att.content as ArrayBuffer);
        expect(sameBytes(mine, theirs)).toBe(true);
        expect(match.size).toBe(theirs.length);
      }
      const rest = all.filter((l) => !used.has(l));
      // postal-mime appends a line break when the message itself ends without one; the
      // part blob is the bytes as stored, so that one byte is not ours to add.
      const unterminated = f.raw.at(-1) !== 0x0a;
      const strip = (s: string | undefined): string | undefined =>
        unterminated ? s?.replace(/\n$/u, "") : s;
      const plain = rest.filter((l) => l.type === "text/plain");
      const html = rest.filter((l) => l.type === "text/html");
      expect(rest.length).toBe(plain.length + html.length);
      if (plain.length > 0) {
        expect(lf(plain.map((l) => partText(f.raw, l)).join("\n"))).toBe(
          strip(email.text)
        );
      }
      if (html.length > 0) {
        expect(lf(html.map((l) => partText(f.raw, l)).join("\n"))).toBe(
          strip(email.html)
        );
      }
      for (const l of rest) {
        const decoded = decodePart(
          f.raw.subarray(l.offset, l.offset + l.length),
          l.encoding
        );
        expect(l.size).toBe(decoded.length);
      }
    });
  }
});

describe("typed fields", () => {
  it("reads addresses, ids, date and subject from a plain message", () => {
    const rec = parse(fixture("plain").raw);
    expect(rec.subject).toBe("Plain hello");
    expect(rec.from).toEqual([
      { email: "alice@example.com", name: "Alice Example" },
    ]);
    expect(rec.to).toEqual([
      { email: "bob@example.org", name: "Bob" },
      { email: "carol@example.net", name: null },
    ]);
    expect(rec.cc).toEqual([{ email: "dave@example.com", name: "Dave" }]);
    expect(rec.bcc).toEqual([]);
    expect(rec.replyTo).toEqual([]);
    expect(rec.messageId).toEqual(["m1@example.com"]);
    expect(rec.inReplyTo).toEqual(["parent@example.com"]);
    expect(rec.references).toEqual(["root@example.com", "parent@example.com"]);
    expect(rec.sentAt).toBe("2026-10-13T10:00:00.000Z");
    expect(rec.receivedAt).toBe(RECEIVED);
    expect(rec.envelopeFrom).toBe(ENV.from);
    expect(rec.envelopeTo).toBe(ENV.to);
    expect(rec.blobHash).toBe("hash0");
    expect(rec.size).toBe(fixture("plain").raw.length);
    expect(rec.bodyStructure.partId).toBe("1");
    expect(rec.textBodyParts).toEqual(["1"]);
    expect(rec.htmlBodyParts).toEqual(["1"]);
    expect(rec.attachmentParts).toEqual([]);
    expect(rec.hasAttachment).toBe(false);
    expect(rec.auth).toBeNull();
  });

  it("decodes non-ASCII subject, names and file names", () => {
    const rec = parse(fixture("non-ascii").raw);
    expect(rec.subject).toBe("Grüße aus München ✓");
    expect(rec.from).toEqual([
      { email: "juergen@example.de", name: "Jürgen Müller" },
    ]);
    expect(rec.to).toEqual([
      { email: "francois@example.fr", name: "François" },
    ]);
    expect(rec.sentAt).toBe("2026-10-13T10:00:00.000Z");
    expect(rec.attachmentNames).toEqual(["übersicht.bin"]);
    expect(rec.ftsText).toBe("Grüße aus München\n");
    expect(rec.preview).toBe("Grüße aus München");
  });

  it("keeps the header block exactly and leaves short headers untruncated", () => {
    const f = fixture("plain");
    const rec = parse(f.raw);
    const text = new TextDecoder().decode(f.raw);
    expect(rec.headerTruncated).toBe(false);
    expect(rec.headerBlock).toBe(text.slice(0, text.indexOf("\r\n\r\n") + 2));
  });
});

describe("body classification (RFC 8621 §4.1.4)", () => {
  it("multipart/alternative splits text and html", () => {
    const rec = parse(fixture("alternative").raw);
    expect(rec.bodyStructure.partId).toBeNull();
    expect(rec.bodyStructure.type).toBe("multipart/alternative");
    expect(rec.textBodyParts).toEqual(["1"]);
    expect(rec.htmlBodyParts).toEqual(["2"]);
    expect(rec.attachmentParts).toEqual([]);
    expect(rec.ftsText).toBe(
      "Hello Bob,\n\nThis is the plain body.\nRegards\n"
    );
  });

  it("html-only messages use the html part for both bodies and convert it for search", () => {
    const rec = parse(fixture("html-only").raw);
    expect(rec.textBodyParts).toEqual(["1"]);
    expect(rec.htmlBodyParts).toEqual(["1"]);
    expect(rec.ftsText).toBe("Hello Bob,\nSee the report.");
    expect(rec.ftsText).not.toContain("alert");
    expect(rec.ftsText).not.toContain("color");
    expect(rec.preview).toBe("Hello Bob, See the report.");
  });

  it("multipart/mixed with attachments", () => {
    const rec = parse(fixture("mixed-attachments").raw);
    expect(rec.textBodyParts).toEqual(["1"]);
    expect(rec.attachmentParts).toEqual(["2", "3"]);
    expect(rec.attachmentNames).toEqual(["report.pdf", "été.png"]);
    expect(rec.hasAttachment).toBe(true);
    const pdf = find(rec.bodyStructure, "2");
    expect(pdf.encoding).toBe("base64");
    expect(pdf.size).toBe(PDF.length);
    expect(pdf.disposition).toBe("attachment");
    expect(find(rec.bodyStructure, "3").size).toBe(PNG.length);
    expect(find(rec.bodyStructure, "1").charset).toBeNull();
  });

  it("nested related/alternative with an inline image, csv and a forwarded message", () => {
    const rec = parse(fixture("nested").raw);
    expect(rec.textBodyParts).toEqual(["1.1.1"]);
    expect(rec.htmlBodyParts).toEqual(["1.1.2"]);
    expect(rec.attachmentParts).toEqual(["1.2", "2", "3"]);
    expect(rec.attachmentNames).toEqual(["data.csv"]);
    const img = find(rec.bodyStructure, "1.2");
    expect(img.cid).toBe("logo@x");
    expect(img.disposition).toBe("inline");
    const fwd = find(rec.bodyStructure, "3");
    expect(fwd.type).toBe("message/rfc822");
    expect(fwd.subParts).toBeNull();
    expect(rec.hasAttachment).toBe(true);
    expect(rec.ftsText).toBe("Plain alternative with café\n");
  });

  it("an inline cid image alone does not set hasAttachment", () => {
    const html = '<p>logo <img src="cid:l@x"></p>';
    const body = [
      "--r",
      entity(["Content-Type: text/html"], html),
      "--r",
      entity(
        [
          "Content-Type: image/png",
          "Content-ID: <l@x>",
          "Content-Transfer-Encoding: base64",
        ],
        "AAAA"
      ),
      "--r--",
      "",
    ].join(CRLF);
    const raw = utf8(
      entity(
        ["Subject: x", "Content-Type: multipart/related; boundary=r"],
        body
      )
    );
    const rec = parse(raw);
    expect(rec.htmlBodyParts).toEqual(["1"]);
    expect(rec.attachmentParts).toEqual(["2"]);
    expect(rec.hasAttachment).toBe(false);
  });

  it("decodes quoted-printable latin-1 and base64 utf-8 text parts", () => {
    const rec = parse(fixture("encodings").raw);
    expect(rec.textBodyParts).toEqual(["1", "2"]);
    expect(rec.ftsText).toBe(
      "Grüße aus Köln =  \nzweite Zeile\n\n日本語のテキスト\n"
    );
  });
});

describe("caps", () => {
  it("caps indexed text at 256 KiB and the preview at 256 characters", () => {
    const line = "word ".repeat(20) + CRLF;
    const raw = utf8(
      entity(["Subject: big", "Content-Type: text/plain"], line.repeat(4000))
    );
    const rec = parse(raw);
    expect(utf8(rec.ftsText).length).toBe(TEXT_CAP);
    expect([...rec.preview].length).toBe(256);
    expect(rec.preview).not.toMatch(/\s\s/u);
  });

  it("does not split a multi-byte character at the text cap", () => {
    const raw = utf8(
      entity(["Content-Type: text/plain; charset=utf-8"], "€".repeat(100_000))
    );
    const rec = parse(raw);
    expect(utf8(rec.ftsText).length).toBeLessThanOrEqual(TEXT_CAP);
    expect(rec.ftsText).toMatch(/^€+$/u);
  });
});

describe("malformed input still parses", () => {
  it("handles a message with no body, no headers or garbage", () => {
    expect(parse(utf8("Subject: only headers\r\n")).subject).toBe(
      "only headers"
    );
    expect(parse(new Uint8Array(0)).bodyStructure.type).toBe("text/plain");
    const rec = parse(utf8("\r\njust a body"));
    expect(rec.headerBlock).toBe("");
    expect(rec.ftsText).toBe("just a body");
    expect(
      parse(utf8("Content-Type: multipart/mixed\r\n\r\nno boundary"))
        .bodyStructure.type
    ).toBe("text/plain");
    const noDate = parse(
      utf8("Date: not a date\r\nMessage-ID: bare@id\r\n\r\nx")
    );
    expect(noDate.sentAt).toBeNull();
    expect(noDate.messageId).toEqual(["bare@id"]);
  });

  it("defaults parts of a multipart/digest to message/rfc822", () => {
    const body = ["--d", "", "Subject: inner", "", "x", "--d--", ""].join(CRLF);
    const rec = parse(
      utf8(entity(["Content-Type: multipart/digest; boundary=d"], body))
    );
    expect(rec.bodyStructure.subParts?.[0]?.type).toBe("message/rfc822");
    expect(rec.attachmentParts).toEqual(["1"]);
  });

  it("stops descending past the nesting limit instead of failing", () => {
    let body = entity(["Content-Type: text/plain"], "deep");
    for (let i = 0; i < 80; i += 1) {
      body = entity(
        [`Content-Type: multipart/mixed; boundary=b${i}`],
        `--b${i}${CRLF}${body}${CRLF}--b${i}--${CRLF}`
      );
    }
    const rec = parse(utf8(body));
    let depth = 0;
    let part = rec.bodyStructure;
    let [child] = part.subParts ?? [];
    while (child) {
      part = child;
      [child] = part.subParts ?? [];
      depth += 1;
    }
    expect(depth).toBe(64);
    expect(part.type).toBe("application/octet-stream");
  });

  it("uses the last instance of a repeated header, as RFC 8621 does", () => {
    const rec = parse(utf8("Subject: first\r\nSubject: second\r\n\r\nx"));
    expect(rec.subject).toBe("second");
  });
});

const ascii = (s: string): number[] => [...new TextEncoder().encode(s)];

const withBoundary = (boundary: Uint8Array): Uint8Array => {
  const b = [...boundary];
  return Uint8Array.from([
    ...ascii('Content-Type: multipart/mixed; boundary="x'),
    ...b,
    ...ascii('"\r\n\r\n--x'),
    ...b,
    ...ascii("\r\nContent-Type: text/plain\r\n\r\none\r\n--x"),
    ...b,
    ...ascii("\r\nContent-Type: text/plain\r\n\r\ntwo\r\n--x"),
    ...b,
    ...ascii("--\r\n"),
  ]);
};

describe("8-bit boundaries", () => {
  it("match a windows-1252 boundary byte for byte", () => {
    const rec = parse(withBoundary(Uint8Array.from([0xe9])));
    expect(rec.bodyStructure.subParts?.length).toBe(2);
    expect(rec.ftsText).toBe("one\ntwo");
  });

  it("match a UTF-8 boundary byte for byte", () => {
    const rec = parse(withBoundary(new TextEncoder().encode("é€")));
    expect(rec.bodyStructure.subParts?.length).toBe(2);
    expect(rec.ftsText).toBe("one\ntwo");
  });

  it("never decode an encoded word in the boundary", () => {
    const raw = utf8(
      [
        'Content-Type: multipart/mixed; boundary="=?utf-8?Q?a?="',
        "",
        "--=?utf-8?Q?a?=",
        "",
        "body",
        "--=?utf-8?Q?a?=--",
        "",
      ].join(CRLF)
    );
    expect(parse(raw).ftsText).toBe("body");
  });
});
