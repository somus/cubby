// The AccountStore's CalDAV resource writes, scheduling and iTIP (ADR 0063).
import { hasParticipants } from "@cubby/calendar";
import type { JSCalendarEvent } from "@cubby/calendar";
import { Result } from "@cubby/result";
import type { Forbidden, NotFound } from "@cubby/result";

import { contentQuota, readSettings } from "../core/account-store";
import type { StoreContext } from "../core/context";
import { mutate } from "../core/transaction";
import type { QuotaCheck, Tx } from "../core/tx";
import {
  createEventIn,
  destroyEventIn,
  readEvents,
  replaceEventIn,
  setScheduleStatusIn,
} from "./calendar-events";
import type {
  EventRecord,
  EventViewer,
  EventWriteError,
} from "./calendar-events";
import { applyItipIn, itipCappedIn } from "./calendar-itip";
import type { ItipInput, ItipOutcome } from "./calendar-itip";
import { scheduleIn } from "./scheduling";
import type {
  EventChange,
  ScheduleError,
  ScheduleMode,
  Unsent,
} from "./scheduling";

/** Destroys the rows of `ids` as their owner; returns each one's change, the event it held. */
const destroyRows = (
  ctx: StoreContext,
  tx: Tx,
  ids: readonly string[]
): Result<EventChange[], NotFound | Forbidden> => {
  const changes: EventChange[] = [];
  for (const id of ids) {
    const destroyed = destroyEventIn(ctx.db, tx, id, { owner: true });
    if (destroyed.isErr()) {
      return Result.err(destroyed.error);
    }
    const before = JSON.parse(destroyed.value) as JSCalendarEvent;
    changes.push({ after: null, before });
  }
  return Result.ok(changes);
};

/** One row of a CalDAV resource, as its owner: replaced, or created at `href`; returns its id. */
const writeResourceRow = (
  ctx: StoreContext,
  tx: Tx,
  calendarId: string,
  {
    event,
    href,
    id,
    quota,
  }: {
    event: JSCalendarEvent;
    href: string | undefined;
    id: string | null;
    quota: QuotaCheck;
  }
): Result<string, NotFound | Forbidden | EventWriteError> => {
  const viewer: EventViewer = { owner: true };
  return id === null
    ? createEventIn(
        ctx.db,
        tx,
        { calendarId, event, ...(href === undefined ? {} : { href }) },
        viewer,
        quota
      ).map((made) => made.id)
    : replaceEventIn(ctx.db, tx, id, { calendarId, event }, viewer, quota).map(
        () => id
      );
};

/**
 * An event's shared row, whoever asks, without any User's own values: what a scheduled change
 * compares, so a sharee's per-user values never send anything (JMAP Calendars 5.4).
 */
export const storedEvent = (
  ctx: StoreContext,
  eventId: string
): EventRecord | null =>
  readEvents(ctx.db, [eventId], { owner: true }).get(eventId) ?? null;

/** `storedEvent`'s event alone, or null: the shared event a scheduled change sends. */
export const sharedEvent = (
  ctx: StoreContext,
  eventId: string
): JSCalendarEvent | null => storedEvent(ctx, eventId)?.event ?? null;

/** Each status of `unsent` set on its recipients of the event (`setScheduleStatusIn`). */
const markUnsent = (
  ctx: StoreContext,
  tx: Tx,
  eventId: string,
  unsent: readonly Unsent[]
): Result<void, EventWriteError> => {
  for (const status of new Set(unsent.map((u) => u.status))) {
    const addresses = unsent
      .filter((u) => u.status === status)
      .map((u) => u.address);
    const set = setScheduleStatusIn(
      ctx.db,
      tx,
      eventId,
      addresses,
      [status],
      contentQuota(ctx)
    );
    if (set.isErr()) {
      return Result.err(set.error);
    }
  }
  return Result.ok();
};

/**
 * A CalDAV write's scheduling (ADR 0063), in its transaction: each row with participants before
 * or after, its stored event read back, goes through `scheduleIn` as a JMAP change does, but never
 * refused; each recipient it could not send to gets its status on the row. A row without
 * participants costs nothing.
 */
const scheduleRows = (
  ctx: StoreContext,
  tx: Tx,
  changes: readonly EventChange[],
  forced: Omit<ScheduleMode, "lenient">
): Result<void, ScheduleError | EventWriteError> => {
  for (const change of changes) {
    if (!(hasParticipants(change.before) || hasParticipants(change.after))) {
      continue;
    }
    const { eventId } = change;
    const after = eventId === undefined ? null : sharedEvent(ctx, eventId);
    const sent = scheduleIn(
      ctx.db,
      tx,
      readSettings(ctx),
      { ...change, after },
      { ...forced, lenient: true }
    );
    if (sent.isErr()) {
      return Result.err(sent.error);
    }
    const marked =
      eventId === undefined
        ? Result.ok()
        : markUnsent(ctx, tx, eventId, sent.value);
    if (marked.isErr()) {
      return marked;
    }
  }
  return Result.ok();
};

export const writeEventResource = (
  ctx: StoreContext,
  calendarId: string,
  resource: {
    href?: string;
    writes: readonly {
      id: string | null;
      event: JSCalendarEvent;
      before?: JSCalendarEvent;
    }[];
    destroy: readonly string[];
  },
  schedule?: Omit<ScheduleMode, "lenient">
): Result<void, NotFound | Forbidden | EventWriteError | ScheduleError> =>
  mutate(
    ctx,
    (
      tx
    ): Result<void, NotFound | Forbidden | EventWriteError | ScheduleError> => {
      const destroyed = destroyRows(ctx, tx, resource.destroy);
      if (destroyed.isErr()) {
        return destroyed;
      }
      const changes = destroyed.value;
      const quota = contentQuota(ctx);
      for (const write of resource.writes) {
        const written = writeResourceRow(ctx, tx, calendarId, {
          ...write,
          href: resource.href,
          quota,
        });
        if (written.isErr()) {
          return written;
        }
        // The event as written stands for the stored one until it is read back, if it schedules.
        changes.push({
          after: write.event,
          before: write.before ?? null,
          eventId: written.value,
        });
      }
      const replaced = resource.writes.flatMap(({ id }) =>
        id === null ? [] : [id]
      );
      if (resource.href !== undefined && replaced.length > 0) {
        ctx.db.run(
          "UPDATE calendar_events SET href = ? WHERE id IN (SELECT value FROM json_each(?))",
          resource.href,
          JSON.stringify(replaced.map(Number))
        );
      }
      return schedule ? scheduleRows(ctx, tx, changes, schedule) : Result.ok();
    }
  );

export const itipCapped = (ctx: StoreContext, sender: string): boolean =>
  itipCappedIn(ctx.db, ctx.now(), sender);

export const applyItip = (
  ctx: StoreContext,
  input: ItipInput
): Result<ItipOutcome, EventWriteError> =>
  mutate(ctx, (tx) => applyItipIn(ctx.db, tx, input, contentQuota(ctx)));

export const setScheduleStatus = (
  ctx: StoreContext,
  eventId: string,
  addresses: readonly string[],
  status: readonly string[]
): Result<void, EventWriteError> =>
  mutate(ctx, (tx) =>
    setScheduleStatusIn(
      ctx.db,
      tx,
      eventId,
      addresses,
      status,
      contentQuota(ctx)
    )
  );
