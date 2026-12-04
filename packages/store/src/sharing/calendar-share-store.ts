// The AccountStore's Calendar shares and a sharee's view of shared Calendars (ADR 0031).
import type { Role } from "@cubby/model";
import { CannotCalculateChanges, NotFound, Result } from "@cubby/result";
import type { InvalidArguments } from "@cubby/result";

import { calendarRow } from "../calendars/calendars";
import { accountIdOf } from "../core/account-store";
import { changesSince } from "../core/change-tracking";
import type { ChangePage, ChangePosition } from "../core/changes";
import type { StoreContext } from "../core/context";
import { parseId } from "../core/object-ids";
import { mutate, optionalMeta } from "../core/transaction";
import {
  calendarAccessOf,
  shareeCalendarChanges,
  shareeEventChanges,
} from "./calendar-sharing";
import type { CalendarAccess } from "./calendar-sharing";
import { setSharesIn, sharesOfKind } from "./object-shares";
import type {
  ShareAccess,
  ShareActor,
  ShareRequest,
  ShareTarget,
  ShareWriteError,
} from "./object-shares";
import type { Letters } from "./rights";

export const calendarShares = (
  ctx: StoreContext
): Map<string, Map<string, Letters>> => sharesOfKind(ctx.db, "Calendar");

export const setCalendarShares = (
  ctx: StoreContext,
  calendarId: string,
  requests: readonly ShareRequest[],
  context: {
    actor: ShareActor;
    targets: ReadonlyMap<string, ShareTarget>;
  }
): Result<void, NotFound | ShareWriteError> =>
  mutate(ctx, (tx): Result<void, NotFound | ShareWriteError> => {
    const id = parseId(calendarId);
    const calendar = id === null ? null : calendarRow(ctx.db, id);
    if (id === null || !calendar) {
      return Result.err(
        new NotFound({ description: `Calendar ${calendarId} not found` })
      );
    }
    return setSharesIn(
      ctx.db,
      tx,
      {
        isDefault: calendar.isDefault,
        kind: "Calendar",
        name: calendar.name,
        objectId: id,
      },
      requests,
      { ...context, accountId: accountIdOf(ctx) }
    );
  });

export const calendarAccess = (
  ctx: StoreContext,
  role: Role | null,
  shares: ShareAccess,
  addresses: Iterable<string>
): CalendarAccess => calendarAccessOf(ctx.db, role, shares, addresses);

export const shareeCalendarChangesSince = (
  ctx: StoreContext,
  type: "Calendar" | "CalendarEvent",
  since: ChangePosition,
  maxChanges: number,
  userId: string,
  access: CalendarAccess
): Result<ChangePage, CannotCalculateChanges | InvalidArguments> => {
  if (
    type === "CalendarEvent" &&
    since.changeId < optionalMeta(ctx.db, "calendar_event_removal_floor") - 1
  ) {
    return Result.err(
      new CannotCalculateChanges({
        description: "history for this state has been pruned",
      })
    );
  }
  const page = changesSince(ctx, type, since, maxChanges, userId);
  if (page.isErr()) {
    return page;
  }
  return Result.ok(
    type === "Calendar"
      ? shareeCalendarChanges(page.value, access)
      : shareeEventChanges(ctx.db, page.value, since, access)
  );
};
