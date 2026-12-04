import { describe, expect, it } from "vitest";

import { meterHeaders } from "../src/headers";
import type { HeaderMeter } from "../src/headers";
import {
  buildMdn,
  isReport,
  mdnRecipient,
  parseMdn,
  scanMessage,
  splitHeaderFields,
} from "../src/index";
import type { MdnSpec } from "../src/index";
import { isMdnMessage, MDN_TEXT_CAP } from "../src/mdn";
import { meterDecoders } from "../src/part";
import type { DecoderMeter } from "../src/part";
import { meterScan } from "../src/scan";
import type { ScanMeter } from "../src/scan";
import { base64, utf8 } from "./fixtures/build";

const text = (b: Uint8Array): string => new TextDecoder().decode(b);
const lines = (...l: string[]): Uint8Array => utf8(l.join("\r\n"));

const spec: MdnSpec = {
  boundary: "mdn-b0undary",
  disposition: {
    actionMode: "manual-action",
    sendingMode: "mdn-sent-manually",
    type: "displayed",
  },
  extensionFields: { "X-Foomail-Info": "example.com" },
  finalRecipient: "rfc822; john@example.com",
  from: { email: "john@example.com", name: "John Doe" },
  originalHeader: null,
  originalMessageId: "<199509192301.23456@example.org>",
  originalRecipient: null,
  reportingUA: "joes-pc.cs.example.com; Foomail 97.1",
  subject: "Read receipt for: World domination",
  textBody:
    "This receipt shows that the email has been displayed on your recipient's computer.",
  to: "joe@example.org",
};

/** The message's own header fields, by lowercased name. */
const topFields = (raw: Uint8Array): Map<string | null, string> =>
  new Map(scanMessage(raw).fields.map((f) => [f.name, f.value] as const));

describe("buildMdn", () => {
  it("writes RFC 8098 §3's MDN, and parseMdn reads back what it wrote", () => {
    const raw = buildMdn(spec);
    expect(text(raw)).toContain(
      [
        "Content-Type: message/disposition-notification",
        "Content-Transfer-Encoding: 7bit",
        "",
        "Reporting-UA: joes-pc.cs.example.com; Foomail 97.1",
        "Final-Recipient: rfc822; john@example.com",
        "Original-Message-ID: <199509192301.23456@example.org>",
        "Disposition: manual-action/MDN-sent-manually; displayed",
        "X-Foomail-Info: example.com",
      ].join("\r\n")
    );
    const top = topFields(raw);
    expect(top.get("from")).toBe('"John Doe" <john@example.com>');
    expect(top.get("to")).toBe("<joe@example.org>");
    expect(top.get("in-reply-to")).toBe("<199509192301.23456@example.org>");
    expect(top.get("references")).toBe("<199509192301.23456@example.org>");
    // An MDN never asks for an MDN (§2.1), and only an automatic one is Auto-Submitted.
    expect(top.has("disposition-notification-to")).toBe(false);
    expect(top.has("auto-submitted")).toBe(false);
    expect(parseMdn(raw)).toEqual({
      disposition: spec.disposition,
      error: null,
      extensionFields: spec.extensionFields,
      finalRecipient: spec.finalRecipient,
      includeOriginalMessage: false,
      mdnGateway: null,
      originalMessageId: spec.originalMessageId,
      originalRecipient: null,
      reportingUA: spec.reportingUA,
      subject: spec.subject,
      textBody: spec.textBody,
    });
  });

  it("returns the original's header as text/rfc822-headers, and marks an automatic MDN", () => {
    const raw = buildMdn({
      ...spec,
      disposition: {
        actionMode: "automatic-action",
        sendingMode: "mdn-sent-automatically",
        type: "processed",
      },
      originalHeader: utf8("From: joe@example.org\r\nSubject: World\r\n"),
      originalMessageId: null,
      originalRecipient: "rfc822; john+tag@example.com",
      reportingUA: null,
    });
    expect(scanMessage(raw).root.subParts?.map((p) => p.type)).toEqual([
      "text/plain",
      "message/disposition-notification",
      "text/rfc822-headers",
    ]);
    const top = topFields(raw);
    expect(top.get("auto-submitted")).toBe("auto-replied");
    expect(top.has("in-reply-to")).toBe(false);
    expect(text(raw)).toContain(
      "Disposition: automatic-action/MDN-sent-automatically; processed"
    );
    expect(parseMdn(raw)).toMatchObject({
      includeOriginalMessage: true,
      originalMessageId: null,
      originalRecipient: "rfc822; john+tag@example.com",
      reportingUA: null,
    });
  });

  it("encodes a subject and a display name outside ASCII, and keeps every line break out", () => {
    const raw = buildMdn({
      ...spec,
      extensionFields: { "X-A\r\nBcc": "v\r\nBcc: evil@example.net" },
      from: {
        email: "john@example.com",
        name: "Jöhn\r\nBcc: evil@example.net",
      },
      subject: `Lu : ${"é".repeat(40)}\r\nBcc: evil@example.net`,
      to: "joe@example.org>\r\nBcc: evil@example.net",
    });
    const header = text(raw.subarray(0, scanMessage(raw).headerEnd));
    expect(header).not.toMatch(/^Bcc/imu);
    expect(splitHeaderFields(header).map((f) => f.name)).toEqual([
      "from",
      "to",
      "subject",
      "in-reply-to",
      "references",
      "mime-version",
      "content-type",
    ]);
    const parsed = parseMdn(raw);
    expect(parsed?.subject).toBe(
      `Lu : ${"é".repeat(40)}\r\nBcc: evil@example.net`
    );
    expect(parsed?.extensionFields).toEqual({
      "X-ABcc": "vBcc: evil@example.net",
    });
    expect(text(raw)).not.toMatch(/\r\nBcc/u);
  });
});

/** The minimal MDN of the Fastmail suite's t/MDN/parse/basic.t. */
const FASTMAIL = lines(
  "From: tester@example.com",
  "To: sender@example.com",
  "Subject: Read: Test Message",
  "MIME-Version: 1.0",
  "Content-Type: multipart/report; report-type=disposition-notification;",
  '  boundary="=_mdn_boundary"',
  "",
  "--=_mdn_boundary",
  "Content-Type: text/plain; charset=utf-8",
  "",
  "This is a Message Disposition Notification.",
  "",
  "--=_mdn_boundary",
  "Content-Type: message/disposition-notification",
  "",
  "Reporting-UA: Test Client",
  "Final-Recipient: rfc822;tester@example.com",
  "Original-Message-ID: <original@example.com>",
  "Disposition: manual-action/mdn-sent-manually;displayed",
  "",
  "--=_mdn_boundary--",
  ""
);

/** An MDN with `fields` as its report and `type` as its report-type. */
const withReport = (
  fields: string[],
  type = "disposition-notification",
  encoding = "7bit"
): Uint8Array =>
  lines(
    "Subject: =?UTF-8?Q?Lu_=C3=A0?=",
    `Content-Type: multipart/report; boundary=b; Report-Type="${type.toUpperCase()}"`,
    "",
    "--b",
    "Content-Type: multipart/alternative; boundary=c",
    "",
    "--c",
    "Content-Type: text/html",
    "",
    "<p>html</p>",
    "--c",
    "Content-Type: text/plain; charset=iso-8859-1",
    "Content-Transfer-Encoding: quoted-printable",
    "",
    "Lu =E0 midi",
    "--c--",
    "--b",
    `Content-Type: message/${type}`,
    `Content-Transfer-Encoding: ${encoding}`,
    "",
    ...fields,
    "--b",
    "Content-Type: message/rfc822",
    "",
    "Subject: the original",
    "",
    "body",
    "--b--",
    ""
  );

describe("parseMdn", () => {
  it("reads the Fastmail suite's MDN", () => {
    expect(parseMdn(FASTMAIL)).toEqual({
      disposition: {
        actionMode: "manual-action",
        sendingMode: "mdn-sent-manually",
        type: "displayed",
      },
      error: null,
      extensionFields: null,
      finalRecipient: "rfc822;tester@example.com",
      includeOriginalMessage: false,
      mdnGateway: null,
      originalMessageId: "<original@example.com>",
      originalRecipient: null,
      reportingUA: "Test Client",
      subject: "Read: Test Message",
      textBody: "This is a Message Disposition Notification.\n",
    });
  });

  it("reads folded fields, comments, any case, the error modifier and extension fields", () => {
    const parsed = parseMdn(
      withReport([
        "reporting-ua: mua.example (the host) ;",
        "  Foomail 97.1",
        "MDN-Gateway: dns;gw.example.net",
        "ORIGINAL-RECIPIENT: rfc822;a@example.org (as sent)",
        "Final-Recipient:",
        "\trfc822; b@example.org",
        "Disposition: Manual-Action / MDN-Sent-Manually (asked) ;",
        " Deleted/error",
        "Error: the store failed (not a comment)",
        "Error: twice",
        "X-Foomail-Info: kept (as written)",
        "",
      ])
    );
    expect(parsed).toEqual({
      disposition: {
        actionMode: "manual-action",
        sendingMode: "mdn-sent-manually",
        type: "deleted",
      },
      error: ["the store failed (not a comment)", "twice"],
      extensionFields: { "X-Foomail-Info": "kept (as written)" },
      finalRecipient: "rfc822; b@example.org",
      includeOriginalMessage: true,
      mdnGateway: "dns;gw.example.net",
      originalMessageId: null,
      originalRecipient: "rfc822;a@example.org",
      reportingUA: "mua.example ; Foomail 97.1",
      subject: "Lu à",
      textBody: "Lu à midi",
    });
  });

  it("reads RFC 6533's global MDN, whose fields are UTF-8 in any transfer encoding", () => {
    const report = base64(
      utf8(
        "Final-Recipient: utf-8; jöhn@example.com\r\nDisposition: manual-action/MDN-sent-manually; displayed\r\n"
      )
    );
    const parsed = parseMdn(
      withReport([report, ""], "global-disposition-notification", "base64")
    );
    expect(parsed?.finalRecipient).toBe("utf-8; jöhn@example.com");
    expect(parsed?.disposition.type).toBe("displayed");
  });

  it("is null for anything but an MDN with a Final-Recipient and a Disposition it defines", () => {
    expect(parseMdn(utf8("This is not an MDN.\r\n"))).toBeNull();
    expect(
      parseMdn(
        withReport(["Final-Recipient: rfc822; a@x", ""], "delivery-status")
      )
    ).toBeNull();
    expect(
      parseMdn(
        withReport([
          "Disposition: manual-action/MDN-sent-manually; displayed",
          "",
        ])
      )
    ).toBeNull();
    for (const disposition of [
      "manual-action; displayed",
      "manual-action/MDN-sent-manually; read",
      "sometimes/MDN-sent-manually; displayed",
      "manual-action/MDN-sent-manually",
    ]) {
      expect(
        parseMdn(
          withReport([
            "Final-Recipient: rfc822; a@x",
            `Disposition: ${disposition}`,
            "",
          ])
        ),
        disposition
      ).toBeNull();
    }
  });

  it("reads the start of a message cut short", () => {
    const parsed = parseMdn(FASTMAIL.subarray(0, -22));
    expect(parsed?.finalRecipient).toBe("rfc822;tester@example.com");
  });
});

/** Every meter's count for one run: header reading, the scanner and the decoders. */
const work = (run: () => unknown): number => {
  const headers: HeaderMeter = { read: 0, scanned: 0 };
  const scan: ScanMeter = { held: 0, input: 0, work: 0 };
  const decoders: DecoderMeter = { input: 0, walked: 0, work: 0 };
  meterHeaders(headers);
  meterScan(scan);
  meterDecoders(decoders);
  try {
    run();
  } finally {
    meterHeaders(null);
    meterScan(null);
    meterDecoders(null);
  }
  return (
    headers.read + headers.scanned + scan.work + decoders.input + decoders.work
  );
};

describe("parseMdn's work", () => {
  /** The most bytes walked or copied per input byte; a rescan per field or part would take thousands. */
  const WORK_PER_BYTE = 24;

  it("stays linear in a report of many fields, of many parts and of a long text", () => {
    const inputs = {
      "20,000 report fields": withReport([
        "Final-Recipient: rfc822; a@x",
        "Disposition: manual-action/MDN-sent-manually; displayed",
        ...Array.from(
          { length: 20_000 },
          (_, i) => `X-${i}: (${"(".repeat(i % 50)}`
        ),
        "",
      ]),
      "5,000 parts before the report": lines(
        "Content-Type: multipart/report; report-type=disposition-notification; boundary=b",
        "",
        ...Array.from(
          { length: 5000 },
          () => "--b\r\nContent-Type: text/plain\r\n\r\nx"
        ),
        "--b",
        "Content-Type: message/disposition-notification",
        "",
        "Final-Recipient: rfc822; a@x",
        "Disposition: manual-action/MDN-sent-manually; displayed",
        "--b--",
        ""
      ),
    };
    for (const [name, raw] of Object.entries(inputs)) {
      expect(
        work(() => parseMdn(raw)),
        name
      ).toBeLessThanOrEqual(WORK_PER_BYTE * raw.length);
    }
  });

  it("decodes no more of the human-readable part than textBody keeps", () => {
    const long = `${"a".repeat(80)}\r\n`;
    const raw = lines(
      "Content-Type: multipart/report; report-type=disposition-notification; boundary=b",
      "",
      "--b",
      "Content-Type: text/plain",
      "",
      long.repeat(50_000),
      "--b",
      "Content-Type: message/disposition-notification",
      "",
      "Final-Recipient: rfc822; a@x",
      "Disposition: manual-action/MDN-sent-manually; displayed",
      "--b--",
      ""
    );
    const decoders: DecoderMeter = { input: 0, walked: 0, work: 0 };
    meterDecoders(decoders);
    let parsed: ReturnType<typeof parseMdn> = null;
    try {
      parsed = parseMdn(raw);
    } finally {
      meterDecoders(null);
    }
    expect(parsed?.textBody).toHaveLength(MDN_TEXT_CAP);
    // One 64 KiB piece past the cap at most, of a 4 MiB part.
    expect(decoders.input).toBeLessThanOrEqual(2 * MDN_TEXT_CAP + 64 * 1024);
  });
});

describe("mdnRecipient", () => {
  it("is the one distinct address of the one Disposition-Notification-To field", () => {
    expect(mdnRecipient(["Joe <joe@example.org>"])).toBe("joe@example.org");
    expect(mdnRecipient(["joe@example.org, Joe <joe@example.org>"])).toBe(
      "joe@example.org"
    );
  });

  it("is null for no field, two fields, two addresses or an address it cannot write", () => {
    expect(mdnRecipient([])).toBeNull();
    expect(mdnRecipient(["a@example.org", "a@example.org"])).toBeNull();
    expect(mdnRecipient(["a@example.org, b@example.org"])).toBeNull();
    expect(mdnRecipient(["undisclosed-recipients:;"])).toBeNull();
    expect(mdnRecipient(["jöe@example.org"])).toBeNull();
    expect(mdnRecipient(['"a b"@example.org'])).toBeNull();
  });
});

describe("isReport", () => {
  it("is true for any multipart/report", () => {
    expect(isReport("Multipart/Report; report-type=delivery-status")).toBe(
      true
    );
    expect(isReport("multipart/mixed")).toBe(false);
    expect(isReport(null)).toBe(false);
  });
});

const mdnShaped = (contentType: string) =>
  new TextEncoder().encode(
    `From: a@example.test\r\nContent-Type: ${contentType}\r\n\r\n--b--\r\n`
  );

describe("isMdnMessage", () => {
  it("is true for a multipart/report of an MDN report-type, whatever its parts", () => {
    expect(
      isMdnMessage(
        mdnShaped(
          'Multipart/Report; report-type="Disposition-Notification"; boundary=b'
        )
      )
    ).toBe(true);
    expect(
      isMdnMessage(
        mdnShaped(
          "multipart/report; report-type=global-disposition-notification; boundary=b"
        )
      )
    ).toBe(true);
    expect(
      isMdnMessage(
        mdnShaped("multipart/report; report-type=delivery-status; boundary=b")
      )
    ).toBe(false);
    expect(isMdnMessage(mdnShaped("text/plain"))).toBe(false);
  });
});
