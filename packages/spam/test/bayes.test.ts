import { describe, expect, it } from "vitest";

import {
  BODY_TOKEN_BYTES,
  bayesSignal,
  createMemoryTokenStore,
  MAX_TOKENS_PER_DOCUMENT,
  spamProbability,
  tokenize,
  train,
  untrain,
} from "../src/index";
import { hamMessage, spamMessage } from "./corpus";
import { addr, record } from "./helpers";

const trainCorpus = (
  store: ReturnType<typeof createMemoryTokenStore>,
  spam: number,
  ham: number
) => {
  for (let i = 0; i < spam; i += 1) {
    train(store, "spam", spamMessage(i));
  }
  for (let i = 0; i < ham; i += 1) {
    train(store, "ham", hamMessage(i));
  }
};

const doc = (prefix: string) =>
  record({
    from: [],
    ftsText: Array.from({ length: 30 }, (_, i) => `${prefix}${i}`).join(" "),
    subject: null,
  });

const bodyTokens = (text: string): string[] =>
  tokenize({ from: [], ftsText: text, replyTo: [], subject: null });

describe("tokenize", () => {
  it("prefixes lowercased words and address parts by field, once each", () => {
    const tokens = tokenize({
      from: [addr("Alice.B@Mail.Example.COM")],
      ftsText: "Hello hello WORLD a it's",
      replyTo: [addr("x@reply.example")],
      subject: "Big Sale",
    });
    expect(tokens).toEqual([
      "from:alice.b",
      "from@mail.example.com",
      "replyto:x",
      "replyto@reply.example",
      "subject:big",
      "subject:sale",
      "body:hello",
      "body:world",
      "body:it's",
    ]);
  });

  it("keeps Hindi words whole, vowel signs and viramas included", () => {
    const tokens = bodyTokens("नमस्ते दुनिया, यह एक परीक्षण संदेश है");
    expect(tokens).toEqual(
      expect.arrayContaining([
        "body:नमस्ते",
        "body:दुनिया",
        "body:परीक्षण",
        "body:संदेश",
      ])
    );
    expect(tokens.length).toBeGreaterThanOrEqual(5);
  });

  it("splits Japanese into bigrams", () => {
    const tokens = bodyTokens("東京で会議があります。カード番号を確認");
    expect(tokens).toEqual(
      expect.arrayContaining([
        "body:東京",
        "body:京で",
        "body:会議",
        "body:カー",
        "body:ード",
      ])
    );
    expect(tokens.length).toBeGreaterThan(10);
  });

  it("splits Korean and Thai runs into bigrams and keeps Latin words apart", () => {
    const korean = bodyTokens("안녕하세요 회의가 있습니다 invoice");
    expect(korean).toEqual(
      expect.arrayContaining([
        "body:안녕",
        "body:하세",
        "body:회의",
        "body:invoice",
      ])
    );
    expect(korean.length).toBeGreaterThan(6);
    const thai = bodyTokens("ยืนยันบัญชี");
    expect(thai.length).toBeGreaterThan(3);
    expect(bodyTokens("中")).toEqual(["body:中"]);
    expect(bodyTokens("ab東京cd")).toEqual(["body:ab", "body:東京", "body:cd"]);
  });

  it("reads only the first 64 KB of the body", () => {
    const filler = "é".repeat(BODY_TOKEN_BYTES / 2 - 10);
    const tokens = tokenize({
      from: [],
      ftsText: `${filler} early ${"x".repeat(BODY_TOKEN_BYTES)} late`,
      replyTo: [],
      subject: null,
    });
    expect(tokens).toContain("body:early");
    expect(tokens).not.toContain("body:late");
  });

  it("keeps at most MAX_TOKENS_PER_DOCUMENT tokens, subject first", () => {
    const body = Array.from({ length: 5000 }, (_, i) => `w${i}`).join(" ");
    const tokens = tokenize({
      from: [],
      ftsText: body,
      replyTo: [],
      subject: "keep",
    });
    expect(tokens).toHaveLength(MAX_TOKENS_PER_DOCUMENT);
    expect(tokens[0]).toBe("subject:keep");
  });
});

describe("naive Bayes model", () => {
  it("stays silent until 20 spam and 20 ham documents", () => {
    const store = createMemoryTokenStore();
    trainCorpus(store, 20, 19);
    expect(bayesSignal(spamMessage(99), store).points).toBe(0);
    train(store, "ham", hamMessage(19));
    expect(bayesSignal(spamMessage(99), store).points).toBeGreaterThan(2);
    expect(bayesSignal(hamMessage(99), store).points).toBeLessThan(-2);
  });

  it("stays within -3..+3 and is 0 for unknown tokens with balanced totals", () => {
    const store = createMemoryTokenStore();
    trainCorpus(store, 30, 30);
    for (const message of [spamMessage(1), hamMessage(1)]) {
      const { points } = bayesSignal(message, store);
      expect(Math.abs(points)).toBeLessThanOrEqual(3);
    }
    expect(spamProbability(["body:never-seen"], store)).toBeCloseTo(0.5);
    expect(
      bayesSignal(
        record({ from: [], ftsText: "never-seen", subject: null }),
        store
      ).points
    ).toBe(0);
  });

  it("untrain reverses train", () => {
    const store = createMemoryTokenStore();
    trainCorpus(store, 20, 20);
    const before = store.counts(tokenize(spamMessage(3)));
    const extra = record({ ftsText: "lottery unique-token-xyz", subject: "x" });
    const trained = train(store, "spam", extra);
    expect(trained.touched).toEqual(tokenize(extra));
    expect(store.totals()).toEqual({ hamDocs: 20, spamDocs: 21 });
    untrain(store, "spam", extra);
    expect(store.totals()).toEqual({ hamDocs: 20, spamDocs: 20 });
    expect(store.counts(["body:unique-token-xyz"]).size).toBe(0);
    expect(store.counts(tokenize(spamMessage(3)))).toEqual(before);
  });

  it("a move the other way untrains then retrains", () => {
    const store = createMemoryTokenStore();
    const message = spamMessage(1);
    train(store, "spam", message);
    untrain(store, "spam", message);
    train(store, "ham", message);
    expect(store.totals()).toEqual({ hamDocs: 1, spamDocs: 0 });
    expect(store.counts(["body:lottery"]).get("body:lottery")?.spam ?? 0).toBe(
      0
    );
  });

  it("the store keeps at most its cap, evicting the least recently updated", () => {
    const store = createMemoryTokenStore(50);
    train(store, "spam", doc("old"));
    train(store, "ham", doc("new"));
    expect(store.size).toBe(50);
    expect(store.counts(["body:new0", "body:new29"]).size).toBe(2);
    expect(store.counts(["body:old0"]).size).toBe(0);
    expect(store.counts(["body:old29"]).size).toBe(1);
    // Updating an old token protects it from the next eviction.
    train(store, "spam", record({ from: [], ftsText: "old29", subject: null }));
    train(store, "ham", doc("newer"));
    expect(store.counts(["body:old29"]).size).toBe(1);
    expect(store.size).toBe(50);
  });
});
