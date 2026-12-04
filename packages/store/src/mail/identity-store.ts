// The AccountStore's Identities.
import { Forbidden, NotFound, Result } from "@cubby/result";
import type { InvalidProperties } from "@cubby/result";

import { forgetParticipant } from "../calendars/participant-store";
import type { StoreContext } from "../core/context";
import { parseId } from "../core/object-ids";
import { mutate } from "../core/transaction";
import {
  identityRow,
  insertIdentity,
  listIdentityRows,
  patchIdentity,
  writeIdentity,
} from "./identities";
import type { IdentityInput, IdentityPatch, IdentityView } from "./identities";

export const listIdentities = (ctx: StoreContext): IdentityView[] =>
  listIdentityRows(ctx.db);

export const getIdentity = (
  ctx: StoreContext,
  identityId: string
): IdentityView | null => {
  const id = parseId(identityId);
  return id === null ? null : identityRow(ctx.db, id);
};

export const createIdentity = (
  ctx: StoreContext,
  input: IdentityInput
): Result<string, InvalidProperties> =>
  mutate(ctx, (tx): Result<string, InvalidProperties> => {
    const inserted = insertIdentity(ctx.db, tx.changeId(), input);
    if (inserted.isErr()) {
      return Result.err(inserted.error);
    }
    tx.record("Identity", inserted.value, "created");
    tx.record("ParticipantIdentity", inserted.value, "created");
    return Result.ok(String(inserted.value));
  });

export const updateIdentity = (
  ctx: StoreContext,
  identityId: string,
  patch: IdentityPatch
): Result<void, NotFound> =>
  mutate(ctx, (tx): Result<void, NotFound> => {
    const current = getIdentity(ctx, identityId);
    if (!current) {
      return Result.err(
        new NotFound({ description: `Identity ${identityId} not found` })
      );
    }
    const next = patchIdentity(current, patch);
    if (next === null) {
      return Result.ok();
    }
    writeIdentity(ctx.db, tx.changeId(), next);
    tx.record("Identity", current.id, "updated");
    tx.record("ParticipantIdentity", current.id, "updated");
    return Result.ok();
  });

export const destroyIdentity = (
  ctx: StoreContext,
  identityId: string
): Result<void, NotFound | Forbidden> =>
  mutate(ctx, (tx): Result<void, NotFound | Forbidden> => {
    const current = getIdentity(ctx, identityId);
    if (!current) {
      return Result.err(
        new NotFound({ description: `Identity ${identityId} not found` })
      );
    }
    if (!current.mayDelete) {
      return Result.err(
        new Forbidden({ description: "this Identity may not be deleted" })
      );
    }
    ctx.db.run("DELETE FROM identities WHERE id = ?", Number(current.id));
    tx.record("Identity", current.id, "destroyed");
    forgetParticipant(ctx, tx, Number(current.id));
    return Result.ok();
  });
