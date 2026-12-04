/* oxlint-disable no-await-in-loop -- stream reads and cancellation must remain ordered */
import { budgetsReached, concatBytes } from "@cubby/mime";

import type { DeliverResult, DeliveryRetryMessage } from "../contracts";
import { sha256Base32 } from "../encoding";
import type { Env } from "../env";
import { account, directory } from "../http/rpc";
import { metricsOf } from "../metrics/points";
import type { DeliveryRejectReason } from "../metrics/points";
import { failureClass } from "../outbound/backoff";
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

const MAX_INBOUND_BYTES = 25 * 1024 * 1024;

export const normalizeRecipient = (address: string): string => {
  const lower = address.toLowerCase();
  const at = lower.lastIndexOf("@");
  if (at === -1) {
    return lower;
  }
  const local = lower.slice(0, at);
  const plus = local.indexOf("+");
  return `${plus === -1 ? local : local.slice(0, plus)}${lower.slice(at)}`;
};

const MAX_REJECT_REASON = 512;
const TOO_LARGE_REASON = "Message exceeds the 25 MiB size limit";

/** Null when the stream turns out larger than 25 MiB; the stream is cancelled at that point. */
const readRaw = async (
  stream: ReadableStream<Uint8Array>
): Promise<Uint8Array | null> => {
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const next = await reader.read();
      if (next.done) {
        break;
      }
      if (size + next.value.byteLength > MAX_INBOUND_BYTES) {
        try {
          await reader.cancel();
        } catch {
          // The message is refused either way.
        }
        return null;
      }
      chunks.push(next.value);
      size += next.value.byteLength;
    }
  } finally {
    reader.releaseLock();
  }
  return concatBytes(chunks);
};

/**
 * A Sieve reject reason reaches the sender verbatim in the SMTP reply, so line breaks (and any other
 * control characters) collapse to single spaces and the reason is capped at 512 characters.
 */
export const smtpRejectReason = (reason: string): string => {
  // oxlint-disable-next-line no-control-regex -- control characters are exactly what is removed
  const flat = reason.replaceAll(/[\u0000-\u001F\u007F\s]+/gu, " ").trim();
  const capped = [...flat].slice(0, MAX_REJECT_REASON).join("").trim();
  return capped === "" ? "Message rejected" : capped;
};

/**
 * Writes the raw message unless the key already holds it. Identical bytes have the same key, and a
 * duplicate delivery to another recipient must not replace the first recipient's metadata.
 */
const commitRaw = async (
  env: Env,
  key: string,
  bytes: Uint8Array,
  customMetadata: Record<string, string>
): Promise<void> => {
  const stored = await env.MAIL.put(key, bytes, {
    customMetadata,
    httpMetadata: { contentType: "message/rfc822" },
    onlyIf: { etagDoesNotMatch: "*" },
  });
  // A failed precondition also returns null; the commit stands when the object is already there.
  if (!stored && !(await env.MAIL.head(key))) {
    throw new Error("R2 did not commit the inbound message");
  }
};

export const email = async (
  message: ForwardableEmailMessage,
  env: Env,
  _execution: ExecutionContext
): Promise<void> => {
  const ctx = context(env);
  const metrics = metricsOf(env);
  const originalRecipient = message.to;
  const normalizedRecipient = normalizeRecipient(originalRecipient);
  const domain = normalizedRecipient.slice(
    Math.max(0, normalizedRecipient.lastIndexOf("@") + 1)
  );
  // An unknown recipient's Domain is left out: a zone-wide catch-all may route a name not hosted.
  const rejected = (reason: DeliveryRejectReason, accountId?: string) =>
    metrics.count({
      ...(accountId === undefined ? {} : { accountId, domain }),
      metric: "deliveries",
      outcome: "rejected",
      reason,
    });
  const resolution = await directory(env).resolveRecipient(
    ctx,
    normalizedRecipient
  );

  if (!resolution.found) {
    message.setReject("Address does not exist");
    rejected("unknownRecipient");
    await logDelivery(env, {
      accountId: null,
      from: message.from,
      outcome: "unknownRecipient",
      rawSize: message.rawSize,
      requestId: ctx.requestId,
      to: originalRecipient,
    });
    return;
  }
  if (message.rawSize + resolution.usageBytes > resolution.quotaHardBytes) {
    message.setReject("Mailbox is full");
    rejected("mailboxFull", resolution.accountId);
    await logDelivery(env, {
      accountId: resolution.accountId,
      from: message.from,
      outcome: "mailboxFull",
      rawSize: message.rawSize,
      requestId: ctx.requestId,
      to: originalRecipient,
    });
    return;
  }

  const bytes =
    message.rawSize > MAX_INBOUND_BYTES ? null : await readRaw(message.raw);
  if (!bytes) {
    message.setReject(TOO_LARGE_REASON);
    rejected("tooLarge", resolution.accountId);
    await logDelivery(env, {
      accountId: resolution.accountId,
      from: message.from,
      outcome: "tooLarge",
      rawSize: message.rawSize,
      requestId: ctx.requestId,
      to: originalRecipient,
    });
    return;
  }
  const blobHash = await sha256Base32(bytes);
  const receivedAt = new Date().toISOString();
  const key = `acct/${resolution.accountId}/${blobHash}`;
  const rawMetadata = {
    accountId: resolution.accountId,
    envelopeTo: originalRecipient,
    kind: "message",
    receivedAt,
    sha256: blobHash,
    size: String(bytes.byteLength),
  };
  await commitRaw(env, key, bytes, rawMetadata);

  const envelope = {
    mailFrom: message.from,
    rcptTo: originalRecipient,
    retry: false,
  } as const;
  // One id for this message across the direct call and every retry: a retry of a delivery that
  // committed before its call failed gets the recorded outcome instead of running again.
  const deliveryId = crypto.randomUUID();
  let result: DeliverResult;
  try {
    const { record, warnings } = inboundRecord(
      bytes,
      { from: message.from, to: originalRecipient },
      blobHash,
      receivedAt
    );
    if (warnings.length > 0) {
      console.warn(
        JSON.stringify({
          accountId: resolution.accountId,
          budgets: budgetsReached(warnings),
          outcome: "mimeWarnings",
          requestId: ctx.requestId,
          warningCount: warnings.length,
        })
      );
    }
    result = await account(
      env,
      resolution.accountId,
      resolution.object
    ).deliver({ ...ctx, via: "delivery" }, record, envelope, { deliveryId });
  } catch (error) {
    if (errorStatus(error) === 507) {
      // The Account's storage is full (SQLITE_FULL): refused as over quota, not retried.
      message.setReject("Mailbox is full");
      rejected("mailboxFull", resolution.accountId);
      await logDelivery(env, {
        accountId: resolution.accountId,
        from: message.from,
        outcome: "mailboxFull",
        rawSize: bytes.byteLength,
        requestId: ctx.requestId,
        to: originalRecipient,
      });
      return;
    }
    const errorClass = failureClass(error);
    const retry: DeliveryRetryMessage = {
      accountId: resolution.accountId,
      blobHash,
      deliveryId,
      envelope,
      ...(resolution.object ? { object: resolution.object } : {}),
      receivedAt,
      size: bytes.byteLength,
    };
    await env.DELIVERY_RETRY.send(retry);
    const { accountId } = resolution;
    metrics.count({
      accountId,
      domain,
      metric: "deliveries",
      outcome: "retried",
    });
    metrics.count({
      accountId,
      domain,
      metric: "deliveryErrors",
      outcome: errorClass,
    });
    metrics.count({
      accountId,
      domain,
      metric: "deliveryQueue",
      outcome: "enqueued",
      value: queuedSeconds(receivedAt),
    });
    console.error(
      JSON.stringify({
        accountId: resolution.accountId,
        errorClass,
        outcome: "deliveryDeferred",
        requestId: ctx.requestId,
      })
    );
    await logDelivery(env, {
      accountId: resolution.accountId,
      from: message.from,
      outcome: "retried",
      rawSize: bytes.byteLength,
      requestId: ctx.requestId,
      to: originalRecipient,
    });
    return;
  }

  if (result.repairBlob) {
    await repairRaw(env, key, bytes, rawMetadata, ctx.requestId);
  }
  // A discard or reject leaves the object in R2: the Account DO tracks it as an unreferenced blob
  // with a short grace, so a concurrent delivery of the same bytes cannot lose its object.
  if (result.outcome === "reject") {
    message.setReject(smtpRejectReason(result.reason));
  }
  const { outcome } = result;
  countDelivery(metrics, resolution.accountId, domain, result, false);
  const band = resultSpamBand(result);
  const sieveAction = resultSieveAction(result);
  await logDelivery(env, {
    accountId: resolution.accountId,
    from: message.from,
    outcome,
    rawSize: bytes.byteLength,
    requestId: ctx.requestId,
    ...(sieveAction ? { sieveAction } : {}),
    ...(band ? { spamBand: band } : {}),
    to: originalRecipient,
  });
};
