// The text of body parts, read a piece at a time for the index, the preview and links within
// their text budgets. A part is transfer-decoded and charset-decoded in pieces of PIECE encoded
// bytes, and reading stops once the caller has what it needs, so a 25 MiB text part costs a few
// pieces of memory, not the decoded part and its text. The text is the same as decoding the
// whole part with `partText` would give, up to where reading stopped.

import type { BodyPart } from "@cubby/model";

import { charsetStream, partDecoder, utf8Check } from "./part";
import { MAX_HTML_INPUT } from "./text";

/** Encoded bytes decoded per piece. */
const PIECE = 64 * 1024;

/**
 * Hands the part's transfer-decoded bytes to `visit` a piece at a time, `end` marking the
 * last, until `visit` returns false.
 */
const eachDecodedPiece = (
  raw: Uint8Array,
  part: BodyPart,
  visit: (bytes: Uint8Array, end: boolean) => boolean
): void => {
  const decode = partDecoder(part.encoding);
  const stop = part.offset + part.length;
  let pos = part.offset;
  let more = true;
  while (more) {
    const next = Math.min(pos + PIECE, stop);
    const end = next === stop;
    more = visit(decode(raw.subarray(pos, next), end), end) && !end;
    pos = next;
  }
};

/**
 * Whether the whole decoded part is UTF-8, read a piece at a time. For a part `cut` short, a
 * character its last bytes leave unfinished does not count against it.
 */
const wholeIsUtf8 = (
  raw: Uint8Array,
  part: BodyPart,
  cut: boolean
): boolean => {
  const check = utf8Check();
  let ok = true;
  eachDecodedPiece(raw, part, (bytes, end) => {
    ok = check(bytes, end && !cut);
    return ok;
  });
  return ok;
};

/**
 * Hands the part's text to `visit` a piece at a time, in its charset as `decodeCharset`
 * reads it, until `visit` returns false. Without a known charset the part is first read
 * through once to tell UTF-8 from windows-1252, as `decodeCharset` judges the whole part.
 * A part `cut` short (the bytes a streamed parse kept of it) ends without flushing a character
 * its last bytes leave unfinished.
 */
export const eachTextPiece = (
  raw: Uint8Array,
  part: BodyPart,
  visit: (text: string) => boolean,
  cut = false
): void => {
  const decode = charsetStream(part.charset, () => wholeIsUtf8(raw, part, cut));
  eachDecodedPiece(raw, part, (bytes, end) =>
    visit(decode(bytes, end && !cut))
  );
};

/**
 * The text of a text/plain part with line breaks normalized to LF, read until it holds at
 * least `want` UTF-16 code units, or the whole part when it is shorter.
 */
export const plainText = (
  raw: Uint8Array,
  part: BodyPart,
  want: number,
  cut = false
): string => {
  let out = "";
  // A CR at the end of a piece may be the first half of a CRLF.
  let cr = false;
  eachTextPiece(
    raw,
    part,
    (piece) => {
      let text = cr ? `\r${piece}` : piece;
      cr = text.endsWith("\r");
      text = cr ? text.slice(0, -1) : text;
      out += text.replaceAll(/\r\n?/gu, "\n");
      return out.length < want;
    },
    cut
  );
  return cr ? `${out}\n` : out;
};

/**
 * The bytes a part is read from, the part as it lies in them, and whether they are only its
 * start (a streamed parse kept no more of it).
 */
export interface PartBytes {
  cut?: boolean;
  part: BodyPart;
  raw: Uint8Array;
}

/**
 * Reads HTML parts as far as conversion and link extraction look, MAX_HTML_INPUT code units for
 * all the message's parts together, keeping the last part read, so the index and the links read
 * a part once between them. Each read to that cap, 12 parts of 2 MiB of anchors took 340 ms for
 * their links alone, 18 ms now (host, Bun 1.4.4, 2026-10-28).
 */
export const htmlReader = (
  bytesOf: (part: BodyPart) => PartBytes
): ((part: BodyPart) => string) => {
  let last: { html: string; part: BodyPart } | null = null;
  let left = MAX_HTML_INPUT;
  // What each part read was granted of the cap: read again (the index, then the links), it gets the
  // same, spent once.
  const granted = new Map<BodyPart, number>();
  return (part) => {
    if (last?.part !== part) {
      const cap = granted.get(part) ?? left;
      let html = "";
      const at = bytesOf(part);
      if (cap > 0) {
        eachTextPiece(
          at.raw,
          at.part,
          (piece) => {
            html += piece;
            return html.length < cap;
          },
          at.cut
        );
      }
      html = html.slice(0, cap);
      if (!granted.has(part)) {
        granted.set(part, html.length);
        left -= html.length;
      }
      last = { html, part };
    }
    return last.html;
  };
};
