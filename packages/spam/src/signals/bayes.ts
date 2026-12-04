import {
  bayesReady,
  probabilityToPoints,
  spamProbability,
  tokenize,
} from "../bayes";
import type { BayesInput, TokenReader } from "../bayes";
import { DEFAULT_WEIGHTS, NO_SIGNAL, round2 } from "../weights";
import type { SignalResult, SpamWeights } from "../weights";

/**
 * The Account's naive Bayes probability mapped to -`bayesRange`..+`bayesRange` (3);
 * 0 until the model holds at least `bayesMinDocs` (20) spam and 20 ham documents. The message is
 * tokenized only once the model is ready, so an untrained model costs no tokenization.
 */
export const bayesSignal = (
  input: BayesInput,
  reader: TokenReader | null,
  weights: Readonly<SpamWeights> = DEFAULT_WEIGHTS
): SignalResult => {
  if (reader === null || !bayesReady(reader.totals(), weights.bayesMinDocs)) {
    return NO_SIGNAL;
  }
  const probability = spamProbability(tokenize(input), reader);
  const points = round2(probabilityToPoints(probability, weights.bayesRange));
  if (points === 0) {
    return NO_SIGNAL;
  }
  return {
    points,
    reason: `Bayes spam probability ${probability.toFixed(3)}`,
  };
};
