// RFC 2047 encoded words. Written here rather than taken from postal-mime because adjacent
// words in the same charset must have their bytes joined before decoding: a character may
// be split across two words (`=?utf-8?B?4oI=?= =?utf-8?B?rA==?=` is one euro sign).

import { bytesToBase64, concatBytes, encoder, utf8Length } from "./bytes";
import { decodeBase64, decodeCharset } from "./part";

const WORD =
  /[=]\?(?<charset>[^?\s*]+)(?:\*[^?\s]*)?\?(?<enc>[BbQq])\?(?<text>[^?\s]*)\?=/gu;

interface Word {
  bytes: Uint8Array;
  charset: string;
  end: number;
  start: number;
}

const HEX = /^[0-9A-Fa-f]{2}$/u;

/**
 * Q encoding: `=XX` escapes and `_` for space. A raw non-ASCII character (not allowed, but
 * sent) contributes its UTF-8 bytes rather than a code point truncated to one byte.
 */
const decodeQ = (text: string): Uint8Array => {
  const chunks: Uint8Array[] = [];
  const ascii: number[] = [];
  const flush = (): void => {
    chunks.push(Uint8Array.from(ascii));
    ascii.length = 0;
  };
  for (let i = 0; i < text.length; i += 1) {
    const c = text.codePointAt(i) ?? 0;
    const hex = text.slice(i + 1, i + 3);
    if (c === 0x3d && HEX.test(hex)) {
      ascii.push(Number.parseInt(hex, 16));
      i += 2;
    } else if (c === 0x5f) {
      ascii.push(0x20);
    } else if (c < 0x80) {
      ascii.push(c);
    } else {
      flush();
      const ch = String.fromCodePoint(c);
      chunks.push(encoder.encode(ch));
      i += ch.length - 1;
    }
  }
  flush();
  return concatBytes(chunks);
};

const findWords = (value: string): Word[] =>
  [...value.matchAll(WORD)].map((m) => {
    const g = m.groups ?? {};
    const text = g.text ?? "";
    return {
      bytes:
        g.enc?.toUpperCase() === "B"
          ? decodeBase64(encoder.encode(text))
          : decodeQ(text),
      charset: (g.charset ?? "").toLowerCase(),
      end: m.index + m[0].length,
      start: m.index,
    };
  });

/** Runs of encoded words separated only by white space and sharing a charset. */
const runs = (value: string, words: readonly Word[]): Word[][] => {
  const out: Word[][] = [];
  for (const w of words) {
    const run = out.at(-1);
    const prev = run?.at(-1);
    const joined =
      prev !== undefined &&
      prev.charset === w.charset &&
      value.slice(prev.end, w.start).trim() === "";
    if (run && joined) {
      run.push(w);
    } else {
      out.push([w]);
    }
  }
  return out;
};

const rewrite = (
  value: string,
  render: (run: Word[]) => string,
  dropGaps: boolean
): string => {
  const all = runs(value, findWords(value));
  let out = "";
  let pos = 0;
  for (const run of all) {
    const first = run[0] as Word;
    const last = run.at(-1) as Word;
    const gap = value.slice(pos, first.start);
    // White space between two encoded words is not displayed (RFC 2047 §6.2).
    out += dropGaps && pos > 0 && gap.trim() === "" ? "" : gap;
    out += render(run);
    pos = last.end;
  }
  return out + value.slice(pos);
};

/** Decodes the encoded words in `value`; other text is kept as is. */
export const decodeWords = (value: string): string =>
  value.includes("=?")
    ? rewrite(
        value,
        (run) =>
          decodeCharset(
            concatBytes(run.map((w) => w.bytes)),
            run[0]?.charset ?? null
          ),
        true
      )
    : value;

/**
 * Re-encodes each run of same-charset encoded words as one base64 word, so a parser that
 * decodes words one at a time (postal-mime's address parser) sees whole characters.
 */
export const mergeEncodedWords = (value: string): string =>
  value.includes("=?")
    ? rewrite(
        value,
        (run) =>
          run.length === 1
            ? value.slice(run[0]?.start, run[0]?.end)
            : `=?${run[0]?.charset}?B?${bytesToBase64(concatBytes(run.map((w) => w.bytes)))}?=`,
        false
      )
    : value;

/** UTF-8 bytes per encoded word: 45 bytes are 60 base64 characters, a 72-character word. */
const WORD_BYTES = 45;

/** The longest text `encodeWords` leaves on one line, so its field stays within 998 octets. */
const UNFOLDED_MAX = 900;

/**
 * Unstructured header text as written: unchanged when it is printable ASCII holding no `=?` and
 * at most UNFOLDED_MAX characters, else as UTF-8 base64 encoded words of at most 75 characters
 * (RFC 2047 §2), each on a line of its own. No character of `text`, a line break included,
 * reaches the header as written.
 */
export const encodeWords = (text: string): string => {
  if (
    text.length <= UNFOLDED_MAX &&
    /^[ -~]*$/u.test(text) &&
    !text.includes("=?")
  ) {
    return text;
  }
  const words: string[] = [];
  let word = "";
  let size = 0;
  for (const ch of text) {
    const length = utf8Length(ch);
    if (size + length > WORD_BYTES) {
      words.push(word);
      word = "";
      size = 0;
    }
    word += ch;
    size += length;
  }
  words.push(word);
  return words
    .map((w) => `=?UTF-8?B?${bytesToBase64(encoder.encode(w))}?=`)
    .join("\r\n ");
};
