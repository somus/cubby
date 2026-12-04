// A scripted IMAP client for transcript tests: it writes command lines and reads responses until
// the command's tagged answer, literals included, over any pair of streams (a forwarded `connect()`
// socket or an in-memory transport).
import zlib from "node:zlib";

import { ZlibPump } from "../../src/imap/compress";
import type { MailTransport } from "../../src/mail-session/transport";

const encoder = new TextEncoder();
const decoder = new TextDecoder();

export class ImapClient {
  readonly #reader: ReadableStreamDefaultReader<Uint8Array>;
  readonly #writer: WritableStreamDefaultWriter<Uint8Array>;
  #held = new Uint8Array();
  #ended = false;
  /** Writes complete only once the server reads them, so none is awaited before reading. */
  #writes: Promise<unknown> = Promise.resolve();
  /** COMPRESS=DEFLATE's streams once it is on (RFC 4978); `#carried` is input read before it. */
  #deflate: ZlibPump | null = null;
  #inflate: ZlibPump | null = null;
  #carried: Uint8Array | null = null;
  /** Compressed bytes received, once COMPRESS is on. */
  wireBytes = 0;

  constructor(
    readable: ReadableStream<Uint8Array>,
    writable: WritableStream<Uint8Array>
  ) {
    this.#reader = readable.getReader();
    this.#writer = writable.getWriter();
  }

  /** Sends bytes, unawaited; deflated and sync-flushed once COMPRESS is on. */
  write(text: string | Uint8Array): void {
    const bytes = typeof text === "string" ? encoder.encode(text) : text;
    const previous = this.#writes;
    const deflate = this.#deflate;
    this.#writes = (async () => {
      await previous;
      try {
        if (deflate === null) {
          await this.#writer.write(bytes);
          return;
        }
        deflate.write(bytes, true);
        for (
          let out = await deflate.next();
          out;
          // oxlint-disable-next-line no-await-in-loop -- the deflate's output in order
          out = await deflate.next()
        ) {
          // oxlint-disable-next-line no-await-in-loop -- one chunk after another
          await this.#writer.write(out);
        }
      } catch {
        // The server closed; a read reports it.
      }
    })();
  }

  /**
   * Turns COMPRESS=DEFLATE on after its OK (RFC 4978 §3): what is written from now on is deflated
   * through `deflate`, which may already have made the bytes sent with the command, and what is
   * read, the bytes held past the OK included, inflated.
   */
  compress(
    deflate = new ZlibPump(zlib.createDeflateRaw({ windowBits: 15 }))
  ): void {
    this.#deflate = deflate;
    this.#inflate = new ZlibPump(zlib.createInflateRaw({ windowBits: 15 }));
    this.#carried = this.#held.length > 0 ? this.#held : null;
    this.#held = new Uint8Array();
  }

  /** Whether the server closed the connection. */
  get ended(): boolean {
    return this.#ended;
  }

  /** The next bytes the server sent, inflated once COMPRESS is on; null at the end of input. */
  async #next(): Promise<Uint8Array | null> {
    const inflate = this.#inflate;
    if (inflate === null) {
      const { done, value } = await this.#reader.read();
      return done ? null : value;
    }
    for (;;) {
      // oxlint-disable-next-line no-await-in-loop -- one write's output before the next write
      const out = await inflate.next();
      if (out !== null) {
        return out;
      }
      const carried = this.#carried;
      this.#carried = null;
      // oxlint-disable-next-line no-await-in-loop -- input is read once the inflated bytes are taken
      const read = carried ? { value: carried } : await this.#reader.read();
      const raw = read.value;
      if (raw === undefined) {
        return null;
      }
      this.wireBytes += raw.length;
      inflate.write(raw, false);
    }
  }

  async #fill(): Promise<boolean> {
    const value = await this.#next();
    if (value === null) {
      this.#ended = true;
      return false;
    }
    const next = new Uint8Array(this.#held.length + value.length);
    next.set(this.#held);
    next.set(value, this.#held.length);
    this.#held = next;
    return true;
  }

  /** The next `count` bytes, or null when the input ends first. */
  async #take(count: number): Promise<Uint8Array | null> {
    while (this.#held.length < count) {
      // oxlint-disable-next-line no-await-in-loop -- input arrives in chunks
      if (!(await this.#fill())) {
        return null;
      }
    }
    const bytes = this.#held.slice(0, count);
    this.#held =
      count === this.#held.length
        ? new Uint8Array()
        : this.#held.subarray(count);
    return bytes;
  }

  /** The bytes up to and including the next LF, or null when the input ends first. */
  async #rawLine(): Promise<string | null> {
    let lf = this.#held.indexOf(0x0a);
    while (lf === -1) {
      // oxlint-disable-next-line no-await-in-loop -- input arrives in chunks
      if (!(await this.#fill())) {
        return null;
      }
      lf = this.#held.indexOf(0x0a);
    }
    const bytes = (await this.#take(lf + 1)) as Uint8Array;
    return decoder.decode(bytes);
  }

  /** The next response line with its literals inline; null at the end of input. */
  async line(): Promise<string | null> {
    let out = "";
    for (;;) {
      // oxlint-disable-next-line no-await-in-loop -- a line and its literals in order
      const text = await this.#rawLine();
      if (text === null) {
        return out === "" ? null : out;
      }
      out += text;
      const size = /\{(?<size>\d+)\}\r\n$/u.exec(text)?.groups?.size;
      if (size === undefined) {
        return out.replace(/\r\n$/u, "");
      }
      // oxlint-disable-next-line no-await-in-loop -- the literal before the rest of its line
      const literal = await this.#take(Number(size));
      if (literal === null) {
        return out;
      }
      out += decoder.decode(literal);
    }
  }

  /** Lines until one starts with `prefix`, that one included. */
  async until(prefix: string): Promise<string[]> {
    const lines: string[] = [];
    for (;;) {
      // oxlint-disable-next-line no-await-in-loop -- lines in order
      const line = await this.line();
      if (line === null) {
        return lines;
      }
      lines.push(line);
      if (line.startsWith(prefix)) {
        return lines;
      }
    }
  }

  /** Sends `<tag> <command>` and reads to its tagged answer. */
  run(tag: string, command: string): Promise<string[]> {
    this.write(`${tag} ${command}\r\n`);
    return this.until(`${tag} `);
  }

  async close(): Promise<void> {
    this.#deflate?.close();
    this.#inflate?.close();
    await this.#writer.close().catch(() => {
      // Already closed.
    });
    await this.#reader.cancel().catch(() => {
      // Already closed.
    });
  }
}

/** The writes a session made to its transport, and their bytes. */
export interface OutputCount {
  writes: number;
  bytes: number;
}

/** `writable` behind a stream that counts each write made to it into `count`. */
export const countedWritable = (
  writable: WritableStream<Uint8Array>,
  count: OutputCount
): WritableStream<Uint8Array> => {
  const writer = writable.getWriter();
  return new WritableStream<Uint8Array>({
    abort: (reason) => writer.abort(reason),
    close: () => writer.close(),
    write: (chunk) => {
      count.writes += 1;
      count.bytes += chunk.length;
      return writer.write(chunk);
    },
  });
};

/** A transport and the client end of it, in memory, for driving a session without `connect()`. */
export const memoryTransport = (
  options: {
    secure?: boolean;
    remoteAddress?: string | null;
    /** Counts the session's writes to the client. */
    output?: OutputCount;
  } = {}
): { transport: MailTransport; client: ImapClient } => {
  const toServer = new TransformStream<Uint8Array, Uint8Array>();
  const toClient = new TransformStream<Uint8Array, Uint8Array>();
  const transport: MailTransport = {
    // The session closes its writer itself, which ends the client's input.
    close: () => Promise.resolve(),
    readable: toServer.readable,
    remoteAddress: options.remoteAddress ?? null,
    secure: options.secure ?? true,
    source: "binding",
    writable: options.output
      ? countedWritable(toClient.writable, options.output)
      : toClient.writable,
  };
  return {
    client: new ImapClient(toClient.readable, toServer.writable),
    transport,
  };
};
