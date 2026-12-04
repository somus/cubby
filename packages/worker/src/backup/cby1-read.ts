import { concatBytes } from "@cubby/mime";

/* oxlint-disable no-await-in-loop -- frames are read and decrypted in order */
import { backupKey } from "./cby1";

/** A gzip member's bytes, by the runtime's native zlib. */
const gunzip = async (bytes: Uint8Array): Promise<Uint8Array> =>
  new Uint8Array(
    await new Response(
      new Blob([bytes]).stream().pipeThrough(new DecompressionStream("gzip"))
    ).arrayBuffer()
  );

/**
 * The CBY1 reader (format in `./cby1.ts`), for restore: it reads a dump from R2 by byte ranges, a
 * window at a time, skips padding frames without reading them, decrypts each data frame under its
 * additional data `<scope>|<date>|<index>` (so a frame dropped, reordered or taken from another
 * scope or day fails), and joins the pieces of a split row back into its `{ table, row }` line. A
 * position (`Cby1Cursor`) is the byte offset of the next frame and the index of the next data frame,
 * so a reader resumed from a saved one continues where the last stopped.
 */
export interface Cby1Cursor {
  offset: number;
  frame: number;
}

/** One row line of a dump. */
export interface Cby1Row {
  table: string;
  row: Record<string, string | number | null>;
}

/** What one data frame held: its row lines, and the header (frame 0) or trailer (last) line. */
export interface Cby1Frame {
  index: number;
  rows: Cby1Row[];
  header?: Record<string, unknown>;
  trailer?: Record<string, unknown>;
  /** The row split across frames is still open after this frame. */
  splitOpen: boolean;
  /** The frame's plaintext after its header line: the row lines a Directory backup's digest chains. */
  lines: Uint8Array;
}

/** The prefix of the error a dump the reader cannot accept throws: a wrong key, a bad frame. */
export const UNREADABLE = "backupUnreadable:";

/** A dump the reader cannot accept; the restore fails with the reason rather than retrying. */
const unreadable = (reason: string): Error =>
  new Error(`${UNREADABLE}${reason}`);

/** R2 bytes read per range request: about one multipart part, so most parts take one read. */
const WINDOW = 6 * 1024 * 1024;
const FRAME_HEADER = 5;
/** The file header at its longest: `CBY1`, the key id's length byte and a key id of up to 255 bytes. */
const FILE_HEADER_MAX = 5 + 255;
const decoder = new TextDecoder();
const encoder = new TextEncoder();

const fromBase64 = (text: string): Uint8Array =>
  Uint8Array.from(atob(text), (c) => c.codePointAt(0) ?? 0);

export class Cby1Reader {
  readonly #bucket: R2Bucket;
  readonly #key: string;
  readonly #scope: string;
  readonly #date: string;
  #crypto: CryptoKey | null = null;
  #cursor: Cby1Cursor;
  #size = 0;
  #window: { offset: number; bytes: Uint8Array } | null = null;
  /** Pieces of a split row read so far. */
  #pieces: Uint8Array[] = [];
  #pieceTable: string | null = null;

  constructor(
    bucket: R2Bucket,
    key: string,
    scope: string,
    date: string,
    cursor: Cby1Cursor | null = null
  ) {
    this.#bucket = bucket;
    this.#key = key;
    this.#scope = scope;
    this.#date = date;
    this.#cursor = cursor ?? { frame: 0, offset: 0 };
  }

  get cursor(): Cby1Cursor {
    return { ...this.#cursor };
  }

  /** Bytes `[offset, offset + length)` of the object, from the window or one range read. */
  async #bytes(offset: number, length: number): Promise<Uint8Array> {
    const window = this.#window;
    if (
      window &&
      offset >= window.offset &&
      offset + length <= window.offset + window.bytes.length
    ) {
      return window.bytes.subarray(
        offset - window.offset,
        offset - window.offset + length
      );
    }
    if (offset + length > this.#size) {
      throw unreadable("truncated");
    }
    const bytes = await this.#range(
      offset,
      Math.min(Math.max(length, WINDOW), this.#size - offset)
    );
    this.#window = { bytes, offset };
    if (bytes.length < length) {
      throw unreadable("truncated");
    }
    return bytes.subarray(0, length);
  }

  /** Bytes `[offset, offset + length)` of the object in one range read. */
  async #range(offset: number, length: number): Promise<Uint8Array> {
    const object = await this.#bucket.get(this.#key, {
      range: { length, offset },
    });
    if (!object) {
      throw unreadable("missing");
    }
    return new Uint8Array(await object.arrayBuffer());
  }

  /** Checks the file header and the key id; positions the cursor at the first frame. */
  async open(secret: string): Promise<void> {
    const { id, key } = await backupKey(secret, "decrypt");
    this.#crypto = key;
    const found = await this.#bucket.head(this.#key);
    if (!found) {
      throw unreadable("missing");
    }
    this.#size = found.size;
    if (this.#size < 5) {
      throw unreadable("truncated");
    }
    // A reader resumed past the header reads only the header, not a window before its frames.
    const length = Math.min(FILE_HEADER_MAX, this.#size);
    const start =
      this.#cursor.offset === 0
        ? await this.#bytes(0, length)
        : await this.#range(0, length);
    if (decoder.decode(start.subarray(0, 4)) !== "CBY1") {
      throw unreadable("notCby1");
    }
    const idLength = start[4] ?? 0;
    if (start.length < 5 + idLength) {
      throw unreadable("truncated");
    }
    const keyId = decoder.decode(start.subarray(5, 5 + idLength));
    if (keyId !== id) {
      throw unreadable(`keyMismatch:${keyId}`);
    }
    if (this.#cursor.offset === 0) {
      this.#cursor = { frame: 0, offset: 5 + idLength };
    }
  }

  /** The next data frame, or null past the last frame of the object. */
  async next(): Promise<Cby1Frame | null> {
    const key = this.#crypto;
    if (!key) {
      throw new Error("open the reader first");
    }
    for (;;) {
      const { offset, frame } = this.#cursor;
      if (offset >= this.#size) {
        return null;
      }
      const head = await this.#bytes(offset, FRAME_HEADER);
      const [type] = head;
      const length = new DataView(
        head.buffer,
        head.byteOffset,
        FRAME_HEADER
      ).getUint32(1);
      const body = offset + FRAME_HEADER;
      if (type === 0) {
        this.#cursor = { frame, offset: body + length };
        continue;
      }
      if (type !== 1 || length < 12) {
        throw unreadable(`badFrame:${offset}`);
      }
      const sealed = await this.#bytes(body, length);
      let plain: Uint8Array;
      try {
        plain = await gunzip(
          new Uint8Array(
            await crypto.subtle.decrypt(
              {
                additionalData: encoder.encode(
                  `${this.#scope}|${this.#date}|${frame}`
                ),
                iv: sealed.subarray(0, 12),
                name: "AES-GCM",
              },
              key,
              sealed.subarray(12)
            )
          )
        );
      } catch {
        throw unreadable(`frameRejected:${frame}`);
      }
      this.#cursor = { frame: frame + 1, offset: body + length };
      return this.#parse(frame, plain);
    }
  }

  #parse(index: number, plain: Uint8Array): Cby1Frame {
    const out: Cby1Frame = {
      index,
      // Frame 0 starts with the header line, which a JSON line's newline ends.
      lines: index === 0 ? plain.subarray(plain.indexOf(10) + 1) : plain,
      rows: [],
      splitOpen: false,
    };
    for (const text of decoder.decode(plain).split("\n")) {
      if (text !== "") {
        this.#line(out, JSON.parse(text) as Record<string, unknown>);
      }
    }
    out.splitOpen = this.#pieceTable !== null;
    return out;
  }

  /** Takes one line of a frame into it: a row, a split row's piece, the header or the trailer. */
  #line(out: Cby1Frame, line: Record<string, unknown>): void {
    if (typeof line.chunk === "string") {
      this.#piece(out, line);
      return;
    }
    if (this.#pieceTable !== null) {
      throw unreadable("splitRowBroken");
    }
    if (typeof line.table === "string" && line.row) {
      out.rows.push(line as unknown as Cby1Row);
    } else if (line.end === true) {
      out.trailer = line;
    } else if (out.index === 0 && out.header === undefined) {
      out.header = line;
    } else {
      throw unreadable(`badLine:${out.index}`);
    }
  }

  /** One piece of a split row; the last joins them into the row line. */
  #piece(out: Cby1Frame, line: Record<string, unknown>): void {
    const table = String(line.table);
    if (this.#pieceTable !== null && this.#pieceTable !== table) {
      throw unreadable("splitRowBroken");
    }
    this.#pieceTable = table;
    this.#pieces.push(fromBase64(String(line.chunk)));
    if (line.last !== true) {
      return;
    }
    const joined = JSON.parse(
      decoder.decode(concatBytes(this.#pieces))
    ) as Cby1Row;
    if (joined.table !== table) {
      throw unreadable("splitRowBroken");
    }
    out.rows.push(joined);
    this.#pieces = [];
    this.#pieceTable = null;
  }
}
