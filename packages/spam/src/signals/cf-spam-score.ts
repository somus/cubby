import type { AuthSummary } from "@cubby/model";

import { DEFAULT_WEIGHTS, NO_SIGNAL } from "../weights";
import type { SignalResult, SpamWeights } from "../weights";

/**
 * Cloudflare's `X-CF-SpamH-Score` (0 to 5): `cfSpamPerPoint` for each point above
 * `cfSpamAbove` (2). Off by default (`cfSpamPerPoint` 0) until the header's behaviour
 * has been observed on real traffic.
 */
export const cfSpamScoreSignal = (
  auth: AuthSummary | null,
  weights: Readonly<SpamWeights> = DEFAULT_WEIGHTS
): SignalResult => {
  const value = auth?.cfSpamScore ?? null;
  if (value === null || weights.cfSpamPerPoint === 0) {
    return NO_SIGNAL;
  }
  const above = value - weights.cfSpamAbove;
  if (above <= 0) {
    return NO_SIGNAL;
  }
  return {
    points: above * weights.cfSpamPerPoint,
    reason: `X-CF-SpamH-Score ${value}`,
  };
};
