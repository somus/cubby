// The vCards of a file, read a vCard at a time for `account import-contacts`; `@cubby/vcard`
// converts each one.
import { Result } from "@cubby/result";

import { lines } from "./mail-source";

/** The most bytes of one vCard's text, folded lines included. */
const MAX_VCARD_BYTES = 1024 * 1024;

const LF = 0x0a;
const CR = 0x0d;
const BEGIN = /^(?:ï»¿)?BEGIN:VCARD\s*$/iu;
const END = /^END:VCARD\s*$/iu;

/** A line's bytes without its line break. */
const chomp = (line: Uint8Array): Uint8Array => {
  let end = line.length;
  while (end > 0 && (line[end - 1] === LF || line[end - 1] === CR)) {
    end -= 1;
  }
  return line.subarray(0, end);
};

/** A continuation line (RFC 6350 §3.2): it starts with a space or a tab. */
const isFolded = (line: Uint8Array): boolean =>
  line[0] === 0x20 || line[0] === 0x09;

/** Whether the line is the BEGIN or END marker given, never a continuation. */
const isMarker = (line: Uint8Array, marker: RegExp): boolean =>
  !isFolded(line) && marker.test(Buffer.from(chomp(line)).toString("latin1"));

/** One vCard's lines as the file gives them, a folded line joined to the one before. */
const vcardLines = () => {
  let parts: Uint8Array[] = [];
  let size = 0;
  return {
    add: (line: Uint8Array) => {
      size += line.length;
      if (size > MAX_VCARD_BYTES) {
        parts = [];
      } else if (isFolded(line) && parts.length > 0) {
        parts.push(chomp(parts.pop() as Uint8Array), line.subarray(1));
      } else {
        parts.push(line);
      }
    },
    text: (decoder: TextDecoder): Result<string, string> =>
      size > MAX_VCARD_BYTES
        ? Result.err(`a vCard is over ${MAX_VCARD_BYTES} bytes`)
        : Result.ok(decoder.decode(Buffer.concat(parts))),
  };
};

/**
 * The vCards of a file in order, each one's text with folded lines joined before it is decoded, so a
 * fold inside a UTF-8 sequence reads back whole. A vCard over MAX_VCARD_BYTES, or one the file ends
 * inside, is an error in its place; no line is held past that bound.
 *
 * @yields {Result<string, string>} Each vCard's text, or why it cannot be read.
 */
export const readVCards = async function* readVCards(
  file: string
): AsyncGenerator<Result<string, string>> {
  const decoder = new TextDecoder();
  let current: ReturnType<typeof vcardLines> | null = null;
  for await (const line of lines(file, MAX_VCARD_BYTES)) {
    if (current === null) {
      current = isMarker(line, BEGIN) ? vcardLines() : null;
    } else if (isMarker(line, END)) {
      yield current.text(decoder);
      current = null;
    } else {
      current.add(line);
    }
  }
  if (current !== null) {
    yield Result.err("the file ends inside a vCard");
  }
};
