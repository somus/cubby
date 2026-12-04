// The MSN map of a selected Mailbox (ADR 0034, ADR 0035): its UIDs ascending in a Uint32Array,
// MSN = index + 1, and the range arithmetic VANISHED needs without walking a client's set, which
// may span 4 billion UIDs.
import { inRanges, rangesOf } from "@cubby/imap";
import type { Ranges } from "@cubby/imap";
import type { MailboxDelta } from "@cubby/store";

import { holdMemory } from "../mail-session/memory";

/**
 * The MSN maps every session of this isolate may hold: an isolate's 128 MB is shared by all its
 * connections, so a SELECT past it is refused with `NO [LIMIT]` (ADR 0034). SMTP's buffered
 * DATA counts against it too (`mail-session/memory.ts`).
 */
export const ISOLATE_MAP_BYTES = 32 * 1024 * 1024;

/** Whether this isolate can hold `bytes` more of maps. */
export { memoryFits as mapFits } from "../mail-session/memory";

/** Records a map replaced by another, either of them empty. */
export const accountMap = (before: Uint32Array, after: Uint32Array): void => {
  holdMemory(after.byteLength - before.byteLength);
};

/** The index of the first UID at or above `uid` in a sorted map. */
export const lowerBound = (uids: Uint32Array, uid: number): number => {
  let lo = 0;
  let hi = uids.length;
  while (lo < hi) {
    const mid = Math.floor((lo + hi) / 2);
    if ((uids[mid] as number) < uid) {
      lo = mid + 1;
    } else {
      hi = mid;
    }
  }
  return lo;
};

/** One message a command names: its sequence number and UID. */
export interface Target {
  msn: number;
  uid: number;
}

/** The messages of resolved MSN ranges, each within the map. */
export const msnTargets = (map: Uint32Array, ranges: Ranges): Target[] => {
  const targets: Target[] = [];
  for (const [lo, hi] of ranges) {
    for (let msn = lo; msn <= hi; msn += 1) {
      targets.push({ msn, uid: map[msn - 1] as number });
    }
  }
  return targets;
};

/**
 * Resolved MSN ranges as UID ranges, `a:b` as the one range from `a`'s UID to `b`'s, which holds
 * no UID of the map outside it since the map is sorted; numbers past the map are dropped.
 */
export const msnRanges = (map: Uint32Array, ranges: Ranges): Ranges =>
  ranges.flatMap(([lo, hi]): [number, number][] => {
    const last = Math.min(hi, map.length);
    return lo <= last ? [[map[lo - 1] as number, map[last - 1] as number]] : [];
  });

/** The messages of resolved UID ranges that are in the map, never walking the ranges themselves. */
export const uidTargets = (map: Uint32Array, ranges: Ranges): Target[] => {
  const targets: Target[] = [];
  for (const [lo, hi] of ranges) {
    for (
      let at = lowerBound(map, lo);
      at < map.length && (map[at] as number) <= hi;
      at += 1
    ) {
      targets.push({ msn: at + 1, uid: map[at] as number });
    }
  }
  return targets;
};

/**
 * The map's UIDs a delta removed: its Tombstones' UIDs that are in the map, so an UID already
 * reported or never known is never reported (ADR 0035), or, below `tombstone_floor - 1`,
 * the map's UIDs no longer present.
 */
export const goneFrom = (
  map: Uint32Array,
  delta: MailboxDelta
): Set<number> => {
  const gone = new Set<number>();
  if (delta.vanished === null) {
    const present = new Set<number>(delta.present);
    for (const uid of map) {
      if (!present.has(uid)) {
        gone.add(uid);
      }
    }
    return gone;
  }
  for (const uid of delta.vanished) {
    if (map[lowerBound(map, uid)] === uid) {
      gone.add(uid);
    }
  }
  return gone;
};

/** The map without `gone`, with `added` (ascending, above every UID in it) after. */
export const nextMap = (
  map: Uint32Array,
  gone: ReadonlySet<number>,
  added: readonly number[]
): Uint32Array => {
  const next = new Uint32Array(map.length - gone.size + added.length);
  let n = 0;
  for (const uid of map) {
    if (!gone.has(uid)) {
      next[n] = uid;
      n += 1;
    }
  }
  next.set(added, n);
  return next;
};

/** `a` without `b`, both resolved ranges. */
const rangesMinus = (a: Ranges, b: Ranges): Ranges => {
  const out: [number, number][] = [];
  let j = 0;
  for (const [lo, hi] of a) {
    let start = lo;
    while (j < b.length && (b[j] as readonly [number, number])[1] < start) {
      j += 1;
    }
    for (let k = j; k < b.length && start <= hi; k += 1) {
      const [blo, bhi] = b[k] as readonly [number, number];
      if (blo > hi) {
        break;
      }
      if (blo > start) {
        out.push([start, blo - 1]);
      }
      start = Math.max(start, bhi + 1);
    }
    if (start <= hi) {
      out.push([start, hi]);
    }
  }
  return out;
};

/**
 * The UIDs within `among` (resolved ranges) removed after a delta's MODSEQ: from its Tombstones,
 * or, below `tombstone_floor - 1`, every UID of the set below UIDNEXT not present now (ADR 0020).
 */
export const vanishedWithin = (delta: MailboxDelta, among: Ranges): Ranges => {
  if (delta.vanished !== null) {
    return rangesOf(delta.vanished.filter((uid) => inRanges(among, uid)));
  }
  const below: Ranges = [[1, Math.max(1, delta.uidNext - 1)]];
  const within = rangesMinus(among, rangesMinus(among, below));
  return rangesMinus(within, rangesOf(delta.present ?? []));
};
