// Calendar rows (JMAP Calendars §4, ADR 0027). The Account store wraps these in transactions and
// Change rows; a protocol layer maps its own objects onto these views and patches. Every rule a
// Calendar keeps (name, colour, time zone, default alerts) is checked here.
import {
  checkAlert,
  DAY_MS,
  isAbsoluteAlert,
  formatUtc,
  isColor,
  isObject,
  isTimeZoneId,
  LIMITS,
  MAX_DATE_TIME,
  MAX_PARTICIPANTS,
  MIN_DATE_TIME,
  prototypeKey,
} from "@cubby/calendar";
import { InvalidProperties, OverQuota, Panic, Result } from "@cubby/result";
import type { Db } from "@cubby/sql";

/** The most Calendars one Account holds (ADR 0027). */
export const MAX_CALENDARS = 100;
/** The longest Calendar name, in UTF-8 octets (JMAP Calendars §4). */
const MAX_NAME_OCTETS = 255;
/** JMAP Calendars §4: 0 <= sortOrder < 2^31. */
const MAX_SORT_ORDER = 2 ** 31 - 1;
/** The most default alerts a Calendar holds in each of its two maps. */
const MAX_DEFAULT_ALERTS = 50;
/** The default Calendar a new Account gets. */
export const DEFAULT_CALENDAR_NAME = "Calendar";

const encoder = new TextEncoder();

export const AVAILABILITY = ["all", "attending", "none"] as const;
export type Availability = (typeof AVAILABILITY)[number];

type Alerts = Record<string, unknown> | null;

export interface CalendarView {
  id: string;
  name: string;
  description: string | null;
  color: string | null;
  sortOrder: number;
  isDefault: boolean;
  isSubscribed: boolean;
  isVisible: boolean;
  includeInAvailability: Availability;
  timeZone: string | null;
  defaultAlertsWithTime: Alerts;
  defaultAlertsWithoutTime: Alerts;
}

/** The properties a client sets; `isDefault` moves only through `setDefaultCalendar`. */
export interface CalendarPatch {
  name?: string;
  description?: string | null;
  color?: string | null;
  sortOrder?: number;
  isSubscribed?: boolean;
  isVisible?: boolean;
  includeInAvailability?: Availability;
  timeZone?: string | null;
  defaultAlertsWithTime?: Alerts;
  defaultAlertsWithoutTime?: Alerts;
}

export interface CalendarInput extends CalendarPatch {
  name: string;
}

interface CalendarRow {
  id: number;
  name: string;
  description: string | null;
  color: string | null;
  sortOrder: number;
  isDefault: number;
  isSubscribed: number;
  isVisible: number;
  includeInAvailability: string;
  timeZone: string | null;
  defaultAlertsWithTime: string | null;
  defaultAlertsWithoutTime: string | null;
}

const COLUMNS =
  "id, name, description, color, sortOrder, isDefault, isSubscribed, isVisible, includeInAvailability, timeZone, defaultAlertsWithTime, defaultAlertsWithoutTime";

const alerts = (json: string | null): Alerts =>
  json === null ? null : (JSON.parse(json) as Record<string, unknown>);

const view = (row: CalendarRow): CalendarView => ({
  color: row.color,
  defaultAlertsWithTime: alerts(row.defaultAlertsWithTime),
  defaultAlertsWithoutTime: alerts(row.defaultAlertsWithoutTime),
  description: row.description,
  id: String(row.id),
  includeInAvailability: row.includeInAvailability as Availability,
  isDefault: row.isDefault === 1,
  isSubscribed: row.isSubscribed === 1,
  isVisible: row.isVisible === 1,
  name: row.name,
  sortOrder: row.sortOrder,
  timeZone: row.timeZone,
});

/** The properties each User of a Calendar has their own value of (JMAP Calendars 4, 4.3). */
export type OwnCalendarValues = Partial<
  Pick<
    CalendarView,
    | "name"
    | "color"
    | "sortOrder"
    | "isSubscribed"
    | "isVisible"
    | "includeInAvailability"
    | "timeZone"
    | "defaultAlertsWithTime"
    | "defaultAlertsWithoutTime"
  >
>;

/**
 * What a User other than the Personal Account's owner has until they set their own (JMAP Calendars
 * 4.3): the owner's name, color and time zone, and the defaults for the rest, unsubscribed (but a
 * Grant holder on a Shared Account, `rowsOf`) and out of their availability in an Account that is
 * not theirs.
 */
const OWN_DEFAULTS: OwnCalendarValues = {
  defaultAlertsWithTime: null,
  defaultAlertsWithoutTime: null,
  includeInAvailability: "none",
  isVisible: true,
  sortOrder: 0,
};

/**
 * The Calendars, or with an id only that one, in id order, as `userId` has them: the shared rows
 * for the owner (null), else with their own values over the defaults, subscribed by default with
 * `subscribedByDefault` (a Grant holder on a Shared Account).
 */
const rowsOf = (
  db: Db,
  id: number | null,
  userId: string | null,
  subscribedByDefault: boolean
): CalendarView[] =>
  userId === null
    ? db
        .exec<CalendarRow>(
          `SELECT ${COLUMNS} FROM calendars WHERE ? IS NULL OR id = ? ORDER BY id`,
          id,
          id
        )
        .map(view)
    : db
        .exec<CalendarRow & { own: string | null }>(
          `SELECT c.*, s.json AS own FROM calendars c
           LEFT JOIN calendar_user_state s ON s.userId = ? AND s.calendarId = c.id
           WHERE ? IS NULL OR c.id = ? ORDER BY c.id`,
          userId,
          id,
          id
        )
        .map((row) => ({
          ...view(row),
          ...OWN_DEFAULTS,
          isSubscribed: subscribedByDefault,
          ...(JSON.parse(row.own ?? "{}") as OwnCalendarValues),
        }));

export const listCalendarRows = (
  db: Db,
  userId: string | null = null,
  subscribedByDefault = false
): CalendarView[] => rowsOf(db, null, userId, subscribedByDefault);

export const calendarRow = (
  db: Db,
  id: number,
  userId: string | null = null,
  subscribedByDefault = false
): CalendarView | null =>
  rowsOf(db, id, userId, subscribedByDefault)[0] ?? null;

/** The Account's `timeZone` setting, as the Directory last pushed it; null for none. */
export const timeZoneSetting = (db: Db): string | null => {
  const [row] = db.exec<{ zone: unknown }>(
    "SELECT value ->> '$.timeZone' AS zone FROM meta WHERE key = 'settings_json'"
  );
  return typeof row?.zone === "string" ? row.zone : null;
};

/** What a Shared Account's admin names for every User without their own (`splitCalendarPatch`). */
const ADMIN_SHARED = ["name", "color", "timeZone"] as const;

/**
 * A User's Calendar patch, split into their own values and the shared row's. The description is
 * always shared. With `held`, what an admin of a Shared Account holds of their own, the name, color
 * and time zone are shared too, but those they hold their own value of.
 */
export const splitCalendarPatch = (
  patch: CalendarPatch,
  held: OwnCalendarValues | null
): { own: OwnCalendarValues; shared: CalendarPatch } => {
  const { description, ...own } = patch;
  const shared: CalendarPatch =
    description === undefined ? {} : { description };
  for (const name of held === null ? [] : ADMIN_SHARED) {
    if (own[name] !== undefined && !Object.hasOwn(held ?? {}, name)) {
      Object.assign(shared, { [name]: own[name] });
      Reflect.deleteProperty(own, name);
    }
  }
  return { own, shared };
};

/** The values a User set of a Calendar, and only those (`calendar_user_state`). */
export const ownCalendarValues = (
  db: Db,
  userId: string,
  calendarId: number
): OwnCalendarValues => {
  const [held] = db.exec<{ json: string }>(
    "SELECT json FROM calendar_user_state WHERE userId = ? AND calendarId = ?",
    userId,
    calendarId
  );
  return JSON.parse(held?.json ?? "{}") as OwnCalendarValues;
};

/**
 * Sets a User's own values of a Calendar over those they had, written at `now` (epoch ms), the
 * time a Grant change forgets before.
 */
export const writeOwnCalendar = (
  db: Db,
  userId: string,
  calendarId: number,
  values: OwnCalendarValues,
  now: number
): void => {
  const own: Record<string, unknown> = {
    ...ownCalendarValues(db, userId, calendarId),
  };
  for (const [name, value] of Object.entries(values)) {
    if (value !== undefined) {
      own[name] = value;
    }
  }
  db.run(
    `INSERT INTO calendar_user_state (userId, calendarId, json, updatedAt) VALUES (?, ?, ?, ?)
     ON CONFLICT (userId, calendarId) DO UPDATE SET json = excluded.json, updatedAt = excluded.updatedAt`,
    userId,
    calendarId,
    JSON.stringify(own),
    now
  );
};

const invalid = (property: string, description: string) =>
  Result.err(new InvalidProperties({ description, properties: [property] }));

/** A default-alert map's problem: Alerts with Id keys, none an AbsoluteTrigger (JMAP Calendars §4). */
const alertsProblem = (value: Alerts): string | null => {
  if (value === null) {
    return null;
  }
  if (!isObject(value) || prototypeKey(value)) {
    return "must map alert ids to Alerts";
  }
  const entries = Object.entries(value);
  if (entries.length > MAX_DEFAULT_ALERTS) {
    return `holds at most ${MAX_DEFAULT_ALERTS} alerts`;
  }
  for (const [key, alert] of entries) {
    const problem = /^[\w-]{1,255}$/u.test(key)
      ? checkAlert(alert)
      : "is not an Id";
    if (problem !== null) {
      return `${key} ${problem}`;
    }
    if (isAbsoluteAlert(alert)) {
      return `${key} may not have an AbsoluteTrigger`;
    }
  }
  return null;
};

/** Each patched property's own check, by name; null when it passes. */
const CHECKS: {
  [K in keyof CalendarPatch]-?: (
    value: NonNullable<CalendarPatch[K]> | null
  ) => string | null;
} = {
  color: (v) =>
    v === null || isColor(v)
      ? null
      : "color must be a CSS color name or hex value",
  defaultAlertsWithTime: (v) => {
    const problem = alertsProblem(v);
    return problem === null ? null : `defaultAlertsWithTime ${problem}`;
  },
  defaultAlertsWithoutTime: (v) => {
    const problem = alertsProblem(v);
    return problem === null ? null : `defaultAlertsWithoutTime ${problem}`;
  },
  description: () => null,
  includeInAvailability: (v) =>
    v !== null && AVAILABILITY.includes(v)
      ? null
      : "includeInAvailability must be all, attending or none",
  isSubscribed: () => null,
  isVisible: () => null,
  name: (v) => {
    if (v === "" || v === null) {
      return "name must not be empty";
    }
    return encoder.encode(v).length > MAX_NAME_OCTETS
      ? `name is over ${MAX_NAME_OCTETS} octets`
      : null;
  },
  sortOrder: (v) =>
    v !== null && Number.isSafeInteger(v) && v >= 0 && v <= MAX_SORT_ORDER
      ? null
      : "sortOrder must be in 0..2^31-1",
  timeZone: (v) =>
    v === null || isTimeZoneId(v)
      ? null
      : "timeZone must be an IANA time zone name",
};

/** The patch's values against JMAP Calendars §4's rules. */
const checkPatch = (patch: CalendarPatch): Result<void, InvalidProperties> => {
  for (const [name, check] of Object.entries(CHECKS) as [
    keyof CalendarPatch,
    (value: unknown) => string | null,
  ][]) {
    const value = patch[name];
    const problem = value === undefined ? null : check(value);
    if (problem !== null) {
      return invalid(name, problem);
    }
  }
  return Result.ok();
};

/**
 * Default alert ids must be unique across every Calendar of the Account (JMAP Calendars §4): an id
 * `calendar` sets that another Calendar uses already.
 */
const sharedAlertId = (
  db: Db,
  calendar: CalendarView,
  userId: string | null
): string | null => {
  const own = [
    ...Object.keys(calendar.defaultAlertsWithTime ?? {}),
    ...Object.keys(calendar.defaultAlertsWithoutTime ?? {}),
  ];
  if (new Set(own).size !== own.length) {
    return "a default alert id appears twice";
  }
  const others = new Set(
    listCalendarRows(db, userId).flatMap((other) =>
      other.id === calendar.id
        ? []
        : [
            ...Object.keys(other.defaultAlertsWithTime ?? {}),
            ...Object.keys(other.defaultAlertsWithoutTime ?? {}),
          ]
    )
  );
  const repeated = own.find((id) => others.has(id));
  return repeated === undefined
    ? null
    : `default alert id ${repeated} is used by another Calendar`;
};

const json = (value: Alerts): string | null =>
  value === null ? null : JSON.stringify(value);

const values = (calendar: Omit<CalendarView, "id" | "isDefault">) => [
  calendar.name,
  calendar.description,
  calendar.color,
  calendar.sortOrder,
  Number(calendar.isSubscribed),
  Number(calendar.isVisible),
  calendar.includeInAvailability,
  calendar.timeZone,
  json(calendar.defaultAlertsWithTime),
  json(calendar.defaultAlertsWithoutTime),
];

const DEFAULTS: Omit<CalendarView, "id" | "isDefault" | "name"> = {
  color: null,
  defaultAlertsWithTime: null,
  defaultAlertsWithoutTime: null,
  description: null,
  includeInAvailability: "all",
  isSubscribed: true,
  isVisible: true,
  sortOrder: 0,
  timeZone: null,
};

/** Copies the patch's defined properties over `base`. */
const patched = <T extends Omit<CalendarView, "id" | "isDefault">>(
  base: T,
  patch: CalendarPatch
): T => {
  const out = { ...base };
  for (const [name, value] of Object.entries(patch)) {
    if (value !== undefined) {
      (out as Record<string, unknown>)[name] = value;
    }
  }
  return out;
};

/** Inserts a Calendar created at `changeId` and returns its id; `isDefault` only for the first one. */
export const insertCalendar = (
  db: Db,
  changeId: number,
  input: CalendarInput,
  isDefault = false
): Result<number, InvalidProperties | OverQuota> => {
  const checked = checkPatch(input);
  if (checked.isErr()) {
    return Result.err(checked.error);
  }
  const [count] = db.exec<{ n: number }>("SELECT count(*) AS n FROM calendars");
  if ((count?.n ?? 0) >= MAX_CALENDARS) {
    return Result.err(
      new OverQuota({
        description: `an Account holds at most ${MAX_CALENDARS} calendars`,
      })
    );
  }
  const calendar = patched({ ...DEFAULTS, name: input.name }, input);
  const shared = sharedAlertId(db, { ...calendar, id: "", isDefault }, null);
  if (shared !== null) {
    return invalid("defaultAlertsWithTime", shared);
  }
  const [row] = db.exec<{ id: number }>(
    `INSERT INTO calendars (name, description, color, sortOrder, isSubscribed, isVisible,
       includeInAvailability, timeZone, defaultAlertsWithTime, defaultAlertsWithoutTime, isDefault,
       createdChange, updatedChange)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING id`,
    ...values(calendar),
    Number(isDefault),
    changeId,
    changeId
  );
  if (!row) {
    throw new Panic({ message: "calendar insert returned no row" });
  }
  return Result.ok(row.id);
};

/** The patched Calendar as `userId` has it (`rowsOf`), or null when the patch changes nothing. */
export const patchCalendar = (
  db: Db,
  current: CalendarView,
  patch: CalendarPatch,
  userId: string | null = null
): Result<CalendarView | null, InvalidProperties> => {
  const checked = checkPatch(patch);
  if (checked.isErr()) {
    return Result.err(checked.error);
  }
  const next = patched(current, patch);
  if (JSON.stringify(next) === JSON.stringify(current)) {
    return Result.ok(null);
  }
  const shared = sharedAlertId(db, next, userId);
  return shared === null
    ? Result.ok(next)
    : invalid("defaultAlertsWithTime", shared);
};

export const writeCalendar = (
  db: Db,
  changeId: number,
  calendar: CalendarView
): void => {
  db.run(
    `UPDATE calendars SET name = ?, description = ?, color = ?, sortOrder = ?, isSubscribed = ?,
       isVisible = ?, includeInAvailability = ?, timeZone = ?, defaultAlertsWithTime = ?,
       defaultAlertsWithoutTime = ?, updatedChange = ?
     WHERE id = ?`,
    ...values(calendar),
    changeId,
    Number(calendar.id)
  );
};

/** The `urn:ietf:params:jmap:calendars` account capability's limits (JMAP Calendars §1.5.1). */
export const CALENDAR_LIMITS = {
  maxCalendarsPerEvent: 1,
  maxDateTime: formatUtc(MAX_DATE_TIME),
  maxExpandedQueryDuration: `P${LIMITS.windowMs / DAY_MS}D`,
  maxParticipantsPerEvent: MAX_PARTICIPANTS,
  minDateTime: formatUtc(MIN_DATE_TIME),
} as const;
