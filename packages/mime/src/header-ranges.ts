// The byte ranges of a stored message that hold every part header, from its stored body structure
// so they can be read without the bodies. Part headers, delimiters and multipart
// headers lie between the leaves' bodies. A leaf's body ends just before the CRLF of the delimiter
// that follows it, so with the body left out its header is followed by an empty body, and the push
// scanner reads the same part headers, within the same budgets, as from the whole message.
import type { BodyPart } from "@cubby/model";

import type { HeaderField } from "./headers";
import { pushScanner } from "./scan";

/** A leaf body shorter than this is read with its neighbours: a range costs an R2 request. */
const SKIP_AT_LEAST = 256 * 1024;
/** The most ranges one message's part headers take: its three largest leaf bodies are skipped. */
const MAX_HEADER_RANGES = 4;

const leaves = (part: BodyPart, out: BodyPart[]): BodyPart[] => {
  if (part.subParts) {
    for (const sub of part.subParts) {
      leaves(sub, out);
    }
  } else {
    out.push(part);
  }
  return out;
};

/** How many ranges a message's part headers may take, and which leaf bodies are worth skipping. */
export interface RangeOptions {
  /** At most this many ranges, so the largest `maxRanges - 1` leaf bodies are skipped. */
  maxRanges?: number;
  /** A leaf body shorter than this is read with its neighbours. */
  skipAtLeast?: number;
}

/**
 * The ranges of a message of `size` bytes to push through the scanner for its part headers: the
 * whole message less the bodies of its largest leaves of at least `skipAtLeast` bytes, at most
 * `maxRanges` ranges, in order (by default `SKIP_AT_LEAST` and `MAX_HEADER_RANGES`). A structure
 * whose skipped bodies overlap or pass the end of the message is not trusted, and the whole
 * message is read.
 */
export const partHeaderRanges = (
  root: BodyPart,
  size: number,
  {
    maxRanges = MAX_HEADER_RANGES,
    skipAtLeast = SKIP_AT_LEAST,
  }: RangeOptions = {}
): { offset: number; length: number }[] => {
  const skipped = leaves(root, [])
    .filter((leaf) => leaf.length >= skipAtLeast)
    .toSorted((a, b) => b.length - a.length)
    .slice(0, maxRanges - 1)
    .toSorted((a, b) => a.offset - b.offset);
  const ranges: { offset: number; length: number }[] = [];
  let at = 0;
  for (const { offset, length } of skipped) {
    if (offset < at || offset + length > size) {
      return [{ length: size, offset: 0 }];
    }
    if (offset > at) {
      ranges.push({ length: offset - at, offset: at });
    }
    at = offset + length;
  }
  if (at < size) {
    ranges.push({ length: size - at, offset: at });
  }
  return ranges;
};

/** Reads one range of a stored message, in chunks; null when it cannot be read. */
export type RangeStream = (range: {
  offset: number;
  length: number;
}) => Promise<AsyncIterable<Uint8Array> | Iterable<Uint8Array> | null>;

/** Why `readPartHeaders` read no headers: the ranges passed `maxBytes`, a range was unreadable, or `signal` aborted. */
export type PartHeadersRefused = "overBudget" | "unreadable" | "aborted";

/**
 * The part headers of a stored message of `size` bytes, from the ranges that hold them
 * (`partHeaderRanges` with `ranges`), each streamed into the scanner in turn, so no part of the
 * message is held. With `containers`, the multiparts' headers are collected too
 * (`PushScanOptions.containers`). Nothing is read when the ranges pass `maxBytes`; once `signal`
 * aborts, the range being read is abandoned at its next chunk, which cancels it.
 */
export const readPartHeaders = async (
  root: BodyPart,
  size: number,
  read: RangeStream,
  {
    containers = false,
    maxBytes,
    ranges: rangeOptions,
    signal,
  }: {
    containers?: boolean;
    maxBytes: number;
    ranges?: RangeOptions;
    signal?: AbortSignal;
  }
): Promise<Map<string, HeaderField[]> | PartHeadersRefused> => {
  const ranges = partHeaderRanges(root, size, rangeOptions);
  if (ranges.reduce((sum, r) => sum + r.length, 0) > maxBytes) {
    return "overBudget";
  }
  const headers = new Map<string, HeaderField[]>();
  const scanner = pushScanner({ containers, headers });
  for (const range of ranges) {
    if (signal?.aborted) {
      return "aborted";
    }
    // oxlint-disable-next-line no-await-in-loop -- the scanner takes the ranges in order
    const chunks = await read(range);
    if (!chunks) {
      return "unreadable";
    }
    // oxlint-disable-next-line no-await-in-loop -- one range's chunks, in order
    for await (const piece of chunks) {
      if (signal?.aborted) {
        // Leaving the loop returns the iterator, which cancels the read.
        return "aborted";
      }
      scanner.push(piece);
    }
  }
  scanner.end();
  return headers;
};
