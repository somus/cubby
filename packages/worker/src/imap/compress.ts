/* oxlint-disable max-classes-per-file -- the inflating reader is built on the pump beside it */
// RFC 4978 COMPRESS=DEFLATE over node:zlib (docs/imap-conformance.md X6). workerd's zlib is the native
// C++ one, and a Z_SYNC_FLUSH ends each response batch on a byte boundary the client inflates at once
// (test/workerd/imap-compress-deflate.test.ts).
import zlib from "node:zlib";

/**
 * One zlib stream driven a write at a time, its output read as it comes: zlib stops at a full
 * readable buffer until it is read, so what a stream holds ahead of its reader stays bounded.
 */
export class ZlibPump {
  readonly #stream: zlib.DeflateRaw | zlib.InflateRaw;
  /** Whether the last write is still being processed. */
  #writing = false;
  #error: Error | null = null;
  #wake: (() => void) | null = null;

  constructor(stream: zlib.DeflateRaw | zlib.InflateRaw) {
    this.#stream = stream;
    stream.on("readable", () => this.#wake?.());
    stream.on("error", (error: Error) => {
      this.#error ??= error;
      this.#wake?.();
    });
  }

  /**
   * Writes `bytes`, and with `flush` a Z_SYNC_FLUSH after them. Read `next()` to its null before
   * the next write.
   */
  write(bytes: Uint8Array, flush: boolean): void {
    this.#writing = true;
    const done = () => {
      this.#writing = false;
      this.#wake?.();
    };
    if (!flush) {
      this.#stream.write(bytes, done);
      return;
    }
    if (bytes.length > 0) {
      this.#stream.write(bytes);
    }
    this.#stream.flush(zlib.constants.Z_SYNC_FLUSH, done);
  }

  /** The next output of what was written; null once all of it has been read. */
  async next(): Promise<Uint8Array | null> {
    for (;;) {
      if (this.#error !== null) {
        throw this.#error;
      }
      const out = this.#stream.read() as Uint8Array | null;
      if (out !== null) {
        return out;
      }
      if (!this.#writing) {
        return null;
      }
      // oxlint-disable-next-line no-await-in-loop, promise/avoid-new -- settled by the stream's next event
      await new Promise<void>((resolve) => {
        this.#wake = resolve;
      });
      this.#wake = null;
    }
  }

  /** Frees the stream's native memory. */
  close(): void {
    this.#stream.destroy();
  }
}

/**
 * The session's deflate: level 1 and a 2^13 window, about 102 KiB of native memory (measured in
 * Node 26, 2026-12-01).
 */
export const sessionDeflate = (): ZlibPump =>
  new ZlibPump(
    zlib.createDeflateRaw({ level: 1, memLevel: 7, windowBits: 13 })
  );

/**
 * The client's bytes after COMPRESS, inflated, read as a stream reader's are. `carried` are the
 * bytes that arrived behind the COMPRESS command, already compressed.
 */
export class InflatingReader {
  /** The client chooses its own window, so the inflate takes 2^15: about 40 KiB. */
  readonly #pump = new ZlibPump(zlib.createInflateRaw({ windowBits: 15 }));
  readonly #reader: ReadableStreamDefaultReader<Uint8Array>;
  readonly #carried: Uint8Array[];

  constructor(
    reader: ReadableStreamDefaultReader<Uint8Array>,
    carried: Uint8Array[]
  ) {
    this.#reader = reader;
    this.#carried = carried;
  }

  async read(): Promise<ReadableStreamReadResult<Uint8Array>> {
    for (;;) {
      // oxlint-disable-next-line no-await-in-loop -- one write's output before the next write
      const out = await this.#pump.next();
      if (out !== null) {
        return { done: false, value: out };
      }
      const carried = this.#carried.shift();
      // oxlint-disable-next-line no-await-in-loop -- input is read only once the inflated bytes are taken
      const raw = carried ? { value: carried } : await this.#reader.read();
      if (raw.value === undefined) {
        return { done: true, value: undefined };
      }
      this.#pump.write(raw.value, false);
    }
  }

  close(): void {
    this.#pump.close();
  }
}
