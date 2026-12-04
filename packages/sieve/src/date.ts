// RFC 2822 date-time extraction and the RFC 5260 date parts.

export interface DateTime {
  /** Milliseconds since the epoch, UTC. */
  ms: number;
  /** The zone written in the value, in minutes east of UTC. */
  offset: number;
}

const MONTHS = [
  "jan",
  "feb",
  "mar",
  "apr",
  "may",
  "jun",
  "jul",
  "aug",
  "sep",
  "oct",
  "nov",
  "dec",
];
const WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const MONTH_NAMES = [
  "Jan",
  "Feb",
  "Mar",
  "Apr",
  "May",
  "Jun",
  "Jul",
  "Aug",
  "Sep",
  "Oct",
  "Nov",
  "Dec",
];

const NAMED_ZONES: Record<string, number> = {
  cdt: -5 * 60,
  cst: -6 * 60,
  edt: -4 * 60,
  est: -5 * 60,
  gmt: 0,
  mdt: -6 * 60,
  mst: -7 * 60,
  pdt: -7 * 60,
  pst: -8 * 60,
  ut: 0,
  utc: 0,
  z: 0,
};

const DATE_TIME =
  /^(?:[a-z]{3}\s*,\s*)?(?<day>\d{1,2})\s+(?<month>[a-z]{3})\s+(?<year>\d{2,4})\s+(?<hour>\d{1,2})\s*:\s*(?<minute>\d{2})(?:\s*:\s*(?<second>\d{2}))?\s*(?<zone>[+-]\d{4}|[a-z]{1,5})$/iu;

const stripComments = (text: string): string => {
  let out = "";
  let depth = 0;
  for (const char of text) {
    if (char === "(") {
      depth += 1;
    } else if (char === ")" && depth > 0) {
      depth -= 1;
    } else if (depth === 0) {
      out += char;
    }
  }
  return out;
};

const daysInMonth = (year: number, month: number): number =>
  new Date(Date.UTC(year, month, 0)).getUTCDate();

const fullYear = (text: string): number => {
  const year = Number(text);
  if (text.length === 2) {
    return year + (year < 50 ? 2000 : 1900);
  }
  return text.length === 3 ? year + 1900 : year;
};

/** Minutes east of UTC; obsolete, unknown and military zones count as -0000 (RFC 2822 §4.3). */
const zoneOffset = (zone: string): number | null => {
  if (zone.startsWith("+") || zone.startsWith("-")) {
    const minutes = Number(zone.slice(3, 5));
    if (minutes > 59) {
      return null;
    }
    return (
      (zone.startsWith("-") ? -1 : 1) *
      (Number(zone.slice(1, 3)) * 60 + minutes)
    );
  }
  return NAMED_ZONES[zone.toLowerCase()] ?? 0;
};

const parseOne = (text: string): DateTime | null => {
  const groups = DATE_TIME.exec(
    stripComments(text).trim().replaceAll(/\s+/gu, " ")
  )?.groups;
  if (!groups) {
    return null;
  }
  const month = MONTHS.indexOf((groups.month ?? "").toLowerCase()) + 1;
  const year = fullYear(groups.year ?? "");
  const day = Number(groups.day);
  const hour = Number(groups.hour);
  const minute = Number(groups.minute);
  const second = groups.second === undefined ? 0 : Number(groups.second);
  const offset = zoneOffset(groups.zone ?? "");
  const valid =
    month > 0 &&
    day >= 1 &&
    day <= daysInMonth(year, month) &&
    hour <= 23 &&
    minute <= 59 &&
    second <= 60;
  if (!valid || offset === null) {
    return null;
  }
  const utc = Date.UTC(
    year,
    month - 1,
    day,
    hour,
    minute,
    Math.min(second, 59)
  );
  return { ms: utc - offset * 60_000, offset };
};

/**
 * Extracts a date-time that is the whole field value or follows its last semicolon
 * (RFC 5260 §4), or null when there is no valid one.
 */
export const parseDateTime = (value: string): DateTime | null => {
  const whole = parseOne(value);
  if (whole) {
    return whole;
  }
  const semicolon = value.lastIndexOf(";");
  return semicolon === -1 ? null : parseOne(value.slice(semicolon + 1));
};

/** Parses "+hhmm" / "-hhmm" into minutes east of UTC, or null. */
export const parseZone = (zone: string): number | null => {
  const groups = /^(?<sign>[+-])(?<hours>\d{2})(?<minutes>[0-5]\d)$/u.exec(
    zone
  )?.groups;
  if (!groups) {
    return null;
  }
  return (
    (groups.sign === "-" ? -1 : 1) *
    (Number(groups.hours) * 60 + Number(groups.minutes))
  );
};

const pad = (value: number, width: number): string =>
  String(value).padStart(width, "0");

const formatZone = (offset: number, separator = ""): string => {
  const sign = offset < 0 ? "-" : "+";
  const abs = Math.abs(offset);
  return `${sign}${pad(Math.floor(abs / 60), 2)}${separator}${pad(abs % 60, 2)}`;
};

const DAY_MS = 86_400_000;
/** Days from 1858-11-17 (MJD 0) to 1970-01-01. */
const MJD_EPOCH = 40_587;

/** The RFC 5260 §4.2 date part of an instant shown in the given zone, or null for an unknown part. */
export const datePart = (
  ms: number,
  offset: number,
  part: string
): string | null => {
  const local = new Date(ms + offset * 60_000);
  const year = pad(local.getUTCFullYear(), 4);
  const month = pad(local.getUTCMonth() + 1, 2);
  const day = pad(local.getUTCDate(), 2);
  const hour = pad(local.getUTCHours(), 2);
  const minute = pad(local.getUTCMinutes(), 2);
  const second = pad(local.getUTCSeconds(), 2);
  switch (part.toLowerCase()) {
    case "year": {
      return year;
    }
    case "month": {
      return month;
    }
    case "day": {
      return day;
    }
    case "date": {
      return `${year}-${month}-${day}`;
    }
    case "julian": {
      return String(Math.floor((ms + offset * 60_000) / DAY_MS) + MJD_EPOCH);
    }
    case "hour": {
      return hour;
    }
    case "minute": {
      return minute;
    }
    case "second": {
      return second;
    }
    case "time": {
      return `${hour}:${minute}:${second}`;
    }
    case "iso8601": {
      const zone = offset === 0 ? "Z" : formatZone(offset, ":");
      return `${year}-${month}-${day}T${hour}:${minute}:${second}${zone}`;
    }
    case "std11": {
      const weekday = WEEKDAYS[local.getUTCDay()] ?? "";
      const monthName = MONTH_NAMES[local.getUTCMonth()] ?? "";
      return `${weekday}, ${local.getUTCDate()} ${monthName} ${year} ${hour}:${minute}:${second} ${formatZone(offset)}`;
    }
    case "zone": {
      return formatZone(offset);
    }
    case "weekday": {
      return String(local.getUTCDay());
    }
    default: {
      return null;
    }
  }
};
