// What the IMAP and SMTP sessions take alike from the Worker: the Operator's switch, app-password
// logins with their rate limits and metric, and the log.
import type { InternalContext, VerifiedCaller } from "../contracts";
import type { Env } from "../env";
import { readerUntilOpen, verifySecret } from "../http/auth";
import { serverSettings } from "../http/server-settings";
import { metricsOf, noMetrics } from "../metrics/points";
import type { LoginLimits } from "./login";
import type { MailTransport } from "./transport";

export interface SharedDeps {
  marker: string;
  sessionId: string;
  /** Whether the protocol's `<protocol>.enabled` is still on: IMAP reads it per command, SMTP per MAIL. */
  enabled: () => Promise<boolean>;
  /**
   * The caller of a login: an app password and one of its User's Personal Addresses. A restricted
   * one is a reader's until IMAP and SMTP enforce its Permissions (`readerUntilOpen`).
   */
  verify: (
    username: string,
    password: string
  ) => Promise<VerifiedCaller | null>;
  limits: LoginLimits;
  /** How long a login over its rate limit waits before its answer. */
  limitedDelayMs: number;
  log: (line: Record<string, unknown>) => void;
  /**
   * An Analytics Engine point per login (with the Personal Account) and per failure (`imapLogins` and
   * `smtpLogins`).
   */
  metric: (outcome: "login" | "failure", accountId: string | null) => void;
}

const log = (line: Record<string, unknown>): void => {
  console.log(JSON.stringify(line));
};

/** The shared deps of one session of `protocol` on `transport`. */
export const sharedDeps = (
  env: Env,
  ctx: InternalContext,
  transport: MailTransport,
  protocol: "imap" | "smtp"
): SharedDeps => {
  const metrics = env.METRICS ? metricsOf(env) : noMetrics;
  return {
    enabled: async () => {
      const now = await serverSettings(env, ctx);
      return now[`${protocol}.enabled`] === true;
    },
    limitedDelayMs: 2000,
    limits: {
      auth: env.AUTH_LIMIT,
      ...(env.IMAP_IP_LIMIT ? { ip: env.IMAP_IP_LIMIT } : {}),
    },
    log,
    marker: env.INTERNAL_MARKER,
    metric: (outcome, accountId) =>
      metrics.count({
        ...(accountId === null ? {} : { accountId }),
        metric: protocol === "imap" ? "imapLogins" : "smtpLogins",
        outcome,
        reason: transport.source,
      }),
    sessionId: ctx.requestId,
    verify: async (username, password) => {
      const verified = await verifySecret(env, ctx, username, password);
      return verified ? readerUntilOpen(verified.caller) : null;
    },
  };
};
