// The count and octets an Account holds of one kind of object (Contact cards, calendar events),
// kept in two meta keys under hard limits, and the creation batch that reads and writes them once.
import { OverQuota, Result } from "@cubby/result";
import type { Db } from "@cubby/sql";

import { readMeta, writeMeta } from "./tx";
import type { QuotaCheck } from "./tx";

/** One kind's meta keys and limits; `noun` names the objects in a refusal, as "cards". */
export interface TallyKind {
  countKey: string;
  bytesKey: string;
  maxCount: number;
  maxBytes: number;
  noun: string;
}

/** The Account's count and octets of one kind. */
interface Tally {
  count: number;
  bytes: number;
}

const readTally = (db: Db, kind: TallyKind): Tally => {
  const count = readMeta(db, kind.countKey);
  return { bytes: readMeta(db, kind.bytesKey), count };
};

const writeTally = (db: Db, kind: TallyKind, tally: Tally): void => {
  writeMeta(db, kind.countKey, tally.count);
  writeMeta(db, kind.bytesKey, tally.bytes);
};

/**
 * Moves the tally by one write, refusing one past the kind's limits. A write that adds octets asks
 * `quota`, the storage soft limit, for them (ADR 0028); one that adds none goes on above it, as an
 * Email's edit does. A removal passes no `quota`.
 */
const addTo = (
  kind: TallyKind,
  tally: Tally,
  added: number,
  bytes: number,
  quota: QuotaCheck | null
): Result<void, OverQuota> => {
  const count = tally.count + added;
  const total = tally.bytes + bytes;
  if (added > 0 && count > kind.maxCount) {
    return Result.err(
      new OverQuota({
        description: `an Account holds at most ${kind.maxCount} ${kind.noun}`,
      })
    );
  }
  if (bytes > 0 && total > kind.maxBytes) {
    return Result.err(
      new OverQuota({
        description: `the Account's ${kind.noun} are at their size limit`,
      })
    );
  }
  const room = bytes > 0 && quota !== null ? quota(bytes) : Result.ok();
  if (room.isErr()) {
    return room;
  }
  tally.count = count;
  tally.bytes = total;
  return Result.ok();
};

/** Keeps the Account's count and octets of `kind` for one write (`addTo`). */
export const account = (
  db: Db,
  kind: TallyKind,
  added: number,
  bytes: number,
  quota: QuotaCheck | null
): Result<void, OverQuota> => {
  const tally = readTally(db, kind);
  const moved = addTo(kind, tally, added, bytes, quota);
  if (moved.isOk()) {
    writeTally(db, kind, tally);
  }
  return moved;
};

/** How a batch creates one kind of object from its drafts. */
export interface Creation<D, C, T, E> {
  /** Refuses a draft, or gives what `insert` needs; it sees the objects created before it. */
  check: (draft: D) => Result<C, E>;
  size: (draft: D) => number;
  insert: (draft: D, checked: C) => T;
}

/**
 * Creates objects in order, each answered as if it were created alone: a draft `check` passes asks
 * the tally and `quota` for its octets, and a refused one writes nothing. The tally is read at the
 * first draft that needs it and written once.
 */
export const createEach = <D, C, T, E>(
  db: Db,
  kind: TallyKind,
  quota: QuotaCheck,
  drafts: readonly Result<D, E>[],
  creation: Creation<D, C, T, E>
): Result<T, E | OverQuota>[] => {
  let tally: Tally | null = null;
  let created = 0;
  const out: Result<T, E | OverQuota>[] = [];
  for (const draft of drafts) {
    if (draft.isErr()) {
      out.push(Result.err(draft.error));
      continue;
    }
    const checked = creation.check(draft.value);
    if (checked.isErr()) {
      out.push(Result.err(checked.error));
      continue;
    }
    tally ??= readTally(db, kind);
    const counted = addTo(kind, tally, 1, creation.size(draft.value), quota);
    if (counted.isErr()) {
      out.push(Result.err(counted.error));
      continue;
    }
    created += 1;
    out.push(Result.ok(creation.insert(draft.value, checked.value)));
  }
  if (tally !== null && created > 0) {
    writeTally(db, kind, tally);
  }
  return out;
};
