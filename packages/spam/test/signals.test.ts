import type { MailLink } from "@cubby/model";
import { describe, expect, it } from "vitest";

import {
  attachmentsSignal,
  authenticationSignal,
  cfSpamScoreSignal,
  DEFAULT_WEIGHTS,
  dqsSignal,
  extractLinks,
  FREE_MAIL_DOMAINS,
  headersSignal,
  lookalikeSignal,
  relationshipSignal,
  urlsSignal,
} from "../src/index";
import { addr, contactsOf, passingAuth, record } from "./helpers";

const links = (text: string, extracted: MailLink[] = []) =>
  extractLinks({ links: extracted, text });

const many = (n: number) =>
  Array.from({ length: n }, (_, i) => `https://d${i}.example${i}.com/`).join(
    " "
  );

describe("authentication", () => {
  it("adds 4 for DMARC fail", () => {
    const r = authenticationSignal(passingAuth({ dmarc: "fail" }), "x.example");
    expect(r).toEqual({ points: 4, reason: "DMARC fail" });
  });

  it("adds 4 when SPF and DKIM both fail, but not for one of them", () => {
    expect(
      authenticationSignal(
        passingAuth({
          dkim: "fail",
          dkimDomains: [],
          dmarc: "none",
          spf: "fail",
        }),
        "x.example"
      ).points
    ).toBe(4);
    expect(
      authenticationSignal(
        passingAuth({
          dkim: "fail",
          dkimDomains: [],
          dmarc: "none",
          spf: "pass",
        }),
        "x.example"
      ).points
    ).toBe(0);
  });

  it("subtracts 1 for a DKIM pass aligned with the From domain (relaxed)", () => {
    const auth = passingAuth({ dkimDomains: ["mail.sender.example.com"] });
    expect(authenticationSignal(auth, "sender.example.com").points).toBe(-1);
    expect(authenticationSignal(auth, "other.example.net").points).toBe(0);
  });

  it("is silent without a trusted summary and honours overrides", () => {
    expect(authenticationSignal(null, "x.example").points).toBe(0);
    expect(
      authenticationSignal(passingAuth({ dmarc: "fail" }), null, {
        ...DEFAULT_WEIGHTS,
        authFail: 7,
      }).points
    ).toBe(7);
  });
});

describe("relationship", () => {
  const contacts = contactsOf(
    ["carol@friends.example.com"],
    ["partner.example.org"]
  );

  it("subtracts 4 for a contact address or a contact domain", () => {
    expect(
      relationshipSignal("Carol@Friends.example.com", contacts).points
    ).toBe(-4);
    expect(
      relationshipSignal("dave@friends.example.com", contacts).points
    ).toBe(-4);
    expect(relationshipSignal("eve@partner.example.org", contacts).points).toBe(
      -4
    );
  });

  it("skips free-mail domains at domain level but keeps exact addresses", () => {
    const freeMail = contactsOf(["friend@gmail.com"]);
    expect(FREE_MAIL_DOMAINS.has("gmail.com")).toBe(true);
    expect(relationshipSignal("stranger@gmail.com", freeMail).points).toBe(0);
    expect(relationshipSignal("Friend@Gmail.com", freeMail).points).toBe(-4);
  });

  it("is silent for strangers and without a From", () => {
    expect(relationshipSignal("mallory@else.example.net", contacts)).toEqual({
      points: 0,
      reason: null,
    });
    expect(relationshipSignal(null, contacts).points).toBe(0);
  });
});

describe("lookalike", () => {
  const known = ["paypal.com", "ours.example.org"];

  it("adds 4 for a Cyrillic homoglyph of a known domain", () => {
    expect(lookalikeSignal("pаypal.com", known).points).toBe(4);
    expect(lookalikeSignal("xn--pypal-4ve.com", known).points).toBe(4);
  });

  it("matches digit swaps and look-alikes on a subdomain", () => {
    expect(lookalikeSignal("paypa1.com", known).points).toBe(4);
    expect(lookalikeSignal("secure.paypa1.com", known).points).toBe(4);
    expect(lookalikeSignal("ours.exarnple.org", known).points).toBe(4);
  });

  it("does not fire on the domain itself, its subdomains or unrelated names", () => {
    expect(lookalikeSignal("paypal.com", known).points).toBe(0);
    expect(lookalikeSignal("mail.paypal.com", known).points).toBe(0);
    expect(lookalikeSignal("example.net", known).points).toBe(0);
    expect(lookalikeSignal(null, known).points).toBe(0);
  });

  it("treats full-width forms as the domain itself, not a look-alike", () => {
    expect(lookalikeSignal("ｐａｙｐａｌ。ｃｏｍ", known).points).toBe(0);
    expect(lookalikeSignal("ｐａｙｐａ１。ｃｏｍ", known).points).toBe(4);
  });

  it("reads the known domains once and finds a match among thousands", () => {
    let reads = 0;
    const brands = Array.from({ length: 3000 }, (_, i) => `brand${i}.com`);
    const knownOnce: Iterable<string> = {
      *[Symbol.iterator]() {
        reads += 1;
        yield* brands;
      },
    };
    expect(lookalikeSignal("unrelated.org", knownOnce).points).toBe(0);
    expect(lookalikeSignal("bran\u0501999.com", knownOnce).points).toBe(4);
    expect(reads).toBe(2);
  });

  it("does not fire when the From domain is itself known", () => {
    expect(lookalikeSignal("paypa1.com", [...known, "paypa1.com"]).points).toBe(
      0
    );
  });
});

describe("urls", () => {
  it("is silent for ordinary links", () => {
    expect(urlsSignal(links("see https://www.example.com/a")).points).toBe(0);
    expect(
      urlsSignal(
        links("", [
          { href: "https://www.example.com/x", text: "www.example.com/x" },
        ])
      ).points
    ).toBe(0);
  });

  it("adds 1 for link text naming another domain", () => {
    const r = urlsSignal(
      links("", [
        { href: "https://evil.example.net/", text: "https://www.paypal.com/" },
      ])
    );
    expect(r.points).toBe(1);
    expect(r.reason).toContain("link text");
  });

  it("ignores a domain merely mentioned in link text", () => {
    expect(
      urlsSignal(
        links("", [
          {
            href: "https://news.example.net/",
            text: "Our partner example.com wrote",
          },
        ])
      ).points
    ).toBe(0);
  });

  it("adds 1 for a raw-IP link and 1 for an unregistrable domain", () => {
    expect(urlsSignal(links("http://203.0.113.9/login")).points).toBe(1);
    expect(urlsSignal(links("http://pay.invalidtld/")).points).toBe(1);
  });

  it("adds 1 for more than 20 distinct link domains", () => {
    expect(urlsSignal(links(many(20))).points).toBe(0);
    expect(urlsSignal(links(many(21))).points).toBe(1);
  });

  it("caps at 3", () => {
    const extracted = [
      { href: "http://203.0.113.9/", text: "https://bank.example.com" },
      { href: "http://x.invalidtld/", text: "a" },
    ];
    const r = urlsSignal(links("", extracted), {
      ...DEFAULT_WEIGHTS,
      urlPerFinding: 2,
    });
    expect(r.points).toBe(3);
  });
});

describe("attachments", () => {
  it("adds 3 for an executable extension, even disguised", () => {
    expect(
      attachmentsSignal([
        { name: "invoice.pdf.exe", type: "application/octet-stream" },
      ]).points
    ).toBe(3);
    expect(attachmentsSignal([{ name: "run.JS. ", type: "" }]).points).toBe(3);
    expect(attachmentsSignal([{ name: "install.sh", type: "" }]).points).toBe(
      3
    );
  });

  it("adds 3 for a declared executable type without a name", () => {
    expect(
      attachmentsSignal([{ name: null, type: "application/x-msdownload" }])
        .points
    ).toBe(3);
  });

  it("adds 3 for an archive listing an executable", () => {
    expect(
      attachmentsSignal(
        [{ name: "docs.zip", type: "application/zip" }],
        ["docs/readme.txt", "docs/setup.scr"]
      ).points
    ).toBe(3);
  });

  it("is silent for documents, images and plain archives", () => {
    expect(
      attachmentsSignal(
        [
          { name: "report.pdf", type: "application/pdf" },
          { name: "photo.jpg", type: "image/jpeg" },
          { name: "docs.zip", type: "application/zip" },
        ],
        ["a.txt"]
      ).points
    ).toBe(0);
  });
});

describe("header anomalies", () => {
  it("is silent for a well-formed message", () => {
    expect(headersSignal(record()).points).toBe(0);
  });

  it("adds 0.5 per anomaly", () => {
    expect(headersSignal(record({ messageId: [] })).points).toBe(0.5);
    expect(headersSignal(record({ messageId: [], sentAt: null })).points).toBe(
      1
    );
    expect(
      headersSignal(record({ replyTo: [addr("pay@collect.example.net")] }))
        .points
    ).toBe(0.5);
    expect(
      headersSignal(
        record({ replyTo: [addr("help@support.sender.example.com")] })
      ).points
    ).toBe(0);
  });

  it("counts an unparseable From and Precedence: bulk without List-Id", () => {
    expect(headersSignal(record({ from: [] })).points).toBe(0.5);
    expect(headersSignal(record({ unreadParts: 1 }))).toEqual({
      points: 0.5,
      reason: "body part that could not be read",
    });
    expect(headersSignal(record({ headerTruncated: true }))).toEqual({
      points: 0.5,
      reason: "header over the parser's budget",
    });
    expect(
      headersSignal(record({ from: [addr("not an address")] })).points
    ).toBe(0.5);
    const bulk = record({
      headerBlock: `${record().headerBlock}\r\nPrecedence:\r\n bulk`,
    });
    expect(headersSignal(bulk).reason).toBe("Precedence: bulk without List-Id");
    const list = record({
      headerBlock: `${bulk.headerBlock}\r\nList-Id: <news.example.com>`,
    });
    expect(headersSignal(list).points).toBe(0);
  });

  it("caps at 2", () => {
    const r = headersSignal(
      record({
        from: [],
        headerBlock: "Precedence: bulk",
        messageId: [],
        sentAt: null,
      })
    );
    expect(r.points).toBe(2);
    expect(
      headersSignal(record({ from: [], messageId: [], sentAt: null }), {
        ...DEFAULT_WEIGHTS,
        headerAnomaly: 1,
      }).points
    ).toBe(2);
  });
});

describe("dqs", () => {
  it("adds 3 once for any listed domain and ignores unknown answers", () => {
    expect(
      dqsSignal([
        { domain: "a.example", result: "unknown" },
        { domain: "b.example", result: "listed" },
        { domain: "c.example", result: "listed" },
      ])
    ).toEqual({ points: 3, reason: "Spamhaus lists b.example" });
    expect(dqsSignal([{ domain: "a.example", result: "unknown" }]).points).toBe(
      0
    );
    expect(dqsSignal([]).points).toBe(0);
  });
});

describe("X-CF-SpamH-Score", () => {
  it("is off by default", () => {
    expect(cfSpamScoreSignal(passingAuth({ cfSpamScore: 5 })).points).toBe(0);
  });

  it("adds a point per point above 2 when enabled", () => {
    const weights = { ...DEFAULT_WEIGHTS, cfSpamPerPoint: 1 };
    expect(
      cfSpamScoreSignal(passingAuth({ cfSpamScore: 5 }), weights).points
    ).toBe(3);
    expect(
      cfSpamScoreSignal(passingAuth({ cfSpamScore: 2 }), weights).points
    ).toBe(0);
    expect(
      cfSpamScoreSignal(passingAuth({ cfSpamScore: null }), weights).points
    ).toBe(0);
    expect(cfSpamScoreSignal(null, weights).points).toBe(0);
  });
});
