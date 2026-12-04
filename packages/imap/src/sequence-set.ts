// Sequence sets and UID sets (RFC 9051 §9 `sequence-set`, RFC 5182's `$`). A parsed set keeps
// `*` unresolved; `resolveSet` turns it into sorted, disjoint, inclusive ranges against the
// largest number in use, which the session knows and the parser does not.

/** A message sequence number or UID; `*` is the largest in use. */
export type SeqNumber = number | "*";

/** A set as the client wrote it, or `$`, the saved result of the last SEARCH (RFC 5182). */
export type SequenceSet =
  | { kind: "set"; ranges: readonly (readonly [SeqNumber, SeqNumber])[] }
  | { kind: "saved" };

/** Sorted, disjoint, non-adjacent inclusive ranges, each within 1..2^32-1. */
export type Ranges = readonly (readonly [number, number])[];

const MAX_NUMBER = 4_294_967_295;

const seqNumber = (text: string): SeqNumber | null => {
  if (text === "*") {
    return "*";
  }
  // nz-number: no leading zero, below 2^32.
  if (!/^[1-9]\d{0,9}$/u.test(text)) {
    return null;
  }
  const n = Number(text);
  return n <= MAX_NUMBER ? n : null;
};

/** Parses `sequence-set` or `$`; null when the text is not one. */
export const parseSequenceSet = (text: string): SequenceSet | null => {
  if (text === "$") {
    return { kind: "saved" };
  }
  const ranges: (readonly [SeqNumber, SeqNumber])[] = [];
  for (const part of text.split(",")) {
    const colon = part.indexOf(":");
    const first = seqNumber(colon === -1 ? part : part.slice(0, colon));
    const last = colon === -1 ? first : seqNumber(part.slice(colon + 1));
    if (first === null || last === null) {
      return null;
    }
    ranges.push([first, last]);
  }
  return { kind: "set", ranges };
};

/**
 * The ranges of a set with every `*` read as `max`, each range put in order (`4:2` is `2:4`),
 * clamped to start at 1, then sorted and merged. With `max` 0 a lone `*` therefore resolves to
 * nothing. Values above `max` are kept: for message sequence numbers the caller answers BAD
 * (RFC 9051 §9 `seq-number`); for UIDs they match nothing. For UIDs in an empty Mailbox the
 * caller passes UIDNEXT as `max`, as RFC 9051 reads `*` there.
 */
export const resolveSet = (
  ranges: readonly (readonly [SeqNumber, SeqNumber])[],
  max: number
): Ranges => {
  const ordered: [number, number][] = [];
  for (const [a, b] of ranges) {
    const x = a === "*" ? max : a;
    const y = b === "*" ? max : b;
    const lo = Math.max(1, Math.min(x, y));
    const hi = Math.max(x, y);
    if (hi >= lo) {
      ordered.push([lo, hi]);
    }
  }
  ordered.sort((p, q) => p[0] - q[0]);
  const merged: [number, number][] = [];
  for (const range of ordered) {
    const last = merged.at(-1);
    if (last && range[0] <= last[1] + 1) {
      last[1] = Math.max(last[1], range[1]);
    } else {
      merged.push(range);
    }
  }
  return merged;
};

/** Whether `n` is in resolved ranges, by binary search. */
export const inRanges = (ranges: Ranges, n: number): boolean => {
  let lo = 0;
  let hi = ranges.length - 1;
  while (lo <= hi) {
    const mid = Math.floor((lo + hi) / 2);
    const range = ranges[mid] as readonly [number, number];
    if (n < range[0]) {
      hi = mid - 1;
    } else if (n > range[1]) {
      lo = mid + 1;
    } else {
      return true;
    }
  }
  return false;
};

/** Resolved ranges from ascending numbers. */
export const rangesOf = (ascending: Iterable<number>): Ranges => {
  const out: [number, number][] = [];
  for (const n of ascending) {
    const last = out.at(-1);
    if (last && n === last[1] + 1) {
      last[1] = n;
    } else if (!last || n > last[1]) {
      out.push([n, n]);
    }
  }
  return out;
};

/**
 * Numbers in their given order as ranges of their ascending runs, `5 3 4 1 2` as `5,3:4,1:2`: a
 * set that keeps an order, as COPYUID (RFC 4315 §3) and an extended SORT's ALL (RFC 5267 §3.2)
 * need.
 */
export const orderedRanges = (numbers: Iterable<number>): Ranges => {
  const out: [number, number][] = [];
  for (const n of numbers) {
    const last = out.at(-1);
    if (last && n === last[1] + 1) {
      last[1] = n;
    } else {
      out.push([n, n]);
    }
  }
  return out;
};

/** The `sequence-set` text of resolved ranges, such as `1:3,7`; the empty string for none. */
export const formatRanges = (ranges: Ranges): string =>
  ranges.map(([lo, hi]) => (lo === hi ? `${lo}` : `${lo}:${hi}`)).join(",");
