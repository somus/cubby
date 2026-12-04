// The recurrence rule engine (jscalendarbis 3.3.3): a RecurrenceRule read and checked, and the
// start times it makes, in local milliseconds of the event's time zone. It follows 3.3.3.1
// literally: each period's candidate days are filtered by every byX, then times are made from
// byHour, byMinute and bySecond, then bySetPosition picks among them. Where the filters can only
// keep the days byMonthDay or byDay name, those are the candidates rather than every day of the
// period (`madeFromLists`). Every candidate costs the meter one unit, so a rule that makes
// nothing, or makes a time every second, stops at its limit.
import {
  civil,
  DAY_MS,
  daysInMonth,
  daysInYear,
  epochDay,
  HOUR_MS,
  MAX_DATE_TIME,
  MINUTE_MS,
  parseLocal,
  SECOND_MS,
} from "./datetime";
import { isObject } from "./json-checks";

const FREQUENCIES = [
  "yearly",
  "monthly",
  "weekly",
  "daily",
  "hourly",
  "minutely",
  "secondly",
] as const;
export type Frequency = (typeof FREQUENCIES)[number];

const WEEKDAYS = ["mo", "tu", "we", "th", "fr", "sa", "su"] as const;

/** A weekday (0 Monday to 6 Sunday), and its nth occurrence in the period when set. */
export interface NDay {
  day: number;
  nth?: number;
}

/** A checked RecurrenceRule; `until` is in local milliseconds. */
export interface Rule {
  frequency: Frequency;
  interval: number;
  skip: "omit" | "forward" | "backward";
  firstDayOfWeek: number;
  byDay?: NDay[];
  byMonthDay?: number[];
  byMonth?: number[];
  byYearDay?: number[];
  byWeekNo?: number[];
  byHour?: number[];
  byMinute?: number[];
  bySecond?: number[];
  bySetPosition?: number[];
  count?: number;
  until?: number;
}

/** Counts the work of an expansion; once spent, the expansion stops and says so. */
export class Meter {
  spent = 0;
  readonly limit: number;

  constructor(limit: number) {
    this.limit = limit;
  }

  /** Spends `n` units; false once the limit is passed. */
  spend(n = 1): boolean {
    this.spent += n;
    return this.spent <= this.limit;
  }

  get exhausted(): boolean {
    return this.spent > this.limit;
  }
}

/** The most entries one byX list may have: more than any period can use. */
const MAX_LIST = 400;

const intList = (
  value: unknown,
  min: number,
  max: number,
  allowNegative: boolean
): number[] | null => {
  if (!Array.isArray(value) || value.length === 0 || value.length > MAX_LIST) {
    return null;
  }
  const ok = value.every(
    (n) =>
      Number.isInteger(n) &&
      Math.abs(n) >= min &&
      Math.abs(n) <= max &&
      (allowNegative || n >= 0)
  );
  return ok ? [...new Set(value as number[])].toSorted((a, b) => a - b) : null;
};

/** One NDay entry, or null when malformed. */
const nDay = (entry: unknown): NDay | null => {
  if (!isObject(entry) || (entry["@type"] ?? "NDay") !== "NDay") {
    return null;
  }
  const day = WEEKDAYS.indexOf(entry.day as (typeof WEEKDAYS)[number]);
  const nth = entry.nthOfPeriod;
  if (day === -1) {
    return null;
  }
  if (nth === undefined) {
    return { day };
  }
  return Number.isInteger(nth) && nth !== 0 && Math.abs(Number(nth)) <= 53
    ? { day, nth: Number(nth) }
    : null;
};

const nDays = (value: unknown): NDay[] | null => {
  if (!Array.isArray(value) || value.length === 0 || value.length > MAX_LIST) {
    return null;
  }
  const out = value.map(nDay);
  return out.every((entry) => entry !== null) ? (out as NDay[]) : null;
};

type Lists = Pick<
  Rule,
  | "byDay"
  | "byMonthDay"
  | "byMonth"
  | "byYearDay"
  | "byWeekNo"
  | "byHour"
  | "byMinute"
  | "bySecond"
  | "bySetPosition"
>;

/** Each byX list's reader: its value, checked, or null when malformed. */
const LISTS: Record<keyof Lists, (value: unknown) => unknown[] | null> = {
  byDay: nDays,
  byHour: (v) => intList(v, 0, 23, false),
  byMinute: (v) => intList(v, 0, 59, false),
  byMonth: (v) =>
    Array.isArray(v) &&
    v.length > 0 &&
    v.length <= 12 &&
    v.every((m) => typeof m === "string" && /^(?:[1-9]|1[0-2])$/u.test(m))
      ? [...new Set(v.map(Number))].toSorted((a, b) => a - b)
      : null,
  byMonthDay: (v) => intList(v, 1, 31, true),
  bySecond: (v) => intList(v, 0, 60, false),
  bySetPosition: (v) => intList(v, 1, 366 * 24 * 60, true),
  byWeekNo: (v) => intList(v, 1, 53, true),
  byYearDay: (v) => intList(v, 1, 366, true),
};

/** A member's value, its default when absent, if `ok` accepts it; undefined otherwise. */
const member = <T>(
  raw: Record<string, unknown>,
  name: string,
  fallback: unknown,
  ok: (value: unknown) => value is T
): T | undefined => {
  const value = raw[name] ?? fallback;
  return ok(value) ? value : undefined;
};

const SKIPS = ["omit", "forward", "backward"] as const;
const isFrequency = (v: unknown): v is Frequency =>
  FREQUENCIES.includes(v as Frequency);
const isSkip = (v: unknown): v is Rule["skip"] =>
  SKIPS.includes(v as Rule["skip"]);
const isWeekday = (v: unknown): v is (typeof WEEKDAYS)[number] =>
  WEEKDAYS.includes(v as (typeof WEEKDAYS)[number]);
const isInterval = (v: unknown): v is number =>
  Number.isSafeInteger(v) && Number(v) >= 1;
const isGregorian = (v: unknown): v is string => v === "gregorian";

/** The rule's frequency, interval, skip and week start, or why they are invalid. */
const readScalars = (raw: Record<string, unknown>): Rule | string => {
  if ((raw["@type"] ?? "RecurrenceRule") !== "RecurrenceRule") {
    return "@type must be RecurrenceRule";
  }
  const frequency = member(raw, "frequency", undefined, isFrequency);
  const skip = member(raw, "skip", "omit", isSkip);
  const firstDay = member(raw, "firstDayOfWeek", "mo", isWeekday);
  const interval = member(raw, "interval", 1, isInterval);
  const problems: [unknown, string][] = [
    [frequency, "frequency must be one of yearly to secondly"],
    [
      member(raw, "rscale", "gregorian", isGregorian),
      "only the gregorian rscale is supported",
    ],
    [skip, "skip must be omit, forward or backward"],
    [firstDay, "firstDayOfWeek must be a two-letter weekday"],
    [interval, "interval must be an integer of at least 1"],
  ];
  const problem = problems.find(([value]) => value === undefined);
  // Each value is defined once no problem is found.
  return problem
    ? problem[1]
    : {
        firstDayOfWeek: WEEKDAYS.indexOf(firstDay as (typeof WEEKDAYS)[number]),
        frequency: frequency as Frequency,
        interval: interval as number,
        skip: skip as Rule["skip"],
      };
};

/** The rule's `count` or `until`, set on `rule`; why they are invalid, or null. */
const readBound = (raw: Record<string, unknown>, rule: Rule): string | null => {
  if (raw.count !== undefined && raw.until !== undefined) {
    return "count and until cannot both be set";
  }
  if (raw.count !== undefined) {
    if (!(Number.isSafeInteger(raw.count) && Number(raw.count) >= 0)) {
      return "count must be an UnsignedInt";
    }
    rule.count = Number(raw.count);
  }
  if (raw.until !== undefined) {
    const until = parseLocal(raw.until);
    if (until === null) {
      return "until must be a LocalDateTime";
    }
    rule.until = until;
  }
  return null;
};

/**
 * A RecurrenceRule read into a Rule, or why it is invalid. Only the Gregorian `rscale` is accepted:
 * no other calendar system is implemented (docs/jmap-conformance.md item CAL4). Members the rule
 * does not define are left to the caller, which keeps them.
 */
export const readRule = (raw: unknown): Rule | string => {
  if (!isObject(raw)) {
    return "must be a RecurrenceRule object";
  }
  const rule = readScalars(raw);
  if (typeof rule === "string") {
    return rule;
  }
  for (const [name, read] of Object.entries(LISTS) as [
    keyof Lists,
    (value: unknown) => unknown[] | null,
  ][]) {
    if (raw[name] !== undefined) {
      const list = read(raw[name]);
      if (list === null) {
        return `${name} is not a valid list`;
      }
      (rule as unknown as Record<string, unknown>)[name] = list;
    }
  }
  return readBound(raw, rule) ?? rule;
};

/** Which byX lists a yearly rule has, as rule 3's conditions read them. */
interface Has {
  day: boolean;
  month: boolean;
  monthDay: boolean;
  weekNo: boolean;
}

/** The lists a yearly rule without byYearDay gets from the start, each when its condition holds. */
const YEARLY: [
  (has: Has) => boolean,
  (out: Rule, s: ReturnType<typeof civil>) => void,
][] = [
  [
    (has) => !(has.month || has.weekNo) && (has.monthDay || !has.day),
    (out, s) => {
      out.byMonth = [s.month];
    },
  ],
  [
    (has) => !(has.monthDay || has.weekNo || has.day),
    (out, s) => {
      out.byMonthDay = [s.day];
    },
  ],
  [
    (has) => has.weekNo && !(has.monthDay || has.day),
    (out, s) => {
      out.byDay = [{ day: s.weekday }];
    },
  ],
];

/** The lists a yearly rule without byYearDay gets from the start (3.3.3.1 rule 3). */
const implicitYearly = (out: Rule, s: ReturnType<typeof civil>): void => {
  const has: Has = {
    day: out.byDay !== undefined,
    month: out.byMonth !== undefined,
    monthDay: out.byMonthDay !== undefined,
    weekNo: out.byWeekNo !== undefined,
  };
  for (const [holds, add] of YEARLY) {
    if (holds(has)) {
      add(out, s);
    }
  }
};

/** The byDay, byMonthDay and byMonth lists 3.3.3.1 rule 3 adds from the start. */
const implicitDates = (out: Rule, s: ReturnType<typeof civil>): void => {
  const f = out.frequency;
  if (f === "weekly" && !out.byDay) {
    out.byDay = [{ day: s.weekday }];
  }
  if (f === "monthly" && !(out.byDay || out.byMonthDay)) {
    out.byMonthDay = [s.day];
  }
  if (f === "yearly" && !out.byYearDay) {
    implicitYearly(out, s);
  }
};

/** The byX lists 3.3.3.1 rule 3 adds from the start, beside the rule's own. */
const withImplicit = (rule: Rule, start: number): Rule => {
  const s = civil(start);
  const out: Rule = { ...rule };
  const rank = FREQUENCIES.indexOf(rule.frequency);
  if (rank < FREQUENCIES.indexOf("secondly") && !out.bySecond) {
    out.bySecond = [s.second];
  }
  if (rank < FREQUENCIES.indexOf("minutely") && !out.byMinute) {
    out.byMinute = [s.minute];
  }
  if (rank < FREQUENCIES.indexOf("hourly") && !out.byHour) {
    out.byHour = [s.hour];
  }
  implicitDates(out, s);
  return out;
};

/** The epoch day the weeks of `year` start on, week 1 holding at least four of its days. */
const weekYearStart = (year: number, firstDay: number): number => {
  const jan4 = epochDay(year, 1, 4);
  const { weekday } = civil(jan4 * DAY_MS);
  return jan4 - ((weekday - firstDay + 7) % 7);
};

/** Whether a date's week number, in the week year it belongs to, is in byWeekNo. */
const weekMatches = (day: number, year: number, rule: Rule): boolean => {
  const first = rule.firstDayOfWeek;
  let weekYear = year;
  if (day < weekYearStart(year, first)) {
    weekYear = year - 1;
  } else if (day >= weekYearStart(year + 1, first)) {
    weekYear = year + 1;
  }
  const start = weekYearStart(weekYear, first);
  const week = Math.floor((day - start) / 7) + 1;
  const weeks = (weekYearStart(weekYear + 1, first) - start) / 7;
  return (rule.byWeekNo ?? []).some(
    (n) => n === week || n === week - weeks - 1
  );
};

/** Whether `value` is one of `list`, counting a negative entry back from `length`. */
const signedIn = (list: readonly number[], value: number, length: number) =>
  list.some((n) => n === value || length + n + 1 === value);

const byDayMatches = (
  year: number,
  month: number,
  day: number,
  epoch: number,
  rule: Rule
): boolean => {
  if (!rule.byDay) {
    return true;
  }
  const { weekday } = civil(epoch * DAY_MS);
  const inYear = rule.frequency === "yearly" && !rule.byMonth;
  const index = inYear ? epoch - epochDay(year, 1, 1) + 1 : day;
  const length = inYear ? daysInYear(year) : daysInMonth(year, month);
  const nth = Math.floor((index - 1) / 7) + 1;
  const nthLast = -(Math.floor((length - index) / 7) + 1);
  return rule.byDay.some(
    (d) =>
      d.day === weekday &&
      (d.nth === undefined || d.nth === nth || d.nth === nthLast)
  );
};

/**
 * Whether a valid date passes byMonth, byWeekNo, byYearDay, byMonthDay (unless the caller made the
 * date from it) and byDay: each list absent, or holding the date.
 */
const dayMatches = (
  year: number,
  month: number,
  day: number,
  rule: Rule,
  fromMonthDay: boolean
): boolean => {
  const epoch = epochDay(year, month, day);
  const checks: [unknown, () => boolean][] = [
    [rule.byMonth, () => rule.byMonth?.includes(month) === true],
    [rule.byWeekNo, () => weekMatches(epoch, year, rule)],
    [
      rule.byYearDay,
      () =>
        signedIn(
          rule.byYearDay ?? [],
          epoch - epochDay(year, 1, 1) + 1,
          daysInYear(year)
        ),
    ],
    [
      fromMonthDay ? undefined : rule.byMonthDay,
      () => signedIn(rule.byMonthDay ?? [], day, daysInMonth(year, month)),
    ],
  ];
  return (
    checks.every(([list, passes]) => list === undefined || passes()) &&
    byDayMatches(year, month, day, epoch, rule)
  );
};

/**
 * The real date a byMonthDay value names in a month, moved as `skip` says when the month lacks it
 * (3.3.3.1 step 2): past the end, the next month's first day or this month's last; before the
 * start, this month's first day or the last day of the month before.
 */
const skipTarget = (
  year: number,
  month: number,
  n: number,
  forward: boolean
): { epoch: number; valid: boolean } => {
  const length = daysInMonth(year, month);
  const day = n > 0 ? n : length + n + 1;
  if (day >= 1 && day <= length) {
    return { epoch: epochDay(year, month, day), valid: true };
  }
  if (day > length) {
    const last = epochDay(year, month, length);
    return { epoch: forward ? last + 1 : last, valid: false };
  }
  const first = epochDay(year, month, 1);
  return { epoch: forward ? first : first - 1, valid: false };
};

/**
 * A yearly or monthly period's dates under a `skip` of forward or backward with byMonthDay: each
 * value of each month, moved to a real date where the month lacks it. A missing date passes
 * neither byWeekNo nor byYearDay; byDay reads the moved date. Epoch days, maybe repeated.
 */
const skippedDays = (
  year: number,
  months: readonly number[],
  rule: Rule,
  meter: Meter
): number[] => {
  const out: number[] = [];
  const forward = rule.skip === "forward";
  for (const month of months.filter(
    (m) => !rule.byMonth || rule.byMonth.includes(m)
  )) {
    for (const n of rule.byMonthDay ?? []) {
      if (!meter.spend()) {
        return out;
      }
      const { epoch, valid } = skipTarget(year, month, n, forward);
      const date = civil(epoch * DAY_MS);
      const kept = valid
        ? dayMatches(year, month, date.day, rule, true)
        : !(rule.byWeekNo || rule.byYearDay) &&
          byDayMatches(date.year, date.month, date.day, epoch, rule);
      if (kept) {
        out.push(epoch);
      }
    }
  }
  return out;
};

const ALL_MONTHS = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12];

/**
 * Whether a weekly, monthly or yearly rule's days can be made from its byMonthDay or byDay list
 * rather than filtered from every day of the period: no byWeekNo, byYearDay or bySetPosition, and
 * no byDay entry counted within the period. The filters then keep the same days.
 */
const madeFromLists = (rule: Rule): boolean =>
  ["yearly", "monthly", "weekly"].includes(rule.frequency) &&
  !(rule.byWeekNo || rule.byYearDay || rule.bySetPosition) &&
  !rule.byDay?.some((d) => d.nth !== undefined);

/** A month's days that byMonthDay names, else those its byDay weekdays fall on. */
const monthCandidates = (rule: Rule, year: number, month: number): number[] => {
  const length = daysInMonth(year, month);
  if (rule.byMonthDay) {
    return rule.byMonthDay
      .map((n) => (n > 0 ? n : length + n + 1))
      .filter((day) => day >= 1 && day <= length);
  }
  const { weekday } = civil(epochDay(year, month, 1) * DAY_MS);
  return (rule.byDay ?? []).flatMap((d) => {
    const first = 1 + ((d.day - weekday + 7) % 7);
    return Array.from(
      { length: Math.floor((length - first) / 7) + 1 },
      (_, i) => first + i * 7
    );
  });
};

/** The epoch days of a `madeFromLists` rule's period, before the filters, in order. */
const listedDays = (rule: Rule, periodStart: number): number[] => {
  const first = periodStart / DAY_MS;
  const { year, month, weekday } = civil(periodStart);
  const days =
    rule.frequency === "weekly"
      ? (rule.byDay ?? []).map((d) => first + ((d.day - weekday + 7) % 7))
      : (rule.frequency === "monthly"
          ? [month]
          : (rule.byMonth ?? ALL_MONTHS)
        ).flatMap((m) =>
          monthCandidates(rule, year, m).map((day) => epochDay(year, m, day))
        );
  return [...new Set(days)].toSorted((a, b) => a - b);
};

/** The epoch days of a day-or-longer period, before the filters. */
const daysOf = (rule: Rule, periodStart: number): number[] => {
  if (madeFromLists(rule)) {
    return listedDays(rule, periodStart);
  }
  const { year, month } = civil(periodStart);
  const first = periodStart / DAY_MS;
  if (rule.frequency === "yearly") {
    return (rule.byMonth ?? ALL_MONTHS).flatMap((m) =>
      Array.from({ length: daysInMonth(year, m) }, (_, i) =>
        epochDay(year, m, i + 1)
      )
    );
  }
  if (rule.frequency === "monthly") {
    return Array.from(
      { length: daysInMonth(year, month) },
      (_, i) => first + i
    );
  }
  return rule.frequency === "weekly"
    ? Array.from({ length: 7 }, (_, i) => first + i)
    : [first];
};

/** The epoch days of a day-or-longer period that pass the day filters, in order. */
const periodDays = (
  rule: Rule,
  periodStart: number,
  meter: Meter
): number[] => {
  const { year, month } = civil(periodStart);
  if (
    rule.skip !== "omit" &&
    rule.byMonthDay &&
    (rule.frequency === "yearly" || rule.frequency === "monthly")
  ) {
    const months = rule.frequency === "monthly" ? [month] : ALL_MONTHS;
    return [...new Set(skippedDays(year, months, rule, meter))].toSorted(
      (a, b) => a - b
    );
  }
  const out: number[] = [];
  for (const epoch of daysOf(rule, periodStart)) {
    if (!meter.spend()) {
      return out;
    }
    const date = civil(epoch * DAY_MS);
    if (dayMatches(date.year, date.month, date.day, rule, false)) {
      out.push(epoch);
    }
  }
  return out;
};

/** Every time `base` plus each of the minutes and seconds lists makes, each spending the meter. */
const clockTimes = (
  base: number,
  hours: readonly number[],
  minutes: readonly number[],
  seconds: readonly number[],
  meter: Meter
): number[] => {
  const out: number[] = [];
  for (const hour of hours) {
    for (const minute of minutes) {
      // A leap second (60) names no time Cubby can hold.
      for (const second of seconds.filter((s) => s < 60)) {
        if (!meter.spend()) {
          return out;
        }
        out.push(
          base + hour * HOUR_MS + minute * MINUTE_MS + second * SECOND_MS
        );
      }
    }
  }
  return out;
};

/** Whether an hourly, minutely or secondly period's own fields pass its rule's lists. */
const clockMatches = (rule: Rule, date: ReturnType<typeof civil>): boolean => {
  const f = rule.frequency;
  const minuteKept =
    f === "hourly" || !rule.byMinute || rule.byMinute.includes(date.minute);
  const secondKept =
    f !== "secondly" || !rule.bySecond || rule.bySecond.includes(date.second);
  return (
    (!rule.byHour || rule.byHour.includes(date.hour)) &&
    minuteKept &&
    secondKept
  );
};

/** An hourly, minutely or secondly period's times: its day and its own fields must pass. */
const shortPeriodTimes = (
  rule: Rule,
  periodStart: number,
  meter: Meter
): number[] => {
  const date = civil(periodStart);
  if (
    !meter.spend() ||
    !dayMatches(date.year, date.month, date.day, rule, false) ||
    !clockMatches(rule, date)
  ) {
    return [];
  }
  if (rule.frequency === "secondly") {
    return [periodStart];
  }
  const minutes = rule.frequency === "hourly" ? (rule.byMinute ?? []) : [0];
  return clockTimes(periodStart, [0], minutes, rule.bySecond ?? [], meter);
};

/** A period's candidate times, in order. */
const periodTimes = (rule: Rule, periodStart: number, meter: Meter): number[] =>
  FREQUENCIES.indexOf(rule.frequency) >= FREQUENCIES.indexOf("hourly")
    ? shortPeriodTimes(rule, periodStart, meter)
    : periodDays(rule, periodStart, meter).flatMap((day) =>
        clockTimes(
          day * DAY_MS,
          rule.byHour ?? [],
          rule.byMinute ?? [],
          rule.bySecond ?? [],
          meter
        )
      );

const FIXED: Partial<Record<Frequency, number>> = {
  daily: DAY_MS,
  hourly: HOUR_MS,
  minutely: MINUTE_MS,
  secondly: SECOND_MS,
  weekly: 7 * DAY_MS,
};

/** Where period 0 starts: the period that holds the start (3.3.3.1, extra rule 2). */
const firstPeriod = (rule: Rule, start: number): number => {
  const s = civil(start);
  const day = Date.UTC(s.year, s.month - 1, s.day);
  switch (rule.frequency) {
    case "yearly": {
      return Date.UTC(s.year, 0, 1);
    }
    case "monthly": {
      return Date.UTC(s.year, s.month - 1, 1);
    }
    case "weekly": {
      return day - ((s.weekday - rule.firstDayOfWeek + 7) % 7) * DAY_MS;
    }
    case "daily": {
      return day;
    }
    case "hourly": {
      return day + s.hour * HOUR_MS;
    }
    case "minutely": {
      return day + s.hour * HOUR_MS + s.minute * MINUTE_MS;
    }
    default: {
      return start;
    }
  }
};

/** Where period `p` (counted in intervals) starts. */
const periodStart = (rule: Rule, zero: number, p: number): number => {
  const step = p * rule.interval;
  const fixed = FIXED[rule.frequency];
  if (fixed !== undefined) {
    return zero + step * fixed;
  }
  const z = civil(zero);
  return rule.frequency === "yearly"
    ? Date.UTC(z.year + step, 0, 1)
    : Date.UTC(z.year, z.month - 1 + step, 1);
};

/** The period, in intervals, a rule without count can skip to, so that it ends before `from`. */
const skipTo = (rule: Rule, zero: number, from: number): number => {
  if (from <= zero) {
    return 0;
  }
  const fixed = FIXED[rule.frequency];
  let periods: number;
  if (fixed === undefined) {
    const z = civil(zero);
    const f = civil(from);
    periods =
      rule.frequency === "yearly"
        ? f.year - z.year
        : (f.year - z.year) * 12 + f.month - z.month;
  } else {
    periods = Math.floor((from - zero) / fixed);
  }
  return Math.max(0, Math.floor(periods / rule.interval) - 1);
};

/** The positions `bySetPosition` keeps of a period's sorted candidates. */
const setPositions = (
  list: readonly number[],
  positions: readonly number[]
): number[] =>
  [
    ...new Set(
      positions.flatMap((n) => {
        const value = n > 0 ? list[n - 1] : list[list.length + n];
        return value === undefined ? [] : [value];
      })
    ),
  ].toSorted((a, b) => a - b);

/** Whether the rule has made all it may: its count, or a time past `until` or `maxDateTime`. */
const ended = (rule: Rule, time: number, emitted: number): boolean =>
  (rule.until !== undefined && time > rule.until) ||
  time > MAX_DATE_TIME ||
  (rule.count !== undefined && emitted >= rule.count);

/**
 * A period's candidates as the rule keeps them: all made, every one complete (a period the meter
 * cut short is not used, since bySetPosition would pick from part of it), bySetPosition applied.
 * Null once the periods pass `maxDateTime` or the meter is spent.
 */
const periodKept = (
  full: Rule,
  zero: number,
  p: number,
  meter: Meter
): number[] | null => {
  const at = periodStart(full, zero, p);
  if (at > MAX_DATE_TIME || !meter.spend()) {
    return null;
  }
  const candidates = periodTimes(full, at, meter);
  if (meter.exhausted) {
    return null;
  }
  return full.bySetPosition
    ? setPositions(candidates, full.bySetPosition)
    : candidates;
};

/**
 * The start times a rule makes from `start`, in order, in local milliseconds: `start` first (it is
 * always the first occurrence and counts towards `count`), then each later time the rule makes,
 * up to `count` or `until`. A rule without `count` skips straight to the periods near `from`, so it
 * may leave out times before it; a rule with one is counted from its start. Each period and
 * candidate spends the meter; the generator ends when it is spent (`meter.exhausted`) or past
 * `maxDateTime`.
 * @yields {number} each start time, ascending
 */
export const ruleStarts = function* ruleStarts(
  start: number,
  rule: Rule,
  from: number,
  meter: Meter
): Generator<number> {
  if (ended(rule, start, 0)) {
    return;
  }
  const full = withImplicit(rule, start);
  const zero = firstPeriod(full, start);
  if (rule.count !== undefined || start >= from) {
    yield start;
  }
  let emitted = 1;
  let floor = start;
  for (
    let p = rule.count === undefined ? skipTo(full, zero, from) : 0;
    ;
    p += 1
  ) {
    const kept = periodKept(full, zero, p, meter);
    if (kept === null) {
      return;
    }
    const after = floor;
    const fresh = kept.filter((time) => time > after);
    const room = full.count === undefined ? fresh.length : full.count - emitted;
    const taken = fresh
      .slice(0, Math.max(0, room))
      .filter((time) => !ended(full, time, 0));
    yield* taken;
    emitted += taken.length;
    if (taken.length < fresh.length || emitted === full.count) {
      return;
    }
    floor = Math.max(floor, kept.at(-1) ?? floor);
  }
};
