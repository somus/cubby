// CalendarEvent/query's filters, sorts and expansion (JMAP Calendars 5.11, ADR 0027): SQL narrows
// the candidates by Calendar, uid, the envelope and the folded search text, then each candidate is
// checked, and with `expand` expanded, in JavaScript under one meter. There is no FTS table and no
// table of occurrences.
import {
  eventText,
  isObject,
  LIMITS,
  Meter,
  occurrenceEvent,
  eventOccurrences,
  parseUtc,
  recurs,
  toUtc,
} from "@cubby/calendar";
import type {
  EventField,
  ExpansionLimit,
  JSCalendarEvent,
  Window,
} from "@cubby/calendar";
import { MAX_PARAMS } from "@cubby/sql";
import type { Db, SqlValue } from "@cubby/sql";

import { textPatterns } from "../contacts/card-query";
import { searchFormOf } from "../contacts/jscontact";
import { parseId } from "../core/object-ids";
import { eventAs } from "./calendar-events";
import type { EventViewer } from "./calendar-events";

/** The text conditions, each reading its own fields; `text` reads them all. */
export const EVENT_TEXT_CONDITIONS = [
  "text",
  "title",
  "description",
  "location",
  "owner",
  "participant",
] as const;
type TextCondition = (typeof EVENT_TEXT_CONDITIONS)[number];

/** A FilterCondition; `after` and `before` are local milliseconds in the query's time zone. */
export type EventCondition = {
  inCalendar?: string;
  uid?: string;
  after?: number;
  before?: number;
} & Partial<Record<TextCondition, string>>;

export type EventFilter =
  | EventCondition
  | { operator: "AND" | "OR" | "NOT"; conditions: EventFilter[] };

/** The sorts 5.11.2 names: `start`, `uid` and `id` MUST, `created` and `updated` SHOULD. */
export const EVENT_SORTS = [
  "start",
  "uid",
  "id",
  "created",
  "updated",
] as const;

export interface EventSort {
  property: (typeof EVENT_SORTS)[number];
  isAscending: boolean;
}

export interface EventQuery {
  filter: EventFilter | null;
  sort: readonly EventSort[];
  /** Expand recurring events into occurrences; `filter` is then one condition with both bounds. */
  expand: boolean;
  /** The time zone of `after` and `before`, and of a floating event's times. */
  timeZone: string;
  viewer: EventViewer;
}

/** One result: an event, or with expansion one occurrence of a recurring event. */
export interface EventHit {
  id: string;
  recurrenceId: string | null;
}

interface Candidate {
  id: number;
  uid: string;
  calendarId: number;
  created: number;
  updated: number;
  startUtc: number;
  floating: number;
  privacy: string;
  eventJson: string | null;
  /** A sharee's own values (JMAP Calendars 5.4); null for the owner. */
  own: string | null;
}

interface Entry extends EventHit {
  start: number;
  uid: string;
  created: number;
  updated: number;
  key: number;
}

/**
 * Each exact or necessary SQL a condition's property adds, and how its value binds. The envelope
 * holds every occurrence of the event, read as UTC when floating, with slack.
 */
const NARROWING: [
  keyof EventCondition,
  string,
  (value: string | number, timeZone: string) => SqlValue,
][] = [
  ["inCalendar", "calendarId = ?", (v) => parseId(String(v)) ?? 0],
  ["uid", "uid = ?", (v) => v],
  ["before", "spanStart < ?", (v, zone) => toUtc(Number(v), zone)],
  [
    "after",
    "(spanEnd IS NULL OR spanEnd > ?)",
    (v, zone) => toUtc(Number(v), zone),
  ],
];

/**
 * What the viewer alone narrows to: a sharee sees no secret event, and one with per-Calendar
 * rights only the Calendars they read (ADR 0031).
 */
const viewerFilter = (
  viewer: EventViewer
): { parts: string[]; params: SqlValue[] } => {
  if (viewer.owner) {
    return { params: [], parts: [] };
  }
  return viewer.access === undefined
    ? { params: [], parts: ["privacy <> 'secret'"] }
    : {
        params: [JSON.stringify([...viewer.access.readable])],
        parts: [
          "privacy <> 'secret'",
          "calendarId IN (SELECT value FROM json_each(?))",
        ],
      };
};

/** The SQL that narrows the candidates of a top-level condition; under an operator, only the viewer's. */
const prefilter = (query: EventQuery): { sql: string; params: SqlValue[] } => {
  const { parts, params } = viewerFilter(query.viewer);
  const condition =
    query.filter === null || "operator" in query.filter ? {} : query.filter;
  for (const [name, sql, bind] of NARROWING) {
    const value = condition[name];
    if (value !== undefined) {
      parts.push(sql);
      params.push(bind(value, query.timeZone));
    }
  }
  // The statement holds what fits under the parameter limit, less the sharee's userId: every
  // pattern is checked again against the event's JSON (`textMatches`), so the rest narrow nothing.
  const patterns = [
    ...new Set(
      EVENT_TEXT_CONDITIONS.flatMap((name) =>
        textPatterns(condition[name] ?? "")
      )
    ),
  ].slice(0, MAX_PARAMS - 1 - params.length);
  for (const pattern of patterns) {
    parts.push("instr(searchText, ?) > 0");
    params.push(pattern);
  }
  return { params, sql: parts.length === 0 ? "1" : parts.join(" AND ") };
};

/** Whether a filter reads the event's JSON: a time bound or a text condition, or an expansion. */
const readsJson = (filter: EventFilter | null): boolean => {
  if (filter === null) {
    return false;
  }
  if ("operator" in filter) {
    return filter.conditions.some(readsJson);
  }
  return (
    filter.after !== undefined ||
    filter.before !== undefined ||
    EVENT_TEXT_CONDITIONS.some((name) => filter[name] !== undefined)
  );
};

const FIELDS: Record<TextCondition, readonly EventField[]> = {
  description: ["description"],
  location: ["location"],
  owner: ["owner"],
  participant: ["participant"],
  text: ["title", "description", "location", "participant"],
  title: ["title"],
};

/** Whether each text condition's words are in the event's own fields. */
const textMatches = (
  condition: EventCondition,
  event: JSCalendarEvent
): boolean => {
  const asked = EVENT_TEXT_CONDITIONS.filter(
    (name) => condition[name] !== undefined
  );
  if (asked.length === 0) {
    return true;
  }
  const text = eventText(event);
  return asked.every((name) => {
    const form = searchFormOf(FIELDS[name].flatMap((field) => text[field]));
    return textPatterns(condition[name] ?? "").every((pattern) =>
      form.includes(pattern)
    );
  });
};

/** The window a condition's bounds make, in UTC; an open side reaches past every date. */
const windowOf = (condition: EventCondition, timeZone: string): Window | null =>
  condition.after === undefined && condition.before === undefined
    ? null
    : {
        after:
          condition.after === undefined
            ? -Infinity
            : toUtc(condition.after, timeZone),
        before:
          condition.before === undefined
            ? Infinity
            : toUtc(condition.before, timeZone),
      };

/** How a query's checks stopped early. */
class StopError extends Error {
  readonly reason: ExpansionLimit;

  constructor(reason: ExpansionLimit) {
    super(reason);
    this.name = "StopError";
    this.reason = reason;
  }
}

/** One row being checked: its event as the viewer sees it, read once, and the query's meter. */
interface Subject {
  row: Candidate;
  event: () => JSCalendarEvent;
  query: EventQuery;
  meter: Meter;
}

/** Whether some occurrence of the event meets the window (5.11.1: "the event, or any recurrence"). */
const anyOccurrence = (subject: Subject, window: Window): boolean => {
  const found = eventOccurrences(
    subject.event(),
    window,
    subject.query.timeZone,
    subject.meter,
    0
  );
  if (found === "exhausted") {
    throw new StopError("exhausted");
  }
  return found === "tooMany" || found.length > 0;
};

/** Whether the row meets the condition; its window is left to the caller when `windowed` is false. */
const conditionMatches = (
  condition: EventCondition,
  subject: Subject,
  windowed = true
): boolean => {
  const { row } = subject;
  if (
    (condition.inCalendar !== undefined &&
      parseId(condition.inCalendar) !== row.calendarId) ||
    (condition.uid !== undefined && condition.uid !== row.uid)
  ) {
    return false;
  }
  const window = windowed ? windowOf(condition, subject.query.timeZone) : null;
  return (
    (window === null || anyOccurrence(subject, window)) &&
    textMatches(condition, subject.event())
  );
};

const matches = (filter: EventFilter, subject: Subject): boolean => {
  if (!("operator" in filter)) {
    return conditionMatches(filter, subject);
  }
  if (filter.operator === "AND") {
    return filter.conditions.every((condition) => matches(condition, subject));
  }
  return filter.operator === "OR"
    ? filter.conditions.some((condition) => matches(condition, subject))
    : !filter.conditions.some((condition) => matches(condition, subject));
};

/** A row's `updated` as the viewer has it: the later of the event's and their own (5.4). */
const updatedOf = (row: Candidate): number => {
  const own =
    row.own === null
      ? null
      : parseUtc((JSON.parse(row.own) as JSCalendarEvent).updated);
  return Math.max(row.updated, own ?? 0);
};

/** The occurrences of one matching event in the query's window that meet its text conditions. */
const expanded = (
  subject: Subject,
  condition: EventCondition,
  total: number
): Entry[] => {
  const event = subject.event();
  const window = windowOf(condition, subject.query.timeZone);
  const found = eventOccurrences(
    event,
    window ?? { after: -Infinity, before: Infinity },
    subject.query.timeZone,
    subject.meter
  );
  if (typeof found === "string") {
    throw new StopError(found);
  }
  const { row } = subject;
  const base = {
    created: row.created,
    key: row.id,
    uid: row.uid,
    updated: updatedOf(row),
  };
  if (!recurs(event)) {
    return found.map((o) => ({
      ...base,
      id: String(row.id),
      recurrenceId: null,
      start: o.startUtc,
    }));
  }
  const overrides = isObject(event.recurrenceOverrides)
    ? event.recurrenceOverrides
    : {};
  const plain = { ...event, recurrenceOverrides: undefined };
  const out = found.filter((o) => {
    const one =
      o.recurrenceId !== null && Object.hasOwn(overrides, o.recurrenceId)
        ? occurrenceEvent(event, o.recurrenceId)
        : plain;
    return one !== null && textMatches(condition, one);
  });
  if (total + out.length > LIMITS.instancesPerQuery) {
    throw new StopError("tooMany");
  }
  return out.map((o) => ({
    ...base,
    id: String(row.id),
    recurrenceId: o.recurrenceId,
    start: o.startUtc,
  }));
};

/** The tie-break of every sort: the event, then the occurrence. */
const byIdentity = (a: Entry, b: Entry): number =>
  a.key - b.key || (a.recurrenceId ?? "").localeCompare(b.recurrenceId ?? "");

/** Each sort property's comparison, ascending. */
const ORDERS: Record<EventSort["property"], (a: Entry, b: Entry) => number> = {
  created: (a, b) => a.created - b.created,
  id: byIdentity,
  start: (a, b) => a.start - b.start,
  uid: (a, b) => (a.uid < b.uid ? -1 : Number(a.uid > b.uid)),
  updated: (a, b) => a.updated - b.updated,
};

const compare =
  (sort: readonly EventSort[]) =>
  (a: Entry, b: Entry): number => {
    for (const { property, isAscending } of sort) {
      const order = ORDERS[property](a, b);
      if (order !== 0) {
        return isAscending ? order : -order;
      }
    }
    return byIdentity(a, b);
  };

/** A row's event, parsed once when first read, as the viewer sees it, their own values in it. */
const lazyEvent = (
  row: Candidate,
  query: EventQuery
): (() => JSCalendarEvent) => {
  let parsed: JSCalendarEvent | null = null;
  return () => {
    parsed ??= eventAs(
      query.viewer,
      row.privacy,
      JSON.parse(row.eventJson ?? "{}") as JSCalendarEvent,
      row.own
    );
    return parsed;
  };
};

/** One candidate's results: none when it does not match, its occurrences when expanding, else itself. */
const entriesOf = (subject: Subject, total: number): Entry[] => {
  const { query, row } = subject;
  const { filter } = query;
  if (query.expand && filter !== null && !("operator" in filter)) {
    // The expansion finds the occurrences in the window: none means no match.
    return conditionMatches(filter, subject, false)
      ? expanded(subject, filter, total)
      : [];
  }
  if (filter !== null && !matches(filter, subject)) {
    return [];
  }
  return [
    {
      created: row.created,
      id: String(row.id),
      key: row.id,
      recurrenceId: null,
      start:
        row.floating === 1 ? toUtc(row.startUtc, query.timeZone) : row.startUtc,
      uid: row.uid,
      updated: updatedOf(row),
    },
  ];
};

/**
 * The query's results in order, or why it stopped: past `LIMITS.instancesPerQuery` occurrences
 * ("tooMany") or past the meter of `LIMITS.candidatesPerQuery` ("exhausted"). Every candidate
 * the SQL narrows to is read; a sharee's private events are checked as the sharee sees them.
 */
export const eventQueryHits = (
  db: Db,
  query: EventQuery
): EventHit[] | ExpansionLimit => {
  const { sql, params } = prefilter(query);
  const json = query.expand || readsJson(query.filter);
  // Stepped, not drained: a query stopped at its caps reads no further candidate's JSON. A
  // sharee's own values come in the same statement.
  const columns = `id, uid, calendarId, created, updated, startUtc, floating, privacy,
       ${json ? "eventJson" : "NULL AS eventJson"}`;
  const rows = query.viewer.owner
    ? db.iterate<Candidate>(
        `SELECT ${columns}, NULL AS own FROM calendar_events WHERE ${sql}`,
        ...params
      )
    : db.iterate<Candidate>(
        `SELECT ${columns}, u.json AS own FROM calendar_events
         LEFT JOIN calendar_event_user u ON u.userId = ? AND u.eventId = calendar_events.id
         WHERE ${sql}`,
        query.viewer.userId,
        ...params
      );
  const meter = new Meter(LIMITS.candidatesPerQuery);
  const entries: Entry[] = [];
  try {
    for (const row of rows) {
      entries.push(
        ...entriesOf(
          { event: lazyEvent(row, query), meter, query, row },
          entries.length
        )
      );
    }
  } catch (error) {
    if (error instanceof StopError) {
      return error.reason;
    }
    throw error;
  }
  return entries
    .toSorted(compare(query.sort))
    .map(({ id, recurrenceId }) => ({ id, recurrenceId }));
};
