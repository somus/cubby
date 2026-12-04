// Network and storage reads for spam scoring, done before the delivery or send transaction opens (a
// `transactionSync` callback cannot await): ZIP listings for the attachment signal and Spamhaus DQS
// answers. Both are bounded and never fail the message.
import type { DeliveryRecord } from "@cubby/model";
import { dqsLinkTargets, dqsTargets, readArchiveEntries } from "@cubby/spam";
import type { DqsAnswer, RangeReader } from "@cubby/spam";

import { deadline } from "./dqs";
import type { DqsLookup } from "./dqs";

/** What scoring takes beyond the record: `ScoreContext.archiveEntries` and `ScoreContext.dqs`. */
export interface SpamInputs {
  archiveEntries?: string[];
  dqs?: DqsAnswer[];
}

/** ZIP listings read the message object; a slow or failed read lists nothing. */
const ARCHIVE_BUDGET_MS = 2000;

const archiveEntries = async (
  record: DeliveryRecord,
  read: RangeReader,
  requestId: string
): Promise<string[]> => {
  const budget = deadline<string[]>(ARCHIVE_BUDGET_MS, []);
  try {
    return await Promise.race([
      readArchiveEntries(record, read),
      budget.expired,
    ]);
  } catch {
    console.warn(
      JSON.stringify({ outcome: "archiveListingFailed", requestId })
    );
    return [];
  } finally {
    budget.cancel();
  }
};

/**
 * Reads the spam inputs of one message. Inbound mail looks up its sender and link domains in DQS,
 * outgoing mail only its link domains. `dqs` is null when DQS is off.
 */
export const spamInputs = async (
  record: DeliveryRecord,
  direction: "inbound" | "outbound",
  read: RangeReader,
  dqs: DqsLookup | null,
  requestId: string
): Promise<SpamInputs> => {
  const [entries, answers] = await Promise.all([
    archiveEntries(record, read, requestId),
    dqs === null
      ? null
      : dqs(
          direction === "inbound" ? dqsTargets(record) : dqsLinkTargets(record)
        ),
  ]);
  return {
    ...(entries.length === 0 ? {} : { archiveEntries: entries }),
    ...(answers === null ? {} : { dqs: answers }),
  };
};
