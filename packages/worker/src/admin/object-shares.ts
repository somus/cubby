// The Operator's view of Object shares (ADR 0031): `GET /admin/object-shares?accountId=` lists an
// Account's, and `DELETE /admin/object-shares/:accountId?kind=&objectId=&principalId=` revokes one,
// telling the sharee as any revocation does. The Account holds them; the Directory only routes.
import type { DirectoryStore } from "@cubby/directory";

import type { AccountRpc, InternalContext } from "../contracts";
import type { Env } from "../env";
import { account as accountRpc, objectOf } from "../http/rpc";
import { auditContext } from "./audit";
import { problem } from "./http";
import type { AdminRequest, AdminResponse } from "./types";

/**
 * The Account a call reaches: its stub, false for one never used (it holds no shares, and nothing
 * the Directory does may create it, ADR 0013), null for an unknown one.
 */
const target = (
  store: DirectoryStore,
  env: Env,
  accountId: string
): AccountRpc | false | null => {
  const row = store.getAccount(accountId);
  if (row.isErr()) {
    return null;
  }
  const reach = objectOf(row.value);
  return reach.unplaced ? false : accountRpc(env, accountId, reach);
};

const list = async (
  store: DirectoryStore,
  env: Env,
  ctx: InternalContext,
  accountId: string
): Promise<AdminResponse> => {
  const reached = target(store, env, accountId);
  if (reached === null) {
    return problem(404, "notFound", `Unknown Account ${accountId}`);
  }
  return {
    body: { shares: reached ? await reached.listObjectShares(ctx) : [] },
    status: 200,
  };
};

const revoke = async (
  store: DirectoryStore,
  env: Env,
  ctx: InternalContext,
  request: AdminRequest & { id: string }
): Promise<AdminResponse> => {
  const { kind, objectId, principalId } = request.query ?? {};
  if (!(kind && objectId && principalId)) {
    return problem(
      400,
      "invalidArguments",
      "kind, objectId and principalId are required"
    );
  }
  const reached = target(store, env, request.id);
  const revoked = reached
    ? await reached.revokeObjectShare(ctx, { kind, objectId, principalId })
    : false;
  if (!revoked) {
    return problem(404, "notFound", "No such Object share");
  }
  store.appendAudit({
    ...auditContext(ctx, request, request.id),
    before: { accountId: request.id, kind, objectId, principalId },
  });
  return { body: { revoked: true }, status: 200 };
};

/** The `object-shares` routes, for the Operator only (`authorize`); null for any other request. */
export const objectSharesRoute = (
  store: DirectoryStore,
  env: Env,
  ctx: InternalContext,
  request: AdminRequest
): Promise<AdminResponse> | AdminResponse | null => {
  if (request.resource !== "object-shares") {
    return null;
  }
  if (request.method === "GET" && !request.id) {
    const accountId = request.query?.accountId;
    return accountId
      ? list(store, env, ctx, accountId)
      : problem(400, "invalidArguments", "accountId is required");
  }
  const { id } = request;
  return request.method === "DELETE" && id
    ? revoke(store, env, ctx, { ...request, id })
    : problem(405, "invalidMethod", "Use GET to list, DELETE to revoke");
};
