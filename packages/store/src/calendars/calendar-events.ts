// Calendar event rows (JMAP Calendars §5, ADR 0027): an event's JSON and derived columns, its one
// Calendar and the removal record each Calendar it leaves gets. The Account store runs these in its
// transactions; every rule a protocol must keep (uid and recurrenceId unique, privacy, the limits,
// the server-set properties) is checked here.
import {
  canonical,
  checkEvent,
  envelopeOf,
  eventBytes,
  eventText,
  formatUtc,
  isObject,
  mailtoAddress,
  MAX_EVENT_BYTES,
  Meter,
  ORIGIN_LIMITS,
  ownValuesOf,
  parseUtc,
  privacyOf,
  privateView,
  RECEIVED_LIMITS,
  rsvpOnly,
  sharedPassthrough,
  sharedValuesOf,
  startUtcOf,
  UNSEQUENCED,
  withOwnValues,
} from "@cubby/calendar";
import type { JSCalendarEvent } from "@cubby/calendar";
import type { OverQuota } from "@cubby/result";
import {
  AlreadyExists,
  CalendarHasEvent,
  Forbidden,
  InvalidProperties,
  NotFound,
  Panic,
  Result,
  TooLarge,
} from "@cubby/result";
import { chunk, IN_CHUNK, placeholders } from "@cubby/sql";
import type { Db } from "@cubby/sql";

import { searchFormOf } from "../contacts/jscontact";
import { idList, parseId } from "../core/object-ids";
import { account, createEach } from "../core/tally";
import type { TallyKind } from "../core/tally";
import type { QuotaCheck, Tx } from "../core/tx";
import { mayWriteEvent, rightsOn } from "../sharing/calendar-sharing";
import type { CalendarAccess } from "../sharing/calendar-sharing";
import { floorEventSharees } from "../sharing/object-shares";
import {
  addCalendarNotificationIn,
  hideEventNotificationsIn,
} from "./calendar-notifications";
import type { NotificationAuthor } from "./calendar-notifications";
import { calendarRow } from "./calendars";

/** The most events one Account holds, and their JSON's octets in all (ADR 0027). */
export const MAX_EVENTS = 50_000;
export const MAX_EVENTS_BYTES = 256 * 1024 * 1024;
/**
 * The rule candidates a write spends finding where an event's occurrences end; past it the
 * envelope's end is left open, which only widens a query's prefilter.
 */
const ENVELOPE_METER = 10_000;

/** A calendar event as the store returns it. */
export interface EventRecord {
  id: string;
  event: JSCalendarEvent;
  calendarId: string;
  isDraft: boolean;
}

/** An event to write, without JMAP's own properties, and the Calendar it is in. */
export interface EventInput {
  event: unknown;
  calendarId: string;
  isDraft?: boolean;
  /**
   * The resource name a CalDAV client chose (ADR 0061), shared by the rows of its uid in the
   * Calendar. Left out, a create takes the name of the uid's rows there, if any (`insertEvent`).
   */
  href?: string;
}

/**
 * Who reads or writes: the Account's owner, or a sharee (a User reading another's Personal
 * Account, or any User of a Shared Account), who sees a private event's time and metadata only, no
 * secret event, and may set neither (JMAP Calendars 5.7, 5.9). A sharee has their own per-user
 * properties (5.4), kept apart from the owner's in the event's row.
 */
export type EventViewer =
  | { owner: true }
  | {
      owner: false;
      userId: string;
      /**
       * The Account is another User's Personal Account: an event this sharee creates gives the
       * owner's copy their per-user values too (CAL2). False, or left out, on a Shared Account.
       */
      personalAccount?: boolean;
      /**
       * A caller whose rights are decided Calendar by Calendar (ADR 0031): they see only the
       * Calendars they read, and write events as their rights there let them. Left out, the Role
       * decides, as before.
       */
      access?: CalendarAccess;
      /** Who they are, for the notifications their changes make (JMAP Calendars 7). */
      author?: NotificationAuthor;
    };

/** A viewer whose rights are decided Calendar by Calendar, with them; null for any other. */
const accessOf = (viewer: EventViewer): CalendarAccess | null =>
  viewer.owner ? null : (viewer.access ?? null);

/** Whether the viewer reads the Calendar: every one, unless their rights are per Calendar. */
const readsCalendar = (viewer: EventViewer, calendarId: number): boolean =>
  accessOf(viewer)?.readable.has(calendarId) ?? true;

/** The properties the store set or defaulted, for the protocol to report (RFC 8620 §5.3). */
export type EventSet = Record<string, unknown>;

export type EventWriteError =
  | InvalidProperties
  | AlreadyExists
  | OverQuota
  | TooLarge
  | Forbidden;

interface EventRow {
  id: number;
  uid: string;
  calendarId: number;
  /** The CalDAV resource name, shared by the rows of the uid in the Calendar; null for none. */
  href: string | null;
  isDraft: number;
  privacy: string;
  eventJson: string;
  size: number;
  /** 1 when some User has their own values of the event (`calendar_event_user`). */
  own: number;
  /** The reading sharee's own values, when `eventRow` was given one. */
  ownJson?: string | null;
}

/** An event as one User sees it: the owner's row, a sharee's with their own values (5.4). */
export const eventAs = (
  viewer: EventViewer,
  privacy: string,
  event: JSCalendarEvent,
  own: string | null
): JSCalendarEvent => {
  if (viewer.owner) {
    return event;
  }
  const shown = privacy === "public" ? event : privateView(event);
  return withOwnValues(shown, JSON.parse(own ?? "{}") as JSCalendarEvent);
};

/** A row as the viewer sees it: a sharee sees no secret event and only a private one's metadata. */
const seen = (
  row: Pick<
    EventRow,
    "id" | "calendarId" | "isDraft" | "privacy" | "eventJson"
  >,
  viewer: EventViewer,
  own: string | null
): EventRecord | null => {
  if (
    !viewer.owner &&
    (row.privacy === "secret" || !readsCalendar(viewer, row.calendarId))
  ) {
    return null;
  }
  return {
    calendarId: String(row.calendarId),
    event: eventAs(
      viewer,
      row.privacy,
      JSON.parse(row.eventJson) as JSCalendarEvent,
      own
    ),
    id: String(row.id),
    isDraft: row.isDraft === 1,
  };
};

/** The events of `ids` the viewer may see, by id, in one statement. */
export const readEvents = (
  db: Db,
  ids: readonly string[],
  viewer: EventViewer
): Map<string, EventRecord> => {
  const out = new Map<string, EventRecord>();
  const rows = viewer.owner
    ? db.exec<EventRow & { ownJson: null }>(
        `SELECT e.id, e.calendarId, e.isDraft, e.privacy, e.eventJson
         FROM json_each(?) j JOIN calendar_events e ON e.id = j.value`,
        idList(ids)
      )
    : db.exec<EventRow & { ownJson: string | null }>(
        `SELECT e.id, e.calendarId, e.isDraft, e.privacy, e.eventJson, u.json AS ownJson
         FROM json_each(?) j JOIN calendar_events e ON e.id = j.value
         LEFT JOIN calendar_event_user u ON u.userId = ? AND u.eventId = e.id`,
        idList(ids),
        viewer.userId
      );
  for (const row of rows) {
    const record = seen(row, viewer, row.ownJson);
    if (record) {
      out.set(record.id, record);
    }
  }
  return out;
};

/** `readEvents`, or TooLarge before any event's JSON is read when they pass `budget` octets. */
export const readEventsWithin = (
  db: Db,
  ids: readonly string[],
  viewer: EventViewer,
  budget: number
): Result<Map<string, EventRecord>, TooLarge> => {
  // Only the events the viewer may read count, so a refusal says nothing of the others.
  const access = accessOf(viewer);
  const conditions = [
    ...(viewer.owner ? [] : ["e.privacy <> 'secret'"]),
    ...(access === null
      ? []
      : ["e.calendarId IN (SELECT value FROM json_each(?))"]),
  ];
  const [total] = db.exec<{ n: number }>(
    `SELECT coalesce(sum(e.size), 0) AS n FROM json_each(?) j JOIN calendar_events e ON e.id = j.value${
      conditions.length === 0 ? "" : ` WHERE ${conditions.join(" AND ")}`
    }`,
    idList(ids),
    ...(access === null ? [] : [JSON.stringify([...access.readable])])
  );
  return (total?.n ?? 0) > budget
    ? Result.err(
        new TooLarge({ description: `the events pass ${budget} octets` })
      )
    : Result.ok(readEvents(db, ids, viewer));
};

/** An event's row, with `userId`'s own values of it when given, in one statement. */
const eventRow = (
  db: Db,
  eventId: string,
  userId: string | null = null
): EventRow | null => {
  const id = parseId(eventId);
  const [row] =
    id === null
      ? []
      : db.exec<EventRow>(
          `SELECT id, uid, calendarId, href, isDraft, privacy, eventJson, size,
             EXISTS (SELECT 1 FROM calendar_event_user u WHERE u.eventId = calendar_events.id) AS own
             ${userId === null ? "" : ", (SELECT json FROM calendar_event_user u WHERE u.userId = ? AND u.eventId = calendar_events.id) AS ownJson"}
           FROM calendar_events WHERE id = ?`,
          ...(userId === null ? [id] : [userId, id])
        );
  return row ?? null;
};

const invalid = (property: string, description: string) =>
  Result.err(new InvalidProperties({ description, properties: [property] }));

const notFound = (eventId: string) =>
  Result.err(
    new NotFound({ description: `CalendarEvent ${eventId} not found` })
  );

/** The Account's addresses an event may be organised from: its Identities', lowercased. */
const ownAddresses = (db: Db): Set<string> =>
  new Set(
    db
      .exec<{ email: string }>("SELECT lower(email) AS email FROM identities")
      .map((row) => row.email)
  );

/**
 * JMAP Calendars 5 `isOrigin`: the event has no organizer, or the organizer's `mailto:` address is
 * one of the Account's Identities', so the Account receives what is sent to it.
 */
export const isOriginOf = (
  event: JSCalendarEvent,
  own: ReadonlySet<string>
): boolean => {
  const organizer = event.organizerCalendarAddress;
  if (typeof organizer !== "string") {
    return true;
  }
  const match = /^mailto:(?<address>.+)$/iu.exec(organizer);
  return (
    match?.groups?.address !== undefined &&
    own.has(match.groups.address.toLowerCase())
  );
};

/** `isOriginOf` against the Account's Identities, for a protocol's `isOrigin`. */
export const originChecker = (
  db: Db
): ((event: JSCalendarEvent) => boolean) => {
  const own = ownAddresses(db);
  return (event) => isOriginOf(event, own);
};

/** The columns an event's row keeps beside its JSON, derived from it alone. */
export interface EventColumns {
  uid: string;
  recurrenceId: string | null;
  privacy: string;
  startUtc: number;
  floating: number;
  spanStart: number;
  spanEnd: number | null;
  created: number;
  updated: number;
  searchText: string;
  eventJson: string;
  size: number;
}

/** The columns of a checked event. */
export const deriveEventColumns = (event: JSCalendarEvent): EventColumns => {
  const eventJson = JSON.stringify(event);
  const envelope = envelopeOf(event, new Meter(ENVELOPE_METER));
  const updated = parseUtc(event.updated) ?? 0;
  return {
    created: parseUtc(event.created) ?? updated,
    eventJson,
    floating: Number(typeof event.timeZone !== "string"),
    privacy: privacyOf(event),
    recurrenceId:
      typeof event.recurrenceId === "string" ? event.recurrenceId : null,
    searchText: searchFormOf(Object.values(eventText(event)).flat()),
    size: eventBytes(eventJson),
    spanEnd: envelope.end,
    spanStart: envelope.start,
    startUtc: startUtcOf(event),
    uid: String(event.uid),
    updated,
  };
};

const derived = (columns: EventColumns) => [
  columns.uid,
  columns.recurrenceId,
  columns.privacy,
  columns.startUtc,
  columns.floating,
  columns.spanStart,
  columns.spanEnd,
  columns.created,
  columns.updated,
  columns.searchText,
  columns.eventJson,
  columns.size,
];

/**
 * The event checked and its columns derived, within the per-event size limit. An event the Account
 * organizes keeps `ORIGIN_LIMITS`, one received from another organizer `RECEIVED_LIMITS`.
 */
const prepare = (
  event: JSCalendarEvent,
  origin: boolean
): Result<EventColumns, InvalidProperties | TooLarge> => {
  const problem = checkEvent(event, origin ? ORIGIN_LIMITS : RECEIVED_LIMITS);
  if (problem !== null) {
    return Result.err(new InvalidProperties(problem));
  }
  const columns = deriveEventColumns(event);
  return columns.size > MAX_EVENT_BYTES
    ? Result.err(
        new TooLarge({
          description: `an event is at most ${MAX_EVENT_BYTES} octets`,
        })
      )
    : Result.ok(columns);
};

/** The Account's event count and octets. */
const EVENT_TALLY: TallyKind = {
  bytesKey: "calendar_event_bytes",
  countKey: "calendar_event_count",
  maxBytes: MAX_EVENTS_BYTES,
  maxCount: MAX_EVENTS,
  noun: "events",
};

/** The Calendar's id, when it exists for the viewer. */
const checkCalendar = (
  db: Db,
  calendarId: string,
  viewer: EventViewer
): Result<number, InvalidProperties> => {
  const id = parseId(calendarId);
  return id !== null && readsCalendar(viewer, id) && calendarRow(db, id)
    ? Result.ok(id)
    : invalid("calendarIds", "the calendar does not exist");
};

const writeRefusal = (description: string) => new Forbidden({ description });

/**
 * Why a viewer whose rights are per Calendar may not create the event there, or null: it needs
 * `mayWriteAll`, or `mayWriteOwn` for an event they own or no one owns (JMAP Calendars 4).
 */
const createRefusal = (
  viewer: EventViewer,
  calendarId: number,
  columns: EventColumns
): Forbidden | null => {
  const access = accessOf(viewer);
  return access === null ||
    mayWriteEvent(
      access,
      calendarId,
      JSON.parse(columns.eventJson) as JSCalendarEvent
    )
    ? null
    : writeRefusal(
        "creating this event needs mayWriteAll on the calendar, or mayWriteOwn for an event the caller owns"
      );
};

/** What a change by a User other than the owner records (`addCalendarNotificationIn`). */
interface ChangeNotice {
  type: "created" | "updated" | "destroyed";
  eventId: number;
  calendarId: number;
  event: JSCalendarEvent;
  after: JSCalendarEvent | null;
  isDraft: boolean;
}

/**
 * A change by a User other than the owner, as a CalendarEventNotification for the others (JMAP
 * Calendars 7): the shared event, without any User's own values.
 */
const notify = (
  db: Db,
  tx: Tx,
  viewer: { userId: string; author?: NotificationAuthor },
  notice: ChangeNotice
): void => {
  addCalendarNotificationIn(db, tx, {
    ...notice,
    after: notice.after === null ? null : sharedValuesOf(notice.after),
    authorKey: viewer.userId,
    changedBy: viewer.author ?? {
      calendarAddress: null,
      email: null,
      name: viewer.userId,
      principalId: null,
    },
    event: sharedValuesOf(notice.event),
  });
};

/** An event with the uid of one being written. */
interface Sibling {
  id: number;
  recurrenceId: string | null;
  privacy: string;
  calendarId: number;
  href: string | null;
}

/**
 * The rules between events: one event per uid and recurrenceId (JMAP Calendars 1.4.1), and one
 * `privacy` per uid; a sharee keeps every event public (5.9). `read` gives the other events with
 * the uid, and is called only once privacy allows the write.
 */
const siblingRules = (
  columns: EventColumns,
  viewer: EventViewer,
  read: () => readonly Sibling[]
): Result<void, InvalidProperties | AlreadyExists> => {
  if (!viewer.owner && columns.privacy !== "public") {
    return invalid(
      "privacy",
      "only the Account's owner may make an event private or secret"
    );
  }
  const siblings = read();
  const same = siblings.find(
    (row) => row.recurrenceId === columns.recurrenceId
  );
  // A secret event, or one in a Calendar they do not read, does not exist for a sharee: its uid is
  // taken, but its id is not theirs to learn.
  if (
    same &&
    !viewer.owner &&
    (same.privacy === "secret" || !readsCalendar(viewer, same.calendarId))
  ) {
    return invalid("uid", "this uid cannot be used");
  }
  if (same) {
    return Result.err(
      new AlreadyExists({
        description: "an event with this uid exists",
        existingId: String(same.id),
      })
    );
  }
  return siblings.some((row) => row.privacy !== columns.privacy)
    ? invalid(
        "privacy",
        "every event with one uid has the same privacy (JMAP Calendars 1.4.1)"
      )
    : Result.ok();
};

/** `siblingRules` over the events with the uid other than `self`. */
const checkSiblings = (
  db: Db,
  columns: EventColumns,
  viewer: EventViewer,
  self: number | null
): Result<void, InvalidProperties | AlreadyExists> =>
  siblingRules(columns, viewer, () =>
    db.exec<Sibling>(
      "SELECT id, recurrenceId, privacy, calendarId, href FROM calendar_events WHERE uid = ? AND id IS NOT ?",
      columns.uid,
      self
    )
  );

/**
 * Records that an event left its Calendar at this change id (ADR 0027), whether it was secret
 * then: a sharee is never told of one (ADR 0031), and the name a CalDAV client knew it by (ADR 0061).
 */
const recordRemoval = (
  db: Db,
  tx: Tx,
  row: Pick<EventRow, "id" | "calendarId" | "privacy" | "href">
): void => {
  db.run(
    "INSERT INTO calendar_event_removals (calendarId, eventId, changeId, secret, href) VALUES (?, ?, ?, ?, ?)",
    row.calendarId,
    row.id,
    tx.changeId(),
    Number(row.privacy === "secret"),
    row.href
  );
};

/**
 * What a replacement leaves behind for those who saw the event: a removal record when it leaves
 * its Calendar, a floor on its sharees' states when it becomes secret, and its notifications kept
 * to the owner when it stops being public (ADR 0031).
 */
const recordLeaving = (
  db: Db,
  tx: Tx,
  row: Pick<EventRow, "id" | "calendarId" | "privacy" | "href">,
  next: { calendarId: number; privacy: string }
): void => {
  if (next.calendarId !== row.calendarId) {
    recordRemoval(db, tx, row);
  }
  if (row.privacy !== "secret" && next.privacy === "secret") {
    floorEventSharees(db, tx, row.calendarId, row.id);
  }
  if (row.privacy === "public" && next.privacy !== "public") {
    hideEventNotificationsIn(db, tx, row.id);
  }
};

const isPlainObject = (value: unknown): value is JSCalendarEvent =>
  isObject(value);

/** An event to create, checked: its input, its columns and what the store set. */
interface EventDraft {
  columns: EventColumns;
  input: EventInput;
  set: EventSet;
  /** A sharee's own values, kept apart from the row (`shareeDraft`). */
  own?: JSCalendarEvent;
}

/**
 * A User's own values of an event, written at `now` (epoch ms), the time a Grant change forgets
 * before; none deletes their row.
 */
const writeOwnEvent = (
  db: Db,
  userId: string,
  eventId: number,
  own: JSCalendarEvent,
  now: number
): void => {
  if (Object.keys(own).length === 0) {
    db.run(
      "DELETE FROM calendar_event_user WHERE userId = ? AND eventId = ?",
      userId,
      eventId
    );
    return;
  }
  db.run(
    `INSERT INTO calendar_event_user (userId, eventId, json, updatedAt) VALUES (?, ?, ?, ?)
     ON CONFLICT (userId, eventId) DO UPDATE SET json = excluded.json, updatedAt = excluded.updatedAt`,
    userId,
    eventId,
    JSON.stringify(own),
    now
  );
};

/**
 * The most octets of JSON one User's own values of an event take. They are alerts, keywords and a
 * color, a few hundred octets; the cap keeps rows no Quota tally counts from growing to an event's
 * size for every event and User.
 */
export const MAX_OWN_EVENT_BYTES = 4096;

/** TooLarge when a User's own values of an event pass `MAX_OWN_EVENT_BYTES`. */
const tooBig = (own: JSCalendarEvent): TooLarge | null =>
  eventBytes(JSON.stringify(own)) > MAX_OWN_EVENT_BYTES
    ? new TooLarge({
        description: `a User's own values of an event are at most ${MAX_OWN_EVENT_BYTES} octets`,
      })
    : null;

/**
 * A sharee's event to create: its per-user properties are theirs, so every other sharee starts from
 * the defaults (JMAP Calendars 5.4). In a Personal Account the row, the owner's copy, keeps them
 * too, as a delegate's event is made for the owner; in a Shared Account it takes none.
 */
const shareeDraft = (
  draft: EventDraft,
  personalAccount: boolean
): Result<EventDraft, InvalidProperties | TooLarge> => {
  const event = JSON.parse(draft.columns.eventJson) as JSCalendarEvent;
  const own = ownValuesOf(event);
  const big = tooBig(own);
  if (big) {
    return Result.err(big);
  }
  if (personalAccount) {
    return Result.ok({ ...draft, own });
  }
  // The shared part of an event `draftOf` checked whole, so the looser limits change nothing.
  const columns = prepare(sharedValuesOf(event), false);
  return columns.isErr()
    ? Result.err(columns.error)
    : Result.ok({ ...draft, columns: columns.value, own });
};

/**
 * An event to create, checked. An event without `@type`, `version`, `uid` or `created` gets
 * "Event", "2.0", a `urn:uuid:` and now; at the origin (`own` holds the Account's addresses)
 * `updated` is always now, and `created` no later than it (JMAP Calendars 5.9).
 */
const draftOf = (
  input: EventInput,
  tx: Tx,
  own: () => ReadonlySet<string>
): Result<EventDraft, EventWriteError> => {
  if (!isPlainObject(input.event)) {
    return Result.err(
      new InvalidProperties({
        description: "an Event must be a JSON object",
        properties: [],
      })
    );
  }
  const given = input.event;
  const now = formatUtc(tx.now);
  const set: EventSet = {};
  const defaults: JSCalendarEvent = {
    "@type": "Event",
    created: now,
    uid: `urn:uuid:${crypto.randomUUID()}`,
    version: "2.0",
  };
  for (const [name, value] of Object.entries(defaults)) {
    if (given[name] === undefined) {
      set[name] = value;
    }
  }
  const origin = isOriginOf(given, own());
  if (origin || given.updated === undefined) {
    set.updated = now;
    const created = parseUtc(given.created);
    if (created !== null && created > tx.now) {
      set.created = now;
    }
  }
  const columns = prepare({ ...given, ...set }, origin);
  return columns.isErr()
    ? Result.err(columns.error)
    : Result.ok({ columns: columns.value, input, set });
};

/** The events with each of `uids`, by uid. */
const siblingsByUid = (
  db: Db,
  uids: readonly string[]
): Map<string, Sibling[]> => {
  const out = new Map<string, Sibling[]>();
  for (const slice of chunk([...new Set(uids)], IN_CHUNK)) {
    for (const { uid, ...row } of db.exec<Sibling & { uid: string }>(
      `SELECT id, uid, recurrenceId, privacy, calendarId, href FROM calendar_events
       WHERE uid IN (${placeholders(slice.length)})`,
      ...slice
    )) {
      out.set(uid, [...(out.get(uid) ?? []), row]);
    }
  }
  return out;
};

/**
 * Writes a checked event's row in `calendarId` under `href`, the name its uid's rows there share
 * (ADR 0061); returns its id.
 */
const insertEvent = (
  db: Db,
  tx: Tx,
  { columns, input }: EventDraft,
  place: { calendarId: number; href: string | null }
): number => {
  const changeId = tx.changeId();
  const [row] = db.exec<{ id: number }>(
    `INSERT INTO calendar_events (uid, recurrenceId, privacy, startUtc, floating, spanStart, spanEnd,
       created, updated, searchText, eventJson, size, calendarId, href, isDraft, createdChange,
       updatedChange)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING id`,
    ...derived(columns),
    place.calendarId,
    place.href,
    Number(input.isDraft ?? false),
    changeId,
    changeId
  );
  if (!row) {
    throw new Panic({ message: "event insert returned no row" });
  }
  tx.record("CalendarEvent", row.id, "created");
  return row.id;
};

/**
 * The name a new row takes (ADR 0061): the one its write gives, else the one its uid's rows in the
 * Calendar share, else none.
 */
const hrefOf = (
  input: EventInput,
  kin: readonly Sibling[],
  calendarId: number
): string | null =>
  input.href ?? kin.find((row) => row.calendarId === calendarId)?.href ?? null;

export type EventCreated = Result<
  { id: string; set: EventSet },
  EventWriteError
>;

/**
 * Creates events in order (`draftOf`), each one's result as if it were created alone: a refused
 * event writes nothing, and a later event sees those before it. The Account's addresses, the
 * events with the drafts' uids, each Calendar and the Account's counts are read once, and the
 * counts written once.
 */
export const createEventsIn = (
  db: Db,
  tx: Tx,
  inputs: readonly EventInput[],
  viewer: EventViewer,
  quota: QuotaCheck
): EventCreated[] => {
  let own: Set<string> | null = null;
  const addresses = () => {
    own ??= ownAddresses(db);
    return own;
  };
  const drafts = inputs.map((input) => {
    const draft = draftOf(input, tx, addresses);
    return viewer.owner || draft.isErr()
      ? draft
      : shareeDraft(draft.value, viewer.personalAccount === true);
  });
  const siblings = siblingsByUid(
    db,
    drafts.flatMap((draft) => (draft.isOk() ? [draft.value.columns.uid] : []))
  );
  const calendars = new Map<string, Result<number, InvalidProperties>>();
  return createEach(db, EVENT_TALLY, quota, drafts, {
    check: ({ columns, input }) => {
      const calendarId =
        calendars.get(input.calendarId) ??
        checkCalendar(db, input.calendarId, viewer);
      calendars.set(input.calendarId, calendarId);
      if (calendarId.isErr()) {
        return calendarId;
      }
      const refused = createRefusal(viewer, calendarId.value, columns);
      if (refused) {
        return Result.err(refused);
      }
      const rules = siblingRules(
        columns,
        viewer,
        () => siblings.get(columns.uid) ?? []
      );
      return rules.isErr() ? Result.err(rules.error) : calendarId;
    },
    insert: (draft, calendarId) => {
      const { columns, set } = draft;
      const kin = siblings.get(columns.uid) ?? [];
      const href = hrefOf(draft.input, kin, calendarId);
      const id = insertEvent(db, tx, draft, { calendarId, href });
      if (!viewer.owner && draft.own && Object.keys(draft.own).length > 0) {
        writeOwnEvent(db, viewer.userId, id, draft.own, tx.now);
      }
      siblings.set(columns.uid, [
        ...kin,
        {
          calendarId,
          href,
          id,
          privacy: columns.privacy,
          recurrenceId: columns.recurrenceId,
        },
      ]);
      if (!viewer.owner) {
        notify(db, tx, viewer, {
          after: null,
          calendarId,
          event: JSON.parse(columns.eventJson) as JSCalendarEvent,
          eventId: id,
          isDraft: draft.input.isDraft ?? false,
          type: "created",
        });
      }
      return { id: String(id), set };
    },
    size: ({ columns }) => columns.size,
  });
};

/** Creates one event (`createEventsIn`); returns its id and what was set. */
export const createEventIn = (
  db: Db,
  tx: Tx,
  input: EventInput,
  viewer: EventViewer,
  quota: QuotaCheck
): EventCreated => {
  const [created] = createEventsIn(db, tx, [input], viewer, quota);
  if (!created) {
    throw new Panic({ message: "an event creation returned no result" });
  }
  return created;
};

/** An event without its per-user properties, `updated` and `sequence`, as canonical JSON. */
const scheduledForm = (event: JSCalendarEvent): string =>
  canonical(
    Object.fromEntries(
      Object.entries(event)
        .filter(([name]) => !UNSEQUENCED.has(name))
        .map(([name, value]) => [
          name,
          name === "iCalendar" ? sharedPassthrough(value) : value,
        ])
    )
  );

/** Whether anything but the per-user properties, `updated` and `sequence` differs. */
const scheduledChange = (
  before: JSCalendarEvent,
  after: JSCalendarEvent
): boolean => scheduledForm(before) !== scheduledForm(after);

/**
 * Refuses a sharee's change to a private event, and hides a secret one (JMAP Calendars 5.9) and
 * one in a Calendar they do not read (4.1).
 */
const writable = (
  row: EventRow,
  viewer: EventViewer
): Result<void, NotFound | Forbidden> => {
  if (!readsCalendar(viewer, row.calendarId)) {
    return notFound(String(row.id));
  }
  if (viewer.owner || row.privacy === "public") {
    return Result.ok();
  }
  return row.privacy === "secret"
    ? notFound(String(row.id))
    : Result.err(
        new Forbidden({
          description: "only the Account's owner may change a private event",
        })
      );
};

/** The event's row, when it exists for the viewer and they may change it. */
const writableRow = (
  db: Db,
  eventId: string,
  viewer: EventViewer
): Result<EventRow, NotFound | Forbidden> => {
  const row = eventRow(db, eventId);
  if (!row) {
    return notFound(eventId);
  }
  const allowed = writable(row, viewer);
  return allowed.isErr() ? Result.err(allowed.error) : Result.ok(row);
};

/** The server-set properties of a replacement at the origin: `updated` now, `sequence` raised (5.9). */
const replacementSet = (
  before: JSCalendarEvent,
  after: JSCalendarEvent,
  origin: boolean,
  now: number
): EventSet => {
  const set: EventSet = {};
  if (origin || after.updated === undefined) {
    set.updated = formatUtc(now);
  }
  const current = Number(before.sequence ?? 0);
  const asked = after.sequence === undefined ? null : Number(after.sequence);
  if (
    origin &&
    scheduledChange(before, after) &&
    (asked === null || asked <= current)
  ) {
    set.sequence = current + 1;
  }
  return set;
};

const notAnEvent = () =>
  Result.err(
    new InvalidProperties({
      description: "an Event must be a JSON object",
      properties: [],
    })
  );

/**
 * The replacing event, when the viewer may write the row with it: not a sharee's private or secret
 * event, a JSON object, and no final event made a draft again.
 */
const replacing = (
  row: EventRow,
  input: EventInput,
  viewer: EventViewer
): Result<JSCalendarEvent, NotFound | Forbidden | InvalidProperties> => {
  const allowed = writable(row, viewer);
  if (allowed.isErr()) {
    return Result.err(allowed.error);
  }
  if (!isPlainObject(input.event)) {
    return notAnEvent();
  }
  return row.isDraft === 0 && input.isDraft === true
    ? invalid("isDraft", "an event that is not a draft cannot become one")
    : Result.ok(input.event);
};

/**
 * Writes a checked replacement over an event's row, counting the octets it adds. A row that moves
 * to another Calendar takes the name its uid's rows there share, or none (ADR 0061).
 */
const writeRow = (
  db: Db,
  tx: Tx,
  row: Pick<EventRow, "id" | "calendarId" | "privacy" | "size" | "href">,
  columns: EventColumns,
  quota: QuotaCheck,
  place: { calendarId: number; isDraft: boolean }
): Result<void, OverQuota> => {
  const counted = account(db, EVENT_TALLY, 0, columns.size - row.size, quota);
  if (counted.isErr()) {
    return Result.err(counted.error);
  }
  const moved = place.calendarId !== row.calendarId;
  db.run(
    `UPDATE calendar_events SET uid = ?, recurrenceId = ?, privacy = ?, startUtc = ?, floating = ?,
       spanStart = ?, spanEnd = ?, created = ?, updated = ?, searchText = ?, eventJson = ?, size = ?,
       calendarId = ?, isDraft = ?, updatedChange = ?${
         moved
           ? `, href = (SELECT s.href FROM calendar_events s
                WHERE s.uid = calendar_events.uid AND s.calendarId = ? AND s.id <> calendar_events.id
                LIMIT 1)`
           : ""
       }
     WHERE id = ?`,
    ...derived(columns),
    place.calendarId,
    Number(place.isDraft),
    tx.changeId(),
    ...(moved ? [place.calendarId] : []),
    row.id
  );
  recordLeaving(db, tx, row, {
    calendarId: place.calendarId,
    privacy: columns.privacy,
  });
  tx.record("CalendarEvent", row.id, "updated");
  return Result.ok();
};

/**
 * Replaces an event's row: its JSON, Calendar and draft flag. Its uid cannot change; a draft can be
 * made final, never again a draft (JMAP Calendars 5). Returns what the server set.
 */
const replaceRow = (
  db: Db,
  tx: Tx,
  row: EventRow,
  input: EventInput,
  viewer: EventViewer,
  quota: QuotaCheck
): Result<EventSet, NotFound | Forbidden | EventWriteError> => {
  const event = replacing(row, input, viewer);
  if (event.isErr()) {
    return Result.err(event.error);
  }
  const before = JSON.parse(row.eventJson) as JSCalendarEvent;
  const origin = isOriginOf(event.value, ownAddresses(db));
  const set = replacementSet(before, event.value, origin, tx.now);
  const columns = prepare({ ...event.value, ...set }, origin);
  if (columns.isErr()) {
    return Result.err(columns.error);
  }
  if (columns.value.uid !== row.uid) {
    return invalid("uid", "uid cannot be changed");
  }
  const calendarId = checkCalendar(db, input.calendarId, viewer);
  if (calendarId.isErr()) {
    return Result.err(calendarId.error);
  }
  const siblings = checkSiblings(db, columns.value, viewer, row.id);
  if (siblings.isErr()) {
    return Result.err(siblings.error);
  }
  const written = writeRow(db, tx, row, columns.value, quota, {
    calendarId: calendarId.value,
    isDraft: input.isDraft ?? row.isDraft === 1,
  });
  return written.isErr() ? Result.err(written.error) : Result.ok(set);
};

/** An event's row as a received scheduling message reads it (`eventsWithUid`). */
export type ReceivedRow = Pick<
  EventRow,
  "id" | "calendarId" | "href" | "isDraft" | "privacy" | "eventJson" | "size"
> & { recurrenceId: string | null };

/** The events with a uid: a series and the instances stored apart from it. */
export const eventsWithUid = (db: Db, uid: string): ReceivedRow[] =>
  db.exec<ReceivedRow>(
    `SELECT id, recurrenceId, calendarId, href, isDraft, privacy, eventJson, size
     FROM calendar_events WHERE uid = ?`,
    uid
  );

/**
 * Replaces an event's row with what a received scheduling message makes of it (ADR 0032): the
 * event as given, its uid, recurrence id and privacy the row's, in its Calendar and draft state,
 * with no property set by the server.
 */
export const replaceReceivedIn = (
  db: Db,
  tx: Tx,
  row: ReceivedRow,
  event: JSCalendarEvent,
  origin: boolean,
  quota: QuotaCheck
): Result<void, InvalidProperties | TooLarge | OverQuota> => {
  const columns = prepare(event, origin);
  if (columns.isErr()) {
    return Result.err(columns.error);
  }
  return writeRow(db, tx, row, columns.value, quota, {
    calendarId: row.calendarId,
    isDraft: row.isDraft === 1,
  });
};

/**
 * Sets `scheduleStatus` (RFC 8984 §4.4.6) on the event's participants at `addresses` (lowercased
 * mailboxes, or calendar addresses that are not `mailto:`): the outcome
 * of the latest scheduling message sent to them, in the series and in each override that holds a
 * participant whole (its own `participants`, or a `participants/<id>` patch). A series
 * participant's status an override patches alone (`participants/<id>/scheduleStatus`) is left as
 * it is. Writes nothing when no participant changes or the event is gone.
 */
export const setScheduleStatusIn = (
  db: Db,
  tx: Tx,
  eventId: string,
  addresses: readonly string[],
  status: readonly string[],
  quota: QuotaCheck
): Result<void, InvalidProperties | TooLarge | OverQuota> => {
  const [row] = db.exec<ReceivedRow>(
    `SELECT id, recurrenceId, calendarId, href, isDraft, privacy, eventJson, size
     FROM calendar_events WHERE id = ?`,
    parseId(eventId)
  );
  if (!row) {
    return Result.ok();
  }
  const event = JSON.parse(row.eventJson) as JSCalendarEvent;
  const overrides = Object.values(
    isObject(event.recurrenceOverrides) ? event.recurrenceOverrides : {}
  ).filter(isObject);
  const participants = [event, ...overrides].flatMap((part) => [
    ...Object.values(isObject(part.participants) ? part.participants : {}),
    ...Object.entries(part)
      .filter(([pointer]) => /^participants\/[^/]+$/u.test(pointer))
      .map(([, participant]) => participant),
  ]);
  let changed = false;
  for (const participant of participants) {
    if (
      isObject(participant) &&
      addresses.includes(
        mailtoAddress(participant.calendarAddress) ??
          String(participant.calendarAddress).toLowerCase()
      ) &&
      canonical(participant.scheduleStatus) !== canonical(status)
    ) {
      participant.scheduleStatus = [...status];
      changed = true;
    }
  }
  return changed
    ? replaceReceivedIn(
        db,
        tx,
        row,
        event,
        isOriginOf(event, ownAddresses(db)),
        quota
      )
    : Result.ok();
};

/**
 * The part of an event every User shares, as a sharee's write leaves it: without per-user
 * properties, and without an override only per-user values made, unless the row has it (`kept`).
 */
const sharedPart = (
  event: JSCalendarEvent,
  kept: ReadonlySet<string>
): JSCalendarEvent => {
  const shared = sharedValuesOf(event);
  const given = isObject(event.recurrenceOverrides)
    ? event.recurrenceOverrides
    : {};
  if (isObject(shared.recurrenceOverrides)) {
    const overrides = Object.entries(shared.recurrenceOverrides).filter(
      ([key, patch]) =>
        kept.has(key) ||
        !isObject(patch) ||
        Object.keys(patch).length > 0 ||
        !isObject(given[key]) ||
        Object.keys(given[key]).length === 0
    );
    if (overrides.length === 0 && kept.size === 0) {
      Reflect.deleteProperty(shared, "recurrenceOverrides");
    } else {
      shared.recurrenceOverrides = Object.fromEntries(overrides);
    }
  }
  return shared;
};

/**
 * The row's new event when a sharee's write changes anything but their own values (`before` is
 * the event as they had it), else null: their shared part, with the owner's per-user values kept in
 * the base and in the overrides the write keeps.
 */
const sharedWrite = (
  row: EventRow,
  input: EventInput,
  after: JSCalendarEvent,
  before: JSCalendarEvent
): JSCalendarEvent | null => {
  const raw = JSON.parse(row.eventJson) as JSCalendarEvent;
  const kept = new Set(
    Object.keys(
      isObject(raw.recurrenceOverrides) ? raw.recurrenceOverrides : {}
    )
  );
  const shared = sharedPart(after, kept);
  // The `updated` they saw is the later of the row's and theirs: unchanged, the row keeps its own.
  if (after.updated === before.updated) {
    shared.updated = raw.updated;
  }
  const unchanged =
    canonical({ ...shared, updated: null }) ===
      canonical({ ...sharedPart(before, kept), updated: null }) &&
    input.calendarId === String(row.calendarId) &&
    (input.isDraft ?? row.isDraft === 1) === (row.isDraft === 1);
  if (unchanged) {
    return null;
  }
  const theirs = ownValuesOf(raw);
  const overrides = isObject(shared.recurrenceOverrides)
    ? shared.recurrenceOverrides
    : {};
  if (isObject(theirs.recurrenceOverrides)) {
    theirs.recurrenceOverrides = Object.fromEntries(
      Object.entries(theirs.recurrenceOverrides).filter(([key]) =>
        Object.hasOwn(overrides, key)
      )
    );
  }
  return withOwnValues(shared, theirs);
};

/**
 * A sharee's own values after their write (`before` is the event as they had it): its per-user
 * properties, and its `updated` when they wrote nothing else, else the one they had (5.4).
 */
const ownAfter = (
  after: JSCalendarEvent,
  before: JSCalendarEvent,
  own: JSCalendarEvent,
  wroteShared: boolean
): JSCalendarEvent => {
  const next = ownValuesOf(after);
  const updated =
    !wroteShared && after.updated !== before.updated
      ? after.updated
      : own.updated;
  if (updated !== undefined) {
    next.updated = updated;
  }
  return next;
};

/**
 * The event's row with the sharee's own values, when they may change it, and their replacement,
 * checked whole: per-user values included. A private event is the owner's alone, its per-user
 * properties too (JMAP Calendars 5.7: "even if only modifying per-user properties").
 */
const shareeTarget = (
  db: Db,
  eventId: string,
  input: EventInput,
  viewer: { owner: false; userId: string }
): Result<
  { row: EventRow; after: JSCalendarEvent },
  NotFound | Forbidden | InvalidProperties | TooLarge
> => {
  const row = eventRow(db, eventId, viewer.userId);
  if (!row) {
    return notFound(eventId);
  }
  const allowed = writable(row, viewer);
  if (allowed.isErr()) {
    return Result.err(allowed.error);
  }
  const after = input.event;
  if (!isPlainObject(after)) {
    return notAnEvent();
  }
  // A write of the shared part is checked again against its own limits (`replaceRow`).
  const checked = prepare(after, false);
  return checked.isErr()
    ? Result.err(checked.error)
    : Result.ok({ after, row });
};

/** A User other than the owner, as the event writes see them. */
type ShareeViewer = Extract<EventViewer, { owner: false }>;

/**
 * Whether a write of the event's shared part is one the viewer's rights allow (JMAP Calendars 4):
 * `mayWriteAll`, or `mayWriteOwn` for an event they own or no one owns, in its Calendar and in the
 * one it moves to; else, in place, only their own replies under `mayRSVP`.
 */
const sharedWriteAllowed = (
  access: CalendarAccess,
  row: EventRow,
  input: EventInput,
  event: JSCalendarEvent
): boolean => {
  const current = JSON.parse(row.eventJson) as JSCalendarEvent;
  const target = parseId(input.calendarId);
  if (target !== row.calendarId) {
    // A Calendar they do not read is refused as missing by `replaceRow`.
    return (
      target === null ||
      !access.readable.has(target) ||
      (mayWriteEvent(access, row.calendarId, current) &&
        mayWriteEvent(access, target, event))
    );
  }
  if (mayWriteEvent(access, row.calendarId, current)) {
    return true;
  }
  return (
    rightsOn(access, row.calendarId).mayRSVP &&
    (input.isDraft ?? row.isDraft === 1) === (row.isDraft === 1) &&
    rsvpOnly(current, event, access.addresses)
  );
};

/**
 * Why a viewer whose rights are per Calendar may not make this write, or null (JMAP Calendars 4):
 * the shared part as `sharedWriteAllowed` says, and their own values only with `mayUpdatePrivate`
 * or a right to write the event.
 */
const shareeWriteRefusal = (
  viewer: ShareeViewer,
  row: EventRow,
  input: EventInput,
  write: { shared: JSCalendarEvent | null; ownChanged: boolean }
): Forbidden | null => {
  const access = accessOf(viewer);
  if (access === null) {
    return null;
  }
  if (
    write.shared !== null &&
    !sharedWriteAllowed(access, row, input, write.shared)
  ) {
    return writeRefusal(
      "changing this event needs mayWriteAll on its calendar, mayWriteOwn for an event the caller owns, or mayRSVP for their own reply alone"
    );
  }
  return write.ownChanged &&
    !rightsOn(access, row.calendarId).mayUpdatePrivate &&
    !mayWriteEvent(
      access,
      row.calendarId,
      JSON.parse(row.eventJson) as JSCalendarEvent
    )
    ? writeRefusal("changing per-user properties needs mayUpdatePrivate")
    : null;
};

/**
 * A sharee's write of the event's shared part: the row's replacement and the
 * CalendarEventNotification it makes for the Calendar's other readers (JMAP Calendars 7).
 */
const writeShared = (
  db: Db,
  tx: Tx,
  write: {
    row: EventRow;
    input: EventInput;
    shared: JSCalendarEvent;
    viewer: ShareeViewer;
  },
  quota: QuotaCheck
): Result<EventSet, NotFound | Forbidden | EventWriteError> => {
  const { row, input, shared, viewer } = write;
  const replaced = replaceRow(
    db,
    tx,
    row,
    { ...input, event: shared },
    viewer,
    quota
  );
  if (replaced.isOk()) {
    notify(db, tx, viewer, {
      after: { ...shared, ...replaced.value },
      calendarId: row.calendarId,
      event: JSON.parse(row.eventJson) as JSCalendarEvent,
      eventId: row.id,
      isDraft: input.isDraft ?? row.isDraft === 1,
      type: "updated",
    });
  }
  return replaced;
};

/**
 * A sharee's replacement (JMAP Calendars 5.4): their per-user properties and, when they change
 * nothing else, their `updated` go to their own row, with a Change only they see; anything else goes
 * to the event's row as the owner's write would, keeping the owner's per-user values there.
 */
const replaceAsSharee = (
  db: Db,
  tx: Tx,
  eventId: string,
  input: EventInput,
  viewer: ShareeViewer,
  quota: QuotaCheck
): Result<EventSet, NotFound | Forbidden | EventWriteError> => {
  const target = shareeTarget(db, eventId, input, viewer);
  if (target.isErr()) {
    return Result.err(target.error);
  }
  const { after, row } = target.value;
  const held = row.ownJson ?? null;
  const own = JSON.parse(held ?? "{}") as JSCalendarEvent;
  const before = eventAs(
    viewer,
    row.privacy,
    JSON.parse(row.eventJson) as JSCalendarEvent,
    held
  );
  const shared = sharedWrite(row, input, after, before);
  const next = ownAfter(after, before, own, shared !== null);
  const ownChanged = canonical(next) !== canonical(own);
  const refused = shareeWriteRefusal(viewer, row, input, {
    ownChanged,
    shared,
  });
  if (refused) {
    return Result.err(refused);
  }
  const replaced =
    shared === null
      ? Result.ok({})
      : writeShared(db, tx, { input, row, shared, viewer }, quota);
  if (replaced.isErr()) {
    return replaced;
  }
  const big = tooBig(next);
  if (big) {
    return Result.err(big);
  }
  if (ownChanged) {
    writeOwnEvent(db, viewer.userId, row.id, next, tx.now);
    tx.recordOwn("CalendarEvent", row.id, viewer.userId);
  }
  return replaced;
};

/**
 * Replaces an event as the viewer has it: the owner's write is the row's (`replaceRow`), a
 * sharee's is split between the row and their own values (`replaceAsSharee`).
 */
export const replaceEventIn = (
  db: Db,
  tx: Tx,
  eventId: string,
  input: EventInput,
  viewer: EventViewer,
  quota: QuotaCheck
): Result<EventSet, NotFound | Forbidden | EventWriteError> => {
  if (!viewer.owner) {
    return replaceAsSharee(db, tx, eventId, input, viewer, quota);
  }
  const row = eventRow(db, eventId);
  return row
    ? replaceRow(db, tx, row, input, viewer, quota)
    : notFound(eventId);
};

/**
 * Deletes events by id and size alone, so no event's JSON is read, and every User's own values of
 * those that have any; the caller recorded their removals.
 */
const deleteEvents = (
  db: Db,
  tx: Tx,
  rows: readonly Pick<EventRow, "id" | "size" | "own">[]
): void => {
  let bytes = 0;
  for (const row of rows) {
    tx.record("CalendarEvent", row.id, "destroyed");
    bytes += row.size;
  }
  for (const slice of chunk(
    rows.map((row) => row.id),
    IN_CHUNK
  )) {
    db.run(
      `DELETE FROM calendar_events WHERE id IN (${placeholders(slice.length)})`,
      ...slice
    );
  }
  for (const slice of chunk(
    rows.flatMap((row) => (row.own === 1 ? [row.id] : [])),
    IN_CHUNK
  )) {
    db.run(
      `DELETE FROM calendar_event_user WHERE eventId IN (${placeholders(slice.length)})`,
      ...slice
    );
  }
  account(db, EVENT_TALLY, -rows.length, -bytes, null).unwrap();
};

/** Destroys an event as `viewer`; returns its row's shared event JSON, which a CalDAV DELETE schedules from. */
export const destroyEventIn = (
  db: Db,
  tx: Tx,
  eventId: string,
  viewer: EventViewer
): Result<string, NotFound | Forbidden> => {
  const found = writableRow(db, eventId, viewer);
  if (found.isErr()) {
    return Result.err(found.error);
  }
  const row = found.value;
  if (viewer.owner) {
    recordRemoval(db, tx, row);
    deleteEvents(db, tx, [row]);
    return Result.ok(row.eventJson);
  }
  const event = JSON.parse(row.eventJson) as JSCalendarEvent;
  const access = accessOf(viewer);
  if (access !== null && !mayWriteEvent(access, row.calendarId, event)) {
    return Result.err(
      writeRefusal(
        "destroying this event needs mayWriteAll on its calendar, or mayWriteOwn for an event the caller owns"
      )
    );
  }
  recordRemoval(db, tx, row);
  deleteEvents(db, tx, [row]);
  notify(db, tx, viewer, {
    after: null,
    calendarId: row.calendarId,
    event,
    eventId: row.id,
    isDraft: row.isDraft === 1,
    type: "destroyed",
  });
  return Result.ok(row.eventJson);
};

export type CalendarDestroyError = NotFound | Forbidden | CalendarHasEvent;

/** Which of `ids` are secret events, which a sharee's /changes reports as destroyed (5.8). */
export const secretEventIds = (db: Db, ids: readonly string[]): Set<string> =>
  new Set(
    db
      .exec<{ id: number }>(
        `SELECT e.id FROM json_each(?) j JOIN calendar_events e ON e.id = j.value
         WHERE e.privacy = 'secret'`,
        idList(ids)
      )
      .map((row) => String(row.id))
  );

/**
 * Destroys a Calendar. The default Calendar is Forbidden (ADR 0027); one that holds events is
 * CalendarHasEvent unless `removeEvents` (JMAP Calendars 4.3), when its events, in no other
 * Calendar, are destroyed, each leaving a removal record. A sharee may remove only events they
 * could destroy one by one: a Calendar holding a private or secret event stays CalendarHasEvent
 * for them (5.9). Every User's own values of it and of its events go too. No scheduling message is
 * sent. Returns its name.
 */
export const destroyCalendarIn = (
  db: Db,
  tx: Tx,
  calendarId: string,
  removeEvents: boolean,
  viewer: EventViewer
): Result<string, CalendarDestroyError> => {
  const id = parseId(calendarId);
  const [calendar] =
    id === null
      ? []
      : db.exec<{ name: string; isDefault: number; own: number }>(
          `SELECT name, isDefault,
             EXISTS (SELECT 1 FROM calendar_user_state s WHERE s.calendarId = calendars.id) AS own
           FROM calendars WHERE id = ?`,
          id
        );
  if (id === null || !calendar || !readsCalendar(viewer, id)) {
    return Result.err(
      new NotFound({ description: `Calendar ${calendarId} not found` })
    );
  }
  if (calendar.isDefault === 1) {
    return Result.err(
      new Forbidden({ description: "the default calendar cannot be destroyed" })
    );
  }
  const access = accessOf(viewer);
  const events = db.exec<
    Pick<EventRow, "id" | "size" | "privacy" | "own"> & {
      eventJson: string | null;
    }
  >(
    `SELECT id, size, privacy, ${access === null ? "NULL AS eventJson" : "eventJson"},
       EXISTS (SELECT 1 FROM calendar_event_user u WHERE u.eventId = calendar_events.id) AS own
     FROM calendar_events WHERE calendarId = ?`,
    id
  );
  // A sharee removes only what they could destroy one by one (JMAP Calendars 4, 5.9).
  const kept = viewer.owner
    ? false
    : events.some(
        (event) =>
          event.privacy !== "public" ||
          (access !== null &&
            !mayWriteEvent(
              access,
              id,
              JSON.parse(event.eventJson ?? "{}") as JSCalendarEvent
            ))
      );
  if (events.length > 0 && (!removeEvents || kept)) {
    return Result.err(
      new CalendarHasEvent({
        description: kept
          ? "the calendar holds events only the Account's owner may destroy"
          : "the calendar holds events",
      })
    );
  }
  db.run(
    `INSERT INTO calendar_event_removals (calendarId, eventId, changeId, secret)
     SELECT calendarId, id, ?, privacy = 'secret' FROM calendar_events WHERE calendarId = ?`,
    tx.changeId(),
    id
  );
  deleteEvents(db, tx, events);
  db.run("DELETE FROM calendars WHERE id = ?", id);
  if (calendar.own === 1) {
    db.run("DELETE FROM calendar_user_state WHERE calendarId = ?", id);
  }
  tx.record("Calendar", id, "destroyed");
  return Result.ok(calendar.name);
};
