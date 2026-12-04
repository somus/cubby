import { BAYES_TOKEN_CAP, train, untrain } from "@cubby/spam";
import type { BayesLabel, TokenStore } from "@cubby/spam";
import type { AccountStore, Db } from "@cubby/store";

/** Spam's token store over the Account's `bayes_tokens`, capped at `BAYES_TOKEN_CAP` tokens. */
export const bayesStore = (
  store: AccountStore,
  now: () => number = Date.now
): TokenStore => ({
  counts: (tokens) => store.bayesCounts(tokens),
  increment: (tokens, label, delta) =>
    store.addBayesCounts(tokens, label, delta, now(), BAYES_TOKEN_CAP),
  totals: () => store.bayesTotals(),
});

/**
 * Emails trained per `bayes train` job run. Each is at most two token updates of
 * `MAX_TOKENS_PER_DOCUMENT` rows (an untrain and a train), read from SQL only.
 */
export const TRAIN_PER_RUN = 10;

/**
 * Counts an Email's tokens under `label`, once: an Email already trained as `label` is left alone,
 * and one trained the other way is untrained first. A destroyed Email is skipped. The tokens come
 * from the text delivery scored (`bayesDocument`), so an untrain removes exactly what was trained.
 */
export const trainEmail = (
  db: Db,
  store: AccountStore,
  emailId: number,
  label: BayesLabel,
  now: number
): void => {
  const document = store.bayesDocument(emailId);
  if (document === null || document.trainedAs === label) {
    return;
  }
  const tokens = bayesStore(store, () => now);
  db.transaction(() => {
    if (document.trainedAs !== null) {
      untrain(tokens, document.trainedAs, document);
    }
    train(tokens, label, document);
    store.markTrained(emailId, label);
  });
};
