// The IMAP side of the mail entry (`mail-session/transport.ts`, ADR 0034): one session per
// connection whose preamble checked out, when the Operator enabled IMAP.
import { MAX_STREAMED } from "@cubby/jmap";

import { INTERNAL_HEADER, internalContext } from "../contracts";
import type { InternalContext, VerifiedCaller } from "../contracts";
import type { Env } from "../env";
import { pushContext } from "../http/jmap";
import { visiblePrincipals } from "../http/principals";
import { account, directory } from "../http/rpc";
import { serverSettings } from "../http/server-settings";
import { sharedDeps } from "../mail-session/deps";
import { refuseConnection } from "../mail-session/session";
import type { MailTransport } from "../mail-session/transport";
import { maxSizeUpload } from "../upload-limit";
import { ISOLATE_MAP_BYTES } from "./msn-map";
import { ImapSession } from "./session";

/**
 * The `limits.subrequests` of wrangler.jsonc, which the session meter renews before. Both
 * are Worker-wide, so the `fetch` handler has the same cap.
 */
const SUBREQUESTS = 1_000_000;

/** Test only: a lower subrequest cap, honoured only while `ENVIRONMENT` is `dev`. */
const subrequestCap = (env: Env): number => {
  const knob = Number(env.IMAP_SUBREQUEST_LIMIT);
  return env.ENVIRONMENT === "dev" && knob > 0 ? knob : SUBREQUESTS;
};

/**
 * Opens a session's watch on its User's Push hub (ADR 0034), with the caller's Roles
 * as a JMAP push connection forwards them.
 */
export const openHubWatch = async (
  env: Env,
  ctx: InternalContext,
  caller: VerifiedCaller
): Promise<WebSocket | null> => {
  const hub = env.PUSH_HUB.get(env.PUSH_HUB.idFromName(caller.userId));
  const context = pushContext({ ...ctx, userId: caller.userId }, caller);
  const { webSocket } = await hub.fetch("https://push-hub/imap/watch", {
    headers: {
      [INTERNAL_HEADER]: JSON.stringify(context),
      upgrade: "websocket",
    },
  });
  webSocket?.accept();
  return webSocket;
};

/** One IMAP session on a forwarded connection, when the Operator enabled it. */
export const imapConnect = async (
  transport: MailTransport,
  env: Env
): Promise<void> => {
  const ctx = internalContext(env.INTERNAL_MARKER, crypto.randomUUID());
  const settings = await serverSettings(env, ctx).catch(() => null);
  if (settings?.["imap.enabled"] !== true) {
    const reason =
      settings === null ? "Try again later" : "IMAP is not enabled";
    await refuseConnection(
      transport,
      new TextEncoder().encode(`* BYE [UNAVAILABLE] ${reason}\r\n`)
    );
    return;
  }
  const session = new ImapSession(transport, {
    ...sharedDeps(env, ctx, transport, "imap"),
    account: (caller, accountId, attempt) =>
      account(env, accountId, caller.objects?.[accountId], attempt),
    accountNames: (caller) =>
      directory(env).imapAccountNames(ctx, caller.userId),
    aclTarget: (caller, identifier) =>
      directory(env).aclTarget(ctx, caller.userId, identifier),
    grantHolders: (accountId) => directory(env).grantHolders(ctx, accountId),
    // The Account parses an APPEND alone: past MAX_STREAMED it would parse past one request's
    // allowance (ADR 0047).
    appendLimit: Math.min(maxSizeUpload(settings), MAX_STREAMED),
    bucket: env.MAIL,
    mapBudget: ISOLATE_MAP_BYTES,
    principals: (caller) => visiblePrincipals(env, ctx, caller.userId),
    subrequests: subrequestCap(env),
    watch: (caller) => openHubWatch(env, ctx, caller),
  });
  await session.run();
};
