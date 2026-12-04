import { parseDelivery } from "@cubby/mime";
import type { RangeStream } from "@cubby/mime";
import { afterEach, describe, expect, it, vi } from "vitest";

import { sievePartHeaders } from "../../src/account/sieve-inputs";

const KIB = 1024;
const MIB = 1024 * KIB;

/** A multipart message: a text part, then an attachment of `size` bytes per entry. */
const message = (sizes: readonly number[]): Uint8Array => {
  const line = `${"JVBE".repeat(19)}\r\n`;
  const attachments = sizes.map(
    (size, i) =>
      `--b\r\nContent-Type: application/pdf; name="a${i}.pdf"\r\nContent-Disposition: attachment\r\nContent-Transfer-Encoding: base64\r\n\r\n${line.repeat(Math.ceil(size / line.length))}`
  );
  return new TextEncoder().encode(
    `From: a@example.org\r\nSubject: parts\r\nContent-Type: multipart/mixed; boundary="b"\r\n\r\n--b\r\nContent-Type: text/plain\r\n\r\nhello\r\n${attachments.join("")}--b--\r\n`
  );
};
const recordOf = (raw: Uint8Array) =>
  parseDelivery(
    raw,
    { from: null, to: null },
    "hash",
    "2026-10-21T00:00:00.000Z"
  );

/** Reads `raw`'s ranges whole, counting the bytes handed over. */
const reader =
  (raw: Uint8Array, read: { bytes: number; ranges: number }): RangeStream =>
  (range) => {
    read.bytes += range.length;
    read.ranges += 1;
    return Promise.resolve([
      raw.subarray(range.offset, range.offset + range.length),
    ]);
  };

const warnings = () => vi.spyOn(console, "warn").mockImplementation(() => {});
const skipped = (reason: string) =>
  JSON.stringify({
    outcome: "sievePartHeadersSkipped",
    reason,
    requestId: "request",
  });

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("sievePartHeaders", () => {
  it("answers every entity's fields in order, the message's own first", async () => {
    const raw = message([KIB]);
    const parts = await sievePartHeaders(
      recordOf(raw),
      reader(raw, { bytes: 0, ranges: 0 }),
      "request"
    );
    expect(
      parts?.map(
        (fields) =>
          fields.find((field) => field.name === "content-type")?.value ?? null
      )
    ).toEqual([
      'multipart/mixed; boundary="b"',
      "text/plain",
      'application/pdf; name="a0.pdf"',
    ]);
  });

  it("skips mid-size bodies: 20 attachments of 250 KiB cost ranges, not their bytes", async () => {
    const raw = message(Array.from({ length: 20 }, () => 250 * KIB));
    const read = { bytes: 0, ranges: 0 };
    const parts = await sievePartHeaders(
      recordOf(raw),
      reader(raw, read),
      "request"
    );
    expect(parts).toHaveLength(22);
    expect(read.ranges).toBe(21);
    expect(read.bytes).toBeLessThan(8 * KIB);
  });

  it("reads at most 2 MiB: 100 attachments of 250 KiB are refused before any read", async () => {
    const warn = warnings();
    const raw = message(Array.from({ length: 100 }, () => 250 * KIB));
    expect(raw.length).toBeGreaterThan(24 * MIB);
    const read = { bytes: 0, ranges: 0 };
    expect(
      await sievePartHeaders(recordOf(raw), reader(raw, read), "request")
    ).toBeNull();
    expect(read.bytes).toBeLessThanOrEqual(2 * MIB);
    expect(warn).toHaveBeenCalledWith(skipped("overBudget"));
  });

  it("answers null when the read fails or the object is missing, logging why", async () => {
    const warn = warnings();
    const record = recordOf(message([KIB]));
    expect(
      await sievePartHeaders(
        record,
        () => Promise.reject(new Error("r2 down")),
        "request"
      )
    ).toBeNull();
    expect(
      await sievePartHeaders(record, () => Promise.resolve(null), "request")
    ).toBeNull();
    expect(warn.mock.calls).toEqual([
      [skipped("failed")],
      [skipped("unreadable")],
    ]);
  });

  it("aborts the read at the 2 s deadline, so no chunk is pulled after it", async () => {
    vi.useFakeTimers();
    const warn = warnings();
    const raw = message([KIB]);
    let pulled = 0;
    // One chunk of 64 bytes every 100 ms: the whole message would take far past the deadline.
    const slow: RangeStream = (range) => {
      const chunks = async function* chunks() {
        for (let at = 0; at < range.length; at += 64) {
          // oxlint-disable-next-line no-await-in-loop, promise/avoid-new -- a slow stream
          await new Promise((resolve) => {
            setTimeout(resolve, 100);
          });
          pulled += 1;
          yield raw.subarray(
            range.offset + at,
            range.offset + Math.min(at + 64, range.length)
          );
        }
      };
      return Promise.resolve(chunks());
    };
    const pending = sievePartHeaders(recordOf(raw), slow, "request");
    await vi.advanceTimersByTimeAsync(2000);
    expect(await pending).toBeNull();
    expect(warn).toHaveBeenCalledWith(skipped("late"));
    const atDeadline = pulled;
    await vi.advanceTimersByTimeAsync(10_000);
    // The chunk in flight at the deadline is the last one pulled.
    expect(pulled).toBeLessThanOrEqual(atDeadline + 1);
    expect(pulled).toBeLessThan(Math.ceil(raw.length / 64));
  });
});
