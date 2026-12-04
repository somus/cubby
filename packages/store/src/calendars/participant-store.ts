// The AccountStore's participant identities (JMAP Calendars §3).
import type { NotFound, Result } from "@cubby/result";

import type { StoreContext, Subscriber } from "../core/context";
import { CALENDARS_SCHEMA_VERSION, schemaVersion } from "../core/migrations";
import { mutate } from "../core/transaction";
import type { Tx } from "../core/tx";
import { setDefaultParticipantIn } from "./participant-identities";

export const setDefaultParticipantIdentity = (
  ctx: StoreContext,
  subscriber: Subscriber,
  identityId: string
): Result<string[], NotFound> =>
  mutate(ctx, (tx) =>
    setDefaultParticipantIn(ctx.db, tx, subscriber, identityId)
  );

/**
 * A destroyed Identity's participant identity goes with it, and so does any User's choice of it
 * as their default; the lowest remaining one may become a default, so it is updated too.
 */
export const forgetParticipant = (
  ctx: StoreContext,
  tx: Tx,
  identityId: number
): void => {
  tx.record("ParticipantIdentity", identityId, "destroyed");
  if (schemaVersion(ctx.db) < CALENDARS_SCHEMA_VERSION) {
    return;
  }
  ctx.db.run(
    "DELETE FROM participant_defaults WHERE identityId = ?",
    identityId
  );
  const [lowest] = ctx.db.exec<{ id: number | null }>(
    "SELECT min(id) AS id FROM identities"
  );
  if (lowest?.id !== null && lowest?.id !== undefined) {
    tx.record("ParticipantIdentity", lowest.id, "updated");
  }
};
