import type { JmapResponse } from "@cubby/jmap";
import { Result } from "@cubby/result";

import type {
  CallerIdentity,
  PushCaller,
  PushContext,
  VerifiedCaller,
} from "../contracts";
import type { Env } from "../env";
import { checkRequestValue, runJmap } from "../http/jmap";
import type { PushCall } from "../http/jmap";

interface Problem {
  type: string;
  [key: string]: unknown;
}

/** A caller the Directory resolved, so it says who the User is. */
export type IdentifiedCaller = PushCaller & { identity: CallerIdentity };

/**
 * Runs an RFC 8887 WebSocket Request, already parsed from its frame, through the HTTP dispatcher,
 * so it answers exactly as the same Request over HTTP would: one request-wide response budget
 * across every call, push methods included. Only the push methods differ, run by `push` on the
 * hub that holds the socket.
 */
export const dispatchPushRequest = async (
  frame: unknown,
  env: Env,
  ctx: PushContext,
  caller: IdentifiedCaller,
  push: PushCall
): Promise<Result<JmapResponse, Problem>> => {
  // RFC 8887 RequestError carries the same RFC 7807 problem as HTTP: type, status and detail.
  const parsed = checkRequestValue(frame);
  if (parsed.isErr()) {
    return Result.err({ ...parsed.error });
  }
  // The caller as `verifyCredential` answers it over HTTP, from what the Directory told the hub.
  const { identity, personalAccountId, ...reach } = caller;
  const verified: VerifiedCaller = {
    ...reach,
    ...identity,
    // An Account revoked since the identity was read is in neither `roles` nor `shares`.
    accounts: Object.fromEntries(
      Object.entries(identity.accounts).filter(
        ([id]) =>
          Object.hasOwn(reach.roles, id) ||
          Object.hasOwn(reach.shares ?? {}, id)
      )
    ),
    ...(ctx.credentialId === undefined
      ? {}
      : { credentialId: ctx.credentialId }),
    principalId: personalAccountId ?? "",
    userId: ctx.userId ?? "",
  };
  const result = await runJmap(parsed.value, env, ctx, verified, push);
  return result.isOk()
    ? Result.ok(result.value)
    : Result.err({ ...result.error });
};
