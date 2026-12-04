// Runs inside workerd: decodeCharset/partText decode the legacy charsets its TextDecoder
// supports, and fall back to UTF-8/windows-1252 for a label it does not know.
import { describe, expect, it, vi } from "vitest";

import { decodeCharset, parseDelivery, partText } from "../../src/index";

interface Sample {
  bytes: number[];
  label: string;
  text: string;
}

const SAMPLES: Sample[] = [
  {
    bytes: [...new TextEncoder().encode("Grüße €")],
    label: "utf-8",
    text: "Grüße €",
  },
  { bytes: [0x47, 0x72, 0xfc, 0xdf, 0x65], label: "iso-8859-1", text: "Grüße" },
  { bytes: [0x41, 0xa4], label: "iso-8859-15", text: "A€" },
  { bytes: [0x80, 0x20, 0xe9], label: "windows-1252", text: "€ é" },
  { bytes: [0x93, 0xfa, 0x96, 0x7b], label: "shift_jis", text: "日本" },
  { bytes: [0xc6, 0xfc, 0xcb, 0xdc], label: "euc-jp", text: "日本" },
  { bytes: [0xd6, 0xd0, 0xce, 0xc4], label: "gb2312", text: "中文" },
  {
    bytes: [0xf0, 0xd2, 0xc9, 0xd7, 0xc5, 0xd4],
    label: "koi8-r",
    text: "Привет",
  },
  // Not valid UTF-8, so the fallback reads it as windows-1252.
  { bytes: [0x80, 0x20, 0xe9], label: "x-no-such-charset", text: "€ é" },
];

const supports = (label: string): boolean => {
  try {
    return new TextDecoder(label).encoding.length > 0;
  } catch {
    return false;
  }
};

// One single-part message per sample, body in quoted-printable so it is 7-bit on the wire.
const message = (s: Sample): Uint8Array => {
  const qp = s.bytes
    .map((b) => `=${b.toString(16).toUpperCase().padStart(2, "0")}`)
    .join("");
  return new TextEncoder().encode(
    [
      "Subject: charset",
      `Content-Type: text/plain; charset=${s.label}`,
      "Content-Transfer-Encoding: quoted-printable",
      "",
      qp,
    ].join("\r\n")
  );
};

describe("TextDecoder charsets in workerd", () => {
  for (const s of SAMPLES) {
    it(`${s.label}: decodes, or falls back to UTF-8/windows-1252`, () => {
      expect(decodeCharset(Uint8Array.from(s.bytes), s.label)).toBe(s.text);

      const raw = message(s);
      const rec = parseDelivery(
        raw,
        { from: null, to: "a@b.example" },
        "h",
        "2026-10-13T00:00:00.000Z"
      );
      expect(rec.bodyStructure.charset).toBe(s.label);
      expect(partText(raw, rec.bodyStructure)).toBe(s.text);
      expect(rec.ftsText).toBe(s.text);
    });
  }

  it("an unknown charset label takes the fallback path", () => {
    expect(supports("x-no-such-charset")).toBe(false);
    expect(
      decodeCharset(Uint8Array.from([0xe9, 0x80]), "x-no-such-charset")
    ).toBe("é€");
    const utf8 = new TextEncoder().encode("Grüße");
    expect(decodeCharset(utf8, "x-no-such-charset")).toBe("Grüße");
  });

  it("a label the Encoding Standard does not list never reaches TextDecoder, nor one refused or made before", () => {
    const made: string[] = [];
    const Native = TextDecoder;
    vi.stubGlobal(
      "TextDecoder",
      class extends Native {
        constructor(...args: ConstructorParameters<typeof TextDecoder>) {
          made.push(String(args[0]));
          super(...args);
        }
      }
    );
    try {
      for (let i = 0; i < 3; i += 1) {
        decodeCharset(Uint8Array.from([0x61]), "x-no-such-charset");
        decodeCharset(Uint8Array.from([0x61]), "replacement");
      }
      // The listed "replacement" is tried once and refused; the fallbacks use module decoders.
      expect(made).toEqual(["replacement"]);
      // A whole decode shares one decoder per label.
      decodeCharset(Uint8Array.from([0x61]), " ISO-8859-2 ");
      decodeCharset(Uint8Array.from([0x61]), "iso-8859-2");
      expect(made).toEqual(["replacement", "iso-8859-2"]);
      expect(decodeCharset(Uint8Array.from([0xb1]), "iso-8859-2")).toBe("ą");
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
