/* oxlint-disable no-bitwise -- UTF-8 decoding and FNV hashing are bit manipulation */
// Small text helpers with no platform dependencies of their own (TextDecoder is not assumed here).
// Header fields and their encoded words go through `@cubby/mime`, which relies on TextDecoder.

const continuation = (bytes: ArrayLike<number>, at: number): number | null => {
  const byte = bytes[at];
  return byte !== undefined && (byte & 0xc0) === 0x80 ? byte & 0x3f : null;
};

/** Expected length and leading payload of a UTF-8 sequence, or null for an invalid lead byte. */
const lead = (byte: number): [number, number, number] | null => {
  if (byte >= 0xc2 && byte <= 0xdf) {
    return [2, byte & 0x1f, 0x80];
  }
  if (byte >= 0xe0 && byte <= 0xef) {
    return [3, byte & 0x0f, 0x8_00];
  }
  if (byte >= 0xf0 && byte <= 0xf4) {
    return [4, byte & 0x07, 0x1_00_00];
  }
  return null;
};

/** Decodes UTF-8, replacing each invalid sequence with U+FFFD. */
export const decodeUtf8 = (bytes: ArrayLike<number>): string => {
  const parts: string[] = [];
  let chunk = "";
  let i = 0;
  while (i < bytes.length) {
    const byte = bytes[i] ?? 0;
    if (byte < 0x80) {
      chunk += String.fromCodePoint(byte);
      i += 1;
    } else {
      const head = lead(byte);
      let code: number | null = null;
      let length = 1;
      if (head) {
        const [size, payload, minimum] = head;
        let value = payload;
        let ok = true;
        for (let k = 1; k < size; k += 1) {
          const next = continuation(bytes, i + k);
          if (next === null) {
            ok = false;
            length = k;
            break;
          }
          value = (value << 6) | next;
        }
        if (
          ok &&
          value >= minimum &&
          value <= 0x10_ff_ff &&
          (value < 0xd8_00 || value > 0xdf_ff)
        ) {
          code = value;
          length = size;
        } else if (ok) {
          length = size;
        }
      }
      chunk += String.fromCodePoint(code ?? 0xff_fd);
      i += length;
    }
    if (chunk.length > 8192) {
      parts.push(chunk);
      chunk = "";
    }
  }
  parts.push(chunk);
  return parts.join("");
};

/** ASCII-only lower-casing, as i;ascii-casemap and the variables case modifiers require. */
export const asciiLower = (text: string): string =>
  text.replaceAll(/[A-Z]+/gu, (s) => s.toLowerCase());

export const asciiUpper = (text: string): string =>
  text.replaceAll(/[a-z]+/gu, (s) => s.toUpperCase());

/** FNV-1a over UTF-16 code units, as a short stable fingerprint. */
export const fnv1a = (text: string): string => {
  let hash = 0x81_1c_9d_c5;
  for (let i = 0; i < text.length; i += 1) {
    hash ^= text.codePointAt(i) ?? 0;
    hash = Math.imul(hash, 0x01_00_01_93) >>> 0;
  }
  return hash.toString(16).padStart(8, "0");
};

/** Cuts `text` to at most `max` UTF-16 units without splitting a surrogate pair. */
export const truncate = (text: string, max: number): string => {
  if (text.length <= max) {
    return text;
  }
  // A pair starting at the last kept unit would be cut in half.
  const code = text.codePointAt(max - 1) ?? 0;
  const splits = code > 0xff_ff || (code >= 0xd8_00 && code <= 0xdb_ff);
  return text.slice(0, splits ? max - 1 : max);
};
