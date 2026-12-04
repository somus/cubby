import type { AuthSummary } from "@cubby/model";

import { sameOrganization } from "../domains";
import { DEFAULT_WEIGHTS, NO_SIGNAL } from "../weights";
import type { SignalResult, SpamWeights } from "../weights";

/**
 * DMARC fail, or SPF and DKIM both fail: `authFail` (+4). Otherwise a DKIM pass whose
 * signing domain shares the From domain's registrable domain (relaxed alignment):
 * `dkimAligned` (-1). A record without a trusted summary (imported mail) scores 0.
 */
export const authenticationSignal = (
  auth: AuthSummary | null,
  fromDomain: string | null,
  weights: Readonly<SpamWeights> = DEFAULT_WEIGHTS
): SignalResult => {
  if (auth === null) {
    return NO_SIGNAL;
  }
  if (auth.dmarc === "fail") {
    return { points: weights.authFail, reason: "DMARC fail" };
  }
  if (auth.spf === "fail" && auth.dkim === "fail") {
    return { points: weights.authFail, reason: "SPF and DKIM both fail" };
  }
  if (
    auth.dkim === "pass" &&
    fromDomain !== null &&
    auth.dkimDomains.some((domain) => sameOrganization(domain, fromDomain))
  ) {
    return {
      points: weights.dkimAligned,
      reason: "DKIM pass aligned with From",
    };
  }
  return NO_SIGNAL;
};
