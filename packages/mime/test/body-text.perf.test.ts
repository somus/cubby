// The perf project (vitest.config.ts at the repository root) runs this after every other project,
// one file at a time, so a 25 MiB parse does not compete with 145 test files for the machine.
import { describe, expect, it } from "vitest";

import { parseDeliverySafe, TEXT_CAP } from "../src/index";
import { meterDecoders } from "../src/part";
import type { DecoderMeter } from "../src/part";
import { entity, utf8 } from "./fixtures/build";

/** As in body-text.test.ts, which checks the same bound on 3 MiB parts. */
const WORK_PER_BYTE = 8;

describe("a message at the 25 MiB size limit", () => {
  it("parses a text part of each transfer encoding in linear work with the index full", () => {
    const size = 25 * 1024 * 1024 - 64 * 1024;
    // No decoder reads an 8bit part, so it gives the meter no input.
    for (const [cte, body, decoded] of [
      ["8bit", "a".repeat(size), 0],
      ["base64", "Y".repeat(size), size],
      ["quoted-printable", "caf=C3=A9 au lait=\r\n".repeat(size / 20), size],
    ] as const) {
      const raw = utf8(
        entity(
          [
            "Content-Type: text/plain; charset=utf-8",
            `Content-Transfer-Encoding: ${cte}`,
          ],
          body
        )
      );
      const meter: DecoderMeter = { input: 0, walked: 0, work: 0 };
      meterDecoders(meter);
      try {
        const { record } = parseDeliverySafe(
          raw,
          { from: null, to: null },
          "h",
          "2026-10-14T00:00:00.000Z"
        );
        expect(new TextEncoder().encode(record.ftsText).length).toBe(TEXT_CAP);
      } finally {
        meterDecoders(null);
      }
      expect(meter.input, cte).toBeGreaterThanOrEqual(decoded);
      expect(meter.work, cte).toBeLessThanOrEqual(WORK_PER_BYTE * meter.input);
    }
  });
});
