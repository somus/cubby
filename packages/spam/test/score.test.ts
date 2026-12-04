import type { MailLink } from "@cubby/model";
import { describe, expect, it } from "vitest";

import {
  bandOf,
  createMemoryTokenStore,
  dqsLinkTargets,
  dqsTargets,
  meterBayes,
  score,
  train,
} from "../src/index";
import type { BayesMeter, ScoreContext } from "../src/index";
import { hamMessage, spamMessage } from "./corpus";
import { addr, contactsOf, part, passingAuth, record } from "./helpers";

const ctx = (overrides: Partial<ScoreContext> = {}): ScoreContext => ({
  bayes: null,
  contacts: contactsOf(),
  ownDomains: ["ours.example.org"],
  ...overrides,
});

/** How many times scoring a message tokenizes it. */
const tokenizeCalls = (bayes: ScoreContext["bayes"]): number => {
  const counter: BayesMeter = { scriptScans: 0, tokenizeCalls: 0 };
  meterBayes(counter);
  try {
    score(spamMessage(500), ctx({ bayes }));
  } finally {
    meterBayes(null);
  }
  return counter.tokenizeCalls;
};

const urls = (links: MailLink[] = []) =>
  score(record({ links }), ctx()).breakdown.find((b) => b.signal === "urls");

describe("bands", () => {
  it("uses 6 and 3.5 by default", () => {
    expect(bandOf(6)).toBe("spam");
    expect(bandOf(5.99)).toBe("suspicious");
    expect(bandOf(3.5)).toBe("suspicious");
    expect(bandOf(3.49)).toBe("clean");
  });

  it("takes overridden thresholds", () => {
    expect(bandOf(5, { spam: 5, suspicious: 2 })).toBe("spam");
    expect(bandOf(2, { spam: 5, suspicious: 2 })).toBe("suspicious");
  });
});

describe("score", () => {
  it("scores a clean message 0 with no keywords and a full breakdown", () => {
    const result = score(record(), ctx());
    expect(result).toMatchObject({
      band: "clean",
      isSpam: false,
      keywords: [],
      score: 0,
    });
    expect(result.breakdown.map((b) => b.signal)).toEqual([
      "authentication",
      "relationship",
      "lookalike",
      "urls",
      "attachments",
      "headers",
      "bayes",
      "dqs",
      "cfSpamScore",
    ]);
  });

  it("marks suspicious mail with $suspicious", () => {
    const result = score(
      record({ auth: passingAuth({ dmarc: "fail" }) }),
      ctx()
    );
    expect(result).toMatchObject({
      band: "suspicious",
      keywords: ["$suspicious"],
      score: 4,
    });
  });

  it("marks spam with $junk and clamps to 10", () => {
    const result = score(
      record({
        attachmentNames: ["setup.exe"],
        auth: passingAuth({ dmarc: "fail" }),
        from: [addr("security@pаypal.com")],
        ftsText: "Verify at http://203.0.113.5/login",
        messageId: [],
        sentAt: null,
      }),
      ctx({
        dqs: [{ domain: "xn--pypal-4ve.com", result: "listed" }],
        ownDomains: ["paypal.com"],
      })
    );
    expect(result).toMatchObject({
      band: "spam",
      isSpam: true,
      keywords: ["$junk"],
      score: 10,
    });
  });

  it("clamps negative sums to 0", () => {
    const result = score(
      record({ auth: passingAuth({ dkimDomains: ["sender.example.com"] }) }),
      ctx({ contacts: contactsOf(["alice@sender.example.com"]) })
    );
    expect(
      result.breakdown.find((b) => b.signal === "relationship")?.points
    ).toBe(-4);
    expect(result.score).toBe(0);
  });

  it("keeps the score fractional", () => {
    const result = score(
      record({ auth: passingAuth({ dmarc: "fail" }), messageId: [] }),
      ctx()
    );
    expect(result.score).toBe(4.5);
    expect(score(record({ messageId: [] }), ctx()).score).toBe(0.5);
  });

  it("reads link-text mismatches from the record's links", () => {
    const message = record({
      links: [
        {
          href: "https://collect.example.net/",
          text: "www.mybank.example.com",
        },
      ],
    });
    expect(
      score(message, ctx()).breakdown.find((b) => b.signal === "urls")?.points
    ).toBe(1);
  });

  it("applies weight and threshold overrides", () => {
    const message = record({ auth: passingAuth({ dmarc: "fail" }) });
    expect(score(message, ctx({ weights: { authFail: 6 } })).band).toBe("spam");
    expect(score(message, ctx({ thresholds: { suspicious: 5 } })).band).toBe(
      "clean"
    );
    expect(score(message, ctx({ thresholds: { spam: 4 } })).keywords).toEqual([
      "$junk",
    ]);
  });

  it("reads attachments from the body structure", () => {
    const message = record({
      attachmentParts: ["2"],
      bodyStructure: part({
        partId: null,
        subParts: [
          part({ partId: "1" }),
          part({ name: null, partId: "2", type: "application/x-msdownload" }),
        ],
        type: "multipart/mixed",
      }),
    });
    expect(
      score(message, ctx()).breakdown.find((b) => b.signal === "attachments")
        ?.points
    ).toBe(3);
  });

  it("uses the record's links for link-text checks", () => {
    expect(urls()?.points).toBe(0);
    expect(
      urls([
        {
          href: "https://collect.example.net/",
          text: "https://www.mybank.example.com/",
        },
      ])?.points
    ).toBe(1);
  });

  it("flips a verdict once the Bayes model has 20 spam and 20 ham", () => {
    const store = createMemoryTokenStore();
    // DMARC fail alone is suspicious (4); Bayes pushes it over 6 once it speaks.
    const message = record({
      ...spamMessage(500),
      auth: passingAuth({ dmarc: "fail" }),
    });
    for (let i = 0; i < 20; i += 1) {
      train(store, "spam", spamMessage(i));
      train(store, "ham", hamMessage(i));
      if (i < 19) {
        expect(score(message, ctx({ bayes: store })).band).toBe("suspicious");
      }
    }
    const after = score(message, ctx({ bayes: store }));
    expect(after.band).toBe("spam");
    expect(
      after.breakdown.find((b) => b.signal === "bayes")?.points
    ).toBeGreaterThan(2);
  });

  it("tokenizes the message only once the model is ready", () => {
    const store = createMemoryTokenStore();
    expect(tokenizeCalls(null)).toBe(0);
    for (let i = 0; i < 20; i += 1) {
      train(store, "spam", spamMessage(i));
      train(store, "ham", hamMessage(i));
      expect(tokenizeCalls(store)).toBe(i < 19 ? 0 : 1);
    }
  });
});

describe("dqsTargets", () => {
  it("returns the sender domain then up to 5 distinct URL domains", () => {
    const text = [
      "https://a.oneshop.com/",
      "https://b.oneshop.com/",
      "http://198.51.100.1/",
      "https://www.sender.example.com/",
      ...["two", "three", "four", "five", "six", "seven"].map(
        (n) => `https://www.${n}shop.com/`
      ),
    ].join(" ");
    expect(
      dqsTargets(
        record({ from: [addr("x@mail.sender.example.com")], ftsText: text })
      )
    ).toEqual([
      "example.com",
      "oneshop.com",
      "twoshop.com",
      "threeshop.com",
      "fourshop.com",
      "fiveshop.com",
    ]);
  });

  it("falls back to the envelope sender and uses ASCII names", () => {
    expect(
      dqsTargets(
        record({
          envelopeFrom: "b@bücher.de",
          from: [],
          ftsText: "",
          links: [{ href: "https://pаypal.com/", text: "x" }],
        })
      )
    ).toEqual(["xn--bcher-kva.de", "xn--pypal-4ve.com"]);
  });

  it("looks up only link domains for an outgoing message", () => {
    expect(
      dqsLinkTargets(
        record({
          from: [addr("me@ours.example.org")],
          ftsText: "https://ours.example.org/a https://shop.example.net/b",
        })
      )
    ).toEqual(["example.org", "example.net"]);
  });
});

describe("integration over a synthetic set", () => {
  it("separates trained ham and spam, with contacts and auth helping", () => {
    const store = createMemoryTokenStore();
    for (let i = 0; i < 25; i += 1) {
      train(store, "spam", spamMessage(i));
      train(store, "ham", hamMessage(i));
    }
    const context = ctx({
      bayes: store,
      contacts: contactsOf([], ["work.example.com"]),
    });
    const spam = Array.from({ length: 10 }, (_, i) =>
      record({
        ...spamMessage(100 + i),
        ftsText: `${spamMessage(100 + i).ftsText} http://203.0.113.${i}/claim`,
        messageId: [],
      })
    );
    const ham = Array.from({ length: 10 }, (_, i) =>
      record({
        ...hamMessage(100 + i),
        auth: passingAuth({ dkimDomains: ["work.example.com"] }),
      })
    );
    for (const message of spam) {
      const result = score(message, context);
      expect(result.band, JSON.stringify(result.breakdown)).not.toBe("clean");
      expect(result.score).toBeGreaterThanOrEqual(3.5);
    }
    for (const message of ham) {
      expect(score(message, context)).toMatchObject({
        band: "clean",
        score: 0,
      });
    }
  });
});
