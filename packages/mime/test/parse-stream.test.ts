// Delivery records from a message pushed in chunks (deliveryParser, on the push scanner) against
// the record parseDeliverySafe builds from the whole message with the scanner the push scanner
// replaced (fixtures/scan-oracle.ts): while no leaf passes its retention cap, they are equal.
import { describe, expect, it, vi } from "vitest";

import type { HeaderField } from "../src/headers";
import {
  allPartHeaders,
  budgetsReached,
  deliveryParser,
  parseDeliverySafe,
} from "../src/index";
import type * as Scan from "../src/scan";
import { corpus } from "./fixtures/corpus";
import {
  edgeCases,
  headerBudgetMessages,
  prng,
  randomChunks,
  randomMessage,
} from "./fixtures/generate";
import { recordWithoutImap } from "./fixtures/imap";

vi.mock("../src/scan", async (importOriginal) => {
  const oracle = await import("./fixtures/scan-oracle");
  return {
    ...(await importOriginal<typeof Scan>()),
    scanMessage: oracle.scanMessage,
  };
});

const ENV = { from: "a@b.example", to: "c@d.example" };
const AT = "2026-10-19T00:00:00.000Z";

const streamed = (chunks: readonly Uint8Array[]) => {
  const parser = deliveryParser(ENV, "h", AT);
  for (const c of chunks) {
    parser.push(c);
  }
  return parser.end();
};

describe("a delivery record from pushed chunks", () => {
  it("is the oracle's record of the whole message", () => {
    const messages = [
      ...corpus().map((f) => ({ name: f.name, raw: f.raw })),
      ...edgeCases(),
      ...headerBudgetMessages(),
      ...Array.from({ length: 500 }, (_, i) => ({
        name: `random ${i + 1}`,
        raw: randomMessage(i + 1),
      })),
    ];
    for (const [i, { name, raw }] of messages.entries()) {
      const want = parseDeliverySafe(raw, ENV, "h", AT);
      const r = prng(i + 1);
      for (const chunks of [
        [raw],
        randomChunks(raw, r, 1 + Math.floor(r() * 16)),
      ]) {
        expect(recordWithoutImap(streamed(chunks)), name).toEqual(want);
      }
    }
  });

  it("collects the part headers of the whole message's scan when asked, and the same record", () => {
    for (const [i, { name, raw }] of [
      ...corpus(),
      ...edgeCases(),
      ...headerBudgetMessages(),
    ].entries()) {
      const headers = new Map<string, HeaderField[]>();
      const parser = deliveryParser(ENV, "h", AT, { headers });
      for (const chunk of randomChunks(raw, prng(i + 1), 8)) {
        parser.push(chunk);
      }
      expect(recordWithoutImap(parser.end()), name).toEqual(
        parseDeliverySafe(raw, ENV, "h", AT)
      );
      expect(headers, name).toEqual(allPartHeaders(raw));
    }
  });

  it("reads an unlabeled UTF-8 leaf cut by its cap as UTF-8, wherever the cut falls", () => {
    const line = "日本語のテキストです。これは長いメールの本文です。\r\n";
    const text = line.repeat(Math.ceil((1.5 * 1024 * 1024) / 75));
    const base64 = Buffer.from(text)
      .toString("base64")
      .replaceAll(/.{76}/gu, "$&\r\n");
    for (const [cte, body] of [
      ["8bit", text],
      ["base64", base64],
    ]) {
      // Each pad moves the cut by a byte within a three-byte character.
      for (const pad of ["", "p", "pp"]) {
        const raw = new TextEncoder().encode(
          `Subject: s\r\nX-Pad: ${pad}\r\nContent-Type: text/plain\r\nContent-Transfer-Encoding: ${cte}\r\n\r\n${body}`
        );
        const whole = parseDeliverySafe(raw, ENV, "h", AT).record;
        const r = prng(raw.length);
        const { record, warnings } = streamed(randomChunks(raw, r, 40));
        expect(warnings, `${cte} ${pad}`).toEqual([
          expect.stringMatching(/^text retained in part: part 1, /u),
        ]);
        expect(record.ftsText, `${cte} ${pad}`).toBe(whole.ftsText);
        expect(record.preview).toBe(whole.preview);
      }
    }
  });

  it("names the budget a leaf cut by its retention cap reached", () => {
    expect(
      budgetsReached([
        "text retained in part: part 1, 1048576 of 1048577 bytes",
      ])
    ).toEqual(["textRetained"]);
  });
});
