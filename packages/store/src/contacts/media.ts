// A Contact card's inline Media (RFC 9610 §3, ADR 0025 D4): `data:` URIs (RFC 2397) decoded, a
// photo's bytes sniffed for an image type, and the blobId a card's `data:` Media is served under.

/** The most octets of a photo a write may name by blobId: one 512 px JPEG with room to spare. */
export const MAX_PHOTO_BYTES = 192 * 1024;

/** The longest Media key a blobId names; a longer key's `data:` Media stays inline, unnamed. */
export const MAX_MEDIA_KEY = 200;

const DATA = /^data:/iu;

/** Whether `uri` is a `data:` URI, its scheme in any case. */
export const isDataUri = (uri: unknown): uri is string =>
  typeof uri === "string" && DATA.test(uri);

const startsWith = (bytes: Uint8Array, at: number, ascii: string): boolean =>
  [...ascii].every((char, i) => bytes[at + i] === char.codePointAt(0));

/**
 * The image type of `bytes` from their leading bytes: JPEG, PNG, GIF, WebP or AVIF; else null. SVG
 * is not an image here: it is a document that can carry script.
 */
export const sniffImage = (bytes: Uint8Array): string | null => {
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return "image/jpeg";
  }
  if (startsWith(bytes, 0, "\u0089PNG\r\n\u001A\n")) {
    return "image/png";
  }
  if (startsWith(bytes, 0, "GIF87a") || startsWith(bytes, 0, "GIF89a")) {
    return "image/gif";
  }
  if (startsWith(bytes, 0, "RIFF") && startsWith(bytes, 8, "WEBP")) {
    return "image/webp";
  }
  if (
    startsWith(bytes, 4, "ftyp") &&
    (startsWith(bytes, 8, "avif") || startsWith(bytes, 8, "avis"))
  ) {
    return "image/avif";
  }
  return null;
};

const HEX = /^[\dA-Fa-f]{2}$/u;

/** RFC 3986 percent-decoding of the URI's data, as UTF-8, into octets; null on a broken escape. */
const percentDecode = (text: string): Uint8Array | null => {
  const encoded = new TextEncoder().encode(text);
  const out = new Uint8Array(encoded.length);
  let length = 0;
  for (let i = 0; i < encoded.length; i += 1) {
    if (encoded[i] === 0x25) {
      const hex = String.fromCodePoint(
        encoded[i + 1] ?? 0,
        encoded[i + 2] ?? 0
      );
      if (!HEX.test(hex)) {
        return null;
      }
      out[length] = Number.parseInt(hex, 16);
      i += 2;
    } else {
      out[length] = encoded[i] ?? 0;
    }
    length += 1;
  }
  return out.slice(0, length);
};

const BASE64 = /^[A-Za-z\d+/]*={0,2}$/u;

const base64Decode = (text: string): Uint8Array | null => {
  const compact = text.replaceAll(/\s+/gu, "");
  if (compact.length % 4 !== 0 || !BASE64.test(compact)) {
    return null;
  }
  return Uint8Array.from(atob(compact), (char) => char.codePointAt(0) ?? 0);
};

/**
 * A `data:` URI's media type and octets (RFC 2397): the type as written, `text/plain` when it is
 * left out; null when the URI is not one or its data does not decode.
 */
export const decodeDataUri = (
  uri: string
): { type: string; bytes: Uint8Array } | null => {
  const comma = uri.indexOf(",");
  if (!isDataUri(uri) || comma === -1) {
    return null;
  }
  const meta = uri.slice("data:".length, comma);
  const base64 = /;base64$/iu.test(meta);
  const [type] = (base64 ? meta.slice(0, -";base64".length) : meta).split(";");
  const data = uri.slice(comma + 1);
  const bytes = base64 ? base64Decode(data) : percentDecode(data);
  return bytes && { bytes, type: type || "text/plain" };
};

/** A `data:` URI of `bytes` of the image type `type`. */
export const imageDataUri = (type: string, bytes: Uint8Array): string => {
  let binary = "";
  for (let at = 0; at < bytes.length; at += 0x80_00) {
    binary += String.fromCodePoint(...bytes.subarray(at, at + 0x80_00));
  }
  return `data:${type};base64,${btoa(binary)}`;
};

/** A card's `data:` Media as a blob: `k<cardId>-<updatedChange>-<media key>`. */
const CARD_BLOB =
  /^k(?<cardId>\d{1,15})-(?<change>\d{1,15})-(?<key>[\w-]{1,200})$/u;

/**
 * The card, change and Media key a `k` blobId names, or null. The card's change is in it, so a
 * blobId goes stale, and finds nothing, once the card changes.
 */
export const parseCardBlobId = (
  blobId: string
): { cardId: number; change: number; key: string } | null => {
  const match = CARD_BLOB.exec(blobId);
  return match
    ? {
        cardId: Number(match.groups?.cardId),
        change: Number(match.groups?.change),
        key: match.groups?.key ?? "",
      }
    : null;
};
