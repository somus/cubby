// The admin write boundary: one audit row per write, and the effects outbox written in the same
// transaction.
import type { Audited, Db, DirectoryStore } from "@cubby/directory";
import type { Result } from "@cubby/result";

import type { InternalContext } from "../contracts";
import { enqueueEffects } from "../directory/outbox";
import type { AdminEffects } from "../directory/outbox";
import type { AdminRequest } from "./types";

export const auditContext = (
  ctx: InternalContext,
  request: AdminRequest,
  resourceId = ""
) => ({
  action: request.action ?? request.method.toLowerCase(),
  actorUserId: ctx.userId,
  ...(request.clientIp === undefined ? {} : { clientIp: request.clientIp }),
  requestId: ctx.requestId,
  resourceId,
  resourceType: request.resource,
});

/**
 * Runs one admin write with its audit row and its side effects in one transaction: the effects are
 * written to the Directory outbox only when the write commits.
 */
export const audited = <T, E>(
  store: DirectoryStore,
  db: Db,
  ctx: InternalContext,
  request: AdminRequest,
  fn: () => Result<Audited<T>, E>,
  effects?: AdminEffects | ((value: T) => AdminEffects)
): Result<T, E> =>
  store.withAudit(auditContext(ctx, request, request.id ?? ""), () => {
    const result = fn();
    if (result.isOk() && effects) {
      enqueueEffects(
        db,
        typeof effects === "function" ? effects(result.value.value) : effects,
        Date.now()
      );
    }
    return result;
  });
