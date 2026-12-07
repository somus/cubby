// The one RPC the CardDAV and CalDAV routes make into the Account (ADR 0061): `Account.dav(ctx, op)`.
// Every op carries the contract version; an Account built for another answers `{ stale: true }`,
// which the route answers 503 with Retry-After. Values cross as JSON Cards with their resource
// names and ETags, and Events as the JSCalendar rows of one uid; the routes convert them to and
// from vCard and iCalendar. Each op is one Account request in its
// operation queue, its work bounded by the pages below.
import type { ForceSend, JSCalendarEvent } from "@cubby/calendar";
import type { Permission } from "@cubby/model";
import type { Card } from "@cubby/store";

/**
 * The version of `DavOp` and `DavResult`. Raise it with any change to either, so a route of the
 * previous deploy answers 503 instead of misreading.
 */
export const DAV_CONTRACT = 5;

/** The most resources one member listing, sync page or multiget answers (ADR 0061, Limits). */
export const DAV_PAGE = 1000;

/** The most octets of card or event JSON one multiget reads; the names past it wait for another call. */
export const DAV_MULTIGET_BYTES = 4 * 1024 * 1024;

/**
 * Where a client's sync of a book stands, which the route writes into its sync token. Every change
 * up to `changeId` is seen, and of `changeId` itself those of cards up to `cardId` (all when null).
 * `listedAfter` marks a first sync still listing the book's members by id, after that card id, from
 * the state at `changeId`.
 */
export interface DavSyncPosition {
  epoch: number;
  changeId: number;
  cardId: number | null;
  listedAfter?: number;
}

/** Where a Calendar listing stands: after this change and row, in (change, row) order. */
export interface DavCursor {
  change: number;
  id: number;
}

/**
 * Where a client's sync of a Calendar stands, which the route writes into its sync token: every
 * change up to `changeId` is seen, and of `changeId` itself those of rows up to `eventId` (all when
 * null). `listedAfter` marks a first sync still listing the members, after that cursor.
 */
export interface DavCalendarPosition {
  epoch: number;
  changeId: number;
  eventId: number | null;
  listedAfter?: DavCursor;
}

/**
 * A precondition the client sent: `ifMatch` an ETag the resource must have, or `*` for any;
 * `ifNoneMatch` true when the resource must not exist (`If-None-Match: *`); on an event,
 * `ifScheduleTagMatch` the Schedule-Tag it must have (RFC 6638 §8.3).
 */
export interface DavConditions {
  ifMatch?: string;
  ifNoneMatch?: true;
  ifScheduleTagMatch?: string;
}

/** An op as the routes build it; the call adds the contract version. */
export type DavRequest =
  | { op: "books" }
  | { op: "members"; bookId: string; after?: number }
  | { op: "multiget"; bookId: string; names: readonly string[] }
  | { op: "sync"; bookId: string; since: DavSyncPosition | null }
  | { op: "get"; bookId: string; name: string }
  | ({
      op: "put";
      bookId: string;
      name: string;
      card: Card;
      /** The vCard version the client wrote, whose lines say what it saw of the stored card. */
      version: "3.0" | "4.0";
    } & DavConditions)
  | ({ op: "delete"; bookId: string; name: string } & DavConditions)
  | { op: "meCard" }
  | { op: "setMeCard"; card: { bookId: string; name: string } | null }
  /** A PROPPATCH of a book's `displayname` or `addressbook-description`. */
  | {
      op: "setBook";
      bookId: string;
      name?: string;
      description?: string | null;
    }
  | { op: "calendars" }
  | { op: "calendarMembers"; calendarId: string; after?: DavCursor }
  | { op: "calendarMultiget"; calendarId: string; names: readonly string[] }
  | {
      op: "calendarSync";
      calendarId: string;
      since: DavCalendarPosition | null;
    }
  | { op: "calendarGet"; calendarId: string; name: string }
  /** The resources with an occurrence in the UTC window (epoch ms), either end open. */
  | {
      op: "calendarQuery";
      calendarId: string;
      after: number | null;
      before: number | null;
    }
  | ({
      op: "calendarPut";
      calendarId: string;
      name: string;
      /** The resource as `readCalendarObject` read it: a series, or instances of one uid. */
      events: JSCalendarEvent[];
      /** The SCHEDULE-FORCE-SEND parameters it took off, when any. */
      forceSend?: ForceSend[];
    } & DavConditions)
  | ({ op: "calendarDelete"; calendarId: string; name: string } & DavConditions)
  /**
   * A MOVE of an event to the same name in another Calendar; `overwrite` false refuses a resource
   * there. The conditions are the source's.
   */
  | ({
      op: "calendarMove";
      calendarId: string;
      name: string;
      toCalendarId: string;
      overwrite: boolean;
    } & DavConditions)
  /** The principal's `calendar-user-address-set` (RFC 6638 §2.4.1). */
  | { op: "calendarUserAddresses" }
  /** The owner's busy time in a UTC window (epoch ms), as Principal/getAvailability expands it. */
  | { op: "freeBusy"; after: number; before: number }
  /** A PROPPATCH of a Calendar, as Calendar/set would change it. */
  | {
      op: "setCalendar";
      calendarId: string;
      name?: string;
      description?: string | null;
      color?: string | null;
      sortOrder?: number;
      timeZone?: string | null;
    }
  | { op: "deleteCalendar"; calendarId: string };

export type DavOp = { contract: number } & DavRequest;

/**
 * Why an op is refused before it changes anything: `readOnly`, the app password may not make this
 * write, being read only (ADR 0056) or without the Permission it needs (`DAV_OP_NEEDS`, ADR 0065);
 * `forbidden`, the caller is not this Personal Account's owner, or a create would take a derived
 * name; `notFound`, the book does not exist; `invalid`, the card or the op is malformed;
 * `tooLarge`, the card passes its size limit; `overQuota`, the Account's limits; `nameTaken`,
 * another card holds the name.
 */
export type DavRefusalKind =
  | "readOnly"
  | "forbidden"
  | "notFound"
  | "invalid"
  | "tooLarge"
  | "overQuota"
  | "nameTaken";

export interface DavRefusal {
  refused: DavRefusalKind;
  description: string;
}

/** A card resource as a listing names it: its name in the book and its strong ETag. */
export interface DavMember {
  name: string;
  etag: string;
}

export interface DavBook {
  id: string;
  name: string;
  description: string | null;
  isDefault: boolean;
  /** `CS:getctag`: moves with any card or book of the Account (ADR 0061). */
  ctag: string;
}

export interface DavBooks {
  /** The default book first: macOS Contacts syncs only the first. */
  books: DavBook[];
  /** The sync position every book stands at now. */
  position: DavSyncPosition;
}

export interface DavMembers {
  members: DavMember[];
  /** The card id to list after for the next page; null after the last. */
  after: number | null;
}

export interface DavMultiget {
  cards: (DavMember & { card: Card })[];
  missing: string[];
  /** Names left for another call once the page's octets are spent. */
  rest: string[];
}

export type DavSync =
  | {
      changed: DavMember[];
      removed: string[];
      position: DavSyncPosition;
      /** More changes follow: the route answers 507 on the collection (RFC 6578 §3.6). */
      truncated: boolean;
    }
  | { invalidToken: true };

export type DavGet = (DavMember & { card: Card }) | { missing: true };

/** The UID is another resource's (RFC 6352 §6.3.2.1 `no-uid-conflict`), named by its book and name. */
export interface DavUidConflict {
  uidConflict: { bookId: string; name: string };
}

export type DavPut =
  | { created: boolean; etag: string }
  | { preconditionFailed: true }
  | DavUidConflict
  | DavRefusal;

export type DavDelete =
  | { deleted: true }
  | { missing: true }
  | { preconditionFailed: true }
  | DavRefusal;

export interface DavCalendar {
  id: string;
  name: string;
  description: string | null;
  color: string | null;
  sortOrder: number;
  timeZone: string | null;
  isDefault: boolean;
  /** `CS:getctag`: its last change, its events' and their removals' (ADR 0061). */
  ctag: string;
}

export interface DavCalendars {
  calendars: DavCalendar[];
  /** The sync position every Calendar stands at now. */
  position: DavCalendarPosition;
}

export interface DavCalendarMembers {
  members: DavMember[];
  /** Where the next page starts; null after the last. */
  after: DavCursor | null;
}

/** A calendar object resource: its name, ETag and stored rows, in id order. */
export type DavEvents = DavMember & { events: JSCalendarEvent[] };

export interface DavCalendarMultiget {
  objects: DavEvents[];
  missing: string[];
  /** Names left for another call once the page's octets are spent. */
  rest: string[];
}

export type DavCalendarSync =
  | {
      changed: DavMember[];
      removed: string[];
      position: DavCalendarPosition;
      truncated: boolean;
    }
  | { invalidToken: true };

export type DavCalendarGet = DavEvents | { missing: true };

/** The resources a time range matches; `truncated` past a page or the expansion's limits. */
export interface DavCalendarQuery {
  members: DavMember[];
  truncated: boolean;
}

/** A write of a scheduling object resource answers its Schedule-Tag (RFC 6638 §3.2.10). */
export type DavCalendarPut =
  | { created: boolean; etag: string; scheduleTag?: string }
  | { preconditionFailed: true }
  | { uidConflict: { calendarId: string; name: string } }
  | DavRefusal;

/** A MOVE: `created` when the destination held no resource of the name. */
export type DavCalendarMove =
  | { created: boolean; scheduleTag?: string }
  | { missing: true }
  | Exclude<DavCalendarPut, { etag: string }>;

export interface DavFreeBusy {
  periods: { start: number; end: number; status: string }[];
}

/** The Account's calendar user addresses, oldest Identity first, without `mailto:`. */
export interface DavCalendarUserAddresses {
  addresses: string[];
}

export interface DavMeCard {
  card: { bookId: string; name: string } | null;
}

export type DavResult =
  | { stale: true }
  | DavRefusal
  | DavBooks
  | DavMembers
  | DavMultiget
  | DavSync
  | DavGet
  | DavPut
  | DavDelete
  | DavMeCard
  | DavCalendars
  | DavCalendarMembers
  | DavCalendarMultiget
  | DavCalendarSync
  | DavCalendarGet
  | DavCalendarQuery
  | DavCalendarPut
  | DavCalendarMove
  | DavFreeBusy
  | DavCalendarUserAddresses
  | { set: true };

/**
 * What each op needs of a restricted app password (ADR 0065): a read `read`, a write of a card, a
 * book or the me-card `contacts:write`, and of an event or a Calendar `calendars:write`. A write
 * that schedules without `mail:send` stores its events and sends nothing (`answerDav`). The edge
 * refuses by method and the Account by this table.
 */
export const DAV_OP_NEEDS: Readonly<Record<DavRequest["op"], Permission>> = {
  books: "read",
  calendarDelete: "calendars:write",
  calendarGet: "read",
  calendarMembers: "read",
  calendarMove: "calendars:write",
  calendarMultiget: "read",
  calendarPut: "calendars:write",
  calendarQuery: "read",
  calendarSync: "read",
  calendarUserAddresses: "read",
  calendars: "read",
  delete: "contacts:write",
  deleteCalendar: "calendars:write",
  freeBusy: "read",
  get: "read",
  meCard: "read",
  members: "read",
  multiget: "read",
  put: "contacts:write",
  setBook: "contacts:write",
  setCalendar: "calendars:write",
  setMeCard: "contacts:write",
  sync: "read",
};

/** Whether an op writes: a write is sent once, a read may be hedged (ADR 0042). */
export const davWrites = (op: unknown): boolean => {
  const name = (op as { op?: string } | null)?.op ?? "";
  return (
    Object.hasOwn(DAV_OP_NEEDS, name) &&
    DAV_OP_NEEDS[name as DavRequest["op"]] !== "read"
  );
};
