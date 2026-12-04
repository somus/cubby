// The scanner's IMAP fields: header lengths and line counts against the bytes they describe, the
// same however the message is pushed, encapsulated messages as they scan on their own, and the
// header exactness BODY[HEADER] relies on. The JMAP tree with them is the oracle's (parse-stream).
import { IMAP_STRUCTURE_CAP } from "@cubby/model";
import type { BodyPart, ImapPart } from "@cubby/model";
import { describe, expect, it } from "vitest";

import { envelopeAddresses, imapEnvelope } from "../src/envelope";
import { splitHeaderFields } from "../src/headers";
import { deliveryParser, parseDeliverySafe } from "../src/parse";
import type { ScanMeter } from "../src/scan";
import {
  imapStructure,
  MAX_PARTS,
  meterScan,
  pushScanner,
  scanMessage,
} from "../src/scan";
import { CRLF, entity, utf8 } from "./fixtures/build";
import { corpus } from "./fixtures/corpus";
import {
  edgeCases,
  headerBudgetMessages,
  latin1Bytes,
  prng,
  randomChunks,
  randomMessage,
} from "./fixtures/generate";
import { withoutImap } from "./fixtures/imap";

const pushed = (chunks: readonly Uint8Array[]): BodyPart => {
  const scanner = pushScanner({ imap: true });
  for (const c of chunks) {
    scanner.push(c);
  }
  return scanner.end().root;
};

const countLf = (bytes: Uint8Array): number =>
  bytes.reduce((n, b) => n + Number(b === 0x0a), 0);

const countsLines = (part: BodyPart): boolean =>
  part.subParts === null &&
  (part.type.startsWith("text/") || part.type === "message/rfc822");

/** Checks every part of `part` (encapsulated ones included) against the bytes of `raw`. */
const checkAgainstBytes = (
  raw: Uint8Array,
  part: BodyPart,
  name: string
): void => {
  const { imap } = part;
  expect(imap, name).toBeDefined();
  if (!imap) {
    return;
  }
  expect(part.offset - imap.header, name).toBeGreaterThanOrEqual(0);
  const body = raw.subarray(part.offset, part.offset + part.length);
  expect(imap.lines, `${name} lines`).toBe(
    countsLines(part) ? countLf(body) : undefined
  );
  if (imap.body) {
    expect(
      imap.body.offset - (imap.body.imap?.header ?? 0),
      `${name} inner header`
    ).toBe(part.offset);
    expect(imap.body.offset + imap.body.length, `${name} inner end`).toBe(
      part.offset + part.length
    );
    checkAgainstBytes(raw, imap.body, `${name} inner`);
  }
  for (const [i, sub] of (part.subParts ?? []).entries()) {
    checkAgainstBytes(raw, sub, `${name}.${i + 1}`);
  }
};

/** An encapsulated structure as its message scans alone: offsets from `at`, no partIds. */
const alone = (part: BodyPart, at: number): BodyPart => {
  const imap: ImapPart = { header: 0, ...part.imap };
  delete imap.headerExact;
  if (imap.body) {
    imap.body = alone(imap.body, at);
  }
  return {
    ...part,
    imap,
    offset: part.offset + at,
    partId: null,
    subParts: part.subParts?.map((p) => alone(p, at)) ?? null,
  };
};

const messages = (): { name: string; raw: Uint8Array }[] => [
  ...corpus().map((f) => ({ name: f.name, raw: f.raw })),
  ...edgeCases(),
  ...headerBudgetMessages(),
  ...Array.from({ length: 400 }, (_, i) => ({
    name: `random ${i + 1}`,
    raw: randomMessage(i + 1),
  })),
];

const forwarded = (eol: string): Uint8Array => {
  const inner = [
    "From: =?utf-8?q?J=C3=B6rg?= <jorg@example.de>",
    "To: team:a@x.example,b@y.example;",
    "Subject: =?utf-8?b?w6TDtsO8?=",
    "Message-ID: <inner@example.de>",
    'Content-Type: multipart/alternative; boundary="in"',
    "",
    "--in",
    "Content-Type: text/plain; charset=utf-8",
    "",
    "one",
    "two",
    "--in",
    "Content-Type: text/html",
    "",
    "<p>one</p>",
    "--in--",
    "",
  ].join(eol);
  return utf8(
    [
      "From: a@example.com",
      "Subject: Fwd",
      'Content-Type: multipart/mixed; boundary="out"',
      "",
      "--out",
      "Content-Type: text/plain",
      "",
      "see attached",
      "--out",
      "Content-Type: message/rfc822",
      "Content-Disposition: attachment",
      "",
      inner,
      "--out--",
      "",
    ].join(eol)
  );
};

describe("the scanner's IMAP fields", () => {
  it("place each header and count each body's lines as its bytes are", () => {
    for (const { name, raw } of messages()) {
      const root = imapStructure(raw);
      expect(root.imap?.header, name).toBe(root.offset);
      checkAgainstBytes(raw, root, name);
    }
  });

  it("are the same however the message is pushed", () => {
    for (const [i, { name, raw }] of messages().entries()) {
      const whole = imapStructure(raw);
      const r = prng(i + 1);
      for (const chunks of [
        randomChunks(raw, r, 1 + Math.floor(r() * 32)),
        randomChunks(raw, r, Math.min(raw.length, 400)),
      ]) {
        expect(pushed(chunks), name).toEqual(whole);
      }
    }
  });

  it("are what delivery stores, whole or streamed", () => {
    for (const { name, raw } of messages().slice(0, 60)) {
      const parser = deliveryParser({ from: null, to: null }, "h", "t");
      parser.push(raw);
      const streamed = parser.end().record.bodyStructure;
      const whole = parseDeliverySafe(raw, { from: null, to: null }, "h", "t")
        .record.bodyStructure;
      expect(whole, name).toEqual(imapStructure(raw));
      expect(streamed, name).toEqual(whole);
    }
  });

  it("scan an encapsulated message as it scans alone, and read its envelope", () => {
    for (const eol of [CRLF, "\n"]) {
      const raw = forwarded(eol);
      const attached = imapStructure(raw).subParts?.[1] as BodyPart;
      expect(attached.type).toBe("message/rfc822");
      expect(attached.partId).toBe("2");
      const inner = raw.subarray(
        attached.offset,
        attached.offset + attached.length
      );
      const { headerExact: _, ...innerRoot } = imapStructure(inner).imap ?? {
        header: 0,
      };
      expect(attached.imap?.body).toEqual(
        alone({ ...imapStructure(inner), imap: innerRoot }, attached.offset)
      );
      expect(attached.imap?.envelope).toEqual({
        bcc: [],
        cc: [],
        date: null,
        from: [
          {
            host: "example.de",
            mailbox: "jorg",
            name: "=?utf-8?q?J=C3=B6rg?=",
          },
        ],
        inReplyTo: null,
        messageId: "<inner@example.de>",
        replyTo: [],
        sender: [],
        subject: "=?utf-8?b?w6TDtsO8?=",
        to: [
          { host: null, mailbox: "team", name: null },
          { host: "x.example", mailbox: "a", name: null },
          { host: "y.example", mailbox: "b", name: null },
          { host: null, mailbox: null, name: null },
        ],
      });
    }
  });

  it("leave a transfer-encoded message/rfc822 unscanned", () => {
    const raw = utf8(
      entity(
        ["Content-Type: message/rfc822", "Content-Transfer-Encoding: base64"],
        "RnJvbTogYUBiCgp4Cg=="
      )
    );
    const root = imapStructure(raw);
    expect(root.imap?.body).toBeUndefined();
    expect(root.imap?.lines).toBe(0);
  });

  it("record the parameters and fields BODYSTRUCTURE shows", () => {
    const partHeader = [
      'Content-Type: text/plain; charset="ISO-8859-1"; format=flowed',
      "Content-Transfer-Encoding: binary",
      "Content-Description: the note",
      "Content-MD5: Q2hlY2sgSW50ZWdyaXR5IQ==",
      'Content-Disposition: inline; filename="n.txt"',
      "",
      "",
    ].join(CRLF);
    const raw = utf8(
      [
        "Content-Type: multipart/mixed; boundary=b",
        "",
        "--b",
        `${partHeader}x`,
        "--b--",
      ].join(CRLF)
    );
    const root = imapStructure(raw);
    expect(root.subParts?.[0]?.imap).toEqual({
      description: "the note",
      dispositionParams: [["filename", "n.txt"]],
      encoding: "binary",
      header: partHeader.length,
      lines: 0,
      md5: "Q2hlY2sgSW50ZWdyaXR5IQ==",
      params: [
        ["charset", "ISO-8859-1"],
        ["format", "flowed"],
      ],
    });
    expect(root.imap?.params).toEqual([["boundary", "b"]]);
  });
});

const exact = (raw: Uint8Array): boolean | undefined =>
  imapStructure(raw).imap?.headerExact;

/** A multipart of `n` parts, each with `header` lines, as a body. */
const manyLeaves = (n: number, header: string[] = []): string =>
  [
    ...Array.from({ length: n }, () => ["--p", ...header, "", "x"].join(CRLF)),
    "--p--",
  ].join(CRLF);

/** A message holding `inner` as an attached message/rfc822. */
const attaching = (inner: string): Uint8Array =>
  utf8(
    [
      'Content-Type: multipart/mixed; boundary="o"',
      "",
      "--o",
      "Content-Type: message/rfc822",
      "",
      inner,
      "--o--",
    ].join(CRLF)
  );

const jsonBytes = (part: BodyPart): number =>
  new TextEncoder().encode(JSON.stringify(part)).length;

const inner = (n: number): string =>
  [
    "From: a@b",
    'Content-Type: multipart/mixed; boundary="p"',
    "",
    manyLeaves(n),
  ].join(CRLF);

describe("structure size", () => {
  it("an attached message past MAX_ENCLOSED_PARTS keeps no structure; one within keeps it", () => {
    const within = imapStructure(attaching(inner(900))).subParts?.[0];
    expect(within?.imap?.body?.subParts).toHaveLength(900);
    const past = imapStructure(attaching(inner(1500))).subParts?.[0];
    expect(past?.imap?.body).toBeUndefined();
    expect(past?.imap?.envelope).toBeUndefined();
  });

  it("a small message holding one message of 10k parts stays small", () => {
    const raw = attaching(inner(10_000));
    const { record } = parseDeliverySafe(
      raw,
      { from: null, to: null },
      "h",
      "t"
    );
    expect(jsonBytes(record.bodyStructure)).toBeLessThan(4096);
  });

  it("10k attached messages add nothing past the root to a JMAP tree already past the cap", () => {
    const part = [
      "--o",
      "Content-Type: message/rfc822",
      "",
      "From: a@b",
      "",
      "x",
    ].join(CRLF);
    const raw = utf8(
      [
        'Content-Type: multipart/mixed; boundary="o"',
        "",
        ...Array.from({ length: 10_000 }, () => part),
        "--o--",
      ].join(CRLF)
    );
    const root = imapStructure(raw);
    expect(root.subParts?.length).toBe(MAX_PARTS - 1);
    // The JMAP tree alone is some 2 MB; the IMAP fields would have made it 5.95 MB.
    expect(jsonBytes(withoutImap(root))).toBeGreaterThan(IMAP_STRUCTURE_CAP);
    expect(jsonBytes(root) - jsonBytes(withoutImap(root))).toBeLessThan(256);
  });

  it("past IMAP_STRUCTURE_CAP the parts' IMAP fields go, the root's and the JMAP tree stay", () => {
    const header = [
      `Content-Type: text/plain; name="${"n".repeat(60)}"; x="${"v".repeat(60)}"`,
    ];
    const raw = utf8(
      [
        'Content-Type: multipart/mixed; boundary="p"',
        "",
        manyLeaves(10_000, header),
      ].join(CRLF)
    );
    const root = imapStructure(raw);
    expect(root.imap?.header).toBe(root.offset);
    expect(root.subParts?.some((p) => p.imap !== undefined)).toBe(false);
    const { record } = parseDeliverySafe(
      raw,
      { from: null, to: null },
      "h",
      "t"
    );
    expect(record.bodyStructure).toEqual(root);
    expect(withoutImap(root)).toEqual(withoutImap(scanMessage(raw).root));
  });
});

describe("headerExact", () => {
  it("holds for a 7-bit or UTF-8 header ending in CRLF, LF or the end", () => {
    expect(exact(utf8("Subject: a\r\n\r\nbody"))).toBe(true);
    expect(exact(utf8("Subject: a\n\nbody"))).toBe(true);
    expect(exact(utf8("Subject: Grüße\r\n\r\nbody"))).toBe(true);
    expect(exact(utf8("Subject: no body"))).toBe(true);
  });

  it("fails for 8-bit text that is not UTF-8, a byte order mark, a cut header, a CR-only blank line", () => {
    expect(exact(latin1Bytes("Subject: Grüße\r\n\r\nbody"))).toBe(false);
    expect(
      exact(Uint8Array.from([0xef, 0xbb, 0xbf, ...utf8("Subject: a\r\n\r\nb")]))
    ).toBe(false);
    expect(exact(utf8(`X: ${"a".repeat(300 * 1024)}\r\n\r\nb`))).toBe(false);
    expect(exact(utf8("Subject: a\r\n\r\r\nb"))).toBe(true);
    expect(exact(utf8("Subject: a\r\n\r"))).toBe(false);
  });
});

describe("envelope addresses", () => {
  it("read display names, comments, quoted strings, routes and groups as written", () => {
    expect(
      envelopeAddresses(
        '"Doe, John" <john@x.example>, (Ann) ann@y.example, <@relay:route@z.example>, "q u"@w.example, undisclosed-recipients:;, bare'
      )
    ).toEqual([
      { host: "x.example", mailbox: "john", name: "Doe, John" },
      { host: "y.example", mailbox: "ann", name: "Ann" },
      { host: "z.example", mailbox: "route", name: null, route: "@relay" },
      { host: "w.example", mailbox: '"q u"', name: null },
      { host: null, mailbox: "undisclosed-recipients", name: null },
      { host: null, mailbox: null, name: null },
      { host: "MISSING_DOMAIN", mailbox: "bare", name: null },
    ]);
    expect(envelopeAddresses("")).toEqual([]);
    expect(envelopeAddresses(" , ,")).toEqual([]);
  });

  it("keep a source route as the at-domain-list, without its colon", () => {
    expect(
      envelopeAddresses(
        "Ann <@r1.example, @r2.example:ann@y.example>, <@route:user@domain>, <a:b@c.example>"
      )
    ).toEqual([
      {
        host: "y.example",
        mailbox: "ann",
        name: "Ann",
        route: "@r1.example,@r2.example",
      },
      { host: "domain", mailbox: "user", name: null, route: "@route" },
      { host: "c.example", mailbox: "a:b", name: null },
    ]);
  });

  it("read a comment alone as no address, in a group or out of one", () => {
    expect(envelopeAddresses("group2: (foo) ;, (bar)")).toEqual([
      { host: null, mailbox: "group2", name: null },
      { host: null, mailbox: null, name: null },
    ]);
  });

  it("read an envelope's fields from a header", () => {
    const fields = splitHeaderFields(
      "Date: Wed, 17 Jul 1996 02:23:25 -0700 (PDT)\r\nSubject: IMAP4rev1 WG mtg summary and minutes\r\nFrom: Terry Gray <gray@cac.washington.edu>\r\nTo: imap@cac.washington.edu\r\nCc: minutes@CNRI.Reston.VA.US,\r\n John Klensin <KLENSIN@MIT.EDU>\r\nMessage-Id: <B27397-0100000@cac.washington.edu>\r\n"
    );
    expect(imapEnvelope(fields)).toMatchObject({
      cc: [
        { host: "CNRI.Reston.VA.US", mailbox: "minutes", name: null },
        { host: "MIT.EDU", mailbox: "KLENSIN", name: "John Klensin" },
      ],
      date: "Wed, 17 Jul 1996 02:23:25 -0700 (PDT)",
      messageId: "<B27397-0100000@cac.washington.edu>",
      subject: "IMAP4rev1 WG mtg summary and minutes",
    });
  });

  it("read a list in work linear in its length", () => {
    for (const unit of ["<", '"', "(", "a:", ",", "a@b "]) {
      const list = unit.repeat(20_000);
      expect(() => envelopeAddresses(list)).not.toThrow();
    }
  });
});

describe("the scanner's work with IMAP fields", () => {
  it("stays linear: a counted pass over a body no delimiter can end, no more", () => {
    const body = `${"line of text\r\n".repeat(50_000)}`;
    const raw = utf8(
      entity(["Subject: big", "Content-Type: text/plain"], body)
    );
    const count = (imap: boolean): ScanMeter => {
      const m: ScanMeter = { held: 0, input: 0, work: 0 };
      meterScan(m);
      const scanner = pushScanner({ imap });
      scanner.push(raw);
      scanner.end();
      meterScan(null);
      return m;
    };
    const without = count(false);
    const withImap = count(true);
    expect(withImap.work - without.work).toBeLessThanOrEqual(raw.length);
    expect(withImap.held).toBe(without.held);
  });
});
