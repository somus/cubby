import { z } from "zod";

import type { SendEvent } from "../contracts";
import { internalContext } from "../contracts";
import type { Env } from "../env";
import { account, directory } from "../http/rpc";
import { metricsOf } from "../metrics/points";
import { errorStatus } from "../status-error";
import { failureClass, retryDelaySeconds } from "./backoff";

/**
 * The Account records each accepted recipient through a durable job, so an event can arrive before
 * its outbound row. An unknown provider id, or a recipient not yet recorded for it, this recent is
 * retried; an older one is acknowledged.
 */
const RECORD_GRACE_MS = 3_600_000;

const kinds = {
  "cf.email.sending.message.bounced": "bounced",
  "cf.email.sending.message.complained": "complaint",
  "cf.email.sending.message.deferred": "deferred",
  "cf.email.sending.message.delivered": "delivered",
  "cf.email.sending.message.failed": "failed",
  "cf.email.sending.message.rejected": "rejected",
} as const;

// https://developers.cloudflare.com/email-service/platform/event-subscriptions/
// Email Sending wraps message fields in payload and its ISO timestamp in metadata.eventTimestamp.
const eventSchema = z
  .object({
    metadata: z.object({ eventTimestamp: z.string() }).passthrough().optional(),
    payload: z
      .object({
        bounce: z
          .object({ reason: z.string().optional() })
          .passthrough()
          .optional(),
        complaint: z
          .object({ type: z.string().optional() })
          .passthrough()
          .optional(),
        delivery: z
          .object({ smtpResponse: z.string().optional() })
          .passthrough()
          .optional(),
        failure: z
          .object({ reason: z.string().optional() })
          .passthrough()
          .optional(),
        messageId: z.string().min(1),
        recipient: z.string().min(1),
        rejection: z
          .object({
            detail: z.string().optional(),
            reason: z.string().optional(),
          })
          .passthrough()
          .optional(),
      })
      .passthrough(),
    type: z.enum(
      Object.keys(kinds) as [keyof typeof kinds, ...(keyof typeof kinds)[]]
    ),
  })
  .passthrough();

const detail = (
  payload: z.infer<typeof eventSchema>["payload"]
): string | null =>
  payload.delivery?.smtpResponse ??
  payload.bounce?.reason ??
  payload.rejection?.detail ??
  payload.rejection?.reason ??
  payload.failure?.reason ??
  payload.complaint?.type ??
  null;

const consumeOne = async (
  message: Message<unknown>,
  env: Env
): Promise<void> => {
  const parsed = eventSchema.safeParse(message.body);
  if (!parsed.success) {
    console.error(JSON.stringify({ outcome: "invalidSendEvent" }));
    message.ack();
    return;
  }
  const ctx = internalContext(env.INTERNAL_MARKER, crypto.randomUUID());
  const eventTime = Date.parse(parsed.data.metadata?.eventTimestamp ?? "");
  const event: SendEvent = {
    at: Number.isNaN(eventTime) ? message.timestamp.getTime() : eventTime,
    detail: detail(parsed.data.payload),
    kind: kinds[parsed.data.type],
    providerMessageId: parsed.data.payload.messageId,
    recipient: parsed.data.payload.recipient,
  };
  try {
    const route = await directory(env).resolveOutbound(
      ctx,
      event.providerMessageId
    );
    // No row yet for the provider id, or for this recipient of it: rows for one provider id are
    // recorded by the Account's job and may land at different times, so both wait out the grace.
    if (!route?.recipients.includes(event.recipient.toLowerCase())) {
      const early = Date.now() - event.at < RECORD_GRACE_MS;
      let outcome = early ? "outboundEventEarly" : "unknownOutboundEvent";
      if (route && !early) {
        outcome = "outboundEventRecipientMismatch";
      }
      console.warn(
        JSON.stringify({
          ...(route ? { accountId: route.accountId } : {}),
          outcome,
          requestId: ctx.requestId,
        })
      );
      if (early) {
        message.retry({ delaySeconds: retryDelaySeconds(message.attempts) });
      } else {
        message.ack();
      }
      return;
    }
    await account(env, route.accountId, route.object).sendEvent(
      ctx,
      event,
      route.submissionId
    );
    // Doctor's `sendEventsSilent` reads these: accepted sends with no event mean the subscription
    // is off or broken.
    metricsOf(env).count({
      metric: "sendEvents",
      outcome: "applied",
      reason: event.kind,
    });
    message.ack();
  } catch (error) {
    // A disabled Account refuses every event; retrying cannot change that.
    if (errorStatus(error) === 410) {
      console.warn(
        JSON.stringify({
          outcome: "sendEventAccountDisabled",
          requestId: ctx.requestId,
        })
      );
      metricsOf(env).count({
        metric: "sendEvents",
        outcome: "accountDisabled",
      });
      message.ack();
      return;
    }
    const errorClass = failureClass(error);
    const delaySeconds = retryDelaySeconds(message.attempts);
    console.error(
      JSON.stringify({
        attempts: message.attempts,
        delaySeconds,
        errorClass,
        outcome: "sendEventFailed",
        requestId: ctx.requestId,
      })
    );
    metricsOf(env).count({
      metric: "sendEvents",
      outcome: "failed",
      reason: errorClass,
    });
    message.retry({ delaySeconds });
  }
};

export const consumeSendEvents = async (
  batch: MessageBatch<unknown>,
  env: Env
): Promise<void> => {
  await Promise.all(batch.messages.map((message) => consumeOne(message, env)));
};

/**
 * `cubby-<env>-send-events-dlq`: events that exhausted their retries. The delivery-status change is
 * lost for that Submission; nothing can replay it, so the consumer raises an alert-level log and a
 * metric and acknowledges. No recipient or message content is logged.
 */
export const consumeSendEventDeadLetters = (
  batch: MessageBatch<unknown>,
  env: Env
): Promise<void> => {
  for (const message of batch.messages) {
    const parsed = eventSchema.safeParse(message.body);
    console.error(
      JSON.stringify({
        attempts: message.attempts,
        level: "alert",
        outcome: "sendEventDeadLettered",
        ...(parsed.success
          ? {
              kind: kinds[parsed.data.type],
              providerMessageId: parsed.data.payload.messageId,
            }
          : { invalid: true }),
        queueMessageId: message.id,
      })
    );
    metricsOf(env).count({ metric: "sendEvents", outcome: "deadLettered" });
    message.ack();
  }
  return Promise.resolve();
};
