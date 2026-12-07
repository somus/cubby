// The Account's answer to one CardDAV or CalDAV op (ADR 0061, `src/dav/ops.ts`): the Personal
// Account's own address books and Calendars, their members by resource name with strong ETags, a
// collection's changes since a sync position, and the writes, which merge a PUT into the stored
// card or events. v1 serves the owner alone.
import {
  hasParticipants,
  linesEventOf,
  mailtoAddress,
  REPLY_FIELDS,
  scheduleTagOf,
  toLocal,
  withScheduleStatus,
  withStoredReplies,
} from "@cubby/calendar";
import type { ForceSend, JSCalendarEvent, KeptReplies } from "@cubby/calendar";
import type { Db } from "@cubby/sql";
import { busyPeriods, calendarLetters, eventQueryHits } from "@cubby/store";
import type {
  AccountStore,
  Card,
  CardRef,
  CardResource,
  EventRef,
  EventResource,
  FoundCard,
  FoundEvents,
} from "@cubby/store";
import { linesCardOf } from "@cubby/vcard";

import type { InternalContext } from "../contracts";
import { DAV_MULTIGET_BYTES, DAV_OP_NEEDS, DAV_PAGE } from "../dav/ops";
import type {
  DavCalendarMove,
  DavCalendarPut,
  DavCursor,
  DavCalendarSync,
  DavConditions,
  DavDelete,
  DavMember,
  DavOp,
  DavPut,
  DavRefusal,
  DavRefusalKind,
  DavResult,
  DavSync,
  DavSyncPosition,
} from "../dav/ops";

type Op<K extends DavOp["op"]> = Extract<DavOp, { op: K }>;

/** The name of a card without an `href`: its id, as a create may never name a card (ADR 0061). */
const DERIVED = /^(?<id>[1-9]\d{0,14})\.vcf$/u;

const refOf = (name: string): CardRef => {
  const derived = DERIVED.exec(name);
  return derived?.groups ? { id: Number(derived.groups.id) } : { href: name };
};

const nameOf = (card: Pick<CardResource, "id" | "href">): string =>
  card.href ?? `${card.id}.vcf`;

/** A strong ETag: the card's last change (ADR 0061). */
const etagOf = (change: number): string => `"${change}"`;

const memberOf = (card: CardResource): DavMember => ({
  etag: etagOf(card.change),
  name: nameOf(card),
});

const refusal = (refused: DavRefusalKind, description: string): DavRefusal => ({
  description,
  refused,
});

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** Whether `whole` holds all of `part`: every key of an object, as deep as both are objects. */
const holds = (whole: unknown, part: unknown): boolean =>
  isObject(part)
    ? isObject(whole) &&
      Object.entries(part).every(
        ([key, value]) => Object.hasOwn(whole, key) && holds(whole[key], value)
      )
    : JSON.stringify(whole) === JSON.stringify(part);

/** An Id map (RFC 9553 §1.4.3): an object whose every value is an object. */
const isIdMap = (value: unknown): value is Record<string, unknown> =>
  isObject(value) && Object.values(value).every(isObject);

/**
 * The key each incoming entry takes: its own, unless both are Id maps and its Id is new, when it
 * takes the Id of the first stored entry the client saw, did not send back by its Id, and that holds
 * all of it. Each stored Id is taken once.
 */
const idPairing = (
  stored: Record<string, unknown>,
  incoming: Record<string, unknown>,
  seen: Record<string, unknown>
): ((key: string, value: unknown) => string) => {
  if (!(isIdMap(stored) && isIdMap(incoming))) {
    return (key) => key;
  }
  const unsent = Object.keys(stored).filter(
    (key) => !Object.hasOwn(incoming, key) && Object.hasOwn(seen, key)
  );
  return (key, value) => {
    if (Object.hasOwn(stored, key)) {
      return key;
    }
    const at = unsent.findIndex((id) => holds(stored[id], value));
    return at === -1 ? key : (unsent.splice(at, 1)[0] ?? key);
  };
};

/**
 * Whether a stored key reached the client only as JSPROP, so it could not have removed it: neither
 * sent nor shown as a line, nor a patch's pointer under a property the client sent whole (an
 * override read back as whole properties).
 */
const onlyJsprop = (
  key: string,
  incoming: Record<string, unknown>,
  seen: Record<string, unknown>
): boolean => {
  const head = key.split("/")[0] ?? key;
  return !(
    Object.hasOwn(incoming, key) ||
    Object.hasOwn(seen, key) ||
    (head !== key && Object.hasOwn(incoming, head))
  );
};

/**
 * What a PUT stores of `stored` and the client's `incoming` card or event, where `shown` is what the
 * client read as vCard or iCalendar lines (`linesCardOf`, `linesEventOf`) and the rest of `stored`
 * reached it only as JSPROP. A key the incoming object has is the client's: its value replaces the
 * stored one, as a JMAP update setting that property does, and where both are objects they merge by
 * this rule a level down. A stored key the incoming object lacks is gone when the client saw it, and
 * kept when it did not (`onlyJsprop`), so a client that drops JSPROP loses nothing. In an Id map, an entry with an Id the stored map lacks (its PROP-ID
 * dropped, so the reader made one) takes the Id of a stored entry the client saw and did not send
 * back by its own Id, when that entry holds all of it: the client left it unchanged.
 */
const mergeStored = (
  stored: unknown,
  incoming: unknown,
  shown: unknown
): unknown => {
  if (!(isObject(stored) && isObject(incoming))) {
    return incoming;
  }
  const seen = isObject(shown) ? shown : {};
  const pairOf = idPairing(stored, incoming, seen);
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(incoming)) {
    const id = pairOf(key, value);
    out[id] = Object.hasOwn(stored, id)
      ? mergeStored(stored[id], value, seen[id])
      : value;
  }
  for (const [key, value] of Object.entries(stored)) {
    if (onlyJsprop(key, incoming, seen)) {
      out[key] = value;
    }
  }
  return out;
};

/** Whether the resource meets the client's preconditions; `found` is it, or undefined when missing. */
const meets = (
  found: FoundCard | undefined,
  { ifMatch, ifNoneMatch }: DavConditions
): boolean =>
  !(ifNoneMatch === true && found) &&
  (ifMatch === undefined ||
    (found !== undefined &&
      (ifMatch === "*" || ifMatch === etagOf(found.change))));

/** The book's member `name` names, when the book exists; a refusal when it does not. */
const lookup = (
  store: AccountStore,
  bookId: string,
  name: string
): DavRefusal | { found: FoundCard | undefined; ref: CardRef } => {
  if (!store.getAddressBook(bookId)) {
    return refusal("notFound", `address book ${bookId} not found`);
  }
  const ref = refOf(name);
  return { found: store.bookCards(bookId, [ref])[0], ref };
};

const cardOf = (store: AccountStore, id: number): Card | undefined =>
  store.getCards([String(id)]).get(String(id))?.card;

/** A card's resource by id, as the book CardDAV names it in. */
const homeOf = (store: AccountStore, id: number) => {
  const home = store.cardHome(id);
  return home ? { bookId: String(home.bookId), name: nameOf(home) } : null;
};

/** The ETag of the card at `ref` in the book after a write. */
const etagAfter = (store: AccountStore, bookId: string, ref: CardRef): string =>
  etagOf(store.bookCards(bookId, [ref])[0]?.change ?? 0);

/** A store's refusal of a card write as the route answers it. */
const writeRefusal = (
  store: AccountStore,
  error: {
    _tag: string;
    description?: string;
    existingId?: string;
    properties?: string[];
  }
): DavPut => {
  const description = error.description ?? error._tag;
  if (error._tag === "alreadyExists") {
    const home = homeOf(store, Number(error.existingId));
    return home ? { uidConflict: home } : refusal("invalid", description);
  }
  if (
    error._tag === "invalidProperties" &&
    error.properties?.includes("href")
  ) {
    return refusal("nameTaken", description);
  }
  const kinds: Record<string, DavRefusalKind> = {
    overQuota: "overQuota",
    tooLarge: "tooLarge",
  };
  return refusal(kinds[error._tag] ?? "invalid", description);
};

const books = (store: AccountStore): DavResult => {
  const mark = store.cardSyncMark();
  const ctag = `${mark.epoch}-${mark.cards}-${mark.books}`;
  return {
    books: store
      .listAddressBooks()
      .toSorted((a, b) => Number(b.isDefault) - Number(a.isDefault))
      .map(({ description, id, isDefault, name }) => ({
        ctag,
        description,
        id,
        isDefault,
        name,
      })),
    position: { cardId: null, changeId: mark.counter, epoch: mark.epoch },
  };
};

const members = (store: AccountStore, op: Op<"members">): DavResult => {
  if (!store.getAddressBook(op.bookId)) {
    return refusal("notFound", `address book ${op.bookId} not found`);
  }
  const rows = store.bookMembers(op.bookId, op.after ?? 0, DAV_PAGE + 1);
  const page = rows.slice(0, DAV_PAGE);
  return {
    after: rows.length > DAV_PAGE ? (page.at(-1)?.id ?? null) : null,
    members: page.map(memberOf),
  };
};

/**
 * The cards `names` name, read in their order until their JSON passes `DAV_MULTIGET_BYTES` (the
 * first always), the rest left for another call.
 */
const multiget = (store: AccountStore, op: Op<"multiget">): DavResult => {
  if (!store.getAddressBook(op.bookId)) {
    return refusal("notFound", `address book ${op.bookId} not found`);
  }
  const names = [...new Set(op.names)];
  if (names.length > DAV_PAGE) {
    return refusal("invalid", `a multiget names at most ${DAV_PAGE} resources`);
  }
  const found = new Map(
    store
      .bookCards(op.bookId, names.map(refOf))
      .map((card) => [nameOf(card), card])
  );
  const read: FoundCard[] = [];
  const missing: string[] = [];
  const rest: string[] = [];
  let bytes = 0;
  for (const name of names) {
    const card = found.get(name);
    if (!card) {
      missing.push(name);
    } else if (
      rest.length > 0 ||
      (read.length > 0 && bytes + card.size > DAV_MULTIGET_BYTES)
    ) {
      rest.push(name);
    } else {
      bytes += card.size;
      read.push(card);
    }
  }
  const cards = store.getCards(read.map((card) => String(card.id)));
  return {
    cards: read.flatMap((card) => {
      const record = cards.get(String(card.id));
      return record ? [{ ...memberOf(card), card: record.card }] : [];
    }),
    missing,
    rest,
  };
};

/** A page of a first sync: the members after a card id, as of the change the sync started at. */
const listing = (
  store: AccountStore,
  bookId: string,
  { after, changeId, epoch }: { after: number; changeId: number; epoch: number }
): DavSync => {
  const rows = store.bookMembers(bookId, after, DAV_PAGE + 1);
  const page = rows.slice(0, DAV_PAGE);
  const last = page.at(-1);
  const truncated = rows.length > DAV_PAGE && last !== undefined;
  return {
    changed: page.map(memberOf),
    position: {
      cardId: null,
      changeId,
      epoch,
      ...(truncated ? { listedAfter: last.id } : {}),
    },
    removed: [],
    truncated,
  };
};

/**
 * A page of the book's changes since the client's position. A first sync, or one still listing,
 * pages the members by id from the state it started at; once listed, the next sync reads the
 * changes since then.
 */
const INVALID_TOKEN: DavSync = { invalidToken: true };

/** A page of an incremental sync: the book's changes after the position. */
const changesSince = (
  store: AccountStore,
  bookId: string,
  since: DavSyncPosition
): DavSync => {
  const changes = store.bookChangesSince(
    bookId,
    { cardId: since.cardId, changeId: since.changeId },
    DAV_PAGE
  );
  return changes.isErr()
    ? INVALID_TOKEN
    : {
        changed: changes.value.changed.map(memberOf),
        position: { ...changes.value.next, epoch: since.epoch },
        removed: changes.value.removed.map(nameOf),
        truncated: changes.value.more,
      };
};

const sync = (store: AccountStore, op: Op<"sync">): DavResult => {
  if (!store.getAddressBook(op.bookId)) {
    return refusal("notFound", `address book ${op.bookId} not found`);
  }
  const mark = store.cardSyncMark();
  const { since } = op;
  if (since === null) {
    return listing(store, op.bookId, {
      after: 0,
      changeId: mark.counter,
      epoch: mark.epoch,
    });
  }
  if (since.epoch !== mark.epoch || since.changeId > mark.counter) {
    return INVALID_TOKEN;
  }
  return since.listedAfter === undefined
    ? changesSince(store, op.bookId, since)
    : listing(store, op.bookId, { ...since, after: since.listedAfter });
};

const get = (store: AccountStore, op: Op<"get">): DavResult => {
  const found = lookup(store, op.bookId, op.name);
  if ("refused" in found) {
    return found;
  }
  const card = found.found && cardOf(store, found.found.id);
  return found.found && card
    ? { ...memberOf(found.found), card }
    : { missing: true };
};

const create = (store: AccountStore, op: Op<"put">, ref: CardRef): DavPut => {
  if ("id" in ref) {
    return refusal(
      "forbidden",
      "a new resource cannot take a name of the form <id>.vcf"
    );
  }
  const created = store.createCard({
    addressBookIds: [op.bookId],
    card: op.card,
    href: ref.href,
  });
  return created.isErr()
    ? writeRefusal(store, created.error)
    : { created: true, etag: etagAfter(store, op.bookId, ref) };
};

const update = (
  store: AccountStore,
  op: Op<"put">,
  found: FoundCard,
  ref: CardRef
): DavPut => {
  const stored = store.getCards([String(found.id)]).get(String(found.id));
  if (!stored) {
    return refusal("notFound", `card ${found.id} is gone`);
  }
  if (op.card.uid !== undefined && op.card.uid !== found.uid) {
    return { uidConflict: { bookId: op.bookId, name: op.name } };
  }
  const card = mergeStored(
    stored.card,
    { ...op.card, uid: found.uid },
    linesCardOf(stored.card, op.version)
  ) as Card;
  const replaced = store.replaceCard(String(found.id), {
    addressBookIds: stored.addressBookIds,
    card,
  });
  return replaced.isErr()
    ? writeRefusal(store, replaced.error)
    : { created: false, etag: etagAfter(store, op.bookId, ref) };
};

/**
 * Creates the card at a new name, or merges the client's card into the stored one (`mergeStored`),
 * keeping its uid, books and name. A name of the derived form is never created, and a UID another
 * card holds, or a change of UID, is `no-uid-conflict`.
 */
const put = (store: AccountStore, op: Op<"put">): DavPut => {
  const target = lookup(store, op.bookId, op.name);
  if ("refused" in target) {
    return target;
  }
  const { found, ref } = target;
  if (!meets(found, op)) {
    return { preconditionFailed: true };
  }
  return found ? update(store, op, found, ref) : create(store, op, ref);
};

/** Takes the card out of the book: destroyed when it is in no other, else kept in those. */
const remove = (store: AccountStore, op: Op<"delete">): DavDelete => {
  const target = lookup(store, op.bookId, op.name);
  if ("refused" in target) {
    return target;
  }
  const { found } = target;
  // A missing resource is 404 whatever the preconditions say (RFC 9110 §13.2.1).
  if (!found) {
    return { missing: true };
  }
  if (!meets(found, op)) {
    return { preconditionFailed: true };
  }
  const stored = store.getCards([String(found.id)]).get(String(found.id));
  if (!stored) {
    return { missing: true };
  }
  const others = stored.addressBookIds.filter((id) => id !== op.bookId);
  if (others.length === 0) {
    store.destroyCard(String(found.id)).unwrap();
  } else {
    store
      .replaceCard(String(found.id), {
        addressBookIds: others,
        card: stored.card,
      })
      .unwrap();
  }
  return { deleted: true };
};

const meCard = (store: AccountStore): DavResult => {
  const id = store.meCard();
  return { card: id === null ? null : homeOf(store, id) };
};

const setMeCard = (store: AccountStore, op: Op<"setMeCard">): DavResult => {
  if (op.card === null) {
    store.setMeCard(null);
    return { set: true };
  }
  const target = lookup(store, op.card.bookId, op.card.name);
  if ("refused" in target) {
    return target;
  }
  if (!target.found) {
    return refusal("notFound", `no card ${op.card.name} in the address book`);
  }
  store.setMeCard(target.found.id);
  return { set: true };
};

/** Renames a book or sets its description, as AddressBook/set would. */
const setBook = (store: AccountStore, op: Op<"setBook">): DavResult => {
  const updated = store.updateAddressBook(op.bookId, {
    ...(op.name === undefined ? {} : { name: op.name }),
    ...(op.description === undefined ? {} : { description: op.description }),
  });
  if (updated.isErr()) {
    return refusal(
      updated.error._tag === "notFound" ? "notFound" : "invalid",
      updated.error.description ?? updated.error._tag
    );
  }
  return { set: true };
};

// ---------------------------------------------------------- Calendars

const OWNER = { owner: true } as const;

/** The name of an event resource without an `href`: its lowest row id (ADR 0061). */
const DERIVED_EVENT = /^(?<id>[1-9]\d{0,14})\.ics$/u;

const eventRefOf = (name: string): EventRef => {
  const derived = DERIVED_EVENT.exec(name);
  return derived?.groups ? { id: Number(derived.groups.id) } : { href: name };
};

const eventNameOf = (resource: Pick<EventResource, "id" | "href">): string =>
  resource.href ?? `${resource.id}.ics`;

const eventMemberOf = (
  resource: Pick<EventResource, "id" | "href" | "change">
): DavMember => ({
  etag: etagOf(resource.change),
  name: eventNameOf(resource),
});

const noCalendar = (calendarId: string): DavRefusal =>
  refusal("notFound", `calendar ${calendarId} not found`);

/** The resource `name` names in the Calendar, when the Calendar exists. */
const lookupEvents = (
  store: AccountStore,
  calendarId: string,
  name: string
): DavRefusal | { found: FoundEvents | undefined; ref: EventRef } => {
  if (!store.getCalendar(calendarId)) {
    return noCalendar(calendarId);
  }
  const ref = eventRefOf(name);
  return { found: store.calendarObjects(calendarId, [ref])[0], ref };
};

/** The stored rows of a resource, in id order. */
const rowsOf = (store: AccountStore, found: FoundEvents): JSCalendarEvent[] => {
  const records = store.getEvents(found.ids.map(String), OWNER);
  return found.ids.flatMap((id) => {
    const record = records.get(String(id));
    return record ? [record.event] : [];
  });
};

const meetsEvents = (
  found: FoundEvents | undefined,
  { ifMatch, ifNoneMatch }: DavConditions
): boolean =>
  !(ifNoneMatch === true && found) &&
  (ifMatch === undefined ||
    (found !== undefined &&
      (ifMatch === "*" || ifMatch === etagOf(found.change))));

/**
 * Whether If-Schedule-Tag-Match, when sent, names the resource's Schedule-Tag (RFC 6638 §3.2.10);
 * a resource without one never matches. Its rows are read only when the header is sent.
 */
const meetsScheduleTag = (
  store: AccountStore,
  found: FoundEvents | undefined,
  { ifScheduleTagMatch }: DavConditions
): boolean =>
  ifScheduleTagMatch === undefined ||
  (found !== undefined &&
    scheduleTagOf(rowsOf(store, found)) === ifScheduleTagMatch);

/** Both kinds of precondition of a write to an event resource. */
const meetsEventConditions = (
  store: AccountStore,
  found: FoundEvents | undefined,
  op: DavConditions
): boolean => meetsEvents(found, op) && meetsScheduleTag(store, found, op);

/**
 * The Schedule-Tag of the resource `ref` names, when `events` (what was written there) have
 * participants: a write of a plain event reads nothing more.
 */
const scheduleTagAfter = (
  store: AccountStore,
  calendarId: string,
  ref: EventRef,
  events: readonly JSCalendarEvent[]
): { scheduleTag?: string } => {
  const [found] = events.some(hasParticipants)
    ? store.calendarObjects(calendarId, [ref])
    : [];
  const tag = found ? scheduleTagOf(rowsOf(store, found)) : null;
  return tag === null ? {} : { scheduleTag: tag };
};

const calendars = (store: AccountStore): DavResult => {
  const mark = store.cardSyncMark();
  const changes = store.calendarChanges();
  return {
    calendars: store.listCalendars().map((calendar) => ({
      color: calendar.color,
      ctag: `${mark.epoch}-${changes.get(Number(calendar.id)) ?? 0}`,
      description: calendar.description,
      id: calendar.id,
      isDefault: calendar.isDefault,
      name: calendar.name,
      sortOrder: calendar.sortOrder,
      timeZone: calendar.timeZone,
    })),
    position: { changeId: mark.counter, epoch: mark.epoch, eventId: null },
  };
};

const START: DavCursor = { change: 0, id: 0 };

/** A page of the Calendar's members after a cursor, in (change, row) order. */
const membersPage = (
  store: AccountStore,
  calendarId: string,
  after: DavCursor
): { members: DavMember[]; after: DavCursor | null } => {
  const rows = store.calendarMembers(calendarId, after, DAV_PAGE + 1);
  const page = rows.slice(0, DAV_PAGE);
  const last = page.at(-1);
  return {
    after:
      rows.length > DAV_PAGE && last
        ? { change: last.change, id: last.at }
        : null,
    members: page.map(eventMemberOf),
  };
};

const calendarMembers = (
  store: AccountStore,
  op: Op<"calendarMembers">
): DavResult =>
  store.getCalendar(op.calendarId)
    ? membersPage(store, op.calendarId, op.after ?? START)
    : noCalendar(op.calendarId);

/**
 * The resources `names` name, read in their order until their JSON passes `DAV_MULTIGET_BYTES` (the
 * first always), the rest left for another call.
 */
const calendarMultiget = (
  store: AccountStore,
  op: Op<"calendarMultiget">
): DavResult => {
  if (!store.getCalendar(op.calendarId)) {
    return noCalendar(op.calendarId);
  }
  const names = [...new Set(op.names)];
  if (names.length > DAV_PAGE) {
    return refusal("invalid", `a multiget names at most ${DAV_PAGE} resources`);
  }
  const found = new Map(
    store
      .calendarObjects(op.calendarId, names.map(eventRefOf))
      .map((resource) => [eventNameOf(resource), resource])
  );
  const read: FoundEvents[] = [];
  const missing: string[] = [];
  const rest: string[] = [];
  let bytes = 0;
  for (const name of names) {
    const resource = found.get(name);
    if (!resource) {
      missing.push(name);
    } else if (
      rest.length > 0 ||
      (read.length > 0 && bytes + resource.size > DAV_MULTIGET_BYTES)
    ) {
      rest.push(name);
    } else {
      bytes += resource.size;
      read.push(resource);
    }
  }
  const records = store.getEvents(
    read.flatMap((resource) => resource.ids.map(String)),
    OWNER
  );
  return {
    missing,
    objects: read.map((resource) => ({
      ...eventMemberOf(resource),
      events: resource.ids.flatMap((id) => {
        const record = records.get(String(id));
        return record ? [record.event] : [];
      }),
    })),
    rest,
  };
};

const INVALID_CALENDAR_TOKEN: DavCalendarSync = { invalidToken: true };

/** A page of a first sync: the members after a cursor, as of the change the sync started at. */
const calendarListing = (
  store: AccountStore,
  calendarId: string,
  {
    after,
    changeId,
    epoch,
  }: { after: DavCursor; changeId: number; epoch: number }
): DavCalendarSync => {
  const listed = membersPage(store, calendarId, after);
  return {
    changed: listed.members,
    position: {
      changeId,
      epoch,
      eventId: null,
      ...(listed.after === null ? {} : { listedAfter: listed.after }),
    },
    removed: [],
    truncated: listed.after !== null,
  };
};

/**
 * A page of the Calendar's changes since the client's position. A first sync, or one still
 * listing, pages the members from the state it started at; once listed, the next sync reads the
 * changes since then.
 */
const calendarSync = (
  store: AccountStore,
  op: Op<"calendarSync">
): DavResult => {
  if (!store.getCalendar(op.calendarId)) {
    return noCalendar(op.calendarId);
  }
  const mark = store.cardSyncMark();
  const { since } = op;
  if (since === null) {
    return calendarListing(store, op.calendarId, {
      after: START,
      changeId: mark.counter,
      epoch: mark.epoch,
    });
  }
  if (since.epoch !== mark.epoch || since.changeId > mark.counter) {
    return INVALID_CALENDAR_TOKEN;
  }
  if (since.listedAfter !== undefined) {
    return calendarListing(store, op.calendarId, {
      ...since,
      after: since.listedAfter,
    });
  }
  const changes = store.calendarChangesSince(
    op.calendarId,
    { changeId: since.changeId, eventId: since.eventId },
    DAV_PAGE
  );
  return changes.isErr()
    ? INVALID_CALENDAR_TOKEN
    : {
        changed: changes.value.changed.map(eventMemberOf),
        position: {
          changeId: changes.value.next.changeId,
          epoch: since.epoch,
          eventId: changes.value.next.eventId,
        },
        removed: changes.value.removed.map(eventNameOf),
        truncated: changes.value.more,
      };
};

const calendarGet = (store: AccountStore, op: Op<"calendarGet">): DavResult => {
  const target = lookupEvents(store, op.calendarId, op.name);
  if ("refused" in target) {
    return target;
  }
  const { found } = target;
  return found
    ? { ...eventMemberOf(found), events: rowsOf(store, found) }
    : { missing: true };
};

/**
 * The resources with an occurrence in the window, as CalendarEvent/query finds them (ADR 0027), a
 * floating time read in the Calendar's time zone, else UTC. Past a page of resources, or the
 * expansion's limits, the answer is truncated.
 */
const calendarQuery = (
  store: AccountStore,
  db: Db,
  op: Op<"calendarQuery">
): DavResult => {
  const calendar = store.getCalendar(op.calendarId);
  if (!calendar) {
    return noCalendar(op.calendarId);
  }
  const zone = calendar.timeZone ?? "Etc/UTC";
  const hits = eventQueryHits(db, {
    expand: false,
    filter: {
      inCalendar: op.calendarId,
      ...(op.after === null ? {} : { after: toLocal(op.after, zone) }),
      ...(op.before === null ? {} : { before: toLocal(op.before, zone) }),
    },
    sort: [],
    timeZone: zone,
    viewer: OWNER,
  });
  if (typeof hits === "string") {
    return { members: [], truncated: true };
  }
  const resources = store.calendarObjectsOfRows(
    op.calendarId,
    hits.map((hit) => Number(hit.id))
  );
  return {
    members: resources.slice(0, DAV_PAGE).map(eventMemberOf),
    truncated: resources.length > DAV_PAGE,
  };
};

/** The resource that holds a UID, as a `no-uid-conflict` names it; null when it has gone. */
const holderOf = (
  store: AccountStore,
  uid: string
): { uidConflict: { calendarId: string; name: string } } | null => {
  const holder = store.eventHolder(uid);
  return holder
    ? {
        uidConflict: {
          calendarId: String(holder.calendarId),
          name: eventNameOf(holder),
        },
      }
    : null;
};

/** A store's refusal of an event write as the route answers it. */
const eventWriteRefusal = (
  store: AccountStore,
  uid: string,
  error: { _tag: string; description?: string }
): DavCalendarPut => {
  const description = error.description ?? error._tag;
  if (error._tag === "alreadyExists") {
    return holderOf(store, uid) ?? refusal("invalid", description);
  }
  const kinds: Record<string, DavRefusalKind> = {
    forbidden: "forbidden",
    notFound: "notFound",
    overQuota: "overQuota",
    tooLarge: "tooLarge",
  };
  return refusal(kinds[error._tag] ?? "invalid", description);
};

/** `scheduleStatus`, which the server sets: a client's is never stored (ADR 0063). */
const SERVER_SET: ReadonlySet<string> = new Set(["scheduleStatus"]);

/**
 * What a PUT keeps of each participant's stored reply: `scheduleStatus` always, and after a matching
 * If-Schedule-Tag-Match every reply of a participant that is not the Account's own (RFC 6638
 * §3.2.10). The Account's addresses are read only for the merge.
 */
const keptReplies = (store: AccountStore, merge: boolean): KeptReplies => {
  if (!merge) {
    return () => SERVER_SET;
  }
  const own = new Set(store.calendarUserAddresses());
  return (participant) =>
    own.has(mailtoAddress(participant.calendarAddress) ?? "")
      ? SERVER_SET
      : REPLY_FIELDS;
};

/**
 * What a PUT's SCHEDULE-FORCE-SEND parameters ask (RFC 6638 §7.2, ADR 0063): REPLY on the ORGANIZER
 * forces the own participants' REPLY; REQUEST on an ATTENDEE forces a REQUEST to that attendee
 * when the Account organizes; any other is ignored and its participant's `scheduleStatus` is `2.3`.
 */
const forcedOf = (forceSend: readonly ForceSend[] = []) => ({
  forceReply: forceSend.some((f) => f.organizer && f.value === "REPLY"),
  forceRequest: new Set(
    forceSend
      .filter((f) => !f.organizer && f.value === "REQUEST")
      .map((f) => f.address)
  ),
  ignored: new Set(
    forceSend
      .filter((f) => f.value !== (f.organizer ? "REPLY" : "REQUEST"))
      .map((f) => f.address)
  ),
});

/** An incoming event as a PUT stores it over `stored` (null for a new row), as ADR 0063 says. */
type Prepare = (
  stored: JSCalendarEvent | null,
  event: JSCalendarEvent
) => JSCalendarEvent;

/** The `Prepare` of a PUT: the server's replies kept, and an ignored SCHEDULE-FORCE-SEND marked. */
const preparing = (
  kept: KeptReplies,
  ignored: ReadonlySet<string>
): Prepare => {
  const marked = (event: JSCalendarEvent) =>
    ignored.size === 0 ? event : withScheduleStatus(event, ignored, ["2.3"]);
  return (stored, event) =>
    hasParticipants(event) || hasParticipants(stored)
      ? marked(withStoredReplies(stored, event, kept))
      : event;
};

/**
 * The rows a PUT writes over a stored resource: each incoming event merged (`mergeStored`) into the
 * stored row of its recurrence id, what the client saw as lines being `linesEventOf` that row, or
 * created, each through `prepare`; and the stored rows no incoming event names, destroyed.
 */
const resourceWrites = (
  store: AccountStore,
  found: FoundEvents,
  incoming: readonly JSCalendarEvent[],
  prepare: Prepare
) => {
  const records = store.getEvents(found.ids.map(String), OWNER);
  const byRecurrence = new Map(
    [...records.values()].map((record) => [
      record.event.recurrenceId ?? null,
      record,
    ])
  );
  const writes = incoming.map((event) => {
    const record = byRecurrence.get(event.recurrenceId ?? null);
    byRecurrence.delete(event.recurrenceId ?? null);
    if (!record) {
      return { event: prepare(null, event), id: null };
    }
    const merged = mergeStored(
      record.event,
      event,
      linesEventOf(record.event)
    ) as JSCalendarEvent;
    return {
      before: record.event,
      event: prepare(record.event, merged),
      id: record.id,
    };
  });
  return {
    destroy: [...byRecurrence.values()].map((record) => record.id),
    writes,
  };
};

/**
 * Why a PUT of `uid` is refused at the resource `found`, undefined for a new one: a precondition
 * not met, a change of UID, a derived name for a new resource, or a UID another resource holds.
 */
const putRefusal = (
  store: AccountStore,
  op: Op<"calendarPut">,
  found: FoundEvents | undefined,
  ref: EventRef,
  uid: string
): DavCalendarPut | null => {
  if (!meetsEventConditions(store, found, op)) {
    return { preconditionFailed: true };
  }
  if (found) {
    return found.uid === uid
      ? null
      : { uidConflict: { calendarId: op.calendarId, name: op.name } };
  }
  if ("id" in ref) {
    return refusal(
      "forbidden",
      "a new resource cannot take a name of the form <id>.ics"
    );
  }
  return holderOf(store, uid);
};

/**
 * What a PUT writes, each event through `preparing`: the client's events merged over `found`, or a
 * new resource at the op's name.
 */
const putWrites = (
  store: AccountStore,
  op: Op<"calendarPut">,
  found: FoundEvents | undefined,
  ignored: ReadonlySet<string>
) => {
  const merge = found !== undefined && op.ifScheduleTagMatch !== undefined;
  const prepare = preparing(keptReplies(store, merge), ignored);
  return found
    ? resourceWrites(store, found, op.events, prepare)
    : {
        destroy: [],
        href: op.name,
        writes: op.events.map((event) => ({
          event: prepare(null, event),
          id: null,
        })),
      };
};

/**
 * Creates the resource at a new name, or merges the client's events into the stored rows, keeping
 * their uid and name. A name of the derived form is never created, and a UID another resource holds,
 * or a change of UID, is `no-uid-conflict`. The write schedules as ADR 0063 says, and answers the
 * Schedule-Tag of a scheduling object resource.
 */
const calendarPut = (
  store: AccountStore,
  op: Op<"calendarPut">,
  sends: boolean
): DavCalendarPut => {
  const target = lookupEvents(store, op.calendarId, op.name);
  if ("refused" in target) {
    return target;
  }
  const { found, ref } = target;
  const uid = String(op.events[0]?.uid ?? "");
  const refused = putRefusal(store, op, found, ref, uid);
  if (refused) {
    return refused;
  }
  const { ignored, ...forced } = forcedOf(op.forceSend);
  const written = store.writeEventResource(
    op.calendarId,
    putWrites(store, op, found, ignored),
    { ...forced, sendNothing: !sends }
  );
  if (written.isErr()) {
    return eventWriteRefusal(store, uid, written.error);
  }
  const [after] = store.calendarObjects(op.calendarId, [ref]);
  return {
    created: !found,
    etag: etagOf(after?.change ?? 0),
    ...scheduleTagAfter(store, op.calendarId, ref, op.events),
  };
};

/** Destroys every row of the resource. */
const calendarDelete = (
  store: AccountStore,
  op: Op<"calendarDelete">,
  sends: boolean
): DavResult => {
  const target = lookupEvents(store, op.calendarId, op.name);
  if ("refused" in target) {
    return target;
  }
  const { found } = target;
  // A missing resource is 404 whatever the preconditions say (RFC 9110 §13.2.1).
  if (!found) {
    return { missing: true };
  }
  if (!meetsEventConditions(store, found, op)) {
    return { preconditionFailed: true };
  }
  const destroyed = store.writeEventResource(
    op.calendarId,
    { destroy: found.ids.map(String), writes: [] },
    { sendNothing: !sends }
  );
  return destroyed.isErr()
    ? eventWriteRefusal(store, found.uid, destroyed.error)
    : { deleted: true };
};

/** The rows of `source` written to `toCalendarId` under its name, over `replaced`'s rows. */
const moveRows = (
  store: AccountStore,
  toCalendarId: string,
  { found, ref }: { found: FoundEvents; ref: EventRef },
  replaced: FoundEvents | undefined
): DavCalendarMove => {
  const records = [...store.getEvents(found.ids.map(String), OWNER).values()];
  const moved = store.writeEventResource(toCalendarId, {
    destroy: replaced?.ids.map(String) ?? [],
    ...("href" in ref ? { href: ref.href } : {}),
    writes: records.map((record) => ({ event: record.event, id: record.id })),
  });
  return moved.isErr()
    ? eventWriteRefusal(store, found.uid, moved.error)
    : {
        created: replaced === undefined,
        ...scheduleTagAfter(
          store,
          toCalendarId,
          ref,
          records.map((record) => record.event)
        ),
      };
};

/**
 * Moves every row of the resource to the same name in another Calendar, as CalendarEvent/set's
 * change of calendarIds: the source records their removal and the destination their change. With
 * `overwrite`, a resource of that name in the destination is destroyed first.
 */
const calendarMove = (
  store: AccountStore,
  op: Op<"calendarMove">
): DavCalendarMove => {
  const source = lookupEvents(store, op.calendarId, op.name);
  // A missing resource is 404 whatever the preconditions say (RFC 9110 §13.2.1).
  if ("refused" in source || !source.found) {
    return { missing: true };
  }
  const { found, ref } = source;
  if (!meetsEventConditions(store, found, op)) {
    return { preconditionFailed: true };
  }
  const target = lookupEvents(store, op.toCalendarId, op.name);
  if ("refused" in target) {
    return target;
  }
  if (target.found && !op.overwrite) {
    return { preconditionFailed: true };
  }
  return moveRows(store, op.toCalendarId, { found, ref }, target.found);
};

/**
 * The owner's busy time in the window (ADR 0061): Principal/getAvailability's, over the Calendars
 * they include in their availability.
 */
const freeBusy = (db: Db, op: Op<"freeBusy">): DavResult => {
  const periods = busyPeriods(db, {
    held: calendarLetters({ mayReadFreeBusy: true }),
    principalId: null,
    window: { after: op.after, before: op.before },
  });
  return typeof periods === "string"
    ? refusal("tooLarge", "the window holds too many busy periods")
    : {
        periods: periods.map((period) => ({
          end: period.utcEnd,
          start: period.utcStart,
          status: period.busyStatus,
        })),
      };
};

/** Changes a Calendar's name, description, color, order or time zone, as Calendar/set would. */
const setCalendar = (store: AccountStore, op: Op<"setCalendar">): DavResult => {
  const patch = Object.fromEntries(
    (["name", "description", "color", "sortOrder", "timeZone"] as const)
      .filter((key) => op[key] !== undefined)
      .map((key) => [key, op[key]])
  );
  const updated = store.updateCalendar(op.calendarId, patch);
  if (updated.isErr()) {
    return refusal(
      updated.error._tag === "notFound" ? "notFound" : "invalid",
      updated.error.description ?? updated.error._tag
    );
  }
  return { set: true };
};

/** Destroys a Calendar and its events, as Calendar/set's destroy with onDestroyRemoveEvents. */
const deleteCalendar = (
  store: AccountStore,
  op: Op<"deleteCalendar">
): DavResult => {
  const destroyed = store.destroyCalendar(op.calendarId, true, OWNER);
  if (destroyed.isErr()) {
    return refusal(
      destroyed.error._tag === "notFound" ? "notFound" : "forbidden",
      destroyed.error.description ?? destroyed.error._tag
    );
  }
  return { deleted: true };
};

/**
 * A CalDAV write, for `answerDav` past its checks. Without `sends`, a PUT or DELETE that schedules
 * stores its change and sends nothing, each recipient marked `5.3` (ADR 0065).
 */
const answerCalendarWrite = (
  store: AccountStore,
  op: DavOp,
  sends: boolean
): DavResult => {
  switch (op.op) {
    case "calendarPut": {
      return calendarPut(store, op, sends);
    }
    case "calendarDelete": {
      return calendarDelete(store, op, sends);
    }
    case "calendarMove": {
      return calendarMove(store, op);
    }
    case "setCalendar": {
      return setCalendar(store, op);
    }
    case "deleteCalendar": {
      return deleteCalendar(store, op);
    }
    default: {
      return refusal("invalid", "unknown DAV op");
    }
  }
};

/** A CalDAV op, for `answerDav` past its checks: a read here, a write in `answerCalendarWrite`. */
const answerCalendarOp = (
  store: AccountStore,
  db: Db,
  op: DavOp,
  sends: boolean
): DavResult => {
  switch (op.op) {
    case "calendars": {
      return calendars(store);
    }
    case "calendarMembers": {
      return calendarMembers(store, op);
    }
    case "calendarMultiget": {
      return calendarMultiget(store, op);
    }
    case "calendarSync": {
      return calendarSync(store, op);
    }
    case "calendarGet": {
      return calendarGet(store, op);
    }
    case "calendarQuery": {
      return calendarQuery(store, db, op);
    }
    case "freeBusy": {
      return freeBusy(db, op);
    }
    case "calendarUserAddresses": {
      return { addresses: store.calendarUserAddresses() };
    }
    default: {
      return answerCalendarWrite(store, op, sends);
    }
  }
};

/**
 * One DAV op, in the Account's operation queue. Only the owner of this Personal Account is served
 * (ADR 0061, Scope of v1); a read-only app password writes nothing (ADR 0056), and a restricted one
 * only what its Permissions allow (`DAV_OP_NEEDS`, ADR 0065), refused here as the edge refuses it
 * before the call. Without `mail:send` a CalDAV write that schedules sends nothing.
 */
export const answerDav = (
  store: AccountStore,
  db: Db,
  ctx: InternalContext,
  op: DavOp
): DavResult => {
  if (ctx.ownsAccount !== true) {
    return refusal("forbidden", "DAV serves the owner's Personal Account");
  }
  const needs = DAV_OP_NEEDS[op.op];
  if (ctx.readOnly === true && needs !== "read") {
    return refusal("readOnly", "a read-only app password cannot write");
  }
  if (ctx.allow !== undefined && !ctx.allow.includes(needs)) {
    return refusal("readOnly", `this app password lacks ${needs}`);
  }
  switch (op.op) {
    case "books": {
      return books(store);
    }
    case "members": {
      return members(store, op);
    }
    case "multiget": {
      return multiget(store, op);
    }
    case "sync": {
      return sync(store, op);
    }
    case "get": {
      return get(store, op);
    }
    case "put": {
      return put(store, op);
    }
    case "delete": {
      return remove(store, op);
    }
    case "meCard": {
      return meCard(store);
    }
    case "setMeCard": {
      return setMeCard(store, op);
    }
    case "setBook": {
      return setBook(store, op);
    }
    default: {
      return answerCalendarOp(
        store,
        db,
        op,
        ctx.allow?.includes("mail:send") ?? true
      );
    }
  }
};
