/// <reference types="@cloudflare/vitest-plugin/types" />
/* oxlint-disable no-await-in-loop -- each chunk is flushed and inflated before the next is written */
// Platform fact, measured 2026-12-01 on workerd 1.20261012.1 (nodejs_compat, compatibility_date 2026-10-01):
// node:zlib's raw deflate in workerd is the native C++ zlib (workerd::api::node::ZlibUtil), and a Z_SYNC_FLUSH after
// each write yields output that inflates on the receiver to exactly that write, so RFC 4978 COMPRESS=DEFLATE can keep
// an IMAP session interactive.
import { Buffer } from "node:buffer";
import { promisify } from "node:util";
import zlib from "node:zlib";

import { describe, expect, test } from "vitest";

import { ZlibPump } from "../../src/imap/compress";

type Stream = zlib.DeflateRaw | zlib.InflateRaw;

// Writes `input`, sync-flushes, and returns every byte the stream produced for it.
const pump = async (stream: Stream, input: Uint8Array): Promise<Buffer> => {
  stream.write(input);
  await promisify((done: () => void) =>
    stream.flush(zlib.constants.Z_SYNC_FLUSH, done)
  )();
  const out: Buffer[] = [];
  for (
    let chunk = stream.read() as Buffer | null;
    chunk !== null;
    chunk = stream.read() as Buffer | null
  ) {
    out.push(chunk);
  }
  return Buffer.concat(out);
};

const FETCH_LINE = `* 1 FETCH (UID 41 FLAGS (\\Seen) ENVELOPE ("Mon, 30 Nov 2026 09:12:00 +0000" "Quarterly report" (("Ann" NIL "ann" "example.com")) NIL NIL (("Bob" NIL "bob" "example.org")) NIL NIL NIL "<a1@example.com>"))\r\n`;

const RESPONSES = [
  "* OK [CAPABILITY IMAP4rev1 IMAP4rev2 COMPRESS=DEFLATE IDLE] Cubby ready\r\n",
  "* 3 EXISTS\r\n* 0 RECENT\r\n* FLAGS (\\Answered \\Flagged \\Deleted \\Seen \\Draft)\r\na2 OK [READ-WRITE] SELECT completed\r\n",
  `${FETCH_LINE.repeat(20)}a3 OK FETCH completed\r\n`,
  "+ idling\r\n",
  "* 4 EXISTS\r\n",
];

const WORDS = [
  "meeting",
  "invoice",
  "attached",
  "please",
  "review",
  "thanks",
  "regards",
  "tomorrow",
  "the",
  "and",
];

// Mail-like text from a fixed linear congruential sequence, so every run compresses the same bytes.
const mailText = (bytes: number): Buffer => {
  let seed = 7;
  const lines: string[] = [];
  let size = 0;
  for (let n = 0; size < bytes; n += 1) {
    const header = `Received: from mx${n % 9}.example.net by mx.cubby.test; Mon, 30 Nov 2026 09:${String(n % 60).padStart(2, "0")}:00 +0000\r\n`;
    const picked: string[] = [];
    for (let w = 0; w < 12; w += 1) {
      seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648;
      picked.push(WORDS[seed % WORDS.length] ?? "");
    }
    const body = picked.join(" ");
    const line = `${header}Subject: Re: ${body.slice(0, 30)}\r\n\r\n${body}\r\n`;
    lines.push(line);
    size += line.length;
  }
  return Buffer.from(lines.join("")).subarray(0, bytes);
};

describe("COMPRESS=DEFLATE with node:zlib in workerd", () => {
  test("each sync-flushed response inflates to exactly itself before the next is written", async () => {
    const deflate = zlib.createDeflateRaw({
      level: 1,
      memLevel: 7,
      windowBits: 13,
    });
    const inflate = zlib.createInflateRaw({ windowBits: 15 });
    for (const response of RESPONSES) {
      const plain = Buffer.from(response);
      const wire = await pump(deflate, plain);
      // A sync flush ends on an empty stored block.
      expect(wire.subarray(-4)).toEqual(Buffer.from([0, 0, 0xff, 0xff]));
      const received = await pump(inflate, wire);
      expect(received.toString()).toBe(response);
    }
    deflate.destroy();
    inflate.destroy();
  });

  test("1 MB of mail text round-trips in 16 KB writes", async () => {
    const deflate = zlib.createDeflateRaw({
      level: 1,
      memLevel: 7,
      windowBits: 13,
    });
    const inflate = zlib.createInflateRaw({ windowBits: 15 });
    const text = mailText(1_048_576);
    const back: Buffer[] = [];
    let wireBytes = 0;
    for (let at = 0; at < text.length; at += 16_384) {
      const wire = await pump(deflate, text.subarray(at, at + 16_384));
      wireBytes += wire.length;
      back.push(await pump(inflate, wire));
    }
    expect(Buffer.concat(back).equals(text)).toBe(true);
    expect(wireBytes).toBeLessThan(text.length / 2);
    deflate.destroy();
    inflate.destroy();
  });

  test("an inflate read through ZlibPump holds a bounded buffer ahead of its reader, whatever it inflates to", async () => {
    // 64 MiB of one byte deflate to about 64 KiB: a bomb if inflated whole.
    const bomb = zlib.deflateRawSync(new Uint8Array(64 * 1024 * 1024));
    const stream = zlib.createInflateRaw({ windowBits: 15 });
    const inflate = new ZlibPump(stream);
    inflate.write(bomb, false);
    let inflated = 0;
    for (let reads = 0; reads < 8; reads += 1) {
      const out = await inflate.next();
      inflated += out?.length ?? 0;
      await scheduler.wait(5);
      // zlib stops at a full readable buffer until it is read: 64 KiB held, measured 2026-12-01.
      expect(stream.readableLength).toBeLessThanOrEqual(128 * 1024);
    }
    expect(inflated).toBeLessThanOrEqual(8 * 128 * 1024);
    inflate.close();
  });
});
