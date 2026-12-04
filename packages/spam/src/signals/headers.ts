import type { DeliveryRecord } from "@cubby/model";

import { addressDomain, sameOrganization } from "../domains";
import { headerValues } from "../headers";
import { DEFAULT_WEIGHTS, NO_SIGNAL } from "../weights";
import type { SignalResult, SpamWeights } from "../weights";

/** What the header anomaly check reads. A DeliveryRecord satisfies it. */
export type HeaderInput = Pick<
  DeliveryRecord,
  | "headerBlock"
  | "headerTruncated"
  | "messageId"
  | "sentAt"
  | "from"
  | "replyTo"
  | "unreadParts"
>;

const ADDRESS = /^[^\s@]+@[^\s@]+\.[^\s@]+$/u;

/** Whether a Reply-To address is in another organization than the From domain. */
const replyToDiffers = (
  input: HeaderInput,
  fromDomain: string | null
): boolean =>
  fromDomain !== null &&
  input.replyTo.some((address) => {
    const domain = addressDomain(address.email);
    return (
      domain !== null &&
      domain !== fromDomain &&
      !sameOrganization(domain, fromDomain)
    );
  });

const bulkWithoutList = (headerBlock: string): boolean =>
  headerValues(headerBlock, "Precedence").some(
    (value) => value.toLowerCase() === "bulk"
  ) && headerValues(headerBlock, "List-Id").length === 0;

/** What the parser could not read: a header past its budget, body parts no decoder read. */
const parserAnomalies = (input: HeaderInput): string[] => {
  const found: string[] = [];
  // Real mail is far below the parser's header budget (1,024 fields or 256 KiB); a header
  // past it may be padding meant to push fields out of what filters read.
  if (input.headerTruncated) {
    found.push("header over the parser's budget");
  }
  // A part no decoder could read is malformed beyond what mailers send.
  if ((input.unreadParts ?? 0) > 0) {
    found.push("body part that could not be read");
  }
  return found;
};

/** The anomalies present, in a fixed order. */
const headerAnomalies = (input: HeaderInput): string[] => {
  const found: string[] = [];
  if (input.messageId.length === 0) {
    found.push("missing Message-ID");
  }
  if (input.sentAt === null) {
    found.push("missing or unparseable Date");
  }
  const from = input.from[0]?.email ?? "";
  const fromOk = input.from.length === 1 && ADDRESS.test(from);
  if (!fromOk) {
    found.push("unparseable From");
  }
  if (replyToDiffers(input, fromOk ? addressDomain(from) : null)) {
    found.push("Reply-To domain differs from From");
  }
  if (bulkWithoutList(input.headerBlock)) {
    found.push("Precedence: bulk without List-Id");
  }
  found.push(...parserAnomalies(input));
  return found;
};

/** `headerAnomaly` (+0.5) for each anomaly, capped at `headerMax` (+2). */
export const headersSignal = (
  input: HeaderInput,
  weights: Readonly<SpamWeights> = DEFAULT_WEIGHTS
): SignalResult => {
  const found = headerAnomalies(input);
  if (found.length === 0) {
    return NO_SIGNAL;
  }
  return {
    points: Math.min(weights.headerMax, found.length * weights.headerAnomaly),
    reason: found.join("; "),
  };
};
