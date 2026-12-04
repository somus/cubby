// A change through a synthetic id (JMAP Calendars 5.9): "the server MUST process an update as an
// update to the recurrence override for that instance on the base event, and a destroy as removing
// just that instance". The base event that results goes through the store's checks whole.
import { isObject, pointerTokens, recurs } from "@cubby/calendar";
import type { JSCalendarEvent, Meter } from "@cubby/calendar";
import { PROTOTYPE_NAMES } from "@cubby/model";
import { Result } from "@cubby/result";

import { jmapError } from "../core/errors";
import type { JmapError } from "../core/errors";
import { applyPatch } from "../core/patch";
import { hasOccurrence } from "./event-view";

/** What an occurrence cannot change on its own: the series' and JMAP's own properties. */
const SERIES_ONLY = new Set([
  "recurrenceRule",
  "recurrenceOverrides",
  "recurrenceId",
  "recurrenceIdTimeZone",
  "uid",
  "@type",
  "calendarIds",
  "isDraft",
  "id",
  "baseEventId",
  "isOrigin",
  "utcStart",
  "utcEnd",
]);

const notFound = () => Result.err(jmapError("notFound", "no such occurrence"));

/** The event's overrides, copied. */
const overridesOf = (event: JSCalendarEvent): Record<string, unknown> =>
  isObject(event.recurrenceOverrides) ? { ...event.recurrenceOverrides } : {};

/**
 * One pointer of an occurrence's patch folded into its `override`, in place: applied inside a
 * property the override sets, or replacing the properties it covers.
 */
const foldPointer = (
  override: Record<string, unknown>,
  path: string,
  value: unknown
): Result<void, JmapError> => {
  const tokens = pointerTokens(path);
  if (tokens.some((token) => PROTOTYPE_NAMES.has(token))) {
    return Result.err(
      jmapError(
        "invalidPatch",
        `${path} names a property that cannot be patched`
      )
    );
  }
  const first = tokens[0] ?? "";
  if (SERIES_ONLY.has(first)) {
    return Result.err(
      jmapError(
        "invalidProperties",
        `${first} cannot change for one occurrence`,
        { properties: [first] }
      )
    );
  }
  const parent = Object.keys(override).find((key) =>
    path.startsWith(`${key}/`)
  );
  if (parent === undefined) {
    for (const key of Object.keys(override).filter((k) =>
      k.startsWith(`${path}/`)
    )) {
      Reflect.deleteProperty(override, key);
    }
    override[path] = value;
    return Result.ok();
  }
  const inside = override[parent];
  if (!isObject(inside)) {
    return Result.err(jmapError("invalidPatch", `${parent} is not an object`));
  }
  const applied = applyPatch(inside, {
    [path.slice(parent.length + 1)]: value,
  });
  if (applied.isErr()) {
    return applied;
  }
  override[parent] = applied.value;
  return Result.ok();
};

/**
 * The base event with `patch`, made against one occurrence, folded into that occurrence's
 * override: a pointer inside a property the override already sets is applied inside that value;
 * a pointer that covers others the override sets replaces them.
 */
export const applyOverridePatch = (
  event: JSCalendarEvent,
  recurrenceId: string,
  patch: Record<string, unknown>,
  meter: Meter
): Result<JSCalendarEvent, JmapError> => {
  if (!hasOccurrence(event, recurrenceId, meter)) {
    return notFound();
  }
  const overrides = overridesOf(event);
  const current = overrides[recurrenceId];
  const override: Record<string, unknown> = isObject(current)
    ? { ...current }
    : {};
  for (const [path, value] of Object.entries(patch)) {
    const folded = foldPointer(override, path, value);
    if (folded.isErr()) {
      return folded;
    }
  }
  return Result.ok({
    ...event,
    recurrenceOverrides: { ...overrides, [recurrenceId]: override },
  });
};

/**
 * The base event without one occurrence: excluded when its rule or start makes it, its override
 * dropped when only the override added it.
 */
export const destroyOccurrence = (
  event: JSCalendarEvent,
  recurrenceId: string,
  meter: Meter
): Result<JSCalendarEvent, JmapError> => {
  if (!hasOccurrence(event, recurrenceId, meter)) {
    return notFound();
  }
  const overrides = overridesOf(event);
  Reflect.deleteProperty(overrides, recurrenceId);
  const without = { ...event, recurrenceOverrides: overrides };
  const made =
    event.start === recurrenceId ||
    (recurs(without) && hasOccurrence(without, recurrenceId, meter));
  return Result.ok({
    ...event,
    recurrenceOverrides: made
      ? { ...overrides, [recurrenceId]: { excluded: true } }
      : overrides,
  });
};
