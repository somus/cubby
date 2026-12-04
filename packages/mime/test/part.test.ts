import type { TransferEncoding } from "@cubby/model";
import { describe, expect, it } from "vitest";

import {
  decodePart,
  decodePartBlobId,
  encodePartBlobId,
  parseDelivery,
  partDecoder,
} from "../src/index";
import {
  decodeBase64,
  decodedSize,
  QP_HELD_MAX,
  decodeQuotedPrintable,
  isUtf8,
  meterDecoders,
} from "../src/part";
import type { DecoderMeter } from "../src/part";
import { base64, bytes, utf8 } from "./fixtures/build";
import { fixture } from "./fixtures/corpus";

const text = (b: Uint8Array): string => new TextDecoder().decode(b);

describe("part blobIds", () => {
  it("round-trips", () => {
    const id = encodePartBlobId("abc234", {
      encoding: "base64",
      length: 4096,
      offset: 120,
    });
    expect(id).toBe("pabc234.120.4096.base64");
    expect(decodePartBlobId(id)).toEqual({
      encoding: "base64",
      hash: "abc234",
      length: 4096,
      offset: 120,
    });
  });

  it("rejects malformed ids", () => {
    for (const bad of [
      "babc.1.2.7bit",
      "pabc.1.2",
      "pabc.1.2.binary",
      "pabc.01.2.7bit",
      "pabc.-1.2.7bit",
      "pABC.1.2.7bit",
      "p.1.2.qp",
      "pabc.1.2.qp.x",
      "pabc.1.99999999999999999999.qp",
    ]) {
      expect(decodePartBlobId(bad), bad).toBeNull();
    }
  });

  it("serves every part of a stored message from its blobId alone", () => {
    const f = fixture("mixed-attachments");
    const rec = parseDelivery(
      f.raw,
      { from: null, to: "x@y" },
      "h1",
      "2026-10-13T00:00:00.000Z"
    );
    const pdf = rec.bodyStructure.subParts?.[1];
    if (!pdf) {
      throw new Error("missing part");
    }
    const ref = decodePartBlobId(encodePartBlobId(rec.blobHash, pdf));
    if (!ref) {
      throw new Error("bad id");
    }
    const served = decodePart(
      f.raw.slice(ref.offset, ref.offset + ref.length),
      ref.encoding
    );
    expect(served).toEqual(bytes(5000, 1));
  });
});

describe("decoders", () => {
  it("base64 ignores line breaks and junk and handles padded units", () => {
    const data = bytes(1000, 9);
    expect(decodeBase64(utf8(base64(data)))).toEqual(data);
    expect(text(decodeBase64(utf8("aGVs\r\nbG8=\r\n")))).toBe("hello");
    // Every line padded: '=' ends a unit.
    expect(text(decodeBase64(utf8("aGk=\r\naGk=\r\n")))).toBe("hihi");
    expect(text(decodeBase64(utf8("aGk*!=")))).toBe("hi");
    expect(decodeBase64(utf8("a"))).toEqual(new Uint8Array(0));
  });

  it("quoted-printable handles soft breaks, escapes, trailing space and bad escapes", () => {
    expect(
      text(decodeQuotedPrintable(utf8("caf=C3=A9 =\r\nau lait  \r\nend")))
    ).toBe("café au lait\r\nend");
    expect(text(decodeQuotedPrintable(utf8("a=3d=3Db\nc")))).toBe("a==b\nc");
    expect(text(decodeQuotedPrintable(utf8("100% =ZZ =4")))).toBe(
      "100% =ZZ =4"
    );
    expect(text(decodeQuotedPrintable(utf8("soft= \r\nbreak")))).toBe(
      "softbreak"
    );
  });

  it("decodes in pieces exactly as in one call, whatever the cuts", () => {
    const inputs: [TransferEncoding, string][] = [
      ["base64", base64(bytes(300, 4)).split("").join("\r\n")],
      ["base64", "aGk=\r\naGk=\r\naGVs\r\nbG8=\r\n"],
      [
        "qp",
        `${"=\r\n".repeat(40)}caf=C3=A9 =\r\nau lait  \r\nend=3D  \r\n=4x= \r\nz`,
      ],
      ["qp", `${"x".repeat(50)} =3D\t=\r\n${"y".repeat(20)}`],
    ];
    for (const [encoding, source] of inputs) {
      const input = utf8(source);
      const whole = decodePart(input, encoding);
      for (const step of [1, 2, 3, 5, 7, 64]) {
        const decode = partDecoder(encoding);
        const pieces: number[] = [];
        for (let at = 0; at < input.length; at += step) {
          const end = at + step >= input.length;
          pieces.push(...decode(input.subarray(at, at + step), end));
        }
        expect(Uint8Array.from(pieces)).toEqual(whole);
      }
    }
  });

  it("passes 7bit and 8bit through", () => {
    const b = utf8("räw\r\n");
    expect(decodePart(b, "8bit")).toBe(b);
    expect(decodePart(b, "7bit")).toBe(b);
  });
});

/** Deterministic pseudo-random numbers (Park-Miller). */
const prng = (seed: number) => {
  let state = seed;
  return (): number => {
    state = (state * 48_271) % 2_147_483_647;
    return state;
  };
};

describe("isUtf8", () => {
  const fatal = new TextDecoder("utf-8", { fatal: true, ignoreBOM: false });
  const judge = (input: Uint8Array): boolean => {
    try {
      fatal.decode(input);
      return true;
    } catch {
      return false;
    }
  };

  it("agrees with a fatal TextDecoder on edge sequences", () => {
    const cases = [
      [0x7f],
      [0xc2, 0x80],
      [0xc1, 0xbf],
      [0xe0, 0x9f, 0x80],
      [0xe0, 0xa0, 0x80],
      [0xed, 0x9f, 0xbf],
      [0xed, 0xa0, 0x80],
      [0xef, 0xbb, 0xbf],
      [0xf0, 0x8f, 0x80, 0x80],
      [0xf0, 0x90, 0x80, 0x80],
      [0xf4, 0x8f, 0xbf, 0xbf],
      [0xf4, 0x90, 0x80, 0x80],
      [0xf5, 0x80, 0x80, 0x80],
      [0xe2, 0x82],
      [0x80],
      [0xff],
    ];
    for (const c of cases) {
      const input = Uint8Array.from(c);
      expect(isUtf8(input), c.join(",")).toBe(judge(input));
    }
  });

  it("agrees with a fatal TextDecoder on random bytes", () => {
    const random = prng(11);
    for (let n = 0; n < 2000; n += 1) {
      const input = Uint8Array.from({ length: n % 9 }, () => {
        const r = random();
        // Mostly bytes from the multi-byte ranges, where the rules are.
        return r % 3 === 0 ? r % 128 : 0x80 + (r % 128);
      });
      expect(isUtf8(input)).toBe(judge(input));
    }
  });
});

describe("decodedSize", () => {
  it("counts quoted-printable without decoding it", () => {
    for (const s of [
      "",
      "plain",
      "a=3Db=\r\nc  \r\nd=\n",
      "=X=4",
      "trail \t",
      "=C3=A9 \r\n=\r\n",
    ]) {
      expect(decodedSize(utf8(s), "qp")).toBe(
        decodeQuotedPrintable(utf8(s)).length
      );
    }
  });
});

const qpStreamed = (input: Uint8Array, piece: number): Uint8Array => {
  const decode = partDecoder("qp");
  const out: number[] = [];
  for (let pos = 0; pos < input.length; pos += piece) {
    const end = pos + piece >= input.length;
    out.push(...decode(input.subarray(pos, pos + piece), end));
  }
  return Uint8Array.from(out);
};

describe("partDecoder holds a bounded quoted-printable tail", () => {
  it("decodes as the whole does while a run without a line break fits the hold", () => {
    for (const run of ["  \t ", " \r \r", "= \t", "=4"]) {
      const prefix = `a${run.repeat(QP_HELD_MAX / run.length / 2)}`;
      for (const after of ["\r\nb", "x", ""]) {
        const input = utf8(prefix + after);
        expect(qpStreamed(input, 7)).toEqual(decodeQuotedPrintable(input));
      }
    }
  });

  it("holds only unsettled bytes after a line break, so long lines of escapes decode whole", () => {
    for (const repeat of [600, 8000]) {
      const input = utf8(`x\r\n${"=E3=81=82 ".repeat(repeat)}  \r\nend`);
      const whole = decodeQuotedPrintable(input);
      // Every offset of the first piece edge around a few escapes, including just after =XY.
      for (let edge = 3 + 10 * 500; edge < 3 + 10 * 500 + 12; edge += 1) {
        const decode = partDecoder("qp");
        const out = [
          ...decode(input.subarray(0, edge), false),
          ...decode(input.subarray(edge), true),
        ];
        expect(Uint8Array.from(out)).toEqual(whole);
      }
      expect(qpStreamed(input, 65_536)).toEqual(whole);
      expect(qpStreamed(input, 4099)).toEqual(whole);
    }
  });

  it("keeps a longer run as text, where whole decoding drops it as trailing", () => {
    const input = utf8(`a${" ".repeat(QP_HELD_MAX * 3)}\r\nb`);
    const out = new TextDecoder().decode(qpStreamed(input, 1000));
    expect(decodeQuotedPrintable(input)).toEqual(utf8("a\r\nb"));
    // The run was let go as text whenever the hold filled; only the last held part was dropped.
    expect(out).toMatch(/^a +\r\nb$/u);
    expect(out.length).toBeGreaterThan(QP_HELD_MAX * 2 - 1000);
    // The same run followed by text decodes as the whole does.
    const mid = utf8(`a${" ".repeat(QP_HELD_MAX * 3)}b`);
    expect(qpStreamed(mid, 1000)).toEqual(decodeQuotedPrintable(mid));
  });
});

describe("partDecoder work", () => {
  // As in body-text.test.ts.
  const WORK_PER_BYTE = 8;

  it.each([
    ["white space", " \t"],
    ["carriage returns", "\r"],
    ["white space before carriage returns", " \r"],
    ["escapes broken by white space", "= =A \r"],
    ["soft breaks", "= \t\r\n"],
  ])("stays linear on long quoted-printable runs of %s", (_name, unit) => {
    const input = utf8(unit.repeat(Math.ceil((1024 * 1024) / unit.length)));
    const meter: DecoderMeter = { input: 0, walked: 0, work: 0 };
    meterDecoders(meter);
    try {
      const decode = partDecoder("qp");
      for (const [at, end] of [
        [0, 1],
        [1, 4097],
        [4097, 65_536],
        [65_536, 300_001],
        [300_001, input.length],
      ] as const) {
        decode(input.subarray(at, end), end === input.length);
      }
    } finally {
      meterDecoders(null);
    }
    expect(meter.input).toBe(input.length);
    expect(meter.work).toBeLessThanOrEqual(WORK_PER_BYTE * input.length);
  });
});
