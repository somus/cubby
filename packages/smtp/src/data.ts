// The DATA reader (docs/smtp-conformance.md P4 and P5). A line ends at CRLF or at a bare LF; a line starting
// with `.` loses that dot (RFC 5321 §4.5.2) and every line is stored with CRLF. Data ends only at
// CRLF "." CRLF (§4.1.1.4). A lone `.` line that starts or ends with a bare LF is an SMTP smuggling
// attempt: it neither ends data nor is stored, and refuses the message. A bare CR, a NUL, a line
// past `LIMITS.dataLine` and a message past its size refuse it too. Every byte is looked at once
// in one state machine, so the result is the same however the input is chunked.
import { LIMITS } from "./limits";

/** Why the message is refused, found at the end of data: `size` is 552 5.3.4, the rest 554 5.6.0. */
export type DataRefusal = "size" | "bareCr" | "nul" | "longLine" | "smuggling";

const CR = 0x0d;
const LF = 0x0a;
const DOT = 0x2e;
const EMPTY = new Uint8Array(0);

// Where the reader is: at a line's start, after its leading dot, after that dot and a CR, inside
// the line, or after a CR inside it.
const LINE_START = 0;
const AFTER_DOT = 1;
const AFTER_DOT_CR = 2;
const BODY = 3;
const AFTER_CR = 4;

/**
 * The most stored bytes a chunk can make: one per byte, one more per bare LF (stored as CRLF),
 * and one for a CR the chunk before held back. A stored chunk is a view of this buffer, so it
 * keeps the buffer alive; sized this way, only removed dots are slack.
 */
const capacity = (input: Uint8Array): number => {
  let size = input.length + 1;
  for (let lf = input.indexOf(LF); lf !== -1; lf = input.indexOf(LF, lf + 1)) {
    if (input[lf - 1] !== CR) {
      size += 1;
    }
  }
  return size;
};

export class DataReader {
  /** Bytes stored so far, after un-stuffing and line-end normalisation. */
  size = 0;
  /** Bytes taken as sent. */
  received = 0;
  refusal: DataRefusal | null = null;
  /** Whether CRLF "." CRLF was read; the reader takes nothing after it. */
  ended = false;

  private readonly maxSize: number;
  private state = LINE_START;
  /** Whether the line before ended with a bare LF; at the start, the DATA command's line. */
  private afterBareLf: boolean;
  private lineBytes = 0;
  private out: Uint8Array = EMPTY;
  private at = 0;

  constructor(maxSize: number, afterBareLf: boolean) {
    this.maxSize = maxSize;
    this.afterBareLf = afterBareLf;
  }

  /**
   * Takes bytes up to the end of data and returns the stored bytes they make, empty once the
   * message is refused, with how many input bytes were taken.
   */
  write(input: Uint8Array): { stored: Uint8Array; used: number } {
    this.out = this.refusal ? EMPTY : new Uint8Array(capacity(input));
    this.at = 0;
    let used = 0;
    while (used < input.length && !this.ended) {
      this.byte(input[used] as number);
      used += 1;
    }
    this.received += used;
    const stored = this.refusal ? EMPTY : this.out.subarray(0, this.at);
    this.out = EMPTY;
    return { stored, used };
  }

  private byte(b: number): void {
    if (this.state === LINE_START) {
      this.lineBytes = 0;
    }
    if (this.state === LINE_START && b === DOT) {
      this.lineBytes = 1;
      this.state = AFTER_DOT;
    } else if (this.state === AFTER_DOT || this.state === AFTER_DOT_CR) {
      this.afterDot(b);
    } else if (this.state === AFTER_CR && b === LF) {
      this.lineEnd(false);
    } else {
      if (this.state === AFTER_CR) {
        this.refuse("bareCr");
      }
      this.body(b);
    }
  }

  /** A byte after a line's leading dot, or after that dot and a CR. */
  private afterDot(b: number): void {
    if (this.state === AFTER_DOT && b === CR) {
      this.state = AFTER_DOT_CR;
    } else if (b === LF && this.state === AFTER_DOT_CR && !this.afterBareLf) {
      this.ended = true;
    } else if (b === LF) {
      // A lone dot beside a bare LF: neither the end of data nor a line to store.
      this.refuse("smuggling");
      this.afterBareLf = this.state === AFTER_DOT;
      this.state = LINE_START;
    } else {
      if (this.state === AFTER_DOT_CR) {
        this.refuse("bareCr");
      }
      this.body(b);
    }
  }

  /** A byte inside a line. */
  private body(b: number): void {
    if (b === CR) {
      this.state = AFTER_CR;
      return;
    }
    if (b === LF) {
      this.lineEnd(true);
      return;
    }
    this.state = BODY;
    if (b === 0) {
      this.refuse("nul");
    }
    this.lineBytes += 1;
    if (this.lineBytes > LIMITS.dataLine) {
      this.refuse("longLine");
    }
    this.put(b);
  }

  private lineEnd(bareLf: boolean): void {
    this.put(CR);
    this.put(LF);
    this.afterBareLf = bareLf;
    this.state = LINE_START;
  }

  private put(b: number): void {
    this.size += 1;
    if (this.size > this.maxSize) {
      this.refuse("size");
    }
    if (this.at < this.out.length) {
      this.out[this.at] = b;
      this.at += 1;
    }
  }

  private refuse(refusal: DataRefusal): void {
    this.refusal ??= refusal;
  }
}
