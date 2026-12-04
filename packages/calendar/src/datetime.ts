// JSCalendar's date and time types (jscalendarbis 1.5.4 to 1.5.7) as numbers. A LocalDateTime is
// held as "local milliseconds": the milliseconds Date.UTC gives its fields, so calendar arithmetic
// needs no time zone; a UTCDateTime as ordinary epoch milliseconds.

export const SECOND_MS = 1000;
export const MINUTE_MS = 60 * SECOND_MS;
export const HOUR_MS = 60 * MINUTE_MS;
export const DAY_MS = 24 * HOUR_MS;

/** The earliest and latest date-time any event may hold (`minDateTime`, `maxDateTime`). */
export const MIN_DATE_TIME = Date.UTC(1900, 0, 1);
export const MAX_DATE_TIME = Date.UTC(2199, 11, 31, 23, 59, 59);

const LOCAL = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}$/u;
const UTC = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/u;

const pad = (n: number, width = 2) => String(n).padStart(width, "0");

/** Local milliseconds as a LocalDateTime. */
export const formatLocal = (ms: number): string => {
  const d = new Date(ms);
  return `${pad(d.getUTCFullYear(), 4)}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}T${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())}`;
};

/**
 * The milliseconds of a date-time's fields read as UTC, or null. Date.UTC rolls an impossible field
 * (month 13, day 31 of a 30-day month, hour 24, second 60) into the next and reads a year below 100
 * as 19xx, so a value that does not come back the same is refused.
 */
const fields = (pattern: RegExp, value: unknown): number | null => {
  if (typeof value !== "string" || !pattern.test(value)) {
    return null;
  }
  const n = (from: number, to: number) => Number(value.slice(from, to));
  const ms = Date.UTC(
    n(0, 4),
    n(5, 7) - 1,
    n(8, 10),
    n(11, 13),
    n(14, 16),
    n(17, 19)
  );
  return formatLocal(ms) === value.slice(0, 19) ? ms : null;
};

/** A LocalDateTime (1.5.5) as local milliseconds, or null. */
export const parseLocal = (value: unknown): number | null =>
  fields(LOCAL, value);

/** A UTCDateTime (1.5.4: upper case, `Z`, no fraction) as epoch milliseconds, or null. */
export const parseUtc = (value: unknown): number | null => fields(UTC, value);

/** Epoch milliseconds as a UTCDateTime, seconds only. */
export const formatUtc = (ms: number): string =>
  `${formatLocal(Math.floor(ms / SECOND_MS) * SECOND_MS)}Z`;

/** Local milliseconds whose date is within `minDateTime` and `maxDateTime`. */
export const inRange = (ms: number): boolean =>
  ms >= MIN_DATE_TIME && ms <= MAX_DATE_TIME;

/** A Duration (1.5.6): nominal days (weeks are seven) and exact seconds. */
export interface Duration {
  days: number;
  seconds: number;
}

/** The largest number any one component may have: past it a duration leaves the date range. */
const MAX_COMPONENT = 10_000_000;

// dur-cal = (dur-week [dur-day] / dur-day); dur-time = "T" (H [M [S]] / M [S] / S).
const DURATION =
  /^[+-]?P(?:\d+W)?(?:\d+D)?(?:T(?:\d+H(?:\d+M(?:\d+S)?)?|\d+M(?:\d+S)?|\d+S))?$/u;
const COMPONENT = /(?<n>\d+)(?<unit>[WDHMS])/gu;
const DAY_UNITS: Record<string, number> = { D: 1, W: 7 };
const SECOND_UNITS: Record<string, number> = { H: 3600, M: 60, S: 1 };

/** The components of one side of a duration, each times its unit's weight; null past the bound. */
const sumOf = (part: string, units: Record<string, number>): number | null => {
  let total = 0;
  for (const { groups } of part.matchAll(COMPONENT)) {
    const n = Number(groups?.n);
    if (n > MAX_COMPONENT) {
      return null;
    }
    total += n * (units[groups?.unit ?? ""] ?? 0);
  }
  return total;
};

/** A Duration, or with `signed` a SignedDuration (1.5.7), with its sign applied; null if malformed. */
export const parseDuration = (
  value: unknown,
  signed = false
): Duration | null => {
  if (
    typeof value !== "string" ||
    !DURATION.test(value) ||
    value.endsWith("P") ||
    (!signed && /^[+-]/u.test(value))
  ) {
    return null;
  }
  const [date = "", time = ""] = value.split("T");
  const days = sumOf(date, DAY_UNITS);
  const seconds = sumOf(time, SECOND_UNITS);
  if (days === null || seconds === null) {
    return null;
  }
  const factor = value.startsWith("-") ? -1 : 1;
  return { days: factor * days, seconds: factor * seconds };
};

/** A Duration's length when no time zone transition falls within it. */
export const nominalMs = (duration: Duration): number =>
  duration.days * DAY_MS + duration.seconds * SECOND_MS;

/** A non-negative duration as JSCalendar writes it, weeks never used. */
export const formatDuration = (ms: number): string => {
  let rest = Math.max(0, Math.round(ms / SECOND_MS));
  const days = Math.floor(rest / 86_400);
  rest -= days * 86_400;
  const hours = Math.floor(rest / 3600);
  rest -= hours * 3600;
  const minutes = Math.floor(rest / 60);
  const seconds = rest - minutes * 60;
  const time = `${hours > 0 ? `${hours}H` : ""}${minutes > 0 ? `${minutes}M` : ""}${seconds > 0 ? `${seconds}S` : ""}`;
  if (days === 0 && time === "") {
    return "PT0S";
  }
  return `P${days > 0 ? `${days}D` : ""}${time === "" ? "" : `T${time}`}`;
};

/** The calendar fields of local milliseconds; `weekday` is 0 for Monday to 6 for Sunday. */
export const civil = (ms: number) => {
  const d = new Date(ms);
  return {
    day: d.getUTCDate(),
    hour: d.getUTCHours(),
    minute: d.getUTCMinutes(),
    month: d.getUTCMonth() + 1,
    second: d.getUTCSeconds(),
    weekday: (d.getUTCDay() + 6) % 7,
    year: d.getUTCFullYear(),
  };
};

/** Days since 1970-01-01 of a date. */
export const epochDay = (year: number, month: number, day: number): number =>
  Date.UTC(year, month - 1, day) / DAY_MS;

const isLeapYear = (year: number): boolean =>
  (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;

const MONTH_DAYS = [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];

export const daysInMonth = (year: number, month: number): number =>
  (MONTH_DAYS[month - 1] ?? 31) + Number(month === 2 && isLeapYear(year));

export const daysInYear = (year: number): number =>
  isLeapYear(year) ? 366 : 365;
