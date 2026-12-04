// iCalendar properties and components in jCal form (RFC 7265), as the `iCalendar` property of
// draft-ietf-calext-jscalendar-icalendar (§5.1) keeps what does not map to JSCalendar, and back to
// content lines. A value is typed by its VALUE parameter, else by its property's default type
// (RFC 5545 §3.8, RFC 7986, RFC 9074); an X- or unknown property without VALUE is `unknown` and keeps
// its text as it came (RFC 7265 §5).
import { unescapeText } from "./ical";
import type { ICalComponent, ICalProperty } from "./ical";
import { escapeText, paramValue, uriValue } from "./ical-write";
import { isObject } from "./json-checks";

/** A jCal property: name, parameters, value type and its values. */
export type JCalProperty = [
  string,
  Record<string, unknown>,
  string,
  ...unknown[],
];
/** A jCal component: name, properties and subcomponents. */
export type JCalComponent = [string, unknown[], unknown[]];

/** Each property's default value type, for the properties a VEVENT or VALARM carries. */
const DEFAULT_TYPES: Record<string, string> = {
  ACKNOWLEDGED: "date-time",
  ACTION: "text",
  ATTACH: "uri",
  ATTENDEE: "cal-address",
  "CALENDAR-ADDRESS": "cal-address",
  CATEGORIES: "text",
  CLASS: "text",
  COLOR: "text",
  COMMENT: "text",
  COMPLETED: "date-time",
  CONFERENCE: "uri",
  CONTACT: "text",
  CREATED: "date-time",
  DESCRIPTION: "text",
  DTEND: "date-time",
  DTSTAMP: "date-time",
  DTSTART: "date-time",
  DUE: "date-time",
  DURATION: "duration",
  EXDATE: "date-time",
  EXRULE: "recur",
  FREEBUSY: "period",
  GEO: "float",
  IMAGE: "uri",
  "LAST-MODIFIED": "date-time",
  LOCATION: "text",
  "LOCATION-TYPE": "text",
  NAME: "text",
  ORGANIZER: "cal-address",
  "PERCENT-COMPLETE": "integer",
  PRIORITY: "integer",
  PROXIMITY: "text",
  RDATE: "date-time",
  "RECURRENCE-ID": "date-time",
  "RELATED-TO": "text",
  REPEAT: "integer",
  "REQUEST-STATUS": "text",
  RESOURCES: "text",
  RRULE: "recur",
  SEQUENCE: "integer",
  STATUS: "text",
  SUMMARY: "text",
  TRANSP: "text",
  TRIGGER: "duration",
  TZID: "text",
  TZNAME: "text",
  TZOFFSETFROM: "utc-offset",
  TZOFFSETTO: "utc-offset",
  TZURL: "uri",
  UID: "text",
  URL: "uri",
};

/** Properties whose value is several fields separated by `;` (RFC 7265 §3.4.1.3). */
const STRUCTURED = new Set(["GEO", "REQUEST-STATUS"]);

/** Splits a value at `separator` where no backslash escapes it. */
export const splitUnescaped = (value: string, separator: string): string[] => {
  const out: string[] = [];
  let current = "";
  for (let i = 0; i < value.length; i += 1) {
    const char = value[i] ?? "";
    if (char === "\\" && i + 1 < value.length) {
      current += char + (value[i + 1] ?? "");
      i += 1;
    } else if (char === separator) {
      out.push(current);
      current = "";
    } else {
      current += char;
    }
  }
  out.push(current);
  return out;
};

const DATE_TIME =
  /^(?<y>\d{4})(?<mo>\d{2})(?<d>\d{2})(?:T(?<h>\d{2})(?<mi>\d{2})(?<s>\d{2})(?<z>Z?))?$/u;
const JCAL_DATE_TIME =
  /^(?<y>\d{4})-(?<mo>\d{2})-(?<d>\d{2})(?:T(?<h>\d{2}):(?<mi>\d{2}):(?<s>\d{2})(?<z>Z?))?$/u;

/** A DATE or DATE-TIME as jCal writes it (`2024-01-01T10:00:00Z`); any other text as it came. */
const jcalDateTime = (value: string): string => {
  const g = DATE_TIME.exec(value)?.groups;
  if (!g) {
    return value;
  }
  const date = `${g.y}-${g.mo}-${g.d}`;
  return g.h === undefined ? date : `${date}T${g.h}:${g.mi}:${g.s}${g.z}`;
};

const icalDateTime = (value: string): string => {
  const g = JCAL_DATE_TIME.exec(value)?.groups;
  if (!g) {
    return value;
  }
  const date = `${g.y}${g.mo}${g.d}`;
  return g.h === undefined ? date : `${date}T${g.h}${g.mi}${g.s}${g.z}`;
};

const NUMERIC_RULE_PARTS = new Set([
  "COUNT",
  "INTERVAL",
  "BYSECOND",
  "BYMINUTE",
  "BYHOUR",
  "BYMONTHDAY",
  "BYYEARDAY",
  "BYWEEKNO",
  "BYSETPOS",
]);

/** A RECUR value as jCal's object (RFC 7265 §3.6.10). */
const jcalRecur = (value: string): Record<string, unknown> => {
  const out: Record<string, unknown> = {};
  for (const part of value.split(";")) {
    const [key = "", ...rest] = part.split("=");
    const name = key.toUpperCase();
    const raw = rest.join("=");
    const items = raw.split(",").map((item) => {
      if (name === "UNTIL") {
        return jcalDateTime(item);
      }
      return NUMERIC_RULE_PARTS.has(name) && /^[+-]?\d+$/u.test(item)
        ? Number(item)
        : item;
    });
    if (name !== "") {
      out[name.toLowerCase()] = items.length === 1 ? items[0] : items;
    }
  }
  return out;
};

const icalRecur = (value: unknown): string =>
  isObject(value)
    ? Object.entries(value)
        .map(([key, item]) => {
          const items = (Array.isArray(item) ? item : [item]).map((v) =>
            key === "until" ? icalDateTime(String(v)) : String(v)
          );
          return `${key.toUpperCase()}=${items.join(",")}`;
        })
        .join(";")
    : String(value);

const jcalNumber = (value: string): unknown => {
  const n = Number(value);
  return value.trim() !== "" && Number.isFinite(n) ? n : value;
};

/** UTC-OFFSET with colons, as jCal writes it (RFC 7265 §3.6.14). */
const jcalOffset = (value: string): string =>
  /^[+-]\d{4}(?:\d{2})?$/u.test(value)
    ? [value.slice(0, 3), value.slice(3, 5), value.slice(5)]
        .filter((part) => part !== "")
        .join(":")
    : value;

/** How a value of each type becomes jCal's, and back; any other type keeps its text. */
const CONVERSIONS: Record<
  string,
  [(value: string) => unknown, (value: unknown) => string]
> = {
  boolean: [
    (v) => v.toUpperCase() === "TRUE",
    (v) => (v === true ? "TRUE" : "FALSE"),
  ],
  date: [jcalDateTime, (v) => icalDateTime(String(v))],
  "date-time": [jcalDateTime, (v) => icalDateTime(String(v))],
  float: [jcalNumber, String],
  integer: [jcalNumber, String],
  period: [
    (v) => v.split("/").map(jcalDateTime).join("/"),
    (v) => String(v).split("/").map(icalDateTime).join("/"),
  ],
  recur: [jcalRecur, icalRecur],
  text: [unescapeText, (v) => escapeText(String(v))],
  "utc-offset": [jcalOffset, (v) => String(v).replaceAll(":", "")],
};

/** One value of a type as jCal holds it. */
const jcalValue = (type: string, value: string): unknown =>
  CONVERSIONS[type]?.[0](value) ?? value;

/** One jCal value as iCalendar text. */
const icalValue = (type: string, value: unknown): string =>
  CONVERSIONS[type]?.[1](value) ?? String(value);

/** A property's value type: its VALUE parameter, else its default, else `unknown`. */
const typeOf = (property: ICalProperty): string =>
  property.params.VALUE?.[0]?.toLowerCase() ??
  DEFAULT_TYPES[property.name] ??
  "unknown";

/** Parameters in jCal form: lowercase names, one value as a string, several as an array. */
export const jcalParams = (
  params: Record<string, string[]>,
  skip: ReadonlySet<string> = new Set()
): Record<string, unknown> =>
  Object.fromEntries(
    Object.entries(params)
      .filter(([name]) => !skip.has(name))
      .map(([name, values]) => [
        name.toLowerCase(),
        values.length === 1 ? values[0] : values,
      ])
  );

/** The values of a property, split where its type lists several. */
const valuesOf = (property: ICalProperty, type: string): unknown[] => {
  if (STRUCTURED.has(property.name)) {
    const fields = splitUnescaped(property.value, ";");
    return [
      property.name === "GEO"
        ? fields.map(jcalNumber)
        : fields.map((field) => unescapeText(field)),
    ];
  }
  if (type === "unknown" || type === "recur" || type === "binary") {
    return [jcalValue(type, property.value)];
  }
  const items =
    type === "text"
      ? splitUnescaped(property.value, ",")
      : property.value.split(",");
  return items.map((item) => jcalValue(type, item));
};

/** A content line as a jCal property. */
export const jcalProperty = (property: ICalProperty): JCalProperty => {
  const type = typeOf(property);
  return [
    property.name.toLowerCase(),
    jcalParams(property.params, new Set(["VALUE"])),
    type,
    ...valuesOf(property, type),
  ];
};

/** A component as jCal, its properties and subcomponents as they came. */
export const jcalComponent = (component: ICalComponent): JCalComponent => [
  component.name.toLowerCase(),
  component.properties.map(jcalProperty),
  component.components.map(jcalComponent),
];

/** A name as iCalendar writes it: an iana-token or x-name, upper case; null otherwise. */
const NAME = /^[A-Za-z0-9-]+$/u;

/** jCal parameters as `;NAME=value` parts, those named in `skip` (lowercase) left out. */
export const paramParts = (
  params: unknown,
  skip: ReadonlySet<string> = new Set()
): string[] =>
  isObject(params)
    ? Object.entries(params).flatMap(([name, value]) =>
        NAME.test(name) && !skip.has(name.toLowerCase())
          ? [
              `${name.toUpperCase()}=${(Array.isArray(value) ? value : [value])
                .map((v) => paramValue(String(v)))
                .join(",")}`,
            ]
          : []
      )
    : [];

/** The value text of a jCal property's values. */
const valueText = (name: string, type: string, values: unknown[]): string => {
  if (STRUCTURED.has(name)) {
    const [fields] = values;
    const list = Array.isArray(fields) ? fields : [fields];
    return list
      .map((field) =>
        name === "GEO" ? String(field) : escapeText(String(field))
      )
      .join(";");
  }
  return values.map((value) => icalValue(type, value)).join(",");
};

/** A jCal property as one content line, unfolded; null when it is not one. */
export const propertyLine = (property: unknown): string | null => {
  if (!Array.isArray(property) || property.length < 4) {
    return null;
  }
  const [name, params, type, ...values] = property as unknown[];
  if (
    typeof name !== "string" ||
    !NAME.test(name) ||
    typeof type !== "string"
  ) {
    return null;
  }
  const upper = name.toUpperCase();
  const typed =
    type === "unknown" || DEFAULT_TYPES[upper] === type
      ? []
      : [`VALUE=${type.toUpperCase()}`];
  const parts = [upper, ...paramParts(params, new Set(["value"])), ...typed];
  // A raw value keeps no line break or other control character (RFC 5545 §3.1).
  return `${parts.join(";")}:${uriValue(valueText(upper, type, values))}`;
};

/** A jCal component as content lines, its malformed properties and components left out. */
export const componentLines = (component: unknown): string[] => {
  if (!Array.isArray(component) || component.length < 3) {
    return [];
  }
  const [name, properties, components] = component as unknown[];
  if (typeof name !== "string" || !NAME.test(name)) {
    return [];
  }
  const upper = name.toUpperCase();
  return [
    `BEGIN:${upper}`,
    ...(Array.isArray(properties) ? properties : []).flatMap(
      (property) => propertyLine(property) ?? []
    ),
    ...(Array.isArray(components) ? components : []).flatMap(componentLines),
    `END:${upper}`,
  ];
};
