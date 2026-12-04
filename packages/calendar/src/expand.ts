// An event's occurrences (jscalendarbis 3.3): the start, the times its rule makes and the
// overrides' added times, less the excluded ones, each moved and lengthened as its override says.
// Computed on read, never stored (ADR 0027); the envelope stored beside each event lets a query read
// only the events that may have an occurrence in its window.
import {
  DAY_MS,
  formatLocal,
  nominalMs,
  parseDuration,
  parseLocal,
  SECOND_MS,
} from "./datetime";
import type { Duration } from "./datetime";
import type { JSCalendarEvent } from "./jscalendar";
import { isObject } from "./json-checks";
import { applyPatchObject } from "./patch";
import { Meter, readRule, ruleStarts } from "./rrule";
import type { Rule } from "./rrule";
import { toLocal, toUtc } from "./tz";

/** The expansion limits (ADR 0027): instances per event and per query, candidates per query. */
export const LIMITS = {
  /** One event's share of a query's candidates: past it, the event stands for its start alone. */
  candidatesPerEvent: 20_000,
  candidatesPerQuery: 200_000,
  instancesPerEvent: 1000,
  instancesPerQuery: 10_000,
  /**
   * `maxExpandedQueryDuration`, P800D: Bulwark Lite 1.17.1's free scroll grows a month view to 371
   * days a side of a six-week grid, up to 784 days, and never reads the limit.
   */
  windowMs: 800 * DAY_MS,
} as const;

/** Slack on each side of an envelope: floating times (up to 14 hours) and tzdata changes. */
export const ENVELOPE_SLACK_MS = 2 * DAY_MS;

/** One occurrence: its recurrence id (null for an event that does not recur) and its times. */
export interface Occurrence {
  recurrenceId: string | null;
  /** The occurrence's start in local milliseconds of its time zone. */
  start: number;
  startUtc: number;
  endUtc: number;
}

/** A UTC window [after, before): an occurrence is in it when it ends after `after` and starts before `before`. */
export interface Window {
  after: number;
  before: number;
}

const ZERO: Duration = { days: 0, seconds: 0 };

const durationOf = (value: unknown): Duration => parseDuration(value) ?? ZERO;

/** A time zone property: its id, or null for floating. */
const zoneOf = (value: unknown): string | null =>
  typeof value === "string" ? value : null;

/** The UTC start and end of a local start with a duration in `zone` (1.5.6). */
export const timesOf = (
  start: number,
  duration: Duration,
  zone: string | null
): { startUtc: number; endUtc: number } => ({
  endUtc:
    toUtc(start + duration.days * DAY_MS, zone) + duration.seconds * SECOND_MS,
  startUtc: toUtc(start, zone),
});

/** Whether an event recurs: it has a rule or an override. */
export const recurs = (event: JSCalendarEvent): boolean =>
  event.recurrenceRule !== undefined ||
  (isObject(event.recurrenceOverrides) &&
    Object.keys(event.recurrenceOverrides).length > 0);

/** The event's start, duration, zone (a floating event takes `floating`), rule and overrides. */
const shapeOf = (event: JSCalendarEvent, floating: string | null) => {
  const rule =
    event.recurrenceRule === undefined ? null : readRule(event.recurrenceRule);
  return {
    duration: durationOf(event.duration),
    floating,
    overrides: isObject(event.recurrenceOverrides)
      ? event.recurrenceOverrides
      : {},
    rule: typeof rule === "string" ? null : rule,
    start: parseLocal(event.start) ?? 0,
    zone: zoneOf(event.timeZone) ?? floating,
  };
};

type Shape = ReturnType<typeof shapeOf>;

/** The occurrence at a recurrence id, moved and lengthened as its override says. */
const occurrenceAt = (
  shape: Shape,
  recurrenceId: number,
  patch: unknown
): Occurrence => {
  const override = isObject(patch) ? patch : {};
  const start = parseLocal(override.start) ?? recurrenceId;
  const duration =
    override.duration === undefined
      ? shape.duration
      : durationOf(override.duration);
  // An override's null timeZone makes that occurrence floating (jscalendarbis 1.4.6).
  const zone =
    override.timeZone === undefined
      ? shape.zone
      : (zoneOf(override.timeZone) ?? shape.floating);
  return {
    recurrenceId: formatLocal(recurrenceId),
    start,
    ...timesOf(start, duration, zone),
  };
};

const overlaps = (
  o: { startUtc: number; endUtc: number },
  window: Window
): boolean =>
  o.startUtc < window.before &&
  (o.endUtc > window.after || o.startUtc >= window.after);

/** How far a gap moved the occurrence's local start forward; zero for a start outside a gap. */
const movedBy = (occurrence: Occurrence, zone: string | null): number =>
  toLocal(occurrence.startUtc, zone) - occurrence.start;

/** Why an expansion stopped: past an instance limit, or past the meter. */
export type ExpansionLimit = "tooMany" | "exhausted";

/**
 * The start times of the rule (or the start alone), from near `from`, local.
 * @yields {number} each start time, ascending
 */
const startTimes = function* startTimes(
  shape: Shape,
  from: number,
  meter: Meter
): Generator<number> {
  if (shape.rule === null) {
    yield shape.start;
    return;
  }
  yield* ruleStarts(shape.start, shape.rule, from, meter);
};

/** Takes one occurrence; false once the per-event limit is passed. */
type Push = (occurrence: Occurrence) => boolean;

/** The occurrences the rule (or the start) makes near the window, but those an override replaces. */
const ruleOccurrences = (
  shape: Shape,
  window: Window,
  meter: Meter,
  push: Push
): ExpansionLimit | null => {
  // Local times lie within 14 hours of UTC; an occurrence that starts before `from` ends before the window.
  const from = window.after - nominalMs(shape.duration) - ENVELOPE_SLACK_MS;
  for (const start of startTimes(shape, from, meter)) {
    const occurrence = occurrenceAt(shape, start, null);
    // Local starts ascend; their UTC ones step back only after a start in a gap, and by no more than
    // the gap moved it forward: an hour of daylight saving, a day where a zone crossed the date line.
    if (
      occurrence.startUtc >= window.before &&
      occurrence.startUtc - movedBy(occurrence, shape.zone) >= window.before
    ) {
      break;
    }
    const replaced = Object.hasOwn(shape.overrides, formatLocal(start));
    if (!(replaced || push(occurrence))) {
      return "tooMany";
    }
  }
  return meter.exhausted ? "exhausted" : null;
};

/** The occurrences each override that is not an exclusion makes, moved as it says. */
const overrideOccurrences = (
  shape: Shape,
  meter: Meter,
  push: Push
): ExpansionLimit | null => {
  for (const [key, patch] of Object.entries(shape.overrides)) {
    if (!meter.spend()) {
      return "exhausted";
    }
    const recurrenceId = parseLocal(key);
    const excluded = isObject(patch) && patch.excluded === true;
    if (
      recurrenceId !== null &&
      !excluded &&
      !push(occurrenceAt(shape, recurrenceId, patch))
    ) {
      return "tooMany";
    }
  }
  return null;
};

/**
 * The event's occurrences in the window, ordered by UTC start, at most `limit` of them; a floating
 * event is read in `floating`. An event that does not recur is its one occurrence, with a null
 * recurrence id. The meter is spent by every rule candidate and override.
 */
export const occurrences = (
  event: JSCalendarEvent,
  window: Window,
  floating: string | null,
  meter: Meter,
  limit: number = LIMITS.instancesPerEvent
): Occurrence[] | ExpansionLimit => {
  const shape = shapeOf(event, floating);
  if (!recurs(event)) {
    const single = {
      recurrenceId: null,
      start: shape.start,
      ...timesOf(shape.start, shape.duration, shape.zone),
    };
    return overlaps(single, window) ? [single] : [];
  }
  const out: Occurrence[] = [];
  const push = (occurrence: Occurrence): boolean => {
    if (overlaps(occurrence, window)) {
      out.push(occurrence);
    }
    return out.length <= limit;
  };
  const stopped =
    ruleOccurrences(shape, window, meter, push) ??
    overrideOccurrences(shape, meter, push);
  return (
    stopped ??
    out.toSorted(
      (a, b) =>
        a.startUtc - b.startUtc ||
        (a.recurrenceId ?? "").localeCompare(b.recurrenceId ?? "")
    )
  );
};

/**
 * The event's occurrences in the window, as `occurrences` finds them within the event's own share
 * of the query's meter (`LIMITS.candidatesPerEvent`), charged to `meter`. An event whose rule needs
 * more (a huge count of a fine-grained rule) stands for its start alone, so it cannot fail the
 * query on its own; "exhausted" only once the query's meter itself is spent.
 */
export const eventOccurrences = (
  event: JSCalendarEvent,
  window: Window,
  floating: string | null,
  meter: Meter,
  limit: number = LIMITS.instancesPerEvent
): Occurrence[] | ExpansionLimit => {
  const own = new Meter(
    Math.min(LIMITS.candidatesPerEvent, meter.limit - meter.spent)
  );
  const found = occurrences(event, window, floating, own, limit);
  meter.spend(own.spent);
  if (meter.exhausted) {
    return "exhausted";
  }
  if (found !== "exhausted") {
    return found;
  }
  const shape = shapeOf(event, floating);
  const start = {
    recurrenceId: formatLocal(shape.start),
    start: shape.start,
    ...timesOf(shape.start, shape.duration, shape.zone),
  };
  return overlaps(start, window) ? [start] : [];
};

/**
 * Whether `recurrenceId` names an occurrence of a recurring event: an override's key that is not
 * excluded, or a time its rule makes (the start among them). Null when the meter ran out first.
 */
export const isOccurrence = (
  event: JSCalendarEvent,
  recurrenceId: string,
  meter: Meter
): boolean | null => {
  const at = parseLocal(recurrenceId);
  if (at === null || !recurs(event)) {
    return false;
  }
  const shape = shapeOf(event, null);
  if (Object.hasOwn(shape.overrides, recurrenceId)) {
    const patch = shape.overrides[recurrenceId];
    return !(isObject(patch) && patch.excluded === true);
  }
  for (const start of startTimes(shape, at, meter)) {
    if (start >= at) {
      return start === at;
    }
  }
  return meter.exhausted ? null : false;
};

/**
 * Which of `times`, ascending, the rule (or the start alone) makes. A counted rule is stepped from
 * its start whatever the time asked, so one walk serves them all; a rule without count jumps to each.
 */
const madeAmong = (
  shape: Shape,
  times: readonly number[],
  meter: Meter
): Set<number> => {
  const made = new Set<number>();
  let starts: Iterator<number> | null = null;
  let current = Number.NEGATIVE_INFINITY;
  for (const at of times) {
    if (starts === null || shape.rule?.count === undefined) {
      starts = startTimes(shape, at, meter);
      current = Number.NEGATIVE_INFINITY;
    }
    while (current < at) {
      const next = starts.next();
      current = next.done === true ? Number.POSITIVE_INFINITY : next.value;
    }
    if (current === at) {
      made.add(at);
    }
  }
  return made;
};

/**
 * Which of `recurrenceIds` name occurrences of the event, as `isOccurrence` finds each, spending
 * `meter` (`madeAmong`). Once the meter is spent, no further time the rule makes is found.
 */
export const occurrencesAmong = (
  event: JSCalendarEvent,
  recurrenceIds: readonly string[],
  meter: Meter
): Set<string> => {
  if (!recurs(event)) {
    return new Set();
  }
  const shape = shapeOf(event, null);
  const asked = recurrenceIds.flatMap((id) => {
    const at = parseLocal(id);
    return at === null ? [] : [{ at, id }];
  });
  const overridden = ({ id }: { id: string }) =>
    Object.hasOwn(shape.overrides, id);
  const made = madeAmong(
    shape,
    asked
      .filter((a) => !overridden(a))
      .map((a) => a.at)
      .toSorted((a, b) => a - b),
    meter
  );
  return new Set(
    asked
      .filter((a) => {
        const patch = shape.overrides[a.id];
        return overridden(a)
          ? !(isObject(patch) && patch.excluded === true)
          : made.has(a.at);
      })
      .map((a) => a.id)
  );
};

/**
 * One occurrence as an event of its own (JMAP Calendars 5.7): the base with its override applied,
 * `start` at the recurrence id unless the override moves it, `recurrenceId` (and its time zone) set
 * and no rule or overrides. Null when the override no longer applies to the base.
 */
export const occurrenceEvent = (
  event: JSCalendarEvent,
  recurrenceId: string
): JSCalendarEvent | null => {
  const { recurrenceOverrides, recurrenceRule: _, ...base } = event;
  const patch = isObject(recurrenceOverrides)
    ? recurrenceOverrides[recurrenceId]
    : undefined;
  const applied = applyPatchObject(
    { ...base, start: recurrenceId },
    isObject(patch) ? patch : {}
  );
  if (typeof applied === "string") {
    return null;
  }
  return {
    ...applied,
    recurrenceId,
    ...(typeof event.timeZone === "string"
      ? { recurrenceIdTimeZone: event.timeZone }
      : {}),
  };
};

/** The bounds of an event's occurrences in UTC (null at the end: no end), slack included. */
export interface Envelope {
  start: number;
  end: number | null;
}

/** The start and duration each override sets, for the envelope. */
const overrideTimes = (shape: Shape): { start: number; end: number }[] =>
  Object.entries(shape.overrides).flatMap(([key, patch]) => {
    const recurrenceId = parseLocal(key);
    if (recurrenceId === null || (isObject(patch) && patch.excluded === true)) {
      return [];
    }
    const o = occurrenceAt(shape, recurrenceId, patch);
    return [{ end: o.endUtc, start: o.startUtc }];
  });

/** The UTC end of the rule's last occurrence, or null when it has none in reach. */
const ruleEnd = (
  shape: Shape & { rule: Rule },
  meter: Meter
): number | null => {
  const { rule } = shape;
  if (rule.until !== undefined) {
    return timesOf(rule.until, shape.duration, shape.zone).endUtc;
  }
  if (rule.count === undefined) {
    return null;
  }
  let last = shape.start;
  for (const start of ruleStarts(shape.start, rule, shape.start, meter)) {
    last = start;
  }
  return meter.exhausted
    ? null
    : timesOf(last, shape.duration, shape.zone).endUtc;
};

/**
 * The event's envelope, a floating event read as UTC: from its earliest start to its last end,
 * each widened by the slack. A rule without an end, or whose last occurrence the meter cannot
 * reach, leaves the end open.
 */
export const envelopeOf = (event: JSCalendarEvent, meter: Meter): Envelope => {
  const shape = shapeOf(event, null);
  const base = timesOf(shape.start, shape.duration, shape.zone);
  const extra = overrideTimes(shape);
  const starts = [base.startUtc, ...extra.map((o) => o.start)];
  const end =
    shape.rule === null
      ? base.endUtc
      : ruleEnd({ ...shape, rule: shape.rule }, meter);
  return {
    end:
      end === null
        ? null
        : Math.max(end, base.endUtc, ...extra.map((o) => o.end)) +
          ENVELOPE_SLACK_MS,
    start: Math.min(...starts) - ENVELOPE_SLACK_MS,
  };
};

/** The event's start in UTC, a floating one read as UTC: the "start" sort of a query that does not expand. */
export const startUtcOf = (event: JSCalendarEvent): number => {
  const shape = shapeOf(event, null);
  return toUtc(shape.start, shape.zone);
};
