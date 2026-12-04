// CalendarEvent/copy (JMAP Calendars 5.10, RFC 8620 §5.4) between two Accounts of the caller, as
// ContactCard/copy: the source's events are read in one go, bounded by their stored sizes, then each
// copy is a create in this Account; onSuccessDestroyOriginal has the source destroy the originals.
import { isObject } from "@cubby/calendar";
import type { JSCalendarEvent } from "@cubby/calendar";
import { Result } from "@cubby/result";
import type {
  AccountStore,
  EventInput,
  QuotaCheck,
  Subscriber,
} from "@cubby/store";

import { jmapError } from "../core/errors";
import type { JmapError } from "../core/errors";
import type { AccountBinding, Args, MethodContext } from "../core/types";
import { stateOf, subscriberOf, wire } from "../mail/common";
import {
  batchCopies,
  copyMethod,
  copySourceOf,
  destroyOriginalsOf,
} from "../mail/copy";
import type { CopyItem, CopyType } from "../mail/copy";
import { eventViewer } from "./calendar-event";

/** The most JSON octets of source events one call reads (docs/jmap-conformance.md item CAL15). */
const COPY_EVENT_BYTES = 8 * 1024 * 1024;

/**
 * A source event as a copy may use it: the event, `null` when it does not exist for the caller
 * (a secret event among them), or "private" when the caller sees only its metadata (5.10).
 */
type SourceEvent = JSCalendarEvent | null | "private";

/** The source's state and events, by id, as one read of either kind of source gives them. */
interface EventSource {
  state: string;
  events: Readonly<Record<string, SourceEvent>>;
}

/** Whether the caller is the Account's owner, who sees every event whole. */
const ownerOf = (source: { subscriber?: Subscriber }): boolean =>
  (source.subscriber ?? null) === null;

/** The source events of a local source Account, by their stored sizes first, as the caller sees them. */
export const readSourceEvents = (
  source: { store: AccountStore; subscriber?: Subscriber },
  ids: readonly string[]
): EventSource | "tooLarge" => {
  const read = source.store.getEventsWithin(
    ids,
    eventViewer(source),
    COPY_EVENT_BYTES
  );
  if (read.isErr()) {
    return "tooLarge";
  }
  const owner = ownerOf(source);
  const sourceEvent = (id: string): SourceEvent => {
    const event = read.value.get(id)?.event;
    const privacy = event?.privacy ?? "public";
    if (!event || owner || privacy === "public") {
      return event ?? null;
    }
    return privacy === "secret" ? null : "private";
  };
  return {
    events: Object.fromEntries(ids.map((id) => [id, sourceEvent(id)])),
    state: stateOf(source.store, "CalendarEvent", source.subscriber ?? null),
  };
};

/**
 * One copy's event and Calendar (RFC 8620 §5.4): the item's properties over the original's, `id`
 * naming the original, a null removing one. A copy without `calendarIds` goes in `defaults`, this
 * Account's default Calendar; the store refuses a uid this Account holds and, for a sharee, a
 * privacy other than public.
 */
const inputOf = (
  source: EventSource,
  item: Record<string, unknown>,
  defaults: () => string[]
): Result<EventInput, JmapError> => {
  const { calendarIds, id, isDraft, ...overrides } = item;
  const original =
    typeof id === "string" && Object.hasOwn(source.events, id)
      ? source.events[id]
      : null;
  if (original === "private") {
    return Result.err(
      jmapError(
        "forbidden",
        "a private event of another's calendar cannot be copied"
      )
    );
  }
  if (!original) {
    return Result.err(
      jmapError("notFound", `CalendarEvent ${String(id)} not found`)
    );
  }
  const [calendarId, ...others] =
    calendarIds === undefined
      ? defaults()
      : Object.keys(isObject(calendarIds) ? calendarIds : {});
  if (calendarId === undefined || others.length > 0) {
    return Result.err(
      jmapError("invalidProperties", "an event is in exactly one calendar", {
        properties: ["calendarIds"],
      })
    );
  }
  const event = Object.fromEntries(
    Object.entries({ ...original, ...overrides }).filter(([, v]) => v !== null)
  );
  return Result.ok({ calendarId, event, isDraft: isDraft === true });
};

/** The copies, created in one batch (`createEvents`). */
const copyAll = (
  ctx: MethodContext,
  source: EventSource,
  items: readonly CopyItem[],
  quota: QuotaCheck
): [CopyItem, Result<Args, JmapError>][] => {
  let defaults: string[] | null = null;
  const defaultCalendar = () => {
    defaults ??= ctx.store
      .listCalendars()
      .filter((c) => c.isDefault)
      .map((c) => c.id);
    return defaults;
  };
  return batchCopies(
    items.map((entry) => [entry, inputOf(source, entry[1], defaultCalendar)]),
    (inputs) => ctx.store.createEvents(inputs, eventViewer(ctx), quota),
    (_, created) => {
      const made = wire(created);
      return made.isErr()
        ? made
        : Result.ok({ id: made.value.id, ...made.value.set });
    }
  );
};

const EVENTS: CopyType = {
  destroy: (source, id) => source.store.destroyEvent(id, eventViewer(source)),
  state: (source) =>
    stateOf(source.store, "CalendarEvent", source.subscriber ?? null),
  type: "CalendarEvent",
};

/**
 * The implicit CalendarEvent/set of onSuccessDestroyOriginal (`destroyOriginalsOf`); the source
 * Account object calls it too, for a copy another Account object made.
 */
export const destroyEventOriginals = (
  source: Pick<AccountBinding, "accountId" | "store" | "subscriber">,
  ids: readonly string[],
  ifInState: string | null | undefined
): [string, Args] => destroyOriginalsOf(EVENTS, source, ids, ifInState);

export const calendarEventCopyMethods = {
  copy: copyMethod<EventSource, QuotaCheck>({
    copy: (ctx, source, items, quota) =>
      copyAll(ctx, source, items, quota ?? ctx.store.contentQuota()),
    kind: EVENTS,
    // The call's copies share one soft-limit check (ADR 0028).
    prepare: (ctx) => Promise.resolve(ctx.store.contentQuota()),
    sourceOf: (ctx, input) =>
      copySourceOf(
        ctx,
        input,
        { destroy: destroyEventOriginals, read: readSourceEvents },
        (remote, ids) => ({
          destroy: (copied, ifInState) =>
            remote.destroyEvents(copied, ifInState),
          read: () => remote.readEvents(ids),
          role: remote.role,
        })
      ),
    tooLarge: `the events to copy pass ${COPY_EVENT_BYTES} octets; copy fewer at a time`,
    view: subscriberOf,
  }),
};
