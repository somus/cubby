/* oxlint-disable no-await-in-loop -- streaming is sequential */
import { partDecoder, sizeCounter } from "@cubby/mime";
import type { TransferEncoding } from "@cubby/model";

/**
 * Incrementally removes a MIME Content-Transfer-Encoding from an R2 body stream with the decoder
 * Email/get renders with, so a part blob holds the bytes its body value was read from.
 */
export const decodePartStream = (
  stream: ReadableStream<Uint8Array>,
  encoding: TransferEncoding
): ReadableStream<Uint8Array> => {
  if (encoding !== "base64" && encoding !== "qp") {
    return stream;
  }
  const decode = partDecoder(encoding);
  return stream.pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      flush(controller) {
        const tail = decode(new Uint8Array(), true);
        if (tail.byteLength > 0) {
          controller.enqueue(tail);
        }
      },
      transform(chunk, controller) {
        const decoded = decode(chunk, false);
        if (decoded.byteLength > 0) {
          controller.enqueue(decoded);
        }
      },
    })
  );
};

/**
 * The length of what `decodePartStream` streams for the part. Base64 is counted from its encoded
 * bytes without decoding them. Quoted-printable is decoded and counted: its stream lets a run
 * longer than QP_HELD_MAX go as text, where the whole part's count drops it as trailing white
 * space.
 */
export const decodedStreamSize = async (
  stream: ReadableStream<Uint8Array>,
  encoding: TransferEncoding
): Promise<number> => {
  const counter = encoding === "base64" ? sizeCounter(encoding) : null;
  let size = 0;
  for await (const chunk of counter
    ? stream
    : decodePartStream(stream, encoding)) {
    size += chunk.byteLength;
    counter?.take(chunk, 0, chunk.byteLength);
  }
  return counter ? counter.finish(true) : size;
};

/** Streams exactly `length` bytes after skipping `offset`, then cancels the source. */
export const sliceStream = (
  stream: ReadableStream<Uint8Array>,
  offset: number,
  length: number
): ReadableStream<Uint8Array> => {
  let skipped = 0;
  let emitted = 0;
  const reader = stream.getReader();
  return new ReadableStream<Uint8Array>({
    async cancel(reason) {
      await reader.cancel(reason);
    },
    async pull(controller) {
      while (emitted < length) {
        const chunk = await reader.read();
        if (chunk.done) {
          controller.close();
          return;
        }
        const start = Math.min(chunk.value.byteLength, offset - skipped);
        skipped += start;
        if (start === chunk.value.byteLength) {
          continue;
        }
        const available = chunk.value.subarray(start);
        const take = Math.min(available.byteLength, length - emitted);
        controller.enqueue(available.subarray(0, take));
        emitted += take;
        if (emitted === length) {
          await reader.cancel();
          controller.close();
        }
        return;
      }
      controller.close();
    },
  });
};
