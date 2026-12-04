// JSCalendar 2.0 Events (jscalendarbis-22) as Cubby keeps them (ADR 0027): validation that types
// the properties the draft registers, and JMAP Calendars adds, and keeps every other well-named
// property as it came (1.7.4, 1.8.1). A protocol layer hands in an Event without its own properties
// (JMAP's `id`, `calendarIds`, `isDraft`, `isOrigin`, `baseEventId`, `utcStart`, `utcEnd`).
import { isColor } from "./color";
import { inRange, parseDuration, parseLocal, parseUtc } from "./datetime";
import {
  boolean,
  bounded,
  ID,
  idMap,
  isObject,
  memberProblem,
  nameChecker,
  object,
  propertyProblems,
  string,
  trueSet,
} from "./json-checks";
import type { Check } from "./json-checks";
import { patchProblem, pointerTokens } from "./patch";
import { readRule } from "./rrule";
import { isTimeZoneId } from "./tz";

/** An Event as JSON: its properties by name. */
export type JSCalendarEvent = Record<string, unknown>;

/**
 * The per-user properties (JMAP Calendars 5.4) and the server-set `created`, `updated` and
 * `sequence`: a change to none but these bumps no sequence and tells no participant. A CalDAV
 * client sends back the CREATED it read, or its own (ADR 0063).
 */
export const UNSEQUENCED: ReadonlySet<string> = new Set([
  "keywords",
  "color",
  "freeBusyStatus",
  "useDefaultAlerts",
  "alerts",
  "created",
  "updated",
  "sequence",
]);

/** Whether a passthrough entry (`[name, ...]`, jCal) is per-user: a VALARM, or an X-APPLE-* property. */
const perUserEntry = (entry: unknown): boolean => {
  const name = Array.isArray(entry) ? String(entry[0]).toLowerCase() : "";
  return name === "valarm" || name.startsWith("x-apple-");
};

/**
 * The `iCalendar` passthrough as a change is sequenced and told (5.4): without a VALARM, an alert
 * however it is kept, Apple's ACTION:NONE placeholder included, or an X-APPLE-* property, which
 * Apple's clients set for themselves (ADR 0063).
 */
export const sharedPassthrough = (value: unknown): unknown => {
  if (!isObject(value)) {
    return value;
  }
  const out = { ...value };
  for (const key of ["properties", "components"]) {
    const entries = out[key];
    if (Array.isArray(entries)) {
      const kept = entries.filter((entry) => !perUserEntry(entry));
      if (kept.length === 0) {
        Reflect.deleteProperty(out, key);
      } else {
        out[key] = kept;
      }
    }
  }
  return out;
};

/** The most UTF-8 octets of one event's JSON, and its nesting bound (ADR 0027). */
export const MAX_EVENT_BYTES = 256 * 1024;
const MAX_DEPTH = 16;
/** The most recurrence overrides one event holds. */
const MAX_OVERRIDES = 2000;

/** The most keys and participants one event holds, which depend on who organizes it. */
export interface EventLimits {
  keys: number;
  participants: number;
}

/**
 * An event the Account organizes (`isOrigin`): 100 participants, the advertised
 * `maxParticipantsPerEvent`, and 2,000 keys.
 */
export const ORIGIN_LIMITS: EventLimits = { keys: 2000, participants: 100 };
/**
 * An event another organizer sent, by iMIP or a client's import: 500 participants (ADR 0032,
 * docs/jmap-conformance.md item CAL18) and keys enough for each with its roles and reply; its
 * 256 KiB of JSON bounds it too.
 */
export const RECEIVED_LIMITS: EventLimits = { keys: 16_000, participants: 500 };
export const MAX_PARTICIPANTS = ORIGIN_LIMITS.participants;
/** The longest `uid`, in octets: jscalendarbis 3.1.1 asks for at least 255. */
const MAX_UID_OCTETS = 1024;

const encoder = new TextEncoder();

const unsignedInt: Check = (value) =>
  Number.isSafeInteger(value) && Number(value) >= 0
    ? null
    : "must be an UnsignedInt";
const utcDateTime: Check = (value) => {
  const ms = parseUtc(value);
  return ms !== null && inRange(ms)
    ? null
    : "must be a UTCDateTime from 1900 to 2199";
};
const localDateTime: Check = (value) => {
  const ms = parseLocal(value);
  return ms !== null && inRange(ms)
    ? null
    : "must be a LocalDateTime from 1900 to 2199";
};
const duration: Check = (value) =>
  parseDuration(value) ? null : "must be a Duration";
const signedDuration: Check = (value) =>
  parseDuration(value, true) ? null : "must be a SignedDuration";
const timeZone: Check = (value) =>
  isTimeZoneId(value) ? null : "must be an IANA time zone name";
const id: Check = (value) =>
  typeof value === "string" && ID.test(value) ? null : "must be an Id";

const relation = object("Relation", { relation: trueSet });
const relations: Check = (value) => {
  if (!isObject(value)) {
    return "must map ids to Relations";
  }
  for (const [key, entry] of Object.entries(value)) {
    const problem = relation(entry);
    if (problem !== null) {
      return `${key}: ${problem}`;
    }
  }
  return null;
};

/**
 * A Link (1.5.11). JMAP Calendars 5.3 lets a Link name a `blobId` instead of an `href`; Cubby
 * refuses that (ADR 0027): holding the blob would need a reference count.
 */
const link: Check = (value) =>
  isObject(value) && value.blobId !== undefined
    ? "may not name a blobId: attachments are links by href only"
    : object(
        "Link",
        {
          contentType: string,
          display: trueSet,
          href: string,
          rel: string,
          size: unsignedInt,
          title: string,
        },
        ["href"]
      )(value);

const location: Check = (value) => {
  const problem = object("Location", {
    coordinates: string,
    links: idMap(link),
    locationTypes: trueSet,
    name: string,
  })(value);
  if (problem !== null) {
    return problem;
  }
  return Object.keys(value as object).some((key) => key !== "@type")
    ? null
    : "a Location needs a property besides @type";
};

const participant = object("Participant", {
  calendarAddress: string,
  delegatedFrom: trueSet,
  delegatedTo: trueSet,
  description: string,
  descriptionContentType: string,
  email: string,
  expectReply: boolean,
  kind: string,
  links: idMap(link),
  memberOf: trueSet,
  name: string,
  participationStatus: string,
  roles: trueSet,
  scheduleSequence: unsignedInt,
  scheduleUpdated: utcDateTime,
  sentBy: string,
});

const trigger: Check = (value) => {
  if (!isObject(value)) {
    return "must be a trigger object";
  }
  const type = value["@type"];
  if (type === undefined || type === "OffsetTrigger") {
    return object(
      "OffsetTrigger",
      {
        offset: signedDuration,
        relativeTo: (v) =>
          v === "start" || v === "end" ? null : "must be start or end",
      },
      ["offset"]
    )(value);
  }
  if (type === "AbsoluteTrigger") {
    return object("AbsoluteTrigger", { when: utcDateTime }, ["when"])(value);
  }
  // An UnknownTrigger is kept as it came (3.5.1).
  return typeof type === "string" ? null : "@type must be a String";
};

/** An Alert (3.5.1). */
export const checkAlert: Check = object(
  "Alert",
  { acknowledged: utcDateTime, action: string, relatedTo: relations, trigger },
  ["trigger"]
);

/** Whether an Alert's trigger is an AbsoluteTrigger, which a default alert may not be. */
export const isAbsoluteAlert = (alert: unknown): boolean =>
  isObject(alert) &&
  isObject(alert.trigger) &&
  alert.trigger["@type"] === "AbsoluteTrigger";

const recurrenceRule: Check = (value) => {
  const rule = readRule(value);
  if (typeof rule === "string") {
    return rule;
  }
  return rule.until !== undefined && !inRange(rule.until)
    ? "until must be from 1900 to 2199"
    : null;
};

const participants = idMap(participant);

/** The properties the draft registers for an Event, and those JMAP Calendars adds, by name. */
const EVENT: Record<string, Check> = {
  "@type": (value) => (value === "Event" ? null : "must be Event"),
  alerts: idMap(checkAlert),
  categories: trueSet,
  color: (value) =>
    isColor(value) ? null : "must be a CSS color name or hex value",
  created: utcDateTime,
  description: string,
  descriptionContentType: (value) =>
    typeof value === "string" && /^text\//iu.test(value)
      ? null
      : "must be a text/* media type",
  duration,
  endTimeZone: timeZone,
  freeBusyStatus: string,
  hideAttendees: boolean,
  keywords: trueSet,
  links: idMap(link),
  locale: string,
  locations: idMap(location),
  mainLocationId: id,
  mayInviteOthers: boolean,
  mayInviteSelf: boolean,
  organizerCalendarAddress: string,
  participants,
  priority: (value) =>
    Number.isInteger(value) && Number(value) >= 0 && Number(value) <= 9
      ? null
      : "must be an integer from 0 to 9",
  privacy: string,
  prodId: string,
  recurrenceId: localDateTime,
  recurrenceIdTimeZone: timeZone,
  recurrenceOverrides: (value) =>
    isObject(value) ? null : "must map LocalDateTimes to PatchObjects",
  recurrenceRule,
  relatedTo: relations,
  sentBy: string,
  sequence: unsignedInt,
  showWithoutTime: boolean,
  start: localDateTime,
  status: string,
  timeZone,
  title: string,
  uid: (value) =>
    typeof value === "string" &&
    value !== "" &&
    encoder.encode(value).length <= MAX_UID_OCTETS
      ? null
      : `must be a non-empty String of at most ${MAX_UID_OCTETS} octets`,
  updated: utcDateTime,
  useDefaultAlerts: boolean,
  version: (value) => (value === "2.0" ? null : "must be 2.0"),
  virtualLocations: idMap(
    object(
      "VirtualLocation",
      { features: trueSet, name: string, uri: string },
      ["uri"]
    )
  ),
};

/**
 * Names an Event may not carry: obsolete in JSCalendar 2.0 (A.2.1), reserved (1.7.3), `method`
 * (JMAP Calendars 5: never on a stored event), and the JMAP properties a protocol layer maps.
 */
const REFUSED: Record<string, string> = {
  baseEventId: "is server-set",
  calendarIds: "is the protocol's, not the event's",
  excluded: "is only for a recurrence override",
  excludedRecurrenceRules: "is obsolete in JSCalendar 2.0",
  extra: "is reserved (1.7.3.1)",
  id: "is server-set",
  isDraft: "is the protocol's, not the event's",
  isOrigin: "is server-set",
  method: "is only for a scheduling message, never a stored event",
  recurrenceRules: "is obsolete in JSCalendar 2.0; use recurrenceRule",
  timeZones: "is obsolete in JSCalendar 2.0; only IANA time zones are kept",
  utcEnd: "is computed",
  utcStart: "is computed",
};

/** Why a property name is not one an Event may carry, or null. */
const nameProblem = nameChecker(EVENT, {
  caseRule: "1.7.1",
  malformed: "is not a JSCalendar property name (1.7.2, 1.8.1)",
  refused: REFUSED,
});

/**
 * Pointers an override may not set exactly (3.3.4), with `*` for any one token, and the first
 * tokens it may not start with; JMAP Calendars 5 adds `isDraft` and the three base-only booleans.
 */
const OVERRIDE_EXACT = [
  "@type",
  "method",
  "organizerCalendarAddress",
  "participants/*/calendarAddress",
  "privacy",
  "prodId",
  "recurrenceId",
  "recurrenceIdTimeZone",
  "sentBy",
  "uid",
  "isDraft",
  "mayInviteSelf",
  "mayInviteOthers",
  "hideAttendees",
];
const OVERRIDE_FIRST = new Set(["recurrenceOverrides", "recurrenceRule"]);

const forbiddenPointer = (key: string): boolean => {
  const tokens = pointerTokens(key);
  if (OVERRIDE_FIRST.has(tokens[0] ?? "")) {
    return true;
  }
  return OVERRIDE_EXACT.some((pattern) => {
    const parts = pattern.split("/");
    return (
      parts.length === tokens.length &&
      parts.every((part, i) => part === "*" || part === tokens[i])
    );
  });
};

/** Values an override sets that the expansion reads, typed as on the base. */
const OVERRIDE_TYPED: Record<string, Check> = {
  duration,
  participants: (value) => (value === null ? null : participants(value)),
  start: localDateTime,
  timeZone: (value) => (value === null ? null : timeZone(value)),
};

/** Why a patch's own pointers or values are invalid in an override, or null. */
const patchValuesProblem = (patch: Record<string, unknown>): string | null => {
  const bad = Object.keys(patch).find(forbiddenPointer);
  return bad === undefined
    ? memberProblem(OVERRIDE_TYPED, patch)
    : `${bad} may not be overridden`;
};

/** One override's problem against its base event, or null. */
const overrideProblem = (
  base: JSCalendarEvent,
  key: string,
  patch: unknown
): string | null => {
  const at = parseLocal(key);
  if (at === null || !inRange(at)) {
    return `key ${key} is not a LocalDateTime from 1900 to 2199`;
  }
  if (!isObject(patch)) {
    return `${key} must be a PatchObject`;
  }
  if (patch.excluded !== undefined) {
    return patch.excluded === true && Object.keys(patch).length === 1
      ? null
      : `${key}: excluded must be true and alone`;
  }
  const problem = patchValuesProblem(patch) ?? patchProblem(base, patch);
  return problem === null ? null : `${key}: ${problem}`;
};

const overridesProblem = (event: JSCalendarEvent): string | null => {
  const overrides = event.recurrenceOverrides;
  if (!isObject(overrides)) {
    return null;
  }
  const entries = Object.entries(overrides);
  if (entries.length > MAX_OVERRIDES) {
    return `an event has at most ${MAX_OVERRIDES} recurrence overrides`;
  }
  const { recurrenceOverrides: _, ...base } = event;
  for (const [key, patch] of entries) {
    const problem = overrideProblem(base, key, patch);
    if (problem !== null) {
      return problem;
    }
  }
  return null;
};

/** Whether `mainLocationId`, when set, names a location with a name (3.2.6). */
const mainLocationNamed = (value: JSCalendarEvent): boolean => {
  const main = value.mainLocationId;
  const locations = isObject(value.locations) ? value.locations : {};
  const named = typeof main === "string" ? locations[main] : undefined;
  return (
    main === undefined || (isObject(named) && typeof named.name === "string")
  );
};

/** The rules between properties: the property each names, whether it holds, and its message. */
const CROSS_RULES: [string, (value: JSCalendarEvent) => boolean, string][] = [
  [
    "recurrenceId",
    (v) =>
      v.recurrenceId === undefined ||
      (v.recurrenceRule === undefined && v.recurrenceOverrides === undefined),
    "recurrenceId rules out recurrenceRule and recurrenceOverrides (3.3.1)",
  ],
  [
    "recurrenceIdTimeZone",
    (v) => v.recurrenceIdTimeZone === undefined || v.recurrenceId !== undefined,
    "recurrenceIdTimeZone needs recurrenceId (3.3.2)",
  ],
  [
    "endTimeZone",
    (v) => v.endTimeZone === undefined || v.timeZone !== undefined,
    "endTimeZone needs timeZone (4.1.3)",
  ],
  [
    "mainLocationId",
    mainLocationNamed,
    "mainLocationId must name a location with a name (3.2.6)",
  ],
];

const tooManyParticipants = (
  value: JSCalendarEvent,
  limits: EventLimits
): boolean =>
  isObject(value.participants) &&
  Object.keys(value.participants).length > limits.participants;

/** The problems across properties, for those without one of their own already. */
const eventProblems = (
  value: JSCalendarEvent,
  bad: ReadonlySet<string>,
  limits: EventLimits
): [string, string][] => {
  const out: [string, string][] = ["@type", "version", "uid", "start"]
    .filter((name) => value[name] === undefined && !bad.has(name))
    .map((name) => [name, `${name} is required`]);
  if (!bad.has("participants") && tooManyParticipants(value, limits)) {
    out.push([
      "participants",
      `an event has at most ${limits.participants} participants`,
    ]);
  }
  for (const [name, holds, message] of CROSS_RULES) {
    if (!(bad.has(name) || holds(value))) {
      out.push([name, message]);
    }
  }
  const overrides =
    bad.has("recurrenceOverrides") || bad.has("recurrenceRule")
      ? null
      : overridesProblem(value);
  if (overrides !== null) {
    out.push(["recurrenceOverrides", `recurrenceOverrides ${overrides}`]);
  }
  return out;
};

/** A problem found in an event: the top-level property it names, and what is wrong. */
export interface EventProblem {
  properties: string[];
  description: string;
}

/**
 * The Event's problems, naming its top-level properties, or null when it is valid. Every property
 * the draft registers is typed as far as the server reads it; any other well-named property, and
 * any member of a nested object the server does not read, is kept as it came. A protocol layer
 * removes top-level nulls first: JMAP reads them as absent on a create. The limits are those of an
 * event the Account organizes unless `limits` says otherwise.
 */
export const checkEvent = (
  value: unknown,
  limits: EventLimits = ORIGIN_LIMITS
): EventProblem | null => {
  if (!isObject(value)) {
    return { description: "an Event must be a JSON object", properties: [] };
  }
  if (!bounded(value, MAX_DEPTH, limits.keys)) {
    return {
      description: `an Event nests at most ${MAX_DEPTH} deep with at most ${limits.keys} keys`,
      properties: [],
    };
  }
  const own = propertyProblems(value, EVENT, nameProblem);
  const problems = [
    ...own,
    ...eventProblems(value, new Set(own.map(([name]) => name)), limits),
  ];
  return problems.length === 0
    ? null
    : {
        description: problems.map(([, problem]) => problem).join("; "),
        properties: [...new Set(problems.map(([name]) => name))],
      };
};

/** The UTF-8 octets of an event's JSON. */
export const eventBytes = (json: string): number => encoder.encode(json).length;
