// The generated test corpus. Each fixture is built by code from the helpers in build.ts;
// `parts` records the exact encoded body of each leaf by partId so offsets can be checked.

import { base64, bytes, CRLF, entity, multipartBody, qp, utf8 } from "./build";

export interface Fixture {
  name: string;
  raw: Uint8Array;
  /** Exact encoded body text of each leaf, by partId. */
  parts: Record<string, string>;
}

const BASE = [
  "From: Alice Example <alice@example.com>",
  "To: Bob <bob@example.org>, carol@example.net",
  "Message-ID: <m1@example.com>",
  "Date: Tue, 13 Oct 2026 10:00:00 +0000",
  "MIME-Version: 1.0",
];

export const PDF = bytes(5000, 1);
export const PNG = bytes(700, 2);
const PLAIN_TEXT = `Hello Bob,${CRLF}${CRLF}This is the plain body.${CRLF}Regards${CRLF}`;
const HTML_TEXT =
  "<html><head><style>p{color:red}</style><script>alert(1)</script></head>" +
  '<body><p>Hello <b>Bob</b>,</p><p>See <a href="https://example.com/x">the report</a>.</p></body></html>';

const plain = (): Fixture => {
  const body = PLAIN_TEXT;
  return {
    name: "plain",
    parts: { "1": body },
    raw: utf8(
      entity(
        [
          ...BASE,
          "Cc: Dave <dave@example.com>",
          "Subject: Plain hello",
          "In-Reply-To: <parent@example.com>",
          "References: <root@example.com>",
          " <parent@example.com>",
          "Content-Type: text/plain; charset=us-ascii",
        ],
        body
      )
    ),
  };
};

const htmlOnly = (): Fixture => {
  const body = qp(utf8(HTML_TEXT));
  return {
    name: "html-only",
    parts: { "1": body },
    raw: utf8(
      entity(
        [
          ...BASE,
          "Subject: HTML only",
          "Content-Type: text/html; charset=utf-8",
          "Content-Transfer-Encoding: quoted-printable",
        ],
        body
      )
    ),
  };
};

const alternative = (): Fixture => {
  const p1 = PLAIN_TEXT;
  const p2 = qp(utf8(HTML_TEXT));
  const body = multipartBody(
    "alt-b",
    [
      entity(["Content-Type: text/plain; charset=utf-8"], p1),
      entity(
        [
          "Content-Type: text/html; charset=utf-8",
          "Content-Transfer-Encoding: quoted-printable",
        ],
        p2
      ),
    ],
    {
      epilogue: `epilogue text${CRLF}`,
      preamble: "This is a multi-part message in MIME format.",
    }
  );
  return {
    name: "alternative",
    parts: { "1": p1, "2": p2 },
    raw: utf8(
      entity(
        [
          ...BASE,
          "Subject: Alternative",
          'Content-Type: multipart/alternative; boundary="alt-b"',
        ],
        body
      )
    ),
  };
};

const mixedAttachments = (): Fixture => {
  const p1 = "Two files attached.\r\n";
  const p2 = base64(PDF);
  const p3 = base64(PNG);
  const body = multipartBody("mix-b", [
    entity(["Content-Type: text/plain"], p1),
    entity(
      [
        'Content-Type: application/pdf; name="report.pdf"',
        'Content-Disposition: attachment; filename="report.pdf"',
        "Content-Transfer-Encoding: base64",
      ],
      p2
    ),
    entity(
      [
        "Content-Type: image/png",
        "Content-Disposition: attachment;",
        " filename*0*=utf-8''%C3%A9t%C3%A9;",
        " filename*1=.png",
        "Content-Transfer-Encoding: base64",
      ],
      p3
    ),
  ]);
  return {
    name: "mixed-attachments",
    parts: { "1": p1, "2": p2, "3": p3 },
    raw: utf8(
      entity(
        [
          ...BASE,
          "Subject: Files",
          "Content-Type: multipart/mixed; boundary=mix-b",
        ],
        body
      )
    ),
  };
};

const INNER_MESSAGE = entity(
  ["From: inner@example.com", "Subject: Forwarded", "Content-Type: text/plain"],
  "Inner body\r\n"
);

const nested = (): Fixture => {
  const plainBody = "Plain alternative with café\r\n";
  const p111 = base64(utf8(plainBody));
  const p112 = qp(
    utf8('<p>HTML alternative with café <img src="cid:logo@x"></p>')
  );
  const p12 = base64(PNG);
  const p2 = "a,b\r\n1,2\r\n";
  const p3 = INNER_MESSAGE;
  const alt = multipartBody("b-alt", [
    entity(
      [
        "Content-Type: text/plain; charset=utf-8",
        "Content-Transfer-Encoding: base64",
      ],
      p111
    ),
    entity(
      [
        "Content-Type: text/html; charset=utf-8",
        "Content-Transfer-Encoding: quoted-printable",
      ],
      p112
    ),
  ]);
  const related = multipartBody("b-rel", [
    entity(['Content-Type: multipart/alternative; boundary="b-alt"'], alt),
    entity(
      [
        "Content-Type: image/png",
        "Content-ID: <logo@x>",
        "Content-Disposition: inline",
        "Content-Transfer-Encoding: base64",
      ],
      p12
    ),
  ]);
  const mixed = multipartBody("b-mix", [
    entity(
      [
        'Content-Type: multipart/related; boundary="b-rel"; type="multipart/alternative"',
      ],
      related
    ),
    entity(
      [
        'Content-Type: text/csv; name="data.csv"',
        "Content-Disposition: attachment",
      ],
      p2
    ),
    entity(
      ["Content-Type: message/rfc822", "Content-Disposition: attachment"],
      p3
    ),
  ]);
  return {
    name: "nested",
    parts: { "1.1.1": p111, "1.1.2": p112, "1.2": p12, "2": p2, "3": p3 },
    raw: utf8(
      entity(
        [
          ...BASE,
          "Subject: Nested",
          'Content-Type: multipart/mixed; boundary="b-mix"',
        ],
        mixed
      )
    ),
  };
};

const encodings = (): Fixture => {
  const latin = Uint8Array.from([
    ...utf8("Gr"),
    0xfc,
    0xdf,
    ...utf8("e aus K"),
    0xf6,
    ...utf8("ln =  \r\nzweite Zeile\r\n"),
  ]);
  const p1 = qp(latin);
  const p2 = base64(utf8("日本語のテキスト\r\n"));
  const body = multipartBody("enc-b", [
    entity(
      [
        "Content-Type: text/plain; charset=iso-8859-1",
        "Content-Transfer-Encoding: quoted-printable",
      ],
      p1
    ),
    entity(
      [
        "Content-Type: text/plain; charset=utf-8",
        "Content-Transfer-Encoding: base64",
      ],
      p2
    ),
  ]);
  return {
    name: "encodings",
    parts: { "1": p1, "2": p2 },
    raw: utf8(
      entity(
        [
          ...BASE,
          "Subject: Encodings",
          "Content-Type: multipart/mixed; boundary=enc-b",
        ],
        body
      )
    ),
  };
};

const nonAscii = (): Fixture => {
  const p1 = base64(utf8("Grüße aus München\r\n"));
  const body = multipartBody("na-b", [
    entity(
      [
        "Content-Type: text/plain; charset=utf-8",
        "Content-Transfer-Encoding: base64",
      ],
      p1
    ),
    entity(
      [
        'Content-Type: application/octet-stream; name="=?UTF-8?B?w7xiZXJzaWNodC5iaW4=?="',
        "Content-Disposition: attachment; filename*=utf-8''%C3%BCbersicht.bin",
        "Content-Transfer-Encoding: base64",
      ],
      base64(bytes(64, 3))
    ),
  ]);
  return {
    name: "non-ascii",
    parts: { "1": p1 },
    raw: utf8(
      entity(
        [
          "From: =?UTF-8?Q?J=C3=BCrgen_M=C3=BCller?= <juergen@example.de>",
          "To: =?ISO-8859-1?Q?Fran=E7ois?= <francois@example.fr>",
          "Subject: =?UTF-8?B?R3LDvMOfZSBhdXMgTcO8bmNoZW4=?= =?UTF-8?Q?_=E2=9C=93?=",
          "Message-ID: <na@example.de>",
          "Date: Tue, 13 Oct 2026 12:00:00 +0200",
          "MIME-Version: 1.0",
          "Content-Type: multipart/mixed; boundary=na-b",
        ],
        body
      )
    ),
  };
};

/** Cloudflare's prepended headers, in the order Email Routing adds them, then the sender's own. */
export const CLOUDFLARE_HEADERS = [
  "Received: from mail.sender.example (198.51.100.7) by cloudflare-email.net (cloudflare) id AbCdEf123 for <jose+news@example.com>; Tue, 13 Oct 2026 10:00:02 +0000",
  "ARC-Seal: i=1; a=rsa-sha256; s=cf2024-1; d=cloudflare-email.net; cv=none;",
  "\tb=AAAAseal",
  "ARC-Message-Signature: i=1; a=rsa-sha256; s=cf2024-1; d=cloudflare-email.net; c=relaxed/relaxed;",
  "\th=From:To:Subject:Date:Message-ID; bh=AAAAbh; b=AAAAsig",
  "ARC-Authentication-Results: i=1; mx.cloudflare.net;",
  "\tdmarc=pass header.from=sender.example policy.dmarc=none;",
  "\tspf=pass (mx.cloudflare.net: domain of bounce@sender.example designates 198.51.100.7 as permitted sender) smtp.mailfrom=bounce@sender.example;",
  "\tarc=none smtp.remote-ip=198.51.100.7",
  'Received-SPF: pass (mx.cloudflare.net: domain of bounce@sender.example designates 198.51.100.7 as permitted sender) receiver=mx.cloudflare.net; client-ip=198.51.100.7; envelope-from="bounce@sender.example"; helo=mail.sender.example;',
  "Authentication-Results: mx.cloudflare.net;",
  "\tdmarc=pass header.from=sender.example policy.dmarc=quarantine;",
  "\tdkim=pass header.d=sender.example header.s=s1 header.b=AbCd;",
  "\tspf=none (mx.cloudflare.net: no SPF record found for helo) smtp.helo=mail.sender.example;",
  "\tspf=pass (mx.cloudflare.net: domain of bounce@sender.example designates 198.51.100.7 as permitted sender) smtp.mailfrom=bounce@sender.example;",
  "\tarc=none smtp.remote-ip=198.51.100.7",
  "X-CF-SpamH-Score: 2",
];

const cloudflare = (): Fixture => {
  const body = "Newsletter body\r\n";
  return {
    name: "cloudflare",
    parts: { "1": body },
    raw: utf8(
      entity(
        [
          ...CLOUDFLARE_HEADERS,
          "From: News <news@sender.example>",
          "To: jose+news@example.com",
          "Subject: Weekly news",
          "Message-ID: <news-1@sender.example>",
          "Date: Tue, 13 Oct 2026 10:00:00 +0000",
          // Forged by the sender: must be ignored.
          "Authentication-Results: mx.cloudflare.net; spf=fail smtp.mailfrom=evil@x; dkim=fail header.d=evil.example; dmarc=fail policy.dmarc=reject",
          "Authentication-Results: other.example; spf=pass smtp.mailfrom=x@y",
          "X-CF-SpamH-Score: 0",
          "MIME-Version: 1.0",
          "Content-Type: text/plain",
        ],
        body
      )
    ),
  };
};

const oversizedHeader = (): Fixture => {
  const filler = Array.from(
    { length: 3000 },
    (_, i) => `X-Filler-${i}: ${"x".repeat(100)}`
  );
  const body = "Body after a huge header\r\n";
  return {
    name: "oversized-header",
    parts: { "1": body },
    raw: utf8(
      entity(
        [...BASE, "Subject: Big header", ...filler, "Content-Type: text/plain"],
        body
      )
    ),
  };
};

const unclosed = (): Fixture => {
  // No close delimiter and a nested multipart ended by the outer delimiter.
  const p11 = "inner one\r\n";
  const p2 = "outer two, never closed\r\n";
  const inner = `--in-b${CRLF}${entity(["Content-Type: text/plain"], p11)}`;
  const body = multipartBody(
    "out-b",
    [
      entity(["Content-Type: multipart/mixed; boundary=in-b"], inner),
      entity(["Content-Type: text/plain"], p2),
    ],
    { close: false }
  );
  return {
    name: "unclosed",
    // The last part runs to the end of the message, including the trailing CRLF.
    parts: { "1.1": p11, "2": `${p2}${CRLF}` },
    raw: utf8(
      entity(
        [
          ...BASE,
          "Subject: Unclosed",
          "Content-Type: multipart/mixed; boundary=out-b",
        ],
        body
      )
    ),
  };
};

/** The same message with bare LF line endings. */
const lfOnly = (f: Fixture): Fixture => {
  const text = new TextDecoder().decode(f.raw).replaceAll("\r\n", "\n");
  const parts: Record<string, string> = {};
  for (const [id, v] of Object.entries(f.parts)) {
    parts[id] = v.replaceAll("\r\n", "\n");
  }
  return { name: `${f.name}-lf`, parts, raw: utf8(text) };
};

export const corpus = (): Fixture[] => {
  const base = [
    plain(),
    htmlOnly(),
    alternative(),
    mixedAttachments(),
    nested(),
    encodings(),
    nonAscii(),
    cloudflare(),
    oversizedHeader(),
    unclosed(),
  ];
  return [...base, lfOnly(nested()), lfOnly(alternative())];
};

export const fixture = (name: string): Fixture => {
  const f = corpus().find((x) => x.name === name);
  if (!f) {
    throw new Error(`no fixture ${name}`);
  }
  return f;
};
