// Tokens are the stored keys of the Bayes model (`bayes_tokens`), so their exact sequence is
// pinned: a change here strands every trained count. Each case also pins how many words the
// unsegmented-script pass searched, which is 0 for a text with none of those scripts.
import * as fc from "fast-check";
import { describe, expect, it } from "vitest";

import { meterBayes, segmentedWords, tokenize, words } from "../src/bayes";
import type { BayesInput, BayesMeter } from "../src/bayes";
import { addr } from "./helpers";

const GOLDEN: {
  name: string;
  input: BayesInput;
  scriptScans: number;
  tokens: string[];
}[] = [
  {
    input: {
      from: [addr("Alice.B@Mail.Example.COM")],
      ftsText:
        "Hello team,\nThe Q3 report is attached. Don't forget: it's due Friday.\n" +
        "a I x-ray co-op rock'n'roll __init__ foo_bar --flag 'quoted' -dash- trailing- -leading\n" +
        "supercalifragilisticexpialidocious pneumonoultramicroscopicsilicovolcanoconiosis " +
        "abcdefghijklmnopqrstuvwxyzabcdef abcdefghijklmnopqrstuvwxyzabcdefg hello HELLO Hello",
      replyTo: [addr("billing+q3@reply.example")],
      subject: "Re: Quarterly report (Q3) - ACTION REQUIRED!!",
    },
    name: "ASCII English",
    scriptScans: 0,
    tokens: [
      "from:alice.b",
      "from@mail.example.com",
      "replyto:billing+q3",
      "replyto@reply.example",
      "subject:re",
      "subject:quarterly",
      "subject:report",
      "subject:q3",
      "subject:action",
      "subject:required",
      "body:hello",
      "body:team",
      "body:the",
      "body:q3",
      "body:report",
      "body:is",
      "body:attached",
      "body:don't",
      "body:forget",
      "body:it's",
      "body:due",
      "body:friday",
      "body:x-ray",
      "body:co-op",
      "body:rock'n'roll",
      "body:init",
      "body:foo_bar",
      "body:flag",
      "body:quoted",
      "body:dash",
      "body:trailing",
      "body:leading",
      "body:abcdefghijklmnopqrstuvwxyzabcdef",
    ],
  },
  {
    input: {
      from: [addr("josé@café.example")],
      ftsText:
        "Naïve façade, São Paulo, Ångström, Øresund, Łódź, Dvořák, ŞEHİR İstanbul, " +
        "STRASSE Straße, ǅungla ǄUNGLA, ﬁnance, été (combining), Ελληνικά ΟΔΥΣΣΕΥΣ",
      replyTo: [],
      subject: "Crème brûlée à Zürich",
    },
    name: "Latin with diacritics",
    scriptScans: 0,
    tokens: [
      "from:josé",
      "from@xn--caf-dma.example",
      "subject:crème",
      "subject:brûlée",
      "subject:zürich",
      "body:naïve",
      "body:façade",
      "body:são",
      "body:paulo",
      "body:ångström",
      "body:øresund",
      "body:łódź",
      "body:dvořák",
      "body:şehi̇r",
      "body:i̇stanbul",
      "body:strasse",
      "body:straße",
      "body:ǆungla",
      "body:ﬁnance",
      "body:été",
      "body:combining",
      "body:ελληνικά",
      "body:οδυσσευς",
    ],
  },
  {
    input: {
      from: [addr("support@bank.example.ru")],
      ftsText:
        "Здравствуйте! Ваш заказ №12345 отправлен. Перейдите по ссылке, чтобы " +
        "подтвердить учётную запись. Ёлка ЁЖИК ёж, Україна, Їжак, Ґанок, Беларусь Ў.",
      replyTo: [],
      subject: "ПОДТВЕРДИТЕ учётную запись",
    },
    name: "Cyrillic",
    scriptScans: 0,
    tokens: [
      "from:support",
      "from@bank.example.ru",
      "subject:подтвердите",
      "subject:учётную",
      "subject:запись",
      "body:здравствуйте",
      "body:ваш",
      "body:заказ",
      "body:12345",
      "body:отправлен",
      "body:перейдите",
      "body:по",
      "body:ссылке",
      "body:чтобы",
      "body:подтвердить",
      "body:учётную",
      "body:запись",
      "body:ёлка",
      "body:ёжик",
      "body:ёж",
      "body:україна",
      "body:їжак",
      "body:ґанок",
      "body:беларусь",
    ],
  },
  {
    input: {
      from: [addr("noreply@shop.example.jp")],
      ftsText:
        "您的账户已被暂停，请立即验证。東京で会議があります。カード番号を確認してください。" +
        "ラーメン ｶﾀｶﾅ 안녕하세요 고객님, 계정이 잠겼습니다. 中 ab東京cd 一二三四五",
      replyTo: [],
      subject: "【重要】アカウント確認のお願い",
    },
    name: "CJK",
    scriptScans: 15,
    tokens: [
      "from:noreply",
      "from@shop.example.jp",
      "subject:重要",
      "subject:アカ",
      "subject:カウ",
      "subject:ウン",
      "subject:ント",
      "subject:ト確",
      "subject:確認",
      "subject:認の",
      "subject:のお",
      "subject:お願",
      "subject:願い",
      "body:您的",
      "body:的账",
      "body:账户",
      "body:户已",
      "body:已被",
      "body:被暂",
      "body:暂停",
      "body:请立",
      "body:立即",
      "body:即验",
      "body:验证",
      "body:東京",
      "body:京で",
      "body:で会",
      "body:会議",
      "body:議が",
      "body:があ",
      "body:あり",
      "body:りま",
      "body:ます",
      "body:カー",
      "body:ード",
      "body:ド番",
      "body:番号",
      "body:号を",
      "body:を確",
      "body:確認",
      "body:認し",
      "body:して",
      "body:てく",
      "body:くだ",
      "body:ださ",
      "body:さい",
      "body:ラー",
      "body:ーメ",
      "body:メン",
      "body:ｶﾀ",
      "body:ﾀｶ",
      "body:ｶﾅ",
      "body:안녕",
      "body:녕하",
      "body:하세",
      "body:세요",
      "body:고객",
      "body:객님",
      "body:계정",
      "body:정이",
      "body:잠겼",
      "body:겼습",
      "body:습니",
      "body:니다",
      "body:中",
      "body:ab",
      "body:cd",
      "body:一二",
      "body:二三",
      "body:三四",
      "body:四五",
    ],
  },
  {
    input: {
      from: [],
      ftsText: "กรุณายืนยันตัวตนภายใน 24 ชั่วโมง ๑๒๓ ฯลฯ ๆ ราคา ฿500",
      replyTo: [],
      subject: "บัญชีของคุณถูกระงับ",
    },
    name: "Thai",
    scriptScans: 9,
    tokens: [
      "subject:บั",
      "subject:ัญ",
      "subject:ญช",
      "subject:ชี",
      "subject:ีข",
      "subject:ขอ",
      "subject:อง",
      "subject:งค",
      "subject:คุ",
      "subject:ุณ",
      "subject:ณถ",
      "subject:ถู",
      "subject:ูก",
      "subject:กร",
      "subject:ระ",
      "subject:ะง",
      "subject:งั",
      "subject:ับ",
      "body:กร",
      "body:รุ",
      "body:ุณ",
      "body:ณา",
      "body:าย",
      "body:ยื",
      "body:ืน",
      "body:นย",
      "body:ยั",
      "body:ัน",
      "body:นต",
      "body:ตั",
      "body:ัว",
      "body:วต",
      "body:ตน",
      "body:นภ",
      "body:ภา",
      "body:ยใ",
      "body:ใน",
      "body:24",
      "body:ชั",
      "body:ั่",
      "body:่ว",
      "body:วโ",
      "body:โม",
      "body:มง",
      "body:๑๒",
      "body:๒๓",
      "body:ฯล",
      "body:ลฯ",
      "body:ๆ",
      "body:รา",
      "body:าค",
      "body:คา",
      "body:500",
    ],
  },
  {
    input: {
      from: [],
      ftsText:
        "Family pack 👨‍👩‍👧‍👦 for you ❤️ ok👍 👍🏽thumbs flag🇫🇷 " +
        "a‍b join‍er zero‌width soft­hyphen keycap 1️⃣ 🏳️‍🌈rainbow",
      replyTo: [],
      subject: "🔥 Great deal 🔥",
    },
    name: "Emoji and ZWJ sequences",
    scriptScans: 0,
    tokens: [
      "subject:great",
      "subject:deal",
      "body:family",
      "body:pack",
      "body:for",
      "body:you",
      "body:ok",
      "body:thumbs",
      "body:flag",
      "body:join",
      "body:er",
      "body:zero",
      "body:width",
      "body:soft",
      "body:hyphen",
      "body:keycap",
      "body:1️⃣",
      "body:rainbow",
    ],
  },
  {
    input: {
      from: [addr("Sales@例え.テスト")],
      ftsText:
        "iPhone15プロ max ×2, 価格¥120,000 Москва東京test. " +
        "مرحبا بالعالم שלום עולם नमस्ते दुनिया সংবাদ 한국어Korean 中文English中文 " +
        "payрal раураl ⅷ Ⅻ ①②",
      replyTo: [addr("x@xn--80ak6aa92e.com")],
      subject: "Order 注文 confirmed",
    },
    name: "Mixed scripts",
    scriptScans: 24,
    tokens: [
      "from:sales",
      "from@xn--r8jz45g.xn--zckzah",
      "replyto:x",
      "replyto@xn--80ak6aa92e.com",
      "subject:order",
      "subject:注文",
      "subject:confirmed",
      "body:iphone15",
      "body:プロ",
      "body:max",
      "body:価格",
      "body:120",
      "body:000",
      "body:москва",
      "body:東京",
      "body:test",
      "body:مرحبا",
      "body:بالعالم",
      "body:שלום",
      "body:עולם",
      "body:नमस्ते",
      "body:दुनिया",
      "body:সংবাদ",
      "body:한국",
      "body:국어",
      "body:korean",
      "body:中文",
      "body:english",
      "body:payрal",
      "body:раураl",
      "body:①②",
    ],
  },
  {
    input: {
      from: [],
      ftsText:
        "https://www.paypa1-secure.example.com/login?session=ABC123&redirect=%2Fhome#top " +
        "http://192.168.0.1:8080/a_b/c-d.php mailto:user_name@mail-server.example " +
        "3.14159 1,000,000 0x1F 2026-10-23T09:00:00Z +1 (555) 010-9999 v2.0.1-rc.3 " +
        "100% 50/50 ½ ²³ ٣٤٥ १२३",
      replyTo: [],
      subject: "Invoice #2026-10-23 for $1,234.56",
    },
    name: "URLs and numbers",
    scriptScans: 0,
    tokens: [
      "subject:invoice",
      "subject:2026-10-23",
      "subject:for",
      "subject:234",
      "subject:56",
      "body:https",
      "body:www",
      "body:paypa1-secure",
      "body:example",
      "body:com",
      "body:login",
      "body:session",
      "body:abc123",
      "body:redirect",
      "body:2fhome",
      "body:top",
      "body:http",
      "body:192",
      "body:168",
      "body:8080",
      "body:a_b",
      "body:c-d",
      "body:php",
      "body:mailto",
      "body:user_name",
      "body:mail-server",
      "body:14159",
      "body:000",
      "body:0x1f",
      "body:2026-10-23t09",
      "body:00",
      "body:00z",
      "body:555",
      "body:010-9999",
      "body:v2",
      "body:1-rc",
      "body:100",
      "body:50",
      "body:²³",
      "body:٣٤٥",
      "body:१२३",
    ],
  },
];

const metered = <T>(run: () => T): { meter: BayesMeter; result: T } => {
  const meter: BayesMeter = { scriptScans: 0, tokenizeCalls: 0 };
  meterBayes(meter);
  try {
    return { meter, result: run() };
  } finally {
    meterBayes(null);
  }
};

describe("tokenize golden corpus", () => {
  it.each(GOLDEN)("$name", ({ input, scriptScans, tokens }) => {
    const { meter, result } = metered(() => tokenize(input));
    expect(result).toEqual(tokens);
    expect(meter).toEqual({ scriptScans, tokenizeCalls: 1 });
  });
});

// Text without Han, kana, Hangul or Thai, with the characters that make word splitting hard:
// joiners, marks, ZWJ and ZWNJ, variation selectors, emoji, other scripts' letters and numbers,
// and a long run so that words cross the 32-character limit.
const SEGMENTED = [
  "abcdefghijklmnop",
  ..."aZ09 ,.;:!?@#/%&()\n\t'’_-",
  ..."éÉßİıﬁǅ",
  "e\u0301",
  ..."жЁΣςشदि्",
  ..."١²½Ⅻ①",
  "\u200D",
  "\u200C",
  "\u00AD",
  "\uFE0F",
  "\u20E3",
  "👍",
  "🏽",
  "🇫🇷",
  "👨‍👩‍👧",
];
const UNSEGMENTED = [..."東京ーカナｶ한국ไทย๑ฯ"];

const text = (alphabet: string[]) =>
  fc
    .array(fc.constantFrom(...alphabet), { maxLength: 80 })
    .map((units) => units.join(""));

describe("words", () => {
  it("finds the general path's words in one pass when no unsegmented script is present", () => {
    fc.assert(
      fc.property(text(SEGMENTED), (sample) => {
        const { meter, result } = metered(() => words(sample));
        expect(result).toEqual(segmentedWords(sample.toLowerCase()));
        expect(meter.scriptScans).toBe(0);
      }),
      { numRuns: 2000 }
    );
  });

  it("matches the general path on any text", () => {
    fc.assert(
      fc.property(
        fc.oneof(
          text([...SEGMENTED, ...UNSEGMENTED]),
          fc.string({ maxLength: 80, unit: "grapheme" }),
          fc.string({ maxLength: 80, unit: "binary" })
        ),
        (sample) => {
          expect(words(sample)).toEqual(segmentedWords(sample.toLowerCase()));
        }
      ),
      { numRuns: 2000 }
    );
  });
});
