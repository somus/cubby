import { describe, expect, it, vi } from "vitest";

import { deliveryParser, parseDeliverySafe } from "../src/index";
import type * as Scan from "../src/scan";
import { fixture } from "./fixtures/corpus";

const { failure } = vi.hoisted(() => ({
  failure: (): never => {
    throw new RangeError("simulated scanner failure");
  },
}));

// A pushed message's scanner works through its first chunk, then fails.
vi.mock("../src/scan", async (importOriginal) => {
  const real = await importOriginal<typeof Scan>();
  return {
    ...real,
    pushScanner: (opts: Scan.PushScanOptions) => {
      const scanner = real.pushScanner(opts);
      let pushed = 0;
      return {
        end: failure,
        push: (chunk: Uint8Array) => {
          pushed += 1;
          return pushed > 1 ? failure() : scanner.push(chunk);
        },
        topHeader: scanner.topHeader,
      };
    },
    scanMessage: failure,
  };
});

/** A pushed message in two chunks, split at `first`. */
const pushed = (raw: Uint8Array, first: number) => {
  const parser = deliveryParser(
    { from: null, to: "a@b.example" },
    "h",
    "2026-10-13T00:00:00.000Z"
  );
  for (const chunk of [raw.subarray(0, first), raw.subarray(first)]) {
    parser.push(chunk);
  }
  return parser.end();
};

describe("parseDeliverySafe degrades instead of throwing", () => {
  it("treats the body as one application/octet-stream part and warns", () => {
    const { raw } = fixture("alternative");
    const { record, warnings } = parseDeliverySafe(
      raw,
      { from: null, to: "a@b.example" },
      "h",
      "2026-10-13T00:00:00.000Z"
    );
    expect(warnings).toEqual([
      "body failed: RangeError: simulated scanner failure",
    ]);
    expect(record.subject).toBe("Alternative");
    expect(record.bodyStructure.type).toBe("application/octet-stream");
    expect(record.bodyStructure.partId).toBe("1");
    const text = new TextDecoder().decode(raw);
    expect(record.bodyStructure.offset).toBe(text.indexOf("\r\n\r\n") + 4);
    expect(record.bodyStructure.offset + record.bodyStructure.length).toBe(
      raw.length
    );
    expect(record.attachmentParts).toEqual(["1"]);
    expect(record.textBodyParts).toEqual([]);
    expect(record.ftsText).toBe("");
    expect(record.links).toEqual([]);
  });

  it("keeps the header of a pushed message whose scanner fails after it", () => {
    const { raw } = fixture("alternative");
    const bodyStart = new TextDecoder().decode(raw).indexOf("\r\n\r\n") + 4;
    const { record, warnings } = pushed(raw, bodyStart + 1);
    expect(warnings).toEqual([
      "body failed: RangeError: simulated scanner failure",
    ]);
    expect(record.subject).toBe("Alternative");
    expect(record.size).toBe(raw.length);
    expect(record.bodyStructure).toMatchObject({
      length: raw.length - bodyStart,
      offset: bodyStart,
      partId: "1",
      type: "application/octet-stream",
    });
    expect(record.attachmentParts).toEqual(["1"]);
  });

  it("degrades a pushed message whose scanner fails in its header to one opaque part", () => {
    const { raw } = fixture("alternative");
    const { record, warnings } = pushed(raw, 100);
    expect(warnings).toEqual([
      "header failed: RangeError: simulated scanner failure",
      "body failed: RangeError: simulated scanner failure",
    ]);
    expect(record.subject).toBeNull();
    expect(record.bodyStructure).toMatchObject({
      length: raw.length,
      offset: 0,
      type: "application/octet-stream",
    });
  });
});
