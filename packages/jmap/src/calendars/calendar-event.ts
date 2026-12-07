// CalendarEvent/get, /changes and /set (JMAP Calendars 5.7 to 5.9) over the store's events
// (ADR 0027). The store checks the Event and keeps its rules; this layer maps JMAP's own properties
// (`id`, `calendarIds`, `isDraft`, `isOrigin`, `baseEventId`, `utcStart`, `utcEnd`), applies
// PatchObjects, and turns a change through a synthetic id into a change of its override.
import {
  formatDuration,
  formatLocal,
  isObject,
  parseUtc,
  toLocal,
  toUtc,
  parseLocal,
  isTimeZoneId,
} from "@cubby/calendar";
import type { JSCalendarEvent, Meter } from "@cubby/calendar";
import { Result } from "@cubby/result";
import { mayWriteEvent, originChecker } from "@cubby/store";
import type { EventRecord, EventViewer, QuotaCheck } from "@cubby/store";
import { z } from "zod";

import { overBudget } from "../core/budget";
import { jmapError } from "../core/errors";
import type { JmapError } from "../core/errors";
import { applyPatch, checkPaths } from "../core/patch";
import { lacking } from "../core/permissions";
import { rightsPerObject } from "../core/share-with";
import type {
  Args,
  MethodContext,
  MethodNeeds,
  MethodResult,
} from "../core/types";
import {
  changesHandler,
  createEach,
  destroyEach,
  GetArgs,
  parseArgs,
  resolveId,
  SET_ARGS,
  setResponse,
  startWriteSet,
  stateOf,
  subscriberOf,
  parseGet,
  updateEach,
  wire,
} from "../mail/common";
import {
  askedOccurrences,
  baseIdOf,
  callMeter,
  hasOccurrence,
  parseSyntheticId,
  renderEvent,
} from "./event-view";
import type { Viewer } from "./event-view";
import { applyOverridePatch, destroyOccurrence } from "./occurrence-set";
import {
  authorOf,
  calendarAccess,
  calendarChangesReader,
  shareeIdentities,
} from "./sharing";
import type { CalendarCtx } from "./sharing";

/**
 * Whose view the call takes: the Account's owner, or a sharee with their own per-user values
 * (store `EventViewer`).
 */
export const eventViewer = (ctx: CalendarCtx): EventViewer => {
  const userId = subscriberOf(ctx);
  if (userId === null) {
    return { owner: true };
  }
  const access = calendarAccess(ctx);
  const author = authorOf(ctx);
  return {
    owner: false,
    // A sharee acts as themselves, not for the owner, so their new event seeds nothing of the
    // owner's copy (ADR 0031); a delegate's does (CAL2).
    personalAccount: ctx.sharedAccount !== true && ctx.sharesOnly !== true,
    userId,
    ...(access === undefined ? {} : { access }),
    ...(author === undefined ? {} : { author }),
  };
};

/**
 * The caller's own calendar addresses, lowercased, from their Participant identities: a caller with
 * per-Calendar rights their own Addresses (conformance item CAL8), anyone else's the Account's.
 */
const ownAddresses = (ctx: MethodContext): Set<string> =>
  new Set(
    (rightsPerObject(ctx)
      ? shareeIdentities(ctx)
      : ctx.store.listParticipantIdentities(subscriberOf(ctx))
    ).map((identity) => identity.calendarAddress.toLowerCase())
  );

export const viewerOf = (ctx: MethodContext): Viewer => {
  const access = calendarAccess(ctx);
  const writes = ctx.role !== "reader";
  return {
    addresses: ownAddresses(ctx),
    isOrigin: originChecker(ctx.db),
    writes:
      access === undefined
        ? () => writes
        : (record) =>
            mayWriteEvent(access, Number(record.calendarId), record.event),
  };
};

const UtcDate = z
  .string()
  .refine((value) => parseUtc(value) !== null, "must be a UTCDate");
const TimeZone = z
  .string()
  .refine((value) => isTimeZoneId(value), "must be an IANA time zone");

const EventGetArgs = GetArgs.extend({
  recurrenceOverridesAfter: UtcDate.nullable().optional(),
  recurrenceOverridesBefore: UtcDate.nullable().optional(),
  reduceParticipants: z.boolean().optional(),
  timeZone: TimeZone.optional(),
});

/** How CalendarEvent/get's arguments shape each event of `ids` it renders. */
const shapeOf = (
  input: z.infer<typeof EventGetArgs>,
  ids: readonly string[]
) => ({
  occurs: askedOccurrences(ids, callMeter()),
  properties: input.properties,
  recurrenceOverridesAfter: parseUtc(input.recurrenceOverridesAfter),
  recurrenceOverridesBefore: parseUtc(input.recurrenceOverridesBefore),
  reduceParticipants: input.reduceParticipants ?? false,
  timeZone: input.timeZone ?? "Etc/UTC",
});

const calendarEventGet = (args: Args, ctx: MethodContext): MethodResult => {
  const viewer = eventViewer(ctx);
  const parsed = parseGet(
    EventGetArgs,
    args,
    ctx,
    () => ctx.store.listEventIds(viewer),
    "events"
  );
  if (parsed.isErr()) {
    return parsed;
  }
  const { asked, input } = parsed.value;
  const ids = asked.flatMap((raw) => {
    const id = resolveId(ctx, raw);
    return id === null ? [] : [id];
  });
  // The events' stored sizes come before any JSON is read (docs/jmap-conformance.md item Q8).
  const read = ctx.store.getEventsWithin(
    ids.map(baseIdOf),
    viewer,
    ctx.responseBudget?.remaining ?? Number.MAX_SAFE_INTEGER
  );
  if (read.isErr()) {
    return Result.err(overBudget());
  }
  const state = stateOf(ctx.store, "CalendarEvent", subscriberOf(ctx));
  const shape = shapeOf(input, ids);
  const who = viewerOf(ctx);
  const list: Record<string, unknown>[] = [];
  const notFound: string[] = [];
  for (const raw of asked) {
    const id = resolveId(ctx, raw);
    const record = id === null ? undefined : read.value.get(baseIdOf(id));
    const shown = record ? renderEvent(record, String(id), shape, who) : null;
    if (shown) {
      list.push(shown);
    } else {
      notFound.push(raw);
    }
  }
  return Result.ok({ accountId: ctx.accountId, list, notFound, state });
};

const SetArgs = z.object({
  ...SET_ARGS,
  sendSchedulingMessages: z.boolean().optional(),
});

const invalid = (property: string, description: string) =>
  Result.err(
    jmapError("invalidProperties", description, { properties: [property] })
  );

const CALENDARS = "calendarIds";

/** A `calendarIds` set: exactly one Calendar (`maxCalendarsPerEvent` 1), its value true. */
const calendarOf = (
  ctx: MethodContext,
  value: unknown
): Result<string, JmapError> => {
  if (!isObject(value) || !Object.values(value).every((v) => v === true)) {
    return invalid(CALENDARS, "calendarIds must be a set of ids, each true");
  }
  const ids = Object.keys(value).map((raw) => resolveId(ctx, raw));
  const [only] = ids;
  if (ids.length !== 1 || only === null || only === undefined) {
    return invalid(
      CALENDARS,
      "an event is in exactly one known calendar (maxCalendarsPerEvent 1)"
    );
  }
  return Result.ok(only);
};

/** JMAP's server-set properties: refused on a create, dropped from an update when unchanged. */
const SERVER_SET = ["id", "baseEventId", "isOrigin"];

/** Whether `utcStart` or `utcEnd` comes with its local twin, `start` or `duration`. */
const utcClashes = (event: JSCalendarEvent): boolean =>
  (event.utcStart !== undefined && event.start !== undefined) ||
  (event.utcEnd !== undefined && event.duration !== undefined);

/** The Account's time zone, else Etc/UTC, read once a call. */
const accountZones = new WeakMap<MethodContext, string>();
const accountZone = (ctx: MethodContext): string => {
  let zone = accountZones.get(ctx);
  if (zone === undefined) {
    zone = ctx.store.settings().timeZone ?? "Etc/UTC";
    accountZones.set(ctx, zone);
  }
  return zone;
};

/**
 * The time zone of an event that sets none: its Calendar's as the caller has it, else the
 * Account's, else Etc/UTC.
 */
const calendarZone = (ctx: MethodContext, calendarId: string): string =>
  ctx.store.getCalendar(calendarId, subscriberOf(ctx))?.timeZone ??
  accountZone(ctx);

/**
 * The instants `utcStart` and `utcEnd` name, the start read from the local `start` in `zone` when
 * `utcStart` is absent; null when either is no UTCDate or the end comes before the start.
 */
const utcSpanOf = (
  utcStart: unknown,
  utcEnd: unknown,
  start: unknown,
  zone: string
): { start: number; end: number | null } | null => {
  const from =
    utcStart === undefined
      ? toUtc(parseLocal(start) ?? 0, zone)
      : parseUtc(utcStart);
  if (from === null || utcEnd === undefined) {
    return from === null ? null : { end: null, start: from };
  }
  const end = parseUtc(utcEnd);
  return end === null || end < from ? null : { end, start: from };
};

/**
 * `utcStart` and `utcEnd` turned into `start` and `duration` (5.9) in the event's time zone, set
 * from the Calendar's, the Account's or to Etc/UTC when the event has none; each may not come with its local twin.
 */
const fromUtc = (
  ctx: MethodContext,
  event: JSCalendarEvent,
  calendarId: string,
  set: Args
): Result<JSCalendarEvent, JmapError> => {
  const { utcStart, utcEnd, ...rest } = event;
  if (utcStart === undefined && utcEnd === undefined) {
    return Result.ok(event);
  }
  if (utcClashes(event)) {
    return invalid(
      "utcStart",
      "utcStart and utcEnd may not come with start and duration"
    );
  }
  const out: JSCalendarEvent = { ...rest };
  if (typeof out.timeZone !== "string") {
    out.timeZone = calendarZone(ctx, calendarId);
    set.timeZone = out.timeZone;
  }
  const zone = String(out.timeZone);
  const span = utcSpanOf(utcStart, utcEnd, out.start, zone);
  if (span === null) {
    return invalid(
      "utcStart",
      "utcStart and utcEnd must be UTCDates, utcEnd not before utcStart"
    );
  }
  if (utcStart !== undefined) {
    out.start = formatLocal(toLocal(span.start, zone));
  }
  if (span.end !== null) {
    out.duration = formatDuration(span.end - span.start);
  }
  return Result.ok(out);
};

/** The `id` and `isOrigin` a create reports beside what the store set (RFC 8620 §5.3). */
const reported = (ctx: MethodContext, id: string): Args => {
  const record = ctx.store.getEvents([id], eventViewer(ctx)).get(id);
  return record ? { isOrigin: originChecker(ctx.db)(record.event) } : {};
};

const createOne = (
  ctx: MethodContext,
  raw: Record<string, unknown>,
  send: boolean,
  quota: QuotaCheck
): Result<Args, JmapError> => {
  const refused = SERVER_SET.find(
    (name) => raw[name] !== undefined && raw[name] !== null
  );
  if (refused !== undefined) {
    return invalid(refused, `${refused} is set by the server`);
  }
  // 5.9: a null top-level property on create is the same as leaving it out.
  const given = Object.fromEntries(
    Object.entries(raw).filter(
      ([name, value]) => value !== null && !SERVER_SET.includes(name)
    )
  );
  const { [CALENDARS]: calendars, isDraft, ...rest } = given;
  const calendarId = calendarOf(ctx, calendars);
  if (calendarId.isErr()) {
    return calendarId;
  }
  if (isDraft !== undefined && typeof isDraft !== "boolean") {
    return invalid("isDraft", "isDraft must be a Boolean");
  }
  const set: Args = {};
  const event = fromUtc(ctx, rest, calendarId.value, set);
  if (event.isErr()) {
    return event;
  }
  const created = wire(
    ctx.store.createEvent(
      {
        calendarId: calendarId.value,
        event: event.value,
        isDraft: isDraft ?? false,
      },
      eventViewer(ctx),
      quota,
      send
    )
  );
  if (created.isErr()) {
    return created;
  }
  return Result.ok({
    id: created.value.id,
    ...set,
    ...created.value.set,
    ...reported(ctx, created.value.id),
  });
};

/**
 * The event's Calendar after a patch: a whole `calendarIds`, or `calendarIds/<id>` paths that add
 * (true) or remove (null) one, leaving exactly one.
 */
const patchedCalendar = (
  ctx: MethodContext,
  current: string,
  patch: Record<string, unknown>
): Result<string, JmapError> => {
  if (patch[CALENDARS] !== undefined) {
    return calendarOf(ctx, patch[CALENDARS]);
  }
  const calendars = new Set([current]);
  for (const [path, value] of Object.entries(patch)) {
    if (!path.startsWith(`${CALENDARS}/`)) {
      continue;
    }
    const id = resolveId(ctx, path.slice(CALENDARS.length + 1));
    if (id === null || (value !== true && value !== null)) {
      return invalid(CALENDARS, `${path} must be true or null, on a known id`);
    }
    if (value === true) {
      calendars.add(id);
    } else {
      calendars.delete(id);
    }
  }
  return calendarOf(
    ctx,
    Object.fromEntries([...calendars].map((id) => [id, true]))
  );
};

/** JMAP's own paths in a patch, which are not the event's. */
const isOwnPath = (path: string): boolean =>
  path === CALENDARS ||
  path.startsWith(`${CALENDARS}/`) ||
  path === "isDraft" ||
  SERVER_SET.includes(path);

/** Drops a repeated server-set or computed value, as RFC 8620 §5.3 allows. */
const unchangedDropped = (
  ctx: MethodContext,
  record: EventRecord,
  id: string,
  patch: Record<string, unknown>,
  meter: Meter
): Record<string, unknown> => {
  const current = renderEvent(
    record,
    id,
    {
      occurs: (shown, recurrenceId) =>
        hasOccurrence(shown.event, recurrenceId, meter),
      properties: ["isOrigin", "utcStart", "utcEnd"],
      recurrenceOverridesAfter: null,
      recurrenceOverridesBefore: null,
      reduceParticipants: false,
      timeZone: "Etc/UTC",
    },
    viewerOf(ctx)
  );
  return Object.fromEntries(
    Object.entries(patch).filter(
      ([name, value]) =>
        !(
          ["id", "isOrigin", "utcStart", "utcEnd"].includes(name) &&
          current?.[name] === value
        )
    )
  );
};

/** An update's patch, refused when it sets a server-set property or a non-Boolean isDraft. */
const refusedPatch = (
  patch: Record<string, unknown>
): Result<void, JmapError> => {
  const refused = SERVER_SET.find((name) => patch[name] !== undefined);
  if (refused !== undefined) {
    return invalid(refused, `${refused} is set by the server`);
  }
  if (utcClashes(patch)) {
    return invalid(
      "utcStart",
      "utcStart and utcEnd may not come with start and duration"
    );
  }
  return patch.isDraft === undefined || typeof patch.isDraft === "boolean"
    ? Result.ok()
    : invalid("isDraft", "isDraft must be a Boolean");
};

/**
 * The stored event without the local twin of a `utcStart` or `utcEnd` the patch sets, so the
 * patched event carries only the UTC one, which `fromUtc` turns back into `start` or `duration`.
 */
const withoutLocalTwins = (
  event: JSCalendarEvent,
  patch: Record<string, unknown>
): JSCalendarEvent => {
  const out = { ...event };
  if (patch.utcStart !== undefined) {
    Reflect.deleteProperty(out, "start");
  }
  if (patch.utcEnd !== undefined) {
    Reflect.deleteProperty(out, "duration");
  }
  return out;
};

/** An update of a stored event: its PatchObject applied, its Calendar and draft flag mapped. */
const updateBase = (
  ctx: MethodContext,
  record: EventRecord,
  patch: Record<string, unknown>,
  send: boolean,
  quota: QuotaCheck
): Result<Args, JmapError> => {
  const refused = refusedPatch(patch);
  if (refused.isErr()) {
    return refused;
  }
  const calendarId = patchedCalendar(ctx, record.calendarId, patch);
  if (calendarId.isErr()) {
    return calendarId;
  }
  const { isDraft } = patch;
  const applied = applyPatch(
    withoutLocalTwins(record.event, patch),
    Object.fromEntries(
      Object.entries(patch).filter(([path]) => !isOwnPath(path))
    )
  );
  if (applied.isErr()) {
    return applied;
  }
  const set: Args = {};
  const event = fromUtc(ctx, applied.value, calendarId.value, set);
  if (event.isErr()) {
    return event;
  }
  const replaced = wire(
    ctx.store.replaceEvent(
      record.id,
      {
        calendarId: calendarId.value,
        event: event.value,
        ...(typeof isDraft === "boolean" ? { isDraft } : {}),
      },
      eventViewer(ctx),
      quota,
      send
    )
  );
  return replaced.isErr() ? replaced : Result.ok({ ...set, ...replaced.value });
};

const updateOne = (
  ctx: MethodContext,
  id: string,
  raw: Record<string, unknown>,
  send: boolean,
  meter: Meter,
  quota: QuotaCheck
): Result<Args, JmapError> => {
  const record = ctx.store
    .getEvents([baseIdOf(id)], eventViewer(ctx))
    .get(baseIdOf(id));
  if (!record) {
    return Result.err(jmapError("notFound"));
  }
  const patch = unchangedDropped(ctx, record, id, raw, meter);
  const paths = checkPaths(Object.keys(patch));
  if (paths.isErr()) {
    return paths;
  }
  const synthetic = parseSyntheticId(id);
  if (!synthetic) {
    return updateBase(ctx, record, patch, send, quota);
  }
  const event = applyOverridePatch(
    record.event,
    synthetic.recurrenceId,
    patch,
    meter
  );
  if (event.isErr()) {
    return event;
  }
  return wire(
    ctx.store.replaceEvent(
      record.id,
      { calendarId: record.calendarId, event: event.value },
      eventViewer(ctx),
      quota,
      send
    )
  ).map(() => ({}));
};

const destroyOne = (
  ctx: MethodContext,
  id: string,
  send: boolean,
  meter: Meter
): Result<void, JmapError> => {
  const viewer = eventViewer(ctx);
  const record = ctx.store.getEvents([baseIdOf(id)], viewer).get(baseIdOf(id));
  if (!record) {
    return Result.err(jmapError("notFound"));
  }
  const synthetic = parseSyntheticId(id);
  if (!synthetic) {
    return wire(ctx.store.destroyEvent(record.id, viewer, send));
  }
  const event = destroyOccurrence(record.event, synthetic.recurrenceId, meter);
  if (event.isErr()) {
    return event;
  }
  // Destroying an occurrence goes on past the soft limit, as every destroy does (ADR 0028).
  const replaced = wire(
    ctx.store.replaceEvent(
      record.id,
      { calendarId: record.calendarId, event: event.value },
      viewer,
      () => Result.ok(),
      send
    )
  );
  return replaced.isErr() ? replaced : Result.ok();
};

/**
 * What a restricted app password needs for CalendarEvent/set (ADR 0065): `sendSchedulingMessages`,
 * an argument of the whole call, also `mail:send`, so without it the call is refused rather than
 * stored unsent.
 */
export const CALENDAR_EVENT_SET_NEEDS = {
  all: ["calendars:write"],
  when: { sendSchedulingMessages: ["mail:send"] },
} as const satisfies MethodNeeds;

const calendarEventSet = (args: Args, ctx: MethodContext): MethodResult => {
  const parsed = parseArgs(SetArgs, args);
  if (parsed.isErr()) {
    return parsed;
  }
  const { create, update, destroy } = parsed.value;
  const send = parsed.value.sendSchedulingMessages ?? false;
  const refused = send
    ? lacking(ctx.allow, CALENDAR_EVENT_SET_NEEDS.when.sendSchedulingMessages)
    : null;
  if (refused !== null) {
    return Result.err(refused);
  }
  if (send && rightsPerObject(ctx)) {
    // Scheduling as the owner is send-as, a Grant power (ADR 0031, conformance item SH14).
    return Result.err(
      jmapError(
        "forbidden",
        "scheduling messages are sent only by the owner or a member of the Account"
      )
    );
  }
  // A sharee writes as their rights on each Calendar let them, which the store decides.
  const oldState = startWriteSet(
    ctx,
    "CalendarEvent",
    parsed.value,
    rightsPerObject(ctx)
  );
  if (oldState.isErr()) {
    return oldState;
  }
  // One soft-limit check for the call's writes (ADR 0028).
  const quota = ctx.store.contentQuota();
  const { created, notCreated } = createEach(ctx, create, (raw) =>
    createOne(ctx, raw, send, quota)
  );
  // One expansion meter for every synthetic id the call names.
  const meter = callMeter();
  const updates = updateEach(ctx, update, (id, patch) =>
    updateOne(ctx, id, patch, send, meter, quota)
  );
  const destroys = destroyEach(ctx, destroy, (id) =>
    destroyOne(ctx, id, send, meter)
  );
  return Result.ok(
    setResponse({
      accountId: ctx.accountId,
      created,
      newState: stateOf(ctx.store, "CalendarEvent", subscriberOf(ctx)),
      notCreated,
      oldState: oldState.value,
      ...updates,
      ...destroys,
    })
  );
};

/**
 * CalendarEvent/changes as the caller sees them: a caller with per-Calendar rights only of the
 * Calendars they read (`shareeCalendarChangesSince`), with removal records saying what left them.
 */
const eventChanges = changesHandler(
  "CalendarEvent",
  {},
  calendarChangesReader("CalendarEvent")
);

/**
 * CalendarEvent/changes (5.8). A secret event does not exist for a sharee (5.7), so for them one
 * created or updated is reported destroyed, as one turned secret must be; its id is all they learn.
 */
const calendarEventChanges = (args: Args, ctx: MethodContext): MethodResult => {
  const changes = eventChanges(args, ctx);
  if (changes.isErr() || eventViewer(ctx).owner) {
    return changes;
  }
  const { created, updated, destroyed } = changes.value as Record<
    "created" | "updated" | "destroyed",
    string[]
  >;
  const secret = ctx.store.secretEventIds([...created, ...updated]);
  if (secret.size === 0) {
    return changes;
  }
  return Result.ok({
    ...changes.value,
    created: created.filter((id) => !secret.has(id)),
    destroyed: [...destroyed, ...secret],
    updated: updated.filter((id) => !secret.has(id)),
  });
};

export const calendarEventMethods = {
  changes: calendarEventChanges,
  get: calendarEventGet,
  set: calendarEventSet,
};
