import { DEFAULT_WEIGHTS, NO_SIGNAL } from "../weights";
import type { SignalResult, SpamWeights } from "../weights";

/**
 * One Spamhaus answer the caller looked up (or read from `dqs_cache`) before scoring.
 * `listed` is a DBL or ZRD hit; `127.255.255.x` answers and timeouts are `unknown`.
 */
export interface DqsAnswer {
  domain: string;
  result: "listed" | "clean" | "unknown";
}

/** Any DBL or ZRD hit on the sender domain or a URL domain: `dqsHit` (+3), once. */
export const dqsSignal = (
  answers: readonly DqsAnswer[],
  weights: Readonly<SpamWeights> = DEFAULT_WEIGHTS
): SignalResult => {
  const hit = answers.find((answer) => answer.result === "listed");
  if (hit === undefined) {
    return NO_SIGNAL;
  }
  return { points: weights.dqsHit, reason: `Spamhaus lists ${hit.domain}` };
};
