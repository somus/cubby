// Archive listings for the attachment signal. Only ZIP is read, and only the file names in its
// central directory: nothing is decompressed and nested archives are not opened. Other archive
// formats (RAR, 7z, tar, gzip, ISO) are not listed.
import type { BodyPart, DeliveryRecord, TransferEncoding } from "@cubby/model";

import { leaves } from "./message";

/** Budgets for listing one ZIP archive. */
export interface ZipLimits {
  /** Decoded bytes read from the end of the archive; the central directory must fit in them. */
  maxBytes: number;
  /** Entries listed; later entries are ignored. */
  maxEntries: number;
  /** Bytes kept of one name: a longer name keeps its end, which carries the extension. */
  maxNameBytes: number;
  /**
   * Encoded bytes read from the end of one part at most, whatever its line length or whitespace:
   * base64 in short lines needs more than `encodedTailLength` to cover `maxBytes`.
   */
  maxEncodedBytes: number;
}

export const ZIP_LIMITS: Readonly<ZipLimits> = Object.freeze({
  maxBytes: 65_536,
  maxEncodedBytes: 524_288,
  maxEntries: 1000,
  maxNameBytes: 1024,
});

/** ZIP attachments listed per message. */
export const MAX_ARCHIVES = 4;

const EOCD_SIGNATURE = 0x06_05_4b_50;
const ENTRY_SIGNATURE = 0x02_01_4b_50;
const EOCD_SIZE = 22;
const ENTRY_SIZE = 46;
const MAX_COMMENT = 0xff_ff;
/** General purpose flag bit 11: the name is UTF-8, else IBM code page 437. */
const UTF8_FLAG = 0x8_00;

/** Code page 437 names are read as Latin-1: only the ASCII extension matters. */
const latin1 = (bytes: Uint8Array): string => {
  let text = "";
  for (const byte of bytes) {
    text += String.fromCodePoint(byte);
  }
  return text;
};

/** A UTF-8 name; invalid UTF-8 falls back to Latin-1. */
const utf8 = (bytes: Uint8Array): string => {
  try {
    return decodeURIComponent(
      [...bytes]
        .map((byte) => `%${byte.toString(16).padStart(2, "0")}`)
        .join("")
    );
  } catch {
    return latin1(bytes);
  }
};

/** The offset of the end of central directory record, searching back over a trailing comment. */
const findEnd = (view: DataView): number | null => {
  const last = view.byteLength - EOCD_SIZE;
  const first = Math.max(0, last - MAX_COMMENT);
  for (let at = last; at >= first; at -= 1) {
    if (
      view.getUint32(at, true) === EOCD_SIGNATURE &&
      view.getUint16(at + 20, true) <= view.byteLength - at - EOCD_SIZE
    ) {
      return at;
    }
  }
  return null;
};

/**
 * The file names in a ZIP central directory, given the archive's last bytes (`tail`). Null when
 * no listing can be read within the budget: no end record, a multi-disk or ZIP64 archive, or a
 * central directory larger than `limits.maxBytes`. A malformed entry ends the listing; the names
 * read before it are kept. Directory entries are skipped.
 */
export const zipEntryNames = (
  tail: Uint8Array,
  limits: Readonly<ZipLimits> = ZIP_LIMITS
): string[] | null => {
  const bytes =
    tail.byteLength > limits.maxBytes
      ? tail.subarray(tail.byteLength - limits.maxBytes)
      : tail;
  if (bytes.byteLength < EOCD_SIZE) {
    return null;
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const end = findEnd(view);
  if (end === null) {
    return null;
  }
  const disk = view.getUint16(end + 4, true);
  const directoryDisk = view.getUint16(end + 6, true);
  const entries = view.getUint16(end + 10, true);
  const size = view.getUint32(end + 12, true);
  if (
    disk !== 0 ||
    directoryDisk !== 0 ||
    entries === 0xff_ff ||
    size === 0xff_ff_ff_ff ||
    view.getUint32(end + 16, true) === 0xff_ff_ff_ff
  ) {
    return null;
  }
  let at = end - size;
  if (at < 0) {
    return null;
  }
  const names: string[] = [];
  for (
    let index = 0;
    index < Math.min(entries, limits.maxEntries);
    index += 1
  ) {
    if (at + ENTRY_SIZE > end || view.getUint32(at, true) !== ENTRY_SIGNATURE) {
      break;
    }
    const flags = view.getUint16(at + 8, true);
    const nameLength = view.getUint16(at + 28, true);
    const extraLength = view.getUint16(at + 30, true);
    const commentLength = view.getUint16(at + 32, true);
    const nameEnd = at + ENTRY_SIZE + nameLength;
    if (nameEnd > end) {
      break;
    }
    const raw = bytes.subarray(
      Math.max(at + ENTRY_SIZE, nameEnd - limits.maxNameBytes),
      nameEnd
    );
    // oxlint-disable-next-line no-bitwise -- a flag bit of the ZIP format
    const name = (flags & UTF8_FLAG) === 0 ? latin1(raw) : utf8(raw);
    if (name !== "" && !name.endsWith("/")) {
      names.push(name);
    }
    at = nameEnd + extraLength + commentLength;
  }
  return names;
};

const ZIP_TYPES: ReadonlySet<string> = new Set([
  "application/zip",
  "application/x-zip",
  "application/x-zip-compressed",
  "multipart/x-zip",
]);

const BASE64_VALUES: ReadonlyMap<number, number> = new Map(
  [..."ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/"].map(
    (char, value) => [char.codePointAt(0) ?? 0, value]
  )
);
const PAD = 0x3d;

/** Decodes base64 sextets; a final group of 2 or 3 carries 1 or 2 bytes, and of 1 nothing. */
const fromSextets = (values: readonly number[]): Uint8Array => {
  const out: number[] = [];
  for (let at = 0; at + 1 < values.length; at += 4) {
    const [a = 0, b = 0, c, d] = values.slice(at, at + 4);
    const group = a * 262_144 + b * 4096 + (c ?? 0) * 64 + (d ?? 0);
    out.push(Math.floor(group / 65_536));
    if (c !== undefined) {
      out.push(Math.floor(group / 256) % 256);
    }
    if (d !== undefined) {
      out.push(group % 256);
    }
  }
  return Uint8Array.from(out);
};

/**
 * Encoded bytes first read from the end of a part, enough for the decoded tail to cover `maxBytes`
 * in the usual layout: base64 is 4 characters per 3 bytes in 76-character lines with CRLF, plus a
 * partial group and a line. Base64 in shorter lines is read further back (`readArchiveEntries`).
 */
export const encodedTailLength = (
  encoding: TransferEncoding,
  limits: Readonly<ZipLimits> = ZIP_LIMITS
): number =>
  encoding === "base64"
    ? Math.ceil(((limits.maxBytes * 4) / 3 + 8) * (78 / 76)) + 80
    : limits.maxBytes;

/**
 * Decodes the last encoded bytes of a part. Base64 is aligned from the end, so a tail cut in the
 * middle of a group decodes correctly; characters outside the alphabet are skipped and more than
 * two padding characters give null. Quoted-printable is not decoded (a ZIP is never sent that way
 * in practice) and gives null.
 */
export const decodeEncodedTail = (
  encoded: Uint8Array,
  encoding: TransferEncoding
): Uint8Array | null => {
  if (encoding === "7bit" || encoding === "8bit") {
    return encoded;
  }
  if (encoding !== "base64") {
    return null;
  }
  const values: number[] = [];
  let padding = 0;
  for (const byte of encoded) {
    const value = BASE64_VALUES.get(byte);
    if (byte === PAD) {
      padding += 1;
    } else if (value !== undefined && padding === 0) {
      values.push(value);
    }
  }
  if (padding > 2) {
    return null;
  }
  // Groups of four count from the end, padding included, so a cut mid-group drops its rest.
  return fromSextets(values.slice((values.length + padding) % 4));
};

/** The record's ZIP attachments, by declared type or a `.zip` name, at most `MAX_ARCHIVES`. */
export const zipAttachments = (record: DeliveryRecord): BodyPart[] => {
  const ids = new Set(record.attachmentParts);
  return leaves(record.bodyStructure)
    .filter(
      (part) =>
        part.partId !== null &&
        ids.has(part.partId) &&
        part.length > 0 &&
        (ZIP_TYPES.has(part.type.toLowerCase()) ||
          (part.name?.trim().toLowerCase().endsWith(".zip") ?? false))
    )
    .slice(0, MAX_ARCHIVES);
};

/**
 * Reads the encoded byte range `[offset, offset + length)` of the stored message; null when the
 * message is gone.
 */
export type RangeReader = (
  offset: number,
  length: number
) => Promise<Uint8Array | null>;

/** Base64 alphabet and padding characters in `bytes`; whitespace and other bytes do not count. */
const base64Characters = (bytes: Uint8Array): number => {
  let count = 0;
  for (const byte of bytes) {
    if (byte === PAD || BASE64_VALUES.has(byte)) {
      count += 1;
    }
  }
  return count;
};

/**
 * The last encoded bytes of a part, enough to decode `maxBytes`: one read of `encodedTailLength`,
 * then for base64 further reads backwards until enough base64 characters are collected (lines
 * shorter than 76 characters carry fewer per byte), the part's start is reached or
 * `maxEncodedBytes` have been read. Null when the message is gone.
 */
const readEncodedTail = async (
  part: BodyPart,
  read: RangeReader,
  limits: Readonly<ZipLimits>
): Promise<Uint8Array | null> => {
  const cap = Math.min(part.length, limits.maxEncodedBytes);
  // Whole groups covering `maxBytes`, plus one for a group cut at the start of the read.
  const wanted = (Math.ceil(limits.maxBytes / 3) + 1) * 4;
  const chunks: Uint8Array[] = [];
  let total = 0;
  let characters = 0;
  let next = Math.min(cap, encodedTailLength(part.encoding, limits));
  while (next > 0) {
    // oxlint-disable-next-line no-await-in-loop -- each read depends on what the last one held
    const chunk = await read(part.offset + part.length - total - next, next);
    if (chunk === null) {
      return null;
    }
    chunks.unshift(chunk);
    total += next;
    if (part.encoding !== "base64") {
      break;
    }
    characters += base64Characters(chunk);
    if (characters >= wanted) {
      break;
    }
    // Estimate the rest from the density seen so far; at least double the read when there is none.
    const density = characters / total;
    const estimate =
      density > 0 ? Math.ceil((wanted - characters) / density) : total;
    next = Math.min(cap - total, Math.max(estimate, 4096));
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
};

/**
 * The file names inside the record's ZIP attachments, for `ScoreContext.archiveEntries`. Each
 * archive costs one read of its last encoded bytes, or a few for base64 in short lines, within
 * `maxEncodedBytes`; a listing that cannot be read adds nothing. Read failures propagate: the
 * caller bounds and catches them.
 */
export const readArchiveEntries = async (
  record: DeliveryRecord,
  read: RangeReader,
  limits: Readonly<ZipLimits> = ZIP_LIMITS
): Promise<string[]> => {
  const listings = await Promise.all(
    zipAttachments(record).map(async (part) => {
      const encoded = await readEncodedTail(part, read, limits);
      const tail =
        encoded === null ? null : decodeEncodedTail(encoded, part.encoding);
      return tail === null ? [] : (zipEntryNames(tail, limits) ?? []);
    })
  );
  return listings.flat();
};
