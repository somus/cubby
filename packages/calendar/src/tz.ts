// IANA time zones through Intl (ADR 0027): workerd embeds full ICU data and has no Temporal, so a
// zone's UTC offsets come from `Intl.DateTimeFormat`. Each zone's offsets for a UTC year are found
// once per isolate, by sampling and bisecting, and kept as a table of transitions, so converting an
// instant costs a binary search rather than a call into ICU.
import { DAY_MS, SECOND_MS } from "./datetime";

/** A TimeZoneId's shape: an IANA name, never a bare offset such as "+05:00", which Intl accepts. */
const ZONE_NAME = /^[A-Za-z][\w+-]*(?:\/[\w+-]+)*$/u;
const MAX_ZONE_LENGTH = 64;

/** The spellings whose Intl names are kept per isolate before that cache starts again. */
const MAX_SPELLINGS = 4096;
/** Each accepted spelling's Intl name. */
const names = new Map<string, string>();
/** One formatter per Intl name: at most one per zone ICU knows, each tens of kilobytes. */
const formatters = new Map<string, Intl.DateTimeFormat>();

const formatterFor = (zone: string): Intl.DateTimeFormat =>
  new Intl.DateTimeFormat("en-US", {
    timeZone: zone,
    timeZoneName: "longOffset",
  });

/**
 * Whether Intl's name for a zone admits the spelling asked: the same name, or a link Intl resolves
 * to another zone (Etc/UTC to UTC, US/Eastern to America/New_York) that is not merely the resolved
 * name in other letter case. A case variant ("europe/paris") is refused.
 */
const isSpelledAsIntl = (zone: string, resolved: string): boolean =>
  resolved === zone || resolved.toLowerCase() !== zone.toLowerCase();

/** Intl's name for a zone spelling, or null when Intl does not know the zone under it. */
const intlName = (zone: string): string | null => {
  if (zone.length > MAX_ZONE_LENGTH || !ZONE_NAME.test(zone)) {
    return null;
  }
  const known = names.get(zone);
  if (known !== undefined) {
    return known;
  }
  let resolved: string;
  try {
    resolved = formatterFor(zone).resolvedOptions().timeZone;
  } catch {
    return null;
  }
  // A miss is never cached, and the hits are bounded, so no spelling grows the isolate unbounded.
  if (!isSpelledAsIntl(zone, resolved)) {
    return null;
  }
  if (names.size >= MAX_SPELLINGS) {
    names.clear();
  }
  names.set(zone, resolved);
  return resolved;
};

/** The formatter of an Intl zone name. */
const formatterOf = (name: string): Intl.DateTimeFormat => {
  const known = formatters.get(name);
  if (known) {
    return known;
  }
  const formatter = formatterFor(name);
  formatters.set(name, formatter);
  return formatter;
};

/** Whether `zone` is a time zone name Intl knows (jscalendarbis 1.5.8 TimeZoneId). */
export const isTimeZoneId = (zone: unknown): boolean =>
  typeof zone === "string" && intlName(zone) !== null;

const OFFSET =
  /^GMT(?:(?<sign>[+-])(?<h>\d{1,2})(?::(?<m>\d{2}))?(?::(?<s>\d{2}))?)?$/u;

/** How many offsets have been read from Intl in this isolate; tests read it. */
export const intlReads = { count: 0 };

/** The zone's UTC offset at an instant, in milliseconds, read from Intl. */
const intlOffset = (formatter: Intl.DateTimeFormat, utc: number): number => {
  intlReads.count += 1;
  const name =
    formatter.formatToParts(utc).find((part) => part.type === "timeZoneName")
      ?.value ?? "GMT";
  const groups = OFFSET.exec(name)?.groups;
  if (!groups) {
    return 0;
  }
  const seconds =
    Number(groups.h ?? 0) * 3600 +
    Number(groups.m ?? 0) * 60 +
    Number(groups.s ?? 0);
  return (groups.sign === "-" ? -seconds : seconds) * SECOND_MS;
};

/** A UTC year's offsets: the offset at its start, then each transition's instant and new offset. */
interface YearTable {
  at: number[];
  offset: number[];
}

/** Sampling step: two transitions closer than this, back to the same offset, would be missed. */
const STEP_MS = 4 * DAY_MS;
/** The zone-years kept per isolate before the cache starts again. */
const MAX_TABLES = 1024;
const tables = new Map<string, YearTable>();

const buildYear = (formatter: Intl.DateTimeFormat, year: number): YearTable => {
  const start = Date.UTC(year, 0, 1);
  const end = Date.UTC(year + 1, 0, 1);
  const table: YearTable = {
    at: [start],
    offset: [intlOffset(formatter, start)],
  };
  let from = start;
  let fromOffset = table.offset[0] ?? 0;
  while (from < end) {
    const to = Math.min(from + STEP_MS, end);
    const toOffset = intlOffset(formatter, to);
    if (toOffset === fromOffset) {
      from = to;
      continue;
    }
    // The first second after `from` whose offset differs from `fromOffset`.
    let lo = from;
    let hi = to;
    while (hi - lo > SECOND_MS) {
      const mid = lo + Math.floor((hi - lo) / 2 / SECOND_MS) * SECOND_MS;
      if (intlOffset(formatter, mid) === fromOffset) {
        lo = mid;
      } else {
        hi = mid;
      }
    }
    const changed = intlOffset(formatter, hi);
    if (hi < end) {
      table.at.push(hi);
      table.offset.push(changed);
    }
    from = hi;
    fromOffset = changed;
  }
  return table;
};

const tableOf = (zone: string, year: number): YearTable | null => {
  const name = intlName(zone);
  if (name === null) {
    return null;
  }
  // Keyed by Intl's name, so a link and its target share one table.
  const key = `${name}\u0000${year}`;
  const cached = tables.get(key);
  if (cached) {
    return cached;
  }
  const formatter = formatterOf(name);
  if (tables.size >= MAX_TABLES) {
    tables.clear();
  }
  const table = buildYear(formatter, year);
  tables.set(key, table);
  return table;
};

/** The zone's UTC offset at an instant, in milliseconds; 0 for an unknown zone. */
export const offsetAt = (zone: string, utc: number): number => {
  const table = tableOf(zone, new Date(utc).getUTCFullYear());
  if (!table) {
    return 0;
  }
  let lo = 0;
  let hi = table.at.length - 1;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if ((table.at[mid] ?? 0) <= utc) {
      lo = mid;
    } else {
      hi = mid - 1;
    }
  }
  return table.offset[lo] ?? 0;
};

/** A change of a zone's UTC offset: its instant and the offsets before and after, in milliseconds. */
export interface Transition {
  at: number;
  from: number;
  to: number;
}

/** The zone's offset changes within the UTC years `first` to `last`, from the same tables. */
export const transitionsIn = (
  zone: string,
  first: number,
  last: number
): Transition[] => {
  const out: Transition[] = [];
  let previous = offsetAt(zone, Date.UTC(first, 0, 1) - SECOND_MS);
  for (let year = first; year <= last; year += 1) {
    const table = tableOf(zone, year);
    for (const [index, at] of (table?.at ?? []).entries()) {
      const offset = table?.offset[index] ?? previous;
      if (offset !== previous) {
        out.push({ at, from: previous, to: offset });
        previous = offset;
      }
    }
  }
  return out;
};

/** Local milliseconds of an instant in `zone`; a null zone is floating, read as UTC. */
export const toLocal = (utc: number, zone: string | null): number =>
  zone === null ? utc : utc + offsetAt(zone, utc);

/**
 * The instant of local milliseconds in `zone` (null: floating, read as UTC). A local time in a gap
 * or an overlap takes the offset in effect before the transition (jscalendarbis 1.5.5): a gap's
 * time moves forward, an overlap's is its first instance.
 */
export const toUtc = (local: number, zone: string | null): number => {
  if (zone === null) {
    return local;
  }
  const before = offsetAt(zone, local - DAY_MS);
  const after = offsetAt(zone, local + DAY_MS);
  if (before === after) {
    return local - before;
  }
  // A transition lies within a day of the local time: find its instant.
  let lo = local - DAY_MS;
  let hi = local + DAY_MS;
  while (hi - lo > SECOND_MS) {
    const mid = lo + Math.floor((hi - lo) / 2 / SECOND_MS) * SECOND_MS;
    if (offsetAt(zone, mid) === before) {
      lo = mid;
    } else {
      hi = mid;
    }
  }
  return local < hi + Math.max(before, after) ? local - before : local - after;
};
