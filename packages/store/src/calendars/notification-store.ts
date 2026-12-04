// The AccountStore's CalendarEventNotifications.
import { CannotCalculateChanges, NotFound, Result } from "@cubby/result";
import type { InvalidArguments } from "@cubby/result";

import { changesSince } from "../core/change-tracking";
import type { ChangePage, ChangePosition } from "../core/changes";
import type { StoreContext } from "../core/context";
import { mutate, optionalMeta } from "../core/transaction";
import {
  NOTIFICATION_FLOOR,
  dismissNotificationIn,
  goneFor,
  notificationHeads,
  readNotifications,
  visibleNotificationIds,
} from "./calendar-notifications";
import type {
  CalendarNotificationView,
  NotificationHead,
  NotificationReader,
} from "./calendar-notifications";

export const calendarNotificationHeads = (
  ctx: StoreContext,
  reader: NotificationReader
): NotificationHead[] => notificationHeads(ctx.db, reader);

export const calendarNotifications = (
  ctx: StoreContext,
  reader: NotificationReader,
  ids: readonly string[]
): Map<string, CalendarNotificationView> =>
  readNotifications(ctx.db, reader, ids);

export const dismissCalendarNotification = (
  ctx: StoreContext,
  reader: NotificationReader,
  id: string
): Result<void, NotFound> =>
  mutate(ctx, (tx): Result<void, NotFound> =>
    dismissNotificationIn(ctx.db, tx, reader, id)
      ? Result.ok()
      : Result.err(
          new NotFound({
            description: `CalendarEventNotification ${id} not found`,
          })
        )
  );

export const notificationChangesSince = (
  ctx: StoreContext,
  since: ChangePosition,
  maxChanges: number,
  reader: NotificationReader
): Result<ChangePage, CannotCalculateChanges | InvalidArguments> => {
  if (since.changeId < optionalMeta(ctx.db, NOTIFICATION_FLOOR)) {
    return Result.err(
      new CannotCalculateChanges({
        description: "notifications from before this state were hidden",
      })
    );
  }
  const page = changesSince(
    ctx,
    "CalendarEventNotification",
    since,
    maxChanges,
    reader.key
  );
  if (page.isErr()) {
    return page;
  }
  const visible = new Set(
    visibleNotificationIds(ctx.db, reader, [
      ...page.value.created,
      ...page.value.updated,
    ])
  );
  const gone = goneFor(ctx.db, reader, page.value.destroyed);
  return Result.ok({
    ...page.value,
    created: page.value.created.filter((id) => visible.has(id)),
    destroyed: page.value.destroyed.filter((id) => gone.has(id)),
    updated: page.value.updated.filter((id) => visible.has(id)),
  });
};
