// A VTIMEZONE (RFC 5545 3.6.5) for an IANA zone, from the same Intl tables the recurrence engine
// reads (`tz.ts`), so a scheduling message carries the offsets Cubby itself used. It covers the
// years an event's times fall in, from the year before its first: when the zone's changes in those
// years follow one yearly rule each (a month, a weekday, the nth or last of the month, a local
// time), a DAYLIGHT and a STANDARD with an RRULE as in RFC 5545 3.6.5's examples, which also covers
// an open-ended series; otherwise each change explicitly, as RDATEs. A zone that never changes is
// one STANDARD.
import { DAY_MS, daysInMonth, formatLocal } from "./datetime";
import { offsetAt, transitionsIn } from "./tz";
import type { Transition } from "./tz";

/** The UTC years a zone's times fall in; `open` when a series runs on without end. */
export interface ZoneSpan {
  first: number;
  last: number;
  open: boolean;
}

/** How far past its first year an open-ended series is checked against the yearly rules. */
const OPEN_YEARS = 5;

const WEEKDAYS = ["SU", "MO", "TU", "WE", "TH", "FR", "SA"];

/** One yearly change: its month (0-based), weekday, nth of the month (-1 the last) and local time. */
interface YearlyRule {
  month: number;
  weekday: number;
  nth: number;
  time: number;
  from: number;
  to: number;
}

/** A change as a yearly rule, read from its local time before the change. */
const ruleOf = ({ at, from, to }: Transition): YearlyRule => {
  const local = new Date(at + from);
  const year = local.getUTCFullYear();
  const month = local.getUTCMonth();
  const day = local.getUTCDate();
  return {
    from,
    month,
    nth: day + 7 > daysInMonth(year, month + 1) ? -1 : Math.ceil(day / 7),
    time: (((at + from) % DAY_MS) + DAY_MS) % DAY_MS,
    to,
    weekday: local.getUTCDay(),
  };
};

/** The instant a yearly rule makes in `year`. */
const onsetIn = (rule: YearlyRule, year: number): number => {
  const first = new Date(Date.UTC(year, rule.month, 1)).getUTCDay();
  const length = daysInMonth(year, rule.month + 1);
  const last = new Date(Date.UTC(year, rule.month, length)).getUTCDay();
  const day =
    rule.nth > 0
      ? 1 + ((rule.weekday - first + 7) % 7) + (rule.nth - 1) * 7
      : length - ((last - rule.weekday + 7) % 7);
  return Date.UTC(year, rule.month, day) + rule.time - rule.from;
};

/** The yearly rules that make exactly `changes` in the years `first` to `last`, or null. */
const yearlyRules = (
  changes: readonly Transition[],
  first: number,
  last: number
): YearlyRule[] | null => {
  const seed = changes.filter((t) => new Date(t.at).getUTCFullYear() === first);
  if (seed.length !== 2) {
    return null;
  }
  const rules = seed.map(ruleOf);
  const made: Transition[] = [];
  for (let year = first; year <= last; year += 1) {
    for (const rule of rules) {
      made.push({ at: onsetIn(rule, year), from: rule.from, to: rule.to });
    }
  }
  made.sort((a, b) => a.at - b.at);
  const same =
    made.length === changes.length &&
    made.every(
      (t, i) =>
        t.at === changes[i]?.at &&
        t.from === changes[i]?.from &&
        t.to === changes[i]?.to
    );
  return same ? rules : null;
};

const pad = (n: number) => String(n).padStart(2, "0");

/** An offset as iCalendar's UTC-OFFSET: `+hhmm`, with seconds when it has them. */
const utcOffset = (ms: number): string => {
  const sign = ms < 0 ? "-" : "+";
  const total = Math.abs(Math.round(ms / 1000));
  const seconds = total % 60;
  return `${sign}${pad(Math.floor(total / 3600))}${pad(Math.floor(total / 60) % 60)}${seconds === 0 ? "" : pad(seconds)}`;
};

/** A local time as iCalendar's DATE-TIME form. */
const localValue = (local: number): string =>
  formatLocal(local).replaceAll(/[-:]/gu, "");

/** One observance: DAYLIGHT when it moves the clock forward, its onsets and offsets. */
const observance = (
  from: number,
  to: number,
  onsets: readonly number[],
  rrule: string | null
): string[] => {
  const kind = to > from ? "DAYLIGHT" : "STANDARD";
  const [start, ...more] = onsets.map((at) => localValue(at + from));
  return [
    `BEGIN:${kind}`,
    `DTSTART:${start}`,
    `TZOFFSETFROM:${utcOffset(from)}`,
    `TZOFFSETTO:${utcOffset(to)}`,
    ...(rrule === null ? [] : [`RRULE:${rrule}`]),
    ...(more.length === 0 ? [] : [`RDATE:${more.join(",")}`]),
    `END:${kind}`,
  ];
};

/** Each change explicitly, those with the same offsets in one observance with RDATEs. */
const explicit = (changes: readonly Transition[]): string[] => {
  const groups = new Map<string, Transition[]>();
  for (const change of changes) {
    const key = `${change.from} ${change.to}`;
    groups.set(key, [...(groups.get(key) ?? []), change]);
  }
  return [...groups.values()].flatMap((group) => {
    const [head] = group;
    return head
      ? observance(
          head.from,
          head.to,
          group.map((t) => t.at),
          null
        )
      : [];
  });
};

/** The content lines of the VTIMEZONE of `zone` over `span`. */
export const vtimezoneLines = (zone: string, span: ZoneSpan): string[] => {
  const first = span.first - 1;
  const last = span.open
    ? Math.max(span.last, span.first + OPEN_YEARS)
    : span.last + 1;
  const changes = transitionsIn(zone, first, last);
  const rules = yearlyRules(changes, first, last);
  const start = Date.UTC(first, 0, 1);
  const offset = offsetAt(zone, start);
  // Before the first change the zone keeps the offset it had at the start of the first year.
  const opening = observance(offset, offset, [start - offset], null);
  const body =
    rules === null
      ? [...opening, ...explicit(changes)]
      : rules.flatMap((rule) =>
          observance(
            rule.from,
            rule.to,
            [onsetIn(rule, first)],
            `FREQ=YEARLY;BYMONTH=${rule.month + 1};BYDAY=${rule.nth}${WEEKDAYS[rule.weekday]}`
          )
        );
  return [
    "BEGIN:VTIMEZONE",
    `TZID:${zone}`,
    ...(changes.length === 0 ? opening : body),
    "END:VTIMEZONE",
  ];
};
