// A minimal ZIP writer for tests: stored (uncompressed) entries with real local headers, central
// directory and end record. CRCs are zero, since listing never checks them.

/** UTF-8 bytes of a string (the spam package compiles without DOM or Worker globals). */
export const utf8Bytes = (text: string): Uint8Array => {
  const escaped = encodeURIComponent(text);
  const bytes: number[] = [];
  for (let at = 0; at < escaped.length; at += 1) {
    if (escaped[at] === "%") {
      bytes.push(Number.parseInt(escaped.slice(at + 1, at + 3), 16));
      at += 2;
    } else {
      bytes.push(escaped.codePointAt(at) ?? 0);
    }
  }
  return Uint8Array.from(bytes);
};

interface ZipOptions {
  /** Archive comment after the end record. */
  comment?: string;
  /** Sets the UTF-8 name flag. */
  utf8?: boolean;
}

const u16 = (value: number): number[] => [
  value % 256,
  Math.floor(value / 256) % 256,
];
const u32 = (value: number): number[] => [
  ...u16(value % 65_536),
  ...u16(Math.floor(value / 65_536)),
];

export const buildZip = (
  names: readonly string[],
  options: ZipOptions = {}
): Uint8Array => {
  const flags = options.utf8 === true ? 0x8_00 : 0;
  const local: number[] = [];
  const central: number[] = [];
  for (const name of names) {
    const nameBytes = [...utf8Bytes(name)];
    const data = [...utf8Bytes(`content of ${name}`)];
    const offset = local.length;
    local.push(
      ...u32(0x04_03_4b_50),
      ...u16(20),
      ...u16(flags),
      ...u16(0),
      ...u32(0),
      ...u32(0),
      ...u32(data.length),
      ...u32(data.length),
      ...u16(nameBytes.length),
      ...u16(0),
      ...nameBytes,
      ...data
    );
    central.push(
      ...u32(0x02_01_4b_50),
      ...u16(20),
      ...u16(20),
      ...u16(flags),
      ...u16(0),
      ...u32(0),
      ...u32(0),
      ...u32(data.length),
      ...u32(data.length),
      ...u16(nameBytes.length),
      ...u16(0),
      ...u16(0),
      ...u16(0),
      ...u16(0),
      ...u32(0),
      ...u32(offset),
      ...nameBytes
    );
  }
  const comment = [...utf8Bytes(options.comment ?? "")];
  const end = [
    ...u32(0x06_05_4b_50),
    ...u16(0),
    ...u16(0),
    ...u16(names.length),
    ...u16(names.length),
    ...u32(central.length),
    ...u32(local.length),
    ...u16(comment.length),
    ...comment,
  ];
  return Uint8Array.from([...local, ...central, ...end]);
};

const ALPHABET =
  "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

/** Base64 in 76-character lines with CRLF, as a MIME body carries it. */
export const mimeBase64 = (bytes: Uint8Array): string => {
  let text = "";
  for (let at = 0; at < bytes.length; at += 3) {
    const [a = 0, b, c] = bytes.subarray(at, at + 3);
    const group = a * 65_536 + (b ?? 0) * 256 + (c ?? 0);
    text += ALPHABET[Math.floor(group / 262_144)] ?? "";
    text += ALPHABET[Math.floor(group / 4096) % 64] ?? "";
    text +=
      b === undefined ? "=" : (ALPHABET[Math.floor(group / 64) % 64] ?? "");
    text += c === undefined ? "=" : (ALPHABET[group % 64] ?? "");
  }
  return (text.match(/.{1,76}/gu) ?? []).join("\r\n");
};
