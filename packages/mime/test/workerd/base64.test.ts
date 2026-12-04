// Runs inside workerd: its Uint8Array.prototype.setFromBase64 decodes well-formed base64, and what
// it rejects is walked to the same bytes as before.
import { describe, expect, it } from "vitest";

import { decodeBase64, meterDecoders } from "../../src/part";
import type { DecoderMeter } from "../../src/part";
import { base64, bytes, utf8 } from "../fixtures/build";

const text = (s: string): string =>
  new TextDecoder().decode(decodeBase64(utf8(s)));

describe("base64 in workerd", () => {
  it("decodes a well-formed part natively, walking none of it", () => {
    const data = bytes(100_000, 1);
    const meter: DecoderMeter = { input: 0, walked: 0, work: 0 };
    meterDecoders(meter);
    try {
      expect(decodeBase64(utf8(`${base64(data)}\r\n`))).toEqual(data);
    } finally {
      meterDecoders(null);
    }
    expect(meter.walked).toBe(0);
  });

  it("decodes lenient input as before", () => {
    expect(text("aGk=\r\naGk=\r\n")).toBe("hihi");
    expect(text("aGk*!=")).toBe("hi");
    expect(text("aGVsbGé8")).toBe("hello");
    expect(text("aGVsbG8")).toBe("hello");
  });
});
