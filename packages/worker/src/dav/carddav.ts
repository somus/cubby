// CardDAV and CalDAV over HTTP under `/dav/` (ADR 0061): the root, the principal, the address book
// and calendar homes, each book and its cards, each Calendar and its events, answered from the
// Account's `dav` RPC and the property registry of `@cubby/dav`. Cards and events cross the RPC as
// JSON and are written here as vCard, 3.0 unless the client asks for 4.0, and as iCalendar. The
// caller is the edge, which has authenticated and scoped the request; every write a read-only
// password sends is refused here, before the Account.
import {
  isColor,
  mailtoAddress,
  readCalendarObject,
  scheduleTagOf,
  readCalendarTimezone,
  writeCalendarObject,
  writeCalendarTimezone,
} from "@cubby/calendar";
import type {
  CalendarDataProblem,
  ForceSend,
  JSCalendarEvent,
} from "@cubby/calendar";
import {
  clark,
  element,
  encodeHref,
  LIMITS,
  NS,
  parseXml,
  PROPERTIES,
  propertyOf,
  readPropfind,
  readProppatch,
  readReport,
  responseElement,
  truncatedResponse,
  writeDavError,
  writeMultistatus,
  writeXml,
} from "@cubby/dav";
import type {
  CalendarPropFilter,
  DavRequestError,
  DavResponse,
  ExpandProperty,
  MalformedXml,
  Name,
  PropPatchOperation,
  PropResult,
  PropSelection,
  ReportRequest,
  ResourceKind,
  VcardVersion,
  XmlElement,
  XmlNode,
} from "@cubby/dav";
import type { Permission } from "@cubby/model";
import type { Card as StoredCard } from "@cubby/store";
import { cardOf, vcardOf } from "@cubby/vcard";
import type { Card } from "@cubby/vcard";

import {
  calendarPositionOf,
  calendarSyncToken,
  eventFilterOf,
  meetsPropFilters,
  writeFreeBusy,
} from "./caldav";
import type {
  DavBook,
  DavBooks,
  DavCalendar,
  DavCalendarGet,
  DavCalendarMembers,
  DavCalendarMove,
  DavCalendarMultiget,
  DavCalendarPosition,
  DavCalendarPut,
  DavCalendarQuery,
  DavCalendars,
  DavCalendarSync,
  DavCalendarUserAddresses,
  DavCursor,
  DavDelete,
  DavFreeBusy,
  DavGet,
  DavMeCard,
  DavMember,
  DavMembers,
  DavMultiget,
  DavPut,
  DavRefusal,
  DavRequest,
  DavResult,
  DavSync,
  DavSyncPosition,
} from "./ops";
import { answerFreeBusy, readFreeBusyRequest } from "./outbox";
import type { FreeBusyLookup } from "./outbox";
import { matchesFilter } from "./query";

/** RFC 4918 classes 1 and 3, RFC 3744, RFC 4791, RFC 6638 and RFC 6352. */
const DAV_HEADER =
  "1, 3, access-control, calendar-access, calendar-auto-schedule, addressbook";
const ALLOW =
  "OPTIONS, GET, HEAD, PUT, DELETE, MOVE, PROPFIND, PROPPATCH, REPORT";
const WRITES: ReadonlySet<string> = new Set([
  "PUT",
  "DELETE",
  "PROPPATCH",
  "MKCOL",
  "MKCALENDAR",
  "MOVE",
  "COPY",
]);
const VCARD_TYPE = "text/vcard; charset=utf-8";
const ICALENDAR_TYPE = "text/calendar; charset=utf-8";

/** The authenticated User, on their own Personal Account. */
export interface DavCaller {
  accountId: string;
  displayName: string;
  readOnly: boolean;
  /** A restricted app password's Permissions (ADR 0065); absent, every write a read-write one makes. */
  allow?: readonly Permission[];
  /** The edge's free/busy of an address, for an Outbox POST; absent, every one is unavailable. */
  freeBusy?: FreeBusyLookup;
}

/** One `Account.dav` call; a stale answer never returns (the edge answers it 503). */
export type DavCall = (
  op: DavRequest
) => Promise<Exclude<DavResult, { stale: true }>>;

type Target =
  | { kind: "root" }
  | { kind: "principal" }
  | { kind: "addressbookHome" }
  | { kind: "addressbook"; bookId: string }
  | { kind: "addressObject"; bookId: string; name: string }
  | { kind: "calendarHome" }
  | { kind: "calendar"; calendarId: string }
  | { kind: "calendarObject"; calendarId: string; name: string }
  | { kind: "scheduleInbox" }
  | { kind: "scheduleOutbox" };

const ROOT = "/dav/";
const PRINCIPALS = "/dav/principals/";

/**
 * The path segment of the scheduling Inbox and Outbox (RFC 6638 §2), below the calendar home:
 * macOS Calendar offers Availability only when the home's members include the Outbox
 * (CalDAV.framework, macOS 27.2, 2026-12-03). A Calendar id is decimal, so neither is ever one.
 */
const BOX_SEGMENTS = { scheduleInbox: "inbox", scheduleOutbox: "outbox" };

const hrefOf = (target: Target, accountId: string): string => {
  switch (target.kind) {
    case "root": {
      return ROOT;
    }
    case "principal": {
      return `${PRINCIPALS}${accountId}/`;
    }
    case "addressbookHome": {
      return `/dav/${accountId}/addressbooks/`;
    }
    case "addressbook": {
      return `/dav/${accountId}/addressbooks/${target.bookId}/`;
    }
    case "addressObject": {
      return `/dav/${accountId}/addressbooks/${target.bookId}/${target.name}`;
    }
    case "calendarHome": {
      return `/dav/${accountId}/calendars/`;
    }
    case "calendar": {
      return `/dav/${accountId}/calendars/${target.calendarId}/`;
    }
    case "calendarObject": {
      return `/dav/${accountId}/calendars/${target.calendarId}/${target.name}`;
    }
    default: {
      return `/dav/${accountId}/calendars/${BOX_SEGMENTS[target.kind]}/`;
    }
  }
};

/** The decoded segments after `/dav`, and whether the path ends in a slash; null for no DAV path. */
const segmentsOf = (
  pathname: string
): { parts: string[]; slash: boolean } | null => {
  const raw = pathname.split("/").slice(1);
  const slash = raw.at(-1) === "";
  let parts: string[];
  try {
    parts = (slash ? raw.slice(0, -1) : raw).map(decodeURIComponent);
  } catch {
    return null;
  }
  const valid =
    parts[0] === "dav" && parts.every((p) => p !== "" && !p.includes("/"));
  return valid ? { parts: parts.slice(1), slash } : null;
};

/** The target below an address book home: the home, a book or a card, which has no slash. */
const bookTarget = (rest: readonly string[], slash: boolean): Target | null => {
  const [bookId, name, ...beyond] = rest;
  if (bookId === undefined) {
    return { kind: "addressbookHome" };
  }
  if (name === undefined) {
    return { bookId, kind: "addressbook" };
  }
  return slash || beyond.length > 0
    ? null
    : { bookId, kind: "addressObject", name };
};

/** The scheduling Inbox and Outbox by their segment. */
const SCHEDULE_BOXES: ReadonlyMap<string, Target> = new Map<string, Target>([
  [BOX_SEGMENTS.scheduleInbox, { kind: "scheduleInbox" }],
  [BOX_SEGMENTS.scheduleOutbox, { kind: "scheduleOutbox" }],
]);

/**
 * The target below a calendar home: the home, a scheduling box, a Calendar or an event, which
 * has no slash. A box's segment is read before a Calendar id and holds nothing.
 */
const calendarTarget = (
  rest: readonly string[],
  slash: boolean
): Target | null => {
  const [calendarId, name, ...beyond] = rest;
  if (calendarId === undefined) {
    return { kind: "calendarHome" };
  }
  const box = SCHEDULE_BOXES.get(calendarId);
  if (box) {
    return name === undefined ? box : null;
  }
  if (name === undefined) {
    return { calendarId, kind: "calendar" };
  }
  return slash || beyond.length > 0
    ? null
    : { calendarId, kind: "calendarObject", name };
};

/** The target below the Account's root: a home and what it holds. */
const accountTarget = (
  second: string | undefined,
  rest: readonly string[],
  slash: boolean
): Target | null => {
  if (second === "addressbooks") {
    return bookTarget(rest, slash);
  }
  return second === "calendars" ? calendarTarget(rest, slash) : null;
};

/**
 * The resource a path names, or null. A collection is found with or without its closing slash
 * and is always answered under the slash; a card's name is one decoded segment.
 */
const targetOf = (pathname: string, accountId: string): Target | null => {
  const path = segmentsOf(pathname);
  if (path === null) {
    return null;
  }
  const [first, second, ...rest] = path.parts;
  if (first === undefined) {
    return { kind: "root" };
  }
  if (first === "principals") {
    return second === accountId && rest.length === 0
      ? { kind: "principal" }
      : null;
  }
  return first === accountId ? accountTarget(second, rest, path.slash) : null;
};

/** A resource with what its properties are read from. */
type Resource =
  | {
      kind:
        | "root"
        | "principal"
        | "addressbookHome"
        | "calendarHome"
        | "scheduleInbox"
        | "scheduleOutbox";
      href: string;
    }
  | {
      kind: "addressbook";
      href: string;
      book: DavBook;
      position: DavSyncPosition;
    }
  | {
      kind: "addressObject";
      href: string;
      member: DavMember;
      /** The vCard, when a property asks for it. */
      vcard?: string;
    }
  | {
      kind: "calendar";
      href: string;
      calendar: DavCalendar;
      position: DavCalendarPosition;
    }
  | {
      kind: "calendarObject";
      href: string;
      member: DavMember;
      /** The iCalendar and the stored events, when a property asks for them. */
      body?: EventBody;
    };

/** An event resource as read: its iCalendar, and the stored events its Schedule-Tag is of. */
interface EventBody {
  ics: string;
  events: JSCalendarEvent[];
}

const dav = (name: string, children: readonly XmlNode[] = []): XmlElement =>
  element({ name, ns: NS.dav }, children);

const hrefElement = (path: string): XmlElement =>
  dav("href", [encodeHref(path)]);

const textOf = (el: XmlElement): string =>
  el.children.filter((c): c is string => typeof c === "string").join("");

const isName = (n: Name, ns: string, name: string): boolean =>
  n.ns === ns && n.name === name;

const isRefusal = (result: unknown): result is DavRefusal =>
  typeof result === "object" && result !== null && "refused" in result;

const xmlResponse = (
  body: string,
  status: number,
  headers: Record<string, string> = {}
): Response =>
  new Response(body, {
    headers: { "content-type": "application/xml; charset=utf-8", ...headers },
    status,
  });

const condition = (status: number, name: Name): Response =>
  xmlResponse(writeDavError(name), status);

const plain = (
  status: number,
  text: string,
  headers: Record<string, string> = {}
) =>
  new Response(text, {
    headers: { "content-type": "text/plain; charset=utf-8", ...headers },
    status,
  });

const notFound = (): Response => plain(404, "Not Found");

/** 403 with RFC 3744's need-privileges, naming the resource and the privilege it lacks. */
const needPrivileges = (path: string, privilege: string): Response =>
  xmlResponse(
    writeXml(
      dav("error", [
        dav("need-privileges", [
          dav("resource", [
            dav("href", [path]),
            dav("privilege", [dav(privilege)]),
          ]),
        ]),
      ])
    ),
    403
  );

/** A body's refusal as its HTTP answer: 413 past a limit, 400 malformed, 403 a precondition. */
const bodyRefusal = (error: DavRequestError | MalformedXml): Response => {
  switch (error._tag) {
    case "davLimitExceeded": {
      return plain(413, `The body passes the ${error.limit} limit`);
    }
    case "failedPrecondition": {
      return condition(403, error.condition);
    }
    default: {
      return plain(400, error.description);
    }
  }
};

/** The body's bytes, or null when it passes `LIMITS.body`, which is read no further. */
const readBytes = async (request: Request): Promise<Uint8Array | null> => {
  if (Number(request.headers.get("content-length")) > LIMITS.body) {
    return null;
  }
  if (!request.body) {
    return new Uint8Array();
  }
  const chunks: Uint8Array[] = [];
  let size = 0;
  const reader = request.body.getReader();
  for (;;) {
    // oxlint-disable-next-line no-await-in-loop -- a stream is read chunk by chunk
    const next = await reader.read();
    if (next.done) {
      break;
    }
    size += next.value.byteLength;
    if (size > LIMITS.body) {
      // oxlint-disable-next-line no-await-in-loop -- the read stops here, once
      await reader.cancel();
      return null;
    }
    chunks.push(next.value);
  }
  const bytes = new Uint8Array(size);
  let at = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, at);
    at += chunk.byteLength;
  }
  return bytes;
};

/** An XML body's root, null for an empty one, or the answer refusing it. */
const xmlBody = async (
  request: Request
): Promise<{ root: XmlElement | null } | Response> => {
  const bytes = await readBytes(request);
  if (bytes === null) {
    return plain(413, "The body passes the body limit");
  }
  if (
    bytes.every((b) => b === 0x20 || b === 0x09 || b === 0x0a || b === 0x0d)
  ) {
    return { root: null };
  }
  const parsed = parseXml(bytes);
  return parsed.isErr() ? bodyRefusal(parsed.error) : { root: parsed.value };
};

/** The vCard version `Accept` names: 4.0 when it asks for `text/vcard; version=4.0`, else 3.0. */
const acceptedVersion = (accept: string | null): VcardVersion =>
  accept !== null && /text\/vcard\s*;[^,]*version\s*=\s*"?4\.0/iu.test(accept)
    ? "4.0"
    : "3.0";

/**
 * A book's sync token: its own URL with the position in the query, so a token names its
 * collection (ADR 0061). Only the path is read back, so the host does not matter.
 */
const syncToken = (bookHref: string, position: DavSyncPosition): string => {
  const params = new URLSearchParams({
    sync: `${position.epoch}-${position.changeId}`,
  });
  if (position.cardId !== null) {
    params.set("card", String(position.cardId));
  }
  if (position.listedAfter !== undefined) {
    params.set("listed", String(position.listedAfter));
  }
  return `https://cubby.invalid${bookHref}?${params.toString()}`;
};

const COUNTER = /^\d{1,15}$/u;

/** The position a token holds, or null for one of another book or malformed. */
const positionOf = (
  token: string,
  bookHref: string
): DavSyncPosition | null => {
  let url: URL;
  try {
    url = new URL(token);
  } catch {
    return null;
  }
  const [epoch, changeId, ...extra] = (
    url.searchParams.get("sync") ?? ""
  ).split("-");
  const card = url.searchParams.get("card");
  const listed = url.searchParams.get("listed");
  if (
    url.pathname !== bookHref ||
    extra.length > 0 ||
    ![epoch, changeId].every((n) => n !== undefined && COUNTER.test(n)) ||
    ![card, listed].every((n) => n === null || COUNTER.test(n))
  ) {
    return null;
  }
  return {
    cardId: card === null ? null : Number(card),
    changeId: Number(changeId),
    epoch: Number(epoch),
    ...(listed === null ? {} : { listedAfter: Number(listed) }),
  };
};

/** The collections nothing is written to over DAV. */
const READ_ONLY_KINDS: ReadonlySet<ResourceKind> = new Set([
  "root",
  "addressbookHome",
  "calendarHome",
  "scheduleInbox",
  "scheduleOutbox",
]);

/**
 * The Permission a write to a resource of each kind needs of a restricted app password (ADR 0065),
 * as `DAV_OP_NEEDS` has the Account judge the op: the principal's one writable property is the
 * me-card, and the root has none.
 */
const WRITE_NEEDS: Readonly<Record<ResourceKind, Permission>> = {
  addressObject: "contacts:write",
  addressbook: "contacts:write",
  addressbookHome: "contacts:write",
  calendar: "calendars:write",
  calendarHome: "calendars:write",
  calendarObject: "calendars:write",
  principal: "contacts:write",
  root: "contacts:write",
  scheduleInbox: "calendars:write",
  scheduleOutbox: "calendars:write",
};

/** Whether the caller may write a resource of `kind`, as its app password's scope says. */
const mayWrite = (caller: DavCaller, kind: ResourceKind): boolean =>
  !caller.readOnly && (caller.allow?.includes(WRITE_NEEDS[kind]) ?? true);

/** Whether the caller may send scheduling messages: write Calendars, and with `mail:send`. */
const schedules = (caller: DavCaller): boolean =>
  mayWrite(caller, "scheduleOutbox") &&
  (caller.allow?.includes("mail:send") ?? true);

const privilegesOf = (kind: ResourceKind, writable: boolean): string[] => {
  const read = ["read", "read-current-user-privilege-set"];
  if (!writable || READ_ONLY_KINDS.has(kind)) {
    return read;
  }
  if (kind === "principal") {
    return [...read, "write-properties"];
  }
  const write = [...read, "write", "write-properties", "write-content"];
  return kind === "addressbook" || kind === "calendar"
    ? [...write, "bind", "unbind"]
    : write;
};

/**
 * RFC 6638 §6: who may deliver to the Inbox, and the owner's sending through the Outbox: all of
 * it (`schedule-send` and the three it contains), or with a read-only password, or a restricted one
 * that cannot send (`schedules`), its free/busy requests alone, which write nothing. The contained privileges are listed beside the aggregate,
 * as RFC 3744 §5.4 allows, so a client need not know which `schedule-send` holds.
 */
const schedulingPrivileges = (
  kind: ResourceKind,
  writable: boolean
): XmlElement[] => {
  const names: Partial<Record<ResourceKind, string[]>> = {
    scheduleInbox: ["schedule-deliver"],
    scheduleOutbox: writable
      ? [
          "schedule-send",
          "schedule-send-invite",
          "schedule-send-reply",
          "schedule-send-freebusy",
        ]
      : ["schedule-send-freebusy"],
  };
  return (names[kind] ?? []).map((name) =>
    dav("privilege", [element({ name, ns: NS.caldav })])
  );
};

const report = (name: Name): XmlElement =>
  dav("supported-report", [dav("report", [element(name)])]);

const COLLECTION_REPORTS: Partial<Record<ResourceKind, Name[]>> = {
  addressbook: [
    { name: "sync-collection", ns: NS.dav },
    { name: "addressbook-multiget", ns: NS.carddav },
    { name: "addressbook-query", ns: NS.carddav },
  ],
  calendar: [
    { name: "sync-collection", ns: NS.dav },
    { name: "calendar-multiget", ns: NS.caldav },
    { name: "calendar-query", ns: NS.caldav },
    { name: "free-busy-query", ns: NS.caldav },
  ],
  // RFC 4791 §7.10 asks free/busy of a collection or a hierarchy of them.
  calendarHome: [{ name: "free-busy-query", ns: NS.caldav }],
};

const reportsOf = (kind: ResourceKind): XmlElement[] =>
  [
    ...(COLLECTION_REPORTS[kind] ?? []),
    { name: "expand-property", ns: NS.dav },
  ].map(report);

const textValue = (value: string | null | undefined): XmlNode[] | null =>
  value === null || value === undefined ? null : [value];

type Computed = (
  session: Session,
  resource: Resource
) => XmlNode[] | null | Promise<XmlNode[] | null>;

const principalHref: Computed = (session) => [
  hrefElement(session.href({ kind: "principal" })),
];

const RESOURCE_TYPES: Partial<Record<ResourceKind, XmlElement[]>> = {
  addressbook: [
    dav("collection"),
    element({ name: "addressbook", ns: NS.carddav }),
  ],
  calendar: [dav("collection"), element({ name: "calendar", ns: NS.caldav })],
  principal: [dav("collection"), dav("principal")],
  scheduleInbox: [
    dav("collection"),
    element({ name: "schedule-inbox", ns: NS.caldav }),
  ],
  scheduleOutbox: [
    dav("collection"),
    element({ name: "schedule-outbox", ns: NS.caldav }),
  ],
};

/** The values the request's caller and the tree's shape give, by property. */
const COMPUTED: ReadonlyMap<string, Computed> = new Map<string, Computed>([
  [
    `{${NS.dav}}resourcetype`,
    (_session, resource) =>
      RESOURCE_TYPES[resource.kind] ?? [dav("collection")],
  ],
  [`{${NS.dav}}current-user-principal`, principalHref],
  [`{${NS.dav}}owner`, principalHref],
  [`{${NS.dav}}principal-URL`, principalHref],
  [
    `{${NS.dav}}current-user-privilege-set`,
    (session, resource) => [
      ...privilegesOf(
        resource.kind,
        mayWrite(session.caller, resource.kind)
      ).map((p) => dav("privilege", [dav(p)])),
      ...schedulingPrivileges(resource.kind, schedules(session.caller)),
    ],
  ],
  [
    `{${NS.dav}}supported-report-set`,
    (_session, resource) => reportsOf(resource.kind),
  ],
  [`{${NS.dav}}principal-collection-set`, () => [hrefElement(PRINCIPALS)]],
  [
    `{${NS.carddav}}addressbook-home-set`,
    (session) => [hrefElement(session.href({ kind: "addressbookHome" }))],
  ],
  [
    `{${NS.cs}}me-card`,
    async (session) => {
      const { card } = await session.meCard();
      return card
        ? [hrefElement(session.href({ ...card, kind: "addressObject" }))]
        : null;
    },
  ],
  [`{${NS.carddav}}max-resource-size`, () => [String(LIMITS.body)]],
  [
    `{${NS.caldav}}calendar-home-set`,
    (session) => [hrefElement(session.href({ kind: "calendarHome" }))],
  ],
  [`{${NS.caldav}}max-resource-size`, () => [String(LIMITS.body)]],
  [
    `{${NS.caldav}}calendar-user-address-set`,
    async (session) => {
      const addresses = await session.addresses();
      return addresses.map((address) => dav("href", [`mailto:${address}`]));
    },
  ],
  [`{${NS.caldav}}calendar-user-type`, () => ["INDIVIDUAL"]],
  [
    `{${NS.caldav}}schedule-inbox-URL`,
    (session) => [hrefElement(session.href({ kind: "scheduleInbox" }))],
  ],
  [
    `{${NS.caldav}}schedule-outbox-URL`,
    (session) => [hrefElement(session.href({ kind: "scheduleOutbox" }))],
  ],
  [
    `{${NS.caldav}}schedule-default-calendar-URL`,
    async (session) => {
      const { calendars } = await session.calendars();
      const calendar = calendars.find((c) => c.isDefault);
      return calendar
        ? [
            hrefElement(
              session.href({ calendarId: calendar.id, kind: "calendar" })
            ),
          ]
        : null;
    },
  ],
  [
    `{${NS.caldav}}supported-calendar-component-set`,
    () => [
      element(
        { name: "comp", ns: NS.caldav },
        [],
        [{ name: "name", ns: "", value: "VEVENT" }]
      ),
    ],
  ],
  [
    `{${NS.caldav}}supported-calendar-data`,
    () => [
      element(
        { name: "calendar-data", ns: NS.caldav },
        [],
        [
          { name: "content-type", ns: "", value: "text/calendar" },
          { name: "version", ns: "", value: "2.0" },
        ]
      ),
    ],
  ],
  [
    `{${NS.carddav}}supported-address-data`,
    () =>
      ["3.0", "4.0"].map((version) =>
        element(
          { name: "address-data-type", ns: NS.carddav },
          [],
          [
            { name: "content-type", ns: "", value: "text/vcard" },
            { name: "version", ns: "", value: version },
          ]
        )
      ),
  ],
]);

/** A Calendar's own values, by property. */
const calendarValue = (
  resource: Extract<Resource, { kind: "calendar" }>,
  key: string
): XmlNode[] | null => {
  const { calendar } = resource;
  const values: Record<string, string | null> = {
    [`{${NS.dav}}displayname`]: calendar.name,
    [`{${NS.dav}}sync-token`]: calendarSyncToken(
      resource.href,
      resource.position
    ),
    [`{${NS.cs}}getctag`]: calendar.ctag,
    [`{${NS.caldav}}calendar-description`]: calendar.description,
    [`{${NS.caldav}}calendar-timezone`]:
      calendar.timeZone === null
        ? null
        : writeCalendarTimezone(calendar.timeZone, new Date().getUTCFullYear()),
    [`{${NS.apple}}calendar-color`]: calendar.color,
    [`{${NS.apple}}calendar-order`]: String(calendar.sortOrder),
  };
  return textValue(values[key]);
};

/** An event's own values, by property; its Schedule-Tag is a digest, worked out only when asked. */
const eventValue = (
  resource: Extract<Resource, { kind: "calendarObject" }>,
  key: string
): XmlNode[] | null => {
  const { body } = resource;
  if (key === `{${NS.caldav}}schedule-tag`) {
    return textValue(body && scheduleTagOf(body.events));
  }
  const values: Record<string, string | undefined> = {
    [`{${NS.dav}}getetag`]: resource.member.etag,
    [`{${NS.dav}}getcontenttype`]: ICALENDAR_TYPE,
    [`{${NS.caldav}}calendar-data`]: body?.ics,
  };
  return textValue(values[key]);
};

/** One request's view of the Account: the books and the me-card, each read once and when asked. */
class Session {
  readonly #call: DavCall;
  readonly caller: DavCaller;
  #books: Promise<DavBooks> | undefined;
  #calendars: Promise<DavCalendars> | undefined;
  #meCard: Promise<DavMeCard> | undefined;
  #addresses: Promise<string[]> | undefined;

  constructor(caller: DavCaller, call: DavCall) {
    this.caller = caller;
    this.#call = call;
  }

  call<R extends DavResult>(op: DavRequest): Promise<R | DavRefusal> {
    return this.#call(op) as Promise<R | DavRefusal>;
  }

  async #readBooks(): Promise<DavBooks> {
    const read = await this.call<DavBooks>({ op: "books" });
    if (isRefusal(read)) {
      throw new Error(`dav books refused: ${read.description}`);
    }
    return read;
  }

  async #readCalendars(): Promise<DavCalendars> {
    const read = await this.call<DavCalendars>({ op: "calendars" });
    if (isRefusal(read)) {
      throw new Error(`dav calendars refused: ${read.description}`);
    }
    return read;
  }

  async calendars(): Promise<DavCalendars> {
    this.#calendars ??= this.#readCalendars();
    return await this.#calendars;
  }

  async #readMeCard(): Promise<DavMeCard> {
    const read = await this.call<DavMeCard>({ op: "meCard" });
    return isRefusal(read) ? { card: null } : read;
  }

  async books(): Promise<DavBooks> {
    this.#books ??= this.#readBooks();
    return await this.#books;
  }

  async meCard(): Promise<DavMeCard> {
    this.#meCard ??= this.#readMeCard();
    return await this.#meCard;
  }

  async #readAddresses(): Promise<string[]> {
    const read = await this.call<DavCalendarUserAddresses>({
      op: "calendarUserAddresses",
    });
    return isRefusal(read) ? [] : read.addresses;
  }

  /** The principal's calendar user addresses, read once and when asked. */
  async addresses(): Promise<string[]> {
    this.#addresses ??= this.#readAddresses();
    return await this.#addresses;
  }

  href(target: Target): string {
    return hrefOf(target, this.caller.accountId);
  }

  bookResource(book: DavBook, position: DavSyncPosition): Resource {
    return {
      book,
      href: this.href({ bookId: book.id, kind: "addressbook" }),
      kind: "addressbook",
      position,
    };
  }

  memberResource(bookId: string, member: DavMember, vcard?: string): Resource {
    return {
      href: this.href({ bookId, kind: "addressObject", name: member.name }),
      kind: "addressObject",
      member,
      ...(vcard === undefined ? {} : { vcard }),
    };
  }

  calendarResource(
    calendar: DavCalendar,
    position: DavCalendarPosition
  ): Resource {
    return {
      calendar,
      href: this.href({ calendarId: calendar.id, kind: "calendar" }),
      kind: "calendar",
      position,
    };
  }

  eventResource(
    calendarId: string,
    member: DavMember,
    body?: EventBody
  ): Resource {
    return {
      href: this.href({
        calendarId,
        kind: "calendarObject",
        name: member.name,
      }),
      kind: "calendarObject",
      member,
      ...(body === undefined ? {} : { body }),
    };
  }

  /** The resource at `target` with what its properties need; null when it does not exist. */
  async load(target: Target, version: VcardVersion): Promise<Resource | null> {
    switch (target.kind) {
      case "calendar": {
        const { calendars, position } = await this.calendars();
        const calendar = calendars.find((c) => c.id === target.calendarId);
        return calendar ? this.calendarResource(calendar, position) : null;
      }
      case "calendarObject": {
        return await this.#loadEvent(target.calendarId, target.name);
      }
      case "addressbook": {
        const { books, position } = await this.books();
        const book = books.find((b) => b.id === target.bookId);
        return book ? this.bookResource(book, position) : null;
      }
      case "addressObject": {
        return await this.#loadCard(target.bookId, target.name, version);
      }
      default: {
        return { href: this.href(target), kind: target.kind };
      }
    }
  }

  async #loadEvent(calendarId: string, name: string): Promise<Resource | null> {
    const got = await this.call<DavCalendarGet>({
      calendarId,
      name,
      op: "calendarGet",
    });
    if (isRefusal(got) || "missing" in got) {
      return null;
    }
    return this.eventResource(calendarId, got, {
      events: got.events,
      ics: writeCalendarObject(got.events),
    });
  }

  async #loadCard(
    bookId: string,
    name: string,
    version: VcardVersion
  ): Promise<Resource | null> {
    const got = await this.call<DavGet>({ bookId, name, op: "get" });
    if (isRefusal(got) || "missing" in got) {
      return null;
    }
    return this.memberResource(bookId, got, vcardOf(got.card as Card, version));
  }

  /**
   * The vCards of `names` in the book, read by multiget until none is left; a name the book no
   * longer holds is missing from the map.
   */
  async bodies(
    bookId: string,
    names: readonly string[],
    version: VcardVersion
  ): Promise<Map<string, { member: DavMember; vcard: string }>> {
    const out = new Map<string, { member: DavMember; vcard: string }>();
    let pending = [...names];
    while (pending.length > 0) {
      // oxlint-disable-next-line no-await-in-loop -- each call reads what the last one left
      const got = await this.call<DavMultiget>({
        bookId,
        names: pending,
        op: "multiget",
      });
      if (isRefusal(got)) {
        break;
      }
      for (const { card, etag, name } of got.cards) {
        out.set(name, {
          member: { etag, name },
          vcard: vcardOf(card as Card, version),
        });
      }
      pending = got.rest;
    }
    return out;
  }

  /**
   * The iCalendar of `names` in the Calendar, read by multiget until none is left; a name the
   * Calendar no longer holds is missing from the map.
   */
  async events(
    calendarId: string,
    names: readonly string[]
  ): Promise<Map<string, { member: DavMember; body: EventBody }>> {
    const out = new Map<string, { member: DavMember; body: EventBody }>();
    let pending = [...names];
    while (pending.length > 0) {
      // oxlint-disable-next-line no-await-in-loop -- each call reads what the last one left
      const got = await this.call<DavCalendarMultiget>({
        calendarId,
        names: pending,
        op: "calendarMultiget",
      });
      if (isRefusal(got)) {
        break;
      }
      for (const { etag, events, name } of got.objects) {
        out.set(name, {
          body: { events, ics: writeCalendarObject(events) },
          member: { etag, name },
        });
      }
      pending = got.rest;
    }
    return out;
  }

  /** A property's value on the resource, or null for a 404 in the propstat. */
  async value(resource: Resource, name: Name): Promise<XmlNode[] | null> {
    const spec = propertyOf(resource.kind, name);
    if (!spec || spec.answer === "notFound") {
      return null;
    }
    if (spec.answer === "empty") {
      return [];
    }
    const key = `{${name.ns}}${name.name}`;
    const computed = COMPUTED.get(key);
    return computed
      ? await computed(this, resource)
      : this.ownValue(resource, key);
  }

  /** The values a resource holds itself: names, tags and bodies. */
  ownValue(resource: Resource, key: string): XmlNode[] | null {
    if (resource.kind === "addressbook") {
      const { book } = resource;
      const values: Record<string, string | null> = {
        [`{${NS.dav}}displayname`]: book.name,
        [`{${NS.dav}}sync-token`]: syncToken(resource.href, resource.position),
        [`{${NS.cs}}getctag`]: book.ctag,
        [`{${NS.carddav}}addressbook-description`]: book.description,
      };
      return textValue(values[key]);
    }
    if (resource.kind === "addressObject") {
      const values: Record<string, string | undefined> = {
        [`{${NS.dav}}getetag`]: resource.member.etag,
        [`{${NS.dav}}getcontenttype`]: VCARD_TYPE,
        [`{${NS.carddav}}address-data`]: resource.vcard,
      };
      return textValue(values[key]);
    }
    if (resource.kind === "calendar") {
      return calendarValue(resource, key);
    }
    if (resource.kind === "calendarObject") {
      return eventValue(resource, key);
    }
    if (resource.kind === "principal" && key === `{${NS.dav}}displayname`) {
      return [this.caller.displayName];
    }
    // `getlastmodified` has no source: 404.
    return null;
  }

  /** The properties a selection asks of a resource, each with its value or its 404. */
  async props(
    resource: Resource,
    selection: PropSelection
  ): Promise<PropResult[]> {
    const specs = PROPERTIES[resource.kind];
    if (selection.kind === "propname") {
      return specs.map((spec) => ({ prop: element(spec), status: 200 }));
    }
    const names =
      selection.kind === "prop"
        ? selection.props
        : [...specs.filter((s) => s.allprop), ...selection.include];
    const out: PropResult[] = [];
    for (const name of names) {
      // oxlint-disable-next-line no-await-in-loop -- at most the me-card reads the Account, once
      const value = await this.value(resource, name);
      if (value !== null) {
        out.push({ prop: element(name, value), status: 200 });
      } else if (
        selection.kind === "prop" ||
        !specs.some((s) => s.name === name.name && s.ns === name.ns)
      ) {
        out.push({ prop: element(name), status: 404 });
      }
    }
    return out;
  }

  async response(
    resource: Resource,
    selection: PropSelection
  ): Promise<DavResponse> {
    return {
      href: resource.href,
      props: await this.props(resource, selection),
    };
  }
}

/** Whether a selection asks for the vCard, which a listing then reads by multiget. */
const wantsBody = (selection: PropSelection): boolean =>
  selection.kind === "prop" &&
  selection.props.some((p) => p.ns === NS.carddav && p.name === "address-data");

/** Whether a selection asks for the iCalendar or the Schedule-Tag, which a listing then reads by multiget. */
const wantsEvents = (selection: PropSelection): boolean =>
  selection.kind === "prop" &&
  selection.props.some(
    (p) =>
      p.ns === NS.caldav &&
      (p.name === "calendar-data" || p.name === "schedule-tag")
  );

const multistatus = (
  responses: readonly DavResponse[],
  token?: string,
  headers: Record<string, string> = {}
): Response => xmlResponse(writeMultistatus(responses, token), 207, headers);

/** Responses for members a listing or a sync named, with their vCards read when asked for. */
const memberResponses = async (
  session: Session,
  bookId: string,
  members: readonly DavMember[],
  selection: PropSelection,
  version: VcardVersion
): Promise<DavResponse[]> => {
  const bodies = wantsBody(selection)
    ? await session.bodies(
        bookId,
        members.map((m) => m.name),
        version
      )
    : null;
  return await Promise.all(
    members.map((member) => {
      const body = bodies?.get(member.name);
      const resource = session.memberResource(
        bookId,
        body?.member ?? member,
        body?.vcard
      );
      return bodies !== null && body === undefined
        ? { href: resource.href, status: 404 as const }
        : session.response(resource, selection);
    })
  );
};

/** The members of a book with their properties, a page of the Account's listing at a time. */
const bookMembers = async (
  session: Session,
  bookId: string,
  selection: PropSelection
): Promise<DavResponse[]> => {
  const out: DavResponse[] = [];
  let after: number | undefined;
  for (;;) {
    // oxlint-disable-next-line no-await-in-loop -- a page at a time, each after the last
    const page = await session.call<DavMembers>({
      bookId,
      op: "members",
      ...(after === undefined ? {} : { after }),
    });
    if (isRefusal(page)) {
      return out;
    }
    // oxlint-disable-next-line no-await-in-loop -- the page's bodies, before the next page
    const responses = await memberResponses(
      session,
      bookId,
      page.members,
      selection,
      "3.0"
    );
    out.push(...responses);
    if (page.after === null) {
      return out;
    }
    ({ after } = page);
  }
};

/** Responses for events a listing or a sync named, with their iCalendar read when asked for. */
const eventResponses = async (
  session: Session,
  calendarId: string,
  members: readonly DavMember[],
  selection: PropSelection
): Promise<DavResponse[]> => {
  const bodies = wantsEvents(selection)
    ? await session.events(
        calendarId,
        members.map((m) => m.name)
      )
    : null;
  return await Promise.all(
    members.map((member) => {
      const body = bodies?.get(member.name);
      const resource = session.eventResource(
        calendarId,
        body?.member ?? member,
        body?.body
      );
      return bodies !== null && body === undefined
        ? { href: resource.href, status: 404 as const }
        : session.response(resource, selection);
    })
  );
};

/** The members of a Calendar with their properties, a page of the Account's listing at a time. */
const calendarMembers = async (
  session: Session,
  calendarId: string,
  selection: PropSelection
): Promise<DavResponse[]> => {
  const out: DavResponse[] = [];
  let after: DavCursor | undefined;
  for (;;) {
    // oxlint-disable-next-line no-await-in-loop -- a page at a time, each after the last
    const page = await session.call<DavCalendarMembers>({
      calendarId,
      op: "calendarMembers",
      ...(after === undefined ? {} : { after }),
    });
    if (isRefusal(page)) {
      return out;
    }
    // oxlint-disable-next-line no-await-in-loop -- the page's bodies, before the next page
    const responses = await eventResponses(
      session,
      calendarId,
      page.members,
      selection
    );
    out.push(...responses);
    if (page.after === null) {
      return out;
    }
    ({ after } = page);
  }
};

/** A PROPFIND's Depth: 0 or 1, infinity only on a card or an event, or the answer refusing it. */
const depthOf = (request: Request, target: Target): "0" | "1" | Response => {
  const depth = (request.headers.get("depth") ?? "infinity").toLowerCase();
  if (depth === "0" || depth === "1") {
    return depth;
  }
  if (depth !== "infinity") {
    return plain(400, "Depth must be 0, 1 or infinity");
  }
  return target.kind === "addressObject" || target.kind === "calendarObject"
    ? "0"
    : xmlResponse(
        writeDavError({ name: "propfind-finite-depth", ns: NS.dav }),
        403,
        { DAV: DAV_HEADER }
      );
};

/**
 * A collection's members at Depth 1: the home's books, default first, a book's cards, the home's
 * Calendars then its scheduling Inbox and Outbox, or a Calendar's events.
 */
const membersOf = async (
  session: Session,
  resource: Resource,
  selection: PropSelection
): Promise<DavResponse[]> => {
  if (resource.kind === "addressbook") {
    return await bookMembers(session, resource.book.id, selection);
  }
  if (resource.kind === "calendar") {
    return await calendarMembers(session, resource.calendar.id, selection);
  }
  if (resource.kind === "calendarHome") {
    const { calendars, position } = await session.calendars();
    const boxes = (["scheduleInbox", "scheduleOutbox"] as const).map(
      (kind): Resource => ({ href: session.href({ kind }), kind })
    );
    return await Promise.all(
      [
        ...calendars.map((calendar) =>
          session.calendarResource(calendar, position)
        ),
        ...boxes,
      ].map((member) => session.response(member, selection))
    );
  }
  if (resource.kind !== "addressbookHome") {
    return [];
  }
  const { books, position } = await session.books();
  return await Promise.all(
    books.map((book) =>
      session.response(session.bookResource(book, position), selection)
    )
  );
};

const propfind = async (
  request: Request,
  session: Session,
  target: Target
): Promise<Response> => {
  const depth = depthOf(request, target);
  if (depth instanceof Response) {
    return depth;
  }
  const body = await xmlBody(request);
  if (body instanceof Response) {
    return body;
  }
  const selection = readPropfind(body.root);
  if (selection.isErr()) {
    return bodyRefusal(selection.error);
  }
  const resource = await session.load(target, "3.0");
  if (!resource) {
    return notFound();
  }
  const own = await session.response(resource, selection.value);
  const members =
    depth === "1" ? await membersOf(session, resource, selection.value) : [];
  return multistatus([own, ...members], undefined, { DAV: DAV_HEADER });
};

/** The decoded path an href names, resolved against the request's URL; null when it is no URL. */
const pathOf = (href: string, base: string): string | null => {
  try {
    return decodeURIComponent(new URL(href, base).pathname);
  } catch {
    return null;
  }
};

/** The resource an href names in this Account; null for anything else. */
const hrefTarget = (
  href: string,
  base: string,
  accountId: string
): Target | null => {
  let pathname: string;
  try {
    ({ pathname } = new URL(href, base));
  } catch {
    return null;
  }
  return targetOf(pathname, accountId);
};

/** The card a multiget href or a me-card href names in this Account; null for anything else. */
const memberTarget = (
  href: string,
  base: string,
  accountId: string
): Extract<Target, { kind: "addressObject" }> | null => {
  const target = hrefTarget(href, base, accountId);
  return target?.kind === "addressObject" ? target : null;
};

type SyncRequest = Extract<ReportRequest, { kind: "sync-collection" }>;

/** A sync-collection's page of changes, as the Account answers it for a book or a Calendar. */
interface Synced<Position> {
  changed: DavMember[];
  removed: string[];
  position: Position;
  truncated: boolean;
}

/** How sync-collection reads one kind of collection: its tokens, its Account op and its hrefs. */
interface Syncing<Position> {
  href: string;
  positionOf: (token: string) => Position | null;
  tokenOf: (position: Position) => string;
  sync: (
    since: Position | null
  ) => Promise<Synced<Position> | { invalidToken: true } | DavRefusal>;
  responses: (changed: DavMember[]) => Promise<DavResponse[]>;
  memberHref: (name: string) => string;
}

/**
 * sync-collection (RFC 6578) on a book or a Calendar: the token read back (403 `valid-sync-token`
 * when it is not this collection's or no longer answerable), the changed members' responses, a 404
 * for each that left, and a 507 on the collection while more follow. A client `limit` below the
 * page is a 507 alone (§3.7).
 */
const syncReport = async <Position>(
  request: SyncRequest,
  syncing: Syncing<Position>
): Promise<Response> => {
  const since =
    request.syncToken === null ? null : syncing.positionOf(request.syncToken);
  const invalidToken = condition(403, { name: "valid-sync-token", ns: NS.dav });
  if (request.syncToken !== null && since === null) {
    return invalidToken;
  }
  const synced = await syncing.sync(since);
  if (isRefusal(synced)) {
    return notFound();
  }
  if ("invalidToken" in synced) {
    return invalidToken;
  }
  if (
    request.limit !== null &&
    synced.changed.length + synced.removed.length > request.limit
  ) {
    return condition(507, {
      name: "number-of-matches-within-limits",
      ns: NS.dav,
    });
  }
  const responses = [
    ...(await syncing.responses(synced.changed)),
    ...synced.removed.map((name): DavResponse => ({
      href: syncing.memberHref(name),
      status: 404,
    })),
    ...(synced.truncated ? [truncatedResponse(syncing.href)] : []),
  ];
  return multistatus(responses, syncing.tokenOf(synced.position));
};

const syncCollection = (
  session: Session,
  book: Extract<Resource, { kind: "addressbook" }>,
  request: SyncRequest
): Promise<Response> => {
  const bookId = book.book.id;
  return syncReport(request, {
    href: book.href,
    memberHref: (name) => session.href({ bookId, kind: "addressObject", name }),
    positionOf: (token) => positionOf(token, book.href),
    responses: (changed) =>
      memberResponses(
        session,
        bookId,
        changed,
        request.props,
        request.vcardVersion
      ),
    sync: (since) => session.call<DavSync>({ bookId, op: "sync", since }),
    tokenOf: (position) => syncToken(book.href, position),
  });
};

const multiget = async (
  session: Session,
  book: Extract<Resource, { kind: "addressbook" }>,
  request: Extract<ReportRequest, { hrefs: readonly string[] }>,
  base: string
): Promise<Response> => {
  const named = new Set<string>();
  const responses: DavResponse[] = [];
  for (const href of request.hrefs) {
    const target = memberTarget(href, base, session.caller.accountId);
    if (target?.bookId === book.book.id) {
      named.add(target.name);
    } else {
      responses.push({ href: pathOf(href, base) ?? href, status: 404 });
    }
  }
  const bodies = await session.bodies(
    book.book.id,
    [...named],
    request.vcardVersion
  );
  const found = await Promise.all(
    [...named].map((name) => {
      const body = bodies.get(name);
      return body
        ? session.response(
            session.memberResource(book.book.id, body.member, body.vcard),
            request.props
          )
        : {
            href: session.href({
              bookId: book.book.id,
              kind: "addressObject",
              name,
            }),
            status: 404 as const,
          };
    })
  );
  return multistatus([...responses, ...found]);
};

/** The book's members that pass the query's filter, at most `limit` and whether more pass. */
const matching = async (
  session: Session,
  bookId: string,
  request: Extract<ReportRequest, { kind: "addressbook-query" }>,
  limit: number
): Promise<{ matched: Resource[]; truncated: boolean }> => {
  const matched: Resource[] = [];
  let after: number | undefined;
  for (;;) {
    // oxlint-disable-next-line no-await-in-loop -- a page at a time, each after the last
    const page = await session.call<DavMembers>({
      bookId,
      op: "members",
      ...(after === undefined ? {} : { after }),
    });
    if (isRefusal(page)) {
      return { matched, truncated: false };
    }
    // oxlint-disable-next-line no-await-in-loop -- the page's bodies, before the next page
    const bodies = await session.bodies(
      bookId,
      page.members.map((m) => m.name),
      request.vcardVersion
    );
    const passed = [...bodies.values()].filter(({ vcard }) =>
      matchesFilter(vcard, request.test, request.propFilters)
    );
    for (const { member, vcard } of passed) {
      if (matched.length === limit) {
        return { matched, truncated: true };
      }
      matched.push(session.memberResource(bookId, member, vcard));
    }
    if (page.after === null) {
      return { matched, truncated: false };
    }
    ({ after } = page);
  }
};

/**
 * addressbook-query: the book's members a page at a time, their vCards read and filtered here, at
 * most the client's limit or a page of matches; past it the book's own response is 507.
 */
const query = async (
  session: Session,
  book: Extract<Resource, { kind: "addressbook" }>,
  request: Extract<ReportRequest, { kind: "addressbook-query" }>,
  pageSize: number
): Promise<Response> => {
  const limit = Math.min(request.limit ?? pageSize, pageSize);
  const { matched, truncated } = await matching(
    session,
    book.book.id,
    request,
    limit
  );
  const responses = await Promise.all(
    matched.map((resource) => session.response(resource, request.props))
  );
  const over: DavResponse[] = truncated
    ? [
        {
          error: { name: "number-of-matches-within-limits", ns: NS.dav },
          href: book.href,
          status: 507,
        },
      ]
    : [];
  return multistatus([...responses, ...over]);
};

type CalendarResource = Extract<Resource, { kind: "calendar" }>;

const calendarSync = (
  session: Session,
  calendar: CalendarResource,
  request: SyncRequest
): Promise<Response> => {
  const calendarId = calendar.calendar.id;
  return syncReport(request, {
    href: calendar.href,
    memberHref: (name) =>
      session.href({ calendarId, kind: "calendarObject", name }),
    positionOf: (token) => calendarPositionOf(token, calendar.href),
    responses: (changed) =>
      eventResponses(session, calendarId, changed, request.props),
    sync: (since) =>
      session.call<DavCalendarSync>({ calendarId, op: "calendarSync", since }),
    tokenOf: (position) => calendarSyncToken(calendar.href, position),
  });
};

const calendarMultiget = async (
  session: Session,
  calendar: CalendarResource,
  request: Extract<ReportRequest, { hrefs: readonly string[] }>,
  base: string
): Promise<Response> => {
  const calendarId = calendar.calendar.id;
  const named = new Set<string>();
  const responses: DavResponse[] = [];
  for (const href of request.hrefs) {
    const target = hrefTarget(href, base, session.caller.accountId);
    if (target?.kind === "calendarObject" && target.calendarId === calendarId) {
      named.add(target.name);
    } else {
      responses.push({ href: pathOf(href, base) ?? href, status: 404 });
    }
  }
  const bodies = await session.events(calendarId, [...named]);
  const found = await Promise.all(
    [...named].map((name) => {
      const body = bodies.get(name);
      return body
        ? session.response(
            session.eventResource(calendarId, body.member, body.body),
            request.props
          )
        : {
            href: session.href({ calendarId, kind: "calendarObject", name }),
            status: 404 as const,
          };
    })
  );
  return multistatus([...responses, ...found]);
};

/** Every member of a Calendar, a page of the Account's listing at a time. */
const allEvents = async (
  session: Session,
  calendarId: string
): Promise<{ members: DavMember[]; truncated: boolean }> => {
  const members: DavMember[] = [];
  let after: DavCursor | undefined;
  for (;;) {
    // oxlint-disable-next-line no-await-in-loop -- a page at a time, each after the last
    const page = await session.call<DavCalendarMembers>({
      calendarId,
      op: "calendarMembers",
      ...(after === undefined ? {} : { after }),
    });
    if (isRefusal(page)) {
      return { members, truncated: false };
    }
    members.push(...page.members);
    if (page.after === null) {
      return { members, truncated: false };
    }
    ({ after } = page);
  }
};

/**
 * calendar-query (RFC 4791 §7.8): a VEVENT time range from the Account, which expands each event
 * as CalendarEvent/query does, or else the Calendar's members; prop-filters tested here on the
 * iCalendar each resource is served as. At most a page of matches; past it, or past the
 * expansion's limits, the Calendar's own response is 507.
 */
/**
 * The members that meet `propFilters`, as resources, read with their iCalendar when the filters
 * or the properties asked for need it.
 */
const matchingEvents = async (
  session: Session,
  calendarId: string,
  members: DavMember[],
  propFilters: readonly CalendarPropFilter[],
  props: PropSelection
): Promise<Resource[]> => {
  if (propFilters.length === 0 && !wantsEvents(props)) {
    return members.map((member) => session.eventResource(calendarId, member));
  }
  const bodies = await session.events(
    calendarId,
    members.map((m) => m.name)
  );
  return members.flatMap((member) => {
    const body = bodies.get(member.name);
    return body && meetsPropFilters(body.body.ics, propFilters)
      ? [session.eventResource(calendarId, body.member, body.body)]
      : [];
  });
};

const calendarQuery = async (
  session: Session,
  calendar: CalendarResource,
  request: Extract<ReportRequest, { kind: "calendar-query" }>,
  pageSize: number
): Promise<Response> => {
  const filter = eventFilterOf(request.filter);
  if ("unsupported" in filter) {
    return condition(403, { name: "supported-filter", ns: NS.caldav });
  }
  if ("none" in filter) {
    return multistatus([]);
  }
  const calendarId = calendar.calendar.id;
  const ranged = filter.after !== null || filter.before !== null;
  const found = ranged
    ? await session.call<DavCalendarQuery>({
        after: filter.after,
        before: filter.before,
        calendarId,
        op: "calendarQuery",
      })
    : await allEvents(session, calendarId);
  if (isRefusal(found)) {
    return notFound();
  }
  const matched = await matchingEvents(
    session,
    calendarId,
    found.members,
    filter.propFilters,
    request.props
  );
  const page = matched.slice(0, pageSize);
  const responses = await Promise.all(
    page.map((resource) => session.response(resource, request.props))
  );
  const over: DavResponse[] =
    found.truncated || matched.length > page.length
      ? [
          {
            error: { name: "number-of-matches-within-limits", ns: NS.dav },
            href: calendar.href,
            status: 507,
          },
        ]
      : [];
  return multistatus([...responses, ...over]);
};

/**
 * free-busy-query (RFC 4791 §7.10): the owner's busy time in the window as one VFREEBUSY, from
 * Principal/getAvailability's periods (ADR 0061), the same on a Calendar and on the calendar home.
 */
const freeBusyQuery = async (
  session: Session,
  request: Extract<ReportRequest, { kind: "free-busy-query" }>
): Promise<Response> => {
  const { end, start } = request.timeRange;
  if (start === null || end === null) {
    return plain(400, "free-busy-query needs a time-range with start and end");
  }
  const window = { after: Date.parse(start), before: Date.parse(end) };
  const busy = await session.call<DavFreeBusy>({ ...window, op: "freeBusy" });
  if (isRefusal(busy)) {
    return condition(403, { name: "max-date-time", ns: NS.caldav });
  }
  return new Response(writeFreeBusy(window, busy, Date.now()), {
    headers: { "content-type": ICALENDAR_TYPE },
    status: 200,
  });
};

/**
 * DAV:expand-property (RFC 3253 §3.8): each property's value, with every `DAV:href` in it replaced
 * by a response for the resource it names, holding the nested properties.
 */
/**
 * One node of an expanded value: a `DAV:href` becomes the response of the resource it names,
 * holding `properties` (404 when it names none here); anything else stays as it is.
 */
const expandNode = async (
  session: Session,
  node: XmlNode,
  properties: readonly ExpandProperty[],
  base: string
): Promise<XmlNode> => {
  if (typeof node === "string" || !isName(node, NS.dav, "href")) {
    return node;
  }
  const text = node.children.join("");
  const path = pathOf(text, base) ?? text;
  const target = targetOf(
    new URL(text, base).pathname,
    session.caller.accountId
  );
  const named = target ? await session.load(target, "3.0") : null;
  // oxlint-disable-next-line no-use-before-define -- expand and expandNode recurse into each other
  const props = named ? await expand(session, named, properties, base) : null;
  return responseElement(
    named && props ? { href: named.href, props } : { href: path, status: 404 }
  );
};

const expand = async (
  session: Session,
  resource: Resource,
  properties: readonly ExpandProperty[],
  base: string
): Promise<PropResult[]> => {
  const out: PropResult[] = [];
  for (const p of properties) {
    // oxlint-disable-next-line no-await-in-loop -- each value may read the Account once
    const value = await session.value(resource, p);
    if (value === null) {
      out.push({ prop: element(p), status: 404 });
      continue;
    }
    if (p.properties.length === 0) {
      out.push({ prop: element(p, value), status: 200 });
      continue;
    }
    // oxlint-disable-next-line no-await-in-loop -- each property's hrefs, in turn
    const expanded = await Promise.all(
      value.map((node) => expandNode(session, node, p.properties, base))
    );
    out.push({ prop: element(p, expanded), status: 200 });
  }
  return out;
};

/** A REPORT's body as the report it asks for, or the answer refusing it. */
const reportOf = async (
  request: Request
): Promise<ReportRequest | Response> => {
  const body = await xmlBody(request);
  if (body instanceof Response) {
    return body;
  }
  if (body.root === null) {
    return plain(400, "REPORT needs a body");
  }
  const read = readReport(body.root);
  return read.isErr() ? bodyRefusal(read.error) : read.value;
};

type CollectionReport = Exclude<ReportRequest, { kind: "expand-property" }>;

const unsupportedReport = (): Response =>
  condition(403, { name: "supported-report", ns: NS.dav });

/** A report on a Calendar (RFC 4791 §7, RFC 6578). */
const calendarReport = async (
  request: Request,
  session: Session,
  calendar: CalendarResource,
  asked: CollectionReport,
  pageSize: number
): Promise<Response> => {
  switch (asked.kind) {
    case "sync-collection": {
      return await calendarSync(session, calendar, asked);
    }
    case "calendar-multiget": {
      return await calendarMultiget(session, calendar, asked, request.url);
    }
    case "calendar-query": {
      return await calendarQuery(session, calendar, asked, pageSize);
    }
    case "free-busy-query": {
      return await freeBusyQuery(session, asked);
    }
    default: {
      return unsupportedReport();
    }
  }
};

/** A report on an Address book (RFC 6352 §8, RFC 6578). */
const bookReport = async (
  request: Request,
  session: Session,
  book: Extract<Resource, { kind: "addressbook" }>,
  asked: CollectionReport,
  pageSize: number
): Promise<Response> => {
  switch (asked.kind) {
    case "sync-collection": {
      return await syncCollection(session, book, asked);
    }
    case "addressbook-multiget": {
      return await multiget(session, book, asked, request.url);
    }
    case "addressbook-query": {
      return await query(session, book, asked, pageSize);
    }
    default: {
      return unsupportedReport();
    }
  }
};

const runReport = async (
  request: Request,
  session: Session,
  target: Target,
  pageSize: number
): Promise<Response> => {
  const asked = await reportOf(request);
  if (asked instanceof Response) {
    return asked;
  }
  const resource = await session.load(target, "3.0");
  if (!resource) {
    return notFound();
  }
  if (asked.kind === "expand-property") {
    return multistatus([
      {
        href: resource.href,
        props: await expand(session, resource, asked.properties, request.url),
      },
    ]);
  }
  switch (resource.kind) {
    case "calendar": {
      return await calendarReport(request, session, resource, asked, pageSize);
    }
    case "addressbook": {
      return await bookReport(request, session, resource, asked, pageSize);
    }
    case "calendarHome": {
      return asked.kind === "free-busy-query"
        ? await freeBusyQuery(session, asked)
        : unsupportedReport();
    }
    default: {
      return unsupportedReport();
    }
  }
};

/**
 * What one PROPPATCH operation changes: a book's name or description, the principal's me-card,
 * or the status it is refused with (409 for a me-card naming no card here, 403 for the rest).
 */
type Patch =
  | { name: string }
  | { description: string | null }
  | { color: string | null }
  | { sortOrder: number }
  | { timeZone: string | null }
  | { meCard: { bookId: string; name: string } | null }
  | { status: 403 | 409; error?: Name };

/** The me-card a PROPPATCH sets: the card its href names here, or 409. */
const meCardPatch = (
  op: PropPatchOperation,
  base: string,
  accountId: string
): Patch => {
  if (op.kind === "remove") {
    return { meCard: null };
  }
  const href = op.prop.children.find(
    (c): c is XmlElement => typeof c !== "string" && isName(c, NS.dav, "href")
  );
  const card = href ? memberTarget(textOf(href).trim(), base, accountId) : null;
  return card
    ? { meCard: { bookId: card.bookId, name: card.name } }
    : { status: 409 };
};

/** A book's name, which may be set but not removed, or its description. */
const bookPatch = (op: PropPatchOperation, name: Name): Patch | null => {
  if (isName(name, NS.dav, "displayname") && op.kind === "set") {
    return { name: textOf(op.prop) };
  }
  if (isName(name, NS.carddav, "addressbook-description")) {
    return { description: op.kind === "set" ? textOf(op.prop) : null };
  }
  return null;
};

/** Apple's `#RRGGBBAA` as the `#RRGGBB` a Calendar's color holds; null for no color. */
const colorOf = (text: string): string | null => {
  const color = /^#[\da-f]{8}$/iu.test(text) ? text.slice(0, 7) : text;
  return isColor(color) ? color : null;
};

/** A Calendar's color, Apple's `#RRGGBBAA` stored without its alpha; 409 for no color. */
const colorPatch = (op: PropPatchOperation): Patch => {
  if (op.kind === "remove") {
    return { color: null };
  }
  const color = colorOf(textOf(op.prop).trim());
  return color === null ? { status: 409 } : { color };
};

/** A Calendar's order, digits only; removing it sets 0. */
const orderPatch = (op: PropPatchOperation): Patch => {
  if (op.kind === "remove") {
    return { sortOrder: 0 };
  }
  const text = textOf(op.prop).trim();
  return /^\d{1,9}$/u.test(text)
    ? { sortOrder: Number(text) }
    : { status: 409 };
};

/** A Calendar's time zone, the IANA TZID of the one VTIMEZONE sent; 409 for any other. */
const timeZonePatch = (op: PropPatchOperation): Patch => {
  if (op.kind === "remove") {
    return { timeZone: null };
  }
  const zone = readCalendarTimezone(textOf(op.prop).trim());
  return zone === null ? { status: 409 } : { timeZone: zone };
};

/**
 * What a PROPPATCH may change of a Calendar, by property: its name, which may be set but not
 * removed, description, color, order and time zone, as Calendar/set takes them.
 */
const CALENDAR_PATCHES: ReadonlyMap<
  string,
  (op: PropPatchOperation) => Patch | null
> = new Map<string, (op: PropPatchOperation) => Patch | null>([
  [
    `{${NS.dav}}displayname`,
    (op: PropPatchOperation) =>
      op.kind === "set" ? { name: textOf(op.prop) } : null,
  ],
  [
    `{${NS.caldav}}calendar-description`,
    (op: PropPatchOperation) => ({
      description: op.kind === "set" ? textOf(op.prop) : null,
    }),
  ],
  [`{${NS.apple}}calendar-color`, colorPatch],
  [`{${NS.apple}}calendar-order`, orderPatch],
  [`{${NS.caldav}}calendar-timezone`, timeZonePatch],
]);

const calendarPatch = (op: PropPatchOperation, name: Name): Patch | null =>
  CALENDAR_PATCHES.get(clark(name))?.(op) ?? null;

const patchOf = (
  resource: Resource,
  op: PropPatchOperation,
  base: string,
  accountId: string
): Patch => {
  const name = op.kind === "set" ? op.prop : op.name;
  const patches: Partial<Record<ResourceKind, typeof bookPatch>> = {
    addressbook: bookPatch,
    calendar: calendarPatch,
  };
  const patch = patches[resource.kind]?.(op, name) ?? null;
  if (patch) {
    return patch;
  }
  if (
    (resource.kind === "principal" || resource.kind === "addressbookHome") &&
    isName(name, NS.cs, "me-card")
  ) {
    return meCardPatch(op, base, accountId);
  }
  return propertyOf(resource.kind, name)
    ? {
        error: { name: "cannot-modify-protected-property", ns: NS.dav },
        status: 403,
      }
    : { status: 403 };
};

/** A PROPPATCH body's operations, or the answer refusing it. */
const proppatchOf = async (
  request: Request
): Promise<readonly PropPatchOperation[] | Response> => {
  const body = await xmlBody(request);
  if (body instanceof Response) {
    return body;
  }
  const operations = readProppatch(body.root);
  return operations.isErr() ? bodyRefusal(operations.error) : operations.value;
};

/** The fields a PROPPATCH changes of a book or a Calendar. */
interface Fields {
  name?: string;
  description?: string | null;
  color?: string | null;
  sortOrder?: number;
  timeZone?: string | null;
}

/** Each operation's patch or refusal, the book's fields and the me-card gathered to write at once. */
const checkPatches = (
  resource: Resource,
  operations: readonly PropPatchOperation[],
  base: string,
  accountId: string
) => {
  const book: Fields = {};
  let meCard: { bookId: string; name: string } | null | undefined;
  const results: PropResult[] = [];
  for (const op of operations) {
    const patch = patchOf(resource, op, base, accountId);
    const prop = element(op.kind === "set" ? op.prop : op.name);
    if ("status" in patch) {
      results.push({ prop, ...patch });
    } else if ("meCard" in patch) {
      ({ meCard } = patch);
      results.push({ prop, status: 200 });
    } else {
      Object.assign(book, patch);
      results.push({ prop, status: 200 });
    }
  }
  return { book, meCard, results };
};

/** Writes what a PROPPATCH checked: a collection's fields in one op, or the me-card. */
const applyPatch = async (
  session: Session,
  resource: Resource,
  book: Fields,
  meCard: { bookId: string; name: string } | null | undefined
): Promise<DavResult> => {
  if (resource.kind === "calendar") {
    return await session.call({
      calendarId: resource.calendar.id,
      op: "setCalendar",
      ...book,
    });
  }
  if (resource.kind === "addressbook") {
    return await session.call({
      bookId: resource.book.id,
      op: "setBook",
      ...book,
    });
  }
  return meCard === undefined
    ? { set: true }
    : await session.call({ card: meCard, op: "setMeCard" });
};

const proppatch = async (
  request: Request,
  session: Session,
  target: Target
): Promise<Response> => {
  const operations = await proppatchOf(request);
  if (operations instanceof Response) {
    return operations;
  }
  const resource = await session.load(target, "3.0");
  if (!resource) {
    return notFound();
  }
  const { book, meCard, results } = checkPatches(
    resource,
    operations,
    request.url,
    session.caller.accountId
  );
  if (results.some((r) => r.status !== 200)) {
    // Nothing is applied when anything fails (RFC 4918 §9.2).
    return multistatus([
      {
        href: resource.href,
        props: results.map((r) =>
          r.status === 200 ? { prop: r.prop, status: 424 } : r
        ),
      },
    ]);
  }
  const applied = await applyPatch(session, resource, book, meCard);
  if (isRefusal(applied)) {
    const status = applied.refused === "notFound" ? 409 : 403;
    return multistatus([
      {
        href: resource.href,
        props: results.map((r) => ({ prop: r.prop, status })),
      },
    ]);
  }
  return multistatus([{ href: resource.href, props: results }]);
};

/** The If-Match and If-None-Match a PUT or DELETE carries, as the Account takes them. */
const conditionsOf = (request: Request) => {
  const ifMatch = request.headers.get("if-match")?.trim();
  const ifNoneMatch = request.headers.get("if-none-match")?.trim();
  return {
    ...(ifMatch ? { ifMatch } : {}),
    ...(ifNoneMatch === "*" ? { ifNoneMatch: true as const } : {}),
  };
};

/** An event write's conditions: `conditionsOf`'s, and If-Schedule-Tag-Match (RFC 6638 §8.3). */
const eventConditionsOf = (request: Request) => {
  const tag = request.headers.get("if-schedule-tag-match")?.trim();
  return {
    ...conditionsOf(request),
    ...(tag ? { ifScheduleTagMatch: tag } : {}),
  };
};

/** A Schedule-Tag header (RFC 6638 §8.3) when the write's result has one. */
const scheduleTagHeader = (result: {
  scheduleTag?: string;
}): Record<string, string> =>
  result.scheduleTag === undefined
    ? {}
    : { "schedule-tag": result.scheduleTag };

/** The conditions a protocol names for a body it cannot store and for one too large. */
interface DataConditions {
  invalid: Name;
  tooLarge: Name;
}

const CARD_CONDITIONS: DataConditions = {
  invalid: { name: "valid-address-data", ns: NS.carddav },
  tooLarge: { name: "max-resource-size", ns: NS.carddav },
};

const EVENT_CONDITIONS: DataConditions = {
  invalid: { name: "valid-calendar-data", ns: NS.caldav },
  tooLarge: { name: "max-resource-size", ns: NS.caldav },
};

/** A refusal of a card or event write, as its HTTP answer. */
const writeRefused = (
  refusal: DavRefusal,
  path: string,
  conditions: DataConditions
): Response => {
  switch (refusal.refused) {
    case "readOnly": {
      return needPrivileges(path, "write-content");
    }
    case "notFound":
    case "nameTaken": {
      return plain(409, refusal.description);
    }
    case "invalid": {
      return condition(403, conditions.invalid);
    }
    case "tooLarge": {
      return condition(403, conditions.tooLarge);
    }
    case "overQuota": {
      return condition(507, { name: "quota-not-exceeded", ns: NS.dav });
    }
    default: {
      return plain(403, refusal.description);
    }
  }
};

const VCARD_TYPES: ReadonlySet<string> = new Set([
  "text/vcard",
  "text/x-vcard",
]);

/** A PUT's card and the vCard version it was written in, or the answer refusing the body. */
const vcardBody = async (
  request: Request
): Promise<{ card: Card; version: VcardVersion } | Response> => {
  const type = request.headers
    .get("content-type")
    ?.split(";")[0]
    ?.trim()
    .toLowerCase();
  if (type !== undefined && type !== "" && !VCARD_TYPES.has(type)) {
    return condition(403, { name: "supported-address-data", ns: NS.carddav });
  }
  const bytes = await readBytes(request);
  if (bytes === null) {
    return condition(403, { name: "max-resource-size", ns: NS.carddav });
  }
  const invalid = condition(403, {
    name: "valid-address-data",
    ns: NS.carddav,
  });
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(
      bytes
    );
  } catch {
    return invalid;
  }
  const card = cardOf(text);
  if (card.isErr()) {
    return invalid;
  }
  const version = /^VERSION:\s*4\.0\s*$/imu.test(text) ? "4.0" : "3.0";
  return { card: card.value, version };
};

const put = async (
  request: Request,
  session: Session,
  target: Extract<Target, { kind: "addressObject" }>,
  path: string
): Promise<Response> => {
  const read = await vcardBody(request);
  if (read instanceof Response) {
    return read;
  }
  const result = await session.call<DavPut>({
    bookId: target.bookId,
    card: read.card as unknown as StoredCard,
    name: target.name,
    op: "put",
    version: read.version,
    ...conditionsOf(request),
  });
  if (isRefusal(result)) {
    return writeRefused(result, path, CARD_CONDITIONS);
  }
  if ("preconditionFailed" in result) {
    return plain(412, "Precondition Failed");
  }
  if ("uidConflict" in result) {
    return xmlResponse(
      writeXml(
        dav("error", [
          element({ name: "no-uid-conflict", ns: NS.carddav }, [
            hrefElement(
              session.href({ ...result.uidConflict, kind: "addressObject" })
            ),
          ]),
        ])
      ),
      409
    );
  }
  // The stored card is written anew on every read, so it is not these bytes: no ETag (ADR 0061).
  return new Response(null, { status: result.created ? 201 : 204 });
};

const remove = async (
  request: Request,
  session: Session,
  target: Extract<Target, { kind: "addressObject" }>,
  path: string
): Promise<Response> => {
  const result = await session.call<DavDelete>({
    bookId: target.bookId,
    name: target.name,
    op: "delete",
    ...conditionsOf(request),
  });
  if (isRefusal(result)) {
    return result.refused === "notFound"
      ? notFound()
      : writeRefused(result, path, CARD_CONDITIONS);
  }
  if ("preconditionFailed" in result) {
    return plain(412, "Precondition Failed");
  }
  return "missing" in result ? notFound() : new Response(null, { status: 204 });
};

const get = async (
  request: Request,
  session: Session,
  target: Extract<Target, { kind: "addressObject" }>
): Promise<Response> => {
  const version = acceptedVersion(request.headers.get("accept"));
  const resource = await session.load(target, version);
  if (resource?.kind !== "addressObject" || resource.vcard === undefined) {
    return notFound();
  }
  return new Response(resource.vcard, {
    headers: {
      "content-type":
        version === "4.0" ? `${VCARD_TYPE}; version=4.0` : VCARD_TYPE,
      etag: resource.member.etag,
    },
  });
};

/** The CalDAV precondition each refusal of a resource's iCalendar names (RFC 4791 §5.3.2.1). */
const PROBLEMS: Record<CalendarDataProblem, string> = {
  attachment: "valid-calendar-data",
  component: "supported-calendar-component",
  event: "valid-calendar-data",
  method: "valid-calendar-object-resource",
  syntax: "valid-calendar-data",
  timeZone: "valid-calendar-data",
  uid: "valid-calendar-object-resource",
};

const caldavCondition = (name: string): Response =>
  condition(403, { name, ns: NS.caldav });

/** An iCalendar body's text, or the answer refusing it: another type, too large, not UTF-8. */
const icsText = async (request: Request): Promise<string | Response> => {
  const type = request.headers
    .get("content-type")
    ?.split(";")[0]
    ?.trim()
    .toLowerCase();
  if (type !== undefined && type !== "" && type !== "text/calendar") {
    return caldavCondition("supported-calendar-data");
  }
  const bytes = await readBytes(request);
  if (bytes === null) {
    return caldavCondition("max-resource-size");
  }
  try {
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(
      bytes
    );
  } catch {
    return caldavCondition("valid-calendar-data");
  }
};

/** A PUT's events, as `readCalendarObject` reads its iCalendar, or the answer refusing the body. */
const icsBody = async (
  request: Request
): Promise<
  { events: JSCalendarEvent[]; forceSend: ForceSend[] } | Response
> => {
  const text = await icsText(request);
  if (text instanceof Response) {
    return text;
  }
  const read = readCalendarObject(text);
  return "error" in read ? caldavCondition(PROBLEMS[read.error.problem]) : read;
};

type EventTarget = Extract<Target, { kind: "calendarObject" }>;

const putEvent = async (
  request: Request,
  session: Session,
  target: EventTarget,
  path: string
): Promise<Response> => {
  const read = await icsBody(request);
  if (read instanceof Response) {
    return read;
  }
  const { events, forceSend } = read;
  const result = await session.call<DavCalendarPut>({
    calendarId: target.calendarId,
    events,
    name: target.name,
    op: "calendarPut",
    ...(forceSend.length > 0 ? { forceSend } : {}),
    ...eventConditionsOf(request),
  });
  if (isRefusal(result)) {
    return writeRefused(result, path, EVENT_CONDITIONS);
  }
  if ("preconditionFailed" in result) {
    return plain(412, "Precondition Failed");
  }
  if ("uidConflict" in result) {
    return xmlResponse(
      writeXml(
        dav("error", [
          element({ name: "no-uid-conflict", ns: NS.caldav }, [
            hrefElement(
              session.href({ ...result.uidConflict, kind: "calendarObject" })
            ),
          ]),
        ])
      ),
      409
    );
  }
  // The stored events are written anew on every read, so they are not these bytes: no ETag (ADR 0061).
  return new Response(null, {
    headers: scheduleTagHeader(result),
    status: result.created ? 201 : 204,
  });
};

const removeEvent = async (
  request: Request,
  session: Session,
  target: EventTarget,
  path: string
): Promise<Response> => {
  const result = await session.call<DavDelete>({
    calendarId: target.calendarId,
    name: target.name,
    op: "calendarDelete",
    ...eventConditionsOf(request),
  });
  if (isRefusal(result)) {
    return result.refused === "notFound"
      ? notFound()
      : writeRefused(result, path, EVENT_CONDITIONS);
  }
  if ("preconditionFailed" in result) {
    return plain(412, "Precondition Failed");
  }
  return "missing" in result ? notFound() : new Response(null, { status: 204 });
};

const getEvent = async (
  session: Session,
  target: EventTarget
): Promise<Response> => {
  const resource = await session.load(target, "3.0");
  if (resource?.kind !== "calendarObject" || resource.body === undefined) {
    return notFound();
  }
  const tag = scheduleTagOf(resource.body.events);
  return new Response(resource.body.ics, {
    headers: {
      "content-type": ICALENDAR_TYPE,
      etag: resource.member.etag,
      ...(tag === null ? {} : { "schedule-tag": tag }),
    },
  });
};

/** The Calendar a MOVE's Destination names for `target`, or the answer refusing it. */
const moveDestination = (
  request: Request,
  session: Session,
  target: EventTarget
): string | Response => {
  const header = request.headers.get("destination");
  if (header === null) {
    return plain(400, "MOVE needs a Destination");
  }
  let destination: Target | null;
  try {
    destination = targetOf(
      new URL(header, request.url).pathname,
      session.caller.accountId
    );
  } catch {
    return plain(400, "The Destination is not a URL");
  }
  if (
    destination?.kind !== "calendarObject" ||
    destination.name !== target.name ||
    destination.calendarId === target.calendarId
  ) {
    return plain(403, "An event moves to its own name in another Calendar");
  }
  return destination.calendarId;
};

/**
 * MOVE of an event to the same name in another Calendar of the home (RFC 4918 §9.9). The
 * Destination is read as a path, whatever its host; one that is not such an event is 403, and a
 * missing or malformed one 400.
 */
const moveEvent = async (
  request: Request,
  session: Session,
  target: EventTarget,
  path: string
): Promise<Response> => {
  const toCalendarId = moveDestination(request, session, target);
  if (toCalendarId instanceof Response) {
    return toCalendarId;
  }
  const result = await session.call<DavCalendarMove>({
    calendarId: target.calendarId,
    name: target.name,
    op: "calendarMove",
    overwrite: request.headers.get("overwrite")?.trim() !== "F",
    toCalendarId,
    ...eventConditionsOf(request),
  });
  if (isRefusal(result)) {
    return writeRefused(result, path, EVENT_CONDITIONS);
  }
  if ("missing" in result) {
    return notFound();
  }
  if ("preconditionFailed" in result) {
    return plain(412, "Precondition Failed");
  }
  if ("uidConflict" in result) {
    return plain(409, "The UID is another resource's");
  }
  return new Response(null, {
    headers: scheduleTagHeader(result),
    status: result.created ? 201 : 204,
  });
};

/** DELETE of a Calendar: its events go with it; the default is refused (ADR 0061). */
const removeCalendar = async (
  session: Session,
  calendarId: string,
  path: string
): Promise<Response> => {
  const result = await session.call<DavDelete>({
    calendarId,
    op: "deleteCalendar",
  });
  if (!isRefusal(result)) {
    return new Response(null, { status: 204 });
  }
  if (result.refused === "notFound") {
    return notFound();
  }
  return result.refused === "readOnly"
    ? needPrivileges(path, "unbind")
    : plain(403, result.description);
};

/** GET, HEAD, PUT, DELETE or MOVE on an event. */
const eventMethod = async (
  request: Request,
  session: Session,
  target: EventTarget,
  path: string
): Promise<Response> => {
  switch (request.method) {
    case "PUT": {
      return await putEvent(request, session, target, path);
    }
    case "DELETE": {
      return await removeEvent(request, session, target, path);
    }
    case "MOVE": {
      return await moveEvent(request, session, target, path);
    }
    default: {
      return await getEvent(session, target);
    }
  }
};

/** GET, HEAD, PUT or DELETE on a card. */
const cardMethod = async (
  request: Request,
  session: Session,
  target: Extract<Target, { kind: "addressObject" }>,
  path: string
): Promise<Response> => {
  switch (request.method) {
    case "PUT": {
      return await put(request, session, target, path);
    }
    case "DELETE": {
      return await remove(request, session, target, path);
    }
    case "MOVE": {
      return plain(405, "Method Not Allowed", {
        Allow: "OPTIONS, GET, HEAD, PUT, DELETE, PROPFIND, PROPPATCH, REPORT",
      });
    }
    default: {
      return await get(request, session, target);
    }
  }
};

/**
 * GET, HEAD, PUT, DELETE or MOVE: on an event or a card. A collection is neither fetched, written
 * nor moved as a whole, only a Calendar is deleted, and only an event is moved.
 */
const objectMethod = async (
  request: Request,
  session: Session,
  target: Target,
  path: string
): Promise<Response> => {
  if (target.kind === "calendarObject") {
    return await eventMethod(request, session, target, path);
  }
  if (target.kind === "addressObject") {
    return await cardMethod(request, session, target, path);
  }
  if (request.method !== "DELETE") {
    return plain(405, "Method Not Allowed", {
      Allow: "OPTIONS, PROPFIND, PROPPATCH, REPORT",
    });
  }
  return target.kind === "calendar"
    ? await removeCalendar(session, target.calendarId, path)
    : plain(403, "This collection cannot be deleted over DAV");
};

/**
 * A free/busy request to the Outbox (RFC 6638 §5): 403 `valid-organizer` unless its ORGANIZER is
 * one of the caller's calendar user addresses, 400 `valid-scheduling-message` when malformed, 403
 * `max-date-time` past `maxAvailabilityDuration`; else each ATTENDEE's answer.
 */
const outboxPost = async (
  request: Request,
  session: Session
): Promise<Response> => {
  const text = await icsText(request);
  if (text instanceof Response) {
    return text;
  }
  const read = readFreeBusyRequest(text);
  if ("invalid" in read) {
    return condition(400, { name: "valid-scheduling-message", ns: NS.caldav });
  }
  if ("tooLarge" in read) {
    return caldavCondition("max-date-time");
  }
  const own = await session.addresses();
  if (!own.includes(mailtoAddress(read.organizer.value) ?? "")) {
    return caldavCondition("valid-organizer");
  }
  const lookup =
    session.caller.freeBusy ??
    (() => Promise.resolve("serverUnavailable" as const));
  return xmlResponse(await answerFreeBusy(read, own, lookup, Date.now()), 200);
};

/** POST, which only the scheduling Outbox takes; anywhere else it is 405. */
const post = (
  request: Request,
  caller: DavCaller,
  call: DavCall,
  path: string
): Promise<Response> | Response =>
  targetOf(path, caller.accountId)?.kind === "scheduleOutbox"
    ? outboxPost(request, new Session(caller, call))
    : plain(405, "Method Not Allowed", { Allow: ALLOW });

/** The privilege each write method needs beside `write-content`. */
const WRITE_PRIVILEGE: Readonly<Record<string, string>> = {
  MOVE: "unbind",
  PROPPATCH: "write-properties",
};

/** A write the caller's app password may not make: 403 naming the privilege it lacks. */
const methodRefused = (method: string, path: string): Response =>
  needPrivileges(path, WRITE_PRIVILEGE[method] ?? "write-content");

/**
 * One CardDAV or CalDAV request on the caller's own Personal Account. `pageSize` bounds an
 * addressbook-query's or a calendar-query's matches (`DAV_PAGE`; tests pass less).
 */
export const serveDav = async (
  request: Request,
  caller: DavCaller,
  call: DavCall,
  pageSize: number
): Promise<Response> => {
  const { method } = request;
  const path = new URL(request.url).pathname;
  if (method === "OPTIONS") {
    return new Response(null, {
      headers: { Allow: ALLOW, DAV: DAV_HEADER },
      status: 200,
    });
  }
  if (WRITES.has(method) && caller.readOnly) {
    return methodRefused(method, path);
  }
  if (method === "POST") {
    return await post(request, caller, call, path);
  }
  if (method === "MKCOL" || method === "MKCALENDAR") {
    // Address books and Calendars are made in Bulwark or over JMAP (ADR 0061).
    return plain(403, "Collections cannot be made over DAV");
  }
  if (!ALLOW.split(", ").includes(method)) {
    return plain(405, "Method Not Allowed", { Allow: ALLOW });
  }
  const target = targetOf(path, caller.accountId);
  if (!target) {
    return notFound();
  }
  if (WRITES.has(method) && !mayWrite(caller, target.kind)) {
    return methodRefused(method, path);
  }
  const session = new Session(caller, call);
  switch (method) {
    case "PROPFIND": {
      return await propfind(request, session, target);
    }
    case "PROPPATCH": {
      return await proppatch(request, session, target);
    }
    case "REPORT": {
      return await runReport(request, session, target, pageSize);
    }
    default: {
      break;
    }
  }
  return await objectMethod(request, session, target, path);
};
