// RFC 5228 2.4.2.2 and 5.7: a header test compares the field's value decoded to Unicode, whatever
// charset its encoded words name.
import { describe, expect, it } from "vitest";

import { runScript } from "./helpers";

const headers = (...lines: string[]): string => `${lines.join("\r\n")}\r\n`;

/** Whether `test` holds for a message with these header lines. */
const holds = (test: string, ...lines: string[]): boolean =>
  !runScript(`require ["mime"]; if ${test} { discard; }`, {
    record: { headerBlock: headers(...lines) },
  }).implicitKeep;

const SUBJECTS = [
  ["ISO-8859-1", "=?ISO-8859-1?Q?Gr=FC=DFe?=", "Grüße"],
  ["windows-1252", "=?windows-1252?Q?=80uro?=", "€uro"],
  ["ISO-8859-2", "=?ISO-8859-2?Q?=A3=F3d=BC?=", "Łódź"],
  ["KOI8-R", "=?KOI8-R?B?8NLJ18XU?=", "Привет"],
  ["Shift_JIS", "=?Shift_JIS?B?k/qWe4zq?=", "日本語"],
  ["ISO-2022-JP", "=?ISO-2022-JP?B?GyRCRnxLXDhsGyhC?=", "日本語"],
  ["EUC-KR", "=?EUC-KR?B?x9Gx2w==?=", "한글"],
] as const;

describe("header values in a charset other than UTF-8", () => {
  it.each(SUBJECTS)("decodes %s encoded words", (_charset, word, text) => {
    const subject = `Subject: Re: ${word} 2026`;
    expect(holds(`header :is "Subject" "Re: ${text} 2026"`, subject)).toBe(
      true
    );
    expect(holds(`header :contains "Subject" "${text}"`, subject)).toBe(true);
    expect(holds(`header :matches "Subject" "Re: ${text} *"`, subject)).toBe(
      true
    );
  });

  it("joins a character split between two encoded words", () => {
    expect(
      holds(
        'header :is "Subject" "5 €"',
        "Subject: 5 =?utf-8?B?4oI=?= =?utf-8?B?rA==?="
      )
    ).toBe(true);
    // The two halves of a Shift_JIS character, folded onto two lines.
    expect(
      holds(
        'header :is "Subject" "日本語"',
        "Subject: =?Shift_JIS?B?k/qW?=",
        " =?Shift_JIS?B?e4zq?="
      )
    ).toBe(true);
  });

  it("reads a header sent as raw 8-bit text as the parser decoded it", () => {
    expect(
      holds('header :contains "Subject" "Grüße"', "Subject: Grüße aus Köln")
    ).toBe(true);
  });

  it("matches a display name in its charset, and the address whatever the name", () => {
    const from = "From: =?ISO-2022-JP?B?GyRCRnxLXDhsGyhC?= <taro@example.jp>";
    expect(holds('header :contains "From" "日本語"', from)).toBe(true);
    expect(holds('address :is "From" "taro@example.jp"', from)).toBe(true);
    expect(holds('address :domain :is "From" "example.jp"', from)).toBe(true);
    expect(holds('address :contains "From" "日本語"', from)).toBe(false);
  });

  it("decodes the encoded words of a part's header under :anychild", () => {
    const result = runScript(
      'require ["mime"]; if header :mime :anychild :contains "Content-Description" "日本語" { discard; }',
      {
        partHeaders: [
          [],
          [
            {
              name: "content-description",
              value: "=?Shift_JIS?B?k/qWe4zq?=",
            },
          ],
        ],
      }
    );
    expect(result.implicitKeep).toBe(false);
  });
});
