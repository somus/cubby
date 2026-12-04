// Real-world-shaped messages for the CPU profiles: seeded, so a run always sees the same bytes.
// Each message is built as a Latin-1 string (one character per byte) so any charset's bytes fit.
/* oxlint-disable no-bitwise, unicorn/prefer-code-point -- a 32-bit PRNG, and strings that hold one byte per UTF-16 unit */

const CRLF = "\r\n";

const prng = (seed: number) => {
  let x = Math.imul(seed + 1, 0x9e_37_79_b1) >>> 0 || 1;
  return () => {
    x ^= x << 13;
    x ^= x >>> 17;
    x ^= x << 5;
    x >>>= 0;
    return x / 4_294_967_296;
  };
};
type Rand = ReturnType<typeof prng>;
const pick = <T>(r: Rand, items: readonly T[]): T =>
  items[Math.floor(r() * items.length)] as T;

const WORDS =
  "the of and to in is you that it he was for on are as with his they at be this have from or one had by word but not what all were we when your can said there use an each which she do how their if will up other about out many then them these so some her would make like him into time has look two more write go see number no way could people my than first water been call who oil its now find long down day did get come made may part over new sound take only little work know place year live me back give most very after thing our just name good sentence man think say great where help through much before line right too mean old any same tell boy follow came want show also around form three small set put end does another well large must big even such because turn here why ask went men read need land different home us move try kind hand picture again change off play spell air away animal house point page letter mother answer found study still learn should america world quarterly invoice shipment meeting tomorrow schedule review proposal budget update account security newsletter offer discount subscription".split(
    " "
  );
const CYRILLIC =
  "привет мир как дела спасибо пожалуйста сегодня завтра встреча проект отчет счет оплата доставка письмо ответ вопрос компания договор работа время".split(
    " "
  );
const JAPANESE =
  "お世話になっております 本日 会議 資料 確認 よろしくお願いします 東京 大阪 ありがとうございます 予定 変更 連絡 送付 添付 ファイル 見積書 請求書 担当者 株式会社".split(
    " "
  );

const sentence = (r: Rand, words: readonly string[], n: number): string => {
  const out: string[] = [];
  for (let i = 0; i < n; i += 1) {
    out.push(pick(r, words));
  }
  const s = out.join(" ");
  return `${s.charAt(0).toUpperCase()}${s.slice(1)}.`;
};

const paragraph = (r: Rand, words: readonly string[] = WORDS): string => {
  const out: string[] = [];
  for (let i = 3 + Math.floor(r() * 5); i > 0; i -= 1) {
    out.push(sentence(r, words, 6 + Math.floor(r() * 14)));
  }
  return out.join(" ");
};

/** Hard-wraps text at 72 columns, as mail clients send format=flowed-less plain text. */
const wrap = (text: string, prefix = ""): string => {
  const lines: string[] = [];
  let line = "";
  for (const word of text.split(" ")) {
    if (line.length + word.length + 1 > 72 - prefix.length && line !== "") {
      lines.push(prefix + line);
      line = word;
    } else {
      line = line === "" ? word : `${line} ${word}`;
    }
  }
  lines.push(prefix + line);
  return lines.join(CRLF);
};

/** UTF-8 bytes of `s` as a Latin-1 string. */
const utf8 = (s: string): string => {
  let out = "";
  for (const b of new TextEncoder().encode(s)) {
    out += String.fromCodePoint(b);
  }
  return out;
};

/** Encodes `s` in a legacy charset, through a reverse map of what TextDecoder reads. */
const legacy = (() => {
  const maps = new Map<string, Map<string, string>>();
  const mapOf = (charset: string): Map<string, string> => {
    let map = maps.get(charset);
    if (map) {
      return map;
    }
    map = new Map();
    const decoder = new TextDecoder(charset);
    for (let b = 0; b < 0x80; b += 1) {
      map.set(String.fromCodePoint(b), String.fromCodePoint(b));
    }
    for (let b = 0x80; b < 0x1_00; b += 1) {
      const c = decoder.decode(new Uint8Array([b]));
      if (c.length === 1 && c !== "�" && !map.has(c)) {
        map.set(c, String.fromCodePoint(b));
      }
    }
    for (let hi = 0x81; hi < 0xff; hi += 1) {
      for (let lo = 0x40; lo < 0xff; lo += 1) {
        const c = decoder.decode(new Uint8Array([hi, lo]));
        if (c.length === 1 && c !== "�" && !map.has(c)) {
          map.set(c, String.fromCodePoint(hi, lo));
        }
      }
    }
    maps.set(charset, map);
    return map;
  };
  return (s: string, charset: string): string => {
    const map = mapOf(charset);
    let out = "";
    for (const c of s) {
      out += map.get(c) ?? "?";
    }
    return out;
  };
})();

const latin1 = (s: string): Uint8Array => {
  const out = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i += 1) {
    out[i] = s.charCodeAt(i) & 0xff;
  }
  return out;
};

const base64 = (bin: string): string =>
  (btoa(bin).match(/.{1,76}/gu) ?? []).join(CRLF);

const randomBinary = (r: Rand, n: number): string => {
  const out = new Uint8Array(n);
  let x = Math.floor(r() * 2 ** 32) >>> 0 || 1;
  for (let i = 0; i < n; i += 1) {
    x ^= x << 13;
    x ^= x >>> 17;
    x ^= x << 5;
    out[i] = x & 0xff;
  }
  let s = "";
  for (let i = 0; i < n; i += 8192) {
    s += String.fromCharCode(...out.subarray(i, i + 8192));
  }
  return s;
};

/** Quoted-printable of a Latin-1 byte string, soft-wrapped at 76. */
const qp = (bin: string): string => {
  const lines: string[] = [];
  for (const source of bin.split(/\r?\n/u)) {
    let line = "";
    for (let i = 0; i < source.length; i += 1) {
      const b = source.charCodeAt(i);
      const last = i === source.length - 1;
      const token =
        (b >= 0x21 && b <= 0x7e && b !== 0x3d) ||
        ((b === 0x20 || b === 0x09) && !last)
          ? source.charAt(i)
          : `=${b.toString(16).toUpperCase().padStart(2, "0")}`;
      if (line.length + token.length > 75) {
        lines.push(`${line}=`);
        line = "";
      }
      line += token;
    }
    lines.push(line);
  }
  return lines.join(CRLF);
};

const encodedWord = (s: string, charset = "utf-8"): string =>
  `=?${charset}?B?${btoa(charset === "utf-8" ? utf8(s) : legacy(s, charset))}?=`;

const multipart = (
  type: string,
  boundary: string,
  parts: readonly string[]
): string =>
  `Content-Type: multipart/${type}; boundary="${boundary}"${CRLF}${CRLF}This is a multi-part message in MIME format.${CRLF}${parts
    .map((p) => `--${boundary}${CRLF}${p}${CRLF}`)
    .join("")}--${boundary}--${CRLF}`;

const leaf = (headers: readonly string[], body: string): string =>
  `${headers.join(CRLF)}${CRLF}${CRLF}${body}`;

/** The headers Email Routing and a large sender put before the body. */
const transport = (r: Rand, from: string, domain: string): string[] => [
  `Received: from mail-${Math.floor(r() * 1000)}.${domain} (198.51.100.7) by cloudflare-email.net (cloudflare) id AbCdEf${Math.floor(r() * 1e6)} for <me@example.org>; Tue, 13 Oct 2026 10:00:02 +0000`,
  "ARC-Seal: i=1; a=rsa-sha256; s=cf2024-1; d=cloudflare-email.net; cv=none;",
  `\tb=${base64(randomBinary(r, 180)).replaceAll(CRLF, "")}`,
  "ARC-Message-Signature: i=1; a=rsa-sha256; s=cf2024-1; d=cloudflare-email.net; c=relaxed/relaxed;",
  `\th=From:To:Subject:Date:Message-ID; bh=${btoa(randomBinary(r, 32))}; b=${btoa(randomBinary(r, 128))}`,
  "ARC-Authentication-Results: i=1; mx.cloudflare.net;",
  `\tdmarc=pass header.from=${domain} policy.dmarc=none;`,
  `\tspf=pass (mx.cloudflare.net: domain of bounce@${domain} designates 198.51.100.7 as permitted sender) smtp.mailfrom=bounce@${domain};`,
  "\tarc=none smtp.remote-ip=198.51.100.7",
  `Received-SPF: pass (mx.cloudflare.net: domain of bounce@${domain} designates 198.51.100.7 as permitted sender) receiver=mx.cloudflare.net; client-ip=198.51.100.7; envelope-from="bounce@${domain}"; helo=mail.${domain};`,
  "Authentication-Results: mx.cloudflare.net;",
  `\tdmarc=pass header.from=${domain} policy.dmarc=quarantine;`,
  `\tdkim=pass header.d=${domain} header.s=s1 header.b=AbCd;`,
  `\tspf=pass (mx.cloudflare.net: domain of bounce@${domain} designates 198.51.100.7 as permitted sender) smtp.mailfrom=bounce@${domain};`,
  "\tarc=none smtp.remote-ip=198.51.100.7",
  "X-CF-SpamH-Score: 2",
  ...Array.from(
    { length: 4 },
    (_, i) =>
      `Received: from relay${i}.${domain} (relay${i}.${domain} [10.0.0.${i}])${CRLF}\tby relay${i + 1}.${domain} (Postfix) with ESMTPS id ${Math.floor(r() * 1e9).toString(16)}${CRLF}\tfor <me@example.org>; Tue, 13 Oct 2026 09:59:5${i} +0000 (UTC)`
  ),
  `DKIM-Signature: v=1; a=rsa-sha256; c=relaxed/relaxed; d=${domain}; s=s1;${CRLF}\th=from:to:subject:date:message-id:list-unsubscribe:mime-version;${CRLF}\tbh=${btoa(randomBinary(r, 32))};${CRLF}\tb=${base64(randomBinary(r, 256)).replaceAll(CRLF, `${CRLF}\t `)}`,
  `From: ${from}`,
  "To: Me Example <me@example.org>",
  "Date: Tue, 13 Oct 2026 09:59:48 +0000",
  `Message-ID: <${Math.floor(r() * 1e12).toString(36)}@${domain}>`,
  "MIME-Version: 1.0",
];

const htmlNewsletter = (r: Rand, sections: number): string => {
  const style =
    "font-family:Helvetica,Arial,sans-serif;font-size:16px;line-height:24px;color:#333333;mso-line-height-rule:exactly;";
  let body = `<!DOCTYPE html PUBLIC "-//W3C//DTD XHTML 1.0 Transitional//EN" "http://www.w3.org/TR/xhtml1/DTD/xhtml1-transitional.dtd"><html xmlns="http://www.w3.org/1999/xhtml"><head><meta http-equiv="Content-Type" content="text/html; charset=UTF-8"><meta name="viewport" content="width=device-width"><title>Weekly digest</title><style type="text/css">${".c{color:#333}.b{font-weight:bold}@media only screen and (max-width:600px){.w{width:100%!important}}".repeat(20)}</style></head><body style="margin:0;padding:0;background:#f4f4f4"><div style="display:none;max-height:0;overflow:hidden">${sentence(r, WORDS, 20)}${"&#847;&zwnj;&nbsp;".repeat(60)}</div><table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" bgcolor="#f4f4f4"><tr><td align="center">`;
  for (let s = 0; s < sections; s += 1) {
    const id = Math.floor(r() * 1e9).toString(36);
    body += `<table role="presentation" class="w" width="600" cellpadding="0" cellspacing="0" border="0" style="width:600px"><tr><td style="padding:24px 32px;${style}"><a href="https://click.news.example.com/ls/click?upn=${base64(randomBinary(r, 90)).replaceAll(CRLF, "")}" target="_blank" style="text-decoration:none"><img src="https://img.news.example.com/${id}/hero.jpg" width="536" height="268" alt="${sentence(r, WORDS, 5)}" style="display:block;border:0;outline:none;width:100%;height:auto"></a><h2 style="margin:16px 0 8px;${style}font-size:22px">${sentence(r, WORDS, 6)}</h2><p style="margin:0 0 12px;${style}">${paragraph(r)}</p><p style="margin:0;${style}">${paragraph(r)} <a href="https://news.example.com/r/${id}?utm_source=newsletter&amp;utm_medium=email&amp;utm_campaign=weekly" style="color:#0066cc">Read more &raquo;</a></p></td></tr></table>`;
  }
  body += `<table role="presentation" width="600"><tr><td style="${style}font-size:12px;color:#999"><a href="https://news.example.com/unsubscribe?u=abc">Unsubscribe</a> | <a href="https://news.example.com/prefs">Preferences</a><br>Example Inc., 1 Market St, San Francisco CA<img src="https://open.news.example.com/o/${base64(randomBinary(r, 40)).replaceAll(CRLF, "")}.gif" width="1" height="1"></td></tr></table></td></tr></table></body></html>`;
  return body;
};

const plainOf = (r: Rand, paragraphs: number): string =>
  Array.from({ length: paragraphs }, () => wrap(paragraph(r))).join(
    `${CRLF}${CRLF}`
  );

export interface CorpusMessage {
  name: string;
  raw: Uint8Array;
}

const message = (
  name: string,
  headers: readonly string[],
  body: string
): CorpusMessage => ({
  name,
  raw: latin1(`${headers.join(CRLF)}${CRLF}${body}`),
});

const plainSmall = (): CorpusMessage => {
  const r = prng(1);
  return message(
    "plain-small",
    [
      ...transport(r, "Alice Example <alice@friend.example>", "friend.example"),
      "Subject: Lunch on Thursday?",
      "Content-Type: text/plain; charset=utf-8",
      "Content-Transfer-Encoding: 7bit",
    ],
    `${CRLF}${plainOf(r, 3)}${CRLF}${CRLF}Alice${CRLF}`
  );
};

const newsletter = (): CorpusMessage => {
  const r = prng(2);
  const html = htmlNewsletter(r, 40);
  return message(
    "newsletter-html",
    [
      ...transport(
        r,
        "Example News <news@news.example.com>",
        "news.example.com"
      ),
      `Subject: ${encodedWord("Your weekly digest: 40 stories – Grüße from the team")}`,
      "List-Unsubscribe: <https://news.example.com/unsubscribe?u=abc>, <mailto:unsub@news.example.com>",
      "List-Unsubscribe-Post: List-Unsubscribe=One-Click",
      "List-Id: Example News <weekly.news.example.com>",
      "Precedence: bulk",
      "Feedback-ID: 1234:weekly:news.example.com",
    ],
    multipart("alternative", "b1_alt_news", [
      leaf(
        [
          "Content-Type: text/plain; charset=utf-8",
          "Content-Transfer-Encoding: quoted-printable",
        ],
        qp(utf8(plainOf(r, 60)))
      ),
      leaf(
        [
          "Content-Type: text/html; charset=utf-8",
          "Content-Transfer-Encoding: quoted-printable",
        ],
        qp(utf8(html))
      ),
    ])
  );
};

const inlineImages = (): CorpusMessage => {
  const r = prng(3);
  const cids = Array.from(
    { length: 4 },
    (_, i) => `image00${i}.png@01DA1234.ABCDEF00`
  );
  const html = `<html><body><div>${paragraph(r)}</div>${cids.map((cid) => `<p><img src="cid:${cid}" width="400"></p><p>${paragraph(r)}</p>`).join("")}<div>-- <br>Bob Builder | Example Corp</div></body></html>`;
  return message(
    "related-inline-images",
    [
      ...transport(r, "Bob Builder <bob@corp.example>", "corp.example"),
      "Subject: Site photos from today",
      "Thread-Topic: Site photos from today",
      "X-MS-Has-Attach: yes",
    ],
    multipart("related", "b2_rel", [
      multipart("alternative", "b2_alt", [
        leaf(
          [
            'Content-Type: text/plain; charset="us-ascii"',
            "Content-Transfer-Encoding: quoted-printable",
          ],
          qp(plainOf(r, 6))
        ),
        leaf(
          [
            'Content-Type: text/html; charset="us-ascii"',
            "Content-Transfer-Encoding: quoted-printable",
          ],
          qp(html)
        ),
      ]),
      ...cids.map((cid, i) =>
        leaf(
          [
            `Content-Type: image/png; name="image00${i}.png"`,
            `Content-Description: image00${i}.png`,
            `Content-Disposition: inline; filename="image00${i}.png"; size=153600`,
            `Content-ID: <${cid}>`,
            "Content-Transfer-Encoding: base64",
          ],
          base64(`\u0089PNG\r\n\u001A\n${randomBinary(r, 150 * 1024)}`)
        )
      ),
    ])
  );
};

const withAttachment = (
  name: string,
  bytes: number,
  seed: number
): CorpusMessage => {
  const r = prng(seed);
  return message(
    name,
    [
      ...transport(r, "Carol Accountant <carol@firm.example>", "firm.example"),
      `Subject: ${encodedWord("Annual report – final version attached")}`,
    ],
    multipart("mixed", `b${seed}_mixed`, [
      multipart("alternative", `b${seed}_alt`, [
        leaf(["Content-Type: text/plain; charset=utf-8"], plainOf(r, 3)),
        leaf(
          [
            "Content-Type: text/html; charset=utf-8",
            "Content-Transfer-Encoding: quoted-printable",
          ],
          qp(
            utf8(`<div dir="ltr">${paragraph(r)}<br><br>${paragraph(r)}</div>`)
          )
        ),
      ]),
      leaf(
        [
          'Content-Type: application/pdf; name="Annual Report 2026.pdf"',
          'Content-Disposition: attachment; filename="Annual Report 2026.pdf"',
          "Content-Transfer-Encoding: base64",
        ],
        base64(`%PDF-1.7\n${randomBinary(r, bytes)}`)
      ),
    ])
  );
};

const quotedThread = (): CorpusMessage => {
  const r = prng(6);
  const refs = Array.from(
    { length: 20 },
    (_, i) => `<thread-${i}.${Math.floor(r() * 1e9)}@corp.example>`
  );
  let text = "";
  let html = "";
  for (let depth = 12; depth >= 0; depth -= 1) {
    const prefix = "> ".repeat(depth);
    const said = plainOf(r, 3);
    text = `${said
      .split(CRLF)
      .map((l) => `${prefix}${l}`)
      .join(
        CRLF
      )}${CRLF}${prefix}${CRLF}${prefix}On Mon, 12 Oct 2026 at 10:${depth}0, Person ${depth} <p${depth}@corp.example> wrote:${CRLF}${text}`;
    html = `<div dir="ltr">${paragraph(r)}<br>${paragraph(r)}</div><br><div class="gmail_quote"><div dir="ltr" class="gmail_attr">On Mon, 12 Oct 2026 at 10:${depth}0, Person ${depth} &lt;<a href="mailto:p${depth}@corp.example">p${depth}@corp.example</a>&gt; wrote:<br></div><blockquote class="gmail_quote" style="margin:0px 0px 0px 0.8ex;border-left:1px solid rgb(204,204,204);padding-left:1ex">${html}</blockquote></div>`;
  }
  return message(
    "thread-reply-quoted",
    [
      ...transport(r, "Dave Lead <dave@corp.example>", "corp.example"),
      "Subject: Re: Re: Re: Re: [project] Q4 planning: open questions",
      `In-Reply-To: ${refs.at(-1)}`,
      `References: ${refs.join(`${CRLF} `)}`,
      `Cc: ${Array.from({ length: 8 }, (_, i) => `Person ${i} <p${i}@corp.example>`).join(`,${CRLF} `)}`,
    ],
    multipart("alternative", "b6_alt", [
      leaf(
        [
          'Content-Type: text/plain; charset="UTF-8"',
          "Content-Transfer-Encoding: quoted-printable",
        ],
        qp(utf8(text))
      ),
      leaf(
        [
          'Content-Type: text/html; charset="UTF-8"',
          "Content-Transfer-Encoding: quoted-printable",
        ],
        qp(utf8(html))
      ),
    ])
  );
};

const cyrillic = (): CorpusMessage => {
  const r = prng(7);
  const text = Array.from({ length: 30 }, () =>
    wrap(paragraph(r, CYRILLIC))
  ).join(`${CRLF}${CRLF}`);
  return message(
    "windows-1251",
    [
      ...transport(
        r,
        `${encodedWord("Иван Петров", "windows-1251")} <ivan@firma.example>`,
        "firma.example"
      ),
      `Subject: ${encodedWord("Счет на оплату и договор поставки", "windows-1251")}`,
      "Content-Type: text/plain; charset=windows-1251",
      "Content-Transfer-Encoding: 8bit",
    ],
    `${CRLF}${legacy(text, "windows-1251")}${CRLF}`
  );
};

const shiftJis = (): CorpusMessage => {
  const r = prng(8);
  const html = `<html><head><meta http-equiv="Content-Type" content="text/html; charset=Shift_JIS"></head><body>${Array.from({ length: 60 }, () => `<p>${Array.from({ length: 12 }, () => pick(r, JAPANESE)).join("、")}。</p>`).join("")}</body></html>`;
  const text = Array.from(
    { length: 60 },
    () => `${Array.from({ length: 12 }, () => pick(r, JAPANESE)).join("、")}。`
  ).join(CRLF);
  return message(
    "shift_jis",
    [
      ...transport(
        r,
        `${encodedWord("山田太郎", "shift_jis")} <yamada@kaisha.example>`,
        "kaisha.example"
      ),
      `Subject: ${encodedWord("会議資料の送付について", "shift_jis")}`,
    ],
    multipart("alternative", "b8_alt", [
      leaf(
        [
          "Content-Type: text/plain; charset=Shift_JIS",
          "Content-Transfer-Encoding: base64",
        ],
        base64(legacy(text, "shift_jis"))
      ),
      leaf(
        [
          "Content-Type: text/html; charset=Shift_JIS",
          "Content-Transfer-Encoding: base64",
        ],
        base64(legacy(html, "shift_jis"))
      ),
    ])
  );
};

const manyRecipients = (): CorpusMessage => {
  const r = prng(9);
  const list = (n: number, tag: string) =>
    Array.from(
      { length: n },
      (_, i) =>
        `${i % 5 === 0 ? encodedWord(`Ünïcödé ${tag}${i}`) : `"Member ${tag}${i}, Team"`} <member.${tag}${i}@lists.example>`
    ).join(`,${CRLF} `);
  return message(
    "many-recipients",
    [
      ...transport(r, "Announcements <announce@org.example>", "org.example"),
      "Subject: All-hands moved to Friday",
      `To: ${list(150, "t")}`,
      `Cc: ${list(150, "c")}`,
      "Content-Type: text/plain; charset=utf-8",
    ],
    `${CRLF}${plainOf(r, 4)}${CRLF}`
  );
};

/** Every message, smallest first; the two big attachments are 10 MiB and near the 25 MiB limit. */
export const corpus = (): CorpusMessage[] => [
  plainSmall(),
  newsletter(),
  inlineImages(),
  quotedThread(),
  cyrillic(),
  shiftJis(),
  manyRecipients(),
  withAttachment("attachment-10mb", 10 * 1024 * 1024, 4),
  withAttachment("attachment-25mb", 17_800_000, 5),
];
