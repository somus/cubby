/** First Queue redelivery delay; each further attempt doubles it. */
const BASE_DELAY_SECONDS = 30;
/** The Queues maximum for `retry({ delaySeconds })`: 12 hours. */
const MAX_DELAY_SECONDS = 43_200;

/**
 * Exponential backoff for a Queue message that failed on its `attempts`-th delivery (1-based, as
 * `Message.attempts` reports it): 30 s, 60 s, 120 s, ... capped at 12 hours.
 */
export const retryDelaySeconds = (attempts: number): number => {
  const exponent = Math.max(0, Math.floor(attempts) - 1);
  // 2 ** 11 * 30 already exceeds the cap; clamping the exponent avoids huge intermediate numbers.
  return Math.min(
    MAX_DELAY_SECONDS,
    BASE_DELAY_SECONDS * 2 ** Math.min(exponent, 16)
  );
};

/** How long a message's retries can last: every backoff delay over `retries` retries, summed. */
export const retryHorizonSeconds = (retries: number): number => {
  let total = 0;
  for (let attempts = 1; attempts <= retries; attempts += 1) {
    total += retryDelaySeconds(attempts);
  }
  return total;
};

export type FailureClass = "deterministic" | "transient";

/**
 * Durable Object RPC errors carry `remote: true` when the DO's own code threw (a protocol or
 * validation error that will repeat until a deploy fixes it), and `retryable` or `overloaded` when
 * the platform failed. Anything else (network, R2, unknown) is treated as transient.
 */
export const failureClass = (error: unknown): FailureClass => {
  if (typeof error !== "object" || error === null) {
    return "transient";
  }
  const flags = error as {
    overloaded?: unknown;
    remote?: unknown;
    retryable?: unknown;
  };
  if (flags.retryable === true || flags.overloaded === true) {
    return "transient";
  }
  return flags.remote === true ? "deterministic" : "transient";
};
