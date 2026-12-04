// A reference CBY1 reader, shared by the Account and Directory backup tests.
import { gunzipSync } from "fflate";
import { expect } from "vitest";

const decoder = new TextDecoder();
const encoder = new TextEncoder();

/**
 * Reference CBY1 reader: verifies the header, frame AAD and trailer, returns each data frame's JSON
 * lines.
 */
export const decodeCby1Frames = async (
  bytes: Uint8Array,
  rawKey: Uint8Array<ArrayBuffer>,
  scope: string,
  date: string
): Promise<Record<string, unknown>[][]> => {
  expect(decoder.decode(bytes.subarray(0, 4))).toBe("CBY1");
  const idLength = bytes[4] ?? 0;
  const keyId = decoder.decode(bytes.subarray(5, 5 + idLength));
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", rawKey));
  expect(keyId).toBe(
    [...digest.subarray(0, 8)]
      .map((b) => b.toString(16).padStart(2, "0"))
      .join("")
  );
  const key = await crypto.subtle.importKey("raw", rawKey, "AES-GCM", false, [
    "decrypt",
  ]);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const frames: Record<string, unknown>[][] = [];
  let offset = 5 + idLength;
  let index = 0;
  while (offset < bytes.length) {
    const type = bytes[offset];
    const length = view.getUint32(offset + 1);
    const body = bytes.subarray(offset + 5, offset + 5 + length);
    offset += 5 + length;
    if (type === 0) {
      continue;
    }
    expect(type).toBe(1);
    // oxlint-disable-next-line no-await-in-loop -- frames decrypt in order
    const plain = await crypto.subtle.decrypt(
      {
        additionalData: encoder.encode(`${scope}|${date}|${index}`),
        iv: body.subarray(0, 12),
        name: "AES-GCM",
      },
      key,
      body.subarray(12)
    );
    index += 1;
    frames.push(
      decoder
        .decode(gunzipSync(new Uint8Array(plain)))
        .trimEnd()
        .split("\n")
        .map((line) => JSON.parse(line) as Record<string, unknown>)
    );
  }
  expect(frames.at(-1)?.at(-1)).toMatchObject({ end: true, frames: index });
  return frames;
};

/**
 * The JSON lines of a CBY1 object, every frame's in order, with the `{ table, chunk, last }` pieces
 * of a split row joined back into its `{ table, row }` line.
 */
export const decodeCby1 = async (
  bytes: Uint8Array,
  rawKey: Uint8Array<ArrayBuffer>,
  scope: string,
  date: string
): Promise<Record<string, unknown>[]> => {
  const frames = await decodeCby1Frames(bytes, rawKey, scope, date);
  const lines: Record<string, unknown>[] = [];
  let pieces: Uint8Array[] = [];
  for (const line of frames.flat()) {
    if (typeof line.chunk !== "string") {
      expect(pieces).toEqual([]);
      lines.push(line);
      continue;
    }
    pieces.push(
      Uint8Array.from(atob(line.chunk), (c) => c.codePointAt(0) ?? 0)
    );
    if (line.last === true) {
      const joined = new Uint8Array(
        pieces.reduce((sum, piece) => sum + piece.length, 0)
      );
      let offset = 0;
      for (const piece of pieces) {
        joined.set(piece, offset);
        offset += piece.length;
      }
      const row = JSON.parse(decoder.decode(joined)) as Record<string, unknown>;
      expect(row.table).toBe(line.table);
      lines.push(row);
      pieces = [];
    }
  }
  expect(pieces).toEqual([]);
  return lines;
};
