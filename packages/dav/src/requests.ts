// Readers that turn a parsed request body into the typed request the Worker answers: PROPFIND,
// PROPPATCH, MKCALENDAR and the REPORTs of RFC 6578, RFC 4791 and RFC 6352. An element a reader
// does not know is ignored (RFC 4918 §17); one it knows in the wrong shape is InvalidDavRequest
// (400), and a request outside what Cubby supports is FailedPrecondition (403) naming the condition.
import { Result } from "@cubby/result";

import {
  DavLimitExceeded,
  FailedPrecondition,
  InvalidDavRequest,
} from "./errors";
import type { DavRequestError } from "./errors";
import { LIMITS } from "./limits";
import { NS, clark } from "./names";
import type { Name } from "./names";
import type { XmlElement } from "./xml";

/** Which properties a PROPFIND or a REPORT asks for (RFC 4918 §14.20). */
export type PropSelection =
  | { readonly kind: "allprop"; readonly include: readonly Name[] }
  | { readonly kind: "propname" }
  | { readonly kind: "prop"; readonly props: readonly Name[] };

/** The vCard version a report's `CARDDAV:address-data` asks for; 3.0 when it names none (RFC 6352 §10.4). */
export type VcardVersion = "3.0" | "4.0";

export type PropPatchOperation =
  | { readonly kind: "set"; readonly prop: XmlElement }
  | { readonly kind: "remove"; readonly name: Name };

/** A UTC time range, as JMAP UTCDates; either end may be open, never both (RFC 4791 §9.9). */
export interface TimeRange {
  readonly start: string | null;
  readonly end: string | null;
}

export type Collation = "i;ascii-casemap" | "i;octet" | "i;unicode-casemap";

export type MatchType = "contains" | "equals" | "starts-with" | "ends-with";

/** A text-match; CalDAV's is always `contains` (RFC 4791 §9.7.5, RFC 6352 §10.5.4). */
export interface TextMatch {
  readonly value: string;
  readonly collation: Collation;
  readonly matchType: MatchType;
  readonly negate: boolean;
}

/** CALDAV:comp-filter (RFC 4791 §9.7.1). Component and property names are uppercased. */
export interface CompFilter {
  readonly name: string;
  readonly isNotDefined: boolean;
  readonly timeRange: TimeRange | null;
  readonly propFilters: readonly CalendarPropFilter[];
  readonly compFilters: readonly CompFilter[];
}

/** CALDAV:prop-filter without param-filter, which Cubby refuses (RFC 4791 §9.7.2). */
export interface CalendarPropFilter {
  readonly name: string;
  readonly isNotDefined: boolean;
  readonly timeRange: TimeRange | null;
  readonly textMatch: TextMatch | null;
}

export type FilterTest = "allof" | "anyof";

/** CARDDAV:param-filter (RFC 6352 §10.5.2). */
export interface ParamFilter {
  readonly name: string;
  readonly isNotDefined: boolean;
  readonly textMatch: TextMatch | null;
}

/** CARDDAV:prop-filter (RFC 6352 §10.5.1). Property and parameter names are uppercased. */
export interface CardPropFilter {
  readonly name: string;
  readonly test: FilterTest;
  readonly isNotDefined: boolean;
  readonly textMatches: readonly TextMatch[];
  readonly paramFilters: readonly ParamFilter[];
}

/**
 * One `DAV:property` of an expand-property report (RFC 3253 §3.8): a property to answer, and the
 * properties to answer of each resource its `DAV:href` values name.
 */
export interface ExpandProperty extends Name {
  readonly properties: readonly ExpandProperty[];
}

export type ReportRequest =
  | {
      readonly kind: "sync-collection";
      /** Null for the initial sync, sent as an empty `DAV:sync-token`. */
      readonly syncToken: string | null;
      readonly level: "1" | "infinite";
      readonly limit: number | null;
      readonly props: PropSelection;
      readonly vcardVersion: VcardVersion;
    }
  | {
      readonly kind: "addressbook-multiget" | "calendar-multiget";
      /** As sent, trimmed, without repeats: paths or absolute URLs, percent-encoded. */
      readonly hrefs: readonly string[];
      readonly props: PropSelection;
      readonly vcardVersion: VcardVersion;
    }
  | {
      readonly kind: "calendar-query";
      readonly props: PropSelection;
      /** The VCALENDAR comp-filter. */
      readonly filter: CompFilter;
      /** CALDAV:timezone's VTIMEZONE text, for floating times. */
      readonly timezone: string | null;
    }
  | { readonly kind: "free-busy-query"; readonly timeRange: TimeRange }
  | {
      readonly kind: "addressbook-query";
      readonly props: PropSelection;
      readonly vcardVersion: VcardVersion;
      readonly test: FilterTest;
      readonly propFilters: readonly CardPropFilter[];
      readonly limit: number | null;
    }
  | {
      readonly kind: "expand-property";
      readonly properties: readonly ExpandProperty[];
    };

const invalid = (description: string): never => {
  throw new InvalidDavRequest({ description });
};

const refuse = (condition: Name, description: string): never => {
  throw new FailedPrecondition({ condition, description });
};

const VALID_FILTER = { name: "valid-filter", ns: NS.caldav };
const SUPPORTED_FILTER = { name: "supported-filter", ns: NS.caldav };

const is = (el: XmlElement, ns: string, name: string): boolean =>
  el.ns === ns && el.name === name;

const elements = (el: XmlElement): XmlElement[] =>
  el.children.filter((c): c is XmlElement => typeof c !== "string");

const named = (el: XmlElement, ns: string, name: string): XmlElement[] =>
  elements(el).filter((c) => is(c, ns, name));

/** The child `ns:name`, or null; more than one is invalid. */
const one = (el: XmlElement, ns: string, name: string): XmlElement | null => {
  const found = named(el, ns, name);
  if (found.length > 1) {
    invalid(`more than one ${clark({ name, ns })}`);
  }
  return found[0] ?? null;
};

const required = (el: XmlElement, ns: string, name: string): XmlElement =>
  one(el, ns, name) ?? invalid(`${clark(el)} needs ${clark({ name, ns })}`);

/** The element's own text, its child elements' left out. */
const textOf = (el: XmlElement): string =>
  el.children.filter((c): c is string => typeof c === "string").join("");

const attribute = (el: XmlElement, name: string): string | undefined =>
  el.attributes.find((a) => a.ns === "" && a.name === name)?.value;

const expectRoot = (root: XmlElement, ns: string, name: string): void => {
  if (!is(root, ns, name)) {
    invalid(`the body must be ${clark({ name, ns })}, not ${clark(root)}`);
  }
};

const namesOf = (el: XmlElement): Name[] => {
  const seen = new Map<string, Name>();
  for (const c of elements(el)) {
    seen.set(clark(c), { name: c.name, ns: c.ns });
  }
  return [...seen.values()];
};

/** The one of allprop, propname and prop in `parent`; `fallback` when there is none. */
const selection = (
  parent: XmlElement,
  fallback: PropSelection | null
): PropSelection => {
  const found = elements(parent).filter(
    (c) =>
      c.ns === NS.dav &&
      (c.name === "allprop" || c.name === "propname" || c.name === "prop")
  );
  const [chosen] = found;
  if (found.length > 1) {
    invalid("only one of DAV:allprop, DAV:propname and DAV:prop");
  }
  if (!chosen) {
    return fallback ?? invalid(`${clark(parent)} needs DAV:prop`);
  }
  if (chosen.name === "propname") {
    return { kind: "propname" };
  }
  if (chosen.name === "allprop") {
    const include = one(parent, NS.dav, "include");
    return { include: include ? namesOf(include) : [], kind: "allprop" };
  }
  return { kind: "prop", props: namesOf(chosen) };
};

const ALLPROP: PropSelection = { include: [], kind: "allprop" };

/** A `calendar-data` request: iCalendar 2.0 is the one format served (RFC 4791 §9.6). */
const checkCalendarData = (el: XmlElement): void => {
  const type = attribute(el, "content-type") ?? "text/calendar";
  const version = attribute(el, "version") ?? "2.0";
  if (type.toLowerCase() !== "text/calendar" || version !== "2.0") {
    refuse(
      { name: "supported-calendar-data", ns: NS.caldav },
      `calendar data as ${type} ${version}`
    );
  }
};

/** The vCard version an `address-data` request names (RFC 6352 §10.4). */
const vcardVersionOf = (el: XmlElement): VcardVersion => {
  const type = attribute(el, "content-type") ?? "text/vcard";
  const version = attribute(el, "version") ?? "3.0";
  return type.toLowerCase() === "text/vcard" &&
    (version === "3.0" || version === "4.0")
    ? version
    : refuse(
        { name: "supported-address-data", ns: NS.carddav },
        `address data as ${type} ${version}`
      );
};

/**
 * A report's selection, with the media types of `calendar-data` and `address-data` checked.
 * Their children (`comp`, `expand`, a vCard `prop`) are ignored: the whole object is returned.
 */
const reportSelection = (
  report: XmlElement,
  fallback: PropSelection | null
): { props: PropSelection; vcardVersion: VcardVersion } => {
  const props = selection(report, fallback);
  let vcardVersion: VcardVersion = "3.0";
  for (const p of elements(one(report, NS.dav, "prop") ?? report)) {
    if (is(p, NS.caldav, "calendar-data")) {
      checkCalendarData(p);
    } else if (is(p, NS.carddav, "address-data")) {
      vcardVersion = vcardVersionOf(p);
    }
  }
  return { props, vcardVersion };
};

/** RFC 5323's `limit` with its `nresults`, in DAV: or CARDDAV: as the report has it. */
const limitOf = (el: XmlElement | null, ns: string): number | null => {
  if (!el) {
    return null;
  }
  const text = textOf(required(el, ns, "nresults")).trim();
  const n = /^\d{1,9}$/u.test(text) ? Number(text) : 0;
  return n > 0 ? n : invalid(`nresults must be a positive integer: ${text}`);
};

const UTC =
  /^(?<y>\d{4})(?<mo>\d{2})(?<d>\d{2})T(?<h>\d{2})(?<mi>\d{2})(?<s>\d{2})Z$/u;

/** An iCalendar UTC date-time (`20261101T000000Z`) as a UTCDate. */
const utcDate = (value: string): string => {
  const g = UTC.exec(value.trim())?.groups;
  if (!g) {
    return invalid(`not a UTC date-time: ${value}`);
  }
  const [y, mo, d, h, mi, s] = [g.y, g.mo, g.d, g.h, g.mi, g.s].map(Number) as [
    number,
    number,
    number,
    number,
    number,
    number,
  ];
  const t = new Date(Date.UTC(y, mo - 1, d, h, mi, s));
  if (
    t.getUTCMonth() !== mo - 1 ||
    t.getUTCDate() !== d ||
    t.getUTCHours() !== h ||
    t.getUTCMinutes() !== mi ||
    t.getUTCSeconds() !== s
  ) {
    return invalid(`not a UTC date-time: ${value}`);
  }
  return `${g.y}-${g.mo}-${g.d}T${g.h}:${g.mi}:${g.s}Z`;
};

const timeRangeOf = (el: XmlElement): TimeRange => {
  const start = attribute(el, "start");
  const end = attribute(el, "end");
  if (start === undefined && end === undefined) {
    invalid("a time-range needs start, end or both");
  }
  return {
    end: end === undefined ? null : utcDate(end),
    start: start === undefined ? null : utcDate(start),
  };
};

const nameOf = (el: XmlElement, condition: Name | null): string => {
  const name = attribute(el, "name");
  if (name === undefined || name === "") {
    const description = `${clark(el)} needs a name`;
    return condition ? refuse(condition, description) : invalid(description);
  }
  return name.toUpperCase();
};

/** Each protocol's collations, its default first (RFC 4791 §7.5.1, RFC 6352 §8.3). */
const COLLATIONS: ReadonlyMap<string, readonly Collation[]> = new Map([
  [NS.caldav, ["i;ascii-casemap", "i;octet"] as const],
  [NS.carddav, ["i;unicode-casemap", "i;ascii-casemap", "i;octet"] as const],
]);

const collationOf = (el: XmlElement): Collation => {
  const supported = COLLATIONS.get(el.ns) ?? [];
  const name = attribute(el, "collation");
  const collation =
    name === undefined ? supported[0] : supported.find((c) => c === name);
  return (
    collation ??
    refuse({ name: "supported-collation", ns: el.ns }, `the collation ${name}`)
  );
};

const MATCH_TYPES: ReadonlySet<string> = new Set([
  "contains",
  "equals",
  "starts-with",
  "ends-with",
]);

const textMatchOf = (el: XmlElement): TextMatch => {
  const collation = collationOf(el);
  const negate = attribute(el, "negate-condition") ?? "no";
  if (negate !== "yes" && negate !== "no") {
    invalid(`negate-condition must be yes or no: ${negate}`);
  }
  const matchType =
    el.ns === NS.carddav
      ? (attribute(el, "match-type") ?? "contains")
      : "contains";
  if (!MATCH_TYPES.has(matchType)) {
    invalid(`unknown match-type ${matchType}`);
  }
  return {
    collation,
    matchType: matchType as MatchType,
    negate: negate === "yes",
    value: textOf(el),
  };
};

/** Whether `is-not-defined` is present, which then must stand alone among the filter's children. */
const notDefined = (el: XmlElement, condition: Name | null): boolean => {
  const found = one(el, el.ns, "is-not-defined");
  if (
    found &&
    named(el, el.ns, "is-not-defined").length !== elements(el).length
  ) {
    const description = `is-not-defined stands alone in ${clark(el)}`;
    return condition ? refuse(condition, description) : invalid(description);
  }
  return found !== null;
};

const calendarPropFilterOf = (el: XmlElement): CalendarPropFilter => {
  if (named(el, NS.caldav, "param-filter").length > 0) {
    refuse(SUPPORTED_FILTER, "param-filter is not supported");
  }
  const range = one(el, NS.caldav, "time-range");
  const match = one(el, NS.caldav, "text-match");
  if (range && match) {
    refuse(VALID_FILTER, "a prop-filter has a time-range or a text-match");
  }
  return {
    isNotDefined: notDefined(el, VALID_FILTER),
    name: nameOf(el, VALID_FILTER),
    textMatch: match ? textMatchOf(match) : null,
    timeRange: range ? timeRangeOf(range) : null,
  };
};

const compFilterOf = (el: XmlElement): CompFilter => {
  const range = one(el, NS.caldav, "time-range");
  return {
    compFilters: named(el, NS.caldav, "comp-filter").map(compFilterOf),
    isNotDefined: notDefined(el, VALID_FILTER),
    name: nameOf(el, VALID_FILTER),
    propFilters: named(el, NS.caldav, "prop-filter").map(calendarPropFilterOf),
    timeRange: range ? timeRangeOf(range) : null,
  };
};

const testOf = (el: XmlElement): FilterTest => {
  const test = attribute(el, "test") ?? "anyof";
  return test === "anyof" || test === "allof"
    ? test
    : invalid(`test must be anyof or allof: ${test}`);
};

const cardPropFilterOf = (el: XmlElement): CardPropFilter => ({
  isNotDefined: notDefined(el, null),
  name: nameOf(el, null),
  paramFilters: named(el, NS.carddav, "param-filter").map((p) => {
    const match = one(p, NS.carddav, "text-match");
    return {
      isNotDefined: notDefined(p, null),
      name: nameOf(p, null),
      textMatch: match ? textMatchOf(match) : null,
    };
  }),
  test: testOf(el),
  textMatches: named(el, NS.carddav, "text-match").map(textMatchOf),
});

const hrefsOf = (report: XmlElement): string[] => {
  const hrefs = named(report, NS.dav, "href");
  if (hrefs.length > LIMITS.hrefs) {
    throw new DavLimitExceeded({ limit: "hrefs" });
  }
  const unique = new Set(hrefs.map((h) => textOf(h).trim()));
  if (unique.size === 0 || unique.has("")) {
    invalid(`${clark(report)} needs one or more DAV:href, none empty`);
  }
  return [...unique];
};

const syncCollection = (root: XmlElement): ReportRequest => {
  const level = textOf(required(root, NS.dav, "sync-level")).trim();
  if (level !== "1" && level !== "infinite") {
    return invalid(`sync-level must be 1 or infinite: ${level}`);
  }
  const token = textOf(required(root, NS.dav, "sync-token")).trim();
  const { props, vcardVersion } = reportSelection(root, null);
  if (props.kind !== "prop") {
    return invalid("sync-collection takes DAV:prop only");
  }
  return {
    kind: "sync-collection",
    level,
    limit: limitOf(one(root, NS.dav, "limit"), NS.dav),
    props,
    syncToken: token === "" ? null : token,
    vcardVersion,
  };
};

const calendarQuery = (root: XmlElement): ReportRequest => {
  const comps = named(
    required(root, NS.caldav, "filter"),
    NS.caldav,
    "comp-filter"
  );
  const [top] = comps;
  if (
    comps.length !== 1 ||
    !top ||
    attribute(top, "name")?.toUpperCase() !== "VCALENDAR"
  ) {
    return refuse(VALID_FILTER, "the filter must be one comp-filter VCALENDAR");
  }
  const timezone = one(root, NS.caldav, "timezone");
  return {
    filter: compFilterOf(top),
    kind: "calendar-query",
    props: reportSelection(root, ALLPROP).props,
    timezone: timezone ? textOf(timezone) : null,
  };
};

const addressbookQuery = (root: XmlElement): ReportRequest => {
  const filter = required(root, NS.carddav, "filter");
  return {
    kind: "addressbook-query",
    limit: limitOf(one(root, NS.carddav, "limit"), NS.carddav),
    propFilters: named(filter, NS.carddav, "prop-filter").map(cardPropFilterOf),
    test: testOf(filter),
    ...reportSelection(root, ALLPROP),
  };
};

/** The `DAV:property` children of an expand-property element, its `namespace` DAV: unless named. */
const expandPropertiesOf = (el: XmlElement): ExpandProperty[] =>
  named(el, NS.dav, "property").map((p) => {
    const name = attribute(p, "name");
    if (name === undefined || name === "") {
      return invalid("DAV:property needs a name");
    }
    return {
      name,
      ns: attribute(p, "namespace") ?? NS.dav,
      properties: expandPropertiesOf(p),
    };
  });

/** Each report Cubby runs, by its root element. */
const REPORTS: ReadonlyMap<string, (root: XmlElement) => ReportRequest> =
  new Map([
    [`{${NS.dav}}sync-collection`, syncCollection],
    [
      `{${NS.caldav}}calendar-multiget`,
      (root) => ({
        hrefs: hrefsOf(root),
        kind: "calendar-multiget",
        ...reportSelection(root, ALLPROP),
      }),
    ],
    [
      `{${NS.carddav}}addressbook-multiget`,
      (root) => ({
        hrefs: hrefsOf(root),
        kind: "addressbook-multiget",
        ...reportSelection(root, ALLPROP),
      }),
    ],
    [`{${NS.caldav}}calendar-query`, calendarQuery],
    [
      `{${NS.caldav}}free-busy-query`,
      (root) => ({
        kind: "free-busy-query",
        timeRange: timeRangeOf(required(root, NS.caldav, "time-range")),
      }),
    ],
    [`{${NS.carddav}}addressbook-query`, addressbookQuery],
    [
      `{${NS.dav}}expand-property`,
      (root) => ({
        kind: "expand-property",
        properties: expandPropertiesOf(root),
      }),
    ],
  ]);

const report = (root: XmlElement): ReportRequest => {
  const reader = REPORTS.get(clark(root));
  return reader
    ? reader(root)
    : refuse(
        { name: "supported-report", ns: NS.dav },
        `the report ${clark(root)}`
      );
};

/** Runs a reader, returning its refusal rather than throwing it. */
const read = <T>(reader: () => T): Result<T, DavRequestError> => {
  try {
    return Result.ok(reader());
  } catch (error) {
    if (
      error instanceof InvalidDavRequest ||
      error instanceof FailedPrecondition ||
      error instanceof DavLimitExceeded
    ) {
      return Result.err(error);
    }
    throw error;
  }
};

/** A PROPFIND body; null for an empty one, which asks for allprop (RFC 4918 §9.1). */
export const readPropfind = (
  root: XmlElement | null
): Result<PropSelection, DavRequestError> =>
  read(() => {
    if (!root) {
      return ALLPROP;
    }
    expectRoot(root, NS.dav, "propfind");
    return selection(root, null);
  });

/** A PROPPATCH body's sets and removes, in document order, which is the order to apply them. */
export const readProppatch = (
  root: XmlElement | null
): Result<readonly PropPatchOperation[], DavRequestError> =>
  read(() => {
    if (!root) {
      return invalid("PROPPATCH needs a body");
    }
    expectRoot(root, NS.dav, "propertyupdate");
    const operations: PropPatchOperation[] = [];
    for (const op of elements(root)) {
      if (is(op, NS.dav, "set")) {
        for (const prop of elements(required(op, NS.dav, "prop"))) {
          operations.push({ kind: "set", prop });
        }
      } else if (is(op, NS.dav, "remove")) {
        for (const name of namesOf(required(op, NS.dav, "prop"))) {
          operations.push({ kind: "remove", name });
        }
      }
    }
    return operations.length > 0
      ? operations
      : invalid("DAV:propertyupdate sets or removes nothing");
  });

/** A MKCALENDAR body's properties to set; none for an empty body (RFC 4791 §5.3.1). */
export const readMkcalendar = (
  root: XmlElement | null
): Result<readonly XmlElement[], DavRequestError> =>
  read(() => {
    if (!root) {
      return [];
    }
    expectRoot(root, NS.caldav, "mkcalendar");
    return named(root, NS.dav, "set").flatMap((set) =>
      elements(required(set, NS.dav, "prop"))
    );
  });

/** A REPORT body; an unknown report is FailedPrecondition `DAV:supported-report` (RFC 3253 §3.6). */
export const readReport = (
  root: XmlElement
): Result<ReportRequest, DavRequestError> => read(() => report(root));
