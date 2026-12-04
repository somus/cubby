import { CORE, SUBMISSION } from "@cubby/jmap";
import type { JmapResponse } from "@cubby/jmap";

import type { AccountRpc, InternalContext } from "../contracts";

/**
 * Removing an Address also removes every sending Identity that used it. Identities keep the casing
 * they were created with, so the match is case-insensitive.
 */
export const removeAddressIdentities = async (
  account: AccountRpc,
  ctx: InternalContext,
  accountId: string,
  address: string
): Promise<void> => {
  const internal = { ...ctx, role: "admin" as const };
  const using = [CORE, SUBMISSION];
  const found = (await account.jmap(internal, {
    methodCalls: [["Identity/get", { accountId, ids: null }, "identities"]],
    using,
  })) as JmapResponse;
  const response = found.methodResponses.find(
    ([name]) => name === "Identity/get"
  );
  if (!response || !Array.isArray(response[1].list)) {
    throw new Error("Identity cleanup lookup failed");
  }
  const target = address.toLowerCase();
  const destroy: string[] = [];
  for (const value of response[1].list as unknown[]) {
    if (
      value &&
      typeof value === "object" &&
      "email" in value &&
      typeof value.email === "string" &&
      value.email.toLowerCase() === target &&
      "id" in value &&
      typeof value.id === "string"
    ) {
      destroy.push(value.id);
    }
  }
  if (destroy.length === 0) {
    return;
  }
  const changed = (await account.jmap(internal, {
    methodCalls: [
      ["Identity/set", { accountId, destroy }, "remove-identities"],
    ],
    using,
  })) as JmapResponse;
  const result = changed.methodResponses.find(
    ([name]) => name === "Identity/set"
  );
  if (
    !result ||
    !Array.isArray(result[1].destroyed) ||
    destroy.some((id) => !(result[1].destroyed as unknown[]).includes(id))
  ) {
    throw new Error("Identity cleanup write failed");
  }
};
