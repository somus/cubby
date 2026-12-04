/* oxlint-disable no-await-in-loop -- each retry buffers up to 25 MiB; concurrent blobs exceed the isolate memory limit */
import { budgetsReached } from "@cubby/mime";
import { z } from "zod";

import type { DeliveryRetryMessage } from "../contracts";
import type { Env } from "../env";
import { account, locationHint } from "../http/rpc";
import { metricsOf } from "../metrics/points";
import type { Metrics } from "../metrics/points";
import { failureClass, retryDelaySeconds } from "../outbound/backoff";
import { errorStatus } from "../status-error";
import {
  context,
  countDelivery,
  inboundRecord,
  logDelivery,
  queuedSeconds,
  repairRaw,
  resultSieveAction,
  resultSpamBand,
} from "./common";

const retrySchema = z.object({
  accountId: z.string().min(1),
  blobHash: z.string().regex(/^[a-z2-7]{52}$/u),
  deliveryId: z.string().min(1).max(128),
  envelope: z.object({
    mailFrom: z.string(),
    rcptTo: z.string(),
    retry: z.boolean(),
  }),
  object: z
    .object({
      generation: z.number().int().nonnegative().optional(),
      hint: z.string().optional(),
      unplaced: z.literal(true).optional(),
    })
    .optional(),
  receivedAt: z.string(),
  size: z.number().int().nonnegative(),
});

/** Counts a message leaving the retry queue, so the queue's depth and age can be read. */
const dequeued = (
  metrics: Metrics,
  message: Message<unknown>,
  receivedAt?: string,
  accountId?: string
): void =>
  metrics.count({
    ...(accountId === undefined ? {} : { accountId }),
    metric: "deliveryQueue",
    outcome: "dequeued",
    value:
      receivedAt === undefined || Number.isNaN(Date.parse(receivedAt))
        ? Math.floor(message.timestamp.getTime() / 1000)
        : queuedSeconds(receivedAt),
  });

/** How the email handler reached the Account, as the message carries it (`DeliveryRetryMessage`). */
const queuedObject = (
  object: z.infer<typeof retrySchema>["object"]
): Pick<DeliveryRetryMessage, "object"> => {
  if (object === undefined) {
    return {};
  }
  const hint = locationHint(object.hint);
  return {
    object: {
      ...(object.generation === undefined
        ? {}
        : { generation: object.generation }),
      ...(hint ? { hint } : {}),
    },
  };
};

const retryOne = async (message: Message<unknown>, env: Env): Promise<void> => {
  const metrics = metricsOf(env);
  const parsed = retrySchema.safeParse(message.body);
  if (!parsed.success) {
    console.error(JSON.stringify({ outcome: "invalidDeliveryRetryMessage" }));
    dequeued(metrics, message);
    message.ack();
    return;
  }
  const { object: reached, ...rest } = parsed.data;
  const { deliveryId, receivedAt: queuedAt } = rest;
  const body: DeliveryRetryMessage = { ...rest, ...queuedObject(reached) };
  const ctx = context(env);
  const key = `acct/${body.accountId}/${body.blobHash}`;
  try {
    const object = await env.MAIL.get(key);
    if (!object) {
      // The object is written before the message is queued. Either the Email already exists and its
      // blob was later destroyed, or the object was lost; no retry can bring it back.
      console.error(
        JSON.stringify({
          accountId: body.accountId,
          attempts: message.attempts,
          blobHash: body.blobHash,
          level: "alert",
          outcome: "deliveryRetryBlobMissing",
          requestId: ctx.requestId,
        })
      );
      metrics.count({
        accountId: body.accountId,
        metric: "deliveries",
        outcome: "blobMissing",
      });
      dequeued(metrics, message, queuedAt, body.accountId);
      message.ack();
      return;
    }
    const bytes = new Uint8Array(await object.arrayBuffer());
    // The raw object's metadata may belong to an earlier delivery of the same bytes.
    const { record, warnings } = inboundRecord(
      bytes,
      { from: body.envelope.mailFrom, to: body.envelope.rcptTo },
      body.blobHash,
      queuedAt
    );
    if (warnings.length > 0) {
      console.warn(
        JSON.stringify({
          accountId: body.accountId,
          budgets: budgetsReached(warnings),
          outcome: "mimeWarnings",
          requestId: ctx.requestId,
          warningCount: warnings.length,
        })
      );
    }
    // The first delivery to an Account never used may come from here, after a failed direct call.
    const result = await account(env, body.accountId, body.object).deliver(
      { ...ctx, via: "delivery" },
      record,
      { ...body.envelope, retry: true },
      { deliveryId }
    );
    if (result.repairBlob) {
      await repairRaw(
        env,
        key,
        bytes,
        object.customMetadata ?? {},
        ctx.requestId
      );
    }
    // A discard (or a reject, which becomes a discard here) leaves the object for the Account DO's
    // unreferenced-blob grace; the consumer never deletes it.
    const outcome =
      result.outcome === "reject" ? "retryDiscard" : result.outcome;
    const domain = body.envelope.rcptTo.slice(
      Math.max(0, body.envelope.rcptTo.lastIndexOf("@") + 1)
    );
    countDelivery(metrics, body.accountId, domain, result, true);
    const band = resultSpamBand(result);
    const sieveAction = resultSieveAction(result);
    await logDelivery(env, {
      accountId: body.accountId,
      from: body.envelope.mailFrom,
      outcome,
      rawSize: bytes.byteLength,
      requestId: ctx.requestId,
      ...(sieveAction ? { sieveAction } : {}),
      ...(band ? { spamBand: band } : {}),
      to: body.envelope.rcptTo,
    });
    dequeued(metrics, message, queuedAt, body.accountId);
    message.ack();
  } catch (error) {
    // A disabled Account refuses every delivery; retrying cannot change that.
    if (errorStatus(error) === 410) {
      console.warn(
        JSON.stringify({
          accountId: body.accountId,
          outcome: "deliveryRetryAccountDisabled",
          requestId: ctx.requestId,
        })
      );
      metrics.count({
        accountId: body.accountId,
        metric: "deliveries",
        outcome: "accountDisabled",
      });
      dequeued(metrics, message, queuedAt, body.accountId);
      message.ack();
      return;
    }
    // Deterministic failures (the Account DO's own code threw) still retry, since a deploy may fix
    // them, but they are counted apart from transient platform failures.
    const errorClass = failureClass(error);
    const delaySeconds = retryDelaySeconds(message.attempts);
    console.error(
      JSON.stringify({
        accountId: body.accountId,
        attempts: message.attempts,
        delaySeconds,
        errorClass,
        outcome: "deliveryRetryFailed",
        requestId: ctx.requestId,
      })
    );
    metrics.count({
      accountId: body.accountId,
      metric: "deliveryErrors",
      outcome: errorClass,
    });
    message.retry({ delaySeconds });
  }
};

export const consumeDeliveryRetries = async (
  batch: MessageBatch<unknown>,
  env: Env
): Promise<void> => {
  for (const message of batch.messages) {
    await retryOne(message, env);
  }
};

/**
 * `cubby-<env>-delivery-dlq`: retries exhausted. The raw message stays in R2 (the Account blob
 * reconcile reports it as an orphan), so the consumer only raises an alert-level log and a metric.
 */
export const consumeDeliveryDeadLetters = (
  batch: MessageBatch<unknown>,
  env: Env
): Promise<void> => {
  const metrics = metricsOf(env);
  for (const message of batch.messages) {
    const parsed = retrySchema.safeParse(message.body);
    const accountId = parsed.success ? parsed.data.accountId : "";
    console.error(
      JSON.stringify({
        accountId,
        attempts: message.attempts,
        level: "alert",
        outcome: "deliveryDeadLettered",
        queueMessageId: message.id,
        ...(parsed.success
          ? { blobHash: parsed.data.blobHash, size: parsed.data.size }
          : { invalid: true }),
      })
    );
    metrics.count({ accountId, metric: "deliveries", outcome: "deadLettered" });
    // The message left the retry queue for this one; count it out of the retry depth.
    dequeued(
      metrics,
      message,
      parsed.success ? parsed.data.receivedAt : undefined,
      accountId
    );
    message.ack();
  }
  return Promise.resolve();
};
