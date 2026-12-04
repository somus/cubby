// Byte helpers shared by the header decoders and the Worker.

/** Concatenates byte chunks into one array, without spreading them into arguments. */
export const concatBytes = (
  chunks: readonly Uint8Array[]
): Uint8Array<ArrayBuffer> => {
  let length = 0;
  for (const c of chunks) {
    length += c.length;
  }
  const out = new Uint8Array(length);
  let at = 0;
  for (const c of chunks) {
    out.set(c, at);
    at += c.length;
  }
  return out;
};

/** UTF-8 length of a string without encoding a copy; a lone surrogate counts 3, as U+FFFD. */
export const utf8Length = (text: string): number => {
  let bytes = 0;
  for (let i = 0; i < text.length; i += 1) {
    const point = text.codePointAt(i) ?? 0;
    if (point < 0x80) {
      bytes += 1;
    } else if (point < 0x8_00) {
      bytes += 2;
    } else if (point > 0xff_ff) {
      // A surrogate pair: one code point, four bytes.
      bytes += 4;
      i += 1;
    } else {
      bytes += 3;
    }
  }
  return bytes;
};

const CHUNK = 0x80_00;

/** Standard base64 of `bytes`. */
export const bytesToBase64 = (bytes: Uint8Array): string => {
  let bin = "";
  for (let i = 0; i < bytes.length; i += CHUNK) {
    bin += String.fromCodePoint(...bytes.subarray(i, i + CHUNK));
  }
  return btoa(bin);
};

export const encoder = new TextEncoder();
