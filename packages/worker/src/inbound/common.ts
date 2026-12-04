import { base32 } from "@cubby/directory";
import { itipPart, parseDeliverySafe } from "@cubby/mime";
import type { Envelope } from "@cubby/mime";

import type { DeliverResult, InternalContext } from "../contracts";
import type { Env } from "../env";
import type { MetricOutcomes, Metrics } from "../metrics/points";

const encoder = new TextEncoder();

const SIEVE_ACTIONS: readonly MetricOutcomes["sieveActions"][] = [
  "none",
  "keep",
  "fileinto",
  "redirect",
  "discard",
  "reject",
];

export const context = (env: Env): InternalContext => ({
  marker: env.INTERNAL_MARKER,
  requestId: crypto.randomUUID(),
  role: null,
  userId: null,
});

/**
 * The delivery record of inbound bytes, with its iMIP scheduling object (`itipPart`) when it has
 * one, and the parser's warnings. A scheduling object that cannot be read is left out with a
 * warning: the Email is delivered without it.
 */
export const inboundRecord = (
  bytes: Uint8Array,
  envelope: Envelope,
  blobHash: string,
  receivedAt: string
): ReturnType<typeof parseDeliverySafe> => {
  const parsed = parseDeliverySafe(bytes, envelope, blobHash, receivedAt, {
    trustAuth: true,
  });
  let calendar: ReturnType<typeof itipPart>;
  try {
    calendar = itipPart(bytes, parsed.record.bodyStructure);
  } catch {
    return {
      ...parsed,
      warnings: [...parsed.warnings, "itip part failed"],
    };
  }
  return calendar
    ? { ...parsed, record: { ...parsed.record, calendar } }
    : parsed;
};

export const resultSpamBand = (result: DeliverResult): string | null => {
  if (!("spamBand" in result)) {
    return null;
  }
  const band = result.spamBand;
  return typeof band === "string" ? band : null;
};

/** The deciding Sieve action of a delivery result, for logs and metrics. */
export const resultSieveAction = (result: DeliverResult): string | null =>
  typeof result.sieveAction === "string" ? result.sieveAction : null;

/**
 * Writes the raw message again, unconditionally, when the Account says its blob delete job may
 * have removed the object this delivery now references (`repairBlob`). An object still
 * there keeps its own metadata, which belongs to the first delivery of these bytes; `customMetadata`
 * is used only when it is gone. A failure throws, so the delivery is retried and the duplicate
 * repairs it.
 */
export const repairRaw = async (
  env: Env,
  key: string,
  bytes: Uint8Array,
  customMetadata: Record<string, string>,
  requestId: string
): Promise<void> => {
  const existing = await env.MAIL.head(key);
  const metadata = existing?.customMetadata ?? customMetadata;
  await env.MAIL.put(key, bytes, {
    customMetadata: metadata,
    httpMetadata: { contentType: "message/rfc822" },
  });
  console.warn(
    JSON.stringify({
      accountId: metadata.accountId ?? null,
      outcome: "blobRepaired",
      requestId,
    })
  );
};

export const hashAddress = async (
  address: string,
  marker: string
): Promise<string> => {
  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(marker),
    { hash: "SHA-256", name: "HMAC" },
    false,
    ["sign"]
  );
  return base32(
    new Uint8Array(
      await crypto.subtle.sign("HMAC", key, encoder.encode(address))
    )
  );
};

/** When a message was first queued for retry, in epoch seconds: the `deliveryQueue` value. */
export const queuedSeconds = (receivedAt: string): number =>
  Math.floor(Date.parse(receivedAt) / 1000);

/** Counts a delivery's outcome, spam band and Sieve action. */
export const countDelivery = (
  metrics: Metrics,
  accountId: string,
  domain: string,
  result: DeliverResult,
  retry: boolean
): void => {
  if (result.outcome !== "reject") {
    metrics.count({
      accountId,
      domain,
      metric: "deliveries",
      outcome: result.outcome,
    });
  } else if (retry) {
    metrics.count({
      accountId,
      domain,
      metric: "deliveries",
      outcome: "retryDiscard",
    });
  } else {
    metrics.count({
      accountId,
      domain,
      metric: "deliveries",
      outcome: "rejected",
      reason: "sieve",
    });
  }
  if (result.spamBand) {
    metrics.count({
      accountId,
      domain,
      metric: "spamBands",
      outcome: result.spamBand,
    });
  }
  const sieveAction = SIEVE_ACTIONS.find(
    (action) => action === result.sieveAction
  );
  if (sieveAction) {
    metrics.count({
      accountId,
      domain,
      metric: "sieveActions",
      outcome: sieveAction,
    });
  }
};

export const logDelivery = async (
  env: Env,
  fields: {
    accountId: string | null;
    from: string;
    outcome: string;
    rawSize: number;
    requestId: string;
    sieveAction?: string;
    spamBand?: string;
    to: string;
  }
): Promise<void> => {
  try {
    const [envelopeFromHash, envelopeToHash] = await Promise.all([
      hashAddress(fields.from.toLowerCase(), env.INTERNAL_MARKER),
      hashAddress(fields.to.toLowerCase(), env.INTERNAL_MARKER),
    ]);
    console.log(
      JSON.stringify({
        accountId: fields.accountId,
        envelopeFromHash,
        envelopeToHash,
        outcome: fields.outcome,
        rawSize: fields.rawSize,
        requestId: fields.requestId,
        ...(fields.sieveAction ? { sieveAction: fields.sieveAction } : {}),
        ...(fields.spamBand ? { verdictBand: fields.spamBand } : {}),
      })
    );
  } catch {
    console.error(
      JSON.stringify({
        accountId: fields.accountId,
        outcome: "deliveryLogFailed",
        requestId: fields.requestId,
      })
    );
  }
};
