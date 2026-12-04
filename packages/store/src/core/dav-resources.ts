// What CardDAV's cards and CalDAV's events share as resources (ADR 0061): a lookup's names split
// by kind, the check that a sync position can still be answered, and a page of a collection's
// changes merged from what changed and what left.
import { CannotCalculateChanges, Result } from "@cubby/result";
import type { Db } from "@cubby/sql";

import { readMeta } from "./tx";

/** A lookup's names: the `href`s clients chose, and the ids naming resources that have none. */
export const namesOf = (
  refs: readonly ({ href: string } | { id: number })[]
): { hrefs: string[]; ids: number[] } => ({
  hrefs: refs.flatMap((ref) => ("href" in ref ? [ref.href] : [])),
  ids: refs.flatMap((ref) => ("id" in ref ? [ref.id] : [])),
});

/**
 * The change counter, when a sync position at `changeId` can still be answered: not past the
 * counter, and not below the removal records' floor kept at `floor`. A position inside `changeId`
 * (`midChange`) still needs that change's records; one after it, only later ones.
 */
export const syncCounter = (
  db: Db,
  changeId: number,
  midChange: boolean,
  floor: "card_removal_floor" | "calendar_event_removal_floor"
): Result<number, CannotCalculateChanges> => {
  const counter = readMeta(db, "change_counter");
  const needed = changeId + (midChange ? 0 : 1);
  return changeId > counter || needed < readMeta(db, floor)
    ? Result.err(
        new CannotCalculateChanges({
          description: "the sync position is unknown or its history is pruned",
        })
      )
    : Result.ok(counter);
};

/**
 * A page of a collection's changes: its changed and removed rows merged in `order`, at most
 * `limit`, with `more` when some are left and the `last` row kept. A resource that left twice is
 * named once, by its latest record (`keyOf`).
 */
export const changePage = <Row>(
  changed: readonly Row[],
  removed: readonly Row[],
  limit: number,
  order: (a: Row, b: Row) => number,
  keyOf: (row: Row) => unknown
): { changed: Row[]; removed: Row[]; last: Row | undefined; more: boolean } => {
  const page = [
    ...changed.map((row) => ({ removed: false, row })),
    ...removed.map((row) => ({ removed: true, row })),
  ]
    .toSorted((a, b) => order(a.row, b.row))
    .slice(0, limit + 1);
  const kept = page.slice(0, limit);
  const removals = new Map(
    kept.flatMap((entry) =>
      entry.removed ? [[keyOf(entry.row), entry.row]] : []
    )
  );
  return {
    changed: kept.flatMap((entry) => (entry.removed ? [] : [entry.row])),
    last: kept.at(-1)?.row,
    more: page.length > limit,
    removed: [...removals.values()],
  };
};
