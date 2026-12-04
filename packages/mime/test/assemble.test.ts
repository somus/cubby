import { describe, expect, it } from "vitest";

import {
  assembleOutgoing,
  formatDate,
  messageBounds,
  scanMessage,
  splitHeaderFields,
} from "../src/index";
import { decodeUtf8OrLatin } from "../src/part";
import { utf8 } from "./fixtures/build";

const text = (b: Uint8Array): string => new TextDecoder().decode(b);

describe("assembleOutgoing", () => {
  const header = [
    "Return-Path: <x@y>",
    "Received: from a by b;",
    "\tTue, 13 Oct 2026 10:00:00 +0000",
    "From: Jose <jose@example.com>",
    "To: a@example.com",
    "Bcc: secret@example.com,",
    " other@example.com",
    "DKIM-Signature: v=1; d=x",
    "ARC-Seal: i=1",
    "Feedback-ID: a:b",
    "CFBL-Address: x@y",
    "Subject: =?UTF-8?Q?caf=C3=A9?=",
    "X-Mailer:   kept   exactly  ",
    "MIME-Version: 1.0",
    "Content-Type: text/plain; charset=utf-8",
    "",
  ].join("\r\n");
  const body = utf8("Body ü\r\n");

  it("strips Bcc and platform headers, adds Message-ID and Date, keeps the rest exactly", () => {
    const { raw, stripped } = assembleOutgoing(utf8(header), body, {
      date: "Tue, 13 Oct 2026 10:00:00 +0000",
      messageId: "<r4nd0m@example.com>",
    });
    expect(stripped).toEqual([
      "Return-Path",
      "Received",
      "Bcc",
      "DKIM-Signature",
      "ARC-Seal",
      "Feedback-ID",
      "CFBL-Address",
    ]);
    expect(text(raw)).toBe(
      [
        "From: Jose <jose@example.com>",
        "To: a@example.com",
        "Subject: =?UTF-8?Q?caf=C3=A9?=",
        "X-Mailer:   kept   exactly  ",
        "MIME-Version: 1.0",
        "Content-Type: text/plain; charset=utf-8",
        "Message-ID: <r4nd0m@example.com>",
        "Date: Tue, 13 Oct 2026 10:00:00 +0000",
        "",
        "Body ü",
        "",
      ].join("\r\n")
    );
  });

  it("keeps an existing Message-ID and Date", () => {
    const h =
      "Message-ID: <client@x>\r\nDate: Mon, 12 Oct 2026 09:00:00 +0000\r\nSubject: s\r\n";
    const { raw } = assembleOutgoing(utf8(h), utf8("b"), {
      messageId: "ours@x",
    });
    expect(text(raw)).toBe(`${h}\r\nb`);
  });

  it("replaces every Date, folded ones included, with a held send's release time", () => {
    const h =
      "Date: Mon, 12 Oct 2026\r\n 09:00:00 +0000\r\nSubject: s\r\nDate: Tue, 13 Oct 2026 09:00:00 +0000\r\nMessage-ID: <client@x>\r\n";
    const { raw, stripped } = assembleOutgoing(utf8(h), utf8("b"), {
      date: "Wed, 21 Oct 2026 10:00:00 +0000",
      messageId: "ours@x",
      replaceDate: true,
    });
    expect(text(raw)).toBe(
      "Subject: s\r\nMessage-ID: <client@x>\r\nDate: Wed, 21 Oct 2026 10:00:00 +0000\r\n\r\nb"
    );
    // A replaced Date is not a stripped platform field.
    expect(stripped).toEqual([]);
  });

  it("adds a CRLF to a header block without a final line break and defaults Date to now", () => {
    const { raw } = assembleOutgoing(utf8("Subject: s"), utf8("b"), {
      messageId: "id@x",
    });
    expect(text(raw)).toMatch(
      /^Subject: s\r\nMessage-ID: <id@x>\r\nDate: \w{3}, \d{1,2} \w{3} \d{4} \d\d:\d\d:\d\d \+0000\r\n\r\nb$/u
    );
  });

  it("formats RFC 5322 dates", () => {
    expect(formatDate(new Date("2026-10-04T07:05:09Z"))).toBe(
      "Sun, 4 Oct 2026 07:05:09 +0000"
    );
  });

  it("is byte-exact: 8-bit header bytes survive and nothing is re-encoded", () => {
    const head = Uint8Array.from([
      ...utf8("Subject: caf"),
      0xe9,
      ...utf8("\r\nBcc: x@y\r\nX-Raw: "),
      0xff,
      0x80,
      ...utf8("\r\n\r\n"),
    ]);
    const bytes8 = Uint8Array.from([0xc3, 0x28, 0x0d, 0x0a]);
    const { raw } = assembleOutgoing(head, bytes8, {
      date: "Tue, 13 Oct 2026 10:00:00 +0000",
      messageId: "m@x",
    });
    expect([...raw]).toEqual([
      ...utf8("Subject: caf"),
      0xe9,
      ...utf8("\r\nX-Raw: "),
      0xff,
      0x80,
      ...utf8(
        "\r\nMessage-ID: <m@x>\r\nDate: Tue, 13 Oct 2026 10:00:00 +0000\r\n\r\n"
      ),
      ...bytes8,
    ]);
  });

  it("uses the block's own LF line ending and strips folded fields whole", () => {
    const head = utf8("Received: from a\n\tby b\nARC-Seal: i=1\nSubject: s\n");
    const { raw, stripped } = assembleOutgoing(head, utf8("b"), {
      date: "D",
      messageId: "m@x",
    });
    expect(stripped).toEqual(["Received", "ARC-Seal"]);
    expect(text(raw)).toBe("Subject: s\nMessage-ID: <m@x>\nDate: D\n\nb");
  });

  it("round-trips a stored message split with messageBounds", () => {
    const msg = utf8(
      "From: a@b\r\nMessage-ID: <k@x>\r\nDate: D\r\n\r\nbody\r\n"
    );
    const { headerEnd, bodyStart } = messageBounds(msg);
    const { raw } = assembleOutgoing(
      msg.subarray(0, headerEnd),
      msg.subarray(bodyStart),
      {
        messageId: "unused@x",
      }
    );
    expect(raw).toEqual(msg);
  });

  it("adds Message-ID and Date before the first line that is not a field", () => {
    const head = utf8("Subject: s\r\nnot a header line\r\nX-After: y");
    const { raw } = assembleOutgoing(head, utf8("b"), {
      date: "D",
      messageId: "m@x",
    });
    expect(text(raw)).toBe(
      "Subject: s\r\nMessage-ID: <m@x>\r\nDate: D\r\nnot a header line\r\nX-After: y\r\n\r\nb"
    );
  });
});

/** The field names the input header parser reads in a message's header block, from its bytes. */
const parsedNames = (message: Uint8Array): (string | null)[] =>
  splitHeaderFields(
    decodeUtf8OrLatin(message.subarray(0, messageBounds(message).headerEnd))
  ).map((f) => f.name);

const BOM = Uint8Array.of(0xef, 0xbb, 0xbf);

// The parser decodes the block's bytes: UTF-8, which drops a leading byte order mark, or
// windows-1252 when one byte is not UTF-8, which keeps it as text.
const variants = (block: Uint8Array): Uint8Array[] => [
  block,
  Uint8Array.from([...BOM, ...block]),
  Uint8Array.from([...block, ...utf8("X-Bad: "), 0xff]),
  Uint8Array.from([...BOM, ...block, ...utf8("X-Bad: "), 0xff]),
];

describe("assembleOutgoing field recognition", () => {
  const STRIPPED = [
    "Bcc",
    "Return-Path",
    "Received",
    "DKIM-Signature",
    "ARC-Seal",
    "ARC-Message-Signature",
    "ARC-Authentication-Results",
    "Feedback-ID",
    "CFBL-Address",
  ];
  const PADDINGS = [0, 199, 200, 220].flatMap((n) => [
    " ".repeat(n),
    "\t".repeat(n),
    " \t".repeat(n / 2),
  ]);
  const EOLS = ["\r\n", "\n"];
  const opts = { date: "D", messageId: "m@x" };

  /** Assembles a whole message's bytes; returns the wire bytes and text and the stripped names. */
  const assembleBytes = (msg: Uint8Array) => {
    const { headerEnd, bodyStart } = messageBounds(msg);
    const { raw, stripped } = assembleOutgoing(
      msg.subarray(0, headerEnd),
      msg.subarray(bodyStart),
      opts
    );
    return { raw, stripped, wire: text(raw) };
  };

  /** Assembles `lines` joined by `eol`, as a message with the body `body`. */
  const assemble = (lines: string[], eol: string) =>
    assembleBytes(utf8(`${lines.join(eol)}${eol}${eol}body`));

  const isStrippedFamily = (name: string | null): boolean =>
    name !== null &&
    (STRIPPED.some((n) => n.toLowerCase() === name) ||
      name.startsWith("arc-") ||
      name.startsWith("cfbl-"));

  it("strips Bcc whatever space and tab padding precedes its colon", () => {
    for (const eol of EOLS) {
      for (const pad of PADDINGS) {
        const { stripped, wire } = assemble(
          ["From: a@x", `Bcc${pad}: hidden@x`, "To: b@x"],
          eol
        );
        expect(stripped).toEqual(["Bcc"]);
        expect(wire).not.toContain("hidden@x");
        expect(wire).toBe(
          [
            "From: a@x",
            "To: b@x",
            "Message-ID: <m@x>",
            "Date: D",
            "",
            "body",
          ].join(eol)
        );
      }
    }
  });

  it("strips fields past the parser's header budget, which the parser never reads", () => {
    const pad = Array.from({ length: 2000 }, (_, i) => `X-Pad-${i}: x`);
    for (const eol of EOLS) {
      const lines = ["From: a@x", ...pad, "Bcc \t: late@x", "Received: r"];
      const msg = utf8(`${lines.join(eol)}${eol}${eol}body`);
      const scan = scanMessage(msg);
      expect(scan.headerTruncated).toBe(true);
      expect(scan.fields.some((f) => f.name === "bcc")).toBe(false);
      const { stripped, wire } = assembleBytes(msg);
      expect(stripped).toEqual(["Bcc", "Received"]);
      expect(wire).not.toContain("late@x");
    }
  });

  it("strips every platform field family padded, folded and in any case", () => {
    for (const eol of EOLS) {
      for (const name of STRIPPED) {
        for (const pad of [" ".repeat(220), "\t".repeat(220), ""]) {
          for (const written of [
            name,
            name.toLowerCase(),
            name.toUpperCase(),
          ]) {
            const { stripped, wire } = assemble(
              [
                "X-Before: 1",
                `${written}${pad}: forged@x`,
                "\tfolded-forged@x",
                "X-After: 2",
              ],
              eol
            );
            expect(stripped).toEqual([written]);
            expect(wire).not.toContain("forged@x");
            expect(wire).toBe(
              [
                "X-Before: 1",
                "X-After: 2",
                "Message-ID: <m@x>",
                "Date: D",
                "",
                "body",
              ].join(eol)
            );
          }
        }
      }
    }
  });

  it("strips duplicate fields, padded or not, and keeps unrelated bytes exactly", () => {
    const kept = [
      "From: Jose <jose@example.com>",
      "X-Odd:\t  spaced   value  ",
      "Subject: =?UTF-8?Q?caf=C3=A9?=",
      "Message-ID: <client@x>",
      "Date: Mon, 12 Oct 2026 09:00:00 +0000",
    ];
    for (const eol of EOLS) {
      const { stripped, wire } = assemble(
        [
          kept[0] ?? "",
          "Bcc: one@x",
          `bcc${" ".repeat(300)}: two@x,`,
          " three@x",
          kept[1] ?? "",
          `BCC${"\t".repeat(201)}:four@x`,
          kept[2] ?? "",
          `Received${" ".repeat(250)}: from a`,
          "\tby b",
          "Received: from c",
          kept[3] ?? "",
          kept[4] ?? "",
        ],
        eol
      );
      expect(stripped).toEqual(["Bcc", "bcc", "BCC", "Received", "Received"]);
      expect(wire).toBe([...kept, "", "body"].join(eol));
    }
  });

  it("keeps non-field lines next to stripped fields without letting them carry one", () => {
    for (const eol of EOLS) {
      const lines = [
        " Bcc: leading@x",
        "From: a@x",
        "not a header line",
        `Bcc${" ".repeat(220)}: hidden@x`,
        "\tfolded-hidden@x",
        "another non-field",
        " Bcc: continued@x",
        "Bcc : spaced@x",
        "X-Last: y",
      ];
      const { raw, stripped, wire } = assemble(lines, eol);
      expect(stripped).toEqual(["Bcc", "Bcc"]);
      expect(wire).not.toMatch(/hidden@x|spaced@x/u);
      // The lines the parser reads as no field are copied; so is a continuation of one.
      expect(wire).toBe(
        [
          "Message-ID: <m@x>",
          "Date: D",
          " Bcc: leading@x",
          "From: a@x",
          "not a header line",
          "another non-field",
          " Bcc: continued@x",
          "X-Last: y",
          "",
          "body",
        ].join(eol)
      );
      // What JMAP reads as Bcc in the input is exactly what was stripped, and the wire
      // carries no field JMAP reads as Bcc or a platform field.
      expect(
        parsedNames(utf8(`${lines.join(eol)}${eol}${eol}`)).filter(
          isStrippedFamily
        )
      ).toEqual(["bcc", "bcc"]);
      expect(parsedNames(raw).filter(isStrippedFamily)).toEqual([]);
    }
  });

  it("strips exactly the fields the input header parser reads as stripped names", () => {
    const lines = STRIPPED.flatMap((name, i) => [
      `${name}${" \t".repeat(i * 30)}: v${i}`,
      `X-${name}: kept`,
      `${name}-Not: kept`,
      `${name}\u00E9: kept`,
      `${name}${" ".repeat(i * 40)}`,
    ]);
    for (const eol of EOLS) {
      for (const order of [lines, lines.toReversed()]) {
        for (const header of variants(utf8(`${order.join(eol)}${eol}`))) {
          const msg = Uint8Array.from([...header, ...utf8(`${eol}body`)]);
          const { raw, stripped } = assembleBytes(msg);
          // The helper reads as the parser's own header reader does.
          expect(scanMessage(msg).fields.map((f) => f.name)).toEqual(
            parsedNames(msg)
          );
          expect(stripped.map((n) => n.toLowerCase())).toEqual(
            parsedNames(msg).filter(isStrippedFamily)
          );
          expect(parsedNames(raw).filter(isStrippedFamily)).toEqual([]);
        }
      }
    }
  });

  it("drops a byte order mark the parser drops, so the first line is read by its name", () => {
    for (const eol of EOLS) {
      const bcc = assembleBytes(
        Uint8Array.from([
          ...BOM,
          ...utf8(`Bcc: hidden@x${eol}From: a@x${eol}To: b@x${eol}${eol}body`),
        ])
      );
      expect(bcc.stripped).toEqual(["Bcc"]);
      expect(bcc.wire).toBe(
        [
          "From: a@x",
          "To: b@x",
          "Message-ID: <m@x>",
          "Date: D",
          "",
          "body",
        ].join(eol)
      );
      const kept = assembleBytes(
        Uint8Array.from([
          ...BOM,
          ...utf8(`From: a@x${eol}Subject: caf\u00E9${eol}${eol}body`),
        ])
      );
      expect(kept.stripped).toEqual([]);
      expect(kept.wire).toBe(
        [
          "From: a@x",
          "Subject: caf\u00E9",
          "Message-ID: <m@x>",
          "Date: D",
          "",
          "body",
        ].join(eol)
      );
    }
  });

  it("keeps a byte order mark in a block that is not UTF-8, where the parser reads it as text", () => {
    const head = Uint8Array.from([
      ...BOM,
      ...utf8("From: forged@x\r\nFrom: a@x\r\nX-Bad: "),
      0xff,
      ...utf8("\r\n"),
    ]);
    const msg = Uint8Array.from([...head, ...utf8("\r\nbody")]);
    expect(parsedNames(msg)).toEqual([null, "from", "x-bad"]);
    const { raw, stripped } = assembleBytes(msg);
    expect(stripped).toEqual([]);
    // The marked line stays junk on the wire too: it is not turned into a second From.
    expect([...raw]).toEqual([
      ...utf8("Message-ID: <m@x>\r\nDate: D\r\n"),
      ...head,
      ...utf8("\r\nbody"),
    ]);
  });

  it("writes leading fields first with the block's line ending, after dropping the mark", () => {
    for (const eol of EOLS) {
      const header = Uint8Array.from([
        ...BOM,
        ...utf8(`Bcc: hidden@x${eol}From: a@x${eol}`),
      ]);
      const { raw, stripped } = assembleOutgoing(header, utf8("body"), {
        ...opts,
        leadingFields: ["X-Cubby-Redirect: cubby"],
      });
      expect(stripped).toEqual(["Bcc"]);
      expect(text(raw)).toBe(
        [
          "X-Cubby-Redirect: cubby",
          "From: a@x",
          "Message-ID: <m@x>",
          "Date: D",
          "",
          "body",
        ].join(eol)
      );
    }
  });
});
