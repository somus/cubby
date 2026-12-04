import type { Env } from "../env";
import {
  consumeDeliveryDeadLetters,
  consumeDeliveryRetries,
} from "../inbound/retry";
import { metricsOf } from "../metrics/points";
import { consumeSendEventDeadLetters, consumeSendEvents } from "./events";

/**
 * Queue names are `cubby-<env>-<role>` (dev: `cubby-dev-<role>`), so batches are routed by the
 * role suffix. `-send-events-dlq` does not end with `-send-events`, so the order is not significant.
 */
const routes: readonly [
  string,
  (batch: MessageBatch<unknown>, env: Env) => Promise<void>,
][] = [
  ["-delivery-retry", consumeDeliveryRetries],
  ["-delivery-dlq", consumeDeliveryDeadLetters],
  ["-send-events", consumeSendEvents],
  ["-send-events-dlq", consumeSendEventDeadLetters],
  // Loaded when a batch comes: the runner reaches `cloudflare:sockets`, which only workerd has.
  [
    "-import",
    async (batch, env) => {
      const { consumeImports } = await import("../account/import/runner");
      await consumeImports(batch, env);
    },
  ],
];

export const queue = async (
  batch: MessageBatch<unknown>,
  env: Env,
  _ctx: ExecutionContext
): Promise<void> => {
  const route = routes.find(([suffix]) => batch.queue.endsWith(suffix));
  if (route) {
    await route[1](batch, env);
    return;
  }
  // Retrying would redeliver forever with nobody able to consume it; drop it loudly instead.
  console.error(
    JSON.stringify({
      level: "alert",
      messages: batch.messages.length,
      outcome: "unknownQueue",
      queue: batch.queue,
    })
  );
  metricsOf(env).count({
    metric: "queueUnknown",
    outcome: "dropped",
    reason: batch.queue,
  });
  batch.ackAll();
};
