import type { BodyPart, DeliveryRecord, MailLink } from "@cubby/model";
import { describe, expect, it } from "vitest";

import { htmlReader, plainText } from "../src/body-text";
import {
  htmlToText,
  MAX_LINKS,
  parseDeliverySafe,
  partText,
  TEXT_CAP,
} from "../src/index";
import { meterDecoders } from "../src/part";
import type { DecoderMeter } from "../src/part";
import {
  eachHtmlLink,
  MAX_CONVERT_INPUT,
  MAX_HTML_INPUT,
  MAX_URL_CHARS,
  textLinkScanner,
} from "../src/text";
import {
  base64,
  bytes,
  CRLF,
  entity,
  multipartBody,
  qp,
  utf8,
} from "./fixtures/build";
import { corpus } from "./fixtures/corpus";

const PIECE = 64 * 1024;

const parse = (raw: Uint8Array) =>
  parseDeliverySafe(
    raw,
    { from: null, to: null },
    "h",
    "2026-10-14T00:00:00.000Z"
  );

const leaves = (part: BodyPart): BodyPart[] =>
  part.subParts ? part.subParts.flatMap(leaves) : [part];

// The parser before bounded reading, kept as the reference: every part decoded whole.
const TRAILING = new Set([".", ",", ";", ":", "!", "?", ")", "]", "}"]);
const trimTrailing = (url: string): string => {
  let end = url.length;
  while (end > 0 && TRAILING.has(url[end - 1] ?? "")) {
    end -= 1;
  }
  return url.slice(0, end);
};
const referenceTextLinks = (text: string): string[] =>
  [...text.matchAll(/\bhttps?:\/\/[^\s<>"'`]+/giu)]
    .map((m) => trimTrailing(m[0]))
    .filter(Boolean);

const capUtf8 = (text: string, cap: number): string => {
  const { read } = new TextEncoder().encodeInto(text, new Uint8Array(cap));
  return text.slice(0, read);
};

const referenceFts = (raw: Uint8Array, record: DeliveryRecord): string => {
  const byId = new Map(
    leaves(record.bodyStructure).map((p) => [p.partId, p] as const)
  );
  const chunks: string[] = [];
  let length = 0;
  for (const id of record.textBodyParts) {
    const part = byId.get(id) as BodyPart;
    let text: string | null = null;
    if (part.type === "text/plain") {
      text = partText(raw, part).replaceAll(/\r\n?/gu, "\n");
    } else if (part.type === "text/html") {
      text = htmlToText(partText(raw, part));
    }
    if (text !== null) {
      chunks.push(text);
      length += text.length;
    }
    if (length >= TEXT_CAP) {
      break;
    }
  }
  return capUtf8(chunks.join("\n"), TEXT_CAP);
};

const referenceLinks = (raw: Uint8Array, record: DeliveryRecord): string[] => {
  const ids = new Set([...record.textBodyParts, ...record.htmlBodyParts]);
  const seen = new Set<string>();
  for (const part of leaves(record.bodyStructure)) {
    if (seen.size >= MAX_LINKS) {
      break;
    }
    if (!ids.has(part.partId ?? "")) {
      continue;
    }
    const text = partText(raw, part);
    const found =
      part.type === "text/html"
        ? (() => {
            const hrefs: string[] = [];
            eachHtmlLink(text, (l) => {
              hrefs.push(l.href);
            });
            return hrefs;
          })()
        : referenceTextLinks(text);
    for (const href of found) {
      if (/^(?:https?|mailto):/iu.test(href) && seen.size < MAX_LINKS) {
        seen.add(href);
      }
    }
  }
  return [...seen];
};

/** Parses `raw` and checks the index text and links against reading every part whole. */
const expectSameAsWhole = (raw: Uint8Array) => {
  const { record } = parse(raw);
  expect(record.ftsText).toBe(referenceFts(raw, record));
  expect(record.links.map((l) => l.href)).toEqual(referenceLinks(raw, record));
  return record;
};

const textMessage = (
  headers: string[],
  body: string,
  type = "text/plain; charset=utf-8"
) => utf8(entity([`Content-Type: ${type}`, ...headers], body));

// Text of 1-, 2-, 3- and 4-byte characters, line breaks and URLs, long enough to pass the cap.
const mixedText = (chars: number): string => {
  const words = [
    "plain",
    "café",
    "€uro",
    "日本語",
    "😀",
    "https://x.example/a?b=1.",
  ];
  const random = bytes(chars, 5);
  let out = "";
  for (let i = 0; out.length < chars; i += 1) {
    const r = random[i % random.length] as number;
    out += words[r % words.length];
    out += r % 7 === 0 ? CRLF : " ";
  }
  return out;
};

describe("bounded text reading gives the text of whole decoding", () => {
  it("over the fixture corpus", () => {
    for (const f of corpus()) {
      expectSameAsWhole(f.raw);
    }
  });

  it.each([
    ["8bit", (s: string) => s, "8bit"],
    ["base64", (s: string) => base64(utf8(s)), "base64"],
    ["quoted-printable", (s: string) => qp(utf8(s)), "quoted-printable"],
  ])(
    "for %s UTF-8 text past the cap, characters split between pieces",
    (_name, encode, cte) => {
      const text = mixedText(400_000);
      const record = expectSameAsWhole(
        textMessage([`Content-Transfer-Encoding: ${cte}`], encode(text))
      );
      expect(new TextEncoder().encode(record.ftsText).length).toBeGreaterThan(
        TEXT_CAP - 4
      );
      expect(record.ftsText).not.toContain("�");
      expect(record.ftsText).not.toContain("\r");
    }
  );

  it("for base64 with every line padded and QP with long soft-broken runs", () => {
    const padded = Array.from({ length: 50_000 }, () => "w6k=").join(CRLF);
    expectSameAsWhole(
      textMessage(["Content-Transfer-Encoding: base64"], padded)
    );
    const soft = Array.from({ length: 80_000 }, () => "=C3=\r\n=A9").join("");
    expectSameAsWhole(
      textMessage(["Content-Transfer-Encoding: quoted-printable"], soft)
    );
  });

  it("joins a CRLF split between two pieces into one line break", () => {
    for (const at of [PIECE - 1, PIECE, PIECE + 1]) {
      const body = `${"a".repeat(at - 1)}\r\nb${"c".repeat(10)}`;
      const record = expectSameAsWhole(textMessage([], body));
      expect(record.ftsText.slice(at - 2, at + 2)).toBe("a\nbc");
    }
  });

  it("decides UTF-8 or windows-1252 on the whole part when no charset is given", () => {
    // Valid UTF-8 for 1 MiB, then one byte that is not: the whole part is windows-1252.
    const body = Uint8Array.from([...utf8(`${"é".repeat(512 * 1024)} `), 0xff]);
    const raw = Uint8Array.from([
      ...utf8(`Content-Type: text/plain${CRLF}${CRLF}`),
      ...body,
    ]);
    const record = expectSameAsWhole(raw);
    expect(record.ftsText.startsWith("Ã©")).toBe(true);
  });

  it("reads a declared charset in pieces, multi-byte sequences included", () => {
    const sjis = Uint8Array.from(
      { length: 400_000 },
      (_, i) => [0x82, 0xa0][i % 2] as number
    );
    const raw = Uint8Array.from([
      ...utf8(`Content-Type: text/plain; charset=shift_jis${CRLF}${CRLF}x`),
      ...sjis,
    ]);
    const record = expectSameAsWhole(raw);
    expect(record.ftsText.slice(1, 4)).toBe("あああ");
  });

  it("over several text parts, the cap falling in the second", () => {
    const parts = [mixedText(100_000), mixedText(300_000), "third"].map((t) =>
      entity(["Content-Type: text/plain; charset=utf-8"], t)
    );
    expectSameAsWhole(
      utf8(
        entity(
          ["Content-Type: multipart/mixed; boundary=b"],
          multipartBody("b", parts)
        )
      )
    );
  });

  it("for HTML up to the conversion limit, and only its start past it", () => {
    const para = '<p>para <a href="https://x.example/p">link</a> text</p>\r\n';
    const small = para.repeat(Math.floor(MAX_CONVERT_INPUT / para.length) - 1);
    expectSameAsWhole(textMessage([], small, "text/html; charset=utf-8"));
    const big = para.repeat(Math.ceil((MAX_CONVERT_INPUT * 2) / para.length));
    const { record, warnings } = parse(
      textMessage([], big, "text/html; charset=utf-8")
    );
    expect(record.ftsText).toBe(
      capUtf8(htmlToText(big.slice(0, MAX_CONVERT_INPUT)), TEXT_CAP)
    );
    expect(warnings).toContain(
      `html over ${MAX_CONVERT_INPUT} characters; converted its start only`
    );
  });
});

/**
 * The most bytes the piece decoders may walk or copy per byte given to them. Linear decoding
 * takes 2 (base64) to 4 (quoted-printable white space held and let go); rescanning what was
 * read so far takes about the number of 64 KiB pieces, 48 at 3 MiB. Work does not depend on
 * how loaded the machine is, so 3 MiB parts show it as well as 25 MiB ones; the 25 MiB parse is
 * in body-text.perf.test.ts.
 */
const WORK_PER_BYTE = 8;
const SIZE = 3 * 1024 * 1024;

const rootPart = (raw: Uint8Array): BodyPart =>
  parse(raw).record.bodyStructure as BodyPart;

describe("reading stops at its budget", () => {
  it("plain text is read only a piece past what was asked for", () => {
    const raw = textMessage(
      ["Content-Transfer-Encoding: base64"],
      base64(utf8("x".repeat(6_000_000)))
    );
    const text = plainText(raw, rootPart(raw), 1000);
    expect(text.length).toBeGreaterThanOrEqual(1000);
    expect(text.length).toBeLessThanOrEqual(PIECE);
  });

  it("HTML is read up to the link extraction limit", () => {
    const raw = textMessage([], "<p>".repeat(2_000_000), "text/html");
    expect(htmlReader((part) => ({ part, raw }))(rootPart(raw))).toHaveLength(
      MAX_HTML_INPUT
    );
  });

  it("3 MiB text parts parse in linear work with the index full", () => {
    // No decoder reads an 8bit part, so it gives the meter no input.
    for (const [cte, body, decoded] of [
      ["8bit", "a".repeat(SIZE), 0],
      ["base64", "Y".repeat(SIZE), SIZE],
      ["quoted-printable", "caf=C3=A9 au lait=\r\n".repeat(SIZE / 20), SIZE],
    ] as const) {
      const raw = textMessage([`Content-Transfer-Encoding: ${cte}`], body);
      const meter: DecoderMeter = { input: 0, walked: 0, work: 0 };
      meterDecoders(meter);
      try {
        const { record } = parse(raw);
        expect(new TextEncoder().encode(record.ftsText).length).toBe(TEXT_CAP);
      } finally {
        meterDecoders(null);
      }
      expect(meter.input, cte).toBeGreaterThanOrEqual(decoded);
      expect(meter.work, cte).toBeLessThanOrEqual(WORK_PER_BYTE * meter.input);
    }
  });

  it("3 MiB parts of filler with no cut point are decoded in linear work", () => {
    // Each of these once held the whole part read so far between pieces and rescanned it, so
    // decoding a piece cost the part so far: 25 to 65 s at 25 MiB. Work counts the bytes the piece
    // decoders walk and copy, so the check does not depend on how loaded the machine is.
    const size = SIZE;
    const shapes: [string, string, (b: Uint8Array) => void][] = [
      ["base64", "utf-8", (b) => b.fill(0x20).fill(0x41, 0, 1)],
      ["base64", "utf-8", (b) => b.fill(0x21)],
      ["base64", "utf-8", (b) => b.fill(0x00)],
      ["quoted-printable", "utf-8", (b) => b.fill(0x20)],
      ["quoted-printable", "utf-8", (b) => b.fill(0x0d)],
      ["quoted-printable", "utf-8", (b) => b.fill(0x09).fill(0x3d, 0, 1)],
      ["quoted-printable", "", (b) => b.fill(0x20)],
      ["base64", "", (b) => b.fill(0x20).fill(0x41, 0, 1)],
    ];
    for (const [cte, charset, fill] of shapes) {
      const head = utf8(
        entity(
          [
            `Content-Type: text/plain${charset ? `; charset=${charset}` : ""}`,
            `Content-Transfer-Encoding: ${cte}`,
          ],
          ""
        )
      );
      const raw = new Uint8Array(head.length + size);
      raw.set(head);
      fill(raw.subarray(head.length));
      const meter: DecoderMeter = { input: 0, walked: 0, work: 0 };
      meterDecoders(meter);
      try {
        parse(raw);
      } finally {
        meterDecoders(null);
      }
      expect(meter.input, `${cte} ${charset}`).toBeGreaterThanOrEqual(size);
      expect(meter.work, `${cte} ${charset}`).toBeLessThanOrEqual(
        WORK_PER_BYTE * meter.input
      );
    }
  });
});

describe("links", () => {
  it("are found past the index cap in a plain part, which is read whole", () => {
    const filler = `${"word ".repeat(200_000)}${CRLF}`;
    const record = expectSameAsWhole(
      textMessage(
        [],
        `https://early.example/ ${filler}https://late.example/x. ${filler}`
      )
    );
    expect(record.links.map((l) => l.href)).toEqual([
      "https://early.example/",
      "https://late.example/x",
    ]);
  });

  it("are found in HTML past the conversion limit, up to the link limit", () => {
    const pad = `<p>${"z".repeat(MAX_CONVERT_INPUT)}</p>`;
    const html = `${pad}<a href="https://after-convert.example/">a</a>${"<p>".repeat(MAX_HTML_INPUT / 3)}<a href="https://past-limit.example/">b</a>`;
    const { record } = parse(textMessage([], html, "text/html"));
    expect(record.links.map((l) => l.href)).toEqual([
      "https://after-convert.example/",
    ]);
  });

  it("decode a quoted-printable href split right after an escape at a piece edge", () => {
    const before = `<p>${"x".repeat(80)}=\r\n`;
    const anchor = '<a href=3D"http://evil=2Etest/">click</a>';
    // Put the 64 KiB piece edge (counted from the body) right after "=2E", inside a line
    // of more than 4 KiB.
    const lead = `${before.repeat(Math.floor((PIECE - 8000) / before.length))}<p>`;
    const toEdge = PIECE - lead.length - anchor.indexOf("=2E") - 3;
    const body = `${lead}${"y".repeat(toEdge)}${anchor}</p>`;
    const record = expectSameAsWhole(
      textMessage(
        ["Content-Transfer-Encoding: quoted-printable"],
        body,
        "text/html; charset=utf-8"
      )
    );
    expect(record.links.map((l) => l.href)).toEqual(["http://evil.test/"]);
  });

  it("cut a very long URL and skip the rest of it, then go on", () => {
    const long = `https://long.example/${"p".repeat(MAX_URL_CHARS * 3)}`;
    const { record, warnings } = parse(
      textMessage([], `${long} then https://next.example/`)
    );
    expect(record.links.map((l) => l.href.length)).toEqual([
      MAX_URL_CHARS,
      "https://next.example/".length,
    ]);
    expect(warnings).toContain(
      `cut 1 links longer than ${MAX_URL_CHARS} characters`
    );
  });

  it("stop at MAX_LINKS across parts", () => {
    const urls = Array.from(
      { length: 600 },
      (_, i) => `https://u${i}.example/`
    ).join(" ");
    const parts = [
      entity(["Content-Type: text/plain"], urls),
      entity(["Content-Type: text/plain"], "https://never.example/"),
    ];
    const record = expectSameAsWhole(
      utf8(
        entity(
          ["Content-Type: multipart/mixed; boundary=b"],
          multipartBody("b", parts)
        )
      )
    );
    expect(record.links).toHaveLength(MAX_LINKS);
    expect(record.links.at(-1)?.href).toBe("https://u499.example/");
  });

  it("scanned in pieces split anywhere match one scan of the whole text", () => {
    const text = [
      "see https://a.example/x, and xhttps://not.example/ but (http://b.example/y).",
      "HTTPS://C.example/Z <https://d.example/> 'http://e.example/' https://",
      "f.example/ http://g.example/ü?q=1#frag https://h.example/",
    ].join("\n");
    const expected = referenceTextLinks(text);
    const random = bytes(400, 9);
    for (let n = 0; n < 200; n += 1) {
      const found: string[] = [];
      const scanner = textLinkScanner((l: MailLink) => {
        found.push(l.href);
      });
      let pos = 0;
      for (let k = n; pos < text.length; k += 1) {
        const step = 1 + ((random[k % random.length] as number) % 12);
        scanner.push(text.slice(pos, pos + step));
        pos += step;
      }
      expect(scanner.end()).toBe(0);
      expect(found).toEqual(expected);
    }
  });
});
