// The incremental SMTP parser. Bytes are pushed as they arrive; `next()` parses only as far as
// the next event, so a pipelined batch (RFC 2920) waits in the queue until the session has
// answered the command before it, and after `354` the session switches the following bytes to the
// DATA reader. A command line ends at CRLF or a bare LF (docs/smtp-conformance.md P4: we are the last
// SMTP hop, so no other parser reads the stream differently). No input makes `next()` throw: a
// line that is not a command is an `error` event and parsing resumes at the next line.
import { parseCommand } from "./command";
import type { Command, CommandFailure } from "./command";
import { DataReader } from "./data";
import type { DataRefusal } from "./data";
import { LIMITS } from "./limits";
import { decodeBase64 } from "./sasl";

export type ParseEvent =
  | { kind: "command"; command: Command }
  | ({ kind: "error" } & CommandFailure)
  /** A SASL response after `334`; null when the client cancelled with `*` (501 5.0.0). */
  | { kind: "authResponse"; response: Uint8Array | null }
  /** Stored message bytes, CRLF line ends, un-stuffed; the caller's to keep. */
  | { kind: "data"; bytes: Uint8Array }
  /** CRLF "." CRLF was read; `size` is the stored bytes. Discard the message when refused. */
  | { kind: "dataEnd"; size: number; refusal: DataRefusal | null }
  /** DATA passed `LIMITS.dataHard`: answer 552 5.3.4 and close. No event follows. */
  | { kind: "dataAborted" };

const CR = 0x0d;
const LF = 0x0a;
const EMPTY = new Uint8Array(0);
/** SP and HTAB, dropped from a line's end. */
const BLANKS: ReadonlySet<number> = new Set([0x20, 0x09]);

export class CommandParser {
  /** Bytes the parser examined, so tests can show its work linear in its input. */
  work = 0;

  private readonly chunks: Uint8Array[] = [];
  private head = 0;
  private offset = 0;
  private ended = false;
  private mode: "command" | "auth" | "data" = "command";
  private reader: DataReader | null = null;
  private pending: ParseEvent | null = null;
  // The line being read.
  private readonly line = new Uint8Array(LIMITS.authLine);
  private length = 0;
  /** Bytes of the line taken so far, CRs included. */
  private lineBytes = 0;
  /** Past its cap: the rest of the line is discarded unread. */
  private skipping = false;
  private afterCr = false;
  private bareCr = false;
  /** Whether the last line ended with a bare LF, so DATA's first line follows one. */
  private lastBareLf = false;

  /** Queues received bytes; after `dataAborted` they are dropped. */
  push(bytes: Uint8Array): void {
    if (this.ended || bytes.length === 0) {
      return;
    }
    // Parsed chunks are let go of once all are used, or once 64 have gathered.
    if (this.head === this.chunks.length || this.head > 64) {
      this.chunks.splice(0, this.head);
      this.head = 0;
    }
    this.chunks.push(bytes);
  }

  /** After `334`: the next line is the client's SASL response. */
  expectAuthResponse(): void {
    this.mode = "auth";
  }

  /** After `354`: the following bytes are the message, stored up to `maxSize` bytes. */
  startData(maxSize: number): void {
    this.mode = "data";
    this.reader = new DataReader(maxSize, this.lastBareLf);
  }

  /** The next event, or null when more input is needed or the connection is to close. */
  next(): ParseEvent | null {
    if (this.ended) {
      return null;
    }
    const { pending } = this;
    if (pending) {
      this.pending = null;
      return pending;
    }
    return this.reader ? this.nextData(this.reader) : this.nextLine();
  }

  /** Takes `n` bytes of the head chunk, and lets go of the chunk once it is used up. */
  private advance(n: number): void {
    this.offset += n;
    if (this.offset === this.chunks[this.head]?.length) {
      this.chunks[this.head] = EMPTY;
      this.head += 1;
      this.offset = 0;
    }
  }

  /** Bytes received and not yet parsed. */
  get queued(): number {
    let bytes = 0;
    for (let i = this.head; i < this.chunks.length; i += 1) {
      bytes += this.chunks[i]?.length ?? 0;
    }
    return bytes - this.offset;
  }

  private nextLine(): ParseEvent | null {
    while (this.head < this.chunks.length) {
      const chunk = this.chunks[this.head] as Uint8Array;
      const start = this.offset;
      let i = start;
      let stop: "line" | "tooLong" | null = null;
      while (i < chunk.length && stop === null) {
        stop = this.lineByte(chunk[i] as number);
        i += 1;
      }
      this.work += i - start;
      this.advance(i - start);
      if (stop === "tooLong") {
        return {
          error: "tooLong",
          kind: "error",
          verb: this.isAuth() ? "AUTH" : null,
        };
      }
      const event = stop === "line" ? this.endLine() : null;
      if (event) {
        return event;
      }
    }
    return null;
  }

  /** Takes one byte of a command line; says when it ended the line or passed the cap. */
  private lineByte(b: number): "line" | "tooLong" | null {
    if (b === LF) {
      return "line";
    }
    if (this.skipping) {
      return null;
    }
    // Every byte counts toward the cap, a CR too, with room for the CR of the line's CRLF.
    if (this.lineBytes >= this.cap() + (b === CR ? 1 : 0)) {
      this.skipping = true;
      return "tooLong";
    }
    this.lineBytes += 1;
    this.bareCr ||= this.afterCr;
    this.afterCr = b === CR;
    if (b !== CR) {
      this.line[this.length] = b;
      this.length += 1;
    }
    return null;
  }

  private isAuth(): boolean {
    return (
      this.mode === "auth" ||
      String.fromCodePoint(...this.line.subarray(0, 5)).toUpperCase() ===
        "AUTH "
    );
  }

  private cap(): number {
    return this.lineBytes < LIMITS.line || !this.isAuth()
      ? LIMITS.line
      : LIMITS.authLine;
  }

  /** The event a finished line makes; null for the end of a line already answered as too long. */
  private endLine(): ParseEvent | null {
    const { skipping, bareCr, mode } = this;
    const text = this.takeLine();
    if (skipping) {
      return null;
    }
    if (bareCr) {
      return {
        error: "bareCr",
        kind: "error",
        verb: mode === "auth" ? "AUTH" : null,
      };
    }
    if (mode === "auth") {
      const response = text === "*" ? null : decodeBase64(text);
      return response || text === "*"
        ? { kind: "authResponse", response }
        : { error: "base64", kind: "error", verb: "AUTH" };
    }
    const result = parseCommand(text);
    return "error" in result
      ? { ...result, kind: "error" }
      : { command: result, kind: "command" };
  }

  /** The finished line's text without its trailing blanks, and the state reset for the next. */
  private takeLine(): string {
    this.lastBareLf = !this.afterCr;
    // Trailing blanks go from the end back, so the trim looks at each blank once.
    let end = this.length;
    while (end > 0 && BLANKS.has(this.line[end - 1] as number)) {
      end -= 1;
    }
    const text = String.fromCodePoint(...this.line.subarray(0, end));
    this.work += this.length + 1;
    this.length = 0;
    this.lineBytes = 0;
    this.skipping = false;
    this.afterCr = false;
    this.bareCr = false;
    this.mode = "command";
    return text;
  }

  private nextData(reader: DataReader): ParseEvent | null {
    while (this.head < this.chunks.length) {
      const chunk = this.chunks[this.head] as Uint8Array;
      // Stop exactly one byte past the hard cap, whatever the chunking.
      const room = LIMITS.dataHard + 1 - reader.received;
      const { stored, used } = reader.write(
        chunk.subarray(this.offset, this.offset + room)
      );
      this.work += used;
      this.advance(used);
      const data: ParseEvent = { bytes: stored, kind: "data" };
      if (reader.ended) {
        this.reader = null;
        this.mode = "command";
        const end: ParseEvent = {
          kind: "dataEnd",
          refusal: reader.refusal,
          size: reader.size,
        };
        if (stored.length === 0) {
          return end;
        }
        this.pending = end;
        return data;
      }
      if (reader.received > LIMITS.dataHard) {
        this.ended = true;
        return { kind: "dataAborted" };
      }
      if (stored.length > 0) {
        return data;
      }
    }
    return null;
  }
}
