// The AccountStore's CalendarEvents.
import { Result } from "@cubby/result";
import type { Forbidden, NotFound, TooLarge } from "@cubby/result";

import { contentQuota, readSettings } from "../core/account-store";
import type { StoreContext } from "../core/context";
import { mutate } from "../core/transaction";
import type { QuotaCheck } from "../core/tx";
import {
  createEventIn,
  createEventsIn,
  destroyEventIn,
  readEvents,
  readEventsWithin,
  replaceEventIn,
} from "./calendar-events";
import type {
  EventCreated,
  EventInput,
  EventRecord,
  EventSet,
  EventViewer,
  EventWriteError,
} from "./calendar-events";
import { sharedEvent, storedEvent } from "./event-dav-store";
import { scheduleIn } from "./scheduling";
import type { ScheduleError } from "./scheduling";

export const getEvents = (
  ctx: StoreContext,
  ids: readonly string[],
  viewer: EventViewer
): Map<string, EventRecord> => readEvents(ctx.db, ids, viewer);

export const getEventsWithin = (
  ctx: StoreContext,
  ids: readonly string[],
  viewer: EventViewer,
  budget: number
): Result<Map<string, EventRecord>, TooLarge> =>
  readEventsWithin(ctx.db, ids, viewer, budget);

export const listEventIds = (
  ctx: StoreContext,
  viewer: EventViewer
): string[] => {
  const access = viewer.owner ? undefined : viewer.access;
  return ctx.db
    .exec<{ id: number }>(
      access === undefined
        ? "SELECT id FROM calendar_events WHERE ? OR privacy <> 'secret' ORDER BY id"
        : `SELECT id FROM calendar_events WHERE ? OR privacy <> 'secret'
             AND calendarId IN (SELECT value FROM json_each(?)) ORDER BY id`,
      Number(viewer.owner),
      ...(access === undefined ? [] : [JSON.stringify([...access.readable])])
    )
    .map((row) => String(row.id));
};

export const createEvent = (
  ctx: StoreContext,
  input: EventInput,
  viewer: EventViewer,
  quota: QuotaCheck = contentQuota(ctx),
  schedule = false
): Result<{ id: string; set: EventSet }, EventWriteError | ScheduleError> =>
  mutate(
    ctx,
    (
      tx
    ): Result<
      { id: string; set: EventSet },
      EventWriteError | ScheduleError
    > => {
      const created = createEventIn(ctx.db, tx, input, viewer, quota);
      if (created.isErr() || !schedule || input.isDraft === true) {
        return created;
      }
      const sent = scheduleIn(ctx.db, tx, readSettings(ctx), {
        after: sharedEvent(ctx, created.value.id),
        before: null,
        eventId: created.value.id,
      });
      return sent.isErr() ? Result.err(sent.error) : created;
    }
  );

export const createEvents = (
  ctx: StoreContext,
  inputs: readonly EventInput[],
  viewer: EventViewer,
  quota: QuotaCheck = contentQuota(ctx)
): EventCreated[] =>
  mutate(ctx, (tx) =>
    Result.ok(createEventsIn(ctx.db, tx, inputs, viewer, quota))
  ).unwrap();

export const replaceEvent = (
  ctx: StoreContext,
  eventId: string,
  input: EventInput,
  viewer: EventViewer,
  quota: QuotaCheck = contentQuota(ctx),
  schedule = false
): Result<EventSet, NotFound | Forbidden | EventWriteError | ScheduleError> =>
  mutate(
    ctx,
    (
      tx
    ): Result<
      EventSet,
      NotFound | Forbidden | EventWriteError | ScheduleError
    > => {
      const before = schedule ? storedEvent(ctx, eventId) : null;
      const set = replaceEventIn(ctx.db, tx, eventId, input, viewer, quota);
      if (set.isErr() || before === null || (input.isDraft ?? before.isDraft)) {
        return set;
      }
      const sent = scheduleIn(ctx.db, tx, readSettings(ctx), {
        after: sharedEvent(ctx, eventId),
        before: before.isDraft ? null : before.event,
        eventId,
      });
      return sent.isErr() ? Result.err(sent.error) : set;
    }
  );

export const destroyEvent = (
  ctx: StoreContext,
  eventId: string,
  viewer: EventViewer,
  schedule = false
): Result<void, NotFound | Forbidden | ScheduleError> =>
  mutate(ctx, (tx): Result<void, NotFound | Forbidden | ScheduleError> => {
    const before = schedule ? storedEvent(ctx, eventId) : null;
    const destroyed = destroyEventIn(ctx.db, tx, eventId, viewer);
    if (destroyed.isErr()) {
      return Result.err(destroyed.error);
    }
    if (before === null || before.isDraft) {
      return Result.ok();
    }
    const sent = scheduleIn(ctx.db, tx, readSettings(ctx), {
      after: null,
      before: before.event,
    });
    return sent.isErr() ? Result.err(sent.error) : Result.ok();
  });
