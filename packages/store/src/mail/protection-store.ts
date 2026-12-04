// The AccountStore's protected Emails: a share notice no destroy or move may touch until it expires
// (ADR 0031).
import { Forbidden, Result } from "@cubby/result";

import type { StoreContext } from "../core/context";
import { parseId } from "../core/object-ids";
import { mutate } from "../core/transaction";
import { destroyBudget } from "./destroy-budget";
import { emailRow } from "./lookups";
import { destroyEmailIn } from "./write-steps";

export const protectEmail = (
  ctx: StoreContext,
  emailId: string,
  until: number
): void => {
  const id = parseId(emailId);
  if (id !== null) {
    ctx.db.run(
      `INSERT INTO protected_emails (emailId, until) VALUES (?, ?)
         ON CONFLICT (emailId) DO UPDATE SET until = max(until, excluded.until)`,
      id,
      until
    );
  }
};

export const replaceProtectedEmail = (
  ctx: StoreContext,
  replaced: string | null,
  emailId: string,
  until: number
): void => {
  mutate(ctx, (tx) => {
    const old = replaced === null ? null : parseId(replaced);
    const email = old === null ? undefined : emailRow(ctx, old);
    if (old !== null) {
      ctx.db.run("DELETE FROM protected_emails WHERE emailId = ?", old);
    }
    if (email) {
      destroyEmailIn(ctx, tx, email, destroyBudget(1));
    }
    protectEmail(ctx, emailId, until);
    return Result.ok();
  }).unwrap();
};

/**
 * The Emails protected now (`protectEmail`), with when each stops being so: one read of an almost
 * always empty table for a whole destroy or move batch. The history prune drops expired rows.
 */
export const protectedEmails = (ctx: StoreContext): Map<number, number> =>
  new Map(
    ctx.db
      .exec<{ emailId: number; until: number }>(
        "SELECT emailId, until FROM protected_emails WHERE until > ?",
        ctx.now()
      )
      .map((row) => [row.emailId, row.until])
  );

/** Forbidden for an Email `protectedEmails` names. */
export const protection = (
  emailId: number,
  guarded: ReadonlyMap<number, number>
): Result<void, Forbidden> => {
  const until = guarded.get(emailId);
  return until === undefined
    ? Result.ok()
    : Result.err(
        new Forbidden({
          description: `this notice of a share cannot be destroyed or moved until ${new Date(until).toISOString()}`,
        })
      );
};
