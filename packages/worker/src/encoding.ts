// Byte encodings: base64url without padding (RFC 4648 §5), hex, and the blob hash.
import { base32 } from "@cubby/directory";

export const base64url = (value: ArrayBuffer | Uint8Array): string => {
  let binary = "";
  for (const byte of new Uint8Array(value)) {
    binary += String.fromCodePoint(byte);
  }
  return btoa(binary)
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replace(/[=]+$/u, "");
};

/** Decodes base64url, and plain base64 as well; padding is optional. */
export const fromBase64url = (text: string): Uint8Array =>
  Uint8Array.from(
    atob(text.replaceAll("-", "+").replaceAll("_", "/")),
    (character) => character.codePointAt(0) ?? 0
  );

/** Decodes base64url only, padding optional; a TypeError for anything else. */
export const decodeBase64url = (value: string): Uint8Array<ArrayBuffer> => {
  if (!/^[\w-]*={0,2}$/u.test(value) || value.length % 4 === 1) {
    throw new TypeError("Invalid base64url value");
  }
  const normalized = value.replaceAll("-", "+").replaceAll("_", "/");
  const padded = normalized.padEnd(
    normalized.length + ((4 - (normalized.length % 4)) % 4),
    "="
  );
  try {
    return Uint8Array.from(
      atob(padded),
      (character) => character.codePointAt(0) ?? 0
    );
  } catch {
    throw new TypeError("Invalid base64url value");
  }
};

/** Lowercase hex, two digits a byte. */
export const hex = (value: ArrayBuffer | Uint8Array): string =>
  [...new Uint8Array(value)]
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");

/** The blob hash, the key content is stored under: SHA-256 in lowercase base32. */
export const sha256Base32 = async (
  value: ArrayBuffer | Uint8Array
): Promise<string> =>
  base32(new Uint8Array(await crypto.subtle.digest("SHA-256", value)));
