// The AccountStore's Calendars.
import { NotFound, Result } from "@cubby/result";
import type { InvalidProperties, OverQuota } from "@cubby/result";

import { setDefaultRow } from "../contacts/address-book-store";
import { accountIdOf } from "../core/account-store";
import type { StoreContext, Subscriber } from "../core/context";
import { parseId } from "../core/object-ids";
import { mutate } from "../core/transaction";
import type { Tx } from "../core/tx";
import { NO_ACTOR } from "../mail/mailbox-store";
import {
  dropSharesIn,
  queueShareEdge,
  setSharesIn,
} from "../sharing/object-shares";
import type {
  ShareActor,
  ShareRequest,
  ShareTarget,
  ShareWriteError,
} from "../sharing/object-shares";
import { destroyCalendarIn } from "./calendar-events";
import type { CalendarDestroyError, EventViewer } from "./calendar-events";
import {
  calendarRow,
  insertCalendar,
  listCalendarRows,
  ownCalendarValues,
  patchCalendar,
  splitCalendarPatch,
  writeCalendar,
  writeOwnCalendar,
} from "./calendars";
import type { CalendarInput, CalendarPatch, CalendarView } from "./calendars";

export const listCalendars = (
  ctx: StoreContext,
  subscriber: Subscriber = null,
  subscribedByDefault = false
): CalendarView[] => listCalendarRows(ctx.db, subscriber, subscribedByDefault);

export const getCalendar = (
  ctx: StoreContext,
  calendarId: string,
  subscriber: Subscriber = null,
  subscribedByDefault = false
): CalendarView | null => {
  const id = parseId(calendarId);
  return id === null
    ? null
    : calendarRow(ctx.db, id, subscriber, subscribedByDefault);
};

/** `createCalendar`'s row, and its creator's own values when they are not the owner. */
const insertCalendarAs = (
  ctx: StoreContext,
  tx: Tx,
  input: CalendarInput,
  subscriber: Subscriber
): Result<string, InvalidProperties | OverQuota> => {
  const { color, description, name, timeZone, ...own } = input;
  const shared: CalendarInput = { name };
  for (const [key, value] of Object.entries({
    color,
    description,
    timeZone,
  })) {
    if (value !== undefined) {
      shared[key as "color" | "description" | "timeZone"] = value;
    }
  }
  const inserted = insertCalendar(
    ctx.db,
    tx.changeId(),
    subscriber === null ? input : shared
  );
  if (inserted.isErr()) {
    return Result.err(inserted.error);
  }
  tx.record("Calendar", inserted.value, "created");
  if (subscriber !== null) {
    const values = { isSubscribed: true, ...own };
    const current = calendarRow(ctx.db, inserted.value, subscriber);
    const next =
      current === null
        ? null
        : patchCalendar(ctx.db, current, values, subscriber);
    if (next?.isErr()) {
      return Result.err(next.error);
    }
    writeOwnCalendar(ctx.db, subscriber, inserted.value, values, tx.now);
  }
  return Result.ok(String(inserted.value));
};

export const createCalendar = (
  ctx: StoreContext,
  input: CalendarInput,
  subscriber: Subscriber = null,
  shares?: {
    requests: readonly ShareRequest[];
    actor: ShareActor;
    targets: ReadonlyMap<string, ShareTarget>;
  }
): Result<string, InvalidProperties | OverQuota | ShareWriteError> =>
  mutate(
    ctx,
    (tx): Result<string, InvalidProperties | OverQuota | ShareWriteError> => {
      const created = insertCalendarAs(ctx, tx, input, subscriber);
      if (created.isErr() || shares === undefined) {
        return created;
      }
      // Its first shares, in the same transaction: a refused share makes no Calendar.
      const shared = setSharesIn(
        ctx.db,
        tx,
        {
          isDefault: false,
          kind: "Calendar",
          name: input.name,
          objectId: Number(created.value),
        },
        shares.requests,
        {
          accountId: accountIdOf(ctx),
          actor: shares.actor,
          targets: shares.targets,
        }
      );
      return shared.isErr() ? shared : created;
    }
  );

/**
 * A checked Calendar patch of a User other than the owner (`updateCalendar`): the shared part to
 * the row, with a Change every User sees, their own part to their row, with one only they see.
 */
const writeUserCalendar = (
  ctx: StoreContext,
  tx: Tx,
  id: number,
  patch: CalendarPatch,
  userId: string,
  { writesShared }: { writesShared: boolean }
): void => {
  const { own, shared } = splitCalendarPatch(
    patch,
    writesShared ? ownCalendarValues(ctx.db, userId, id) : null
  );
  const row = calendarRow(ctx.db, id);
  const next = row === null ? null : patchCalendar(ctx.db, row, shared);
  if (next?.isOk() && next.value !== null) {
    writeCalendar(ctx.db, tx.changeId(), next.value);
    tx.record("Calendar", id, "updated");
  }
  if (Object.values(own).some((value) => value !== undefined)) {
    writeOwnCalendar(ctx.db, userId, id, own, tx.now);
    tx.recordOwn("Calendar", id, userId);
  }
};

export const updateCalendar = (
  ctx: StoreContext,
  calendarId: string,
  patch: CalendarPatch,
  subscriber: Subscriber = null,
  writesShared = false,
  subscribedByDefault = false
): Result<void, NotFound | InvalidProperties> =>
  mutate(ctx, (tx): Result<void, NotFound | InvalidProperties> => {
    const current = getCalendar(
      ctx,
      calendarId,
      subscriber,
      subscribedByDefault
    );
    if (!current) {
      return Result.err(
        new NotFound({ description: `Calendar ${calendarId} not found` })
      );
    }
    const next = patchCalendar(ctx.db, current, patch, subscriber);
    if (next.isErr()) {
      return Result.err(next.error);
    }
    if (next.value === null) {
      return Result.ok();
    }
    if (subscriber === null) {
      writeCalendar(ctx.db, tx.changeId(), next.value);
      tx.record("Calendar", current.id, "updated");
      return Result.ok();
    }
    writeUserCalendar(ctx, tx, Number(current.id), patch, subscriber, {
      writesShared,
    });
    if (patch.isSubscribed !== undefined) {
      // A sharee is in the Session only while subscribed to something shared (RFC 9670 §1.4).
      for (const { principalId } of ctx.db.exec<{ principalId: string }>(
        "SELECT principalId FROM object_shares WHERE kind = 'Calendar' AND objectId = ? AND userId = ?",
        Number(current.id),
        subscriber
      )) {
        queueShareEdge(ctx.db, tx.now, principalId);
      }
    }
    return Result.ok();
  });

export const forgetCalendarState = (
  ctx: StoreContext,
  userId: string,
  before: number
): void => {
  mutate(ctx, (tx) => {
    for (const { calendarId } of ctx.db.exec<{ calendarId: number }>(
      "DELETE FROM calendar_user_state WHERE userId = ? AND updatedAt < ? RETURNING calendarId",
      userId,
      before
    )) {
      tx.recordOwn("Calendar", calendarId, userId);
    }
    const [dropped] = ctx.db.exec<{ eventId: number }>(
      "SELECT eventId FROM calendar_event_user WHERE userId = ? AND updatedAt < ? LIMIT 1",
      userId,
      before
    );
    if (dropped) {
      ctx.db.run(
        "DELETE FROM calendar_event_user WHERE userId = ? AND updatedAt < ?",
        userId,
        before
      );
      const changeId = tx.changeId();
      ctx.db.run(
        `INSERT INTO calendar_event_states (subscriber, changeId, floorChange) VALUES (?, ?, ?)
           ON CONFLICT (subscriber) DO UPDATE SET floorChange = excluded.floorChange`,
        userId,
        changeId,
        changeId
      );
      // The floor's own Change: every state of theirs before it is refused, so it is never listed.
      tx.recordOwn("CalendarEvent", dropped.eventId, userId);
    }
    return Result.ok();
  }).unwrap();
};

export const destroyCalendar = (
  ctx: StoreContext,
  calendarId: string,
  removeEvents: boolean,
  viewer: EventViewer,
  actor: ShareActor = NO_ACTOR
): Result<void, CalendarDestroyError> =>
  mutate(ctx, (tx): Result<void, CalendarDestroyError> => {
    const destroyed = destroyCalendarIn(
      ctx.db,
      tx,
      calendarId,
      removeEvents,
      viewer
    );
    if (destroyed.isErr()) {
      return Result.err(destroyed.error);
    }
    // Its sharees lose it, and are told (JMAP Calendars 4.3, RFC 9670 §5).
    dropSharesIn(
      ctx.db,
      tx,
      {
        isDefault: false,
        kind: "Calendar",
        name: destroyed.value,
        objectId: Number(calendarId),
      },
      actor
    );
    return Result.ok();
  });

export const setDefaultCalendar = (
  ctx: StoreContext,
  calendarId: string
): Result<string[], NotFound> =>
  setDefaultRow(ctx, "calendars", "Calendar", calendarId);
