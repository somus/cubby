// IMAP LOGIN and SMTP AUTH against app passwords, with their own rate limits (ADR 0034,
// ADR 0036), never the HTTP path's `cf-connecting-ip ?? "unknown"` key, which would
// put every connection without an IP into one bucket. Each protocol counts under its own prefix.
import type { VerifiedCaller } from "../contracts";

export interface LoginLimits {
  /** Failures per (IP, username), or per username when the connection has no IP: `AUTH_LIMIT`. */
  auth: RateLimit;
  /** Failures per IP, at a higher threshold: absent, only the per-username key holds. */
  ip?: RateLimit;
}

export type LoginOutcome =
  | { kind: "ok"; caller: VerifiedCaller }
  | { kind: "failed" }
  /** Over a limit: answered after a delay, `NO [UNAVAILABLE]` or `454 4.7.0`. */
  | { kind: "limited" };

/**
 * Verifies a login, then counts only a failure: under `<protocol>:<ip>:<username>` and
 * `<protocol>:<ip>` with a client IP, under `<protocol>:user:<username>` without one. A correct
 * password always passes, so neither hammering a User's address nor many Users' typos behind one
 * address (CGNAT, a provider's mail fetchers) locks anyone out; the limits slow wrong guesses, and app passwords are random
 * (ADR 0006), so guessing is not the threat.
 */
export const attemptLogin = async (
  limits: LoginLimits,
  protocol: "imap" | "smtp",
  remoteAddress: string | null,
  username: string,
  verify: () => Promise<VerifiedCaller | null>
): Promise<LoginOutcome> => {
  const caller = await verify();
  if (caller) {
    return { caller, kind: "ok" };
  }
  const user = username.toLowerCase().slice(0, 320);
  if (remoteAddress === null) {
    const { success } = await limits.auth.limit({
      key: `${protocol}:user:${user}`,
    });
    return { kind: success ? "failed" : "limited" };
  }
  const [pair, ip] = await Promise.all([
    limits.auth.limit({ key: `${protocol}:${remoteAddress}:${user}` }),
    limits.ip?.limit({ key: `${protocol}:${remoteAddress}` }) ?? {
      success: true,
    },
  ]);
  return { kind: pair.success && ip.success ? "failed" : "limited" };
};
