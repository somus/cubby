// The perf project (vitest.config.ts at the repository root) runs this after every other project,
// one file at a time. A 30 MiB message pushed in 64 KiB chunks, as an R2 stream hands it over:
// what the scanner holds stays within the retention caps and the header budgets, its work is
// linear, and the tree is the oracle's. Counted, never timed.
import { describe, expect, it } from "vitest";

import { MESSAGE_HEADERS } from "../src/headers";
import { deliveryParser, parseDeliverySafe, TEXT_CAP } from "../src/index";
import type { ScanMeter } from "../src/scan";
import {
  meterScan,
  pushScanner,
  RETAIN_HTML,
  RETAIN_MESSAGE,
  RETAIN_PLAIN,
} from "../src/scan";
import { base64, bytes, entity, multipartBody, utf8 } from "./fixtures/build";
import { fixedChunks } from "./fixtures/generate";
import * as oracle from "./fixtures/scan-oracle";

const MiB = 1024 * 1024;
const CHUNK = 64 * 1024;
const ENV = { from: "a@b.example", to: "c@d.example" };
const AT = "2026-10-19T00:00:00.000Z";

/** Bytes a streamed scan may hold: what it keeps, the header budgets, and some slack. */
const HELD_MAX = RETAIN_MESSAGE + MESSAGE_HEADERS.bytes + 64 * 1024;

const streamed = (raw: Uint8Array) => {
  const meter: ScanMeter = { held: 0, input: 0, work: 0 };
  meterScan(meter);
  try {
    const scanner = pushScanner({ retain: true });
    for (const c of fixedChunks(raw, CHUNK)) {
      scanner.push(c);
    }
    return { meter, scan: scanner.end() };
  } finally {
    meterScan(null);
  }
};

const parsed = (raw: Uint8Array) => {
  const parser = deliveryParser(ENV, "h", AT);
  for (const c of fixedChunks(raw, CHUNK)) {
    parser.push(c);
  }
  return parser.end();
};

const total = (retained: Map<string, Uint8Array>): number =>
  [...retained.values()].reduce((n, b) => n + b.length, 0);

describe("a 30 MiB message pushed in 64 KiB chunks", () => {
  // A plain body past its cap with a link on each side of it, an HTML part, a 9 MiB text
  // attachment and a PDF that fills the message to 30 MiB.
  const plain = `https://first.example/a ${"é".repeat(400_000)} https://past-the-cap.example/b\r\n`;
  const html = `<p><a href="https://html.example/">x</a>${"<b>y</b> ".repeat(200_000)}</p>`;
  const attached = "text attachment line\r\n".repeat((9 * MiB) / 22);
  const head = multipartBody("m", [
    entity(
      [
        "Content-Type: text/plain; charset=utf-8",
        "Content-Transfer-Encoding: base64",
      ],
      base64(utf8(plain))
    ),
    entity(["Content-Type: text/html"], html),
    entity(
      [
        'Content-Type: text/plain; name="log.txt"',
        "Content-Disposition: attachment",
      ],
      attached
    ),
  ]).replace(/--m--\r\n$/u, "");
  const pdf = base64(
    bytes(Math.floor(((30 * MiB - head.length) * 3) / 4.1), 5)
  );
  const raw = utf8(
    entity(
      ["Subject: big", "Content-Type: multipart/mixed; boundary=m"],
      `${head}--m\r\n${entity(["Content-Type: application/pdf", "Content-Transfer-Encoding: base64"], pdf)}\r\n--m--\r\n`
    )
  );

  it("holds the retention caps and the header budgets at most, in linear work", () => {
    expect(raw.length).toBeGreaterThan(29 * MiB);
    const { meter, scan } = streamed(raw);
    expect(scan.root).toEqual(oracle.scanMessage(raw).root);
    expect(meter.input).toBe(raw.length);
    expect(meter.held).toBeLessThanOrEqual(HELD_MAX);
    expect(meter.work).toBeLessThanOrEqual(3 * meter.input);
    expect([...scan.retained.keys()]).toEqual(["1", "2"]);
    expect(scan.retained.get("1")).toHaveLength(RETAIN_PLAIN);
    expect(total(scan.retained)).toBeLessThanOrEqual(RETAIN_MESSAGE);
    expect(scan.warnings).toEqual([
      `text retained in part: part 1, ${RETAIN_PLAIN} of ${scan.root.subParts?.[0]?.length} bytes`,
    ]);
  });

  it("gives the whole message's record but for the links past the cap", () => {
    const whole = parseDeliverySafe(raw, ENV, "h", AT);
    const { record, warnings } = parsed(raw);
    expect(new TextEncoder().encode(record.ftsText)).toHaveLength(TEXT_CAP);
    expect({ ...record, links: [] }).toEqual({ ...whole.record, links: [] });
    expect(whole.record.links.map((l) => l.href)).toEqual([
      "https://first.example/a",
      "https://past-the-cap.example/b",
      "https://html.example/",
    ]);
    expect(record.links.map((l) => l.href)).toEqual([
      "https://first.example/a",
      "https://html.example/",
    ]);
    expect(warnings).toContain(
      `text retained in part: part 1, ${RETAIN_PLAIN} of ${record.bodyStructure.subParts?.[0]?.length} bytes`
    );
  });
});

describe("an HTML-heavy message at 30 MiB", () => {
  // Four 7 MiB HTML parts: the first keeps RETAIN_HTML, the second what is left of
  // RETAIN_MESSAGE, the others nothing. One message converts 1 MiB of HTML in all
  // (MAX_CONVERT_INPUT), the first part's start, about 50,000 characters, so the whole message and
  // the streamed one index the first part alone.
  const html = `<div>${"<p>text</p>".repeat((7 * MiB) / 11)}</div>`;
  const raw = utf8(
    entity(
      ["Subject: html", "Content-Type: multipart/mixed; boundary=h"],
      multipartBody(
        "h",
        Array.from({ length: 4 }, () =>
          entity(["Content-Type: text/html; charset=utf-8"], html)
        )
      )
    )
  );

  it("keeps RETAIN_MESSAGE in byte order, and indexes the leaves it kept", () => {
    expect(raw.length).toBeGreaterThan(28 * MiB);
    const { meter, scan } = streamed(raw);
    expect(meter.held).toBeLessThanOrEqual(HELD_MAX);
    expect(meter.work).toBeLessThanOrEqual(3 * meter.input);
    expect(scan.retained.get("1")).toHaveLength(RETAIN_HTML);
    expect(scan.retained.get("2")).toHaveLength(RETAIN_MESSAGE - RETAIN_HTML);
    expect(scan.retained.get("3")).toHaveLength(0);
    expect(scan.retained.get("4")).toHaveLength(0);
    expect(scan.warnings).toHaveLength(4);
    const one = parseDeliverySafe(
      utf8(entity(["Content-Type: text/html; charset=utf-8"], html)),
      ENV,
      "h",
      AT
    ).record.ftsText;
    const whole = parseDeliverySafe(raw, ENV, "h", AT).record;
    const { record } = parsed(raw);
    expect(whole.ftsText).toBe(one);
    expect(record.ftsText).toBe(one);
    expect(record.preview).toBe(whole.preview);
    expect(record.bodyStructure).toEqual(whole.bodyStructure);
  });
});
