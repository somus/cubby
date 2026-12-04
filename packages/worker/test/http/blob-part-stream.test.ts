/* oxlint-disable no-await-in-loop, node/callback-return -- boundary and encoding cases intentionally run with fresh streams */
import { decodePart } from "@cubby/mime";
import type { TransferEncoding } from "@cubby/model";
import { describe, expect, test } from "vitest";

import {
  decodedStreamSize,
  decodePartStream,
  sliceStream,
} from "../../src/http/blob-part-stream";

const encoder = new TextEncoder();

const chunks = (
  bytes: Uint8Array,
  boundaries: readonly number[]
): ReadableStream<Uint8Array> => {
  let start = 0;
  return new ReadableStream<Uint8Array>({
    start(controller) {
      for (const end of [...boundaries, bytes.byteLength]) {
        controller.enqueue(bytes.subarray(start, end));
        start = end;
      }
      controller.close();
    },
  });
};

const read = async (stream: ReadableStream<Uint8Array>): Promise<Uint8Array> =>
  new Uint8Array(await new Response(stream).arrayBuffer());

const expectEveryBoundary = async (
  source: string,
  encoding: TransferEncoding
): Promise<void> => {
  const bytes = encoder.encode(source);
  const expected = decodePart(bytes, encoding);
  for (let boundary = 0; boundary <= bytes.byteLength; boundary += 1) {
    // oxlint-disable-next-line no-await-in-loop -- each boundary is an independent stream
    const decoded = await read(
      decodePartStream(chunks(bytes, [boundary]), encoding)
    );
    expect(decoded, `boundary ${boundary}`).toEqual(expected);
    expect(
      await decodedStreamSize(chunks(bytes, [boundary]), encoding),
      `boundary ${boundary}`
    ).toBe(expected.length);
  }
  expect(
    await read(
      decodePartStream(
        chunks(
          bytes,
          Array.from({ length: bytes.byteLength - 1 }, (_, index) => index + 1)
        ),
        encoding
      )
    )
  ).toEqual(expected);
};

describe("streaming MIME part decoders", () => {
  test("base64 decoding is invariant across arbitrary chunk boundaries", async () => {
    await expectEveryBoundary(
      "SGVsbG8sIHdvcmxkIQ==\r\nYW5vdGhlciBsaW5lCg==",
      "base64"
    );
  });

  test("quoted-printable decoding is invariant across arbitrary chunk boundaries", async () => {
    await expectEveryBoundary(
      "first=20line =\r\ncontinued=0Asecond=09line  \r\nlast=3Dvalue",
      "qp"
    );
  });

  test("7bit and 8bit streams pass bytes through unchanged", async () => {
    const bytes = new Uint8Array([0, 1, 127, 128, 255]);
    for (const encoding of ["7bit", "8bit"] as const) {
      // oxlint-disable-next-line no-await-in-loop -- each encoding owns a fresh stream
      expect(
        await read(decodePartStream(chunks(bytes, [1, 3]), encoding))
      ).toEqual(bytes);
    }
  });

  test("counts and slices without retaining the complete source", async () => {
    const bytes = encoder.encode("0123456789");
    expect(await decodedStreamSize(chunks(bytes, [2, 7]), "8bit")).toBe(10);
    expect(await read(sliceStream(chunks(bytes, [2, 7]), 3, 4))).toEqual(
      encoder.encode("3456")
    );
  });

  test("counts what the stream sends for a quoted-printable run longer than the hold", async () => {
    for (const source of [
      `abc${" ".repeat(200_000)}\r\nxyz`,
      `a=${" ".repeat(70_000)}\r\nb`,
    ]) {
      const bytes = encoder.encode(source);
      for (const cuts of [
        [65_536, 131_072, 196_608],
        [1, 4099, 70_001],
      ]) {
        const streamed = await read(
          decodePartStream(chunks(bytes, cuts), "qp")
        );
        expect(await decodedStreamSize(chunks(bytes, cuts), "qp")).toBe(
          streamed.byteLength
        );
      }
    }
  });

  test("quoted-printable matches the batch decoder on edge cases at every boundary", async () => {
    for (const source of [
      "a=\r\nb",
      "a= \t\r\nb",
      "a = \r \nb",
      "a \r \r\nb",
      "=4\r\n=41=4=3d==41",
      "x=\ry\n",
      "trailing   ",
      "end=",
      "end=4",
      "end= \r",
      "line\r\r\nnext\n",
      "=\n=\r\n",
    ]) {
      await expectEveryBoundary(source, "qp");
    }
  });

  test("quoted-printable matches the batch decoder on generated input", async () => {
    const alphabet = ["=", "4", "1", "a", "F", " ", "\t", "\r", "\n", "x"];
    let seed = 7;
    const next = () => {
      seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648;
      return seed;
    };
    for (let round = 0; round < 200; round += 1) {
      const length = 1 + (next() % 24);
      const source = Array.from(
        { length },
        () => alphabet[next() % alphabet.length]
      ).join("");
      const bytes = encoder.encode(source);
      const boundary = next() % (bytes.byteLength + 1);
      expect(
        await read(decodePartStream(chunks(bytes, [boundary]), "qp")),
        JSON.stringify(source)
      ).toEqual(decodePart(bytes, "qp"));
    }
  });
});
