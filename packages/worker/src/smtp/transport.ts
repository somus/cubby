// The SMTP submission side of the mail entry (`mail-session/transport.ts`, ADR 0036):
// one session per connection whose preamble checked out, when the Operator enabled SMTP and the
// isolate has room for another session's input.
import { LIMITS, reply } from "@cubby/smtp";

import { internalContext } from "../contracts";
import type { InternalContext } from "../contracts";
import { mailHost } from "../directory/settings-schema";
import type { Env } from "../env";
import { account, directory } from "../http/rpc";
import { serverSettings } from "../http/server-settings";
import { sharedDeps } from "../mail-session/deps";
import { memoryFits, SMTP_DATA_BYTES } from "../mail-session/memory";
import { refuseConnection } from "../mail-session/session";
import type { MailTransport } from "../mail-session/transport";
import {
  outboundSandboxed,
  sandboxAllows,
  testAllowlist,
} from "../outbound/sandbox";
import { SMTP_TIMES, SmtpSession } from "./session";

/** How long an isolate answers from its copy of an address's Account: the credential cache's 60 s. */
const ADDRESS_TTL_MS = 60_000;
const ADDRESS_CACHE_SIZE = 1000;
const addresses = new Map<
  string,
  { accountId: string | null; expiresAt: number }
>();

/** The Account an address is an Address of, never a catch-all's; null when none. */
export const resolveAddress = async (
  env: Env,
  ctx: InternalContext,
  address: string
): Promise<string | null> => {
  const key = address.toLowerCase();
  const hit = addresses.get(key);
  if (hit && hit.expiresAt > Date.now()) {
    return hit.accountId;
  }
  const found = await directory(env).resolveRecipient(ctx, key);
  const accountId = found.found && !found.catchAll ? found.accountId : null;
  if (addresses.size >= ADDRESS_CACHE_SIZE) {
    addresses.delete(addresses.keys().next().value ?? "");
  }
  addresses.set(key, { accountId, expiresAt: Date.now() + ADDRESS_TTL_MS });
  return accountId;
};

/** With the outbound sandbox on, whether it lets mail go to a recipient; null when it is off. */
export const sandboxCheck = async (
  env: Env,
  ctx: InternalContext
): Promise<((recipient: string) => boolean) | null> => {
  if (!outboundSandboxed(env)) {
    return null;
  }
  const domains = new Set(await directory(env).sandboxDomains(ctx));
  const allowed = testAllowlist(env);
  return (recipient) => sandboxAllows(domains, allowed, recipient);
};

/** One SMTP session on a forwarded connection, when the Operator enabled it. */
export const smtpConnect = async (
  transport: MailTransport,
  env: Env
): Promise<void> => {
  const ctx = internalContext(env.INTERNAL_MARKER, crypto.randomUUID());
  const settings = await serverSettings(env, ctx).catch(() => null);
  if (
    settings?.["smtp.enabled"] !== true ||
    !memoryFits(LIMITS.queued, SMTP_DATA_BYTES)
  ) {
    await refuseConnection(
      transport,
      reply(421, "4.3.2", "Service not available")
    );
    return;
  }
  // The host clients dial once the Operator names it (ADR 0045), so the greeting matches it.
  const host = mailHost(settings) ?? settings.canonicalHost;
  const session = new SmtpSession(transport, {
    ...sharedDeps(env, ctx, transport, "smtp"),
    account: (caller, accountId) =>
      account(env, accountId, caller.objects?.[accountId]),
    bucket: env.MAIL,
    host: typeof host === "string" && host !== "" ? host : "cubby",
    memoryBudget: SMTP_DATA_BYTES,
    resolve: (address) => resolveAddress(env, ctx, address),
    sandbox: () => sandboxCheck(env, ctx),
    times: SMTP_TIMES,
  });
  await session.run();
};
