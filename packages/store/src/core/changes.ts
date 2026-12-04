// Paging over the change log, with whole-changeId pages. Positions are
// numbers; how a protocol writes them (JMAP's state strings) is the protocol layer's business.
import { CannotCalculateChanges, Result } from "@cubby/result";

import type { Op } from "./tx";

export interface ChangeRow {
  changeId: number;
  objectId: string;
  op: Op;
}

/**
 * A position in the change log: the store's Epoch and the last change id taken in. `offset` is set
 * only inside a change id too large for one page: how many of its rows were already delivered.
 */
export interface ChangePosition {
  epoch: number;
  changeId: number;
  offset: number | null;
}

/** Where the change log stands: the store's Epoch and its change counter, the last change id taken. */
export interface ChangeMark {
  epoch: number;
  counter: number;
}

/** One page of changes after a position, collapsed per object, and the position the next page starts from. */
export interface ChangePage {
  created: string[];
  updated: string[];
  destroyed: string[];
  next: ChangePosition;
  hasMore: boolean;
}

interface StoreClock {
  epoch: number;
  counter: number;
  oldest: number;
  /** The type's high-water mark, `state_<type>`. */
  typeState: number;
}

const cannot = (description: string) =>
  Result.err(new CannotCalculateChanges({ description }));

/**
 * Validates a position against the store's epoch, counter and retained history. `upToDate` is true
 * for a whole-change position at or past the type's high-water mark: nothing can have changed, even
 * when that mark is older than the retained history.
 */
export const checkPosition = (
  since: ChangePosition,
  clock: StoreClock
): Result<{ upToDate: boolean }, CannotCalculateChanges> => {
  if (since.epoch !== clock.epoch) {
    return cannot("the state is from another epoch");
  }
  if (since.changeId > clock.counter) {
    return cannot("the state is newer than the store");
  }
  if (since.offset === null && since.changeId >= clock.typeState) {
    return Result.ok({ upToDate: true });
  }
  // A whole-change position needs every row after it; a paging one also needs the rows of its own change id.
  const pruned =
    since.offset === null
      ? since.changeId < clock.oldest - 1
      : since.changeId < clock.oldest || since.offset < 1;
  if (pruned) {
    return cannot("history for this state has been pruned");
  }
  return Result.ok({ upToDate: false });
};

/**
 * Cuts `rows` (at most limit + 1, ordered by changeId then objectId) into a page that ends on a whole
 * change id. When the first change id alone exceeds the limit, returns exactly `limit` of its rows and
 * a position with an offset. `typeState` is the type's current high-water mark.
 */
export const pageChanges = (
  rows: readonly ChangeRow[],
  limit: number,
  since: ChangePosition,
  typeState: number
): { page: ChangeRow[]; next: ChangePosition; hasMore: boolean } => {
  const { epoch } = since;
  const at = (changeId: number, offset: number | null = null) => ({
    changeId,
    epoch,
    offset,
  });
  if (rows.length <= limit) {
    return {
      hasMore: false,
      next: at(Math.max(since.changeId, typeState)),
      page: [...rows],
    };
  }
  const page = rows.slice(0, limit);
  const last = page.at(-1)?.changeId ?? since.changeId;
  if (rows[limit]?.changeId !== last) {
    return { hasMore: true, next: at(last), page };
  }
  if (page[0]?.changeId === last) {
    const before =
      since.offset !== null && last === since.changeId ? since.offset : 0;
    return {
      hasMore: true,
      next: at(last, before + page.length),
      page,
    };
  }
  const whole = page.filter((r) => r.changeId !== last);
  return {
    hasMore: true,
    next: at(whole.at(-1)?.changeId ?? since.changeId),
    page: whole,
  };
};

/** Collapses rows per object: created then destroyed is omitted, created otherwise wins, then destroyed over updated. */
export const collapse = (
  rows: readonly ChangeRow[]
): Pick<ChangePage, "created" | "updated" | "destroyed"> => {
  const folded = new Map<string, { first: Op; destroyed: boolean }>();
  for (const row of rows) {
    const entry = folded.get(row.objectId);
    if (entry) {
      entry.destroyed ||= row.op === "destroyed";
    } else {
      folded.set(row.objectId, {
        destroyed: row.op === "destroyed",
        first: row.op,
      });
    }
  }
  const out = {
    created: [] as string[],
    destroyed: [] as string[],
    updated: [] as string[],
  };
  for (const [objectId, { first, destroyed }] of folded) {
    if (first === "created") {
      if (!destroyed) {
        out.created.push(objectId);
      }
    } else if (destroyed) {
      out.destroyed.push(objectId);
    } else {
      out.updated.push(objectId);
    }
  }
  return out;
};
