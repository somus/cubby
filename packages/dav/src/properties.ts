// The properties each kind of DAV resource answers (ADR 0061), and how. The Worker fills the
// values; this table says which names it knows, whether a PROPPATCH may change them, and which it
// answers with an empty element or a 404 in the propstat so that a client's PROPFIND never fails.
// A name a kind does not list is answered 404, and refused 403 by PROPPATCH.
import { NS, clark } from "./names";
import type { Name } from "./names";

export type ResourceKind =
  /** `/dav/`, where a client looks for `current-user-principal`. */
  | "root"
  | "principal"
  | "calendarHome"
  | "addressbookHome"
  | "calendar"
  | "addressbook"
  | "calendarObject"
  | "addressObject"
  /** RFC 6638 §2.2 and §2.1: the principal's scheduling Inbox and Outbox. */
  | "scheduleInbox"
  | "scheduleOutbox";

/**
 * How a property is answered: with the resource's value, which the Worker fills (or 404 when the
 * resource has none, as a me-card never set); always with an empty element; or always with 404.
 */
export type Answer = "value" | "empty" | "notFound";

/**
 * Who may change a property: nobody (403 `DAV:cannot-modify-protected-property`), a PROPPATCH, or
 * only the `DAV:set` of the MKCALENDAR that makes the collection (RFC 4791 §5.2.3).
 */
export type Access = "protected" | "settable" | "settableOnCreate";

export interface PropertySpec extends Name {
  readonly answer: Answer;
  readonly access: Access;
  /** Answered to `DAV:allprop`: RFC 4918's own live properties the kind has a value for (§9.1). */
  readonly allprop: boolean;
}

const row =
  (ns: string) =>
  (
    name: string,
    answer: Answer,
    access: Access = "protected",
    allprop = false
  ): PropertySpec => ({ access, allprop, answer, name, ns });

const dav = row(NS.dav);
const caldav = row(NS.caldav);
const carddav = row(NS.carddav);
const cs = row(NS.cs);
const apple = row(NS.apple);

/** RFC 3744 and 5397: who is asking and what they may do, on every resource. */
const ACCESS = [
  dav("current-user-principal", "value"),
  dav("current-user-privilege-set", "value"),
];

/** A collection's owner and the reports it runs (RFC 3744 §5.1, RFC 3253 §3.1.5). */
const COLLECTION = [
  dav("resourcetype", "value", "protected", true),
  ...ACCESS,
  dav("owner", "value"),
  dav("supported-report-set", "value"),
];

/** A Calendar or an Address book: what a client polls (`getctag`) or syncs from (RFC 6578). */
const SYNCED = [
  ...COLLECTION,
  dav("displayname", "value", "settable", true),
  dav("sync-token", "value"),
  cs("getctag", "value"),
];

/**
 * A calendar object or a vCard. Its length would need the body written for every member of a
 * listing, so it is 404; clients read the length from the GET.
 */
const OBJECT = [
  dav("resourcetype", "empty", "protected", true),
  dav("getetag", "value", "protected", true),
  dav("getcontenttype", "value", "protected", true),
  dav("getlastmodified", "value", "protected", true),
  dav("getcontentlength", "notFound"),
  dav("current-user-privilege-set", "value"),
];

export const PROPERTIES: Readonly<
  Record<ResourceKind, readonly PropertySpec[]>
> = {
  addressObject: [...OBJECT, carddav("address-data", "value")],
  addressbook: [
    ...SYNCED,
    carddav("addressbook-description", "value", "settable"),
    // RFC 6352 §6.2.3 and RFC 4791 §5.2.5 each define it in their own namespace.
    carddav("max-resource-size", "value"),
    carddav("supported-address-data", "value"),
  ],
  // macOS Contacts asks for its own card on the home (staging, macOS 27.2, 2026-12-02), as SabreDAV serves it.
  addressbookHome: [...COLLECTION, cs("me-card", "value", "settable")],
  calendar: [
    ...SYNCED,
    caldav("calendar-description", "value", "settable"),
    caldav("max-resource-size", "value"),
    caldav("calendar-timezone", "value", "settable"),
    caldav("supported-calendar-component-set", "value", "settableOnCreate"),
    caldav("supported-calendar-data", "value"),
    // RFC 6638: scheduling is not offered (ADR 0061).
    caldav("schedule-calendar-transp", "notFound"),
    caldav("schedule-default-calendar-URL", "notFound"),
    apple("calendar-color", "value", "settable"),
    apple("calendar-order", "value", "settable"),
  ],
  calendarHome: COLLECTION,
  // RFC 6638 §3.2.10: 404 on an event without participants.
  calendarObject: [
    ...OBJECT,
    caldav("calendar-data", "value"),
    caldav("schedule-tag", "value"),
  ],
  principal: [
    ...COLLECTION.filter((p) => p.name !== "owner"),
    dav("displayname", "value", "protected", true),
    dav("principal-URL", "value"),
    dav("principal-collection-set", "value"),
    dav("alternate-URI-set", "empty"),
    dav("group-membership", "empty"),
    dav("group-member-set", "empty"),
    caldav("calendar-home-set", "value"),
    carddav("addressbook-home-set", "value"),
    // macOS Contacts' own card, a `meta` key of the Account read by CardDAV alone.
    cs("me-card", "value", "settable"),
    // RFC 6638 §2.1, §2.2 and §2.4: who the principal is to scheduling (ADR 0063).
    caldav("calendar-user-address-set", "value"),
    caldav("calendar-user-type", "value"),
    caldav("schedule-inbox-URL", "value"),
    caldav("schedule-outbox-URL", "value"),
    // What iOS asks a principal for delegation and more, none of which v1 offers.
    carddav("principal-address", "notFound"),
    cs("calendar-proxy-read-for", "empty"),
    cs("calendar-proxy-write-for", "empty"),
    cs("email-address-set", "notFound"),
    cs("dropbox-home-URL", "notFound"),
    cs("notification-URL", "notFound"),
  ],
  root: [
    dav("resourcetype", "value", "protected", true),
    ...ACCESS,
    dav("principal-collection-set", "value"),
  ],
  // Always empty: invitations arrive by mail and go straight to a Calendar (ADR 0063).
  scheduleInbox: [
    ...COLLECTION,
    caldav("schedule-default-calendar-URL", "value"),
  ],
  scheduleOutbox: COLLECTION,
};

const INDEX = new Map(
  Object.entries(PROPERTIES).map(([kind, specs]) => [
    kind,
    new Map(specs.map((s) => [clark(s), s])),
  ])
);

/** The property `name` of a resource of `kind`, or undefined for one it does not know. */
export const propertyOf = (
  kind: ResourceKind,
  name: Name
): PropertySpec | undefined => INDEX.get(kind)?.get(clark(name));
