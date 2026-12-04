// Random ids and lowercase base32. Synchronous: crypto.getRandomValues needs no await.
const ALPHABET = "abcdefghijklmnopqrstuvwxyz234567";

/** RFC 4648 base32 in lowercase, without padding. */
export const base32 = (bytes: Uint8Array): string => {
  // Spell the bytes out as bits and read them back five at a time; ids are short, so this is cheap.
  let bits = "";
  for (const byte of bytes) {
    bits += byte.toString(2).padStart(8, "0");
  }
  let out = "";
  for (let i = 0; i < bits.length; i += 5) {
    out += ALPHABET[Number.parseInt(bits.slice(i, i + 5).padEnd(5, "0"), 2)];
  }
  return out;
};

/**
 * The bytes `base32` wrote as `text`, its padding bits dropped: the characters spelled out as bits
 * and read back eight at a time. Characters outside the alphabet are not checked; validate first.
 */
export const base32Bytes = (text: string): Uint8Array => {
  let bits = "";
  for (const char of text) {
    bits += ALPHABET.indexOf(char).toString(2).padStart(5, "0");
  }
  return Uint8Array.from({ length: Math.floor(bits.length / 8) }, (_, i) =>
    Number.parseInt(bits.slice(i * 8, i * 8 + 8), 2)
  );
};

/** `n` cryptographically random bytes. */
export const randomBytes = (n: number): Uint8Array =>
  crypto.getRandomValues(new Uint8Array(n));

/** A random 128-bit id rendered as 26 lowercase base32 characters. */
export const randomId = (): string => base32(randomBytes(16));
