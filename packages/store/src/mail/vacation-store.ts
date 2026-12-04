// The AccountStore's VacationResponse and the replies it records.
import { InvalidProperties, Result } from "@cubby/result";

import type { StoreContext } from "../core/context";
import { mutate } from "../core/transaction";

/** The stored form of a vacation handle; migration v6 left its copied rows at "", which no handle matches. */
const vacationHandleKey = (handle: string): string => `:${handle}`;

export interface VacationView {
  id: "singleton";
  isEnabled: boolean;
  fromDate: string | null;
  toDate: string | null;
  subject: string | null;
  textBody: string | null;
  htmlBody: string | null;
  updatedChange: number;
}

export type VacationPatch = Partial<Omit<VacationView, "id" | "updatedChange">>;

export const getVacation = (ctx: StoreContext): VacationView => {
  const [row] = ctx.db.exec<{
    isEnabled: number;
    fromDate: string | null;
    toDate: string | null;
    subject: string | null;
    textBody: string | null;
    htmlBody: string | null;
    updatedChange: number;
  }>("SELECT * FROM vacation WHERE id = 'singleton'");
  return row
    ? { ...row, id: "singleton", isEnabled: row.isEnabled === 1 }
    : {
        fromDate: null,
        htmlBody: null,
        id: "singleton",
        isEnabled: false,
        subject: null,
        textBody: null,
        toDate: null,
        updatedChange: 0,
      };
};

export const setVacation = (
  ctx: StoreContext,
  patch: VacationPatch
): Result<void, InvalidProperties> =>
  mutate(ctx, (tx): Result<void, InvalidProperties> => {
    const current = getVacation(ctx);
    const next: VacationView = {
      ...current,
      ...patch,
      id: "singleton",
    };
    if (
      (next.fromDate !== null && Number.isNaN(Date.parse(next.fromDate))) ||
      (next.toDate !== null && Number.isNaN(Date.parse(next.toDate))) ||
      (next.fromDate !== null &&
        next.toDate !== null &&
        Date.parse(next.fromDate) > Date.parse(next.toDate))
    ) {
      return Result.err(
        new InvalidProperties({ properties: ["fromDate", "toDate"] })
      );
    }
    const comparable = ({ updatedChange: _ignored, ...value }: VacationView) =>
      value;
    if (
      JSON.stringify(comparable(next)) === JSON.stringify(comparable(current))
    ) {
      return Result.ok();
    }
    const clearReplies =
      (!current.isEnabled && next.isEnabled) ||
      current.fromDate !== next.fromDate ||
      current.toDate !== next.toDate ||
      current.subject !== next.subject ||
      current.textBody !== next.textBody ||
      current.htmlBody !== next.htmlBody;
    const change = tx.changeId();
    ctx.db.run(
      `INSERT INTO vacation
          (id, isEnabled, fromDate, toDate, subject, textBody, htmlBody, updatedChange)
         VALUES ('singleton', ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (id) DO UPDATE SET isEnabled = excluded.isEnabled,
           fromDate = excluded.fromDate, toDate = excluded.toDate, subject = excluded.subject,
           textBody = excluded.textBody, htmlBody = excluded.htmlBody, updatedChange = excluded.updatedChange`,
      Number(next.isEnabled),
      next.fromDate,
      next.toDate,
      next.subject,
      next.textBody,
      next.htmlBody,
      change
    );
    if (clearReplies) {
      ctx.db.run("DELETE FROM vacation_replied");
    }
    // The singleton always exists (RFC 8621 §8), so even the first write is an update.
    tx.record("VacationResponse", "singleton", "updated");
    return Result.ok();
  });

export const recordVacationReply = (
  ctx: StoreContext,
  address: string,
  handle: string,
  repliedAt: number = ctx.now()
): void => {
  ctx.db.transaction(() => {
    ctx.db.run(
      `INSERT INTO vacation_replied (address, handle, repliedAt) VALUES (?, ?, ?)
         ON CONFLICT (address, handle) DO UPDATE SET repliedAt = excluded.repliedAt`,
      address.toLowerCase(),
      vacationHandleKey(handle),
      repliedAt
    );
  });
};

export const lastVacationReply = (
  ctx: StoreContext,
  address: string,
  handle: string
): number | null => {
  const [row] = ctx.db.exec<{ repliedAt: number }>(
    "SELECT repliedAt FROM vacation_replied WHERE address = ? AND handle = ?",
    address.toLowerCase(),
    vacationHandleKey(handle)
  );
  return row?.repliedAt ?? null;
};

export const countVacationRepliesSince = (
  ctx: StoreContext,
  since: number
): number => {
  const [count] = ctx.db.exec<{ n: number }>(
    "SELECT count(*) AS n FROM vacation_replied WHERE repliedAt > ?",
    since
  );
  return count?.n ?? 0;
};

export const pruneVacationReplies = (
  ctx: StoreContext,
  before: number
): void => {
  ctx.db.run("DELETE FROM vacation_replied WHERE repliedAt < ?", before);
};
